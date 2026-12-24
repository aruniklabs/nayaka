import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  discoverExtensions,
  extensionDrift,
  extensionSnapshot,
  type ExtensionDrift,
  type ExtensionSnapshotEntry,
} from "../src/main/extension-inventory";

// r27, ported from DeepSeek Harness (extension-r25-upgrade): upgrade from the baseline files that r22, r24
// and r25 left in userData. This lineage keeps the r24/r25 format `{v:2, entries}` and the same hash recipe
// (r24 keyed MCP configs `agent/mcp/name`; r25+ keys `agent/mcp/source/name` and falls back to the old key),
// so a `{v:2}` baseline is read as-is. DeepSeek's `{version:2}` format and identity-only mode are not taken.
// Synthetic HOME; every secret here is a fake value.

const SECRETS = ["FAKE-TOKEN-A", "FAKE-TOKEN-B", "FAKE-HEADER-A", "FAKE-HEADER-B", "FAKE-ENV-A", "FAKE-ENV-B"];

function assertNoSecrets(value: unknown, where: string): void {
  const text = JSON.stringify(value);
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `${where} leaks ${secret}`);
}

function home(): string {
  const root = mkdtempSync(join(tmpdir(), "ext-r27-"));
  for (const dir of [".claude", ".codex", ".gemini/antigravity-cli", ".config/opencode", "userData"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  return root;
}

function inventoryPaths(root: string, project: string | null = null) {
  return {
    claudeHome: join(root, ".claude"),
    claudeSettings: join(root, ".claude.json"),
    codexHome: join(root, ".codex"),
    antigravityHome: join(root, ".gemini", "antigravity-cli"),
    opencodeHome: join(root, ".config", "opencode"),
    project,
    managedSkills: new Set<string>(),
  };
}

function write(file: string, contents: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function putPersonal(root: string, servers: Record<string, unknown>): void {
  write(join(root, ".claude.json"), JSON.stringify({ mcpServers: servers }));
}

function putProject(project: string, servers: Record<string, unknown>): void {
  write(join(project, ".mcp.json"), JSON.stringify({ mcpServers: servers }));
}

const baselineFile = (root: string) => join(root, "userData", "extension-snapshot.json");

function writeAtomic(file: string, value: unknown): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(value));
  renameSync(`${file}.tmp`, file);
}

const readStored = (root: string) => JSON.parse(readFileSync(baselineFile(root), "utf8")) as unknown;

const BASELINE_VERSION = 2;

/**
 * Mirror of the `mao:getExtensionInventory` handler in src/main/main.ts (P12 block): scan, snapshot, read the
 * baseline only when it is `{v:2, entries}`, otherwise write a fresh one and report no drift.
 * The source test at the end keeps this mirror honest.
 */
function productionScan(root: string, project: string | null = null) {
  const configs: Record<string, unknown> = {};
  const inv = discoverExtensions(inventoryPaths(root, project), configs);
  const snap = extensionSnapshot(inv, configs);
  let base: ExtensionSnapshotEntry[] | undefined;
  try {
    const raw = readStored(root) as { v?: number; entries?: unknown };
    if (raw?.v === BASELINE_VERSION && Array.isArray(raw.entries)) base = raw.entries as ExtensionSnapshotEntry[];
  } catch {
    // no baseline yet
  }
  if (!base) {
    writeAtomic(baselineFile(root), { v: BASELINE_VERSION, entries: snap });
    return { drift: [] as ExtensionDrift[], payload: { ...inv, drift: [] as ExtensionDrift[] }, snap };
  }
  const drift = extensionDrift(base, snap);
  return { drift, payload: { ...inv, drift }, snap };
}

/** Mirror of `mao:ackExtensionDrift`: the current snapshot becomes the baseline. */
function ack(root: string, snap: ExtensionSnapshotEntry[]): void {
  writeAtomic(baselineFile(root), { v: BASELINE_VERSION, entries: snap });
}

/** The snapshot r24/r25 would have written: configs keyed `agent/mcp/name`, a later scope overwriting an earlier one. */
function r24Snapshot(root: string, project: string | null = null): ExtensionSnapshotEntry[] {
  const configs: Record<string, unknown> = {};
  const inv = discoverExtensions(inventoryPaths(root, project), configs);
  const old: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(configs)) {
    const [agent, kind, , ...name] = key.split("/");
    old[`${agent}/${kind}/${name.join("/")}`] = value;
  }
  return extensionSnapshot(inv, old);
}

const changes = (drift: ExtensionDrift[]) => drift.map((d) => `${d.source}:${d.name}:${d.change}`);

test("r22 baseline (bare array): replaced once without false drift, then a real change is detected", () => {
  const root = home();
  try {
    putPersonal(root, { keep: { command: "npx", args: ["-y", "server"] } });
    writeAtomic(baselineFile(root), extensionSnapshot(discoverExtensions(inventoryPaths(root))));
    assert.deepEqual(productionScan(root).drift, [], "the upgrade itself reports nothing");
    assert.equal((readStored(root) as { v?: number }).v, 2, "the baseline is rewritten as {v:2}");

    putPersonal(root, { keep: { command: "npx", args: ["-y", "server-v2"] } });
    assert.deepEqual(changes(productionScan(root).drift), ["Personal:keep:changed"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("r24/r25 baseline {v:2}: read as-is, no false drift, and a change made while the app was closed shows", () => {
  const root = home();
  try {
    putPersonal(root, { docs: { command: "npx" }, web: { url: "https://mcp.test.invalid/sse?token=FAKE-TOKEN-A" } });
    const before = JSON.stringify({ v: 2, entries: r24Snapshot(root) });
    writeFileSync(baselineFile(root), before);

    assert.deepEqual(productionScan(root).drift, [], "same config, r24 hash = r27 hash");
    assert.equal(readFileSync(baselineFile(root), "utf8"), before, "a valid baseline is not rewritten before ack");

    putPersonal(root, { docs: { command: "node" }, web: { url: "https://mcp.test.invalid/sse?token=FAKE-TOKEN-A" } });
    assert.deepEqual(changes(productionScan(root).drift), ["Personal:docs:changed"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("r24 baseline with a same-name server in Personal and Project: no added/removed, at most one changed, clean after ack", () => {
  const root = home();
  try {
    const project = join(root, "proj");
    putPersonal(root, { dup: { command: "personal" } });
    putProject(project, { dup: { command: "project" } });
    writeAtomic(baselineFile(root), { v: 2, entries: r24Snapshot(root, project) });

    // shortcut: r24 hashed both entries with whichever config it read last, so the other scope shows `changed`
    // once after the upgrade; the user acks it and tracking is per scope from then on.
    const first = productionScan(root, project);
    assert.ok(first.drift.every((d) => d.change === "changed"), `only changed, got ${changes(first.drift)}`);
    assert.ok(first.drift.length <= 1, `at most one entry, got ${changes(first.drift)}`);
    ack(root, first.snap);
    assert.deepEqual(productionScan(root, project).drift, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("same-name server in Personal and Project: change and removal of one are reported apart", () => {
  const root = home();
  try {
    const project = join(root, "proj");
    putPersonal(root, { dup: { command: "personal" } });
    putProject(project, { dup: { command: "project" } });
    const first = productionScan(root, project);
    assert.deepEqual(first.snap.map((e) => `${e.name}/${e.source}`).sort(), ["dup/Personal", "dup/Project"]);
    assert.deepEqual(first.drift, []);
    const personalHash = first.snap.find((e) => e.source === "Personal")?.hash;

    putProject(project, { dup: { command: "project-v2" } });
    const changed = productionScan(root, project);
    assert.deepEqual(changes(changed.drift), ["Project:dup:changed"]);
    assert.equal(changed.snap.find((e) => e.source === "Personal")?.hash, personalHash, "Personal hash unchanged");

    putProject(project, {});
    const gone = productionScan(root, project);
    assert.deepEqual(changes(gone.drift), ["Project:dup:removed"]);
    assert.deepEqual(gone.payload.mcpServers.map((m) => m.source), ["Personal"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("credential rotation: no drift and no secret in the IPC payload or the baseline file", () => {
  const root = home();
  try {
    const server = (s: string) => ({
      command: "npx",
      args: ["-y", "server-github", "--token", `FAKE-TOKEN-${s}`],
      env: { GITHUB_TOKEN: `FAKE-ENV-${s}` },
      headers: { Authorization: `Bearer FAKE-HEADER-${s}` },
      url: `https://api.test.invalid/mcp?token=FAKE-TOKEN-${s}`,
    });
    putPersonal(root, { gh: server("A") });
    assertNoSecrets(productionScan(root).payload, "first IPC payload");
    assertNoSecrets(readStored(root), "first baseline");

    putPersonal(root, { gh: server("B") });
    const rotated = productionScan(root);
    assert.deepEqual(rotated.drift, [], "a rotated secret is not a change");
    assertNoSecrets(rotated.payload, "IPC payload after rotation");
    assertNoSecrets(readStored(root), "baseline after rotation");

    putPersonal(root, { gh: { ...server("B"), env: { GITHUB_TOKEN: "FAKE-ENV-B", EXTRA: "x" } } });
    assert.deepEqual(changes(productionScan(root).drift), ["Personal:gh:changed"], "a new env name is a change");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("golden: r27 hashes equal the hashes the real r24 module wrote, with r25+ config keys", () => {
  // Hashes produced by claude-r24 src/main/extension-inventory.ts (installed r24) for this exact input, keyed
  // `agent/mcp/name`. r27 gets the configs keyed `agent/mcp/source/name`, as discoverExtensions now fills them.
  const inv = {
    mcpServers: [
      { agent: "claude" as const, name: "docs", source: "Personal", enabled: true },
      { agent: "codex" as const, name: "gh", source: "Personal", enabled: false },
    ],
    skills: [{ agent: "claude" as const, name: "review", source: "Personal", enabled: true, description: "Review a diff" }],
    unreadable: [],
  };
  const configs = {
    "claude/mcp/Personal/docs": { command: "npx", args: ["-y", "docs-mcp"] },
    "codex/mcp/Personal/gh": { command: "gh-mcp", env: { GITHUB_TOKEN: "FAKE-ENV-A" } },
  };
  const r24 = [
    { kind: "mcp", agent: "claude", name: "docs", source: "Personal", hash: "b57d0f1f73c96e0419c0058a5c0727cc38229673991566c266793b032898225f" },
    { kind: "skill", agent: "claude", name: "review", source: "Personal", hash: "3c6c9fba4594e79fcb569cd94b34bdc0354dfac307f9f9d81f51163d63c05da6" },
    { kind: "mcp", agent: "codex", name: "gh", source: "Personal", hash: "3d08f9d851ba68b0e3d1ee7d05213733bf4e86e14558817ae9772b88b893538f" },
  ] as ExtensionSnapshotEntry[];
  const now = extensionSnapshot(inv, configs);
  assert.deepEqual(extensionDrift(r24, now), [], "an r24 baseline reads clean in r27");
  assert.deepEqual(Object.fromEntries(now.map((e) => [e.name, e.hash])), Object.fromEntries(r24.map((e) => [e.name, e.hash])));
});

test("source: main.ts still reads only {v:2, entries} and writes {v:2}, as the mirror above assumes", () => {
  const main = readFileSync("src/main/main.ts", "utf8");
  assert.match(main, /const BASELINE_VERSION = 2;/);
  assert.match(main, /raw\?\.v === BASELINE_VERSION && Array\.isArray\(raw\.entries\)/);
  assert.equal((main.match(/\{ v: BASELINE_VERSION, entries: /g) ?? []).length, 2, "both writers use {v:2}");
});
