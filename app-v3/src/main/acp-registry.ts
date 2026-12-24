import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { unzipSync } from "fflate";
import { resolveCommand } from "./command";

/**
 * ACP Registry: daftar resmi agent yang mendukung Agent Client Protocol
 * (https://github.com/agentclientprotocol/registry). Dari sini agent dipasang ke folder alat Nayaka:
 * - binary: arsip untuk sistem ini diunduh (HTTPS, dicek SHA-256 kalau ada), lalu diekstrak;
 * - npx: paket npm dipasang dengan npm ke folder alat (butuh Node.js);
 * - uvx: dijalankan dengan uvx (butuh uv).
 */

export const REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const MAX_REGISTRY_BYTES = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 600 * 1024 * 1024;
const MAX_AGENTS = 500;

export interface RegistryBinaryTarget {
  archive: string;
  cmd: string;
  sha256?: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface RegistryPackage {
  package: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface RegistryAgent {
  id: string;
  name: string;
  version: string;
  description: string;
  website?: string;
  repository?: string;
  license?: string;
  authors?: string[];
  distribution: {
    binary?: Record<string, RegistryBinaryTarget>;
    npx?: RegistryPackage;
    uvx?: RegistryPackage;
  };
}

export type InstallMethod = "binary" | "npx" | "uvx";

/** Hasil pemasangan: cara menjalankan agent. runtime "node": command adalah file JavaScript yang dijalankan dengan Node bawaan Electron. */
export interface InstalledAgent {
  command: string;
  args: string[];
  env: Record<string, string>;
  runtime?: "node";
  dir?: string;
}

const ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const NPX_PACKAGE = /^(?:@[^/@\s]+\/[^@\s]+|[a-z0-9][a-z0-9._-]*)@v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i;
const UVX_PACKAGE = /^[a-z0-9][a-z0-9._-]*(?:@|==)v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i;

function str(v: unknown, max: number): string | undefined {
  return typeof v === "string" && v.trim() && v.length <= max ? v.trim() : undefined;
}

function httpsUrl(v: unknown): string | undefined {
  const s = str(v, 2048);
  if (!s) return undefined;
  try {
    const u = new URL(s);
    return u.protocol === "https:" && !u.username && !u.password ? s : undefined;
  } catch {
    return undefined;
  }
}

function strList(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 64 || !v.every((a) => typeof a === "string" && a.length <= 1024)) return undefined;
  return v as string[];
}

function strMap(v: unknown): Record<string, string> | undefined {
  if (v === undefined) return undefined;
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) || typeof val !== "string" || val.length > 1024) return undefined;
    out[k] = val;
  }
  return out;
}

function pkg(v: unknown, re: RegExp): RegistryPackage | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const name = str(o.package, 256);
  if (!name || !re.test(name)) return undefined;
  const args = strList(o.args);
  const env = strMap(o.env);
  if (o.args !== undefined && !args) return undefined;
  if (o.env !== undefined && !env) return undefined;
  return { package: name, ...(args ? { args } : {}), ...(env ? { env } : {}) };
}

/** Satu entri registry, atau null kalau tidak lolos pemeriksaan (entri seperti itu dilewati). */
export function parseAgent(raw: unknown): RegistryAgent | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = str(o.id, 128);
  const name = str(o.name, 160);
  const version = str(o.version, 128);
  if (!id || !ID.test(id) || !name || !version || !VERSION.test(version)) return null;
  const d = (o.distribution && typeof o.distribution === "object" ? o.distribution : {}) as Record<string, unknown>;
  const distribution: RegistryAgent["distribution"] = {};
  if (d.binary && typeof d.binary === "object") {
    const targets: Record<string, RegistryBinaryTarget> = {};
    for (const [t, v] of Object.entries(d.binary as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const b = v as Record<string, unknown>;
      const archive = httpsUrl(b.archive);
      const cmd = str(b.cmd, 1024);
      const sha = b.sha256 === undefined ? undefined : typeof b.sha256 === "string" && /^[a-f0-9]{64}$/i.test(b.sha256) ? b.sha256.toLowerCase() : null;
      const args = strList(b.args);
      const env = strMap(b.env);
      if (!archive || !cmd || sha === null || (b.args !== undefined && !args) || (b.env !== undefined && !env)) continue;
      targets[t] = { archive, cmd, ...(sha ? { sha256: sha } : {}), ...(args ? { args } : {}), ...(env ? { env } : {}) };
    }
    if (Object.keys(targets).length) distribution.binary = targets;
  }
  const npx = pkg(d.npx, NPX_PACKAGE);
  if (npx) distribution.npx = npx;
  const uvx = pkg(d.uvx, UVX_PACKAGE);
  if (uvx) distribution.uvx = uvx;
  if (!distribution.binary && !distribution.npx && !distribution.uvx) return null;
  const authors = strList(o.authors)?.slice(0, 16);
  return {
    id,
    name,
    version,
    description: typeof o.description === "string" ? o.description.slice(0, 1024) : "",
    ...(httpsUrl(o.website) ? { website: httpsUrl(o.website) } : {}),
    ...(httpsUrl(o.repository) ? { repository: httpsUrl(o.repository) } : {}),
    ...(str(o.license, 128) ? { license: str(o.license, 128) } : {}),
    ...(authors?.length ? { authors } : {}),
    distribution,
  };
}

export function parseRegistry(text: string): RegistryAgent[] {
  const data = JSON.parse(text) as { agents?: unknown };
  if (!Array.isArray(data.agents)) throw new Error("Unknown ACP Registry format.");
  return data.agents
    .slice(0, MAX_AGENTS)
    .map(parseAgent)
    .filter((a): a is RegistryAgent => !!a)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Nama target binary untuk komputer ini, mis. "windows-x86_64". */
export function platformTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | undefined {
  const os = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : undefined;
  const a = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : undefined;
  return os && a ? `${os}-${a}` : undefined;
}

/** Cara memasang yang dipakai: binary untuk sistem ini dulu, lalu npx, lalu uvx. */
export function pickMethod(agent: RegistryAgent, target = platformTarget()): InstallMethod | null {
  if (target && agent.distribution.binary?.[target]) return "binary";
  // Mac Apple Silicon bisa menjalankan binary Intel lewat Rosetta.
  if (target === "darwin-aarch64" && agent.distribution.binary?.["darwin-x86_64"]) return "binary";
  if (agent.distribution.npx) return "npx";
  if (agent.distribution.uvx) return "uvx";
  return null;
}

async function download(url: string, max: number, timeoutMs: number): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`Failed to download ${url} (HTTP ${res.status}).`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += c.length;
    if (size > max) throw new Error(`File ${url} is too large.`);
    chunks.push(Buffer.from(c));
  }
  return Buffer.concat(chunks);
}

export type Downloader = (url: string) => Promise<Buffer>;

export async function fetchRegistry(get: Downloader = (u) => download(u, MAX_REGISTRY_BYTES, 30_000)): Promise<RegistryAgent[]> {
  let buf: Buffer;
  try {
    buf = await get(REGISTRY_URL);
  } catch (err) {
    throw new Error(`Could not open the ACP Registry. Check your internet connection. (${err instanceof Error ? err.message : String(err)})`);
  }
  return parseRegistry(buf.toString("utf8"));
}

/** Path di dalam `root`, atau error kalau keluar dari folder itu (mis. "../../"). */
function inside(root: string, rel: string): string {
  const p = resolve(root, rel);
  if (p !== root && !p.startsWith(root + sep)) throw new Error(`Path "${rel}" is outside the agent folder.`);
  return p;
}

function run(command: string, args: string[], cwd: string, onLog: (t: string) => void, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((res, rej) => {
    let tail = "";
    const child = spawn(command, args, { cwd, env, windowsHide: true, shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(command) });
    const take = (b: Buffer) => {
      const t = b.toString("utf8");
      tail = (tail + t).slice(-4000);
      onLog(t);
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.on("error", rej);
    child.on("close", (code) => (code === 0 ? res() : rej(new Error(`${command} exited with code ${code}.\n${tail.trim().split("\n").slice(-6).join("\n")}`))));
  });
}

function extract(buf: Buffer, url: string, dir: string, cmd: string): Promise<void> | void {
  const name = new URL(url).pathname.toLowerCase();
  if (name.endsWith(".zip")) {
    const files = unzipSync(new Uint8Array(buf));
    for (const [rel, data] of Object.entries(files)) {
      if (rel.endsWith("/")) continue;
      const p = inside(dir, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, data);
    }
    return;
  }
  const tarFlag = /\.(tar\.gz|tgz)$/.test(name) ? "-xzf" : /\.(tar\.bz2|tbz2)$/.test(name) ? "-xjf" : null;
  if (tarFlag) {
    // tar ada di Windows 10 ke atas, macOS, dan Linux. tar menolak path absolut dan ".." secara bawaan.
    const file = join(dir, `.unduhan-${randomUUID()}`);
    writeFileSync(file, buf);
    const tar = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    return run(tar, [tarFlag, file, "-C", dir], dir, () => undefined).finally(() => rmSync(file, { force: true }));
  }
  // Program tunggal tanpa arsip.
  const p = inside(dir, cmd);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, buf);
}

/** Nama paket npm tanpa versi: "@scope/nama@1.2.3" → "@scope/nama". */
export function npmName(spec: string): string {
  const at = spec.lastIndexOf("@");
  return at > 0 ? spec.slice(0, at) : spec;
}

/** Program yang dijalankan paket npm (field "bin"). */
export function npmBin(pkgDir: string, name: string): string {
  const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { bin?: string | Record<string, string> };
  const bin = manifest.bin;
  let rel: string | undefined;
  if (typeof bin === "string") rel = bin;
  else if (bin && typeof bin === "object") {
    const short = name.split("/").pop()!;
    rel = bin[short] ?? Object.values(bin)[0];
  }
  if (!rel) throw new Error(`Package ${name} has no runnable program.`);
  return inside(pkgDir, rel);
}

export interface InstallOptions {
  /** Folder alat: <userData>/tools. */
  toolsDir: string;
  target?: string;
  env?: NodeJS.ProcessEnv;
  onLog?: (text: string) => void;
  get?: Downloader;
  /** Untuk tes: cara menjalankan npm. */
  runNpm?: (args: string[], cwd: string) => Promise<void>;
}

/** Memasang agent dari registry. Folder lama untuk agent itu diganti setelah pemasangan baru berhasil. */
export async function installAgent(agent: RegistryAgent, opts: InstallOptions): Promise<InstalledAgent> {
  const method = pickMethod(agent, opts.target ?? platformTarget());
  if (!method) throw new Error(`${agent.name} is not available for this system yet.`);
  const env = opts.env ?? process.env;
  const log = opts.onLog ?? (() => undefined);
  const root = join(opts.toolsDir, agent.id);
  const final = join(root, agent.version);
  const tmp = join(root, `.pasang-${randomUUID()}`);

  if (method === "uvx") {
    const uvx = (() => {
      try {
        return resolveCommand("uvx", [], env).command;
      } catch {
        return null;
      }
    })();
    if (!uvx) throw new Error(`${agent.name} runs with uv. Install uv first (https://docs.astral.sh/uv/), then reopen Nayaka.`);
    const d = agent.distribution.uvx!;
    return { command: uvx, args: [d.package, ...(d.args ?? [])], env: d.env ?? {} };
  }

  mkdirSync(tmp, { recursive: true });
  try {
    let out: InstalledAgent;
    if (method === "binary") {
      const t = opts.target ?? platformTarget();
      const b = agent.distribution.binary![t && agent.distribution.binary![t] ? t : "darwin-x86_64"];
      log(`Downloading ${b.archive}\n`);
      const buf = await (opts.get ?? ((u) => download(u, MAX_ARCHIVE_BYTES, 20 * 60_000)))(b.archive);
      if (b.sha256) {
        const got = createHash("sha256").update(buf).digest("hex");
        if (got !== b.sha256) throw new Error(`Downloaded file ${agent.name} does not match the SHA-256 in the registry. Installation cancelled.`);
      }
      await extract(buf, b.archive, tmp, b.cmd);
      const exe = inside(tmp, b.cmd);
      if (!existsSync(exe)) throw new Error(`Program ${b.cmd} was not found in the ${agent.name} archive.`);
      if (process.platform !== "win32") chmodSync(exe, 0o755);
      out = { command: inside(final, b.cmd), args: b.args ?? [], env: b.env ?? {}, dir: final };
    } else {
      const d = agent.distribution.npx!;
      writeFileSync(join(tmp, "package.json"), JSON.stringify({ name: "nayaka-agent", private: true }));
      const npmArgs = ["install", "--no-audit", "--no-fund", "--omit=dev", "--prefix", tmp, d.package];
      log(`npm ${npmArgs.join(" ")}\n`);
      if (opts.runNpm) await opts.runNpm(npmArgs, tmp);
      else {
        let npm: { command: string; args: string[] };
        try {
          npm = resolveCommand("npm", npmArgs, env);
        } catch {
          throw new Error(`${agent.name} is installed through npm. Install Node.js from https://nodejs.org (LTS version), then try again.`);
        }
        await run(npm.command, npm.args, tmp, log, env);
      }
      const name = npmName(d.package);
      const bin = npmBin(join(tmp, "node_modules", ...name.split("/")), name);
      const rel = bin.slice(tmp.length + 1);
      const js = /\.(c|m)?js$/i.test(bin) || /^#!.*\bnode\b/.test(readFileSync(bin, "utf8").slice(0, 200));
      out = { command: join(final, rel), args: d.args ?? [], env: d.env ?? {}, dir: final, ...(js ? { runtime: "node" as const } : {}) };
    }
    rmSync(final, { recursive: true, force: true });
    renameSync(tmp, final);
    log(`${agent.name} ${agent.version} installed.\n`);
    return out;
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

/** Menghapus semua versi agent ini dari folder alat. */
export function removeAgentFiles(toolsDir: string, id: string): void {
  if (!ID.test(id)) return;
  rmSync(join(toolsDir, id), { recursive: true, force: true });
}

/** Membandingkan dua versi "x.y.z[-pre]". Positif kalau a lebih baru. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [main, pre] = v.replace(/^v/, "").split("-", 2);
    return { nums: main.split(".").map((n) => Number.parseInt(n, 10) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) return d;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre.localeCompare(y.pre, undefined, { numeric: true });
}

