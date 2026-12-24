import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MeasuredDay } from "./agent-usage";
import type { CostDay, CostLine, CostView, UiEvent } from "../shared/types";

const KEEP_DAYS = 31;
const SHOW_DAYS = 14;
/** A source's baseline is dropped after this many days without a report. */
const PRUNE_REPORTS_DAYS = 90;

interface StoredLine {
  costs: Record<string, number>;
  tokens: number;
  prompts: number;
  /** Optional, added in v3: tokens taken from usage_update context size, for agents that never send PromptResponse.usage. */
  ctxTokens?: number;
  /** Optional, added in v3 r15: split of `tokens` as the agent reported it (input without cache, output, cache reads). */
  input?: number;
  output?: number;
  cached?: number;
}

/**
 * Last cumulative report of one source (session + group member). It is kept in costs.json so a
 * restart continues the count instead of adding the whole session total again.
 */
interface LastReport {
  cost: number;
  currency: string;
  tokens: number;
  sawTokens: boolean;
  used: number;
  input: number;
  output: number;
  cached: number;
  /** Tanggal laporan terakhir (YYYY-MM-DD). Jika tidak ada, saat dimuat diberi tanggal hari ini. */
  at: string;
}

interface Stored {
  days: Record<string, Record<string, StoredLine>>;
  budget: number | null;
  /** Optional, added in v3: USD per 1M tokens per agent, overrides DEFAULT_RATES. */
  rates?: Record<string, number>;
  /** Optional, added in r31: last report per source, the baseline across restarts. */
  reports?: Record<string, LastReport>;
}

/**
 * Rough USD per 1M tokens for agents that report tokens but no cost, at the list input price of each
 * agent's default model (output and cache discounts ignored, so treat it as an estimate only).
 * Sources, list prices as of 2026: OpenAI API pricing (gpt-5-codex $1.25/M input),
 * Google Gemini API pricing (gemini-3-pro $2.00/M input up to 200k), DeepSeek API pricing
 * (deepseek-chat $0.28/M input, cache miss). OpenCode has no entry: it runs whatever model the user
 * configured (here a local router), so a default price would be made up. Override any agent with
 * "rates": { "opencode": 0.5 } in costs.json.
 */
export const DEFAULT_RATES: Readonly<Record<string, number>> = { codex: 1.25, antigravity: 2.0, deepseek: 0.28 };

/**
 * List prices in USD per 1M tokens (input, output, cache read) of each agent's default model, as of 2026:
 * gpt-5-codex 1.25 / 10 / 0.125, gemini-3-pro (≤200k) 2.00 / 12.00 / 0.20, deepseek-chat 0.28 / 0.42 / 0.028.
 * Used when the agent reports its token split but no cost: tokens are measured, the price is the list price.
 */
export const PRICES: Readonly<Record<string, { input: number; output: number; cached: number }>> = {
  codex: { input: 1.25, output: 10, cached: 0.125 },
  antigravity: { input: 2, output: 12, cached: 0.2 },
  deepseek: { input: 0.28, output: 0.42, cached: 0.028 },
};

/** Usage recorded outside this tracker, passed to view() by the caller. */
export interface ExternalUsage {
  /** Local model router totals per day (all of its clients). */
  router?: Record<string, MeasuredDay>;
  /** Per agent, per day: usage from the agent's own session logs, replaces the tracker's token numbers. */
  agents?: Record<string, Record<string, MeasuredDay>>;
}

const isLocalUrl = (u: unknown): u is string => typeof u === "string" && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(u);
const readJson = (file: string): Record<string, any> | null => {
  try {
    // JSONC: drop whole-line comments and trailing commas (opencode.jsonc); a file that still fails counts as unknown.
    const text = readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1");
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * Agents whose default model runs through a server on this machine (agent id -> base URL).
 * Pi: ~/.pi/agent settings.json defaultProvider -> models.json providers[p].baseUrl.
 * OpenCode: ~/.config/opencode/opencode.json(c) "model" = "provider/name" -> provider[p].options.baseURL.
 * shortcut: reads the default model only; a session that picks another model in the agent still shows "local".
 */
export function detectLocalAgents(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  const piProvider = readJson(join(home, ".pi/agent/settings.json"))?.defaultProvider;
  const piUrl = typeof piProvider === "string" ? readJson(join(home, ".pi/agent/models.json"))?.providers?.[piProvider]?.baseUrl : undefined;
  if (isLocalUrl(piUrl)) out.pi = piUrl;
  const oc = readJson(join(home, ".config/opencode/opencode.jsonc")) ?? readJson(join(home, ".config/opencode/opencode.json"));
  const ocProvider = typeof oc?.model === "string" ? oc.model.split("/")[0] : undefined;
  const ocUrl = ocProvider ? oc?.provider?.[ocProvider]?.options?.baseURL : undefined;
  if (isLocalUrl(ocUrl)) out.opencode = ocUrl;
  // DeepSeek Harness keeps its endpoint in ~/.dsh/.env (credentials, never read). Its profile names the model:
  // a name that is not a DeepSeek model only exists on a custom endpoint, here the local router.
  const dsh = (() => {
    try {
      return /^\s*model:\s*"?([^"\n]+)"?\s*$/m.exec(readFileSync(join(home, ".dsh/profiles/acp/cordis.patch.yml"), "utf8"))?.[1]?.trim();
    } catch {
      return undefined;
    }
  })();
  if (dsh && !/^deepseek-/.test(dsh)) out.deepseek = `a custom endpoint (model ${dsh})`;
  return out;
}

/** Local date YYYY-MM-DD. */
export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const reported = (l: { costs: Record<string, number> }) => Object.keys(l.costs).length > 0;

/**
 * Records cost and tokens per agent per day.
 * Agents report cost and tokens as session totals; the delta since the previous report is recorded.
 * Agents without a cost report still get tokens and prompt counts, and an estimate from the rate table.
 */
export class CostTracker {
  private data: Stored = { days: {}, budget: null };
  private dirty = false;

  constructor(
    private readonly file: string,
    private readonly now: () => Date = () => new Date(),
    /** Agent id -> local base URL, from detectLocalAgents: shown as US$0 instead of "no price". */
    private readonly local: Readonly<Record<string, string>> = {},
  ) {
    try {
      if (existsSync(file)) {
        const v = JSON.parse(readFileSync(file, "utf8")) as Partial<Stored>;
        if (v && typeof v.days === "object" && v.days) this.data.days = v.days;
        if (typeof v.budget === "number" && v.budget > 0) this.data.budget = v.budget;
        if (v.rates && typeof v.rates === "object") {
          const rates = Object.entries(v.rates).filter(([, r]) => typeof r === "number" && Number.isFinite(r) && r >= 0);
          if (rates.length) this.data.rates = Object.fromEntries(rates);
        }
        // The baseline is the same object save() writes back, so a settings save after a restart
        // can never drop it. Entries that cannot be trusted are left out: a negative total would
        // count the next report as a drop, and a cost without a currency has no baseline to match.
        const reports: Record<string, LastReport> = {};
        const today = localDate(this.now());
        for (const [k, r] of Object.entries(v.reports && typeof v.reports === "object" ? v.reports : {})) {
          if (!r || typeof r !== "object") continue;
          const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
          const e: LastReport = {
            cost: n(r.cost), currency: typeof r.currency === "string" ? r.currency : "", tokens: n(r.tokens),
            sawTokens: r.sawTokens === true, used: n(r.used), input: n(r.input), output: n(r.output), cached: n(r.cached),
            at: typeof r.at === "string" ? r.at : today,
          };
          const negative = [e.cost, e.tokens, e.used, e.input, e.output, e.cached].some((x) => x < 0);
          if (negative || (e.cost > 0 && !e.currency)) continue;
          reports[k] = e;
        }
        if (Object.keys(reports).length) this.data.reports = reports;
      }
    } catch {
      // Broken file: start empty, the old file is overwritten on the next save.
    }
    this.applyCorrections();
  }

  /**
   * costs-corrections.json next to costs.json: { "YYYY-MM-DD": { agent: { USD: amount } } }.
   * Replaces the recorded cost of those past days once, then the file is renamed. The app keeps
   * costs.json in memory, so editing it while the app runs would be undone by the next save.
   */
  private applyCorrections(): void {
    const file = join(dirname(this.file), "costs-corrections.json");
    if (!existsSync(file)) return;
    const fixes = readJson(file);
    const today = localDate(this.now());
    for (const [date, agents] of Object.entries(fixes ?? {})) {
      if (date >= today || !agents || typeof agents !== "object") continue;
      for (const [agent, costs] of Object.entries(agents as Record<string, Record<string, unknown>>)) {
        const line = this.data.days[date]?.[agent];
        const valid = Object.entries(costs ?? {}).filter((c): c is [string, number] => typeof c[1] === "number" && Number.isFinite(c[1]) && c[1] >= 0);
        if (!line || !valid.length) continue;
        line.costs = Object.fromEntries(valid);
        this.dirty = true;
      }
    }
    try {
      this.save();
      renameSync(file, `${file}.${fixes ? "applied" : "invalid"}`);
    } catch {
      // Not saved: the corrections are read again on the next start, with the same result.
    }
  }

  /** Baseline of one source: the last cumulative report it sent. */
  private prev(source: string): LastReport {
    const today = localDate(this.now());
    return this.data.reports?.[source] ?? { cost: 0, currency: "", tokens: 0, sawTokens: false, used: 0, input: 0, output: 0, cached: 0, at: today };
  }

  private remember(source: string, r: LastReport): void {
    // Every report refreshes the date, so an entry is pruned only when its source has been silent for 90 days.
    (this.data.reports ??= {})[source] = { ...r, at: localDate(this.now()) };
    this.dirty = true;
  }

  private line(agent: string): StoredLine {
    const date = localDate(this.now());
    const day = (this.data.days[date] ??= {});
    return (day[agent] ??= { costs: {}, tokens: 0, prompts: 0 });
  }

  /** Called for every agent event. source = session key + group member (if any). */
  observe(source: string, agent: string, event: UiEvent): void {
    const prev = this.prev(source);
    if (event.kind === "usage") {
      const used = Number.isFinite(event.usage.used) && event.usage.used > 0 ? event.usage.used : prev.used;
      if (!event.usage.cost) {
        this.remember(source, { ...prev, used });
        return;
      }
      const { amount, currency } = event.usage.cost;
      if (!Number.isFinite(amount) || amount < 0) return;
      // Currency changed, or the number dropped (new session in the agent): count from this report.
      const base = prev.currency === currency && amount >= prev.cost ? prev.cost : 0;
      const delta = amount - base;
      this.remember(source, { ...prev, used, cost: amount, currency });
      if (delta > 0 || amount === 0) {
        const l = this.line(agent);
        l.costs[currency] = (l.costs[currency] ?? 0) + delta;
      }
    } else if (event.kind === "tokens") {
      const t = event.tokens;
      const step = (now: number, before: number) => (now >= before ? now - before : now);
      const delta = step(t.total, prev.tokens);
      // Agents count cache reads inside input; keep input without them so the three parts add up.
      const input = Math.max(0, t.input - t.cachedRead);
      const d = { input: step(input, prev.input), output: step(t.output, prev.output), cached: step(t.cachedRead, prev.cached) };
      this.remember(source, { ...prev, tokens: t.total, sawTokens: true, input, output: t.output, cached: t.cachedRead });
      if (delta > 0 || d.input + d.output + d.cached > 0) {
        const l = this.line(agent);
        l.tokens += delta;
        l.input = (l.input ?? 0) + d.input;
        l.output = (l.output ?? 0) + d.output;
        l.cached = (l.cached ?? 0) + d.cached;
      }
    } else if (event.kind === "turn_end") {
      const l = this.line(agent);
      l.prompts += 1;
      // DeepSeek Harness and Pi send only usage_update (context size), never PromptResponse.usage.
      // The context at the end of a turn is about what the last request sent, so count it as a lower bound.
      if (!prev.sawTokens && prev.used > 0) l.ctxTokens = (l.ctxTokens ?? 0) + prev.used;
      this.dirty = true;
    }
  }

  /** Closed sources need not be remembered. */
  forget(prefix: string): void {
    for (const k of Object.keys(this.data.reports ?? {})) {
      if (k === prefix || k.startsWith(`${prefix}:`)) {
        delete this.data.reports![k];
        // Dirty, or the deletion is lost on the next restart and the old baseline comes back.
        this.dirty = true;
      }
    }
  }

  setBudget(daily: number | null): void {
    if (daily !== null && (!Number.isFinite(daily) || daily <= 0 || daily > 100_000)) throw new Error("Batas harian harus angka lebih dari 0.");
    this.data.budget = daily;
    this.dirty = true;
    this.save();
  }

  get budget(): number | null {
    return this.data.budget;
  }

  /** A rate in costs.json wins, then a local server (free here), then the list price. */
  private rate(agent: string): number | undefined {
    return this.data.rates?.[agent] ?? (this.local[agent] ? 0 : DEFAULT_RATES[agent]);
  }

  private toLine(agent: string, l: StoredLine, measured?: MeasuredDay): CostLine {
    const ctx = l.ctxTokens ?? 0;
    const out: CostLine = { agent, costs: { ...l.costs }, tokens: l.tokens + ctx, prompts: l.prompts };
    if (measured) {
      // The agent's own session log: exact split, replaces the context-size approximation.
      Object.assign(out, { input: measured.input, output: measured.output, cached: measured.cached, tokens: measured.input + measured.output + measured.cached });
    } else {
      if (ctx > 0) out.tokensApprox = true;
      if (l.input || l.output || l.cached) Object.assign(out, { input: l.input ?? 0, output: l.output ?? 0, cached: l.cached ?? 0 });
    }
    // Provider-reported cost is authoritative; never add an estimate on top of it.
    if (reported(l)) return out;
    if (out.tokens === 0 && !this.local[agent]) return out;
    const userRate = this.data.rates?.[agent];
    const price = PRICES[agent];
    if (userRate === undefined && this.local[agent]) out.local = this.local[agent];
    else if (userRate === undefined && price && out.input !== undefined && !out.tokensApprox) {
      out.measuredUsd = ((out.input ?? 0) * price.input + (out.output ?? 0) * price.output + (out.cached ?? 0) * price.cached) / 1_000_000;
    } else {
      const rate = this.rate(agent);
      if (rate !== undefined && out.tokens > 0) {
        out.estUsd = (out.tokens / 1_000_000) * rate;
        out.rate = rate;
      }
    }
    return out;
  }

  private lines(date: string, ext: ExternalUsage): CostLine[] {
    const day = this.data.days[date] ?? {};
    const lines = Object.entries(day).map(([agent, l]) => this.toLine(agent, l, ext.agents?.[agent]?.[date]));
    for (const [agent, history] of Object.entries(ext.agents ?? {})) {
      const log = history[date];
      if (log && !Object.hasOwn(day, agent)) {
        lines.push(this.toLine(agent, { costs: {}, tokens: 0, prompts: log.requests }, log));
      }
    }
    const r = ext.router?.[date];
    if (r && (r.requests > 0 || r.input > 0 || r.output > 0 || r.cost !== undefined)) {
      lines.push({ agent: "router", router: true, costs: {}, tokens: r.input + r.output, prompts: r.requests, input: Math.max(0, r.input - r.cached), output: r.output, cached: r.cached, measuredUsd: r.cost });
    }
    const usd = (l: CostLine) => (l.costs.USD ?? 0) + (l.measuredUsd ?? 0) + (l.estUsd ?? 0);
    return lines.sort((a, b) => usd(b) - usd(a) || b.tokens - a.tokens);
  }

  /** Reported USD only: the daily limit is never triggered by an estimate. */
  todayUsd(): number {
    const day = this.data.days[localDate(this.now())] ?? {};
    return Object.values(day).reduce((n, l) => n + (l.costs.USD ?? 0), 0);
  }

  /** true when the daily limit is reached. */
  overBudget(): boolean {
    return this.data.budget !== null && this.todayUsd() >= this.data.budget;
  }

  view(ext: ExternalUsage = {}): CostView {
    const allDates = new Set([...Object.keys(this.data.days), ...Object.keys(ext.router ?? {})]);
    for (const history of Object.values(ext.agents ?? {})) {
      for (const date of Object.keys(history)) allDates.add(date);
    }
    const dates = [...allDates].sort().reverse().slice(0, SHOW_DAYS);
    const days: CostDay[] = dates.map((date) => ({ date, lines: this.lines(date, ext) }));
    const today = this.lines(localDate(this.now()), ext);
    const sum = (f: (l: CostLine) => number) => today.reduce((n, l) => n + f(l), 0);
    return {
      days,
      budget: this.data.budget,
      todayUsd: this.todayUsd(),
      // Router tokens are the same tokens the routed agents already count.
      todayTokens: sum((l) => (l.router ? 0 : l.tokens)),
      // Token split × list price is arithmetic, not a bill: it joins the estimate, never the actual total.
      todayEstUsd: sum((l) => (l.estUsd ?? 0) + (l.router ? 0 : (l.measuredUsd ?? 0))),
      todayMeasuredUsd: today.find((l) => l.router)?.measuredUsd,
    };
  }

  save(): void {
    if (!this.dirty) return;
    const keep = Object.keys(this.data.days).sort().slice(-KEEP_DAYS);
    const days = Object.fromEntries(keep.map((d) => [d, this.data.days[d]]));
    // A source silent for more than 90 days loses its baseline; within 90 days it is kept, so a
    // resumed session still continues its cumulative total instead of counting it twice.
    const cutoffDate = new Date(this.now());
    cutoffDate.setDate(cutoffDate.getDate() - PRUNE_REPORTS_DAYS);
    const cutoff = localDate(cutoffDate);
    const reports: Record<string, LastReport> = {};
    for (const [source, r] of Object.entries(this.data.reports ?? {})) {
      if (r.at >= cutoff) reports[source] = r;
    }
    const { reports: _live, ...rest } = this.data;
    // reports is the pruned baseline; an empty one is left out.
    const out: Stored = { ...rest, days, ...(Object.keys(reports).length ? { reports } : {}) };
    this.data.days = days;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(out));
    renameSync(`${this.file}.tmp`, this.file);
    this.dirty = false;
  }
}
