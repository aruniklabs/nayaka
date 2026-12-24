import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CostTracker, detectLocalAgents } from "../src/main/costs";
import { NAYAKA_DSH_CWD, addDshSession, routerUsage, type MeasuredDay } from "../src/main/agent-usage";
import { DatabaseSync } from "node:sqlite";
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
  assert.throws(() => cleanRouter({ rules: [{ keywords: ["a"], agent: "gemini" }] }), /Unknown agent/);
  assert.throws(() => cleanRouter({ rules: [{ keywords: ["  "], agent: "codex" }] }), /at least one/);
  const c = cleanRouter({ rules: [{ keywords: [" tes ", ""], agent: "codex" }], fallback: "aneh" });
  assert.deepEqual(c.rules[0].keywords, ["tes"]);
  assert.equal(c.fallback, "cheapest");
  const file = join(mkdtempSync(join(tmpdir(), "router-")), "router.json");
  const store = new RouterStore(file);
  assert.deepEqual(store.get(), DEFAULT_ROUTER);
  store.set({ rules: [], fallback: "rotate" });
  assert.deepEqual(new RouterStore(file).get(), { rules: [], fallback: "rotate" });
});

const used = (n: number): UiEvent => ({ kind: "usage", usage: { used: n, size: 128000 } });
const end: UiEvent = { kind: "turn_end", stopReason: "end_turn" };

test("costs v3: estimate for agents without a cost report, apart from reported cost", () => {
  const file = join(mkdtempSync(join(tmpdir(), "costs-")), "costs.json");
  const now = new Date(2026, 11, 17, 10);
  const c = new CostTracker(file, () => now);
  c.observe("s:m1", "claude", usage(2));
  c.observe("s:m2", "codex", tokens(2_000_000));
  c.observe("s:m3", "opencode", tokens(500_000));
  c.observe("s:m4", "pi", end);
  const v = c.view();
  const line = (a: string) => v.days[0].lines.find((l) => l.agent === a)!;
  assert.equal(line("claude").estUsd, undefined, "reported cost is never estimated");
  assert.ok(Math.abs(line("codex").estUsd! - 2.5) < 1e-9);
  assert.equal(line("codex").rate, 1.25);
  assert.equal(line("opencode").estUsd, undefined, "no default price for opencode");
  assert.equal(line("pi").tokens, 0);
  assert.equal(v.todayUsd, 2, "estimate stays out of the reported total and the budget");
  assert.ok(Math.abs(v.todayEstUsd! - 2.5) < 1e-9);
  assert.deepEqual(v.days[0].lines.map((l) => l.agent).slice(0, 2), ["codex", "claude"]);
});

test("costs v3: DeepSeek-style usage_update counts context per turn, never twice with real tokens", () => {
  const file = join(mkdtempSync(join(tmpdir(), "costs-")), "costs.json");
  const now = new Date(2026, 11, 17, 10);
  const c = new CostTracker(file, () => now);
  c.observe("s:d", "deepseek", used(10_000));
  c.observe("s:d", "deepseek", used(30_000));
  c.observe("s:d", "deepseek", end);
  c.observe("s:d", "deepseek", used(50_000));
  c.observe("s:d", "deepseek", end);
  c.observe("s:x", "claude", used(90_000));
  c.observe("s:x", "claude", tokens(1000));
  c.observe("s:x", "claude", end);
  const v = c.view();
  const ds = v.days[0].lines.find((l) => l.agent === "deepseek")!;
  assert.equal(ds.tokens, 80_000);
  assert.equal(ds.tokensApprox, true);
  assert.ok(Math.abs(ds.estUsd! - 0.0224) < 1e-9);
  const cl = v.days[0].lines.find((l) => l.agent === "claude")!;
  assert.equal(cl.tokens, 1000);
  assert.equal(cl.tokensApprox, undefined);
});

test("costs v3: old costs.json reads unchanged, rates override loads and survives save", () => {
  const file = join(mkdtempSync(join(tmpdir(), "costs-")), "costs.json");
  const old = { days: { "2026-12-16": { claude: { costs: { USD: 800.5 }, tokens: 148_000_000, prompts: 25 }, opencode: { costs: {}, tokens: 4_374_168, prompts: 33 }, deepseek: { costs: {}, tokens: 0, prompts: 2 } } }, budget: null };
  writeFileSync(file, JSON.stringify({ ...old, rates: { opencode: 0.5, bad: "x" } }));
  const now = new Date(2026, 11, 16, 12);
  const c = new CostTracker(file, () => now);
  const v = c.view();
  const line = (a: string) => v.days[0].lines.find((l) => l.agent === a)!;
  assert.equal(line("claude").costs.USD, 800.5);
  assert.equal(line("claude").tokens, 148_000_000);
  assert.ok(Math.abs(line("opencode").estUsd! - 2.187084) < 1e-9);
  assert.equal(line("deepseek").estUsd, undefined, "no tokens: nothing to estimate");
  assert.equal(v.todayUsd, 800.5);
  c.setBudget(900);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(saved.rates, { opencode: 0.5 });
  assert.deepEqual(saved.days, old.days);
});

test("costs v3: agents on a local model server point to the router line, a rates entry still wins", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  mkdirSync(join(home, ".pi/agent"), { recursive: true });
  mkdirSync(join(home, ".config/opencode"), { recursive: true });
  writeFileSync(join(home, ".pi/agent/settings.json"), JSON.stringify({ defaultProvider: "r", defaultModel: "m" }));
  writeFileSync(join(home, ".pi/agent/models.json"), JSON.stringify({ providers: { r: { baseUrl: "http://localhost:20128/v1" } } }));
  writeFileSync(
    join(home, ".config/opencode/opencode.jsonc"),
    '{\n  // comment\n  "provider": { "r": { "options": { "baseURL": "http://127.0.0.1:20128/v1", }, }, },\n  "model": "r/m",\n}\n',
  );
  const local = detectLocalAgents(home);
  assert.deepEqual(local, { pi: "http://localhost:20128/v1", opencode: "http://127.0.0.1:20128/v1" });
  assert.deepEqual(detectLocalAgents(mkdtempSync(join(tmpdir(), "empty-"))), {}, "no config, nothing local");

  const dir = mkdtempSync(join(tmpdir(), "costs-"));
  const file = join(dir, "costs.json");
  const now = new Date(2026, 11, 17, 10);
  const c = new CostTracker(file, () => now, local);
  c.observe("s:p", "pi", used(40_000));
  c.observe("s:p", "pi", end);
  c.observe("s:o", "opencode", tokens(500_000));
  const line = (t: CostTracker, a: string) => t.view().days[0].lines.find((l) => l.agent === a)!;
  assert.equal(line(c, "pi").local, "http://localhost:20128/v1");
  assert.equal(line(c, "pi").tokens, 40_000);
  assert.equal(line(c, "pi").estUsd, undefined, "cost lives in the router line");
  assert.equal(line(c, "opencode").local, "http://127.0.0.1:20128/v1");
  c.save();

  const stored = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...stored, rates: { opencode: 1 } }));
  const d = new CostTracker(file, () => now, local);
  assert.equal(line(d, "opencode").local, undefined, "a user rate replaces the local label");
  assert.ok(Math.abs(line(d, "opencode").estUsd! - 0.5) < 1e-9);
});

const split = (total: number, input: number, output: number, cachedRead: number): UiEvent => ({
  kind: "tokens",
  tokens: { total, input, output, thought: 0, cachedRead, cachedWrite: 0, turns: 1, last: { total, input, output } },
});

test("costs r15: reported token split is priced as measured, cache reads split out of input", () => {
  const file = join(mkdtempSync(join(tmpdir(), "costs-")), "costs.json");
  const now = new Date(2026, 11, 17, 10);
  const c = new CostTracker(file, () => now);
  // Antigravity: 1.1M input of which 0.1M cache reads, 0.05M output; then a second report adds 0.1M input.
  c.observe("s:a", "antigravity", split(1_150_000, 1_100_000, 50_000, 100_000));
  c.observe("s:a", "antigravity", split(1_250_000, 1_200_000, 50_000, 100_000));
  const l = c.view().days[0].lines.find((x) => x.agent === "antigravity")!;
  assert.deepEqual([l.input, l.output, l.cached], [1_100_000, 50_000, 100_000]);
  // 1.1M × 2 + 0.05M × 12 + 0.1M × 0.2 = 2.2 + 0.6 + 0.02
  assert.ok(Math.abs(l.measuredUsd! - 2.82) < 1e-9, String(l.measuredUsd));
  assert.equal(l.estUsd, undefined);
  assert.equal(c.view().todayMeasuredUsd, undefined, "list-price math does not create a router record");
  assert.ok(Math.abs(c.view().todayEstUsd! - 2.82) < 1e-9);
  assert.equal(c.view().todayUsd, 0, "measured cost stays out of the reported total and the budget");
});

test("costs r15: router line from external usage, its tokens are not counted twice; agent logs replace context size", () => {
  const file = join(mkdtempSync(join(tmpdir(), "costs-")), "costs.json");
  const now = new Date(2026, 11, 17, 10);
  const c = new CostTracker(file, () => now, { deepseek: "a custom endpoint (model m)" });
  c.observe("s:d", "deepseek", used(70_000));
  c.observe("s:d", "deepseek", end);
  const day = "2026-12-17";
  const router: Record<string, MeasuredDay> = { [day]: { input: 1_000_000, output: 20_000, cached: 600_000, requests: 40, cost: 1.5 } };
  const dsh: Record<string, MeasuredDay> = { [day]: { input: 1_000, output: 50, cached: 69_000, requests: 1 } };
  const v = c.view({ router, agents: { deepseek: dsh } });
  const r = v.days[0].lines.find((l) => l.router)!;
  assert.deepEqual([r.agent, r.input, r.output, r.cached, r.prompts, r.measuredUsd], ["router", 400_000, 20_000, 600_000, 40, 1.5]);
  const d = v.days[0].lines.find((l) => l.agent === "deepseek")!;
  assert.deepEqual([d.input, d.output, d.cached, d.tokens, d.tokensApprox], [1_000, 50, 69_000, 70_050, undefined]);
  assert.equal(d.local, "a custom endpoint (model m)");
  assert.equal(v.todayTokens, 70_050, "router tokens are the routed agents' tokens");
  assert.equal(v.todayMeasuredUsd, 1.5);
});

test("agent-usage: DeepSeek Harness session log and 9router daily totals", () => {
  const t = Date.UTC(2026, 11, 17, 3, 0, 0);
  const log = [
    JSON.stringify({ type: "session", version: 4, id: "x", createdAt: t, cwd: "/w/project-deepseek-1" }),
    JSON.stringify({ type: "user/message", seq: 1, time: t, data: { content: [{ type: "text", text: "usage" }] } }),
    JSON.stringify({ type: "assistant/message", seq: 2, time: t, data: { message: { source: { model: "custom-model" } }, usage: { inputTokens: 71303, outputTokens: 1, totalTokens: 71304 } } }),
    JSON.stringify({ type: "assistant/message", seq: 3, time: t + 1000, data: { message: {}, usage: { inputTokens: 600, outputTokens: 20, cacheReadTokens: 400, totalTokens: 1020 } } }),
    "{broken",
  ].join("\n");
  const days: Record<string, MeasuredDay> = {};
  const info = addDshSession(log, days, "2026-12-01");
  assert.deepEqual(info, { cwd: "/w/project-deepseek-1", model: "custom-model" });
  const day = Object.keys(days)[0];
  assert.deepEqual(days[day], { input: 71303 + 600, output: 21, cached: 400, requests: 2 });
  assert.deepEqual(addDshSession(log, {}, "2099-01-01").cwd, "/w/project-deepseek-1", "old usage skipped, header still read");

  const db = join(mkdtempSync(join(tmpdir(), "router-")), "data.sqlite");
  const w = new DatabaseSync(db);
  w.exec("CREATE TABLE usageDaily (dateKey TEXT PRIMARY KEY, data TEXT NOT NULL)");
  const put = w.prepare("INSERT INTO usageDaily VALUES (?, ?)");
  put.run("2026-12-17", JSON.stringify({ requests: 3, promptTokens: 900, completionTokens: 30, cachedTokens: 500, cost: 0.25, byApiKey: { secret: 1 } }));
  put.run("2026-12-18", JSON.stringify({ requests: 1 }));
  put.run("2026-12-19", JSON.stringify({ requests: 1, cost: 0 }));
  put.run("2026-11-01", JSON.stringify({ requests: 9, promptTokens: 1, completionTokens: 1, cost: 9 }));
  w.close();
  const history = routerUsage(db, "2026-12-01");
  assert.deepEqual(Object.keys(history).sort(), ["2026-12-17", "2026-12-18", "2026-12-19"]);
  assert.deepEqual(history["2026-12-17"], { input: 900, output: 30, cached: 500, requests: 3, cost: 0.25 });
  assert.equal(history["2026-12-18"].cost, undefined);
  assert.equal(history["2026-12-19"].cost, 0);
  assert.deepEqual(routerUsage(join(tmpdir(), "missing.sqlite"), "2026-12-01"), {});
  assert.ok(NAYAKA_DSH_CWD.test("/home/u/.config/Nayaka/worktrees/project-deepseek-9ace39"));
  assert.ok(NAYAKA_DSH_CWD.test("/home/u/.config/Nayaka/worktrees/project-deepseek-9ace39/sub"));
  assert.ok(!NAYAKA_DSH_CWD.test("/home/u"), "direct CLI use is not Nayaka usage");
  assert.ok(!NAYAKA_DSH_CWD.test("/home/u/src/project-deepseek-9ace39"), "only inside a worktrees folder");
});

test("costs r15: DeepSeek Harness with a non-DeepSeek model in its profile counts as routed", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  mkdirSync(join(home, ".dsh/profiles/acp"), { recursive: true });
  writeFileSync(join(home, ".dsh/profiles/acp/cordis.patch.yml"), '- id: acp\n  config:\n    provider: deepseek-official\n    model: "custom-model"\n');
  assert.equal(detectLocalAgents(home).deepseek, "a custom endpoint (model custom-model)");
  writeFileSync(join(home, ".dsh/profiles/acp/cordis.patch.yml"), "- id: acp\n  config:\n    model: deepseek-chat\n");
  assert.equal(detectLocalAgents(home).deepseek, undefined, "the official model is priced, not routed");
});
