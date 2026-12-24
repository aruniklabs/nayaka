import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityLimitsFrom, claudeLimitsFrom, readAntigravityLimits, readClaudeLimits, type StartQuery } from "../src/main/account-limits";

const usage = { rate_limits: { five_hour: { utilization: 40, resets_at: "2026-12-22T17:10:00+00:00" }, seven_day: { utilization: 49, resets_at: null }, seven_day_opus: null } };

test("Claude limits use the same windows as Codex", () => {
  assert.deepEqual(claudeLimitsFrom(usage), [
    { percent: 40, windowMinutes: 300, resetsAt: Date.UTC(2026, 11, 22, 17, 10) },
    { percent: 49, windowMinutes: 10080, resetsAt: null },
  ]);
  for (const v of [null, {}, { rate_limits: null }, { rate_limits: { five_hour: { utilization: null } } }, { rate_limits: { five_hour: { utilization: 140 } } }]) assert.deepEqual(claudeLimitsFrom(v), []);
});

test("reading limits sends no prompt and always closes the process", async () => {
  let closed = 0, options: Record<string, unknown> = {}, sent = 0;
  const start = (answer: () => Promise<unknown>): StartQuery => (input) => {
    options = input.options;
    void (async () => { for await (const _ of input.prompt) sent += 1; })();
    return { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: answer, close: () => { closed += 1; } };
  };
  assert.equal((await readClaudeLimits(start(async () => usage), { CLAUDE_CODE_EXECUTABLE: "/x/claude" }, "/tmp")).length, 2);
  assert.equal(options.pathToClaudeCodeExecutable, "/x/claude");
  assert.deepEqual(options.settingSources, []);
  await assert.rejects(readClaudeLimits(start(() => new Promise(() => undefined)), {}, "/tmp", 20), /in time/);
  await assert.rejects(readClaudeLimits(start(async () => { throw new Error("no"); }), {}, "/tmp"), /no/);
  assert.equal(closed, 3);
  assert.equal(sent, 0);
});

const bucket = (window: string, remaining_fraction: unknown) => ({ window, remaining_fraction, reset_time: "2026-12-29T03:46:34Z" });
const agy = (...groups: unknown[]) => ({ status: "SUCCESS", command: { name: "usage", data: { groups } } });

test("Antigravity limits come from agy usage and unknown shapes are skipped", () => {
  const resetsAt = Date.UTC(2026, 11, 29, 3, 46, 34);
  assert.deepEqual(antigravityLimitsFrom(agy({ name: "Gemini Models", buckets: [bucket("weekly", 0), bucket("5h", 0.75)] })), [
    { percent: 100, windowMinutes: 10080, resetsAt, group: "Gemini Models" },
    { percent: 25, windowMinutes: 300, resetsAt, group: "Gemini Models" },
  ]);
  for (const v of [null, {}, agy({ buckets: null }), agy(null), agy({ buckets: [bucket("moon", 1), bucket("weekly", 2), bucket("weekly", null)] })]) assert.deepEqual(antigravityLimitsFrom(v), []);
});

test("an Antigravity account that is not signed in has no limits", async () => {
  // Node runs a file named "usage" from the folder: missing means a failing program, then one that prints no JSON.
  const dir = mkdtempSync(join(tmpdir(), "agy-"));
  await assert.rejects(readAntigravityLimits(process.execPath, { ...process.env }, dir));
  writeFileSync(join(dir, "usage"), "console.log('usage --json')");
  await assert.rejects(readAntigravityLimits(process.execPath, { ...process.env }, dir));
});
