import { basename } from "node:path";
import type { UiEvent } from "../shared/types";

export const MAX_QUEUE = 20;

export interface QueueItem {
  id: number;
  text: string;
  attachments: string[];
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

  constructor(private readonly hooks: QueueHooks) {}

  get size(): number {
    return this.items.length;
  }

  get isPaused(): boolean {
    return this.paused !== undefined;
  }

  find(id: unknown): QueueItem | undefined {
    return this.items.find((q) => q.id === id);
  }

  private emit(): void {
    this.hooks.emit({
      kind: "queue",
      items: this.items.map((q) => ({ id: q.id, text: q.text, attachments: q.attachments.map((p) => basename(p)) })),
      paused: this.paused !== undefined,
      ...(this.paused ? { reason: this.paused } : {}),
    });
  }

  add(text: string, attachments: string[], front = false): QueueItem {
    if (!text.trim() && !attachments.length) throw new Error("Pesan kosong.");
    if (this.items.length >= MAX_QUEUE) throw new Error(`Antrean paling banyak ${MAX_QUEUE} pesan.`);
    const item = { id: ++this.seq, text, attachments };
    if (front) this.items.unshift(item);
    else this.items.push(item);
    this.emit();
    void this.drain();
    return item;
  }

  remove(id: unknown): void {
    this.items = this.items.filter((q) => q.id !== id);
    this.emit();
  }

  /** Pesan ini dikirim duluan, dan antrean dilanjutkan. */
  moveToFront(id: unknown): void {
    const item = this.find(id);
    if (!item) throw new Error("Pesan ini sudah tidak ada di antrean.");
    this.items = [item, ...this.items.filter((q) => q !== item)];
    this.resume();
  }

  pause(reason: string): void {
    if (!this.items.length) return;
    this.paused = reason;
    this.emit();
  }

  resume(): void {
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
          this.pause("Batas biaya harian tercapai. Lanjutkan antrean kalau tetap mau mengirim.");
          return;
        }
        const item = this.items.shift()!;
        this.emit();
        try {
          await this.hooks.run(item.text, item.attachments);
        } catch (err) {
          this.hooks.failed(err);
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
