import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { HistoryTurn } from "./agent-session";

/**
 * Membaca sesi lama Claude Code (~/.claude/projects/<folder>/<id>.jsonl) dan Codex (~/.codex/sessions/.../rollout-*.jsonl)
 * supaya bisa dilanjutkan di Nayaka. Hanya membaca; file aslinya tidak diubah.
 */

export type ForeignAgent = "claude" | "codex";

export interface ForeignSession {
  agent: ForeignAgent;
  /** Id sesi milik agent itu (Claude Code: dipakai untuk memuat ulang sesi lewat ACP). */
  id: string;
  file: string;
  cwd: string;
  title: string;
  updatedAt: number;
  bytes: number;
}

export interface ParsedSession {
  id: string;
  cwd: string;
  history: HistoryTurn[];
}

export function claudeDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
}

export function codexDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
}

const MAX_FILE = 50 * 1024 * 1024;
const MAX_TEXT = 20_000;

function lines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as unknown;
      if (v && typeof v === "object") out.push(v as Record<string, unknown>);
    } catch {
      // Baris rusak (mis. file terpotong) dilewati.
    }
  }
  return out;
}

const clip = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s);

/** Teks pengguna yang sebenarnya, tanpa sisipan otomatis dari agent. null kalau bukan pesan pengguna. */
function userText(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  const cmd = /^<command-name>([^<]+)<\/command-name>/.exec(t) ?? /<command-name>([^<]+)<\/command-name>/.exec(t);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1]?.trim();
    return `${cmd[1].trim()}${args ? ` ${args}` : ""}`;
  }
  if (/^<(local-command-|environment_context|user_instructions|system-reminder|command-message)/.test(t) || t.startsWith("Caveat:")) return null;
  return t;
}

function toolLabel(name: string, input: unknown): string {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const hint = o.file_path ?? o.path ?? o.command ?? o.pattern ?? o.url ?? o.description;
  const h = Array.isArray(hint) ? hint.join(" ") : typeof hint === "string" ? hint : "";
  return h ? `${name} ${h.slice(0, 120)}` : name;
}

class Builder {
  history: HistoryTurn[] = [];
  private tools: string[] = [];
  user(text: string): void {
    this.flush();
    this.history.push({ request: clip(text), response: "" });
  }
  agent(text: string): void {
    const last = this.history[this.history.length - 1];
    if (!last || !text.trim()) return;
    last.response = clip(last.response ? `${last.response}\n\n${text.trim()}` : text.trim());
  }
  tool(label: string): void {
    if (this.history.length) this.tools.push(label);
  }
  private flush(): void {
    const last = this.history[this.history.length - 1];
    if (last && !last.response && this.tools.length) {
      // Giliran tanpa jawaban teks: catat langkah alatnya supaya agent baru tahu apa yang sempat dikerjakan.
      last.incomplete = "tidak ada jawaban teks";
      last.tools = this.tools.slice(-30);
    }
    this.tools = [];
  }
  done(): HistoryTurn[] {
    this.flush();
    return this.history;
  }
}

/** Percakapan Claude Code (.jsonl). */
export function parseClaude(text: string): ParsedSession {
  const b = new Builder();
  let id = "";
  let cwd = "";
  for (const o of lines(text)) {
    if (typeof o.sessionId === "string" && !id) id = o.sessionId;
    if (typeof o.cwd === "string" && !cwd) cwd = o.cwd;
    if (o.isSidechain || o.isMeta) continue;
    const msg = o.message as { role?: string; content?: unknown } | undefined;
    if (!msg) continue;
    const parts = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : Array.isArray(msg.content) ? (msg.content as Record<string, unknown>[]) : [];
    if (o.type === "user") {
      const texts = parts.filter((p) => p.type === "text" && typeof p.text === "string").map((p) => userText(p.text as string)).filter((t): t is string => !!t);
      if (texts.length) b.user(texts.join("\n\n"));
    } else if (o.type === "assistant") {
      for (const p of parts) {
        if (p.type === "text" && typeof p.text === "string") b.agent(p.text);
        else if (p.type === "tool_use" && typeof p.name === "string") b.tool(toolLabel(p.name, p.input));
      }
    }
  }
  return { id, cwd, history: b.done() };
}

/** Percakapan Codex (rollout-*.jsonl), format baru (dengan payload) maupun lama. */
export function parseCodex(text: string): ParsedSession {
  const b = new Builder();
  let id = "";
  let cwd = "";
  for (const o of lines(text)) {
    const item = (o.payload && typeof o.payload === "object" ? o.payload : o) as Record<string, unknown>;
    if (o.type === "session_meta" || (!o.type && typeof o.id === "string" && !item.type)) {
      if (typeof item.id === "string" && !id) id = item.id;
      if (typeof item.cwd === "string" && !cwd) cwd = item.cwd;
      continue;
    }
    if (o.type === "event_msg" || o.type === "turn_context") {
      if (typeof item.cwd === "string" && !cwd) cwd = item.cwd;
      continue;
    }
    if (item.type === "message") {
      const parts = Array.isArray(item.content) ? (item.content as Record<string, unknown>[]) : [];
      const texts = parts.filter((p) => typeof p.text === "string").map((p) => p.text as string);
      if (item.role === "user") {
        for (const t of texts) {
          const env = /<cwd>([^<]+)<\/cwd>/.exec(t);
          if (env && !cwd) cwd = env[1].trim();
        }
        const real = texts.map(userText).filter((t): t is string => !!t);
        if (real.length) b.user(real.join("\n\n"));
      } else if (item.role === "assistant") {
        for (const t of texts) b.agent(t);
      }
    } else if (item.type === "function_call" && typeof item.name === "string") {
      let args: unknown = item.arguments;
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          // biarkan sebagai teks
        }
      }
      b.tool(toolLabel(item.name, args));
    } else if (item.type === "local_shell_call") {
      const action = item.action as { command?: string[] } | undefined;
      b.tool(toolLabel("shell", { command: action?.command }));
    }
  }
  return { id, cwd, history: b.done() };
}

function head(file: string, bytes = 256 * 1024): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    // Baris terakhir bisa terpotong; parser melewatinya.
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function walk(dir: string, depth: number, out: string[]): void {
  if (depth < 0 || !existsSync(dir)) return;
  let names: import("node:fs").Dirent[];
  try {
    names = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of names) {
    const p = join(dir, d.name);
    if (d.isDirectory()) walk(p, depth - 1, out);
    else if (d.isFile() && d.name.endsWith(".jsonl")) out.push(p);
  }
}

/** Sesi lama Claude Code dan Codex di komputer ini, terbaru dulu. */
export function listForeign(env: NodeJS.ProcessEnv = process.env, limit = 150): ForeignSession[] {
  const files: { file: string; agent: ForeignAgent; mtime: number; bytes: number }[] = [];
  for (const [agent, dir, depth] of [["claude", claudeDir(env), 1], ["codex", codexDir(env), 4]] as const) {
    const found: string[] = [];
    walk(dir, depth, found);
    for (const file of found) {
      try {
        const st = statSync(file);
        if (st.size > 0) files.push({ file, agent, mtime: st.mtimeMs, bytes: st.size });
      } catch {
        // file hilang saat dibaca
      }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const out: ForeignSession[] = [];
  for (const f of files) {
    if (out.length >= limit) break;
    let parsed: ParsedSession;
    try {
      const text = head(f.file);
      parsed = f.agent === "claude" ? parseClaude(text) : parseCodex(text);
    } catch {
      continue;
    }
    const first = parsed.history[0]?.request;
    if (!first) continue; // sesi kosong atau hanya sub-agent
    out.push({
      agent: f.agent,
      id: parsed.id || f.file.split(/[\\/]/).pop()!.replace(/\.jsonl$/, ""),
      file: f.file,
      cwd: parsed.cwd,
      title: first.replace(/\s+/g, " ").slice(0, 100),
      updatedAt: f.mtime,
      bytes: f.bytes,
    });
  }
  return out;
}

/** Membaca satu sesi lengkap. File harus berada di folder sesi agent itu. */
export function readForeign(file: string, agent: ForeignAgent, env: NodeJS.ProcessEnv = process.env): ParsedSession {
  const root = resolve(agent === "claude" ? claudeDir(env) : codexDir(env));
  const abs = resolve(file);
  if (!abs.startsWith(root + sep) || !abs.endsWith(".jsonl")) throw new Error("File sesi tidak berada di folder sesi agent.");
  if (statSync(abs).size > MAX_FILE) throw new Error("File sesi lebih dari 50 MB.");
  const text = readFileSync(abs, "utf8");
  const parsed = agent === "claude" ? parseClaude(text) : parseCodex(text);
  if (!parsed.history.length) throw new Error("Sesi ini tidak berisi percakapan.");
  return parsed;
}
