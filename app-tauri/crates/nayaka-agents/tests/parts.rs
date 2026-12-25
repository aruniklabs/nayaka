//! Commands, agents, the ACP Registry, terminals and handing out tasks.
#![cfg_attr(windows, allow(unused_imports))]
mod common;

use std::fs;
use std::io::{BufRead, BufReader, Cursor, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{Events, env, env_with, node, until};
use nayaka_agents::acp::Launch;
use nayaka_agents::acp_registry::{Method, fetch_icons, install, npm_name, parse_registry, pick_method, remove_files, saved_icon};
use nayaka_agents::agents::{Catalog, clean_input};
use nayaka_agents::command::{Finder, Platform, login_shell_path, terminal_shell};
use nayaka_agents::delegation::{Hub, Job, Parent};
use nayaka_agents::known::{newer, split_args, version_in};
use nayaka_agents::pty::PtySession;
use nayaka_data::registry::Env;
use nayaka_data::secrets::SecretBox;
use serde_json::{Value, json};
use tokio::sync::Notify;

fn vars(all: &[(&str, &str)]) -> Env {
    all.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

/// Turns the text around, so a test sees that the real value is not saved.
struct Flip;
impl SecretBox for Flip {
    fn available(&self) -> bool {
        true
    }
    fn encrypt(&self, plain: &str) -> Result<String, String> {
        Ok(plain.chars().rev().collect())
    }
    fn decrypt(&self, cipher: &str) -> Result<String, String> {
        self.encrypt(cipher)
    }
}

// ---------- Commands ----------

#[test]
fn commands_are_found_on_path() {
    let has = |p: &str| ["/usr/bin/uvx", "/opt/tool"].contains(&p);
    let find = |command: &str, path: &str| {
        let env = vars(&[("PATH", path)]);
        Finder { env: &env, platform: Platform::Linux, exists: &has }.resolve(command, vec!["a".into()]).map(|r| r.command)
    };
    assert_eq!(find("uvx", "/bin:/usr/bin").unwrap(), "/usr/bin/uvx");
    assert_eq!(find("/opt/tool", "").unwrap(), "/opt/tool");
    assert!(find("./tool", "").unwrap_err().contains("not a relative path"));
    assert!(find("nothing", "/bin").unwrap_err().contains("not found"));
}

#[test]
fn on_windows_npx_runs_with_node() {
    let files = ["c:\\program files\\nodejs\\npx.cmd", "c:\\program files\\nodejs\\node.exe", "c:\\program files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js", "c:\\tools\\other.bat"];
    let has = |p: &str| files.contains(&p.to_lowercase().as_str());
    let env = vars(&[("Path", "C:\\Windows;C:\\Program Files\\nodejs;C:\\Tools"), ("PATHEXT", ".EXE;.CMD;.BAT")]);
    let find = Finder { env: &env, platform: Platform::Windows, exists: &has };
    let r = find.resolve("npx", vec!["-y".into(), "srv".into()]).unwrap();
    assert_eq!(r.command, "C:\\Program Files\\nodejs\\node.exe");
    assert_eq!(r.args, ["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js", "-y", "srv"]);
    let bat = find.resolve("other", vec![]).unwrap();
    assert!(bat.command.eq_ignore_ascii_case("c:\\tools\\other.bat") && bat.warning.unwrap().contains(".cmd/.bat"));
}

#[test]
fn the_terminal_uses_the_usual_shell() {
    assert_eq!(terminal_shell(&vars(&[("SHELL", "/bin/zsh")]), Platform::Windows), ("powershell.exe".into(), vec![]));
    assert_eq!(terminal_shell(&vars(&[]), Platform::Mac), ("/bin/zsh".into(), vec!["-l".into()]));
    assert_eq!(terminal_shell(&vars(&[("SHELL", "/usr/bin/fish")]), Platform::Linux), ("/usr/bin/fish".into(), vec![]));
}

#[cfg(unix)]
#[tokio::test]
async fn on_macos_the_login_shell_gives_the_path() {
    let home = tempfile::tempdir().unwrap();
    let own = |more: &[(&str, &str)]| vars(&[&[("HOME", home.path().to_str().unwrap()), ("SHELL", "/bin/sh"), ("PATH", "/usr/bin:/bin:/only/app")], more].concat());
    let (wait, short) = (Duration::from_secs(5), Duration::from_millis(300));
    fs::write(home.path().join(".profile"), "echo welcome\nPATH=/opt/tools/bin:$PATH\nexport PATH\n").unwrap();
    let found = login_shell_path(&own(&[]), Platform::Mac, wait).await.unwrap();
    let all: Vec<&str> = found.split(':').collect();
    assert!(all[0] == "/opt/tools/bin" && all.contains(&"/only/app"), "{found}");
    assert_eq!(login_shell_path(&own(&[]), Platform::Linux, wait).await, None);
    assert_eq!(login_shell_path(&own(&[("TERM", "xterm")]), Platform::Mac, wait).await, None);
    fs::write(home.path().join(".profile"), "while :; do :; done\n").unwrap();
    assert_eq!(login_shell_path(&own(&[]), Platform::Mac, short).await, None);
}

// ---------- Agents ----------

/// A computer with only the programs that a test puts there.
#[cfg(unix)]
struct Computer {
    dir: tempfile::TempDir,
}

#[cfg(unix)]
impl Computer {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        ["bin", "home", "data"].iter().for_each(|d| fs::create_dir(dir.path().join(d)).unwrap());
        Computer { dir }
    }
    fn program(&self, name: &str, code: &str) -> String {
        let p = self.dir.path().join("bin").join(name);
        // Written and closed by another process: a program that is still open for writing cannot start (ETXTBSY).
        let script = format!("#!/bin/sh\n{code}\n");
        assert!(Command::new("sh").args(["-c", "printf %s \"$1\" > \"$2\" && chmod 755 \"$2\"", "sh", &script, p.to_str().unwrap()]).status().unwrap().success());
        p.to_string_lossy().into()
    }
    fn catalog(&self, more: &[(&str, &str)]) -> Catalog {
        let path = self.dir.path().join("bin");
        Catalog::new(&self.dir.path().join("data"), self.dir.path().join("home"), vars(&[&[("PATH", path.to_str().unwrap())], more].concat()), Arc::new(Flip))
    }
    fn adapter(&self, cli: &str, package: &str, bin: &str) -> PathBuf {
        let dir = self.dir.path().join("data/tools/adapters").join(cli).join("node_modules").join(package);
        fs::create_dir_all(dir.join("dist")).unwrap();
        fs::write(dir.join("package.json"), json!({ "bin": { bin: "dist/index.js" } }).to_string()).unwrap();
        fs::write(dir.join("dist/index.js"), "").unwrap();
        dir.join("dist/index.js")
    }
}

#[cfg(unix)]
#[test]
fn a_missing_program_is_named() {
    let c = Computer::new();
    let problem = |id: &str| c.catalog(&[]).problem(id).unwrap_or_default();
    assert!(problem("claude").contains("needs Node.js 22 or newer, and Node.js was not found"), "{}", problem("claude"));
    c.program("node", "echo v18.20.1");
    assert!(problem("codex").contains("needs Node.js 20 or newer, but version 18 is installed"), "{}", problem("codex"));
    c.program("node", "echo v22.4.0");
    assert!(problem("codex").contains("Codex is not installed on this computer"), "{}", problem("codex"));
    let codex = c.program("codex", "");
    assert!(problem("codex").contains("the adapter that connects it to Nayaka is not installed yet"), "{}", problem("codex"));
    let entry = c.adapter("codex", "@agentclientprotocol/codex-acp", "codex-acp");
    assert_eq!(problem("codex"), "");
    let cat = c.catalog(&[]);
    let l = cat.launch(&cat.get("codex").unwrap(), &[("CODEX_HOME".into(), "/x".into())]).unwrap();
    assert!(l.command.ends_with("/bin/node"));
    assert_eq!(l.args, [entry.to_string_lossy()]);
    assert_eq!((&l.env["CODEX_PATH"], l.env["CODEX_HOME"].as_str()), (&codex, "/x"));
    // A variable that points nowhere is ignored.
    let cat = c.catalog(&[("CODEX_PATH", "/gone")]);
    assert_eq!(cat.launch(&cat.get("codex").unwrap(), &[]).unwrap().env["CODEX_PATH"], codex);
    assert!(problem("opencode").contains("OPENCODE_PATH") && problem("deepseek").contains("no longer part of Nayaka"));
}

#[cfg(unix)]
#[test]
fn login_and_installation_use_official_commands() {
    let c = Computer::new();
    let run = |l: &Launch| [std::slice::from_ref(&l.command), &l.args].concat().join(" ").replace(&format!("{}/", c.dir.path().display()), "");
    let cat = c.catalog(&[]);
    let get = |id: &str| cat.get(id).unwrap();
    assert!(cat.install(&get("opencode")).unwrap_err().contains("nodejs.org"));
    c.program("npm", "");
    c.program("node", "echo v24.0.0");
    let steps = |id: &str| cat.install(&get(id)).unwrap().iter().map(run).collect::<Vec<_>>();
    assert_eq!(steps("opencode"), ["bin/npm install -g opencode-ai@latest"]);
    assert_eq!(steps("antigravity"), ["/bin/bash -c curl -fsSL https://antigravity.google/cli/install.sh | bash"]);
    let all = steps("claude");
    assert_eq!(all[0], "bin/npm install -g @anthropic-ai/claude-code@latest");
    assert!(all[1].starts_with("bin/npm install --prefix data/tools/adapters/claude --omit=optional") && all[1].contains("claude-agent-acp@"), "{}", all[1]);
    assert!(cat.login(&get("claude"), &[]).is_err());
    c.program("claude", "");
    assert_eq!(steps("claude").len(), 1, "only the adapter is missing");
    assert_eq!(run(&cat.login(&get("claude"), &[]).unwrap()), "bin/claude auth login --claudeai");
    let list = cat.list();
    let ids: Vec<&str> = list.iter().map(|a| a["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["claude", "codex", "antigravity", "opencode"]);
    let claude = &list[0];
    assert!(claude["installed"] == true && claude["cli"] == true && claude["ways"] == json!(["cli"]) && claude["canLogin"] == true, "{claude}");
    assert!(claude["chatMissing"].as_str().unwrap().contains("adapter") && list[1]["installed"] == false && list[1]["chatMissing"].is_null());
}

#[cfg(unix)]
#[test]
fn agents_of_the_user() {
    let input = |name: &str, args: Value| json!({ "name": name, "command": "qwen", "args": args });
    assert!(clean_input(&input("Qwen", json!([])), &[]).unwrap_err().contains("--acp"));
    assert!(clean_input(&input("", json!(["--acp"])), &[]).unwrap_err().contains("name"));
    let q = clean_input(&input("Qwen Code", json!(["--acp"])), &[]).unwrap();
    assert_eq!(q.id, "acp:qwen-code");
    assert_eq!(clean_input(&input("Qwen Code", json!(["--acp"])), std::slice::from_ref(&q)).unwrap().id, "acp:qwen-code-2");

    let c = Computer::new();
    let cat = c.catalog(&[]);
    let script = c.dir.path().join("cli.js");
    let node = json!({ "id": "acp:pkg", "name": "Pkg", "command": script, "args": ["--acp"], "env": { "X": "1" }, "runtime": "node", "registry": { "id": "pkg", "version": "0.29.7" } });
    cat.save_custom(&[q, serde_json::from_value(node.clone()).unwrap()]).unwrap();
    let file: Value = serde_json::from_slice(&fs::read(c.dir.path().join("data/acp-agents.json")).unwrap()).unwrap();
    assert_eq!(file[1], node, "the same file as in the Electron version");
    assert!(cat.problem("acp:qwen-code").is_some() && cat.problem("acp:pkg").is_some());
    let qwen = c.program("qwen", "");
    c.program("node", "echo v20.0.0");
    fs::write(&script, "").unwrap();
    let l = cat.launch(&cat.get("acp:qwen-code").unwrap(), &[]).unwrap();
    assert_eq!((l.command, l.args), (qwen, vec!["--acp".into()]));
    let l = cat.launch(&cat.get("acp:pkg").unwrap(), &[]).unwrap();
    assert_eq!((l.args[1].as_str(), l.env["X"].as_str()), ("--acp", "1"));
    let list = cat.list();
    assert_eq!((&list[4]["custom"], &list[4]["command"], &list[5]["registry"]["version"]), (&json!(true), &json!("qwen --acp"), &json!("0.29.7")));
}

fn row<'a>(all: &'a [Value], id: &str) -> &'a Value {
    all.iter().find(|a| a["id"] == id).unwrap_or_else(|| panic!("{id}: {all:?}"))
}

#[cfg(unix)]
#[test]
fn programs_on_this_computer_are_offered_without_an_installation() {
    let c = Computer::new();
    assert_eq!(c.catalog(&[]).list().len(), 4, "only the four built-in agents");
    let hermes = c.program("hermes", "");
    c.program("aider", "");
    let cat = c.catalog(&[]);
    let all = cat.list();
    let (h, a) = (row(&all, "acp:hermes"), row(&all, "acp:aider"));
    assert_eq!((&h["name"], &h["command"], &h["ways"], &h["cli"], &h["found"]), (&json!("Hermes"), &json!("hermes"), &json!(["chat", "cli"]), &json!(false), &json!(true)));
    assert!(h["icon"].as_str().unwrap().starts_with("<svg") && h["site"].as_str().unwrap().starts_with("https://"));
    assert_eq!((&a["ways"], &a["cli"], &a["installed"]), (&json!(["cli"]), &json!(true), &json!(true)));
    let l = cat.launch(&cat.get("acp:hermes").unwrap(), &[]).unwrap();
    assert_eq!((l.command, l.args), (hermes, vec!["acp".into()]));
    // A program for the terminal cannot get a chat or a task.
    assert!(cat.launch(&cat.get("acp:aider").unwrap(), &[]).unwrap_err().contains("only works in a terminal"));
    assert_eq!(cat.others("claude"), [("acp:hermes".to_owned(), "Hermes".to_owned())]);
    cat.prefs.set("acp:hermes", &json!({ "off": true })).unwrap();
    assert!(cat.others("claude").is_empty());
    // An entry of the user with the same id comes first.
    let mine = json!({ "id": "acp:hermes", "name": "My Hermes", "command": "hermes", "args": ["acp"] });
    cat.save_custom(&[serde_json::from_value(mine).unwrap()]).unwrap();
    let all = cat.list();
    assert_eq!((all.iter().filter(|a| a["id"] == "acp:hermes").count(), &row(&all, "acp:hermes")["name"]), (1, &json!("My Hermes")));
}

#[cfg(unix)]
#[test]
fn an_agent_opens_in_a_terminal_without_its_chat_arguments() {
    let c = Computer::new();
    for p in ["claude", "codex", "opencode", "hermes", "uvx", "node"] {
        c.program(p, "echo v24.0.0");
    }
    let cat = c.catalog(&[]);
    let tools = c.dir.path().join("data/tools");
    let entry = |id: &str, command: &Path, args: Value, node: bool| {
        fs::create_dir_all(command.parent().unwrap()).unwrap();
        if !command.exists() {
            fs::write(command, "").unwrap();
        }
        let mut v = json!({ "id": format!("acp:{id}"), "name": id, "command": command, "args": args, "registry": { "id": id, "version": "1.0.0" } });
        if node {
            v["runtime"] = "node".into();
        }
        serde_json::from_value(v).unwrap()
    };
    let uvx = c.dir.path().join("bin/uvx");
    cat.save_custom(&[
        entry("bob", &tools.join("bob/1.0.0/node_modules/@ibm/bob/cli.js"), json!(["acp"]), true),
        entry("minimax-code", &tools.join("minimax-code/1.0.0/node_modules/@minimax-ai/code-acp/cli.js"), json!(["acp"]), true),
        entry("minion-code", &uvx, json!(["minion-code@0.1.44", "acp"]), false),
        entry("fast-agent", &uvx, json!(["fast-agent-acp==0.10.66", "-x"]), false),
        serde_json::from_value(json!({ "id": "acp:over-ssh", "name": "Over SSH", "command": "ssh", "args": ["host", "agent --acp"] })).unwrap(),
        serde_json::from_value(json!({ "id": "acp:tool", "name": "Tool", "command": "hermes", "args": ["--one"], "terminal": true })).unwrap(),
    ])
    .unwrap();
    let run = |id: &str| cat.terminal(&cat.get(id).unwrap(), &[]).map(|l| [std::slice::from_ref(&l.command), &l.args].concat().join(" ").replace(&format!("{}/", c.dir.path().display()), ""));
    assert_eq!(run("claude").unwrap(), "bin/claude");
    assert_eq!(run("opencode").unwrap(), "bin/opencode");
    assert_eq!(run("acp:hermes").unwrap(), "bin/hermes");
    assert_eq!(run("acp:bob").unwrap(), "bin/node data/tools/bob/1.0.0/node_modules/@ibm/bob/cli.js");
    assert_eq!(run("acp:minion-code").unwrap(), "bin/uvx minion-code@0.1.44");
    assert_eq!(run("acp:tool").unwrap(), "bin/hermes --one");
    for id in ["acp:minimax-code", "acp:fast-agent", "acp:over-ssh"] {
        assert!(run(id).unwrap_err().contains("only works as a chat"), "{id}");
        assert_eq!(row(&cat.list(), id)["ways"], json!(["chat"]));
    }
    // What the user chose for the terminal.
    cat.prefs.set("claude", &json!({ "full": true, "args": "--model \"my model\"", "cli": true })).unwrap();
    assert_eq!(run("claude").unwrap(), "bin/claude --dangerously-skip-permissions --model my model");
    assert_eq!(cat.terminal(&cat.get("claude").unwrap(), &[]).unwrap().args.len(), 3, "quotes keep words together");
    let all = cat.list();
    let claude = row(&all, "claude");
    assert_eq!((&claude["cli"], &claude["full"], &claude["fullCli"]), (&json!(true), &json!(true), &json!(true)));
}

#[cfg(unix)]
#[test]
fn settings_of_an_agent_are_checked_and_kept() {
    let c = Computer::new();
    let (codex, other) = (c.program("codex", "echo codex-cli 0.180.0"), c.program("codex-beta", ""));
    c.program("node", "echo v24.0.0");
    c.adapter("codex", "@agentclientprotocol/codex-acp", "codex-acp");
    let cat = c.catalog(&[]);
    let get = || cat.get("codex").unwrap();
    let path = || cat.launch(&get(), &[]).map(|l| l.env["CODEX_PATH"].clone());
    assert_eq!(path().unwrap(), codex);
    assert_eq!(cat.version(&get()).as_deref(), Some("0.180.0"));
    cat.prefs.set("codex", &json!({ "command": " codex-beta ", "env": { "MY_KEY": "synthetic-secret" } })).unwrap();
    assert_eq!(path().unwrap(), other);
    assert_eq!(cat.prefs.env("codex").unwrap(), [("MY_KEY".to_owned(), "synthetic-secret".to_owned())]);
    let file = c.dir.path().join("data/agent-settings.json");
    assert!(!fs::read_to_string(&file).unwrap().contains("synthetic-secret"));
    assert_eq!(row(&cat.list(), "codex")["env"], json!(["MY_KEY"]), "only the name is shown");
    cat.prefs.set("codex", &json!({ "command": "/gone/codex" })).unwrap();
    assert!(path().unwrap_err().contains("/gone/codex") && row(&cat.list(), "codex")["installed"] == false);
    for bad in [json!({ "args": "\"open" }), json!({ "env": { "1X": "a" } }), json!({ "off": "yes" }), json!({ "command": "a\nb" }), json!({ "x": 1 }), json!([])] {
        assert!(cat.prefs.set("codex", &bad).is_err(), "{bad}");
    }
    assert_eq!(cat.prefs.get("codex").command, "/gone/codex", "a refused change changes nothing");
    cat.prefs.set("codex", &json!({ "env": { "MY_KEY": null } })).unwrap();
    assert!(cat.prefs.env("codex").unwrap().is_empty());
    cat.prefs.set("codex", &Value::Null).unwrap();
    assert_eq!(path().unwrap(), codex);
    assert_eq!(cat.prefs.updates(), "off");
    cat.prefs.set_updates("remind").unwrap();
    assert!(cat.prefs.updates() == "remind" && cat.prefs.set_updates("always").is_err());
    cat.prefs.set_updates("off").unwrap();
    assert_eq!(fs::read_to_string(&file).unwrap().trim(), "{\n  \"agents\": {}\n}");
}

#[test]
fn arguments_and_versions_are_read() {
    let split = |s: &str| split_args(s).unwrap();
    assert!(split("  ").is_empty());
    assert_eq!(split("--a  'b c' --d=\"e f\"g ''"), ["--a", "b c", "--d=e fg", ""]);
    assert!(split_args("--a 'b").is_err());
    let version = |s: &str| version_in(s).map(str::to_owned).unwrap_or_default();
    assert_eq!(["2.1.357 (Claude Code)", "codex-cli 0.180.0", "Hermes Agent v1.1.0 (2026.9.24)", "é 12 3.4 v5"].map(version), ["2.1.357", "0.180.0", "1.1.0", ""]);
    assert!(newer("0.181.0", "0.180.9") && newer("1.10.0", "1.9.0") && !newer("1.0.0", "1.0.0") && !newer("0.9.0", "1.0.0") && !newer("x", "1.0.0"));
}

// ---------- ACP Registry ----------

#[test]
fn logos_are_checked_and_kept() {
    let tools = tempfile::tempdir().unwrap();
    let good = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="currentColor" d="M0 0h16v16z"/></svg>"#;
    let agent = |id: &str, icon: &str| json!({ "id": id, "icon": format!("https://x.dev/{icon}") });
    let all: Vec<Value> = [("a", "good"), ("b", "script"), ("c", "link"), ("d", "event"), ("e", "html"), ("f", "gone"), ("../g", "good"), ("h", "good")].iter().map(|(id, i)| agent(id, i)).collect();
    let get = |url: &str| match url.rsplit('/').next().unwrap() {
        "good" => Ok(good.as_bytes().to_vec()),
        "script" => Ok(b"<svg><script>alert(1)</script></svg>".to_vec()),
        "link" => Ok(b"<svg><image xlink:href='https://x.dev/track.png'/></svg>".to_vec()),
        "event" => Ok(b"<svg onload='x()'></svg>".to_vec()),
        "html" => Ok(b"<html></html>".to_vec()),
        _ => Err("404".to_owned()),
    };
    let found = fetch_icons(&all, tools.path(), get);
    assert_eq!(found.keys().collect::<Vec<_>>(), ["a", "h"]);
    assert_eq!(saved_icon(tools.path(), "a").as_deref(), Some(good));
    assert!(saved_icon(tools.path(), "b").is_none() && saved_icon(tools.path(), "../icons/a").is_none());
    assert!(fetch_icons(&[], tools.path(), get).is_empty());
}

#[test]
fn unsafe_or_incomplete_registry_entries_are_skipped() {
    let npx = |p: &str| json!({ "npx": { "package": p, "args": ["--acp"] } });
    let archive = |url: &str| json!({ "binary": { "linux-x86_64": { "archive": url, "cmd": "./kiro", "args": ["acp"] } } });
    let one = |id: &str, name: &str, d: Value| json!({ "id": id, "name": name, "version": "1.0.0", "description": "", "distribution": d });
    let all = json!({ "agents": [
        one("qwen-code", "Qwen Code", npx("@qwen-code/qwen-code@0.29.7")),
        one("kiro", "Kiro CLI", archive("https://x.dev/k.tar.gz")),
        one("Bad ID", "x", npx("a@1.0.0")),
        one("http", "x", archive("http://x/a.zip")),
        one("nover", "x", npx("package-without-version")),
    ] });
    let list = parse_registry(&all.to_string()).unwrap();
    assert_eq!(list.iter().map(|a| a["id"].as_str().unwrap()).collect::<Vec<_>>(), ["kiro", "qwen-code"]);
    assert_eq!(pick_method(&list[0], "linux-x86_64"), Some(Method::Binary));
    assert_eq!(pick_method(&list[0], "windows-x86_64"), None);
    assert_eq!(pick_method(&list[1], "windows-x86_64"), Some(Method::Npx));
    assert_eq!((npm_name("@qwen-code/qwen-code@0.29.7"), npm_name("pkg@1.2.3")), ("@qwen-code/qwen-code", "pkg"));
}

fn zip_of(name: &str, data: &[u8]) -> Vec<u8> {
    let mut z = zip::ZipWriter::new(Cursor::new(vec![]));
    z.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
    z.write_all(data).unwrap();
    z.finish().unwrap().into_inner()
}

fn binary_agent(url: &str, cmd: &str, sha: Option<&str>) -> Value {
    let mut b = json!({ "archive": url, "cmd": cmd, "args": ["acp"], "env": { "A": "1" } });
    if let Some(s) = sha {
        b["sha256"] = s.into();
    }
    json!({ "id": "demo", "name": "Demo", "version": "1.0.0", "distribution": { "binary": { "linux-x86_64": b } } })
}

#[test]
fn archives_are_checked_and_unpacked() {
    let tools = tempfile::tempdir().unwrap();
    let put = |agent: Value, data: Vec<u8>| install(&agent, "linux-x86_64", tools.path(), &env(), &|_| Ok(data.clone()), &|_| {});
    let zip = zip_of("bin/agent", b"#!/bin/sh\necho hi\n");
    let sha = nayaka_data::memory::sha256("");
    let r = put(binary_agent("https://x.dev/agent.zip", "./bin/agent", None), zip.clone()).unwrap();
    assert_eq!(Path::new(&r.command), tools.path().join("demo/1.0.0/bin/agent"));
    assert_eq!((r.args.as_slice(), &r.env["A"], r.node), (&["acp".to_owned()][..], &json!("1"), false));
    assert!(put(binary_agent("https://x.dev/agent.zip", "./bin/agent", Some(&sha)), zip.clone()).unwrap_err().contains("SHA-256"));
    assert!(put(binary_agent("https://x.dev/agent.zip", "./missing", None), zip).unwrap_err().contains("was not found"));
    assert!(Path::new(&r.command).exists(), "a failed installation leaves the old version");
    assert!(put(binary_agent("https://x.dev/e.zip", "./a", None), zip_of("../../out.txt", b"x")).is_err());
    assert!(!tools.path().join("out.txt").exists() && !tools.path().parent().unwrap().join("out.txt").exists());
    assert!(put(binary_agent("https://x.dev/agent", "../../a", None), b"x".into()).unwrap_err().contains("outside the agent folder"));
    let empty = put(binary_agent("https://x.dev/agent", "./agent", Some(&sha)), vec![]).unwrap();
    assert!(Path::new(&empty.command).exists(), "a program without an archive, with the right SHA-256");

    // tar.gz
    let src = tempfile::tempdir().unwrap();
    fs::create_dir_all(src.path().join("pkg/bin")).unwrap();
    fs::write(src.path().join("pkg/bin/kiro"), "#!/bin/sh\n").unwrap();
    assert!(Command::new("tar").arg("-czf").arg(src.path().join("a.tgz")).arg("-C").arg(src.path()).arg("pkg").status().unwrap().success());
    let r = put(binary_agent("https://x.dev/a.tar.gz", "./pkg/bin/kiro", None), fs::read(src.path().join("a.tgz")).unwrap()).unwrap();
    assert!(Path::new(&r.command).exists());
    remove_files(tools.path(), "../demo", None);
    assert!(Path::new(&r.command).exists());
    remove_files(tools.path(), "demo", None);
    assert_eq!(fs::read_dir(tools.path()).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn npm_agents_run_with_node() {
    let c = Computer::new();
    c.program(
        "npm",
        "echo \"$@\"\nPATH=/usr/bin:/bin\nd=node_modules/@qwen-code/qwen-code; mkdir -p $d/dist\necho '{\"bin\":{\"qwen\":\"dist/cli.js\"}}' > $d/package.json\necho '#!/usr/bin/env node' > $d/dist/cli.js",
    );
    let tools = c.dir.path().join("data/tools");
    let agent = json!({ "id": "qwen-code", "name": "Qwen Code", "version": "0.29.7", "distribution": { "npx": { "package": "@qwen-code/qwen-code@0.29.7", "args": ["--acp"] } } });
    let log = Mutex::new(String::new());
    let r = install(&agent, "windows-x86_64", &tools, c.catalog(&[]).env(), &|_| unreachable!(), &|t| log.lock().unwrap().push_str(t)).unwrap();
    assert!(r.node && r.args == ["--acp"]);
    assert_eq!(Path::new(&r.command), tools.join("qwen-code/0.29.7/node_modules/@qwen-code/qwen-code/dist/cli.js"));
    assert!(Path::new(&r.command).exists() && log.lock().unwrap().contains("--omit=dev"));
    c.program("npm", "echo no network >&2; exit 7");
    let e = install(&agent, "windows-x86_64", &tools, c.catalog(&[]).env(), &|_| unreachable!(), &|_| {}).unwrap_err();
    assert!(e.contains("exited with code 7") && e.contains("no network"), "{e}");
    assert!(Path::new(&r.command).exists());
}

// ---------- Terminals ----------

fn terminal(steps: &[&[&str]], cwd: &Path) -> (Arc<PtySession>, Events, Arc<Mutex<String>>) {
    let steps = steps.iter().map(|s| Launch { command: s[0].into(), args: s[1..].iter().map(|a| a.to_string()).collect(), env: env() }).collect();
    let (events, out) = (Events::default(), Arc::new(Mutex::new(String::new())));
    let (to, keys) = (out.clone(), Arc::new(std::sync::OnceLock::<std::sync::Weak<PtySession>>::new()));
    let own = keys.clone();
    let on_data = move |t: &str| {
        to.lock().unwrap().push_str(t);
        // Windows first asks where the cursor is and waits for the answer. In the app the window gives it.
        if t.contains("\x1b[6n") {
            own.get().and_then(|s| s.upgrade()).unwrap().write("\x1b[1;1R");
        }
    };
    let t = PtySession::new(steps, cwd.into(), Arc::new(on_data), events.sink());
    keys.set(Arc::downgrade(&t)).unwrap();
    (t, events, out)
}

#[tokio::test]
async fn a_terminal_starts_with_its_size_and_runs_its_steps_in_order() {
    let dir = tempfile::tempdir().unwrap();
    let node = node();
    let code = "console.log(process.cwd()); console.log('cols=' + process.stdout.columns); console.log('TERM=' + process.env.TERM + ' é')";
    let (t, events, out) = terminal(&[&[&node, "-e", code], &[&node, "-e", "console.log('second')"]], dir.path());
    assert_eq!(events.len(), 0);
    t.resize(97, 30);
    events.state("closed").await;
    let text = out.lock().unwrap().clone();
    assert!(text.contains(dir.path().file_name().unwrap().to_str().unwrap()) && text.contains("cols=97") && text.contains("TERM=xterm-256color é"), "{text}");
    assert!(text.contains("second"));
    assert_eq!(events.states(), ["starting", "ready", "closed"]);
    assert_eq!(events.notices(), ["Program finished (exit code 0)."]);

    // The next step does not run after a failure.
    let (t, events, out) = terminal(&[&[&node, "-e", "process.exit(4)"], &[&node, "-e", "console.log('second')"]], dir.path());
    t.resize(80, 24);
    events.state("closed").await;
    assert_eq!(events.notices(), ["Program finished (exit code 4)."]);
    assert!(!out.lock().unwrap().contains("second"));

    let (t, events, _) = terminal(&[&["/no/such/program"]], dir.path());
    t.resize(80, 24);
    assert!(events.state("error").await["detail"].as_str().unwrap().contains("Program can't be run"));
}

#[tokio::test]
async fn a_terminal_takes_keys_and_stops() {
    let (node, tmp) = (node(), std::env::temp_dir());
    // An ordinary program, that does nothing itself with Ctrl+C.
    let code = "process.stdin.once('data', (d) => { console.log('got:' + String(d).trim()); setTimeout(() => {}, 30000); }); console.log('waits')";
    let (t, events, out) = terminal(&[&[&node, "-e", code]], &tmp);
    t.resize(80, 24);
    until("start", || out.lock().unwrap().contains("waits").then_some(())).await;
    t.write("halo\r");
    until("keys", || out.lock().unwrap().contains("got:halo").then_some(())).await;
    assert!(t.is_running());
    t.interrupt();
    events.state("closed").await;
    assert!(!t.is_running());

    let (t, _, out) = terminal(&[&[&node, "-e", "console.log('pid=' + process.pid + '.'); setTimeout(() => {}, 30000)"]], &tmp);
    t.resize(80, 24);
    let pid: i32 = until("pid", || out.lock().unwrap().split("pid=").nth(1)?.split_once('.')?.0.parse().ok()).await;
    t.close();
    assert!(!t.is_running());
    t.write("does nothing\r");
    until("end", || (!alive(pid)).then_some(())).await;
}

#[cfg(unix)]
fn alive(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == 0 }
}
#[cfg(windows)]
fn alive(pid: i32) -> bool {
    let found = std::process::Command::new("tasklist").args(["/NH", "/FI", &format!("PID eq {pid}")]).output().unwrap();
    String::from_utf8_lossy(&found.stdout).contains(&pid.to_string())
}

// ---------- Tasks for other agents ----------

struct Mcp {
    child: std::process::Child,
    replies: std::sync::mpsc::Receiver<Value>,
}

impl Mcp {
    fn start(url: &str, token: &str) -> Self {
        let more = [("ARUNIK_URL", url), ("ARUNIK_TOKEN", token), ("ARUNIK_AGENTS", "codex=Codex")];
        let mut child = Command::new(env!("CARGO_BIN_EXE_nayaka-delegate-mcp")).envs(env_with(&more)).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let out = BufReader::new(child.stdout.take().unwrap());
        let (tx, replies) = std::sync::mpsc::channel();
        std::thread::spawn(move || out.lines().map_while(|l| l.ok()).for_each(|l| drop(tx.send(serde_json::from_str(&l).unwrap()))));
        Mcp { child, replies }
    }
    async fn ask(&mut self, method: &str, params: Value) -> Value {
        let msg = json!({ "jsonrpc": "2.0", "id": 7, "method": method, "params": params });
        writeln!(self.child.stdin.as_mut().unwrap(), "{msg}").unwrap();
        until("reply", || self.replies.try_recv().ok()).await["result"].take()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn tasks_go_through_the_local_server_with_a_token() {
    let release = Arc::new(Notify::new());
    let calls: Arc<Mutex<Vec<String>>> = Arc::default();
    let hub = {
        let (release, calls) = (release.clone(), calls.clone());
        Hub::new(
            Arc::new(move |p: Parent, agent, task, _| {
                calls.lock().unwrap().push(format!("{}->{agent}:{task}", p.from));
                let (release, stop) = (release.clone(), Arc::new(Notify::new()));
                let stopped = stop.clone();
                let done = Box::pin(async move {
                    if task == "write tests" {
                        return Ok("Tests are written.".into());
                    }
                    tokio::select! { () = release.notified() => Ok("No problems.".into()), () = stopped.notified() => Err("stopped".into()) }
                });
                Job { done, stop }
            }),
            Duration::from_millis(200),
        )
    };
    let parent = Parent { key: "k".into(), cwd: "/p".into(), from: "Claude Code".into(), agents: vec![("codex".into(), "Codex".into())] };
    let (url, token) = hub.register(parent).unwrap();
    let token = json!(token);
    assert!(hub.start(&json!("wrong"), &json!("codex"), &json!("x")).unwrap_err().contains("no longer valid"));
    assert!(hub.start(&token, &json!("opencode"), &json!("x")).unwrap_err().contains("Unknown agent"));
    let id = json!(hub.start(&token, &json!("codex"), &json!("check diff")).unwrap());
    assert_eq!(*calls.lock().unwrap(), ["Claude Code->codex:check diff"]);
    assert_eq!(hub.wait(&token, &id).await.unwrap()["status"], "running");
    hub.start(&token, &json!("codex"), &json!("second")).unwrap();
    assert!(hub.start(&token, &json!("codex"), &json!("third")).unwrap_err().contains("At most 2"));
    release.notify_waiters();
    assert_eq!(hub.wait(&token, &id).await.unwrap()["result"], "No problems.");

    let mut mcp = Mcp::start(&url, token.as_str().unwrap());
    assert_eq!(mcp.ask("initialize", json!({ "protocolVersion": "2025-06-18" })).await["serverInfo"]["name"], "nayaka");
    let tools = mcp.ask("tools/list", json!({})).await;
    assert_eq!((&tools["tools"][0]["name"], &tools["tools"][1]["name"]), (&json!("delegate_task"), &json!("wait_for_task")));
    let mut call = async |agent: &str, task: &str| mcp.ask("tools/call", json!({ "name": "delegate_task", "arguments": { "agent": agent, "task": task } })).await;
    assert_eq!(call("codex", "write tests").await["content"][0]["text"], "Tests are written.");
    assert_eq!(call("nope", "x").await["isError"], true);
    assert!(call("codex", "slow").await["content"][0]["text"].as_str().unwrap().contains("is still running"));
    hub.drop_session("k");
    assert_eq!(call("codex", "x").await["isError"], true);
    drop(mcp.child.stdin.take());
    assert!(mcp.child.wait().unwrap().success(), "it ends with its agent");

    // Not only the MCP server can connect.
    let raw = |text: String| {
        let mut s = std::net::TcpStream::connect(url.trim_start_matches("http://")).unwrap();
        s.write_all(text.as_bytes()).unwrap();
        std::io::read_to_string(s).unwrap()
    };
    assert!(raw("GET / HTTP/1.1\r\n\r\n".into()).starts_with("HTTP/1.1 404"));
    assert!(raw("POST /start HTTP/1.1\r\ncontent-length: 99999999\r\n\r\n".into()).starts_with("HTTP/1.1 413"));
    assert!(raw("POST /start HTTP/1.1\r\ncontent-length: 1\r\n\r\n{".into()).starts_with("HTTP/1.1 400"));
    hub.close();
}
