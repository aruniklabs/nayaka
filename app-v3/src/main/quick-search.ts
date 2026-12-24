/**
 * Pencarian cepat di palet perintah: file proyek dan isi percakapan.
 * Dipisah dari main.ts supaya bisa diuji tanpa Electron.
 */
import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { SavedItem } from "./session-store";

/** Pemisah yang menandai awal "kata" di jalur file, supaya cocok di awal kata dinilai lebih tinggi. */
const BOUNDARY = /[/\\._\- ]/;

/**
 * Nilai kecocokan kueri dengan teks: -1 kalau tidak cocok, makin tinggi makin baik.
 * Tiap kata kueri (dipisah spasi) harus ada sebagai urutan huruf di teks. Huruf berurutan,
 * huruf di awal kata, dan kecocokan di nama file (bukan folder) diberi nilai lebih.
 */
export function fuzzyScore(query: string, text: string): number {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  const hay = text.toLowerCase();
  const base = Math.max(hay.lastIndexOf("/"), hay.lastIndexOf("\\")) + 1;
  let total = 0;
  for (const w of words) {
    // Kecocokan utuh paling bagus, terutama di nama file.
    const whole = hay.indexOf(w, base);
    if (whole >= 0) {
      total += 60 + w.length * 4 + (whole === base ? 20 : 0);
      continue;
    }
    const anywhere = hay.indexOf(w);
    if (anywhere >= 0) {
      total += 30 + w.length * 3 + (anywhere === 0 || BOUNDARY.test(hay[anywhere - 1]) ? 10 : 0);
      continue;
    }
    // Urutan huruf (subsequence).
    let at = 0;
    let streak = 0;
    let score = 0;
    for (const ch of w) {
      const found = hay.indexOf(ch, at);
      if (found < 0) return -1;
      streak = found === at && score > 0 ? streak + 1 : 0;
      score += 1 + streak * 2 + (found === 0 || BOUNDARY.test(hay[found - 1]) ? 4 : 0) + (found >= base ? 1 : 0);
      at = found + 1;
    }
    total += score;
  }
  // Jalur yang lebih pendek sedikit diutamakan.
  return total - Math.min(hay.length, 200) / 50;
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "out", ".next", ".nuxt", "target", "__pycache__", ".venv", "venv", ".cache", "coverage", ".idea", ".vscode"]);

function git(dir: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd: dir, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 15_000 }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

async function walk(root: string, limit: number): Promise<string[]> {
  const out: string[] = [];
  const queue: { dir: string; rel: string; depth: number }[] = [{ dir: root, rel: "", depth: 0 }];
  while (queue.length && out.length < limit) {
    const { dir, rel, depth } = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (out.length >= limit) break;
      const next = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth < 8 && !SKIP_DIRS.has(e.name)) queue.push({ dir: join(dir, e.name), rel: next, depth: depth + 1 });
      } else if (e.isFile()) {
        out.push(next);
      }
    }
  }
  return out;
}

const cache = new Map<string, { at: number; files: string[] }>();
const CACHE_MS = 20_000;

/** Daftar file proyek (jalur dengan garis miring). Repo Git: yang dilacak dan yang belum, tanpa yang diabaikan. */
export async function listProjectFiles(dir: string, limit = 30_000): Promise<string[]> {
  const hit = cache.get(dir);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.files;
  let files: string[] | null = null;
  const tracked = await git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (tracked !== null) files = tracked.split("\0").filter(Boolean).slice(0, limit);
  if (!files) files = await walk(dir, limit);
  cache.set(dir, { at: Date.now(), files });
  if (cache.size > 20) cache.delete(cache.keys().next().value as string);
  return files;
}

export interface FileHit {
  path: string;
  score: number;
}

/** Peringkat file untuk kueri dari daftar jalur. */
export function rankFiles(files: string[], query: string, limit = 20): FileHit[] {
  const q = query.trim();
  if (!q) return [];
  const hits: FileHit[] = [];
  for (const path of files) {
    const score = fuzzyScore(q, path);
    if (score >= 0) hits.push({ path, score });
  }
  hits.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return hits.slice(0, limit);
}

async function recentFiles(dir: string, files: string[], limit: number): Promise<FileHit[]> {
  const ranked: { path: string; at: number }[] = [];
  for (let i = 0; i < files.length; i += 64) {
    const chunk = files.slice(i, i + 64);
    const stats = await Promise.all(chunk.map((path) => stat(join(dir, path)).catch(() => null)));
    for (let j = 0; j < chunk.length; j++) {
      if (stats[j]?.isFile()) ranked.push({ path: chunk[j], at: stats[j]!.mtimeMs });
    }
  }
  ranked.sort((a, b) => b.at - a.at || a.path.localeCompare(b.path));
  return ranked.slice(0, limit).map(({ path }) => ({ path, score: 0 }));
}

export async function searchFiles(dir: string, query: string, limit = 20): Promise<FileHit[]> {
  const files = await listProjectFiles(dir);
  if (!query.trim()) return recentFiles(dir, files, limit);
  return rankFiles(files, query, limit);
}

export interface TextHit {
  key: string;
  title: string;
  role: "user" | "agent";
  /** Potongan teks di sekitar kecocokan. */
  snippet: string;
}

export interface SearchableSession {
  key: string;
  title: string;
  transcript: SavedItem[];
}

function snippetAround(text: string, q: string): string {
  const flat = text.replace(/\s+/g, " ");
  const pos = Math.max(0, flat.toLowerCase().indexOf(q));
  const from = Math.max(0, pos - 40);
  const to = Math.min(flat.length, pos + q.length + 70);
  return `${from > 0 ? "…" : ""}${flat.slice(from, to).trim()}${to < flat.length ? "…" : ""}`;
}

/** Mencari frasa di pesan pengguna dan jawaban agent; satu hasil per sesi (yang terbaru), sesi terbaru dulu. */
export function searchTranscripts(sessions: SearchableSession[], query: string, limit = 8): TextHit[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const hits: TextHit[] = [];
  for (const s of sessions) {
    for (let i = s.transcript.length - 1; i >= 0; i--) {
      const e = s.transcript[i].event;
      if (e.kind !== "message" || e.role === "thought") continue;
      const at = e.text.toLowerCase().indexOf(q);
      if (at < 0) continue;
      hits.push({ key: s.key, title: s.title, role: e.role, snippet: snippetAround(e.text, q) });
      break;
    }
    if (hits.length >= limit) break;
  }
  return hits;
}
