import type { UiEvent } from "../shared/types";

/**
 * Peringatan untuk layar setelah percobaan menyimpan sesi: hanya pada kegagalan pertama, sampai penyimpanan
 * berhasil lagi. Tidak masuk catatan percakapan (catatan itu justru yang gagal disimpan).
 */
export function saveWarning(state: { saveFailed?: boolean }, error?: string): UiEvent | undefined {
  const first = error !== undefined && !state.saveFailed;
  state.saveFailed = error !== undefined;
  if (!first) return undefined;
  return {
    kind: "notice",
    level: "error",
    text: `Percakapan gagal disimpan, jadi pesan baru bisa hilang saat aplikasi ditutup. Periksa ruang disk dan izin folder data. Rincian: ${error}`,
  };
}
