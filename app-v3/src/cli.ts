#!/usr/bin/env node
import { connect } from "node:net";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// CLI `nayaka`: controls a running Nayaka app over the local socket.

function infoFile(): string {
  if (process.env.NAYAKA_CONTROL) return process.env.NAYAKA_CONTROL;
  const home = homedir();
  if (process.platform === "win32") return join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "Nayaka", "control.json");
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "Nayaka", "control.json");
  return join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "Nayaka", "control.json");
}

function call(req: Record<string, unknown>): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  let info: { address: string; token: string };
  try {
    info = JSON.parse(readFileSync(infoFile(), "utf8"));
  } catch {
    return Promise.reject(new Error("Nayaka is not running (or remote control is disabled)."));
  }
  return new Promise((res, rej) => {
    const sock = connect(info.address);
    let out = "";
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify({ ...req, token: info.token }) + "\n"));
    sock.on("data", (d: string) => (out += d));
    sock.on("error", () => rej(new Error("Cannot connect to Nayaka. Make sure the app is running.")));
    sock.on("end", () => {
      try {
        res(JSON.parse(out));
      } catch {
        rej(new Error("Invalid reply."));
      }
    });
  });
}

const HELP = `nayaka: control Nayaka from the terminal

  nayaka list                          list sessions
  nayaka send <key> <text...> [--no-wait]
                                           send a prompt; --no-wait returns immediately
  nayaka cancel <key>                  stop the agent
  nayaka wait <key> [--output TEXT] [--timeout SECONDS]
                                           wait until the agent is ready, asks permission, or output contains TEXT
  nayaka run <agent> <text...> [--cwd FOLDER] [--worktree]
                                           start a new session (agent: claude, codex, antigravity, opencode, deepseek, pi)
  nayaka pair                          one-time link to open Nayaka from your phone
  nayaka ping                          check the connection`;

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  let r;
  if (cmd === "list") {
    r = await call({ cmd });
    if (r.ok) {
      const rows = r.data as { key: string; title: string; agent: string; cwd: string; state: string }[];
      if (!rows.length) console.log("No sessions yet.");
      for (const s of rows) console.log(`${s.key}\t${s.state}\t${s.agent}\t${s.title}\t${s.cwd}`);
      return;
    }
  } else if (cmd === "send" && rest.length >= 2) {
    const noWait = rest[rest.length - 1] === "--no-wait";
    const words = noWait ? rest.slice(1, -1) : rest.slice(1);
    if (!words.length) {
      console.error("Error: prompt text is empty.");
      process.exitCode = 2;
      return;
    }
    r = await call({ cmd, key: rest[0], text: words.join(" "), noWait });
  } else if (cmd === "cancel" && rest.length === 1) {
    r = await call({ cmd, key: rest[0] });
  } else if (cmd === "ping") {
    r = await call({ cmd });
  } else if (cmd === "wait" && rest.length >= 1) {
    const key = rest[0];
    let output: string | undefined;
    let timeoutSec = 120;
    for (let i = 1; i < rest.length; i++) {
      if (rest[i] === "--output" && rest[i + 1] !== undefined) output = rest[++i];
      else if (rest[i] === "--timeout" && rest[i + 1] !== undefined) {
        timeoutSec = Number(rest[++i]);
        if (!Number.isFinite(timeoutSec) || timeoutSec < 0 || timeoutSec > 600) {
          console.error("Error: --timeout must be 0-600 seconds.");
          process.exitCode = 2;
          return;
        }
      } else {
        console.error(`Error: unknown argument: ${rest[i]}`);
        process.exitCode = 2;
        return;
      }
    }
    r = await call({ cmd, key, output, timeoutMs: Math.round(timeoutSec * 1000) });
    if (r.ok) {
      const reason = (r.data as { reason: string }).reason;
      const label: Record<string, string> = {
        idle: "Agent is ready.",
        output: "Output text found.",
        permission: "Agent is waiting for permission.",
        closed: "Session is closed.",
        timeout: "Timed out.",
      };
      console.log(label[reason] ?? reason);
      if (reason === "timeout") process.exitCode = 1;
      return;
    }
  } else if (cmd === "pair") {
    r = await call({ cmd });
    if (r.ok) {
      const d = r.data as { expiresAt: number; urls: string[] };
      for (const u of d.urls) console.log(u);
      console.log(`Valid for ${Math.max(0, Math.ceil((d.expiresAt - Date.now()) / 1000))} seconds, one use only.`);
      return;
    }
  } else if (cmd === "run" && rest.length >= 2) {
    const words: string[] = [];
    let cwd = process.cwd();
    let worktree = false;
    for (let i = 1; i < rest.length; i++) {
      if (rest[i] === "--cwd" && rest[i + 1]) cwd = resolve(rest[++i]);
      else if (rest[i] === "--worktree") worktree = true;
      else words.push(rest[i]);
    }
    r = await call({ cmd, agent: rest[0], cwd, prompt: words.join(" "), worktree });
  } else {
    console.log(HELP);
    process.exitCode = cmd ? 2 : 0;
    return;
  }
  if (!r.ok) {
    console.error(`Error: ${r.error}`);
    process.exitCode = 1;
  } else console.log("OK");
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
