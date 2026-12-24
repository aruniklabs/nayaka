//! The MCP server (stdio) that an agent runs to hand tasks to other agents. It only passes the calls on to Nayaka.
//! The app runs it from its own program, see `Options::delegate`.
//! Variables: ARUNIK_URL, ARUNIK_TOKEN, ARUNIK_AGENTS ("codex=Codex;claude=Claude Code").

use std::io::{BufRead, Read, Write};
use std::net::TcpStream;
use std::sync::Arc;

use nayaka_data::util::{Result, js_string, text};
use serde_json::{Value, json};

use crate::delegation::outcome;

struct Server {
    /// "127.0.0.1:1234"
    address: String,
    token: String,
    agents: Vec<(String, String)>,
}

/// Answers on stdout until stdin closes.
pub fn run() {
    let var = |name: &str| std::env::var(name).unwrap_or_default();
    let server = Arc::new(Server {
        address: var("ARUNIK_URL").trim_start_matches("http://").trim_end_matches('/').into(),
        token: var("ARUNIK_TOKEN"),
        agents: var("ARUNIK_AGENTS").split(';').filter(|p| !p.is_empty()).map(|p| p.split_once('=').unwrap_or((p, ""))).map(|(a, b)| (a.into(), b.into())).collect(),
    });
    for line in std::io::stdin().lock().split(b'\n') {
        let Ok(line) = line else { break };
        // A broken line is skipped.
        let Ok(msg) = serde_json::from_slice::<Value>(&line) else { continue };
        let Some(id) = msg.get("id").filter(|i| !i.is_null()).cloned() else { continue };
        let server = server.clone();
        // A task can take long; other messages are answered in the meantime.
        std::thread::spawn(move || {
            let mut reply = json!({ "jsonrpc": "2.0", "id": id });
            match server.handle(&msg) {
                Ok(v) => reply["result"] = v,
                Err(message) => reply["error"] = json!({ "code": -32601, "message": message }),
            }
            let mut out = std::io::stdout().lock();
            let _ = writeln!(out, "{reply}").and_then(|()| out.flush());
        });
    }
}

impl Server {
    fn handle(&self, msg: &Value) -> Result<Value> {
        let params = &msg["params"];
        Ok(match text(msg, "method").unwrap_or_default() {
            "initialize" => json!({
                "protocolVersion": text(params, "protocolVersion").unwrap_or("2025-06-18"),
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "nayaka", "version": env!("CARGO_PKG_VERSION") },
            }),
            "ping" => json!({}),
            "tools/list" => self.tools(),
            "tools/call" => match self.call(text(params, "name").unwrap_or_default(), &params["arguments"]) {
                Ok(t) => json!({ "content": [{ "type": "text", "text": t }] }),
                Err(t) => json!({ "content": [{ "type": "text", "text": t }], "isError": true }),
            },
            other => return Err(format!("Method not found: {other}")),
        })
    }

    fn tools(&self) -> Value {
        let ids: Vec<&str> = self.agents.iter().map(|(id, _)| id.as_str()).collect();
        let all: Vec<String> = self.agents.iter().map(|(id, name)| format!("{id} ({name})")).collect();
        let all = if all.is_empty() { "none".into() } else { all.join(", ") };
        json!({ "tools": [
            {
                "name": "delegate_task",
                "description": format!(
                    "Ask another coding agent running in the same app and the same project folder to do a task, and get its final answer. \
                     Use it for a second opinion, a review of your changes, or an independent sub-task. The other agent cannot see this conversation, \
                     so write a complete, self-contained task (goal, relevant files, constraints, what to report back). \
                     Available agents: {all}. \
                     If the task is still running after about 45 seconds, this returns a task id; then call wait_for_task with it until it finishes."
                ),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "agent": { "type": "string", "enum": ids, "description": "Which agent should do the task." },
                        "task": { "type": "string", "description": "The full task description." },
                    },
                    "required": ["agent", "task"],
                },
            },
            {
                "name": "wait_for_task",
                "description": "Wait (up to about 45 seconds) for a task started with delegate_task, and return its answer if it has finished.",
                "inputSchema": { "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] },
            },
        ] })
    }

    fn call(&self, name: &str, args: &Value) -> Result<String> {
        let id = match name {
            "delegate_task" => js_string(&self.post("/start", json!({ "agent": args["agent"], "task": args["task"] }))?["id"]),
            "wait_for_task" => args.get("id").map(js_string).unwrap_or_default(),
            _ => return Err(format!("Unknown tool: {name}")),
        };
        outcome(&id, &self.post("/wait", json!({ "id": id }))?)
    }

    fn post(&self, path: &str, mut body: Value) -> Result<Value> {
        body["token"] = self.token.clone().into();
        let body = body.to_string();
        let talk = || {
            let mut s = TcpStream::connect(&self.address)?;
            write!(s, "POST {path} HTTP/1.1\r\nhost: {}\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}", self.address, body.len())?;
            let mut raw = vec![];
            s.read_to_end(&mut raw)?;
            Ok::<_, std::io::Error>(String::from_utf8_lossy(&raw).into_owned())
        };
        let raw = talk().map_err(|e| format!("Nayaka is not reachable: {e}"))?;
        let status = raw.split(' ').nth(1).unwrap_or("0").to_owned();
        let v: Value = raw.split_once("\r\n\r\n").and_then(|(_, b)| serde_json::from_str(b).ok()).ok_or(format!("Bad response (HTTP {status})"))?;
        if status == "200" { Ok(v) } else { Err(text(&v, "error").map_or(format!("HTTP {status}"), Into::into)) }
    }
}
