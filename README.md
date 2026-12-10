# Nayaka — Tahap 1 sampai 6 (selesai)

Aplikasi desktop (Linux, Windows, macOS) yang menjalankan **Claude Code**, **Codex**, **Antigravity CLI**, dan **OpenCode**
dari satu jendela. Ketiganya disambungkan lewat satu protokol yang sama, yaitu
[Agent Client Protocol (ACP)](https://agentclientprotocol.com), jadi aplikasi ini hanya punya satu jalur
untuk ketiga agent tersebut.

| Agent | Paket yang dijalankan | Cara terhubung |
|---|---|---|
| Claude Code | `@agentclientprotocol/claude-agent-acp` | adapter ACP resmi (Claude Agent SDK) |
| Codex | `@agentclientprotocol/codex-acp` | adapter ACP resmi (Codex App Server) |
| Antigravity CLI | `agy acp` (dipasang sendiri) | ACP bawaan Antigravity CLI (versi 1.5.0 ke atas) |
| OpenCode | `opencode acp` (dipasang sendiri) | ACP bawaan OpenCode |

Claude Code dan Codex ikut terpasang lewat `npm install` dan dijalankan memakai Node yang ada di dalam Electron.
Antigravity CLI dan OpenCode dipasang sendiri (lihat di bawah). Aplikasi mencari perintah `agy` dan `opencode` di
PATH, lalu di folder pemasangan yang umum (misalnya `%LOCALAPPDATA%\agy\bin`, `~/.opencode/bin`, `~/.local/bin`).
Kalau tetap tidak ketemu, set variabel `AGY_PATH` atau `OPENCODE_PATH` ke lokasi file-nya sebelum `npm start`.

Daftar agent di "Sesi baru" bisa diciutkan dan dibuka lagi dengan klik baris **Agent**. Saat diciutkan, yang terlihat
hanya agent yang sedang dipilih. Pilihan buka/ciut diingat saat aplikasi dibuka lagi.

Antigravity CLI menggantikan Gemini CLI. Pilihan agent di daftar MCP & Skill yang sebelumnya untuk Gemini otomatis
dipindah ke Antigravity saat aplikasi dibuka, dan salinan skill buatan Nayaka di `~/.gemini/skills` dipindah ke
folder skill Antigravity CLI.

## Yang dibutuhkan

- **Node.js 22 atau lebih baru** (sudah termasuk `npm`): https://nodejs.org
- Akun untuk agent yang mau dipakai (langganan Claude/Anthropic Console, ChatGPT/OpenAI API key,
  akun Google/Gemini API key).
- **Antigravity CLI 1.5.0 atau lebih baru**: pasang dari https://antigravity.google (skrip installer resmi atau
  Homebrew), lalu cek dengan `agy acp --help`. Tanpa ini, Antigravity tampil sebagai "Belum terpasang".
- **OpenCode** (opsional): ikuti panduan langkah demi langkah di [docs/PASANG-OPENCODE.md](docs/PASANG-OPENCODE.md)
  (skrip `scripts/pasang-opencode.ps1` memasangnya otomatis di Windows). Atau pasang manual dari https://opencode.ai. Di Windows, unduh zip CLI-nya lalu taruh `opencode.exe`
  di folder yang ada di PATH (atau set `OPENCODE_PATH`). Login sekali dengan `opencode auth login`.

## Menjalankan

Buka terminal di folder ini, lalu:

```bash
npm install     # sekali saja, mengunduh Electron dan ketiga agent
npm start       # membangun lalu membuka aplikasi
```

Di aplikasi: pilih agent → **Pilih folder…** (folder proyek yang boleh dikerjakan agent) → **Mulai sesi**.
Kamu bisa membuka beberapa sesi sekaligus, misalnya Claude dan Antigravity di folder yang sama.

## Login

Kalau agent belum login, aplikasi menampilkan kartu kuning:

- **Tombol login** (Antigravity dan Codex): aplikasi meminta agent membuka proses login,
  biasanya lewat browser.
- **Login lewat terminal**: jalankan sekali di folder ini, lalu tutup sesi dan mulai sesi baru.
  - Claude: `npx claude-agent-acp --cli auth login --claudeai` (langganan Claude)
    atau `--console` (Anthropic Console)
  - Codex: `npx codex login`, atau set variabel `CODEX_API_KEY` sebelum `npm start`
  - OpenCode: `opencode auth login`, lalu pilih penyedia model
  - Antigravity: `agy acp --login`, atau jalankan `agy` sekali lalu masuk dengan akun Google, atau set variabel `GEMINI_API_KEY`

## Keamanan di Tahap 1

- Agent bekerja di folder yang kamu pilih, dengan alat bawaannya sendiri.
- Setiap kali agent meminta izin (misalnya untuk menulis file atau menjalankan perintah), aplikasi
  menampilkan kartu dengan tombol pilihan dari agent itu sendiri. Aplikasi tidak pernah menjawab izin sendiri.
- Kapan agent meminta izin ditentukan oleh **Mode izin** agent itu (tombol di kotak tulis). Pilihan yang
  mematikan pertanyaan izin (misalnya "Bypass permissions" atau "YOLO") selalu meminta konfirmasi dulu.
- Tampilan tidak punya akses Node (`contextIsolation`, `sandbox`); teks dari agent selalu ditampilkan
  sebagai teks biasa, tidak pernah sebagai HTML.

## Salinan terpisah dan panel Perubahan (Tahap 3)

Supaya agent tidak langsung mengubah folder proyekmu, setiap sesi bisa bekerja di **salinan terpisah**
(git worktree) dengan branch-nya sendiri, misalnya `nayaka/claude-8a0460`.

1. Butuh **Git**. Di Windows pasang [Git for Windows](https://git-scm.com/download/win), lalu buka ulang aplikasi.
2. Pilih folder. Kalau folder itu belum memakai Git, klik **Aktifkan Git di folder ini**: Nayaka membuat
   repo Git dan menyimpan isi folder sekarang sebagai titik awal (isi file tidak diubah).
3. Biarkan **Kerjakan di salinan terpisah** tercentang, lalu mulai sesi.
4. Setelah agent bekerja, klik **Perubahan** di kanan atas untuk melihat file yang berubah baris per baris
   (hijau = baris baru, merah = baris dihapus). Folder asli belum berubah sama sekali.
5. **Gabungkan ke <branch>** memasukkan hasilnya ke folder asli sebagai commit, jadi versi sebelumnya tetap
   ada di riwayat Git. **Buang perubahan** mengembalikan salinan ke titik terakhir yang digabung.

Hal yang perlu diketahui:

- Salinan dibuat dari commit terakhir. Perubahan di folder asli yang belum di-commit tidak ikut ke salinan.
- Kalau hasil agent bentrok dengan isi folder asli, penggabungan dibatalkan otomatis dan folder asli tidak berubah.
- Salinan disimpan di folder data aplikasi (Windows: `%APPDATA%\Nayaka\worktrees`). Saat sesi ditutup tanpa
  perubahan, salinan dan branch-nya dihapus. Kalau masih ada perubahan yang belum digabung, branch-nya disimpan
  supaya pekerjaan agent tidak hilang. Hapus sendiri lewat `git worktree list` dan `git branch -D <nama>` kalau
  sudah tidak perlu.
- Tanpa centang itu, agent bekerja langsung di folder asli seperti sebelumnya.

## MCP, Skill, dan log aksi (Tahap 4)

Klik **MCP & Skill** di kiri bawah. Daftar di sini dipakai oleh semua agent dan berlaku untuk sesi yang
dimulai setelahnya.

**Server MCP**
- **Tempel JSON**: salin konfigurasi dari dokumentasi server MCP, misalnya
  `{"mcpServers": {"github": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": {"GITHUB_TOKEN": "..."}}}}`.
- **Tambah server**: isi sendiri, baik perintah di komputer ini (stdio) maupun URL (HTTP/SSE).
- Tiga tombol logo di tiap baris menentukan agent mana yang memakai server itu.
- Token dan kunci (env dan header) disimpan terenkripsi dengan `safeStorage` (di Windows memakai DPAPI)
  dan tidak pernah dikirim ke tampilan. Kalau sistem tidak menyediakan enkripsi, aplikasi memberi peringatan.
- Server dikirim ke agent lewat ACP saat sesi dibuat. ACP mewajibkan path lengkap, jadi nama perintah
  seperti `npx` atau `uvx` dicari dulu di PATH. Di Windows, `npx`/`npm` dijalankan langsung lewat `node.exe`
  karena file `.cmd` tidak bisa dijalankan tanpa shell.
- Server HTTP/SSE dilewati (dengan catatan di sesi) kalau agent-nya tidak mendukung jenis itu.
- Ketik `/mcp` di sesi Claude Code untuk melihat status server yang tersambung.

**Skill**
- **Tambah dari folder…**: pilih folder yang berisi `SKILL.md`. Aplikasi menyimpan salinannya lalu memasangnya
  ke folder skill pribadi tiap agent yang dicentang:
  Claude `~/.claude/skills`, Codex `$CODEX_HOME/skills` (default `~/.codex/skills`), Antigravity `~/.gemini/antigravity-cli/skills`, OpenCode `~/.config/opencode/skills`.
- Salinan yang dipasang diberi file penanda `.aruniklabs-managed`. Aplikasi hanya mengubah atau menghapus
  folder yang bertanda itu; skill milikmu sendiri dengan nama yang sama tidak pernah ditimpa.

**Terdeteksi dari agen**
- Di bawah daftar milik Nayaka ada bagian **Terdeteksi dari agen**: server MCP dan skill yang sudah kamu
  pasang sendiri di tiap agent, di luar aplikasi ini. Sumbernya: `~/.claude.json` dan `~/.claude/settings.json`,
  `$CODEX_HOME/config.toml` (default `~/.codex`), `~/.gemini/config/mcp_config.json` dan `~/.gemini/config/skills` (bersama untuk semua produk Antigravity),
  folder skill tiap agent, plugin, dan file konfigurasi di folder proyek (misalnya `.mcp.json` dan `.agents/mcp_config.json`).
- Bagian ini hanya untuk dilihat. Yang dibaca hanya nama, sumber, dan status aktif/nonaktif. Token, kunci, dan
  argumen perintah tidak disalin ke aplikasi. Skill yang dipasang oleh Nayaka sendiri tidak dihitung dua kali.
- Kalau file konfigurasi sebuah agent rusak atau tidak bisa dibaca, aplikasi menulis peringatan di bagian atas panel.

**Log aksi**
- Setiap sesi menulis satu file `.jsonl` di folder data aplikasi (Windows: `%APPDATA%\Nayaka\logs`):
  prompt, alat yang dipakai agent, permintaan izin beserta jawabanmu, ganti pengaturan, gabung dan buang.
  Nilai rahasia server MCP tidak ikut dicatat. Klik **Buka folder log** untuk melihatnya.

## Daftar sesi dan kotak tulis

**Daftar sesi**
- Judul sesi diambil otomatis dari pesan pertama. Ganti lewat tombol **⋯** (atau klik kanan) → **Ganti nama**.
- **Sematkan di atas**: sesi yang sering dipakai selalu di atas daftar (bertanda titik hijau).
- **Arsipkan**: sesi disembunyikan dari daftar (yang masih berjalan dihentikan dulu). Lihat lagi lewat tombol **Arsip (N)**
  di bawah daftar. Sesi arsip bisa dilanjutkan.
- **Cari sesi** (muncul kalau ada 4 sesi atau lebih): mencocokkan judul, agent, folder, dan isi percakapan.

**Salinan kerja** (halaman Biaya & router): salinan sesi yang diarsipkan, atau yang tidak dipakai lebih dari N hari
(bawaan 7), dihapus otomatis sebentar setelah aplikasi dibuka. Salinan yang masih berisi perubahan yang belum
digabung **tidak pernah** dihapus. Percakapan sesinya tetap bisa dibaca, tapi tidak bisa dilanjutkan. Ada tombol
**Bersihkan sekarang**. Menghapus sesi juga menghapus salinannya (kecuali masih ada perubahan yang belum digabung).

**Kotak tulis**
- **/**: ketik `/` untuk melihat perintah yang ditawarkan agent (mis. `/review`, `/compact`, skill). Panah atas/bawah
  memilih, Enter atau Tab memakai.
- **Panah atas** di kotak tulis kosong: memanggil ulang pesan yang sudah dikirim (panah bawah untuk maju lagi).
- **Kutip**: pilih teks di jawaban agent, lalu klik **Kutip**; teksnya masuk ke kotak tulis sebagai kutipan (`> ...`).
- **Ctrl+S**: menyimpan isi kotak tulis sebagai **draf** untuk dipakai nanti di sesi mana pun. Tombol **Draf N**
  menampilkan daftarnya.
- Tempelan teks lebih dari 32 ribu karakter otomatis dijadikan **lampiran file teks** supaya pesan tidak membengkak.
  Ctrl+Shift+V menempel apa adanya.

## Ulasan kode, file, dan Git

- **Panel Perubahan juga untuk folder Git biasa.** Kalau sesi tidak memakai salinan terpisah tapi foldernya repo Git, panel Perubahan menampilkan file yang belum di-commit.
- **Pilih apa yang ditampilkan.** Kotak "Tampilkan" di atas daftar file: semua perubahan di salinan, yang belum di-commit, perubahan dari satu pesan ("Pesan ke-n", dari checkpoint), atau isi satu commit.
- **Komentar per baris.** Klik nomor baris di diff, tulis komentar, lalu Tambah komentar (Ctrl+Enter). Komentar ikut terkirim bersama pesanmu berikutnya, lengkap dengan nama file, nomor baris, dan isi baris itu. Bisa dikirim tanpa mengetik pesan apa pun.
- **Buka file.** Membuka file yang dipilih di editor sederhana (maks. 1 MB, teks saja). Setelah disimpan, agent diberi tahu bersama pesan berikutnya bahwa file itu diubah manual.
- **Git (salinan terpisah).** Tombol Git di bawah panel: Commit, Push ke remote (origin), dan Buat pull request. Pull request memakai GitHub CLI (`gh`) atau GitLab CLI (`glab`) yang sudah login di komputer; Nayaka tidak menyimpan token.
- **Ubah pesan lama lalu ulang.** Arahkan kursor ke pesanmu, klik Ubah, perbaiki isinya, lalu kirim. Agent dijalankan ulang dengan ringkasan percakapan sampai sebelum pesan itu, dan bagian sesudahnya dipudarkan. Centang "Kembalikan juga file" untuk membatalkan perubahan file dari pesan itu dan sesudahnya. Hanya untuk sesi satu agent.

## Script proyek, jadwal, dan impor sesi lama

- **Script proyek** (tombol Aksi di kepala sesi → Atur script proyek). Disimpan per folder:
  - *Persiapan salinan baru*, mis. `npm install`. Jalan otomatis di setiap salinan terpisah baru; pesan pertama ke agent menunggu sampai selesai. Keluarannya ada di panel Log.
  - *Tombol aksi*, satu per baris dengan format `Nama: perintah`, mis. `Tes: npm test`. Pilih dari menu Aksi untuk menjalankannya di folder kerja sesi; selama berjalan, menu yang sama bisa menghentikannya.
- **Jadwal** (Jadwal & impor di kiri). Pada jam dan hari tertentu, Nayaka membuka sesi baru dengan agent dan folder yang dipilih lalu mengirim perintahnya. Aplikasi harus terbuka; jadwal yang terlewat lebih dari satu jam dilewati. Ada juga tombol Jalankan sekarang.
- **Impor sesi lama**. Halaman yang sama menampilkan sesi yang pernah kamu jalankan langsung di Claude Code (`~/.claude/projects`) atau Codex (`~/.codex/sessions`). Impor menjadikannya sesi tersimpan yang bisa dilanjutkan. Claude Code mencoba memuat sesi aslinya; kalau tidak bisa, dan untuk Codex, agent menerima ringkasan percakapannya. File aslinya hanya dibaca.

## Installer Windows (tanpa npm start)

Sekali saja di folder proyek: `npm install` (memasang electron-builder). Lalu setiap mau membuat installer:

```
npm run dist
```

Hasilnya `release\Nayaka-Setup-<versi>.exe`. Jalankan file itu: Nayaka dipasang untuk pengguna ini saja (tanpa hak admin), dengan pintasan di Desktop dan Start Menu, dan bisa dicopot lewat Settings → Apps. Data sesi, akun, dan pengaturan tetap di `%APPDATA%\Nayaka`, jadi sama dengan saat memakai `npm start`.

- `npm run dist:folder` membuat versi tanpa installer di `release\win-unpacked` untuk dicoba cepat.
- Ukurannya besar (ratusan MB) karena berisi program Claude Code, Codex, dan OpenCode.
- **OpenCode** ikut di dalam installer (paket npm `opencode-ai`). Kalau di komputer sudah ada OpenCode sendiri, yang itu yang dipakai.
- **Antigravity CLI** tidak boleh dibagikan ulang, jadi tidak dimasukkan ke file installer. Sebagai gantinya, saat memasang, installer menawarkan untuk menjalankan skrip pemasangan resmi dari Google (`irm https://antigravity.google/cli/install.ps1 | iex`, butuh internet). Pertanyaan ini tidak muncul kalau `agy` sudah terpasang. Bisa juga dipasang nanti dari tombol Pasang di Nayaka.
- Installer belum ditandatangani, jadi Windows SmartScreen bisa menampilkan "Windows protected your PC". Klik More info → Run anyway.
- Naikkan `version` di package.json sebelum membuat installer baru; memasang versi baru menimpa yang lama.

## Bahasa tampilan

Tombol ID/EN di samping logo (atau Ctrl+K → Bahasa) mengganti tampilan antara bahasa Indonesia dan Inggris tanpa membuka ulang aplikasi. Isi percakapan, kode, dan terminal tidak diterjemahkan. Pesan dari proses agent dan sebagian pesan error masih berbahasa Indonesia.

## Webhook

Di Jadwal & impor → Webhook:

- **Webhook masuk.** Nyalakan Server webhook, lalu Tambah webhook masuk: pilih agent, folder, dan perintah. Setiap webhook punya alamat rahasia `http://127.0.0.1:<port>/hook/<token>`. Setiap POST ke alamat itu membuka sesi baru dan mengirim perintahmu, dengan isi permintaan ditempel di akhir sebagai data (agent diminta tidak mengikuti instruksi di dalamnya). Batas: satu pemicu per 20 detik per webhook, isi maksimal 256 KB. Isi Rahasia GitHub supaya tanda tangan `X-Hub-Signature-256` diperiksa.
- Secara bawaan server hanya menerima dari komputer ini. Untuk GitHub atau layanan internet lain, centang "Terima dari jaringan lain" lalu pakai terowongan (Cloudflare Tunnel, ngrok) ke port itu.
- **Webhook keluar.** Isi alamat https; setiap kali agent selesai menjawab, Nayaka mengirim POST JSON berisi `event`, `session`, `title`, `agent`, `folder`, `stopReason`, `request`, dan `response` (dipotong).

## Menambah agent lain: ACP Registry

Di bawah daftar agent:

- **+ Agent dari ACP Registry** membuka daftar resmi agent ACP (https://github.com/agentclientprotocol/registry), mis. Gemini CLI, Qwen Code, Kiro, GitHub Copilot, Cline, Goose, Mistral Vibe, Kimi. Cari lalu klik **Pasang**. Nayaka mengunduh dan memasangnya ke folder data aplikasi (`%APPDATA%\Nayaka\tools`), bukan ke sistem:
  - *program siap pakai*: arsip untuk sistem ini diunduh lewat HTTPS dan dicek SHA-256-nya kalau registry mencantumkannya;
  - *lewat npm*: dipasang dengan npm (butuh Node.js);
  - *lewat uv*: dijalankan dengan `uvx` (butuh uv).
  Kalau registry punya versi baru, tombolnya berubah menjadi **Perbarui ke …**. Agent yang sudah bawaan (Claude Code, Codex, OpenCode, Antigravity) ditandai *Sudah bawaan*. Menghapus agent dari daftar ikut menghapus file programnya. Agent di registry adalah program pihak ketiga; periksa pembuat dan lisensinya dulu.
- **Login**: kalau agent minta login, kartu login menampilkan cara dari agent itu sendiri: tombol login lewat browser, atau **Login di terminal** yang menjalankan agent dengan argumen login-nya di terminal di dalam aplikasi.
- **Manual**: untuk agent ACP yang tidak ada di registry. Isi nama, perintah, dan argumennya (mis. `qwen` dengan `--acp`).

Agent terminal biasa (program CLI tanpa ACP) sudah dihapus dari Nayaka.

Model DeepSeek juga bisa dipakai lewat OpenCode (login dengan API key DeepSeek di `opencode auth login`, lalu pilih modelnya).

## Pasang agent, akun, pemakaian, dan pembagian tugas

- **Pasang agent dari aplikasi.** Agent yang belum terpasang punya tombol Pasang di bawah daftar agent. Claude Code dan Codex dipasang dengan `npm install` di folder aplikasi, OpenCode dengan `npm install -g opencode-ai` (biasanya tidak perlu karena sudah ikut di Nayaka), dan Antigravity CLI dengan skrip resmi dari Google, semuanya di terminal di dalam aplikasi.
- **Beberapa akun per agent** (Biaya & router → Akun agent). Tambah akun, misalnya Kantor, lalu klik Login di barisnya. Akun yang dipilih dipakai untuk sesi baru. Caranya memakai folder konfigurasi terpisah per akun (`CLAUDE_CONFIG_DIR` untuk Claude Code, `CODEX_HOME` untuk Codex). Akun Bawaan = login biasa di komputer.
- **Pemakaian dari riwayat agent** (Biaya & router). Klik Hitung untuk melihat token 14 hari terakhir dari catatan Claude Code dan Codex sendiri, termasuk pemakaian di luar Nayaka.
- **Pembagian tugas antar agent** (Biaya & router, nonaktif kalau belum dicentang). Agent mendapat alat MCP `delegate_task` untuk meminta agent lain yang terpasang mengerjakan sesuatu di folder yang sama, mis. Claude Code meminta Codex memeriksa perubahannya. Permintaan izin dari agent penerima muncul di sesimu, dan jalannya tugas dicatat di percakapan dan log aksi. Paling banyak 2 tugas titipan berjalan bersamaan per sesi. Komunikasinya lewat alamat lokal 127.0.0.1 dengan token per sesi.

## Tampilan dan pintasan

- **Palet perintah: Ctrl+K.** Cari dan jalankan perintah atau pindah sesi dengan mengetik.
- **Pintasan:** Ctrl+N sesi baru · Ctrl+B panel kanan · Ctrl+1 sampai Ctrl+9 pindah ke sesi ke-n · Ctrl+Shift+] / Ctrl+Shift+[ sesi berikutnya/sebelumnya · Ctrl+U lampirkan · Ctrl+S simpan draf · Ctrl+Enter sisipkan pesan saat agent bekerja.
- **Tema terang.** Lewat palet perintah: Tema gelap, terang, atau ikuti sistem.
- **Pratinjau.** Tombol Pratinjau di kepala sesi membuka aplikasi web yang sedang dijalankan (alamat seperti http://localhost:5173 yang muncul di keluaran agent atau aksi dicatat otomatis) di jendela terpisah di dalam aplikasi. Halaman pratinjau tidak punya akses ke data aplikasi.
- **Jawaban HTML.** Blok kode HTML di jawaban agent punya tombol Lihat hasil. HTML-nya ditampilkan di bingkai terisolasi: skrip, formulir, dan tautan tidak dijalankan.
- **Tempel gambar.** Tangkapan layar yang ditempel (Ctrl+V) di kotak tulis menjadi lampiran gambar.

## Antrean pesan dan sisipan saat agent bekerja

Kotak tulis tetap bisa dipakai saat agent sedang bekerja.
- **Enter**: pesan masuk **antrean** (tampil di atas kotak tulis) dan dikirim otomatis setelah giliran yang sedang
  berjalan selesai, satu per satu sesuai urutan. Lampiran ikut. Paling banyak 20 pesan.
- **Ctrl+Enter** (Cmd+Enter di Mac): pesan **disisipkan** ke pekerjaan yang sedang berjalan, misalnya "pakai Tailwind,
  bukan CSS biasa". Agent membacanya di tengah pekerjaan tanpa menunggu giliran selesai. Pesan sisipan ditandai
  "Disisipkan saat agent bekerja". Ini memakai ekstensi ACP `_session/steering`, yang didukung Claude Code dan Codex
  versi yang terpasang; agent lain dan grup hanya memakai antrean. Pesan dengan lampiran tidak bisa disisipkan.
- Di setiap pesan antrean: **Sisipkan sekarang** (saat agent bekerja) atau **Kirim sekarang** (saat agent diam),
  **Ubah** (keluarkan dari antrean dan buka di kotak tulis), dan **×** (hapus).
- **Hentikan** juga menjeda antrean, supaya pesan berikutnya tidak langsung jalan. Klik **Lanjutkan antrean**, atau
  kirim pesan biasa. Antrean juga dijeda kalau batas biaya harian tercapai.
- Antrean tidak disimpan saat aplikasi ditutup.

## Checkpoint per pesan

Kalau folder kerja memakai Git, Nayaka menyimpan keadaan folder **sebelum setiap pesan** dikirim ke agent.
- Setelah agent selesai, di bawah jawabannya muncul "Pesan ini mengubah N file". Klik untuk melihat daftar file
  (baru, diubah, dihapus).
- **Kembalikan ke sebelum pesan ini**: file yang diubah sejak pesan itu (pesan itu dan pesan-pesan sesudahnya)
  dikembalikan ke keadaan sebelum pesan itu. File lain, termasuk yang kamu ubah sendiri, tidak disentuh.
- Pengembalian bisa dibatalkan dengan **Urungkan**: keadaan sebelum dikembalikan dicadangkan dulu.
- Percakapan tidak ikut mundur, karena agent tidak bisa menghapus percakapannya sendiri. Sebagai gantinya, agent diberi
  catatan bersama pesanmu berikutnya bahwa file sudah dikembalikan, supaya ia memeriksa file lagi.
- Keadaan folder disimpan sebagai commit tersembunyi di `refs/aruniklabs/cp/...`: tidak menambah commit di branch-mu,
  tidak mengubah index (file yang sudah di-`git add`), dan file yang di-`.gitignore` (mis. `node_modules`) tidak
  disimpan atau dikembalikan. Ref ini ikut dihapus saat sesinya dihapus.
- Folder yang belum memakai Git tidak punya checkpoint. Di grup, checkpoint mencakup pesan grup itu; di grup dengan
  salinan per agent, file ditandai dengan nama agent pemilik salinannya.
- Checkpoint tetap bisa dipakai setelah sesi dilanjutkan dari sesi tersimpan.

## Sesi tersimpan

Sesi tidak hilang lagi saat Nayaka ditutup. Percakapan, agent, folder, salinan kerja, dan pengaturan grup disimpan
di folder data aplikasi (`sessions/`, satu file per sesi), lalu ditampilkan lagi di daftar Sesi saat aplikasi dibuka.

- Di bawah percakapan sesi tersimpan ada tombol **Lanjutkan sesi**. Agent dijalankan lagi di folder yang sama:
  - Agent yang mendukung pemuatan ulang percakapan (Claude Code) **memuat percakapan aslinya**, seperti tidak pernah
    ditutup.
  - Agent yang tidak mendukungnya (mis. Codex versi sekarang) memulai percakapan baru dan menerima **ringkasan
    percakapan sebelumnya** bersama pesanmu berikutnya (lihat Serah terima dengan konteks).
  - Grup dilanjutkan dengan anggota, cara kerja, dan percakapan grup yang sama.
- Tombol yang sama muncul kalau agent berhenti di tengah pemakaian (ditutup atau prosesnya terhenti).
- Sesi yang salinan kerjanya sudah dihapus (biasanya karena **Tutup sesi** tanpa perubahan yang belum digabung) tetap
  bisa dibaca, tapi tidak bisa dilanjutkan. Keluar dari aplikasi tidak menghapus salinan, jadi sesi itu selalu bisa
  dilanjutkan.
- Terminal login dan pemasangan tidak disimpan.
- **Hapus sesi** (tombol ×) juga menghapus catatan percakapannya. Yang disimpan: isi percakapan dan langkah alat;
  permintaan izin, status, dan token tidak. Percakapan yang sangat panjang dipangkas dari bagian paling lama.

## Login ulang dan hapus sesi

**Kalau agent minta login** (misalnya "OAuth session expired"), kartu "... perlu login dulu" punya dua tombol:
1. **Login di terminal**: membuka terminal di dalam Nayaka yang menjalankan perintah login resmi agent
   (Claude Code: `claude-agent-acp --cli auth login --claudeai`, Codex: `codex login`, Antigravity CLI: `agy acp --login`,
   OpenCode: `opencode auth login`). Selesaikan login di browser yang terbuka. Setelah programnya selesai, klik
   **Kembali ke sesi**; terminal login ikut dihapus dari daftar.
2. **Coba lagi**: menjalankan ulang agent di sesi itu supaya memakai login yang baru, tanpa menutup sesi. Di grup,
   hanya agent itu yang dijalankan ulang; pada gilirannya ia menerima seluruh percakapan grup.

**Serah terima dengan konteks**: agent yang dijalankan ulang tidak mulai dari nol. Bersama pesanmu berikutnya, agent
menerima ringkasan percakapan sebelumnya (sekali saja). Percakapan pendek dikirim utuh; kalau panjang, yang diutamakan
adalah permintaan pertama (tujuan awal) dan giliran terbaru, dibatasi sekitar 16 ribu karakter, dan giliran di tengah
dilewati dengan keterangan berapa yang dilewati. Giliran yang **tidak selesai** (dihentikan, gagal, atau terputus karena
login) ikut dicatat dengan tanda "tidak selesai", jawaban sebagiannya, dan daftar langkah alat yang sempat dijalankan
(judul dan status saja), supaya agent baru tahu ada pekerjaan yang tertinggal. Agent diminta memeriksa file dulu dan
tidak melanjutkan pekerjaan itu sendiri tanpa diminta. Isi proses berpikir, isi lengkap langkah alat, dan lampiran
tidak ikut. Kalau ada syarat penting, ulangi saja di pesanmu supaya pasti.
Perintah login jangan diketik di kotak chat: teks di sana dikirim ke agent sebagai pesan.

**Hapus sesi**: arahkan kursor ke sesi di daftar kiri, lalu klik **×**. Sesi yang masih berjalan dihentikan dulu
(dengan konfirmasi). Perubahan di salinan yang belum digabung tetap disimpan sebagai branch, sama seperti Tutup sesi.
Kalau ada sesi yang sudah ditutup, muncul tombol **Hapus N yang selesai** di atas daftar untuk membersihkan semuanya.

## Impor plugin (Tahap 5)

**Impor plugin dan skill**
- Di **MCP & Skill**, bagian **Plugin dan skill bersama**, klik **Impor plugin atau skill** lalu pilih sumbernya: folder, file `.zip`, atau URL Git
  (hanya `https://`, misalnya `https://github.com/pemilik/repo` atau link `/tree/main/subfolder`).
- Format yang dikenali: plugin Claude Code (`.claude-plugin/plugin.json`, termasuk `marketplace.json` yang berisi
  beberapa plugin), plugin Antigravity (`plugin.json` + `mcp_config.json`), extension Gemini
  (`gemini-extension.json`), satu skill (`SKILL.md`), atau folder berisi banyak skill.
- Sebelum dipasang, aplikasi menampilkan daftar skill dan server MCP yang ditemukan. Hilangkan centang yang
  tidak mau dipasang, lalu klik **Impor N item**. Hasilnya langsung aktif untuk **semua agent** (Claude Code, Codex,
  Antigravity CLI, OpenCode), dan masih bisa diatur per agent seperti biasa.
- Bagian yang hanya dimengerti Claude Code (command, subagent, hook) tidak dibagikan. Aplikasi menulis catatan
  tentang bagian yang dilewati.
- Isi file `.zip` diperiksa supaya tidak bisa menulis di luar folder tujuan.
- Server MCP dari plugin bisa memakai `${NAMA_VARIABEL}` atau `${NAMA_VARIABEL:-nilai_default}`. Nilainya diambil
  dari variabel lingkungan saat sesi dimulai. Kalau ada variabel yang belum di-set, daftar impor memberi tanda.
  Set variabelnya dulu, lalu buka ulang Nayaka.
- Hapus plugin dengan tombol di barisnya: skill, server MCP, dan salinan foldernya ikut terhapus.

## Grup: beberapa agent dalam satu percakapan

**Membuat grup**
- Di "Sesi baru", pilih **Grup**, lalu klik 2 sampai 4 agent (Claude Code, Codex, Antigravity CLI, OpenCode).
  Angka di kanan menunjukkan urutan giliran. Pilih folder kerja, lalu klik **Mulai grup**.
- Semua agent bekerja di folder yang sama. Kalau "Kerjakan di salinan terpisah" dicentang, mereka berbagi satu
  salinan, dan hasilnya digabung sekali lewat panel Perubahan.

**Cara kerja** (tombol di kotak tulis)
- **Diskusi**: tiap agent menjawab bergiliran. Agent berikutnya membaca jawaban agent sebelumnya, lalu menyetujui,
  membantah, atau menambahkan. Pilih 1 sampai 3 putaran per pesan.
- **Kerjakan & periksa**: satu agent (pelaksana) mengerjakan. Agent lain lalu memeriksa hasilnya dari diff Git dan
  menutup dengan `KEPUTUSAN: LULUS` atau `KEPUTUSAN: PERLU PERBAIKAN`. Kalau ada yang minta perbaikan, pelaksana
  memperbaiki dan pemeriksa memeriksa ulang, sampai batas perbaikan yang dipilih (0 sampai 2 kali).
  Pemeriksa diminta tidak mengubah file. Kalau agent punya mode baca saja (misalnya Read Only di Codex), mode itu
  dipakai selama memeriksa lalu dikembalikan. Agent lain hanya diminta lewat perintah, jadi tetap perhatikan
  permintaan izin.
- **Otomatis**: tiap pesan dikerjakan satu agent yang dipilih aplikasi (router). Alasan pilihannya ditulis di
  percakapan, misalnya "Dipilih Codex: kata "review" cocok dengan aturan untuk Codex". Aturannya diatur di halaman
  **Biaya & router**.
- **Paralel** (perlu centang "Tiap agent di salinan sendiri" saat membuat grup): semua agent mengerjakan pesan yang
  sama sekaligus, masing-masing di salinan (branch) sendiri, jadi tidak saling bentrok. Kalau kamu memilih
  **Pembanding**, satu agent membaca hasil semua agent lalu menyarankan yang terbaik (`PILIHAN: ...`). Di panel
  Perubahan, pilih salinan agent di bagian atas, lihat diff-nya, lalu klik **Gabungkan hasil ... ke master** untuk
  hasil yang kamu pilih. Salinan lain yang tidak digabung tetap disimpan sebagai branch saat sesi ditutup.
  Grup dengan salinan per agent memakai Paralel, Diskusi, atau Otomatis; Kerjakan & periksa butuh folder yang sama.
- **@nama**: tulis misalnya `@codex lanjutkan pekerjaan Claude` supaya hanya agent itu yang menjawab.
  Nama yang dikenali: `@claude`, `@codex`, `@antigravity`, `@opencode`.
- Tombol **Agent** di kotak tulis mengatur model dan mode izin tiap agent.

**Menyambung sesi**
- Di sesi satu agent mana pun, klik **Ajak agent** di kanan atas. Sesi itu berubah menjadi grup: agent lama tetap
  dengan riwayatnya, dan agent baru membaca percakapan sejauh ini. Contoh: kerjakan dengan Claude Code, ajak Codex,
  lalu tulis `@codex periksa pekerjaan tadi`.
- Tiap agent hanya menerima pesan baru sejak gilirannya terakhir, jadi percakapan panjang tidak dikirim ulang
  setiap kali. Pesan dari agent lain ditandai sebagai pendapat AI lain, bukan perintah.
- Lingkaran konteks di kotak tulis belum ditampilkan untuk grup; biaya dan token tiap agent ada di halaman
  Biaya & router.

## Biaya & router

Klik **Biaya & router** di kiri bawah. Ringkasannya ("Hari ini US$… · … token") selalu terlihat di tombol itu.

- **Biaya per agent per hari**: diambil dari laporan biaya tiap agent (total sesi, yang dicatat selisihnya), ditambah
  jumlah token dan pesan. Agent yang tidak melaporkan biaya ditulis "tidak dilaporkan"; tokennya tetap dihitung.
  Catatan disimpan di `costs.json` di folder data aplikasi, 31 hari terakhir. Yang ditampilkan 14 hari.
- **Batas biaya harian** (US$): kalau sudah tercapai, Nayaka bertanya dulu sebelum mengirim pesan berikutnya.
  Pekerjaan yang sedang berjalan tidak dihentikan.
- **Router** untuk mode Otomatis: daftar aturan "kalau pesan berisi kata ini, pakai agent itu". Aturan dicek dari atas,
  kata kunci harus utuh ("ui" tidak cocok dengan "guide"), dan aturan untuk agent yang tidak ada di grup dilewati.
  Kalau tidak ada yang cocok: agent dengan biaya paling kecil hari ini (atau token paling sedikit kalau belum ada
  biaya), agent pertama di grup, atau bergantian. Tiga aturan awal hanya contoh; ubah sesuai kebiasaanmu.
  Disimpan di `router.json`.

## Riwayat proyek lintas agent

Pilih folder proyek asli yang sama saat membuat sesi, lalu centang **Lanjutkan riwayat proyek**. Pilihan disimpan per folder di aplikasi. Jawaban dan permintaan dari giliran yang selesai disimpan secara lokal di folder data Nayaka, bersama nama agent dan branch (jika ada).

Pada giliran pertama sesi baru, Nayaka menyertakan hingga enam kutipan terbaru dari folder itu sebagai rujukan bagi agent yang dipilih. Catatan tersedia untuk Claude Code, Codex, dan Antigravity CLI selama sesi dibuat di aplikasi ini. Fitur berlaku sejak diaktifkan. Riwayat yang lebih lama tetap tersimpan lokal.

Jika memakai salinan terpisah, gabungkan perubahan kode yang ingin diteruskan ke branch proyek melalui panel **Perubahan**. Riwayat percakapan tersimpan di luar worktree.

## Kotak tulis, lampiran, dan panel kanan

- **Enter** mengirim pesan, **Shift+Enter** membuat baris baru.
- **Lampiran**: klik **+** (atau Ctrl+U) untuk memilih file, pilih **Tambahkan folder**, atau tarik file ke kotak tulis.
  Maksimal 10 lampiran per pesan. Gambar (PNG, JPG, GIF, WebP, maks 5 MB) dikirim sebagai gambar dan file teks kecil
  (maks 200 KB) disisipkan isinya, **kalau agent mendukung**. Selain itu, agent menerima lokasi file atau folder
  (`resource_link`) dan membacanya sendiri.
- **Panel kanan** (tombol **Panel** di kanan atas) punya tiga tab:
  - **Pengerjaan**: rencana kerja dan setiap langkah agent (baca, edit, jalankan perintah), dikelompokkan per pesan.
    Di percakapan hanya tampil ringkasan seperti "4 langkah · Lihat di panel".
  - **Perubahan**: file yang berubah di salinan terpisah, beserta tombol Gabungkan dan Buang.
  - **Log**: pesan teknis dari proses agent.

## Model, upaya, dan penggunaan

- Di kotak tulis ada tombol model (mis. "Opus 5.5 · Sedang") yang membuka menu **Upaya**, **Model lainnya**, dan
  pengaturan lain, serta tombol **Mode izin** dengan penjelasan tiap mode. Isinya dikirim
  langsung oleh agent lewat ACP (`configOptions`), jadi daftar model selalu sesuai versi agent yang terpasang.
  Mengganti model bisa mengubah pilihan lain (misalnya Fast mode hanya muncul untuk model yang mendukung).
- Cincin kecil di sebelah tombol kirim menunjukkan berapa persen jendela konteks terpakai. Klik untuk melihat
  **Konteks & penggunaan token**: isi jendela konteks (`usage_update`), total token sesi ini dipecah menjadi masuk,
  keluar, berpikir, dan cache, token pesan terakhir (dari field `usage` di jawaban prompt), dan biaya sesi. Tiap
  angka hanya muncul kalau agent mengirimkannya. Batas kuota akun (per jam atau mingguan) tidak
  dikirim lewat ACP, jadi tidak bisa ditampilkan di sini.

## Merek dan ikon

- Nama, logo, dan warna aplikasi (arang `#1B1F23`, putih gading `#F5F5F0`, toska `#4FA7A0`) memakai aset
  Nayaka, di `src/renderer/brand/` dan `assets/` (ikon jendela).
- Logo Claude, Codex, dan Antigravity di `src/renderer/agent-icons/` disalin apa adanya dari
  [ACP Registry](https://github.com/agentclientprotocol/registry), tempat tiap agent menerbitkan ikonnya untuk
  aplikasi klien ACP. Logo-logo itu tetap merek dagang pemiliknya masing-masing (Anthropic, OpenAI, Google).

## Struktur kode

```
src/
  shared/types.ts         tipe yang dipakai bersama (UiEvent, AgentInfo, API untuk tampilan)
  main/agents.ts          daftar agent + cara menemukan file yang dijalankan
  main/agent-session.ts   satu agent = satu proses; bicara ACP; izin, login, batal, tutup
  main/pty-session.ts     terminal di dalam aplikasi (login, pemasangan)
  main/acp-registry.ts    ACP Registry: daftar, pasang, perbarui agent
  main/group-session.ts   grup: diskusi, kerjakan & periksa, otomatis, paralel, @nama, ajak agent
  main/costs.ts           catatan biaya dan token per agent per hari, batas harian
  main/router.ts          aturan router untuk mode Otomatis
  main/handoff.ts         ringkasan percakapan untuk agent yang menggantikan sesi lama
  main/session-store.ts   sesi tersimpan: catatan percakapan dan data untuk melanjutkan sesi
  main/checkpoints.ts     checkpoint per pesan: simpan, kembalikan, urungkan
  main/prompt-queue.ts    antrean pesan per sesi
  main/importer.ts        membaca plugin/skill dari folder, .zip, atau Git
  main/map-update.ts      menerjemahkan update ACP menjadi event tampilan
  main/git.ts             salinan terpisah (worktree), daftar perubahan, diff per sumber, commit, push, gabung, buang
  main/forge.ts           pull request ke GitHub (gh) atau GitLab (glab)
  main/project-scripts.ts script persiapan salinan dan tombol aksi per folder
  main/scheduler.ts       jadwal (kapan jalan, penyimpanan)
  main/session-import.ts  membaca sesi lama Claude Code dan Codex
  main/accounts.ts        akun agent (folder konfigurasi per akun)
  main/usage-history.ts   token per hari dari riwayat lokal Claude Code dan Codex
  main/delegation.ts      pembagian tugas antar agent (HTTP lokal + token)
  main/webhooks.ts        webhook masuk (server lokal) dan keluar
  renderer/i18n.ts        tampilan dua bahasa; kamus di renderer/i18n-en.ts
  delegate-mcp.ts         server MCP kecil yang dijalankan agent: alat delegate_task
  main/registry.ts        registry MCP & Skill (rahasia terenkripsi, pasang skill ke tiap agent)
  main/extension-inventory.ts  membaca MCP & skill yang sudah terpasang di tiap agent (tanpa rahasia)
  main/project-memory.ts  riwayat proyek lintas agent (disimpan lokal per folder proyek)
  main/command.ts         mencari perintah MCP di PATH (termasuk npx di Windows)
  main/attachments.ts     lampiran prompt (gambar, isi file teks, atau tautan file/folder)
  main/action-log.ts      log aksi per sesi (.jsonl)
  main/main.ts            proses utama Electron (jendela + IPC)
  main/preload.ts         jembatan aman antara tampilan dan proses utama
  renderer/               tampilan (HTML, CSS, TypeScript, markdown, logo)
assets/                   ikon aplikasi (PNG, ICO, SVG)
test/
  fake-agent.ts           agent ACP palsu untuk tes tanpa login
  *.test.ts               tes
```

Perintah lain:

```bash
npm test          # semua tes: alur ACP dan MCP melawan agent palsu, worktree/diff/gabung dengan repo git sungguhan, registry, skill & inventaris
npm run typecheck # memeriksa tipe TypeScript
```

## Status

- Sudah diuji di Linux: semua tes lulus; aplikasi terbuka; handshake ACP ke Claude Code, Codex, dan
  Gemini CLI berhasil (Codex dan Gemini menampilkan metode login, Claude menampilkan kartu login saat prompt).
- Antigravity CLI (pengganti Gemini CLI) belum diuji dengan `agy` sungguhan. Yang sudah diuji: pencarian perintah
  `agy`, pemindahan data lama Gemini, dan pembacaan konfigurasi MCP & skill Antigravity. Belum pasti apakah
  Antigravity menerima daftar MCP yang dikirim lewat ACP saat sesi dibuat; kalau server MCP tidak muncul di sesi
  Antigravity, tambahkan juga lewat `/mcp` di Antigravity CLI. Daftar model di Nayaka kemungkinan hanya model
  Google, karena Antigravity hanya menawarkan model pihak ketiga di editor tertentu.
- Windows dan macOS belum diuji langsung. Kodenya memakai cara yang lintas platform (Node milik Electron
  untuk menjalankan agent, `taskkill` di Windows dan grup proses di Linux/macOS untuk menghentikannya).
  Coba `npm install && npm start` di sana dan laporkan kalau ada error.
- Sudah ada tapi masih sederhana: riwayat proyek lintas agent belum bisa dilihat atau dihapus dari dalam
  aplikasi (hapus manual folder `project-memory` di folder data aplikasi).
- Tahap 5 diuji di Linux: terminal sungguhan (PTY), pembacaan semua format plugin, keamanan `.zip`, impor dan
  hapus plugin. Di Windows belum dicoba langsung; agent terminal di sana memakai PowerShell.
- Tahap 6 diuji di Linux dengan agent palsu: urutan giliran, penerusan jawaban, alur periksa dan perbaikan, router,
  paralel (benar-benar bersamaan) dengan pembanding, @nama, ajak agent, catatan biaya, dan batas harian. Belum dicoba
  dengan Claude Code dan Codex sungguhan. Biaya hanya tercatat kalau agent mengirim laporan biaya lewat ACP.
- Belum ada: pembuatan installer. Semua ada di roadmap di whiteboard.
