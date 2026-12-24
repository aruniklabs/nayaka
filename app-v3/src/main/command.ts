import { execFile } from "node:child_process";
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
  if (!trimmed) throw new Error("MCP server command is empty.");

  let found: string | null = null;
  if (p.isAbsolute(trimmed)) {
    if (!exists(trimmed)) throw new Error(`Command not found: ${trimmed}`);
    found = trimmed;
  } else if (trimmed.includes("/") || (win && trimmed.includes("\\"))) {
    throw new Error(`Write the command as a name only (e.g. "npx") or a full path, not a relative path: ${trimmed}`);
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
    if (!found) throw new Error(`Command "${trimmed}" was not found in PATH. Install it first, or write its full path.`);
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
      warning: `${p.basename(found)} is a .cmd/.bat script. Some agents cannot run it directly; if this server fails, replace it with the path to its .exe file.`,
    };
  }
  return { command: found, args };
}

/** Shell for a session terminal. macOS terminals start a login shell; that is where PATH gets set up. */
export function terminalShell(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): ResolvedCommand {
  if (platform === "win32") return { command: "powershell.exe", args: [] };
  if (platform === "darwin") return { command: env.SHELL || "/bin/zsh", args: ["-l"] };
  return { command: env.SHELL || "/bin/bash", args: [] };
}

const PATH_MARK = "__NAYAKA_PATH__";

/**
 * PATH from the user's login shell, followed by the entries the app already had.
 * An app opened from Finder only gets /usr/bin:/bin:/usr/sbin:/sbin, so npx, gh and agents installed with
 * Homebrew or nvm are not found. Returns null when nothing needs to change.
 */
export function loginShellPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, timeout = 5000): Promise<string | null> {
  // TERM is set when the app was started from a terminal, which already has the full PATH.
  if (platform !== "darwin" || env.TERM) return Promise.resolve(null);
  const { command } = terminalShell(env, platform);
  return new Promise((resolve) => {
    // SIGKILL: an interactive shell ignores SIGTERM.
    const child = execFile(command, ["-ilc", `echo ${PATH_MARK}; /usr/bin/printenv PATH; echo ${PATH_MARK}`], { env, timeout, killSignal: "SIGKILL" }, (_err, out) => {
      const found = out.split(PATH_MARK)[1]?.trim();
      resolve(found ? [...new Set([...found.split(":"), ...(env.PATH ?? "").split(":")])].filter(Boolean).join(":") : null);
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end();
  });
}
