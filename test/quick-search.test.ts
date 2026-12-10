import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fuzzyScore, listProjectFiles, rankFiles, searchTranscripts } from "../src/main/quick-search";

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
