/**
 * Notifikasi sistem dari sesi agent: kapan dikirim dan apa isinya.
 * Dipisah dari main.ts supaya bisa diuji tanpa Electron.
 */
import type { UiEvent } from "../shared/types";

export type UiLang = "id" | "en";

export interface NoticeText {
  title: string;
  body: string;
}

const TEXT = {
  id: {
    done: (who: string) => `${who} selesai`,
    doneBody: "Jawaban sudah siap. Klik untuk membuka sesinya.",
    stopped: (who: string) => `${who} berhenti`,
    stopBody: (reason: string) => `Giliran berhenti (${reason}). Klik untuk membuka sesinya.`,
    permission: (who: string) => `${who} minta izin`,
    error: (who: string) => `${who} mengalami masalah`,
    errorBody: "Sesi berhenti karena error. Klik untuk melihat rinciannya.",
    authBody: "Agent perlu login sebelum bisa dipakai.",
    login: (who: string) => `${who} perlu login`,
    tray: "Nayaka tetap berjalan di tray",
    trayBody: "Agent tetap bekerja dan Anda akan diberi tahu saat ada yang selesai. Klik kanan ikon di tray untuk keluar.",
    open: "Buka Nayaka",
    quit: "Keluar",
    working: (n: number) => (n ? `${n} agent sedang bekerja` : "Tidak ada agent yang bekerja"),
  },
  en: {
    done: (who: string) => `${who} is done`,
    doneBody: "The answer is ready. Click to open the session.",
    stopped: (who: string) => `${who} stopped`,
    stopBody: (reason: string) => `The turn stopped (${reason}). Click to open the session.`,
    permission: (who: string) => `${who} needs permission`,
    error: (who: string) => `${who} ran into a problem`,
    errorBody: "The session stopped because of an error. Click to see the details.",
    authBody: "The agent needs to sign in before it can be used.",
    login: (who: string) => `${who} needs to sign in`,
    tray: "Nayaka is still running in the tray",
    trayBody: "Agents keep working and you will be notified when something finishes. Right-click the tray icon to quit.",
    open: "Open Nayaka",
    quit: "Quit",
    working: (n: number) => (n === 1 ? "1 agent working" : n ? `${n} agents working` : "No agents working"),
  },
};

export function texts(lang: UiLang): (typeof TEXT)["id"] {
  return TEXT[lang] ?? TEXT.id;
}

function clip(s: string, max = 120): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Isi notifikasi untuk satu kejadian sesi, atau null kalau kejadian itu tidak perlu diberitahukan. */
export function noticeFor(event: UiEvent, who: string, lang: UiLang): NoticeText | null {
  const t = texts(lang);
  switch (event.kind) {
    case "turn_end":
      if (event.stopReason === "cancelled") return null;
      if (event.stopReason === "end_turn") return { title: t.done(who), body: t.doneBody };
      return { title: t.stopped(who), body: t.stopBody(event.stopReason) };
    case "permission":
      return { title: t.permission(who), body: clip(event.title) };
    case "auth":
      return { title: t.login(who), body: t.authBody };
    case "notice":
      // Hanya kegagalan prompt; catatan error kecil lainnya tetap di dalam sesi.
      return event.level === "error" && /^Prompt gagal/.test(event.text) ? { title: t.error(who), body: clip(event.text.replace(/^Prompt gagal:\s*/, "")) } : null;
    case "state":
      return event.state === "error" ? { title: t.error(who), body: event.detail ? clip(event.detail) : t.errorBody } : null;
    default:
      return null;
  }
}

/** Mencegah notifikasi yang sama beruntun (mis. beberapa anggota grup selesai bersamaan). */
export class NoticeThrottle {
  private last = new Map<string, number>();
  constructor(private gapMs = 3000) {}

  allow(key: string, now = Date.now()): boolean {
    const prev = this.last.get(key);
    if (prev !== undefined && now - prev < this.gapMs) return false;
    this.last.set(key, now);
    if (this.last.size > 500) {
      for (const [k, v] of this.last) if (now - v > this.gapMs) this.last.delete(k);
    }
    return true;
  }
}
