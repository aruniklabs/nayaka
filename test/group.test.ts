import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentSession } from "../src/main/agent-session";
import { GroupSession, parseVerdict, type GroupWorkspace } from "../src/main/group-session";
import type { AgentId, UiEvent } from "../src/shared/types";

const FAKE = join(__dirname, "fake-agent.js");

interface Seen {
  event: UiEvent;
  speaker?: string;
}

function agent(name: string, extra: NodeJS.ProcessEnv = {}): AgentSession {
  return new AgentSession(
    { command: process.execPath, args: [FAKE], env: { ...process.env, FAKE_ECHO: name, ...extra } },
    tmpdir(),
    "",
    () => undefined,
  );
}

function harness(workspace: GroupWorkspace = { snapshot: async () => null, diff: async () => null }) {
  const seen: Seen[] = [];
  const group = new GroupSession((event, speaker) => seen.push({ event, speaker }), () => workspace);
  return { group, seen };
}

/** Jawaban lengkap tiap giliran, urut: [id anggota, teks]. */
function replies(seen: Seen[]): [string, string][] {
  const out: [string, string][] = [];
  let last: string | undefined;
  for (const s of seen) {
    if (s.event.kind === "message" && s.event.role === "agent") {
      if (s.speaker === last && out.length) out[out.length - 1][1] += s.event.text;
      else out.push([s.speaker ?? "", s.event.text]);
      last = s.speaker;
    } else if (s.event.kind === "turn_end") {
      last = undefined;
    }
  }
  return out;
}

async function waitReady(group: GroupSession, seen: Seen[], count: number): Promise<void> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const last = [...seen].reverse().find((s) => s.event.kind === "group");
    if (last && last.event.kind === "group" && last.event.members.filter((m) => m.state === "ready").length === count) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("anggota grup tidak siap");
}

function add(group: GroupSession, id: AgentId, name: string, s: AgentSession): string {
  const m = group.addMember(id, name, s);
  void s.start();
  return m;
}

test("keputusan pemeriksa dibaca dari baris terakhir", () => {
  assert.equal(parseVerdict("ok\nKEPUTUSAN: LULUS"), "pass");
  assert.equal(parseVerdict("**KEPUTUSAN:** PERLU PERBAIKAN"), "fix");
  assert.equal(parseVerdict("KEPUTUSAN: PERLU PERBAIKAN\n...\nKEPUTUSAN: LULUS"), "pass");
  assert.equal(parseVerdict("tidak ada"), "none");
});

test("diskusi: tiap agent membaca jawaban agent lain, pesan pengguna tampil sekali", async (t) => {
  const { group, seen } = harness();
  t.after(() => group.close());
  const a = add(group, "claude", "Alfa", agent("A"));
  const b = add(group, "codex", "Beta", agent("B"));
  await waitReady(group, seen, 2);

  await group.prompt("halo semua");
  const r = replies(seen);
  assert.deepEqual(r.map(([who]) => who), [a, b]);
  assert.match(r[0][1], /Kamu adalah Alfa/);
  assert.match(r[0][1], /dari="Pengguna">\nhalo semua/);
  assert.match(r[1][1], /dari="Alfa"/, "Beta membaca jawaban Alfa");
  assert.equal(seen.filter((s) => s.event.kind === "message" && s.event.role === "user").length, 1);

  seen.length = 0;
  await group.prompt("lanjut");
  const r2 = replies(seen);
  assert.ok(!r2[0][1].startsWith("A: Kamu adalah"), "penjelasan grup hanya sekali");
  assert.match(r2[0][1], /dari="Beta"/, "Alfa membaca jawaban Beta dari putaran lalu");
  assert.doesNotMatch(r2[0][1], /^<pesan dari="Alfa"/m, "jawaban sendiri tidak diulang");
  assert.ok(seen.some((s) => s.event.kind === "state" && s.event.state === "busy"));
  const lastState = seen.filter((x) => x.event.kind === "state").pop()!.event;
  assert.deepEqual(lastState, { kind: "state", state: "ready" });
});

test("@nama: hanya agent yang disebut yang menjawab", async (t) => {
  const { group, seen } = harness();
  t.after(() => group.close());
  add(group, "claude", "Claude Code", agent("A"));
  const b = add(group, "codex", "Codex", agent("B"));
  await waitReady(group, seen, 2);
  assert.deepEqual(group.mentioned("tolong @codex cek"), [b]);
  assert.deepEqual(group.mentioned("@claude dan @Codex"), ["m1", "m2"]);
  await group.prompt("@Codex lanjutkan");
  assert.deepEqual(replies(seen).map(([who]) => who), [b]);
  assert.match(replies(seen)[0][1], /menyebutmu langsung/);
});

test("kerjakan & periksa: pemeriksa menerima diff, pelaksana memperbaiki, lalu diperiksa ulang", async (t) => {
  const calls: (string | null)[] = [];
  const { group, seen } = harness({
    snapshot: async () => "tree-awal",
    diff: async (since) => {
      calls.push(since);
      return "diff --git a/x b/x\n+baris baru";
    },
  });
  t.after(() => group.close());
  const a = add(group, "claude", "Alfa", agent("A"));
  const b = add(group, "codex", "Beta", agent("B", { FAKE_VERDICTS: "fix,pass" }));
  await waitReady(group, seen, 2);
  group.setSettings({ mode: "review", fixRounds: 1, lead: a });

  await group.prompt("buat fitur x");
  const r = replies(seen);
  assert.deepEqual(r.map(([who]) => who), [a, b, a, b]);
  assert.match(r[0][1], /Kamu pelaksana/);
  assert.match(r[2][1], /Pemeriksa menulis temuan/);
  assert.match(r[2][1], /PERLU PERBAIKAN/, "pelaksana membaca temuan pemeriksa");
  assert.deepEqual(calls, ["tree-awal", "tree-awal"]);
  const steps = seen.filter((s) => s.event.kind === "step").map((s) => (s.event as { text: string }).text);
  assert.ok(steps.some((x) => /Beta memeriksa pekerjaan Alfa/.test(x)));
  assert.match(steps[steps.length - 1], /LULUS/);
});

test("kerjakan & periksa berhenti setelah batas perbaikan", async (t) => {
  const { group, seen } = harness();
  t.after(() => group.close());
  add(group, "claude", "Alfa", agent("A"));
  add(group, "codex", "Beta", agent("B", { FAKE_VERDICTS: "fix" }));
  await waitReady(group, seen, 2);
  group.setSettings({ mode: "review", fixRounds: 0 });
  await group.prompt("buat");
  assert.equal(replies(seen).length, 2);
  const last = seen.filter((s) => s.event.kind === "step").pop()!.event as { text: string; tone: string };
  assert.equal(last.tone, "warn");
  assert.match(last.text, /Masih ada temuan dari Beta/);
});

test("sesi satu agent diajak bergabung: riwayatnya diteruskan ke agent baru", async (t) => {
  const solo = agent("A");
  const events: UiEvent[] = [];
  solo.setEmit((e) => events.push(e));
  await solo.start();
  const res = await solo.prompt("rancang tabel user");
  assert.equal(res.stopReason, "end_turn");
  assert.equal(solo.history.length, 1);

  const { group, seen } = harness();
  t.after(() => group.close());
  const a = group.addMember("claude", "Alfa", solo);
  const b = add(group, "codex", "Beta", agent("B"));
  await waitReady(group, seen, 2);
  await group.prompt("@beta periksa rancangan tadi");
  const r = replies(seen);
  assert.deepEqual(r.map(([who]) => who), [b]);
  assert.match(r[0][1], /Percakapan grup sejauh ini/);
  assert.match(r[0][1], /rancang tabel user/);
  assert.match(r[0][1], /dari="Alfa"/);

  seen.length = 0;
  await group.prompt("@alfa tanggapi");
  const r2 = replies(seen);
  assert.deepEqual(r2.map(([who]) => who), [a]);
  assert.doesNotMatch(r2[0][1], /^<pesan dari="Pengguna">\nrancang tabel user/m, "Alfa sudah tahu riwayatnya sendiri");
  assert.match(r2[0][1], /‹\/pesan>/, "tag penutup di dalam pesan agent lain dinetralkan");
});

test("pengaturan grup divalidasi; anggota sama ditolak", async (t) => {
  const { group } = harness();
  t.after(() => group.close());
  const s = agent("A");
  group.addMember("claude", "Alfa", s);
  assert.throws(() => group.addMember("claude", "Alfa", agent("A")), /sudah ada/);
  assert.throws(() => group.setSettings({ rounds: 5 }), /1 sampai 3/);
  assert.throws(() => group.setSettings({ lead: "m9" }), /tidak ditemukan/);
  assert.throws(() => group.answerPermission("m9:1", null), /tidak ditemukan/);
});

test("otomatis: router memilih satu agent dan alasannya ditampilkan", async (t) => {
  const seen: Seen[] = [];
  const calls: string[] = [];
  const group = new GroupSession(
    (event, speaker) => seen.push({ event, speaker }),
    () => ({ snapshot: async () => null, diff: async () => null }),
    "shared",
    (text, members) => {
      calls.push(text);
      const m = members.find((x) => x.agentId === "codex")!;
      return { id: m.id, reason: "uji" };
    },
  );
  t.after(() => group.close());
  add(group, "claude", "Alfa", agent("A"));
  const b = add(group, "codex", "Beta", agent("B"));
  await waitReady(group, seen, 2);
  group.setSettings({ mode: "auto" });
  await group.prompt("tolong periksa");
  assert.deepEqual(calls, ["tolong periksa"]);
  assert.deepEqual(replies(seen).map(([who]) => who), [b]);
  assert.match(replies(seen)[0][1], /Aplikasi memilihmu/);
  assert.ok(seen.some((s) => s.event.kind === "step" && /Dipilih Beta: uji/.test(s.event.text)));
});

test("paralel: semua agent bekerja bersamaan di salinannya, pembanding memilih hasil", async (t) => {
  const seen: Seen[] = [];
  const snaps: string[] = [];
  const group = new GroupSession(
    (event, speaker) => seen.push({ event, speaker }),
    (id) => ({
      snapshot: async () => {
        snaps.push(id);
        return `awal-${id}`;
      },
      diff: async (since) => `diff dari ${id} sejak ${since}`,
    }),
    "separate",
  );
  t.after(() => group.close());
  assert.equal(group.settings.mode, "parallel");
  assert.throws(() => group.setSettings({ mode: "review" }), /folder yang sama/);
  const a = add(group, "claude", "Alfa", agent("A", { FAKE_DELAY: "300", FAKE_PICK: "Beta" }));
  const b = add(group, "codex", "Beta", agent("B", { FAKE_DELAY: "300" }));
  await waitReady(group, seen, 2);
  group.setSettings({ judge: a });

  const started = Date.now();
  await group.prompt("buat fitur");
  const r = replies(seen);
  // Dua giliran paralel (masing-masing 300 ms) lalu satu giliran pembanding (300 ms): jauh di bawah 4 x 300 ms.
  assert.ok(Date.now() - started < 1150, `terlalu lama: ${Date.now() - started} ms`);
  assert.deepEqual(new Set(r.slice(0, 2).map(([who]) => who)), new Set([a, b]));
  assert.ok(!r[0][1].includes("dari=\"Beta\"") && !r[1][1].includes("dari=\"Alfa\""), "agent paralel tidak saling melihat jawaban");
  assert.deepEqual(r[2][0], a, "pembanding menjawab terakhir");
  assert.match(r[2][1], /PILIHAN: Beta/);
  assert.deepEqual(snaps.sort(), [a, b].sort());
  const steps = seen.filter((s) => s.event.kind === "step").map((s) => (s.event as { text: string }).text);
  assert.match(steps[steps.length - 1], /Saran Alfa: pakai hasil Beta/);
});

test("pilihan pembanding dibaca dari baris terakhir", async () => {
  const { parseChoice } = await import("../src/main/group-session");
  assert.equal(parseChoice("PILIHAN: Codex", ["Claude Code", "Codex"]), "Codex");
  assert.equal(parseChoice("**PILIHAN:** claude code.", ["Claude Code", "Codex"]), "Claude Code");
  assert.equal(parseChoice("PILIHAN: Codex\nlalu\nPILIHAN: Claude", ["Claude Code", "Codex"]), "Claude Code");
  assert.equal(parseChoice("tanpa pilihan", ["Codex"]), null);
});

test("anggota dijalankan ulang: sesi baru menerima seluruh percakapan grup", async (t) => {
  const { group, seen } = harness();
  t.after(() => group.close());
  const a = add(group, "claude", "Alfa", agent("A"));
  add(group, "codex", "Beta", agent("B"));
  await waitReady(group, seen, 2);
  await group.prompt("rancang tabel");
  const fresh = agent("A");
  group.replaceMember(a, fresh);
  void fresh.start();
  await waitReady(group, seen, 2);
  seen.length = 0;
  await group.prompt("@alfa lanjut");
  const r = replies(seen);
  assert.deepEqual(r.map(([who]) => who), [a]);
  assert.match(r[0][1], /^A: Kamu adalah Alfa/, "penjelasan grup diulang untuk sesi baru");
  assert.match(r[0][1], /Percakapan grup sejauh ini/);
  assert.match(r[0][1], /^<pesan dari="Pengguna">\nrancang tabel/m);
});

test("koordinator: rencana dibagi ke agent, pekerja mengerjakan tugasnya, lalu koordinator merangkum", async (t) => {
  const { group, seen } = harness({ snapshot: async () => "awal", diff: async () => "diff --git a/y b/y\n+isi" });
  t.after(() => group.close());
  const plan = JSON.stringify([{ untuk: "Beta", tugas: "Buat migrasi tabel invoice" }, { untuk: "Alfa", tugas: "Tulis tes nomor invoice" }]);
  const a = add(group, "claude", "Alfa", agent("A", { FAKE_PLAN: plan }));
  const b = add(group, "codex", "Beta", agent("B"));
  await waitReady(group, seen, 2);
  group.setSettings({ mode: "coordinator", lead: a });

  await group.prompt("buat modul invoice");
  const r = replies(seen);
  assert.deepEqual(r.map(([who]) => who), [a, b, a, a], "rencana, tugas Beta, tugas Alfa, rangkuman");
  assert.match(r[1][1], /Buat migrasi tabel invoice/);
  assert.match(r[2][1], /Tulis tes nomor invoice/);
  assert.match(r[3][1], /Semua tugas sudah dikerjakan/);
  const steps = seen.filter((s) => s.event.kind === "step").map((s) => (s.event as { text: string }).text);
  assert.ok(steps.some((x) => /Tugas 1 untuk Beta/.test(x)));
  assert.match(steps[steps.length - 1], /koordinator selesai/i);
});
