import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CostDay, CostLine, CostView, UiEvent } from "../shared/types";

const KEEP_DAYS = 31;
const SHOW_DAYS = 14;

interface Stored {
  days: Record<string, Record<string, { costs: Record<string, number>; tokens: number; prompts: number }>>;
  budget: number | null;
}

/** Tanggal lokal YYYY-MM-DD. */
export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Mencatat biaya dan token per agent per hari.
 * Agent melaporkan biaya dan token sebagai jumlah total sesi; yang dicatat adalah selisihnya sejak laporan terakhir.
 * Agent yang tidak melaporkan biaya tetap dihitung token dan jumlah pesannya.
 */
export class CostTracker {
  private data: Stored = { days: {}, budget: null };
  /** Laporan terakhir per sumber (sesi + anggota grup). */
  private last = new Map<string, { cost: number; currency: string; tokens: number }>();
  private dirty = false;

  constructor(private readonly file: string, private readonly now: () => Date = () => new Date()) {
    try {
      if (existsSync(file)) {
        const v = JSON.parse(readFileSync(file, "utf8")) as Partial<Stored>;
        if (v && typeof v.days === "object" && v.days) this.data.days = v.days;
        if (typeof v.budget === "number" && v.budget > 0) this.data.budget = v.budget;
      }
    } catch {
      // File rusak: mulai dari kosong, file lama ditimpa saat simpan berikutnya.
    }
  }

  private line(agent: string) {
    const date = localDate(this.now());
    const day = (this.data.days[date] ??= {});
    return (day[agent] ??= { costs: {}, tokens: 0, prompts: 0 });
  }

  /** Dipanggil untuk setiap event agent. source = kunci sesi + anggota grup (kalau ada). */
  observe(source: string, agent: string, event: UiEvent): void {
    const prev = this.last.get(source) ?? { cost: 0, currency: "", tokens: 0 };
    if (event.kind === "usage" && event.usage.cost) {
      const { amount, currency } = event.usage.cost;
      if (!Number.isFinite(amount) || amount < 0) return;
      // Mata uang berganti atau angka turun (sesi baru di agent): mulai hitung dari laporan ini.
      const base = prev.currency === currency && amount >= prev.cost ? prev.cost : 0;
      const delta = amount - base;
      this.last.set(source, { ...prev, cost: amount, currency });
      if (delta > 0) {
        const l = this.line(agent);
        l.costs[currency] = (l.costs[currency] ?? 0) + delta;
        this.dirty = true;
      }
    } else if (event.kind === "tokens") {
      const total = event.tokens.total;
      const delta = total >= prev.tokens ? total - prev.tokens : total;
      this.last.set(source, { ...prev, tokens: total });
      if (delta > 0) {
        this.line(agent).tokens += delta;
        this.dirty = true;
      }
    } else if (event.kind === "turn_end") {
      this.line(agent).prompts += 1;
      this.dirty = true;
    }
  }

  /** Sumber yang sudah ditutup tidak perlu diingat lagi. */
  forget(prefix: string): void {
    for (const k of [...this.last.keys()]) if (k === prefix || k.startsWith(`${prefix}:`)) this.last.delete(k);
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

  todayUsd(): number {
    const day = this.data.days[localDate(this.now())] ?? {};
    return Object.values(day).reduce((n, l) => n + (l.costs.USD ?? 0), 0);
  }

  /** true kalau batas harian sudah tercapai. */
  overBudget(): boolean {
    return this.data.budget !== null && this.todayUsd() >= this.data.budget;
  }

  view(): CostView {
    const dates = Object.keys(this.data.days).sort().reverse().slice(0, SHOW_DAYS);
    const days: CostDay[] = dates.map((date) => ({
      date,
      lines: Object.entries(this.data.days[date])
        .map(([agent, l]): CostLine => ({ agent, costs: { ...l.costs }, tokens: l.tokens, prompts: l.prompts }))
        .sort((a, b) => (b.costs.USD ?? 0) - (a.costs.USD ?? 0) || b.tokens - a.tokens),
    }));
    const today = this.data.days[localDate(this.now())] ?? {};
    return {
      days,
      budget: this.data.budget,
      todayUsd: this.todayUsd(),
      todayTokens: Object.values(today).reduce((n, l) => n + l.tokens, 0),
    };
  }

  save(): void {
    if (!this.dirty) return;
    const keep = Object.keys(this.data.days).sort().slice(-KEEP_DAYS);
    this.data.days = Object.fromEntries(keep.map((d) => [d, this.data.days[d]]));
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data));
    renameSync(`${this.file}.tmp`, this.file);
    this.dirty = false;
  }
}
