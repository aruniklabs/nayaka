import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CostTracker } from "../src/main/costs";
import { DEFAULT_ROUTER, RouterStore, cleanRouter, route, type RouteCandidate } from "../src/main/router";
import type { UiEvent } from "../src/shared/types";

const usage = (amount: number): UiEvent => ({ kind: "usage", usage: { used: 1, size: 10, cost: { amount, currency: "USD" } } });
const tokens = (total: number): UiEvent => ({ kind: "tokens", tokens: { total, input: 0, output: 0, thought: 0, cachedRead: 0, cachedWrite: 0, turns: 1, last: { total, input: 0, output: 0 } } });

test("biaya: selisih laporan kumulatif dijumlahkan per agent per hari, lalu disimpan", () => {
  const file = join(mkdtempSync(join(tmpdir(), "costs-")), "costs.json");
  let now = new Date(2026, 11, 9, 10);
  const c = new CostTracker(file, () => now);
  c.observe("s1:", "claude", usage(0.1));
  c.observe("s1:", "claude", usage(0.25));
  c.observe("s1:", "claude", usage(0.25));
  c.observe("s2:m1", "claude", usage(0.05));
  c.observe("s2:m2", "codex", tokens(1000));
  c.observe("s2:m2", "codex", tokens(1500));
  c.observe("s2:m2", "codex", { kind: "turn_end", stopReason: "end_turn" });
  const v = c.view();
  assert.equal(v.days[0].date, "2026-12-09");
  assert.ok(Math.abs(v.todayUsd - 0.3) < 1e-9);
  assert.equal(v.todayTokens, 1500);
  assert.deepEqual(v.days[0].lines.map((l) => l.agent), ["claude", "codex"]);
  assert.equal(v.days[0].lines[1].prompts, 1);

  c.setBudget(0.3);
  assert.equal(c.overBudget(), true);
  assert.throws(() => c.setBudget(-1), /lebih dari 0/);
  c.save();
  const again = new CostTracker(file, () => now);
  assert.equal(again.budget, 0.3);
  assert.ok(Math.abs(again.todayUsd() - 0.3) < 1e-9);

  // Hari berganti: hari ini mulai dari nol, kemarin tetap tercatat.
  now = new Date(2026, 11, 10, 9);
  assert.equal(again.todayUsd(), 0);
  assert.equal(again.overBudget(), false);
  assert.equal(again.view().days[0].date, "2026-12-09");
});

test("biaya: file rusak tidak membuat aplikasi gagal", () => {
  const file = join(mkdtempSync(join(tmpdir(), "costs-")), "costs.json");
  writeFileSync(file, "{rusak");
  assert.equal(new CostTracker(file).view().days.length, 0);
});

const cands: RouteCandidate[] = [
  { id: "m1", agentId: "claude", name: "Claude Code", costToday: 0.4, tokensToday: 100 },
  { id: "m2", agentId: "codex", name: "Codex", costToday: 0.1, tokensToday: 900 },
];

test("router: aturan kata kunci dulu, kata utuh saja", () => {
  const r = route("Tolong REVIEW kode login", cands, DEFAULT_ROUTER);
  assert.deepEqual(r?.id, "m2");
  assert.match(r!.reason, /review/);
  assert.equal(route("perbaiki ui form", cands, DEFAULT_ROUTER)?.id, "m1");
  // "ui" di dalam kata "guide" tidak dihitung; jatuh ke cadangan termurah (Codex).
  assert.equal(route("baca guide ini", cands, DEFAULT_ROUTER)?.id, "m2");
});

test("router: cadangan termurah, pelaksana, bergantian; aturan untuk agent di luar grup dilewati", () => {
  const cfg = { rules: [{ id: "x", keywords: ["dokumentasi"], agent: "antigravity" as const }], fallback: "cheapest" as const };
  assert.equal(route("tulis dokumentasi", cands, cfg)?.id, "m2");
  assert.equal(route("apa saja", cands, { ...cfg, fallback: "lead" }, { lead: "m1" })?.id, "m1");
  assert.equal(route("apa saja", cands, { ...cfg, fallback: "rotate" }, { last: "m1" })?.id, "m2");
  assert.equal(route("apa saja", cands, { ...cfg, fallback: "rotate" }, { last: "m2" })?.id, "m1");
  const noCost = cands.map((c) => ({ ...c, costToday: 0 }));
  const r = route("apa saja", noCost, cfg);
  assert.equal(r?.id, "m1");
  assert.match(r!.reason, /token/);
  assert.equal(route("x", [], cfg), null);
});

test("router: konfigurasi diperiksa dan disimpan", () => {
  assert.throws(() => cleanRouter({ rules: [{ keywords: ["a"], agent: "gemini" }] }), /tidak dikenal/);
  assert.throws(() => cleanRouter({ rules: [{ keywords: ["  "], agent: "codex" }] }), /minimal satu/);
  const c = cleanRouter({ rules: [{ keywords: [" tes ", ""], agent: "codex" }], fallback: "aneh" });
  assert.deepEqual(c.rules[0].keywords, ["tes"]);
  assert.equal(c.fallback, "cheapest");
  const file = join(mkdtempSync(join(tmpdir(), "router-")), "router.json");
  const store = new RouterStore(file);
  assert.deepEqual(store.get(), DEFAULT_ROUTER);
  store.set({ rules: [], fallback: "rotate" });
  assert.deepEqual(new RouterStore(file).get(), { rules: [], fallback: "rotate" });
});
