import * as git from "./git";
import type { CheckpointFileView } from "../shared/types";
import type { CheckpointState } from "./session-store";

export type CheckpointRecord = CheckpointState["list"][number];

const MAX_CHECKPOINTS = 200;

function ref(key: string, name: string): string {
  return `refs/aruniklabs/cp/${key}/${name}`;
}

/**
 * Checkpoint per pesan untuk satu sesi: keadaan folder kerja disimpan sebelum tiap pesan (sebagai commit tersembunyi di
 * ref refs/aruniklabs/cp/<sesi>/...), lalu file yang berubah dicatat setelah pesan selesai. Folder bisa dikembalikan
 * ke sebelum pesan mana pun, dan pengembalian itu bisa diurungkan.
 */
export class Checkpoints {
  constructor(
    private readonly key: string,
    readonly state: CheckpointState = { next: 1, list: [], undos: [] },
  ) {}

  /** Sebelum pesan dikirim. dirs: folder kerja yang memakai Git (dengan anggota grup pemiliknya, kalau ada). */
  async begin(dirs: { dir: string; member?: string }[]): Promise<CheckpointRecord | null> {
    if (!dirs.length) return null;
    const id = this.state.next++;
    const rec: CheckpointRecord = { id, dirs: [] };
    for (const d of dirs) {
      const before = await git.checkpoint(d.dir, ref(this.key, `${id}-${d.member ?? "main"}`), `Nayaka: sebelum pesan ${id}`);
      rec.dirs.push({ ...d, before, files: [] });
    }
    return rec;
  }

  /** Setelah pesan selesai: mencatat file yang berubah. Mengembalikan daftar untuk ditampilkan. */
  async finish(rec: CheckpointRecord): Promise<CheckpointFileView[]> {
    for (const d of rec.dirs) d.files = await git.checkpointDiff(d.dir, d.before, await git.snapshotTree(d.dir));
    this.state.list.push(rec);
    if (this.state.list.length > MAX_CHECKPOINTS) this.state.list.splice(0, this.state.list.length - MAX_CHECKPOINTS);
    return rec.dirs.flatMap((d) => d.files.map((f) => ({ ...f, ...(d.member ? { member: d.member } : {}) })));
  }

  /**
   * Mengembalikan semua file yang diubah sejak pesan `id` (pesan itu dan sesudahnya) ke keadaan sebelum pesan itu.
   * File lain, termasuk yang diubah pengguna sendiri, tidak disentuh. Keadaan sekarang dicadangkan dulu untuk diurungkan.
   */
  async restore(id: number): Promise<{ undoId: number; files: number }> {
    const target = this.state.list.find((c) => c.id === id);
    if (!target) throw new Error("Checkpoint ini tidak ditemukan.");
    const later = this.state.list.filter((c) => c.id >= id);
    const undo: CheckpointState["undos"][number] = { id: this.state.next++, dirs: [] };
    let files = 0;
    for (const d of target.dirs) {
      const paths = [...new Set(later.flatMap((c) => c.dirs.filter((x) => x.dir === d.dir).flatMap((x) => x.files.map((f) => f.path))))];
      if (!paths.length) continue;
      const backup = await git.checkpoint(d.dir, ref(this.key, `undo-${undo.id}-${d.member ?? "main"}`), `Nayaka: sebelum dikembalikan ke pesan ${id}`);
      await git.restoreCheckpoint(d.dir, d.before, paths);
      undo.dirs.push({ dir: d.dir, backup, paths });
      files += paths.length;
    }
    if (!files) throw new Error("Tidak ada file yang perlu dikembalikan.");
    this.state.undos.push(undo);
    return { undoId: undo.id, files };
  }

  async undo(undoId: number): Promise<void> {
    const undo = this.state.undos.find((u) => u.id === undoId);
    if (!undo) throw new Error("Pengembalian ini tidak bisa diurungkan lagi.");
    for (const d of undo.dirs) await git.restoreCheckpoint(d.dir, d.backup, d.paths);
    this.state.undos = this.state.undos.filter((u) => u !== undo);
  }
}
