import { basename } from "node:path";
import type { UiEvent } from "../shared/types";

export const MAX_QUEUE = 20;

export interface QueueItem {
  id: number;
  text: string;
  attachments: string[];
}

export interface QueueState {
  items: QueueItem[];
  held: number | undefined;
  paused: string | undefined;
  seq: number;
  /** Prompt yang sedang dikirim saat state disimpan; dipulihkan sebagai prompt ditahan. */
  running?: QueueItem;
}

export interface QueueHooks {
  /** Mengirim satu pesan dan menunggu sampai selesai. */
  run(text: string, attachments: string[]): Promise<void>;
  /** true kalau agent siap menerima pesan baru (tidak sedang bekerja). */
  canRun(): boolean;
  /** true kalau batas biaya harian sudah tercapai. */
  overBudget(): boolean;
  emit(event: UiEvent): void;
  /** Pesan antrean gagal dikirim. */
  failed(err: unknown): void;
}

/**
 * Antrean pesan satu sesi. Pesan dikirim satu per satu setelah giliran yang sedang berjalan selesai.
 * Antrean dijeda setelah pengguna menekan Hentikan atau saat batas biaya tercapai, sampai dilanjutkan.
 */
export class PromptQueue {
  private items: QueueItem[] = [];
  private seq = 0;
  private paused: string | undefined;
  private draining = false;
  private running: QueueItem | undefined;
  /** Prompt terputus yang menunggu tindakan pengguna; selama ada, antrean tidak berjalan. */
  private held: number | undefined;

  constructor(private readonly hooks: QueueHooks) {}

  get size(): number {
    return this.items.length;
  }

  get hasPendingWork(): boolean {
    return this.items.length > 0 || this.running !== undefined || this.hasHeld;
  }

  get isPaused(): boolean {
    return this.paused !== undefined;
  }

  get hasHeld(): boolean {
    return this.held !== undefined;
  }

  isHeld(id: unknown): boolean {
    return this.hasHeld && this.held === id;
  }

  find(id: unknown): QueueItem | undefined {
    return this.items.find((q) => q.id === id);
  }

  private emit(): void {
    this.hooks.emit({
      kind: "queue",
      items: this.items.map((q) => ({ id: q.id, text: q.text, attachments: q.attachments.map((p) => basename(p)), ...(this.isHeld(q.id) ? { held: true as const } : {}) })),
      paused: this.paused !== undefined,
      ...(this.paused ? { reason: this.paused } : {}),
    });
  }

  /** Serialisasi state antrean untuk disimpan ke disk (atomic save oleh SessionStore). */
  saveState(): QueueState {
    return {
      items: this.items.map((q) => ({ ...q, attachments: [...q.attachments] })),
      held: this.held,
      paused: this.paused,
      seq: this.seq,
      running: this.running ? { ...this.running, attachments: [...this.running.attachments] } : undefined,
    };
  }

  /** Pulihkan state antrean dari disk. Urutan dan status held dipertahankan. */
  restoreState(state: QueueState): void {
    this.items = state.items.map((q) => ({ ...q, attachments: [...q.attachments] }));
    this.held = state.held;
    this.paused = state.paused;
    this.seq = Math.max(this.seq, state.seq ?? 0);
    // Prompt yang sedang dikirim saat aplikasi berhenti dipulihkan sebagai prompt ditahan,
    // supaya tidak dikirim ulang otomatis tanpa persetujuan pengguna.
    if (state.running) {
      const running = { ...state.running, attachments: [...state.running.attachments] };
      this.items.unshift(running);
      this.seq = Math.max(this.seq, running.id);
      if (this.held === undefined) {
        this.held = running.id;
        this.paused = state.paused ?? "Prompt interrupted while running. Resend or cancel.";
      }
    }
    this.emit();
  }

  add(text: string, attachments: string[], front = false): QueueItem {
    if (!text.trim() && !attachments.length) throw new Error("Message is empty.");
    if (this.items.length >= MAX_QUEUE) throw new Error(`The queue holds at most ${MAX_QUEUE} messages.`);
    const item = { id: ++this.seq, text, attachments };
    if (front) this.items.unshift(item);
    else this.items.push(item);
    this.emit();
    void this.drain();
    return item;
  }

  /**
   * Prompt yang terputus (agent crash, koneksi putus, gagal bangun) ditaruh paling depan dan antrean dijeda.
   * Prompt ini tidak dikirim ulang otomatis: kirim ulang lewat moveToFront(id), batalkan lewat remove(id).
   */
  hold(text: string, attachments: string[], reason: string): QueueItem {
    const item = { id: ++this.seq, text, attachments };
    this.items.unshift(item);
    this.held = item.id;
    this.paused = reason;
    this.emit();
    return item;
  }

  remove(id: unknown): void {
    this.items = this.items.filter((q) => q.id !== id);
    if (this.isHeld(id)) {
      this.held = undefined;
      this.paused = this.items.length ? "Interrupted prompt cancelled. Resume the queue to send the rest." : undefined;
    }
    this.emit();
  }

  /** Mencatat prompt yang dikirim di luar drain (mis. sendPrompt langsung) agar bisa dipulihkan setelah restart. */
  beginExternal(text: string, attachments: string[]): number {
    const item = { id: ++this.seq, text, attachments };
    this.running = item;
    this.emit();
    return item.id;
  }

  /** Prompt luar selesai (berhasil maupun gagal). */
  endExternal(): void {
    if (!this.running) return;
    this.running = undefined;
    this.emit();
  }

  /** Pesan ini dikirim duluan, dan antrean dilanjutkan. */
  moveToFront(id: unknown): void {
    const item = this.find(id);
    if (!item) throw new Error("This message is no longer in the queue.");
    if (this.held !== undefined && id !== this.held) throw new Error("Resend or cancel the interrupted prompt first.");
    this.held = undefined;
    this.items = [item, ...this.items.filter((q) => q !== item)];
    this.resume();
  }

  pause(reason: string): void {
    if (!this.items.length || this.hasHeld) return;
    this.paused = reason;
    this.emit();
  }

  resume(): void {
    // Prompt terputus hanya dilepas lewat moveToFront (kirim ulang) atau remove (batal).
    if (this.held !== undefined) return this.emit();
    this.paused = undefined;
    this.emit();
    void this.drain();
  }

  /** Mengirim pesan berikutnya kalau agent sedang tidak bekerja; berlanjut sampai antrean habis atau dijeda. */
  async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.items.length && this.paused === undefined && this.hooks.canRun()) {
        if (this.hooks.overBudget()) {
          this.pause("Daily cost limit reached. Resume the queue to keep sending.");
          return;
        }
        const item = this.items.shift()!;
        this.running = item;
        this.emit();
        try {
          await this.hooks.run(item.text, item.attachments);
        } catch (err) {
          this.hooks.failed(err);
        }
        this.running = undefined;
        this.emit();
      }
    } finally {
      this.draining = false;
    }
  }
}
