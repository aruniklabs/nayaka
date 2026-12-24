//! File access inside a session's working folder.

use std::cmp::Ordering;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

const OUTSIDE: &str = "File must be inside the working folder.";
const MAX_ENTRIES: usize = 2000;

/// Error text with the ENOENT code that the Changes panel recognizes as a missing folder.
pub fn io_text(e: &io::Error, path: &Path) -> String {
    match e.kind() {
        io::ErrorKind::NotFound => format!("ENOENT: no such file or directory, '{}'", path.display()),
        _ => format!("{e}, '{}'", path.display()),
    }
}

/// Joins and removes `.` and `..` without touching the disk (like path.resolve in Node).
pub fn resolve(base: &Path, rel: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for c in base.join(rel).components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out
}

/// A path in the session's working folder. It may not leave that folder, also not through a symlink.
pub fn workspace_path(root: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() || Path::new(rel).is_absolute() {
        return Err("Invalid path.".into());
    }
    let base = resolve(root, "");
    let abs = resolve(&base, rel);
    if abs == base || !abs.starts_with(&base) {
        return Err(OUTSIDE.into());
    }
    // For a file that does not exist yet, the nearest existing folder is checked.
    let mut probe = abs.as_path();
    while probe != base && fs::symlink_metadata(probe).is_err() {
        probe = probe.parent().ok_or(OUTSIDE)?;
    }
    // A broken symlink fails here, so a write cannot follow it out of the folder.
    let real = |p: &Path| fs::canonicalize(p).map_err(|e| io_text(&e, p));
    if !real(probe)?.starts_with(real(&base)?) {
        return Err(OUTSIDE.into());
    }
    Ok(abs)
}

/// Whether one of the folders is `dir` or sits below it.
pub fn used_by<'a>(dir: &Path, mut cwds: impl Iterator<Item = &'a Path>) -> bool {
    let dir = resolve(dir, "");
    cwds.any(|c| resolve(c, "").starts_with(&dir))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DirEntry {
    pub name: String,
    /// Relative to the working folder, always with "/".
    pub path: String,
    pub dir: bool,
}

/// Sorts names like the English order in the Electron version: punctuation, digits, letters, ignoring case first.
/// shortcut: accented and non-Latin letters follow their code point, use icu_collator if that order matters.
fn by_name(a: &str, b: &str) -> Ordering {
    const FIRST: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789";
    let weight = |c: char| match FIRST.find(c) {
        _ if c.is_whitespace() => (0, 0),
        Some(i) => (1, i as u32),
        None => (2, c as u32),
    };
    let key = |s: &str| s.chars().flat_map(char::to_lowercase).map(weight).collect::<Vec<_>>();
    // Same letters: lowercase first.
    key(a).cmp(&key(b)).then_with(|| b.cmp(a))
}

/// Contents of one folder. An empty `rel` is the working folder itself.
pub fn list_dir(root: &Path, rel: &str) -> Result<Vec<DirEntry>, String> {
    let dir = if rel.is_empty() { resolve(root, "") } else { workspace_path(root, rel)? };
    let prefix = if rel.is_empty() { String::new() } else { format!("{rel}/") };
    let mut out = Vec::new();
    for d in fs::read_dir(&dir).map_err(|e| io_text(&e, &dir))? {
        let d = d.map_err(|e| io_text(&e, &dir))?;
        let name = d.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        let is_dir = d.file_type().is_ok_and(|t| t.is_dir() || (t.is_symlink() && fs::metadata(d.path()).is_ok_and(|m| m.is_dir())));
        out.push(DirEntry { path: format!("{prefix}{name}"), name, dir: is_dir });
    }
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| by_name(&a.name, &b.name)));
    out.truncate(MAX_ENTRIES);
    Ok(out)
}
