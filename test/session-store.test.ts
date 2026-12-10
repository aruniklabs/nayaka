import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentSession } from "../src/main/agent-session";
import { GroupSession } from "../src/main/group-session";
import { SessionStore, appendItem, type SavedItem, type SavedSession } from "../src/main/session-store";
import type { UiEvent } from "../src/shared/types";

const FAKE = join(__dirname, "fake-agent.js");
const make = (env: NodeJS.ProcessEnv = {}, events: UiEvent[] = []) =>
  new AgentSession({ command: process.execPath, args: [FAKE], env: { ...process.env, ...env } }, tmpdir(), "", (e) => events.push(e));

test("catatan percakapan: potongan jawaban digabung, langkah alat diperbarui di tempat, status tidak disimpan", () => {
  const list: SavedItem[] = [];
  appendItem(list, { kind: "message", role: "user", text: "halo" });
  appendItem(list, { kind: "message", role: "agent", text: "Ha" }, "m1");
  appendItem(list, { kind: "message", role: "agent", text: "lo" }, "m1");
  appendItem(list, { kind: "message", role: "agent", text: "Hai" }, "m2");
  appendItem(list, { kind: "tool", toolCallId: "t1", title: "Edit a.ts", status: "pending" });
  appendItem(list, { kind: "tool", toolCallId: "t1", status: "completed" });
  assert.equal(appendItem(list, { kind: "state", state: "busy" }), false);
  assert.equal(appendItem(list, { kind: "tokens", tokens: {} as never }), false);
  assert.equal(list.length, 4);
  assert.deepEqual(list[1], { event: { kind: "message", role: "agent", text: "Halo" }, speaker: "m1" });
  assert.deepEqual(list[3].event, { kind: "tool", toolCallId: "t1", title: "Edit a.ts", status: "completed" });
});

test("penyimpanan sesi: simpan, baca, daftar urut waktu, file rusak dilewati, hapus", () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-"));
  const st = new SessionStore(dir);
  const base: SavedSession = { version: 1, key: "aaaaaaaa-1", kind: "single", title: "a", createdAt: 1, updatedAt: 2, cwd: "/x", agentCwd: "/x", transcript: [] };
  st.save(base);
  st.save({ ...base, key: "bbbbbbbb-2", updatedAt: 1 });
  writeFileSync(join(dir, "rusak.json"), "{");
  assert.deepEqual(st.list().map((s) => s.key), ["bbbbbbbb-2", "aaaaaaaa-1"]);
  assert.equal(st.get("aaaaaaaa-1")?.title, "a");
  st.remove("aaaaaaaa-1");
  assert.equal(st.get("aaaaaaaa-1"), undefined);
  assert.throws(() => st.save({ ...base, key: "../keluar" }), /tidak valid/);
});

test("lanjutkan sesi: agent yang mendukung session/load memuat percakapan lama, tanpa ringkasan", async (t) => {
  const events: UiEvent[] = [];
  const s = make({ FAKE_LOAD: "1", FAKE_ECHO: "A" }, events);
  t.after(() => s.close());
  s.resumeFrom("lama-1", [{ request: "rancang tabel", response: "oke" }]);
  await s.start();
  assert.equal(s.loadedPrevious, true);
  assert.equal(s.acpSessionId, "lama-1");
  assert.ok(!events.some((e) => e.kind === "message" && e.text.includes("PUTAR ULANG")), "percakapan yang diputar ulang agent tidak ditampilkan lagi");
  assert.ok(events.some((e) => e.kind === "notice" && /memuat ulang percakapan/.test(e.text)));
  const res = await s.prompt("lanjut");
  assert.equal(res.response, "A: lanjut");
  assert.equal(s.history[0].request, "rancang tabel");
});

test("lanjutkan sesi: kalau session/load gagal atau tidak didukung, sesi baru dengan ringkasan", async (t) => {
  for (const env of [{ FAKE_LOAD: "1" }, {}]) {
    const events: UiEvent[] = [];
    const s = make({ ...env, FAKE_ECHO: "A" }, events);
    t.after(() => s.close());
    s.resumeFrom(env.FAKE_LOAD ? "tidak-ada" : "lama-1", [{ request: "rancang tabel", response: "oke" }]);
    await s.start();
    assert.equal(s.loadedPrevious, false);
    assert.equal(s.acpSessionId, "sesi-1");
    assert.ok(events.some((e) => e.kind === "notice" && /ringkasan percakapan sebelumnya/.test(e.text)));
    const res = await s.prompt("lanjut");
    assert.match(res.response, /<serah_terima>[\s\S]*rancang tabel/);
  }
});

test("grup tersimpan dipulihkan: id anggota, log, dan pengaturan sama; agent tanpa load membaca ulang semuanya", async (t) => {
  const seen: { event: UiEvent; speaker?: string }[] = [];
  const ws = { snapshot: async () => null, diff: async () => null };
  const g1 = new GroupSession((event, speaker) => seen.push({ event, speaker }), () => ws);
  const a = make({ FAKE_ECHO: "A" });
  const b = make({ FAKE_ECHO: "B" });
  g1.addMember("claude", "Alfa", a);
  g1.addMember("codex", "Beta", b);
  await Promise.all([a.start(), b.start()]);
  await g1.prompt("rancang tabel");
  g1.setSettings({ rounds: 2 });
  const snap = g1.snapshot();
  g1.close();
  assert.equal(snap.members[0].acpSessionId, "sesi-1");

  const out: { event: UiEvent; speaker?: string }[] = [];
  const g2 = new GroupSession((event, speaker) => out.push({ event, speaker }), () => ws);
  t.after(() => g2.close());
  g2.restore(snap);
  const a2 = make({ FAKE_LOAD: "1", FAKE_ECHO: "A" });
  const b2 = make({ FAKE_ECHO: "B" });
  g2.restoreMember(snap.members[0], a2);
  g2.restoreMember({ ...snap.members[1] }, b2);
  await Promise.all([a2.start(), b2.start()]);
  assert.equal(g2.settings.rounds, 2);
  g2.setSettings({ rounds: 1 });
  await g2.prompt("@beta lanjut");
  const text = out.filter((o) => o.event.kind === "message" && o.event.role === "agent").map((o) => (o.event as { text: string }).text).join("");
  assert.ok(out.some((o) => o.speaker === "m2"), "id anggota tetap m2");
  assert.match(text, /^B: Kamu adalah Beta/, "Beta (tanpa load) menerima penjelasan grup lagi");
  assert.match(text, /rancang tabel/);
  const id = g2.addMember("opencode", "Gama", make({ FAKE_ECHO: "C" }));
  assert.equal(id, "m3", "id anggota baru tidak bentrok");
});
