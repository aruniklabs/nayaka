//! Reads old sessions of Claude Code (`~/.claude/projects/<folder>/<id>.jsonl`) and Codex
//! (`~/.codex/sessions/…/rollout-*.jsonl`), so they can go on in Nayaka. The original files are only read.

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::UNIX_EPOCH;

use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};

use crate::registry::Env;
use crate::util::{Result, cut16, io_text, js_string, len16, list, parse_json, read, resolve, squeeze, text, trim, truthy, whole};

const MAX_FILE: u64 = 50 * 1024 * 1024;
const MAX_TEXT: usize = 20_000;
const HEAD: u64 = 256 * 1024;
pub const LIMIT: usize = 150;

/// One request with its answer.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Turn {
    pub request: String,
    pub response: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub incomplete: Option<&'static str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<String>,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Parsed {
    pub id: String,
    pub cwd: String,
    pub history: Vec<Turn>,
}

fn base(env: &Env, home: &Path, key: &str, name: &str) -> PathBuf {
    env.get(key).filter(|v| !v.is_empty()).map_or_else(|| home.join(name), PathBuf::from)
}

pub fn claude_dir(env: &Env, home: &Path) -> PathBuf {
    base(env, home, "CLAUDE_CONFIG_DIR", ".claude").join("projects")
}

pub fn codex_dir(env: &Env, home: &Path) -> PathBuf {
    base(env, home, "CODEX_HOME", ".codex").join("sessions")
}

/// Damaged lines (a file that was cut off) are skipped.
fn rows(text: &str) -> impl Iterator<Item = Value> {
    text.split('\n').filter(|l| !trim(l).is_empty()).filter_map(|l| parse_json(l).ok()).filter(|v| v.is_object() || v.is_array())
}

fn clip(s: String) -> String {
    if len16(&s) > MAX_TEXT { format!("{}…", cut16(&s, MAX_TEXT)) } else { s }
}

fn find(re: &'static LazyLock<Regex>, s: &str) -> Option<String> {
    re.captures(s).map(|m| trim(&m[1]).to_owned())
}

fn pattern(re: &str) -> Regex {
    Regex::new(re).expect("pattern is valid")
}

/// What the user wrote, without the parts an agent adds. None when it is not a message of the user.
fn user_text(raw: &str) -> Option<String> {
    static NAME: LazyLock<Regex> = LazyLock::new(|| pattern("<command-name>([^<]+)</command-name>"));
    static ARGS: LazyLock<Regex> = LazyLock::new(|| pattern("(?s)<command-args>(.*?)</command-args>"));
    static ADDED: LazyLock<Regex> =
        LazyLock::new(|| pattern("^<(local-command-|environment_context|user_instructions|system-reminder|command-message)"));
    let t = trim(raw);
    if let Some(name) = find(&NAME, t) {
        let args = find(&ARGS, t).filter(|a| !a.is_empty());
        return Some(args.map_or(name.clone(), |a| format!("{name} {a}")));
    }
    (!t.is_empty() && !ADDED.is_match(t) && !t.starts_with("Caveat:")).then(|| t.to_owned())
}

fn tool_label(name: &str, input: &Value) -> String {
    let hint = ["file_path", "path", "command", "pattern", "url", "description"].iter().find_map(|k| input.get(k).filter(|v| !v.is_null()));
    let hint = match hint {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(" "),
        _ => String::new(),
    };
    if hint.is_empty() { name.into() } else { format!("{name} {}", cut16(&hint, 120)) }
}

#[derive(Default)]
struct Builder {
    history: Vec<Turn>,
    tools: Vec<String>,
}

impl Builder {
    fn user(&mut self, texts: Vec<String>) {
        if !texts.is_empty() {
            self.flush();
            self.history.push(Turn { request: clip(texts.join("\n\n")), ..Default::default() });
        }
    }
    fn agent(&mut self, text: &str) {
        let text = trim(text);
        if let Some(last) = self.history.last_mut().filter(|_| !text.is_empty()) {
            last.response = clip(if last.response.is_empty() { text.into() } else { format!("{}\n\n{text}", last.response) });
        }
    }
    fn tool(&mut self, label: String) {
        if !self.history.is_empty() {
            self.tools.push(label);
        }
    }
    /// A turn without a text answer keeps its tool steps, so a new agent knows what was done.
    fn flush(&mut self) {
        let mut tools = std::mem::take(&mut self.tools);
        if let Some(last) = self.history.last_mut().filter(|l| l.response.is_empty() && !tools.is_empty()) {
            last.incomplete = Some("no text reply");
            last.tools = tools.split_off(tools.len().saturating_sub(30));
        }
    }
    fn done(mut self, id: String, cwd: String) -> Parsed {
        self.flush();
        Parsed { id, cwd, history: self.history }
    }
}

fn first(slot: &mut String, v: &Value, key: &str) {
    if slot.is_empty() {
        *slot = text(v, key).unwrap_or_default().into();
    }
}

pub fn parse_claude(all: &str) -> Parsed {
    let mut b = Builder::default();
    let (mut id, mut cwd) = (String::new(), String::new());
    for o in rows(all) {
        first(&mut id, &o, "sessionId");
        first(&mut cwd, &o, "cwd");
        if truthy(o.get("isSidechain")) || truthy(o.get("isMeta")) {
            continue;
        }
        let content = &o["message"]["content"];
        let whole_text = content.as_str().map(|t| vec![json!({ "type": "text", "text": t })]);
        let parts = whole_text.as_deref().unwrap_or(content.as_array().map_or(&[], Vec::as_slice));
        let texts = |p: &Value| if p["type"] == "text" { text(p, "text").map(str::to_owned) } else { None };
        match text(&o, "type") {
            Some("user") => b.user(parts.iter().filter_map(texts).filter_map(|t| user_text(&t)).collect()),
            Some("assistant") => {
                for p in parts {
                    if let Some(t) = texts(p) {
                        b.agent(&t);
                    } else if let (true, Some(name)) = (p["type"] == "tool_use", text(p, "name")) {
                        b.tool(tool_label(name, &p["input"]));
                    }
                }
            }
            _ => {}
        }
    }
    b.done(id, cwd)
}

/// Both the new form (with `payload`) and the old one.
pub fn parse_codex(all: &str) -> Parsed {
    static CWD: LazyLock<Regex> = LazyLock::new(|| pattern("<cwd>([^<]+)</cwd>"));
    let mut b = Builder::default();
    let (mut id, mut cwd) = (String::new(), String::new());
    for o in rows(all) {
        let item = o.get("payload").filter(|p| p.is_object()).unwrap_or(&o);
        let kind = text(&o, "type").unwrap_or_default();
        if kind == "session_meta" || (!truthy(o.get("type")) && o["id"].is_string() && !truthy(item.get("type"))) {
            first(&mut id, item, "id");
            first(&mut cwd, item, "cwd");
            continue;
        }
        if kind == "event_msg" || kind == "turn_context" {
            first(&mut cwd, item, "cwd");
            continue;
        }
        match text(item, "type") {
            Some("message") => {
                let texts = list(item, "content").iter().filter_map(|p| text(p, "text"));
                match text(item, "role") {
                    Some("user") => {
                        let texts: Vec<&str> = texts.collect();
                        for t in &texts {
                            if cwd.is_empty() {
                                cwd = find(&CWD, t).unwrap_or_default();
                            }
                        }
                        b.user(texts.into_iter().filter_map(user_text).collect());
                    }
                    Some("assistant") => texts.for_each(|t| b.agent(t)),
                    _ => {}
                }
            }
            Some("function_call") => {
                if let Some(name) = text(item, "name") {
                    let args = item["arguments"].as_str().and_then(|a| parse_json(a).ok());
                    b.tool(tool_label(name, args.as_ref().unwrap_or(&item["arguments"])));
                }
            }
            Some("local_shell_call") => b.tool(tool_label("shell", &item["action"])),
            _ => {}
        }
    }
    b.done(id, cwd)
}

fn walk(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        match e.file_type() {
            Ok(t) if t.is_dir() && depth > 0 => walk(&e.path(), depth - 1, out),
            Ok(t) if t.is_file() && e.file_name().to_string_lossy().ends_with(".jsonl") => out.push(e.path()),
            _ => {}
        }
    }
}

fn parse(agent: &str, all: &str) -> Parsed {
    if agent == "claude" { parse_claude(all) } else { parse_codex(all) }
}

/// Old sessions on this computer, newest first.
pub fn list_foreign(env: &Env, home: &Path, limit: usize) -> Vec<Value> {
    let mut files: Vec<(f64, u64, PathBuf, &str)> = vec![];
    for (agent, dir, depth) in [("claude", claude_dir(env, home), 1), ("codex", codex_dir(env, home), 4)] {
        let mut found = vec![];
        walk(&dir, depth, &mut found);
        for f in found {
            let Ok(m) = fs::metadata(&f) else { continue };
            let at = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).unwrap_or_default();
            if m.len() > 0 {
                files.push((at.as_secs() as f64 * 1000.0 + f64::from(at.subsec_nanos()) / 1e6, m.len(), f, agent));
            }
        }
    }
    files.sort_by(|a, b| b.0.total_cmp(&a.0));
    let view = |(at, bytes, file, agent): (f64, u64, PathBuf, &str)| {
        let mut head = vec![];
        // The last line can be cut off; the parser skips it.
        File::open(&file).ok()?.take(HEAD).read_to_end(&mut head).ok()?;
        let p = parse(agent, &String::from_utf8_lossy(&head));
        // Without a request it is an empty session or one of a sub-agent.
        let title = squeeze(&p.history.first()?.request, " ");
        let id = if p.id.is_empty() { file.file_stem()?.to_string_lossy().into_owned() } else { p.id };
        Some(json!({
            "agent": agent, "id": id, "file": file.to_string_lossy(), "cwd": p.cwd, "title": cut16(&title, 100), "updatedAt": whole(&json!(at)), "bytes": bytes,
        }))
    };
    files.into_iter().filter_map(view).take(limit).collect()
}

/// One whole session. The file must be in the session folder of that agent.
pub fn read_foreign(file: &str, agent: &str, env: &Env, home: &Path) -> Result<Parsed> {
    let root = resolve(&if agent == "claude" { claude_dir(env, home) } else { codex_dir(env, home) }, "");
    let abs = resolve(&root, file);
    if !Path::new(file).is_absolute() || abs == root || !abs.starts_with(&root) || !file.ends_with(".jsonl") {
        return Err("Session file isn't in the agent's session folder.".into());
    }
    if fs::metadata(&abs).map_err(|e| io_text(&e, &abs))?.len() > MAX_FILE {
        return Err("Session file is over 50 MB.".into());
    }
    let parsed = parse(agent, &read(&abs)?);
    if parsed.history.is_empty() { Err("This session has no conversation.".into()) } else { Ok(parsed) }
}
