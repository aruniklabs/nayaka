import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path, { join } from "node:path";
import type { AgentId, AgentInfo, BuiltinAgentId, CustomAcpId } from "../shared/types";
import type { PtyLaunch } from "./pty-session";
import { resolveCommand } from "./command";
import type { LaunchSpec } from "./agent-session";

/**
 * Daftar agent. Semuanya berbicara ACP lewat stdio:
 * - Claude Code:     adapter resmi @agentclientprotocol/claude-agent-acp (memakai Claude Agent SDK)
 * - Codex:           adapter resmi @agentclientprotocol/codex-acp (menjalankan Codex App Server)
 * - Antigravity CLI: bawaan, lewat perintah `agy acp` (Antigravity CLI 1.5.0 ke atas)
 * - OpenCode:        bawaan, lewat perintah `opencode acp`
 *
 * Claude Code dan Codex terpasang lewat `npm install` dan dijalankan dengan Node milik Electron.
 * Antigravity CLI dan OpenCode dipasang sendiri, lalu dicari di PATH dan folder pemasangan yang umum.
 */
type AgentDef =
  | { id: AgentId; name: string; kind: "npm"; pkg: string; args: string[]; loginHint: string; installHint: string; login: LoginDef }
  | {
      id: AgentId;
      name: string;
      kind: "path";
      bin: string;
      envOverride: string;
      args: string[];
      loginHint: string;
      installHint: string;
      login: LoginDef;
      /** Program bawaan Nayaka (relatif ke node_modules), dipakai kalau tidak ada di komputer. */
      bundled?: string | ((platform: NodeJS.Platform) => string);
    }
  | CustomAcpDef;

/** Agent ACP yang ditambahkan sendiri, mis. Qwen Code dengan perintah `qwen --acp`. */
export interface CustomAcpDef {
  id: CustomAcpId;
  name: string;
  kind: "custom";
  command: string;
  args: string[];
  /** Variabel lingkungan tambahan (dari ACP Registry). */
  env?: Record<string, string>;
  /** "node": command adalah file JavaScript, dijalankan dengan Node bawaan Electron. */
  runtime?: "node";
  /** Dipasang dari ACP Registry. */
  registry?: { id: string; version: string };
  loginHint: string;
  installHint: string;
  login: null;
}

/** Data agent ACP tambahan seperti disimpan di acp-agents.json. */
export interface CustomAcpRecord {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  runtime?: "node";
  registry?: { id: string; version: string };
}

let customAcp: CustomAcpDef[] = [];

/** Daftar agent ACP buatan sendiri (dimuat dari pengaturan oleh proses utama). */
export function setCustomAcp(list: CustomAcpRecord[]): void {
  customAcp = list
    .filter((d) => d.id.startsWith("acp:"))
    .map((d) => ({
      id: d.id as CustomAcpId,
      name: d.name,
      kind: "custom",
      command: d.command,
      args: d.args,
      ...(d.env ? { env: d.env } : {}),
      ...(d.runtime ? { runtime: d.runtime } : {}),
      ...(d.registry ? { registry: d.registry } : {}),
      loginHint: `Login ${d.name} lewat Terminal (Tambah → Terminal biasa), dengan perintah login dari dokumentasi ${d.name}. Setelah itu klik Coba lagi.`,
      installHint: `Perintah "${d.command}" tidak ditemukan. Pasang ${d.name} dulu sampai perintahnya bisa dijalankan dari terminal, lalu buka ulang aplikasi.`,
      login: null,
    }));
}

/** Memeriksa isian agent ACP baru. Mengembalikan data yang disimpan. */
export function cleanAcpInput(input: unknown, existing: { id: string }[]): { id: CustomAcpId; name: string; command: string; args: string[] } {
  if (!input || typeof input !== "object") throw new Error("Data agent tidak valid.");
  const i = input as Record<string, unknown>;
  const name = String(i.name ?? "").trim();
  const command = String(i.command ?? "").trim();
  const args = Array.isArray(i.args) ? i.args.map(String).filter((a) => a !== "") : [];
  if (!name || name.length > 40) throw new Error("Nama agent wajib diisi (maksimal 40 huruf).");
  if (!command || /[\r\n"]/.test(command) || args.some((a) => /[\r\n"]/.test(a))) throw new Error("Perintah wajib diisi, satu baris, tanpa tanda kutip.");
  if (!args.length) throw new Error('Isi argumen yang membuat agent berbicara ACP, mis. "--acp" untuk Qwen Code.');
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
  let id = `acp:${slug}` as CustomAcpId;
  for (let n = 2; existing.some((e) => e.id === id); n++) id = `acp:${slug}-${n}` as CustomAcpId;
  return { id, name, command, args };
}

/** Perintah login resmi agent, dijalankan di terminal di dalam aplikasi. pkg: paket npm lain yang menyediakan perintahnya. */
export interface LoginDef {
  args: string[];
  pkg?: string;
}

export const AGENTS: AgentDef[] = [
  {
    id: "claude",
    name: "Claude Code",
    kind: "npm",
    pkg: "@agentclientprotocol/claude-agent-acp",
    args: [],
    loginHint: "Di folder aplikasi ini, jalankan sekali: npx claude-agent-acp --cli auth login --claudeai (langganan Claude) atau --console (API Console).",
    login: { args: ["--cli", "auth", "login", "--claudeai"] },
    installHint: "Jalankan npm install di folder aplikasi ini.",
  },
  {
    id: "codex",
    name: "Codex",
    kind: "npm",
    pkg: "@agentclientprotocol/codex-acp",
    args: [],
    loginHint: "Di folder aplikasi ini, jalankan sekali: npx codex login. Atau set variabel CODEX_API_KEY sebelum membuka aplikasi.",
    login: { pkg: "@openai/codex", args: ["login"] },
    installHint: "Jalankan npm install di folder aplikasi ini.",
  },
  {
    id: "antigravity",
    name: "Antigravity CLI",
    kind: "path",
    bin: "agy",
    envOverride: "AGY_PATH",
    args: ["acp"],
    loginHint: "Di terminal, jalankan sekali: agy acp --login (atau jalankan agy lalu masuk dengan akun Google). Bisa juga set variabel GEMINI_API_KEY sebelum membuka aplikasi.",
    login: { args: ["acp", "--login"] },
    installHint:
      "Klik Pasang untuk menjalankan skrip pemasangan resmi dari Google (butuh internet), atau pasang dari antigravity.google. Kalau sudah terpasang tapi tidak ditemukan, set variabel AGY_PATH ke lokasi file agy.",
  },
  {
    id: "opencode",
    name: "OpenCode",
    kind: "path",
    bin: "opencode",
    envOverride: "OPENCODE_PATH",
    args: ["acp"],
    loginHint: "Di terminal, jalankan sekali: opencode auth login, lalu pilih penyedia model.",
    login: { args: ["auth", "login"] },
    // Paket npm opencode-ai menyalin program yang cocok untuk komputer ini ke sini saat dipasang.
    bundled: (platform) => (platform === "win32" ? "opencode-ai/bin/opencode.exe" : "opencode-ai/bin/opencode"),
    installHint:
      "OpenCode biasanya sudah ikut di Nayaka. Kalau tidak ditemukan, jalankan npm install di folder aplikasi, atau pasang dari opencode.ai, atau set variabel OPENCODE_PATH ke lokasi file opencode.",
  },
];

/** Mencari file JavaScript yang dijalankan paket (field "bin" di package.json-nya). */
export function resolveEntry(appRoot: string, pkg: string): string | null {
  const pkgDir = join(appRoot, "node_modules", ...pkg.split("/"));
  const pkgJsonPath = join(pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) return null;
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { bin?: string | Record<string, string> };
  const bin = typeof pkgJson.bin === "string" ? pkgJson.bin : pkgJson.bin ? Object.values(pkgJson.bin)[0] : undefined;
  if (!bin) return null;
  const entry = join(pkgDir, bin);
  return existsSync(entry) ? entry : null;
}

/**
 * Mencari perintah agent yang dipasang sendiri (mis. `agy`).
 * Urutan: variabel override (mis. AGY_PATH), PATH, lalu folder pemasangan yang umum.
 * Folder umum perlu dicek karena aplikasi yang dibuka dari Finder/menu tidak selalu mewarisi PATH dari terminal.
 */
export function findOnPath(
  bin: string,
  envOverride: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync,
  home: string = homedir(),
): string | null {
  const override = env[envOverride]?.trim();
  if (override) return exists(override) ? override : null;
  try {
    return resolveCommand(bin, [], env, platform, exists).command;
  } catch {
    // lanjut ke folder umum
  }
  // Folder pemasangan yang umum. Windows: installer Antigravity memasang ke %LOCALAPPDATA%\agy\bin.
  // PATH baru belum terbaca sampai aplikasi dibuka ulang, jadi folder ini dicek langsung.
  const w = path.win32;
  const local = env.LOCALAPPDATA || w.join(home, "AppData", "Local");
  const candidates =
    platform === "win32"
      ? [w.join(local, bin, "bin", bin + ".exe"), w.join(home, "." + bin, "bin", bin + ".exe"), w.join(local, "Programs", bin, bin + ".exe")]
      : // path.posix: hasilnya tetap path macOS/Linux walau fungsi ini dipanggil (mis. dites) di Windows.
        [path.posix.join(home, ".local", "bin", bin), path.posix.join(home, "." + bin, "bin", bin), "/opt/homebrew/bin/" + bin, "/usr/local/bin/" + bin];
  return candidates.find((c) => exists(c)) ?? null;
}

/** Program agent: yang terpasang di komputer dulu, lalu yang ikut di dalam Nayaka. */
function locate(appRoot: string, agent: Extract<AgentDef, { kind: "path" }>, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, exists: (p: string) => boolean): string | null {
  const found = findOnPath(agent.bin, agent.envOverride, env, platform, exists);
  if (found || !agent.bundled) return found;
  const rel = typeof agent.bundled === "function" ? agent.bundled(platform) : agent.bundled;
  const p = join(appRoot, "node_modules", ...rel.split("/"));
  if (!exists(p)) return null;
  // Sebelum dipasang dengan benar, paketnya hanya berisi file pengganti kecil.
  if (exists === existsSync) {
    try {
      if (statSync(p).size < 1_000_000) return null;
    } catch {
      return null;
    }
  }
  return p;
}

/**
 * Di Windows, agent berbasis Node dijalankan dengan dist/hide-windows.js supaya program yang dijalankan agent
 * (mis. codex.exe) tidak membuka jendela terminal kosong.
 */
function hideWindowsArgs(platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return [];
  const file = join(__dirname, "hide-windows.js");
  return existsSync(file) ? ["--require", file] : [];
}

/**
 * Agent sering menjalankan proses Node lain (mis. codex-acp → bin/codex.js → codex.exe). Lewat NODE_OPTIONS,
 * hide-windows.js juga dimuat di proses-proses turunan itu. Garis miring dipakai karena NODE_OPTIONS membaca
 * garis miring terbalik di dalam tanda kutip sebagai karakter escape.
 */
export function hideWindowsEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, file = join(__dirname, "hide-windows.js"), exists: (p: string) => boolean = existsSync): NodeJS.ProcessEnv {
  if (platform !== "win32" || !exists(file)) return env;
  const opt = `--require "${file.replace(/\\/g, "/")}"`;
  const prev = env.NODE_OPTIONS?.trim();
  if (prev?.includes(opt)) return env;
  return { ...env, NODE_OPTIONS: prev ? `${prev} ${opt}` : opt };
}

/** Cara menjalankan satu agent, atau null kalau belum terpasang. */
export function resolveLaunch(appRoot: string, agent: AgentDef, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = existsSync): LaunchSpec | null {
  if (agent.kind === "custom") {
    const extra = agent.env ?? {};
    if (agent.runtime === "node") {
      if (!exists(agent.command)) return null;
      return { command: process.execPath, args: [...hideWindowsArgs(platform), agent.command, ...agent.args], env: hideWindowsEnv({ ...env, ...extra, ELECTRON_RUN_AS_NODE: "1" }, platform) };
    }
    let r: { command: string; args: string[] };
    try {
      r = resolveCommand(agent.command, agent.args, env, platform, exists);
    } catch {
      return null;
    }
    // Perintah dari npm global di Windows (mis. qwen.cmd) hanya bisa dijalankan lewat shell.
    if (platform === "win32" && /\.(cmd|bat)$/i.test(r.command)) {
      const q = (a: string) => (/[\s&|<>^()]/.test(a) ? `"${a}"` : a);
      return { command: `"${r.command}"`, args: r.args.map(q), env: { ...env, ...extra }, shell: true };
    }
    return { command: r.command, args: r.args, env: { ...env, ...extra } };
  }
  if (agent.kind === "npm") {
    const entry = resolveEntry(appRoot, agent.pkg);
    if (!entry) return null;
    // Dijalankan dengan Node yang ada di dalam Electron (ELECTRON_RUN_AS_NODE), jadi tidak perlu Node terpisah.
    return { command: process.execPath, args: [...hideWindowsArgs(platform), entry, ...agent.args], env: hideWindowsEnv({ ...env, ELECTRON_RUN_AS_NODE: "1" }, platform) };
  }
  const found = locate(appRoot, agent, env, platform, exists);
  if (!found) return null;
  // File .cmd/.bat di Windows tidak bisa dijalankan tanpa shell. Argumennya tetap (mis. "acp"), jadi aman lewat shell.
  if (platform === "win32" && /\.(cmd|bat)$/i.test(found)) {
    return { command: `"${found}"`, args: agent.args, env: { ...env }, shell: true };
  }
  return { command: found, args: agent.args, env: { ...env } };
}

/**
 * Cara menjalankan perintah login agent di terminal (PTY), atau null kalau perintahnya tidak ditemukan.
 * Paket npm dijalankan dengan Node bawaan Electron, sama seperti agent-nya.
 */
export function loginLaunch(
  appRoot: string,
  agent: AgentDef,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync,
): PtyLaunch | null {
  if (agent.kind === "custom") return null;
  if (agent.kind === "npm") {
    const entry = resolveEntry(appRoot, agent.login.pkg ?? agent.pkg);
    if (!entry) return null;
    return { command: process.execPath, args: [entry, ...agent.login.args], env: { ...env, ELECTRON_RUN_AS_NODE: "1" } };
  }
  const found = locate(appRoot, agent, env, platform, exists);
  if (!found) return null;
  if (platform === "win32" && /\.(cmd|bat)$/i.test(found)) {
    return { command: env.ComSpec || "cmd.exe", args: ["/d", "/c", found, ...agent.login.args], env: { ...env } };
  }
  return { command: found, args: agent.login.args, env: { ...env } };
}

export function listAgents(appRoot: string): AgentInfo[] {
  const acp: AgentInfo[] = AGENTS.map((a) => ({
    id: a.id,
    name: a.name,
    kind: "acp",
    installed: resolveLaunch(appRoot, a) !== null,
    canLogin: loginLaunch(appRoot, a) !== null,
    loginHint: a.loginHint,
    installHint: a.installHint,
  }));
  for (const a of customAcp) {
    acp.push({
      id: a.id,
      name: a.name,
      kind: "acp",
      custom: true,
      command: a.registry ? `ACP Registry · versi ${a.registry.version}` : [a.command, ...a.args].join(" "),
      ...(a.registry ? { registry: a.registry } : {}),
      installed: resolveLaunch(appRoot, a) !== null,
      canLogin: false,
      loginHint: a.loginHint,
      installHint: a.installHint,
    });
  }
  return acp;
}

export function getAgent(id: string): AgentDef | undefined {
  return AGENTS.find((a) => a.id === id) ?? customAcp.find((a) => a.id === id);
}

// ---------- Pasang agent dari aplikasi ----------

/** Cara memasang agent: perintah npm (dijalankan di terminal di dalam aplikasi) atau halaman unduhan resmi. */
export type InstallPlan =
  | { kind: "npm"; args: string[]; where: "app" | "home" }
  | { kind: "url"; url: string }
  /** Skrip pemasangan resmi, dijalankan di terminal di dalam aplikasi. */
  | { kind: "script"; win32: string; unix: string };

export const INSTALL: Record<BuiltinAgentId, InstallPlan> = {
  // Claude Code dan Codex adalah dependensi aplikasi; npm install di folder aplikasi memasangnya.
  claude: { kind: "npm", args: ["install"], where: "app" },
  codex: { kind: "npm", args: ["install"], where: "app" },
  // OpenCode menyediakan paket npm resmi "opencode-ai".
  opencode: { kind: "npm", args: ["install", "-g", "opencode-ai@latest"], where: "home" },
  // Skrip resmi dari dokumentasi Antigravity CLI.
  antigravity: {
    kind: "script",
    win32: "irm https://antigravity.google/cli/install.ps1 | iex",
    unix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  },
};

/** Perintah npm untuk memasang agent, atau error yang jelas kalau Node.js/npm belum ada. */
export function installLaunch(
  plan: Extract<InstallPlan, { kind: "npm" }>,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync,
): PtyLaunch {
  let r: { command: string; args: string[] };
  try {
    r = resolveCommand("npm", plan.args, env, platform, exists);
  } catch {
    throw new Error("npm tidak ditemukan. Pasang Node.js dari https://nodejs.org (versi LTS), lalu buka ulang aplikasi.");
  }
  if (platform === "win32" && /\.(cmd|bat)$/i.test(r.command)) {
    return { command: env.ComSpec || "cmd.exe", args: ["/d", "/c", r.command, ...r.args], env: { ...env } };
  }
  return { command: r.command, args: r.args, env: { ...env } };
}

/** Terminal yang menjalankan skrip pemasangan resmi (PowerShell di Windows, bash di macOS/Linux). */
export function scriptLaunch(plan: Extract<InstallPlan, { kind: "script" }>, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): PtyLaunch {
  if (platform === "win32") {
    const root = env.SystemRoot || env.windir || "C:\\Windows";
    return {
      command: path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", plan.win32],
      env: { ...env },
    };
  }
  return { command: "/bin/bash", args: ["-c", plan.unix], env: { ...env } };
}
