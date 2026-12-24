import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execSync } from "node:child_process";
import { changesErrorMessage } from "../src/renderer/changes-error";

const HINT = "Project folder is not available. Mount/open the drive, then press Refresh.";

test("maps unavailable drive/folder/worktree errors to short refresh hint", () => {
  for (const msg of [
    "ENOENT: no such file or directory, stat '/media/drive/project'",
    "fatal: not a git repository: /media/drive/project/.git",
    "fatal: gitfile /media/drive/wt/.git does not point to a valid repository",
    "fatal: Unable to read current working directory: No such file or directory",
  ]) {
    assert.equal(changesErrorMessage(msg), HINT, msg);
  }
});

test("keeps other git errors informative", () => {
  for (const msg of [
    "fatal: ref missing-branch not found",
    "error: pathspec 'nope.ts' did not match any file(s) known to git",
    "fatal: unknown revision or path not in the working tree",
    "fatal: bad revision 'missing'",
  ]) {
    assert.equal(changesErrorMessage(msg), msg, msg);
  }
});

test("synthetic repo: missing then restored recovers on next read", () => {
  const base = join(tmpdir(), `nayaka-changes-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const repo = join(base, "repo");
  const moved = join(base, "repo-gone");
  mkdirSync(repo, { recursive: true });
  const git = (args: string, cwd = repo) => execSync(`git ${args}`, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
  try {
    git("init");
    git("config user.email t@t.test");
    git("config user.name t");
    writeFileSync(join(repo, "a.txt"), "hello\n");
    git("add a.txt");
    git("commit -m init");
    writeFileSync(join(repo, "a.txt"), "hello2\n");
    assert.match(git("status --porcelain"), /a\.txt/);

    renameSync(repo, moved);
    let errMsg = "";
    try {
      execSync("git status --porcelain", { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      errMsg = String((e as { stderr?: Buffer }).stderr ?? (e as Error).message);
    }
    assert.ok(errMsg.length > 0);
    assert.equal(changesErrorMessage(errMsg), HINT);

    renameSync(moved, repo);
    assert.match(git("status --porcelain"), /a\.txt/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("synthetic worktree: missing gitfile target maps to hint, restore recovers", () => {
  const base = join(tmpdir(), `nayaka-wt-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const repo = join(base, "repo");
  const wt = join(base, "wt");
  mkdirSync(repo, { recursive: true });
  const git = (args: string, cwd = repo) => execSync(`git ${args}`, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
  try {
    git("init");
    git("config user.email t@t.test");
    git("config user.name t");
    writeFileSync(join(repo, "a.txt"), "hello\n");
    git("add a.txt");
    git("commit -m init");
    git(`worktree add ${wt} -b wt-branch`);
    const gitdir = join(repo, ".git", "worktrees", "wt");
    const gitdirMoved = join(base, "wt-gitdir-gone");
    renameSync(gitdir, gitdirMoved);

    let errMsg = "";
    try {
      execSync("git status --porcelain", { cwd: wt, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      errMsg = String((e as { stderr?: Buffer }).stderr ?? (e as Error).message);
    }
    assert.equal(changesErrorMessage(errMsg), HINT);

    renameSync(gitdirMoved, gitdir);
    assert.equal(execSync("git status --porcelain", { cwd: wt, stdio: ["ignore", "pipe", "pipe"] }).toString(), "");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
