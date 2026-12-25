mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::SystemTime;

use common::{FakeBox, LOCKED, read, tree};
use nayaka_data::migrate::migrate;
use nayaka_data::registry::Registry;
use nayaka_data::sessions::SessionStore;
use serde_json::{Value, json};
use tempfile::{TempDir, tempdir};

const ACCOUNT: &str = "11111111-2222-4333-8444-555555555555";

fn session(key: &str) -> String {
    json!({ "version": 1, "key": key, "kind": "single", "title": "t", "updatedAt": 1, "cwd": "/x", "agentCwd": "/x", "transcript": [], "later": { "a": 1.5 } }).to_string()
}

fn old_data() -> TempDir {
    let base = tempdir().unwrap();
    let old = base.path().join("Nayaka");
    let at = |p: &str| p.split('/').fold(old.clone(), |all, part| all.join(part)).to_string_lossy().into_owned();
    let registry = json!({ "version": 1, "skills": [], "mcpServers": [{
        "id": "m1", "name": "kit", "transport": "stdio", "command": "node", "args": [at("plugins/kit/server.js"), at("plugins-other")],
        "env": { "NEW": { "enc": "Xgnis" }, "OLD": { "plain": "synthetic-plain" } }, "agents": { "claude": true },
    }] });
    tree(&old, &[
        ("sessions/aaaaaaaa-1.json", &session("aaaaaaaa-1")),
        ("sessions/bbbbbbbb-2.json", &session("bbbbbbbb-2")),
        ("sessions/cccccccc-3.json.tmp", &session("cccccccc-3")),
        ("sessions/broken.json", "{"),
        ("registry.json", &registry.to_string()),
        ("acp-agents.json", &json!([{ "id": "acp:q", "name": "Q", "command": at("tools/q/cli.js"), "args": [] }]).to_string()),
        ("accounts.json", &json!({ "accounts": { "claude": [{ "id": ACCOUNT, "name": "Kantor" }] }, "active": { "claude": ACCOUNT } }).to_string()),
        (&format!("accounts/claude/{ACCOUNT}/.credentials.json"), "SYNTHETIC_LOGIN"),
        ("remote.json", r#"{"token":"SYNTHETIC_TOKEN"}"#),
        ("plugins/kit/server.js", "1"),
        ("tools/q/cli.js", "2"),
        ("Cookies", "SYNTHETIC_COOKIE"),
        ("settings.json", r#"{"tray":false}"#),
    ]);
    base
}

/// Every file with its content and time.
fn state(dir: &Path) -> BTreeMap<String, (Vec<u8>, SystemTime)> {
    let mut out = BTreeMap::new();
    for e in fs::read_dir(dir).unwrap().flatten() {
        let p = e.path();
        // Asked anew: the times in a folder list of Windows can be old.
        let m = fs::metadata(&p).unwrap();
        if m.is_dir() {
            out.extend(state(&p));
        }
        out.insert(p.to_string_lossy().into_owned(), (fs::read(&p).unwrap_or_default(), m.modified().unwrap()));
    }
    out
}

#[test]
fn copies_checks_and_leaves_the_old_folder_alone() {
    let base = old_data();
    let (old, new) = (base.path().join("Nayaka"), base.path().join("id.aruniklabs.nayaka"));
    let before = state(&old);
    let r = migrate(&old, &new, &FakeBox::default()).unwrap().unwrap();
    assert_eq!(state(&old), before);
    assert_eq!(r.sessions, 2);
    assert_eq!(r.again, ["Sign in again to the account \"Kantor\" (claude).", "Set up remote access from your phone again."]);
    assert_eq!(read(new.join("sessions/aaaaaaaa-1.json")), session("aaaaaaaa-1"));
    assert_eq!(SessionStore::new(new.join("sessions")).list().len(), 3, "the session that was not renamed is recovered");

    let all: String = state(&new).values().map(|f| String::from_utf8_lossy(&f.0).into_owned()).collect();
    for secret in ["synthetic-plain", "SYNTHETIC_LOGIN", "SYNTHETIC_TOKEN", "SYNTHETIC_COOKIE"] {
        assert!(!all.contains(secret), "{secret}");
    }
    let reg = Registry::new(new.clone(), base.path().into(), Default::default(), std::sync::Arc::new(FakeBox::default())).unwrap();
    let m = reg.mcp_for("claude").remove(0).unwrap();
    assert_eq!(m.args.iter().map(Path::new).collect::<Vec<_>>(), [new.join("plugins/kit/server.js"), old.join("plugins-other")]);
    assert_eq!(m.env, [("NEW".to_owned(), "sing".to_owned()), ("OLD".to_owned(), "synthetic-plain".to_owned())]);
    let acp: Value = serde_json::from_str(&read(new.join("acp-agents.json"))).unwrap();
    assert_eq!(Path::new(acp[0]["command"].as_str().unwrap()), new.join("tools/q/cli.js"));

    // Done once: a session that is deleted later does not come back.
    fs::remove_file(new.join("sessions/aaaaaaaa-1.json")).unwrap();
    assert_eq!(migrate(&old, &new, &FakeBox::default()).unwrap(), None);
    assert!(!new.join("sessions/aaaaaaaa-1.json").exists());
}

#[test]
fn an_interrupted_copy_goes_on_and_new_files_win() {
    let base = old_data();
    let (old, new) = (base.path().join("Nayaka"), base.path().join("new"));
    tree(&new, &[("sessions/bbbbbbbb-2.json", &session("bbbbbbbb-2")), ("sessions/aaaaaaaa-1.json.migrating", "half"), ("settings.json", r#"{"tray":true}"#)]);
    let r = migrate(&old, &new, &FakeBox::default()).unwrap().unwrap();
    assert_eq!((r.kept, r.sessions), (2, 2));
    assert_eq!(read(new.join("settings.json")), r#"{"tray":true}"#);
    assert!(state(&new).keys().all(|k| !k.ends_with(".migrating")));
}

#[test]
fn without_a_keyring_a_plain_secret_is_left_out_and_named() {
    let base = old_data();
    let (old, new) = (base.path().join("Nayaka"), base.path().join("new"));
    let secrets = FakeBox::default();
    secrets.0.store(LOCKED, Ordering::SeqCst);
    let r = migrate(&old, &new, &secrets).unwrap().unwrap();
    assert!(r.again.contains(&"Enter OLD of the MCP server \"kit\" again.".to_owned()));
    let text = read(new.join("registry.json"));
    assert!(!text.contains("synthetic-plain") && text.contains("Xgnis"));
}

#[test]
fn a_conversation_that_does_not_arrive_stops_the_migration() {
    let base = old_data();
    let (old, new) = (base.path().join("Nayaka"), base.path().join("new"));
    tree(&new, &[("sessions/aaaaaaaa-1.json", "damaged")]);
    assert!(migrate(&old, &new, &FakeBox::default()).unwrap_err().starts_with("1 of 2 conversations"));
    assert!(!new.join("migrated.json").exists());
}

#[test]
fn folders_inside_each_other_or_missing() {
    let base = old_data();
    let old = base.path().join("Nayaka");
    assert!(migrate(&old, &old.join("new"), &FakeBox::default()).is_err());
    assert!(migrate(&old, &old, &FakeBox::default()).is_err());
    assert_eq!(migrate(&base.path().join("none"), &base.path().join("new"), &FakeBox::default()).unwrap(), None);
}
