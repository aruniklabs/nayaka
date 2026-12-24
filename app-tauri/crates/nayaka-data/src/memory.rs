//! Project memory and the action log.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::util::{Result, cut16, io_text, iso, len16, make_dir, now_ms, read_json, tail16, text, write_atomic};

const MAX_TURNS: usize = 3;
const MAX_CONTEXT: usize = 6000;

pub fn sha256(text: &str) -> String {
    Sha256::digest(text).iter().map(|b| format!("{b:02x}")).collect()
}

/// Local history of a project folder, also for sessions that work in a copy.
pub struct ProjectMemory {
    dir: PathBuf,
    agent: String,
    branch: Option<String>,
}

impl ProjectMemory {
    pub fn new(data_dir: &Path, cwd: &Path, agent: &str, branch: Option<&str>) -> Result<Self> {
        let project = fs::canonicalize(cwd).map_err(|e| io_text(&e, cwd))?;
        // Windows gives \\?\C:\…, Node gives C:\….
        let project = project.to_string_lossy();
        let key = sha256(project.strip_prefix(r"\\?\").unwrap_or(&project));
        Ok(ProjectMemory { dir: data_dir.join("project-memory").join(key), agent: agent.into(), branch: branch.map(Into::into) })
    }

    pub fn save(&self, request: &str, response: &str) -> Result<()> {
        make_dir(&self.dir)?;
        let time = iso(now_ms());
        let mut turn = json!({ "time": time, "agent": self.agent });
        if let Some(b) = &self.branch {
            turn["branch"] = b.clone().into();
        }
        turn["request"] = request.into();
        turn["response"] = response.into();
        let file = self.dir.join(format!("{}_{}.json", time.replace(':', "-"), Uuid::new_v4()));
        write_atomic(&file, turn.to_string().as_bytes())
    }

    /// The last turns, oldest first, one JSON object per line.
    pub fn context(&self) -> Result<String> {
        let mut names: Vec<_> =
            fs::read_dir(&self.dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "json")).collect();
        names.sort();
        let (mut turns, mut left): (Vec<String>, usize) = (vec![], MAX_CONTEXT);
        for file in names.iter().rev().take(MAX_TURNS) {
            let limit = left.saturating_sub(600) / 2;
            if limit < 400 {
                break;
            }
            let mut turn = read_json(file)?;
            for (key, max) in [("request", 1500), ("response", 4000)] {
                turn[key] = excerpt(text(&turn, key).unwrap_or_default(), limit.min(max)).into();
            }
            let line = turn.to_string().replace('<', "\\u003c");
            if len16(&line) > left {
                break;
            }
            left = left.saturating_sub(len16(&line) + 1);
            turns.insert(0, line);
        }
        Ok(turns.join("\n"))
    }
}

fn excerpt(text: &str, limit: usize) -> String {
    if len16(text) <= limit {
        return text.into();
    }
    format!("{}\n[middle part truncated]\n{}", cut16(text, limit / 2), tail16(text, limit / 2))
}

/// One JSON line per action in a session, only on this computer. Secrets of MCP servers are never written.
pub struct ActionLog {
    pub file: PathBuf,
}

impl ActionLog {
    pub fn new(dir: &Path, session_key: &str, agent_id: &str) -> Result<Self> {
        make_dir(dir)?;
        let stamp = iso(now_ms()).replace([':', '.'], "-");
        // The id of a user's own agent has a colon, which Windows refuses in a file name.
        let agent = if cfg!(windows) { agent_id.replace(':', "-") } else { agent_id.into() };
        Ok(ActionLog { file: dir.join(format!("{}_{agent}_{}.jsonl", &stamp[..19], cut16(session_key, 8))) })
    }

    /// A failed write does not stop the session.
    pub fn write(&self, kind: &str, data: Map<String, Value>) {
        let mut row = Map::from_iter([("time".to_owned(), iso(now_ms()).into()), ("type".to_owned(), kind.into())]);
        row.extend(data);
        if let Ok(mut f) = fs::OpenOptions::new().append(true).create(true).open(&self.file) {
            let _ = f.write_all(format!("{}\n", Value::Object(row)).as_bytes());
        }
    }
}
