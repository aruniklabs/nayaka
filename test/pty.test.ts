import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "@lydell/node-pty";
import type { UiEvent } from "../src/shared/types";
import { PtySession } from "../src/main/pty-session";

function harness(command: string, args: string[], cwd = tmpdir()) {
  const events: UiEvent[] = [];
  let out = "";
  const s = new PtySession({ command, args, env: { ...process.env } }, cwd, (d) => (out += d), (e) => events.push(e), spawn);
  const until = async (ok: () => boolean, ms = 5000) => {
    const end = Date.now() + ms;
    while (!ok()) {
      if (Date.now() > end) throw new Error(`waktu habis; keluaran: ${JSON.stringify(out)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { s, events, until, out: () => out };
}

test("PTY: program baru jalan saat ukuran pertama datang, berjalan di folder kerja, dan keluarannya diteruskan", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pty-")));
  // Program tes ditulis dengan Node (bukan /bin/sh) supaya jalan juga di Windows.
  const h = harness(process.execPath, ["-e", "console.log(process.cwd()); console.log('kolom=' + process.stdout.columns); console.log('TERM=' + process.env.TERM)"], dir);
  assert.equal(h.events.length, 0, "belum jalan sebelum ukuran dikirim");
  h.s.resize(97, 30);
  await h.until(() => h.events.some((e) => e.kind === "state" && e.state === "closed"));
  assert.ok(h.out().toLowerCase().includes(dir.toLowerCase()), "folder kerja tampil di keluaran");
  assert.match(h.out(), /kolom=97/);
  assert.match(h.out(), /TERM=xterm-256color/);
  assert.deepEqual(h.events.filter((e) => e.kind === "state").map((e) => (e.kind === "state" ? e.state : "")), ["starting", "ready", "closed"]);
  assert.ok(h.events.some((e) => e.kind === "notice" && /kode keluar 0/.test(e.text)));
});

test("PTY: ketikan diteruskan ke program, Ctrl+C menghentikannya, close mematikan proses", async () => {
  const h = harness(process.execPath, ["-e", "process.stdin.once('data', (d) => { console.log('dapat:' + String(d).trim()); setTimeout(() => {}, 30000); })"]);
  h.s.resize(80, 24);
  await h.until(() => h.s.isRunning);
  h.s.write("halo\r");
  await h.until(() => /dapat:halo/.test(h.out()));
  h.s.interrupt();
  await h.until(() => h.events.some((e) => e.kind === "state" && e.state === "closed"));
  assert.equal(h.s.isRunning, false);

  const h2 = harness(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
  h2.s.resize(80, 24);
  await h2.until(() => h2.s.isRunning);
  h2.s.close();
  assert.equal(h2.s.isRunning, false);
  h2.s.write("tidak apa-apa\r"); // tidak error setelah ditutup
});

test("PTY: perintah yang tidak ada menghasilkan status error, bukan crash", async () => {
  const h = harness("/tidak/ada/program", []);
  h.s.resize(80, 24);
  await h.until(() => h.events.some((e) => e.kind === "state" && (e.state === "error" || e.state === "closed")));
});

test("perintah login agent: paket npm lewat Node bawaan, perintah .cmd lewat cmd.exe", async () => {
  const { AGENTS, loginLaunch } = await import("../src/main/agents");
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "login-"));
  const pkgDir = join(root, "node_modules", "@openai", "codex");
  mkdirSync(join(pkgDir, "bin"), { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ bin: { codex: "bin/codex.js" } }));
  writeFileSync(join(pkgDir, "bin", "codex.js"), "");
  const codex = AGENTS.find((a) => a.id === "codex")!;
  const l = loginLaunch(root, codex)!;
  assert.equal(l.command, process.execPath);
  assert.deepEqual(l.args, [join(pkgDir, "bin", "codex.js"), "login"]);
  assert.equal(l.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(loginLaunch(root, AGENTS.find((a) => a.id === "claude")!), null, "paket belum terpasang");

  const oc = AGENTS.find((a) => a.id === "opencode")!;
  const cmd = "C:\\Tools\\opencode.CMD";
  const w = loginLaunch(root, oc, { PATH: "C:\\Tools", PATHEXT: ".CMD", ComSpec: "C:\\Windows\\cmd.exe" }, "win32", (p) => p.toLowerCase() === cmd.toLowerCase());
  assert.equal(w?.command, "C:\\Windows\\cmd.exe");
  assert.deepEqual(w?.args.slice(0, 2), ["/d", "/c"]);
  assert.deepEqual(w?.args.slice(-2), ["auth", "login"]);
});
