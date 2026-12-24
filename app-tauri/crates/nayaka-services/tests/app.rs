//! Everything together, with the fake agent of the Electron tests.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use nayaka_data::secrets::SecretBox;
use nayaka_data::util::Result;
use nayaka_services::cli;
use nayaka_services::control::info_file;
use nayaka_services::NayakaServices;
use serde_json::{Value, json};
use tempfile::TempDir;

struct Plain;
impl SecretBox for Plain {
    fn available(&self) -> bool {
        true
    }
    fn encrypt(&self, plain: &str) -> Result<String> {
        Ok(plain.chars().rev().collect())
    }
    fn decrypt(&self, cipher: &str) -> Result<String> {
        self.encrypt(cipher)
    }
}

fn app_v3() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../app-v3")
}

fn fake() -> PathBuf {
    static FAKE: OnceLock<PathBuf> = OnceLock::new();
    FAKE.get_or_init(|| {
        let out = Path::new(env!("CARGO_TARGET_TMPDIR")).join("services-fake-agent.js");
        let mut cmd = Command::new(app_v3().join(if cfg!(windows) { "node_modules/.bin/esbuild.cmd" } else { "node_modules/.bin/esbuild" }));
        cmd.arg(app_v3().join("test/fake-agent.ts")).args(["--bundle", "--platform=node", "--format=cjs", "--log-level=error"]);
        assert!(cmd.arg(format!("--outfile={}", out.display())).status().expect("esbuild from app-v3/node_modules is needed").success());
        out
    })
    .clone()
}

type Sent = Arc<Mutex<Vec<(String, Value)>>>;

struct App {
    dir: TempDir,
    all: NayakaServices,
    sent: Sent,
}

impl App {
    /// `with_programs`: agents on PATH can be found. The home folder is always an empty one.
    fn new(with_programs: bool) -> Self {
        // No test asks the internet.
        Self::with(with_programs, Arc::new(|_| Err("offline".into())), &[])
    }
    /// `programs`: name and shell code of programs that are found first.
    fn with(with_programs: bool, download: nayaka_agents::DownloadFn, programs: &[(&str, &str)]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        for d in ["data", "home", "project"] {
            std::fs::create_dir(dir.path().join(d)).unwrap();
        }
        let agent = json!([{ "id": "acp:fake", "name": "Fake", "command": "node", "args": [fake()] }]);
        std::fs::write(dir.path().join("data/acp-agents.json"), agent.to_string()).unwrap();
        let home = dir.path().join("home");
        for (name, code) in programs {
            let (p, script) = (home.join(name), format!("#!/bin/sh\n{code}\n"));
            // Written and closed by another process: a program that is still open for writing cannot start (ETXTBSY).
            assert!(Command::new("sh").args(["-c", "printf %s \"$1\" > \"$2\" && chmod 755 \"$2\"", "sh", &script, p.to_str().unwrap()]).status().unwrap().success());
        }
        let more = if with_programs { std::env::var("PATH").unwrap() } else { String::new() };
        let path = std::env::join_paths(std::iter::once(home.clone()).chain(std::env::split_paths(&more).filter(|p| !p.as_os_str().is_empty()))).unwrap().into_string().unwrap();
        let sent = Sent::default();
        let log = sent.clone();
        let options = nayaka_agents::Options {
            // Without SystemRoot no program starts on Windows.
            env: ["SystemRoot", "TEMP", "PATHEXT"].iter().filter_map(|k| Some((k.to_string(), std::env::var(k).ok()?)))
                .chain([("HOME".to_string(), home.to_string_lossy().into_owned()), ("PATH".to_string(), path)]).collect(),
            home,
            secrets: Arc::new(Plain),
            download,
            ..Default::default()
        };
        let emit = Arc::new(move |channel: &str, v| log.lock().unwrap().push((channel.to_owned(), v)));
        App { all: NayakaServices::with(dir.path().join("data"), emit, options, "http://127.0.0.1:1", Default::default()), dir, sent }
    }
    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }
    async fn call(&self, channel: &str, args: Value) -> Value {
        self.all.call(channel, args.as_array().unwrap()).await.expect(channel).unwrap_or_else(|e| panic!("{channel}: {e}"))
    }
    fn of(&self, channel: &str) -> Vec<Value> {
        self.sent.lock().unwrap().iter().filter(|(c, _)| c == channel).map(|(_, v)| v.clone()).collect()
    }
    async fn until<T>(&self, what: &str, mut ok: impl FnMut() -> Option<T>) -> T {
        let end = Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(v) = ok() {
                return v;
            }
            assert!(Instant::now() < end, "timeout: {what}: {:?}", self.sent.lock().unwrap());
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    async fn event(&self, kind: &str, state: Option<&str>) -> Value {
        let ok = |v: &Value| v["event"]["kind"] == kind && state.is_none_or(|s| v["event"]["state"] == s);
        self.until(kind, || self.of("mao:event").into_iter().find(ok)).await
    }
    async fn cli(&self, args: &[&str]) -> cli::Done {
        let (args, info, cwd): (Vec<String>, _, _) = (args.iter().map(|a| a.to_string()).collect(), info_file(&self.path("data")), self.path("project"));
        tokio::task::spawn_blocking(move || cli::run(&args, &info, &cwd)).await.unwrap()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_session_from_the_command_line_with_a_question() {
    let app = App::new(true);
    app.all.start();
    std::fs::write(app.path("project/catatan.md"), "x").unwrap();
    let key = app.call("mao:startSession", json!(["acp:fake", app.path("project"), false, false])).await["key"].as_str().unwrap().to_owned();
    app.event("state", Some("ready")).await;
    app.until("control", || info_file(&app.path("data")).exists().then_some(())).await;

    assert!(app.cli(&["list"]).await.out.starts_with(&format!("{key}\tidle\tFake\t")));
    assert_eq!(app.cli(&["send", &key, "minta", "izin", "--no-wait"]).await.out, "OK");
    assert_eq!(app.cli(&["wait", &key, "--timeout", "15"]).await.out, "Agent is waiting for permission.");
    assert!(app.cli(&["send", &key, "lagi"]).await.error.contains("still working"));

    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    std::fs::write(app.path("data/remote.json"), json!({ "port": port }).to_string()).unwrap();
    assert!(app.cli(&["pair"]).await.error.contains("Remote access is off"));
    let remote = app.call("setRemote", json!([{ "enabled": true }])).await;
    let base = format!("http://localhost:{port}");
    assert_eq!((&remote["running"], remote["urls"].as_array().unwrap().len()), (&json!(true), 1));
    let token = remote["urls"][0].as_str().unwrap().strip_prefix(&format!("{base}/?t=")).unwrap().to_owned();
    assert!(app.cli(&["pair"]).await.out.starts_with(&format!("{base}/#pair=")));
    let get = async |path: &str, body: Option<Value>| {
        let (url, auth) = (format!("{base}{path}"), format!("Bearer {token}"));
        let work = move || {
            let agent: ureq::Agent = ureq::Agent::config_builder().http_status_as_error(false).build().into();
            let r = match body {
                Some(b) => agent.post(&url).header("authorization", &auth).send(b.to_string()),
                None => agent.get(&url).header("authorization", &auth).call(),
            };
            serde_json::from_str::<Value>(&r.unwrap().body_mut().read_to_string().unwrap()).unwrap()
        };
        tokio::task::spawn_blocking(work).await.unwrap()
    };
    let needs = get("/api/needs", None).await;
    let ask = &needs["data"][0]["permissions"][0];
    // The page uses the first option for "Allow", so the order of the agent matters.
    let own = app.event("permission", None).await["event"]["options"].as_array().unwrap().iter().map(|o| o["optionId"].clone()).collect::<Vec<_>>();
    let shown = ask["options"].as_array().unwrap().iter().map(|o| o["id"].clone()).collect::<Vec<_>>();
    assert_eq!((own.len() > 1, &shown), (true, &own));
    assert_eq!(get("/api/answer", Some(json!({ "key": key, "id": ask["id"], "option": own[0] }))).await, json!({ "ok": true }));
    assert_eq!(app.cli(&["wait", &key, "--timeout", "15"]).await.out, "Agent is ready.");
    assert_eq!(get("/api/needs", None).await["data"], json!([]));
    let one = get(&format!("/api/session/{key}"), None).await;
    assert_eq!(one["data"]["messages"][0], json!({ "role": "user", "text": "minta izin" }));
    assert!(one["data"]["messages"].as_array().unwrap().len() > 1);

    // A stopped question is no longer waiting.
    assert_eq!(app.cli(&["send", &key, "minta izin", "--no-wait"]).await.code, 0);
    app.cli(&["wait", &key]).await;
    assert_eq!(app.cli(&["cancel", &key]).await.out, "OK");
    assert_eq!(app.cli(&["wait", &key, "--timeout", "15"]).await.out, "Agent is ready.");

    let costs = app.call("getCosts", json!([])).await;
    assert_eq!((&costs["days"][0]["lines"][0]["agent"], &costs["days"][0]["lines"][0]["prompts"]), (&json!("acp:fake"), &json!(2)));
    let found = app.call("quickSearch", json!([key, "minta izin"])).await;
    assert_eq!((&found["files"], &found["texts"][0]["key"]), (&json!([]), &json!(key)));
    assert_eq!(app.call("quickSearch", json!([key, "catat"])).await["files"], json!(["catatan.md"]));

    let run = app.cli(&["run", "codex", "buat", "tes"]).await;
    assert_eq!(run.code, 0);
    assert_eq!(app.of("mao:automationDue"), [json!({ "name": "CLI", "agentId": "codex", "cwd": app.path("project"), "worktree": false, "prompt": "buat tes", "origin": "cli" })]);

    app.all.shutdown().await;
    assert!(!info_file(&app.path("data")).exists() && app.path("data/costs.json").exists());
    let reopen: Value = serde_json::from_str(&std::fs::read_to_string(app.path("data/reopen.json")).unwrap()).unwrap();
    assert_eq!(reopen, json!([key]));
    assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_daily_limit_stops_prompts_from_outside() {
    let app = App::new(true);
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    std::fs::write(app.path("data/costs.json"), json!({ "days": { today: { "claude": { "costs": { "USD": 5 }, "tokens": 0, "prompts": 1 } } }, "budget": 2 }).to_string()).unwrap();
    let app = App { all: {
        let again = App::new(true);
        std::fs::copy(app.path("data/costs.json"), again.path("data/costs.json")).unwrap();
        let options = nayaka_agents::Options { home: app.path("home"), env: std::env::vars().collect(), secrets: Arc::new(Plain), ..Default::default() };
        let log = app.sent.clone();
        NayakaServices::with(app.path("data"), Arc::new(move |c: &str, v| log.lock().unwrap().push((c.into(), v))), options, "", Default::default())
    }, ..app };
    app.all.start();
    let key = app.call("startSession", json!(["acp:fake", app.path("project"), false, false])).await["key"].as_str().unwrap().to_owned();
    app.event("state", Some("ready")).await;
    app.until("control", || info_file(&app.path("data")).exists().then_some(())).await;
    assert!(app.cli(&["send", &key, "halo"]).await.error.contains("Daily cost limit exceeded"));
    let error = app.all.call("sendPrompt", &[json!(key), json!("halo")]).await.unwrap().unwrap_err();
    assert_eq!(error, "BATAS_BIAYA: Today's cost is already US$5.00, over the daily limit of US$2.00.");
    app.call("setBudget", json!([null])).await;
    assert_eq!(app.cli(&["send", &key, "halo"]).await.code, 0);
    app.all.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn webhook_channels_answer() {
    let app = App::new(false);
    let hook = json!({ "name": "Isu", "agentId": "claude", "cwd": app.path("project"), "prompt": "p", "secret": "rahasia" });
    let v = app.call("saveWebhook", json!([hook])).await;
    assert_eq!((&v["hooks"][0]["hasSecret"], &v["running"]), (&json!(true), &json!(false)));
    assert!(!v.to_string().contains("rahasia") && v["hooks"][0].get("token").is_none());
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    assert_eq!(app.call("setWebhookServer", json!([{ "enabled": true, "port": port }])).await["running"], true);
    let url = app.call("getWebhooks", json!([])).await["hooks"][0]["url"].as_str().unwrap().to_owned();
    assert!(url.starts_with(&format!("http://127.0.0.1:{port}/hook/")));
    assert_eq!(app.call("setOutgoingWebhook", json!(["https://example.com/x"])).await["outgoing"], "https://example.com/x");
    assert_eq!(app.call("removeWebhook", json!([v["hooks"][0]["id"]])).await["hooks"], json!([]));
    // A server that cannot start is saved as off.
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let busy = json!({ "enabled": true, "port": taken.local_addr().unwrap().port() });
    assert!(app.all.call("setWebhookServer", &[busy]).await.unwrap().unwrap_err().contains("used by another program"));
    assert_eq!(app.call("getWebhooks", json!([])).await["server"]["enabled"], false);
    app.all.shutdown().await;
}

/// Channels that need the window; the app itself answers them.
/// Runs git in a folder without the settings of this computer.
#[cfg(unix)]
fn git(dir: &Path, args: &[&str]) {
    let own = ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
    assert!(Command::new("git").args(own).args(args).current_dir(dir).env("GIT_CONFIG_GLOBAL", "/dev/null").status().unwrap().success());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_opens_in_a_terminal_with_its_settings() {
    let app = App::with(true, Arc::new(|_| Err("offline".into())), &[("hermes", "echo \"args=$* key=$MY_KEY dir=$(pwd)\"; sleep 30")]);
    let list = app.call("setAgentSettings", json!(["acp:hermes", { "cli": true, "full": true, "args": "--tui", "env": { "MY_KEY": "synthetic-1" } }])).await;
    let hermes = list.as_array().unwrap().iter().find(|a| a["id"] == "acp:hermes").unwrap().clone();
    assert_eq!((&hermes["cli"], &hermes["env"]), (&json!(true), &json!(["MY_KEY"])));
    assert!(!list.to_string().contains("synthetic-1"));

    let project = app.path("project");
    std::fs::write(project.join("a.txt"), "a").unwrap();
    git(&project, &["init", "-q"]);
    git(&project, &["add", "."]);
    git(&project, &["commit", "-qm", "one"]);
    let s = app.call("startCli", json!(["acp:hermes", project, true])).await;
    assert_eq!(s["terminal"], true);
    let branch = s["worktree"]["branch"].as_str().unwrap().to_owned();
    app.call("ptyResize", json!([s["key"], 200, 30])).await;
    let out = app.until("output", || Some(app.of("mao:pty").iter().map(|v| v["data"].as_str().unwrap().to_owned()).collect::<String>()).filter(|t| t.contains("dir="))).await;
    assert!(out.contains("args=--yolo --tui key=synthetic-1"), "{out}");
    let copy = PathBuf::from(out.split("dir=").nth(1).unwrap().lines().next().unwrap().trim());
    assert!(copy != project && copy.join("a.txt").exists(), "{copy:?}");
    // The changes of the copy can be looked at, and an unused copy goes with the session.
    std::fs::write(copy.join("b.txt"), "new").unwrap();
    assert!(app.call("getChanges", json!([s["key"]])).await.to_string().contains("b.txt"));
    std::fs::remove_file(copy.join("b.txt")).unwrap();
    app.call("closeSession", json!([s["key"]])).await;
    assert!(!copy.exists());

    // Closing the app stops the terminal; a copy with work stays as a branch.
    let s = app.call("startCli", json!(["acp:hermes", project, true])).await;
    let second = s["worktree"]["branch"].as_str().unwrap().to_owned();
    let third = app.call("startCli", json!(["acp:hermes", project, true])).await["worktree"]["branch"].as_str().unwrap().to_owned();
    let trees = || String::from_utf8(Command::new("git").args(["worktree", "list", "--porcelain"]).current_dir(&project).output().unwrap().stdout).unwrap();
    let path = trees().split("\n\n").find(|t| t.contains(&second)).unwrap().lines().next().unwrap().trim_start_matches("worktree ").to_owned();
    std::fs::write(Path::new(&path).join("kept.txt"), "work").unwrap();
    app.all.shutdown().await;
    let left = trees();
    assert!(left.contains(&second) && !left.contains(&third) && !left.contains(&branch), "{left}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_model_for_new_chats_is_chosen_in_the_settings() {
    let app = App::new(true);
    let fake = |list: Value| list.as_array().unwrap().iter().find(|a| a["id"] == "acp:fake").unwrap().clone();
    assert!(fake(app.call("listAgents", json!([])).await).get("options").is_none(), "nothing is known before the first session");
    let start = || async {
        let s = app.call("startSession", json!(["acp:fake", app.path("project"), false, false])).await;
        app.until("ready", || app.of("mao:event").into_iter().find(|v| v["sessionKey"] == s["key"] && v["event"]["state"] == "ready")).await;
        let last = app.of("mao:event").into_iter().rfind(|v| v["sessionKey"] == s["key"] && v["event"]["kind"] == "config").unwrap();
        last["event"]["options"].as_array().unwrap().iter().find(|o| o["category"] == "model").unwrap()["currentValue"].clone()
    };
    assert_eq!(start().await, "a");
    let model = fake(app.call("listAgents", json!([])).await)["options"][0].clone();
    assert_eq!((&model["category"], &model["currentValue"], model["options"].as_array().unwrap().len()), (&json!("model"), &Value::Null, 2));
    let now = fake(app.call("setAgentDefault", json!(["acp:fake", model["id"], "b"])).await);
    assert_eq!(now["options"][0]["currentValue"], "b");
    assert_eq!(start().await, "b");
    assert!(app.all.call("setAgentDefault", &[json!("acp:fake"), model["id"].clone(), json!("unknown")]).await.unwrap().is_err());
    let now = fake(app.call("setAgentDefault", json!(["acp:fake", model["id"], null])).await);
    assert_eq!(now["options"][0]["currentValue"], Value::Null);
    assert_eq!(start().await, "a");
    app.all.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_is_downloaded_from_its_source_when_the_user_asks() {
    let program = "#!/bin/sh\n";
    let registry = json!({ "version": "1.0.0", "agents": [{
        "id": "demo", "name": "Demo", "version": "1.0.0", "description": "A test", "website": "https://demo.dev", "icon": "https://demo.dev/icon.svg",
        "distribution": { "binary": { (nayaka_agents::acp_registry::target()): {
            "archive": "https://files.demo.dev/agent", "cmd": "./agent", "args": ["acp"], "sha256": nayaka_data::memory::sha256(program),
        } } },
    }] });
    let asked = Arc::new(Mutex::new(vec![]));
    let log = asked.clone();
    let app = App::with(true, Arc::new(move |url| {
        log.lock().unwrap().push(url.to_owned());
        Ok(match url {
            "https://files.demo.dev/agent" => program.into(),
            "https://demo.dev/icon.svg" => r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M1 1h14v14z"/></svg>"#.into(),
            _ => registry.to_string().into_bytes(),
        })
    }), &[]);
    let row = |all: &Value, key: &str, id: &str| all.as_array().unwrap().iter().find(|a| a[key] == id).cloned().unwrap_or_default();

    let list = app.call("mao:listRegistry", json!([])).await;
    let demo = row(&list, "id", "demo");
    assert_eq!((&demo["method"], &demo["from"], &demo["website"], &demo["agentId"]), (&json!("binary"), &json!("files.demo.dev"), &json!("https://demo.dev"), &Value::Null));
    // This one has no download the app knows: only its website.
    let aider = row(&list, "id", "aider");
    assert_eq!((&aider["method"], aider["website"].as_str().is_some_and(|w| w.starts_with("https://"))), (&Value::Null, true));
    assert_eq!(asked.lock().unwrap().len(), 1, "looking at the list downloads nothing else");

    let mine = app.call("mao:installRegistryAgent", json!(["demo"])).await;
    let own = row(&mine, "id", "acp:demo");
    assert_eq!((&own["name"], &own["installed"]), (&json!("Demo"), &json!(true)));
    assert!(asked.lock().unwrap().iter().any(|u| u == "https://files.demo.dev/agent"));
    assert!(own["icon"].as_str().is_some_and(|i| i.contains("svg")), "the logo comes along: {own}");
    let demo = row(&app.call("mao:listRegistry", json!([])).await, "id", "demo");
    assert_eq!((&demo["installedVersion"], &demo["agentId"]), (&json!("1.0.0"), &json!("acp:demo")));

    let mine = app.call("mao:removeCustomAgent", json!(["acp:demo"])).await;
    assert_eq!(row(&mine, "id", "acp:demo"), Value::Null);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn updates_are_found_and_only_installed_when_asked() {
    // The program tells its version from a file, which its update command changes.
    let codex = "v=$(cat \"$HOME/version\"); case $1 in --version) echo \"codex-cli $v\";; update) echo 0.181.0 > \"$HOME/version\";; esac";
    let npm: nayaka_agents::DownloadFn = Arc::new(|url| match url {
        "https://registry.npmjs.org/@openai/codex/latest" => Ok(br#"{"version":"0.181.0"}"#.to_vec()),
        _ => Err("offline".into()),
    });
    let app = App::with(true, npm, &[("codex", codex)]);
    let version = app.path("home/version");
    std::fs::write(&version, "0.180.0").unwrap();
    let entry = app.path("data/tools/adapters/codex/node_modules/@agentclientprotocol/codex-acp");
    std::fs::create_dir_all(&entry).unwrap();
    std::fs::write(entry.join("package.json"), r#"{"bin":"index.js"}"#).unwrap();
    std::fs::write(entry.join("index.js"), "").unwrap();

    assert_eq!(app.call("getAgentUpdates", json!([])).await, "off");
    let found = app.call("checkAgentUpdates", json!([false])).await;
    assert_eq!(found, json!({ "updates": [{ "id": "codex", "name": "Codex", "from": "0.180.0", "to": "0.181.0", "registry": null, "inUse": false }], "done": [] }));
    assert_eq!(std::fs::read_to_string(&version).unwrap(), "0.180.0", "looking changes nothing");
    // Not while a session uses it.
    let s = app.call("startCli", json!(["codex", app.path("project"), false])).await;
    let waits = app.call("checkAgentUpdates", json!([true])).await;
    assert_eq!((&waits["updates"][0]["inUse"], &waits["done"]), (&json!(true), &json!([])));
    app.call("closeSession", json!([s["key"]])).await;
    let done = app.call("checkAgentUpdates", json!([true])).await;
    assert_eq!((&done["updates"], &done["done"][0]["to"]), (&json!([]), &json!("0.181.0")));
    assert_eq!(std::fs::read_to_string(&version).unwrap().trim(), "0.181.0");
    app.all.shutdown().await;
}

const WINDOW: [&str; 26] = [
    "appInfo", "designPick", "getBackground", "getLogin", "openExternal", "openLogsFolder", "openPreview", "openSessionFolder", "pickAttachmentFolder",
    "pickAttachments", "pickFolder", "setActiveSession", "setBackground", "setLogin", "setUiLang", "setZoom", "addSkill", "importPick",
    "startRecording", "recordingState", "cancelRecording", "finishRecording", "playSound", "loadReading", "playReading", "stopReading",
];

#[tokio::test(flavor = "multi_thread")]
async fn every_channel_of_the_window_has_an_owner() {
    let bridge = std::fs::read_to_string(app_v3().join("src/main/preload.ts")).unwrap();
    let mut channels: Vec<&str> = bridge.split("invoke(\"mao:").skip(1).filter_map(|p| p.split('"').next()).collect();
    // The channels only this app has.
    let types = std::fs::read_to_string(app_v3().join("src/shared/types.ts")).unwrap();
    let own = types.split("export interface AppApi {").nth(1).unwrap().split("\n}").next().unwrap();
    let own: Vec<&str> = own.lines().filter_map(|l| l.strip_prefix("  ")?.split_once('(').map(|(name, _)| name)).filter(|n| n.bytes().all(|b| b.is_ascii_alphabetic()) && !n.starts_with("on")).collect();
    assert!(own.contains(&"startCli") && own.contains(&"getDictation"), "{own:?}");
    channels.extend(own);
    channels.sort();
    channels.dedup();
    assert!(channels.len() > 120, "{}", channels.len());
    let app = App::new(false);
    let mut missing = vec![];
    for c in channels {
        // An error is an answer too: nothing here gets the arguments it needs.
        let done = tokio::time::timeout(Duration::from_secs(20), app.all.call(c, &[])).await.unwrap_or_else(|_| panic!("{c} hangs"));
        if done.is_none() && !WINDOW.contains(&c) {
            missing.push(c);
        }
    }
    assert!(missing.is_empty(), "{missing:?}");
    app.all.shutdown().await;
}
