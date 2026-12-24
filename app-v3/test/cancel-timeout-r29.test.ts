import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentSession } from "../src/main/agent-session";
import type { UiEvent } from "../src/shared/types";

const FAKE = join(__dirname, "fake-agent.js");

type ToolEvent = Extract<UiEvent, { kind: "tool" }>;
const TIMEOUT_NOTICE = /belum mengonfirmasi berhenti/;

function harness(env: NodeJS.ProcessEnv = {}) {
  const events: UiEvent[] = [];
  const session = new AgentSession(
    { command: process.execPath, args: [FAKE], env: { ...process.env, ...env } },
    tmpdir(),
    "petunjuk login",
    (e) => events.push(e),
  );
  const toolEvents = () => events.filter((e): e is ToolEvent => e.kind === "tool");
  const statuses = (id: string) => toolEvents().filter((e) => e.toolCallId === id).map((e) => e.status);
  const lastStatus = (id: string) => statuses(id).pop();
  const waitFor = async (check: () => boolean) => {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timeout; tool events=${JSON.stringify(toolEvents())} notices=${JSON.stringify(events.filter((e) => e.kind === "notice"))}`);
  };
  const waitTool = (id: string, status: string) => waitFor(() => statuses(id).includes(status));
  const timeoutNotices = () => events.filter((e) => e.kind === "notice" && TIMEOUT_NOTICE.test(e.text));
  return { session, events, waitTool, waitFor, lastStatus, statuses, toolEvents, timeoutNotices };
}

/** Agent kooperatif: menjawab Cancel, tidak ada notice batas waktu. */
test("agent kooperatif: baris tool ditutup oleh jawaban agent, tanpa notice batas waktu", async (t) => {
  const { session, waitTool, lastStatus, timeoutNotices } = harness();
  t.after(() => session.close());
  await session.start();

  const turn = session.prompt("kerja lalu tunggu");
  await waitTool("k1", "completed");
  await waitTool("k2", "in_progress");
  await session.cancel();
  const res = await turn;

  assert.equal(res.stopReason, "cancelled");
  assert.equal(lastStatus("k1"), "completed", "tool yang sudah selesai tidak berubah");
  assert.equal(lastStatus("k2"), "cancelled", "tool yang masih berjalan ditutup cancelled");
  assert.equal(timeoutNotices().length, 0, "batas waktu tidak jalan: agent menjawab lebih dulu");
  assert.equal(session.isBusy, false, "agent sudah menjawab: sesi tidak sibuk");
  assert.deepEqual(
    session.history.at(-1)?.tools,
    ["Edit src/login.ts (done)", "Jalankan npm test (not finished)"],
    "riwayat mencatat tool yang belum tuntas",
  );
});

/** Agent mengabaikan Cancel: batas waktu menutup baris, sesi tetap sibuk. */
test("agent mengabaikan Cancel: batas waktu menutup baris, sesi tetap sibuk", async (t) => {
  const { session, waitFor, lastStatus, statuses, timeoutNotices } = harness({ FAKE_CANCEL: "ignore" });
  assert.equal(session.cancelSettleMs, 3000, "batas waktu bawaan 3000 ms");
  session.cancelSettleMs = 300;
  await session.start();

  const turn = session.prompt("kerja lalu tunggu");
  await waitFor(() => statuses("k2").includes("in_progress"));
  await session.cancel();
  await waitFor(() => timeoutNotices().length === 1);

  assert.equal(lastStatus("k2"), "cancelled", "baris ditutup oleh batas waktu, bukan oleh agent");
  assert.equal(session.isBusy, true, "tenggat hanya menutup baris: sesi tetap sibuk sampai agent menjawab");
  assert.deepEqual(session.history, [], "giliran belum selesai, jadi belum masuk riwayat");

  session.close();
  await turn.catch(() => undefined);
});

/** Agent menjawab terlambat, setelah tenggat: notice sekali, lalu giliran selesai. */
test("agent menjawab setelah tenggat: baris ditutup sekali, sesi sibuk sampai jawaban datang", async (t) => {
  const { session, waitFor, lastStatus, statuses, timeoutNotices } = harness({ FAKE_CANCEL: "late", FAKE_CANCEL_MS: "1200" });
  session.cancelSettleMs = 300;
  t.after(() => session.close());
  await session.start();

  const turn = session.prompt("kerja lalu tunggu");
  await waitFor(() => statuses("k2").includes("in_progress"));
  await session.cancel();
  await waitFor(() => timeoutNotices().length === 1);

  assert.equal(lastStatus("k2"), "cancelled", "baris ditutup oleh batas waktu");
  assert.equal(session.isBusy, true, "agent belum menjawab: sesi masih sibuk setelah tenggat");

  const res = await turn;
  assert.equal(res.stopReason, "cancelled", "jawaban agent yang terlambat tetap dipakai");
  assert.equal(statuses("k2").filter((s) => s === "cancelled").length, 1, "penutupan idempoten: tidak ada cancelled ganda");
  assert.equal(lastStatus("k3"), "cancelled", "tool yang dibuka agent setelah tenggat ikut ditutup");
  assert.equal(timeoutNotices().length, 1, "notice hanya sekali");
  assert.equal(session.isBusy, false, "setelah jawaban datang, sesi tidak sibuk");
});

/** Giliran berikutnya tidak terkena timer giliran lama. */
test("giliran berikutnya tidak terkena timer Cancel giliran lama", async (t) => {
  const { session, waitFor, statuses, timeoutNotices, toolEvents } = harness({ FAKE_CANCEL: "late", FAKE_CANCEL_MS: "600" });
  session.cancelSettleMs = 300;
  t.after(() => session.close());
  await session.start();

  const turn = session.prompt("kerja lalu tunggu");
  await waitFor(() => statuses("k2").includes("in_progress"));
  await session.cancel();
  await waitFor(() => timeoutNotices().length === 1);
  await turn;

  // Tunggu melewati sisa timer lama, lalu pastikan tidak ada efek susulan.
  const toolsAfterTurn = toolEvents().length;
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(toolEvents().length, toolsAfterTurn, "tidak ada event tool susulan dari timer lama");
  assert.equal(timeoutNotices().length, 1, "tidak ada notice susulan dari timer lama");

  const next = await session.prompt("halo");
  assert.equal(next.stopReason, "end_turn", "giliran berikutnya berjalan normal, bukan dibatalkan");
});

/** Cancel tanpa giliran berjalan tidak memasang timer. */
test("Cancel saat sesi tidak sibuk tidak memasang timer susulan", async (t) => {
  const { session, timeoutNotices } = harness();
  session.cancelSettleMs = 200;
  t.after(() => session.close());
  await session.start();

  await session.cancel();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(timeoutNotices().length, 0, "tidak ada notice ketika tidak ada giliran berjalan");
});
