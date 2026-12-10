import { test } from "node:test";
import assert from "node:assert/strict";
import { mapUpdate } from "../src/main/map-update";

test("potongan pesan agent menjadi message", () => {
  assert.deepEqual(mapUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hai" } }), {
    kind: "message",
    role: "agent",
    text: "hai",
  });
});

test("konten bukan teks ditampilkan sebagai penanda", () => {
  const e = mapUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "image", data: "", mimeType: "image/png" } });
  assert.deepEqual(e, { kind: "message", role: "agent", text: "[image]" });
});

test("tool_call dan tool_call_update memakai toolCallId yang sama", () => {
  const a = mapUpdate({ sessionUpdate: "tool_call", toolCallId: "x", title: "Baca", kind: "read", status: "pending" });
  const b = mapUpdate({ sessionUpdate: "tool_call_update", toolCallId: "x", status: "completed" });
  assert.equal(a?.kind, "tool");
  assert.deepEqual(b, { kind: "tool", toolCallId: "x", title: undefined, status: "completed", toolKind: undefined });
});

test("plan diterjemahkan, update lain diabaikan", () => {
  const p = mapUpdate({ sessionUpdate: "plan", entries: [{ content: "Langkah 1", priority: "high", status: "pending" }] });
  assert.deepEqual(p, { kind: "plan", entries: [{ content: "Langkah 1", status: "pending" }] });
  assert.equal(mapUpdate({ sessionUpdate: "session_info_update", title: "x" } as never), null);
});

test("usage_update tanpa biaya", () => {
  assert.deepEqual(mapUpdate({ sessionUpdate: "usage_update", used: 10, size: 100 }), {
    kind: "usage",
    usage: { used: 10, size: 100, cost: undefined },
  });
});

test("config_option_update boolean", () => {
  const e = mapUpdate({
    sessionUpdate: "config_option_update",
    configOptions: [{ id: "fast", name: "Fast", type: "boolean", currentValue: true }],
  });
  assert.deepEqual(e, {
    kind: "config",
    options: [{ id: "fast", name: "Fast", description: undefined, category: undefined, type: "boolean", currentValue: true, options: [] }],
  });
});

test("perintah garis miring dari agent diteruskan ke tampilan", () => {
  const e = mapUpdate({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review kode", input: { hint: "file" } }, { name: "init", description: "Buat CLAUDE.md" }] } as never);
  assert.deepEqual(e, { kind: "commands", commands: [{ name: "review", description: "Review kode", hint: "file" }, { name: "init", description: "Buat CLAUDE.md" }] });
});
