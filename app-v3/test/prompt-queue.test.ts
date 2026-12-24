import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentSession } from "../src/main/agent-session";
import { PromptQueue } from "../src/main/prompt-queue";
import type { UiEvent } from "../src/shared/types";

function setup(opts: { overBudget?: () => boolean; fail?: string } = {}) {
  const sent: string[] = [];
  const events: UiEvent[] = [];
  const errors: string[] = [];
  let busy = false;
  let release: (() => void) | null = null;
  const q = new PromptQueue({
    run: async (text) => {
      busy = true;
      sent.push(text);
      if (text === opts.fail) {
        busy = false;
        throw new Error("gagal");
      }
      await new Promise<void>((r) => (release = r));
      busy = false;
    },
    canRun: () => !busy,
    overBudget: opts.overBudget ?? (() => false),
    emit: (e) => events.push(e),
    failed: (err) => errors.push(String(err)),
  });
  const finishTurn = async () => {
    const r = release;
    release = null;
    r?.();
    await new Promise((res) => setTimeout(res, 5));
  };
  return { q, sent, events, errors, finishTurn, setBusy: (b: boolean) => (busy = b) };
}

const lastQueue = (events: UiEvent[]) => events.filter((e) => e.kind === "queue").pop() as Extract<UiEvent, { kind: "queue" }>;

test("antrean: pesan menunggu giliran berjalan selesai, lalu dikirim satu per satu sesuai urutan", async () => {
  const { q, sent, events, finishTurn, setBusy } = setup();
  setBusy(true); // agent sedang mengerjakan pesan lain
  q.add("satu", []);
  q.add("dua", ["/tmp/x/gambar.png"]);
  assert.deepEqual(sent, []);
  assert.deepEqual(lastQueue(events).items.map((i) => [i.text, i.attachments]), [["satu", []], ["dua", ["gambar.png"]]]);
  setBusy(false);
  void q.drain();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sent, ["satu"]);
  await finishTurn();
  assert.deepEqual(sent, ["satu", "dua"]);
  await finishTurn();
  assert.equal(q.size, 0);
});

test("antrean: dijeda setelah Hentikan, dilanjutkan manual; kirim sekarang memindahkan ke depan", async () => {
  const { q, sent, events, finishTurn } = setup();
  q.add("a", []);
  await new Promise((r) => setTimeout(r, 5));
  q.add("b", []);
  q.add("c", []);
  q.pause("dihentikan");
  await finishTurn();
  assert.deepEqual(sent, ["a"], "tidak berlanjut selama dijeda");
  assert.equal(lastQueue(events).paused, true);
  q.moveToFront(lastQueue(events).items[1].id); // "c"
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sent, ["a", "c"]);
  q.remove(lastQueue(events).items[0].id); // "b"
  await finishTurn();
  assert.deepEqual(sent, ["a", "c"]);
  assert.equal(q.size, 0);
  q.pause("tidak berpengaruh kalau kosong");
  assert.equal(q.isPaused, false);
});

test("antrean: batas biaya menjeda; pesan yang gagal dilaporkan lalu antrean lanjut; batas jumlah", async () => {
  let over = true;
  const { q, sent, errors, events, finishTurn } = setup({ overBudget: () => over, fail: "rusak" });
  q.add("x", []);
  assert.deepEqual(sent, []);
  assert.match(lastQueue(events).reason ?? "", /Daily cost limit/);
  over = false;
  q.remove(lastQueue(events).items[0].id);
  q.add("rusak", []);
  q.resume();
  q.add("y", []);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sent, ["rusak", "y"]);
  assert.equal(errors.length, 1);
  await finishTurn();
  for (let i = 0; i < 20; i++) setup().q.add(`p${i}`, []);
  const full = setup();
  full.setBusy(true);
  for (let i = 0; i < 20; i++) full.q.add(`p${i}`, []);
  assert.throws(() => full.q.add("kelebihan", []), /at most/);
  assert.throws(() => full.q.add("  ", []), /empty/);
});

test("sisipkan saat bekerja: pesan masuk ke giliran yang berjalan dan tercatat di riwayat", async (t) => {
  const events: UiEvent[] = [];
  const s = new AgentSession({ command: process.execPath, args: [join(__dirname, "fake-agent.js")], env: { ...process.env, FAKE_STEER: "1" } }, tmpdir(), "", (e) => events.push(e));
  t.after(() => s.close());
  await s.start();
  assert.equal(s.supportsSteer, true);
  assert.ok(events.some((e) => e.kind === "caps" && e.steer));
  assert.equal(await s.steer("halo"), "idle", "tidak ada giliran berjalan");
  const running = s.prompt("tunggu");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await s.steer("pakai TypeScript"), "injected");
  const res = await running;
  assert.equal(res.stopReason, "end_turn");
  assert.match(res.response, /sisipan: pakai TypeScript/);
  assert.ok(events.some((e) => e.kind === "message" && e.role === "user" && e.steered && e.text === "pakai TypeScript"));
  assert.match(s.history[s.history.length - 1].request, /tunggu\n\[Extra message while the agent was working\] pakai TypeScript/);

  const plain = new AgentSession({ command: process.execPath, args: [join(__dirname, "fake-agent.js")], env: { ...process.env } }, tmpdir(), "", () => undefined);
  t.after(() => plain.close());
  await plain.start();
  assert.equal(plain.supportsSteer, false);
  await assert.rejects(plain.steer("x"), /does not support/);
});

test("antrean: prompt terputus ditahan paling depan; hanya dikirim ulang atau dibatalkan lewat perintah eksplisit", async () => {
  const { q, sent, events, finishTurn } = setup();
  q.add("antre", []);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sent, ["antre"]);
  const held = q.hold("terputus", ["/tmp/x/a.txt"], "Prompt terputus: agent berhenti mendadak.");
  q.add("berikutnya", []);
  await finishTurn();
  void q.drain();
  q.resume(); // pesan biasa / Lanjutkan tidak melepas prompt terputus
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sent, ["antre"], "tidak ada kiriman ulang otomatis");
  assert.deepEqual(lastQueue(events).items.map((i) => i.text), ["terputus", "berikutnya"]);
  assert.equal(lastQueue(events).paused, true);
  assert.match(lastQueue(events).reason ?? "", /terputus/);
  assert.throws(() => q.moveToFront(lastQueue(events).items[1].id), /interrupted/);

  q.moveToFront(held.id); // kirim ulang
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sent, ["antre", "terputus"]);
  await finishTurn();
  assert.deepEqual(sent, ["antre", "terputus", "berikutnya"]);
  await finishTurn();

  const again = q.hold("batal", [], "Prompt terputus: koneksi putus.");
  q.add("sisa", []);
  q.remove(again.id); // batal
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sent, ["antre", "terputus", "berikutnya"], "batal tidak mengirim apa pun");
  assert.equal(lastQueue(events).paused, true, "sisa antrean tetap menunggu Lanjutkan");
  q.resume();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sent.at(-1), "sisa");
  await finishTurn();
});

test("antrean menandai hanya prompt terputus dan mempertahankan alasannya", () => {
  const { q, events, setBusy } = setup();
  setBusy(true);
  const queued = q.add("pesan baru", []);
  const held = q.hold("prompt terputus", ["/tmp/fixture.txt"], "Koneksi putus");
  q.pause("Alasan dari aksi lain");
  q.resume();
  assert.deepEqual(lastQueue(events), {
    kind: "queue",
    paused: true,
    reason: "Koneksi putus",
    items: [
      { id: held.id, text: "prompt terputus", attachments: ["fixture.txt"], held: true },
      { id: queued.id, text: "pesan baru", attachments: [] },
    ],
  });
  q.remove(held.id);
  assert.equal(lastQueue(events).items[0].held, undefined);
  assert.equal(lastQueue(events).paused, true);
});

test("antrean persistensi: saveState dan restoreState mempertahankan urutan, held, dan paused", () => {
  const { q, events, setBusy } = setup();
  setBusy(true);
  q.add("satu", []);
  q.add("dua", []);
  const held = q.hold("terputus", ["/tmp/a.txt"], "Agent crash.");
  const state = q.saveState();

  const q2 = new PromptQueue({
    run: async () => {},
    canRun: () => true,
    overBudget: () => false,
    emit: () => {},
    failed: () => {},
  });
  q2.restoreState(state);

  assert.deepEqual(q2.saveState().items.map((i) => i.text), ["terputus", "satu", "dua"]);
  assert.equal(q2.hasHeld, true);
  assert.equal(q2.isHeld(held.id), true);
  assert.equal(q2.isPaused, true);
  assert.equal(q2.saveState().paused, "Agent crash.");
  assert.equal(q2.saveState().seq, state.seq);
});

test("antrean persistensi: restoreState ke antrean kosong tidak memunculkan held palsu", () => {
  const { q, setBusy } = setup();
  setBusy(true);
  q.add("satu", []);
  const state = q.saveState();

  const q2 = new PromptQueue({
    run: async () => {},
    canRun: () => true,
    overBudget: () => false,
    emit: () => {},
    failed: () => {},
  });
  q2.restoreState(state);

  assert.equal(q2.hasHeld, false);
  assert.equal(q2.isPaused, false);
  assert.deepEqual(q2.saveState().items.map((i) => i.text), ["satu"]);
});

test("antrean persistensi: saveState mengembalikan salinan, tidak referensi internal", () => {
  const { q, setBusy } = setup();
  setBusy(true);
  const added = q.add("satu", []);
  const state = q.saveState();
  state.items[0].text = "diubah";
  assert.equal(q.find(added.id)?.text, "satu");
});

test("antrean persistensi: prompt yang sedang dikirim saat berhenti dipulihkan sebagai ditahan", async () => {
  const { q } = setup();
  q.add("sedang jalan", []);
  await new Promise((r) => setTimeout(r, 5));
  const state = q.saveState();
  assert.equal(state.running?.text, "sedang jalan");

  const q2 = new PromptQueue({
    run: async () => {},
    canRun: () => true,
    overBudget: () => false,
    emit: () => {},
    failed: () => {},
  });
  q2.restoreState(state);
  assert.equal(q2.hasHeld, true);
  assert.equal(q2.isPaused, true);
  assert.equal(q2.saveState().items[0].text, "sedang jalan");
  assert.equal(q2.saveState().running, undefined);
});

test("a lone active prompt keeps the queue eligible for persistence until completion", () => {
  const { q } = setup();
  assert.equal(q.hasPendingWork, false);
  q.beginExternal("wait", []);
  assert.equal(q.size, 0);
  assert.equal(q.hasHeld, false);
  assert.equal(q.hasPendingWork, true);
  assert.equal(q.saveState().running?.text, "wait");
  q.endExternal();
  assert.equal(q.hasPendingWork, false);
});
