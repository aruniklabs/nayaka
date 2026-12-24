import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fuzzyScore, listProjectFiles, rankFiles, searchFiles, searchTranscripts } from "../src/main/quick-search";

test("fuzzyScore: cocok, tidak cocok, dan urutan", () => {
  assert.equal(fuzzyScore("xyz", "src/main/main.ts"), -1);
  assert.equal(fuzzyScore("", "apa saja"), 0);
  // Nama file yang diawali kata kueri mengalahkan cocokan di folder.
  assert.ok(fuzzyScore("main", "src/main.ts") > fuzzyScore("main", "main/other.ts"));
  // Semua kata harus cocok.
  assert.equal(fuzzyScore("main zzz", "src/main.ts"), -1);
  assert.ok(fuzzyScore("rnd", "src/renderer/renderer.ts") >= 0);
  // Tidak peka huruf besar-kecil.
  assert.ok(fuzzyScore("README", "docs/readme.md") > 0);
});

test("rankFiles mengurutkan dan membatasi", () => {
  const files = ["src/a.ts", "src/main/main.ts", "README.md", "src/renderer/renderer.ts", "test/main.test.ts"];
  const r = rankFiles(files, "main", 2);
  assert.equal(r.length, 2);
  assert.equal(r[0].path, "src/main/main.ts");
  assert.deepEqual(rankFiles(files, "  "), []);
});

test("searchFiles: kueri kosong memberi file terbaru, deterministik, tanpa .git/node_modules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qs-empty-"));
  try {
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, "old.ts"), "");
    writeFileSync(join(dir, "new.ts"), "");
    writeFileSync(join(dir, "src", "same-b.ts"), "");
    writeFileSync(join(dir, "src", "same-a.ts"), "");
    writeFileSync(join(dir, "node_modules", "x", "i.js"), "");
    writeFileSync(join(dir, ".git", "HEAD"), "");
    utimesSync(join(dir, "old.ts"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    utimesSync(join(dir, "new.ts"), new Date(2024, 0, 1), new Date(2024, 0, 1));
    const tie = new Date(2022, 0, 1);
    utimesSync(join(dir, "src", "same-a.ts"), tie, tie);
    utimesSync(join(dir, "src", "same-b.ts"), tie, tie);
    const hits = await searchFiles(dir, "   ", 4);
    assert.deepEqual(hits.map((h) => h.path), ["new.ts", "src/same-a.ts", "src/same-b.ts", "old.ts"]);
    assert.ok(hits.length <= 4);
    assert.ok(hits.every((h) => !h.path.startsWith(".git/") && !h.path.startsWith("node_modules/")));
    assert.deepEqual((await searchFiles(dir, "", 4)).map((h) => h.path), hits.map((h) => h.path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("searchFiles: kueri tidak kosong sama seperti rankFiles", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qs-read-"));
  try {
    writeFileSync(join(dir, "README.md"), "");
    writeFileSync(join(dir, "src.ts"), "");
    const files = await listProjectFiles(dir);
    assert.deepEqual(await searchFiles(dir, "READ"), rankFiles(files, "READ"));
    assert.equal((await searchFiles(dir, "READ"))[0].path, "README.md");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listProjectFiles melewati node_modules dan .git di luar repo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qs-"));
  try {
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, "src", "app.ts"), "");
    writeFileSync(join(dir, "node_modules", "x", "i.js"), "");
    writeFileSync(join(dir, ".git", "HEAD"), "");
    writeFileSync(join(dir, "README.md"), "");
    const files = (await listProjectFiles(dir)).sort();
    assert.deepEqual(files, ["README.md", "src/app.ts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("searchTranscripts: satu hasil per sesi, potongan di sekitar kecocokan", () => {
  const msg = (role: "user" | "agent" | "thought", text: string) => ({ event: { kind: "message" as const, role, text } });
  const sessions = [
    { key: "a", title: "Invoice", transcript: [msg("user", "buat nomor invoice"), msg("agent", "Nomor invoice otomatis sudah dibuat\ndengan format INV/2026"), msg("thought", "invoice dipikirkan")] },
    { key: "b", title: "Lain", transcript: [msg("user", "perbaiki tombol")] },
  ];
  const hits = searchTranscripts(sessions, "invoice");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].key, "a");
  assert.equal(hits[0].role, "agent");
  assert.match(hits[0].snippet, /invoice otomatis/i);
  assert.ok(!hits[0].snippet.includes("\n"));
  assert.deepEqual(searchTranscripts(sessions, "i"), []);
  assert.deepEqual(searchTranscripts(sessions, "tidak ada"), []);
});
