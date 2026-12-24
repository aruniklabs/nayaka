import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { unzipSync } from "fflate";
import { parse as parseJsonc } from "jsonc-parser";
import type { McpInput } from "../shared/types";
import { readSkillMeta } from "./registry";

// Impor plugin dan skill dari folder, file .zip, atau URL Git.
//
// Yang dikenali:
// - satu skill: folder berisi SKILL.md
// - plugin Claude Code: .claude-plugin/plugin.json (+ skills/, .mcp.json)
// - marketplace Claude Code: .claude-plugin/marketplace.json yang menunjuk ke beberapa plugin di repo yang sama
// - plugin Antigravity: plugin.json (+ skills/, mcp_config.json)
// - ekstensi Gemini CLI: gemini-extension.json (+ skills/, mcpServers di manifest)
// - kumpulan skill: folder yang berisi beberapa subfolder ber-SKILL.md (atau skills/<nama>/SKILL.md)
//
// Skill dan server MCP dari hasil impor dipasang untuk semua agent. Bagian yang khusus satu agent
// (perintah /slash, subagent, hook Claude Code) tidak bisa dibagikan, jadi hanya dicatat.

export interface SkillScan {
  dir: string;
  name: string;
  description: string;
}

export interface McpScan {
  name: string;
  input: McpInput;
  /** Variabel lingkungan yang dirujuk (${NAMA}); nilainya diambil dari lingkungan saat agent dijalankan. */
  envVars: string[];
}

export interface PluginScan {
  name: string;
  description: string;
  /** Folder akar plugin; disalin ke folder data aplikasi saat diimpor (untuk ${CLAUDE_PLUGIN_ROOT}). */
  root: string;
  format: "claude" | "antigravity" | "gemini";
  skills: SkillScan[];
  mcp: McpScan[];
  notes: string[];
}

export interface ScanResult {
  /** Nama yang ditampilkan untuk sumber ini. */
  title: string;
  plugins: PluginScan[];
  /** Skill yang berdiri sendiri (bukan bagian dari plugin). */
  skills: SkillScan[];
  notes: string[];
}

const MAX_ZIP_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 5000;
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__"]);

function readJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  const errors: { error: number }[] = [];
  const v: unknown = parseJsonc(readFileSync(path, "utf8"), errors as never, { allowTrailingComma: true });
  if (errors.length || !v || typeof v !== "object" || Array.isArray(v)) throw new Error(`File ${basename(path)} could not be read (not valid JSON).`);
  return v as Record<string, unknown>;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function subdirs(dir: string): string[] {
  if (!isDir(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !SKIP_DIRS.has(d.name) && !d.name.startsWith("."))
    .map((d) => join(dir, d.name))
    .sort();
}

/** Path di dalam root saja; "../" yang keluar dari folder plugin ditolak. */
function inside(root: string, rel: string): string | null {
  const p = resolve(root, rel);
  const r = relative(root, p);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r)) ? p : null;
}

export function skillAt(dir: string): SkillScan | null {
  const md = join(dir, "SKILL.md");
  if (!existsSync(md)) return null;
  const meta = readSkillMeta(readFileSync(md, "utf8"));
  const name = (meta.name ?? basename(dir)).trim().toLowerCase().replace(/\s+/g, "-");
  return { dir, name, description: meta.description ?? "" };
}

/** Skill di dalam satu folder "skills": tiap subfolder yang berisi SKILL.md. */
function skillsIn(dir: string): SkillScan[] {
  return subdirs(dir).map(skillAt).filter((s): s is SkillScan => s !== null);
}

/** Nama variabel ${NAMA} yang wajib di-set (kecuali CLAUDE_PLUGIN_ROOT, yang diganti saat impor). */
function varsIn(values: string[]): string[] {
  const out = new Set<string>();
  // ${NAMA:-bawaan} punya nilai bawaan, jadi tidak wajib di-set.
  for (const v of values) for (const m of v.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(:-[^}]*)?\}/g)) if (m[1] !== "CLAUDE_PLUGIN_ROOT" && !m[2]) out.add(m[1]);
  return [...out];
}

/** Server MCP dari objek {"nama": {...}} gaya .mcp.json / mcp_config.json / gemini-extension.json. */
export function mcpFromObject(obj: unknown, where: string, notes: string[]): McpScan[] {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const root = "mcpServers" in obj && typeof (obj as { mcpServers: unknown }).mcpServers === "object" ? (obj as { mcpServers: unknown }).mcpServers : obj;
  const out: McpScan[] = [];
  for (const [name, raw] of Object.entries(root as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const strMap = (v: unknown): Record<string, string> =>
      v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)])) : {};
    if (c.disabled === true || c.enabled === false) {
      notes.push(`MCP server "${name}" in ${where} is disabled by its author, so it was skipped.`);
      continue;
    }
    const url = typeof c.url === "string" ? c.url : typeof c.httpUrl === "string" ? c.httpUrl : typeof c.serverUrl === "string" ? c.serverUrl : undefined;
    let input: McpInput;
    if (typeof c.command === "string" || Array.isArray(c.command)) {
      // OpenCode menulis perintah sebagai daftar: ["npx", "-y", "paket"].
      const cmd = Array.isArray(c.command) ? c.command.map(String) : [c.command];
      const args = [...cmd.slice(1), ...(Array.isArray(c.args) ? c.args.map(String) : [])];
      input = { name, transport: "stdio", command: cmd[0], args, env: { ...strMap(c.env), ...strMap(c.environment) } };
    } else if (url) {
      const t = String(c.type ?? c.transport ?? "http").toLowerCase();
      input = { name, transport: t === "sse" ? "sse" : "http", url, headers: strMap(c.headers) };
    } else {
      notes.push(`MCP server "${name}" in ${where} has no command or URL, so it was skipped.`);
      continue;
    }
    const all = [input.command ?? "", ...(input.args ?? []), input.url ?? "", ...Object.values(input.env ?? {}), ...Object.values(input.headers ?? {})];
    out.push({ name, input, envVars: varsIn(all) });
  }
  return out;
}

function scanClaudePlugin(root: string, manifest: Record<string, unknown>): PluginScan {
  const notes: string[] = [];
  const name = String(manifest.name ?? basename(root));
  const skillDirs: string[] = [];
  const declared = manifest.skills;
  for (const rel of Array.isArray(declared) ? declared : typeof declared === "string" ? [declared] : []) {
    const p = inside(root, String(rel));
    if (p) skillDirs.push(p);
  }
  if (!skillDirs.length) skillDirs.push(join(root, "skills"));
  const skills = skillDirs.flatMap((d) => (skillAt(d) ? [skillAt(d)!] : skillsIn(d)));

  let mcp: McpScan[] = [];
  const m = manifest.mcpServers;
  if (typeof m === "string") {
    const p = inside(root, m);
    if (p) mcp = mcpFromObject(readJson(p), basename(p), notes);
  } else if (m && typeof m === "object") {
    mcp = mcpFromObject(m, "plugin.json", notes);
  } else if (existsSync(join(root, ".mcp.json"))) {
    mcp = mcpFromObject(readJson(join(root, ".mcp.json")), ".mcp.json", notes);
  }

  const claudeOnly = ["commands", "agents", "hooks"].filter((d) => isDir(join(root, d)) || manifest[d] !== undefined);
  if (claudeOnly.length) {
    const label: Record<string, string> = { commands: "slash commands", agents: "subagents", hooks: "hooks" };
    notes.push(`Plugin "${name}" also contains ${claudeOnly.map((d) => label[d]).join(", ")}. Those parts are Claude Code-specific, so they are not shared with other agents.`);
  }
  return { name, description: String(manifest.description ?? ""), root, format: "claude", skills, mcp, notes };
}

function scanAntigravityPlugin(root: string, manifest: Record<string, unknown>): PluginScan {
  const notes: string[] = [];
  const name = String(manifest.name ?? basename(root));
  const mcp = existsSync(join(root, "mcp_config.json")) ? mcpFromObject(readJson(join(root, "mcp_config.json")), "mcp_config.json", notes) : [];
  return { name, description: String(manifest.description ?? ""), root, format: "antigravity", skills: skillsIn(join(root, "skills")), mcp, notes };
}

function scanGeminiExtension(root: string, manifest: Record<string, unknown>): PluginScan {
  const notes: string[] = [];
  const name = String(manifest.name ?? basename(root));
  const mcp = mcpFromObject(manifest.mcpServers ?? {}, "gemini-extension.json", notes);
  if (manifest.contextFileName || existsSync(join(root, "GEMINI.md"))) notes.push(`The GEMINI.md context file from "${name}" is not shared.`);
  return { name, description: String(manifest.description ?? ""), root, format: "gemini", skills: skillsIn(join(root, "skills")), mcp, notes };
}

/** Plugin di folder ini, kalau ada manifestnya. */
function pluginAt(dir: string): PluginScan | null {
  const claude = readJson(join(dir, ".claude-plugin", "plugin.json"));
  if (claude) return scanClaudePlugin(dir, claude);
  const gemini = readJson(join(dir, "gemini-extension.json"));
  if (gemini) return scanGeminiExtension(dir, gemini);
  const ag = readJson(join(dir, "plugin.json"));
  if (ag && typeof ag.name === "string") return scanAntigravityPlugin(dir, ag);
  return null;
}

/** Membaca isi folder sumber dan mengenali plugin serta skill di dalamnya. Tidak mengubah apa pun. */
export function scanFolder(dir: string, title = basename(dir)): ScanResult {
  const notes: string[] = [];

  const single = skillAt(dir);
  if (single) return { title: single.name, plugins: [], skills: [single], notes };

  const plugin = pluginAt(dir);
  if (plugin) return { title: plugin.name, plugins: [plugin], skills: [], notes };

  const market = readJson(join(dir, ".claude-plugin", "marketplace.json"));
  if (market && Array.isArray(market.plugins)) {
    const plugins: PluginScan[] = [];
    for (const entry of market.plugins as Record<string, unknown>[]) {
      const src = entry?.source;
      const p = typeof src === "string" ? inside(dir, src) : null;
      if (!p) {
        notes.push(`Plugin "${String(entry?.name ?? "?")}" lives in another repo, so it was skipped. Import that repo separately.`);
        continue;
      }
      const found = pluginAt(p);
      if (found) plugins.push(found);
      else {
        // Marketplace boleh menulis isi plugin langsung di entrinya, tanpa plugin.json.
        plugins.push(scanClaudePlugin(p, { name: entry.name, description: entry.description, skills: entry.skills, mcpServers: entry.mcpServers }));
      }
    }
    return { title: String(market.name ?? title), plugins, skills: [], notes };
  }

  // Kumpulan skill: subfolder langsung, atau di dalam skills/.
  const skills = [...skillsIn(dir), ...skillsIn(join(dir, "skills"))];
  const plugins = subdirs(dir).map(pluginAt).filter((p): p is PluginScan => p !== null);
  if (!skills.length && !plugins.length) {
    throw new Error("No recognizable skill (SKILL.md) or plugin (plugin.json) in this source.");
  }
  return { title, plugins, skills, notes };
}

// ---------- Sumber: folder, zip, git ----------

/** Membongkar file zip (.zip, .skill, .plugin) ke folder baru di temp, dengan perlindungan path keluar folder. */
export function extractZip(file: string, intoParent = tmpdir()): string {
  const buf = readFileSync(file);
  if (buf.length > MAX_ZIP_BYTES) throw new Error("Zip file is too large (100 MB maximum).");
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(new Uint8Array(buf));
  } catch {
    throw new Error("This file is not a valid zip.");
  }
  const names = Object.keys(entries);
  if (names.length > MAX_ZIP_ENTRIES) throw new Error("Zip file contains too many files.");
  const out = mkdtempSync(join(intoParent, "aruniklabs-impor-"));
  let total = 0;
  for (const name of names) {
    if (name.endsWith("/")) continue;
    const target = inside(out, normalize(name).replace(/^([/\\])+/, ""));
    if (!target || target === out) throw new Error(`Unsafe zip contents: ${name}`);
    total += entries[name].length;
    if (total > MAX_ZIP_BYTES * 3) throw new Error("Zip contents are too large after extraction.");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, entries[name]);
  }
  return unwrapSingleFolder(out);
}

/** Zip sering berisi satu folder pembungkus; pakai isinya. */
function unwrapSingleFolder(dir: string): string {
  const items = readdirSync(dir).filter((n) => n !== "__MACOSX" && n !== ".DS_Store");
  return items.length === 1 && isDir(join(dir, items[0])) ? join(dir, items[0]) : dir;
}

export interface GitSource {
  url: string;
  branch?: string;
  subdir?: string;
}

/**
 * URL Git yang diterima: https://... saja (tanpa ssh, file:, atau opsi tersembunyi).
 * Alamat GitHub bentuk .../tree/<branch>/<folder> dipecah menjadi repo, branch, dan subfolder.
 */
export function parseGitUrl(text: string): GitSource {
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    throw new Error("Invalid address. Example: https://github.com/owner/repo");
  }
  if (u.protocol !== "https:") throw new Error("Only https:// addresses are supported.");
  if (u.username || u.password) throw new Error("Do not include a username or password in the address.");
  const parts = u.pathname.split("/").filter(Boolean);
  if (u.hostname === "github.com" && parts.length >= 2) {
    const repo = `https://github.com/${parts[0]}/${parts[1].replace(/\.git$/, "")}.git`;
    if (parts[2] === "tree" && parts[3]) {
      return { url: repo, branch: decodeURIComponent(parts[3]), subdir: parts.slice(4).map(decodeURIComponent).join("/") || undefined };
    }
    return { url: repo };
  }
  return { url: u.toString() };
}

/** Folder di dalam hasil clone; subdir yang keluar dari repo ditolak. */
export function gitSubdir(cloneDir: string, subdir?: string): string {
  if (!subdir) return cloneDir;
  const p = inside(cloneDir, subdir.split("/").join(sep));
  if (!p || !isDir(p)) throw new Error(`Folder "${subdir}" does not exist in that repo.`);
  return p;
}

export function newTempDir(): string {
  return mkdtempSync(join(tmpdir(), "aruniklabs-impor-"));
}

export function removeTemp(dir: string | undefined): void {
  if (!dir) return;
  // Hanya folder temp buatan importer yang boleh dihapus di sini.
  const m = /^(.*[\\/]aruniklabs-impor-[^\\/]+)/.exec(dir);
  if (m) rmSync(m[1], { recursive: true, force: true });
}
