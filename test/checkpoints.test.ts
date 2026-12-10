import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Checkpoints } from "../src/main/checkpoints";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
const read = (dir: string, f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null);

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-"));
  writeFileSync(join(dir, "a.txt"), "a0");
  git(dir, "init", "-q", "-b", "main");
  // Tes membandingkan isi file persis; di Windows Git sering diatur mengubah LF menjadi CRLF (core.autocrlf).
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "awal");
  return dir;
}

test("tiga pesan, kembali ke sebelum pesan 2, lalu urungkan; file pengguna tidak tersentuh", async () => {
  const dir = repo();
  const cp = new Checkpoints("sesi-1");
  const turn = async (edit: () => void) => {
    const rec = (await cp.begin([{ dir }]))!;
    edit();
    return cp.finish(rec);
  };
  const f1 = await turn(() => writeFileSync(join(dir, "a.txt"), "a1"));
  assert.deepEqual(f1, [{ path: "a.txt", status: "modified" }]);
  await turn(() => {
    writeFileSync(join(dir, "a.txt"), "a2");
    writeFileSync(join(dir, "b.txt"), "b2");
  });
  await turn(() => writeFileSync(join(dir, "c.txt"), "c3"));
  writeFileSync(join(dir, "catatan-saya.txt"), "pengguna");

  const { undoId, files } = await cp.restore(2);
  assert.equal(files, 3, "a.txt, b.txt, c.txt");
  assert.equal(read(dir, "a.txt"), "a1", "kembali ke hasil pesan 1");
  assert.equal(read(dir, "b.txt"), null);
  assert.equal(read(dir, "c.txt"), null);
  assert.equal(read(dir, "catatan-saya.txt"), "pengguna");

  await cp.undo(undoId);
  assert.equal(read(dir, "a.txt"), "a2");
  assert.equal(read(dir, "b.txt"), "b2");
  assert.equal(read(dir, "c.txt"), "c3");
  await assert.rejects(cp.undo(undoId), /tidak bisa diurungkan/);
  await assert.rejects(cp.restore(99), /tidak ditemukan/);

  // Pesan tanpa perubahan file tetap tercatat, tapi tidak ada yang dikembalikan.
  await turn(() => undefined);
  await assert.rejects(cp.restore(cp.state.list[cp.state.list.length - 1].id), /Tidak ada file/);
  assert.equal(git(dir, "log", "--oneline").trim().split("\n").length, 1, "riwayat commit pengguna tetap satu");
});

test("checkpoint tersimpan bisa dipakai lagi setelah aplikasi dibuka ulang", async () => {
  const dir = repo();
  const cp = new Checkpoints("sesi-2");
  const rec = (await cp.begin([{ dir, member: "m1" }]))!;
  writeFileSync(join(dir, "a.txt"), "ubah");
  const files = await cp.finish(rec);
  assert.deepEqual(files, [{ path: "a.txt", status: "modified", member: "m1" }]);
  const again = new Checkpoints("sesi-2", JSON.parse(JSON.stringify(cp.state)));
  await again.restore(rec.id);
  assert.equal(read(dir, "a.txt"), "a0");
});
