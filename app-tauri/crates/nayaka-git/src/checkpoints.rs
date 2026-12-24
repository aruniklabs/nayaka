//! Checkpoints per message: the working folder is saved before each message as a hidden commit, and the files that
//! changed are written down after it. The folder can go back to before any message, and that can be undone.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::git::{self, CheckpointFile, Result, Status};

const MAX_CHECKPOINTS: usize = 200;
/// `restore` found no changed files. Editing a message goes on when this is the only problem.
pub const NOTHING_TO_RESTORE: &str = "No files need to be restored.";

/// Saved in the session file; same shape as in the Electron version.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckpointState {
    pub next: u64,
    pub list: Vec<Checkpoint>,
    pub undos: Vec<Undo>,
}

impl Default for CheckpointState {
    fn default() -> Self {
        CheckpointState { next: 1, list: vec![], undos: vec![] }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Checkpoint {
    pub id: u64,
    pub dirs: Vec<CheckpointDir>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckpointDir {
    pub dir: PathBuf,
    /// The group member that owns this copy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<String>,
    pub before: String,
    pub files: Vec<CheckpointFile>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Undo {
    pub id: u64,
    pub dirs: Vec<UndoDir>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UndoDir {
    pub dir: PathBuf,
    pub backup: String,
    pub paths: Vec<String>,
}

/// One changed file as shown in the conversation.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FileView {
    pub path: String,
    pub status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member: Option<String>,
}

fn ref_name(key: &str, name: &str, member: Option<&str>) -> String {
    format!("refs/aruniklabs/cp/{key}/{name}-{}", member.unwrap_or("main"))
}

impl CheckpointState {
    fn take_id(&mut self) -> u64 {
        self.next += 1;
        self.next - 1
    }

    /// Before a message is sent. `dirs`: the working folders that use Git.
    pub async fn begin(&mut self, key: &str, dirs: Vec<(PathBuf, Option<String>)>) -> Result<Option<Checkpoint>> {
        if dirs.is_empty() {
            return Ok(None);
        }
        let mut rec = Checkpoint { id: self.take_id(), dirs: vec![] };
        for (dir, member) in dirs {
            let name = ref_name(key, &rec.id.to_string(), member.as_deref());
            let before = git::checkpoint(&dir, &name, &format!("Nayaka: before message {}", rec.id)).await?;
            rec.dirs.push(CheckpointDir { dir, member, before, files: vec![] });
        }
        Ok(Some(rec))
    }

    /// After the message is done: writes down the changed files and returns them.
    pub async fn finish(&mut self, mut rec: Checkpoint) -> Result<Vec<FileView>> {
        let mut out = vec![];
        for d in &mut rec.dirs {
            d.files = git::checkpoint_diff(&d.dir, &d.before, &git::snapshot_tree(&d.dir).await?).await?;
            out.extend(d.files.iter().map(|f| FileView { path: f.path.clone(), status: f.status, member: d.member.clone() }));
        }
        self.list.push(rec);
        let extra = self.list.len().saturating_sub(MAX_CHECKPOINTS);
        self.list.drain(..extra);
        Ok(out)
    }

    /// Puts every file changed since message `id` back to before that message. Other files, also the user's own,
    /// are not touched. Today's state is saved first. Returns the undo number and how many files.
    pub async fn restore(&mut self, key: &str, id: u64) -> Result<(u64, usize)> {
        let target = self.list.iter().find(|c| c.id == id).cloned().ok_or("Checkpoint not found.")?;
        let mut undo = Undo { id: self.take_id(), dirs: vec![] };
        for d in &target.dirs {
            let mut paths: Vec<String> = vec![];
            for f in self.list.iter().filter(|c| c.id >= id).flat_map(|c| &c.dirs).filter(|x| x.dir == d.dir).flat_map(|x| &x.files) {
                if !paths.contains(&f.path) {
                    paths.push(f.path.clone());
                }
            }
            if paths.is_empty() {
                continue;
            }
            let name = ref_name(key, &format!("undo-{}", undo.id), d.member.as_deref());
            let backup = git::checkpoint(&d.dir, &name, &format!("Nayaka: before restoring to message {id}")).await?;
            git::restore_checkpoint(&d.dir, &d.before, &paths).await?;
            undo.dirs.push(UndoDir { dir: d.dir.clone(), backup, paths });
        }
        let files = undo.dirs.iter().map(|d| d.paths.len()).sum();
        if files == 0 {
            return Err(NOTHING_TO_RESTORE.into());
        }
        let undo_id = undo.id;
        self.undos.push(undo);
        Ok((undo_id, files))
    }

    pub async fn undo(&mut self, undo_id: u64) -> Result<()> {
        let at = self.undos.iter().position(|u| u.id == undo_id).ok_or("This restore can no longer be undone.")?;
        for d in &self.undos[at].dirs {
            git::restore_checkpoint(&d.dir, &d.backup, &d.paths).await?;
        }
        self.undos.remove(at);
        Ok(())
    }
}
