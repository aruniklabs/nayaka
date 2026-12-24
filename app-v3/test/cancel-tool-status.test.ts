import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentSession } from "../src/main/agent-session";
import type { UiEvent } from "../src/shared/types";

const FAKE = join(__dirname, "fake-agent.js");

type ToolEvent = Extract<UiEvent, { kind: "tool" }>;

function harness(env: NodeJS.ProcessEnv = {}) {
  const events: UiEvent[] = [];
  const session = new AgentSession(
    { command: process.execPath, args: [FAKE], env: { ...process.env, ...env } },
    tmpdir(),
    "petunjuk login",
    (e) => events.push(e),
  );
  const toolEvents = () => events.filter((e): e is ToolEvent => e.kind === "tool");
  const waitTool = async (id: string, status: string) => {
    for (let i = 0; i < 200; i++) {
      if (toolEvents().some((e) => e.toolCallId === id && e.status === status)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timeout menunggu ${id}=${status}; tool events=${JSON.stringify(toolEvents())}`);
  };
  const lastStatus = (id: string) => toolEvents().filter((e) => e.toolCallId === id).pop()?.status;
  return { session, events, waitTool, lastStatus, toolEvents };
}

test("cancel menutup baris tool yang masih berjalan, tool yang selesai tidak berubah", async (t) => {
  const { session, events, waitTool, lastStatus, toolEvents } = harness();
  t.after(() => session.close());
  await session.start();

  // Fake agent: k1 dikirim in_progress lalu completed, k2 tetap in_progress, lalu menunggu cancel.
  const turn = session.prompt("kerja lalu tunggu");
  await waitTool("k1", "completed");
  await waitTool("k2", "in_progress");
  await session.cancel();
  const res = await turn;

  assert.equal(res.stopReason, "cancelled");
  assert.equal(lastStatus("k1"), "completed", "tool yang sudah selesai tidak boleh berubah");
  assert.equal(lastStatus("k2"), "cancelled", "tool yang masih berjalan ditutup sebagai cancelled");
  assert.ok(
    toolEvents().filter((e) => e.toolCallId === "k1").every((e) => e.status === "in_progress" || e.status === "completed"),
    "tidak ada status akhir lain untuk tool yang sudah selesai",
  );
  assert.ok(events.some((e) => e.kind === "turn_end" && e.stopReason === "cancelled"));
  assert.deepEqual(session.history.at(-1)?.tools, ["Edit src/login.ts (done)", "Jalankan npm test (not finished)"]);
});

test("agent yang mengabaikan Cancel: baris tool tetap ditutup setelah batas waktu", async (t) => {
  // FAKE_CANCEL=ignore: agent tidak pernah menjawab prompt setelah cancel.
  const { session, events, waitTool, lastStatus } = harness({ FAKE_CANCEL: "ignore" });
  session.cancelSettleMs = 300;
  t.after(() => session.close());
  await session.start();

  const turn = session.prompt("kerja lalu tunggu");
  await waitTool("k2", "in_progress");
  await session.cancel();
  // Baris ditutup oleh batas waktu, bukan oleh jawaban agent (yang tidak datang).
  await waitTool("k2", "cancelled");

  assert.equal(lastStatus("k2"), "cancelled");
  assert.ok(
    events.some((e) => e.kind === "notice" && /belum mengonfirmasi berhenti/.test(e.text)),
    "pengguna diberi tahu bahwa agent belum mengonfirmasi",
  );
  assert.equal(session.isBusy, true, "giliran masih berjalan: agent belum menjawab");

  // Giliran berikutnya tidak ikut dibatalkan setelah agent menjawab.
  session.close();
  await turn.catch(() => undefined);
});

test("batas waktu giliran lama tidak menutup tool giliran berikutnya", async (t) => {
  const { session, events, waitTool, toolEvents } = harness({ FAKE_CANCEL: "late", FAKE_CANCEL_MS: "100" });
  session.cancelSettleMs = 2000;
  t.after(() => session.close());
  await session.start();

  const turn = session.prompt("kerja lalu tunggu");
  await waitTool("k2", "in_progress");
  await session.cancel();
  const res = await turn;

  // Agent menjawab cancelled terlambat: k2 dan k3 yang masih terbuka ditutup saat prompt selesai.
  assert.equal(res.stopReason, "cancelled");
  assert.equal(toolEvents().filter((e) => e.toolCallId === "k2").pop()?.status, "cancelled");
  assert.equal(toolEvents().filter((e) => e.toolCallId === "k3").pop()?.status, "cancelled");
  assert.ok(
    !events.some((e) => e.kind === "notice" && /belum mengonfirmasi berhenti/.test(e.text)),
    "batas waktu tidak sempat jalan karena agent menjawab lebih dulu",
  );

  // Giliran berikutnya berjalan normal, bukan dibatalkan.
  const next = await session.prompt("halo");
  assert.equal(next.stopReason, "end_turn");
});
