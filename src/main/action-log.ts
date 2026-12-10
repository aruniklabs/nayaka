import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Log aksi per sesi: satu baris JSON per kejadian (prompt, alat yang dipakai agent, izin dan
 * jawabannya, ganti pengaturan, gabung/buang). Disimpan di komputer user, tidak dikirim ke mana pun.
 * Nilai rahasia (env/header server MCP) tidak pernah ditulis.
 */
export class ActionLog {
  readonly file: string;

  constructor(dir: string, sessionKey: string, agentId: string) {
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    this.file = join(dir, `${stamp}_${agentId}_${sessionKey.slice(0, 8)}.jsonl`);
  }

  write(type: string, data: Record<string, unknown> = {}): void {
    try {
      appendFileSync(this.file, JSON.stringify({ time: new Date().toISOString(), type, ...data }) + "\n");
    } catch {
      // Log tidak boleh menghentikan sesi.
    }
  }
}
