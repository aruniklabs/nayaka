//! The agents Nayaka knows and how each one is started, logged in and installed. All of them speak ACP over stdio.
//!
//! Nothing is shipped with the app. Antigravity and OpenCode speak ACP themselves. Claude Code and Codex need a small
//! official adapter that runs with the user's own Node.js and starts the user's own `claude` or `codex`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use nayaka_data::registry::Env;
use nayaka_data::util::{self, Result, js_string, len16, list, lock, read_json, text, trim};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::acp::Launch;
use crate::command::{Finder, Platform, args, is_batch, is_file, terminal_shell};

/// Oldest Node.js for npm agents.
pub const MIN_NODE: u32 = 20;
const NODE_HELP: &str = "Install Node.js from https://nodejs.org (LTS version), then reopen Nayaka.";

/// An npm package that makes a command line program speak ACP.
pub struct Adapter {
    package: &'static str,
    // shortcut: an adapter that is already installed is not updated, compare versions when a newer one is needed.
    version: &'static str,
    min_node: u32,
    /// The program of the user that the adapter starts.
    cli: Cli,
}

pub struct Cli {
    bin: &'static str,
    /// Tells the adapter which program to start; the user can set it too.
    path_var: &'static str,
    package: &'static str,
    /// The program inside the npm package on Windows, where npm only makes a .cmd file.
    windows_exe: Option<&'static str>,
    login: &'static [&'static str],
    install: &'static str,
}

pub enum Kind {
    Adapter(&'static Adapter),
    Program { bin: &'static str, path_var: &'static str, args: &'static [&'static str], login: &'static [&'static str] },
    /// Only named in old sessions.
    Retired,
    Custom(Custom),
}

pub struct Agent {
    pub id: String,
    pub name: String,
    pub login_hint: String,
    pub install_hint: String,
    pub kind: Kind,
}

/// An agent the user added, or one from the ACP Registry, as saved in `acp-agents.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Custom {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<Map<String, Value>>,
    /// "node": the command is a JavaScript file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry: Option<Source>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Source {
    pub id: String,
    pub version: String,
}

static CLAUDE: Adapter = Adapter {
    package: "@agentclientprotocol/claude-agent-acp",
    version: "0.115.1",
    min_node: 22,
    cli: Cli {
        bin: "claude",
        path_var: "CLAUDE_CODE_EXECUTABLE",
        package: "@anthropic-ai/claude-code",
        windows_exe: Some("bin\\claude.exe"),
        login: &["auth", "login", "--claudeai"],
        install: "https://claude.com/claude-code",
    },
};
static CODEX: Adapter = Adapter {
    package: "@agentclientprotocol/codex-acp",
    version: "2.13.0",
    min_node: MIN_NODE,
    cli: Cli { bin: "codex", path_var: "CODEX_PATH", package: "@openai/codex", windows_exe: None, login: &["login"], install: "https://developers.openai.com/codex" },
};

const BUILTIN: [&str; 6] = ["claude", "codex", "antigravity", "opencode", "deepseek", "pi"];

/// Registry entries that are the same as a built-in agent.
pub fn builtin_name(registry_id: &str) -> Option<&'static str> {
    Some(match registry_id {
        "claude-acp" => "Claude Code",
        "codex-acp" => "Codex",
        "opencode" => "OpenCode",
        "antigravity-acp" => "Antigravity",
        _ => return None,
    })
}

// The Indonesian texts are keys of the English translation in the window (`i18n-en.ts`).
fn builtin(id: &str) -> Option<Agent> {
    let (name, login, install, kind) = match id {
        "claude" => (
            "Claude Code",
            "In a terminal, run once: claude auth login --claudeai (Claude subscription) or claude auth login --console (API Console).",
            "Click Install to install what is missing (needs Node.js and internet).",
            Kind::Adapter(&CLAUDE),
        ),
        "codex" => (
            "Codex",
            "In a terminal, run once: codex login. Or set the CODEX_API_KEY variable before opening the app.",
            "Click Install to install what is missing (needs Node.js and internet).",
            Kind::Adapter(&CODEX),
        ),
        "antigravity" => (
            "Antigravity",
            "Di terminal, jalankan sekali: agy acp --login (atau jalankan agy lalu masuk dengan akun Google). Bisa juga set variabel GEMINI_API_KEY sebelum membuka aplikasi.",
            "Click Install to run the official install script from Google (needs internet), or install it from antigravity.google. If it is installed but not found, set the AGY_PATH variable to the location of the agy file.",
            Kind::Program { bin: "agy", path_var: "AGY_PATH", args: &["acp"], login: &["acp", "--login"] },
        ),
        "opencode" => (
            "OpenCode",
            "Di terminal, jalankan sekali: opencode auth login, lalu pilih penyedia model.",
            "Click Install (needs Node.js and internet), or install it from opencode.ai. If it is installed but not found, set the OPENCODE_PATH variable to the location of the opencode file.",
            Kind::Program { bin: "opencode", path_var: "OPENCODE_PATH", args: &["acp"], login: &["auth", "login"] },
        ),
        "deepseek" => ("DeepSeek Harness", "", "This agent is no longer part of Nayaka.", Kind::Retired),
        "pi" => ("Pi", "", "This agent is no longer part of Nayaka.", Kind::Retired),
        _ => return None,
    };
    Some(Agent { id: id.into(), name: name.into(), login_hint: login.into(), install_hint: install.into(), kind })
}

fn custom(c: Custom) -> Agent {
    let name = &c.name;
    Agent {
        id: c.id.clone(),
        name: name.clone(),
        login_hint: format!("Login {name} lewat Terminal (Tambah → Terminal biasa), dengan perintah login dari dokumentasi {name}. Setelah itu klik Coba lagi."),
        install_hint: format!(
            "Perintah \"{}\" tidak ditemukan. Pasang {name} dulu sampai perintahnya bisa dijalankan dari terminal, lalu buka ulang aplikasi.",
            c.command
        ),
        kind: Kind::Custom(c),
    }
}

/// Checks the form for a new ACP agent.
pub fn clean_input(input: &Value, existing: &[Custom]) -> Result<Custom> {
    let i = input.as_object().ok_or("Data agent tidak valid.")?;
    let word = |key: &str| i.get(key).filter(|v| !v.is_null()).map(|v| trim(&js_string(v)).to_owned()).unwrap_or_default();
    let (name, command) = (word("name"), word("command"));
    let args: Vec<String> = list(input, "args").iter().map(js_string).filter(|a| !a.is_empty()).collect();
    if name.is_empty() || len16(&name) > 40 {
        return Err("Nama agent wajib diisi (maksimal 40 huruf).".into());
    }
    let bad = |s: &str| s.contains(['\r', '\n', '"']);
    if command.is_empty() || bad(&command) || args.iter().any(|a| bad(a)) {
        return Err("Perintah wajib diisi, satu baris, tanpa tanda kutip.".into());
    }
    if args.is_empty() {
        return Err("Isi argumen yang membuat agent berbicara ACP, mis. \"--acp\" untuk Qwen Code.".into());
    }
    let mut slug = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = Some(slug.trim_end_matches('-')).filter(|s| !s.is_empty()).unwrap_or("agent");
    let taken = |id: &String| existing.iter().any(|e| e.id == *id);
    let id = std::iter::once(format!("acp:{slug}")).chain((2..).map(|n| format!("acp:{slug}-{n}"))).find(|id| !taken(id)).unwrap_or_default();
    Ok(Custom { id, name, command, args, env: None, runtime: None, registry: None })
}

/// The JavaScript file an installed npm package runs (field "bin" of its package.json).
pub fn npm_entry(package_dir: &Path, name: &str) -> Result<PathBuf> {
    let manifest = read_json(&package_dir.join("package.json"))?;
    let short = name.rsplit('/').next().unwrap_or(name);
    let bin = &manifest["bin"];
    let rel = bin.as_str().or_else(|| bin[short].as_str()).or_else(|| bin.as_object()?.values().next()?.as_str());
    let rel = rel.ok_or(format!("Package {name} has no runnable program."))?;
    util::inside(package_dir, rel).ok_or(format!("Path \"{rel}\" is outside the agent folder."))
}

/// Finds and starts agents with the environment of the app.
pub struct Catalog {
    env: Env,
    home: PathBuf,
    /// `<data>/tools`: adapters and agents from the ACP Registry.
    pub tools: PathBuf,
    file: PathBuf,
    /// Version of a Node.js program that was good enough.
    nodes: Mutex<HashMap<String, u32>>,
}

fn with(env: &Env, more: &[(String, String)]) -> Env {
    env.iter().map(|(k, v)| (k.clone(), v.clone())).chain(more.iter().cloned()).collect()
}

impl Catalog {
    pub fn new(data_dir: &Path, home: PathBuf, env: Env) -> Self {
        Catalog { env, home, tools: data_dir.join("tools"), file: data_dir.join("acp-agents.json"), nodes: Mutex::default() }
    }

    pub fn env(&self) -> &Env {
        &self.env
    }
    pub fn home(&self) -> &Path {
        &self.home
    }

    // ---------- Agents of the user ----------

    /// Read from the file every time, so the list is always the latest.
    pub fn custom(&self) -> Vec<Custom> {
        let all = read_json(&self.file).unwrap_or_default();
        let good = |v: &Value| serde_json::from_value(v.clone()).ok().filter(|c: &Custom| c.id.starts_with("acp:"));
        all.as_array().into_iter().flatten().filter_map(good).collect()
    }

    pub fn save_custom(&self, all: &[Custom]) -> Result<()> {
        if let Some(dir) = self.file.parent() {
            util::make_dir(dir)?;
        }
        util::write_pretty(&self.file, &all)
    }

    pub fn get(&self, id: &str) -> Option<Agent> {
        builtin(id).or_else(|| self.custom().into_iter().find(|c| c.id == id).map(custom))
    }

    // ---------- Start ----------

    /// How to run an agent, or a text that says what is missing. `more` are extra variables, e.g. of an account.
    pub fn launch(&self, a: &Agent, more: &[(String, String)]) -> Result<Launch> {
        self.launch_with(a, None, more)
    }

    /// `own`: arguments instead of the usual ones, for a login the agent offers itself.
    pub fn launch_with(&self, a: &Agent, own: Option<&[String]>, more: &[(String, String)]) -> Result<Launch> {
        let env = with(&self.env, more);
        let find = Finder::here(&env);
        let missing = || format!("{} is not installed. {}", a.name, a.install_hint);
        match &a.kind {
            Kind::Retired => Err(missing()),
            Kind::Program { bin, path_var, args: usual, .. } => {
                let command = find.program(bin, path_var, &self.home.to_string_lossy()).ok_or_else(missing)?;
                Ok(Launch { command, args: own.map_or_else(|| args(usual), <[_]>::to_vec), env })
            }
            Kind::Custom(c) => {
                let own = own.unwrap_or(&c.args);
                let extra: Vec<(String, String)> = c.env.iter().flatten().map(|(k, v)| (k.clone(), js_string(v))).collect();
                if c.runtime.as_deref() == Some("node") {
                    if !is_file(&c.command) {
                        return Err(missing());
                    }
                    let node = self.node(&find, &a.name, MIN_NODE)?;
                    return self.on_node(node, &c.command, own, with(&env, &extra));
                }
                let r = find.resolve(&c.command, own.to_vec()).map_err(|_| missing())?;
                Ok(Launch { command: r.command, args: r.args, env: with(&env, &extra) })
            }
            Kind::Adapter(ad) => {
                let node = self.node(&find, &a.name, ad.min_node)?;
                let Some(cli) = self.cli(&ad.cli, &env) else {
                    return Err(format!("{} is not installed on this computer. Click Install, or install it from {}.", a.name, ad.cli.install));
                };
                let entry = npm_entry(&self.adapter_dir(ad).join("node_modules").join(ad.package), ad.package).ok().filter(|p| p.is_file());
                let env = with(&env, &[(ad.cli.path_var.into(), cli)]);
                match entry {
                    Some(entry) => self.on_node(node, &entry.to_string_lossy(), own.unwrap_or_default(), env),
                    // The user can have installed the adapter with npm install -g.
                    None => match Finder::here(&env).resolve(ad.package.rsplit('/').next().unwrap_or_default(), own.unwrap_or_default().to_vec()) {
                        Ok(r) => Ok(Launch { command: r.command, args: r.args, env }),
                        Err(_) => Err(format!("{0} was found, but the adapter that connects it to Nayaka is not installed yet. Click Install next to {0}.", a.name)),
                    },
                }
            }
        }
    }

    /// The program of an agent itself, without the adapter around it, and its environment.
    pub fn program(&self, id: &str, more: &[(String, String)]) -> Result<(String, Env)> {
        let a = self.get(id).ok_or("Unknown agent.")?;
        let env = with(&self.env, more);
        let found = match &a.kind {
            Kind::Adapter(ad) => self.cli(&ad.cli, &env),
            Kind::Program { bin, path_var, .. } => Finder::here(&env).program(bin, path_var, &self.home.to_string_lossy()),
            _ => None,
        };
        Ok((found.ok_or_else(|| format!("{} is not installed.", a.name))?, env))
    }

    /// Why an agent cannot start, or None.
    pub fn problem(&self, id: &str) -> Option<String> {
        match self.get(id) {
            Some(a) => self.launch(&a, &[]).err(),
            None => Some(format!("{id} is not installed on this computer.")),
        }
    }

    fn adapter_dir(&self, ad: &Adapter) -> PathBuf {
        self.tools.join("adapters").join(ad.cli.bin)
    }

    /// The `claude` or `codex` of the user. A path in the variable that no longer exists is ignored.
    fn cli(&self, c: &Cli, env: &Env) -> Option<String> {
        let home = self.home.to_string_lossy();
        let mut env = env.clone();
        if env.get(c.path_var).is_some_and(|p| !is_file(p.trim())) {
            env.remove(c.path_var);
        }
        let found = Finder::here(&env).program(c.bin, c.path_var, &home)?;
        if is_batch(Platform::HERE, &found)
            && let (Some(exe), Some(dir)) = (c.windows_exe, Path::new(&found).parent())
        {
            let exe = dir.join("node_modules").join(c.package).join(exe);
            return Some(if exe.is_file() { exe.to_string_lossy().into_owned() } else { found });
        }
        Some(found)
    }

    /// The Node.js of the user, when it is new enough.
    fn node(&self, find: &Finder, agent: &str, min: u32) -> Result<String> {
        let found = find.resolve("node", vec![]).ok().filter(|r| r.warning.is_none());
        let node = found.ok_or(format!("{agent} needs Node.js {min} or newer, and Node.js was not found. {NODE_HELP}"))?.command;
        let known = lock(&self.nodes).get(&node).copied();
        let major = known.unwrap_or_else(|| node_major(&node, find.env));
        if major < min {
            let has = if major == 0 { "its version could not be read".into() } else { format!("version {major} is installed") };
            return Err(format!("{agent} needs Node.js {min} or newer, but {has}. {NODE_HELP}"));
        }
        lock(&self.nodes).insert(node.clone(), major);
        Ok(node)
    }

    fn on_node(&self, node: String, script: &str, args: &[String], env: Env) -> Result<Launch> {
        let args = [vec![script.to_owned()], args.to_vec()].concat();
        let mut l = Launch { command: node, args, env };
        if cfg!(windows) {
            // Programs that the agent starts must not open an empty terminal window.
            let file = self.tools.join("hide-windows.js");
            let code = include_str!("hide-windows.js");
            if util::read(&file).ok().as_deref() != Some(code) {
                util::make_dir(&self.tools)?;
                util::write_atomic(&file, code.as_bytes())?;
            }
            // NODE_OPTIONS reads a backslash in quotes as an escape.
            let opt = format!("--require \"{}\"", file.to_string_lossy().replace('\\', "/"));
            let old = l.env.get("NODE_OPTIONS").map(|o| o.trim().to_owned()).unwrap_or_default();
            if !old.contains(&opt) {
                l.env.insert("NODE_OPTIONS".into(), trim(&format!("{old} {opt}")).into());
            }
        }
        Ok(l)
    }

    // ---------- Login, installation, terminal ----------

    /// The official login command of an agent, for a terminal session.
    pub fn login(&self, a: &Agent, more: &[(String, String)]) -> Result<Launch> {
        let env = with(&self.env, more);
        let (command, own) = match &a.kind {
            Kind::Adapter(ad) => (self.cli(&ad.cli, &env), ad.cli.login),
            Kind::Program { bin, path_var, login, .. } => (Finder::here(&env).program(bin, path_var, &self.home.to_string_lossy()), *login),
            _ => (None, &[][..]),
        };
        let command = command.ok_or(format!("Login command {} not found. {}", a.name, a.login_hint))?;
        Ok(self.for_terminal(Launch { command, args: args(own), env }))
    }

    /// Commands that install what an agent misses, run one after the other in a terminal session.
    pub fn install(&self, a: &Agent) -> Result<Vec<Launch>> {
        let npm = |own: Vec<String>| {
            let r = Finder::here(&self.env).resolve("npm", own).map_err(|_| format!("npm was not found. {NODE_HELP}"))?;
            Ok::<_, String>(self.for_terminal(Launch { command: r.command, args: r.args, env: self.env.clone() }))
        };
        let global = |package: &str| npm(args(&["install", "-g", &format!("{package}@latest")]));
        match &a.kind {
            Kind::Adapter(ad) => {
                self.node(&Finder::here(&self.env), &a.name, ad.min_node)?;
                let dir = self.adapter_dir(ad);
                util::make_dir(&dir)?;
                let mut steps = vec![];
                if self.cli(&ad.cli, &self.env).is_none() {
                    steps.push(global(ad.cli.package)?);
                }
                // The optional packages are complete copies of Claude Code and Codex (over 400 MB); the user's own is used.
                let package = format!("{}@{}", ad.package, ad.version);
                steps.push(npm(args(&["install", "--prefix", &dir.to_string_lossy(), "--omit=optional", "--omit=dev", "--no-audit", "--no-fund", &package]))?);
                Ok(steps)
            }
            Kind::Program { bin: "opencode", .. } => Ok(vec![global("opencode-ai")?]),
            Kind::Program { bin: "agy", .. } => Ok(vec![self.script("irm https://antigravity.google/cli/install.ps1 | iex", "curl -fsSL https://antigravity.google/cli/install.sh | bash")]),
            _ => Err(a.install_hint.clone()),
        }
    }

    /// An official install script.
    fn script(&self, windows: &str, unix: &str) -> Launch {
        let env = self.env.clone();
        if cfg!(windows) {
            let root = env.get("SystemRoot").or_else(|| env.get("windir")).map_or("C:\\Windows", String::as_str);
            let command = format!("{root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
            return Launch { command, args: args(&["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", windows]), env };
        }
        Launch { command: "/bin/bash".into(), args: args(&["-c", unix]), env }
    }

    pub fn shell(&self) -> Launch {
        let (command, args) = terminal_shell(&self.env, Platform::HERE);
        Launch { command, args, env: self.env.clone() }
    }

    /// A terminal on Windows needs cmd.exe for .cmd files.
    pub fn for_terminal(&self, l: Launch) -> Launch {
        if !is_batch(Platform::HERE, &l.command) {
            return l;
        }
        let cmd = l.env.get("ComSpec").cloned().unwrap_or("cmd.exe".into());
        Launch { command: cmd, args: [args(&["/d", "/c", &l.command]), l.args].concat(), env: l.env }
    }

    /// The agents for the New session window.
    pub fn list(&self) -> Vec<Value> {
        let mut out = vec![];
        for a in BUILTIN.iter().filter_map(|id| builtin(id)).filter(|a| !matches!(a.kind, Kind::Retired)) {
            let problem = self.launch(&a, &[]).err();
            // Claude Code and Codex can miss different things; the text says which.
            let hint = match (&a.kind, &problem) {
                (Kind::Adapter(_), Some(p)) => p,
                _ => &a.install_hint,
            };
            out.push(json!({
                "id": a.id, "name": a.name, "kind": "acp", "installed": problem.is_none(), "canLogin": self.login(&a, &[]).is_ok(),
                "loginHint": a.login_hint, "installHint": hint,
            }));
        }
        for a in self.custom().into_iter().map(custom) {
            let installed = self.launch(&a, &[]).is_ok();
            let Kind::Custom(c) = &a.kind else { continue };
            let command = match &c.registry {
                Some(r) => format!("ACP Registry · versi {}", r.version),
                None => [vec![c.command.clone()], c.args.clone()].concat().join(" "),
            };
            let mut v = json!({ "id": a.id, "name": a.name, "kind": "acp", "custom": true, "command": command });
            if let Some(r) = &c.registry {
                v["registry"] = json!(r);
            }
            v["installed"] = installed.into();
            v["canLogin"] = false.into();
            v["loginHint"] = a.login_hint.into();
            v["installHint"] = a.install_hint.into();
            out.push(v);
        }
        out
    }

    /// Installed agents besides `id`: id and name.
    pub fn others(&self, id: &str) -> Vec<(String, String)> {
        let all = self.list();
        let ready = all.iter().filter(|a| a["installed"] == true && a["id"] != id);
        ready.filter_map(|a| Some((text(a, "id")?.to_owned(), text(a, "name")?.to_owned()))).collect()
    }
}

/// Main version of a Node.js program; 0 when it does not answer within 3 seconds.
fn node_major(node: &str, env: &Env) -> u32 {
    static VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^v(\d+)\.").expect("pattern"));
    let mut cmd = std::process::Command::new(node);
    cmd.arg("--version").env_clear().envs(env).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
    let Ok(mut child) = cmd.spawn() else { return 0 };
    let end = Instant::now() + Duration::from_secs(3);
    while matches!(child.try_wait(), Ok(None)) {
        if Instant::now() > end {
            let _ = child.kill();
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let out = child.wait_with_output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    VERSION.captures(&out).and_then(|c| c[1].parse().ok()).unwrap_or(0)
}
