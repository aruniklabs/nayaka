import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentId, GroupLayout, GroupSettings, UiEvent } from "../shared/types";
import type { HistoryTurn } from "./agent-session";
import type { GroupSnapshot } from "./group-session";
import type { CheckpointFile, Worktree } from "./git";

/** Checkpoint sesi: keadaan folder sebelum tiap pesan, dan cadangan untuk mengurungkan pengembalian. */
export interface CheckpointState {
  next: number;
  list: { id: number; dirs: { dir: string; member?: string; before: string; files: CheckpointFile[] }[] }[];
  undos: { id: number; dirs: { dir: string; backup: string; paths: string[] }[] }[];
}

/** Satu event percakapan yang disimpan untuk ditampilkan ulang. */
export interface SavedItem {
  event: UiEvent;
  speaker?: string;
}

export interface SavedSession {
  version: 1;
  key: string;
  kind: "single" | "group";
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Folder yang dipilih pengguna. */
  cwd: string;
  /** Folder tempat agent bekerja (folder asli, atau salinan). */
  agentCwd: string;
  wt?: Worktree;
  into?: string | null;
  /** Sesi satu agent. */
  agentId?: AgentId;
  agentName?: string;
  acpSessionId?: string;
  history?: HistoryTurn[];
  shareMemory?: boolean;
  /** Sesi grup. */
  group?: GroupSnapshot & { layout: GroupLayout; settings: GroupSettings };
  /** Grup dengan salinan per agent: salinan dan folder kerja tiap anggota. */
  memberWts?: { id: string; wt: Worktree; cwd: string }[];
  checkpoints?: CheckpointState;
  pinned?: boolean;
  archived?: boolean;
  /** Pesan-pesan sesi (untuk Ubah & ulang): posisi riwayat dan checkpoint sebelum pesan itu. */
  turns?: { historyIndex: number; cpId?: number }[];
  /** File sesi asli Claude Code/Codex, untuk sesi yang diimpor. */
  importedFrom?: string;
  /** Salinan kerja sudah dibersihkan; sesi hanya bisa dibaca. */
  cleaned?: boolean;
  transcript: SavedItem[];
}

const MAX_ITEMS = 4000;
const MAX_BYTES = 3_000_000;
/** Event yang perlu untuk menampilkan ulang percakapan. Izin, login, status, dan token tidak disimpan. */
const KEEP = new Set<UiEvent["kind"]>(["message", "step", "notice", "tool", "plan", "group", "checkpoint", "checkpoint_restored", "checkpoint_undone", "commands", "turn_start", "rewind"]);

/**
 * Menambahkan event ke catatan percakapan. Potongan jawaban yang berurutan digabung, dan pembaruan langkah alat
 * menimpa langkah yang sama, supaya file tetap kecil.
 */
export function appendItem(list: SavedItem[], event: UiEvent, speaker?: string): boolean {
  if (!KEEP.has(event.kind)) return false;
  const last = list[list.length - 1];
  if (event.kind === "message" && event.role !== "user" && last?.event.kind === "message" && last.event.role === event.role && last.speaker === speaker) {
    last.event = { ...last.event, text: last.event.text + event.text };
    return true;
  }
  if (event.kind === "tool") {
    for (let i = list.length - 1; i >= Math.max(0, list.length - 200); i--) {
      const it = list[i];
      if (it.event.kind === "tool" && it.event.toolCallId === event.toolCallId && it.speaker === speaker) {
        it.event = { ...it.event, ...Object.fromEntries(Object.entries(event).filter(([, v]) => v !== undefined)) } as UiEvent;
        return true;
      }
    }
  }
  if (event.kind === "group" || event.kind === "commands") {
    // Cukup keadaan terakhir.
    const i = list.findIndex((it) => it.event.kind === event.kind && it.speaker === speaker);
    if (i >= 0) list.splice(i, 1);
  }
  list.push(speaker ? { event, speaker } : { event });
  if (list.length > MAX_ITEMS) list.splice(0, list.length - MAX_ITEMS);
  return true;
}

function valid(v: unknown): v is SavedSession {
  const s = v as SavedSession;
  return !!s && s.version === 1 && typeof s.key === "string" && (s.kind === "single" || s.kind === "group") && typeof s.agentCwd === "string" && Array.isArray(s.transcript);
}

/** Sesi tersimpan, satu file JSON per sesi di folder data aplikasi. */
export class SessionStore {
  constructor(private readonly dir: string) {}

  private file(key: string): string {
    if (!/^[\w-]{8,64}$/.test(key)) throw new Error("Kunci sesi tidak valid.");
    return join(this.dir, `${key}.json`);
  }

  list(): SavedSession[] {
    if (!existsSync(this.dir)) return [];
    const out: SavedSession[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const v = JSON.parse(readFileSync(join(this.dir, name), "utf8"));
        if (valid(v)) out.push(v);
      } catch {
        // File rusak dilewati; tidak menghentikan sesi lain.
      }
    }
    return out.sort((a, b) => a.updatedAt - b.updatedAt);
  }

  get(key: string): SavedSession | undefined {
    try {
      const v = JSON.parse(readFileSync(this.file(key), "utf8"));
      return valid(v) ? v : undefined;
    } catch {
      return undefined;
    }
  }

  save(s: SavedSession): void {
    mkdirSync(this.dir, { recursive: true });
    let data = { ...s, transcript: [...s.transcript] };
    let json = JSON.stringify(data);
    // Percakapan sangat panjang: yang paling lama dibuang dulu.
    while (json.length > MAX_BYTES && data.transcript.length > 20) {
      data = { ...data, transcript: data.transcript.slice(Math.ceil(data.transcript.length / 4)) };
      json = JSON.stringify(data);
    }
    const f = this.file(s.key);
    writeFileSync(`${f}.tmp`, json);
    renameSync(`${f}.tmp`, f);
  }

  remove(key: string): void {
    rmSync(this.file(key), { force: true });
  }
}
