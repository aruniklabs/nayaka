//! Settings > Agents: what the user chose for each agent, in `agent-settings.json`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use nayaka_data::secrets::SecretBox;
use nayaka_data::util::{self, Result, len16, lock, read_json, trim};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::known::split_args;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Prefs {
    /// Not offered for new sessions and tasks.
    #[serde(skip_serializing_if = "is_false")]
    pub off: bool,
    /// New sessions open the program itself in a terminal instead of a chat.
    #[serde(skip_serializing_if = "is_false")]
    pub cli: bool,
    /// Works without asking.
    #[serde(skip_serializing_if = "is_false")]
    pub full: bool,
    /// A program instead of the one Nayaka finds.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub command: String,
    /// More arguments for the terminal.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub args: String,
    /// Variables of the agent. The values can be keys, so they are encrypted.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
}

fn is_false(b: &bool) -> bool {
    !b
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct File {
    /// "remind" or "auto". Empty: Nayaka does not look for updates by itself.
    #[serde(skip_serializing_if = "String::is_empty")]
    updates: String,
    agents: BTreeMap<String, Prefs>,
}

pub struct PrefStore {
    file: PathBuf,
    secrets: Arc<dyn SecretBox>,
    /// One change at a time.
    change: Mutex<()>,
}

impl PrefStore {
    pub fn new(data_dir: &Path, secrets: Arc<dyn SecretBox>) -> Self {
        PrefStore { file: data_dir.join("agent-settings.json"), secrets, change: Mutex::default() }
    }

    fn read(&self) -> File {
        read_json(&self.file).ok().and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default()
    }

    pub fn all(&self) -> BTreeMap<String, Prefs> {
        self.read().agents
    }

    pub fn get(&self, agent: &str) -> Prefs {
        self.read().agents.remove(agent).unwrap_or_default()
    }

    pub fn updates(&self) -> &'static str {
        match self.read().updates.as_str() {
            "remind" => "remind",
            "auto" => "auto",
            _ => "off",
        }
    }

    fn write(&self, change: impl FnOnce(&mut File) -> Result<()>) -> Result<()> {
        let _one = lock(&self.change);
        let mut all = self.read();
        change(&mut all)?;
        all.agents.retain(|_, p| *p != Prefs::default());
        util::write_pretty(&self.file, &all)
    }

    pub fn set_updates(&self, mode: &str) -> Result<()> {
        if !["off", "remind", "auto"].contains(&mode) {
            return Err("Invalid settings.".into());
        }
        self.write(|f| {
            f.updates = if mode == "off" { String::new() } else { mode.into() };
            Ok(())
        })
    }

    /// Null puts everything back as it was at first.
    pub fn set(&self, agent: &str, patch: &Value) -> Result<()> {
        static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[A-Za-z_][A-Za-z0-9_]{0,127}$").expect("pattern"));
        let line = |v: &Value| v.as_str().map(trim).filter(|s| len16(s) <= 4096 && !s.contains(['\r', '\n', '\0'])).map(str::to_owned);
        self.write(|f| {
            if patch.is_null() {
                f.agents.remove(agent);
                return Ok(());
            }
            let p = f.agents.entry(agent.into()).or_default();
            for (key, v) in patch.as_object().ok_or("Invalid settings.")? {
                match key.as_str() {
                    "off" => p.off = v.as_bool().ok_or("Invalid settings.")?,
                    "cli" => p.cli = v.as_bool().ok_or("Invalid settings.")?,
                    "full" => p.full = v.as_bool().ok_or("Invalid settings.")?,
                    "command" => p.command = line(v).ok_or("Write the command on one line.")?,
                    "args" => {
                        p.args = line(v).ok_or("Write the arguments on one line.")?;
                        split_args(&p.args)?;
                    }
                    "env" => {
                        for (name, value) in v.as_object().ok_or("Invalid settings.")? {
                            if value.is_null() {
                                p.env.remove(name);
                                continue;
                            }
                            if !NAME.is_match(name) {
                                return Err(format!("\"{name}\" cannot be the name of a variable. Use letters, digits and _."));
                            }
                            let value = value.as_str().filter(|s| len16(s) <= 32_768 && !s.contains('\0')).ok_or("Invalid settings.")?;
                            p.env.insert(name.clone(), self.secrets.encrypt(value)?);
                        }
                    }
                    _ => return Err("Invalid settings.".into()),
                }
            }
            Ok(())
        })
    }

    /// The variables of an agent, readable. Asks the keyring, so only for a real start.
    pub fn env(&self, agent: &str) -> Result<Vec<(String, String)>> {
        let open = |(name, value): (String, String)| match self.secrets.decrypt(&value) {
            Ok(v) => Ok((name, v)),
            Err(e) => Err(format!("The variable {name} from Settings > Agents could not be opened. {e}")),
        };
        self.get(agent).env.into_iter().map(open).collect()
    }
}
