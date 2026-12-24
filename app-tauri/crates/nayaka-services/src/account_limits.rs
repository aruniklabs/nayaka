//! What is left of the subscription limits, asked from the programs of the agents. No message goes to a model.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use nayaka_data::registry::Env;
use nayaka_data::util::{Result, js_string, list, parse_json, text};
use nayaka_git::exec::hide_window;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};

use crate::usage_history::{Limit, time_of};

pub const WAIT: Duration = Duration::from_secs(20);
const MAX_OUTPUT: u64 = 1024 * 1024;

fn reset(v: &Value) -> Option<i64> {
    time_of(v).map(|t| t.timestamp_millis())
}

/// The 5-hour and weekly limit in the answer of Claude Code; empty for an account without a subscription.
pub fn claude_limits_from(v: &Value) -> Vec<Limit> {
    let one = |(key, window_minutes): (&str, u64)| {
        let w = &v["rate_limits"][key];
        let percent = w["utilization"].as_f64().filter(|p| (0.0..=100.0).contains(p))?;
        Some(Limit { percent, window_minutes, resets_at: reset(&w["resets_at"]), group: None })
    };
    [("five_hour", 300), ("seven_day", 10_080)].into_iter().filter_map(one).collect()
}

/// The limits in `agy usage --json`. Unknown windows are left out.
pub fn antigravity_limits_from(v: &Value) -> Vec<Limit> {
    let mut out = vec![];
    for g in list(&v["command"]["data"], "groups") {
        for b in list(g, "buckets") {
            let window_minutes = match js_string(&b["window"]).as_str() {
                "weekly" => 10_080,
                "daily" => 1440,
                "5h" | "five_hour" | "5_hour" => 300,
                _ => continue,
            };
            let Some(left) = b["remaining_fraction"].as_f64().filter(|l| (0.0..=1.0).contains(l)) else { continue };
            let group = text(g, "name").filter(|n| !n.is_empty()).map(Into::into);
            out.push(Limit { percent: (1.0 - left) * 100.0, window_minutes, resets_at: reset(&b["reset_time"]), group });
        }
    }
    out
}

fn command(program: &str, args: &[&str], env: &Env, cwd: &Path) -> Command {
    let mut cmd = Command::new(program);
    cmd.args(args).current_dir(cwd).env_clear().envs(env);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    hide_window(&mut cmd);
    cmd
}

/// Asks Claude Code the way its SDK does: control messages over stdin. Settings, hooks and MCP servers of the user are
/// not loaded and nothing is saved.
pub async fn read_claude(program: &str, env: &Env, cwd: &Path, wait: Duration) -> Result<Vec<Limit>> {
    let args = [
        "--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--setting-sources", "", "--strict-mcp-config",
        "--no-session-persistence",
    ];
    let mut child = command(program, &args, env, cwd).spawn().map_err(|e| e.to_string())?;
    let done = tokio::time::timeout(wait, ask_claude(&mut child)).await;
    let _ = child.kill().await;
    done.unwrap_or(Err("Claude Code did not report its limits in time.".into()))
}

async fn ask_claude(child: &mut Child) -> Result<Vec<Limit>> {
    let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else { return Err("no pipe".into()) };
    let mut lines = BufReader::new(stdout.take(16 * MAX_OUTPUT)).lines();
    for (id, request) in [("nayaka-1", json!({ "subtype": "initialize" })), ("nayaka-2", json!({ "subtype": "get_usage" }))] {
        let line = json!({ "type": "control_request", "request_id": id, "request": request }).to_string() + "\n";
        stdin.write_all(line.as_bytes()).await.map_err(|e| e.to_string())?;
        stdin.flush().await.map_err(|e| e.to_string())?;
        loop {
            let line = lines.next_line().await.map_err(|e| e.to_string())?.ok_or("Claude Code stopped before it answered.")?;
            let Ok(v) = parse_json(&line) else { continue };
            let r = &v["response"];
            if v["type"] != "control_response" || r["request_id"] != id {
                continue;
            }
            if r["subtype"] == "error" {
                return Err(text(r, "error").unwrap_or("Claude Code refused the question.").into());
            }
            if id == "nayaka-2" {
                return Ok(claude_limits_from(&r["response"]));
            }
            break;
        }
    }
    Ok(vec![])
}

/// The command of Antigravity for this; it fails when nobody is signed in.
pub async fn read_antigravity(program: &str, env: &Env, cwd: &Path, wait: Duration) -> Result<Vec<Limit>> {
    let work = async {
        let mut child = command(program, &["usage", "--json"], env, cwd).spawn().map_err(|e| e.to_string())?;
        drop(child.stdin.take());
        let mut out = vec![];
        if let Some(stdout) = child.stdout.take() {
            stdout.take(MAX_OUTPUT).read_to_end(&mut out).await.map_err(|e| e.to_string())?;
        }
        let status = child.wait().await.map_err(|e| e.to_string())?;
        if !status.success() {
            return Err("Antigravity did not report its limits.".into());
        }
        Ok(antigravity_limits_from(&parse_json(&String::from_utf8_lossy(&out))?))
    };
    tokio::time::timeout(wait, work).await.unwrap_or(Err("Antigravity did not report its limits in time.".into()))
}
