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
  assert.match(lastQueue(events).reason ?? "", /Batas biaya/);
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
  assert.throws(() => full.q.add("kelebihan", []), /paling banyak/);
  assert.throws(() => full.q.add("  ", []), /kosong/);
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
  assert.match(s.history[s.history.length - 1].request, /tunggu\n\[Pesan tambahan saat agent bekerja\] pakai TypeScript/);

  const plain = new AgentSession({ command: process.execPath, args: [join(__dirname, "fake-agent.js")], env: { ...process.env } }, tmpdir(), "", () => undefined);
  t.after(() => plain.close());
  await plain.start();
  assert.equal(plain.supportsSteer, false);
  await assert.rejects(plain.steer("x"), /tidak mendukung/);
});
