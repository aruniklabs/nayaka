//! The `nayaka` command: controls a running app over the local socket.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;

use nayaka_data::util::{Result, now_ms, parse_json, read_json, resolve, text, whole};
use serde_json::{Value, json};

const HELP: &str = "nayaka: control Nayaka from the terminal

  nayaka list                          list sessions
  nayaka send <key> <text...> [--no-wait]
                                           send a prompt; --no-wait returns immediately
  nayaka cancel <key>                  stop the agent
  nayaka wait <key> [--output TEXT] [--timeout SECONDS]
                                           wait until the agent is ready, asks permission, or output contains TEXT
  nayaka run <agent> <text...> [--cwd FOLDER] [--worktree]
                                           start a new session (agent: claude, codex, antigravity, opencode, deepseek, pi)
  nayaka pair                          one-time link to open Nayaka from your phone
  nayaka ping                          check the connection";

pub const COMMANDS: [&str; 8] = ["list", "send", "cancel", "wait", "run", "pair", "ping", "help"];

/// What the command prints and how it ends.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Done {
    pub out: String,
    pub error: String,
    pub code: i32,
}

fn wrong(error: impl Into<String>, code: i32) -> Done {
    Done { error: error.into(), code, ..Default::default() }
}

fn call(info: &Path, mut request: Value) -> Result<Value> {
    let v = read_json(info).map_err(|_| "Nayaka is not running (or remote control is disabled).")?;
    let gone = |_| "Cannot connect to Nayaka. Make sure the app is running.".to_owned();
    request["token"] = v["token"].clone();
    let address = text(&v, "address").unwrap_or_default();
    #[cfg(unix)]
    let stream = std::os::unix::net::UnixStream::connect(address).map_err(gone)?;
    #[cfg(not(unix))]
    let stream = std::fs::File::options().read(true).write(true).open(address).map_err(gone)?;
    (&stream).write_all(format!("{request}\n").as_bytes()).map_err(gone)?;
    let mut line = String::new();
    BufReader::new((&stream).take(16 * 1024 * 1024)).read_line(&mut line).map_err(gone)?;
    parse_json(&line).map_err(|_| "Invalid reply.".into())
}

/// `args` without the name of the program.
pub fn run(args: &[String], info: &Path, cwd: &Path) -> Done {
    let (cmd, rest) = args.split_first().map_or(("", args), |(c, r)| (c.as_str(), r));
    let request = match cmd {
        "list" | "ping" | "pair" => json!({ "cmd": cmd }),
        "cancel" if rest.len() == 1 => json!({ "cmd": cmd, "key": rest[0] }),
        "send" if rest.len() >= 2 => {
            let no_wait = rest.last().is_some_and(|l| l == "--no-wait");
            let words = &rest[1..rest.len() - usize::from(no_wait)];
            if words.is_empty() {
                return wrong("Error: prompt text is empty.", 2);
            }
            json!({ "cmd": cmd, "key": rest[0], "text": words.join(" "), "noWait": no_wait })
        }
        "wait" if !rest.is_empty() => {
            let mut r = json!({ "cmd": cmd, "key": rest[0], "timeoutMs": 120_000 });
            let mut left = rest[1..].iter();
            while let Some(a) = left.next() {
                match (a.as_str(), left.next()) {
                    ("--output", Some(t)) => r["output"] = t.clone().into(),
                    ("--timeout", Some(t)) => match t.parse::<f64>().ok().filter(|t| (0.0..=600.0).contains(t)) {
                        Some(t) => r["timeoutMs"] = whole(&(t * 1000.0).round().into()),
                        None => return wrong("Error: --timeout must be 0-600 seconds.", 2),
                    },
                    _ => return wrong(format!("Error: unknown argument: {a}"), 2),
                }
            }
            r
        }
        "run" if rest.len() >= 2 => {
            let (mut words, mut folder, mut worktree) = (vec![], cwd.to_path_buf(), false);
            let mut left = rest[1..].iter();
            while let Some(a) = left.next() {
                match a.as_str() {
                    "--cwd" => match left.next() {
                        Some(f) => folder = resolve(cwd, f),
                        None => return wrong("Error: --cwd needs a folder.", 2),
                    },
                    "--worktree" => worktree = true,
                    _ => words.push(a.as_str()),
                }
            }
            json!({ "cmd": cmd, "agent": rest[0], "cwd": folder, "prompt": words.join(" "), "worktree": worktree })
        }
        _ => return Done { out: HELP.into(), code: if ["", "help"].contains(&cmd) { 0 } else { 2 }, ..Default::default() },
    };
    let reply = match call(info, request) {
        Ok(r) => r,
        Err(e) => return wrong(e, 1),
    };
    if reply["ok"] != true {
        return wrong(format!("Error: {}", text(&reply, "error").unwrap_or_default()), 1);
    }
    let data = &reply["data"];
    let mut done = Done::default();
    done.out = match cmd {
        "list" => {
            let own = |s: &Value| ["key", "state", "agent", "title", "cwd"].map(|k| text(s, k).unwrap_or_default().to_owned()).join("\t");
            let rows: Vec<String> = data.as_array().into_iter().flatten().map(own).collect();
            if rows.is_empty() { "No sessions yet.".into() } else { rows.join("\n") }
        }
        "wait" => {
            let reason = text(data, "reason").unwrap_or_default();
            done.code = i32::from(reason == "timeout");
            match reason {
                "idle" => "Agent is ready.",
                "output" => "Output text found.",
                "permission" => "Agent is waiting for permission.",
                "closed" => "Session is closed.",
                "timeout" => "Timed out.",
                other => other,
            }
            .into()
        }
        "pair" => {
            let left = data["expiresAt"].as_u64().unwrap_or(0).saturating_sub(now_ms()).div_ceil(1000);
            let mut all: Vec<String> = data["urls"].as_array().into_iter().flatten().filter_map(|u| Some(u.as_str()?.to_owned())).collect();
            all.push(format!("Valid for {left} seconds, one use only."));
            all.join("\n")
        }
        _ => "OK".into(),
    };
    done
}
