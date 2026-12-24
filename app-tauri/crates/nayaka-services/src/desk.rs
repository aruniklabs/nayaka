//! What remote access and the command line may do with the open sessions.

use std::path::PathBuf;
use std::time::Duration;

use nayaka_agents::session::Fut;
use nayaka_data::util::Result;
use serde_json::Value;

#[derive(Debug, Clone, Default)]
pub struct Row {
    pub key: String,
    pub title: String,
    pub agent: String,
    pub cwd: PathBuf,
    pub busy: bool,
    pub terminal: bool,
    /// Questions that wait for an answer.
    pub pending: usize,
}

impl Row {
    pub fn state(&self) -> &'static str {
        if self.busy { "busy" } else { "idle" }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Run {
    pub agent: String,
    pub cwd: String,
    pub prompt: String,
    pub worktree: bool,
}

pub trait Desk: Send + Sync {
    fn list(&self) -> Vec<Row>;
    /// The last messages: `{ role, text }`.
    fn messages(&self, key: &str, limit: usize) -> Result<Vec<Value>>;
    /// Questions that wait for an answer: `{ id, title, options: [{ id, name }] }`.
    fn questions(&self, key: &str) -> Result<Vec<Value>>;
    /// Ends when the agent is done, or at once with `no_wait`.
    fn send(&self, key: &str, text: &str, no_wait: bool) -> Fut<Result<()>>;
    fn cancel(&self, key: &str) -> Fut<Result<()>>;
    /// Without an option the request is refused.
    fn answer(&self, key: &str, id: &str, option: Option<&str>) -> Fut<Result<()>>;
    /// Opens a new session with a prompt.
    fn run(&self, run: Run) -> Result<()>;
    /// "idle", "output", "permission", "closed" or "timeout".
    fn wait(&self, key: &str, output: Option<&str>, limit: Duration) -> Fut<Result<&'static str>>;
    /// A link for one phone: `{ expiresAt, urls }`.
    fn pair(&self) -> Result<Value>;
}
