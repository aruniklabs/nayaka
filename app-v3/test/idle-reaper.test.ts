import { EventEmitter, once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn as spawnPty } from "@lydell/node-pty";
import { PtySession } from "../src/main/pty-session";
import { AgentSession } from "../src/main/agent-session";
import { AGENT_IDLE_MS } from "../src/main/idle-reaper";
import type { UiEvent } from "../src/shared/types";

async function harness(t: TestContext, saveSucceeds = () => true) {
  const events: UiEvent[] = [];
  const snapshots: { id?: string; requests: string[] }[] = [];
  let onPermission: () => void;
  const permission = new Promise<void>((resolve) => { onPermission = resolve; });
  const session = new AgentSession(
    { command: process.execPath, args: [join(__dirname, "fake-agent.js")], env: { ...process.env, FAKE_LOAD: "1" } },
    tmpdir(),
    "",
    (event) => {
      events.push(event);
      if (event.kind === "permission") onPermission();
    },
    [],
    undefined,
    () => {
      snapshots.push({ id: session.acpSessionId, requests: session.history.map((turn) => turn.request) });
      return saveSucceeds();
    },
  );
  t.after(() => session.close());
  session.resumeFrom("lama-1", []);
  await session.start();
  assert.ok(session.isReady);
  return { session, events, snapshots, permission };
}

test("agent idle menyimpan snapshot, berhenti, lalu load sebelum satu prompt baru", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { session, snapshots, events } = await harness(t);
  await session.prompt("pertama");
  const child = Reflect.get(session, "child");
  const exited = once(child, "exit");
  t.mock.timers.tick(AGENT_IDLE_MS - 1);
  assert.equal(snapshots.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(snapshots, [{ id: "lama-1", requests: ["pertama"] }]);
  await exited;
  assert.equal(session.isReady, true);
  assert.equal(session.acpSessionId, "lama-1");
  assert.equal(events.filter((event) => event.kind === "state" && event.state === "closed").length, 0);

  const from = events.length;
  const next = session.prompt("kedua");
  await assert.rejects(session.prompt("duplikat"), /still working/);
  assert.equal((await next).stopReason, "end_turn");
  assert.ok(session.loadedPrevious);
  const wakeEvents = events.slice(from);
  const load = wakeEvents.findIndex((event) => event.kind === "notice" && event.text.includes("reloads the previous conversation"));
  const prompt = wakeEvents.findIndex((event) => event.kind === "message" && event.role === "user");
  assert.ok(load >= 0 && load < prompt);
  assert.equal(wakeEvents.filter((event) => event.kind === "turn_end").length, 1);
  assert.deepEqual(session.history.map((turn) => turn.request), ["pertama", "kedua"]);
});

test("giliran aktif dan izin tertunda mencegah tidur", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { session, snapshots, events, permission } = await harness(t);
  const pending = session.prompt("minta izin");
  t.mock.timers.tick(AGENT_IDLE_MS);
  assert.equal(snapshots.length, 0);
  await permission;
  t.mock.timers.tick(AGENT_IDLE_MS);
  assert.equal(snapshots.length, 0);
  const request = events.find((event) => event.kind === "permission");
  assert.ok(request?.kind === "permission");
  session.answerPermission(request.requestId, "ok");
  assert.match((await pending).response, /izin:ok/);
  t.mock.timers.tick(AGENT_IDLE_MS - 1);
  assert.equal(snapshots.length, 0);
  t.mock.timers.tick(1);
  assert.equal(snapshots.length, 1);
});

test("gagal menyimpan snapshot membiarkan agent hidup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { session, snapshots, events } = await harness(t, () => false);
  const child = Reflect.get(session, "child");
  t.mock.timers.tick(AGENT_IDLE_MS);
  assert.equal(snapshots.length, 1);
  assert.equal(Reflect.get(session, "child"), child);
  await session.prompt("tetap hidup");
  assert.equal(events.filter((event) => event.kind === "state" && event.state === "starting").length, 1);
});

test("PTY aktif tetap menerima ketikan setelah agen ACP lain tidur", { timeout: 15000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { session } = await harness(t);
  const output = new EventEmitter();
  let transcript = "";
  const terminal = new PtySession(
    { command: process.execPath, args: ["-e", "process.stdin.on('data', d => console.log('diterima:' + d.toString().trim())); console.log('siap')"], env: process.env },
    tmpdir(),
    (chunk) => {
      transcript += chunk;
      if (transcript.includes("siap")) output.emit("ready");
      if (transcript.includes("diterima:halo")) output.emit("reply");
    },
    () => {},
    spawnPty,
  );
  t.after(() => terminal.close());
  const ready = once(output, "ready");
  terminal.resize(80, 24);
  await ready;
  const exited = once(Reflect.get(session, "child"), "exit");
  t.mock.timers.tick(AGENT_IDLE_MS);
  await exited;
  const reply = once(output, "reply");
  terminal.write("halo\r");
  await reply;
  assert.ok(terminal.isRunning);
});
