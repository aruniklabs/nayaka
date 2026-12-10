#!/usr/bin/env node
import { connect } from "node:net";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// CLI `nayaka`: mengontrol aplikasi Nayaka yang sedang berjalan lewat soket lokal.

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
    return Promise.reject(new Error("Nayaka belum berjalan (atau fitur kontrol belum aktif)."));
  }
  return new Promise((res, rej) => {
    const sock = connect(info.address);
    let out = "";
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify({ ...req, token: info.token }) + "\n"));
    sock.on("data", (d: string) => (out += d));
    sock.on("error", () => rej(new Error("Tidak bisa terhubung ke Nayaka. Pastikan aplikasinya berjalan.")));
    sock.on("end", () => {
      try {
        res(JSON.parse(out));
      } catch {
        rej(new Error("Balasan tidak valid."));
      }
    });
  });
}

const HELP = `nayaka: kontrol Nayaka dari terminal

  nayaka list                          daftar sesi
  nayaka send <kunci> <teks...>        kirim prompt ke sesi
  nayaka cancel <kunci>                hentikan agent
  nayaka run <agent> <teks...> [--cwd FOLDER] [--worktree]
                                           mulai sesi baru (agent: claude, codex, antigravity, opencode)
  nayaka ping                          cek koneksi`;

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  let r;
  if (cmd === "list") {
    r = await call({ cmd });
    if (r.ok) {
      const rows = r.data as { key: string; title: string; agent: string; cwd: string; state: string }[];
      if (!rows.length) console.log("Belum ada sesi.");
      for (const s of rows) console.log(`${s.key}\t${s.state}\t${s.agent}\t${s.title}\t${s.cwd}`);
      return;
    }
  } else if (cmd === "send" && rest.length >= 2) {
    r = await call({ cmd, key: rest[0], text: rest.slice(1).join(" ") });
  } else if (cmd === "cancel" && rest.length === 1) {
    r = await call({ cmd, key: rest[0] });
  } else if (cmd === "ping") {
    r = await call({ cmd });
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
    console.error(`Gagal: ${r.error}`);
    process.exitCode = 1;
  } else console.log("OK");
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
