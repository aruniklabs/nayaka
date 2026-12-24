import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CostTracker } from "../src/main/costs";
import type { UiEvent } from "../src/shared/types";

const usage = (amount: number, currency = "USD"): UiEvent => ({ kind: "usage", usage: { used: 1, size: 10, cost: { amount, currency } } });
const tokens = (total: number): UiEvent => ({ kind: "tokens", tokens: { total, input: total, output: 0, thought: 0, cachedRead: 0, cachedWrite: 0, turns: 1, last: { total, input: total, output: 0 } } });
const file = () => join(mkdtempSync(join(tmpdir(), "costs-replay-")), "costs.json");
const now = new Date(2026, 11, 19, 10);
const make = (f: string) => new CostTracker(f, () => now);

test("replay: costs.json rusak atau tanpa reports tetap jalan", () => {
  const broken = file();
  writeFileSync(broken, "{rusak");
  const b = make(broken);
  b.observe("s:", "claude", usage(1.25));
  assert.equal(b.todayUsd(), 1.25);

  const old = file();
  writeFileSync(old, JSON.stringify({ days: {}, budget: null }));
  const o = make(old);
  o.observe("s:", "claude", usage(1.25));
  assert.equal(o.todayUsd(), 1.25);

  const odd = file();
  writeFileSync(odd, JSON.stringify({ days: {}, budget: null, reports: { "s:": { cost: "x" }, bad: 7 } }));
  const d = make(odd);
  d.observe("s:", "claude", usage(1.25));
  assert.equal(d.todayUsd(), 1.25);
});

test("replay: entri baseline negatif atau tanpa mata uang dilewati", () => {
  const f = file();
  writeFileSync(f, JSON.stringify({
    days: {},
    budget: null,
    reports: {
      neg: { cost: -1, currency: "USD", tokens: 0, sawTokens: false, used: 0, input: 0, output: 0, cached: 0 },
      bare: { cost: 5, currency: "", tokens: 0, sawTokens: false, used: 0, input: 0, output: 0, cached: 0 },
    },
  }));
  const c = make(f);
  c.observe("neg", "claude", usage(1));
  c.observe("bare", "claude", usage(1));
  // Negatif: bukan baseline, jadi 1 dihitung penuh. Tanpa mata uang: laporan 1 juga dihitung penuh.
  assert.equal(c.todayUsd(), 2);
});

test("replay: laporan sama setelah restart tidak dihitung dua kali", () => {
  const f = file();
  const first = make(f);
  first.observe("s:", "claude", usage(1.25));
  first.save();
  assert.equal(first.todayUsd(), 1.25);

  const again = make(f);
  again.observe("s:", "claude", usage(1.25));
  assert.equal(again.todayUsd(), 1.25, "not 2.50");

  again.observe("s:", "claude", usage(1.5));
  again.save();
  assert.ok(Math.abs(again.todayUsd() - 1.5) < 1e-9);
});

test("replay: dua restart dengan setBudget di tengah tetap 1.25", () => {
  const f = file();
  const first = make(f);
  first.observe("s:", "claude", usage(1.25));
  first.save();

  // Restart 1: simpan pengaturan sebelum ada laporan baru.
  const second = make(f);
  second.setBudget(2);
  second.observe("s:", "claude", usage(1.25));
  assert.equal(second.todayUsd(), 1.25, "setBudget must not drop the baseline");

  // Restart 2: laporan yang sama lagi, batas harian tidak terpicu.
  const third = make(f);
  third.observe("s:", "claude", usage(1.25));
  assert.equal(third.todayUsd(), 1.25);
  assert.equal(third.overBudget(), false, "US$2 limit not reached by a replay");
  assert.equal(third.budget, 2);
});

test("replay: dua sumber berbeda punya baseline masing-masing", () => {
  const f = file();
  const c = make(f);
  c.observe("s:a", "claude", usage(1));
  c.observe("s:b", "codex", usage(2));
  c.save();
  assert.equal(c.todayUsd(), 3);

  const again = make(f);
  again.observe("s:a", "claude", usage(1));
  again.observe("s:b", "codex", usage(2));
  assert.equal(again.todayUsd(), 3, "neither source is counted twice");
  again.observe("s:a", "claude", usage(1.5));
  assert.ok(Math.abs(again.todayUsd() - 3.5) < 1e-9);
});

test("replay: forget() lalu simpan tanpa event lain, restart, baseline tidak bangkit", () => {
  const f = file();
  const c = make(f);
  c.observe("s:m1", "claude", usage(2));
  c.save();
  assert.equal(c.todayUsd(), 2);

  c.forget("s");
  c.save();
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")).reports, undefined);

  // Baseline sudah hilang: laporan berikutnya dianggap sumber baru.
  const again = make(f);
  again.observe("s:m1", "claude", usage(2));
  assert.equal(again.todayUsd(), 4);
});

test("replay: laporan turun (sesi baru) dihitung dari nol, bukan negatif", () => {
  const f = file();
  const c = make(f);
  c.observe("s:", "claude", usage(5));
  c.observe("s:", "claude", usage(1));
  c.save();
  assert.equal(c.todayUsd(), 6);

  const again = make(f);
  again.observe("s:", "claude", usage(1));
  assert.equal(again.todayUsd(), 6);
  again.observe("s:", "claude", usage(2, "EUR"));
  assert.ok(Math.abs(again.todayUsd() - 6) < 1e-9, "EUR is not USD");
});

test("replay: batas harian tidak terpicu dua kali oleh laporan berulang", () => {
  const f = file();
  const c = make(f);
  c.setBudget(1);
  c.observe("s:", "claude", usage(1));
  assert.equal(c.overBudget(), true);
  c.observe("s:", "claude", usage(1));
  assert.equal(c.todayUsd(), 1, "budget day not doubled");
  c.save();

  const again = make(f);
  again.observe("s:", "claude", usage(1));
  assert.equal(again.todayUsd(), 1);
  assert.equal(again.overBudget(), true);
});

test("replay: token kumulatif juga melanjutkan baseline setelah restart", () => {
  const f = file();
  const c = make(f);
  c.observe("s:", "codex", tokens(1000));
  c.save();
  const again = make(f);
  again.observe("s:", "codex", tokens(1000));
  assert.equal(again.view().days[0].lines[0].tokens, 1000, "not 2000");
  again.observe("s:", "codex", tokens(1500));
  assert.equal(again.view().days[0].lines[0].tokens, 1500);
});

// now = 2026-12-19; the prune cutoff is 90 days back (2026-09-20).
const daysAgo = (n: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - n);
const at = (n: number) => [daysAgo(n).getFullYear(), String(daysAgo(n).getMonth() + 1).padStart(2, "0"), String(daysAgo(n).getDate()).padStart(2, "0")].join("-");
const baseline = (cost: number, day?: string) => ({ cost, currency: "USD", tokens: 0, sawTokens: false, used: 0, input: 0, output: 0, cached: 0, ...(day ? { at: day } : {}) });

test("prune: entri 91 hari dibuang saat simpan", () => {
  const f = file();
  writeFileSync(f, JSON.stringify({ days: {}, budget: null, reports: { "old:": baseline(5, at(91)), "fresh:": baseline(1, at(89)) } }));
  const c = make(f);
  c.setBudget(2); // memicu save()
  const saved = JSON.parse(readFileSync(f, "utf8")).reports;
  assert.equal(saved["old:"], undefined, "91 days old is pruned");
  assert.equal(saved["fresh:"].cost, 1, "89 days old is kept");
});

test("prune: entri 89 hari tetap dan replay tidak menggandakan", () => {
  const f = file();
  const first = make(f);
  first.observe("s:", "claude", usage(1.25));
  first.save();
  // Tua tetapi masih di dalam 90 hari.
  const stored = JSON.parse(readFileSync(f, "utf8"));
  stored.reports["s:"].at = at(89);
  writeFileSync(f, JSON.stringify(stored));

  const again = make(f);
  again.observe("s:", "claude", usage(1.25));
  assert.equal(again.todayUsd(), 1.25, "not 2.50: the kept baseline still applies");
});

test("prune: berkas r31 tanpa `at` tetap terbaca dan baseline tetap dipakai", () => {
  const f = file();
  writeFileSync(f, JSON.stringify({ days: {}, budget: null, reports: { "s:": baseline(1.25) } }));
  const c = make(f);
  c.observe("s:", "claude", usage(1.5));
  assert.ok(Math.abs(c.todayUsd() - 0.25) < 1e-9, "continues from 1.25, not from 0");
  c.save();
  assert.equal(JSON.parse(readFileSync(f, "utf8")).reports["s:"].at, at(0), "stamped with today on save");
});

test("prune: forget() tetap menghapus baseline yang punya `at`", () => {
  const f = file();
  const c = make(f);
  c.observe("s:m1", "claude", usage(2));
  c.save();
  c.forget("s");
  c.save();
  assert.equal(JSON.parse(readFileSync(f, "utf8")).reports, undefined);
});

test("corrections replace past days once and never touch today or the baseline", () => {
  const f = file();
  const fix = join(f, "..", "costs-corrections.json");
  const reports = { "s:": { cost: 50, currency: "USD", tokens: 9, at: "2026-12-19" } };
  writeFileSync(f, JSON.stringify({ days: { "2026-12-18": { claude: { costs: { USD: 900 }, tokens: 7, prompts: 2 } }, "2026-12-19": { claude: { costs: { USD: 5 }, tokens: 1, prompts: 1 } } }, budget: 3, reports }));
  writeFileSync(fix, JSON.stringify({ "2026-12-18": { claude: { USD: 20.5 }, codex: { USD: 1 } }, "2026-12-17": { claude: { USD: 1 } }, "2026-12-19": { claude: { USD: 1 } } }));
  make(f);
  const saved = JSON.parse(readFileSync(f, "utf8"));
  assert.deepEqual(saved.days["2026-12-18"], { claude: { costs: { USD: 20.5 }, tokens: 7, prompts: 2 } });
  assert.equal(saved.days["2026-12-17"], undefined);
  assert.equal(saved.days["2026-12-19"].claude.costs.USD, 5);
  assert.equal(saved.reports["s:"].cost, 50);
  assert.equal(saved.budget, 3);
  assert.throws(() => readFileSync(fix));
  readFileSync(`${fix}.applied`);

  writeFileSync(fix, "{broken");
  make(f);
  assert.equal(JSON.parse(readFileSync(f, "utf8")).days["2026-12-18"].claude.costs.USD, 20.5);
  readFileSync(`${fix}.invalid`);
});
