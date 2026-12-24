import { execFile } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { LimitWindow } from "./usage-history";

/** Bagian Claude Agent SDK yang dipakai di sini. */
interface UsageQuery {
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(): Promise<unknown>;
  close(): void;
}
export type StartQuery = (input: { prompt: AsyncIterable<never>; options: Record<string, unknown> }) => UsageQuery;

/** Batas 5 jam dan mingguan dari jawaban Claude Code; kosong kalau akun tidak punya batas langganan atau bentuknya berubah. */
export function claudeLimitsFrom(value: unknown): LimitWindow[] {
  const limits = (value as { rate_limits?: Record<string, unknown> | null } | null)?.rate_limits;
  if (!limits || typeof limits !== "object") return [];
  const out: LimitWindow[] = [];
  for (const [key, windowMinutes] of [["five_hour", 300], ["seven_day", 10080]] as const) {
    const w = limits[key] as { utilization?: unknown; resets_at?: unknown } | null | undefined;
    const percent = w?.utilization;
    if (typeof percent !== "number" || !(percent >= 0 && percent <= 100)) continue;
    const at = typeof w?.resets_at === "string" ? Date.parse(w.resets_at) : NaN;
    out.push({ percent, windowMinutes, resetsAt: Number.isFinite(at) ? at : null });
  }
  return out;
}

export async function loadQuery(appRoot: string): Promise<StartQuery> {
  const url = pathToFileURL(join(appRoot, "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs")).href;
  return ((await import(url)) as { query: StartQuery }).query;
}

/**
 * Menanyakan sisa batas ke Claude Code lewat SDK resminya. Tidak ada pesan yang dikirim ke model:
 * prompt-nya aliran kosong, dan pengaturan pengguna (hook, MCP) tidak dimuat.
 */
export async function readClaudeLimits(start: StartQuery, env: NodeJS.ProcessEnv, cwd: string, timeoutMs = 20_000): Promise<LimitWindow[]> {
  let finish = () => {};
  const done = new Promise<void>((resolve) => (finish = resolve));
  let timer: NodeJS.Timeout | undefined;
  const q = start({
    prompt: (async function* (): AsyncGenerator<never> { await done; })(),
    options: {
      cwd, env, settingSources: [], mcpServers: {}, strictMcpConfig: true, persistSession: false,
      ...(env.CLAUDE_CODE_EXECUTABLE ? { pathToClaudeCodeExecutable: env.CLAUDE_CODE_EXECUTABLE } : {}),
    },
  });
  try {
    return claudeLimitsFrom(await Promise.race([
      q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Claude Code did not report its limits in time.")), timeoutMs); }),
    ]));
  } finally {
    clearTimeout(timer);
    finish();
    q.close();
  }
}

const AGY_WINDOWS: Record<string, number> = { weekly: 10080, daily: 1440, "5h": 300, five_hour: 300, "5_hour": 300 };

/** Batas dari `agy usage --json`. Bentuk yang tidak dikenal dilewati, tidak ditebak. */
export function antigravityLimitsFrom(value: unknown): LimitWindow[] {
  const groups = (value as { command?: { data?: { groups?: unknown } } } | null)?.command?.data?.groups;
  if (!Array.isArray(groups)) return [];
  const out: LimitWindow[] = [];
  for (const g of groups) {
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      const left = b?.remaining_fraction;
      const windowMinutes = AGY_WINDOWS[String(b?.window)];
      if (typeof left !== "number" || !(left >= 0 && left <= 1) || !windowMinutes) continue;
      const at = typeof b.reset_time === "string" ? Date.parse(b.reset_time) : NaN;
      out.push({
        percent: (1 - left) * 100, windowMinutes, resetsAt: Number.isFinite(at) ? at : null,
        ...(typeof g.name === "string" && g.name ? { group: g.name } : {}),
      });
    }
  }
  return out;
}

/** Perintah resmi Antigravity: tidak mengirim pesan ke model, dan berhenti dengan galat kalau belum login. */
export function readAntigravityLimits(command: string, env: NodeJS.ProcessEnv, cwd: string, timeoutMs = 20_000): Promise<LimitWindow[]> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, ["usage", "--json"], { env, cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, out) => {
      if (err) return reject(err);
      try {
        resolve(antigravityLimitsFrom(JSON.parse(out)));
      } catch (e) {
        reject(e);
      }
    });
    child.stdin?.end();
  });
}
