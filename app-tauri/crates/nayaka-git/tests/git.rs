mod common;

use std::fs;
use std::path::Path;

use common::*;
use nayaka_git::git::{self as g, ChangedFile, CheckpointFile, DiffSource, Status, Worktree};

async fn all(wt: &mut Worktree) -> Vec<ChangedFile> {
    g::sync_base(wt).await.unwrap();
    g::changes_of(&wt.path, &DiffSource::All, &wt.base).await.unwrap()
}

fn paths(mut list: Vec<ChangedFile>) -> Vec<String> {
    list.sort_by(|a, b| a.path.cmp(&b.path));
    list.into_iter().map(|c| c.path).collect()
}

#[tokio::test]
async fn repo_info_tells_a_plain_folder_from_a_repo() {
    assert_eq!(g::repo_info(&plain(&[]).root).await.unwrap(), None);
    let r = repo();
    let i = g::repo_info(&r.root).await.unwrap().unwrap();
    assert_eq!((i.branch.as_deref(), i.has_commits, i.dirty), (Some("main"), true, false));
}

#[tokio::test]
async fn init_repo_saves_a_plain_folder_as_the_first_commit() {
    let r = plain(&[("note.txt", "hello\n")]);
    g::init_repo(&r.root).await.unwrap();
    let i = g::repo_info(&r.root).await.unwrap().unwrap();
    assert!(i.has_commits && !i.dirty);
}

#[tokio::test]
async fn changes_in_a_copy_do_not_touch_the_original() {
    let r = repo();
    let mut wt = g::create_worktree(&r.root, &r.wts, "claude").await.unwrap();
    let id = wt.branch.strip_prefix("nayaka/claude-").unwrap();
    assert!(id.len() == 6 && id.bytes().all(|b| b.is_ascii_hexdigit()));
    write(&wt.path, "a.txt", "one\nTWO\nthree\n");
    write(&wt.path, "new é.txt", "new file\n");
    fs::write(wt.path.join("data.bin"), [0, 1, 2]).unwrap();
    fs::remove_file(wt.path.join("gone.txt")).unwrap();
    assert_eq!(read(&r.root, "a.txt").unwrap(), "one\ntwo\n");
    assert!(!r.root.join("new é.txt").exists());

    let mut list = all(&mut wt).await;
    list.sort_by(|a, b| a.path.cmp(&b.path));
    let file = |path: &str, added, removed, status| ChangedFile { path: path.into(), added, removed, status };
    assert_eq!(
        list,
        [
            file("a.txt", Some(2), Some(1), Status::Modified),
            file("data.bin", None, None, Status::Added),
            file("gone.txt", Some(0), Some(1), Status::Deleted),
            file("new é.txt", Some(1), Some(0), Status::Added),
        ]
    );
    let d = g::file_diff(&wt.path, &DiffSource::All, &wt.base, "a.txt").await.unwrap();
    assert!(d.patch.contains("\n-two\n") && d.patch.contains("\n+TWO\n") && !d.truncated);
    assert_eq!(git(&wt.path, &["diff", "--cached", "--name-only"]), "", "the copy's own index is untouched");
}

#[tokio::test]
async fn merge_brings_the_changes_to_the_original() {
    let r = repo();
    let mut wt = g::create_worktree(&r.root, &r.wts, "codex").await.unwrap();
    write(&wt.path, "new.txt", "from agent\n");
    let m = g::merge_worktree(&mut wt, "Result Codex").await.unwrap();
    assert_eq!((m.ok, m.into.as_deref()), (true, Some("main")));
    assert_eq!(read(&r.root, "new.txt").unwrap(), "from agent\n");
    assert_eq!(all(&mut wt).await, []);
    assert!(!g::has_unmerged_work(&mut wt).await.unwrap());
    // The next work is compared with the merged point.
    write(&wt.path, "new.txt", "from agent\nagain\n");
    assert_eq!(paths(all(&mut wt).await), ["new.txt"]);
}

#[tokio::test]
async fn a_conflict_cancels_the_merge() {
    let r = repo();
    let mut wt = g::create_worktree(&r.root, &r.wts, "gemini").await.unwrap();
    write(&wt.path, "a.txt", "agent\n");
    write(&r.root, "a.txt", "user\n");
    git(&r.root, &["commit", "-q", "-am", "by user"]);
    let m = g::merge_worktree(&mut wt, "Result").await.unwrap();
    assert!(!m.ok);
    assert_eq!(m.conflicts, ["a.txt"]);
    assert_eq!(read(&r.root, "a.txt").unwrap(), "user\n");
    assert_eq!(git(&r.root, &["status", "--porcelain"]), "");
}

#[tokio::test]
async fn uncommitted_changes_in_the_original_are_never_overwritten() {
    let r = repo();
    let mut wt = g::create_worktree(&r.root, &r.wts, "claude").await.unwrap();
    write(&wt.path, "a.txt", "agent\n");
    write(&r.root, "a.txt", "not saved\n");
    let m = g::merge_worktree(&mut wt, "Result").await.unwrap();
    assert!(!m.ok && m.message.contains("uncommitted changes"), "{}", m.message);
    assert_eq!(read(&r.root, "a.txt").unwrap(), "not saved\n");
}

#[tokio::test]
async fn remove_deletes_the_copy_and_its_branch() {
    let r = repo();
    let mut wt = g::create_worktree(&r.root, &r.wts, "claude").await.unwrap();
    write(&wt.path, "x.txt", "x\n");
    assert!(g::commit_all(&wt, "save").await.unwrap());
    assert!(!g::commit_all(&wt, "nothing").await.unwrap());
    assert!(g::has_unmerged_work(&mut wt).await.unwrap());
    g::remove_worktree(&wt).await.unwrap();
    assert!(!wt.path.exists());
    assert_eq!(git(&r.root, &["branch", "--list", &wt.branch]), "");
}

#[tokio::test]
async fn reset_throws_away_unmerged_work() {
    let r = repo();
    let mut wt = g::create_worktree(&r.root, &r.wts, "claude").await.unwrap();
    write(&wt.path, "x.txt", "x\n");
    g::commit_all(&wt, "save").await.unwrap();
    write(&wt.path, "y.txt", "y\n");
    g::reset_worktree(&mut wt).await.unwrap();
    assert_eq!(all(&mut wt).await, []);
}

#[tokio::test]
async fn diff_text_shows_only_what_changed_since_the_snapshot() {
    let r = repo();
    write(&r.root, "old.txt", "before the task\n");
    let before = g::snapshot_tree(&r.root).await.unwrap();
    write(&r.root, "a.txt", "one\ntwo\nthree\n");
    write(&r.root, "new.txt", "new\n");
    let (text, cut) = g::diff_text(&r.root, &before, 60_000).await.unwrap();
    assert!(text.contains("+three") && text.contains("new.txt") && !text.contains("old.txt") && !cut);
    assert!(git(&r.root, &["status", "--porcelain"]).contains("?? new.txt"), "the real index is untouched");
    assert!(g::diff_text(&r.root, &before, 20).await.unwrap().1);
}

#[tokio::test]
async fn checkpoint_restore_and_undo_leave_branch_and_index_alone() {
    let r = repo();
    let dir = &r.root;
    let sub = dir.join("sub");
    write(&sub, "old.txt", "old\n");
    git(dir, &["add", "sub/old.txt"]);
    let head = git(dir, &["rev-parse", "HEAD"]);
    let before = g::checkpoint(&sub, "refs/aruniklabs/cp/s1/1-main", "before").await.unwrap();

    write(dir, "a.txt", "one\nTWO\n");
    fs::remove_file(dir.join("gone.txt")).unwrap();
    write(&sub, "new.txt", "new\n");
    write(dir, "users.txt", "keep\n");
    let now = g::snapshot_tree(dir).await.unwrap();
    let file = |path: &str, status| CheckpointFile { path: path.into(), status };
    assert_eq!(
        g::checkpoint_diff(dir, &before, &now).await.unwrap(),
        [file("a.txt", Status::Modified), file("gone.txt", Status::Deleted), file("sub/new.txt", Status::Added), file("users.txt", Status::Added)]
    );

    let mine = ["a.txt", "gone.txt", "sub/new.txt"].map(String::from);
    let backup = g::checkpoint(dir, "refs/aruniklabs/cp/s1/undo-2-main", "backup").await.unwrap();
    g::restore_checkpoint(&sub, &before, &mine).await.unwrap();
    assert_eq!(read(dir, "a.txt").unwrap(), "one\ntwo\n");
    assert_eq!(read(dir, "gone.txt").unwrap(), "x\n");
    assert_eq!(read(&sub, "new.txt"), None);
    assert_eq!(read(dir, "users.txt").unwrap(), "keep\n");

    g::restore_checkpoint(dir, &backup, &mine).await.unwrap();
    assert_eq!(read(dir, "a.txt").unwrap(), "one\nTWO\n");
    assert_eq!(read(dir, "gone.txt"), None);
    assert_eq!(read(&sub, "new.txt").unwrap(), "new\n");

    assert_eq!(git(dir, &["rev-parse", "HEAD"]), head);
    assert_eq!(git(dir, &["diff", "--cached", "--name-only"]), "sub/old.txt");
    assert!(git(dir, &["for-each-ref", "refs/aruniklabs/cp/s1/"]).contains("1-main"));
    g::drop_checkpoints(dir, "refs/aruniklabs/cp/s1/").await.unwrap();
    assert_eq!(git(dir, &["for-each-ref", "refs/aruniklabs/cp/s1/"]), "");
}

#[tokio::test]
async fn restore_never_deletes_outside_the_repo() {
    let r = repo();
    write(r.tmp.path(), "outside/f.txt", "safe");
    let before = g::checkpoint(&r.root, "refs/aruniklabs/cp/s2/1-main", "before").await.unwrap();
    #[cfg_attr(windows, allow(unused_mut))]
    let mut bad = vec!["../outside/f.txt".to_string()];
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(r.tmp.path().join("outside"), r.root.join("link")).unwrap();
        bad.push("link/f.txt".into());
    }
    g::restore_checkpoint(&r.root, &before, &bad).await.unwrap();
    assert_eq!(read(r.tmp.path(), "outside/f.txt").unwrap(), "safe");
}

#[tokio::test]
async fn diff_sources_all_uncommitted_snapshot_and_commit() {
    let r = repo();
    let wt = g::create_worktree(&r.root, &r.wts, "codex").await.unwrap();
    write(&wt.path, "a.txt", "one\nTWO\n");
    g::commit_all(&wt, "change a").await.unwrap();
    let snap = g::snapshot_tree(&wt.path).await.unwrap();
    write(&wt.path, "b.txt", "new\n");
    let list = async |dir: &Path, s: DiffSource| paths(g::changes_of(dir, &s, &wt.base).await.unwrap());
    assert_eq!(list(&wt.path, DiffSource::All).await, ["a.txt", "b.txt"]);
    assert_eq!(list(&wt.path, DiffSource::Uncommitted).await, ["b.txt"]);
    assert_eq!(list(&wt.path, DiffSource::Checkpoint { from: snap, to: None }).await, ["b.txt"]);

    let commits = g::commits(&wt.path, Some(&wt.base)).await.unwrap();
    assert_eq!(commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), ["change a"]);
    let one = DiffSource::Commit(commits[0].sha.clone());
    assert_eq!(list(&wt.path, one.clone()).await, ["a.txt"]);
    assert!(g::file_diff(&wt.path, &one, &wt.base, "a.txt").await.unwrap().patch.contains("\n+TWO\n"));
    // The first commit has no parent.
    let first = g::commits(&r.root, None).await.unwrap().pop().unwrap();
    assert_eq!(list(&r.root, DiffSource::Commit(first.sha)).await, ["a.txt", "gone.txt"]);
    assert_eq!(g::changes_of(&r.root, &DiffSource::Commit("--output=x".into()), "HEAD").await.unwrap_err(), "Invalid commit.");
}

#[tokio::test]
async fn push_needs_a_remote() {
    let r = repo();
    let wt = g::create_worktree(&r.root, &r.wts, "claude").await.unwrap();
    assert!(g::push_branch(&wt).await.unwrap_err().contains("does not have an \"origin\" remote"));
    let remote = r.tmp.path().join("remote.git");
    git(r.tmp.path(), &["init", "-q", "--bare", "remote.git"]);
    git(&r.root, &["remote", "add", "origin", remote.to_str().unwrap()]);
    g::push_branch(&wt).await.unwrap();
    assert_eq!(git(&remote, &["rev-parse", &format!("refs/heads/{}", wt.branch)]), wt.base);
}

#[tokio::test]
async fn work_merged_outside_the_app_is_no_longer_counted() {
    let r = repo();
    let mut wt = g::create_worktree(&r.root, &r.wts, "outside").await.unwrap();
    let start = wt.base.clone();
    write(&wt.path, "new.txt", "a\n");
    g::commit_all(&wt, "work").await.unwrap();
    assert_eq!(all(&mut wt).await.len(), 1);
    assert_eq!(wt.base, start);

    git(&r.root, &["merge", "-q", "--ff-only", &wt.branch]);
    write(&wt.path, "again.txt", "b\n");
    assert_eq!(paths(all(&mut wt).await), ["again.txt"]);
    assert_ne!(wt.base, start);
    fs::remove_file(wt.path.join("again.txt")).unwrap();
    assert!(!g::has_unmerged_work(&mut wt).await.unwrap());

    // Somebody else's commit in the original, then pulled by the copy: not a change of the agent.
    write(&r.root, "other.txt", "c\n");
    git(&r.root, &["add", "-A"]);
    git(&r.root, &["commit", "-q", "-m", "other"]);
    assert_eq!(all(&mut wt).await, []);
    git(&wt.path, &["merge", "-q", "--ff-only", "main"]);
    assert_eq!(all(&mut wt).await, []);
    assert!(!g::merge_worktree(&mut wt, "x").await.unwrap().ok);
}

fn with_ignored(gitignore: &str, commit_ignore: bool) -> Repo {
    let r = plain(&[
        ("a.txt", "one\n"),
        ("app/b.txt", "two\n"),
        ("node_modules/pkg/i.js", "root"),
        ("app/node_modules/pkg/i.js", "app"),
        (".env", "A=1\n"),
        ("app/.env.development", "B=2\n"),
        (".gitignore", gitignore),
    ]);
    commit_first(&r, if commit_ignore { &["a.txt", "app/b.txt", ".gitignore"] } else { &["a.txt", "app/b.txt"] });
    r
}

#[tokio::test]
async fn ignored_env_files_and_node_modules_reach_the_copy_and_survive_its_removal() {
    let r = with_ignored(".env*\nnode_modules/\n", true);
    let mut wt = g::create_worktree(&r.root, &r.wts, "claude").await.unwrap();
    let second = g::create_worktree(&r.root, &r.wts, "codex").await.unwrap();
    assert_eq!(read(&wt.path, ".env").unwrap(), "A=1\n");
    assert_eq!(read(&wt.path, "app/.env.development").unwrap(), "B=2\n");
    for nm in ["node_modules", "app/node_modules"] {
        assert!(fs::symlink_metadata(wt.path.join(nm)).unwrap().is_symlink(), "{nm}");
    }
    assert_eq!(all(&mut wt).await, []);
    let exclude = read(&r.root, ".git/info/exclude").unwrap();
    let mut lines: Vec<&str> = exclude.lines().filter(|l| l.ends_with("node_modules")).collect();
    lines.sort();
    // Git on Windows sees the link as a folder, which the rule of the project already covers.
    assert_eq!(lines, if cfg!(windows) { vec![] } else { vec!["/app/node_modules", "/node_modules"] });
    g::remove_worktree(&wt).await.unwrap();
    g::remove_worktree(&second).await.unwrap();
    assert!(!wt.path.exists());
    assert_eq!(read(&r.root, "node_modules/pkg/i.js").unwrap(), "root");
    assert_eq!(read(&r.root, "app/node_modules/pkg/i.js").unwrap(), "app");
}

#[tokio::test]
async fn an_uncommitted_gitignore_cannot_get_secrets_committed() {
    let r = with_ignored(".env*\nnode_modules/\n", false);
    let mut wt = g::create_worktree(&r.root, &r.wts, "claude").await.unwrap();
    assert!(wt.path.join(".env").exists());
    assert_eq!(all(&mut wt).await, []);
}

#[tokio::test]
async fn files_that_are_not_ignored_are_not_copied() {
    let r = with_ignored("node_modules/\n", true);
    let wt = g::create_worktree(&r.root, &r.wts, "claude").await.unwrap();
    assert!(!wt.path.join(".env").exists());
}

#[tokio::test]
async fn a_deleted_copy_can_be_made_again_in_the_same_place() {
    let r = repo();
    let mut wt = g::create_worktree(&r.root, &r.wts, "claude").await.unwrap();
    g::remove_worktree(&wt).await.unwrap();
    g::restore_worktree(&mut wt).await.unwrap();
    assert!(wt.path.exists());
    assert!(!g::has_unmerged_work(&mut wt).await.unwrap());
    // With the branch still there, its commits come back.
    write(&wt.path, "x.txt", "x\n");
    g::commit_all(&wt, "work").await.unwrap();
    fs::remove_dir_all(&wt.path).unwrap();
    g::restore_worktree(&mut wt).await.unwrap();
    assert_eq!(read(&wt.path, "x.txt").unwrap(), "x\n");
}
