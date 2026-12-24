//! What other parts of the app may see of the open sessions.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use nayaka_data::registry::Env;
use nayaka_data::util::{Result, lock};
use serde_json::{Value, json};

use crate::NayakaAgents;
use crate::entry::Entry;

#[derive(Debug, Clone)]
pub struct SessionView {
    pub key: String,
    pub title: String,
    pub agent: String,
    pub cwd: PathBuf,
    /// Where the agent works: the folder or its copy.
    pub agent_cwd: PathBuf,
    pub created_at: u64,
    pub busy: bool,
    pub terminal: bool,
    /// Number of questions that wait for an answer.
    pub asked: usize,
}

fn view(e: &Entry) -> SessionView {
    let busy = !e.is_terminal() && e.is_busy();
    let st = lock(&e.st);
    SessionView {
        key: e.key.clone(),
        title: st.title.clone().unwrap_or_else(|| st.agent_name.clone()),
        agent: st.agent_name.clone(),
        cwd: e.cwd.clone(),
        agent_cwd: e.agent_cwd.clone(),
        created_at: e.created_at.as_f64().unwrap_or(0.0) as u64,
        busy,
        terminal: e.is_terminal(),
        asked: st.asked.len(),
    }
}

impl NayakaAgents {
    /// The open sessions in the order they were opened.
    pub fn sessions(&self) -> Vec<SessionView> {
        let mut all: Vec<Arc<Entry>> = lock(&self.inner.sessions).values().cloned().collect();
        all.sort_by_key(|e| e.number);
        all.iter().map(|e| view(e)).collect()
    }

    pub fn session(&self, key: &str) -> Option<SessionView> {
        self.inner.find(key).map(|e| view(&e))
    }

    /// Reads the conversation. The session waits meanwhile, so `read` must be quick.
    pub fn conversation<T>(&self, key: &str, read: impl FnOnce(&[Value]) -> T) -> Result<T> {
        let e = self.inner.entry(&key.into())?;
        let st = lock(&e.st);
        Ok(read(&st.transcript))
    }

    /// Questions that wait for an answer: `{ id, title, options: [{ id, name }] }`.
    pub fn questions(&self, key: &str) -> Result<Vec<Value>> {
        let e = self.inner.entry(&key.into())?;
        let st = lock(&e.st);
        let options = |all: &[(String, Value)]| all.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect::<Value>();
        Ok(st.asked.iter().map(|q| json!({ "id": q.id, "title": q.title, "options": options(&q.options) })).collect())
    }

    /// Adds a line to the action log of a session.
    pub fn log(&self, key: &str, kind: &str, data: Value) {
        if let Some(e) = self.inner.find(key) {
            e.write_log(kind, data);
        }
    }

    /// Shows an event in a session.
    pub fn show(&self, key: &str, event: Value) {
        if let Some(e) = self.inner.find(key) {
            self.inner.send(&e, event, None);
        }
    }

    /// The program of an agent and its environment, with extra variables such as those of an account.
    pub fn program(&self, agent: &str, more: &[(String, String)]) -> Result<(String, Env)> {
        self.inner.catalog.program(agent, more)
    }

    pub fn env(&self) -> &Env {
        self.inner.catalog.env()
    }
    pub fn home(&self) -> &Path {
        self.inner.catalog.home()
    }
    pub fn data_dir(&self) -> &Path {
        &self.inner.data_dir
    }
}
