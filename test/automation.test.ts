import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listForeign, parseClaude, parseCodex, readForeign } from "../src/main/session-import";
import { ScheduleStore, cleanSchedule, dueSchedules, nextRun, type Schedule } from "../src/main/scheduler";
import { ProjectScriptStore, parseActions, runScript, suggestSetup } from "../src/main/project-scripts";

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

const CLAUDE = jsonl([
  { type: "summary", summary: "x" },
  { type: "user", sessionId: "abc-123", cwd: "/proyek/web", message: { role: "user", content: "<command-name>/init</command-name><command-args></command-args>" } },
  { type: "user", isMeta: true, sessionId: "abc-123", message: { role: "user", content: "Caveat: abaikan" } },
  { type: "user", sessionId: "abc-123", message: { role: "user", content: [{ type: "text", text: "Perbaiki tombol login" }] } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "rahasia" }, { type: "tool_use", name: "Read", input: { file_path: "src/login.tsx" } }] } },
  { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "isi file" }] } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Sudah diperbaiki." }] } },
  { type: "assistant", isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "dari sub-agent" }] } },
  { type: "user", message: { role: "user", content: "Tambahkan tes" } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }] } },
]);

test("parseClaude: pesan pengguna, jawaban, perintah garis miring; tanpa sisipan otomatis, pikiran, atau sub-agent", () => {
  const p = parseClaude(CLAUDE);
  assert.equal(p.id, "abc-123");
  assert.equal(p.cwd, "/proyek/web");
  assert.deepEqual(p.history.map((t) => t.request), ["/init", "Perbaiki tombol login", "Tambahkan tes"]);
  assert.equal(p.history[1].response, "Sudah diperbaiki.");
  assert.ok(!JSON.stringify(p).includes("rahasia"));
  assert.ok(!JSON.stringify(p).includes("sub-agent"));
  // Giliran terakhir tanpa jawaban teks: langkah alatnya dicatat.
  assert.equal(p.history[2].incomplete, "tidak ada jawaban teks");
  assert.deepEqual(p.history[2].tools, ["Bash npm test"]);
});

test("parseCodex: format baru (payload) dan lama, tanpa konteks lingkungan", () => {
  const baru = parseCodex(jsonl([
    { type: "session_meta", payload: { id: "019a-x", cwd: "C:\\proyek\\api" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context><cwd>C:\\lain</cwd></environment_context>" }] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Buat endpoint /health" }] } },
    { type: "event_msg", payload: { type: "user_message", message: "Buat endpoint /health" } },
    { type: "response_item", payload: { type: "function_call", name: "shell", arguments: "{\"command\":[\"ls\"]}" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Endpoint sudah dibuat." }] } },
  ]));
  assert.equal(baru.id, "019a-x");
  assert.equal(baru.cwd, "C:\\proyek\\api");
  assert.equal(baru.history.length, 1);
  assert.equal(baru.history[0].request, "Buat endpoint /health");
  assert.equal(baru.history[0].response, "Endpoint sudah dibuat.");

  const lama = parseCodex(jsonl([
    { id: "lama-1", timestamp: "2025-05-01" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context><cwd>/home/a/proj</cwd></environment_context>" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "halo" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "hai" }] },
  ]));
  assert.equal(lama.id, "lama-1");
  assert.equal(lama.cwd, "/home/a/proj");
  assert.deepEqual(lama.history, [{ request: "halo", response: "hai" }]);
});

test("listForeign dan readForeign: membaca folder sesi agent, menolak file di luar folder itu", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const env = { CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex") };
  mkdirSync(join(home, "claude", "projects", "-proyek-web"), { recursive: true });
  writeFileSync(join(home, "claude", "projects", "-proyek-web", "abc-123.jsonl"), CLAUDE);
  writeFileSync(join(home, "claude", "projects", "-proyek-web", "kosong.jsonl"), jsonl([{ type: "summary", summary: "x" }]));
  mkdirSync(join(home, "codex", "sessions", "2026", "12", "01"), { recursive: true });
  const codexFile = join(home, "codex", "sessions", "2026", "12", "01", "rollout-1.jsonl");
  writeFileSync(codexFile, jsonl([
    { type: "session_meta", payload: { id: "c1", cwd: "/api" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "tes" }] } },
  ]));
  const list = listForeign(env);
  assert.deepEqual(list.map((f) => f.agent).sort(), ["claude", "codex"]);
  assert.equal(list.find((f) => f.agent === "claude")!.title, "/init");
  assert.equal(readForeign(codexFile, "codex", env).cwd, "/api");
  const luar = join(home, "luar.jsonl");
  writeFileSync(luar, CLAUDE);
  assert.throws(() => readForeign(luar, "claude", env), /tidak berada di folder sesi/);
  assert.throws(() => readForeign(codexFile, "claude", env), /tidak berada di folder sesi/);
});

const sched = (over: Partial<Schedule> = {}): Schedule => ({
  id: "a", name: "Tes pagi", agentId: "codex", cwd: "/p", prompt: "jalankan tes", time: "08:30", days: [1, 2, 3, 4, 5], enabled: true, worktree: false, ...over,
});

test("jadwal: jalan sekali pada waktunya, tidak mengejar yang terlewat lebih dari sejam", () => {
  const senin = (h: number, m: number) => new Date(2026, 11, 7, h, m); // 7 Des 2026 = Senin
  assert.equal(senin(8, 0).getDay(), 1);
  assert.equal(dueSchedules([sched()], senin(8, 29)).length, 0);
  assert.equal(dueSchedules([sched()], senin(8, 30)).length, 1);
  assert.equal(dueSchedules([sched({ lastRun: senin(8, 30).getTime() })], senin(8, 31)).length, 0);
  assert.equal(dueSchedules([sched()], senin(10, 0)).length, 0);
  assert.equal(dueSchedules([sched({ enabled: false })], senin(8, 30)).length, 0);
  assert.equal(dueSchedules([sched({ days: [0] })], senin(8, 30)).length, 0);
  // Berikutnya: Senin 08.30 kalau belum lewat, kalau sudah lewat Selasa.
  assert.equal(nextRun(sched(), senin(7, 0)), senin(8, 30).getTime());
  assert.equal(new Date(nextRun(sched(), senin(9, 0))!).getDay(), 2);
});

test("jadwal: validasi isian dan penyimpanan", () => {
  assert.throws(() => cleanSchedule({ ...sched(), time: "25:00" }), /Jam tidak valid/);
  assert.throws(() => cleanSchedule({ ...sched(), days: [] }), /minimal satu hari/);
  assert.throws(() => cleanSchedule({ ...sched(), prompt: " " }), /perintah/);
  assert.equal(cleanSchedule({ ...sched(), time: "7:05" }).time, "07:05");
  const file = join(mkdtempSync(join(tmpdir(), "sch-")), "schedules.json");
  const st = new ScheduleStore(file);
  const s = st.save({ ...sched(), id: undefined });
  assert.ok(s.lastRun, "jadwal baru tidak mengejar waktu yang sudah lewat hari ini");
  st.save({ ...s, name: "Ganti nama" });
  const again = new ScheduleStore(file).list();
  assert.equal(again.length, 1);
  assert.equal(again[0].name, "Ganti nama");
  st.remove(s.id);
  assert.equal(new ScheduleStore(file).list().length, 0);
});

test("script proyek: daftar aksi, penyimpanan per folder, saran persiapan", () => {
  assert.deepEqual(parseActions("Tes: npm test\nbukan aksi\nJalankan: npm run dev -- --port 3000\nTes: dobel"), [
    { name: "Tes", command: "npm test" },
    { name: "Jalankan", command: "npm run dev -- --port 3000" },
  ]);
  const dir = mkdtempSync(join(tmpdir(), "proj-"));
  assert.equal(suggestSetup(dir), undefined);
  writeFileSync(join(dir, "package.json"), "{}");
  assert.equal(suggestSetup(dir), "npm install");
  writeFileSync(join(dir, "pnpm-lock.yaml"), "");
  assert.equal(suggestSetup(dir), "pnpm install");
  const file = join(mkdtempSync(join(tmpdir(), "ps-")), "scripts.json");
  new ProjectScriptStore(file).set(dir, { setup: " npm ci ", actions: [{ name: "Tes", command: "npm test" }] });
  assert.deepEqual(new ProjectScriptStore(file).get(dir), { setup: "npm ci", actions: [{ name: "Tes", command: "npm test" }] });
  assert.deepEqual(new ProjectScriptStore(file).get(join(dir, "lain")), { actions: [] });
});

test("runScript menjalankan perintah di folder, mengalirkan keluaran, dan mengembalikan kode keluar", async () => {
  const dir = mkdtempSync(join(tmpdir(), "run-"));
  let streamed = "";
  const ok = await runScript("echo halo", dir, (t) => (streamed += t)).done;
  assert.equal(ok.code, 0);
  assert.match(streamed, /halo/);
  const bad = await runScript("exit 3", dir, () => undefined).done;
  assert.equal(bad.code, 3);
  const slow = runScript(process.platform === "win32" ? "ping -n 30 127.0.0.1" : "sleep 30", dir, () => undefined, 300);
  const r = await slow.done;
  assert.equal(r.timedOut, true);
});
