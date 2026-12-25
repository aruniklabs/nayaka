import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// Nayaka was first written in Indonesian. Its texts, comments, and names are English now; this test keeps it that way.

/** Common Indonesian words that are not English words or names in the code. */
const WORDS = new RegExp(`\\b(${`yang tidak untuk dengan dari sudah belum supaya karena jadi hanya atau saat kalau juga masih semua sesi gagal buka tutup bisa akan
  oleh dalam setiap tiap baris teks pesan perintah tombol berkas nama pilih pilihan daftar judul kolom lama baru hapus simpan tampilan tampilkan dipakai
  dipilih muncul kosong angka waktu satu dua beberapa bukan seperti sampai sebelum setelah lain hasil jalan jalankan berjalan mulai selesai catatan warna
  lebar tinggi kiri kanan ikon gambar halaman pengguna kamu sebagai langsung tetap perlu harus bagian pasang unduhan biaya batas izin izinkan tolak
  salinan folder kerja kerjakan giliran lampiran pratinjau pengaturan jadwal tugas riwayat pencarian cari tambah ubah kirim batal bahasa tentang suara
  masuk keluar perubahan percakapan jawaban kerangka lembar jendela tema diabaikan penjelajah komentar`.split(/\s+/).filter((w) => w !== "folder").join("|")})\\b`, "gi");

/** Words that stay: agents may still write them, because old conversations have them. */
const KEPT: Record<string, RegExp> = {
  "group.rs": /TUGAS|untuk|tugas|LULUS|PERLU|PERBAIKAN|KEPUTUSAN|PILIHAN|baca saja/,
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (/^(target|node_modules|tests|gen|dist|release|icons|installer)$/.test(name)) return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(ts|css|html|rs|mjs|sh)$/.test(name) ? [path] : [];
  });
}

test("the source has no Indonesian left", () => {
  const all = [...files("src"), ...files("../app-tauri")];
  assert.ok(all.length > 60, `files read: ${all.length}`);
  const left: string[] = [];
  for (const file of all) {
    const kept = Object.entries(KEPT).find(([name]) => file.endsWith(name))?.[1];
    readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      const found = line.match(WORDS);
      if (found && !kept?.test(line)) left.push(`${file}:${i + 1} [${found.slice(0, 4).join(" ")}] ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(left, []);
});
