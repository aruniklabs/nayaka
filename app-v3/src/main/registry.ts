import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { BuiltinAgentId as AgentId, AgentToggles, ImportItem, McpInput, McpServerView, PluginView, RegistryView, SkillView } from "../shared/types";
import type { ScanResult } from "./importer";

// Registry MCP & Skill: satu daftar yang dikelola aplikasi, lalu disalurkan ke tiap agent
// dalam format aslinya. Server MCP dikirim lewat ACP saat sesi dibuat; skill disalin ke
// folder skill pribadi tiap agent.

export const AGENT_IDS: AgentId[] = ["claude", "codex", "antigravity", "opencode"];

/** Enkripsi untuk nilai rahasia (env dan header). Di Electron memakai safeStorage. */
export interface SecretBox {
  available(): boolean;
  encrypt(plain: string): string;
  decrypt(cipher: string): string;
}

type Secret = { enc: string } | { plain: string };

interface StoredMcp {
  id: string;
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, Secret>;
  url?: string;
  headers?: Record<string, Secret>;
  agents: AgentToggles;
}

interface StoredSkill {
  name: string;
  description: string;
  agents: AgentToggles;
}

interface StoredPlugin {
  name: string;
  description: string;
  format: PluginView["format"];
  source: string;
  skills: string[];
  /** Id server MCP milik plugin ini. */
  mcp: string[];
}

interface StoredRegistry {
  version: 1;
  mcpServers: StoredMcp[];
  skills: StoredSkill[];
  plugins?: StoredPlugin[];
}

/** Server MCP siap pakai untuk satu agent (rahasia sudah dibuka). */
export interface ResolvedMcp {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args: string[];
  env: Record<string, string>;
  url?: string;
  headers: Record<string, string>;
}

/** File penanda di dalam salinan skill: hanya folder bertanda ini yang boleh diubah atau dihapus aplikasi. */
export const MANAGED_MARKER = ".aruniklabs-managed";

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function allAgents(value: boolean): AgentToggles {
  return { claude: value, codex: value, antigravity: value, opencode: value };
}

/** Membaca name dan description dari frontmatter SKILL.md. */
export function readSkillMeta(skillMd: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd);
  if (!m) return {};
  const out: { name?: string; description?: string } = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(name|description)\s*:\s*(.*)$/.exec(line);
    if (kv) out[kv[1] as "name" | "description"] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

export interface RegistryOptions {
  /** Folder data aplikasi (tempat registry.json dan salinan skill). */
  dataDir: string;
  secrets: SecretBox;
  /** Folder rumah user; bisa diganti untuk tes. */
  home?: string;
  env?: NodeJS.ProcessEnv;
}

export class Registry {
  private readonly file: string;
  private readonly skillStore: string;
  private data: StoredRegistry;

  constructor(private readonly opts: RegistryOptions) {
    mkdirSync(opts.dataDir, { recursive: true });
    this.file = join(opts.dataDir, "registry.json");
    this.skillStore = join(opts.dataDir, "skills");
    this.data = existsSync(this.file)
      ? (JSON.parse(readFileSync(this.file, "utf8")) as StoredRegistry)
      : { version: 1, mcpServers: [], skills: [] };
    this.migrateFromGemini();
  }

  /**
   * Gemini CLI diganti Antigravity. Pilihan "gemini" yang tersimpan dipindah ke "antigravity",
   * salinan skill yang dipasang Nayaka di ~/.gemini/skills dilepas (hanya yang bertanda),
   * lalu skill dipasang ulang ke folder skill Antigravity.
   */
  private migrateFromGemini(): void {
    type Legacy = { agents: AgentToggles & { gemini?: boolean } };
    const items: Legacy[] = [...this.data.mcpServers, ...this.data.skills];
    if (!items.some((x) => "gemini" in x.agents)) return;
    for (const x of items) {
      if (!("gemini" in x.agents)) continue;
      if (typeof x.agents.antigravity !== "boolean") x.agents.antigravity = x.agents.gemini === true;
      delete x.agents.gemini;
    }
    const legacySkills = join(this.opts.home ?? homedir(), ".gemini", "skills");
    for (const s of this.data.skills) {
      const old = join(legacySkills, s.name);
      if (existsSync(join(old, MANAGED_MARKER))) rmSync(old, { recursive: true, force: true });
      if (existsSync(join(this.skillStore, s.name))) this.syncSkill(s);
    }
    this.save();
  }

  agentConfigDir(agent: AgentId): string {
    const home = this.opts.home ?? homedir();
    const env = this.opts.env ?? process.env;
    if (agent === "claude") return env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    if (agent === "codex") return env.CODEX_HOME || join(home, ".codex");
    // OpenCode: ~/.config/opencode (skill pribadi di ~/.config/opencode/skills)
    if (agent === "opencode") return join(home, ".config", "opencode");
    // Antigravity: pengaturan dan skill pribadinya ada di ~/.gemini/antigravity-cli
    return join(home, ".gemini", "antigravity-cli");
  }

  skillDir(agent: AgentId): string {
    return join(this.agentConfigDir(agent), "skills");
  }

  private save(data = this.data): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, this.file);
  }

  private tryEncrypt(value: string): string | undefined {
    try {
      if (this.opts.secrets.available()) return this.opts.secrets.encrypt(value);
    } catch {
      // Provider errors can contain the input value.
    }
    return undefined;
  }

  private seal(value: string): Secret {
    const enc = this.tryEncrypt(value);
    if (enc) return { enc };
    throw new Error("Cannot encrypt MCP secrets. Unlock your system keyring and try again.");
  }

  private open(s: Secret): string {
    return "enc" in s ? this.opts.secrets.decrypt(s.enc) : s.plain;
  }

  view(): RegistryView {
    const plugins = this.data.plugins ?? [];
    return {
      // The startup availability check can succeed even when the keyring is locked.
      secretsEncrypted: Boolean(this.tryEncrypt("nayaka-keyring-check")),
      plugins: plugins.map((p) => ({
        name: p.name,
        description: p.description,
        format: p.format,
        source: p.source,
        skills: p.skills.filter((n) => this.data.skills.some((x) => x.name === n)),
        mcpServers: p.mcp.map((id) => this.data.mcpServers.find((m) => m.id === id)?.name).filter((n): n is string => !!n),
      })),
      mcpServers: this.data.mcpServers.map((m) => ({
        id: m.id,
        name: m.name,
        transport: m.transport,
        command: m.command,
        args: m.args,
        envKeys: Object.keys(m.env ?? {}),
        url: m.url,
        headerKeys: Object.keys(m.headers ?? {}),
        agents: { ...allAgents(false), ...m.agents },
      })),
      skills: this.data.skills.map((s) => ({
        name: s.name,
        description: s.description,
        agents: { ...allAgents(false), ...s.agents },
        blockedFor: AGENT_IDS.filter((a) => this.foreignSkillAt(a, s.name)),
        installedFor: AGENT_IDS.filter((a) => {
          const dir = join(this.skillDir(a), s.name);
          return existsSync(join(dir, MANAGED_MARKER)) && existsSync(join(dir, "SKILL.md"));
        }),
      })),
    };
  }

  // ---------- MCP ----------

  addMcp(input: McpInput): McpServerView {
    const [entry] = this.addServers([input]);
    return this.view().mcpServers.find((m) => m.id === entry.id)!;
  }

  private addServers(inputs: McpInput[]): StoredMcp[] {
    const names = new Set(this.data.mcpServers.map(m => m.name.toLowerCase()));
    const entries = inputs.map(input => {
      const name = input.name.trim();
      if (!name) throw new Error("MCP server name is required.");
      if (names.has(name.toLowerCase())) throw new Error(`An MCP server named "${name}" already exists.`);
      names.add(name.toLowerCase());
      return this.prepareServer(input, name);
    });
    const next = { ...this.data, mcpServers: [...this.data.mcpServers, ...entries] };
    this.save(next);
    this.data = next;
    return entries;
  }

  private prepareServer(input: McpInput, name: string): StoredMcp {
    const entry: StoredMcp = { id: randomUUID(), name, transport: input.transport, agents: { ...allAgents(true), ...input.agents } };
    if (input.transport === "stdio") {
      const command = input.command?.trim();
      if (!command) throw new Error("A command to run the MCP server is required.");
      entry.command = command;
      entry.args = (input.args ?? []).filter((a) => a !== "");
      entry.env = Object.fromEntries(Object.entries(input.env ?? {}).map(([k, v]) => [k, this.seal(v)]));
    } else {
      let url: URL;
      try {
        url = new URL(input.url?.trim() ?? "");
      } catch {
        throw new Error("Invalid MCP server URL.");
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("MCP server URL must be http or https.");
      entry.url = url.toString();
      entry.headers = Object.fromEntries(Object.entries(input.headers ?? {}).map(([k, v]) => [k, this.seal(v)]));
    }
    return entry;
  }

  /**
   * Mengimpor konfigurasi MCP dalam format JSON yang umum dipakai dokumentasi server MCP:
   * {"mcpServers": {"nama": {"command": "...", "args": [...], "env": {...}}}} atau
   * {"nama": {"url": "...", "headers": {...}}}. Mengembalikan nama server yang ditambahkan.
   */
  importJson(text: string, agents?: Partial<AgentToggles>): string[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("The pasted text isn't valid JSON.");
    }
    const root = (parsed && typeof parsed === "object" && "mcpServers" in parsed ? (parsed as { mcpServers: unknown }).mcpServers : parsed) as
      | Record<string, unknown>
      | null;
    if (!root || typeof root !== "object" || Array.isArray(root)) throw new Error('The JSON must contain an "mcpServers" object.');

    const inputs: McpInput[] = [];
    for (const [name, raw] of Object.entries(root)) {
      if (!raw || typeof raw !== "object") throw new Error(`Server "${name}" content is invalid.`);
      const c = raw as Record<string, unknown>;
      const strMap = (v: unknown, what: string): Record<string, string> => {
        if (v === undefined) return {};
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`"${what}" on server "${name}" must be an object.`);
        return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, String(val)]));
      };
      if (typeof c.command === "string") {
        if (c.args !== undefined && !Array.isArray(c.args)) throw new Error(`"args" on server "${name}" must be a list.`);
        inputs.push({ name, transport: "stdio", command: c.command, args: ((c.args as unknown[]) ?? []).map(String), env: strMap(c.env, "env"), agents });
      } else if (typeof c.url === "string") {
        const t = String(c.type ?? c.transport ?? "http").toLowerCase();
        const transport = t === "sse" ? "sse" : "http";
        inputs.push({ name, transport, url: c.url, headers: strMap(c.headers, "headers"), agents });
      } else {
        throw new Error(`Server "${name}" must have a "command" or "url".`);
      }
    }
    if (!inputs.length) throw new Error("No MCP servers in that JSON.");
    return this.addServers(inputs).map(entry => entry.name);
  }

  setMcpAgents(id: string, agents: Partial<AgentToggles>): void {
    const m = this.data.mcpServers.find((x) => x.id === id);
    if (!m) throw new Error("MCP server not found.");
    m.agents = { ...m.agents, ...pickToggles(agents) };
    this.save();
  }

  removeMcp(id: string): void {
    this.data.mcpServers = this.data.mcpServers.filter((m) => m.id !== id);
    this.save();
  }

  /**
   * Server MCP yang aktif untuk satu agent, dengan rahasia yang sudah dibuka. Hanya untuk proses utama.
   * Rujukan ${NAMA} (dan ${NAMA:-bawaan}) diisi dari variabel lingkungan, seperti di .mcp.json Claude Code.
   */
  mcpFor(agent: AgentId): ResolvedMcp[] {
    const env = this.opts.env ?? process.env;
    const x = (v: string) => expandVars(v, env);
    const xMap = (r: Record<string, string>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, x(v)]));
    return this.data.mcpServers
      .filter((m) => m.agents[agent])
      .map((m) => ({
        name: m.name,
        transport: m.transport,
        command: m.command === undefined ? undefined : x(m.command),
        args: (m.args ?? []).map(x),
        env: xMap(Object.fromEntries(Object.entries(m.env ?? {}).map(([k, v]) => [k, this.open(v)]))),
        url: m.url === undefined ? undefined : x(m.url),
        headers: xMap(Object.fromEntries(Object.entries(m.headers ?? {}).map(([k, v]) => [k, this.open(v)]))),
      }));
  }

  // ---------- Impor plugin & skill ----------

  /** Menandai skill dan server MCP hasil pindai yang sudah ada, untuk pratinjau impor. */
  previewItems(scan: ScanResult): { plugins: { exists: boolean; skills: ImportItem[]; mcp: ImportItem[] }[]; skills: ImportItem[] } {
    const env = this.opts.env ?? process.env;
    const skillItem = (s: { name: string; description: string }): ImportItem => ({
      key: s.name,
      name: s.name,
      description: s.description,
      exists: this.data.skills.some((x) => x.name === s.name),
    });
    return {
      skills: scan.skills.map(skillItem),
      plugins: scan.plugins.map((p) => ({
        exists: (this.data.plugins ?? []).some((x) => x.name.toLowerCase() === p.name.toLowerCase()),
        skills: p.skills.map(skillItem),
        mcp: p.mcp.map((m) => ({
          key: `${p.name}::${m.name}`,
          name: m.name,
          transport: m.input.transport,
          exists: this.data.mcpServers.some((x) => x.name.toLowerCase() === m.name.toLowerCase()),
          missingEnv: m.envVars.filter((v) => !env[v]),
        })),
      })),
    };
  }

  /**
   * Memasang hasil pindai untuk semua agent. pick berisi kunci item yang dipilih (lihat previewItems);
   * tanpa pick, semua yang belum ada ikut dipasang. Isi plugin disalin ke folder data aplikasi supaya
   * server MCP yang menunjuk ke file di dalam plugin (${CLAUDE_PLUGIN_ROOT}) tetap jalan.
   */
  importScan(scan: ScanResult, source: string, pick?: Set<string>): { addedSkills: string[]; addedMcp: string[]; skipped: string[] } {
    const chosen = (key: string) => !pick || pick.has(key);
    const addedSkills: string[] = [];
    const addedMcp: string[] = [];
    const skipped: string[] = [];
    const takeSkill = (dir: string, name: string) => {
      if (!chosen(name)) return false;
      if (this.data.skills.some((x) => x.name === name)) {
        skipped.push(`Skill "${name}" already exists, so it was skipped.`);
        return false;
      }
      try {
        this.addSkill(dir, allAgents(true));
        addedSkills.push(name);
        return true;
      } catch (err) {
        skipped.push(`Skill "${name}": ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    };

    for (const s of scan.skills) takeSkill(s.dir, s.name);

    for (const p of scan.plugins) {
      const plugins = (this.data.plugins ??= []);
      if (plugins.some((x) => x.name.toLowerCase() === p.name.toLowerCase())) {
        skipped.push(`Plugin "${p.name}" was already imported. Remove it first to reinstall.`);
        continue;
      }
      const rec: StoredPlugin = { name: p.name, description: p.description, format: p.format, source, skills: [], mcp: [] };
      for (const s of p.skills) if (takeSkill(s.dir, s.name)) rec.skills.push(s.name);

      const mcp = p.mcp.filter((m) => chosen(`${p.name}::${m.name}`));
      if (mcp.length) {
        const dest = join(this.opts.dataDir, "plugins", safeDirName(p.name));
        rmSync(dest, { recursive: true, force: true });
        mkdirSync(dirname(dest), { recursive: true });
        cpSync(p.root, dest, { recursive: true, filter: (src) => !/[\\/](\.git|node_modules)([\\/]|$)/.test(src) });
        const fill = (v: string) => v.split("${CLAUDE_PLUGIN_ROOT}").join(dest);
        for (const m of mcp) {
          if (this.data.mcpServers.some((x) => x.name.toLowerCase() === m.name.toLowerCase())) {
            skipped.push(`MCP server "${m.name}" already exists, so it was skipped.`);
            continue;
          }
          const i = m.input;
          const view = this.addMcp({
            ...i,
            command: i.command === undefined ? undefined : fill(i.command),
            args: i.args?.map(fill),
            env: i.env && Object.fromEntries(Object.entries(i.env).map(([k, v]) => [k, fill(v)])),
            url: i.url === undefined ? undefined : fill(i.url),
            agents: allAgents(true),
          });
          rec.mcp.push(view.id);
          addedMcp.push(m.name);
        }
      }
      if (rec.skills.length || rec.mcp.length) {
        plugins.push(rec);
        this.save();
      }
    }
    return { addedSkills, addedMcp, skipped };
  }

  /** Menghapus plugin beserta skill dan server MCP yang dipasang bersamanya. */
  removePlugin(name: string): void {
    const p = (this.data.plugins ?? []).find((x) => x.name === name);
    if (!p) return;
    for (const s of p.skills) this.removeSkill(s);
    for (const id of p.mcp) this.removeMcp(id);
    rmSync(join(this.opts.dataDir, "plugins", safeDirName(p.name)), { recursive: true, force: true });
    this.data.plugins = (this.data.plugins ?? []).filter((x) => x !== p);
    this.save();
  }

  // ---------- Skill ----------

  /** Menyalin folder skill (berisi SKILL.md) ke penyimpanan aplikasi, lalu memasangnya ke agent yang dipilih. */
  addSkill(sourceDir: string, agents?: Partial<AgentToggles>): SkillView {
    const md = join(sourceDir, "SKILL.md");
    if (!existsSync(md)) throw new Error("This folder has no SKILL.md file.");
    const meta = readSkillMeta(readFileSync(md, "utf8"));
    const name = (meta.name ?? basename(sourceDir)).trim().toLowerCase().replace(/\s+/g, "-");
    if (!NAME_RE.test(name)) throw new Error(`Skill name "${name}" is invalid. Use lowercase letters, digits, and hyphens.`);
    if (this.data.skills.some((s) => s.name === name)) throw new Error(`Skill "${name}" already exists. Remove it first to replace it.`);

    const dest = join(this.skillStore, name);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(this.skillStore, { recursive: true });
    cpSync(sourceDir, dest, { recursive: true, filter: (src) => !/[\\/](\.git|node_modules)([\\/]|$)/.test(src) });

    const skill: StoredSkill = { name, description: meta.description ?? "", agents: { ...allAgents(true), ...pickToggles(agents ?? {}) } };
    this.data.skills.push(skill);
    this.save();
    this.syncSkill(skill);
    return this.view().skills.find((s) => s.name === name)!;
  }

  setSkillAgents(name: string, agents: Partial<AgentToggles>): void {
    const s = this.data.skills.find((x) => x.name === name);
    if (!s) throw new Error("Skill not found.");
    s.agents = { ...s.agents, ...pickToggles(agents) };
    this.save();
    this.syncSkill(s);
  }

  removeSkill(name: string): void {
    const s = this.data.skills.find((x) => x.name === name);
    if (!s) return;
    for (const a of AGENT_IDS) this.uninstallSkill(a, name);
    rmSync(join(this.skillStore, name), { recursive: true, force: true });
    this.data.skills = this.data.skills.filter((x) => x.name !== name);
    this.save();
  }

  /** Memasang atau melepas salinan skill di folder skill tiap agent sesuai toggles. */
  private syncSkill(s: StoredSkill): void {
    for (const a of AGENT_IDS) {
      if (s.agents[a]) this.installSkill(a, s.name);
      else this.uninstallSkill(a, s.name);
    }
  }

  private foreignSkillAt(agent: AgentId, name: string): boolean {
    const target = join(this.skillDir(agent), name);
    return existsSync(target) && !existsSync(join(target, MANAGED_MARKER));
  }

  private installSkill(agent: AgentId, name: string): void {
    // Skill milik user sendiri dengan nama sama tidak pernah ditimpa.
    if (this.foreignSkillAt(agent, name)) return;
    const target = join(this.skillDir(agent), name);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(this.skillDir(agent), { recursive: true });
    cpSync(join(this.skillStore, name), target, { recursive: true });
    writeFileSync(join(target, MANAGED_MARKER), "Installed by Nayaka. This folder is removed/replaced automatically when the skill is removed.\n");
  }

  private uninstallSkill(agent: AgentId, name: string): void {
    const target = join(this.skillDir(agent), name);
    if (existsSync(join(target, MANAGED_MARKER))) rmSync(target, { recursive: true, force: true });
  }
}

/** Mengisi ${NAMA} dan ${NAMA:-bawaan} dari variabel lingkungan. Yang tidak di-set menjadi kosong (atau bawaannya). */
export function expandVars(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, def?: string) => env[name] ?? def ?? "");
}

function safeDirName(name: string): string {
  const dir = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  // "." dan ".." menunjuk folder data, yang lalu ikut terhapus.
  return /^\.*$/.test(dir) ? "plugin" : dir;
}

function pickToggles(agents: Partial<AgentToggles>): Partial<AgentToggles> {
  const out: Partial<AgentToggles> = {};
  for (const a of AGENT_IDS) if (typeof agents[a] === "boolean") out[a] = agents[a];
  return out;
}

/** Folder skill yang valid (berisi SKILL.md)? Dipakai sebelum menambah. */
export function isSkillFolder(dir: string): boolean {
  return existsSync(dir) && statSync(dir).isDirectory() && existsSync(join(dir, "SKILL.md"));
}

/** Daftar isi folder (untuk diagnosis di tes). */
export function listDir(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}
