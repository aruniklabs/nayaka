import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentId, RouteRule, RouterConfig } from "../shared/types";

const AGENTS: AgentId[] = ["claude", "codex", "antigravity", "opencode"];
const MAX_RULES = 40;
const MAX_KEYWORDS = 30;

/** Aturan awal. Hanya contoh: bisa diubah atau dihapus di halaman Biaya & router. */
export const DEFAULT_ROUTER: RouterConfig = {
  rules: [
    { id: "periksa", keywords: ["periksa", "review", "audit", "cari bug", "cek kode"], agent: "codex" },
    { id: "tampilan", keywords: ["tampilan", "desain", "ui", "css", "layout"], agent: "claude" },
    { id: "jelaskan", keywords: ["jelaskan", "ringkas", "rangkum", "dokumentasi"], agent: "antigravity" },
  ],
  fallback: "cheapest",
};

export interface RouteCandidate {
  id: string;
  agentId: AgentId;
  name: string;
  /** Biaya USD hari ini untuk agent ini (untuk cadangan "termurah"). */
  costToday: number;
  /** Token hari ini, dipakai kalau tidak ada yang melaporkan biaya. */
  tokensToday: number;
}

export interface RouteChoice {
  id: string;
  reason: string;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Kata kunci cocok sebagai kata utuh (atau frasa utuh), bukan potongan kata lain: "ui" tidak cocok dengan "guide". */
function matches(text: string, keyword: string): boolean {
  const k = keyword.trim().toLowerCase();
  if (!k) return false;
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(k)}($|[^\\p{L}\\p{N}])`, "iu").test(text);
}

/**
 * Memilih satu agent untuk sebuah pesan.
 * 1. Aturan pertama yang kata kuncinya muncul di pesan dan agent-nya ada di grup.
 * 2. Kalau tidak ada: cadangan (termurah hari ini, pelaksana grup, atau bergantian).
 */
export function route(text: string, candidates: RouteCandidate[], config: RouterConfig, ctx: { lead?: string; last?: string } = {}): RouteChoice | null {
  if (!candidates.length) return null;
  const lower = text.toLowerCase();
  for (const rule of config.rules) {
    const hit = rule.keywords.find((k) => matches(lower, k));
    if (!hit) continue;
    const c = candidates.find((x) => x.agentId === rule.agent);
    if (c) return { id: c.id, reason: `kata "${hit.trim()}" cocok dengan aturan untuk ${c.name}` };
  }
  switch (config.fallback) {
    case "lead": {
      const c = candidates.find((x) => x.id === ctx.lead) ?? candidates[0];
      return { id: c.id, reason: `tidak ada aturan yang cocok, jadi ${c.name} sebagai pelaksana grup` };
    }
    case "rotate": {
      const i = candidates.findIndex((x) => x.id === ctx.last);
      const c = candidates[(i + 1) % candidates.length];
      return { id: c.id, reason: "tidak ada aturan yang cocok, jadi bergantian" };
    }
    default: {
      const anyCost = candidates.some((x) => x.costToday > 0);
      const sorted = [...candidates].sort((a, b) => (anyCost ? a.costToday - b.costToday : a.tokensToday - b.tokensToday));
      const c = sorted[0];
      return { id: c.id, reason: `tidak ada aturan yang cocok, jadi ${c.name} yang ${anyCost ? "biayanya" : "pemakaian tokennya"} paling kecil hari ini` };
    }
  }
}

/** Memeriksa dan merapikan konfigurasi router dari tampilan. */
export function cleanRouter(input: unknown): RouterConfig {
  const v = input as Partial<RouterConfig> | null;
  if (!v || typeof v !== "object" || !Array.isArray(v.rules)) throw new Error("Konfigurasi router tidak valid.");
  if (v.rules.length > MAX_RULES) throw new Error(`Paling banyak ${MAX_RULES} aturan.`);
  const rules: RouteRule[] = v.rules.map((r) => {
    if (!r || typeof r !== "object" || !AGENTS.includes(r.agent)) throw new Error("Agent di aturan tidak dikenal.");
    const keywords = (Array.isArray(r.keywords) ? r.keywords : [])
      .filter((k): k is string => typeof k === "string")
      .map((k) => k.trim().slice(0, 60))
      .filter(Boolean)
      .slice(0, MAX_KEYWORDS);
    if (!keywords.length) throw new Error("Setiap aturan perlu minimal satu kata kunci.");
    return { id: typeof r.id === "string" && r.id ? r.id.slice(0, 64) : randomUUID(), keywords, agent: r.agent };
  });
  const fallback = v.fallback === "lead" || v.fallback === "rotate" ? v.fallback : "cheapest";
  return { rules, fallback };
}

export class RouterStore {
  private config: RouterConfig;

  constructor(private readonly file: string) {
    let loaded: RouterConfig | null = null;
    try {
      if (existsSync(file)) loaded = cleanRouter(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      loaded = null;
    }
    this.config = loaded ?? structuredClone(DEFAULT_ROUTER);
  }

  get(): RouterConfig {
    return structuredClone(this.config);
  }

  set(input: unknown): RouterConfig {
    this.config = cleanRouter(input);
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.config, null, 2));
    renameSync(`${this.file}.tmp`, this.file);
    return this.get();
  }
}
