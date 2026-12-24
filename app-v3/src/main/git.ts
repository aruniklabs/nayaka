import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

// Semua perintah git dijalankan dengan execFile (tanpa shell), jadi nama file dan pesan
// tidak pernah ditafsirkan sebagai perintah, di Windows maupun Linux/macOS.

export class GitError extends Error {
  constructor(message: string, readonly stderr = "") {
    super(message);
  }
}

interface RunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Kode keluar selain 0 tidak dianggap error (hasilnya dikembalikan apa adanya). */
  allowFail?: boolean;
  /** Batas waktu dalam milidetik. */
  timeout?: number;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function run(args: string[], opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      // Salinan kerja ada jauh di dalam folder data; tanpa ini Git di Windows berhenti di 260 karakter.
      process.platform === "win32" ? ["-c", "core.longpaths=true", ...args] : args,
      {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        timeout: opts.timeout,
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : 1) : 0;
        if (err && (err as NodeJS.ErrnoException).code === "ENOENT") {
          reject(new GitError("Git was not found. Install Git first."));
          return;
        }
        if (err && !opts.allowFail) {
          reject(new GitError(`git ${args[0]} failed: ${stderr.trim() || err.message}`, stderr));
          return;
        }
        resolve({ code, stdout, stderr });
      },
    );
  });
}

export async function gitVersion(): Promise<string | null> {
  try {
    const r = await run(["--version"], { cwd: tmpdir() });
    return r.stdout.trim();
  } catch {
    return null;
  }
}

export interface RepoInfo {
  isRepo: boolean;
  root?: string;
  /** null kalau HEAD tidak menunjuk ke branch (detached). */
  branch?: string | null;
  /** false kalau repo belum punya commit sama sekali. */
  hasCommits?: boolean;
  /** Ada perubahan yang belum di-commit di folder asli. */
  dirty?: boolean;
}

export async function repoInfo(dir: string): Promise<RepoInfo> {
  const top = await run(["rev-parse", "--show-toplevel"], { cwd: dir, allowFail: true });
  if (top.code !== 0) return { isRepo: false };
  const root = top.stdout.trim();
  const branch = await run(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: root, allowFail: true });
  const head = await run(["rev-parse", "--verify", "-q", "HEAD"], { cwd: root, allowFail: true });
  const status = await run(["status", "--porcelain"], { cwd: root });
  return {
    isRepo: true,
    root,
    branch: branch.code === 0 ? branch.stdout.trim() : null,
    hasCommits: head.code === 0,
    dirty: status.stdout.trim().length > 0,
  };
}

/** Identitas commit: pakai milik user kalau sudah diatur, selain itu identitas Nayaka. */
async function identityArgs(cwd: string): Promise<string[]> {
  const name = await run(["config", "user.name"], { cwd, allowFail: true });
  const email = await run(["config", "user.email"], { cwd, allowFail: true });
  const args: string[] = [];
  if (name.code !== 0 || !name.stdout.trim()) args.push("-c", "user.name=Nayaka");
  if (email.code !== 0 || !email.stdout.trim()) args.push("-c", "user.email=nayaka@localhost");
  return args;
}

/**
 * Membawa file yang di-ignore Git tetapi dibutuhkan untuk menjalankan proyek: `.env*` disalin,
 * `node_modules` ditautkan (dipakai BERSAMA: `npm install` di salinan ikut mengubah yang asli).
 */
async function shareIgnored(root: string, wtPath: string): Promise<void> {
  const listed = await run(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { cwd: root });
  for (const entry of listed.stdout.split("\0")) {
    const rel = entry.replace(/\/$/, "");
    const name = basename(rel);
    const link = name === "node_modules";
    if (!link && (!name.startsWith(".env") || entry.endsWith("/"))) continue;
    const src = join(root, rel);
    const dest = join(wtPath, rel);
    try {
      // Hanya ke folder yang memang ada di salinan.
      if (!existsSync(dirname(dest)) || existsSync(dest) || statSync(src).isDirectory() !== link) continue;
      // "junction" di Windows tidak butuh hak admin; di Linux/macOS argumen ini diabaikan.
      if (link) symlinkSync(src, dest, "junction");
      else copyFileSync(src, dest);
      if (!(await keepOutOfGit(wtPath, rel))) unlinkSync(dest);
    } catch {
      // Salinan kerja tetap bisa dipakai tanpa file ini.
    }
  }
}

/**
 * Aturan `node_modules/` tidak mencakup tautan, dan .gitignore yang belum di-commit tidak ikut ke salinan.
 * Kalau begitu, path-nya dicatat sekali di info/exclude supaya tidak pernah ikut ter-commit.
 */
async function keepOutOfGit(wtPath: string, rel: string): Promise<boolean> {
  const ignored = async () => (await run(["check-ignore", "-q", "--", rel], { cwd: wtPath, allowFail: true })).code === 0;
  if (await ignored()) return true;
  const common = (await run(["rev-parse", "--git-common-dir"], { cwd: wtPath })).stdout.trim();
  const exclude = join(resolve(wtPath, common), "info", "exclude");
  const line = `/${rel.replace(/[*?[\\]/g, "\\$&")}`;
  const old = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (!old.split(/\r?\n/).includes(line)) {
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, `${old && !old.endsWith("\n") ? "\n" : ""}${line}\n`);
  }
  return ignored();
}

/** Melepas tautan node_modules (bukan isinya). Gagal melepas berarti salinan tidak boleh dihapus. */
function unlinkNodeModules(dir: string): void {
  if (!existsSync(dir)) return;
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, d.name);
    if (d.name === "node_modules" && d.isSymbolicLink()) unlinkSync(path);
    else if (d.isDirectory() && d.name !== "node_modules" && d.name !== ".git") unlinkNodeModules(path);
  }
}

/** Menjadikan folder sebagai repo git dan menyimpan isinya sebagai commit pertama. */
export async function initRepo(dir: string): Promise<RepoInfo> {
  const info = await repoInfo(dir);
  if (!info.isRepo) await run(["init"], { cwd: dir });
  const root = (await repoInfo(dir)).root!;
  await run(["add", "-A"], { cwd: root });
  const id = await identityArgs(root);
  await run([...id, "commit", "--allow-empty", "-m", "Initial snapshot (Nayaka)"], { cwd: root });
  return repoInfo(dir);
}

export interface Worktree {
  root: string;
  path: string;
  branch: string;
  /** Commit pembanding untuk diff: titik awal, atau titik terakhir yang sudah digabung. */
  base: string;
}

/** Membuat salinan kerja baru (worktree) di branch baru, dimulai dari HEAD repo saat ini. */
export async function createWorktree(root: string, parentDir: string, label: string): Promise<Worktree> {
  const id = randomBytes(3).toString("hex");
  const safeLabel = label.replace(/[^a-z0-9-]/gi, "").toLowerCase() || "agent";
  const branch = `nayaka/${safeLabel}-${id}`;
  mkdirSync(parentDir, { recursive: true });
  const path = join(parentDir, `${basename(root).replace(/[^\w.-]/g, "_")}-${safeLabel}-${id}`);
  const base = (await run(["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  await run(["worktree", "add", "-b", branch, path, base], { cwd: root });
  await shareIgnored(root, path).catch(() => undefined);
  return { root, path, branch, base };
}

/**
 * Membuat ulang salinan yang foldernya sudah hilang, di lokasi yang sama. Branch yang masih ada dipakai lagi;
 * kalau sudah dihapus (tidak ada yang belum digabung), dibuat baru dari HEAD repo.
 */
export async function restoreWorktree(wt: Worktree): Promise<void> {
  if (existsSync(wt.path)) return;
  await run(["worktree", "prune"], { cwd: wt.root });
  const found = await run(["rev-parse", "--verify", "--quiet", `refs/heads/${wt.branch}`], { cwd: wt.root, allowFail: true });
  if (found.code === 0) {
    await run(["worktree", "add", wt.path, wt.branch], { cwd: wt.root });
  } else {
    const base = (await run(["rev-parse", "HEAD"], { cwd: wt.root })).stdout.trim();
    await run(["worktree", "add", "-b", wt.branch, wt.path, base], { cwd: wt.root });
    wt.base = base;
  }
  await shareIgnored(wt.root, wt.path).catch(() => undefined);
}

/**
 * Menjalankan `fn` dengan indeks git sementara yang berisi semua file di worktree
 * (termasuk file baru). Indeks asli worktree tidak disentuh.
 */
async function withSnapshotIndex<T>(wtPath: string, fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "aruniklabs-idx-"));
  const env = { GIT_INDEX_FILE: join(dir, "index") };
  try {
    await run(["read-tree", "HEAD"], { cwd: wtPath, env });
    await run(["add", "-A"], { cwd: wtPath, env });
    return await fn(env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface ChangedFile {
  path: string;
  /** null untuk file biner. */
  added: number | null;
  removed: number | null;
  status: "added" | "modified" | "deleted" | "renamed";
}

/**
 * Memajukan `base` kalau pekerjaan salinan sudah sampai di folder asli lewat luar aplikasi (git merge sendiri),
 * atau kalau salinan menarik branch itu. Tanpa ini perubahan yang sudah digabung terus dihitung.
 * Squash dan cherry-pick membuat commit baru, jadi tidak dikenali.
 */
export async function syncBase(wt: Worktree): Promise<void> {
  const target = await run(["rev-parse", "HEAD"], { cwd: wt.root, allowFail: true });
  if (target.code !== 0) return;
  const shared = await run(["merge-base", "HEAD", target.stdout.trim()], { cwd: wt.path, allowFail: true });
  const point = shared.stdout.trim();
  if (shared.code !== 0 || !point || point === wt.base) return;
  // Hanya boleh maju: titik lama harus leluhur titik baru.
  const forward = await run(["merge-base", "--is-ancestor", wt.base, point], { cwd: wt.path, allowFail: true });
  if (forward.code === 0) wt.base = point;
}

/** Daftar file yang berubah di worktree dibandingkan `base` (termasuk file baru yang belum di-commit). */
export async function listChanges(wt: Worktree): Promise<ChangedFile[]> {
  await syncBase(wt);
  return listChangesFor(wt.path, { kind: "all" }, wt.base);
}

function parseChanges(numstat: string, names: string): ChangedFile[] {
  const statusOf = new Map<string, ChangedFile["status"]>();
  const ns = names.split("\0").filter(Boolean);
  for (let i = 0; i + 1 < ns.length; i += 2) {
    const code = ns[i][0];
    statusOf.set(ns[i + 1], code === "A" ? "added" : code === "D" ? "deleted" : code === "R" ? "renamed" : "modified");
  }
  const files: ChangedFile[] = [];
  for (const entry of numstat.split("\0").filter(Boolean)) {
    const [a, r, ...rest] = entry.split("\t");
    const path = rest.join("\t");
    files.push({ path, added: a === "-" ? null : Number(a), removed: r === "-" ? null : Number(r), status: statusOf.get(path) ?? "modified" });
  }
  return files;
}

/**
 * Sumber diff di panel Perubahan:
 * - all: semua perubahan salinan dibandingkan titik awalnya
 * - uncommitted: yang belum di-commit (dibandingkan HEAD)
 * - checkpoint: perubahan sejak checkpoint `from` sampai `to` (atau keadaan sekarang)
 * - commit: isi satu commit
 */
export type DiffSource =
  | { kind: "all" }
  | { kind: "uncommitted" }
  | { kind: "checkpoint"; from: string; to?: string }
  | { kind: "commit"; sha: string };

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Pasangan pembanding untuk sumber diff. right undefined = keadaan folder sekarang (termasuk yang belum di-commit). */
async function sides(dir: string, source: DiffSource, base: string): Promise<{ left: string; right?: string }> {
  switch (source.kind) {
    case "all":
      return { left: base };
    case "uncommitted":
      return { left: "HEAD" };
    case "checkpoint":
      return { left: source.from, right: source.to };
    case "commit": {
      if (!/^[0-9a-f]{7,64}$/i.test(source.sha)) throw new GitError("Invalid commit.");
      const parent = await run(["rev-parse", "--verify", "-q", `${source.sha}^`], { cwd: dir, allowFail: true });
      return { left: parent.code === 0 ? parent.stdout.trim() : EMPTY_TREE, right: source.sha };
    }
  }
}

export async function listChangesFor(dir: string, source: DiffSource, base = "HEAD"): Promise<ChangedFile[]> {
  const { left, right } = await sides(dir, source, base);
  if (right) {
    const numstat = await run(["diff", "--numstat", "-z", "--no-renames", left, right], { cwd: dir });
    const names = await run(["diff", "--name-status", "-z", "--no-renames", left, right], { cwd: dir });
    return parseChanges(numstat.stdout, names.stdout);
  }
  return withSnapshotIndex(dir, async (env) => {
    const numstat = await run(["diff", "--cached", "--numstat", "-z", "--no-renames", left], { cwd: dir, env });
    const names = await run(["diff", "--cached", "--name-status", "-z", "--no-renames", left], { cwd: dir, env });
    return parseChanges(numstat.stdout, names.stdout);
  });
}

export async function fileDiffFor(dir: string, source: DiffSource, base: string, path: string): Promise<{ patch: string; truncated: boolean }> {
  const { left, right } = await sides(dir, source, base);
  const r = right
    ? await run(["diff", "--no-renames", "--no-color", left, right, "--", path], { cwd: dir })
    : await withSnapshotIndex(dir, (env) => run(["diff", "--cached", "--no-renames", "--no-color", left, "--", path], { cwd: dir, env }));
  const truncated = r.stdout.length > MAX_PATCH;
  return { patch: truncated ? r.stdout.slice(0, MAX_PATCH) : r.stdout, truncated };
}

export interface CommitInfo {
  sha: string;
  subject: string;
  /** Waktu commit, milidetik. */
  at: number;
}

/** Commit di salinan sejak `base` (atau 30 commit terakhir kalau base tidak diberikan). */
export async function listCommits(dir: string, base?: string): Promise<CommitInfo[]> {
  const args = ["log", "--format=%H%x09%ct%x09%s", "-n", "50", base ? `${base}..HEAD` : "HEAD"];
  const r = await run(args, { cwd: dir, allowFail: true });
  if (r.code !== 0) return [];
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [sha, at, ...rest] = l.split("\t");
      return { sha, at: Number(at) * 1000, subject: rest.join("\t") };
    });
}

/** Mengirim branch salinan ke remote "origin" dan menjadikannya upstream. */
export async function pushBranch(wt: Worktree): Promise<string> {
  const remote = await run(["remote", "get-url", "origin"], { cwd: wt.path, allowFail: true });
  if (remote.code !== 0) throw new GitError("This repo does not have an \"origin\" remote yet (e.g. GitHub). Add one first with git remote add origin <url>.");
  const r = await run(["push", "-u", "origin", `HEAD:refs/heads/${wt.branch}`], { cwd: wt.path, timeout: 120_000 });
  return (r.stderr || r.stdout).trim();
}

const MAX_PATCH = 400 * 1024;

/** Diff satu file (format unified). Dipotong kalau sangat besar. */
export async function fileDiff(wt: Worktree, path: string): Promise<{ patch: string; truncated: boolean }> {
  return withSnapshotIndex(wt.path, async (env) => {
    const r = await run(["diff", "--cached", "--no-renames", "--no-color", wt.base, "--", path], { cwd: wt.path, env });
    const truncated = r.stdout.length > MAX_PATCH;
    return { patch: truncated ? r.stdout.slice(0, MAX_PATCH) : r.stdout, truncated };
  });
}

/** Menyimpan keadaan folder kerja saat ini (termasuk file yang belum di-commit) sebagai tree Git, tanpa mengubah index atau branch. */
export async function snapshotTree(dir: string): Promise<string> {
  return withSnapshotIndex(dir, async (env) => (await run(["write-tree"], { cwd: dir, env })).stdout.trim());
}

/** Ringkasan dan isi diff folder kerja dibandingkan `since` (commit atau tree). Dipotong kalau terlalu panjang. */
export async function diffText(dir: string, since: string, limit = 60_000): Promise<{ text: string; truncated: boolean }> {
  return withSnapshotIndex(dir, async (env) => {
    const stat = await run(["diff", "--cached", "--stat", "--no-color", since], { cwd: dir, env });
    const patch = await run(["diff", "--cached", "--no-renames", "--no-color", since], { cwd: dir, env });
    const full = `${stat.stdout.trim()}\n\n${patch.stdout}`.trim();
    return full.length > limit ? { text: full.slice(0, limit), truncated: true } : { text: full, truncated: false };
  });
}

// ---------- Checkpoint ----------

export interface CheckpointFile {
  path: string;
  status: "added" | "modified" | "deleted";
}

/**
 * Menyimpan keadaan folder kerja (termasuk file yang belum di-commit, kecuali yang di-.gitignore) sebagai commit
 * tersembunyi di `ref` (mis. refs/aruniklabs/cp/...). Branch, index, dan riwayat commit pengguna tidak berubah.
 */
export async function checkpoint(dir: string, ref: string, message: string): Promise<string> {
  const tree = await snapshotTree(dir);
  const id = await identityArgs(dir);
  const commit = (await run([...id, "commit-tree", tree, "-m", message], { cwd: dir })).stdout.trim();
  await run(["update-ref", ref, commit], { cwd: dir });
  return commit;
}

/** File yang berbeda antara dua checkpoint (path relatif terhadap akar repo). */
export async function checkpointDiff(dir: string, from: string, to: string): Promise<CheckpointFile[]> {
  const r = await run(["diff", "--name-status", "--no-renames", "-z", from, to], { cwd: dir });
  const parts = r.stdout.split("\0").filter(Boolean);
  const out: CheckpointFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const code = parts[i][0];
    out.push({ path: parts[i + 1], status: code === "A" ? "added" : code === "D" ? "deleted" : "modified" });
  }
  return out;
}

/**
 * Mengembalikan file-file `paths` (relatif terhadap akar repo) ke isinya di checkpoint `target`.
 * File yang tidak ada di checkpoint dihapus. Index pengguna tidak disentuh (memakai index sementara).
 */
export async function restoreCheckpoint(dir: string, target: string, paths: string[]): Promise<void> {
  if (!paths.length) return;
  const root = (await run(["rev-parse", "--show-toplevel"], { cwd: dir })).stdout.trim();
  const tmp = mkdtempSync(join(tmpdir(), "aruniklabs-cp-"));
  const env = { GIT_INDEX_FILE: join(tmp, "index") };
  try {
    await run(["read-tree", target], { cwd: root, env });
    const listed = await run(["ls-files", "-z"], { cwd: root, env });
    const inTarget = new Set(listed.stdout.split("\0").filter(Boolean));
    const keep = paths.filter((p) => inTarget.has(p));
    for (const p of paths) {
      if (inTarget.has(p)) continue;
      const abs = resolve(root, p);
      // Jaga-jaga: jangan pernah menghapus di luar repo.
      if (abs.startsWith(resolve(root) + sep)) rmSync(abs, { force: true });
    }
    for (let i = 0; i < keep.length; i += 200) {
      await run(["checkout-index", "-f", "--", ...keep.slice(i, i + 200)], { cwd: root, env });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Menghapus ref checkpoint di bawah `prefix` (mis. saat sesi dihapus). */
export async function dropCheckpoints(dir: string, prefix: string): Promise<void> {
  const r = await run(["for-each-ref", "--format=%(refname)", prefix], { cwd: dir, allowFail: true });
  for (const ref of r.stdout.split("\n").map((x) => x.trim()).filter(Boolean)) {
    await run(["update-ref", "-d", ref], { cwd: dir, allowFail: true });
  }
}

/** Menyimpan semua perubahan worktree sebagai commit di branch-nya. Mengembalikan false kalau tidak ada perubahan. */
export async function commitAll(wt: Worktree, message: string): Promise<boolean> {
  await run(["add", "-A"], { cwd: wt.path });
  const staged = await run(["diff", "--cached", "--quiet"], { cwd: wt.path, allowFail: true });
  if (staged.code === 0) return false;
  const id = await identityArgs(wt.path);
  await run([...id, "commit", "-m", message], { cwd: wt.path });
  return true;
}

export interface MergeResult {
  ok: boolean;
  /** Branch di folder asli yang menerima perubahan. */
  into?: string;
  message: string;
  conflicts?: string[];
}

/**
 * Menggabungkan hasil worktree ke branch yang sedang aktif di folder asli.
 * Kalau terjadi konflik, penggabungan dibatalkan dan folder asli kembali seperti semula.
 */
export async function mergeWorktree(wt: Worktree, commitMessage: string): Promise<MergeResult> {
  const info = await repoInfo(wt.root);
  if (!info.branch) {
    return { ok: false, message: "The original folder is not on a branch (detached HEAD). Switch to a branch first, then try again." };
  }
  await commitAll(wt, commitMessage);
  await syncBase(wt);
  const head = (await run(["rev-parse", "HEAD"], { cwd: wt.path })).stdout.trim();
  if (head === wt.base) return { ok: false, into: info.branch, message: "No changes to merge yet." };

  const id = await identityArgs(wt.root);
  const merge = await run([...id, "merge", "--no-ff", "-m", `${commitMessage} (${wt.branch})`, wt.branch], {
    cwd: wt.root,
    allowFail: true,
  });
  if (merge.code === 0) {
    wt.base = head;
    return { ok: true, into: info.branch, message: `Changes merged into branch ${info.branch}.` };
  }

  const unmerged = await run(["diff", "--name-only", "--diff-filter=U"], { cwd: wt.root, allowFail: true });
  const conflicts = unmerged.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  const inProgress = await run(["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: wt.root, allowFail: true });
  if (inProgress.code === 0) await run(["merge", "--abort"], { cwd: wt.root, allowFail: true });

  if (conflicts.length) {
    return {
      ok: false,
      into: info.branch,
      conflicts,
      message: "Changes conflict with the original folder's contents, so the merge was cancelled. The original folder is unchanged.",
    };
  }
  const detail = (merge.stderr || merge.stdout).trim();
  if (/would be overwritten/i.test(detail)) {
    return {
      ok: false,
      into: info.branch,
      message:
        "The original folder has uncommitted changes in the same files. Commit or discard those changes first, then merge again. The original folder is unchanged.",
    };
  }
  return { ok: false, into: info.branch, message: `Merge cancelled. The original folder is unchanged. Git message: ${detail}` };
}

/** Membuang semua perubahan di worktree yang belum digabung (kembali ke titik `base`). */
export async function resetWorktree(wt: Worktree): Promise<void> {
  await syncBase(wt);
  await run(["reset", "--hard", wt.base], { cwd: wt.path });
  await run(["clean", "-fd"], { cwd: wt.path });
}

/** Menghapus worktree beserta branch-nya. Perubahan yang belum digabung ikut hilang. */
export async function removeWorktree(wt: Worktree): Promise<void> {
  // Harus sebelum git menghapus folder: di Windows junction bisa diikuti sampai ke node_modules asli.
  unlinkNodeModules(wt.path);
  await run(["worktree", "remove", "--force", wt.path], { cwd: wt.root, allowFail: true });
  rmSync(wt.path, { recursive: true, force: true });
  await run(["worktree", "prune"], { cwd: wt.root, allowFail: true });
  await run(["branch", "-D", wt.branch], { cwd: wt.root, allowFail: true });
}

/** Ada perubahan yang belum digabung (commit baru di branch atau file yang belum di-commit)? */
export async function hasUnmergedWork(wt: Worktree): Promise<boolean> {
  await syncBase(wt);
  const head = (await run(["rev-parse", "HEAD"], { cwd: wt.path })).stdout.trim();
  if (head !== wt.base) return true;
  return (await listChanges(wt)).length > 0;
}

/** Mengunduh repo Git (hanya commit terakhir) ke folder dest. Dipakai untuk impor plugin dan skill dari URL. */
export async function cloneShallow(url: string, dest: string, branch?: string): Promise<void> {
  const args = ["clone", "--depth", "1", "--single-branch"];
  if (branch) args.push("--branch", branch);
  args.push("--", url, dest);
  await run(args, { cwd: tmpdir(), timeout: 120_000 });
}
