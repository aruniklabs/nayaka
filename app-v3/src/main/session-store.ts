import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentId, ConfigChoice, GroupLayout, GroupSettings, UiEvent, UsageView } from "../shared/types";
import type { HistoryTurn } from "./agent-session";
import type { GroupSnapshot } from "./group-session";
import type { CheckpointFile, Worktree } from "./git";
import type { QueueState } from "./prompt-queue";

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
  /** Pengaturan yang dipilih pengguna (model, upaya, mode izin). Tidak ada di file sesi lama. */
  config?: ConfigChoice[];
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
  /** Last cost the agent reported for this session. */
  cost?: UsageView["cost"];
  /** Salinan kerja sudah dibersihkan; sesi hanya bisa dibaca. */
  cleaned?: boolean;
  transcript: SavedItem[];
}

export type SavedSessionMetadata = Pick<SavedSession,
  "key" | "kind" | "title" | "updatedAt" | "cwd" | "agentCwd" | "agentId" | "wt" | "into" |
  "memberWts" | "pinned" | "archived" | "cleaned" | "importedFrom" | "cost"> & {
  group?: Pick<NonNullable<SavedSession["group"]>, "settings" | "layout"> & {
    members: Pick<GroupSnapshot["members"][number], "id" | "agentId" | "name" | "worktree">[];
  };
  eventCount: number;
};

const MAX_ITEMS = 4000;
/** Batas untuk catatan percakapan saja: checkpoint dan konteks agent tidak boleh mendesaknya keluar. */
const MAX_BYTES = 8_000_000;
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

/**
 * Versi lama membuang awal percakapan dari file yang besar. Teksnya masih ada di konteks agent
 * (log grup atau riwayat), jadi bagian yang hilang disusun ulang dari sana. Langkah alat tidak bisa dipulihkan.
 */
function restoreTrimmed(s: SavedSession): SavedItem[] {
  const log: { from: string; text: string }[] = s.group?.log
    ?? (s.history ?? []).flatMap((t) => [{ from: "user", text: t.request }, { from: "agent", text: t.response }]);
  const users = log.flatMap((e, i) => (e.from === "user" ? [i] : []));
  const isUser = (i: SavedItem) => i.event.kind === "message" && i.event.role === "user";
  const kept = s.transcript.filter(isUser);
  const at = s.transcript.findIndex(isUser);
  // Riwayat bisa lebih pendek dari catatan (dibatasi, atau pesan diedit ulang); itu bukan catatan yang terpotong.
  if (users.length <= kept.length) return s.transcript;
  let cut = log.length;
  if (kept.length) {
    const first = (kept[0].event as { text: string }).text;
    const same = (i: number | undefined) => i !== undefined && log[i].text.startsWith(first);
    const match = same(users[users.length - kept.length]) ? users[users.length - kept.length] : users.find(same);
    if (match === undefined || match === users[0]) return s.transcript;
    cut = match;
  }
  const older = log.slice(0, cut).filter((e) => e.text).map((e): SavedItem =>
    e.from === "app"
      ? { event: { kind: "notice", level: "info", text: e.text } }
      : { event: { kind: "message", role: e.from === "user" ? "user" : "agent", text: e.text }, ...(s.group && e.from !== "user" ? { speaker: e.from } : {}) });
  // Potongan lama yang teksnya sudah ada di `older` dibuang. Yang tidak ada di log tetap disimpan:
  // proses berpikir, dan jawaban yang belum selesai.
  const inOlder = (i: SavedItem) => i.event.kind === "message" && i.event.role !== "thought"
    && older.some((o) => o.speaker === i.speaker && o.event.kind === "message" && o.event.text.includes((i.event as { text: string }).text.trim()));
  const rest = s.transcript.filter((i, n) => (at >= 0 && n >= at) || !inOlder(i));
  return [...older, ...rest];
}

/** Sesi tersimpan, satu file JSON per sesi di folder data aplikasi. */
export class SessionStore {
  constructor(private readonly dir: string) {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!/^[\w-]{8,64}\.json\.tmp$/.test(name)) continue;
      const tmp = join(dir, name);
      const target = tmp.slice(0, -4);
      if (existsSync(target)) continue;
      try {
        const session = JSON.parse(readFileSync(tmp, "utf8"));
        if (valid(session) && this.file(session.key) === target) renameSync(tmp, target);
      } catch {
        // Keep incomplete files for manual recovery.
      }
    }
  }

  private file(key: string): string {
    if (!/^[\w-]{8,64}$/.test(key)) throw new Error("Invalid session key.");
    return join(this.dir, `${key}.json`);
  }

  private *readAll(): Generator<SavedSession> {
    if (!existsSync(this.dir)) return;
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const v = JSON.parse(readFileSync(join(this.dir, name), "utf8"));
        if (valid(v)) yield v;
      } catch {
        // File rusak dilewati; tidak menghentikan sesi lain.
      }
    }
  }

  list(): SavedSession[] {
    return [...this.readAll()].sort((a, b) => a.updatedAt - b.updatedAt);
  }

  listMetadata(): SavedSessionMetadata[] {
    const result: SavedSessionMetadata[] = [];
    for (const s of this.readAll()) {
      const { key, kind, title, updatedAt, cwd, agentCwd, agentId, wt, into, memberWts,
        pinned, archived, cleaned, importedFrom, cost } = s;
      const group = s.group && {
        layout: s.group.layout,
        settings: s.group.settings,
        members: s.group.members.map(({ id, agentId, name, worktree }) => ({ id, agentId, name, worktree })),
      };
      result.push({ key, kind, title, updatedAt, cwd, agentCwd, agentId, wt, into, memberWts,
        pinned, archived, cleaned, importedFrom, cost, group, eventCount: s.transcript.length });
    }
    return result.sort((a, b) => a.updatedAt - b.updatedAt);
  }

  searchKeys(query: string): string[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const keys: string[] = [];
    for (const s of this.readAll()) {
      const text = restoreTrimmed(s).map(({ event }) =>
        event.kind === "message" || event.kind === "notice" || event.kind === "step" ? event.text : ""
      ).join(" ");
      if (text.toLowerCase().includes(q)) keys.push(s.key);
    }
    return keys;
  }

  get(key: string): SavedSession | undefined {
    try {
      const v = JSON.parse(readFileSync(this.file(key), "utf8"));
      return valid(v) ? { ...v, transcript: restoreTrimmed(v) } : undefined;
    } catch {
      return undefined;
    }
  }

  save(s: SavedSession): void {
    mkdirSync(this.dir, { recursive: true });
    let transcript = s.transcript;
    // Percakapan sangat panjang: yang paling lama dibuang dulu.
    while (transcript.length > 20 && JSON.stringify(transcript).length > MAX_BYTES) {
      transcript = transcript.slice(Math.ceil(transcript.length / 4));
    }
    const json = JSON.stringify({ ...s, transcript });
    const f = this.file(s.key);
    writeFileSync(`${f}.tmp`, json);
    renameSync(`${f}.tmp`, f);
  }

  remove(key: string): void {
    rmSync(this.file(key) + ".tmp", { force: true });
    rmSync(this.file(key), { force: true });
  }

  /** Menyimpan state antrean prompt secara atomik (tulis ke .tmp lalu rename). */
  saveQueue(key: string, state: QueueState): void {
    if (!/^[\w-]{8,64}$/.test(key)) throw new Error("Invalid session key.");
    mkdirSync(this.dir, { recursive: true });
    const f = join(this.dir, `${key}.queue.json`);
    writeFileSync(`${f}.tmp`, JSON.stringify(state));
    renameSync(`${f}.tmp`, f);
  }

  /** Memuat state antrean prompt. File rusak atau tidak ada mengembalikan undefined. */
  loadQueue(key: string): QueueState | undefined {
    if (!/^[\w-]{8,64}$/.test(key)) return undefined;
    const f = join(this.dir, `${key}.queue.json`);
    try {
      const v = JSON.parse(readFileSync(f, "utf8"));
      if (v && Array.isArray(v.items) && typeof v.seq === "number") return v as QueueState;
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** Menghapus state antrean yang sudah kosong dan tidak menahan prompt apa pun. */
  deleteQueue(key: string): void {
    if (!/^[\w-]{8,64}$/.test(key)) return;
    rmSync(join(this.dir, `${key}.queue.json`), { force: true });
  }
}
