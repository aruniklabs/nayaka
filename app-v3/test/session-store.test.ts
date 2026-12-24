import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  assert.throws(() => st.save({ ...base, key: "../keluar" }), /Invalid session key/);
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
  assert.ok(events.some((e) => e.kind === "notice" && /reloads the previous conversation/.test(e.text)));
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
    assert.ok(events.some((e) => e.kind === "notice" && /summary of the previous conversation|Summary of the earlier conversation/.test(e.text)));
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
  assert.match(text, /^B: You are Beta/, "Beta (tanpa load) menerima penjelasan grup lagi");
  assert.match(text, /rancang tabel/);
  const id = g2.addMember("opencode", "Gama", make({ FAKE_ECHO: "C" }));
  assert.equal(id, "m3", "id anggota baru tidak bentrok");
});

test("daftar metadata menghitung event dan pembukaan membaca transkrip lama", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-metadata-"));
  const base: SavedSession = {
    version: 1, key: "metadata-1", kind: "single", title: "Judul", createdAt: 1,
    updatedAt: 2, cwd: "/x", agentCwd: "/x", pinned: true,
    transcript: [{ event: { kind: "notice", level: "info", text: "Catatan unik" } }],
  };
  writeFileSync(join(dir, "metadata-1.json"), JSON.stringify(base));
  writeFileSync(join(dir, "broken.json"), "{");
  const store = new SessionStore(dir);
  const list = store.listMetadata();
  assert.equal(list.length, 1);
  assert.equal(list[0].eventCount, 1);
  assert.equal(list[0].pinned, true);
  assert.equal("transcript" in list[0], false);
  assert.deepEqual(store.get(base.key)?.transcript, base.transcript);
  assert.deepEqual(store.searchKeys("CATATAN UNIK"), [base.key]);
});

test("antrean persistensi: saveQueue dan loadQueue menyimpan dan memuat ulang urutan yang sama", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-queue-"));
  const store = new SessionStore(dir);
  const state = {
    items: [
      { id: 1, text: "satu", attachments: [] },
      { id: 2, text: "dua", attachments: ["/tmp/x.png"] },
      { id: 3, text: "terputus", attachments: ["/tmp/y.txt"] },
    ],
    held: 3,
    paused: "Prompt terputus: agent crash.",
    seq: 3,
  };
  store.saveQueue("sesi-abcdefgh", state);
  const loaded = store.loadQueue("sesi-abcdefgh");
  assert.deepEqual(loaded, state);
  assert.equal(loaded?.items.length, 3);
  assert.equal(loaded?.held, 3);
  assert.equal(loaded?.paused, "Prompt terputus: agent crash.");
});

test("antrean persistensi: file rusak tidak menyebabkan crash dan mengembalikan undefined", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-queue-broken-"));
  const store = new SessionStore(dir);
  writeFileSync(join(dir, "sesi-abcdefgh.queue.json"), "{not valid json");
  assert.equal(store.loadQueue("sesi-abcdefgh"), undefined);
});

test("antrean persistensi: file kosong tidak menyebabkan crash dan mengembalikan undefined", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-queue-empty-"));
  const store = new SessionStore(dir);
  writeFileSync(join(dir, "sesi-abcdefgh.queue.json"), "");
  assert.equal(store.loadQueue("sesi-abcdefgh"), undefined);
});

test("antrean persistensi: tidak ada file .tmp yang tertinggal setelah saveQueue", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-queue-tmp-"));
  const store = new SessionStore(dir);
  store.saveQueue("sesi-abcdefgh", { items: [], held: undefined, paused: undefined, seq: 0 });
  const files = readdirSync(dir);
  assert.equal(files.filter((f) => f.endsWith(".tmp")).length, 0, "file .tmp tidak boleh tertinggal: " + JSON.stringify(files));
});

test("antrean persistensi: loadQueue untuk kunci yang tidak ada mengembalikan undefined", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-queue-missing-"));
  const store = new SessionStore(dir);
  assert.equal(store.loadQueue("tidak-ada"), undefined);
});

test("the last cost of a saved session is in the list", () => {
  const store = new SessionStore(mkdtempSync(join(tmpdir(), "sessions-")));
  const cost = { amount: 0.04, currency: "USD" };
  store.save({ version: 1, key: "cost-00001", kind: "single", title: "t", createdAt: 1, updatedAt: 1, cwd: "/x", agentCwd: "/x", transcript: [], cost });
  assert.deepEqual(store.listMetadata()[0].cost, cost);
});

test("recover orphan sessions without replacing saved sessions or accepting truncated files", () => {
  const dir = mkdtempSync(join(tmpdir(), "nayaka-recovery-"));
  const file = join(dir, "recovery1.json");
  const data = { version: 1, key: "recovery1", kind: "single", agentCwd: dir, transcript: [], title: "original" };
  writeFileSync(file + ".tmp", JSON.stringify(data));
  writeFileSync(join(dir, "recovery2.json.tmp"), "{");
  assert.equal(new SessionStore(dir).list()[0].title, "original");
  writeFileSync(file + ".tmp", JSON.stringify({ ...data, title: "replacement" }));
  assert.equal(new SessionStore(dir).list()[0].title, "original");
});

test("pilihan model tersimpan per anggota grup dan dipakai lagi; file lama tanpa pilihan tetap bisa dibuka", async (t) => {
  const st = new SessionStore(mkdtempSync(join(tmpdir(), "sessions-")));
  const ws = { snapshot: async () => null, diff: async () => null };
  const g1 = new GroupSession(() => undefined, () => ws);
  const [a, b] = [make(), make()];
  const ids = [g1.addMember("claude", "Alfa", a), g1.addMember("codex", "Beta", b)];
  await Promise.all([a.start(), b.start()]);
  await g1.setConfigOption(ids[0], "model", "b");
  await g1.setConfigOption(ids[1], "effort", "high");
  const base = { version: 1 as const, title: "g", createdAt: 1, updatedAt: 1, cwd: "/x", agentCwd: "/x", transcript: [] };
  st.save({ ...base, key: "grup-0001", kind: "group", group: g1.snapshot() });
  g1.close();

  const old = structuredClone(st.get("grup-0001")!);
  for (const m of old.group!.members) delete m.config;
  st.save({ ...old, key: "grup-lama1" });

  for (const [key, want] of [["grup-0001", ["b/low/ask", "a/high/ask"]], ["grup-lama1", ["a/low/ask", "a/low/ask"]]] as const) {
    const g = st.get(key)!.group!;
    const events: UiEvent[] = [];
    const g2 = new GroupSession((e) => events.push(e), () => ws);
    t.after(() => g2.close());
    g2.restore(g);
    const members = g.members.map((m) => {
      const s = make();
      g2.restoreMember(m, s);
      return s;
    });
    await Promise.all(members.map((s) => s.start()));
    assert.deepEqual(await Promise.all(members.map(async (s) => (await s.prompt("config?")).response)), want);
    assert.ok(!events.some((e) => e.kind === "notice" && /saved/.test(e.text)));
  }
});

test("pilihan sesi satu agent bertahan lewat file sesi", async (t) => {
  const st = new SessionStore(mkdtempSync(join(tmpdir(), "sessions-")));
  const a = make();
  await a.start();
  await a.setConfigOption("model", "b");
  st.save({ version: 1, key: "tunggal-1", kind: "single", title: "a", createdAt: 1, updatedAt: 1, cwd: "/x", agentCwd: "/x", transcript: [], config: a.configChoices });
  a.close();
  const s = make();
  t.after(() => s.close());
  s.restoreChoices(st.get("tunggal-1")!.config);
  await s.start();
  assert.equal((await s.prompt("config?")).response, "b/low/ask");
});

test("large checkpoints and group log never push the conversation out, and a trimmed one is rebuilt", () => {
  const dir = mkdtempSync(join(tmpdir(), "nyk-trim-"));
  const store = new SessionStore(dir);
  const transcript: SavedItem[] = Array.from({ length: 60 }, (_, i) => ({ event: { kind: "message", role: "user", text: `pesan ${i}` } }));
  const log = transcript.flatMap((_, i) => [{ from: "user", name: "User", text: `pesan ${i}` }, { from: "m1", name: "A", text: `jawab ${i}` }]);
  const group = { layout: "shared" as const, settings: { mode: "discuss" as const, rounds: 1, fixRounds: 1, lead: "m1", judge: "m1" }, nextId: 2, members: [], log: [...log, { from: "m1", name: "A", text: "x".repeat(9_000_000) }] };
  const base: SavedSession = { version: 1, key: "trim-test-1", kind: "group", title: "t", createdAt: 1, updatedAt: 1, cwd: dir, agentCwd: dir, group: group as SavedSession["group"], transcript };
  store.save(base);
  assert.equal(store.get(base.key)!.transcript.length, 60);

  // File yang sudah terlanjur dipotong: hanya ekornya yang tersisa.
  store.save({ ...base, group: { ...base.group!, log }, transcript: [{ event: { kind: "message", role: "agent", text: "jawab 57" }, speaker: "m1" }, ...transcript.slice(58)] });
  const users = () => store.get(base.key)!.transcript.filter((i) => i.event.kind === "message" && i.event.role === "user").map((i) => (i.event as { text: string }).text);
  assert.deepEqual(users(), transcript.map((i) => (i.event as { text: string }).text));
  assert.equal(store.get(base.key)!.transcript.filter((i) => (i.event as { text?: string }).text === "jawab 57").length, 1);
  store.save({ ...base, group: { ...base.group!, log }, transcript: [] });
  assert.equal(users().length, 60);
  rmSync(dir, { recursive: true, force: true });
});

test("recovery keeps thoughts and unfinished answers, is searchable, and leaves a capped history alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "nyk-trim2-"));
  const store = new SessionStore(dir);
  const say = (role: "user" | "agent" | "thought", text: string): SavedItem => ({ event: { kind: "message", role, text } });
  const base: SavedSession = { version: 1, key: "trim-test-2", kind: "single", title: "t", createdAt: 1, updatedAt: 1, cwd: dir, agentCwd: dir,
    history: [{ request: "kata kunci lama", response: "jawaban lama" }], transcript: [say("agent", "jawaban"), say("thought", "pikiran"), say("agent", "belum selesai")] };
  store.save(base);
  const texts = () => store.get(base.key)!.transcript.map((i) => (i.event as { text: string }).text);
  assert.deepEqual(texts(), ["kata kunci lama", "jawaban lama", "pikiran", "belum selesai"]);
  assert.deepEqual(store.searchKeys("kata kunci"), [base.key]);

  // Riwayat hanya memuat giliran terakhir, yang teksnya sama dengan pesan pertama di catatan.
  const full = [say("user", "lanjut"), say("agent", "a"), say("user", "lanjut"), say("agent", "b")];
  store.save({ ...base, history: [{ request: "lanjut", response: "b" }], transcript: full });
  assert.deepEqual(store.get(base.key)!.transcript, full);
  rmSync(dir, { recursive: true, force: true });
});
