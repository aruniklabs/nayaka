import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";

/**
 * Usage that agents and the local model router record themselves, read-only.
 * Credentials are never opened: only usage totals and session usage records are read.
 */

export interface MeasuredDay {
  input: number;
  output: number;
  cached: number;
  requests: number;
  /** USD as recorded by the router; absent for token-only sources. */
  cost?: number;
}

const localDay = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/**
 * Daily totals of the 9router local model router (~/.9router/db/data.sqlite, table usageDaily).
 * Only the top-level totals of each day are read; per-key and per-account breakdowns are ignored.
 * The totals cover every client of the router, not only Nayaka.
 */
export function routerUsage(dbFile: string, sinceDay: string): Record<string, MeasuredDay> {
  const out: Record<string, MeasuredDay> = {};
  if (!existsSync(dbFile)) return out;
  try {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const rows = db.prepare("SELECT dateKey, data FROM usageDaily WHERE dateKey >= ?").all(sinceDay) as { dateKey: string; data: string }[];
      for (const r of rows) {
        const d = JSON.parse(r.data) as Record<string, unknown>;
        out[r.dateKey] = { input: num(d.promptTokens), output: num(d.completionTokens), cached: num(d.cachedTokens), requests: num(d.requests), cost: typeof d.cost === "number" && Number.isFinite(d.cost) && d.cost >= 0 ? d.cost : undefined };
      }
    } finally {
      db.close();
    }
  } catch {
    // Locked, other schema or no sqlite: no router line.
  }
  return out;
}

/** Adds the usage records of one DeepSeek Harness session log (session.v4.jsonl) to `days`. */
export function addDshSession(text: string, days: Record<string, MeasuredDay>, sinceDay: string): { cwd: string; model: string } {
  let cwd = "";
  let model = "";
  for (const line of text.split("\n")) {
    if (!line) continue;
    if (!cwd && line.includes('"type":"session"')) {
      try {
        cwd = String(JSON.parse(line).cwd ?? "");
      } catch {}
      continue;
    }
    if (!line.includes('"usage"') || !line.includes('"assistant/message"')) continue;
    let o: { time?: number; data?: { usage?: Record<string, unknown>; message?: { source?: { model?: string } } } };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const u = o.data?.usage;
    if (!u || typeof o.time !== "number") continue;
    model = o.data?.message?.source?.model ?? model;
    const day = localDay(o.time);
    if (day < sinceDay) continue;
    const b = (days[day] ??= { input: 0, output: 0, cached: 0, requests: 0 });
    // totalTokens = inputTokens + cacheWriteTokens + cacheReadTokens + outputTokens; cache writes are input too.
    b.input += num(u.inputTokens) + num(u.cacheWriteTokens);
    b.cached += num(u.cacheReadTokens);
    b.output += num(u.outputTokens);
    b.requests += 1;
  }
  return { cwd, model };
}

const dshCache = new Map<string, { mtime: number; days: Record<string, MeasuredDay>; cwd: string; model: string }>();

/**
 * DeepSeek Harness usage from ~/.dsh/sessions/<project>/<id>/session.v4.jsonl.zstd, only for sessions run in a
 * Nayaka worktree (folder "<project>-deepseek-<6 hex>" inside a "worktrees" folder), so direct CLI use is not counted.
 * Returns the per-day totals and the last model seen.
 * shortcut: a Nayaka DeepSeek session started without a worktree is not matched; match its folder too if needed.
 */
export const NAYAKA_DSH_CWD = /[\\/]worktrees[\\/][^\\/]+-deepseek-[0-9a-f]{6}([\\/]|$)/;

export function dshUsage(sessionsDir: string, sinceDay: string, sinceMs: number): { days: Record<string, MeasuredDay>; model: string } {
  const days: Record<string, MeasuredDay> = {};
  let model = "";
  let newest = 0;
  let projects: string[] = [];
  try {
    projects = readdirSync(sessionsDir);
  } catch {
    return { days, model };
  }
  for (const p of projects) {
    let ids: string[] = [];
    try {
      ids = readdirSync(join(sessionsDir, p));
    } catch {
      continue;
    }
    for (const id of ids) {
      const file = join(sessionsDir, p, id, "session.v4.jsonl.zstd");
      let mtime = 0;
      try {
        mtime = statSync(file).mtimeMs;
      } catch {
        continue;
      }
      if (mtime < sinceMs) continue;
      let hit = dshCache.get(file);
      if (!hit || hit.mtime !== mtime) {
        const d: Record<string, MeasuredDay> = {};
        try {
          const info = addDshSession(zstdDecompressSync(readFileSync(file)).toString("utf8"), d, sinceDay);
          hit = { mtime, days: d, ...info };
        } catch {
          continue;
        }
        dshCache.set(file, hit);
      }
      if (!NAYAKA_DSH_CWD.test(hit.cwd)) continue;
      if (hit.model && mtime > newest) {
        newest = mtime;
        model = hit.model;
      }
      for (const [day, v] of Object.entries(hit.days)) {
        if (day < sinceDay) continue;
        const b = (days[day] ??= { input: 0, output: 0, cached: 0, requests: 0 });
        b.input += v.input;
        b.output += v.output;
        b.cached += v.cached;
        b.requests += v.requests;
      }
    }
  }
  return { days, model };
}
