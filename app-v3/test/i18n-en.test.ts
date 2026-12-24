import { test } from "node:test";
import assert from "node:assert/strict";

// i18n.ts creates a MutationObserver at module scope; stub it before importing.
async function loadTr() {
  (globalThis as unknown as { MutationObserver?: unknown }).MutationObserver ??= class {
    observe() {}
  };
  return (await import("../src/renderer/i18n")).tr;
}

test("parametrized labels and count strings", async () => {
  const tr = await loadTr();
  assert.equal(tr("Arsip (3)"), "Archive (3)");
  assert.equal(tr("Sembunyikan arsip (3)"), "Hide archive (3)");
  assert.equal(tr("Giliran ke-2"), "Turn 2");
  assert.equal(tr("Pesan ke-4"), "Message 4");
  assert.equal(tr("Isu terbuka (5)"), "Open issues (5)");
  assert.equal(tr("Pull request terbuka (2)"), "Open pull requests (2)");
  assert.equal(tr("Hapus akun \"Claude\" untuk Claude Code? Data login akun ini di Nayaka ikut dihapus. Akun di layanan aslinya tidak terpengaruh."),
    "Delete account \"Claude\" for Claude Code? This account's login data in Nayaka is deleted too. The account on the original service is not affected.");
  assert.equal(tr("Masih ada 2 perubahan yang belum digabung. Kalau sesi ditutup, perubahan itu tetap disimpan di branch \"main\" dan bisa digabung nanti lewat Git. Tutup sesi?"),
    "There are still 2 unmerged changes. If you close the session, they stay saved in branch \"main\" and can be merged later through Git. Close the session?");
  assert.equal(tr("Gabungkan hasil Claude ke main"), "Merge Claude's result into main");
  assert.equal(tr("Tes: npm test Jalankan: npm run dev Build: npm run build"), "Test: npm test Run: npm run dev Build: npm run build");
});

test("short labels and statuses", async () => {
  const tr = await loadTr();
  assert.equal(tr("Keluarkan dari arsip"), "Unarchive");
  assert.equal(tr("Login akun"), "Account login");
  assert.equal(tr("Membaca folder…"), "Reading folder…");
  assert.equal(tr("Diff dipotong karena terlalu besar."), "Diff truncated because it is too large.");
  assert.equal(tr("Batas"), "Limit");
  assert.equal(tr("Hanya diperiksa"), "Check only");
  assert.equal(tr("Direkomendasikan"), "Recommended");
  assert.equal(tr("(versi lama)"), "(old version)");
  assert.equal(tr("Skill lain"), "Other skills");
  assert.equal(tr("Mengerjakan ·"), "Working ·");
  assert.equal(tr("branch aktif"), "active branch");
  assert.equal(tr("aktif"), "active");
  assert.equal(tr("Aktif"), "Active");
  assert.equal(tr("tidak"), "none");
  assert.equal(tr("dihapus"), "deleted");
  assert.equal(tr("diubah"), "changed");
});

test("Extensions & MCP: composed texts are English and survive the dictionary", async () => {
  const tr = await loadTr();
  const { plural, importedText } = await import("../src/renderer/ext-text");
  const texts: [string, string][] = [
    [`Import ${plural(1, "item")}`, "Import 1 item"],
    [`Import ${plural(3, "item")}`, "Import 3 items"],
    [importedText(1, 0, [], []), "Installed for all agents: 1 skill."],
    [importedText(2, 1, ["Claude Code", "OpenCode"], []), "Installed: 2 skills and 1 MCP server. Your own copy with the same name was kept for Claude Code, OpenCode."],
    [importedText(0, 0, [], ['Skill "x" already exists, so it was skipped.']), 'Nothing installed. Skill "x" already exists, so it was skipped.'],
    ["Codex: enabled", "Codex: enabled"],
    ["Skill · from plugin foo · not installed yet", "Skill · from plugin foo · not installed yet"],
    ["Connector · command · disabled", "Connector · command · disabled"],
  ];
  for (const [text, shown] of texts) assert.equal(tr(text), shown);
});

test("text of the user is not changed: names between quotes and marked elements", async () => {
  const tr = await loadTr();
  assert.equal(tr('Hapus jadwal "Selesai"?'), 'Delete schedule "Selesai"?');
  // "minta izin" is also a dictionary key, so prompts, commands and names must be marked where they are shown.
  assert.notEqual(tr("minta izin"), "minta izin");
  const { readFileSync } = await import("node:fs");
  for (const view of ["board", "grid"]) {
    const code = readFileSync(`src/renderer/views/${view}.ts`, "utf8");
    assert.match(code, /raw\(div\("mc-cmd", \w+\.command\)\)/, view);
    assert.match(code, /raw\(div\("mc-cmd mc-prompt", \w+\.prompt\)\)/, view);
  }
});
