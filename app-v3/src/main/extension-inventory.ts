import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseJson, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import type { BuiltinAgentId as AgentId, DetectedExtension, ExtensionInventory } from "../shared/types";
import { MANAGED_MARKER, readSkillMeta } from "./registry";

type Config = Record<string, unknown>;

function object(value: unknown): Config {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Config;
}

function text(file: string): string | undefined {
  try {
    if (!statSync(file).isFile()) return undefined;
    return readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return undefined;
  }
}

function directories(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }
}

function skillFiles(root: string): string[] {
  const own = join(root, "SKILL.md");
  if (text(own) !== undefined) return [own];
  return directories(root).flatMap((entry) =>
    entry.name.startsWith(".") ? [] : skillFiles(join(root, entry.name)),
  );
}

function childPath(root: string, value: unknown, fallback: string): string | undefined {
  const path = resolve(root, typeof value === "string" ? value : fallback);
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return undefined;
  return path;
}

interface InventoryPaths {
  claudeHome: string;
  claudeSettings: string;
  codexHome: string;
  /** ~/.gemini/antigravity-cli */
  antigravityHome: string;
  /** ~/.config/opencode */
  opencodeHome: string;
  project: string | null;
  managedSkills: ReadonlySet<string>;
}

/**
  * `configs`, when given, receives each MCP server's raw config keyed `agent/mcp/source/name`, for `extensionSnapshot` only.
 * It stays in the main process: it can hold secrets, so it is never part of the returned inventory (sent over IPC).
 */
export function discoverExtensions(paths: InventoryPaths, configs?: Record<string, unknown>): ExtensionInventory {
  const result: ExtensionInventory = { mcpServers: [], skills: [], unreadable: [] };

  function readConfig(file: string, agent: AgentId, toml = false): Config {
    const value = text(file);
    if (value === undefined) return {};
    try {
      if (toml) return object(parseToml(value));
      const errors: ParseError[] = [];
      const parsed: unknown = parseJson(value, errors, { allowTrailingComma: true });
      if (errors.length) throw new Error();
      return object(parsed);
    } catch {
      if (!result.unreadable.includes(agent)) result.unreadable.push(agent);
      return {};
    }
  }

  function addMcp(agent: AgentId, source: string, servers: unknown, disabled: unknown = []) {
    for (const [name, value] of Object.entries(object(servers))) {
      const config = object(value);
      if (!name.trim() || !Object.keys(config).length) continue;
      const enabled = config.enabled !== false && config.disabled !== true &&
        !(Array.isArray(disabled) && disabled.includes(name));
      result.mcpServers.push({ agent, name, source, enabled });
      if (configs) configs[`${agent}/mcp/${source}/${name}`] = config;
    }
  }

  function addSkills(agent: AgentId, source: string, dir: string, disabled: unknown = [], managedDir = false) {
    for (const file of skillFiles(dir)) {
      const folder = dirname(file);
      const folderName = basename(folder);
      if (managedDir && paths.managedSkills.has(folderName) && text(join(folder, MANAGED_MARKER)) !== undefined) continue;
      const md = text(file);
      if (md === undefined) continue;
      const { name = folderName, description } = readSkillMeta(md);
      if (!name) continue;
      const enabled = !(Array.isArray(disabled) && disabled.includes(name));
      result.skills.push({ agent, name, source, description, enabled });
    }
  }

  function addPlugin(agent: AgentId, root: string, source: string, manifest: Config) {
    const skills = childPath(root, manifest.skills, "skills");
    if (skills) addSkills(agent, source, skills);
    if (Object.keys(object(manifest.mcpServers)).length) {
      addMcp(agent, source, manifest.mcpServers);
    } else {
      const file = childPath(root, manifest.mcpServers, ".mcp.json");
      if (file) {
        const config = readConfig(file, agent);
        addMcp(agent, source, config.mcpServers ?? config);
      }
    }
  }

  const { claudeHome, claudeSettings, codexHome, antigravityHome, opencodeHome, project } = paths;
  // ~/.gemini: folder induk Antigravity. ~/.gemini/config berisi MCP dan skill bersama untuk semua produk Antigravity.
  const geminiRoot = dirname(antigravityHome);
  const sharedConfig = join(geminiRoot, "config");
  const claude = readConfig(claudeSettings, "claude");
  const claudeUser = readConfig(join(claudeHome, "settings.json"), "claude");
  const codex = readConfig(join(codexHome, "config.toml"), "codex", true);
  addMcp("claude", "Personal", claude.mcpServers, claude.disabledMcpServers);
  addMcp("codex", "Personal", codex.mcp_servers);
  addMcp("antigravity", "Personal", readConfig(join(sharedConfig, "mcp_config.json"), "antigravity").mcpServers);
  addSkills("claude", "Personal", join(claudeHome, "skills"), [], true);
  addSkills("codex", "Personal", join(codexHome, "skills"), [], true);
  addSkills("codex", "Built-in", join(codexHome, "skills", ".system"));
  addSkills("antigravity", "Personal", join(antigravityHome, "skills"), [], true);

  // OpenCode: server MCP di kunci "mcp" pada opencode.json / opencode.jsonc; skill di folder skills.
  // (OpenCode juga membaca .claude/skills dan .agents/skills; itu sudah terdaftar untuk agent lain.)
  const opencodeConfig = (dir: string) => {
    const jsonc = join(dir, "opencode.jsonc");
    return readConfig(text(jsonc) !== undefined ? jsonc : join(dir, "opencode.json"), "opencode");
  };
  addMcp("opencode", "Personal", opencodeConfig(opencodeHome).mcp);
  addSkills("opencode", "Personal", join(opencodeHome, "skills"), [], true);
  addSkills("antigravity", "Shared", join(sharedConfig, "skills"));

  const installedClaude = object(readConfig(join(claudeHome, "plugins", "installed_plugins.json"), "claude").plugins);
  for (const [id, enabled] of Object.entries(object(claudeUser.enabledPlugins))) {
    const installs = installedClaude[id];
    if (enabled !== true || !Array.isArray(installs)) continue;
    for (const install of installs) {
      const { installPath, scope } = object(install);
      if (scope !== "user" || typeof installPath !== "string" || !isAbsolute(installPath)) continue;
      addPlugin("claude", installPath, id, readConfig(join(installPath, ".claude-plugin", "plugin.json"), "claude"));
    }
  }

  const pluginCache = join(codexHome, "plugins", "cache");
  for (const marketplace of directories(pluginCache)) {
    const marketPath = join(pluginCache, marketplace.name);
    for (const plugin of directories(marketPath)) {
      if (object(object(codex.plugins)[plugin.name + "@" + marketplace.name]).enabled !== true) continue;
      const versions = directories(join(marketPath, plugin.name))
        .sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }));
      for (const version of versions) {
        const root = join(marketPath, plugin.name, version.name);
        const manifest = readConfig(join(root, ".codex-plugin", "plugin.json"), "codex");
        if (!manifest.name) continue;
        addPlugin("codex", root, plugin.name, manifest);
        break;
      }
    }
  }

  // Plugin Antigravity: folder berisi plugin.json, dengan mcp_config.json dan skills/ yang opsional.
  for (const pluginsDir of [join(antigravityHome, "plugins"), join(sharedConfig, "plugins")]) {
    for (const plugin of directories(pluginsDir)) {
      const root = join(pluginsDir, plugin.name);
      if (text(join(root, "plugin.json")) === undefined) continue;
      const manifest = readConfig(join(root, "plugin.json"), "antigravity");
      const source = typeof manifest.name === "string" && manifest.name ? manifest.name : plugin.name;
      addMcp("antigravity", source, readConfig(join(root, "mcp_config.json"), "antigravity").mcpServers);
      addSkills("antigravity", source, join(root, "skills"));
    }
  }

  if (project) {
    const localClaude = object(object(claude.projects)[project]);
    const projectClaude = readConfig(join(project, ".mcp.json"), "claude");
    const projectCodex = readConfig(join(project, ".codex", "config.toml"), "codex", true);
    const projectAntigravity = readConfig(join(project, ".agents", "mcp_config.json"), "antigravity");
    addMcp("claude", "Project", { ...object(projectClaude.mcpServers), ...object(localClaude.mcpServers) }, localClaude.disabledMcpServers);
    addMcp("codex", "Project", projectCodex.mcp_servers);
    addMcp("antigravity", "Project", projectAntigravity.mcpServers);
    addSkills("claude", "Project", join(project, ".claude", "skills"));
    addSkills("codex", "Project", join(project, ".agents", "skills"));
    addSkills("antigravity", "Project", join(project, ".agents", "skills"));
    addMcp("opencode", "Project", { ...object(opencodeConfig(project).mcp), ...object(opencodeConfig(join(project, ".opencode")).mcp) });
    addSkills("opencode", "Project", join(project, ".opencode", "skills"));
  }

  for (const key of ["mcpServers", "skills"] as const) {
    const unique = new Map<string, DetectedExtension>();
    for (const item of result[key]) unique.set(JSON.stringify([item.agent, item.name, item.source]), item);
    result[key] = [...unique.values()].sort((a, b) => a.name.localeCompare(b.name, "id"));
  }
  return result;
}

/** One extension as stored in a snapshot: what it is, where it came from, and a hash of its config. */
export interface ExtensionSnapshotEntry {
  kind: "skill" | "mcp";
  agent: DetectedExtension["agent"];
  name: string;
  source: string;
  /** sha256 of the normalized config; the config itself is never kept. */
  hash: string;
}

/** Per-extension change between two snapshots. The UI's per-agent indicator only needs agent + change counts. */
export interface ExtensionDrift {
  agent: DetectedExtension["agent"];
  kind: "skill" | "mcp";
  name: string;
  source: string;
  change: "added" | "removed" | "changed";
}

/**
 * Identity of one extension in a snapshot (from DeepSeek, r25). `source` is the scope (Personal, Project,
 * Shared, Built-in) or the plugin: a server named the same in Personal and Project is two servers, and a
 * name-only key let the second hide the first, so changing or removing either one reported nothing.
 */
function entryKey(entry: { agent: string; kind: string; name: string; source: string }): string {
  return JSON.stringify([entry.agent, entry.kind, entry.name, entry.source]);
}

// Config values are hashed, never stored. Credentials are dropped before hashing so a rotated
// token is not reported as a change, while the command name and the URL destination stay, so a
// real change in what the server runs or where it points still is.
const SECRET_MAP = /^(env|headers|environment)$/i;
const URL_TEXT = /https?:\/\/[^\s"'`]+/g;
const SECRET_FLAG = /(^|\s)(--?[a-z-]*(?:token|key|secret|password|auth|cookie)[a-z-]*)(=|\s+)(\S+)/gi;
const SECRET_FLAG_ONLY = /^--?[a-z-]*(?:token|key|secret|password|auth|cookie)[a-z-]*$/i;
const AUTH_SCHEME = /\b(bearer|basic|token)\s+[^\s"',]+/gi;
const SECRET_ASSIGN = /\b([a-z0-9_]*(?:token|key|secret|password|auth))\s*[=:]\s*[^\s"',]+/gi;

/** URL without credentials or query values: scheme, host, path and the query key names remain. */
function urlShape(value: string): string | undefined {
  try {
    const url = new URL(value);
    const keys = [...new Set(url.searchParams.keys())].sort();
    return `${url.protocol}//${url.host}${url.pathname}${keys.length ? "?" + keys.map((k) => k + "=").join("&") : ""}`;
  } catch {
    return undefined;
  }
}

function cleanString(value: string): string {
  return value
    .replace(URL_TEXT, (match) => urlShape(match) ?? match)
    .replace(SECRET_FLAG, (_m, lead: string, flag: string, sep: string) => `${lead}${flag}${sep}<redacted>`)
    .replace(AUTH_SCHEME, (_m, scheme: string) => `${scheme} <redacted>`)
    .replace(SECRET_ASSIGN, (_m, name: string) => `${name}=<redacted>`);
}

function normalized(value: unknown, key = ""): unknown {
  if (value && typeof value === "object" && SECRET_MAP.test(key)) {
    // Only the names of env/header keys are hashed: adding one is a change, rotating a value is not.
    return Object.fromEntries(Object.keys(value as Config).sort().map((k) => [k, "<redacted>"]));
  }
  if (Array.isArray(value)) {
    // Dalam args, "--token X" sering terpisah jadi dua elemen: nilai setelah flag rahasia ikut disamarkan.
    return value.map((item, i) => {
      const prev = value[i - 1];
      if (typeof item === "string" && typeof prev === "string" && SECRET_FLAG_ONLY.test(prev)) return "<redacted>";
      return normalized(item);
    });
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Config).sort()) out[k] = normalized((value as Config)[k], k);
    return out;
  }
  if (typeof value === "string") return cleanString(value);
  return value;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(normalized(value))).digest("hex");
}

/**
 * Snapshot of what an agent has installed: skill and MCP names plus a hash of their configuration.
 * Only names, sources and hashes are kept, so the snapshot is safe to persist and compare later.
 * `configs` is keyed `agent/kind/source/name` (or `agent/kind/name` for older callers) and holds the raw config read from the agent files.
 */
export function extensionSnapshot(inventory: ExtensionInventory, configs: Record<string, unknown> = {}): ExtensionSnapshotEntry[] {
  const entries: ExtensionSnapshotEntry[] = [];
  for (const kind of ["skill", "mcp"] as const) {
    const list = kind === "skill" ? inventory.skills : inventory.mcpServers;
    for (const item of list) {
      entries.push({
        kind,
        agent: item.agent,
        name: item.name,
        source: item.source,
        hash: digest({ enabled: item.enabled, description: item.description, config: configs[`${item.agent}/${kind}/${item.source}/${item.name}`] ?? configs[`${item.agent}/${kind}/${item.name}`] }),
      });
    }
  }
  return entries.sort((a, b) => entryKey(a).localeCompare(entryKey(b), "en"));
}

/** Compare two snapshots and report per-agent drift; a differing hash is `changed`, not added+removed. */
export function extensionDrift(before: readonly ExtensionSnapshotEntry[], after: readonly ExtensionSnapshotEntry[]): ExtensionDrift[] {
  const key = entryKey;
  const old = new Map(before.map((e) => [key(e), e]));
  const now = new Map(after.map((e) => [key(e), e]));
  const drift: ExtensionDrift[] = [];
  for (const [k, e] of now) {
    const prev = old.get(k);
    if (!prev) drift.push({ agent: e.agent, kind: e.kind, name: e.name, source: e.source, change: "added" });
    else if (prev.hash !== e.hash) drift.push({ agent: e.agent, kind: e.kind, name: e.name, source: e.source, change: "changed" });
  }
  for (const [k, e] of old) if (!now.has(k)) drift.push({ agent: e.agent, kind: e.kind, name: e.name, source: e.source, change: "removed" });
  return drift.sort((a, b) => entryKey(a).localeCompare(entryKey(b), "en"));
}
