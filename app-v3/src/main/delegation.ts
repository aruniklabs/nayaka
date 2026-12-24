import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/**
 * Pembagian tugas antar agent. Agent memanggil alat MCP "delegate_task" (server MCP kecil yang dijalankan agent itu),
 * yang meneruskan permintaannya ke Nayaka lewat HTTP lokal (127.0.0.1, dengan token per sesi).
 * Nayaka menjalankan agent lain di folder yang sama dan mengembalikan jawabannya.
 */

export interface DelegationParent {
  /** Kunci sesi Nayaka yang memanggil. */
  key: string;
  cwd: string;
  /** Nama agent yang memanggil, mis. "Claude Code". */
  from: string;
  /** Agent yang boleh dimintai tolong: id → nama. */
  agents: Record<string, string>;
}

export interface DelegationRun {
  done: Promise<string>;
  stop(): void;
}

export type Runner = (parent: DelegationParent, agentId: string, task: string, taskId: string) => DelegationRun;

interface Task {
  id: string;
  token: string;
  agent: string;
  status: "running" | "done" | "failed";
  result?: string;
  error?: string;
  started: number;
  run: DelegationRun;
  settled: Promise<void>;
}

export const MAX_RUNNING_PER_SESSION = 2;
const WAIT_MS = 45_000;

export class DelegationHub {
  private server: Server | null = null;
  private port = 0;
  private parents = new Map<string, DelegationParent>();
  private tasks = new Map<string, Task>();

  constructor(private readonly runner: Runner, private readonly waitMs = WAIT_MS) {}

  /** Mendaftarkan sesi yang boleh membagi tugas. Null kalau server lokal belum berjalan (lihat listen). */
  registerSync(parent: DelegationParent): { url: string; token: string } | null {
    if (!this.server) return null;
    const token = randomBytes(24).toString("hex");
    this.parents.set(token, parent);
    return { url: `http://127.0.0.1:${this.port}`, token };
  }

  /** Sesi ditutup: tokennya tidak berlaku lagi dan tugas yang masih berjalan dihentikan. */
  dropSession(key: string): void {
    for (const [token, p] of this.parents) {
      if (p.key !== key) continue;
      this.parents.delete(token);
      for (const t of this.tasks.values()) if (t.token === token && t.status === "running") t.run.stop();
    }
  }

  close(): void {
    for (const t of this.tasks.values()) if (t.status === "running") t.run.stop();
    this.server?.close();
    this.server = null;
  }

  private parentOf(token: unknown): DelegationParent | null {
    if (typeof token !== "string") return null;
    for (const [t, p] of this.parents) {
      const a = Buffer.from(t);
      const b = Buffer.from(token);
      if (a.length === b.length && timingSafeEqual(a, b)) return p;
    }
    return null;
  }

  start(token: string, agent: unknown, task: unknown): { id: string } {
    const parent = this.parentOf(token);
    if (!parent) throw new Error("Token is no longer valid.");
    if (typeof agent !== "string" || !(agent in parent.agents)) {
      throw new Error(`Unknown agent. Available: ${Object.keys(parent.agents).join(", ") || "none"}`);
    }
    if (typeof task !== "string" || !task.trim()) throw new Error("Task is empty.");
    if (task.length > 30_000) throw new Error("Task is too long (max 30000 characters).");
    const running = [...this.tasks.values()].filter((t) => this.parents.get(t.token)?.key === parent.key && t.status === "running").length;
    if (running >= MAX_RUNNING_PER_SESSION) throw new Error(`At most ${MAX_RUNNING_PER_SESSION} delegated tasks can run at once. Wait for one to finish.`);
    const id = randomUUID().slice(0, 8);
    const run = this.runner(parent, agent, task.trim(), id);
    const t: Task = { id, token, agent, status: "running", started: Date.now(), run, settled: Promise.resolve() };
    t.settled = run.done.then(
      (text) => {
        t.status = "done";
        t.result = text;
      },
      (err) => {
        t.status = "failed";
        t.error = err instanceof Error ? err.message : String(err);
      },
    );
    this.tasks.set(id, t);
    return { id };
  }

  async wait(token: string, id: unknown): Promise<{ status: Task["status"]; result?: string; error?: string; seconds: number }> {
    const parent = this.parentOf(token);
    const t = typeof id === "string" ? this.tasks.get(id) : undefined;
    if (!parent || !t || this.parents.get(t.token)?.key !== parent.key) throw new Error("Unknown task id.");
    if (t.status === "running") await Promise.race([t.settled, new Promise((r) => setTimeout(r, this.waitMs))]);
    const seconds = Math.round((Date.now() - t.started) / 1000);
    if (t.status !== "running") this.tasks.delete(t.id);
    return { status: t.status, ...(t.result !== undefined ? { result: t.result } : {}), ...(t.error ? { error: t.error } : {}), seconds };
  }

  async listen(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => void this.handle(req, res));
    // Proses agent bisa menunggu jawaban beberapa puluh detik.
    server.requestTimeout = 0;
    server.headersTimeout = 10_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.server = server;
    const addr = server.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST" || (req.url !== "/start" && req.url !== "/wait")) return reply(404, { error: "not found" });
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 64 * 1024) return reply(413, { error: "too large" });
    }
    let body: { token?: string; agent?: unknown; task?: unknown; id?: unknown };
    try {
      body = JSON.parse(raw);
    } catch {
      return reply(400, { error: "bad json" });
    }
    try {
      if (req.url === "/start") reply(200, this.start(body.token ?? "", body.agent, body.task));
      else reply(200, await this.wait(body.token ?? "", body.id));
    } catch (err) {
      reply(400, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}
