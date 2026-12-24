//! Copies the data of the Electron version to the folder of this version, once.
//!
//! The old folder is only read. A copy that was interrupted goes on the next time; files that are already in the
//! new folder are never replaced.

use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::Path;

use serde::Serialize;
use serde_json::{Value, json};

use crate::accounts::{ACCOUNT_AGENTS, AccountStore, private_dir};
use crate::secrets::SecretBox;
use crate::sessions::valid_keys;
use crate::util::{Result, copy_link, io_text, iso, make_dir, now_ms, read_json, resolve, with_suffix, write_pretty};

const MARKER: &str = "migrated.json";
const FILES: [&str; 10] = [
    "settings.json", "accounts.json", "costs.json", "router.json", "last-choices.json", "extension-snapshot.json", "project-scripts.json",
    "schedules.json", "voice.json", "reopen.json",
];
/// These hold paths into the old data folder.
const WITH_PATHS: [&str; 2] = ["registry.json", "acp-agents.json"];
const DIRS: [&str; 6] = ["sessions", "project-memory", "skills", "plugins", "pastes", "tools"];

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub copied: usize,
    /// Files that were in the new folder already.
    pub kept: usize,
    /// Conversations checked in the new folder.
    pub sessions: usize,
    /// Things the user has to do again, as a text for the window.
    pub again: Vec<String>,
}

/// None: there is nothing to copy, or it was done before.
pub fn migrate(old: &Path, new: &Path, secrets: &dyn SecretBox) -> Result<Option<Report>> {
    let (old, new) = (&resolve(old, ""), &resolve(new, ""));
    if new.join(MARKER).exists() || !old.is_dir() {
        return Ok(None);
    }
    let real_old = fs::canonicalize(old).map_err(|e| io_text(&e, old))?;
    let real_new = new.ancestors().find(|p| p.exists()).and_then(|p| Some(fs::canonicalize(p).ok()?.join(new.strip_prefix(p).ok()?)));
    let real_new = real_new.ok_or("The new data folder cannot be used.")?;
    if real_new.starts_with(&real_old) || real_old.starts_with(&real_new) {
        return Err("The old and the new data folder must be separate.".into());
    }
    private_dir(new)?;
    let sessions = valid_keys(&old.join("sessions"))?;
    let mut r = Report::default();
    for name in FILES {
        copy_file(&old.join(name), &new.join(name), &mut r)?;
    }
    for name in WITH_PATHS {
        copy_with_paths(old, new, name, secrets, &mut r)?;
    }
    for name in DIRS {
        if old.join(name).is_dir() {
            copy_dir(&old.join(name), &new.join(name), &old.join(name), &mut r)?;
        }
    }

    let found = valid_keys(&new.join("sessions"))?;
    // The old app can still be running and delete a session meanwhile: that one is not missing.
    let lost = sessions.iter().filter(|k| found.binary_search(k).is_err() && old.join("sessions").join(format!("{k}.json")).exists()).count();
    if lost > 0 {
        return Err(format!("{lost} of {} conversations did not arrive in the new folder. The old folder is unchanged. Open the app again to retry.", sessions.len()));
    }
    r.sessions = found.len();

    // A login is not copied: two apps that renew the same login sign each other out.
    let accounts = AccountStore::new(new, old.to_path_buf());
    for agent in ACCOUNT_AGENTS {
        for a in accounts.accounts(agent) {
            private_dir(&accounts.dir(agent, &a.id)?)?;
            r.again.push(format!("Sign in again to the account \"{}\" ({agent}).", a.name));
        }
    }
    // These files hold their access codes as plain text.
    for (name, what) in [("remote.json", "remote access from your phone"), ("webhooks.json", "your webhooks")] {
        if old.join(name).exists() {
            r.again.push(format!("Set up {what} again."));
        }
    }
    write_pretty(&new.join(MARKER), &json!({ "version": 1, "from": old, "at": iso(now_ms()), "sessions": r.sessions }))?;
    Ok(Some(r))
}

fn copy_dir(from: &Path, to: &Path, root: &Path, r: &mut Report) -> Result<()> {
    make_dir(to)?;
    for e in fs::read_dir(from).map_err(|e| io_text(&e, from))? {
        let e = e.map_err(|e| io_text(&e, from))?;
        let (src, dest) = (e.path(), to.join(e.file_name()));
        match e.file_type().map_err(|e| io_text(&e, &src))? {
            t if t.is_dir() => copy_dir(&src, &dest, root, r)?,
            t if t.is_symlink() => {
                if fs::symlink_metadata(&dest).is_err() {
                    copy_link(&src, &dest, root)?;
                    r.copied += 1;
                }
            }
            t if t.is_file() => copy_file(&src, &dest, r)?,
            _ => {}
        }
    }
    Ok(())
}

/// Copies next to the target, compares, then renames.
fn copy_file(from: &Path, to: &Path, r: &mut Report) -> Result<()> {
    if to.exists() {
        r.kept += usize::from(from.exists());
        return Ok(());
    }
    let tmp = with_suffix(to, ".migrating");
    // The old app replaces its files while it runs, so a copy that differs is made again.
    for _ in 0..5 {
        match fs::copy(from, &tmp) {
            Ok(_) => {}
            // Deleted meanwhile, or never there.
            Err(_) if !from.exists() => return fs::remove_file(&tmp).or(Ok(())),
            Err(e) => return Err(io_text(&e, from)),
        }
        if same(from, &tmp).unwrap_or(false) {
            fs::rename(&tmp, to).map_err(|e| io_text(&e, to))?;
            r.copied += 1;
            return Ok(());
        }
    }
    let _ = fs::remove_file(&tmp);
    Err(format!("The file keeps changing while it is copied: {}. Close the old app and try again.", from.display()))
}

fn same(a: &Path, b: &Path) -> std::io::Result<bool> {
    let (a, b) = (File::open(a)?, File::open(b)?);
    if a.metadata()?.len() != b.metadata()?.len() {
        return Ok(false);
    }
    let (mut a, mut b) = (BufReader::new(a), BufReader::new(b));
    let (mut x, mut y) = (vec![0; 65536], vec![0; 65536]);
    loop {
        let n = a.read(&mut x)?;
        if n == 0 {
            return Ok(true);
        }
        if b.read_exact(&mut y[..n]).is_err() || x[..n] != y[..n] {
            return Ok(false);
        }
    }
}

fn copy_with_paths(old: &Path, new: &Path, name: &str, secrets: &dyn SecretBox, r: &mut Report) -> Result<()> {
    let (from, to) = (old.join(name), new.join(name));
    if !from.exists() {
        return Ok(());
    }
    if to.exists() {
        r.kept += 1;
        return Ok(());
    }
    let mut v = read_json(&from).map_err(|e| format!("{name} could not be read: {e}"))?;
    let part = |base: &Path, d: &str| format!("{}{}", base.join(d).display(), std::path::MAIN_SEPARATOR);
    let moves = ["plugins", "tools"].map(|d| (part(old, d), part(new, d)));
    // shortcut: a path inside an encrypted value keeps pointing at the old folder, open and rewrite it when a plugin needs that.
    move_paths(&mut v, &moves);
    if name == "registry.json" {
        seal_plain(&mut v, secrets, r);
    }
    write_pretty(&to, &v)?;
    r.copied += 1;
    Ok(())
}

fn move_paths(v: &mut Value, moves: &[(String, String)]) {
    match v {
        Value::String(s) => moves.iter().filter(|(a, _)| s.contains(a)).cloned().collect::<Vec<_>>().iter().for_each(|(a, b)| *s = s.replace(a, b)),
        Value::Array(a) => a.iter_mut().for_each(|x| move_paths(x, moves)),
        Value::Object(o) => o.values_mut().for_each(|x| move_paths(x, moves)),
        _ => {}
    }
}

/// Very old files have secrets as plain text. They are encrypted now, or left out when that is not possible.
fn seal_plain(v: &mut Value, secrets: &dyn SecretBox, r: &mut Report) {
    for server in v.get_mut("mcpServers").and_then(Value::as_array_mut).into_iter().flatten() {
        let name = server["name"].as_str().unwrap_or_default().to_owned();
        for part in ["env", "headers"] {
            let Some(all) = server.get_mut(part).and_then(Value::as_object_mut) else { continue };
            all.retain(|key, s| {
                let Some(plain) = s.get("plain").and_then(Value::as_str) else { return true };
                match secrets.encrypt(plain) {
                    Ok(enc) if secrets.available() && !enc.is_empty() => {
                        *s = json!({ "enc": enc });
                        true
                    }
                    _ => {
                        r.again.push(format!("Enter {key} of the MCP server \"{name}\" again."));
                        false
                    }
                }
            });
        }
    }
}
