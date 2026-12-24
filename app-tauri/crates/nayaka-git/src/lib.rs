//! Git and file side of Nayaka: working copies, changes, merging, checkpoints, pull requests, workspace files and
//! project scripts. Channels, data shapes and error texts are those of the Electron version (`LazySessionApi` in `window/src/shared/types.ts`).
//!
//! The session crate registers every open session with [`NayakaGit::open`]; the channels work on that session.

pub mod checkpoints;
pub mod exec;
pub mod files;
pub mod forge;
pub mod git;
pub mod scripts;
pub mod ssh;
mod text;

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use base64::Engine;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::{Mutex as AsyncMutex, Notify, watch};

use checkpoints::{Checkpoint, CheckpointState};
use files::{io_text, list_dir, used_by, workspace_path};
use git::{DiffSource, Result, Worktree};
use scripts::{ScriptStore, Scripts, run_script, suggest_setup};

pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

const MAX_EDIT: usize = 1024 * 1024;
const MAX_IMAGE: u64 = 15 * 1024 * 1024;

/// What this crate needs to know about an open session.
#[derive(Debug, Clone, Default)]
pub struct SessionInfo {
    /// The folder the user chose.
    pub cwd: PathBuf,
    /// The folder the agent works in: the copy, or `cwd`.
    pub agent_cwd: PathBuf,
    pub agent_name: String,
    /// A terminal session (no checkpoints, no notes to the agent).
    pub terminal: bool,
    pub wt: Option<Worktree>,
    /// Group session where every member has its own copy.
    pub members: Option<Vec<MemberCopy>>,
    pub checkpoints: CheckpointState,
}

#[derive(Debug, Clone)]
pub struct MemberCopy {
    pub id: String,
    pub name: String,
    pub cwd: PathBuf,
    pub wt: Worktree,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseResult {
    /// Branches that still hold unmerged work.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kept_branch: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub kept_for_terminal: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Workspace {
    pub wt: Option<Worktree>,
    pub agent_cwd: PathBuf,
    /// The branch that will receive the changes.
    pub into: Option<String>,
}

/// One working copy. The lock keeps two Git actions on the same copy from running at once.
struct Copy {
    path: PathBuf,
    wt: AsyncMutex<Worktree>,
}

struct Member {
    id: String,
    name: String,
    cwd: PathBuf,
    copy: Arc<Copy>,
}

struct Entry {
    key: String,
    cwd: PathBuf,
    agent_cwd: PathBuf,
    agent_name: String,
    terminal: bool,
    /// The agent is working.
    busy: AtomicBool,
    /// The program of a terminal session is still running.
    alive: AtomicBool,
    copy: Option<Arc<Copy>>,
    members: Option<Vec<Member>>,
    checkpoints: AsyncMutex<CheckpointState>,
    /// Running setup scripts; the first message waits until this is 0.
    setups: watch::Sender<usize>,
    kills: Mutex<Vec<Arc<Notify>>>,
    action: Mutex<Option<(String, Arc<Notify>)>>,
}

impl Entry {
    fn copies(&self) -> impl Iterator<Item = &Arc<Copy>> {
        self.copy.iter().chain(self.members.iter().flatten().map(|m| &m.copy))
    }
    fn folder(&self, member: &Value) -> &Path {
        self.members.iter().flatten().find(|m| *member == *m.id).map_or(&self.agent_cwd, |m| &m.cwd)
    }
    fn copy_of(&self, member: &Value) -> Result<(&Arc<Copy>, &str)> {
        if let Some(all) = &self.members {
            let m = all.iter().find(|m| *member == *m.id).ok_or("Choose the agent whose copy you want to see.")?;
            return Ok((&m.copy, &m.name));
        }
        let copy = self.copy.as_ref().ok_or("This session works directly in the original folder, not in a separate copy.")?;
        Ok((copy, &self.agent_name))
    }
    fn idle(&self, message: &str) -> Result<()> {
        if self.busy.load(Ordering::SeqCst) { Err(message.into()) } else { Ok(()) }
    }
    fn track(&self) -> Arc<Notify> {
        let kill = Arc::new(Notify::new());
        lock(&self.kills).push(kill.clone());
        kill
    }
    fn untrack(&self, kill: &Arc<Notify>) {
        lock(&self.kills).retain(|k| !Arc::ptr_eq(k, kill));
    }
}

/// The folder shown in the Changes panel.
struct View {
    entry: Arc<Entry>,
    dir: PathBuf,
    base: String,
    copy: bool,
}

const WAIT: &str = "Wait for the agent to finish working first.";

#[derive(Clone)]
pub struct NayakaGit {
    data_dir: PathBuf,
    emit: Emit,
    sessions: Arc<Mutex<HashMap<String, Arc<Entry>>>>,
    scripts: Arc<Mutex<ScriptStore>>,
    /// Copies that could not be deleted because a terminal is still open in them.
    held: Arc<Mutex<Vec<Arc<Copy>>>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn copy(wt: Worktree) -> Arc<Copy> {
    Arc::new(Copy { path: wt.path.clone(), wt: AsyncMutex::new(wt) })
}

fn valid_dir<'a>(cwd: &'a Value, message: &str) -> Result<&'a Path> {
    cwd.as_str().map(Path::new).filter(|p| p.is_absolute() && p.is_dir()).ok_or(message.into())
}

fn to_json(v: impl Serialize) -> Result<Value> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

fn tail(text: &str) -> String {
    let lines: Vec<&str> = text.trim_end().lines().collect();
    lines[lines.len().saturating_sub(12)..].join("\n")
}

fn extension(path: &Path) -> String {
    path.extension().unwrap_or_default().to_string_lossy().to_ascii_lowercase()
}

/// Size of an existing file.
fn size_of(path: &Path) -> Result<u64> {
    fs::metadata(path).map(|m| m.len()).map_err(|_| "This file no longer exists.".into())
}

impl NayakaGit {
    pub fn new(data_dir: PathBuf, emit: Emit) -> Self {
        let scripts = ScriptStore::new(data_dir.join("project-scripts.json"));
        NayakaGit { data_dir, emit, sessions: Arc::default(), scripts: Arc::new(Mutex::new(scripts)), held: Arc::default() }
    }

    // ---------- Sessions ----------

    pub fn open(&self, key: &str, s: SessionInfo) {
        let members = s.members.map(|all| all.into_iter().map(|m| Member { id: m.id, name: m.name, cwd: m.cwd, copy: copy(m.wt) }).collect());
        let entry = Entry {
            key: key.into(),
            cwd: s.cwd,
            agent_cwd: s.agent_cwd,
            agent_name: s.agent_name,
            terminal: s.terminal,
            busy: AtomicBool::new(false),
            alive: AtomicBool::new(true),
            copy: s.wt.map(copy),
            members,
            checkpoints: AsyncMutex::new(s.checkpoints),
            setups: watch::Sender::new(0),
            kills: Mutex::default(),
            action: Mutex::default(),
        };
        lock(&self.sessions).insert(key.into(), Arc::new(entry));
    }

    /// The session as it should be saved now.
    pub async fn snapshot(&self, key: &str) -> Option<SessionInfo> {
        let e = self.find(key)?;
        let mut members = vec![];
        for m in e.members.iter().flatten() {
            members.push(MemberCopy { id: m.id.clone(), name: m.name.clone(), cwd: m.cwd.clone(), wt: m.copy.wt.lock().await.clone() });
        }
        let wt = match &e.copy {
            Some(c) => Some(c.wt.lock().await.clone()),
            None => None,
        };
        Some(SessionInfo {
            cwd: e.cwd.clone(),
            agent_cwd: e.agent_cwd.clone(),
            agent_name: e.agent_name.clone(),
            terminal: e.terminal,
            wt,
            members: e.members.as_ref().map(|_| members),
            checkpoints: e.checkpoints.lock().await.clone(),
        })
    }

    pub fn set_busy(&self, key: &str, busy: bool) {
        if let Some(e) = self.find(key) {
            e.busy.store(busy, Ordering::SeqCst);
        }
    }

    /// The program of a terminal session ended; its folder is no longer in use.
    pub fn terminal_ended(&self, key: &str) {
        if let Some(e) = self.find(key) {
            e.alive.store(false, Ordering::SeqCst);
        }
    }

    /// Working folder of a session or of one group member.
    pub fn folder_of(&self, key: &str, member: Option<&str>) -> Option<PathBuf> {
        Some(self.find(key)?.folder(&json!(member)).to_path_buf())
    }

    /// Copy for a new session, when asked for. For a subfolder of the repo the agent works in the same subfolder.
    pub async fn prepare_workspace(&self, cwd: &Path, separate: bool, label: &str) -> Result<Workspace> {
        if !separate {
            return Ok(Workspace { wt: None, agent_cwd: cwd.into(), into: None });
        }
        let info = git::repo_info(cwd).await?.filter(|i| i.has_commits).ok_or("This folder does not use Git yet, so a separate copy cannot be made.")?;
        // Both sides without symlinks, otherwise the subfolder cannot be found.
        let real = |p: &Path| fs::canonicalize(p).map_err(|e| io_text(&e, p));
        let (root, here) = (real(&info.root)?, real(cwd)?);
        let sub = here.strip_prefix(&root).map_err(|e| e.to_string())?;
        let whole = sub.as_os_str().is_empty();
        if !whole && !git::is_committed_folder(&info.root, sub).await? {
            return Err(format!(
                "The folder {} is not in this project's last Git commit, so a separate copy would not contain it. Choose another folder, or turn off \"Work in a separate copy\".",
                cwd.display()
            ));
        }
        let wt = git::create_worktree(&info.root, &self.data_dir.join("worktrees"), label).await?;
        let agent_cwd = if whole { wt.path.clone() } else { wt.path.join(sub) };
        Ok(Workspace { wt: Some(wt), agent_cwd, into: info.branch })
    }

    /// Closes a session after its agent stopped. Copies without unmerged work are deleted; the others stay as a branch.
    pub async fn close_session(&self, key: &str) -> CloseResult {
        let Some(e) = lock(&self.sessions).remove(key) else { return CloseResult::default() };
        for kill in lock(&e.kills).iter() {
            kill.notify_one();
        }
        let mut kept = vec![];
        let mut res = CloseResult::default();
        for c in e.copies() {
            match self.remove_if_done(c).await {
                Ok(true) => {}
                Ok(false) => res.kept_for_terminal = true,
                Err(branch) => kept.push(branch),
            }
        }
        if e.terminal {
            self.remove_held().await;
        }
        res.kept_branch = (!kept.is_empty()).then(|| kept.join(", "));
        res
    }

    /// Deletes the finished copies of saved sessions. Returns the branches that were removed and kept.
    pub async fn clean_worktrees(&self, wts: Vec<Worktree>) -> (Vec<String>, Vec<String>) {
        let (mut removed, mut kept) = (vec![], vec![]);
        for wt in wts.into_iter().filter(|w| w.path.exists()) {
            let branch = wt.branch.clone();
            let gone = self.remove_if_done(&copy(wt)).await == Ok(true);
            if gone { removed.push(branch) } else { kept.push(branch) }
        }
        (removed, kept)
    }

    /// Ok(true): deleted. Ok(false): done, but a terminal is open in it; tried again when that closes.
    /// Err(branch): it has unmerged work, or that could not be checked.
    async fn remove_if_done(&self, c: &Arc<Copy>) -> std::result::Result<bool, String> {
        let mut wt = c.wt.lock().await;
        if !matches!(git::has_unmerged_work(&mut wt).await, Ok(false)) {
            return Err(wt.branch.clone());
        }
        if self.terminal_in(&c.path) {
            lock(&self.held).push(c.clone());
            return Ok(false);
        }
        git::remove_worktree(&wt).await.map(|()| true).map_err(|_| wt.branch.clone())
    }

    fn terminal_in(&self, dir: &Path) -> bool {
        used_by(dir, lock(&self.sessions).values().filter(|e| e.terminal && e.alive.load(Ordering::SeqCst)).map(|e| e.cwd.as_path()))
    }

    async fn remove_held(&self) {
        let all = std::mem::take(&mut *lock(&self.held));
        for c in all {
            // A resumed session can use the copy again.
            let used = lock(&self.sessions).values().any(|e| e.copies().any(|x| x.path == c.path));
            if used {
                lock(&self.held).push(c);
            } else {
                // A copy that cannot be deleted stays; safer than losing changes.
                let _ = self.remove_if_done(&c).await;
            }
        }
    }

    /// Deletes the hidden commits of a session that is deleted for good.
    pub async fn drop_checkpoints(&self, key: &str, state: &CheckpointState, cwd: &Path) -> Result<()> {
        // Copies share refs with their repo, so one folder that still exists is enough.
        let mut dirs = state.list.iter().flat_map(|c| &c.dirs).map(|d| d.dir.as_path()).chain([cwd]);
        match dirs.find(|d| d.exists()) {
            Some(dir) => git::drop_checkpoints(dir, &format!("refs/aruniklabs/cp/{key}/")).await,
            None => Ok(()),
        }
    }

    // ---------- Around a message ----------

    /// Saves the folders before a message. A failure does not hold up the message.
    pub async fn begin_checkpoint(&self, key: &str) -> Option<Checkpoint> {
        let e = self.find(key).filter(|e| !e.terminal)?;
        let mut dirs: Vec<(PathBuf, Option<String>)> = e.members.iter().flatten().map(|m| (m.cwd.clone(), Some(m.id.clone()))).collect();
        if dirs.is_empty() {
            dirs.push((e.agent_cwd.clone(), None));
        }
        let mut usable = vec![];
        for d in dirs {
            if matches!(git::repo_info(&d.0).await, Ok(Some(i)) if i.has_commits) {
                usable.push(d);
            }
        }
        let begun = e.checkpoints.lock().await.begin(key, usable).await;
        begun.unwrap_or_else(|error| {
            self.log(key, "checkpoint_failed", json!({ "error": error }));
            None
        })
    }

    /// After the message: shows the changed files in the conversation.
    pub async fn finish_checkpoint(&self, key: &str, rec: Checkpoint) {
        let Some(e) = self.find(key) else { return };
        let id = rec.id;
        let done = e.checkpoints.lock().await.finish(rec).await;
        match done {
            Ok(files) if files.is_empty() => {}
            Ok(files) => self.send(key, json!({ "kind": "checkpoint", "id": id, "files": files })),
            Err(error) => self.log(key, "checkpoint_failed", json!({ "error": error })),
        }
    }

    /// Runs the project's setup script in a new copy.
    pub fn start_setup(&self, key: &str, dir: &Path) {
        let Some(e) = self.find(key) else { return };
        let Some(command) = lock(&self.scripts).get(&e.cwd).setup else { return };
        self.step(key, "info", format!("Preparing copy: {command}"));
        self.log(key, "setup_start", json!({ "command": command, "dir": dir }));
        let (me, dir, kill) = (self.clone(), dir.to_path_buf(), e.track());
        e.setups.send_modify(|n| *n += 1);
        tokio::spawn(async move {
            let r = run_script(&command, &dir, Duration::from_secs(15 * 60), kill.clone(), |t| me.output(&e.key, t)).await;
            e.untrack(&kill);
            me.log(&e.key, "setup_end", json!({ "code": r.code, "timedOut": r.timed_out }));
            match r.code {
                Some(0) => me.step(&e.key, "ok", "Copy setup finished.".into()),
                code => {
                    let why = if r.timed_out { " (timed out)".into() } else { code.map(|c| format!(" (code {c})")).unwrap_or_default() };
                    me.problem(&e.key, format!("Copy setup failed{why}. The agent can still be used. End of output:\n{}", tail(&r.output)));
                }
            }
            e.setups.send_modify(|n| *n -= 1);
        });
    }

    /// Waits until the setup scripts of this session are done.
    pub async fn wait_setup(&self, key: &str) {
        if let Some(e) = self.find(key) {
            let _ = e.setups.subscribe().wait_for(|n| *n == 0).await;
        }
    }

    // ---------- Channels ----------

    /// Handles one `mao:` channel. None when the channel belongs to another crate.
    pub async fn call(&self, channel: &str, args: &[Value]) -> Option<Result<Value>> {
        let a = |i: usize| args.get(i).unwrap_or(&Value::Null);
        Some(match channel {
            "mao:repoStatus" => self.repo_status(a(0)).await,
            "mao:initRepo" => self.init_repo(a(0)).await,
            "mao:getChanges" => self.get_changes(a(0), a(1), a(2)).await,
            "mao:getFileDiff" => self.get_file_diff(a(0), a(1), a(2), a(3)).await,
            "mao:listCommits" => self.list_commits(a(0), a(1)).await,
            "mao:listDir" => self.list_dir(a(0), a(1), a(2)),
            "mao:readWorkspaceFile" => self.read_file(a(0), a(1), a(2), a(3)).await,
            "mao:writeWorkspaceFile" => self.write_file(a(0), a(1), a(2), a(3), a(4)).await,
            "mao:readWorkspaceMedia" => self.read_media(a(0), a(1), a(2)).await,
            "mao:previewWorkspacePdf" => self.preview_pdf(a(0), a(1), a(2)).await,
            "mao:gitCommit" => self.commit(a(0), a(1), a(2)).await,
            "mao:gitPush" => self.push(a(0), a(1)).await,
            "mao:createPullRequest" => self.pull_request(a(0), a(1), a(2), a(3)).await,
            "mao:githubOverview" => self.github_overview(a(0)).await,
            "mao:mergeChanges" => self.merge(a(0), a(1)).await,
            "mao:discardChanges" => self.discard(a(0), a(1)).await,
            "mao:restoreCheckpoint" => self.restore(a(0), a(1)).await,
            "mao:undoRestore" => self.undo_restore(a(0), a(1)).await,
            "mao:getProjectScripts" => self.get_scripts(a(0)),
            "mao:setProjectScripts" => self.set_scripts(a(0), a(1)),
            "mao:runAction" => self.run_action(a(0), a(1)),
            "mao:stopAction" => self.stop_action(a(0)),
            _ => return None,
        })
    }

    async fn repo_status(&self, cwd: &Value) -> Result<Value> {
        git::repo_status(valid_dir(cwd, "Invalid working folder.")?).await
    }

    async fn init_repo(&self, cwd: &Value) -> Result<Value> {
        let dir = valid_dir(cwd, "Invalid working folder.")?;
        // Only for a folder without Git or without a commit; an existing repo is not touched.
        if !git::repo_info(dir).await?.is_some_and(|i| i.has_commits) {
            git::init_repo(dir).await?;
        }
        git::repo_status(dir).await
    }

    async fn get_changes(&self, key: &Value, member: &Value, source: &Value) -> Result<Value> {
        let v = self.view(key, member).await?;
        to_json(git::changes_of(&v.dir, &v.source(source).await?, &v.base).await?)
    }

    async fn get_file_diff(&self, key: &Value, path: &Value, member: &Value, source: &Value) -> Result<Value> {
        let path = path.as_str().ok_or("Invalid path.")?;
        let v = self.view(key, member).await?;
        let source = v.source(source).await?;
        if !git::changes_of(&v.dir, &source, &v.base).await?.iter().any(|f| f.path == path) {
            return Err("File is not in the change list.".into());
        }
        to_json(git::file_diff(&v.dir, &source, &v.base, path).await?)
    }

    async fn list_commits(&self, key: &Value, member: &Value) -> Result<Value> {
        let v = self.view(key, member).await?;
        to_json(git::commits(&v.dir, v.copy.then_some(v.base.as_str())).await?)
    }

    fn list_dir(&self, key: &Value, rel: &Value, member: &Value) -> Result<Value> {
        to_json(list_dir(self.entry(key)?.folder(member), rel.as_str().ok_or("Invalid path.")?)?)
    }

    async fn read_file(&self, key: &Value, rel: &Value, member: &Value, in_folder: &Value) -> Result<Value> {
        let (_, abs) = self.file(key, rel, member, in_folder).await?;
        if size_of(&abs)? > MAX_EDIT as u64 {
            return Err("File is over 1 MB, open it in a regular editor.".into());
        }
        let bytes = fs::read(&abs).map_err(|e| io_text(&e, &abs))?;
        if bytes.contains(&0) {
            return Err("Binary files cannot be opened here.".into());
        }
        Ok(String::from_utf8_lossy(&bytes).into())
    }

    async fn write_file(&self, key: &Value, rel: &Value, content: &Value, member: &Value, in_folder: &Value) -> Result<Value> {
        let content = content.as_str().filter(|c| text::len16(c) <= MAX_EDIT).ok_or("Invalid file contents or over 1 MB.")?;
        let (e, abs) = self.file(key, rel, member, in_folder).await?;
        e.idle("Wait for the agent to finish before changing files.")?;
        fs::write(&abs, content).map_err(|err| io_text(&err, &abs))?;
        self.log(&e.key, "file_edit", json!({ "path": rel }));
        self.note(&e, format!("The user changed file {} manually. Read it again before changing that file.", rel.as_str().unwrap_or_default()));
        Ok(Value::Null)
    }

    /// Image for the preview panel. SVG is left out on purpose (it can contain scripts).
    async fn read_media(&self, key: &Value, rel: &Value, member: &Value) -> Result<Value> {
        let (_, abs) = self.file(key, rel, member, &Value::Null).await?;
        let mime = match extension(&abs).as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            "ico" => "image/x-icon",
            _ => return Err("This file type cannot be previewed.".into()),
        };
        if size_of(&abs)? > MAX_IMAGE {
            return Err("Image is over 15 MB.".into());
        }
        let bytes = fs::read(&abs).map_err(|e| io_text(&e, &abs))?;
        Ok(json!({ "mime": mime, "base64": base64::engine::general_purpose::STANDARD.encode(bytes) }))
    }

    async fn preview_pdf(&self, key: &Value, rel: &Value, member: &Value) -> Result<Value> {
        let (_, abs) = self.file(key, rel, member, &Value::Null).await?;
        if extension(&abs) != "pdf" {
            return Err("Not a PDF file.".into());
        }
        size_of(&abs)?;
        (self.emit)("nayaka:open-pdf", json!({ "path": abs, "title": abs.file_name().unwrap_or_default().to_string_lossy() }));
        Ok(Value::Null)
    }

    async fn commit(&self, key: &Value, message: &Value, member: &Value) -> Result<Value> {
        let message = message.as_str().filter(|m| !m.trim().is_empty()).ok_or("Enter a commit message first.")?;
        let e = self.entry(key)?;
        let (copy, _) = e.copy_of(member)?;
        e.idle(WAIT)?;
        let wt = copy.wt.lock().await;
        let done = git::commit_all(&wt, message.trim()).await?;
        self.log(&e.key, "commit", json!({ "branch": wt.branch, "message": message, "committed": done }));
        Ok(done.into())
    }

    async fn push(&self, key: &Value, member: &Value) -> Result<Value> {
        let e = self.entry(key)?;
        let (copy, _) = e.copy_of(member)?;
        e.idle(WAIT)?;
        let wt = copy.wt.lock().await;
        let told = git::push_branch(&wt).await?;
        self.log(&e.key, "push", json!({ "branch": wt.branch }));
        Ok(told.into())
    }

    async fn pull_request(&self, key: &Value, title: &Value, body: &Value, member: &Value) -> Result<Value> {
        let title = title.as_str().map(str::trim).filter(|t| !t.is_empty()).ok_or("Enter the pull request title first.")?;
        let e = self.entry(key)?;
        let (copy, _) = e.copy_of(member)?;
        e.idle(WAIT)?;
        let wt = copy.wt.lock().await;
        let base = git::repo_info(&wt.root).await?.and_then(|i| i.branch).unwrap_or("main".into());
        git::push_branch(&wt).await?;
        let url = forge::create_pull_request(&wt.path, &wt.branch, &base, title, body.as_str().unwrap_or_default()).await?;
        self.log(&e.key, "pull_request", json!({ "branch": wt.branch, "base": base, "url": url }));
        Ok(url.into())
    }

    async fn github_overview(&self, key: &Value) -> Result<Value> {
        let e = self.entry(key)?;
        if e.terminal {
            return Err("Session not found.".into());
        }
        to_json(forge::github_overview(&e.agent_cwd).await?)
    }

    async fn merge(&self, key: &Value, member: &Value) -> Result<Value> {
        let e = self.entry(key)?;
        let (copy, who) = e.copy_of(member)?;
        e.idle("Wait for the agent to finish before merging.")?;
        let mut wt = copy.wt.lock().await;
        let r = git::merge_worktree(&mut wt, &format!("Result {who} from Nayaka")).await?;
        self.log(&e.key, "merge", json!({ "ok": r.ok, "into": r.into, "branch": wt.branch, "message": r.message, "conflicts": r.conflicts }));
        to_json(r)
    }

    async fn discard(&self, key: &Value, member: &Value) -> Result<Value> {
        let e = self.entry(key)?;
        let (copy, _) = e.copy_of(member)?;
        e.idle("Wait for the agent to finish before discarding changes.")?;
        let mut wt = copy.wt.lock().await;
        git::reset_worktree(&mut wt).await?;
        self.log(&e.key, "discard", json!({ "branch": wt.branch }));
        Ok(Value::Null)
    }

    async fn restore(&self, key: &Value, id: &Value) -> Result<Value> {
        let e = self.entry(key)?;
        e.idle(WAIT)?;
        let id = id.as_u64().ok_or("Invalid checkpoint.")?;
        let (undo_id, files) = e.checkpoints.lock().await.restore(&e.key, id).await?;
        self.log(&e.key, "checkpoint_restore", json!({ "id": id, "files": files }));
        self.note(&e, format!("The user restored {files} files in the working folder to their state before message #{id} in this session. File changes from that message and later were reverted, even if they are still in the conversation. Check the files now before continuing."));
        self.send(&e.key, json!({ "kind": "checkpoint_restored", "id": id, "undoId": undo_id, "files": files }));
        Ok(Value::Null)
    }

    async fn undo_restore(&self, key: &Value, undo: &Value) -> Result<Value> {
        let e = self.entry(key)?;
        e.idle(WAIT)?;
        let undo = undo.as_u64().ok_or("Invalid data.")?;
        e.checkpoints.lock().await.undo(undo).await?;
        self.log(&e.key, "checkpoint_undo", json!({ "undo": undo }));
        self.note(&e, "The user undid the file restore: files are back to how they were before it. Check the files now before continuing.".into());
        self.send(&e.key, json!({ "kind": "checkpoint_undone", "undoId": undo }));
        Ok(Value::Null)
    }

    fn get_scripts(&self, cwd: &Value) -> Result<Value> {
        let dir = valid_dir(cwd, "Invalid folder.")?;
        with_suggestion(lock(&self.scripts).get(dir), dir)
    }

    fn set_scripts(&self, cwd: &Value, value: &Value) -> Result<Value> {
        let dir = valid_dir(cwd, "Invalid folder.")?;
        with_suggestion(lock(&self.scripts).set(dir, value)?, dir)
    }

    fn run_action(&self, key: &Value, name: &Value) -> Result<Value> {
        let e = self.entry(key)?;
        let (action, kill) = {
            let mut running = lock(&e.action);
            if let Some((name, _)) = &*running {
                return Err(format!("Action \"{name}\" is still running."));
            }
            let found = lock(&self.scripts).get(&e.cwd).actions.into_iter().find(|a| *name == *a.name);
            let action = found.ok_or("Action not found. Check the project script.")?;
            let kill = e.track();
            *running = Some((action.name.clone(), kill.clone()));
            (action, kill)
        };
        self.step(&e.key, "info", format!("Running action {}: {}", action.name, action.command));
        self.log(&e.key, "action_start", json!({ "name": action.name, "command": action.command }));
        self.send(&e.key, json!({ "kind": "action", "name": action.name }));
        let me = self.clone();
        tokio::spawn(async move {
            let r = run_script(&action.command, &e.agent_cwd, Duration::from_secs(60 * 60), kill.clone(), |t| me.output(&e.key, t)).await;
            e.untrack(&kill);
            *lock(&e.action) = None;
            me.send(&e.key, json!({ "kind": "action", "name": null }));
            me.log(&e.key, "action_end", json!({ "name": action.name, "code": r.code }));
            let how = match r.code {
                Some(0) => return me.step(&e.key, "ok", format!("Action {} finished.", action.name)),
                Some(c) => format!("failed (code {c})"),
                None => "stopped".into(),
            };
            me.problem(&e.key, format!("Action {} {how}. End of output:\n{}", action.name, tail(&r.output)));
        });
        Ok(Value::Null)
    }

    fn stop_action(&self, key: &Value) -> Result<Value> {
        if let Some((_, kill)) = &*lock(&self.entry(key)?.action) {
            kill.notify_one();
        }
        Ok(Value::Null)
    }

    // ---------- Shared parts ----------

    fn find(&self, key: &str) -> Option<Arc<Entry>> {
        lock(&self.sessions).get(key).cloned()
    }

    fn entry(&self, key: &Value) -> Result<Arc<Entry>> {
        key.as_str().and_then(|k| self.find(k)).ok_or("Session not found.".into())
    }

    /// The copy (with its starting point), or a normal Git folder (compared with HEAD).
    async fn view(&self, key: &Value, member: &Value) -> Result<View> {
        let entry = self.entry(key)?;
        if entry.members.is_some() || entry.copy.is_some() {
            let copy = entry.copy_of(member)?.0.clone();
            let mut wt = copy.wt.lock().await;
            git::sync_base(&mut wt).await?;
            return Ok(View { entry, dir: wt.path.clone(), base: wt.base.clone(), copy: true });
        }
        let info = git::repo_info(&entry.agent_cwd).await?.filter(|i| i.has_commits).ok_or("This session's folder does not use Git.")?;
        Ok(View { entry, dir: info.root, base: "HEAD".into(), copy: false })
    }

    /// A file of the session. The file explorer uses paths from the working folder, the Changes panel from the Git root.
    async fn file(&self, key: &Value, rel: &Value, member: &Value, in_folder: &Value) -> Result<(Arc<Entry>, PathBuf)> {
        let (entry, dir) = if *in_folder == true {
            let e = self.entry(key)?;
            let dir = e.folder(member).to_path_buf();
            (e, dir)
        } else {
            let v = self.view(key, member).await?;
            (v.entry, v.dir)
        };
        Ok((entry, workspace_path(&dir, rel.as_str().ok_or("Invalid path.")?)?))
    }

    fn send(&self, key: &str, event: Value) {
        (self.emit)("mao:event", json!({ "sessionKey": key, "event": event }));
    }
    fn output(&self, key: &str, text: &str) {
        self.send(key, json!({ "kind": "log", "text": text }));
    }
    fn step(&self, key: &str, tone: &str, text: String) {
        self.send(key, json!({ "kind": "step", "text": text, "tone": tone }));
    }
    fn problem(&self, key: &str, text: String) {
        self.send(key, json!({ "kind": "notice", "level": "error", "text": text }));
    }
    /// A line for the session's action log, written by the data crate.
    fn log(&self, key: &str, kind: &str, data: Value) {
        (self.emit)("nayaka:log", json!({ "sessionKey": key, "type": kind, "data": data }));
    }
    /// Something the agent must know with the next message, delivered by the agents crate.
    fn note(&self, e: &Entry, text: String) {
        if !e.terminal {
            (self.emit)("nayaka:note", json!({ "sessionKey": e.key, "text": text }));
        }
    }
}

fn with_suggestion(scripts: Scripts, dir: &Path) -> Result<Value> {
    let mut v = to_json(scripts)?;
    if let Some(s) = suggest_setup(dir) {
        v["suggested"] = s.into();
    }
    Ok(v)
}

impl View {
    /// A checkpoint runs until the next checkpoint of the same folder, or until now.
    async fn source(&self, raw: &Value) -> Result<DiffSource> {
        match raw["kind"].as_str() {
            _ if raw.is_null() => Ok(DiffSource::All),
            Some("all") => Ok(DiffSource::All),
            Some("uncommitted") => Ok(DiffSource::Uncommitted),
            Some("commit") if raw["sha"].is_string() => Ok(DiffSource::Commit(raw["sha"].as_str().unwrap_or_default().into())),
            Some("checkpoint") => {
                let state = self.entry.checkpoints.lock().await;
                // Git gives the real folder, a checkpoint has the one the user chose, which can be a link.
                let real = |p: &Path| fs::canonicalize(p).unwrap_or_else(|_| p.into());
                let dir = real(&self.dir);
                let same = |own: PathBuf| own.starts_with(&dir) || dir.starts_with(&own);
                let here = |c: &Checkpoint| c.dirs.iter().find(|d| same(real(&d.dir))).map(|d| d.before.clone());
                let at = state.list.iter().position(|c| raw["id"] == c.id).ok_or("Checkpoint not found.")?;
                let from = here(&state.list[at]).ok_or("Checkpoint not found.")?;
                Ok(DiffSource::Checkpoint { from, to: state.list[at + 1..].iter().find_map(here) })
            }
            _ => Err("Unknown diff source.".into()),
        }
    }
}
