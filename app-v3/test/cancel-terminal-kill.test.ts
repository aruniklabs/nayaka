import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../src/main/agent-session";
import type { UiEvent } from "../src/shared/types";

const FAKE = join(__dirname, "fake-agent.js");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Hidup? Proses zombie sudah mati, hanya menunggu induknya memungut statusnya. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true; // bukan Linux, atau prosesnya sudah hilang
  }
}

/**
 * Agent pembungkus: membuat proses anak sendiri (seperti tool yang menjalankan perintah),
 * mencatat PID-nya, lalu menjalankan fake-agent di proses yang sama.
 */
function wrapper(dir: string): { script: string; pidFile: string } {
  const pidFile = join(dir, "child.pid");
  const script = join(dir, "wrapper.js");
  writeFileSync(
    script,
    [
      `const { spawn } = require("node:child_process");`,
      `const { writeFileSync } = require("node:fs");`,
      `const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      `require(${JSON.stringify(FAKE)});`,
    ].join("\n"),
  );
  return { script, pidFile };
}

test("cancel mengakhiri giliran tanpa mematikan proses agent; close mematikan seluruh pohon proses", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cancel-term-"));
  const { script, pidFile } = wrapper(dir);
  const events: UiEvent[] = [];
  const session = new AgentSession({ command: process.execPath, args: [script], env: { ...process.env } }, dir, "", (e) => events.push(e));
  t.after(() => session.close());
  await session.start();

  let pid = 0;
  for (let i = 0; i < 200 && !pid; i++) {
    try {
      pid = Number(readFileSync(pidFile, "utf8"));
    } catch {
      await sleep(50);
    }
  }
  assert.ok(pid > 0, "proses anak agent tercatat");
  assert.ok(alive(pid), "proses anak agent berjalan sebelum cancel");

  // Fake agent: k2 in_progress lalu menunggu cancel (stopReason cancelled).
  const turn = session.prompt("kerja lalu tunggu");
  for (let i = 0; i < 200; i++) {
    if (events.some((e) => e.kind === "tool" && e.toolCallId === "k2" && e.status === "in_progress")) break;
    await sleep(50);
  }
  await session.cancel();
  const res = await turn;
  assert.equal(res.stopReason, "cancelled");

  await sleep(300);
  // Proses anak dibuat agent, bukan Nayaka (aplikasi tidak menawarkan terminal ACP):
  // cancel hanya mengakhiri giliran, agent tetap hidup dan wajib menghentikan toolnya sendiri.
  assert.ok(alive(pid), "cancel tidak mematikan proses milik agent");

  session.close();
  // Tenggat berbasis waktu, bukan jumlah percobaan: di bawah beban tinggi (load ~9,5)
  // pohon proses butuh lebih dari 5 detik untuk mati.
  const deadline = Date.now() + 20000;
  while (alive(pid) && Date.now() < deadline) await sleep(50);
  assert.equal(alive(pid), false, "close mematikan agent beserta proses anaknya");
});
