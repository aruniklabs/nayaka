//! Agents over SSH: the ACP agent runs on another computer and talks through ssh stdin/stdout.
//! Login uses the user's own key or ssh-agent; BatchMode never asks for a password and Nayaka stores none.

use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub struct SshAgent {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
}

fn valid_host(h: &str) -> bool {
    if let Some(v6) = h.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
        return !v6.is_empty() && v6.bytes().all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.');
    }
    h.len() <= 253 && h.starts_with(|c: char| c.is_ascii_alphanumeric()) && h.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn valid_user(u: &str) -> bool {
    u.len() <= 64 && u.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && u.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

/// Quotes one word for the POSIX shell on the remote computer.
pub fn sh_quote(s: &str) -> String {
    if !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_@%+=:,./-".contains(&b)) {
        return s.to_string();
    }
    format!("'{}'", s.replace('\'', "'\\''"))
}

pub fn build_ssh_agent(input: &Value) -> Result<SshAgent, String> {
    let i = input.as_object().ok_or("Invalid SSH data.")?;
    let line = |key: &str, label: &str, max: usize| -> Result<String, String> {
        let s = match i.get(key) {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) => s.trim().to_string(),
            Some(v) => v.to_string(),
        };
        if crate::text::len16(&s) > max || s.contains(['\r', '\n', '\0']) {
            return Err(format!("{label} is invalid."));
        }
        Ok(s)
    };
    let name = line("name", "Name", 40)?;
    if name.is_empty() {
        return Err("Agent name is required.".into());
    }
    let host = line("host", "Server address", 253)?;
    if !valid_host(&host) {
        return Err("Invalid server address (e.g. server.example.com or 192.168.1.10).".into());
    }
    let user = line("user", "Username", 64)?;
    if !user.is_empty() && !valid_user(&user) {
        return Err("Invalid username.".into());
    }
    const PORT: &str = "Port must be a number from 1 to 65535.";
    let port = match line("port", "Port", 20).map_err(|_| PORT)?.as_str() {
        "" => None,
        p => Some(p.parse::<u16>().ok().filter(|p| *p > 0).ok_or(PORT)?),
    };
    let identity = line("identity", "Key file", 500)?;
    if identity.starts_with('-') {
        return Err("Invalid key file.".into());
    }
    let remote_dir = line("remoteDir", "Remote folder", 500)?;
    let command = line("remoteCommand", "Agent command", 500)?;
    let words: Vec<String> = command.split_whitespace().map(sh_quote).collect();
    if words.is_empty() {
        return Err("Enter the agent command on the remote machine, e.g. claude-code-acp.".into());
    }

    let mut args: Vec<String> = ["-T", "-o", "BatchMode=yes", "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=4"].map(String::from).into();
    if let Some(p) = port {
        args.extend(["-p".into(), p.to_string()]);
    }
    if !identity.is_empty() {
        args.extend(["-i".into(), identity, "-o".into(), "IdentitiesOnly=yes".into()]);
    }
    // "--" keeps the address from being read as an ssh option.
    args.extend(["--".into(), if user.is_empty() { host } else { format!("{user}@{host}") }]);
    let cd = if remote_dir.is_empty() { String::new() } else { format!("cd {} && ", sh_quote(&remote_dir)) };
    args.push(format!("{cd}exec {}", words.join(" ")));
    Ok(SshAgent { name, command: "ssh".into(), args })
}
