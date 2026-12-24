//! Several accounts for one agent. Every account has a config folder of its own, given to the agent through its
//! official environment variable. The default account is the normal folder on this computer.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::util::{Result, cut16, io_text, list, make_dir, read_json, remove, text, trim, with_suffix};

pub const ACCOUNT_AGENTS: [&str; 3] = ["claude", "codex", "antigravity"];

#[derive(Debug, Clone, PartialEq)]
pub struct Account {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Default)]
struct State {
    accounts: BTreeMap<&'static str, Vec<Account>>,
    active: BTreeMap<&'static str, String>,
}

pub struct AccountStore {
    file: PathBuf,
    root: PathBuf,
    home: PathBuf,
    state: State,
}

pub fn agent_of(a: &str) -> Option<&'static str> {
    ACCOUNT_AGENTS.into_iter().find(|x| *x == a)
}

fn good_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
}

impl AccountStore {
    pub fn new(data_dir: &Path, home: PathBuf) -> Self {
        let file = data_dir.join("accounts.json");
        let raw = read_json(&file).unwrap_or_default();
        let mut state = State::default();
        for a in ACCOUNT_AGENTS {
            let one = |x: &Value| Some(Account { id: text(x, "id").filter(|i| good_id(i))?.into(), name: text(x, "name")?.into() });
            let all: Vec<Account> = list(&raw["accounts"], a).iter().filter_map(one).collect();
            if let Some(id) = text(&raw["active"], a).filter(|id| all.iter().any(|x| x.id == *id)) {
                state.active.insert(a, id.into());
            }
            state.accounts.insert(a, all);
        }
        AccountStore { file, root: data_dir.join("accounts"), home, state }
    }

    pub fn accounts(&self, agent: &str) -> &[Account] {
        self.state.accounts.get(agent).map_or(&[], Vec::as_slice)
    }

    fn has(&self, agent: &str, id: &str) -> bool {
        self.accounts(agent).iter().any(|a| a.id == id)
    }

    pub fn list(&self, agent: &str) -> Value {
        let view = |a: &Account| {
            let mut v = json!({ "id": a.id, "name": a.name });
            if agent == "antigravity" {
                v["credentialFilePresent"] = self.has_antigravity_file(Some(&a.id)).into();
            }
            v
        };
        self.accounts(agent).iter().map(view).collect()
    }

    /// Only whether the login file is there. Whether it still works is up to agy.
    pub fn has_antigravity_file(&self, id: Option<&str>) -> bool {
        let home = match id {
            Some(id) => self.dir("antigravity", id).unwrap_or_default(),
            None => self.home.clone(),
        };
        let file = home.join(".gemini/antigravity-cli/antigravity-oauth-token-unified-session");
        fs::symlink_metadata(file).is_ok_and(|m| m.is_file())
    }

    pub fn active(&self, agent: &str) -> Option<&str> {
        self.state.active.get(agent).map(String::as_str)
    }

    pub fn dir(&self, agent: &str, id: &str) -> Result<PathBuf> {
        if good_id(id) { Ok(self.root.join(agent).join(id)) } else { Err("Invalid account.".into()) }
    }

    pub fn add(&mut self, agent: &'static str, name: &str) -> Result<Account> {
        let name = cut16(trim(name), 40);
        if name.is_empty() {
            return Err("Enter an account name.".into());
        }
        let all = self.accounts(agent);
        if all.iter().any(|a| a.name.to_lowercase() == name.to_lowercase()) {
            return Err("That account name is already in use.".into());
        }
        if all.len() >= 8 {
            return Err("At most 8 accounts per agent.".into());
        }
        let acc = Account { id: Uuid::new_v4().to_string(), name: name.into() };
        private_dir(&self.dir(agent, &acc.id)?)?;
        let mut next = self.state.clone();
        next.accounts.entry(agent).or_default().push(acc.clone());
        self.commit(next)?;
        Ok(acc)
    }

    /// Deletes an account with its folder, so also its login.
    pub fn remove(&mut self, agent: &'static str, id: &str) -> Result<()> {
        if !self.has(agent, id) {
            return Ok(());
        }
        let mut next = self.state.clone();
        next.accounts.entry(agent).or_default().retain(|a| a.id != id);
        if self.active(agent) == Some(id) {
            next.active.remove(agent);
        }
        remove(&self.dir(agent, id)?)?;
        self.commit(next)
    }

    /// None is the default account.
    pub fn set_active(&mut self, agent: &'static str, id: Option<&str>) -> Result<()> {
        let mut next = self.state.clone();
        match id {
            None => drop(next.active.remove(agent)),
            Some(id) if self.has(agent, id) => drop(next.active.insert(agent, id.into())),
            Some(_) => return Err("Account not found.".into()),
        }
        self.commit(next)
    }

    /// Environment for the active account. Empty for the default account.
    pub fn env_active(&self, agent: &str) -> Result<Vec<(String, String)>> {
        self.active(agent).map_or(Ok(vec![]), |id| self.env_for(agent, id))
    }

    pub fn env_for(&self, agent: &str, id: &str) -> Result<Vec<(String, String)>> {
        let Some(agent) = agent_of(agent) else { return Ok(vec![]) };
        let dir = self.dir(agent, id)?.to_string_lossy().into_owned();
        Ok(match agent {
            "claude" => vec![("CLAUDE_CONFIG_DIR".into(), dir)],
            "codex" => vec![("CODEX_HOME".into(), dir)],
            _ if !self.has(agent, id) => return Err("Account not found.".into()),
            _ => {
                let mut env = vec![("HOME".into(), dir), ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".into(), "1".into())];
                // That HOME has no Git identity: commits by agy keep the one of the user.
                let git = self.home.join(".gitconfig");
                if git.exists() {
                    env.push(("GIT_CONFIG_GLOBAL".into(), git.to_string_lossy().into_owned()));
                }
                env
            }
        })
    }

    fn commit(&mut self, next: State) -> Result<()> {
        let all = |a: &str| next.accounts.get(a).into_iter().flatten().map(|x| json!({ "id": x.id, "name": x.name })).collect::<Value>();
        let accounts: Map<String, Value> = ACCOUNT_AGENTS.iter().map(|a| (a.to_string(), all(a))).collect();
        write_private(&self.file, &json!({ "accounts": accounts, "active": next.active }))?;
        self.state = next;
        Ok(())
    }
}

/// A folder only the user can open.
pub fn private_dir(dir: &Path) -> Result<()> {
    make_dir(dir)?;
    #[cfg(unix)]
    fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).map_err(|e| io_text(&e, dir))?;
    Ok(())
}

/// Writes a JSON file only the user can read.
pub fn write_private(file: &Path, v: &Value) -> Result<()> {
    use std::io::Write;
    make_dir(file.parent().unwrap_or(file))?;
    let tmp = with_suffix(file, &format!(".{}.tmp", Uuid::new_v4()));
    let mut open = fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
    let json = serde_json::to_vec_pretty(v).map_err(|e| e.to_string())?;
    let done = open.open(&tmp).and_then(|mut f| f.write_all(&json)).and_then(|()| fs::rename(&tmp, file));
    let _ = fs::remove_file(&tmp);
    done.map_err(|e| io_text(&e, file))
}
