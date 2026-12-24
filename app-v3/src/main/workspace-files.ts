import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { DirEntry } from "../shared/types";

const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** Path di folder kerja sesi; tidak boleh keluar dari folder itu, juga lewat symlink. */
export function workspacePath(root: string, rel: unknown): string {
  if (typeof rel !== "string" || !rel || isAbsolute(rel)) throw new Error("Invalid path.");
  const base = resolve(root);
  const abs = resolve(base, rel);
  if (abs === base || !inside(base, abs)) throw new Error("File must be inside the working folder.");
  // Untuk file yang belum ada, folder terdekat yang ada yang diperiksa.
  let probe = abs;
  while (probe !== base && !existsSync(probe) && !lstatSync(probe, { throwIfNoEntry: false })) probe = dirname(probe);
  // Symlink yang putus: realpathSync gagal, jadi tulisan tidak bisa mengikutinya keluar folder.
  if (!inside(realpathSync(base), realpathSync(probe))) throw new Error("File must be inside the working folder.");
  return abs;
}

/** Ada folder di `cwds` yang berada di `dir` atau di dalamnya. */
export const usedBy = (dir: string, cwds: string[]): boolean => cwds.some((c) => inside(resolve(dir), resolve(c)));

const MAX_ENTRIES = 2000;

/** Isi satu folder di dalam folder kerja. `rel` kosong berarti folder kerja itu sendiri. */
export function listDir(root: string, rel: unknown): DirEntry[] {
  const dir = rel === "" ? resolve(root) : workspacePath(root, rel);
  const prefix = rel === "" ? "" : `${rel as string}/`;
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.name !== ".git")
    .map((d) => ({
      name: d.name,
      path: prefix + d.name,
      dir: d.isDirectory() || (d.isSymbolicLink() && !!statSync(join(dir, d.name), { throwIfNoEntry: false })?.isDirectory()),
    }))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))
    .slice(0, MAX_ENTRIES);
}
