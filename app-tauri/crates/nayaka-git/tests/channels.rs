//! The channels as the user interface calls them.
mod common;

use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::*;
use nayaka_git::{CloseResult, MemberCopy, NayakaGit, SessionInfo};
use serde_json::{Value, json};

type Events = Arc<Mutex<Vec<(String, Value)>>>;

struct App {
    git: NayakaGit,
    events: Events,
}

impl App {
    fn new(r: &Repo) -> App {
        let events: Events = Arc::default();
        let sink = events.clone();
        App { git: NayakaGit::new(r.tmp.path().join("data"), Arc::new(move |c, v| sink.lock().unwrap().push((c.into(), v)))), events }
    }
    async fn call(&self, channel: &str, args: Value) -> Result<Value, String> {
        self.git.call(channel, args.as_array().unwrap()).await.expect("known channel")
    }
    /// Opens session "s" in a copy and returns the folder of the copy.
    async fn copy(&self, r: &Repo) -> PathBuf {
        let w = self.git.prepare_workspace(&r.root, true, "claude").await.unwrap();
        self.git.open("s", SessionInfo { cwd: r.root.clone(), agent_cwd: w.agent_cwd.clone(), agent_name: "Claude".into(), wt: w.wt, ..Default::default() });
        w.agent_cwd
    }
    fn plain(&self, key: &str, dir: &std::path::Path, terminal: bool) {
        self.git.open(key, SessionInfo { cwd: dir.into(), agent_cwd: dir.into(), agent_name: "Claude".into(), terminal, ..Default::default() });
    }
    fn seen(&self, channel: &str, text: &str) -> bool {
        self.events.lock().unwrap().iter().any(|(c, v)| c == channel && v.to_string().contains(text))
    }
    async fn wait_for(&self, text: &str) {
        for _ in 0..200 {
            if self.seen("mao:event", text) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("no event with {text}: {:?}", self.events.lock().unwrap());
    }
}

#[tokio::test]
async fn unknown_channels_and_sessions() {
    let r = repo();
    let app = App::new(&r);
    assert!(app.git.call("mao:sendPrompt", &[]).await.is_none());
    assert_eq!(app.call("mao:getChanges", json!(["nope"])).await.unwrap_err(), "Session not found.");
    assert_eq!(app.call("mao:repoStatus", json!(["relative"])).await.unwrap_err(), "Invalid working folder.");
}

#[tokio::test]
async fn repo_status_and_init() {
    let r = plain(&[("a.txt", "a")]);
    let app = App::new(&r);
    assert_eq!(app.call("mao:repoStatus", json!([r.root])).await.unwrap(), json!({ "gitAvailable": true, "isRepo": false }));
    let s = app.call("mao:initRepo", json!([r.root])).await.unwrap();
    assert_eq!((&s["isRepo"], &s["hasCommits"], &s["dirty"]), (&json!(true), &json!(true), &json!(false)));
    // A repo with commits is left alone.
    write(&r.root, "b.txt", "b");
    assert_eq!(app.call("mao:initRepo", json!([r.root])).await.unwrap()["dirty"], true);
}

#[tokio::test]
async fn a_folder_without_a_commit_is_refused_before_a_copy_is_made() {
    let r = repo();
    let app = App::new(&r);
    write(&r.root, "lib/deep/x.txt", "x");
    git(&r.root, &["add", "-A"]);
    git(&r.root, &["commit", "-q", "-m", "lib"]);
    write(&r.root, "new-dir/y.txt", "y");
    let fresh = r.root.join("new-dir");
    let e = app.git.prepare_workspace(&fresh, true, "claude").await.unwrap_err();
    assert!(e.contains(fresh.to_str().unwrap()) && e.contains("Choose another folder") && e.contains("turn off \"Work in a separate copy\""), "{e}");
    assert_eq!(git(&r.root, &["worktree", "list"]).lines().count(), 1);
    assert_eq!(git(&r.root, &["branch", "--list", "nayaka/*"]), "");
    assert_eq!(app.git.prepare_workspace(&fresh, false, "claude").await.unwrap().agent_cwd, fresh);

    let w = app.git.prepare_workspace(&r.root.join("lib/deep"), true, "claude").await.unwrap();
    assert!(w.agent_cwd.join("x.txt").exists());
    assert_eq!(w.into.as_deref(), Some("main"));
    #[cfg(unix)]
    {
        let link = r.tmp.path().join("link");
        std::os::unix::fs::symlink(&r.root, &link).unwrap();
        assert!(app.git.prepare_workspace(&link.join("lib"), true, "claude").await.unwrap().agent_cwd.join("deep/x.txt").exists());
    }
}

#[tokio::test]
async fn edit_commit_merge_and_close() {
    let r = repo();
    let app = App::new(&r);
    let wt = app.copy(&r).await;
    app.call("mao:writeWorkspaceFile", json!(["s", "a.txt", "changed\n"])).await.unwrap();
    assert!(app.seen("nayaka:note", "changed file a.txt manually") && app.seen("nayaka:log", "file_edit"));
    assert_eq!(app.call("mao:readWorkspaceFile", json!(["s", "a.txt"])).await.unwrap(), "changed\n");
    assert_eq!(app.call("mao:getChanges", json!(["s"])).await.unwrap(), json!([{ "path": "a.txt", "added": 1, "removed": 2, "status": "modified" }]));
    assert!(app.call("mao:getFileDiff", json!(["s", "a.txt"])).await.unwrap()["patch"].as_str().unwrap().contains("+changed"));
    assert_eq!(app.call("mao:getFileDiff", json!(["s", "gone.txt"])).await.unwrap_err(), "File is not in the change list.");

    app.git.set_busy("s", true);
    assert_eq!(app.call("mao:gitCommit", json!(["s", "x"])).await.unwrap_err(), "Wait for the agent to finish working first.");
    assert_eq!(app.call("mao:mergeChanges", json!(["s"])).await.unwrap_err(), "Wait for the agent to finish before merging.");
    app.git.set_busy("s", false);
    assert_eq!(app.call("mao:gitCommit", json!(["s", " "])).await.unwrap_err(), "Enter a commit message first.");
    assert_eq!(app.call("mao:gitCommit", json!(["s", "my change"])).await.unwrap(), true);
    assert_eq!(app.call("mao:listCommits", json!(["s"])).await.unwrap()[0]["subject"], "my change");
    assert_eq!(app.call("mao:mergeChanges", json!(["s", null])).await.unwrap(), json!({ "ok": true, "message": "Changes merged into branch main." }));
    assert_eq!(read(&r.root, "a.txt").unwrap(), "changed\n");
    assert_eq!(app.git.close_session("s").await, CloseResult::default());
    assert!(!wt.exists());
}

#[tokio::test]
async fn discard_and_files_of_the_folder() {
    let r = repo();
    let app = App::new(&r);
    let wt = app.copy(&r).await;
    fs::write(wt.join("p.PNG"), [1, 2, 3]).unwrap();
    write(&wt, "doc.pdf", "%PDF");
    fs::write(wt.join("bin"), [0]).unwrap();
    assert_eq!(app.call("mao:readWorkspaceMedia", json!(["s", "p.PNG"])).await.unwrap(), json!({ "mime": "image/png", "base64": "AQID" }));
    assert_eq!(app.call("mao:readWorkspaceMedia", json!(["s", "a.txt"])).await.unwrap_err(), "This file type cannot be previewed.");
    assert_eq!(app.call("mao:readWorkspaceFile", json!(["s", "bin", null, true])).await.unwrap_err(), "Binary files cannot be opened here.");
    assert_eq!(app.call("mao:readWorkspaceFile", json!(["s", "../x", null, true])).await.unwrap_err(), "File must be inside the working folder.");
    assert_eq!(app.call("mao:readWorkspaceFile", json!(["s", "none", null, true])).await.unwrap_err(), "This file no longer exists.");
    app.call("mao:previewWorkspacePdf", json!(["s", "doc.pdf"])).await.unwrap();
    assert!(app.seen("nayaka:open-pdf", "doc.pdf"));
    app.call("mao:discardChanges", json!(["s"])).await.unwrap();
    let names: Vec<Value> = app.call("mao:listDir", json!(["s", ""])).await.unwrap().as_array().unwrap().iter().map(|e| e["name"].clone()).collect();
    assert_eq!(names, ["a.txt", "gone.txt"]);
}

#[tokio::test]
async fn unmerged_work_and_open_terminals_keep_the_copy() {
    let r = repo();
    let app = App::new(&r);
    let wt = app.copy(&r).await;
    app.plain("term", &wt, true);
    assert_eq!(app.git.close_session("s").await, CloseResult { kept_branch: None, kept_for_terminal: true });
    assert!(wt.exists());
    app.git.close_session("term").await;
    assert!(!wt.exists(), "deleted together with the terminal");

    let wt = app.copy(&r).await;
    write(&wt, "work.txt", "w");
    let saved = app.git.snapshot("s").await.unwrap().wt.unwrap();
    assert_eq!(app.git.close_session("s").await.kept_branch, Some(saved.branch.clone()));
    assert!(wt.exists());
    assert_eq!(app.git.clean_worktrees(vec![saved.clone()]).await, (vec![], vec![saved.branch.clone()]));
    fs::remove_file(wt.join("work.txt")).unwrap();
    assert_eq!(app.git.clean_worktrees(vec![saved.clone()]).await, (vec![saved.branch], vec![]));
}

#[tokio::test]
async fn group_members_have_their_own_copy() {
    let r = repo();
    let app = App::new(&r);
    let mut members = vec![];
    for id in ["m1", "m2"] {
        let w = app.git.prepare_workspace(&r.root, true, id).await.unwrap();
        members.push(MemberCopy { id: id.into(), name: format!("Agent {id}"), cwd: w.agent_cwd, wt: w.wt.unwrap() });
    }
    let second = members[1].cwd.clone();
    app.git.open("s", SessionInfo { cwd: r.root.clone(), agent_cwd: r.root.clone(), members: Some(members), ..Default::default() });
    assert_eq!(app.call("mao:getChanges", json!(["s"])).await.unwrap_err(), "Choose the agent whose copy you want to see.");
    let cp = app.git.begin_checkpoint("s").await.unwrap();
    write(&second, "two.txt", "2");
    app.git.finish_checkpoint("s", cp).await;
    assert!(app.seen("mao:event", r#""files":[{"member":"m2","path":"two.txt","status":"added"}]"#));
    assert_eq!(app.call("mao:getChanges", json!(["s", "m1"])).await.unwrap(), json!([]));
    assert_eq!(app.call("mao:mergeChanges", json!(["s", "m2"])).await.unwrap()["ok"], true);
    assert!(git(&r.root, &["log", "-1", "--format=%s"]).starts_with("Result Agent m2 from Nayaka"));
}

#[tokio::test]
async fn checkpoints_around_messages() {
    checkpoints_in(repo()).await;
}

/// Git answers with the real folder, the session keeps the one the user chose.
#[cfg(unix)]
#[tokio::test]
async fn checkpoints_in_a_linked_folder() {
    let mut r = repo();
    let link = r.tmp.path().join("link");
    std::os::unix::fs::symlink(&r.root, &link).unwrap();
    r.root = link;
    checkpoints_in(r).await;
}

async fn checkpoints_in(r: common::Repo) {
    let app = App::new(&r);
    app.plain("s", &r.root, false);
    for text in ["one", "two"] {
        let cp = app.git.begin_checkpoint("s").await.unwrap();
        write(&r.root, "a.txt", text);
        write(&r.root, &format!("{text}.txt"), text);
        app.git.finish_checkpoint("s", cp).await;
    }
    let changes = app.call("mao:getChanges", json!(["s", null, { "kind": "checkpoint", "id": 1 }])).await.unwrap();
    assert_eq!(changes.as_array().unwrap().iter().map(|c| c["path"].as_str().unwrap()).collect::<Vec<_>>(), ["a.txt", "one.txt"], "only until message 2");
    app.call("mao:restoreCheckpoint", json!(["s", 1])).await.unwrap();
    assert_eq!((read(&r.root, "a.txt").as_deref(), read(&r.root, "two.txt")), (Some("one\ntwo\n"), None));
    assert!(app.seen("mao:event", r#"{"files":3,"id":1,"kind":"checkpoint_restored","undoId":3}"#));
    app.call("mao:undoRestore", json!(["s", 3])).await.unwrap();
    assert_eq!(read(&r.root, "a.txt").unwrap(), "two");
    let state = app.git.snapshot("s").await.unwrap().checkpoints;
    app.git.drop_checkpoints("s", &state, &r.root).await.unwrap();
    assert_eq!(git(&r.root, &["for-each-ref", "refs/aruniklabs"]), "");
}

#[tokio::test]
async fn changes_come_back_when_the_drive_is_back() {
    let r = repo();
    let app = App::new(&r);
    app.plain("s", &r.root, false);
    write(&r.root, "a.txt", "changed\n");
    let ok = app.call("mao:getChanges", json!(["s"])).await.unwrap();
    let away = r.tmp.path().join("away");
    fs::rename(&r.root, &away).unwrap();
    let e = app.call("mao:getChanges", json!(["s"])).await.unwrap_err();
    // The Changes panel turns this text into "Project folder is not available."
    assert!(e.starts_with("ENOENT: no such file or directory"), "{e}");
    fs::rename(&away, &r.root).unwrap();
    assert_eq!(app.call("mao:getChanges", json!(["s"])).await.unwrap(), ok);

    // The same for a copy whose repo lost its data.
    let wt = app.copy(&r).await;
    let data = r.root.join(".git/worktrees").join(wt.file_name().unwrap());
    fs::rename(&data, &away).unwrap();
    let e = app.call("mao:getChanges", json!(["s"])).await.unwrap_err();
    assert!(e.contains("not a git repository") || e.contains("gitfile does not point"), "{e}");
    fs::rename(&away, &data).unwrap();
    assert_eq!(app.call("mao:getChanges", json!(["s"])).await.unwrap(), json!([]));
}

#[tokio::test]
async fn setup_and_actions() {
    let r = repo();
    let app = App::new(&r);
    let long = if cfg!(windows) { "ping -n 30 127.0.0.1" } else { "sleep 30" };
    let scripts = json!({ "setup": "echo ready> made.txt", "actions": [{ "name": "Fail", "command": "echo why&& exit 4" }, { "name": "Long", "command": long }] });
    assert_eq!(app.call("mao:setProjectScripts", json!([r.root, scripts])).await.unwrap(), scripts);
    let wt = app.copy(&r).await;
    app.git.start_setup("s", &wt);
    app.git.wait_setup("s").await;
    assert!(wt.join("made.txt").exists() && app.seen("mao:event", "Copy setup finished."));

    app.call("mao:runAction", json!(["s", "Fail"])).await.unwrap();
    app.wait_for("Action Fail failed (code 4). End of output:\\nwhy").await;
    app.call("mao:runAction", json!(["s", "Long"])).await.unwrap();
    assert_eq!(app.call("mao:runAction", json!(["s", "Fail"])).await.unwrap_err(), "Action \"Long\" is still running.");
    app.call("mao:stopAction", json!(["s"])).await.unwrap();
    app.wait_for("Action Long ").await;
    app.wait_for(if cfg!(windows) { "Action Long failed" } else { "Action Long stopped" }).await;
    assert_eq!(app.call("mao:runAction", json!(["s", "None"])).await.unwrap_err(), "Action not found. Check the project script.");
}
