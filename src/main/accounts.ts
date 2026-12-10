import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Beberapa akun untuk satu agent. Tiap akun punya folder konfigurasi sendiri, dipakai lewat variabel lingkungan
 * resmi agent itu: CLAUDE_CONFIG_DIR (Claude Code) dan CODEX_HOME (Codex). Akun "Bawaan" = folder biasa di komputer.
 */

export type AccountAgent = "claude" | "codex";
export const ACCOUNT_AGENTS: AccountAgent[] = ["claude", "codex"];
const ENV_VAR: Record<AccountAgent, string> = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };

export interface Account {
  id: string;
  name: string;
}

interface State {
  accounts: Record<AccountAgent, Account[]>;
  active: Partial<Record<AccountAgent, string>>;
}

export const isAccountAgent = (a: unknown): a is AccountAgent => a === "claude" || a === "codex";

export class AccountStore {
  private state: State = { accounts: { claude: [], codex: [] }, active: {} };

  constructor(private readonly file: string, private readonly root: string) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
      for (const a of ACCOUNT_AGENTS) {
        const list = raw.accounts?.[a];
        if (Array.isArray(list)) this.state.accounts[a] = list.filter((x) => x && typeof x.id === "string" && typeof x.name === "string");
        const act = raw.active?.[a];
        if (typeof act === "string" && this.state.accounts[a].some((x) => x.id === act)) this.state.active[a] = act;
      }
    } catch {
      // belum ada
    }
  }

  list(agent: AccountAgent): Account[] {
    return this.state.accounts[agent].map((a) => ({ ...a }));
  }

  active(agent: AccountAgent): string | null {
    return this.state.active[agent] ?? null;
  }

  dir(agent: AccountAgent, id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Akun tidak valid.");
    return join(this.root, agent, id);
  }

  add(agent: AccountAgent, name: string): Account {
    const n = name.trim().slice(0, 40);
    if (!n) throw new Error("Isi nama akun.");
    if (this.state.accounts[agent].some((a) => a.name.toLowerCase() === n.toLowerCase())) throw new Error("Nama akun sudah dipakai.");
    if (this.state.accounts[agent].length >= 8) throw new Error("Paling banyak 8 akun per agent.");
    const acc = { id: randomUUID(), name: n };
    mkdirSync(this.dir(agent, acc.id), { recursive: true });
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
    if (id === null) delete this.state.active[agent];
    else if (this.state.accounts[agent].some((a) => a.id === id)) this.state.active[agent] = id;
    else throw new Error("Akun tidak ditemukan.");
    this.write();
  }

  /** Variabel lingkungan untuk akun (aktif, atau `id`). Kosong untuk akun bawaan. */
  envFor(agent: string, id?: string | null): Record<string, string> {
    if (!isAccountAgent(agent)) return {};
    const acc = id === undefined ? this.active(agent) : id;
    return acc ? { [ENV_VAR[agent]]: this.dir(agent, acc) } : {};
  }

  private write(): void {
    if (!existsSync(dirname(this.file))) mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.state, null, 2));
  }
}
