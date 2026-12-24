mod common;

use common::*;
use nayaka_git::checkpoints::{CheckpointState, FileView, NOTHING_TO_RESTORE};
use nayaka_git::git::Status;

async fn turn(cp: &mut CheckpointState, r: &Repo, edits: &[(&str, &str)]) -> Vec<FileView> {
    let rec = cp.begin("s1", vec![(r.root.clone(), None)]).await.unwrap().unwrap();
    for (name, text) in edits {
        write(&r.root, name, text);
    }
    cp.finish(rec).await.unwrap()
}

#[tokio::test]
async fn back_to_before_message_two_and_undo() {
    let r = plain(&[("a.txt", "a0")]);
    commit_first(&r, &["-A"]);
    let mut cp = CheckpointState::default();
    let first = turn(&mut cp, &r, &[("a.txt", "a1")]).await;
    assert_eq!(first, [FileView { path: "a.txt".into(), status: Status::Modified, member: None }]);
    turn(&mut cp, &r, &[("a.txt", "a2"), ("b.txt", "b2")]).await;
    turn(&mut cp, &r, &[("c.txt", "c3")]).await;
    write(&r.root, "my-notes.txt", "user");

    let (undo, files) = cp.restore("s1", 2).await.unwrap();
    assert_eq!(files, 3);
    let state = || ["a.txt", "b.txt", "c.txt", "my-notes.txt"].map(|f| read(&r.root, f));
    let text = |s: &str| Some(s.to_string());
    assert_eq!(state(), [text("a1"), None, None, text("user")]);
    cp.undo(undo).await.unwrap();
    assert_eq!(state(), [text("a2"), text("b2"), text("c3"), text("user")]);
    assert_eq!(cp.undo(undo).await.unwrap_err(), "This restore can no longer be undone.");
    assert_eq!(cp.restore("s1", 99).await.unwrap_err(), "Checkpoint not found.");

    // A message without file changes is still written down, but there is nothing to restore.
    turn(&mut cp, &r, &[]).await;
    let last = cp.list.last().unwrap().id;
    assert_eq!(cp.restore("s1", last).await.unwrap_err(), NOTHING_TO_RESTORE);
    assert_eq!(git(&r.root, &["log", "--oneline"]).lines().count(), 1);
}

#[tokio::test]
async fn a_saved_state_works_after_reopening_the_app() {
    let r = plain(&[("a.txt", "a0")]);
    commit_first(&r, &["-A"]);
    let mut cp = CheckpointState::default();
    let rec = cp.begin("s2", vec![(r.root.clone(), Some("m1".into()))]).await.unwrap().unwrap();
    let id = rec.id;
    write(&r.root, "a.txt", "changed");
    assert_eq!(cp.finish(rec).await.unwrap()[0].member.as_deref(), Some("m1"));
    // Exactly what the Electron version writes in the session file.
    let saved = serde_json::to_value(&cp).unwrap();
    assert_eq!(saved["list"][0]["dirs"][0]["files"], serde_json::json!([{ "path": "a.txt", "status": "modified" }]));
    let mut again: CheckpointState = serde_json::from_value(saved).unwrap();
    again.restore("s2", id).await.unwrap();
    assert_eq!(read(&r.root, "a.txt").unwrap(), "a0");
}
