import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Jadwal: pada jam dan hari tertentu, buka sesi baru dengan agent dan folder tertentu, lalu kirim perintahnya. */
export interface Schedule {
  id: string;
  name: string;
  agentId: string;
  cwd: string;
  prompt: string;
  /** "HH:MM" waktu lokal. */
  time: string;
  /** Hari (0 = Minggu … 6 = Sabtu). */
  days: number[];
  enabled: boolean;
  /** Kerjakan di salinan terpisah. */
  worktree: boolean;
  lastRun?: number;
}

/** Jadwal yang terlewat lebih dari ini (mis. aplikasi baru dibuka) tidak dijalankan lagi. */
export const CATCH_UP_MS = 60 * 60_000;

/** Waktu jadwal hari ini (milidetik), atau null kalau jadwal tidak berlaku hari ini. */
export function slotToday(s: Schedule, now: Date): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.time);
  if (!m || !s.days.includes(now.getDay())) return null;
  const d = new Date(now);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  return d.getTime();
}

/** Jadwal yang sudah waktunya dan belum dijalankan untuk waktu itu. */
export function dueSchedules(list: readonly Schedule[], now: Date): Schedule[] {
  return list.filter((s) => {
    if (!s.enabled) return false;
    const slot = slotToday(s, now);
    if (slot === null) return false;
    const t = now.getTime();
    return slot <= t && t - slot < CATCH_UP_MS && (s.lastRun ?? 0) < slot;
  });
}

/** Waktu berikutnya jadwal ini akan jalan (untuk ditampilkan), atau null. */
export function nextRun(s: Schedule, now: Date): number | null {
  if (!s.enabled || !s.days.length) return null;
  for (let i = 0; i < 8; i += 1) {
    const day = new Date(now);
    day.setDate(day.getDate() + i);
    const slot = slotToday(s, day);
    if (slot !== null && slot > now.getTime() && (s.lastRun ?? 0) < slot) return slot;
  }
  return null;
}

export function cleanSchedule(raw: unknown, id?: string): Schedule {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const name = str(r.name, 80);
  const agentId = str(r.agentId, 60);
  const cwd = str(r.cwd, 1000);
  const prompt = str(r.prompt, 20_000);
  const time = str(r.time, 5);
  const days = Array.isArray(r.days) ? [...new Set(r.days.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : [];
  if (!name) throw new Error("Enter a schedule name.");
  if (!agentId) throw new Error("Pick an agent.");
  if (!cwd) throw new Error("Choose a working folder.");
  if (!prompt) throw new Error("Enter a prompt for the agent.");
  const hm = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!hm || Number(hm[1]) > 23 || Number(hm[2]) > 59) throw new Error("Invalid time (e.g. 08:30).");
  if (!days.length) throw new Error("Pick at least one day.");
  return { id: id ?? randomUUID(), name, agentId, cwd, prompt, time: `${hm[1].padStart(2, "0")}:${hm[2]}`, days, enabled: r.enabled !== false, worktree: r.worktree === true };
}

export class ScheduleStore {
  private items: Schedule[] = [];

  constructor(private readonly file: string) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown[];
      for (const r of raw) {
        try {
          const s = cleanSchedule(r, (r as Schedule).id);
          if (typeof (r as Schedule).lastRun === "number") s.lastRun = (r as Schedule).lastRun;
          this.items.push(s);
        } catch {
          // jadwal rusak dilewati
        }
      }
    } catch {
      // belum ada
    }
  }

  list(): Schedule[] {
    return this.items.map((s) => ({ ...s }));
  }

  save(raw: unknown): Schedule {
    const id = raw && typeof raw === "object" && typeof (raw as Schedule).id === "string" ? (raw as Schedule).id : undefined;
    const old = id ? this.items.find((s) => s.id === id) : undefined;
    const s = cleanSchedule(raw, old?.id);
    if (old) {
      // Mengubah jam tidak membuat jadwal hari ini jalan dua kali.
      s.lastRun = old.lastRun;
      this.items[this.items.indexOf(old)] = s;
    } else {
      // Jadwal baru tidak langsung mengejar waktu yang sudah lewat hari ini.
      s.lastRun = Date.now();
      this.items.push(s);
    }
    this.write();
    return { ...s };
  }

  remove(id: string): void {
    this.items = this.items.filter((s) => s.id !== id);
    this.write();
  }

  markRun(id: string, at: number): void {
    const s = this.items.find((x) => x.id === id);
    if (!s) return;
    s.lastRun = at;
    this.write();
  }

  private write(): void {
    if (!existsSync(dirname(this.file))) mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.items, null, 2));
  }
}
