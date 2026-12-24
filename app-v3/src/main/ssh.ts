/**
 * Agent lewat SSH: agent ACP dijalankan di komputer lain (server, VPS, mesin kampus) dan percakapannya
 * lewat stdin/stdout ssh. Aplikasi tidak memberi akses file atau terminal lokal ke agent, jadi agent bekerja
 * di folder jauh itu sendiri. Autentikasi memakai kunci/ssh-agent milik pengguna (BatchMode: tidak pernah
 * menanyakan kata sandi, dan Nayaka tidak menyimpan kata sandi atau kunci).
 */

export interface SshInput {
  name: string;
  host: string;
  user?: string;
  port?: number | string;
  /** Lokasi file kunci privat di komputer ini (opsional). */
  identity?: string;
  /** Folder kerja di komputer jauh (opsional). */
  remoteDir?: string;
  /** Perintah agent ACP di komputer jauh, mis. "claude-code-acp" atau "codex-acp". */
  remoteCommand: string;
}

const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$|^\[[0-9A-Fa-f:.]+\]$/;
const USER = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/;

/** Mengutip satu kata untuk shell POSIX di komputer jauh. */
export function shQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

function oneLine(v: unknown, label: string, max: number): string {
  const s = String(v ?? "").trim();
  if (s.length > max || /[\r\n\0]/.test(s)) throw new Error(`${label} is invalid.`);
  return s;
}

export function buildSshAgent(input: unknown): { name: string; command: string; args: string[] } {
  if (!input || typeof input !== "object") throw new Error("Invalid SSH data.");
  const i = input as Record<string, unknown>;
  const name = oneLine(i.name, "Name", 40);
  if (!name) throw new Error("Agent name is required.");
  const host = oneLine(i.host, "Server address", 253);
  if (!HOST.test(host)) throw new Error("Invalid server address (e.g. server.example.com or 192.168.1.10).");
  const user = oneLine(i.user, "Username", 64);
  if (user && !USER.test(user)) throw new Error("Invalid username.");
  const portRaw = String(i.port ?? "").trim();
  const port = portRaw ? Number(portRaw) : 0;
  if (portRaw && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error("Port must be a number from 1 to 65535.");
  const identity = oneLine(i.identity, "Key file", 500);
  if (identity.startsWith("-")) throw new Error("Invalid key file.");
  const remoteDir = oneLine(i.remoteDir, "Remote folder", 500);
  const words = oneLine(i.remoteCommand, "Agent command", 500).split(/\s+/).filter(Boolean);
  if (!words.length) throw new Error("Enter the agent command on the remote machine, e.g. claude-code-acp.");

  const args = ["-T", "-o", "BatchMode=yes", "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=4"];
  if (port) args.push("-p", String(port));
  if (identity) args.push("-i", identity, "-o", "IdentitiesOnly=yes");
  // "--" mencegah alamat dibaca sebagai opsi ssh.
  args.push("--", user ? `${user}@${host}` : host);
  const remote = `${remoteDir ? `cd ${shQuote(remoteDir)} && ` : ""}exec ${words.map(shQuote).join(" ")}`;
  args.push(remote);
  return { name, command: "ssh", args };
}
