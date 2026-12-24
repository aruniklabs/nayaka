import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CostTracker } from "../src/main/costs";
import type { UiEvent } from "../src/shared/types";

const usage = (amount: number): UiEvent => ({ kind: "usage", usage: { used: 1, size: 10, cost: { amount, currency: "USD" } } });
const used = (n: number): UiEvent => ({ kind: "usage", usage: { used: n, size: 128000 } });
const tokens = (total: number, input: number, output: number, cachedRead = 0): UiEvent => ({
  kind: "tokens",
  tokens: { total, input, output, thought: 0, cachedRead, cachedWrite: 0, turns: 1, last: { total, input, output } },
});
const end: UiEvent = { kind: "turn_end", stopReason: "end_turn" };
const file = () => join(mkdtempSync(join(tmpdir(), "costs-numeric-")), "costs.json");
const now = new Date(2026, 11, 19, 10);

test("zero reported cost stays zero, not unavailable", () => {
  const c = new CostTracker(file(), () => now);
  c.observe("s1:", "claude", usage(0));
  c.observe("s1:", "claude", end);
  const v = c.view();
  assert.equal(v.todayUsd, 0);
  assert.equal(v.days[0].lines[0].costs.USD, 0);
});

test("tiny cost keeps precision (not rounded to zero)", () => {
  const c = new CostTracker(file(), () => now);
  c.observe("s1:", "claude", usage(0.0004));
  const v = c.view();
  assert.ok(Math.abs(v.todayUsd - 0.0004) < 1e-12);
});

test("large cumulative report counted once by delta", () => {
  const c = new CostTracker(file(), () => now);
  c.observe("s1:", "claude", usage(1_000_000));
  c.observe("s1:", "claude", usage(1_000_500));
  c.observe("s1:", "claude", usage(1_000_500));
  assert.equal(c.view().todayUsd, 1_000_500);
});

test("repeated identical token events do not add tokens twice", () => {
  const c = new CostTracker(file(), () => now);
  c.observe("s:", "codex", tokens(1000, 800, 200));
  c.observe("s:", "codex", tokens(1000, 800, 200));
  c.observe("s:", "codex", tokens(1500, 1200, 300));
  assert.equal(c.view().days[0].lines[0].tokens, 1500);
});

test("provider-reported cost wins: no estimate added on top", () => {
  const c = new CostTracker(file(), () => now);
  c.observe("s:", "antigravity", tokens(1_150_000, 1_100_000, 50_000, 100_000));
  c.observe("s:", "antigravity", usage(7));
  const l = c.view().days[0].lines.find((x) => x.agent === "antigravity")!;
  assert.equal(l.costs.USD, 7);
  assert.equal(l.estUsd, undefined);
});

test("account switch: same source key resets when cumulative total drops", () => {
  const c = new CostTracker(file(), () => now);
  c.observe("s:", "claude", usage(5));
  c.observe("s:", "claude", usage(1)); // new account/session: baseline resets
  assert.equal(c.view().todayUsd, 6);
});

test("router line does not double-count routed agents' tokens", () => {
  const c = new CostTracker(file(), () => now, { deepseek: "a custom endpoint (model m)" });
  c.observe("s:d", "deepseek", used(70_000));
  c.observe("s:d", "deepseek", end);
  const day = "2026-12-19";
  const v = c.view({ router: { [day]: { input: 1_000_000, output: 20_000, cached: 600_000, requests: 40, cost: 1.5 } } });
  assert.equal(v.todayTokens, 70_000);
  assert.equal(v.todayMeasuredUsd, 1.5);
});

test("unavailable cost data stays absent (no fake zero)", () => {
  const c = new CostTracker(file(), () => now);
  c.observe("s:", "opencode", tokens(500_000, 500_000, 0));
  const l = c.view().days[0].lines[0];
  assert.equal(l.costs.USD, undefined);
  assert.equal(l.estUsd, undefined);
});

test("multiple agents keep separate lines and totals", () => {
  const c = new CostTracker(file(), () => now);
  c.observe("a:", "claude", usage(0.1));
  c.observe("b:", "codex", tokens(2_000_000, 2_000_000, 0));
  const v = c.view();
  assert.equal(v.todayUsd, 0.1);
  assert.equal(v.days[0].lines.length, 2);
  assert.equal(v.todayTokens, 2_000_000);
});

test("provider and router totals stay independent; list-price math goes to the estimate", () => {
  const c = new CostTracker(file(), () => now);
  c.observe("s:c", "claude", usage(2));
  c.observe("s:a", "antigravity", tokens(1_150_000, 1_100_000, 50_000, 100_000));
  const day = "2026-12-19";
  const v = c.view({ router: { [day]: { input: 100_000, output: 1_000, cached: 0, requests: 3, cost: 1.5 } } });
  const priced = v.days[0].lines.find((l) => l.agent === "antigravity")!.measuredUsd!;
  assert.ok(priced > 0, "fixture must exercise list-price math");
  assert.equal(v.todayUsd, 2);
  assert.equal(v.todayMeasuredUsd, 1.5, "only the router's recorded cost");
  assert.ok(Math.abs(v.todayEstUsd! - priced) < 1e-9, "list-price math is an estimate");
  assert.equal(c.todayUsd(), 2);
});

const day = "2026-12-19";
const log = { input: 100, output: 12, cached: 0, requests: 1 };

test("router-only dates preserve unknown, zero and small charges", () => {
  for (const cost of [undefined, 0, 0.00001]) {
    const c = new CostTracker(file(), () => now);
    const v = c.view({ router: { [day]: { ...log, cost } } });
    assert.equal(v.days[0].date, day);
    assert.equal(v.days[0].lines[0].measuredUsd, cost);
    assert.equal(v.todayMeasuredUsd, cost);
    assert.equal(v.todayUsd, 0);
  }
});

test("agent logs alone supply dates, token splits and list-price estimates", () => {
  const c = new CostTracker(file(), () => now);
  const v = c.view({ agents: { antigravity: { [day]: log } } });
  assert.equal(v.days[0].lines[0].tokens, 112);
  assert.ok(v.todayEstUsd! > 0);
  assert.equal(v.todayUsd, 0);
  assert.equal(v.todayMeasuredUsd, undefined);
});

test("one request observed by both sources counts once toward the budget", () => {
  const c = new CostTracker(file(), () => now);
  c.observe("s", "claude", usage(0.4));
  const v = c.view({ router: { [day]: { ...log, cost: 0.4 } } });
  assert.equal(v.todayUsd, 0.4);
  assert.equal(v.todayMeasuredUsd, 0.4);
  assert.equal(c.todayUsd(), 0.4);
  assert.equal(v.days[0].lines.length, 2);
});

test("rendered costs distinguish tiny charges, explicit zero and missing data", () => {
  const source = readFileSync("src/renderer/renderer.ts", "utf8");
  const functions = source.slice(source.indexOf("function usd("), source.indexOf("function tokenCell("));
  const js = transformSync(functions, { loader: "ts" }).code;
  const render = runInNewContext(js + "\n(line) => costCell(line).textContent", {
    el: () => ({ style: {}, setAttribute() {} }),
    formatTokens: String,
    AGENT_NAME: {},
  });
  const router = { router: true, costs: {}, prompts: 1 };
  assert.equal(render({ ...router, measuredUsd: 0.00001 }), "US$0.00001");
  assert.equal(render({ ...router, measuredUsd: 0 }), "US$0.00");
  assert.equal(render(router), "");
  assert.equal(render({ costs: { USD: 0 } }), "US$0.00");
});
