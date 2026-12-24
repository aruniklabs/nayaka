//! Finds programs the way a terminal does, for Windows, macOS and Linux.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use nayaka_data::registry::Env;
use nayaka_data::util::Result;
use tokio::io::AsyncReadExt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Windows,
    Mac,
    Linux,
}

impl Platform {
    pub const HERE: Platform = if cfg!(windows) {
        Platform::Windows
    } else if cfg!(target_os = "macos") {
        Platform::Mac
    } else {
        Platform::Linux
    };
}

#[derive(Debug, Clone, PartialEq)]
pub struct Resolved {
    pub command: String,
    pub args: Vec<String>,
    /// Set when an agent may not be able to run the command directly (a .cmd file on Windows).
    pub warning: Option<String>,
}

/// Where programs are looked for. Tests give another system and another set of files.
#[derive(Clone, Copy)]
pub struct Finder<'a> {
    pub env: &'a Env,
    pub platform: Platform,
    pub exists: &'a dyn Fn(&str) -> bool,
}

pub fn is_file(p: &str) -> bool {
    Path::new(p).is_file()
}

/// A .cmd or .bat file, which only cmd.exe can run.
pub fn is_batch(platform: Platform, p: &str) -> bool {
    let p = p.to_ascii_lowercase();
    platform == Platform::Windows && (p.ends_with(".cmd") || p.ends_with(".bat"))
}

pub fn args(all: &[&str]) -> Vec<String> {
    all.iter().map(|a| a.to_string()).collect()
}

impl<'a> Finder<'a> {
    pub fn here(env: &'a Env) -> Self {
        Finder { env, platform: Platform::HERE, exists: &is_file }
    }

    pub fn join(&self, parts: &[&str]) -> String {
        let sep = if self.platform == Platform::Windows { '\\' } else { '/' };
        let mut out = String::new();
        for p in parts {
            if !out.is_empty() && !out.ends_with(sep) {
                out.push(sep);
            }
            out.push_str(p);
        }
        out
    }

    fn path_var(&self) -> &str {
        let win = self.platform == Platform::Windows;
        self.env.iter().find(|(k, _)| *k == "PATH" || (win && k.eq_ignore_ascii_case("path"))).map_or("", |(_, v)| v)
    }

    /// Full path of a command name on PATH, or of a full path that exists.
    pub fn resolve(&self, command: &str, args: Vec<String>) -> Result<Resolved> {
        let win = self.platform == Platform::Windows;
        let name = command.trim();
        if name.is_empty() {
            return Err("MCP server command is empty.".into());
        }
        let drive = win && matches!(name.as_bytes(), [d, b':', b'\\' | b'/', ..] if d.is_ascii_alphabetic());
        let found = if drive || name.starts_with('/') || (win && name.starts_with('\\')) {
            Some(name.to_owned()).filter(|n| (self.exists)(n)).ok_or(format!("Command not found: {name}"))?
        } else if name.contains('/') || (win && name.contains('\\')) {
            return Err(format!("Write the command as a name only (e.g. \"npx\") or a full path, not a relative path: {name}"));
        } else {
            self.on_path(name).ok_or(format!("Command \"{name}\" was not found in PATH. Install it first, or write its full path."))?
        };
        if !is_batch(self.platform, &found) {
            return Ok(Resolved { command: found, args, warning: None });
        }
        // npx.cmd and npm.cmd only start node.exe with a script, so that is run directly.
        let at = found.rfind(['\\', '/']).map_or(0, |i| i + 1);
        let (dir, base) = (found[..at].trim_end_matches(['\\', '/']), &found[at..]);
        let script = match base.to_ascii_lowercase().as_str() {
            "npx.cmd" => Some("npx-cli.js"),
            "npm.cmd" => Some("npm-cli.js"),
            _ => None,
        };
        if let Some(script) = script {
            let node = self.join(&[dir, "node.exe"]);
            let cli = self.join(&[dir, "node_modules", "npm", "bin", script]);
            if (self.exists)(&node) && (self.exists)(&cli) {
                return Ok(Resolved { command: node, args: [vec![cli], args].concat(), warning: None });
            }
        }
        let warning = format!(
            "{base} is a .cmd/.bat script. Some agents cannot run it directly; if this server fails, replace it with the path to its .exe file."
        );
        Ok(Resolved { command: found, args, warning: Some(warning) })
    }

    fn on_path(&self, name: &str) -> Option<String> {
        let win = self.platform == Platform::Windows;
        let exts: Vec<&str> = if win && !name.trim_start_matches('.').contains('.') {
            self.env.get("PATHEXT").map_or(".COM;.EXE;.BAT;.CMD", String::as_str).split(';').filter(|e| !e.is_empty()).collect()
        } else {
            vec![""]
        };
        let dirs = self.path_var().split(if win { ';' } else { ':' }).filter(|d| !d.is_empty());
        dirs.flat_map(|dir| exts.iter().map(move |e| self.join(&[dir, &format!("{name}{e}")]))).find(|c| (self.exists)(c))
    }

    /// An agent program the user installed: the override variable, PATH, then the usual install folders. An app opened
    /// from the menu or Finder does not always get the PATH of the terminal.
    pub fn program(&self, bin: &str, override_var: &str, home: &str) -> Option<String> {
        if let Some(p) = self.env.get(override_var).map(|p| p.trim()).filter(|p| !p.is_empty()) {
            return (self.exists)(p).then(|| p.to_owned());
        }
        if let Some(p) = self.on_path(bin) {
            return Some(p);
        }
        let dot = format!(".{bin}");
        let candidates = if self.platform == Platform::Windows {
            let exe = format!("{bin}.exe");
            let local = self.env.get("LOCALAPPDATA").filter(|l| !l.is_empty()).cloned().unwrap_or_else(|| self.join(&[home, "AppData", "Local"]));
            vec![
                self.join(&[&local, bin, "bin", &exe]),
                self.join(&[home, &dot, "bin", &exe]),
                self.join(&[&local, "Programs", bin, &exe]),
                self.join(&[home, ".local", "bin", &exe]),
            ]
        } else {
            vec![
                self.join(&[home, ".local", "bin", bin]),
                self.join(&[home, &dot, "bin", bin]),
                format!("/opt/homebrew/bin/{bin}"),
                format!("/usr/local/bin/{bin}"),
            ]
        };
        candidates.into_iter().find(|c| (self.exists)(c))
    }
}

/// Shell for a session terminal. macOS terminals start a login shell; that is where PATH gets set up.
pub fn terminal_shell(env: &Env, platform: Platform) -> (String, Vec<String>) {
    let shell = |other: &str| env.get("SHELL").filter(|s| !s.is_empty()).cloned().unwrap_or(other.into());
    match platform {
        Platform::Windows => ("powershell.exe".into(), vec![]),
        Platform::Mac => (shell("/bin/zsh"), args(&["-l"])),
        Platform::Linux => (shell("/bin/bash"), vec![]),
    }
}

const PATH_MARK: &str = "__NAYAKA_PATH__";

/// PATH from the user's login shell, followed by the entries the app already had. An app opened from Finder only gets
/// /usr/bin:/bin:/usr/sbin:/sbin. None when nothing needs to change.
pub async fn login_shell_path(env: &Env, platform: Platform, timeout: Duration) -> Option<String> {
    // TERM is set when the app was started from a terminal, which already has the full PATH.
    if platform != Platform::Mac || env.get("TERM").is_some_and(|t| !t.is_empty()) {
        return None;
    }
    let (shell, _) = terminal_shell(env, platform);
    let script = format!("echo {PATH_MARK}; /usr/bin/printenv PATH; echo {PATH_MARK}");
    let mut cmd = tokio::process::Command::new(shell);
    cmd.args(["-ilc", &script]).env_clear().envs(env).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    // What was read before the time limit still counts: a slow exit of the shell does not matter.
    let mut out = vec![];
    let _ = tokio::time::timeout(timeout, stdout.read_to_end(&mut out)).await;
    let out = String::from_utf8_lossy(&out);
    let found = out.split(PATH_MARK).nth(1)?.trim();
    if found.is_empty() {
        return None;
    }
    let mut all: Vec<&str> = vec![];
    for p in found.split(':').chain(env.get("PATH").map_or("", String::as_str).split(':')) {
        if !p.is_empty() && !all.contains(&p) {
            all.push(p);
        }
    }
    Some(all.join(":"))
}
