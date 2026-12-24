//! forge, workspace files, ssh and project scripts.
mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::*;
use nayaka_git::files::{list_dir, used_by, workspace_path};
use nayaka_git::forge::{Ci, Forge, ci_of, forge_of, parse_issues, parse_prs, repo_name};
use nayaka_git::scripts::{Action, ScriptEnd, ScriptStore, Scripts, parse_actions, run_script, suggest_setup};
use nayaka_git::ssh::{build_ssh_agent, sh_quote};
use serde_json::{Value, json};
use tokio::sync::Notify;

#[test]
fn forge_comes_from_the_remote_address() {
    for (url, forge) in [
        ("git@github.com:pingdotgg/t3code.git", Some(Forge::GitHub)),
        ("https://github.com/a/b.git", Some(Forge::GitHub)),
        ("https://gitlab.com/a/b.git", Some(Forge::GitLab)),
        ("https://gitlab.company.id/a/b.git", Some(Forge::GitLab)),
        ("https://bitbucket.org/a/b.git", None),
    ] {
        assert_eq!(forge_of(url), forge, "{url}");
    }
    assert_eq!(repo_name("git@github.com:a/b.c.git"), "a/b.c");
    assert_eq!(repo_name("https://github.com/a/b/"), "a/b");
}

#[test]
fn ci_is_summed_up() {
    assert_eq!(ci_of(&json!([])), Ci::None);
    assert_eq!(ci_of(&json!([{ "status": "COMPLETED", "conclusion": "SUCCESS" }])), Ci::Success);
    assert_eq!(ci_of(&json!([{ "status": "COMPLETED", "conclusion": "SUCCESS" }, { "status": "COMPLETED", "conclusion": "FAILURE" }])), Ci::Failure);
    assert_eq!(ci_of(&json!([{ "status": "IN_PROGRESS", "conclusion": "" }])), Ci::Pending);
    assert_eq!(ci_of(&json!([{ "state": "SUCCESS" }])), Ci::Success);
}

#[test]
fn broken_gh_data_is_skipped() {
    assert_eq!(parse_prs("not json"), []);
    let prs = parse_prs(
        &json!([
            { "number": 3, "title": "A", "url": "https://github.com/a/b/pull/3", "headRefName": "x", "author": { "login": "u" }, "isDraft": true, "statusCheckRollup": [] },
            { "number": 4, "title": "B", "url": "javascript:alert(1)" },
            "text",
        ])
        .to_string(),
    );
    assert_eq!(prs.len(), 1);
    assert!(prs[0].draft && prs[0].author == "u");
    let issues = parse_issues(&json!([{ "number": 9, "title": "T", "url": "https://github.com/a/b/issues/9", "labels": [{ "name": "bug" }] }]).to_string());
    assert_eq!(issues[0].labels, ["bug"]);
}

#[test]
fn file_access_stays_inside_the_folder() {
    let top = tempfile::tempdir().unwrap();
    let root = top.path().join("work");
    write(&root, "a.txt", "a");
    write(&root, "sub/x", "x");
    write(&root, ".git/HEAD", "");
    write(top.path(), "outside/secret", "s");
    assert_eq!(workspace_path(&root, "sub/new.txt").unwrap(), root.join("sub/new.txt"));
    for bad in ["../outside/secret", "/etc/passwd", ".", "", "sub/../../outside/secret"] {
        assert!(workspace_path(&root, bad).is_err(), "{bad}");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(top.path().join("outside"), root.join("out")).unwrap();
        std::os::unix::fs::symlink(top.path().join("outside/missing"), root.join("dangling")).unwrap();
        for bad in ["out/secret", "out/new.txt", "dangling"] {
            assert!(workspace_path(&root, bad).is_err(), "{bad}");
        }
        assert!(list_dir(&root, "out").is_err());
        fs::remove_file(root.join("out")).unwrap();
        fs::remove_file(root.join("dangling")).unwrap();
    }
    let names: Vec<_> = list_dir(&root, "").unwrap().into_iter().map(|e| (e.name, e.dir)).collect();
    assert_eq!(names, [("sub".to_string(), true), ("a.txt".to_string(), false)]);
    assert_eq!(list_dir(&root, "sub").unwrap()[0].path, "sub/x");
}

#[test]
fn a_folder_is_used_by_a_terminal_in_or_below_it() {
    let wt = std::env::temp_dir().join("wt-a");
    let used = |dirs: &[PathBuf]| used_by(&wt, dirs.iter().map(PathBuf::as_path));
    assert!(used(std::slice::from_ref(&wt)));
    assert!(used(&[wt.join("app")]));
    assert!(!used(&[std::env::temp_dir().join("wt-a-other"), std::env::temp_dir()]));
}

#[test]
fn ssh_arguments() {
    assert_eq!(sh_quote("safe-1/a.b"), "safe-1/a.b");
    assert_eq!(sh_quote("a b; rm -rf /"), "'a b; rm -rf /'");
    assert_eq!(sh_quote("it's"), "'it'\\''s'");
    let a = build_ssh_agent(&json!({ "name": "VPS", "host": "vps.example.com", "user": "zav", "port": "2222", "identity": "C:\\k\\id", "remoteDir": "/srv/my app", "remoteCommand": "claude-code-acp --x" })).unwrap();
    assert_eq!((a.command.as_str(), &a.args[..2]), ("ssh", &["-T".to_string(), "-o".to_string()][..]));
    assert!(a.args.windows(2).any(|w| w == ["-p", "2222"]));
    assert_eq!(a.args[a.args.len() - 3..], ["--", "zav@vps.example.com", "cd '/srv/my app' && exec claude-code-acp --x"]);
}

#[test]
fn ssh_input_cannot_smuggle_options() {
    let with = |key: &str, value: &str| {
        let mut v = json!({ "name": "X", "host": "h.com", "remoteCommand": "agent" });
        v[key] = Value::from(value);
        build_ssh_agent(&v)
    };
    for (key, bad) in [("host", "-oProxyCommand=calc"), ("host", "a.com\nb"), ("user", "-x"), ("port", "99999"), ("identity", "-oFoo"), ("remoteCommand", "  ")] {
        assert!(with(key, bad).is_err(), "{key} {bad}");
    }
    assert_eq!(with("remoteCommand", "a;b").unwrap().args.last().unwrap(), "exec 'a;b'");
}

#[test]
fn project_scripts_are_saved_per_folder() {
    let action = |name: &str, command: &str| Action { name: name.into(), command: command.into() };
    assert_eq!(
        parse_actions("Test: npm test\nnot an action\nRun: npm run dev -- --port 3000\nTest: twice"),
        [action("Test", "npm test"), action("Run", "npm run dev -- --port 3000")]
    );
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("project");
    fs::create_dir(&dir).unwrap();
    assert_eq!(suggest_setup(&dir), None);
    write(&dir, "package.json", "{}");
    assert_eq!(suggest_setup(&dir), Some("npm install"));
    write(&dir, "pnpm-lock.yaml", "");
    assert_eq!(suggest_setup(&dir), Some("pnpm install"));
    let file = tmp.path().join("data/scripts.json");
    ScriptStore::new(file.clone()).set(&dir, &json!({ "setup": " npm ci ", "actions": [{ "name": "Test", "command": "npm test" }] })).unwrap();
    let again = ScriptStore::new(file);
    assert_eq!(again.get(&dir), Scripts { setup: Some("npm ci".into()), actions: vec![action("Test", "npm test")] });
    assert_eq!(again.get(&dir.join("other")), Scripts::default());
}

async fn script(command: &str, dir: &Path, limit: u64, kill: &Arc<Notify>) -> (ScriptEnd, String) {
    let seen = Mutex::new(String::new());
    let end = run_script(command, dir, Duration::from_millis(limit), kill.clone(), |t| seen.lock().unwrap().push_str(t)).await;
    (end, seen.into_inner().unwrap())
}

#[tokio::test]
async fn scripts_stream_output_and_stop_with_their_children() {
    let tmp = tempfile::tempdir().unwrap();
    let kill = Arc::new(Notify::new());
    let (end, seen) = script("echo halo", tmp.path(), 20_000, &kill).await;
    assert!(end.code == Some(0) && seen.contains("halo") && end.output == seen);
    assert_eq!(script("exit 3", tmp.path(), 20_000, &kill).await.0.code, Some(3));

    let long = if cfg!(windows) { "ping -n 30 127.0.0.1" } else { "sleep 30 & sleep 30; echo no" };
    let start = Instant::now();
    assert!(script(long, tmp.path(), 300, &kill).await.0.timed_out);
    kill.notify_one();
    let (end, _) = script(long, tmp.path(), 20_000, &kill).await;
    assert!(!end.timed_out && end.code != Some(0));
    assert!(start.elapsed() < Duration::from_secs(4), "children were stopped too");
    // A script that ignores the request is forced to stop.
    #[cfg(unix)]
    {
        kill.notify_one();
        assert_eq!(script("trap '' TERM; sleep 0.2; while :; do sleep 0.2; done", tmp.path(), 60_000, &kill).await.0.code, None);
        assert!(start.elapsed() < Duration::from_secs(10));
    }
}
