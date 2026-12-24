import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/main/accounts";
import { usageHistory } from "../src/main/usage-history";
import { DelegationHub } from "../src/main/delegation";
import { INSTALL, installLaunch } from "../src/main/agents";

test("akun agent: tambah, pilih, variabel lingkungan, hapus beserta foldernya", () => {
  const root = mkdtempSync(join(tmpdir(), "acc-"));
  const st = new AccountStore(join(root, "accounts.json"), join(root, "accounts"));
  assert.deepEqual(st.envFor("claude"), {});
  const kantor = st.add("claude", "Kantor");
  assert.throws(() => st.add("claude", "kantor"), /already in use/);
  st.setActive("claude", kantor.id);
  const dir = st.dir("claude", kantor.id);
  assert.ok(existsSync(dir));
  assert.deepEqual(new AccountStore(join(root, "accounts.json"), join(root, "accounts")).envFor("claude"), { CLAUDE_CONFIG_DIR: dir });
  assert.deepEqual(st.envFor("claude", null), {}, "login untuk akun bawaan");
  assert.deepEqual(st.envFor("opencode"), {});
  const pribadi = st.add("codex", "Pribadi");
  assert.deepEqual(st.envFor("codex", pribadi.id), { CODEX_HOME: st.dir("codex", pribadi.id) });
  st.remove("claude", kantor.id);
  assert.ok(!existsSync(dir));
  assert.equal(st.active("claude"), null);
  assert.throws(() => st.dir("claude", "../../etc"), /Invalid account/);
});

test("pemakaian dari riwayat: Claude (tanpa dobel) dan Codex per hari", () => {
  const root = mkdtempSync(join(tmpdir(), "use-"));
  const now = new Date(2026, 11, 9, 12, 0);
  const ts = new Date(2026, 11, 9, 10, 0).toISOString();
  const old = new Date(2026, 10, 1, 10, 0).toISOString();
  mkdirSync(join(root, "claude", "proj"), { recursive: true });
  const a = { type: "assistant", timestamp: ts, requestId: "r1", message: { id: "m1", usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 } } };
  writeFileSync(join(root, "claude", "proj", "s.jsonl"), [a, a, { ...a, timestamp: old, requestId: "r0", message: { id: "m0", usage: { input_tokens: 999 } } }].map((x) => JSON.stringify(x)).join("\n"));
  mkdirSync(join(root, "codex", "2026", "12", "09"), { recursive: true });
  writeFileSync(join(root, "codex", "2026", "12", "09", "rollout.jsonl"), [
    { timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 50, cached_input_tokens: 20, output_tokens: 5 } } } },
    { timestamp: ts, type: "event_msg", payload: { type: "token_count", info: null } },
  ].map((x) => JSON.stringify(x)).join("\n"));
  const days = usageHistory([join(root, "claude")], [join(root, "codex")], 14, now);
  assert.deepEqual(days, [
    { day: "2026-12-09", agent: "claude", input: 15, output: 7, cached: 100, messages: 1 },
    { day: "2026-12-09", agent: "codex", input: 30, output: 5, cached: 20, messages: 1 },
  ]);
});

test("pembagian tugas: HTTP lokal dengan token, batas tugas berjalan, dan server MCP stdio", async (t) => {
  let release: (v: string) => void = () => undefined;
  const calls: string[] = [];
  const hub = new DelegationHub((parent, agent, task) => {
    calls.push(`${parent.from}->${agent}:${task}`);
    if (task === "tulis tes") return { done: Promise.resolve("Tes sudah ditulis."), stop: () => undefined };
    return { done: new Promise<string>((r) => (release = r)), stop: () => undefined };
  }, 200);
  assert.equal(hub.registerSync({ key: "k", cwd: "/p", from: "Claude Code", agents: { codex: "Codex" } }), null, "belum mendengarkan");
  t.after(() => hub.close());
  await hub.listen();
  const reg = hub.registerSync({ key: "k", cwd: "/p", from: "Claude Code", agents: { codex: "Codex" } })!;
  const post = async (path: string, body: object) => {
    const r = await fetch(`${reg.url}${path}`, { method: "POST", body: JSON.stringify(body) });
    return { code: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  assert.equal((await post("/start", { token: "salah", agent: "codex", task: "x" })).code, 400);
  assert.match(String((await post("/start", { token: reg.token, agent: "opencode", task: "x" })).body.error), /Unknown agent/);
  const { body } = await post("/start", { token: reg.token, agent: "codex", task: "periksa diff" });
  const id = body.id as string;
  assert.deepEqual(calls, ["Claude Code->codex:periksa diff"]);
  assert.equal((await post("/wait", { token: reg.token, id })).body.status, "running");
  release("Tidak ada masalah.");
  assert.deepEqual((await post("/wait", { token: reg.token, id })).body.result, "Tidak ada masalah.");

  // Server MCP yang dijalankan agent: initialize, tools/list, tools/call.
  const script = join(process.cwd(), "dist", "delegate-mcp.js");
  assert.ok(existsSync(script), "jalankan node build.mjs dulu");
  const child = spawn(process.execPath, [script], { env: { ...process.env, ARUNIK_URL: reg.url, ARUNIK_TOKEN: reg.token, ARUNIK_AGENTS: "codex=Codex" } });
  t.after(() => { child.kill(); });
  const replies: Record<string, unknown>[] = [];
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (c: string) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      replies.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  const rpc = (id: number, method: string, params: object = {}) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  const waitFor = async (id: number) => {
    for (let n = 0; n < 100; n += 1) {
      const r = replies.find((x) => x.id === id);
      if (r) return r as { result: Record<string, unknown> };
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`tidak ada balasan ${id}`);
  };
  rpc(1, "initialize", { protocolVersion: "2025-06-18" });
  assert.equal(((await waitFor(1)).result.serverInfo as { name: string }).name, "nayaka");
  rpc(2, "tools/list");
  const tools = (await waitFor(2)).result.tools as { name: string }[];
  assert.deepEqual(tools.map((t) => t.name), ["delegate_task", "wait_for_task"]);
  rpc(3, "tools/call", { name: "delegate_task", arguments: { agent: "codex", task: "tulis tes" } });
  const res = (await waitFor(3)).result as { content: { text: string }[]; isError?: boolean };
  assert.equal(res.content[0].text, "Tes sudah ditulis.");
  rpc(4, "tools/call", { name: "delegate_task", arguments: { agent: "nope", task: "x" } });
  assert.equal(((await waitFor(4)).result as { isError?: boolean }).isError, true);
  hub.dropSession("k");
  assert.equal((await post("/start", { token: reg.token, agent: "codex", task: "x" })).code, 400, "token tidak berlaku setelah sesi ditutup");
});

test("pasang agent: npm dari PATH, pesan jelas kalau Node.js belum ada", () => {
  const plan = INSTALL.opencode;
  assert.equal(plan.kind, "npm");
  if (plan.kind !== "npm") return;
  const l = installLaunch(plan, { PATH: "/usr/bin" }, "linux", (p) => p === "/usr/bin/npm");
  assert.deepEqual([l.command, ...l.args], ["/usr/bin/npm", "install", "-g", "opencode-ai@latest"]);
  assert.throws(() => installLaunch(plan, { PATH: "/kosong" }, "linux", () => false), /nodejs\.org/);
  assert.equal(INSTALL.antigravity.kind, "script");
});

test("agent ACP buatan sendiri: isian, perintah dari PATH, .cmd di Windows lewat shell, masuk daftar", async () => {
  const { cleanAcpInput, setCustomAcp, getAgent, resolveLaunch, listAgents } = await import("../src/main/agents");
  assert.throws(() => cleanAcpInput({ name: "Qwen", command: "qwen", args: [] }, []), /--acp/);
  assert.throws(() => cleanAcpInput({ name: "", command: "qwen", args: ["--acp"] }, []), /Nama/);
  const q = cleanAcpInput({ name: "Qwen Code", command: "qwen", args: ["--acp"] }, []);
  assert.equal(q.id, "acp:qwen-code");
  assert.equal(cleanAcpInput({ name: "Qwen Code", command: "qwen", args: ["--acp"] }, [q]).id, "acp:qwen-code-2");
  setCustomAcp([q]);
  const def = getAgent("acp:qwen-code")!;
  assert.equal(def.kind, "custom");
  const lin = resolveLaunch("/app", def, { PATH: "/usr/bin" }, "linux", (p) => p === "/usr/bin/qwen");
  assert.deepEqual([lin!.command, ...lin!.args], ["/usr/bin/qwen", "--acp"]);
  assert.equal(resolveLaunch("/app", def, { PATH: "/kosong" }, "linux", () => false), null);
  const cmd = "C:\\npm\\qwen.cmd";
  const win = resolveLaunch("C:\\app", def, { Path: "C:\\npm", PATHEXT: ".cmd" }, "win32", (p) => p === cmd);
  assert.deepEqual(win, { command: `"${cmd}"`, args: ["--acp"], env: { Path: "C:\\npm", PATHEXT: ".cmd" }, shell: true });
  const info = listAgents(process.cwd()).find((a) => a.id === "acp:qwen-code");
  assert.equal(info?.kind, "acp");
  assert.equal(info?.custom, true);
  setCustomAcp([]);
});

test("OpenCode bawaan dipakai kalau tidak ada di komputer; Antigravity lewat skrip resmi", async () => {
  const { getAgent, resolveLaunch, scriptLaunch, INSTALL } = await import("../src/main/agents");
  const oc = getAgent("opencode")!;
  // Paket opencode-ai memakai nama opencode.exe di semua sistem.
  const bundledLinux = join("/app", "node_modules", "opencode-ai", "bin", "opencode.exe");
  const l = resolveLaunch("/app", oc, { PATH: "/kosong" }, "linux", (p) => p === bundledLinux);
  assert.deepEqual([l?.command, ...(l?.args ?? [])], [bundledLinux, "acp"]);
  const bundledWin = join("C:\\app", "node_modules", "opencode-ai", "bin", "opencode.exe");
  const w = resolveLaunch("C:\\app", oc, { Path: "" }, "win32", (p) => p === bundledWin);
  assert.deepEqual([w?.command, ...(w?.args ?? [])], [bundledWin, "acp"]);
  // Yang terpasang di komputer didahulukan.
  const own = resolveLaunch("/app", oc, { PATH: "/usr/bin" }, "linux", (p) => p === bundledLinux || p === "/usr/bin/opencode");
  assert.equal(own?.command, "/usr/bin/opencode");
  const plan = INSTALL.antigravity;
  assert.equal(plan.kind, "script");
  if (plan.kind !== "script") return;
  const win = scriptLaunch(plan, { SystemRoot: "C:\\Windows" }, "win32");
  assert.match(win.command, /powershell\.exe$/i);
  assert.ok(win.args.includes("irm https://antigravity.google/cli/install.ps1 | iex"));
  assert.deepEqual(scriptLaunch(plan, {}, "linux").args, ["-c", "curl -fsSL https://antigravity.google/cli/install.sh | bash"]);
});

test("agent dari ACP Registry: paket npm dijalankan dengan Node bawaan, variabelnya ikut", async () => {
  const { setCustomAcp, getAgent, resolveLaunch, listAgents } = await import("../src/main/agents");
  setCustomAcp([{ id: "acp:qwen-code", name: "Qwen Code", command: "/tools/qwen/cli.js", args: ["--acp"], env: { X: "1" }, runtime: "node", registry: { id: "qwen-code", version: "0.29.7" } }]);
  const l = resolveLaunch("/app", getAgent("acp:qwen-code")!, { PATH: "" }, "linux", (p) => p === "/tools/qwen/cli.js");
  assert.equal(l?.command, process.execPath);
  assert.deepEqual(l?.args, ["/tools/qwen/cli.js", "--acp"]);
  assert.equal(l?.env?.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(l?.env?.X, "1");
  const info = listAgents(process.cwd()).find((a) => a.id === "acp:qwen-code");
  assert.deepEqual(info?.registry, { id: "qwen-code", version: "0.29.7" });
  assert.ok(!listAgents(process.cwd()).some((a) => a.kind === "terminal"), "agent terminal tidak ada lagi");
  setCustomAcp([]);
});

test("agent Node memakai Node sistem bila cukup baru, fallback ke Electron bila tidak", async () => {
  const { systemNode, setCustomAcp, getAgent, resolveLaunch } = await import("../src/main/agents");
  const has = (p: string) => p === "/usr/bin/node";
  assert.equal(systemNode({ PATH: "/usr/bin" }, "linux", has, () => 22), "/usr/bin/node");
  assert.equal(systemNode({ PATH: "/usr/bin" }, "linux", has, () => 18), null);
  assert.equal(systemNode({ PATH: "/kosong" }, "linux", has, () => 22), null);
  assert.equal(systemNode({ PATH: "/usr/bin", NAYAKA_AGENT_NODE: "electron" }, "linux", has, () => 22), null);
  setCustomAcp([{ id: "acp:sysnode-test", name: "SysNode Test", command: "/tools/x/cli.js", args: [], env: { X: "1" }, runtime: "node", registry: { id: "sysnode-test", version: "1.0.0" } }]);
  const def = getAgent("acp:sysnode-test")!;
  const ex = (p: string) => p === "/tools/x/cli.js" || has(p);
  const sys = resolveLaunch("/app", def, { PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" }, "linux", ex, () => 22)!;
  assert.equal(sys.command, "/usr/bin/node");
  assert.equal(sys.env?.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(sys.env?.X, "1");
  const old = resolveLaunch("/app", def, { PATH: "/usr/bin" }, "linux", ex, () => 16)!;
  assert.equal(old.command, process.execPath);
  assert.equal(old.env?.ELECTRON_RUN_AS_NODE, "1");
  const optOut = resolveLaunch("/app", def, { PATH: "/usr/bin", NAYAKA_AGENT_NODE: "electron" }, "linux", ex, () => 22)!;
  assert.equal(optOut.command, process.execPath);
  assert.equal(optOut.env?.ELECTRON_RUN_AS_NODE, "1");
  setCustomAcp([]);
});

test("Antigravity switches isolated profiles without reading or moving login files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agy-accounts-"));
  const file = join(root, "accounts.json");
  const load = () => new AccountStore(file, join(root, "accounts"));
  const store = load();
  assert.deepEqual(store.envFor("antigravity"), {});
  const first = store.add("antigravity", "Work");
  const second = store.add("antigravity", "Personal");
  store.setActive("antigravity", first.id);
  const session = store.envFor("antigravity");
  assert.equal(session.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  const dir = join(session.HOME, ".gemini", "antigravity-cli");
  mkdirSync(dir, { recursive: true });
  const credential = join(dir, "antigravity-oauth-token-unified-session");
  writeFileSync(credential, "SYNTHETIC_PRIVATE_VALUE", { mode: 0 });
  const inode = statSync(credential).ino;
  assert.equal(store.hasAntigravityFile(), true);
  store.setActive("antigravity", second.id);
  const restored = load();
  assert.equal(restored.active("antigravity"), second.id);
  assert.equal(restored.hasAntigravityFile(), false);
  assert.notEqual(restored.envFor("antigravity").HOME, session.HOME);
  assert.deepEqual(restored.envFor("antigravity", first.id), session);
  assert.equal(statSync(credential).ino, inode);
  const view = restored.list("antigravity");
  assert.deepEqual(view.map(a => a.credentialFilePresent), [true, false]);
  assert.doesNotMatch(JSON.stringify(view) + readFileSync(file, "utf8"), /SYNTHETIC_PRIVATE_VALUE/);
  assert.throws(() => restored.setActive("antigravity", "unknown"), /Account not found/);
  restored.setActive("antigravity", null);
  assert.deepEqual(load().envFor("antigravity"), {});
  restored.remove("antigravity", second.id);
  assert.equal(load().list("antigravity").length, 1);
  t.after(() => rmSync(root, { recursive: true, force: true }));
});

test("retired agents stay out of the session picker", async () => {
  const { listAgents } = await import("../src/main/agents");
  const ids = listAgents(process.cwd()).map(a => a.id);
  assert.ok(ids.includes("codex") && ids.includes("claude"));
  assert.ok(!ids.includes("deepseek") && !ids.includes("pi"));
});
