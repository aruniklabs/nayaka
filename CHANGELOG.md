# Catatan rilis Nayaka

## 0.1.0 · 10 Desember 2026

Rilis pertama dengan nama Nayaka (sebelumnya Aruniklabs). Data sesi, pengaturan, dan akun dari Aruniklabs disalin otomatis saat Nayaka pertama dibuka.

### Agent dan sesi
- Claude Code, Codex, Antigravity CLI, OpenCode, dan agent lain dari ACP Registry dalam satu jendela.
- Sesi grup: Diskusi, Kerjakan & periksa, Otomatis (router), Paralel, dan Koordinator (satu agent membagi tugas ke agent lain lalu merangkum).
- Tiap sesi bisa bekerja di salinan terpisah (git worktree); hasil antar agent bisa dibandingkan dan digabungkan.
- Agent di komputer lain lewat SSH.
- Sesi yang terbuka saat aplikasi ditutup dilanjutkan otomatis; agent yang berhenti mendadak bisa dicoba lagi.

### Bekerja dengan kode
- Panel Perubahan dengan diff bertumpuk atau berdampingan, catatan per baris yang dikirim ke agent, dan checkpoint per pesan.
- Pratinjau gambar dan Markdown di panel kanan, PDF di jendela sendiri.
- Design Mode: pilih elemen di pratinjau web dan kirim HTML, CSS, serta tangkapan layarnya ke agent.
- Panel GitHub: pull request, status CI, dan isu langsung dari aplikasi.
- Panel terbagi untuk dua sesi berdampingan.

### Aplikasi
- Tampilan baru: sidebar "Perlu Anda" dan kelompok per proyek, percakapan di tengah, logo Tumpal.
- Tema gelap dan terang, tujuh warna aksen, impor tema VS Code, ukuran tampilan, format jam.
- Pencarian cepat lintas perintah, sesi, file, dan isi percakapan (Ctrl+K); pintasan keyboard yang bisa diubah.
- Tray, notifikasi, dan jalankan saat login ke komputer.
- Biaya per hari, batas biaya harian, kuota akun Codex dan perkiraan pemakaian Claude Code, beberapa akun per agent.
- Jadwal, webhook, CLI `nayaka`, dan akses dari HP lewat jaringan rumah atau Tailscale.
- Plugin: skill dan server MCP untuk semua agent.
