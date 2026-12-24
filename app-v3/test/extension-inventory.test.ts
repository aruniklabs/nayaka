import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverExtensions,
  extensionDrift,
  extensionSnapshot,
  type ExtensionDrift,
} from "../src/main/extension-inventory";

// Drift ekstensi (P12): perubahan perintah dan tujuan URL MCP terdeteksi, rotasi kredensial tidak,
// dan snapshot maupun output drift tidak pernah memuat nilai konfigurasi mentah.
// Semua rahasia di sini nilai palsu.

/** HOME sintetis: tiap tes membangun pohon konfigurasi sendiri lalu menghapusnya. */
function home(): string {
  const root = mkdtempSync(join(tmpdir(), "inv-"));
  for (const dir of [".claude", ".codex", ".gemini/antigravity-cli", ".config/opencode"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  return root;
}

function paths(root: string) {
  return {
    claudeHome: join(root, ".claude"),
    claudeSettings: join(root, ".claude.json"),
    codexHome: join(root, ".codex"),
    antigravityHome: join(root, ".gemini", "antigravity-cli"),
    opencodeHome: join(root, ".config", "opencode"),
    project: null,
    managedSkills: new Set<string>(),
  };
}

function write(file: string, contents: string): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, contents);
}

/** Snapshot dari fixture: tulis konfigurasi MCP Claude ke HOME sintetis, baca inventarisnya dari disk,
 *  lalu beri config mentah per `agent/kind/name` seperti yang dilakukan main. */
function snapshotOf(root: string, servers: Record<string, unknown>) {
  write(join(root, ".claude.json"), JSON.stringify({ mcpServers: servers }));
  const inv = discoverExtensions(paths(root));
  const configs = Object.fromEntries(Object.entries(servers).map(([name, cfg]) => [`claude/mcp/${name}`, cfg]));
  return extensionSnapshot(inv, configs);
}

test("perubahan perintah MCP terdeteksi sebagai changed", () => {
  const root = home();
  try {
    const before = snapshotOf(root, { tools: { command: "npx", args: ["-y", "server-a"] } });
    const after = snapshotOf(root, { tools: { command: "node", args: ["-y", "server-a"] } });
    assert.deepEqual(extensionDrift(before, after).map((d) => [d.agent, d.kind, d.name, d.change]), [
      ["claude", "mcp", "tools", "changed"],
    ]);
    // Argumen biasa (bukan rahasia) juga perubahan sungguhan.
    const argsChanged = snapshotOf(root, { tools: { command: "node", args: ["-y", "server-b"] } });
    assert.deepEqual(extensionDrift(after, argsChanged).map((d) => d.change), ["changed"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("perubahan tujuan URL terdeteksi, nilai query tidak", () => {
  const root = home();
  try {
    const before = snapshotOf(root, { docs: { url: "https://docs.test.invalid/mcp?token=aaa" } });
    // Host atau path berubah: tujuan lain, jadi drift.
    for (const url of ["https://other.test.invalid/mcp?token=aaa", "https://docs.test.invalid/v2?token=aaa"]) {
      assert.deepEqual(extensionDrift(before, snapshotOf(root, { docs: { url } })).map((d) => d.change), ["changed"], url);
    }
    // Hanya nilai rahasia di query yang berputar: bukan perubahan.
    assert.deepEqual(extensionDrift(before, snapshotOf(root, { docs: { url: "https://docs.test.invalid/mcp?token=bbb" } })), []);
    // Key query baru tetap terlihat sebagai perubahan bentuk.
    assert.deepEqual(extensionDrift(before, snapshotOf(root, { docs: { url: "https://docs.test.invalid/mcp?token=aaa&region=eu" } })).map((d) => d.change), ["changed"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rotasi kredensial tidak memicu drift", () => {
  const root = home();
  try {
    const server = (secret: string) => ({
      command: "npx",
      args: ["-y", "server-github", "--token", secret],
      env: { GITHUB_TOKEN: secret },
      headers: { Authorization: `Bearer ${secret}` },
      url: `https://api.test.invalid/mcp?token=${secret}`,
    });
    const before = snapshotOf(root, { gh: server("FAKE-AAA") });
    const after = snapshotOf(root, { gh: server("FAKE-BBB") });
    assert.deepEqual(extensionDrift(before, after), []);
    // Menambah nama env adalah perubahan bentuk, bukan rotasi nilai.
    const newKey = snapshotOf(root, { gh: { ...server("FAKE-BBB"), env: { GITHUB_TOKEN: "FAKE-BBB", EXTRA: "x" } } });
    assert.deepEqual(extensionDrift(after, newKey).map((d) => d.change), ["changed"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("snapshot dan drift tidak memuat nilai konfigurasi mentah", () => {
  const root = home();
  try {
    const servers = {
      gh: { command: "npx", args: ["--token", "FAKE-ARG"], env: { TOKEN: "FAKE-ENV" }, headers: { Authorization: "Bearer FAKE-HEADER" }, url: "https://x.test.invalid/mcp?token=FAKE-URL" },
      plain: { command: "tool", note: "key=FAKE-NOTE" },
    };
    const snap = snapshotOf(root, servers);
    const drift = extensionDrift([], snap);
    for (const out of [JSON.stringify(snap), JSON.stringify(drift)]) {
      assert.doesNotMatch(out, /FAKE-ARG|FAKE-ENV|FAKE-HEADER|FAKE-URL|FAKE-NOTE/);
    }
    for (const e of snap) assert.match(e.hash, /^[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(snap[0]).sort(), ["agent", "hash", "kind", "name", "source"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fixture HOME: server MCP bertambah, berubah dan hilang", () => {
  const root = home();
  try {
    write(join(root, ".claude.json"), JSON.stringify({ mcpServers: { keep: { command: "a" }, drop: { command: "b" } } }));
    write(join(root, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: { oc: { command: "c" } } }));
    const before = discoverExtensions(paths(root));
    write(join(root, ".claude.json"), JSON.stringify({ mcpServers: { keep: { command: "a2" }, added: { command: "d" } } }));
    write(join(root, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: { oc: { command: "c" } } }));
    const after = discoverExtensions(paths(root));

    const configs = {
      "claude/mcp/keep": { command: "a2" },
    };
    const drift = extensionDrift(
      extensionSnapshot(before, { "claude/mcp/keep": { command: "a" } }),
      extensionSnapshot(after, configs),
    );
    assert.deepEqual(drift.map((d) => `${d.agent}/${d.name}:${d.change}`).sort(), [
      "claude/added:added",
      "claude/drop:removed",
      "claude/keep:changed",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("data indikator per agent: hitungan perubahan per agent", () => {
  const root = home();
  try {
    const before = snapshotOf(root, { a: { command: "x" } });
    write(join(root, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: { b: { command: "y" } } }));
    const after = discoverExtensions(paths(root));
    const drift: ExtensionDrift[] = extensionDrift(before, extensionSnapshot(after, { "claude/mcp/a": { command: "x" } }));
    const perAgent = new Map<string, { added: number; removed: number; changed: number }>();
    for (const d of drift) {
      const row = perAgent.get(d.agent) ?? { added: 0, removed: 0, changed: 0 };
      row[d.change] += 1;
      perAgent.set(d.agent, row);
    }
    assert.deepEqual([...perAgent], [["opencode", { added: 1, removed: 0, changed: 0 }]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("production path: discoverExtensions hands raw MCP config to the snapshot, never to the inventory", async () => {
  const { mkdtempSync: mk, mkdirSync: md, writeFileSync: wf, rmSync: rm } = await import("node:fs");
  const { tmpdir: td } = await import("node:os");
  const { join: j } = await import("node:path");
  const h = mk(j(td(), "inv-prod-"));
  try {
    const p = {
      claudeHome: j(h, ".claude"), claudeSettings: j(h, ".claude.json"), codexHome: j(h, ".codex"),
      antigravityHome: j(h, ".gemini", "antigravity-cli"), opencodeHome: j(h, ".config", "opencode"),
      project: null, managedSkills: new Set<string>(),
    };
    const write = (cmd: string, url: string, token: string) => {
      wf(j(h, ".claude.json"), JSON.stringify({ mcpServers: { docs: { url, headers: { Authorization: `Bearer ${token}` } } } }));
      md(j(h, ".codex"), { recursive: true });
      wf(j(h, ".codex", "config.toml"), `[mcp_servers.tools]\ncommand = "${cmd}"\nargs = ["--token", "${token}"]\n[mcp_servers.tools.env]\nAPI_KEY = "${token}"\n`);
      md(j(h, ".config", "opencode"), { recursive: true });
      wf(j(h, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: { web: { type: "remote", url: `https://u:${token}@oc.test.invalid/mcp?key=${token}` } } }));
    };
    const snap = () => {
      const configs: Record<string, unknown> = {};
      const inv = discoverExtensions(p, configs);
      return { inv, snap: extensionSnapshot(inv, configs) };
    };
    write("tool", "https://a.test.invalid/mcp", "SECRET-ONE");
    const a = snap();
    write("tool", "https://a.test.invalid/mcp", "SECRET-TWO");
    const rotated = snap();
    assert.deepEqual(extensionDrift(a.snap, rotated.snap), [], "token rotation is not a change");
    write("tool-v2", "https://b.test.invalid/mcp", "SECRET-TWO");
    const moved = snap();
    assert.deepEqual(extensionDrift(rotated.snap, moved.snap).map((d) => `${d.agent}/${d.name}/${d.change}`), ["claude/docs/changed", "codex/tools/changed"]);
    const out = JSON.stringify([a, rotated, moved]);
    assert.doesNotMatch(out, /SECRET-ONE|SECRET-TWO/, "no secret in inventory or snapshot");
    assert.doesNotMatch(JSON.stringify(moved.inv), /tool-v2|b\.test\.invalid/, "the inventory sent over IPC holds no config");
  } finally {
    rm(h, { recursive: true, force: true });
  }
});

// r25, from DeepSeek Harness (P12-4): same-name MCP servers in Personal and Project are tracked apart.
// drift harus membedakan keduanya lewat cakupan (source), bukan menimpa satu dengan yang lain.

/** HOME dengan server `dup` di Personal dan Project; config dibaca ulang dari file seperti produksi. */
function scoped(root: string) {
  const project = join(root, "proj");
  mkdirSync(project, { recursive: true });
  const readFile = (file: string): string => readFileSync(file, "utf8");
  const personal = () => JSON.parse(readFile(join(root, ".claude.json"))).mcpServers;
  const projectServers = () => JSON.parse(readFile(join(project, ".mcp.json"))).mcpServers;
  const setPersonal = (servers: unknown) => write(join(root, ".claude.json"), JSON.stringify({ mcpServers: servers }));
  const setProject = (servers: unknown) => write(join(project, ".mcp.json"), JSON.stringify({ mcpServers: servers }));
  setPersonal({ dup: { command: "personal" } });
  setProject({ dup: { command: "project" } });
  const scan = () => discoverExtensions({ ...paths(root), project });
  const configs = () => ({
    "claude/mcp/Personal/dup": personal().dup,
    "claude/mcp/Project/dup": projectServers().dup,
  });
  return { project, scan, setPersonal, setProject, snap: () => extensionSnapshot(scan(), configs()) };
}

test("server bernama sama di Personal dan Project: ubah dan hapus salah satu terdeteksi", () => {
  const root = home();
  try {
    const { project, scan, snap } = scoped(root);
    const before = snap();
    assert.equal(before.length, 2);
    assert.deepEqual(before.map((e) => `${e.name}/${e.source}`).sort(), ["dup/Personal", "dup/Project"]);
    assert.notEqual(before[0].hash, before[1].hash);

    // Mengubah server Project bukan perubahan pada server Personal.
    write(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { dup: { command: "project-v2" } } }));
    assert.deepEqual(extensionDrift(before, snap()).map((d) => `${d.source}:${d.change}`), ["Project:changed"]);
    const changed = snap();
    assert.equal(changed.find((e) => e.source === "Personal")?.hash, before.find((e) => e.source === "Personal")?.hash);

    // Menghapus server Project menyisakan server Personal, dan tercatat sebagai removed.
    write(join(project, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
    const withoutProject = snap();
    const removed = extensionDrift(changed, withoutProject);
    assert.deepEqual(removed.map((d) => `${d.source}:${d.change}`), ["Project:removed"]);
    assert.deepEqual(scan().mcpServers.map((m) => m.source), ["Personal"]);

    // Menambahkannya lagi: added, bukan changed diam-diam.
    write(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { dup: { command: "project-v2" } } }));
    assert.deepEqual(extensionDrift(withoutProject, snap()).map((d) => `${d.source}:${d.change}`), ["Project:added"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("server bernama sama: server Personal yang berubah juga terdeteksi sendiri", () => {
  const root = home();
  try {
    const { scan, snap } = scoped(root);
    const before = snap();
    write(join(root, ".claude.json"), JSON.stringify({ mcpServers: { dup: { command: "personal-v2" } } }));
    // Config dibaca ulang dari file, seperti jalur produksi.
    const after = extensionSnapshot(scan(), { "claude/mcp/Personal/dup": { command: "personal-v2" }, "claude/mcp/Project/dup": { command: "project" } });
    assert.deepEqual(extensionDrift(before, after).map((d) => `${d.source}:${d.change}`), ["Personal:changed"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("migrasi baseline lama: kunci config nama-saja tidak menghasilkan added/removed semu", () => {
  const root = home();
  try {
    const { scan, snap } = scoped(root);
    const current = snap();
    // Baseline versi lama: config dikunci `agent/mcp/nama` saja, jadi satu config dipakai untuk
    // kedua cakupan. Identitas entri (agent/kind/nama/source) sudah ada, jadi setelah migrasi
    // hanya cakupan yang config-nya memang berbeda yang dilaporkan, tanpa added/removed.
    const legacy = extensionSnapshot(scan(), { "claude/mcp/dup": { command: "personal" } });
    const drift = extensionDrift(legacy, current);
    assert.deepEqual(drift.map((d) => `${d.source}:${d.change}`), ["Project:changed"]);
    // Baseline yang sudah identik: tidak ada drift sama sekali.
    assert.deepEqual(extensionDrift(current, current), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rotasi kredensial server bernama sama di dua cakupan tidak memicu drift", () => {
  const root = home();
  try {
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    const servers = (secret: string) => ({
      dup: { command: "npx", args: ["--token", secret], env: { TOKEN: secret }, headers: { Authorization: `Bearer ${secret}` } },
    });
    write(join(root, ".claude.json"), JSON.stringify({ mcpServers: servers("FAKE-A") }));
    write(join(project, ".mcp.json"), JSON.stringify({ mcpServers: servers("FAKE-A") }));
    const scan = () => discoverExtensions({ ...paths(root), project });
    const configs = (secret: string) => ({
      "claude/mcp/Personal/dup": servers(secret).dup,
      "claude/mcp/Project/dup": servers(secret).dup,
    });
    const before = extensionSnapshot(scan(), configs("FAKE-A"));
    const after = extensionSnapshot(scan(), configs("FAKE-B"));
    assert.deepEqual(extensionDrift(before, after), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("production path: same-name servers in Personal and Project each hash their own config from disk", () => {
  const root = home();
  try {
    const project = join(root, "proj");
    write(join(root, ".claude.json"), JSON.stringify({ mcpServers: { dup: { command: "personal" } } }));
    write(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { dup: { command: "project" } } }));
    let configs: Record<string, unknown> = {};
    const snap = () => {
      configs = {};
      const inv = discoverExtensions({ ...paths(root), project }, configs);
      assert.ok(!JSON.stringify(inv).includes("personal") && !JSON.stringify(inv).includes("\"project\""), "no raw config in the inventory");
      return extensionSnapshot(inv, configs);
    };
    const before = snap();
    assert.deepEqual(Object.keys(configs).sort(), ["claude/mcp/Personal/dup", "claude/mcp/Project/dup"]);
    assert.notEqual(before[0].hash, before[1].hash);
    write(join(project, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
    assert.deepEqual(extensionDrift(before, snap()).map((d) => `${d.source}:${d.change}`), ["Project:removed"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
