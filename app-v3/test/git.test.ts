import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { transformSync } from "esbuild";
import {
  checkpoint, checkpointDiff, commitAll, createWorktree, diffText, dropCheckpoints, restoreCheckpoint, fileDiff, snapshotTree, hasUnmergedWork, initRepo, restoreWorktree, listChanges, mergeWorktree, removeWorktree, repoInfo,
  listChangesFor, fileDiffFor, listCommits, pushBranch,
} from "../src/main/git";
import { forgeOf } from "../src/main/forge";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });

function newRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "repo-"));
  writeFileSync(join(dir, "a.txt"), "satu\ndua\n");
  writeFileSync(join(dir, "hapus.txt"), "x\n");
  git(dir, "init", "-q", "-b", "main");
  // Tes membandingkan isi file persis; di Windows Git sering diatur mengubah LF menjadi CRLF (core.autocrlf).
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "awal");
  return dir;
}

const wtParent = () => mkdtempSync(join(tmpdir(), "wts-"));

test("repoInfo membedakan folder biasa dan repo", async () => {
  assert.deepEqual(await repoInfo(mkdtempSync(join(tmpdir(), "plain-"))), { isRepo: false });
  const info = await repoInfo(newRepo());
  assert.equal(info.isRepo, true);
  assert.equal(info.branch, "main");
  assert.equal(info.hasCommits, true);
  assert.equal(info.dirty, false);
});

test("initRepo menjadikan folder biasa repo dengan commit pertama", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plain-"));
  writeFileSync(join(dir, "catatan.txt"), "halo\n");
  const info = await initRepo(dir);
  assert.equal(info.isRepo, true);
  assert.equal(info.hasCommits, true);
  assert.equal(info.dirty, false);
});

test("perubahan di worktree tidak menyentuh folder asli, dan terlihat di daftar perubahan", async () => {
  const root = newRepo();
  const wt = await createWorktree(root, wtParent(), "claude");
  assert.match(wt.branch, /^nayaka\/claude-[0-9a-f]{6}$/);
  writeFileSync(join(wt.path, "a.txt"), "satu\nDUA\ntiga\n");
  writeFileSync(join(wt.path, "baru.txt"), "file baru\n");
  unlinkSync(join(wt.path, "hapus.txt"));

  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "satu\ndua\n");
  assert.ok(!existsSync(join(root, "baru.txt")));

  const changes = await listChanges(wt);
  const byPath = Object.fromEntries(changes.map((c) => [c.path, c]));
  assert.deepEqual(byPath["a.txt"], { path: "a.txt", added: 2, removed: 1, status: "modified" });
  assert.deepEqual(byPath["baru.txt"], { path: "baru.txt", added: 1, removed: 0, status: "added" });
  assert.equal(byPath["hapus.txt"].status, "deleted");

  const { patch } = await fileDiff(wt, "a.txt");
  assert.match(patch, /^-dua$/m);
  assert.match(patch, /^\+DUA$/m);
  // Indeks asli worktree tidak berubah oleh pemeriksaan diff
  assert.equal(git(wt.path, "diff", "--cached", "--name-only").trim(), "");
});

test("gabungkan membawa perubahan ke folder asli, lalu daftar perubahan kosong", async () => {
  const root = newRepo();
  const wt = await createWorktree(root, wtParent(), "codex");
  writeFileSync(join(wt.path, "baru.txt"), "dari agent\n");
  const res = await mergeWorktree(wt, "Hasil Codex");
  assert.equal(res.ok, true);
  assert.equal(res.into, "main");
  assert.equal(readFileSync(join(root, "baru.txt"), "utf8"), "dari agent\n");
  assert.deepEqual(await listChanges(wt), []);
  assert.equal(await hasUnmergedWork(wt), false);

  // Pekerjaan berikutnya dibandingkan dengan titik yang sudah digabung
  writeFileSync(join(wt.path, "baru.txt"), "dari agent\nlagi\n");
  assert.deepEqual((await listChanges(wt)).map((c) => c.path), ["baru.txt"]);
});

test("konflik membatalkan penggabungan dan folder asli tetap utuh", async () => {
  const root = newRepo();
  const wt = await createWorktree(root, wtParent(), "gemini");
  writeFileSync(join(wt.path, "a.txt"), "versi agent\n");
  writeFileSync(join(root, "a.txt"), "versi user\n");
  git(root, "commit", "-q", "-am", "ubah oleh user");

  const res = await mergeWorktree(wt, "Hasil Gemini");
  assert.equal(res.ok, false);
  assert.deepEqual(res.conflicts, ["a.txt"]);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "versi user\n");
  assert.equal(git(root, "status", "--porcelain").trim(), "");
});

test("perubahan belum disimpan di folder asli pada file yang sama menghentikan penggabungan", async () => {
  const root = newRepo();
  const wt = await createWorktree(root, wtParent(), "claude");
  writeFileSync(join(wt.path, "a.txt"), "versi agent\n");
  writeFileSync(join(root, "a.txt"), "belum disimpan\n");
  const res = await mergeWorktree(wt, "Hasil");
  assert.equal(res.ok, false);
  assert.match(res.message, /uncommitted changes/);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "belum disimpan\n");
});

test("buang menghapus worktree dan branch-nya", async () => {
  const root = newRepo();
  const wt = await createWorktree(root, wtParent(), "claude");
  writeFileSync(join(wt.path, "x.txt"), "x\n");
  await commitAll(wt, "simpan");
  assert.equal(await hasUnmergedWork(wt), true);
  await removeWorktree(wt);
  assert.ok(!existsSync(wt.path));
  assert.equal(git(root, "branch", "--list", wt.branch).trim(), "");
});

test("snapshotTree + diffText: hanya perubahan sejak snapshot, tanpa mengubah index atau branch", async () => {
  const dir = newRepo();
  writeFileSync(join(dir, "lama.txt"), "sudah ada sebelum tugas\n");
  const before = await snapshotTree(dir);
  writeFileSync(join(dir, "a.txt"), "satu\ndua\ntiga\n");
  writeFileSync(join(dir, "baru.txt"), "file baru\n");
  const d = await diffText(dir, before);
  assert.match(d.text, /\+tiga/);
  assert.match(d.text, /baru\.txt/);
  assert.doesNotMatch(d.text, /lama\.txt/, "perubahan sebelum snapshot tidak ikut");
  assert.equal(git(dir, "status", "--porcelain").includes("?? baru.txt"), true, "index asli tidak tersentuh");
  assert.equal((await diffText(dir, before, 20)).truncated, true);
});

test("checkpoint: simpan, lihat file yang berubah, kembalikan, lalu urungkan; branch dan index pengguna tidak berubah", async () => {
  const dir = newRepo();
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "lama.txt"), "lama\n");
  git(dir, "add", "sub/lama.txt"); // ada di index pengguna, belum di-commit
  const headBefore = git(dir, "rev-parse", "HEAD").trim();
  const before = await checkpoint(join(dir, "sub"), "refs/aruniklabs/cp/s1/1-main", "sebelum");

  writeFileSync(join(dir, "a.txt"), "satu\nDUA\n");
  unlinkSync(join(dir, "hapus.txt"));
  writeFileSync(join(dir, "sub", "baru.txt"), "baru\n");
  writeFileSync(join(dir, "milik-pengguna.txt"), "jangan disentuh\n");
  const files = await checkpointDiff(dir, before, await snapshotTree(dir));
  assert.deepEqual(files.map((f) => `${f.status}:${f.path}`).sort(), ["added:milik-pengguna.txt", "added:sub/baru.txt", "deleted:hapus.txt", "modified:a.txt"]);

  // Kembalikan hanya file yang diubah agent.
  const agentFiles = ["a.txt", "hapus.txt", "sub/baru.txt"];
  const backup = await checkpoint(dir, "refs/aruniklabs/cp/s1/undo-2-main", "cadangan");
  await restoreCheckpoint(join(dir, "sub"), before, agentFiles);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "satu\ndua\n");
  assert.equal(readFileSync(join(dir, "hapus.txt"), "utf8"), "x\n");
  assert.equal(existsSync(join(dir, "sub", "baru.txt")), false);
  assert.equal(readFileSync(join(dir, "milik-pengguna.txt"), "utf8"), "jangan disentuh\n");

  await restoreCheckpoint(dir, backup, agentFiles);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "satu\nDUA\n");
  assert.equal(existsSync(join(dir, "hapus.txt")), false);
  assert.equal(readFileSync(join(dir, "sub", "baru.txt"), "utf8"), "baru\n");

  assert.equal(git(dir, "rev-parse", "HEAD").trim(), headBefore, "tidak ada commit baru di branch pengguna");
  assert.equal(git(dir, "diff", "--cached", "--name-only").trim(), "sub/lama.txt", "index pengguna tetap");
  assert.match(git(dir, "for-each-ref", "refs/aruniklabs/cp/s1/"), /1-main/);
  await dropCheckpoints(dir, "refs/aruniklabs/cp/s1/");
  assert.equal(git(dir, "for-each-ref", "refs/aruniklabs/cp/s1/").trim(), "");
});

test("checkpoint: path di luar repo tidak pernah dihapus", async () => {
  const dir = newRepo();
  const outside = join(dir, "..", `luar-${Date.now()}.txt`);
  writeFileSync(outside, "aman");
  const before = await checkpoint(dir, "refs/aruniklabs/cp/s2/1-main", "sebelum");
  await restoreCheckpoint(dir, before, [`../${outside.split(/[\\/]/).pop()}`]);
  assert.equal(readFileSync(outside, "utf8"), "aman");
});

test("sumber diff: semua, belum di-commit, per commit, dan antar snapshot", async () => {
  const root = newRepo();
  const wt = await createWorktree(root, wtParent(), "codex");
  writeFileSync(join(wt.path, "a.txt"), "satu\nDUA\n");
  await commitAll(wt, "ubah a");
  const snap = await snapshotTree(wt.path);
  writeFileSync(join(wt.path, "b.txt"), "baru\n");

  const paths = (list: { path: string }[]) => list.map((c) => c.path).sort();
  assert.deepEqual(paths(await listChangesFor(wt.path, { kind: "all" }, wt.base)), ["a.txt", "b.txt"]);
  assert.deepEqual(paths(await listChangesFor(wt.path, { kind: "uncommitted" }, wt.base)), ["b.txt"]);
  assert.deepEqual(paths(await listChangesFor(wt.path, { kind: "checkpoint", from: snap }, wt.base)), ["b.txt"]);

  const commits = await listCommits(wt.path, wt.base);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].subject, "ubah a");
  assert.deepEqual(paths(await listChangesFor(wt.path, { kind: "commit", sha: commits[0].sha }, wt.base)), ["a.txt"]);
  const d = await fileDiffFor(wt.path, { kind: "commit", sha: commits[0].sha }, wt.base, "a.txt");
  assert.match(d.patch, /^\+DUA$/m);

  // Commit pertama repo (tanpa induk) juga bisa ditampilkan.
  const first = (await listCommits(root)).at(-1)!;
  assert.deepEqual(paths(await listChangesFor(root, { kind: "commit", sha: first.sha })), ["a.txt", "hapus.txt"]);
});

test("forgeOf mengenali GitHub dan GitLab dari alamat remote", () => {
  assert.equal(forgeOf("git@github.com:pingdotgg/t3code.git"), "github");
  assert.equal(forgeOf("https://github.com/a/b.git"), "github");
  assert.equal(forgeOf("https://gitlab.com/a/b.git"), "gitlab");
  assert.equal(forgeOf("https://gitlab.perusahaan.id/a/b.git"), "gitlab");
  assert.equal(forgeOf("https://bitbucket.org/a/b.git"), null);
});

test("pushBranch tanpa remote memberi pesan yang jelas", async () => {
  const wt = await createWorktree(newRepo(), wtParent(), "claude");
  await assert.rejects(pushBranch(wt), /does not have an "origin" remote/);
});

test("salinan terpisah: folder yang belum masuk commit ditolak sebelum worktree dibuat", async () => {
  // main.ts bergantung pada Electron, jadi hanya kedua fungsi ini yang diambil dan dijalankan dengan Git sungguhan.
  const source = readFileSync("src/main/main.ts", "utf8");
  const from = source.indexOf("async function prepareWorkspace(");
  const code = transformSync(source.slice(from, source.indexOf("/** Folder yang ditampilkan panel Perubahan", from)), { loader: "ts" }).code;
  const data = mkdtempSync(join(tmpdir(), "ud-"));
  const deps = { git: { repoInfo, createWorktree }, join, relative, sep, realpathSync, execFile, app: { getPath: () => data } };
  const prepare = new Function(...Object.keys(deps), `${code}; return prepareWorkspace;`)(...Object.values(deps)) as
    (cwd: string, use: boolean, label: string) => Promise<{ agentCwd: string }>;

  const repo = newRepo();
  mkdirSync(join(repo, "lib", "dalam"), { recursive: true });
  writeFileSync(join(repo, "lib", "dalam", "x.txt"), "x");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "lib");
  mkdirSync(join(repo, "r11-home"));
  writeFileSync(join(repo, "r11-home", "y.txt"), "y");

  await assert.rejects(prepare(join(repo, "r11-home"), true, "claude"), (e: Error) =>
    e.message.includes(join(repo, "r11-home")) && /Choose another folder/.test(e.message) && /turn off "Work in a separate copy"/.test(e.message));
  assert.equal(git(repo, "worktree", "list").trim().split("\n").length, 1, "tidak ada worktree tersisa");
  assert.equal(git(repo, "branch", "--list", "nayaka/*").trim(), "");
  assert.equal((await prepare(join(repo, "r11-home"), false, "claude")).agentCwd, join(repo, "r11-home"));

  assert.ok(existsSync(join((await prepare(join(repo, "lib", "dalam"), true, "claude")).agentCwd, "x.txt")));
  assert.ok(existsSync(join((await prepare(repo, true, "claude")).agentCwd, "a.txt")));
  const link = join(mkdtempSync(join(tmpdir(), "link-")), "repo");
  symlinkSync(repo, link, "junction");
  assert.ok(existsSync(join((await prepare(join(link, "lib"), true, "claude")).agentCwd, "dalam", "x.txt")), "lewat symlink");
});

test("changes merged outside the app are no longer counted", async () => {
  const root = newRepo();
  const wt = await createWorktree(root, wtParent(), "luar");
  const start = wt.base;
  writeFileSync(join(wt.path, "baru.txt"), "a\n");
  await commitAll(wt, "kerja");
  assert.equal((await listChanges(wt)).length, 1);
  assert.equal(wt.base, start);

  git(root, "merge", "-q", "--ff-only", wt.branch);
  writeFileSync(join(wt.path, "lagi.txt"), "b\n");
  assert.deepEqual((await listChanges(wt)).map((f) => f.path), ["lagi.txt"]);
  assert.notEqual(wt.base, start);
  unlinkSync(join(wt.path, "lagi.txt"));
  assert.equal(await hasUnmergedWork(wt), false);

  // Commit orang lain di folder asli, lalu salinan menariknya: bukan perubahan agent.
  writeFileSync(join(root, "lain.txt"), "c\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "lain");
  assert.equal((await listChanges(wt)).length, 0);
  git(wt.path, "merge", "-q", "--ff-only", "main");
  assert.equal((await listChanges(wt)).length, 0);
  assert.equal((await mergeWorktree(wt, "x")).ok, false);
});

function repoWithIgnored(gitignore: string, commitIgnore = true): string {
  const dir = mkdtempSync(join(tmpdir(), "repo-env-"));
  mkdirSync(join(dir, "app", "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(dir, "a.txt"), "satu\n");
  writeFileSync(join(dir, "app", "b.txt"), "dua\n");
  writeFileSync(join(dir, "node_modules", "pkg", "i.js"), "akar");
  writeFileSync(join(dir, "app", "node_modules", "pkg", "i.js"), "app");
  writeFileSync(join(dir, ".env"), "A=1\n");
  writeFileSync(join(dir, "app", ".env.development"), "B=2\n");
  writeFileSync(join(dir, ".gitignore"), gitignore);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "add", "a.txt", "app/b.txt", ...(commitIgnore ? [".gitignore"] : []));
  git(dir, "commit", "-q", "-m", "awal");
  return dir;
}

test("ignored .env* and node_modules reach the worktree, also in subfolders, and survive removal", async () => {
  const root = repoWithIgnored(".env*\nnode_modules/\n");
  const exclude = join(root, ".git", "info", "exclude");
  const wt = await createWorktree(root, wtParent(), "claude");
  const second = await createWorktree(root, wtParent(), "codex");
  assert.equal(readFileSync(join(wt.path, ".env"), "utf8"), "A=1\n");
  assert.equal(readFileSync(join(wt.path, "app", ".env.development"), "utf8"), "B=2\n");
  for (const nm of ["node_modules", join("app", "node_modules")]) assert.ok(lstatSync(join(wt.path, nm)).isSymbolicLink(), nm);
  assert.deepEqual(await listChanges(wt), []);
  const lines = readFileSync(exclude, "utf8").split("\n").filter((l) => l.endsWith("node_modules"));
  assert.deepEqual(lines.sort(), ["/app/node_modules", "/node_modules"]);
  await removeWorktree(wt);
  await removeWorktree(second);
  assert.equal(existsSync(wt.path), false);
  assert.equal(readFileSync(join(root, "node_modules", "pkg", "i.js"), "utf8"), "akar");
  assert.equal(readFileSync(join(root, "app", "node_modules", "pkg", "i.js"), "utf8"), "app");
});

test("an uncommitted .gitignore cannot get secrets committed from the worktree", async () => {
  const root = repoWithIgnored(".env*\nnode_modules/\n", false);
  const wt = await createWorktree(root, wtParent(), "claude");
  assert.ok(existsSync(join(wt.path, ".env")));
  assert.deepEqual(await listChanges(wt), []);
});

test("files that are not ignored are not copied", async () => {
  const root = repoWithIgnored("node_modules/\n");
  const wt = await createWorktree(root, wtParent(), "claude");
  assert.equal(existsSync(join(wt.path, ".env")), false);
});

test("salinan yang sudah dihapus bisa dibuat ulang di lokasi yang sama", async () => {
  const wt = await createWorktree(newRepo(), mkdtempSync(join(tmpdir(), "wts-")), "claude");
  await removeWorktree(wt);
  await restoreWorktree(wt);
  assert.equal(existsSync(wt.path), true);
  assert.equal(await hasUnmergedWork(wt), false);
});
