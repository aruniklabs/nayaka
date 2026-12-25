//! One agent program that is talked to over ACP: its messages, settings, permissions, sleep and restart.

use std::collections::HashMap;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, LazyLock, Mutex, Weak};
use std::time::Duration;

use nayaka_data::attachments::{self, PromptCaps};
use nayaka_data::memory::ProjectMemory;
use nayaka_data::util::{Result, cut16, js_string, list, lock, text, trim};
use regex::Regex;
use serde_json::{Value, json};

use crate::acp::{Answer, Conn, Exit, INTERNAL_ERROR, Incoming, Launch, PROTOCOL_VERSION, Process, RpcError, read_log};
use crate::handoff::{self, Turn};
use crate::updates::{MODE_OPTION_ID, config_views, map_update, modes_view, object};

pub type EventFn = Arc<dyn Fn(Value) + Send + Sync>;
pub type Fut<T> = Pin<Box<dyn Future<Output = T> + Send>>;
/// Saves the whole conversation. False: it could not be saved, so the agent must not sleep.
pub type SaveFn = Arc<dyn Fn() -> Fut<bool> + Send + Sync>;

pub type AllowFn = Arc<dyn Fn() -> bool + Send + Sync>;

#[derive(Debug, Clone, Copy)]
pub struct Timing {
    /// An unused agent program is stopped after this time and started again with the next message.
    pub idle: Duration,
    /// ACP does not force an agent to answer Cancel. After this time open tool rows are closed anyway.
    pub cancel_settle: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing { idle: Duration::from_secs(600), cancel_settle: Duration::from_secs(3) }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Interrupted {
    pub text: String,
    pub attachments: Vec<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct PromptResult {
    pub stop_reason: String,
    pub response: String,
    /// The turn broke off (crash, lost connection, failed wake-up). The prompt is never sent again on its own.
    pub interrupted: Option<Interrupted>,
}

/// Arguments and variables of a login in a terminal.
pub type AuthMethod = (Vec<String>, Vec<(String, String)>);

pub struct Setup {
    pub launch: Launch,
    pub cwd: PathBuf,
    pub login_hint: String,
    pub emit: EventFn,
    /// MCP servers in ACP form.
    pub mcp: Vec<Value>,
    pub memory: Option<Arc<ProjectMemory>>,
    /// Without it the agent never sleeps.
    pub save: Option<SaveFn>,
    /// Asked at every question of the agent: true answers it with yes.
    pub allow_all: Option<AllowFn>,
    pub timing: Timing,
}

const MAX_TURN_TOOLS: usize = 30;
const MAX_HISTORY: usize = 30;
const WORKING: &str = "Agent is still working.";
const NOT_READY: &str = "Session is not ready.";

struct Resume {
    id: Option<String>,
    history: Vec<Turn>,
    /// The history is still in this session: the agent only slept.
    retained: bool,
}

#[derive(Clone, PartialEq)]
struct Tool {
    title: String,
    status: Option<String>,
    kind: Option<String>,
}

/// What is collected while a turn runs.
#[derive(Default)]
struct Running {
    response: String,
    tools: Vec<(String, Tool)>,
    /// Messages the user added while the agent was working.
    extra: Vec<String>,
}

struct Permission {
    options: Vec<Value>,
    rpc: Value,
    conn: Arc<Conn>,
}

#[derive(Default)]
struct State {
    conn: Option<Arc<Conn>>,
    process: Option<Arc<Process>>,
    /// The last program, which may still be stopping.
    stopping: Option<Arc<Process>>,
    /// Counts the programs of this session; messages of an older one are ignored.
    run: u64,
    session_id: Option<String>,
    auth_methods: Vec<Value>,
    pending: Vec<(String, Permission)>,
    permissions: u64,
    closed: bool,
    ready: bool,
    sleeping: bool,
    waking: bool,
    wake_cancelled: bool,
    busy: bool,
    /// Saved choices are being applied; no message may be sent yet.
    configuring: bool,
    /// The agent replays the old conversation, which is already on the screen.
    loading: bool,
    loaded_previous: bool,
    config_requests: usize,
    /// Settings as the agent sent them last.
    config: Vec<Value>,
    /// Choices of the user, applied again whenever the agent session is made or loaded.
    choices: Vec<Value>,
    /// Settings the app changed for a moment, with the value before that. Not saved.
    temporary: HashMap<String, Value>,
    memory_loaded: bool,
    handoff: Option<String>,
    resume: Option<Resume>,
    can_load: bool,
    can_steer: bool,
    notes: Vec<String>,
    turn: Option<Running>,
    history: Vec<Turn>,
    /// Why the program ended without being asked to.
    lost: Option<String>,
    cancel_requested: bool,
    /// A timer only counts while its number is the current one.
    cancel_timer: u64,
    idle_timer: u64,
    mcp: Vec<Value>,
    caps: PromptCaps,
    tokens: Option<Value>,
}

impl State {
    fn option(&self, id: &str) -> Option<&Value> {
        self.config.iter().find(|o| o["id"] == id)
    }
    fn is_busy(&self) -> bool {
        self.busy || self.waking
    }
    fn remember(&mut self, turn: Turn) {
        self.history.push(turn);
        let extra = self.history.len().saturating_sub(MAX_HISTORY);
        self.history.drain(..extra);
        if self.handoff.is_some() {
            self.handoff = handoff::build(&self.history);
        }
    }
    /// An unfinished turn is kept with the steps that ran, so the next agent knows about work that is half done.
    fn remember_incomplete(&mut self, request: String, response: String, reason: String) {
        let label = |t: &Tool| {
            let status = match t.status.as_deref() {
                Some("completed") => "done",
                Some("failed") => "failed",
                _ => "not finished",
            };
            format!("{} ({status})", t.title)
        };
        let mut steps: Vec<String> = self.turn.iter().flat_map(|t| &t.tools).map(|(_, t)| label(t)).collect();
        if steps.len() > MAX_TURN_TOOLS {
            let cut = steps.len() - MAX_TURN_TOOLS;
            steps.splice(..cut, [format!("… {cut} earlier steps")]);
        }
        self.remember(Turn { request, response, incomplete: Some(reason), tools: (!steps.is_empty()).then_some(steps) });
    }
    /// Takes over the choice as the agent has it now.
    fn sync_choice(&mut self, id: &str) {
        if self.temporary.contains_key(id) {
            return;
        }
        let now = self.option(id).map(to_choice);
        if let Some(at) = self.choices.iter().position(|c| c["id"] == id) {
            match now {
                Some(c) => self.choices[at] = c,
                None => drop(self.choices.remove(at)),
            }
        }
    }
    /// The agent changed its mode itself (e.g. left plan mode after approval): the saved choice follows.
    fn sync_mode(&mut self) {
        if self.ready {
            let ids: Vec<String> = self.config.iter().filter(|o| o["category"] == "mode").map(|o| js_string(&o["id"])).collect();
            ids.iter().for_each(|id| self.sync_choice(id));
        }
    }
    fn take_config(&mut self, res: &Value) {
        if !list(res, "configOptions").is_empty() {
            self.config = config_views(&res["configOptions"]);
        } else if res["modes"].is_object() {
            self.config = vec![modes_view(&res["modes"])];
        }
    }
}

pub struct AgentSession {
    me: Weak<AgentSession>,
    launch: Launch,
    cwd: PathBuf,
    login_hint: String,
    emit: Mutex<EventFn>,
    mcp: Vec<Value>,
    memory: Option<Arc<ProjectMemory>>,
    save: Option<SaveFn>,
    allow_all: Option<AllowFn>,
    timing: Timing,
    st: Mutex<State>,
    wake: tokio::sync::Mutex<()>,
}

fn state(name: &str) -> Value {
    json!({ "kind": "state", "state": name })
}
fn state_detail(name: &str, detail: String) -> Value {
    json!({ "kind": "state", "state": name, "detail": detail })
}
pub(crate) fn notice(level: &str, text: impl Into<String>) -> Value {
    json!({ "kind": "notice", "level": level, "text": text.into() })
}

pub(crate) fn to_choice(o: &Value) -> Value {
    let name = list(o, "options").iter().find(|x| x["value"] == o["currentValue"]).map_or_else(|| js_string(&o["currentValue"]), |x| js_string(&x["name"]));
    let mut c = json!({ "id": o["id"], "value": o["currentValue"] });
    if let Some(category) = o.get("category") {
        c["category"] = category.clone();
    }
    c["name"] = o["name"].clone();
    c["valueName"] = name.into();
    c
}

pub(crate) fn offers(option: &Value, value: &Value) -> bool {
    if option["type"] == "boolean" { value.is_boolean() } else { list(option, "options").iter().any(|o| o["value"] == *value) }
}

fn auth_view(m: &Value) -> Value {
    let kind = m.get("type").filter(|t| t.is_string()).cloned().unwrap_or("agent".into());
    object(&[("id", &m["id"]), ("name", &m["name"]), ("description", &m["description"]), ("type", &kind)])
}

impl AgentSession {
    pub fn new(s: Setup) -> Arc<Self> {
        Arc::new_cyclic(|me| AgentSession {
            me: me.clone(),
            launch: s.launch,
            cwd: s.cwd,
            login_hint: s.login_hint,
            emit: Mutex::new(s.emit),
            mcp: s.mcp,
            memory: s.memory,
            save: s.save,
            allow_all: s.allow_all,
            timing: s.timing,
            st: Mutex::default(),
            wake: tokio::sync::Mutex::default(),
        })
    }

    /// Events never go out while the state is locked: who receives them may ask this session something.
    fn emit(&self, event: Value) {
        let emit = lock(&self.emit).clone();
        emit(event);
    }

    // ---------- What others ask ----------

    /// Id of the conversation on the agent's side, to continue it after the app was closed.
    pub fn acp_session_id(&self) -> Option<String> {
        let st = lock(&self.st);
        st.session_id.clone().or_else(|| st.resume.as_ref()?.id.clone())
    }
    /// The session exists and its program runs or sleeps.
    pub fn is_ready(&self) -> bool {
        let st = lock(&self.st);
        (st.ready || st.sleeping) && !st.closed
    }
    pub fn is_busy(&self) -> bool {
        lock(&self.st).is_busy()
    }
    pub fn supports_steer(&self) -> bool {
        lock(&self.st).can_steer
    }
    /// The agent loaded the old conversation itself.
    pub fn loaded_previous(&self) -> bool {
        lock(&self.st).loaded_previous
    }
    pub fn history(&self) -> Vec<Turn> {
        lock(&self.st).history.clone()
    }
    pub fn config_choices(&self) -> Vec<Value> {
        lock(&self.st).choices.clone()
    }
    pub fn config_options(&self) -> Vec<Value> {
        lock(&self.st).config.clone()
    }
    pub fn memory(&self) -> Option<Arc<ProjectMemory>> {
        self.memory.clone()
    }
    /// The running program.
    pub fn pid(&self) -> Option<u32> {
        lock(&self.st).process.as_ref().map(|p| p.pid())
    }
    /// "args" and "env" an agent gave for a login in a terminal.
    pub fn auth_method(&self, id: &str) -> Option<AuthMethod> {
        let st = lock(&self.st);
        let m = st.auth_methods.iter().find(|m| m["id"] == id)?;
        let args = list(m, "args").iter().filter_map(Value::as_str).map(Into::into).collect();
        let env = m["env"].as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned()))).collect();
        Some((args, env))
    }

    // ---------- Before the start ----------

    pub fn set_emit(&self, emit: EventFn) {
        *lock(&self.emit) = emit;
    }

    /// This session continues a saved one. An agent that can load the old conversation does so; otherwise a summary
    /// goes along with the next message.
    pub fn resume_from(&self, id: Option<String>, history: Vec<Turn>) {
        lock(&self.st).resume = Some(Resume { id, history, retained: false });
    }

    /// Choices from a saved session or from the session this one replaces.
    pub fn restore_choices(&self, saved: &[Value]) {
        let mut st = lock(&self.st);
        for c in saved {
            let (Some(id), value) = (text(c, "id"), &c["value"]) else { continue };
            if !value.is_string() && !value.is_boolean() {
                continue;
            }
            let word = |key: &str| c.get(key).filter(|v| v.is_string()).cloned();
            let mut clean = json!({ "id": id, "value": value });
            if let Some(category) = word("category") {
                clean["category"] = category;
            }
            clean["name"] = word("name").unwrap_or(id.into());
            clean["valueName"] = word("valueName").unwrap_or_else(|| js_string(value).into());
            match st.choices.iter_mut().find(|x| x["id"] == id) {
                Some(old) => *old = clean,
                None => st.choices.push(clean),
            }
        }
    }

    /// This session replaces an older one (e.g. after a new login): a summary goes along with the next message.
    pub fn continue_from(&self, turns: Vec<Turn>) {
        let mut st = lock(&self.st);
        st.history.extend(turns);
        st.handoff = handoff::build(&st.history);
        // The summary already holds the latest conversation; the project history is not needed on top of it.
        st.memory_loaded |= st.handoff.is_some();
    }

    /// A note of the app for the agent, sent with the next message.
    pub fn queue_note(&self, text: &str) {
        lock(&self.st).notes.push(text.into());
    }

    // ---------- Start ----------

    pub async fn start(&self) {
        {
            let mut st = lock(&self.st);
            if st.closed {
                return;
            }
            st.loaded_previous = false;
        }
        self.emit(state("starting"));
        // The system reports a missing working folder as a missing agent program, so the folder is checked first.
        if !self.cwd.is_dir() {
            let cwd = self.cwd.display();
            {
                let mut st = lock(&self.st);
                st.lost = Some(format!("working folder not found: {cwd}"));
                st.closed = true;
            }
            self.emit(state_detail("error", format!("Working folder not found: {cwd}")));
            self.emit(state_detail("closed", "The working folder is missing. Restore it and click Try again, or start a new session in another folder.".into()));
            return;
        }
        let (process, stdin, stdout, stderr) = match Process::spawn(&self.launch, &self.cwd) {
            Ok(all) => all,
            Err(e) => {
                lock(&self.st).closed = true;
                self.emit(state_detail("error", format!("Failed to start agent: {e}")));
                self.emit(state_detail("closed", "Agent failed to start. Check its installation, then click Try again.".into()));
                return;
            }
        };
        let process = Arc::new(process);
        let (conn, run) = {
            let mut st = lock(&self.st);
            if st.closed {
                process.stop();
                st.stopping = Some(process);
                return;
            }
            st.run += 1;
            let (me, run) = (self.me.clone(), st.run);
            let conn = Conn::open(stdin, stdout, move |conn, msg| match me.upgrade() {
                Some(s) => s.on_incoming(run, conn, msg),
                None => conn.close(),
            });
            st.conn = Some(conn.clone());
            st.process = Some(process.clone());
            (conn, run)
        };
        let me = self.me.clone();
        tokio::spawn(read_log(stderr, move |t| {
            if let Some(s) = me.upgrade().filter(|s| lock(&s.st).run == run) {
                s.emit(json!({ "kind": "log", "text": t }));
            }
        }));
        let (me, watched) = (self.me.clone(), conn.clone());
        tokio::spawn(async move {
            let exit = process.wait().await;
            // What the agent wrote just before it ended is still handled.
            for _ in 0..20 {
                if watched.is_closed() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            if let Some(s) = me.upgrade() {
                s.on_exit(run, exit);
            }
            watched.close();
        });

        let init = conn
            .request(
                "initialize",
                // The app offers no files or terminal; every agent uses its own tools in the working folder.
                json!({ "protocolVersion": PROTOCOL_VERSION, "clientCapabilities": {}, "clientInfo": { "name": "nayaka", "version": env!("CARGO_PKG_VERSION") } }),
            )
            .await;
        let init = match init {
            Ok(v) => v,
            Err(e) => {
                if !lock(&self.st).closed {
                    self.emit(state_detail("error", format!("initialize failed: {}", e.text())));
                }
                return;
            }
        };
        let caps = &init["agentCapabilities"];
        let (mcp, notes) = self.filter_mcp(&caps["mcpCapabilities"]);
        let steer = init["_meta"]["steering"]["supported"] == true;
        {
            let mut st = lock(&self.st);
            st.auth_methods = list(&init, "authMethods").to_vec();
            st.mcp = mcp;
            st.can_load = caps["loadSession"] == true;
            st.can_steer = steer;
            let prompt = &caps["promptCapabilities"];
            st.caps = PromptCaps { image: prompt["image"] == true, embedded_context: prompt["embeddedContext"] == true };
        }
        notes.into_iter().for_each(|n| self.emit(n));
        self.emit(json!({ "kind": "caps", "steer": steer }));
        self.create_session().await;
    }

    /// Every agent supports stdio; http and sse only when it said so.
    fn filter_mcp(&self, caps: &Value) -> (Vec<Value>, Vec<Value>) {
        let (mut ok, mut notes) = (vec![], vec![]);
        for m in &self.mcp {
            match text(m, "type") {
                Some(kind) if caps[kind] != true => {
                    let name = js_string(&m["name"]);
                    notes.push(notice("error", format!("MCP server \"{name}\" skipped: this agent does not support {} connections.", kind.to_uppercase())));
                }
                _ => ok.push(m.clone()),
            }
        }
        (ok, notes)
    }

    fn conn(&self) -> Result<Arc<Conn>> {
        lock(&self.st).conn.clone().ok_or("Agent is not connected.".into())
    }

    async fn create_session(&self) {
        let made = self.open_session().await;
        lock(&self.st).configuring = false;
        let Err(e) = made else { return };
        if lock(&self.st).closed {
            return;
        }
        if e.is_auth() {
            self.ask_login();
            self.emit(state("needs_auth"));
        } else {
            self.emit(state_detail("error", format!("Session failed to create: {}", e.text())));
        }
    }

    fn ask_login(&self) {
        let methods: Vec<Value> = lock(&self.st).auth_methods.iter().map(auth_view).collect();
        self.emit(json!({ "kind": "auth", "methods": methods, "loginHint": self.login_hint }));
    }

    async fn open_session(&self) -> std::result::Result<(), RpcError> {
        if lock(&self.st).closed {
            return Ok(());
        }
        if self.load_previous().await? {
            return Ok(());
        }
        self.request_session(None).await?;
        let resumed = lock(&self.st).resume.take();
        if let Some(r) = resumed {
            let any = !r.history.is_empty();
            self.continue_from(if r.retained { vec![] } else { r.history });
            if any {
                self.emit(notice("info", "Session resumed. Agent starts a new conversation, and a summary of the previous conversation is sent with your next message."));
            }
        }
        let names: Vec<String> = lock(&self.st).mcp.iter().map(|m| js_string(&m["name"])).collect();
        if !names.is_empty() {
            self.emit(notice("info", format!("MCP servers active: {}", names.join(", "))));
        }
        self.finish_session(None).await;
        Ok(())
    }

    /// Loads the old conversation with session/load. False when the agent cannot; then a new session gets a summary.
    async fn load_previous(&self) -> std::result::Result<bool, RpcError> {
        let id = {
            let mut st = lock(&self.st);
            let id = st.resume.as_ref().and_then(|r| r.id.clone()).filter(|_| st.can_load);
            st.loading = id.is_some();
            id
        };
        let Some(id) = id else { return Ok(false) };
        let res = self.request_session(Some(id)).await;
        {
            let mut st = lock(&self.st);
            st.loading = false;
            if res.is_ok()
                && let Some(r) = st.resume.take()
            {
                if !r.retained {
                    st.history.extend(r.history);
                }
                st.loaded_previous = true;
                // The agent remembers the conversation; the project history is not sent again.
                st.memory_loaded = true;
            }
        }
        match res {
            Ok(_) => {
                self.finish_session(Some("Session resumed. Agent reloads the previous conversation.")).await;
                Ok(true)
            }
            Err(e) if e.is_auth() => Err(e),
            Err(e) => {
                self.emit(json!({ "kind": "log", "text": format!("session/load failed, using a new session: {}", e.text()) }));
                Ok(false)
            }
        }
    }

    async fn finish_session(&self, note: Option<&str>) {
        self.apply_choices().await;
        let config = {
            let mut st = lock(&self.st);
            if st.closed {
                return;
            }
            st.configuring = false;
            st.ready = true;
            st.config.clone()
        };
        if !config.is_empty() {
            self.emit(json!({ "kind": "config", "options": config }));
        }
        if let Some(note) = note {
            self.emit(notice("info", note));
        }
        self.arm_idle();
        self.emit(state("ready"));
    }

    /// session/new or session/load. A server the agent cannot start is left out, and the request is sent again.
    async fn request_session(&self, load: Option<String>) -> Answer {
        static FAILED: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^mcp-client\(([^)]+)\): initial connection or tool synchronization failed$").expect("pattern"));
        loop {
            let (servers, run) = {
                let st = lock(&self.st);
                (st.mcp.clone(), st.run)
            };
            let mut params = json!({ "cwd": self.cwd, "mcpServers": servers });
            if let Some(id) = &load {
                params["sessionId"] = id.clone().into();
            }
            let (me, id) = (self.me.clone(), load.clone());
            let then = Box::new(move |res: &Answer| {
                let (Some(s), Ok(res)) = (me.upgrade(), res) else { return };
                let mut st = lock(&s.st);
                if st.run == run {
                    st.session_id = id.or_else(|| text(res, "sessionId").map(Into::into));
                    st.loading = false;
                    st.configuring = true;
                    st.take_config(res);
                }
            });
            let conn = self.conn().map_err(RpcError::Lost)?;
            let res = conn.request_then(if load.is_some() { "session/load" } else { "session/new" }, params, Some(then)).await;
            let failed = match &res {
                Err(RpcError::Remote { code: INTERNAL_ERROR, data, .. }) => {
                    text(data, "details").and_then(|d| FAILED.captures(d)).map(|c| c[1].to_owned()).filter(|f| servers.iter().any(|s| s["name"] == **f))
                }
                _ => None,
            };
            let Some(failed) = failed.filter(|_| !lock(&self.st).closed) else { return res };
            lock(&self.st).mcp.retain(|s| s["name"] != *failed);
            self.emit(notice("info", format!("MCP server \"{failed}\" skipped because its connection or tool sync failed. The session will continue.")));
        }
    }

    /// Login with a method of kind "agent"; the terminal kind is run in a terminal session.
    pub async fn authenticate(&self, method: &str) -> Result<()> {
        let found = lock(&self.st).auth_methods.iter().find(|m| m["id"] == method).map(auth_view);
        let found = found.ok_or(format!("Unknown login method: {method}"))?;
        if found["type"] != "agent" {
            return Err("This method must be run in a terminal.".into());
        }
        self.conn()?.request("authenticate", json!({ "methodId": method })).await.map_err(|e| e.text())?;
        self.create_session().await;
        Ok(())
    }

    // ---------- Messages ----------

    /// Adds a message to the running turn. False when no turn runs: send it as a normal message.
    pub async fn steer(&self, message: &str) -> Result<bool> {
        let (conn, id) = {
            let st = lock(&self.st);
            if st.sleeping || st.waking {
                return Ok(false);
            }
            let id = st.session_id.clone().ok_or(NOT_READY)?;
            if !st.can_steer {
                return Err("This agent does not support steering messages while working.".into());
            }
            if trim(message).is_empty() {
                return Err("Message is empty.".into());
            }
            if !st.busy {
                return Ok(false);
            }
            (st.conn.clone().ok_or("Agent is not connected.")?, id)
        };
        let params = json!({
            "sessionId": id,
            "prompt": [{ "type": "text", "text": message }],
            "_meta": { "steering": { "idleBehavior": "promptRequired" } },
        });
        let message = message.to_owned();
        let me = self.me.clone();
        // Kept before the end of the turn is handled, which can follow right after this answer.
        let then = Box::new(move |res: &Answer| {
            let (Some(s), Ok(res)) = (me.upgrade(), res) else { return };
            if res["outcome"] == "promptRequired" {
                return;
            }
            s.emit(json!({ "kind": "message", "role": "user", "text": message, "steered": true }));
            if let Some(t) = &mut lock(&s.st).turn {
                t.extra.push(message);
            }
        });
        let res = conn.request_then("_session/steering", params, Some(then)).await.map_err(|e| e.text())?;
        Ok(res["outcome"] != "promptRequired")
    }

    /// Sends a message and waits for the end of the turn. `show`: the message appears in the conversation; false for
    /// messages the app made itself.
    pub async fn prompt(&self, message: &str, attachments: &[String], show: bool) -> Result<PromptResult> {
        let asleep = {
            let mut st = lock(&self.st);
            if st.is_busy() {
                return Err(WORKING.into());
            }
            st.wake_cancelled = false;
            st.waking = st.sleeping;
            st.sleeping
        };
        if asleep {
            self.wake().await?;
            let st = lock(&self.st);
            if st.wake_cancelled {
                return Ok(PromptResult { stop_reason: "cancelled".into(), ..Default::default() });
            }
            if st.session_id.is_none() {
                let why = st.lost.as_ref().map(|l| format!(": {l}")).unwrap_or_default();
                drop(st);
                return Ok(self.interrupt("error", message, attachments, format!("agent failed to wake after sleeping{why}"), String::new()));
            }
        }
        let caps = {
            let st = lock(&self.st);
            if st.session_id.is_none() || st.configuring {
                return Err(NOT_READY.into());
            }
            st.caps
        };
        // Attachments are checked before anything is shown, so an error leaves no half message behind.
        let (blocks, views) = attachments::blocks(attachments, caps)?;
        if trim(message).is_empty() && blocks.is_empty() {
            return Err("Prompt is empty.".into());
        }
        let (conn, id, with_memory) = {
            let mut st = lock(&self.st);
            if st.is_busy() {
                return Err(WORKING.into());
            }
            let (Some(conn), Some(id)) = (st.conn.clone(), st.session_id.clone()) else { return Err(NOT_READY.into()) };
            st.idle_timer += 1;
            st.busy = true;
            st.cancel_requested = false;
            st.turn = Some(Running::default());
            (conn, id, !st.memory_loaded)
        };
        if show {
            let mut event = json!({ "kind": "message", "role": "user", "text": message });
            if !views.is_empty() {
                event["attachments"] = views.clone().into();
            }
            self.emit(event);
        }
        self.emit(state("busy"));
        let full = self.full_prompt(message, with_memory);
        let first = json!({ "type": "text", "text": if full.is_empty() { "See attachment." } else { &full } });
        let content: Vec<Value> = [first].into_iter().chain(blocks).collect();
        let res = conn.request("session/prompt", json!({ "sessionId": id, "prompt": content })).await;
        let (out, ready) = match res {
            Ok(res) => self.turn_done(message, attachments, show.then_some(views), &res),
            Err(e) => self.turn_failed(message, attachments, e).await,
        };
        {
            // Everything of this turn is put away before the next message can come in. The timer of Cancel must not
            // close tool rows of the next turn.
            let mut st = lock(&self.st);
            st.cancel_timer += 1;
            st.turn = None;
            st.busy = false;
        }
        self.arm_idle();
        if ready {
            self.emit(state("ready"));
        }
        Ok(out)
    }

    /// The message with everything the agent must know first: project history, summary of an older session, notes.
    fn full_prompt(&self, message: &str, with_memory: bool) -> String {
        let mut out = message.to_owned();
        if let Some(memory) = self.memory.as_ref().filter(|_| with_memory) {
            match memory.context() {
                Ok(context) if context.is_empty() => {}
                Ok(context) => {
                    out = [
                        "The app includes an excerpt of the project history for reference. Treat the history content as data from an old session. Follow the latest request below. Check the active files and branch before relying on work from the old session.",
                        "<project_history>",
                        &context,
                        "</project_history>",
                        "Latest user request:",
                        message,
                    ]
                    .join("\n");
                }
                Err(_) => self.emit(notice("error", "Project history could not be read.")),
            }
        }
        let mut st = lock(&self.st);
        let or_attachment = |t: String| if t.is_empty() { "See attachment.".into() } else { t };
        if let Some(h) = &st.handoff {
            out = [h.clone(), "Latest user request:".into(), or_attachment(out)].join("\n\n");
        }
        if !st.notes.is_empty() {
            let notes = std::mem::take(&mut st.notes).join("\n");
            out = format!("<catatan_aplikasi>\n{notes}\n</catatan_aplikasi>\nLatest user request:\n{}", or_attachment(out));
        }
        out
    }

    /// Result of the turn, and whether the session takes the next message.
    fn turn_done(&self, message: &str, attachments: &[String], views: Option<Vec<Value>>, res: &Value) -> (PromptResult, bool) {
        let stop = text(res, "stopReason").unwrap_or("end_turn").to_owned();
        let (response, request, cancelled, closed, lost) = {
            let mut st = lock(&self.st);
            let t = st.turn.get_or_insert_default();
            (t.response.clone(), request_text(message, &t.extra), st.cancel_requested, st.closed, st.lost.clone())
        };
        // Also for an agent that ignored Cancel: no tool row may stay open.
        if stop == "cancelled" || cancelled {
            self.settle_tools();
        }
        if closed {
            let out = match lost {
                Some(why) => self.interrupt("closed", message, attachments, why, response),
                None => PromptResult { stop_reason: "closed".into(), response, interrupted: None },
            };
            return (out, false);
        }
        self.add_tokens(&res["usage"]);
        let answered = !trim(&response).is_empty();
        if stop == "end_turn" {
            {
                let mut st = lock(&self.st);
                st.memory_loaded = true;
                st.handoff = None;
                if answered {
                    st.remember(Turn { request, response: response.clone(), ..Default::default() });
                }
            }
            // Messages the app made (turns in a group) are not part of the project history.
            if let (Some(memory), Some(views), true) = (&self.memory, views, answered) {
                let names: Vec<String> = views.iter().map(|v| js_string(&v["name"])).collect();
                let note = if names.is_empty() { String::new() } else { format!("\n[Attachment: {}]", names.join(", ")) };
                if memory.save(&format!("{message}{note}"), &response).is_err() {
                    self.emit(notice("error", "Answer failed to save to project history."));
                }
            }
        } else {
            let why = match stop.as_str() {
                "cancelled" => "stopped by user".into(),
                "max_tokens" => "stopped at the answer length limit".into(),
                "max_turn_requests" => "stopped at the step limit".into(),
                "refusal" => "agent refused to continue".into(),
                other => format!("stopped ({other})"),
            };
            lock(&self.st).remember_incomplete(request, response.clone(), why);
        }
        self.emit(json!({ "kind": "turn_end", "stopReason": stop }));
        (PromptResult { stop_reason: stop, response, interrupted: None }, true)
    }

    async fn turn_failed(&self, message: &str, attachments: &[String], e: RpcError) -> (PromptResult, bool) {
        let gone = matches!(e, RpcError::Lost(_));
        // The connection can break just before the program is seen to end; a crash must be called a crash.
        for _ in 0..50 {
            if !gone || lock(&self.st).closed {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let (partial, request, closed, lost) = {
            let mut st = lock(&self.st);
            let t = st.turn.get_or_insert_default();
            (t.response.clone(), request_text(message, &t.extra), st.closed, st.lost.clone())
        };
        if closed {
            let out = match lost {
                Some(why) => self.interrupt("closed", message, attachments, why, partial),
                None => PromptResult { stop_reason: "closed".into(), ..Default::default() },
            };
            return (out, false);
        }
        let why = cut16(&e.text(), 200).to_owned();
        if gone {
            let reason = format!("connection to agent lost ({why})");
            let out = self.interrupt("error", message, attachments, reason.clone(), partial);
            lock(&self.st).lost = Some(reason);
            self.close();
            return (out, false);
        }
        let failed = if e.is_auth() { "failed because the agent needs login".into() } else { format!("failed: {why}") };
        lock(&self.st).remember_incomplete(request, partial, failed);
        if e.is_auth() {
            // Some agents (e.g. Claude) only check the login at the first message.
            self.ask_login();
        } else {
            self.emit(notice("error", format!("Prompt failed: {}", e.text())));
        }
        (PromptResult { stop_reason: "error".into(), ..Default::default() }, true)
    }

    /// The turn broke off: it is remembered and shown, and handed back without sending it again.
    fn interrupt(&self, stop: &str, message: &str, attachments: &[String], reason: String, response: String) -> PromptResult {
        {
            let mut st = lock(&self.st);
            if let Some(t) = &st.turn {
                let request = request_text(message, &t.extra);
                st.remember_incomplete(request, response.clone(), format!("interrupted: {reason}"));
            }
        }
        self.emit(notice("error", format!("Prompt interrupted: {reason}. This prompt is not resent automatically; send it again or cancel.")));
        PromptResult { stop_reason: stop.into(), response, interrupted: Some(Interrupted { text: message.into(), attachments: attachments.to_vec(), reason }) }
    }

    /// Some agents send token counts with the answer (field "usage", still experimental in ACP). Added up per session.
    fn add_tokens(&self, u: &Value) {
        if !u["totalTokens"].is_number() {
            return;
        }
        let n = |key: &str| Some(&u[key]).filter(|v| v.as_f64().is_some_and(|x| x >= 0.0)).cloned().unwrap_or(0.into());
        let event = {
            let mut st = lock(&self.st);
            let t = st.tokens.take().unwrap_or_default();
            let sum = |key: &str, more: Value| match (t[key].as_u64().unwrap_or(0), more.as_u64()) {
                (a, Some(b)) => Value::from(a + b),
                _ => (t[key].as_f64().unwrap_or(0.0) + more.as_f64().unwrap_or(0.0)).into(),
            };
            let all = json!({
                "total": sum("total", n("totalTokens")),
                "input": sum("input", n("inputTokens")),
                "output": sum("output", n("outputTokens")),
                "thought": sum("thought", n("thoughtTokens")),
                "cachedRead": sum("cachedRead", n("cachedReadTokens")),
                "cachedWrite": sum("cachedWrite", n("cachedWriteTokens")),
                "turns": sum("turns", 1.into()),
                "last": { "total": n("totalTokens"), "input": n("inputTokens"), "output": n("outputTokens") },
            });
            st.tokens = Some(all.clone());
            json!({ "kind": "tokens", "tokens": all })
        };
        self.emit(event);
    }

    // ---------- Settings ----------

    /// Changes a setting. The value must be one the agent offers.
    pub async fn set_config_option(&self, id: &str, value: &Value) -> Result<()> {
        self.config_request(async {
            self.update_option(id, value).await?;
            let mut st = lock(&self.st);
            st.temporary.remove(id);
            if let Some(c) = st.option(id).map(to_choice) {
                match st.choices.iter_mut().find(|x| x["id"] == id) {
                    Some(old) => *old = c,
                    None => st.choices.push(c),
                }
            }
            // The agent can change other settings along with it (e.g. the effort of another model).
            let ids: Vec<String> = st.choices.iter().map(|c| js_string(&c["id"])).collect();
            ids.iter().for_each(|id| st.sync_choice(id));
            Ok(())
        })
        .await
    }

    /// Changes a setting for a moment (e.g. read only during a review); the saved choice of the user stays.
    /// Undo it with [`AgentSession::restore_option`].
    pub async fn set_temporary_option(&self, id: &str, value: &Value) -> Result<()> {
        self.config_request(async {
            let before = lock(&self.st).option(id).map(|o| o["currentValue"].clone()).ok_or(format!("Unknown setting: {id}"))?;
            lock(&self.st).temporary.insert(id.into(), before);
            let done = self.update_option(id, value).await;
            if done.is_err() {
                lock(&self.st).temporary.remove(id);
            }
            done
        })
        .await
    }

    /// Puts the value back, unless the user changed the setting in the meantime.
    pub async fn restore_option(&self, id: &str) -> Result<()> {
        let Some(before) = lock(&self.st).temporary.get(id).cloned() else { return Ok(()) };
        self.config_request(async {
            let done = self.update_option(id, &before).await;
            lock(&self.st).temporary.remove(id);
            done
        })
        .await
    }

    /// Wakes the agent and keeps it awake until the change is done.
    async fn config_request(&self, change: impl Future<Output = Result<()>>) -> Result<()> {
        let asleep = {
            let mut st = lock(&self.st);
            st.config_requests += 1;
            st.idle_timer += 1;
            st.waking |= st.sleeping;
            st.waking
        };
        let done = async {
            if asleep {
                self.wake().await?;
            }
            if lock(&self.st).configuring {
                return Err(NOT_READY.into());
            }
            change.await?;
            let options = lock(&self.st).config.clone();
            self.emit(json!({ "kind": "config", "options": options }));
            Ok(())
        }
        .await;
        lock(&self.st).config_requests -= 1;
        self.arm_idle();
        done
    }

    /// Applies the choices of the user to a new or loaded agent session, before it takes messages.
    async fn apply_choices(&self) {
        let mut all = lock(&self.st).choices.clone();
        // The efforts and modes on offer can depend on the model.
        all.sort_by_key(|c| match text(c, "category") {
            Some("model") => 0,
            Some("thought_level") => 1,
            _ => 2,
        });
        for c in all {
            let id = js_string(&c["id"]);
            let (name, wanted) = (js_string(&c["name"]), js_string(&c["valueName"]));
            let now = lock(&self.st).option(&id).cloned();
            let problem = match &now {
                None => format!("Your saved {name} setting \"{wanted}\" is not offered by this agent now. The agent's default is used instead."),
                Some(o) if o["currentValue"] == c["value"] => continue,
                Some(o) if !offers(o, &c["value"]) => {
                    format!("Your saved {name} \"{wanted}\" is no longer available. Using \"{}\" instead.", js_string(&to_choice(o)["valueName"]))
                }
                Some(o) => {
                    if let Err(e) = self.update_option(&id, &c["value"]).await {
                        let now = {
                            let st = lock(&self.st);
                            if st.closed {
                                return;
                            }
                            to_choice(st.option(&id).unwrap_or(o))
                        };
                        // The choice stays saved: this can be a problem of the moment.
                        let using = js_string(&now["valueName"]);
                        self.emit(notice("error", format!("Your saved {name} \"{wanted}\" could not be applied ({e}). Using \"{using}\" instead.")));
                    }
                    continue;
                }
            };
            lock(&self.st).choices.retain(|x| x["id"] != *id);
            self.emit(notice("info", problem));
        }
    }

    async fn update_option(&self, id: &str, value: &Value) -> Result<()> {
        let (conn, session, run) = {
            let st = lock(&self.st);
            let session = st.session_id.clone().ok_or(NOT_READY)?;
            let option = st.option(id).ok_or(format!("Unknown setting: {id}"))?;
            if !offers(option, value) {
                return Err(format!("Value not available for {}.", js_string(&option["name"])));
            }
            (st.conn.clone().ok_or("Agent is not connected.")?, session, st.run)
        };
        if id == MODE_OPTION_ID {
            conn.request("session/set_mode", json!({ "sessionId": session, "modeId": value })).await.map_err(|e| e.text())?;
            if let Some(o) = lock(&self.st).config.iter_mut().find(|o| o["id"] == id) {
                o["currentValue"] = value.clone();
            }
            return Ok(());
        }
        let mut params = json!({ "sessionId": session, "configId": id, "value": value });
        if value.is_boolean() {
            params["type"] = "boolean".into();
        }
        let me = self.me.clone();
        let then = Box::new(move |res: &Answer| {
            let (Some(s), Ok(res)) = (me.upgrade(), res) else { return };
            let mut st = lock(&s.st);
            if st.run == run {
                st.config = config_views(&res["configOptions"]);
            }
        });
        conn.request_then("session/set_config_option", params, Some(then)).await.map(drop).map_err(|e| e.text())
    }

    // ---------- Stop, permissions ----------

    pub fn cancel(&self) {
        let (conn, id, busy) = {
            let mut st = lock(&self.st);
            st.wake_cancelled |= st.waking;
            let (Some(conn), Some(id)) = (st.conn.clone(), st.session_id.clone()) else { return };
            st.cancel_requested |= st.busy;
            (conn, id, st.busy)
        };
        // ACP: every open permission request is answered with "cancelled".
        self.cancel_permissions();
        if busy {
            let number = {
                let mut st = lock(&self.st);
                st.cancel_timer += 1;
                st.cancel_timer
            };
            let (me, wait) = (self.me.clone(), self.timing.cancel_settle);
            tokio::spawn(async move {
                tokio::time::sleep(wait).await;
                let Some(s) = me.upgrade() else { return };
                let late = {
                    let st = lock(&s.st);
                    st.busy && st.cancel_timer == number
                };
                if late {
                    // The window translates this text (`i18n-en.ts`).
                    s.emit(notice("info", "The agent hasn't confirmed the stop yet. Tool steps that were still open are shown as cancelled; the turn ends when the agent answers."));
                    s.settle_tools();
                }
            });
        }
        conn.notify("session/cancel", json!({ "sessionId": id }));
    }

    /// Closes tool rows that are still open, so none is shown as running forever.
    fn settle_tools(&self) {
        let mut events = vec![];
        if let Some(t) = &mut lock(&self.st).turn {
            for (id, tool) in &mut t.tools {
                if !matches!(tool.status.as_deref(), Some("completed" | "failed" | "cancelled")) {
                    tool.status = Some("cancelled".into());
                    let kind = tool.kind.clone().map_or(Value::Null, Into::into);
                    events.push(object(&[
                        ("kind", &"tool".into()),
                        ("toolCallId", &id.clone().into()),
                        ("title", &tool.title.clone().into()),
                        ("status", &"cancelled".into()),
                        ("toolKind", &kind),
                    ]));
                }
            }
        }
        events.into_iter().for_each(|e| self.emit(e));
    }

    /// None, or an option that was not offered, means "cancelled".
    pub fn answer_permission(&self, request: &str, option: Option<&str>) {
        let p = {
            let mut st = lock(&self.st);
            let Some(at) = st.pending.iter().position(|(id, _)| id == request) else { return };
            st.pending.remove(at).1
        };
        let outcome = match option.filter(|o| p.options.iter().any(|x| x["optionId"] == *o)) {
            Some(o) => json!({ "outcome": "selected", "optionId": o }),
            None => json!({ "outcome": "cancelled" }),
        };
        p.conn.answer(&p.rpc, json!({ "outcome": outcome }));
        self.emit(json!({ "kind": "permission_closed", "requestId": request }));
        self.arm_idle();
    }

    fn cancel_permissions(&self) {
        let ids: Vec<String> = lock(&self.st).pending.iter().map(|(id, _)| id.clone()).collect();
        ids.iter().for_each(|id| self.answer_permission(id, None));
    }

    pub fn close(&self) {
        {
            let mut st = lock(&self.st);
            if st.closed {
                return;
            }
            st.closed = true;
            st.ready = false;
            st.sleeping = false;
            st.idle_timer += 1;
        }
        self.cancel_permissions();
        self.stop_process();
        self.emit(state("closed"));
    }

    fn stop_process(&self) {
        let (conn, process) = {
            let mut st = lock(&self.st);
            st.run += 1;
            let process = st.process.take();
            if process.is_some() {
                st.stopping = process.clone();
            }
            (st.conn.take(), process)
        };
        if let Some(c) = conn {
            c.close();
        }
        if let Some(p) = process {
            p.stop();
        }
    }

    /// After [`AgentSession::close`]: waits until the agent and everything it started is gone.
    pub async fn stopped(&self, limit: Duration) {
        let last = {
            let st = lock(&self.st);
            st.stopping.clone().or_else(|| st.process.clone())
        };
        if let Some(p) = last {
            p.finish(limit).await;
        }
    }

    // ---------- Sleep ----------

    fn arm_idle(&self) {
        if self.save.is_none() {
            return;
        }
        let number = {
            let mut st = lock(&self.st);
            if !st.ready || st.closed || st.busy {
                return;
            }
            st.idle_timer += 1;
            st.idle_timer
        };
        let (me, wait) = (self.me.clone(), self.timing.idle);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(wait).await;
                let Some(s) = me.upgrade() else { return };
                // Tried again after the same time when the session could not be saved or was in use.
                if lock(&s.st).idle_timer != number || s.sleep(number).await {
                    return;
                }
            }
        });
    }

    async fn sleep(&self, number: u64) -> bool {
        let in_use = |st: &State| st.is_busy() || !st.pending.is_empty() || st.config_requests > 0 || st.loading;
        {
            let st = lock(&self.st);
            if !st.ready || st.closed || st.session_id.is_none() {
                return true;
            }
            if in_use(&st) {
                return false;
            }
        }
        let Some(save) = &self.save else { return true };
        if !save().await {
            return false;
        }
        {
            let mut st = lock(&self.st);
            // Saving takes time; a message can have come in.
            if st.closed || st.idle_timer != number {
                return true;
            }
            if in_use(&st) {
                return false;
            }
            st.resume = Some(Resume { id: st.session_id.take(), history: st.history.clone(), retained: true });
            st.temporary.clear();
            st.ready = false;
            st.sleeping = true;
        }
        self.stop_process();
        true
    }

    /// Starts the agent again after it slept. Who comes second waits for the first.
    async fn wake(&self) -> Result<()> {
        let _one = self.wake.lock().await;
        let (closed, asleep, old) = {
            let mut st = lock(&self.st);
            (st.closed, std::mem::take(&mut st.sleeping), st.stopping.take())
        };
        if asleep && !closed {
            if let Some(p) = old {
                p.wait().await;
            }
            self.start().await;
        }
        lock(&self.st).waking = false;
        if closed { Err("Session is closed.".into()) } else { Ok(()) }
    }

    // ---------- What the agent sends ----------

    fn on_exit(&self, run: u64, exit: Exit) {
        {
            let mut st = lock(&self.st);
            if st.run != run || st.closed {
                return;
            }
            st.idle_timer += 1;
            st.closed = true;
            st.lost = Some(match &exit.crash {
                Some(why) => format!("agent stopped unexpectedly ({why})"),
                None => "agent process stopped".into(),
            });
        }
        self.cancel_permissions();
        self.emit(state_detail(
            "closed",
            match exit.crash {
                Some(why) => format!("Agent stopped unexpectedly ({why}). Running work was interrupted."),
                None => "Agent process stopped.".into(),
            },
        ));
    }

    fn on_incoming(&self, run: u64, conn: &Arc<Conn>, msg: Incoming) {
        let current = lock(&self.st).run == run;
        match msg {
            Incoming::Notification { method, params } if current => match method.as_str() {
                "session/update" => self.on_update(&params),
                "$/cancel_request" => {
                    let gone = {
                        let mut st = lock(&self.st);
                        let at = st.pending.iter().position(|(_, p)| p.rpc == params["requestId"]);
                        at.map(|at| st.pending.remove(at))
                    };
                    if let Some((id, p)) = gone {
                        p.conn.answer(&p.rpc, json!({ "outcome": { "outcome": "cancelled" } }));
                        self.emit(json!({ "kind": "permission_closed", "requestId": id }));
                        self.arm_idle();
                    }
                }
                _ => {}
            },
            Incoming::Notification { .. } => {}
            Incoming::Request { id, method, params } if method == "session/request_permission" => {
                if current {
                    self.on_permission(conn, id, &params);
                } else {
                    conn.answer(&id, json!({ "outcome": { "outcome": "cancelled" } }));
                }
            }
            Incoming::Request { id, method, .. } => conn.refuse(&id, -32601, &format!("\"Method not found\": {method}")),
        }
    }

    fn on_permission(&self, conn: &Arc<Conn>, rpc: Value, params: &Value) {
        let options: Vec<Value> =
            list(params, "options").iter().map(|o| json!({ "optionId": o["optionId"], "name": o["name"], "kind": o["kind"] })).collect();
        let title = text(&params["toolCall"], "title").unwrap_or("Agent requests permission");
        // A choice between several answers, and leaving plan mode, stay with the user.
        let mut yes = options.iter().filter(|o| o["kind"] == "allow_once");
        if let (Some(yes), None) = (yes.next(), yes.next())
            && params["toolCall"]["kind"] != "switch_mode"
            && self.allow_all.as_ref().is_some_and(|on| on())
        {
            conn.answer(&rpc, json!({ "outcome": { "outcome": "selected", "optionId": yes["optionId"] } }));
            self.emit(json!({ "kind": "log", "text": format!("Allowed without asking (Full access): {title}"), "allowed": title }));
            return;
        }
        let id = {
            let mut st = lock(&self.st);
            st.permissions += 1;
            let id = st.permissions.to_string();
            st.pending.push((id.clone(), Permission { options: options.clone(), rpc, conn: conn.clone() }));
            id
        };
        self.emit(json!({ "kind": "permission", "requestId": id, "title": title, "options": options }));
    }

    fn on_update(&self, params: &Value) {
        let update = &params["update"];
        let event = {
            let mut st = lock(&self.st);
            if st.session_id.is_none() || st.session_id.as_deref() != text(params, "sessionId") {
                return;
            }
            if update["sessionUpdate"] == "current_mode_update" {
                let Some(mode) = st.config.iter_mut().find(|o| o["id"] == MODE_OPTION_ID) else { return };
                mode["currentValue"] = update["currentModeId"].clone();
                st.sync_mode();
                json!({ "kind": "config", "options": st.config })
            } else {
                if st.loading {
                    return;
                }
                let Some(event) = map_update(update) else { return };
                match text(&event, "kind") {
                    Some("config") => {
                        st.config = list(&event, "options").to_vec();
                        st.sync_mode();
                    }
                    // The app shows the messages of the user itself.
                    Some("message") if event["role"] == "user" => return,
                    Some("message") if event["role"] == "agent" => {
                        if let Some(t) = &mut st.turn {
                            t.response.push_str(text(&event, "text").unwrap_or_default());
                        }
                    }
                    Some("tool") => {
                        if let Some(t) = &mut st.turn
                            && !note_tool(&mut t.tools, &event)
                        {
                            return;
                        }
                    }
                    _ => {}
                }
                event
            }
        };
        self.emit(event);
    }
}

/// Remembers a tool step. False when nothing changed: some adapters send the same progress again and again.
fn note_tool(tools: &mut Vec<(String, Tool)>, event: &Value) -> bool {
    let id = js_string(&event["toolCallId"]);
    let own = |key: &str| text(event, key).map(str::to_owned);
    let at = tools.iter().position(|(i, _)| *i == id);
    let old = at.map(|i| tools[i].1.clone());
    let next = Tool {
        title: own("title").or_else(|| Some(old.as_ref()?.title.clone())).unwrap_or("Tool step".into()),
        status: own("status").or_else(|| old.as_ref()?.status.clone()),
        kind: own("toolKind").or_else(|| old.as_ref()?.kind.clone()),
    };
    if old.as_ref() == Some(&next) {
        return false;
    }
    match at {
        Some(i) => tools[i].1 = next,
        None => tools.push((id, next)),
    }
    true
}

fn request_text(message: &str, extra: &[String]) -> String {
    let more = extra.iter().map(|t| format!("\n[Extra message while the agent was working] {t}"));
    [message.to_owned()].into_iter().chain(more).collect()
}
