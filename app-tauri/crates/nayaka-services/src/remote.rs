//! Remote access: a small web page to follow sessions from a phone, send prompts, stop agents and answer questions.
//! Off by default. Every request for data needs a token. There is no HTTPS, so outside the home network it belongs
//! behind a private VPN, not on the internet.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, LazyLock, Mutex};

use indexmap::IndexSet;
use nayaka_data::util::{Result, cut16, lock, now_ms, parse_json, text, trim};
use regex::Regex;
use serde_json::{Value, json};

use crate::desk::Desk;
use crate::http::{self, Body, Reply, Request, Server, header, same, token};

/// Uses only `textContent`, so a conversation cannot bring its own script.
pub const PAGE: &str = include_str!("remote.html");
const MAX_BODY: usize = 64 * 1024;
const MAX_TEXT: usize = 50_000;
pub const PAIRING_MS: u64 = 2 * 60_000;
const MAX_PAIRED: usize = 20;

const HEADERS: [(&str, &str); 4] = [
    ("cache-control", "no-store"),
    ("referrer-policy", "no-referrer"),
    ("x-content-type-options", "nosniff"),
    ("content-security-policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"),
];

/// Limits wrong tokens: 10 per minute from one address.
pub struct FailLimiter {
    max: usize,
    window_ms: u64,
    fails: HashMap<IpAddr, Vec<u64>>,
}

impl FailLimiter {
    pub fn new(max: usize, window_ms: u64) -> Self {
        FailLimiter { max, window_ms, fails: HashMap::new() }
    }
    pub fn blocked(&mut self, ip: IpAddr, now: u64) -> bool {
        let window = self.window_ms;
        self.fails.retain(|_, all| {
            all.retain(|t| now.saturating_sub(*t) < window);
            !all.is_empty()
        });
        self.fails.get(&ip).is_some_and(|all| all.len() >= self.max)
    }
    pub fn record(&mut self, ip: IpAddr, now: u64) {
        self.fails.entry(ip).or_default().push(now);
    }
}

struct Access {
    token: String,
    /// Code for one phone and when it ends.
    pairing: Option<(String, u64)>,
    /// Tokens of the phones that used a code.
    paired: IndexSet<String>,
    limiter: FailLimiter,
}

pub struct RemoteServer {
    desk: Arc<dyn Desk>,
    access: Arc<Mutex<Access>>,
    server: Mutex<Option<Server>>,
}

impl RemoteServer {
    pub fn new(desk: Arc<dyn Desk>, token: String) -> Self {
        let access = Access { token, pairing: None, paired: IndexSet::new(), limiter: FailLimiter::new(10, 60_000) };
        RemoteServer { desk, access: Arc::new(Mutex::new(access)), server: Mutex::default() }
    }

    /// Also signs out every phone.
    pub fn set_token(&self, token: String) {
        let mut a = lock(&self.access);
        a.token = token;
        a.paired.clear();
    }

    /// A code for one phone; an older one stops working.
    pub fn create_pairing(&self, ends_at: u64) -> String {
        let code = token(16);
        lock(&self.access).pairing = Some((code.clone(), ends_at));
        code
    }

    pub fn is_running(&self) -> bool {
        lock(&self.server).is_some()
    }

    /// `lan`: also for other devices in the network.
    pub async fn start(&self, port: u16, lan: bool) -> Result<()> {
        self.stop().await;
        let (desk, access) = (self.desk.clone(), self.access.clone());
        let server = http::serve(port, lan, MAX_BODY, move |req, ip| handle(req, ip, lan, desk.clone(), access.clone())).await?;
        *lock(&self.server) = Some(server);
        Ok(())
    }

    pub async fn stop(&self) {
        let old = lock(&self.server).take();
        if let Some(s) = old {
            s.stop().await;
        }
        let mut a = lock(&self.access);
        a.pairing = None;
        a.paired.clear();
    }
}

fn good(data: Value) -> Reply {
    http::json(200, &HEADERS, json!({ "ok": true, "data": data }))
}
fn bad(status: u16, error: &str) -> Reply {
    http::json(status, &HEADERS, json!({ "ok": false, "error": error }))
}

fn body(req: Request) -> Result<Value> {
    let raw = match req.into_body() {
        Body::Whole(b) if b.is_empty() => return Ok(json!({})),
        Body::Whole(b) => b,
        Body::TooLarge => return Err("Body too large.".into()),
        Body::Broken => return Err("Incomplete request.".into()),
    };
    parse_json(&String::from_utf8_lossy(&raw)).map_err(|_| "Body is not JSON.".into())
}

fn pair(access: &Mutex<Access>, ip: IpAddr, code: &str) -> Reply {
    let mut a = lock(access);
    let now = now_ms();
    a.pairing.take_if(|(_, end)| now >= *end);
    if !a.pairing.as_ref().is_some_and(|(right, _)| same(code, right)) {
        a.limiter.record(ip, now);
        return bad(401, "Pairing code is invalid or expired.");
    }
    a.pairing = None;
    let token = token(24);
    a.paired.insert(token.clone());
    if a.paired.len() > MAX_PAIRED {
        a.paired.shift_remove_index(0);
    }
    good(json!({ "token": token }))
}

async fn handle(req: Request, ip: IpAddr, lan: bool, desk: Arc<dyn Desk>, access: Arc<Mutex<Access>>) -> Reply {
    static LOCAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(localhost|127\.0\.0\.1)(:[0-9]+)?$").expect("pattern"));
    // Another website could point its own name at this computer.
    if !lan && !LOCAL.is_match(header(&req, "host").unwrap_or_default()) {
        return bad(403, "Host rejected.");
    }
    let (get, post, path) = (req.method() == "GET", req.method() == "POST", req.uri().path().to_owned());
    if get && path == "/" {
        return http::reply(200, &[&[("content-type", "text/html; charset=utf-8")], &HEADERS[..]].concat(), PAGE);
    }
    if !path.starts_with("/api/") {
        return bad(404, "Not found.");
    }
    if lock(&access).limiter.blocked(ip, now_ms()) {
        return bad(429, "Too many attempts. Wait a minute.");
    }
    if post && path == "/api/pair" {
        return match body(req) {
            Ok(b) => pair(&access, ip, text(&b, "code").unwrap_or_default()),
            Err(e) => bad(400, &e),
        };
    }
    let given = header(&req, "authorization").and_then(|h| h.strip_prefix("Bearer ")).unwrap_or_default().to_owned();
    {
        let mut a = lock(&access);
        if !same(&given, &a.token) && !a.paired.contains(&given) {
            a.limiter.record(ip, now_ms());
            return bad(401, "Invalid token.");
        }
    }
    let done = if get { read(&path, &*desk) } else if post { act(&path, req, &*desk).await } else { Ok(Some(bad(405, "Method not allowed."))) };
    done.map_or_else(|e| bad(400, &e), |r| r.unwrap_or_else(|| bad(404, "Not found.")))
}

fn read(path: &str, desk: &dyn Desk) -> Result<Option<Reply>> {
    let rows = || desk.list().into_iter().filter(|r| !r.terminal);
    Ok(Some(match path {
        "/api/sessions" => good(rows().map(|r| json!({ "key": r.key, "title": r.title, "agent": r.agent, "state": r.state(), "pending": r.pending })).collect()),
        // Only titles: the text of a conversation is not sent here.
        "/api/needs" => {
            let need = |r: crate::desk::Row| Some(json!({ "key": r.key, "title": r.title, "permissions": desk.questions(&r.key).ok()? }));
            good(rows().filter(|r| r.pending > 0).filter_map(need).collect())
        }
        _ => match path.strip_prefix("/api/session/") {
            Some(key) => good(json!({ "messages": desk.messages(key, 40)?, "permissions": desk.questions(key)? })),
            None => return Ok(None),
        },
    }))
}

async fn act(path: &str, req: Request, desk: &dyn Desk) -> Result<Option<Reply>> {
    let b = body(req)?;
    let key = text(&b, "key").unwrap_or_default();
    match path {
        "/api/send" => {
            let message = cut16(text(&b, "text").unwrap_or_default(), MAX_TEXT);
            if trim(message).is_empty() {
                return Err("Prompt is empty.".into());
            }
            desk.send(key, message, false).await?;
        }
        "/api/cancel" => desk.cancel(key).await?,
        "/api/answer" => desk.answer(key, text(&b, "id").ok_or("Invalid request.")?, text(&b, "option")).await?,
        _ => return Ok(None),
    }
    Ok(Some(http::json(200, &HEADERS, json!({ "ok": true }))))
}
