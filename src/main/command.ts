import { existsSync } from "node:fs";
import path from "node:path";

export interface ResolvedCommand {
  command: string;
  args: string[];
  /** Diisi kalau perintahnya mungkin tidak bisa dijalankan langsung oleh agent (mis. file .cmd di Windows). */
  warning?: string;
}

/**
 * ACP meminta perintah server MCP berupa path absolut. Fungsi ini mencari nama perintah
 * (misalnya "npx" atau "uvx") di PATH, seperti yang dilakukan terminal.
 *
 * Di Windows, npx dan npm adalah file .cmd yang tidak bisa dijalankan tanpa shell. Karena isinya
 * hanya menjalankan node.exe dengan npx-cli.js / npm-cli.js, keduanya diganti langsung ke node.exe.
 */
export function resolveCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync,
): ResolvedCommand {
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  const trimmed = command.trim();
  if (!trimmed) throw new Error("Perintah server MCP kosong.");

  let found: string | null = null;
  if (p.isAbsolute(trimmed)) {
    if (!exists(trimmed)) throw new Error(`Perintah tidak ditemukan: ${trimmed}`);
    found = trimmed;
  } else if (trimmed.includes("/") || (win && trimmed.includes("\\"))) {
    throw new Error(`Tulis perintah sebagai nama saja (mis. "npx") atau path lengkap, bukan path relatif: ${trimmed}`);
  } else {
    const pathVar = win ? (Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "") : (env.PATH ?? "");
    const exts = win
      ? p.extname(trimmed)
        ? [""]
        : (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
      : [""];
    outer: for (const dir of pathVar.split(win ? ";" : ":").filter(Boolean)) {
      for (const ext of exts) {
        const candidate = p.join(dir, trimmed + ext);
        if (exists(candidate)) {
          found = candidate;
          break outer;
        }
      }
    }
    if (!found) throw new Error(`Perintah "${trimmed}" tidak ditemukan di PATH. Pasang dulu, atau tulis path lengkapnya.`);
  }

  if (win && /\.(cmd|bat)$/i.test(found)) {
    const dir = p.dirname(found);
    const base = p.basename(found).toLowerCase();
    if (base === "npx.cmd" || base === "npm.cmd") {
      const node = p.join(dir, "node.exe");
      const cli = p.join(dir, "node_modules", "npm", "bin", base === "npx.cmd" ? "npx-cli.js" : "npm-cli.js");
      if (exists(node) && exists(cli)) return { command: node, args: [cli, ...args] };
    }
    return {
      command: found,
      args,
      warning: `${p.basename(found)} adalah skrip .cmd/.bat. Sebagian agent tidak bisa menjalankannya langsung; kalau server ini gagal, ganti dengan path ke file .exe-nya.`,
    };
  }
  return { command: found, args };
}
