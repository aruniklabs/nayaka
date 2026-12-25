//! Data side of Nayaka: saved sessions, MCP servers and skills, accounts, attachments, settings and the import of old
//! sessions. Channels, data shapes, error texts and files are those of the Electron version (`LazySessionApi` in `window/src/shared/types.ts`).

pub mod accounts;
pub mod attachments;
pub mod foreign;
pub mod importer;
pub mod inventory;
pub mod memory;
pub mod migrate;
pub mod registry;
pub mod secrets;
pub mod sessions;
pub mod settings;
pub mod util;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use nayaka_git::NayakaGit;
use nayaka_git::git::Worktree;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use accounts::{ACCOUNT_AGENTS, AccountStore, agent_of};
use importer::ScanResult;
use registry::{AGENT_IDS, Env, McpInput, Registry};
use secrets::SecretBox;
use sessions::{SessionStore, resume_blocker};
use settings::Settings;
use util::{Result, cut16, js_string, list, lock, now_ms, read_json, text, trim, write_atomic};

pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// What this crate asks the rest of the app.
pub trait Host: Send + Sync {
    /// The session is open now, so its saved copy is not the latest.
    fn is_open(&self, _key: &str) -> bool {
        false
    }
    /// Why an agent cannot start ("Codex is not installed on this computer."), or None.
    fn agent_problem(&self, _agent_id: &str) -> Option<String> {
        None
    }
}

struct Alone;
impl Host for Alone {}

/// An import that waits for the user's choice. The temporary folder is deleted with it.
struct Pending {
    id: String,
    scan: ScanResult,
    source: String,
    temp: Option<Temp>,
}

struct Temp(PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        importer::remove_temp(&self.0);
    }
}

struct Inner {
    data_dir: PathBuf,
    emit: Emit,
    home: PathBuf,
    env: Env,
    secrets: Arc<dyn SecretBox>,
    host: Arc<dyn Host>,
    store: SessionStore,
    registry: Mutex<Option<Registry>>,
    accounts: Mutex<AccountStore>,
    pending: Mutex<Option<Pending>>,
    project: Mutex<Option<PathBuf>>,
    last_snapshot: Mutex<Option<Vec<Value>>>,
    /// Sessions whose last save failed; the user is warned once.
    save_failed: Mutex<HashSet<String>>,
}

pub struct NayakaData {
    inner: Arc<Inner>,
}

impl NayakaData {
    pub fn new(data_dir: PathBuf, emit: Emit) -> Self {
        let home = std::env::home_dir().unwrap_or_default();
        let env = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
        Self::with(data_dir, emit, home, env, secrets::system(), Arc::new(Alone))
    }

    pub fn with(data_dir: PathBuf, emit: Emit, home: PathBuf, env: Env, secrets: Arc<dyn SecretBox>, host: Arc<dyn Host>) -> Self {
        NayakaData {
            inner: Arc::new(Inner {
                store: SessionStore::new(data_dir.join("sessions")),
                accounts: Mutex::new(AccountStore::new(&data_dir, home.clone())),
                data_dir,
                emit,
                home,
                env,
                secrets,
                host,
                registry: Mutex::default(),
                pending: Mutex::default(),
                project: Mutex::default(),
                last_snapshot: Mutex::default(),
                save_failed: Mutex::default(),
            }),
        }
    }

    pub fn store(&self) -> &SessionStore {
        &self.inner.store
    }

    pub fn accounts(&self) -> &Mutex<AccountStore> {
        &self.inner.accounts
    }

    pub fn secrets(&self) -> Arc<dyn SecretBox> {
        self.inner.secrets.clone()
    }

    pub fn registry<T>(&self, f: impl FnOnce(&mut Registry) -> Result<T>) -> Result<T> {
        self.inner.registry(f)
    }

    /// The folder in the New session window; its extensions are listed too.
    pub fn set_project(&self, dir: Option<PathBuf>) {
        *lock(&self.inner.project) = dir;
    }

    /// Saves an open session. The first failure shows a warning in that session, until a save works again.
    /// The warning is not part of the conversation: that is what could not be saved.
    pub fn save_session(&self, session: &Value) -> Result<()> {
        let key = text(session, "key").unwrap_or_default();
        let res = self.inner.store.save(session);
        if let Some(event) = save_warning(&mut lock(&self.inner.save_failed), key, res.as_ref().err().map(String::as_str)) {
            self.inner.event(key, event);
        }
        res
    }

    /// Secrets that were saved but cannot be opened on this computer, as texts for the user. Asks the keyring, so
    /// call it outside async code.
    pub fn secret_problems(&self) -> Result<Vec<String>> {
        let mut out = self.inner.registry(|r| Ok(r.secret_problems()))?;
        let voice = read_json(&self.inner.data_dir.join("voice.json")).unwrap_or_default();
        if let Some(Err(e)) = text(&voice, "key").filter(|k| !k.is_empty()).map(|k| self.inner.secrets.decrypt(k)) {
            out.push(format!("Voice API key: {e}"));
        }
        Ok(out)
    }

    /// Deletes a saved session with its finished working copies and hidden commits. Copies with unmerged work stay.
    pub async fn forget_session(&self, git: &NayakaGit, key: &str) -> Result<()> {
        if self.inner.host.is_open(key) {
            return Ok(());
        }
        let saved = self.inner.store.get(key);
        self.inner.store.remove(key)?;
        if let Some(s) = saved {
            git.clean_worktrees(worktrees(&s)).await;
            if let Some(state) = s.get("checkpoints").and_then(|c| serde_json::from_value(c.clone()).ok()) {
                // The session is gone already; leftover hidden commits do no harm.
                let _ = git.drop_checkpoints(key, &state, Path::new(text(&s, "cwd").unwrap_or_default())).await;
            }
        }
        Ok(())
    }

    /// Deletes the working copies of sessions that are archived or were not used for the number of days in the settings.
    pub async fn cleanup_worktrees(&self, git: &NayakaGit) -> Result<Value> {
        let days = Settings::read(&self.inner.data_dir).cleanup_days;
        let max = days.as_f64().unwrap_or(0.0);
        let (mut removed, mut kept) = (vec![], vec![]);
        for s in self.inner.store.list_metadata() {
            let key = text(&s, "key").unwrap_or_default();
            let old = max > 0.0 && now_ms() as f64 - s["updatedAt"].as_f64().unwrap_or(0.0) > max * 86_400_000.0;
            if self.inner.host.is_open(key) || s["cleaned"] == true || (s["archived"] != true && !old) || worktrees(&s).is_empty() {
                continue;
            }
            let (gone, stay) = git.clean_worktrees(worktrees(&s)).await;
            // Read again: the cleaning took time.
            if stay.is_empty()
                && !gone.is_empty()
                && let Some(mut saved) = self.inner.store.get(key)
            {
                saved["cleaned"] = true.into();
                self.inner.store.save(&saved)?;
            }
            removed.extend(gone);
            kept.extend(stay);
        }
        Ok(json!({ "removed": removed, "kept": kept, "days": days }))
    }

    /// Handles one channel. None: this crate does not have it, or the session is open and its owner must answer.
    /// `addSkill` and `importPick` get the chosen path from the app: `[path]` and `[kind, path]`.
    pub async fn call(&self, channel: &str, args: &[Value]) -> Option<Result<Value>> {
        if channel == "importUrl" {
            return Some(self.import_url(args.first().unwrap_or(&Value::Null)).await);
        }
        // Disk and keyring can take a while; they must not hold up the other channels.
        let (inner, channel, args) = (self.inner.clone(), channel.to_owned(), args.to_vec());
        tokio::task::spawn_blocking(move || inner.call(&channel, &args)).await.unwrap_or_else(|e| Some(Err(e.to_string())))
    }

    async fn import_url(&self, url: &Value) -> Result<Value> {
        let url = url.as_str().ok_or("Invalid address.")?;
        let src = importer::parse_git_url(url)?;
        let temp = Temp(importer::new_temp_dir(None)?);
        let clone = temp.0.join("repo");
        nayaka_git::git::clone_shallow(&src.url, &clone, src.branch.as_deref())
            .await
            .map_err(|e| format!("The repo could not be downloaded. Make sure the address is correct and the repo is public. ({e})"))?;
        let dir = importer::git_subdir(&clone, src.subdir.as_deref())?;
        let last = |s: &str| s.rsplit('/').next().unwrap_or_default().to_owned();
        let title = src.subdir.as_deref().map(last).filter(|t| !t.is_empty()).unwrap_or_else(|| last(src.url.trim_end_matches(".git")));
        let (inner, source) = (self.inner.clone(), trim(url).to_owned());
        tokio::task::spawn_blocking(move || inner.scan(&dir, &source, Some(temp), Some(&title))).await.map_err(|e| e.to_string())?
    }
}

/// A warning for the window after a save: only for the first failure, until a save works again.
/// The text stays Indonesian because the window translates it (`i18n-en.ts`).
fn save_warning(failed: &mut HashSet<String>, key: &str, error: Option<&str>) -> Option<Value> {
    let Some(error) = error else {
        failed.remove(key);
        return None;
    };
    failed.insert(key.into()).then(|| {
        json!({
            "kind": "notice", "level": "error",
            "text": format!("The conversation could not be saved, so new messages may be lost when the app closes. Check disk space and the data folder's permissions. Details: {error}"),
        })
    })
}

fn worktrees(s: &Value) -> Vec<Worktree> {
    let all = s.get("wt").into_iter().chain(list(s, "memberWts").iter().map(|m| &m["wt"]));
    all.filter_map(|w| serde_json::from_value(w.clone()).ok()).collect()
}

fn toggles(v: &Value) -> Result<Map<String, Value>> {
    if !v.is_object() && !v.is_array() {
        return Err("Invalid agent selection.".into());
    }
    Ok(AGENT_IDS.iter().filter_map(|a| Some((a.to_string(), v.get(a).filter(|x| x.is_boolean())?.clone()))).collect())
}

fn text_pairs(v: Option<&Value>) -> Result<Vec<(String, String)>> {
    match v {
        None => Ok(vec![]),
        Some(Value::Object(o)) => Ok(o.iter().map(|(k, v)| (k.clone(), js_string(v))).collect()),
        Some(_) => Err("Invalid data.".into()),
    }
}

fn mcp_input(i: &Value) -> Result<McpInput> {
    if !i.is_object() && !i.is_array() {
        return Err("Invalid MCP server data.".into());
    }
    let own = |k: &str| text(i, k).map(str::to_owned);
    Ok(McpInput {
        name: i.get("name").filter(|n| !n.is_null()).map(js_string).unwrap_or_default(),
        transport: own("transport").filter(|t| t == "http" || t == "sse").unwrap_or("stdio".into()),
        command: own("command"),
        args: list(i, "args").iter().map(js_string).collect(),
        env: text_pairs(i.get("env"))?,
        url: own("url"),
        headers: text_pairs(i.get("headers"))?,
        agents: i.get("agents").map_or(Ok(Map::new()), toggles)?,
    })
}

impl Inner {
    fn event(&self, key: &str, event: Value) {
        (self.emit)("mao:event", json!({ "sessionKey": key, "event": event }));
    }

    fn registry<T>(&self, f: impl FnOnce(&mut Registry) -> Result<T>) -> Result<T> {
        let mut slot = lock(&self.registry);
        if slot.is_none() {
            *slot = Some(Registry::new(self.data_dir.clone(), self.home.clone(), self.env.clone(), self.secrets.clone())?);
        }
        slot.as_mut().map_or_else(|| Err("Registry is not available.".into()), f)
    }

    /// Changes the registry and returns what the window shows.
    fn changed(&self, f: impl FnOnce(&mut Registry) -> Result<()>) -> Result<Value> {
        self.registry(|r| f(r).map(|()| r.view()))
    }

    fn call(&self, channel: &str, args: &[Value]) -> Option<Result<Value>> {
        let a = args.first().unwrap_or(&Value::Null);
        let b = args.get(1).unwrap_or(&Value::Null);
        let word = |v: &Value, error: &str| v.as_str().map(str::to_owned).ok_or(error.to_owned());
        let done = |r: Result<()>| r.map(|()| Value::Null);
        Some(match channel {
            // ---------- MCP servers and skills ----------
            "getRegistry" => self.registry(|r| Ok(r.view())),
            "addMcp" => mcp_input(a).and_then(|i| self.changed(|r| r.add_mcp(i).map(drop))),
            "importMcpJson" => word(a, "Invalid JSON text.").and_then(|t| {
                self.registry(|r| {
                    let added = r.import_json(&t)?;
                    Ok(json!({ "added": added, "registry": r.view() }))
                })
            }),
            "setMcpAgents" => word(a, "Invalid ID.").and_then(|id| toggles(b).and_then(|t| self.changed(|r| r.set_mcp_agents(&id, &t)))),
            "removeMcp" => word(a, "Invalid ID.").and_then(|id| self.changed(|r| r.remove_mcp(&id))),
            "addSkill" => match a.as_str() {
                None => Ok(Value::Null),
                Some(dir) => self.changed(|r| r.add_skill(Path::new(dir)).map(drop)),
            },
            "setSkillAgents" => word(a, "Invalid skill name.").and_then(|n| toggles(b).and_then(|t| self.changed(|r| r.set_skill_agents(&n, &t)))),
            "removeSkill" => word(a, "Invalid skill name.").and_then(|n| self.changed(|r| r.remove_skill(&n))),
            "removePlugin" => word(a, "Invalid plugin name.").and_then(|n| self.changed(|r| r.remove_plugin(&n))),
            "getExtensionInventory" => self.inventory(),
            "ackExtensionDrift" => done(self.ack_drift()),
            "importPick" => self.import_pick(a, b),
            "importApply" => self.import_apply(a, b),
            "importCancel" => {
                *lock(&self.pending) = None;
                Ok(Value::Null)
            }
            // ---------- Sessions ----------
            "listSaved" => Ok(self.list_saved()),
            "loadSavedEvents" => {
                let saved = a.as_str().and_then(|k| self.store.get(k));
                saved.map(|mut s| s["transcript"].take()).ok_or("Saved session not found.".into())
            }
            "searchSavedEvents" => Ok(a.as_str().map_or(json!([]), |q| self.store.search_keys(cut16(q, 512)).into())),
            "updateSession" => return self.update_session(a, b),
            "takeReopen" => Ok(self.take_reopen()),
            "listForeignSessions" => Ok(self.list_foreign()),
            "importForeignSession" => self.import_foreign(a, b),
            // ---------- Accounts ----------
            "listAccounts" => {
                let store = lock(&self.accounts);
                Ok(ACCOUNT_AGENTS.iter().map(|a| (a.to_string(), json!({ "accounts": store.list(a), "active": store.active(a) }))).collect::<Map<_, _>>().into())
            }
            "addAccount" | "removeAccount" | "setActiveAccount" => self.account(channel, a, b),
            // ---------- Attachments ----------
            "describeAttachments" => {
                let paths = a.as_array().ok_or("Invalid attachment.".to_owned());
                paths.and_then(|p| p.iter().filter_map(Value::as_str).filter(|p| !p.is_empty()).take(attachments::MAX_ATTACHMENTS).map(attachments::describe).collect())
            }
            "saveTextAttachment" => attachments::save_text(&self.data_dir, a.as_str()),
            "saveImageAttachment" => attachments::save_image(&self.data_dir, a.as_str()),
            // ---------- Settings ----------
            "getCleanupDays" => Ok(self.settings().cleanup_days),
            "setCleanupDays" => match util::whole(a).as_u64() {
                Some(days @ 0..=365) => self.set(|s| s.cleanup_days = days.into()).map(|_| days.into()),
                _ => Err("Enter a number of days from 0 to 365.".into()),
            },
            "getBackground" => Ok(background(&self.settings())),
            "setBackground" => self
                .set(|s| {
                    for (key, slot) in [("tray", &mut s.tray), ("notify", &mut s.notify), ("restore", &mut s.restore), ("notifyOthers", &mut s.notify_others)] {
                        *slot = a[key].as_bool().unwrap_or(*slot);
                    }
                })
                .map(|s| background(&s)),
            "getDelegation" => Ok(self.settings().delegation.into()),
            "setDelegation" => done(self.set(|s| s.delegation = *a == true).map(drop)),
            _ => return None,
        })
    }

    fn settings(&self) -> Settings {
        Settings::read(&self.data_dir)
    }

    fn set(&self, f: impl FnOnce(&mut Settings)) -> Result<Settings> {
        util::make_dir(&self.data_dir)?;
        let mut s = self.settings();
        f(&mut s);
        s.write(&self.data_dir).map(|()| s)
    }

    // ---------- Inventory ----------

    fn scan_extensions(&self) -> Result<(Value, Vec<Value>)> {
        let paths = self.registry(|r| {
            Ok(inventory::Paths {
                claude_home: r.agent_config_dir("claude"),
                claude_settings: r.claude_settings(),
                codex_home: r.agent_config_dir("codex"),
                antigravity_home: r.agent_config_dir("antigravity"),
                opencode_home: r.agent_config_dir("opencode"),
                project: lock(&self.project).clone(),
                managed_skills: r.skill_names(),
            })
        })?;
        let (inv, configs) = inventory::discover(&paths);
        let snap = inventory::snapshot(&inv, &configs);
        Ok((inv, snap))
    }

    fn write_baseline(&self, entries: &[Value]) -> Result<()> {
        write_atomic(&self.data_dir.join("extension-snapshot.json"), json!({ "v": 2, "entries": entries }).to_string().as_bytes())
    }

    fn inventory(&self) -> Result<Value> {
        let (mut inv, snap) = self.scan_extensions()?;
        let base = read_json(&self.data_dir.join("extension-snapshot.json")).ok().filter(|b| b["v"] == 2 && b["entries"].is_array());
        inv["drift"] = match base {
            Some(b) => inventory::drift(list(&b, "entries"), &snap).into(),
            // The first scan is what later scans are compared with.
            None => {
                self.write_baseline(&snap)?;
                json!([])
            }
        };
        *lock(&self.last_snapshot) = Some(snap);
        Ok(inv)
    }

    /// The user has seen the changes: what was shown last becomes the new start.
    fn ack_drift(&self) -> Result<()> {
        let last = lock(&self.last_snapshot).clone();
        self.write_baseline(&match last {
            Some(s) => s,
            None => self.scan_extensions()?.1,
        })
    }

    // ---------- Import ----------

    fn scan(&self, dir: &Path, source: &str, temp: Option<Temp>, title: Option<&str>) -> Result<Value> {
        let scan = importer::scan_folder(dir, title)?;
        let id = Uuid::new_v4().to_string();
        let marks = self.registry(|r| Ok(r.preview(&scan)))?;
        let view = importer::preview(&id, &scan, source, marks);
        *lock(&self.pending) = Some(Pending { id, scan, source: source.into(), temp });
        Ok(view)
    }

    fn import_pick(&self, kind: &Value, path: &Value) -> Result<Value> {
        let Some(path) = path.as_str() else { return Ok(Value::Null) };
        let file = Path::new(path);
        if kind == "folder" {
            return self.scan(file, path, None, None);
        }
        let dir = importer::extract_zip(file, None)?;
        let name = file.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let cut = [".zip", ".skill", ".plugin"].iter().find(|e| name.to_lowercase().ends_with(*e)).map_or(0, |e| e.len());
        self.scan(&dir, path, Some(Temp(dir.clone())), Some(&name[..name.len() - cut]))
    }

    fn import_apply(&self, id: &Value, keys: &Value) -> Result<Value> {
        let mut slot = lock(&self.pending);
        if !slot.as_ref().is_some_and(|p| *id == *p.id) {
            return Err("The import preview has expired. Import again.".into());
        }
        let keys: Vec<String> = keys.as_array().ok_or("Invalid import selection.")?.iter().filter_map(Value::as_str).map(Into::into).collect();
        let Some(p) = slot.take() else { return Err("The import preview has expired. Import again.".into()) };
        let res = self.registry(|r| {
            let done = r.import_scan(&p.scan, &p.source, Some(&keys))?;
            Ok(json!({ "registry": r.view(), "addedSkills": done.added_skills, "addedMcp": done.added_mcp, "skipped": done.skipped }))
        });
        drop(p.temp);
        res
    }

    // ---------- Sessions ----------

    fn blocker(&self, s: &Value) -> Option<String> {
        resume_blocker(s, |id| self.host.agent_problem(id))
    }

    fn list_saved(&self) -> Value {
        let view = |s: &Value| {
            let mut v = util::pick(s, &["key", "kind", "title", "cwd", "agentId"]);
            if let Some(g) = s.get("group") {
                let mut group = util::pick(g, &["layout", "settings"]);
                let member = |m: &Value| {
                    let mut x = util::pick(m, &["id", "agentId", "name"]);
                    x.insert("state".into(), "closed".into());
                    x.extend(util::pick(m, &["worktree"]));
                    Value::Object(x)
                };
                group.insert("members".into(), list(g, "members").iter().map(member).collect());
                v.insert("group".into(), group.into());
            }
            if let Some(wt) = s.get("wt") {
                v.insert("worktree".into(), json!({ "branch": wt["branch"], "into": s["into"] }));
            }
            v.extend(util::pick(s, &["eventCount", "updatedAt", "cost"]));
            v.insert("blocked".into(), self.blocker(s).into());
            v.extend(util::pick(s, &["pinned", "archived"]).into_iter().filter(|x| x.1 == true));
            Value::Object(v)
        };
        let all = self.store.list_metadata();
        all.iter().filter(|s| !text(s, "key").is_some_and(|k| self.host.is_open(k))).map(view).collect()
    }

    /// Title, pin and archive of a saved session. An open session is updated by its owner.
    fn update_session(&self, key: &Value, meta: &Value) -> Option<Result<Value>> {
        let Some((key, meta)) = key.as_str().zip(meta.as_object()) else { return Some(Err("Invalid data.".into())) };
        if self.host.is_open(key) {
            return None;
        }
        let mut patch = Map::new();
        if let Some(t) = meta.get("title").and_then(Value::as_str) {
            let t = cut16(trim(t), 120);
            if t.is_empty() {
                return Some(Err("Title cannot be empty.".into()));
            }
            patch.insert("title".into(), t.into());
        }
        patch.extend(["pinned", "archived"].iter().filter_map(|k| Some((k.to_string(), meta.get(*k).filter(|v| v.is_boolean())?.clone()))));
        if let Some(Value::Object(mut s)) = self.store.get(key) {
            for (k, v) in &patch {
                if *v == false { drop(s.shift_remove(k)) } else { drop(s.insert(k.clone(), v.clone())) }
            }
            if let Err(e) = self.store.save(&Value::Object(s)) {
                return Some(Err(e));
            }
        }
        let mut event = Map::from_iter([("kind".to_owned(), Value::from("meta"))]);
        event.extend(patch);
        self.event(key, event.into());
        Some(Ok(Value::Null))
    }

    /// The sessions that were open when the app closed. Can be read once.
    fn take_reopen(&self) -> Value {
        let file = self.data_dir.join("reopen.json");
        let keys = read_json(&file);
        if keys.is_err() || std::fs::remove_file(&file).is_err() || !self.settings().restore {
            return json!([]);
        }
        let ready = |k: &&str| !self.host.is_open(k) && self.store.get(k).is_some_and(|s| !util::truthy(s.get("archived")) && self.blocker(&s).is_none());
        keys.unwrap_or_default().as_array().into_iter().flatten().filter_map(Value::as_str).filter(ready).take(6).collect()
    }

    fn list_foreign(&self) -> Value {
        let saved = self.store.list_metadata();
        let imported: HashMap<&str, &str> = saved.iter().filter_map(|s| Some((text(s, "importedFrom")?, text(s, "key")?))).collect();
        let mark = |mut f: Value| {
            if let Some(key) = text(&f, "file").and_then(|p| imported.get(p)) {
                f["imported"] = (*key).into();
            }
            f
        };
        foreign::list_foreign(&self.env, &self.home, foreign::LIMIT).into_iter().map(mark).collect()
    }

    fn import_foreign(&self, file: &Value, agent: &Value) -> Result<Value> {
        let name = match agent.as_str() {
            Some("claude") => "Claude Code",
            Some("codex") => "Codex",
            _ => return Err("Invalid data.".into()),
        };
        let (Some(file), Some(agent)) = (file.as_str(), agent.as_str()) else { return Err("Invalid data.".into()) };
        let parsed = foreign::read_foreign(file, agent, &self.env, &self.home)?;
        if parsed.cwd.is_empty() {
            return Err("This session's working folder is not recorded, so it cannot be imported.".into());
        }
        let key = Uuid::new_v4().to_string();
        self.store.save(&sessions::from_foreign(&key, now_ms(), agent, name, file, &parsed))?;
        Ok(key.into())
    }

    // ---------- Accounts ----------

    fn account(&self, channel: &str, agent: &Value, value: &Value) -> Result<Value> {
        let agent = agent.as_str().and_then(agent_of).ok_or("Invalid data.")?;
        let mut store = lock(&self.accounts);
        if channel == "setActiveAccount" && value.is_null() {
            return store.set_active(agent, None).map(|()| Value::Null);
        }
        let value = value.as_str().ok_or("Invalid data.")?;
        match channel {
            "addAccount" => store.add(agent, value).map(|a| json!({ "id": a.id, "name": a.name })),
            "removeAccount" => store.remove(agent, value).map(|()| Value::Null),
            _ => store.set_active(agent, Some(value)).map(|()| Value::Null),
        }
    }
}

fn background(s: &Settings) -> Value {
    json!({ "tray": s.tray, "notify": s.notify, "restore": s.restore, "notifyOthers": s.notify_others })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failing_save_warns_once_until_a_save_works() {
        let mut failed = HashSet::new();
        let first = save_warning(&mut failed, "k", Some("ENOSPC: no space left")).unwrap();
        assert!(first["level"] == "error" && first["text"].as_str().unwrap().ends_with("Details: ENOSPC: no space left"));
        assert!(save_warning(&mut failed, "k", Some("ENOSPC: no space left")).is_none());
        assert!(save_warning(&mut failed, "other", Some("x")).is_some());
        assert!(save_warning(&mut failed, "k", None).is_none());
        assert!(save_warning(&mut failed, "k", Some("EACCES")).is_some());
    }
}
