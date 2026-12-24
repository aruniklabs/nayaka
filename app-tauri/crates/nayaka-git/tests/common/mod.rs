#![allow(dead_code)]
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;

/// Runs Git as a test user and returns its output.
pub fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).current_dir(cwd).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

pub fn write(dir: &Path, name: &str, text: &str) {
    let p = dir.join(name);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}

pub fn read(dir: &Path, name: &str) -> Option<String> {
    fs::read_to_string(dir.join(name)).ok()
}

pub struct Repo {
    pub tmp: TempDir,
    pub root: PathBuf,
    /// Where working copies go.
    pub wts: PathBuf,
}

/// A folder that is not a repo yet.
pub fn plain(files: &[(&str, &str)]) -> Repo {
    let tmp = tempfile::tempdir().unwrap();
    let (root, wts) = (tmp.path().join("repo"), tmp.path().join("wts"));
    fs::create_dir(&root).unwrap();
    for (name, text) in files {
        write(&root, name, text);
    }
    Repo { tmp, root, wts }
}

pub fn commit_first(r: &Repo, paths: &[&str]) {
    git(&r.root, &["init", "-q", "-b", "main"]);
    // The tests compare exact contents; Git on Windows often turns LF into CRLF.
    git(&r.root, &["config", "core.autocrlf", "false"]);
    git(&r.root, &[&["add"], paths].concat());
    git(&r.root, &["commit", "-q", "-m", "first"]);
}

pub fn repo() -> Repo {
    let r = plain(&[("a.txt", "one\ntwo\n"), ("gone.txt", "x\n")]);
    commit_first(&r, &["-A"]);
    r
}
