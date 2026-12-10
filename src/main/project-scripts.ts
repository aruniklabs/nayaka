import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * Script proyek: perintah persiapan yang otomatis jalan di setiap salinan terpisah baru (mis. npm install),
 * dan tombol aksi (mis. "Tes: npm test") yang bisa dijalankan dari sesi. Disimpan per folder proyek.
 */

export interface ProjectAction {
  name: string;
  command: string;
}

export interface ProjectScripts {
  /** Dijalankan di salinan terpisah yang baru dibuat, sebelum pesan pertama dikirim ke agent. */
  setup?: string;
  actions: ProjectAction[];
}

const MAX_ACTIONS = 12;

/** Membaca daftar aksi dari teks "Nama: perintah" per baris. Baris tanpa titik dua dilewati. */
export function parseActions(text: string): ProjectAction[] {
  const out: ProjectAction[] = [];
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim().slice(0, 40);
    const command = line.slice(i + 1).trim().slice(0, 1000);
    if (name && command && !out.some((a) => a.name === name)) out.push({ name, command });
    if (out.length >= MAX_ACTIONS) break;
  }
  return out;
}

export function formatActions(list: ProjectAction[]): string {
  return list.map((a) => `${a.name}: ${a.command}`).join("\n");
}

export function cleanScripts(raw: unknown): ProjectScripts {
  const r = (raw && typeof raw === "object" ? raw : {}) as { setup?: unknown; actions?: unknown };
  const setup = typeof r.setup === "string" ? r.setup.trim().slice(0, 1000) : "";
  const actions = Array.isArray(r.actions)
    ? parseActions(
        r.actions
          .filter((a): a is ProjectAction => !!a && typeof a === "object" && typeof (a as ProjectAction).name === "string" && typeof (a as ProjectAction).command === "string")
          .map((a) => `${a.name.replace(/:/g, " ")}: ${a.command}`)
          .join("\n"),
      )
    : [];
  return { ...(setup ? { setup } : {}), actions };
}

export class ProjectScriptStore {
  private data: Record<string, ProjectScripts> = {};

  constructor(private readonly file: string) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw)) this.data[k] = cleanScripts(v);
    } catch {
      // belum ada
    }
  }

  private keyOf(dir: string): string {
    const k = resolve(dir);
    return process.platform === "win32" ? k.toLowerCase() : k;
  }

  get(dir: string): ProjectScripts {
    return this.data[this.keyOf(dir)] ?? { actions: [] };
  }

  set(dir: string, scripts: unknown): ProjectScripts {
    const clean = cleanScripts(scripts);
    const k = this.keyOf(dir);
    if (!clean.setup && !clean.actions.length) delete this.data[k];
    else this.data[k] = clean;
    if (!existsSync(dirname(this.file))) mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    return clean;
  }
}

export interface ScriptRun {
  done: Promise<{ code: number | null; output: string; timedOut: boolean }>;
  kill(): void;
}

const MAX_OUTPUT = 20_000;

/** Menjalankan perintah lewat shell di `cwd`. Keluarannya dikirim bertahap ke `onOutput`, dan ekornya dikembalikan. */
export function runScript(command: string, cwd: string, onOutput: (text: string) => void, timeoutMs = 15 * 60_000): ScriptRun {
  // Di macOS/Linux proses dijalankan dalam grup sendiri supaya anak-anaknya ikut berhenti saat dihentikan.
  const child = spawn(command, { cwd, shell: true, windowsHide: true, detached: process.platform !== "win32", env: { ...process.env, CI: "1", FORCE_COLOR: "0" } });
  let output = "";
  let timedOut = false;
  const take = (b: Buffer) => {
    const t = b.toString("utf8");
    output = (output + t).slice(-MAX_OUTPUT);
    onOutput(t);
  };
  child.stdout?.on("data", take);
  child.stderr?.on("data", take);
  const kill = () => {
    if (child.exitCode !== null || child.killed) return;
    if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
    else {
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs);
  const done = new Promise<{ code: number | null; output: string; timedOut: boolean }>((res) => {
    child.on("error", (err) => {
      clearTimeout(timer);
      res({ code: null, output: `${output}\n${err.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      res({ code, output, timedOut });
    });
  });
  return { done, kill };
}

/** Saran perintah persiapan dari isi folder (dipakai sebagai contoh di formulir). */
export function suggestSetup(dir: string): string | undefined {
  const has = (f: string) => existsSync(resolve(dir, f));
  if (has("pnpm-lock.yaml")) return "pnpm install";
  if (has("yarn.lock")) return "yarn install";
  if (has("bun.lockb") || has("bun.lock")) return "bun install";
  if (has("package-lock.json") || has("package.json")) return "npm install";
  if (has("requirements.txt")) return "pip install -r requirements.txt";
  if (has("Cargo.toml")) return "cargo fetch";
  if (has("go.mod")) return "go mod download";
  return undefined;
}
