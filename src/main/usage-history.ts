import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Pemakaian token dari riwayat lokal Claude Code dan Codex, termasuk sesi yang dijalankan di luar Nayaka.
 * Hanya token (bukan rupiah/dolar), karena harga tiap model berbeda dan berubah-ubah.
 */

export interface UsageDay {
  day: string;
  agent: "claude" | "codex";
  input: number;
  output: number;
  cached: number;
  messages: number;
}

const dayOf = (ts: unknown): string | null => {
  if (typeof ts !== "string") return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  // Tanggal lokal, sama seperti catatan biaya Nayaka.
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function bucket(map: Map<string, UsageDay>, day: string, agent: UsageDay["agent"]): UsageDay {
  const k = `${agent}:${day}`;
  let b = map.get(k);
  if (!b) {
    b = { day, agent, input: 0, output: 0, cached: 0, messages: 0 };
    map.set(k, b);
  }
  return b;
}

/** Menjumlahkan pemakaian dari isi file Claude Code (.jsonl). `seen` mencegah pesan yang sama dihitung dua kali. */
export function addClaude(text: string, map: Map<string, UsageDay>, sinceDay: string, seen: Set<string>): void {
  for (const line of text.split("\n")) {
    if (!line.includes('"usage"')) continue;
    let o: { type?: string; timestamp?: string; requestId?: string; message?: { id?: string; usage?: Record<string, unknown> } };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const u = o.message?.usage;
    if (o.type !== "assistant" || !u) continue;
    const day = dayOf(o.timestamp);
    if (!day || day < sinceDay) continue;
    const id = `${o.message?.id ?? ""}:${o.requestId ?? ""}`;
    if (id !== ":" && seen.has(id)) continue;
    seen.add(id);
    const b = bucket(map, day, "claude");
    b.input += num(u.input_tokens) + num(u.cache_creation_input_tokens);
    b.cached += num(u.cache_read_input_tokens);
    b.output += num(u.output_tokens);
    b.messages += 1;
  }
}

/** Menjumlahkan pemakaian dari isi file Codex (rollout-*.jsonl), dari event token_count. */
export function addCodex(text: string, map: Map<string, UsageDay>, sinceDay: string): void {
  for (const line of text.split("\n")) {
    if (!line.includes("token_count")) continue;
    let o: { timestamp?: string; payload?: { type?: string; info?: { last_token_usage?: Record<string, unknown> } | null } };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const u = o.payload?.type === "token_count" ? o.payload.info?.last_token_usage : undefined;
    if (!u) continue;
    const day = dayOf(o.timestamp);
    if (!day || day < sinceDay) continue;
    const b = bucket(map, day, "codex");
    const cached = num(u.cached_input_tokens);
    b.input += Math.max(0, num(u.input_tokens) - cached);
    b.cached += cached;
    b.output += num(u.output_tokens);
    b.messages += 1;
  }
}

function filesSince(dir: string, depth: number, since: number, out: string[]): void {
  if (depth < 0 || !existsSync(dir)) return;
  let list: import("node:fs").Dirent[];
  try {
    list = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of list) {
    const p = join(dir, d.name);
    if (d.isDirectory()) filesSince(p, depth - 1, since, out);
    else if (d.isFile() && d.name.endsWith(".jsonl")) {
      try {
        if (statSync(p).mtimeMs >= since) out.push(p);
      } catch {
        // file hilang
      }
    }
  }
}

const MAX_READ = 64 * 1024 * 1024;

function read(file: string): string {
  const size = statSync(file).size;
  const fd = openSync(file, "r");
  try {
    // File yang sangat besar: bagian akhirnya saja (paling baru).
    const len = Math.min(size, MAX_READ);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Pemakaian per hari selama `days` hari terakhir dari folder sesi Claude Code dan Codex. */
export function usageHistory(claudeProjects: string[], codexSessions: string[], days = 14, now = new Date()): UsageDay[] {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  const sinceDay = dayOf(start.toISOString())!;
  const map = new Map<string, UsageDay>();
  const seen = new Set<string>();
  for (const dir of new Set(claudeProjects)) {
    const files: string[] = [];
    filesSince(dir, 2, start.getTime(), files);
    for (const f of files) addClaude(read(f), map, sinceDay, seen);
  }
  for (const dir of new Set(codexSessions)) {
    const files: string[] = [];
    filesSince(dir, 4, start.getTime(), files);
    for (const f of files) addCodex(read(f), map, sinceDay);
  }
  return [...map.values()].sort((a, b) => (a.day === b.day ? a.agent.localeCompare(b.agent) : b.day.localeCompare(a.day)));
}

// ---------- Kuota (batas pemakaian) ----------

export interface LimitWindow {
  /** Persen terpakai, 0–100. */
  percent: number;
  /** Panjang jendela dalam menit (mis. 300 = 5 jam, 10080 = seminggu). */
  windowMinutes: number;
  /** Kapan batas ini direset (ms epoch), kalau diketahui. */
  resetsAt: number | null;
}

export interface QuotaInfo {
  /** Codex: dari event rate_limits terakhir di riwayatnya. */
  limits: LimitWindow[];
  /** Claude Code tidak mencatat batasnya di riwayat lokal: token dalam 5 jam terakhir sebagai perkiraan. */
  tokens5h: number;
  messages5h: number;
  /** Perkiraan reset jendela 5 jam (pesan pertama di jendela + 5 jam). */
  windowResetAt: number | null;
  /** Waktu data terakhir dibaca dari riwayat. */
  seenAt: number | null;
}

function limitOf(v: unknown, at: number): LimitWindow | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const percent = num(o.used_percent);
  const windowMinutes = num(o.window_minutes) || num(o.windowMinutes);
  let resetsAt: number | null = null;
  if (num(o.resets_at)) resetsAt = num(o.resets_at) * (num(o.resets_at) < 1e12 ? 1000 : 1);
  else if (num(o.resets_in_seconds)) resetsAt = at + num(o.resets_in_seconds) * 1000;
  if (!windowMinutes && !percent) return null;
  return { percent: Math.max(0, Math.min(100, percent)), windowMinutes, resetsAt };
}

/** Batas terbaru dari isi file Codex: event token_count yang membawa rate_limits. */
export function codexLimitsFrom(text: string): { limits: LimitWindow[]; at: number } | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes("rate_limits")) continue;
    let o: { timestamp?: string; payload?: { type?: string; rate_limits?: Record<string, unknown> | null } };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const rl = o.payload?.rate_limits;
    if (!rl) continue;
    const at = o.timestamp ? new Date(o.timestamp).getTime() || Date.now() : Date.now();
    const limits = [limitOf(rl.primary, at), limitOf(rl.secondary, at)].filter((x): x is LimitWindow => !!x);
    if (limits.length) return { limits, at };
  }
  return null;
}

/** Token Claude Code dalam 5 jam terakhir dari isi file .jsonl. */
export function claudeWindowFrom(texts: string[], now: number): { tokens: number; messages: number; first: number | null } {
  const since = now - 5 * 3600_000;
  let tokens = 0;
  let messages = 0;
  let first: number | null = null;
  const seen = new Set<string>();
  for (const text of texts) {
    for (const line of text.split("\n")) {
      if (!line.includes('"usage"')) continue;
      let o: { type?: string; timestamp?: string; requestId?: string; message?: { id?: string; usage?: Record<string, unknown> } };
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      const u = o.message?.usage;
      if (o.type !== "assistant" || !u || !o.timestamp) continue;
      const t = new Date(o.timestamp).getTime();
      if (!(t >= since && t <= now + 60_000)) continue;
      const id = `${o.message?.id ?? ""}:${o.requestId ?? ""}`;
      if (id !== ":" && seen.has(id)) continue;
      seen.add(id);
      tokens += num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.output_tokens);
      messages += 1;
      if (first === null || t < first) first = t;
    }
  }
  return { tokens, messages, first };
}

export function quotaFor(agent: "claude" | "codex", dir: string, now = Date.now()): QuotaInfo {
  const empty: QuotaInfo = { limits: [], tokens5h: 0, messages5h: 0, windowResetAt: null, seenAt: null };
  const files: string[] = [];
  if (agent === "codex") {
    filesSince(dir, 4, now - 8 * 86400_000, files);
    files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    for (const f of files.slice(0, 5)) {
      const r = codexLimitsFrom(read(f));
      if (r) return { ...empty, limits: r.limits, seenAt: r.at };
    }
    return empty;
  }
  filesSince(dir, 2, now - 5 * 3600_000, files);
  const w = claudeWindowFrom(files.map(read), now);
  return { ...empty, tokens5h: w.tokens, messages5h: w.messages, windowResetAt: w.first ? w.first + 5 * 3600_000 : null, seenAt: w.first ? now : null };
}
