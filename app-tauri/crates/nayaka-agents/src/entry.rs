//! One open session: its agent, conversation, action log and queue, and the file it is saved in.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex, Weak};

use nayaka_data::memory::ActionLog;
use nayaka_data::sessions::append_item;
use nayaka_data::util::{Result, cut16, list, lock, now_ms, text, trim};
use nayaka_git::{NayakaGit, SessionInfo};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::Inner;
use crate::group::GroupSession;
use crate::pty::PtySession;
use crate::queue::{Hooks, Item, PromptQueue};
use crate::session::{AgentSession, Fut, notice};

#[derive(Clone)]
pub(crate) enum Work {
    Solo(Arc<AgentSession>),
    Group(Arc<GroupSession>),
    Terminal(Arc<PtySession>),
}

/// Where a message starts in the history of the agent, and the checkpoint before it.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TurnMark {
    pub history_index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cp_id: Option<u64>,
}

pub(crate) struct Asked {
    pub id: String,
    pub title: Value,
    /// Id and name, in the order of the agent.
    pub options: Vec<(String, Value)>,
}

#[derive(Default)]
pub(crate) struct State {
    /// None only while the session is being made.
    pub work: Option<Work>,
    pub agent_name: String,
    pub title: Option<String>,
    pub pinned: bool,
    pub archived: bool,
    pub transcript: Vec<Value>,
    pub turns: Vec<TurnMark>,
    /// Last cost the agent reported, saved with the session.
    pub cost: Option<Value>,
    /// A message that is already shown; the copy the session sends is dropped once.
    pub echo: Option<String>,
    /// Questions that wait for an answer, oldest first.
    pub asked: Vec<Asked>,
    /// Working copies and checkpoints as last seen.
    pub info: SessionInfo,
}

pub(crate) struct Entry {
    pub key: String,
    /// Order of opening.
    pub number: u64,
    /// None for groups, and for terminals that do not run an agent.
    pub agent_id: Option<String>,
    pub cwd: PathBuf,
    pub agent_cwd: PathBuf,
    pub into: Option<String>,
    pub created_at: Value,
    pub share_memory: bool,
    pub imported_from: Option<Value>,
    pub log: Option<ActionLog>,
    /// None for a terminal.
    pub queue: Option<Arc<PromptQueue>>,
    pub st: Mutex<State>,
    /// A message is on its way, from the checkpoint before it to the checkpoint after it.
    pub running: AtomicBool,
    /// Setup scripts, actions and delegated tasks; the agent does not go to sleep meanwhile.
    pub jobs: AtomicUsize,
    /// Closed: nothing may be saved any more.
    pub gone: AtomicBool,
    pub save_due: AtomicBool,
    /// One save at a time.
    pub saving: tokio::sync::Mutex<()>,
    pub queue_file: Mutex<()>,
}

const WORKING: &str = "Wait for the agent to finish working first.";

/// The session is taken for one message until this is dropped.
pub(crate) struct Claim {
    e: Arc<Entry>,
    git: NayakaGit,
}

impl Drop for Claim {
    fn drop(&mut self) {
        self.e.release(&self.git);
    }
}

fn log_map(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(o) => o,
        _ => Map::new(),
    }
}

impl Entry {
    pub fn work(&self) -> Option<Work> {
        lock(&self.st).work.clone()
    }
    pub fn is_terminal(&self) -> bool {
        self.queue.is_none()
    }
    pub fn solo(&self) -> Result<Arc<AgentSession>> {
        match self.work() {
            Some(Work::Solo(s)) => Ok(s),
            Some(Work::Group(_)) => Err("This is a group session.".into()),
            _ => Err("Terminal agent sessions do not support this. Type directly in the terminal.".into()),
        }
    }
    pub fn terminal(&self) -> Result<Arc<PtySession>> {
        match self.work() {
            Some(Work::Terminal(p)) => Ok(p),
            _ => Err("This is not a terminal session.".into()),
        }
    }
    pub fn group(&self) -> Result<Arc<GroupSession>> {
        match self.work() {
            Some(Work::Group(g)) => Ok(g),
            _ => Err("This is not a group session.".into()),
        }
    }
    /// The agent of a session, or of one member of a group.
    pub fn agent_session(&self, member: &Value) -> Result<Arc<AgentSession>> {
        match self.work() {
            Some(Work::Group(g)) => g.member_session(member.as_str().unwrap_or_default()),
            _ => self.solo(),
        }
    }
    pub fn agent_of(&self, member: Option<&str>) -> Option<String> {
        match self.work() {
            Some(Work::Group(g)) => Some(g.member_info(member?)?.0),
            _ => self.agent_id.clone(),
        }
    }
    /// Whether this session runs an agent, alone or in a group.
    pub fn uses(&self, agent: &str) -> bool {
        self.agent_id.as_deref() == Some(agent) || matches!(self.work(), Some(Work::Group(g)) if g.has(agent))
    }
    pub fn queue(&self) -> Result<&Arc<PromptQueue>> {
        self.queue.as_ref().ok_or("Terminal sessions have no queue.".into())
    }
    pub fn has_held(&self) -> bool {
        self.queue.as_ref().is_some_and(|q| q.has_held())
    }

    pub fn is_busy(&self) -> bool {
        self.running.load(SeqCst)
            || match self.work() {
                Some(Work::Solo(s)) => s.is_busy(),
                Some(Work::Group(g)) => g.is_busy(),
                _ => false,
            }
    }

    fn take(&self, git: &NayakaGit) -> bool {
        if self.running.swap(true, SeqCst) {
            return false;
        }
        let busy = match self.work() {
            Some(Work::Solo(s)) => s.is_busy(),
            Some(Work::Group(g)) => g.is_busy(),
            _ => true,
        };
        if busy {
            self.running.store(false, SeqCst);
            return false;
        }
        git.set_busy(&self.key, true);
        true
    }
    fn release(&self, git: &NayakaGit) {
        git.set_busy(&self.key, false);
        self.running.store(false, SeqCst);
    }
    pub fn claim(self: &Arc<Self>, git: &NayakaGit) -> Result<Claim> {
        if self.take(git) { Ok(Claim { e: self.clone(), git: git.clone() }) } else { Err(WORKING.into()) }
    }

    // ---------- Action log ----------

    pub fn write_log(&self, kind: &str, data: Value) {
        if let Some(l) = &self.log {
            l.write(kind, log_map(data));
        }
    }

    /// Writes the important events of an agent to the action log.
    pub fn log_event(&self, event: &Value) {
        let own = |key: &str| event[key].clone();
        match text(event, "kind").unwrap_or_default() {
            "tool" if matches!(text(event, "status"), Some("completed" | "failed")) || text(event, "title").is_some_and(|t| !t.is_empty()) => {
                self.write_log("tool", json!({ "id": own("toolCallId"), "title": own("title"), "kind": own("toolKind"), "status": own("status") }));
            }
            "permission" => {
                let options = list(event, "options");
                let names = options.iter().filter_map(|o| Some((text(o, "optionId")?.to_owned(), o["name"].clone()))).collect();
                let id = text(event, "requestId").unwrap_or_default().into();
                lock(&self.st).asked.push(Asked { id, title: own("title"), options: names });
                self.write_log("permission_request", json!({ "title": own("title"), "options": options.iter().map(|o| o["name"].clone()).collect::<Vec<_>>() }));
            }
            "log" if event["allowed"].is_string() => self.write_log("permission_answer", json!({ "title": own("allowed"), "answer": "Full access" })),
            "turn_end" => self.write_log("turn_end", json!({ "stopReason": own("stopReason") })),
            "notice" => self.write_log("notice", json!({ "level": own("level"), "text": own("text") })),
            "state" if matches!(text(event, "state"), Some("error" | "closed")) => {
                self.write_log("state", json!({ "state": own("state"), "detail": own("detail") }));
            }
            _ => {}
        }
    }

    pub fn log_answer(&self, request: &str, option: Option<&str>, delegated: bool) {
        let asked = {
            let mut st = lock(&self.st);
            st.asked.iter().position(|a| a.id == request).map(|i| st.asked.remove(i))
        };
        let cancelled = || Value::from("cancelled");
        self.write_log("permission_answer", match (delegated, asked) {
            (true, _) => json!({ "delegated": true, "answer": option.unwrap_or("cancelled") }),
            (false, Some(q)) => {
                let name = q.options.into_iter().find(|(id, _)| Some(id.as_str()) == option).map(|(_, name)| name);
                json!({ "title": q.title, "answer": name.unwrap_or_else(cancelled) })
            }
            (false, None) => json!({ "answer": cancelled() }),
        });
    }

    // ---------- Conversation ----------

    /// Adds an event to the conversation and passes it on in the same order. Returns true when it must be saved.
    pub fn show(&self, event: Value, speaker: Option<&str>, emit: &crate::Emit) -> bool {
        let mut st = lock(&self.st);
        let user = event["kind"] == "message" && event["role"] == "user";
        if user && speaker.is_none() && event["steered"] != true && st.echo.as_deref().is_some_and(|e| event["text"] == e) {
            st.echo = None;
            return false;
        }
        let keep = !self.is_terminal() && append_item(&mut st.transcript, event.clone(), speaker);
        if keep && user && st.title.as_ref().is_none_or(String::is_empty) {
            let t = trim(text(&event, "text").unwrap_or_default());
            st.title = (!t.is_empty()).then(|| cut16(t, 80).to_owned());
        }
        let cost = (event["kind"] == "usage" && speaker.is_none()).then(|| event["usage"]["cost"].clone()).filter(Value::is_object);
        let keep = keep || cost.is_some() && !self.is_terminal();
        st.cost = cost.or(st.cost.take());
        let mut payload = json!({ "sessionKey": self.key, "event": event });
        if let Some(s) = speaker {
            payload["speaker"] = s.into();
        }
        emit("mao:event", payload);
        keep
    }

    /// The session file, see `SavedSession` in `session-store.ts`.
    pub fn saved(&self) -> Value {
        let st = lock(&self.st);
        let mut v = json!({
            "version": 1,
            "key": self.key,
            "title": st.title.as_ref().unwrap_or(&st.agent_name),
            "createdAt": self.created_at,
            "updatedAt": now_ms(),
            "cwd": self.cwd,
            "agentCwd": self.agent_cwd,
        });
        if let Some(wt) = &st.info.wt {
            v["wt"] = json!(wt);
        }
        v["into"] = json!(self.into);
        v["transcript"] = st.transcript.clone().into();
        if st.info.checkpoints.next > 1 {
            v["checkpoints"] = json!(st.info.checkpoints);
        }
        for (key, on) in [("pinned", st.pinned), ("archived", st.archived)] {
            if on {
                v[key] = true.into();
            }
        }
        if !st.turns.is_empty() {
            v["turns"] = json!(st.turns);
        }
        for (key, value) in [("importedFrom", &self.imported_from), ("cost", &st.cost)] {
            if let Some(value) = value {
                v[key] = value.clone();
            }
        }
        match &st.work {
            Some(Work::Group(g)) => {
                v["kind"] = "group".into();
                v["group"] = g.snapshot();
                if let Some(all) = &st.info.members {
                    v["memberWts"] = all.iter().map(|m| json!({ "id": m.id, "wt": m.wt, "cwd": m.cwd })).collect();
                }
            }
            Some(Work::Solo(s)) => {
                v["kind"] = "single".into();
                v["agentId"] = json!(self.agent_id);
                v["agentName"] = st.agent_name.clone().into();
                if let Some(id) = s.acp_session_id() {
                    v["acpSessionId"] = id.into();
                }
                v["history"] = json!(s.history());
                let config = s.config_choices();
                if !config.is_empty() {
                    v["config"] = config.into();
                }
                v["shareMemory"] = self.share_memory.into();
            }
            _ => {}
        }
        v
    }
}

/// Connects the queue of a session with the session.
pub(crate) struct QueueHooks {
    pub inner: Weak<Inner>,
    pub entry: Weak<Entry>,
}

impl QueueHooks {
    fn both(&self) -> Option<(Arc<Inner>, Arc<Entry>)> {
        self.inner.upgrade().zip(self.entry.upgrade())
    }
}

impl Hooks for QueueHooks {
    fn claim(&self) -> bool {
        let Some((i, e)) = self.both() else { return false };
        let ready = match e.work() {
            Some(Work::Solo(s)) => s.is_ready(),
            Some(Work::Group(_)) => true,
            _ => false,
        };
        ready && !e.gone.load(SeqCst) && e.take(&i.git)
    }
    fn release(&self) {
        if let Some((i, e)) = self.both() {
            e.release(&i.git);
        }
    }
    fn run(&self, item: Item) -> Fut<Result<()>> {
        let both = self.both();
        Box::pin(async move {
            let Some((i, e)) = both else { return Ok(()) };
            let _claim = Claim { e: e.clone(), git: i.git.clone() };
            i.turn(&e, &item.text, &item.attachments).await
        })
    }
    fn over_budget(&self) -> bool {
        self.inner.upgrade().is_some_and(|i| i.host.over_budget().is_some())
    }
    fn emit(&self, event: Value) {
        if let Some((i, e)) = self.both() {
            i.send(&e, event, None);
            i.save_queue(&e);
        }
    }
    fn failed(&self, error: String) {
        if let Some((i, e)) = self.both() {
            i.send(&e, notice("error", format!("Queued message failed to send: {error}")), None);
        }
    }
}
