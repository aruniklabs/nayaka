import assert from "node:assert/strict";
import test from "node:test";
import { ResponseWait } from "../src/renderer/response-wait";
import type { SessionState, UiEvent } from "../src/shared/types";

function fixture() {
  let now = 0;
  const wait = new ResponseWait(() => now);
  return {
    wait,
    advance: (ms: number) => { now += ms; },
    expect: (seconds?: number) => assert.deepEqual([...wait.overdue(false)], seconds === undefined ? [] : [["", seconds]]),
  };
}

test("warns at 60 seconds of busy silence and reports elapsed time", () => {
  const f = fixture();
  f.advance(100_000);
  f.expect();
  f.wait.update({ kind: "state", state: "busy" });
  f.advance(59_999);
  f.expect();
  f.advance(1);
  f.expect(60);
  f.advance(3400);
  f.expect(63);
});

test("messages, thoughts and tool events reset silence; unrelated events do not", () => {
  const f = fixture();
  f.wait.update({ kind: "state", state: "busy" });
  const activity: UiEvent[] = [
    { kind: "message", role: "agent", text: "hello" },
    { kind: "message", role: "thought", text: "thinking" },
    { kind: "tool", toolCallId: "tool", status: "completed" },
  ];
  for (const event of activity) {
    f.advance(60_000);
    f.expect(60);
    f.wait.update({ kind: "log", text: "retrying" });
    f.expect(60);
    f.wait.update(event);
    f.expect();
  }
});

test("waits for all permissions and running tools to settle before starting a fresh timeout", () => {
  const f = fixture();
  f.wait.update({ kind: "state", state: "busy" });
  f.advance(60_000);
  f.expect(60);
  for (const id of ["a", "b"]) {
    f.wait.update({ kind: "permission", requestId: id, title: "Allow?", options: [] });
    f.wait.update({ kind: "tool", toolCallId: id, status: id === "a" ? "in_progress" : undefined });
  }
  f.advance(120_000);
  f.expect();
  f.wait.update({ kind: "permission_closed", requestId: "a" });
  f.wait.update({ kind: "tool", toolCallId: "a", status: "failed" });
  f.advance(120_000);
  f.expect();
  f.wait.update({ kind: "tool", toolCallId: "b", status: "cancelled" });
  f.advance(120_000);
  f.expect();
  f.wait.update({ kind: "permission_closed", requestId: "b" });
  f.wait.update({ kind: "tool", toolCallId: "b", title: "Final result" });
  f.advance(59_999);
  f.expect();
  f.advance(1);
  f.expect(60);
});

test("turn completion, cancellation and session closure clear the status", () => {
  const f = fixture();
  const endings = [
    () => f.wait.update({ kind: "turn_end", stopReason: "end_turn" }),
    () => f.wait.cancel(),
    () => f.wait.update({ kind: "state", state: "closed" }),
  ];
  for (const finish of endings) {
    f.wait.update({ kind: "state", state: "busy" });
    f.advance(60_000);
    f.expect(60);
    finish();
    f.expect();
    f.advance(60_000);
    f.expect();
    f.wait.update({ kind: "state", state: "ready" });
  }
});

test("group timing follows working members independently", () => {
  const { wait, advance } = fixture();
  const group = (first: SessionState, second: SessionState) => wait.update({
    kind: "group",
    members: [
      { id: "one", agentId: "opencode", name: "OpenCode", state: first },
      { id: "two", agentId: "codex", name: "Codex", state: second },
    ],
    settings: { mode: "auto", rounds: 1, fixRounds: 0, lead: "one", judge: "" },
    layout: "shared",
  });
  wait.update({ kind: "state", state: "busy" });
  advance(60_000);
  assert.deepEqual([...wait.overdue(true)], []);
  group("busy", "ready");
  advance(30_000);
  group("busy", "busy");
  advance(30_000);
  assert.deepEqual([...wait.overdue(true)], [["one", 60]]);
  wait.update({ kind: "permission", requestId: "p", title: "Allow?", options: [] }, "one");
  advance(30_000);
  assert.deepEqual([...wait.overdue(true)], [["two", 60]]);
  wait.update({ kind: "turn_end", stopReason: "cancelled" }, "two");
  assert.deepEqual([...wait.overdue(true)], []);
  group("busy", "ready");
  wait.update({ kind: "permission_closed", requestId: "p" }, "one");
  advance(60_000);
  assert.deepEqual([...wait.overdue(true)], [["one", 60]]);
  wait.cancel();
  group("busy", "busy");
  advance(60_000);
  assert.deepEqual([...wait.overdue(true)], []);
});
