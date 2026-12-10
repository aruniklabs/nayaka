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

export function discoverExtensions(paths: InventoryPaths): ExtensionInventory {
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
  addMcp("claude", "Pribadi", claude.mcpServers, claude.disabledMcpServers);
  addMcp("codex", "Pribadi", codex.mcp_servers);
  addMcp("antigravity", "Pribadi", readConfig(join(sharedConfig, "mcp_config.json"), "antigravity").mcpServers);
  addSkills("claude", "Pribadi", join(claudeHome, "skills"), [], true);
  addSkills("codex", "Pribadi", join(codexHome, "skills"), [], true);
  addSkills("codex", "Bawaan", join(codexHome, "skills", ".system"));
  addSkills("antigravity", "Pribadi", join(antigravityHome, "skills"), [], true);

  // OpenCode: server MCP di kunci "mcp" pada opencode.json / opencode.jsonc; skill di folder skills.
  // (OpenCode juga membaca .claude/skills dan .agents/skills; itu sudah terdaftar untuk agent lain.)
  const opencodeConfig = (dir: string) => {
    const jsonc = join(dir, "opencode.jsonc");
    return readConfig(text(jsonc) !== undefined ? jsonc : join(dir, "opencode.json"), "opencode");
  };
  addMcp("opencode", "Pribadi", opencodeConfig(opencodeHome).mcp);
  addSkills("opencode", "Pribadi", join(opencodeHome, "skills"), [], true);
  addSkills("antigravity", "Bersama", join(sharedConfig, "skills"));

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
    addMcp("claude", "Proyek", { ...object(projectClaude.mcpServers), ...object(localClaude.mcpServers) }, localClaude.disabledMcpServers);
    addMcp("codex", "Proyek", projectCodex.mcp_servers);
    addMcp("antigravity", "Proyek", projectAntigravity.mcpServers);
    addSkills("claude", "Proyek", join(project, ".claude", "skills"));
    addSkills("codex", "Proyek", join(project, ".agents", "skills"));
    addSkills("antigravity", "Proyek", join(project, ".agents", "skills"));
    addMcp("opencode", "Proyek", { ...object(opencodeConfig(project).mcp), ...object(opencodeConfig(join(project, ".opencode")).mcp) });
    addSkills("opencode", "Proyek", join(project, ".opencode", "skills"));
  }

  for (const key of ["mcpServers", "skills"] as const) {
    const unique = new Map<string, DetectedExtension>();
    for (const item of result[key]) unique.set(JSON.stringify([item.agent, item.name, item.source]), item);
    result[key] = [...unique.values()].sort((a, b) => a.name.localeCompare(b.name, "id"));
  }
  return result;
}
