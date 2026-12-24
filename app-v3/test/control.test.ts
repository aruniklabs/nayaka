import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlServer, controlAddress, handleControl, type ControlHandlers } from "../src/main/control";

function handlers(log: string[]): ControlHandlers {
  return {
    list: () => [{ key: "s1", title: "T", agent: "Codex", cwd: "/x", state: "idle" }],
    send: async (k, t, noWait) => void log.push(`send:${k}:${t}:${noWait === true}`),
    cancel: async (k) => void log.push(`cancel:${k}`),
    run: (o) => void log.push(`run:${o.agent}:${o.prompt}:${o.worktree}`),
    wait: async (k, o) => {
      log.push(`wait:${k}:${o.output ?? ""}:${o.timeoutMs}`);
      return { reason: "idle" };
    },
    pair: () => {
      log.push("pair");
      return { expiresAt: 123, urls: ["http://localhost:47822/#pair=abc"] };
    },
  };
}

test("wrong token rejected and unknown command fails", async () => {
  const log: string[] = [];
  assert.deepEqual(await handleControl({ cmd: "list", token: "x" }, "abc", handlers(log)), { ok: false, error: "Invalid token." });
  assert.equal((await handleControl({ cmd: "hapus", token: "abc" }, "abc", handlers(log))).ok, false);
  assert.deepEqual(log, []);
});

test("send, run, cancel, wait, pair are forwarded; invalid input rejected", async () => {
  const log: string[] = [];
  const h = handlers(log);
  assert.equal((await handleControl({ cmd: "send", key: "s1", text: "halo", token: "t" }, "t", h)).ok, true);
  assert.equal((await handleControl({ cmd: "send", key: "s1", text: "halo", noWait: true, token: "t" }, "t", h)).ok, true);
  assert.equal((await handleControl({ cmd: "run", agent: "claude", cwd: "/p", prompt: "bikin", worktree: true, token: "t" }, "t", h)).ok, true);
  assert.equal((await handleControl({ cmd: "cancel", key: "s1", token: "t" }, "t", h)).ok, true);
  assert.deepEqual(await handleControl({ cmd: "wait", key: "s1", output: "done", timeoutMs: 5000, token: "t" }, "t", h), { ok: true, data: { reason: "idle" } });
  assert.equal((await handleControl({ cmd: "wait", key: "s1", token: "t" }, "t", h)).ok, true);
  assert.deepEqual(await handleControl({ cmd: "pair", token: "t" }, "t", h), { ok: true, data: { expiresAt: 123, urls: ["http://localhost:47822/#pair=abc"] } });
  assert.equal((await handleControl({ cmd: "send", key: 5, text: "x", token: "t" }, "t", h)).ok, false);
  assert.equal((await handleControl({ cmd: "send", key: "s1", text: "  ", token: "t" }, "t", h)).ok, false);
  assert.equal((await handleControl({ cmd: "wait", key: "s1", timeoutMs: -1, token: "t" }, "t", h)).ok, false);
  assert.equal((await handleControl({ cmd: "wait", key: "s1", timeoutMs: 11 * 60_000, token: "t" }, "t", h)).ok, false);
  assert.equal((await handleControl({ cmd: "wait", key: "s1", output: " ", token: "t" }, "t", h)).ok, false);
  assert.deepEqual(log, [
    "send:s1:halo:false",
    "send:s1:halo:true",
    "run:claude:bikin:true",
    "cancel:s1",
    "wait:s1:done:5000",
    "wait:s1::120000",
    "pair",
  ]);
});

test("socket server: ping over a real socket with token from control.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctl-"));
  const info = join(dir, "control.json");
  const addr = process.platform === "win32" ? controlAddress("win32", "uji" + process.pid) : join(dir, "c.sock");
  const srv = new ControlServer(handlers([]), info, addr);
  await srv.start();
  try {
    const { address, token } = JSON.parse(readFileSync(info, "utf8"));
    const ask = (req: object) =>
      new Promise<string>((res, rej) => {
        const s = connect(address);
        let out = "";
        s.setEncoding("utf8");
        s.on("connect", () => s.write(JSON.stringify(req) + "\n"));
        s.on("data", (d: string) => (out += d));
        s.on("end", () => res(out));
        s.on("error", rej);
      });
    assert.deepEqual(JSON.parse(await ask({ cmd: "ping", token })), { ok: true, data: "pong" });
    assert.equal(JSON.parse(await ask({ cmd: "ping", token: "salah" })).ok, false);
    assert.equal(JSON.parse(await ask({ cmd: "list", token })).data[0].key, "s1");
  } finally {
    await srv.stop();
  }
});
