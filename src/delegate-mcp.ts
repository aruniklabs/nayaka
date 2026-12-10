/**
 * Server MCP kecil (stdio) yang dijalankan agent di dalam Nayaka. Alatnya meneruskan tugas ke agent lain lewat
 * Nayaka (HTTP lokal). Tanpa dependensi, supaya cepat dimuat.
 * Variabel: ARUNIK_URL, ARUNIK_TOKEN, ARUNIK_AGENTS ("codex=Codex;claude=Claude Code"), ARUNIK_FROM.
 */
import { request } from "node:http";

const URL_BASE = process.env.ARUNIK_URL ?? "";
const TOKEN = process.env.ARUNIK_TOKEN ?? "";
const AGENTS = (process.env.ARUNIK_AGENTS ?? "")
  .split(";")
  .filter(Boolean)
  .map((p) => {
    const [id, ...name] = p.split("=");
    return { id, name: name.join("=") };
  });

function post(path: string, body: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ token: TOKEN, ...(body as object) });
    const req = request(`${URL_BASE}${path}`, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        try {
          const v = JSON.parse(raw) as Record<string, unknown>;
          if (res.statusCode !== 200) reject(new Error(String(v.error ?? `HTTP ${res.statusCode}`)));
          else resolve(v);
        } catch {
          reject(new Error(`Bad response (HTTP ${res.statusCode})`));
        }
      });
    });
    req.on("error", (e) => reject(new Error(`Nayaka is not reachable: ${e.message}`)));
    req.end(data);
  });
}

const TOOLS = [
  {
    name: "delegate_task",
    description:
      "Ask another coding agent running in the same app and the same project folder to do a task, and get its final answer. " +
      "Use it for a second opinion, a review of your changes, or an independent sub-task. The other agent cannot see this conversation, " +
      "so write a complete, self-contained task (goal, relevant files, constraints, what to report back). " +
      `Available agents: ${AGENTS.map((a) => `${a.id} (${a.name})`).join(", ") || "none"}. ` +
      "If the task is still running after about 45 seconds, this returns a task id; then call wait_for_task with it until it finishes.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", enum: AGENTS.map((a) => a.id), description: "Which agent should do the task." },
        task: { type: "string", description: "The full task description." },
      },
      required: ["agent", "task"],
    },
  },
  {
    name: "wait_for_task",
    description: "Wait (up to about 45 seconds) for a task started with delegate_task, and return its answer if it has finished.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
];

async function waitText(id: string): Promise<string> {
  const r = await post("/wait", { id });
  if (r.status === "done") return String(r.result ?? "");
  if (r.status === "failed") throw new Error(`The delegated task failed: ${String(r.error ?? "unknown error")}`);
  return `Task ${id} is still running (${String(r.seconds)} s so far). Call wait_for_task with id "${id}" to keep waiting.`;
}

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  if (name === "delegate_task") {
    const { id } = (await post("/start", { agent: args.agent, task: args.task })) as { id: string };
    return waitText(id);
  }
  if (name === "wait_for_task") return waitText(String(args.id ?? ""));
  throw new Error(`Unknown tool: ${name}`);
}

function send(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(msg: { id?: number | string; method?: string; params?: Record<string, unknown> }): Promise<void> {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notifikasi
  try {
    switch (method) {
      case "initialize":
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "nayaka", version: "1.0.0" },
          },
        });
      case "ping":
        return send({ jsonrpc: "2.0", id, result: {} });
      case "tools/list":
        return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      case "tools/call": {
        const name = String(params?.name ?? "");
        const args = (params?.arguments ?? {}) as Record<string, unknown>;
        try {
          const text = await call(name, args);
          return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
        } catch (err) {
          return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true } });
        }
      }
      default:
        return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } });
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try {
      void handle(JSON.parse(line));
    } catch {
      // baris rusak dilewati
    }
  }
});
process.stdin.on("end", () => process.exit(0));
