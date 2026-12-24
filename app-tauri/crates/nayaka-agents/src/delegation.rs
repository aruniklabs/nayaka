//! Agents that hand tasks to other agents. The agent gets a small MCP server (`delegate_mcp`) that passes its calls on
//! to this hub over HTTP on 127.0.0.1, with one token per session.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use nayaka_data::util::{Result, len16, lock, text, trim};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, watch};
use tokio::task::AbortHandle;
use uuid::Uuid;

use crate::session::Fut;

#[derive(Debug, Clone, PartialEq)]
pub struct Parent {
    /// The Nayaka session that asks.
    pub key: String,
    pub cwd: String,
    /// Name of the agent that asks, e.g. "Claude Code".
    pub from: String,
    /// Agents it may ask: id and name.
    pub agents: Vec<(String, String)>,
}

/// One task for another agent. `stop` ends it.
pub struct Job {
    pub done: Fut<Result<String>>,
    pub stop: Arc<Notify>,
}

/// Starts a job from (parent, agent id, task, task id).
pub type Runner = Arc<dyn Fn(Parent, String, String, String) -> Job + Send + Sync>;

struct Task {
    key: String,
    started: Instant,
    stop: Arc<Notify>,
    result: watch::Receiver<Option<Result<String>>>,
}

pub const MAX_RUNNING: usize = 2;
pub const WAIT: Duration = Duration::from_secs(45);
const MAX_BODY: usize = 64 * 1024;
const MAX_TASK: usize = 30_000;

pub struct Hub {
    me: Weak<Hub>,
    runner: Runner,
    wait: Duration,
    server: Mutex<Option<(u16, AbortHandle)>>,
    parents: Mutex<HashMap<String, Parent>>,
    tasks: Mutex<HashMap<String, Task>>,
}

/// Takes the same time for every wrong token.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |d, (x, y)| d | (x ^ y)) == 0
}

impl Hub {
    pub fn new(runner: Runner, wait: Duration) -> Arc<Self> {
        Arc::new_cyclic(|me| Hub { me: me.clone(), runner, wait, server: Mutex::default(), parents: Mutex::default(), tasks: Mutex::default() })
    }

    /// Lets a session hand out tasks. Returns address and token for its MCP server. The first call starts the server.
    pub fn register(&self, parent: Parent) -> Result<(String, String)> {
        let port = self.listen()?;
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        lock(&self.parents).insert(token.clone(), parent);
        Ok((format!("http://127.0.0.1:{port}"), token))
    }

    /// Needs a running tokio runtime.
    fn listen(&self) -> Result<u16> {
        let mut slot = lock(&self.server);
        if let Some((port, _)) = &*slot {
            return Ok(*port);
        }
        let open = || {
            let l = std::net::TcpListener::bind("127.0.0.1:0")?;
            l.set_nonblocking(true)?;
            let port = l.local_addr()?.port();
            Ok::<_, std::io::Error>((TcpListener::from_std(l)?, port))
        };
        let (listener, port) = open().map_err(|e| e.to_string())?;
        let me = self.me.clone();
        let server = tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((stream, _)) => {
                        let Some(hub) = me.upgrade() else { return };
                        tokio::spawn(async move { hub.serve(stream).await });
                    }
                    Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                }
            }
        });
        *slot = Some((port, server.abort_handle()));
        Ok(port)
    }

    /// The session closed: its tokens are no longer valid and its tasks stop.
    pub fn drop_session(&self, key: &str) {
        lock(&self.parents).retain(|_, p| p.key != key);
        lock(&self.tasks).retain(|_, t| {
            if t.key == key {
                t.stop.notify_one();
            }
            t.key != key
        });
    }

    pub fn close(&self) {
        lock(&self.parents).clear();
        for (_, t) in lock(&self.tasks).drain() {
            t.stop.notify_one();
        }
        if let Some((_, server)) = lock(&self.server).take() {
            server.abort();
        }
    }

    fn parent(&self, token: &Value) -> Option<Parent> {
        let token = token.as_str()?;
        lock(&self.parents).iter().find(|(t, _)| same(t, token)).map(|(_, p)| p.clone())
    }

    /// Starts a task and returns its id. Must run inside the tokio runtime.
    pub fn start(&self, token: &Value, agent: &Value, task: &Value) -> Result<String> {
        let parent = self.parent(token).ok_or("Token is no longer valid.")?;
        let known = agent.as_str().filter(|a| parent.agents.iter().any(|(id, _)| id == a));
        let Some(agent) = known else {
            let all: Vec<&str> = parent.agents.iter().map(|(id, _)| id.as_str()).collect();
            return Err(format!("Unknown agent. Available: {}", if all.is_empty() { "none".into() } else { all.join(", ") }));
        };
        let task = task.as_str().map(trim).filter(|t| !t.is_empty()).ok_or("Task is empty.")?;
        if len16(task) > MAX_TASK {
            return Err(format!("Task is too long (max {MAX_TASK} characters)."));
        }
        let mut tasks = lock(&self.tasks);
        if tasks.values().filter(|t| t.key == parent.key && t.result.borrow().is_none()).count() >= MAX_RUNNING {
            return Err(format!("At most {MAX_RUNNING} delegated tasks can run at once. Wait for one to finish."));
        }
        let id = Uuid::new_v4().to_string()[..8].to_owned();
        let key = parent.key.clone();
        let job = (self.runner)(parent, agent.into(), task.into(), id.clone());
        let (tx, result) = watch::channel(None);
        tasks.insert(id.clone(), Task { key, started: Instant::now(), stop: job.stop, result });
        tokio::spawn(async move {
            let r = job.done.await;
            let _ = tx.send(Some(r));
        });
        Ok(id)
    }

    /// Waits for a task for a while. A finished task is forgotten.
    pub async fn wait(&self, token: &Value, id: &Value) -> Result<Value> {
        let parent = self.parent(token);
        let found = id.as_str().and_then(|id| lock(&self.tasks).get(id).map(|t| (id.to_owned(), t.key.clone(), t.started, t.result.clone())));
        let (Some(parent), Some((id, key, started, mut result))) = (parent, found) else { return Err("Unknown task id.".into()) };
        if parent.key != key {
            return Err("Unknown task id.".into());
        }
        let done = tokio::time::timeout(self.wait, result.wait_for(Option::is_some)).await.ok().and_then(|r| r.ok()).and_then(|r| r.clone());
        let seconds = started.elapsed().as_secs_f64().round() as u64;
        let Some(done) = done else { return Ok(json!({ "status": "running", "seconds": seconds })) };
        lock(&self.tasks).remove(&id);
        Ok(match done {
            Ok(answer) => json!({ "status": "done", "result": answer, "seconds": seconds }),
            Err(error) => json!({ "status": "failed", "error": error, "seconds": seconds }),
        })
    }

    async fn serve(&self, mut stream: TcpStream) {
        let request = tokio::time::timeout(Duration::from_secs(10), read_request(&mut stream)).await;
        let (code, body) = match request {
            Err(_) | Ok(None) => return,
            Ok(Some(Err(code))) => (code, json!({ "error": if code == 413 { "too large" } else { "bad request" } })),
            Ok(Some(Ok((line, body)))) => self.answer(&line, &body).await,
        };
        let reason = if code == 200 { "OK" } else { "Error" };
        let body = body.to_string();
        let head = format!("HTTP/1.1 {code} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
        let _ = stream.write_all(head.as_bytes()).await;
        let _ = stream.write_all(body.as_bytes()).await;
        let _ = stream.shutdown().await;
    }

    async fn answer(&self, line: &str, body: &[u8]) -> (u16, Value) {
        let start = line.starts_with("POST /start ");
        if !start && !line.starts_with("POST /wait ") {
            return (404, json!({ "error": "not found" }));
        }
        let Ok(b) = serde_json::from_slice::<Value>(body) else { return (400, json!({ "error": "bad json" })) };
        let done = if start { self.start(&b["token"], &b["agent"], &b["task"]).map(|id| json!({ "id": id })) } else { self.wait(&b["token"], &b["id"]).await };
        done.map_or_else(|error| (400, json!({ "error": error })), |v| (200, v))
    }
}

/// First line and body of a small HTTP request. None: the connection broke. Err: the status code to answer with.
async fn read_request(stream: &mut TcpStream) -> Option<std::result::Result<(String, Vec<u8>), u16>> {
    let (mut buf, mut piece) = (vec![], [0u8; 8192]);
    let head = loop {
        if let Some(at) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break at;
        }
        if buf.len() > MAX_BODY {
            return Some(Err(413));
        }
        match stream.read(&mut piece).await.ok()? {
            0 => return None,
            n => buf.extend_from_slice(&piece[..n]),
        }
    };
    let top = String::from_utf8_lossy(&buf[..head]).into_owned();
    let length = top.lines().filter_map(|l| l.split_once(':')).find(|(k, _)| k.eq_ignore_ascii_case("content-length"));
    let Ok(length) = length.map_or(Ok(0), |(_, v)| v.trim().parse::<usize>()) else { return Some(Err(400)) };
    if length > MAX_BODY {
        return Some(Err(413));
    }
    let mut body = buf.split_off(head + 4);
    while body.len() < length {
        match stream.read(&mut piece).await.ok()? {
            0 => return None,
            n => body.extend_from_slice(&piece[..n]),
        }
    }
    body.truncate(length);
    Some(Ok((top.lines().next().unwrap_or_default().into(), body)))
}

/// The "nayaka" MCP server in ACP form.
pub fn mcp_server(program: &(String, Vec<String>), url: &str, token: &str, from: &str, agents: &[(String, String)]) -> Value {
    let all: Vec<String> = agents.iter().map(|(id, name)| format!("{id}={name}")).collect();
    json!({
        "name": "nayaka",
        "command": program.0,
        "args": program.1,
        "env": [
            { "name": "ARUNIK_URL", "value": url },
            { "name": "ARUNIK_TOKEN", "value": token },
            { "name": "ARUNIK_FROM", "value": from },
            { "name": "ARUNIK_AGENTS", "value": all.join(";") },
        ],
    })
}

/// Text of an answer from the hub, or its error.
pub(crate) fn outcome(id: &str, r: &Value) -> Result<String> {
    match text(r, "status") {
        Some("done") => Ok(text(r, "result").unwrap_or_default().into()),
        Some("failed") => Err(format!("The delegated task failed: {}", text(r, "error").unwrap_or("unknown error"))),
        _ => Ok(format!("Task {id} is still running ({} s so far). Call wait_for_task with id \"{id}\" to keep waiting.", r["seconds"])),
    }
}
