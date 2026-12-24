//! Git work for sessions: working copies (worktrees), changes, merging and checkpoints.

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::hash::{BuildHasher, Hasher, RandomState};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::exec::{Output, exec};
use crate::files::{io_text, resolve};
use crate::text::cut16;

pub type Result<T> = std::result::Result<T, String>;

const NETWORK: Duration = Duration::from_secs(120);

/// A temporary index, so looking at changes never touches the user's own index.
struct Index(tempfile::TempDir, PathBuf);

impl Index {
    fn new(prefix: &str) -> Result<Index> {
        let dir = tempfile::Builder::new().prefix(prefix).tempdir().map_err(|e| e.to_string())?;
        let file = dir.path().join("index");
        Ok(Index(dir, file))
    }
    /// Index with every file of the working folder, also the new ones.
    async fn snapshot(dir: &Path) -> Result<Index> {
        let idx = Index::new("aruniklabs-idx-")?;
        idx.run(&["read-tree", "HEAD"], dir).await?;
        idx.run(&["add", "-A"], dir).await?;
        Ok(idx)
    }
    async fn run<S: AsRef<OsStr>>(&self, args: &[S], cwd: &Path) -> Result<String> {
        debug_assert!(self.0.path().exists());
        checked(args, spawn(args, cwd, Some(&self.1), None).await)
    }
}

async fn spawn<S: AsRef<OsStr>>(args: &[S], cwd: &Path, index: Option<&Path>, timeout: Option<Duration>) -> Output {
    let mut env = vec![("GIT_TERMINAL_PROMPT", OsStr::new("0")), ("LC_ALL", OsStr::new("C"))];
    if let Some(i) = index {
        env.push(("GIT_INDEX_FILE", i.as_os_str()));
    }
    // Working copies sit deep in the data folder; without this Git on Windows stops at 260 characters.
    let mut all: Vec<&OsStr> = if cfg!(windows) { vec![OsStr::new("-c"), OsStr::new("core.longpaths=true")] } else { vec![] };
    all.extend(args.iter().map(AsRef::as_ref));
    exec("git", &all, cwd, &env, timeout).await
}

/// Git itself could not start (not installed, or the folder is gone). Never treated as an ordinary "no".
fn started(o: Output) -> Result<Output> {
    match &o.problem {
        Some(_) if o.code == 127 => Err("Git was not found. Install Git first.".into()),
        Some(p) if p.starts_with("ENOENT") => Err(p.clone()),
        _ => Ok(o),
    }
}

fn checked<S: AsRef<OsStr>>(args: &[S], o: Output) -> Result<String> {
    let o = started(o)?;
    if o.ok() {
        return Ok(o.stdout);
    }
    let words: Vec<_> = args.iter().map(|a| a.as_ref().to_string_lossy()).collect();
    let why = match (o.stderr.trim(), o.problem) {
        ("", None) => format!("Command failed: git {}", words.join(" ")),
        ("", Some(p)) => p,
        (e, _) => e.to_string(),
    };
    Err(format!("git {} failed: {why}", words.first().map(|w| w.as_ref()).unwrap_or_default()))
}

/// Output of a command that must succeed.
async fn run<S: AsRef<OsStr>>(args: &[S], cwd: &Path) -> Result<String> {
    checked(args, spawn(args, cwd, None, None).await)
}

/// A command that may answer "no" with its exit code.
async fn ask<S: AsRef<OsStr>>(args: &[S], cwd: &Path) -> Result<Output> {
    started(spawn(args, cwd, None, None).await)
}

fn split0(s: &str) -> impl Iterator<Item = &str> {
    s.split('\0').filter(|x| !x.is_empty())
}

pub async fn git_available() -> bool {
    spawn(&["--version"], &std::env::temp_dir(), None, None).await.ok()
}

#[derive(Debug, Clone, PartialEq)]
pub struct RepoInfo {
    pub root: PathBuf,
    /// None when HEAD is not on a branch (detached).
    pub branch: Option<String>,
    pub has_commits: bool,
    /// The original folder has uncommitted changes.
    pub dirty: bool,
}

/// None for a folder that does not use Git.
pub async fn repo_info(dir: &Path) -> Result<Option<RepoInfo>> {
    let top = ask(&["rev-parse", "--show-toplevel"], dir).await?;
    if !top.ok() {
        return Ok(None);
    }
    let root = PathBuf::from(top.stdout.trim());
    let branch = ask(&["symbolic-ref", "--short", "-q", "HEAD"], &root).await?;
    let head = ask(&["rev-parse", "--verify", "-q", "HEAD"], &root).await?;
    let status = run(&["status", "--porcelain"], &root).await?;
    Ok(Some(RepoInfo { branch: branch.ok().then(|| branch.stdout.trim().to_string()), has_commits: head.ok(), dirty: !status.trim().is_empty(), root }))
}

/// Answer of the `repoStatus` and `initRepo` channels.
pub async fn repo_status(dir: &Path) -> Result<Value> {
    if !git_available().await {
        return Ok(json!({ "gitAvailable": false, "isRepo": false }));
    }
    Ok(match repo_info(dir).await? {
        None => json!({ "gitAvailable": true, "isRepo": false }),
        Some(i) => json!({ "gitAvailable": true, "isRepo": true, "root": i.root, "branch": i.branch, "hasCommits": i.has_commits, "dirty": i.dirty }),
    })
}

/// The user's own commit identity when it is set, otherwise Nayaka's.
async fn identity(cwd: &Path) -> Result<Vec<&'static str>> {
    let mut args = Vec::new();
    for (key, own) in [("user.name", "user.name=Nayaka"), ("user.email", "user.email=nayaka@localhost")] {
        let v = ask(&["config", key], cwd).await?;
        if !v.ok() || v.stdout.trim().is_empty() {
            args.extend(["-c", own]);
        }
    }
    Ok(args)
}

async fn run_as_user(cwd: &Path, args: &[&str]) -> Result<String> {
    let mut all = identity(cwd).await?.to_vec();
    all.extend(args);
    run(&all, cwd).await
}

/// Makes the folder a repo and saves its contents as the first commit.
pub async fn init_repo(dir: &Path) -> Result<()> {
    if repo_info(dir).await?.is_none() {
        run(&["init"], dir).await?;
    }
    let root = repo_info(dir).await?.ok_or("git init failed")?.root;
    run(&["add", "-A"], &root).await?;
    run_as_user(&root, &["commit", "--allow-empty", "-m", "Initial snapshot (Nayaka)"]).await?;
    Ok(())
}

// ---------- Working copies ----------

/// Same fields as in the session files of the Electron version.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Worktree {
    pub root: PathBuf,
    pub path: PathBuf,
    pub branch: String,
    /// Commit that changes are compared with: the starting point, or the last merged point.
    pub base: String,
}

#[cfg(unix)]
fn link_dir(src: &Path, dest: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(src, dest)
}
/// A junction needs no administrator rights.
#[cfg(windows)]
fn link_dir(src: &Path, dest: &Path) -> std::io::Result<()> {
    junction::create(src, dest)
}

/// Removes the link itself, never what it points to.
fn unlink(path: &Path) -> std::io::Result<()> {
    if cfg!(windows) && fs::symlink_metadata(path)?.file_type().is_symlink() { fs::remove_dir(path) } else { fs::remove_file(path) }
}

/// Brings along ignored files that the project needs to run: `.env*` is copied, `node_modules` is linked
/// (SHARED: `npm install` in the copy also changes the original).
async fn share_ignored(root: &Path, wt: &Path) -> Result<()> {
    let listed = run(&["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], root).await?;
    for entry in split0(&listed) {
        let rel = entry.strip_suffix('/').unwrap_or(entry);
        let name = rel.rsplit('/').next().unwrap_or(rel);
        let link = name == "node_modules";
        if !link && (!name.starts_with(".env") || entry.ends_with('/')) {
            continue;
        }
        let (src, dest) = (root.join(rel), wt.join(rel));
        // Only into folders that exist in the copy.
        if !dest.parent().is_some_and(Path::exists) || dest.exists() || !fs::metadata(&src).is_ok_and(|m| m.is_dir() == link) {
            continue;
        }
        let made = if link { link_dir(&src, &dest) } else { fs::copy(&src, &dest).map(|_| ()) };
        // The copy still works without this file, but a file that Git would commit may not stay.
        if made.is_ok() && !keep_out_of_git(wt, rel).await.unwrap_or(false) {
            unlink(&dest).map_err(|e| io_text(&e, &dest))?;
        }
    }
    Ok(())
}

/// The rule `node_modules/` does not cover a link, and an uncommitted .gitignore is not in the copy.
/// Such a path is written once to info/exclude, so it can never be committed.
async fn keep_out_of_git(wt: &Path, rel: &str) -> Result<bool> {
    let check = ["check-ignore", "-q", "--", rel];
    if ask(&check, wt).await?.ok() {
        return Ok(true);
    }
    let common = run(&["rev-parse", "--git-common-dir"], wt).await?;
    let info = resolve(wt, common.trim()).join("info");
    let exclude = info.join("exclude");
    let mut line = String::from("/");
    for c in rel.chars() {
        if "*?[\\".contains(c) {
            line.push('\\');
        }
        line.push(c);
    }
    let old = fs::read(&exclude).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    if !old.lines().any(|l| l == line) {
        let start = if old.is_empty() || old.ends_with('\n') { "" } else { "\n" };
        fs::create_dir_all(&info)
            .and_then(|()| fs::OpenOptions::new().create(true).append(true).open(&exclude))
            .and_then(|mut f| f.write_all(format!("{start}{line}\n").as_bytes()))
            .map_err(|e| io_text(&e, &exclude))?;
    }
    Ok(ask(&check, wt).await?.ok())
}

/// Removes node_modules links (not their contents). If that fails the copy may not be deleted.
fn unlink_node_modules(dir: &Path) -> std::io::Result<()> {
    let entries = match fs::read_dir(dir) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        r => r?,
    };
    for d in entries {
        let d = d?;
        let (kind, name) = (d.file_type()?, d.file_name());
        if name == "node_modules" && kind.is_symlink() {
            unlink(&d.path())?;
        } else if kind.is_dir() && name != "node_modules" && name != ".git" {
            unlink_node_modules(&d.path())?;
        }
    }
    Ok(())
}

/// New working copy on a new branch, starting at the repo's current HEAD.
pub async fn create_worktree(root: &Path, parent: &Path, label: &str) -> Result<Worktree> {
    // RandomState is seeded by the system; the name only has to be unique.
    let id = format!("{:06x}", RandomState::new().build_hasher().finish() & 0xff_ffff);
    let safe: String = label.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect::<String>().to_ascii_lowercase();
    let safe = if safe.is_empty() { "agent" } else { &safe };
    let repo: String = root.file_name().unwrap_or_default().to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() || "_.-".contains(c) { c } else { '_' }).collect();
    let branch = format!("nayaka/{safe}-{id}");
    let path = parent.join(format!("{repo}-{safe}-{id}"));
    fs::create_dir_all(parent).map_err(|e| io_text(&e, parent))?;
    let base = head(root).await?;
    add_worktree(root, &["-b", &branch], &path, &base).await?;
    Ok(Worktree { root: root.into(), path, branch, base })
}

async fn add_worktree(root: &Path, new_branch: &[&str], path: &Path, at: &str) -> Result<()> {
    let mut args: Vec<&OsStr> = vec![OsStr::new("worktree"), OsStr::new("add")];
    args.extend(new_branch.iter().map(OsStr::new));
    args.extend([path.as_os_str(), OsStr::new(at)]);
    run(&args, root).await?;
    let _ = share_ignored(root, path).await;
    Ok(())
}

async fn head(dir: &Path) -> Result<String> {
    Ok(run(&["rev-parse", "HEAD"], dir).await?.trim().to_string())
}

/// Makes a copy again whose folder is gone, in the same place. A branch that still exists is used again;
/// a deleted one (it had nothing unmerged) starts at the repo's HEAD.
pub async fn restore_worktree(wt: &mut Worktree) -> Result<()> {
    if wt.path.exists() {
        return Ok(());
    }
    run(&["worktree", "prune"], &wt.root).await?;
    if ask(&["rev-parse", "--verify", "--quiet", &format!("refs/heads/{}", wt.branch)], &wt.root).await?.ok() {
        return add_worktree(&wt.root, &[], &wt.path, &wt.branch).await;
    }
    let base = head(&wt.root).await?;
    add_worktree(&wt.root, &["-b", &wt.branch], &wt.path, &base).await?;
    wt.base = base;
    Ok(())
}

/// Deletes the copy and its branch. Unmerged changes are lost.
pub async fn remove_worktree(wt: &Worktree) -> Result<()> {
    // Before Git deletes the folder: on Windows a junction could be followed into the real node_modules.
    unlink_node_modules(&wt.path).map_err(|e| io_text(&e, &wt.path))?;
    let args = [OsStr::new("worktree"), OsStr::new("remove"), OsStr::new("--force"), wt.path.as_os_str()];
    ask(&args, &wt.root).await?;
    match fs::remove_dir_all(&wt.path) {
        Err(e) if e.kind() != ErrorKind::NotFound => return Err(io_text(&e, &wt.path)),
        _ => {}
    }
    ask(&["worktree", "prune"], &wt.root).await?;
    ask(&["branch", "-D", &wt.branch], &wt.root).await?;
    Ok(())
}

/// New commits on the branch, or files that are not committed yet?
pub async fn has_unmerged_work(wt: &mut Worktree) -> Result<bool> {
    sync_base(wt).await?;
    Ok(head(&wt.path).await? != wt.base || !changes_of(&wt.path, &DiffSource::All, &wt.base).await?.is_empty())
}

/// Moves `base` forward when the work reached the original folder outside the app (the user's own git merge),
/// or when the copy pulled that branch. Squash and cherry-pick make new commits, so they are not recognized.
pub async fn sync_base(wt: &mut Worktree) -> Result<()> {
    let target = ask(&["rev-parse", "HEAD"], &wt.root).await?;
    if !target.ok() {
        return Ok(());
    }
    let shared = ask(&["merge-base", "HEAD", target.stdout.trim()], &wt.path).await?;
    let point = shared.stdout.trim();
    if !shared.ok() || point.is_empty() || point == wt.base {
        return Ok(());
    }
    // Only forward: the old point must be an ancestor of the new one.
    if ask(&["merge-base", "--is-ancestor", &wt.base, point], &wt.path).await?.ok() {
        wt.base = point.to_string();
    }
    Ok(())
}

// ---------- Changes ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Added,
    Modified,
    Deleted,
}

impl Status {
    fn from_code(code: &str) -> Status {
        match code.as_bytes().first() {
            Some(b'A') => Status::Added,
            Some(b'D') => Status::Deleted,
            _ => Status::Modified,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ChangedFile {
    pub path: String,
    /// None for a binary file.
    pub added: Option<u64>,
    pub removed: Option<u64>,
    pub status: Status,
}

/// What the Changes panel compares.
#[derive(Debug, Clone, PartialEq)]
pub enum DiffSource {
    /// Everything since the copy's starting point.
    All,
    Uncommitted,
    /// Since one checkpoint, until another one or now.
    Checkpoint { from: String, to: Option<String> },
    Commit(String),
}

const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_PATCH: usize = 400 * 1024;

/// Runs `git diff` for the source. Without a right side, the folder as it is now is compared.
struct Diff {
    left: String,
    right: Option<String>,
    index: Option<Index>,
}

impl Diff {
    async fn open(dir: &Path, source: &DiffSource, base: &str) -> Result<Diff> {
        let (left, right) = match source {
            DiffSource::All => (base.to_string(), None),
            DiffSource::Uncommitted => ("HEAD".to_string(), None),
            DiffSource::Checkpoint { from, to } => (from.clone(), to.clone()),
            DiffSource::Commit(sha) => {
                if !(7..=64).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err("Invalid commit.".into());
                }
                let parent = ask(&["rev-parse", "--verify", "-q", &format!("{sha}^")], dir).await?;
                (if parent.ok() { parent.stdout.trim().to_string() } else { EMPTY_TREE.to_string() }, Some(sha.clone()))
            }
        };
        let index = if right.is_none() { Some(Index::snapshot(dir).await?) } else { None };
        Ok(Diff { left, right, index })
    }

    async fn run(&self, dir: &Path, options: &[&str], path: Option<&str>) -> Result<String> {
        let mut args = vec!["diff"];
        if self.index.is_some() {
            args.push("--cached");
        }
        args.extend(options);
        args.push(&self.left);
        args.extend(self.right.as_deref());
        if let Some(p) = path {
            args.extend(["--", p]);
        }
        match &self.index {
            Some(i) => i.run(&args, dir).await,
            None => run(&args, dir).await,
        }
    }

    async fn statuses(&self, dir: &Path) -> Result<Vec<(String, Status)>> {
        let names = self.run(dir, &["--name-status", "-z", "--no-renames"], None).await?;
        let parts: Vec<&str> = split0(&names).collect();
        Ok(parts.as_chunks().0.iter().map(|[code, path]| (path.to_string(), Status::from_code(code))).collect())
    }
}

/// Changed files, including new files that are not committed yet.
pub async fn changes_of(dir: &Path, source: &DiffSource, base: &str) -> Result<Vec<ChangedFile>> {
    let diff = Diff::open(dir, source, base).await?;
    let numstat = diff.run(dir, &["--numstat", "-z", "--no-renames"], None).await?;
    let status: HashMap<String, Status> = diff.statuses(dir).await?.into_iter().collect();
    Ok(split0(&numstat)
        .filter_map(|entry| {
            let mut p = entry.splitn(3, '\t');
            let (added, removed, path) = (p.next()?, p.next()?, p.next()?);
            Some(ChangedFile { path: path.into(), added: added.parse().ok(), removed: removed.parse().ok(), status: status.get(path).copied().unwrap_or(Status::Modified) })
        })
        .collect())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Patch {
    pub patch: String,
    pub truncated: bool,
}

/// Unified diff of one file, cut off when it is very large.
pub async fn file_diff(dir: &Path, source: &DiffSource, base: &str, path: &str) -> Result<Patch> {
    let out = Diff::open(dir, source, base).await?.run(dir, &["--no-renames", "--no-color"], Some(path)).await?;
    let (patch, truncated) = cut16(&out, MAX_PATCH);
    Ok(Patch { patch: patch.into(), truncated })
}

/// Summary and contents of what changed in the folder since a commit or tree.
pub async fn diff_text(dir: &Path, since: &str, limit: usize) -> Result<(String, bool)> {
    let diff = Diff::open(dir, &DiffSource::All, since).await?;
    let stat = diff.run(dir, &["--stat", "--no-color"], None).await?;
    let patch = diff.run(dir, &["--no-renames", "--no-color"], None).await?;
    let full = format!("{}\n\n{patch}", stat.trim());
    let (text, truncated) = cut16(full.trim(), limit);
    Ok((text.into(), truncated))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Commit {
    pub sha: String,
    pub subject: String,
    /// Commit time in milliseconds.
    pub at: u64,
}

/// The last 50 commits, or only those since `base`.
pub async fn commits(dir: &Path, base: Option<&str>) -> Result<Vec<Commit>> {
    let range = base.map_or("HEAD".to_string(), |b| format!("{b}..HEAD"));
    let r = ask(&["log", "--format=%H%x09%ct%x09%s", "-n", "50", &range], dir).await?;
    if !r.ok() {
        return Ok(vec![]);
    }
    Ok(r.stdout
        .split('\n')
        .filter_map(|l| {
            let mut p = l.splitn(3, '\t');
            Some(Commit { sha: p.next()?.into(), at: p.next()?.parse::<u64>().ok()? * 1000, subject: p.next()?.into() })
        })
        .collect())
}

// ---------- Commit, push, merge ----------

/// Saves all changes as a commit on the copy's branch. False when there is nothing to save.
pub async fn commit_all(wt: &Worktree, message: &str) -> Result<bool> {
    run(&["add", "-A"], &wt.path).await?;
    if ask(&["diff", "--cached", "--quiet"], &wt.path).await?.ok() {
        return Ok(false);
    }
    run_as_user(&wt.path, &["commit", "-m", message]).await?;
    Ok(true)
}

/// Sends the copy's branch to the remote "origin" and makes it the upstream.
pub async fn push_branch(wt: &Worktree) -> Result<String> {
    if !ask(&["remote", "get-url", "origin"], &wt.path).await?.ok() {
        return Err("This repo does not have an \"origin\" remote yet (e.g. GitHub). Add one first with git remote add origin <url>.".into());
    }
    let args = ["push", "-u", "origin", &format!("HEAD:refs/heads/{}", wt.branch)];
    let o = spawn(&args, &wt.path, None, Some(NETWORK)).await;
    let told = o.stderr.trim().to_string();
    let out = checked(&args, o)?;
    Ok(if told.is_empty() { out.trim().into() } else { told })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MergeResult {
    pub ok: bool,
    pub message: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<String>,
    /// Branch of the original folder that receives the changes.
    #[serde(skip)]
    pub into: Option<String>,
}

/// Merges the copy into the branch that is active in the original folder.
/// On a conflict the merge is cancelled and the original folder is as it was before.
pub async fn merge_worktree(wt: &mut Worktree, message: &str) -> Result<MergeResult> {
    let into = repo_info(&wt.root).await?.and_then(|i| i.branch);
    let no = |message: String, conflicts: Vec<String>| Ok(MergeResult { ok: false, message, conflicts, into: into.clone() });
    let Some(branch) = &into else {
        return no("The original folder is not on a branch (detached HEAD). Switch to a branch first, then try again.".into(), vec![]);
    };
    commit_all(wt, message).await?;
    sync_base(wt).await?;
    let tip = head(&wt.path).await?;
    if tip == wt.base {
        return no("No changes to merge yet.".into(), vec![]);
    }

    let title = format!("{message} ({})", wt.branch);
    let mut args = identity(&wt.root).await?;
    args.extend(["merge", "--no-ff", "-m", &title, &wt.branch]);
    let merge = ask(&args, &wt.root).await?;
    if merge.ok() {
        wt.base = tip;
        return Ok(MergeResult { ok: true, message: format!("Changes merged into branch {branch}."), conflicts: vec![], into: into.clone() });
    }

    let unmerged = ask(&["diff", "--name-only", "--diff-filter=U"], &wt.root).await?;
    let conflicts: Vec<String> = unmerged.stdout.lines().map(str::trim).filter(|l| !l.is_empty()).map(String::from).collect();
    if ask(&["rev-parse", "-q", "--verify", "MERGE_HEAD"], &wt.root).await?.ok() {
        ask(&["merge", "--abort"], &wt.root).await?;
    }
    if !conflicts.is_empty() {
        return no("Changes conflict with the original folder's contents, so the merge was cancelled. The original folder is unchanged.".into(), conflicts);
    }
    let detail = [&merge.stderr, &merge.stdout].into_iter().find(|s| !s.is_empty()).map_or("", |s| s.trim());
    if detail.to_lowercase().contains("would be overwritten") {
        return no("The original folder has uncommitted changes in the same files. Commit or discard those changes first, then merge again. The original folder is unchanged.".into(), vec![]);
    }
    no(format!("Merge cancelled. The original folder is unchanged. Git message: {detail}"), vec![])
}

/// Throws away everything in the copy that is not merged (back to `base`).
pub async fn reset_worktree(wt: &mut Worktree) -> Result<()> {
    sync_base(wt).await?;
    run(&["reset", "--hard", &wt.base], &wt.path).await?;
    run(&["clean", "-fd"], &wt.path).await?;
    Ok(())
}

/// Downloads the last commit of a repo. Used to import plugins and skills from a URL.
pub async fn clone_shallow(url: &str, dest: &Path, branch: Option<&str>) -> Result<()> {
    let mut args: Vec<&OsStr> = ["clone", "--depth", "1", "--single-branch"].map(OsStr::new).into();
    if let Some(b) = branch {
        args.extend([OsStr::new("--branch"), OsStr::new(b)]);
    }
    args.extend([OsStr::new("--"), OsStr::new(url), dest.as_os_str()]);
    checked(&args, spawn(&args, &std::env::temp_dir(), None, Some(NETWORK)).await).map(|_| ())
}

// ---------- Checkpoints ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckpointFile {
    pub path: String,
    pub status: Status,
}

/// Saves the folder as it is now (also uncommitted files) as a Git tree, without changing the index or a branch.
pub async fn snapshot_tree(dir: &Path) -> Result<String> {
    Ok(Index::snapshot(dir).await?.run(&["write-tree"], dir).await?.trim().to_string())
}

/// Saves the folder as a hidden commit at `name` (refs/aruniklabs/cp/...). The user's branch, index and history stay as they are.
pub async fn checkpoint(dir: &Path, name: &str, message: &str) -> Result<String> {
    let tree = snapshot_tree(dir).await?;
    let commit = run_as_user(dir, &["commit-tree", &tree, "-m", message]).await?.trim().to_string();
    run(&["update-ref", name, &commit], dir).await?;
    Ok(commit)
}

/// Files that differ between two checkpoints, relative to the repo root.
pub async fn checkpoint_diff(dir: &Path, from: &str, to: &str) -> Result<Vec<CheckpointFile>> {
    let diff = Diff { left: from.into(), right: Some(to.into()), index: None };
    Ok(diff.statuses(dir).await?.into_iter().map(|(path, status)| CheckpointFile { path, status }).collect())
}

/// Puts `paths` (relative to the repo root) back as they were in checkpoint `target`. Files that were not in it are deleted.
pub async fn restore_checkpoint(dir: &Path, target: &str, paths: &[String]) -> Result<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let root = PathBuf::from(run(&["rev-parse", "--show-toplevel"], dir).await?.trim());
    let idx = Index::new("aruniklabs-cp-")?;
    idx.run(&["read-tree", target], &root).await?;
    let listed = idx.run(&["ls-files", "-z"], &root).await?;
    let known: HashSet<&str> = split0(&listed).collect();
    let (keep, gone): (Vec<&str>, Vec<&str>) = paths.iter().map(String::as_str).partition(|p| known.contains(p));
    for p in gone {
        // Never delete outside the repo, also not through a folder that became a symlink.
        let abs = resolve(&root, p);
        let real = |p: &Path| fs::canonicalize(p).ok();
        let safe = abs != root && abs.starts_with(&root) && abs.parent().and_then(real).zip(real(&root)).is_some_and(|(folder, root)| folder.starts_with(root));
        if safe && let Err(e) = fs::remove_file(&abs) && e.kind() != ErrorKind::NotFound {
            return Err(io_text(&e, &abs));
        }
    }
    for some in keep.chunks(200) {
        let mut args = vec!["checkout-index", "-f", "--"];
        args.extend(some);
        idx.run(&args, &root).await?;
    }
    Ok(())
}

/// Deletes the checkpoint refs below `prefix`, for example when a session is deleted.
pub async fn drop_checkpoints(dir: &Path, prefix: &str) -> Result<()> {
    let r = ask(&["for-each-ref", "--format=%(refname)", prefix], dir).await?;
    for name in r.stdout.lines().map(str::trim).filter(|l| !l.is_empty()) {
        ask(&["update-ref", "-d", name], dir).await?;
    }
    Ok(())
}

/// A copy starts at HEAD, so it only contains folders that are in that commit.
pub async fn is_committed_folder(root: &Path, sub: &Path) -> Result<bool> {
    let rel: Vec<_> = sub.components().map(|c| c.as_os_str().to_string_lossy()).collect();
    let o = ask(&["cat-file", "-t", &format!("HEAD:{}", rel.join("/"))], root).await?;
    Ok(o.ok() && o.stdout.trim() == "tree")
}
