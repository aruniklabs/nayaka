//! Agent side of Nayaka: starting coding agents over ACP, sessions and groups, the message queue, delegated tasks,
//! terminals and the ACP Registry. Channels, data shapes and texts are those of the Electron version (`LazySessionApi` in `window/src/shared/types.ts`).

pub mod acp;
pub mod acp_registry;
pub mod agents;
mod channels;
pub mod command;
pub mod delegate_mcp;
pub mod delegation;
mod entry;
pub mod group;
pub mod handoff;
pub mod known;
pub mod prefs;
pub mod pty;
pub mod queue;
pub mod session;
pub mod updates;
mod view;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use nayaka_data::NayakaData;
use nayaka_data::attachments::describe;
use nayaka_data::memory::{ActionLog, ProjectMemory};
use nayaka_data::registry::Env;
use nayaka_data::secrets::{self, SecretBox};
use nayaka_data::settings::{Settings, default_choices};
use nayaka_data::util::{Result, cut16, iso, list, lock, now_ms, pick, read_json, text, trim, write_atomic};
use nayaka_git::{NayakaGit, SessionInfo, git};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use acp::Launch;
use agents::{Agent, Catalog};
use command::Finder;
use delegation::{Hub, Job, Parent, mcp_server};
use entry::{Entry, QueueHooks, State, TurnMark, Work};
use group::{Candidate, GroupSession, Layout, Workspaces};
use pty::PtySession;
use queue::PromptQueue;
pub use view::SessionView;
use session::{AgentSession, EventFn, Fut, Setup, Timing, notice};

pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;
pub type DownloadFn = Arc<dyn Fn(&str) -> Result<Vec<u8>> + Send + Sync>;

/// What this crate asks the rest of the app (costs, routing, webhooks). Called often: must not block, and must not
/// call this crate back.
pub trait Host: Send + Sync {
    /// The cost of today and the daily limit in US dollars, when the limit is reached.
    fn over_budget(&self) -> Option<(f64, f64)> {
        None
    }
    /// A "usage", "tokens" or "turn_end" event. `source` is "session:member".
    fn observe(&self, _source: &str, _agent: &str, _event: &Value) {}
    /// The counters of this source ("session" or "session:member") start again at zero.
    fn forget(&self, _source: &str) {}
    /// Which member of a group should answer (Auto mode): member id and reason.
    fn route(&self, _text: &str, _members: &[Candidate], _lead: &str, _last: Option<&str>) -> Option<(String, String)> {
        None
    }
    /// A message was answered; the body of the outgoing webhook.
    fn turn_done(&self, _payload: Value) {}
}

struct Alone;
impl Host for Alone {}

pub struct Options {
    pub home: PathBuf,
    pub env: Env,
    pub secrets: Arc<dyn SecretBox>,
    pub host: Arc<dyn Host>,
    /// Program and arguments that run [`delegate_mcp::run`].
    pub delegate: (String, Vec<String>),
    pub timing: Timing,
    pub download: DownloadFn,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            home: std::env::home_dir().unwrap_or_default(),
            env: std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect(),
            secrets: secrets::system(),
            host: Arc::new(Alone),
            delegate: (std::env::current_exe().unwrap_or_default().to_string_lossy().into_owned(), vec!["--delegate-mcp".into()]),
            timing: Timing::default(),
            download: Arc::new(acp_registry::download),
        }
    }
}

/// Answers the data crate's questions about open sessions and installed agents.
struct Link(Weak<Inner>);
impl nayaka_data::Host for Link {
    fn is_open(&self, key: &str) -> bool {
        self.0.upgrade().is_some_and(|i| i.find(key).is_some())
    }
    fn agent_problem(&self, id: &str) -> Option<String> {
        self.0.upgrade()?.catalog.problem(id)
    }
}

pub(crate) struct Inner {
    me: Weak<Inner>,
    data_dir: PathBuf,
    emit: Emit,
    catalog: Catalog,
    data: NayakaData,
    git: NayakaGit,
    host: Arc<dyn Host>,
    delegate: (String, Vec<String>),
    timing: Timing,
    download: DownloadFn,
    sessions: Mutex<HashMap<String, Arc<Entry>>>,
    opened: AtomicU64,
    hub: Arc<Hub>,
    /// Questions of agents that do a delegated task: shown id → session and its own id.
    delegated: Mutex<HashMap<String, (Arc<AgentSession>, String)>>,
    registry: Mutex<Option<(Instant, Vec<Value>)>>,
    /// The models and efforts each agent offered last, for Settings > Agents (`agent-options.json`).
    offered: Mutex<Map<String, Value>>,
    /// Registry agents being installed and sessions being resumed; a double click does not do it twice.
    once: Mutex<HashSet<String>>,
    quitting: AtomicBool,
}

/// Agent side of the app. Must be used inside a tokio runtime; `new` itself does not need one.
#[derive(Clone)]
pub struct NayakaAgents {
    inner: Arc<Inner>,
}

impl NayakaAgents {
    pub fn new(data_dir: PathBuf, emit: Emit) -> Self {
        Self::with(data_dir, emit, Options::default())
    }

    pub fn with(data_dir: PathBuf, emit: Emit, o: Options) -> Self {
        let inner = Arc::new_cyclic(|me: &Weak<Inner>| {
            let (weak, raw) = (me.clone(), emit.clone());
            let git_emit: Emit = Arc::new(move |channel, v| match weak.upgrade() {
                Some(i) => i.on_git(channel, v),
                None => raw(channel, v),
            });
            let weak = me.clone();
            let runner = Arc::new(move |parent, agent, task, id| delegate(weak.clone(), parent, agent, task, id));
            Inner {
                me: me.clone(),
                catalog: Catalog::new(&data_dir, o.home.clone(), o.env.clone(), o.secrets.clone()),
                data: NayakaData::with(data_dir.clone(), emit.clone(), o.home, o.env, o.secrets, Arc::new(Link(me.clone()))),
                git: NayakaGit::new(data_dir.clone(), git_emit),
                offered: Mutex::new(read_json(&data_dir.join("agent-options.json")).ok().and_then(|v| v.as_object().cloned()).unwrap_or_default()),
                data_dir,
                emit,
                host: o.host,
                delegate: o.delegate,
                timing: o.timing,
                download: o.download,
                sessions: Mutex::default(),
                opened: AtomicU64::new(0),
                hub: Hub::new(runner, delegation::WAIT),
                delegated: Mutex::default(),
                registry: Mutex::default(),
                once: Mutex::default(),
                quitting: AtomicBool::new(false),
            }
        });
        NayakaAgents { inner }
    }

    /// Sessions, settings and MCP servers. Its channels are not answered by [`NayakaAgents::call`].
    pub fn data(&self) -> &NayakaData {
        &self.inner.data
    }

    /// Working copies and files. Its channels are not answered by [`NayakaAgents::call`].
    pub fn git(&self) -> &NayakaGit {
        &self.inner.git
    }

    /// Handles one channel, with or without "mao:". None when the channel belongs to another crate.
    pub async fn call(&self, channel: &str, args: &[Value]) -> Option<Result<Value>> {
        let name = channel.strip_prefix("mao:").unwrap_or(channel);
        self.inner.answer(name, args).await
    }

    /// Before the app closes: saves everything, remembers which sessions were open and stops all agents. Working
    /// copies stay, so unmerged changes are not lost and sessions can be resumed.
    pub async fn shutdown(&self) {
        let i = &self.inner;
        i.quitting.store(true, SeqCst);
        i.hub.close();
        let mut all: Vec<Arc<Entry>> = lock(&i.sessions).values().cloned().collect();
        all.sort_by_key(|e| e.number);
        let keys: Vec<&str> = all.iter().filter(|e| !e.is_terminal()).map(|e| e.key.as_str()).collect();
        let _ = std::fs::write(i.data_dir.join("reopen.json"), json!(keys).to_string());
        let closing = all.iter().cloned().map(|e| {
            let i = i.clone();
            tokio::spawn(async move {
                i.save(&e, true).await;
                stop(&e).await;
                // A terminal session is not saved, so nothing would point to its copy after this.
                if e.is_terminal() && lock(&e.st).info.wt.is_some() {
                    i.git.close_session(&e.key).await;
                }
            })
        });
        for c in closing.collect::<Vec<_>>() {
            let _ = c.await;
        }
        lock(&i.sessions).clear();
    }
}

/// Stops the agents of a session and waits until they are gone.
async fn stop(e: &Entry) {
    let sessions = match e.work() {
        Some(Work::Solo(s)) => {
            s.close();
            vec![s]
        }
        Some(Work::Group(g)) => {
            g.close();
            g.sessions()
        }
        Some(Work::Terminal(p)) => {
            p.close();
            vec![]
        }
        None => vec![],
    };
    for s in sessions {
        s.stopped(Duration::from_secs(2)).await;
    }
}

/// A new session that is not open yet.
#[derive(Default)]
struct Draft {
    key: String,
    agent_id: Option<String>,
    agent_name: String,
    cwd: PathBuf,
    agent_cwd: PathBuf,
    into: Option<String>,
    created_at: Option<Value>,
    share_memory: bool,
    imported_from: Option<Value>,
    /// Name of the action log.
    log: String,
    terminal: bool,
    state: State,
}

struct Made {
    session: Arc<AgentSession>,
    /// Problems with MCP servers.
    notes: Vec<Value>,
    mcp: Vec<String>,
}

/// Git folders of a group, for the modes that look at changes.
struct Folders {
    git: NayakaGit,
    key: String,
}

impl Folders {
    fn usable(&self, member: &str) -> impl Future<Output = Option<PathBuf>> + Send + 'static {
        let dir = self.git.folder_of(&self.key, Some(member));
        async move {
            let dir = dir?;
            git::repo_info(&dir).await.ok()??.has_commits.then_some(dir)
        }
    }
}

impl Workspaces for Folders {
    fn snapshot(&self, member: &str) -> Fut<Option<String>> {
        let dir = self.usable(member);
        Box::pin(async move { git::snapshot_tree(&dir.await?).await.ok() })
    }
    fn diff(&self, member: &str, since: Option<String>) -> Fut<Option<String>> {
        let dir = self.usable(member);
        Box::pin(async move {
            let (text, cut) = git::diff_text(&dir.await?, since.as_deref().unwrap_or("HEAD"), 40_000).await.ok()?;
            Some(if cut { format!("{text}\n[diff truncated because it is too long; read the file directly]") } else { text })
        })
    }
}

fn step(tone: &str, text: String) -> Value {
    json!({ "kind": "step", "text": text, "tone": tone })
}

fn pairs(all: &[(String, String)]) -> Vec<Value> {
    all.iter().map(|(name, value)| json!({ "name": name, "value": value })).collect()
}

impl Inner {
    fn arc(&self) -> Result<Arc<Inner>> {
        self.me.upgrade().ok_or("Nayaka is closing.".into())
    }

    /// Runs work that waits for the disk, the keyring or a program outside the async threads.
    async fn blocking<T: Send + 'static>(&self, f: impl FnOnce(&Inner) -> Result<T> + Send + 'static) -> Result<T> {
        let me = self.arc()?;
        tokio::task::spawn_blocking(move || f(&me)).await.map_err(|e| e.to_string())?
    }

    fn find(&self, key: &str) -> Option<Arc<Entry>> {
        lock(&self.sessions).get(key).cloned()
    }

    fn entry(&self, key: &Value) -> Result<Arc<Entry>> {
        key.as_str().and_then(|k| self.find(k)).ok_or("Session not found.".into())
    }

    // ---------- Events ----------

    /// Shows an event in the window and keeps it in the conversation.
    fn send(&self, e: &Arc<Entry>, event: Value, speaker: Option<&str>) {
        if !e.is_terminal()
            && matches!(text(&event, "kind"), Some("usage" | "tokens" | "turn_end"))
            && let Some(agent) = e.agent_of(speaker)
        {
            self.host.observe(&format!("{}:{}", e.key, speaker.unwrap_or_default()), &agent, &event);
        }
        if e.show(event, speaker, &self.emit) {
            self.schedule_save(e);
        }
    }

    fn agent_event(&self, e: &Arc<Entry>, event: Value, speaker: Option<&str>) {
        e.log_event(&event);
        if event["kind"] == "config" {
            self.keep_offer(e.agent_of(speaker), list(&event, "options"));
        }
        self.send(e, event, speaker);
    }

    /// Remembers which models and efforts an agent has.
    fn keep_offer(&self, agent: Option<String>, options: &[Value]) {
        let own = |o: &&Value| matches!(text(o, "category"), Some("model" | "thought_level")) && o["type"] == "select";
        let all: Vec<Value> = options.iter().filter(own).map(|o| pick(o, &["id", "name", "category", "type", "options"]).into()).collect();
        let Some(agent) = agent.filter(|_| !all.is_empty()) else { return };
        let mut offered = lock(&self.offered);
        if offered.get(&agent).and_then(Value::as_array) == Some(&all) {
            return;
        }
        offered.insert(agent, all.into());
        // Only a convenience: when it cannot be written, it is filled again by the next session.
        let _ = write_atomic(&self.data_dir.join("agent-options.json"), Value::Object(offered.clone()).to_string().as_bytes());
    }

    fn events(&self, e: &Arc<Entry>) -> EventFn {
        let (me, e) = (self.me.clone(), Arc::downgrade(e));
        Arc::new(move |event| {
            if let Some((i, e)) = me.upgrade().zip(e.upgrade()) {
                i.agent_event(&e, event, None);
            }
        })
    }

    fn on_git(&self, channel: &str, v: Value) {
        let Some(e) = text(&v, "sessionKey").and_then(|k| self.find(k)) else {
            // Its log lines and notes are only for a session.
            if !matches!(channel, "nayaka:log" | "nayaka:note") {
                (self.emit)(channel, v);
            }
            return;
        };
        match channel {
            "mao:event" => self.send(&e, v["event"].clone(), None),
            "nayaka:log" => {
                let kind = text(&v, "type").unwrap_or_default();
                match kind {
                    "setup_start" | "action_start" => drop(e.jobs.fetch_add(1, SeqCst)),
                    "setup_end" | "action_end" => drop(e.jobs.fetch_sub(1, SeqCst)),
                    _ => {}
                }
                e.write_log(kind, v["data"].clone());
                // A merge or a checkpoint changes what is saved about the working copy.
                self.schedule_save(&e);
            }
            "nayaka:note" => {
                let note = text(&v, "text").unwrap_or_default();
                match e.work() {
                    Some(Work::Solo(s)) => s.queue_note(note),
                    Some(Work::Group(g)) => g.note(note),
                    _ => {}
                }
            }
            _ => (self.emit)(channel, v),
        }
    }

    // ---------- Saving ----------

    /// Saves a little later, so not every piece of an answer writes the file.
    fn schedule_save(&self, e: &Arc<Entry>) {
        if e.is_terminal() || e.gone.load(SeqCst) || e.save_due.swap(true, SeqCst) {
            return;
        }
        let (me, e) = (self.me.clone(), e.clone());
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            e.save_due.store(false, SeqCst);
            if let Some(i) = me.upgrade() {
                i.save(&e, false).await;
            }
        });
    }

    /// `last`: the session closes; later saves do nothing.
    async fn save(&self, e: &Arc<Entry>, last: bool) -> bool {
        let _one = e.saving.lock().await;
        if e.gone.load(SeqCst) {
            return false;
        }
        if last {
            e.gone.store(true, SeqCst);
        }
        if e.is_terminal() {
            return false;
        }
        // A long Git action can hold the copy; then what was known before is saved.
        if let Ok(Some(info)) = tokio::time::timeout(Duration::from_secs(3), self.git.snapshot(&e.key)).await {
            lock(&e.st).info = info;
        }
        let entry = e.clone();
        match self.blocking(move |i| i.data.save_session(&entry.saved())).await {
            Ok(()) => true,
            Err(error) => {
                e.write_log("session_save_failed", json!({ "error": error }));
                false
            }
        }
    }

    /// The file exists only while a prompt waits or runs.
    fn save_queue(&self, e: &Entry) {
        // When the app closes, a running prompt stays in the file, so it is offered again after the restart.
        if self.quitting.load(SeqCst) {
            return;
        }
        let Some(q) = &e.queue else { return };
        let _one = lock(&e.queue_file);
        if q.has_pending_work() {
            // A failed write does not stop the queue.
            let _ = self.data.store().save_queue(&e.key, &q.save_state());
        } else {
            self.data.store().delete_queue(&e.key);
        }
    }

    // ---------- Making sessions ----------

    /// An entry that is not in the list of open sessions yet.
    fn draft(&self, d: Draft) -> Arc<Entry> {
        let saved = self.data.store().load_queue(&d.key);
        Arc::new_cyclic(|me| Entry {
            queue: (!d.terminal).then(|| PromptQueue::new(Arc::new(QueueHooks { inner: self.me.clone(), entry: me.clone() }), saved.as_ref())),
            log: ActionLog::new(&self.data_dir.join("logs"), &d.key, &d.log).ok(),
            key: d.key,
            number: self.opened.fetch_add(1, SeqCst),
            agent_id: d.agent_id,
            cwd: d.cwd,
            agent_cwd: d.agent_cwd,
            into: d.into,
            created_at: d.created_at.unwrap_or_else(|| now_ms().into()),
            share_memory: d.share_memory,
            imported_from: d.imported_from,
            st: Mutex::new(State { agent_name: d.agent_name, ..d.state }),
            running: AtomicBool::new(false),
            jobs: Default::default(),
            gone: AtomicBool::new(false),
            save_due: AtomicBool::new(false),
            saving: Default::default(),
            queue_file: Mutex::default(),
        })
    }

    /// Puts a finished entry in the list of open sessions.
    fn open(&self, e: &Arc<Entry>, work: Work) {
        let info = {
            let mut st = lock(&e.st);
            st.work = Some(work);
            st.info.cwd = e.cwd.clone();
            st.info.agent_cwd = e.agent_cwd.clone();
            st.info.agent_name = st.agent_name.clone();
            st.info.terminal = e.is_terminal();
            st.info.clone()
        };
        self.git.open(&e.key, info);
        lock(&self.sessions).insert(e.key.clone(), e.clone());
    }

    fn agent(&self, id: &Value, error: &str) -> Result<Agent> {
        id.as_str().and_then(|id| self.catalog.get(id)).ok_or(error.into())
    }

    /// Makes the session of one agent, not started yet. Without `entry` it is a helper that cannot hand out tasks.
    async fn make(&self, agent_id: &str, cwd: &Path, emit: EventFn, memory: Option<Arc<ProjectMemory>>, entry: Option<&Arc<Entry>>) -> Result<Made> {
        let (id, delegates) = (agent_id.to_owned(), entry.is_some());
        let (agent, launch, mut mcp, notes, others) = self
            .blocking(move |i| {
                let agent = i.agent(&json!(id), "Unknown agent.")?;
                let launch = i.catalog.launch(&agent, &i.variables(&agent.id)?)?;
                let (mcp, notes) = i.mcp_servers(&agent.id)?;
                let others = if delegates && Settings::read(&i.data_dir).delegation { i.catalog.others(&agent.id) } else { vec![] };
                Ok((agent, launch, mcp, notes, others))
            })
            .await?;
        if let Some(e) = entry.filter(|_| !others.is_empty()) {
            let parent = Parent { key: e.key.clone(), cwd: cwd.to_string_lossy().into_owned(), from: agent.name.clone(), agents: others.clone() };
            let (url, token) = self.hub.register(parent)?;
            mcp.push(mcp_server(&self.delegate, &url, &token, &agent.name, &others));
        }
        let save = entry.map(|e| {
            let (me, e) = (self.me.clone(), Arc::downgrade(e));
            Arc::new(move || -> Fut<bool> {
                let both = me.upgrade().zip(e.upgrade());
                Box::pin(async move {
                    let Some((i, e)) = both else { return false };
                    !e.running.load(SeqCst) && e.jobs.load(SeqCst) == 0 && i.save(&e, false).await
                })
            }) as session::SaveFn
        });
        let names = mcp.iter().filter_map(|m| text(m, "name")).map(Into::into).collect();
        // Read at every question, so turning it off also counts for open sessions.
        let allow_all = {
            let (me, id) = (self.me.clone(), agent.id.clone());
            Some(Arc::new(move || me.upgrade().is_some_and(|i| i.catalog.prefs.get(&id).full)) as session::AllowFn)
        };
        let session = AgentSession::new(Setup { launch, cwd: cwd.into(), login_hint: agent.login_hint, emit, mcp, memory, save, allow_all, timing: self.timing });
        if agent.id == "opencode" {
            session.queue_note("Reuse successful tool results while inputs are unchanged. Batch independent read-only checks when possible. After a failure, diagnose it before retrying. Recheck after changes or when verification is requested.");
        }
        Ok(Made { session, notes, mcp: names })
    }

    /// Variables for the program of an agent: its active account, and those of Settings > Agents.
    fn variables(&self, agent: &str) -> Result<Vec<(String, String)>> {
        let account = lock(self.data.accounts()).env_active(agent)?;
        Ok([account, self.catalog.prefs.env(agent)?].concat())
    }

    /// The MCP servers that are on for an agent, in ACP form. A broken one is left out with a note.
    fn mcp_servers(&self, agent: &str) -> Result<(Vec<Value>, Vec<Value>)> {
        let (mut out, mut notes) = (vec![], vec![]);
        // Agents the user added are not part of the MCP and skill settings.
        if agent.starts_with("acp:") {
            return Ok((out, notes));
        }
        for m in self.data.registry(|r| Ok(r.mcp_for(agent)))? {
            let m = match m {
                Ok(m) => m,
                Err(e) => {
                    notes.push(notice("error", format!("{e} This session runs without it.")));
                    continue;
                }
            };
            if m.transport != "stdio" {
                out.push(json!({ "type": m.transport, "name": m.name, "url": m.url, "headers": pairs(&m.headers) }));
                continue;
            }
            match Finder::here(self.catalog.env()).resolve(m.command.as_deref().unwrap_or_default(), m.args) {
                Ok(r) => {
                    if let Some(w) = r.warning {
                        notes.push(notice("info", format!("Server MCP \"{}\": {w}", m.name)));
                    }
                    out.push(json!({ "name": m.name, "command": r.command, "args": r.args, "env": pairs(&m.env) }));
                }
                Err(e) => notes.push(notice("error", format!("Server MCP \"{}\" skipped: {e}", m.name))),
            }
        }
        Ok((out, notes))
    }

    /// The model and effort the user chose last, for a new session.
    async fn first_choices(&self, agent: &str) -> Vec<Value> {
        let agent = agent.to_owned();
        let all = self.blocking(move |i| Ok(default_choices(&i.data_dir, i.data.store()).get(&agent).and_then(Value::as_array).cloned())).await;
        all.ok().flatten().unwrap_or_default()
    }

    async fn memory(&self, cwd: &Path, agent: &str, branch: Option<String>) -> Result<Arc<ProjectMemory>> {
        ProjectMemory::new(&self.data_dir, cwd, agent, branch.as_deref()).map(Arc::new)
    }

    fn new_group(&self, e: &Arc<Entry>, layout: Layout) -> Arc<GroupSession> {
        let (me, entry) = (self.me.clone(), Arc::downgrade(e));
        let host = self.host.clone();
        GroupSession::new(
            Arc::new(move |event, speaker| {
                if let Some((i, e)) = me.upgrade().zip(entry.upgrade()) {
                    i.agent_event(&e, event, speaker);
                }
            }),
            Arc::new(Folders { git: self.git.clone(), key: e.key.clone() }),
            layout,
            Some(Arc::new(move |t, members, lead, last| host.route(t, members, lead, last))),
        )
    }

    /// Runs commands one after the other in a terminal inside the app (login, installation, shell).
    fn start_terminal(&self, name: String, steps: Vec<Launch>, cwd: PathBuf, log: String) -> Value {
        self.open_terminal(Draft { agent_name: name, cwd: cwd.clone(), agent_cwd: cwd, log, ..Default::default() }, steps)
    }

    fn open_terminal(&self, d: Draft, steps: Vec<Launch>) -> Value {
        let (key, cwd, log) = (Uuid::new_v4().to_string(), d.agent_cwd.clone(), d.log.clone());
        let shown: Vec<String> = steps.iter().map(|l| [std::slice::from_ref(&l.command), &l.args].concat().join(" ")).collect();
        let e = self.draft(Draft { key: key.clone(), terminal: true, ..d });
        e.write_log("session_start", json!({ "kind": log, "command": shown.join(" && ") }));
        let (emit, show, git, id) = (self.emit.clone(), self.events(&e), self.git.clone(), key.clone());
        let on_data = {
            let key = key.clone();
            Arc::new(move |data: &str| emit("mao:pty", json!({ "sessionKey": key, "data": data })))
        };
        let on_event = Arc::new(move |event: Value| {
            if matches!(text(&event, "state"), Some("closed" | "error")) {
                git.terminal_ended(&id);
            }
            show(event);
        });
        self.open(&e, Work::Terminal(PtySession::new(steps, cwd, on_data, on_event)));
        json!({ "key": key, "terminal": true })
    }

    // ---------- Messages ----------

    /// Sends one message on a claimed session, with a checkpoint before and after it.
    async fn turn(&self, e: &Arc<Entry>, message: &str, paths: &[String]) -> Result<()> {
        let done = self.turn_inner(e, message, paths).await;
        lock(&e.st).echo = None;
        done
    }

    async fn turn_inner(&self, e: &Arc<Entry>, message: &str, paths: &[String]) -> Result<()> {
        let views = paths.iter().map(|p| describe(p)).collect::<Result<Vec<Value>>>()?;
        let work = e.work().ok_or("Session not found.")?;
        let turn = {
            let mut st = lock(&e.st);
            st.turns.push(TurnMark { history_index: if let Work::Solo(s) = &work { s.history().len() } else { 0 }, cp_id: None });
            st.turns.len() - 1
        };
        self.send(e, json!({ "kind": "turn_start", "turn": turn }), None);
        // The message shows at once; the checkpoint can take seconds in a big folder.
        let mut shown = json!({ "kind": "message", "role": "user", "text": message });
        if !views.is_empty() {
            shown["attachments"] = views.clone().into();
        }
        self.send(e, shown, None);
        lock(&e.st).echo = Some(message.into());
        if tokio::time::timeout(Duration::from_millis(5), self.git.wait_setup(&e.key)).await.is_err() {
            self.send(e, step("info", "Waiting for the copy setup to finish…".into()), None);
            self.git.wait_setup(&e.key).await;
        }
        e.write_log("prompt", json!({ "text": message, "attachments": paths }));
        let cp = {
            let mut begin = std::pin::pin!(self.git.begin_checkpoint(&e.key));
            match tokio::time::timeout(Duration::from_millis(300), &mut begin).await {
                Ok(cp) => cp,
                Err(_) => {
                    self.send(e, step("info", "Saving checkpoint…".into()), None);
                    begin.await
                }
            }
        };
        if let Some(mark) = lock(&e.st).turns.get_mut(turn) {
            mark.cp_id = cp.as_ref().map(|c| c.id);
        }
        let done = match &work {
            Work::Group(g) => g.prompt(message, paths.to_vec(), views).await.map(|()| session::PromptResult { stop_reason: "end_turn".into(), ..Default::default() }),
            Work::Solo(s) => s.prompt(message, paths, true).await,
            Work::Terminal(_) => return Err("Terminal agent sessions do not support this. Type directly in the terminal.".into()),
        };
        if let Some(cp) = cp {
            self.git.finish_checkpoint(&e.key, cp).await;
        }
        self.schedule_save(e);
        let (title, agent) = {
            let st = lock(&e.st);
            (st.title.clone(), st.agent_name.clone())
        };
        let (stop, response) = done.as_ref().map_or(("error", ""), |r| (r.stop_reason.as_str(), r.response.as_str()));
        self.host.turn_done(json!({
            "event": "turn_end", "app": "Nayaka", "session": e.key, "title": title, "agent": agent, "folder": e.cwd, "stopReason": stop,
            "request": cut16(message, 2000), "response": cut16(response, 4000), "at": iso(now_ms()),
        }));
        if let (Some(i), Some(q)) = (done?.interrupted, &e.queue)
            && !e.gone.load(SeqCst)
        {
            q.hold(&i.text, i.attachments, format!("Interrupted prompt: {}. Resend or cancel.", i.reason));
        }
        Ok(())
    }

    /// Replaces the agent of a single-agent session with a new process that gets a summary of `history` with its
    /// next message. The caller starts it.
    async fn swap(&self, e: &Arc<Entry>, history: Vec<handoff::Turn>) -> Result<Arc<AgentSession>> {
        let old = e.solo()?;
        let agent = e.agent_id.as_deref().ok_or("The agent for this session is unknown.")?;
        let made = self.make(agent, &e.agent_cwd, self.events(e), old.memory(), Some(e)).await?;
        old.set_emit(Arc::new(|_| {}));
        old.close();
        made.session.continue_from(history);
        made.session.restore_choices(&old.config_choices());
        {
            let mut st = lock(&e.st);
            if e.gone.load(SeqCst) {
                return Err("Session is closed.".into());
            }
            st.work = Some(Work::Solo(made.session.clone()));
        }
        self.host.forget(&e.key);
        made.notes.into_iter().for_each(|n| self.send(e, n, None));
        Ok(made.session)
    }

    /// Stops and saves a session. Copies without unmerged work are deleted, the others stay as a branch.
    async fn close(&self, e: &Arc<Entry>) -> nayaka_git::CloseResult {
        self.hub.drop_session(&e.key);
        // The agent stops first, so the files in the copy are no longer in use.
        stop(e).await;
        self.save(e, true).await;
        e.write_log("session_close", json!({}));
        lock(&self.sessions).remove(&e.key);
        self.host.forget(&e.key);
        self.git.close_session(&e.key).await
    }
}

/// A task from one agent to another: a fresh agent in the same folder, without the conversation so far.
fn delegate(inner: Weak<Inner>, parent: Parent, agent: String, task: String, id: String) -> Job {
    let stop = Arc::new(tokio::sync::Notify::new());
    let stopped = stop.clone();
    let done = Box::pin(async move {
        let i = inner.upgrade().ok_or("Nayaka is closing.")?;
        let e = i.find(&parent.key).ok_or("Session not found.")?;
        let name = parent.agents.iter().find(|a| a.0 == agent).map_or(agent.clone(), |a| a.1.clone());
        let from = parent.from.clone();
        e.write_log("delegate_start", json!({ "id": id, "from": from, "to": agent, "task": task }));
        let short = if cut16(&task, 160).len() < task.len() { format!("{}…", cut16(&task, 160)) } else { task.clone() };
        i.send(&e, step("info", format!("{from} asked {name} to work on: {short}")), None);
        e.jobs.fetch_add(1, SeqCst);
        let r = run_delegated(&i, &e, &parent, &agent, &name, &task, &id, &stopped).await;
        e.jobs.fetch_sub(1, SeqCst);
        match &r {
            Ok(answer) => {
                e.write_log("delegate_end", json!({ "id": id, "to": agent, "chars": answer.len(), "answer": cut16(answer, 20_000) }));
                i.send(&e, step("ok", format!("{name} finished the task from {from}.")), None);
            }
            Err(error) => {
                e.write_log("delegate_end", json!({ "id": id, "to": agent, "error": error }));
                i.send(&e, notice("error", format!("Task for {name} failed: {error}")), None);
            }
        }
        r
    });
    Job { done, stop }
}

#[expect(clippy::too_many_arguments, reason = "only a part of `delegate`")]
async fn run_delegated(i: &Arc<Inner>, e: &Arc<Entry>, parent: &Parent, agent: &str, name: &str, task: &str, id: &str, stop: &tokio::sync::Notify) -> Result<String> {
    let failure = Arc::new(Mutex::new(String::new()));
    let helper: Arc<OnceLock<Weak<AgentSession>>> = Arc::default();
    let emit: EventFn = {
        let (inner, entry, failure, helper) = (Arc::downgrade(i), Arc::downgrade(e), failure.clone(), helper.clone());
        let (name, from, id) = (name.to_owned(), parent.from.clone(), id.to_owned());
        Arc::new(move |mut event| {
            let state = text(&event, "state").unwrap_or_default();
            if event["kind"] == "state" && state == "needs_auth" {
                *lock(&failure) = format!("{name} needs login first.");
            } else if event["kind"] == "state" && state == "error" {
                *lock(&failure) = text(&event, "detail").map_or(format!("{name} stopped because of an error."), Into::into);
            }
            let (Some((i, e)), Some(s)) = (inner.upgrade().zip(entry.upgrade()), helper.get().and_then(Weak::upgrade)) else { return };
            if event["kind"] == "permission" {
                let own = text(&event, "requestId").unwrap_or_default().to_owned();
                let shown = format!("deleg-{id}-{own}");
                event["title"] = format!("{name} (task from {from}): {}", text(&event, "title").unwrap_or_default()).into();
                event["requestId"] = shown.clone().into();
                lock(&i.delegated).insert(shown, (s, own));
                i.agent_event(&e, event, None);
            }
        })
    };
    let session = i.make(agent, Path::new(&parent.cwd), emit, None, None).await?.session;
    let _ = helper.set(Arc::downgrade(&session));
    let work = async {
        session.start().await;
        if !session.is_ready() {
            let why = lock(&failure).clone();
            return Err(if why.is_empty() { format!("{name} could not start.") } else { why });
        }
        let r = session.prompt(task, &[], false).await?;
        if let Some(i) = r.interrupted {
            return Err(i.reason);
        }
        if r.stop_reason == "cancelled" {
            return Err(format!("{name} was stopped before finishing."));
        }
        let answer = trim(&r.response);
        Ok(if answer.is_empty() { format!("({name} finished without a text answer)") } else { answer.into() })
    };
    let r = tokio::select! {
        r = work => r,
        () = stop.notified() => Err(format!("{name} was stopped before finishing.")),
    };
    session.close();
    session.stopped(Duration::from_secs(2)).await;
    let mine = format!("deleg-{id}-");
    lock(&i.delegated).retain(|shown, _| !shown.starts_with(&mine));
    r
}

/// Working copies and checkpoints of a saved session.
fn saved_info(s: &Value) -> SessionInfo {
    let own = |v: &Value| serde_json::from_value(v.clone()).ok();
    let members = s["memberWts"].as_array().map(|all| {
        let one = |m: &Value| {
            Some(nayaka_git::MemberCopy {
                id: text(m, "id")?.into(),
                name: nayaka_data::util::list(&s["group"], "members").iter().find(|x| x["id"] == m["id"]).and_then(|x| text(x, "name")).unwrap_or("agent").into(),
                cwd: text(m, "cwd")?.into(),
                wt: own(&m["wt"])?,
            })
        };
        all.iter().filter_map(one).collect()
    });
    SessionInfo { wt: own(&s["wt"]), members, checkpoints: serde_json::from_value(s["checkpoints"].clone()).unwrap_or_default(), ..Default::default() }
}
