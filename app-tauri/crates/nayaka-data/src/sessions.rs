//! Saved sessions: one JSON file per session.
//!
//! A session stays a JSON value, so fields this version does not know survive a rewrite.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use crate::util::{Result, cut16, io_text, len16, list, make_dir, pick, read_json, remove, text, trim, with_suffix, write_atomic};

const MAX_ITEMS: usize = 4000;
/// Only for the conversation: checkpoints and agent context must not push it out.
const MAX_BYTES: usize = 8_000_000;
/// Events needed to show a conversation again. Permissions, logins, status and tokens are not saved.
const KEEP: [&str; 12] = [
    "message", "step", "notice", "tool", "plan", "group", "checkpoint", "checkpoint_restored", "checkpoint_undone", "commands", "turn_start", "rewind",
];
const META: [&str; 15] = [
    "key", "kind", "title", "updatedAt", "cwd", "agentCwd", "agentId", "wt", "into", "memberWts", "pinned", "archived", "cleaned", "importedFrom", "cost",
];

fn kind(item: &Value) -> &str {
    text(&item["event"], "kind").unwrap_or_default()
}

fn is_message(item: &Value) -> bool {
    kind(item) == "message"
}

fn is_user(item: &Value) -> bool {
    is_message(item) && item["event"]["role"] == "user"
}

fn event_text(item: &Value) -> &str {
    text(&item["event"], "text").unwrap_or_default()
}

/// Adds an event to the conversation. Pieces of one answer are joined, and an update of a tool step replaces the
/// old state of that step, so the file stays small. Returns false for events that are not saved.
pub fn append_item(items: &mut Vec<Value>, event: Value, speaker: Option<&str>) -> bool {
    let kind_of = text(&event, "kind").unwrap_or_default().to_owned();
    if !KEEP.contains(&kind_of.as_str()) {
        return false;
    }
    let speaker = speaker.filter(|s| !s.is_empty());
    let same = |i: &Value| text(i, "speaker") == speaker;
    if kind_of == "message"
        && event["role"] != "user"
        && let Some(last) = items.last_mut().filter(|l| is_message(l) && l["event"]["role"] == event["role"] && same(l))
    {
        if let Value::String(s) = &mut last["event"]["text"] {
            s.push_str(text(&event, "text").unwrap_or_default());
        }
        return true;
    }
    if kind_of == "tool"
        && let Some(it) = items.iter_mut().rev().take(200).find(|i| kind(i) == "tool" && i["event"]["toolCallId"] == event["toolCallId"] && same(i))
    {
        if let (Some(old), Value::Object(new)) = (it["event"].as_object_mut(), event) {
            old.extend(new);
        }
        return true;
    }
    if kind_of == "group" || kind_of == "commands" {
        // Only the last state matters.
        if let Some(i) = items.iter().position(|i| kind(i) == kind_of && same(i)) {
            items.remove(i);
        }
    }
    items.push(match speaker {
        Some(s) => json!({ "event": event, "speaker": s }),
        None => json!({ "event": event }),
    });
    if items.len() > MAX_ITEMS {
        items.drain(..items.len() - MAX_ITEMS);
    }
    true
}

pub fn valid(s: &Value) -> bool {
    s["version"].as_f64() == Some(1.0)
        && s["key"].is_string()
        && matches!(text(s, "kind"), Some("single" | "group"))
        && s["agentCwd"].is_string()
        && s["transcript"].is_array()
}

/// Old versions dropped the start of a conversation from a big file. That text is still in the agent context (group
/// log or history), so the missing part is rebuilt from there. Tool steps cannot be recovered.
fn restore_trimmed(s: &Value) -> Vec<Value> {
    let transcript = list(s, "transcript");
    let log: Vec<(&str, &str)> = match s["group"].get("log").and_then(Value::as_array) {
        Some(l) => l.iter().map(|e| (text(e, "from").unwrap_or_default(), text(e, "text").unwrap_or_default())).collect(),
        None => list(s, "history")
            .iter()
            .flat_map(|t| [("user", text(t, "request").unwrap_or_default()), ("agent", text(t, "response").unwrap_or_default())])
            .collect(),
    };
    let users: Vec<usize> = log.iter().enumerate().filter(|(_, e)| e.0 == "user").map(|(i, _)| i).collect();
    let kept: Vec<&Value> = transcript.iter().filter(|i| is_user(i)).collect();
    // The history can be shorter than the conversation (limited, or a message was edited): nothing was cut then.
    if users.len() <= kept.len() {
        return transcript.to_vec();
    }
    let mut cut = log.len();
    if let Some(first) = kept.first() {
        let same = |i: usize| log[i].1.starts_with(event_text(first));
        let at = users[users.len() - kept.len()];
        let found = if same(at) { Some(at) } else { users.iter().copied().find(|i| same(*i)) };
        match found {
            Some(i) if i != users[0] => cut = i,
            _ => return transcript.to_vec(),
        }
    }
    let group = s.get("group").is_some_and(|g| !g.is_null());
    let older: Vec<Value> = log[..cut]
        .iter()
        .filter(|e| !e.1.is_empty())
        .map(|(from, t)| match *from {
            "app" => json!({ "event": { "kind": "notice", "level": "info", "text": t } }),
            "user" => json!({ "event": { "kind": "message", "role": "user", "text": t } }),
            from if group => json!({ "event": { "kind": "message", "role": "agent", "text": t }, "speaker": from }),
            _ => json!({ "event": { "kind": "message", "role": "agent", "text": t } }),
        })
        .collect();
    // Old pieces whose text is in `older` are dropped. What the log does not have stays: thoughts and unfinished answers.
    let in_older = |i: &Value| {
        is_message(i)
            && i["event"]["role"] != "thought"
            && older.iter().any(|o| o.get("speaker") == i.get("speaker") && is_message(o) && event_text(o).contains(trim(event_text(i))))
    };
    let at = transcript.iter().position(is_user).unwrap_or(transcript.len());
    let rest: Vec<Value> = transcript.iter().enumerate().filter(|(n, i)| *n >= at || !in_older(i)).map(|(_, i)| i.clone()).collect();
    older.into_iter().chain(rest).collect()
}

fn good_key(key: &str) -> bool {
    (8..=64).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub struct SessionStore {
    dir: PathBuf,
}

impl SessionStore {
    /// Also recovers sessions that were written completely but not yet renamed.
    pub fn new(dir: PathBuf) -> Self {
        let store = SessionStore { dir };
        for name in store.names() {
            let Some(key) = name.strip_suffix(".json.tmp").filter(|k| good_key(k)) else { continue };
            let (tmp, target) = (store.dir.join(&name), store.dir.join(format!("{key}.json")));
            // Incomplete files stay for manual recovery.
            if !target.exists() && read_json(&tmp).is_ok_and(|v| valid(&v) && v["key"] == key) {
                let _ = fs::rename(&tmp, &target);
            }
        }
        store
    }

    fn names(&self) -> Vec<String> {
        fs::read_dir(&self.dir).into_iter().flatten().flatten().filter_map(|e| e.file_name().into_string().ok()).collect()
    }

    fn file(&self, key: &str) -> Result<PathBuf> {
        if good_key(key) { Ok(self.dir.join(format!("{key}.json"))) } else { Err("Invalid session key.".into()) }
    }

    /// Damaged files are skipped; they do not stop the other sessions.
    fn read_all(&self) -> impl Iterator<Item = Value> {
        self.names().into_iter().filter(|n| n.ends_with(".json")).filter_map(|n| read_json(&self.dir.join(n)).ok()).filter(valid)
    }

    /// All sessions, oldest change first.
    pub fn list(&self) -> Vec<Value> {
        sorted(self.read_all().collect())
    }

    /// The sessions without their conversation.
    pub fn list_metadata(&self) -> Vec<Value> {
        let meta = |s: Value| {
            let mut m = pick(&s, &META);
            if let Some(g) = s.get("group").filter(|g| g.is_object()) {
                let mut group = pick(g, &["layout", "settings"]);
                let members = list(g, "members").iter().map(|x| Value::Object(pick(x, &["id", "agentId", "name", "worktree"])));
                group.insert("members".into(), members.collect());
                m.insert("group".into(), Value::Object(group));
            }
            m.insert("eventCount".into(), list(&s, "transcript").len().into());
            Value::Object(m)
        };
        sorted(self.read_all().map(meta).collect())
    }

    pub fn search_keys(&self, query: &str) -> Vec<String> {
        let q = trim(query).to_lowercase();
        if q.is_empty() {
            return vec![];
        }
        let hit = |s: &Value| {
            let items = restore_trimmed(s);
            let texts: Vec<&str> = items.iter().map(|i| if matches!(kind(i), "message" | "notice" | "step") { event_text(i) } else { "" }).collect();
            texts.join(" ").to_lowercase().contains(&q)
        };
        self.read_all().filter(hit).filter_map(|s| text(&s, "key").map(str::to_owned)).collect()
    }

    pub fn get(&self, key: &str) -> Option<Value> {
        let mut s = read_json(&self.file(key).ok()?).ok().filter(valid)?;
        s["transcript"] = restore_trimmed(&s).into();
        Some(s)
    }

    pub fn save(&self, s: &Value) -> Result<()> {
        make_dir(&self.dir)?;
        let file = self.file(text(s, "key").unwrap_or_default())?;
        let mut items = list(s, "transcript");
        // Very long conversation: the oldest part goes first.
        while items.len() > 20 && too_big(items) {
            items = &items[items.len().div_ceil(4)..];
        }
        let json = if items.len() == list(s, "transcript").len() {
            serde_json::to_vec(s)
        } else {
            let mut copy: Map<String, Value> = s.as_object().into_iter().flatten().filter(|(k, _)| *k != "transcript").map(|(k, v)| (k.clone(), v.clone())).collect();
            copy.insert("transcript".into(), items.to_vec().into());
            serde_json::to_vec(&copy)
        };
        write_atomic(&file, &json.map_err(|e| e.to_string())?)
    }

    pub fn remove(&self, key: &str) -> Result<()> {
        let file = self.file(key)?;
        remove(&with_suffix(&file, ".tmp"))?;
        remove(&file)
    }

    fn queue_file(&self, key: &str) -> Result<PathBuf> {
        self.file(key).map(|_| self.dir.join(format!("{key}.queue.json")))
    }

    pub fn save_queue(&self, key: &str, state: &Value) -> Result<()> {
        let file = self.queue_file(key)?;
        make_dir(&self.dir)?;
        write_atomic(&file, state.to_string().as_bytes())
    }

    /// The saved prompt queue. None for a damaged or missing file.
    pub fn load_queue(&self, key: &str) -> Option<Value> {
        read_json(&self.queue_file(key).ok()?).ok().filter(|v| v["items"].is_array() && v["seq"].is_number())
    }

    pub fn delete_queue(&self, key: &str) {
        if let Ok(f) = self.queue_file(key) {
            let _ = fs::remove_file(f);
        }
    }
}

fn sorted(mut all: Vec<Value>) -> Vec<Value> {
    let at = |v: &Value| v["updatedAt"].as_f64().unwrap_or(0.0);
    all.sort_by(|a, b| at(a).total_cmp(&at(b)));
    all
}

fn too_big(items: &[Value]) -> bool {
    let json = serde_json::to_string(items).unwrap_or_default();
    json.len() > MAX_BYTES && len16(&json) > MAX_BYTES
}

/// The conversation of an old Claude Code or Codex session, as a saved Nayaka session.
pub fn from_foreign(key: &str, now: u64, agent: &str, name: &str, file: &str, parsed: &crate::foreign::Parsed) -> Value {
    let mut items = vec![];
    let step = |t: String| json!({ "kind": "step", "text": t, "tone": "info" });
    append_item(&mut items, step(format!("Imported from {name}. When resumed, the agent receives a summary of this conversation.")), None);
    for t in &parsed.history {
        append_item(&mut items, json!({ "kind": "message", "role": "user", "text": t.request }), None);
        if !t.response.is_empty() {
            append_item(&mut items, json!({ "kind": "message", "role": "agent", "text": t.response }), None);
        } else if !t.tools.is_empty() {
            append_item(&mut items, step(format!("{} tool steps without a text answer", t.tools.len())), None);
        }
    }
    let title = crate::util::squeeze(&parsed.history[0].request, " ");
    let mut s = json!({
        "version": 1, "key": key, "kind": "single", "title": cut16(&title, 80), "createdAt": now, "updatedAt": now,
        "cwd": parsed.cwd, "agentCwd": parsed.cwd, "agentId": agent, "agentName": name,
    });
    // Claude Code can load its own session again; if that fails, the summary of the history is used.
    if agent == "claude" && !parsed.id.is_empty() {
        s["acpSessionId"] = parsed.id.clone().into();
    }
    s["history"] = json!(parsed.history);
    s["importedFrom"] = file.into();
    s["transcript"] = items.into();
    s
}

/// Why a saved session cannot be resumed, or None. `agent_problem` knows which agents are installed.
pub fn resume_blocker(s: &Value, agent_problem: impl Fn(&str) -> Option<String>) -> Option<String> {
    if s["cleaned"] == true {
        return Some("This session's working copy was cleaned up, so the session is read-only.".into());
    }
    let members = list(s, "memberWts");
    let dirs: Vec<&str> = if members.is_empty() { vec![text(s, "agentCwd")?] } else { members.iter().filter_map(|m| text(m, "cwd")).collect() };
    let wt = s.get("wt").filter(|w| w.is_object());
    let wts: Vec<&Value> = wt.into_iter().chain(members.iter().map(|m| &m["wt"])).collect();
    // A folder in a copy whose repo still exists can be made again when the session is resumed.
    let again = |d: &str| {
        wts.iter().any(|w| text(w, "root").is_some_and(|r| Path::new(r).exists()) && text(w, "path").is_some_and(|p| Path::new(d).starts_with(p)))
    };
    if dirs.iter().any(|d| !Path::new(d).exists() && !again(d)) {
        return Some(if wts.is_empty() {
            "This session's working folder no longer exists.".into()
        } else {
            "This session's working copy was deleted (usually when the session was closed without unmerged changes).".into()
        });
    }
    let ids: Vec<&str> = if s["kind"] == "group" {
        list(&s["group"], "members").iter().filter_map(|m| text(m, "agentId")).collect()
    } else {
        text(s, "agentId").filter(|a| !a.is_empty()).into_iter().collect()
    };
    if ids.is_empty() {
        return Some("Incomplete session data.".into());
    }
    ids.into_iter().find_map(agent_problem)
}

/// Used by the migration to see how many sessions a folder holds, without changing it.
pub fn valid_keys(dir: &Path) -> Result<Vec<String>> {
    if !dir.exists() {
        return Ok(vec![]);
    }
    let mut keys = vec![];
    for e in fs::read_dir(dir).map_err(|e| io_text(&e, dir))? {
        let p = e.map_err(|e| io_text(&e, dir))?.path();
        if p.extension().is_some_and(|x| x == "json")
            && let Ok(v) = read_json(&p)
            && valid(&v)
        {
            keys.push(text(&v, "key").unwrap_or_default().to_owned());
        }
    }
    keys.sort();
    Ok(keys)
}
