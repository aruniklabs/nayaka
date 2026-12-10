import type { IPty } from "@lydell/node-pty";
import type { UiEvent } from "../shared/types";

// Adapter PTY: menjalankan agent CLI yang belum mendukung ACP di terminal sungguhan (pseudo-terminal).
// Aplikasi tidak memahami isi percakapannya; layar terminal diteruskan apa adanya ke tampilan, dan
// ketikan dari tampilan diteruskan ke program. Salinan terpisah (worktree) dan panel Perubahan tetap jalan.

export interface PtyLaunch {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export type SpawnPty = (
  file: string,
  args: string[],
  opts: { name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv },
) => IPty;

export class PtySession {
  private pty: IPty | null = null;
  private started = false;
  private closed = false;

  constructor(
    private readonly launch: PtyLaunch,
    private readonly cwd: string,
    private readonly onData: (data: string) => void,
    private readonly emit: (event: UiEvent) => void,
    private readonly spawn: SpawnPty,
  ) {}

  /** Program terminal tidak melaporkan kapan ia bekerja, jadi aplikasi tidak pernah menunggunya. */
  get isBusy(): boolean {
    return false;
  }

  get isRunning(): boolean {
    return this.pty !== null && !this.closed;
  }

  /** Dijalankan saat tampilan pertama kali tahu ukuran terminalnya, supaya tidak ada keluaran yang hilang. */
  start(cols: number, rows: number): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.emit({ kind: "state", state: "starting" });
    try {
      this.pty = this.spawn(this.launch.command, this.launch.args, {
        name: "xterm-256color",
        cols,
        rows,
        cwd: this.cwd,
        env: { ...this.launch.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
      });
    } catch (err) {
      this.closed = true;
      this.emit({ kind: "state", state: "error", detail: `Program tidak bisa dijalankan: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    this.pty.onData((d) => {
      if (!this.closed) this.onData(d);
    });
    this.pty.onExit(({ exitCode }) => {
      if (this.closed) return;
      this.closed = true;
      this.pty = null;
      this.emit({ kind: "notice", level: exitCode === 0 ? "info" : "error", text: `Program selesai (kode keluar ${exitCode}).` });
      this.emit({ kind: "state", state: "closed" });
    });
    this.emit({ kind: "state", state: "ready" });
  }

  write(data: string): void {
    if (this.isRunning) this.pty!.write(data);
  }

  resize(cols: number, rows: number): void {
    if (!this.started) {
      this.start(cols, rows);
      return;
    }
    if (this.isRunning) {
      try {
        this.pty!.resize(cols, rows);
      } catch {
        // Program bisa saja baru selesai di antara dua panggilan; abaikan.
      }
    }
  }

  /** Ctrl+C, untuk tombol Hentikan. */
  interrupt(): void {
    this.write("\x03");
  }

  close(): void {
    if (this.closed && !this.pty) return;
    this.closed = true;
    try {
      this.pty?.kill();
    } catch {
      // sudah berhenti
    }
    this.pty = null;
  }
}
