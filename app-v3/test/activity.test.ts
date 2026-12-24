import { test } from "node:test";
import assert from "node:assert/strict";
import { Activity } from "../src/renderer/activity";
import { buildHandoff, HANDOFF_BUDGET } from "../src/main/handoff";
import { ProjectMemory } from "../src/main/project-memory";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("parallel tools and permission wait use distinct clocks", () => {
  const a = new Activity();
  a.update({ kind: "state", state: "busy" }, 0);
  assert.equal(a.label(2000), "Model 2s");
  for (const id of ["a", "b"]) a.update({ kind: "tool", toolCallId: id, status: "in_progress" }, 2000);
  a.update({ kind: "tool", toolCallId: "a", status: "completed" }, 3000);
  assert.equal(a.label(5000), "Tool 3s");
  a.update({ kind: "permission", requestId: "p", title: "Run", options: [] }, 5000);
  assert.equal(a.label(6000), "Waiting for permission 1s");
  a.update({ kind: "permission_closed", requestId: "p" }, 6000);
  a.update({ kind: "tool", toolCallId: "b", status: "failed" }, 8000);
  assert.equal(a.label(9000), "Model 1s");
  a.update({ kind: "notice", level: "error", text: "Free usage limit reached" }, 9000);
  a.update({ kind: "state", state: "ready" }, 9500);
  assert.equal(a.label(10000), "Batas provider");
  a.update({ kind: "state", state: "busy" }, 11000);
  assert.equal(a.label(11000), "Model 0s");
});

test("handoff preserves initial and latest work within the default budget", () => {
  const turns = Array.from({length: 30}, (_, i) => ({
    request: "request " + i + " " + "x".repeat(8000), response: "y".repeat(8000),
    incomplete: "cancelled", tools: ["check".repeat(3000)],
  }));
  const h = buildHandoff(turns)!;
  assert.ok(h.length <= HANDOFF_BUDGET);
  assert.match(h, /request 0 /);
  assert.match(h, /request 29 /);
});

test("project context is capped without deleting stored turns", t => {
  const dir = mkdtempSync(join(tmpdir(), "nayaka-memory-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const m = new ProjectMemory(dir, dir, "Pi");
  for (let i = 0; i < 6; i++) m.save("request", "response");
  assert.equal(m.context().split("\n").length, 3);
  for (let i = 0; i < 3; i++) m.save("check", "x".repeat(9000));
  assert.ok(m.context().length <= 6000);
});

import { GroupSession } from "../src/main/group-session";
import type { AgentSession } from "../src/main/agent-session";

test("group preserves the complete current request while limiting older messages", async () => {
  const group = new GroupSession(() => {}, () => ({ snapshot: async () => null, diff: async () => null }));
  let received = "";
  const member = (history: AgentSession["history"]) => ({
    history, isReady: true, setEmit() {}, configOptions: [],
    async prompt(text: string) {
      received = text;
      return { stopReason: "end_turn", response: "ok" };
    },
  }) as unknown as AgentSession;
  group.addMember("deepseek", "DeepSeek", member(Array.from({ length: 10 }, () => ({
    request: "old".repeat(2000), response: "reply".repeat(2000),
  }))));
  group.addMember("pi", "Pi", member([]));
  const request = "@pi " + "latest".repeat(3000);
  await group.prompt(request);
  assert.ok(received.includes(request));
  assert.ok(received.length < request.length + 14000);
  assert.match(received, /older messages skipped/);
});
