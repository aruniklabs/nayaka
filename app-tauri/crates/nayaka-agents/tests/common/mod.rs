#![allow(dead_code)]
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use nayaka_agents::acp::Launch;
use nayaka_agents::session::{AgentSession, AllowFn, EventFn, SaveFn, Setup, Timing};
use nayaka_data::memory::ProjectMemory;
use nayaka_data::registry::Env;
use serde_json::Value;

pub fn env() -> Env {
    std::env::vars().collect()
}

pub fn env_with(more: &[(&str, &str)]) -> Env {
    env().into_iter().chain(more.iter().map(|(k, v)| (k.to_string(), v.to_string()))).collect()
}

pub fn node() -> String {
    static NODE: OnceLock<String> = OnceLock::new();
    NODE.get_or_init(|| {
        let out = Command::new("node").args(["-p", "process.execPath"]).output().expect("Node.js is needed for the tests");
        String::from_utf8(out.stdout).unwrap().trim().into()
    })
    .clone()
}

/// The fake agent of the Electron tests, built outside the source folders.
pub fn fake() -> PathBuf {
    static FAKE: OnceLock<PathBuf> = OnceLock::new();
    FAKE.get_or_init(|| {
        let app = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../app-v3");
        let tmp = Path::new(env!("CARGO_TARGET_TMPDIR"));
        let (own, out) = (tmp.join(format!("fake-agent-{}.js", std::process::id())), tmp.join("fake-agent.js"));
        let done = Command::new(app.join(if cfg!(windows) { "node_modules/.bin/esbuild.cmd" } else { "node_modules/.bin/esbuild" }))
            .arg(app.join("test/fake-agent.ts"))
            .args(["--bundle", "--platform=node", "--format=cjs", "--log-level=error"])
            .arg(format!("--outfile={}", own.display()))
            .status()
            .expect("esbuild from app-v3/node_modules is needed (npm ci in app-v3)");
        assert!(done.success());
        std::fs::rename(own, &out).unwrap();
        out
    })
    .clone()
}

pub fn launch(more: &[(&str, &str)]) -> Launch {
    Launch { command: node(), args: vec![fake().to_string_lossy().into()], env: env_with(more) }
}

/// Waits until `ok` gives something.
pub async fn until<T>(what: &str, mut ok: impl FnMut() -> Option<T>) -> T {
    let end = Instant::now() + Duration::from_secs(15);
    loop {
        if let Some(v) = ok() {
            return v;
        }
        assert!(Instant::now() < end, "timeout: {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

pub async fn sleep(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

/// Everything a session sent.
#[derive(Clone, Default)]
pub struct Events(Arc<Mutex<Vec<Value>>>);

impl Events {
    pub fn sink(&self) -> EventFn {
        let all = self.0.clone();
        Arc::new(move |e| all.lock().unwrap().push(e))
    }
    pub fn all(&self) -> Vec<Value> {
        self.0.lock().unwrap().clone()
    }
    pub fn len(&self) -> usize {
        self.all().len()
    }
    pub fn of(&self, kind: &str) -> Vec<Value> {
        self.all().into_iter().filter(|e| e["kind"] == kind).collect()
    }
    pub fn states(&self) -> Vec<String> {
        self.of("state").iter().map(|e| e["state"].as_str().unwrap().into()).collect()
    }
    pub fn notices(&self) -> Vec<String> {
        self.of("notice").iter().map(|e| e["text"].as_str().unwrap().into()).collect()
    }
    pub fn agent_text(&self) -> String {
        self.of("message").iter().filter(|e| e["role"] == "agent").map(|e| e["text"].as_str().unwrap().to_owned()).collect()
    }
    pub async fn wait(&self, what: &str, ok: impl Fn(&Value) -> bool) -> Value {
        until(what, || self.all().into_iter().find(&ok)).await
    }
    pub async fn state(&self, name: &str) -> Value {
        self.wait(name, |e| e["kind"] == "state" && e["state"] == name).await
    }
    /// Waits for a tool row with this status.
    pub async fn tool(&self, id: &str, status: &str) {
        self.wait(status, |e| e["kind"] == "tool" && e["toolCallId"] == id && e["status"] == status).await;
    }
    pub fn statuses(&self, id: &str) -> Vec<String> {
        self.of("tool").iter().filter(|e| e["toolCallId"] == id).filter_map(|e| Some(e["status"].as_str()?.into())).collect()
    }
}

pub struct Test {
    pub session: Arc<AgentSession>,
    pub events: Events,
}

/// A session of the fake agent; the program is stopped with it.
impl Drop for Test {
    fn drop(&mut self) {
        self.session.close();
    }
}

#[derive(Default)]
pub struct Opts {
    pub launch: Option<Launch>,
    pub cwd: Option<PathBuf>,
    pub mcp: Vec<Value>,
    pub memory: Option<ProjectMemory>,
    pub save: Option<SaveFn>,
    pub allow_all: Option<AllowFn>,
    pub timing: Timing,
}

pub fn session_with(more: &[(&str, &str)], o: Opts) -> Test {
    let events = Events::default();
    let session = AgentSession::new(Setup {
        launch: o.launch.unwrap_or_else(|| launch(more)),
        cwd: o.cwd.unwrap_or_else(std::env::temp_dir),
        login_hint: "how to log in".into(),
        emit: events.sink(),
        mcp: o.mcp,
        memory: o.memory.map(Arc::new),
        save: o.save,
        allow_all: o.allow_all,
        timing: o.timing,
    });
    Test { session, events }
}

pub fn session(more: &[(&str, &str)]) -> Test {
    session_with(more, Opts::default())
}

/// A started session.
pub async fn ready(more: &[(&str, &str)]) -> Test {
    let t = session(more);
    t.session.start().await;
    assert!(t.session.is_ready(), "{:?}", t.events.all());
    t
}

/// Running programs with this text in their environment. A finished one that is not collected yet does not count.
#[cfg(target_os = "linux")]
pub fn programs_with(mark: &str) -> Vec<String> {
    let mut out = vec![];
    for p in std::fs::read_dir("/proc").unwrap().flatten().map(|e| e.path()) {
        let Ok(env) = std::fs::read(p.join("environ")) else { continue };
        if String::from_utf8_lossy(&env).contains(mark) && !std::fs::read_to_string(p.join("stat")).unwrap_or_default().contains(") Z") {
            out.push(p.display().to_string());
        }
    }
    out
}
