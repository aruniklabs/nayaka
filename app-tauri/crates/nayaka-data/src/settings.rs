//! settings.json and the model choices for new sessions.

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{Map, Value};

use crate::sessions::SessionStore;
use crate::util::{Result, list, read_json, text, write_atomic, write_pretty};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub cleanup_days: Value,
    /// Agents may hand a task to another agent.
    pub delegation: bool,
    /// Closing the window hides it in the tray; the agents keep working.
    pub tray: bool,
    /// Open sessions come back when the app starts again.
    pub restore: bool,
    /// Opened at login: start in the tray without a window.
    pub start_hidden: bool,
    /// Also report other sessions while the window is open.
    pub notify_others: bool,
    pub notify: bool,
    /// The hint "still running in the tray" was shown.
    pub tray_hint_shown: bool,
}

fn file(data_dir: &Path) -> PathBuf {
    data_dir.join("settings.json")
}

impl Settings {
    /// Missing or damaged values get their default.
    pub fn read(data_dir: &Path) -> Self {
        let v = read_json(&file(data_dir)).unwrap_or_default();
        Settings {
            cleanup_days: v.get("cleanupDays").filter(|d| d.as_f64().is_some_and(|d| d >= 0.0)).cloned().unwrap_or(7.into()),
            delegation: v["delegation"] == true,
            tray: v["tray"] != false,
            restore: v["restore"] != false,
            start_hidden: v["startHidden"] != false,
            notify_others: v["notifyOthers"] == true,
            notify: v["notify"] != false,
            tray_hint_shown: v["trayHintShown"] == true,
        }
    }

    pub fn write(&self, data_dir: &Path) -> Result<()> {
        write_pretty(&file(data_dir), self)
    }
}

/// First choices for a new session after the user changed `changed`. Only model and effort: the permission mode is
/// left out on purpose, so loose permissions do not silently apply in another folder.
fn next_defaults(prev: &[Value], session: &[Value], changed: &str) -> Vec<Value> {
    let usable: Vec<&Value> = session.iter().filter(|c| matches!(text(c, "category"), Some("model" | "thought_level"))).collect();
    let Some(hit) = usable.iter().find(|c| c["id"] == changed) else { return prev.to_vec() };
    if hit["category"] == "model" {
        // The effort levels depend on the model, so a new model replaces all old choices.
        return usable.into_iter().cloned().collect();
    }
    prev.iter().filter(|c| c["id"] != changed).chain([*hit]).cloned().collect()
}

/// The last model and effort the user chose, per agent. Without a file they come from the saved sessions.
pub fn default_choices(data_dir: &Path, store: &SessionStore) -> Map<String, Value> {
    if let Ok(Value::Object(v)) = read_json(&data_dir.join("last-choices.json")) {
        return v;
    }
    let mut out = Map::new();
    for s in store.list() {
        let members = s["group"]["members"].as_array().cloned().unwrap_or_else(|| vec![s]);
        for m in &members {
            let Some(agent) = text(m, "agentId").filter(|a| !a.is_empty()) else { continue };
            for c in list(m, "config") {
                let next = next_defaults(list(&Value::Object(out.clone()), agent), list(m, "config"), text(c, "id").unwrap_or_default());
                out.insert(agent.into(), next.into());
            }
        }
    }
    out
}

/// The user picks the model or effort for new sessions. Without a choice the agent decides again.
pub fn set_default(data_dir: &Path, store: &SessionStore, agent: &str, id: &str, choice: Option<Value>) -> Result<()> {
    let mut all = default_choices(data_dir, store);
    let prev = all.get(agent).and_then(Value::as_array).cloned().unwrap_or_default();
    let next = match choice {
        Some(c) => next_defaults(&prev, &[c], id),
        // The effort was chosen for this model.
        None if prev.iter().any(|c| c["id"] == id && c["category"] == "model") => vec![],
        None => prev.into_iter().filter(|c| c["id"] != id).collect(),
    };
    all.insert(agent.into(), next.into());
    write_atomic(&data_dir.join("last-choices.json"), Value::Object(all).to_string().as_bytes())
}

pub fn remember_default(data_dir: &Path, store: &SessionStore, agent: &str, session: &[Value], changed: &str) -> Result<()> {
    let mut all = default_choices(data_dir, store);
    let next = next_defaults(all.get(agent).and_then(Value::as_array).map_or(&[], Vec::as_slice), session, changed);
    all.insert(agent.into(), next.into());
    write_atomic(&data_dir.join("last-choices.json"), Value::Object(all).to_string().as_bytes())
}
