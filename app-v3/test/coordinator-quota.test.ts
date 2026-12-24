import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePlan } from "../src/main/group-session";
import { claudeWindowFrom, codexLimitsFrom } from "../src/main/usage-history";

const team = [
  { id: "m1", name: "Claude Code", agentId: "claude" },
  { id: "m2", name: "Codex", agentId: "codex" },
  { id: "m3", name: "OpenCode", agentId: "opencode" },
];

test("parsePlan membaca daftar TUGAS dan mencocokkan nama agent", () => {
  const text = 'Rencana saya...\nTUGAS:\n[{"untuk":"Codex","tugas":"Buat migrasi"},{"untuk":"opencode","tugas":"Buat API"},{"untuk":"Siapa","tugas":"Tulis tes"}]';
  const p = parsePlan(text, team);
  assert.deepEqual(p.map((t) => t.member), ["m2", "m3", "m1"]);
  assert.equal(p[0].task, "Buat migrasi");
});

test("parsePlan menolak keluaran tanpa JSON dan membatasi jumlah tugas", () => {
  assert.deepEqual(parsePlan("tidak ada rencana", team), []);
  assert.deepEqual(parsePlan("TUGAS: [rusak", team), []);
  const many = JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ untuk: "Codex", tugas: `t${i}` })));
  assert.equal(parsePlan(`TASKS:\n${many}`, team).length, 8);
});

test("codexLimitsFrom mengambil rate_limits terakhir", () => {
  const at = "2026-12-10T05:00:00.000Z";
  const lines = [
    JSON.stringify({ timestamp: at, payload: { type: "token_count", rate_limits: { primary: { used_percent: 10, window_minutes: 300, resets_in_seconds: 600 } } } }),
    JSON.stringify({ timestamp: at, payload: { type: "token_count", rate_limits: { primary: { used_percent: 72.5, window_minutes: 300, resets_in_seconds: 3600 }, secondary: { used_percent: 41, window_minutes: 10080 } } } }),
  ].join("\n");
  const r = codexLimitsFrom(lines)!;
  assert.equal(r.limits.length, 2);
  assert.equal(r.limits[0].percent, 72.5);
  assert.equal(r.limits[0].resetsAt, new Date(at).getTime() + 3600_000);
  assert.equal(r.limits[1].windowMinutes, 10080);
  assert.equal(codexLimitsFrom("{}\n"), null);
});

test("claudeWindowFrom menjumlahkan token 5 jam terakhir saja", () => {
  const now = new Date("2026-12-10T10:00:00Z").getTime();
  const msg = (ts: string, id: string, n: number) => JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, usage: { input_tokens: n, output_tokens: n } } });
  const text = [msg("2026-12-10T03:00:00Z", "a", 100), msg("2026-12-10T06:00:00Z", "b", 10), msg("2026-12-10T09:00:00Z", "c", 5), msg("2026-12-10T09:00:00Z", "c", 5)].join("\n");
  const w = claudeWindowFrom([text], now);
  assert.equal(w.tokens, 30);
  assert.equal(w.messages, 2);
  assert.equal(w.first, new Date("2026-12-10T06:00:00Z").getTime());
});

test("tugas panjang dari koordinator utuh; yang melewati batas ditandai terpotong", () => {
  const plan = (n: number) => parsePlan(`TUGAS:\n${JSON.stringify([{ untuk: "Codex", tugas: `${"x".repeat(n)}AKHIR` }])}`, team)[0];
  const ok = plan(15_000);
  assert.ok(ok.task.endsWith("AKHIR"));
  assert.equal(ok.cut, undefined);
  const long = plan(20_000);
  assert.equal(long.cut, true);
  assert.match(long.task, /The app cut this task here/);
});
