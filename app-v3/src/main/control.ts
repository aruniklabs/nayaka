import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";

/**
 * Kontrol lokal: soket (Linux/macOS) atau named pipe (Windows) yang dipakai CLI `nayaka`.
 * Setiap permintaan satu baris JSON dan wajib membawa token dari control.json (hanya bisa dibaca pemilik).
 * Hanya perintah di `ControlHandlers` yang bisa dipanggil; tidak ada eksekusi perintah shell lewat soket.
 */

export interface ControlSessionInfo {
  key: string;
  title: string;
  agent: string;
  cwd: string;
  state: "busy" | "idle" | "closed";
}

export interface WaitResult {
  reason: "idle" | "output" | "permission" | "closed" | "timeout";
}

export interface ControlHandlers {
  list(): ControlSessionInfo[];
  /** Send a prompt. noWait: resolve once accepted rather than when the agent finishes. */
  send(key: string, text: string, noWait?: boolean): Promise<void>;
  run(opts: { agent: string; cwd: string; prompt: string; worktree: boolean }): void;
  cancel(key: string): Promise<void>;
  /** Wait until the session stops working, asks permission, closes, or its output contains text. */
  wait(key: string, opts: { output?: string; timeoutMs: number }): Promise<WaitResult>;
  /** Create a one-time pairing link for the remote access page. */
  pair(): { expiresAt: number; urls: string[] };
}

export type ControlRequest = { token?: unknown; cmd?: unknown; [k: string]: unknown };
export type ControlReply = { ok: true; data?: unknown } | { ok: false; error: string };

const MAX_LINE = 256 * 1024;
const MAX_PROMPT = 100_000;
const MAX_WAIT_MS = 10 * 60_000;
const DEFAULT_WAIT_MS = 2 * 60_000;

export function controlAddress(platform: NodeJS.Platform = process.platform, user = safeUser()): string {
  const id = user.replace(/[^a-zA-Z0-9_-]/g, "_");
  return platform === "win32" ? `\\\\.\\pipe\\nayaka-${id}` : join(tmpdir(), `nayaka-${id}.sock`);
}

function safeUser(): string {
  try {
    return userInfo().username;
  } catch {
    return "user";
  }
}

export function tokenMatches(given: unknown, token: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function str(v: unknown, max: number): string {
  if (typeof v !== "string") throw new Error("Invalid request body.");
  if (v.length > max) throw new Error("Request body is too long.");
  return v;
}

/** Handle one request. Split from the socket so it can be tested directly. */
export async function handleControl(req: ControlRequest, token: string, h: ControlHandlers): Promise<ControlReply> {
  if (!tokenMatches(req.token, token)) return { ok: false, error: "Invalid token." };
  try {
    switch (req.cmd) {
      case "ping":
        return { ok: true, data: "pong" };
      case "list":
        return { ok: true, data: h.list() };
      case "send": {
        const key = str(req.key, 200);
        const text = str(req.text, MAX_PROMPT);
        if (!text.trim()) return { ok: false, error: "Prompt is empty." };
        await h.send(key, text, req.noWait === true);
        return { ok: true };
      }
      case "cancel":
        await h.cancel(str(req.key, 200));
        return { ok: true };
      case "run": {
        const prompt = str(req.prompt, MAX_PROMPT);
        if (!prompt.trim()) return { ok: false, error: "Prompt is empty." };
        h.run({ agent: str(req.agent, 60), cwd: str(req.cwd, 1000), prompt, worktree: req.worktree === true });
        return { ok: true };
      }
      case "wait": {
        const key = str(req.key, 200);
        const output = req.output === undefined ? undefined : str(req.output, 10_000);
        if (output !== undefined && !output.trim()) return { ok: false, error: "Output match text is empty." };
        const timeoutMs = req.timeoutMs === undefined ? DEFAULT_WAIT_MS : req.timeoutMs;
        if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT_MS) {
          return { ok: false, error: "Invalid timeout." };
        }
        return { ok: true, data: await h.wait(key, { output, timeoutMs: Math.floor(timeoutMs) }) };
      }
      case "pair":
        return { ok: true, data: h.pair() };
      default:
        return { ok: false, error: "Unknown command." };
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export class ControlServer {
  private server?: Server;
  readonly token = randomBytes(24).toString("hex");

  constructor(private readonly handlers: ControlHandlers, private readonly infoFile: string, private readonly address = controlAddress()) {}

  async start(): Promise<void> {
    if (this.server) return;
    if (process.platform !== "win32" && existsSync(this.address)) {
      try {
        unlinkSync(this.address);
      } catch {
        // dipakai proses lain; listen akan gagal dan dilaporkan
      }
    }
    const server = createServer((sock) => this.onConnection(sock));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.address, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", () => undefined);
    this.server = server;
    if (process.platform !== "win32") chmodSync(this.address, 0o600);
    mkdirSync(dirname(this.infoFile), { recursive: true });
    writeFileSync(this.infoFile, JSON.stringify({ address: this.address, token: this.token }), { mode: 0o600 });
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = undefined;
    if (!s) return;
    await new Promise<void>((r) => s.close(() => r()));
    try {
      unlinkSync(this.infoFile);
    } catch {
      // sudah tidak ada
    }
  }

  private onConnection(sock: Socket): void {
    let buf = "";
    sock.setEncoding("utf8");
    sock.setTimeout(MAX_WAIT_MS + 60_000, () => sock.destroy());
    sock.on("error", () => undefined);
    sock.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_LINE) return void sock.destroy();
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      buf = "";
      let req: ControlRequest;
      try {
        const v = JSON.parse(line) as unknown;
        if (!v || typeof v !== "object") throw new Error("not an object");
        req = v as ControlRequest;
      } catch {
        return void sock.end(JSON.stringify({ ok: false, error: "Request is not JSON." }) + "\n");
      }
      void handleControl(req, this.token, this.handlers).then((reply) => sock.end(JSON.stringify(reply) + "\n"));
    });
  }
}
