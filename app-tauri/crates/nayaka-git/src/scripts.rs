//! Project scripts: a setup command that runs in every new working copy (e.g. npm install), and action buttons
//! (e.g. "Test: npm test") that run from a session. Saved per project folder.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::Notify;
use tokio::time::Instant;

use crate::files::{io_text, resolve};
use crate::text::{cut16, tail16};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Action {
    pub name: String,
    pub command: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Scripts {
    /// Runs in a new working copy before the first message goes to the agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<String>,
    pub actions: Vec<Action>,
}

const MAX_ACTIONS: usize = 12;
const MAX_COMMAND: usize = 1000;

/// Reads "Name: command" per line. Lines without a colon are skipped.
pub fn parse_actions(text: &str) -> Vec<Action> {
    let mut out: Vec<Action> = vec![];
    for (name, command) in text.lines().filter_map(|l| l.split_once(':')) {
        let (name, command) = (cut16(name.trim(), 40).0, cut16(command.trim(), MAX_COMMAND).0);
        if !name.is_empty() && !command.is_empty() && !out.iter().any(|a| a.name == name) {
            out.push(Action { name: name.into(), command: command.into() });
        }
        if out.len() >= MAX_ACTIONS {
            break;
        }
    }
    out
}

pub fn clean_scripts(raw: &Value) -> Scripts {
    let setup = cut16(raw["setup"].as_str().unwrap_or_default().trim(), MAX_COMMAND).0;
    let lines: Vec<String> = raw["actions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| Some(format!("{}: {}", a["name"].as_str()?.replace(':', " "), a["command"].as_str()?)))
        .collect();
    Scripts { setup: (!setup.is_empty()).then(|| setup.into()), actions: parse_actions(&lines.join("\n")) }
}

pub struct ScriptStore {
    file: PathBuf,
    data: BTreeMap<String, Scripts>,
}

fn key_of(dir: &Path) -> String {
    let k = resolve(dir, "").to_string_lossy().into_owned();
    if cfg!(windows) { k.to_lowercase() } else { k }
}

impl ScriptStore {
    pub fn new(file: PathBuf) -> Self {
        let raw: BTreeMap<String, Value> = fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        ScriptStore { file, data: raw.iter().map(|(k, v)| (k.clone(), clean_scripts(v))).collect() }
    }

    pub fn get(&self, dir: &Path) -> Scripts {
        self.data.get(&key_of(dir)).cloned().unwrap_or_default()
    }

    pub fn set(&mut self, dir: &Path, scripts: &Value) -> Result<Scripts, String> {
        let clean = clean_scripts(scripts);
        if clean == Scripts::default() {
            self.data.remove(&key_of(dir));
        } else {
            self.data.insert(key_of(dir), clean.clone());
        }
        let text = serde_json::to_string_pretty(&self.data).map_err(|e| e.to_string())?;
        let tmp = self.file.with_extension("json.tmp");
        self.file
            .parent()
            .map_or(Ok(()), fs::create_dir_all)
            .and_then(|()| fs::write(&tmp, text))
            .and_then(|()| fs::rename(&tmp, &self.file))
            .map_err(|e| io_text(&e, &self.file))?;
        Ok(clean)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScriptEnd {
    /// None when it was stopped or could not start.
    pub code: Option<i32>,
    /// The last part of the output.
    pub output: String,
    pub timed_out: bool,
}

const MAX_OUTPUT: usize = 20_000;

fn shell(command: &str) -> Command {
    #[cfg(windows)]
    {
        let mut c = Command::new(std::env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into()));
        c.args(["/d", "/s", "/c"]).raw_arg(format!("\"{command}\""));
        c
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let mut c = Command::new("/bin/sh");
        c.args(["-c", command]);
        // Its own group, so programs started by the script stop with it.
        c.as_std_mut().process_group(0);
        c
    }
}

/// Stops the script and everything it started.
fn stop(pid: u32, force: bool) {
    #[cfg(unix)]
    {
        let signal = if force { libc::SIGKILL } else { libc::SIGTERM };
        // SAFETY: kill takes no pointers; the group was made by `shell`.
        unsafe { libc::kill(-(pid as i32), signal) };
    }
    #[cfg(windows)]
    {
        let _ = force;
        let mut c = Command::new("taskkill");
        c.args(["/pid", &pid.to_string(), "/t", "/f"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        crate::exec::hide_window(&mut c);
        let _ = c.spawn();
    }
}

/// Reads the next piece as text. A character that is cut in half waits for the next piece.
async fn piece(from: &mut (impl AsyncRead + Unpin), held: &mut Vec<u8>) -> Option<String> {
    let mut buf = [0; 8192];
    let n = from.read(&mut buf).await.unwrap_or(0);
    held.extend(&buf[..n]);
    let cut = match std::str::from_utf8(held) {
        Err(e) if n > 0 && e.error_len().is_none() => e.valid_up_to(),
        _ => held.len(),
    };
    let text = String::from_utf8_lossy(&held[..cut]).into_owned();
    held.drain(..cut);
    (n > 0 || !text.is_empty()).then_some(text)
}

/// Runs a command through the shell in `cwd` until it ends, `kill` is notified, or the time is over.
pub async fn run_script(command: &str, cwd: &Path, limit: Duration, kill: Arc<Notify>, on_output: impl Fn(&str)) -> ScriptEnd {
    let mut cmd = shell(command);
    cmd.current_dir(cwd).env("CI", "1").env("FORCE_COLOR", "0").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    crate::exec::hide_window(&mut cmd);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return ScriptEnd { code: None, output: format!("\n{}", io_text(&e, cwd)), timed_out: false },
    };
    let pid = child.id().unwrap_or(0);
    let (mut out, mut err) = (child.stdout.take().expect("piped"), child.stderr.take().expect("piped"));
    let (mut out_held, mut err_held) = (vec![], vec![]);
    let (mut out_open, mut err_open, mut status) = (true, true, None);
    let mut end = ScriptEnd { code: None, output: String::new(), timed_out: false };
    // 0: running, 1: asked to stop, 2: forced to stop.
    let mut stopping = 0;
    let deadline = tokio::time::sleep(limit);
    tokio::pin!(deadline);
    let take = |output: &mut String, text: Option<String>| -> bool {
        let Some(t) = text else { return false };
        output.push_str(&t);
        *output = tail16(output, MAX_OUTPUT).to_string();
        on_output(&t);
        true
    };
    while out_open || err_open || status.is_none() {
        tokio::select! {
            t = piece(&mut out, &mut out_held), if out_open => out_open = take(&mut end.output, t),
            t = piece(&mut err, &mut err_held), if err_open => err_open = take(&mut end.output, t),
            s = child.wait(), if status.is_none() => status = Some(s),
            () = kill.notified(), if stopping == 0 => {
                stopping = 1;
                stop(pid, false);
                deadline.as_mut().reset(Instant::now() + Duration::from_secs(5));
            }
            () = &mut deadline => {
                if stopping == 2 {
                    break; // A program that left the group keeps the output open; the script itself is gone.
                }
                end.timed_out |= stopping == 0;
                stop(pid, stopping == 1);
                stopping += 1;
                deadline.as_mut().reset(Instant::now() + Duration::from_secs(5));
            }
        }
    }
    end.code = status.and_then(Result::ok).and_then(|s| s.code());
    end
}

/// Suggested setup command from what is in the folder (the example in the form).
pub fn suggest_setup(dir: &Path) -> Option<&'static str> {
    const KNOWN: [(&str, &str); 9] = [
        ("pnpm-lock.yaml", "pnpm install"),
        ("yarn.lock", "yarn install"),
        ("bun.lockb", "bun install"),
        ("bun.lock", "bun install"),
        ("package-lock.json", "npm install"),
        ("package.json", "npm install"),
        ("requirements.txt", "pip install -r requirements.txt"),
        ("Cargo.toml", "cargo fetch"),
        ("go.mod", "go mod download"),
    ];
    KNOWN.iter().find(|(file, _)| dir.join(file).exists()).map(|(_, command)| *command)
}
