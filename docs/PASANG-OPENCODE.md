# Memasang OpenCode untuk Nayaka (Windows)

Panduan ini memasang OpenCode tanpa hak administrator, lalu menyambungkannya ke Nayaka.
Waktu yang dibutuhkan: sekitar 5 menit.

## Folder yang dipakai

```
E:\Proyek\multi-agent-os\
├── scripts\
│   └── pasang-opencode.ps1        ← skrip pemasang (kamu jalankan sekali)
└── docs\
    └── PASANG-OPENCODE.md          ← panduan ini

C:\Users\<nama-kamu>\AppData\Local\opencode\bin\
└── opencode.exe                    ← dibuat otomatis oleh skrip

C:\Users\<nama-kamu>\.config\opencode\
├── opencode.json                   ← pengaturan OpenCode (opsional)
└── skills\                         ← skill dari panel "MCP & Skill" Nayaka dipasang ke sini
```

Kamu tidak perlu membuat folder apa pun sendiri. Skrip membuat folder `opencode\bin`. Folder `.config\opencode`
dibuat otomatis saat dibutuhkan (oleh OpenCode, atau oleh Nayaka saat memasang skill).

## Langkah 1 — Jalankan skrip pemasang

1. Buka **PowerShell** (tekan tombol Windows, ketik `PowerShell`, Enter). Tidak perlu "Run as administrator".
2. Salin perintah ini, tempel ke PowerShell, lalu tekan Enter:

   ```powershell
   powershell -ExecutionPolicy Bypass -File "E:\Proyek\multi-agent-os\scripts\pasang-opencode.ps1"
   ```

3. Tunggu sampai muncul tulisan hijau **Selesai.** Skrip akan:
   - mengunduh OpenCode resmi (sekitar 135 MB),
   - memeriksa keaslian file dengan kode SHA-256,
   - menaruh `opencode.exe` di `AppData\Local\opencode\bin`,
   - menambahkan folder itu ke PATH akunmu.

## Langkah 2 — Login

1. **Tutup** jendela PowerShell tadi, lalu **buka PowerShell baru** (supaya perintah `opencode` dikenali).
2. Cek pemasangan:

   ```powershell
   opencode --version
   ```

3. Login ke penyedia model:

   ```powershell
   opencode auth login
   ```

   Pilih penyedia dengan tombol panah, tekan Enter, lalu ikuti petunjuknya (biasanya membuka browser atau meminta
   API key).

## Langkah 3 — Pakai di Nayaka

1. Di PowerShell:

   ```powershell
   cd E:\Proyek\multi-agent-os
   npm start
   ```

2. Di bagian **Sesi baru**, OpenCode sekarang tertulis **Siap dipakai**.
   Kalau daftar agent sedang diciutkan, klik baris **Agent** untuk membukanya.
3. Pilih OpenCode → **Pilih folder…** → **Mulai sesi**.

## Kalau ada masalah

| Masalah | Solusi |
|---|---|
| `running scripts is disabled` | Pastikan perintah di Langkah 1 disalin lengkap, termasuk `-ExecutionPolicy Bypass`. |
| `Kode SHA-256 tidak cocok` | Unduhan rusak atau terpotong. Jalankan ulang skrip. |
| `opencode` tidak dikenali | Tutup semua jendela PowerShell lalu buka yang baru. Atau pakai path lengkap: `& "$env:LOCALAPPDATA\opencode\bin\opencode.exe" auth login` |
| Di Nayaka masih "Belum terpasang" | Tutup Nayaka lalu jalankan `npm start` lagi. |
| Sesi OpenCode minta login | Jalankan `opencode auth login` lagi, lalu tutup sesi dan mulai sesi baru. |
| Server MCP tidak muncul di OpenCode | OpenCode tidak mendukung MCP jenis SSE. Server biasa (perintah) dan HTTP tetap jalan. |

## Menghapus OpenCode

1. Hapus folder `C:\Users\<nama-kamu>\AppData\Local\opencode`.
2. (Opsional) Hapus folder `C:\Users\<nama-kamu>\.config\opencode` kalau ingin menghapus pengaturan dan login.
3. Di Nayaka, OpenCode akan kembali tertulis "Belum terpasang".
