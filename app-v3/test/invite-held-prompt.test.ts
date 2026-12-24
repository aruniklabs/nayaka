import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PromptQueue } from "../src/main/prompt-queue";

// r29: inviting an agent turns a solo session into a group. A held (interrupted) prompt can only be resent by the
// solo agent, so the invite is refused while one is held. The runtime check is claude-r29 `r29-invite-probe.mjs`.
const main = readFileSync("src/main/main.ts", "utf8");
const handler = main.slice(main.indexOf('ipcMain.handle("mao:inviteAgent"'), main.indexOf('ipcMain.handle("mao:startLogin"'));

test("inviteAgent refuses a held prompt before the session is converted", () => {
  const guard = handler.indexOf("entry.queue?.hasHeld");
  assert.ok(guard > 0, "guard exists");
  assert.match(handler, /hasHeld\) throw new Error\("Resend or cancel the interrupted prompt first/);
  assert.ok(guard < handler.indexOf("newGroup("), "guard runs before newGroup");
  assert.ok(guard < handler.indexOf("entry.session = group"), "guard runs before the session is replaced");
});

test("queue: a held prompt stays until resolved, then the next message runs", async () => {
  const ran: string[] = [];
  const q = new PromptQueue({
    run: async (text) => void ran.push(text),
    canRun: () => true,
    overBudget: () => false,
    emit: () => undefined,
    failed: () => undefined,
  });
  const held = q.hold("do it", [], "Interrupted prompt");
  q.add("next", []);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(q.hasHeld, true, "held prompt is not dropped");
  assert.deepEqual(ran, [], "nothing runs while a prompt is held");
  q.remove(held.id);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(q.hasHeld, false);
  assert.equal(q.isPaused, true, "cancelling pauses the queue until the user resumes it");
  q.resume();
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(ran, ["next"], "the next message runs once the held prompt is cancelled and the queue resumed");
});
