import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, renameSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Beberapa akun untuk satu agent. Tiap akun punya folder konfigurasi sendiri, dipakai lewat variabel lingkungan
 * resmi agent itu: CLAUDE_CONFIG_DIR (Claude Code) dan CODEX_HOME (Codex). Akun "Bawaan" = folder biasa di komputer.
 *
 * PRD P14 option 2. Installed agy 1.5.32 contains AGY_CLI_FORCE_FILE_TOKEN_STORAGE.
 * Reproduce its path without secrets: create an empty file $tmp/.gemini, then run
 * env -i HOME="$tmp" PATH=/usr/bin AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 /path/to/agy login --status
 * The CLI reports stat $tmp/.gemini/antigravity-cli/antigravity-oauth-token-unified-session.
 * Keep each credential in its original HOME. Only the profile selection file moves
 * atomically, so existing sessions keep their original HOME and login.
 */
export type AccountAgent = "claude" | "codex" | "antigravity";
export const ACCOUNT_AGENTS: AccountAgent[] = ["claude", "codex", "antigravity"];
const ENV_VAR = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };

export interface Account {
  id: string;
  name: string;
  /** File presence only. Authentication validity belongs to agy. */
  credentialFilePresent?: boolean;
}

interface State {
  accounts: Record<AccountAgent, Account[]>;
  active: Partial<Record<AccountAgent, string>>;
}

export const isAccountAgent = (a: unknown): a is AccountAgent => a === "claude" || a === "codex" || a === "antigravity";

export class AccountStore {
  private state: State = { accounts: { claude: [], codex: [], antigravity: [] }, active: {} };

  constructor(private readonly file: string, private readonly root: string) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
      for (const a of ACCOUNT_AGENTS) {
        const list = raw.accounts?.[a];
        if (Array.isArray(list)) this.state.accounts[a] = list.filter((x) => x && typeof x.id === "string" && typeof x.name === "string" && /^[0-9a-f-]{36}$/.test(x.id)).map(({ id, name }) => ({ id, name }));
        const act = raw.active?.[a];
        if (typeof act === "string" && this.state.accounts[a].some((x) => x.id === act)) this.state.active[a] = act;
      }
    } catch {
      // belum ada
    }
  }

  list(agent: AccountAgent): Account[] {
    return this.state.accounts[agent].map(({ id, name }) => agent === "antigravity"
      ? { id, name, credentialFilePresent: this.hasAntigravityFile(id) }
      : { id, name });
  }

  hasAntigravityFile(id: string | null = this.active("antigravity")): boolean {
    const home = id === null ? homedir() : this.dir("antigravity", id);
    const file = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified-session");
    return lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
  }

  active(agent: AccountAgent): string | null {
    return this.state.active[agent] ?? null;
  }

  dir(agent: AccountAgent, id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid account.");
    return join(this.root, agent, id);
  }

  add(agent: AccountAgent, name: string): Account {
    const n = name.trim().slice(0, 40);
    if (!n) throw new Error("Enter an account name.");
    if (this.state.accounts[agent].some((a) => a.name.toLowerCase() === n.toLowerCase())) throw new Error("That account name is already in use.");
    if (this.state.accounts[agent].length >= 8) throw new Error("At most 8 accounts per agent.");
    const acc = { id: randomUUID(), name: n };
    mkdirSync(this.dir(agent, acc.id), { recursive: true, mode: 0o700 });
    this.state.accounts[agent].push(acc);
    this.write();
    return { ...acc };
  }

  /** Menghapus akun beserta foldernya (termasuk data login akun itu). */
  remove(agent: AccountAgent, id: string): void {
    const before = this.state.accounts[agent].length;
    this.state.accounts[agent] = this.state.accounts[agent].filter((a) => a.id !== id);
    if (this.state.accounts[agent].length === before) return;
    if (this.state.active[agent] === id) delete this.state.active[agent];
    rmSync(this.dir(agent, id), { recursive: true, force: true });
    this.write();
  }

  /** null = akun bawaan. */
  setActive(agent: AccountAgent, id: string | null): void {
    const active = { ...this.state.active };
    if (id === null) delete active[agent];
    else if (this.state.accounts[agent].some((a) => a.id === id)) active[agent] = id;
    else throw new Error("Account not found.");
    this.write({ ...this.state, active });
    this.state.active = active;
  }

  /** Variabel lingkungan untuk akun (aktif, atau `id`). Kosong untuk akun bawaan. */
  envFor(agent: string, id?: string | null): Record<string, string> {
    if (!isAccountAgent(agent)) return {};
    const acc = id === undefined ? this.active(agent) : id;
    if (acc === null) return {};
    if (agent === "antigravity") {
      if (!this.state.accounts[agent].some((a) => a.id === acc)) throw new Error("Account not found.");
      const env: Record<string, string> = { HOME: this.dir(agent, acc), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" };
      // The profile HOME has no git identity: keep the user's own global git config for commits made by agy.
      const git = join(homedir(), ".gitconfig");
      if (existsSync(git)) env.GIT_CONFIG_GLOBAL = git;
      return env;
    }
    return { [ENV_VAR[agent]]: this.dir(agent, acc) };
  }

  private write(state = this.state): void {
    if (!existsSync(dirname(this.file))) mkdirSync(dirname(this.file), { recursive: true });
    const temporary = this.file + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temporary, JSON.stringify(state, null, 2), { flag: "wx", mode: 0o600 });
      renameSync(temporary, this.file);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
