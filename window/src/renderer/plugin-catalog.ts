/**
 * Daftar pilihan siap pasang di halaman Plugin.
 * Konektor membuka formulir server MCP yang sudah terisi supaya bisa ditinjau dulu sebelum disimpan;
 * kumpulan skill membuka pratinjau impor dari repo Git-nya.
 */
export interface CatalogEntry {
  id: string;
  name: string;
  desc: string;
  /** Pembuat atau pemilik repo, ditampilkan sebagai sumber. */
  by: string;
  kind: "mcp" | "skills";
  /** Konektor: isi formulir server MCP. */
  mcp?: { transport: "stdio" | "http"; command?: string; args?: string[]; url?: string; envHint?: string; headerHint?: string };
  /** Kumpulan skill: alamat repo Git. */
  repo?: string;
  /** Warna dasar ubin ikon (rona HSL). */
  hue: number;
}

export interface CatalogGroup {
  title: string;
  desc: string;
  items: CatalogEntry[];
}

export const CATALOG: CatalogGroup[] = [
  {
    title: "Kumpulan skill",
    desc: "Skill siap pakai yang dibagikan ke semua agent sekaligus.",
    items: [
      { id: "superpowers", name: "Superpowers", by: "obra/superpowers", kind: "skills", repo: "https://github.com/obra/superpowers", hue: 210, desc: "Skill inti untuk agent coding: TDD, debugging sistematis, perencanaan, dan review kode." },
      { id: "anthropic-skills", name: "Anthropic Skills", by: "anthropics/skills", kind: "skills", repo: "https://github.com/anthropics/skills", hue: 22, desc: "Contoh skill resmi: dokumen, desain, pengujian aplikasi web, dan membuat skill baru." },
    ],
  },
  {
    title: "Dokumentasi dan riset",
    desc: "Beri agent dokumentasi terbaru dan akses ke web.",
    items: [
      { id: "context7", name: "Context7", by: "Upstash", kind: "mcp", mcp: { transport: "http", url: "https://mcp.context7.com/mcp" }, hue: 150, desc: "Dokumentasi pustaka dan framework versi terbaru, langsung di dalam percakapan." },
      { id: "fetch", name: "Fetch", by: "Model Context Protocol", kind: "mcp", mcp: { transport: "stdio", command: "uvx", args: ["mcp-server-fetch"] }, hue: 190, desc: "Mengambil halaman web dan mengubahnya menjadi teks. Butuh uv (uvx)." },
      { id: "cloudflare-docs", name: "Cloudflare Docs", by: "Cloudflare", kind: "mcp", mcp: { transport: "http", url: "https://docs.mcp.cloudflare.com/mcp" }, hue: 28, desc: "Mencari dokumentasi Cloudflare: Workers, Pages, R2, D1, dan lainnya." },
      { id: "huggingface", name: "Hugging Face", by: "Hugging Face", kind: "mcp", mcp: { transport: "http", url: "https://huggingface.co/mcp" }, hue: 45, desc: "Mencari model, dataset, Space, dan makalah di Hugging Face." },
    ],
  },
  {
    title: "Browser dan pengujian",
    desc: "Biarkan agent membuka, mengklik, dan memeriksa aplikasi web.",
    items: [
      { id: "playwright", name: "Playwright", by: "Microsoft", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["@playwright/mcp@latest"] }, hue: 120, desc: "Mengendalikan browser: membuka halaman, mengisi formulir, dan mengambil tangkapan layar." },
      { id: "chrome-devtools", name: "Chrome DevTools", by: "Google", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] }, hue: 220, desc: "Debugging, rekaman performa, dan inspeksi jaringan lewat Chrome." },
    ],
  },
  {
    title: "Kerja dan produktivitas",
    desc: "Hubungkan alat kerja tim. Login dilakukan lewat agent saat pertama dipakai.",
    items: [
      { id: "github", name: "GitHub", by: "GitHub", kind: "mcp", mcp: { transport: "http", url: "https://api.githubcopilot.com/mcp/", headerHint: "Authorization: Bearer <token GitHub>" }, hue: 260, desc: "Issue, pull request, dan isi repo. Butuh token akses pribadi GitHub." },
      { id: "notion", name: "Notion", by: "Notion", kind: "mcp", mcp: { transport: "http", url: "https://mcp.notion.com/mcp" }, hue: 0, desc: "Mencari, membaca, dan memperbarui halaman serta database Notion." },
      { id: "linear", name: "Linear", by: "Linear", kind: "mcp", mcp: { transport: "http", url: "https://mcp.linear.app/mcp" }, hue: 235, desc: "Membuat dan memperbarui issue, proyek, dan siklus di Linear." },
      { id: "figma", name: "Figma", by: "Figma", kind: "mcp", mcp: { transport: "http", url: "https://mcp.figma.com/mcp" }, hue: 330, desc: "Membaca desain Figma untuk dijadikan kode yang lebih akurat." },
      { id: "sentry", name: "Sentry", by: "Sentry", kind: "mcp", mcp: { transport: "http", url: "https://mcp.sentry.dev/mcp" }, hue: 280, desc: "Melihat error dan issue Sentry, lalu menelusuri penyebabnya." },
    ],
  },
  {
    title: "Database dan cloud",
    desc: "Kelola layanan backend dan pembayaran.",
    items: [
      { id: "supabase", name: "Supabase", by: "Supabase", kind: "mcp", mcp: { transport: "http", url: "https://mcp.supabase.com/mcp" }, hue: 155, desc: "Tabel, migrasi, dan query di proyek Supabase." },
      { id: "vercel", name: "Vercel", by: "Vercel", kind: "mcp", mcp: { transport: "http", url: "https://mcp.vercel.com" }, hue: 200, desc: "Proyek, deployment, dan log di Vercel." },
      { id: "stripe", name: "Stripe", by: "Stripe", kind: "mcp", mcp: { transport: "http", url: "https://mcp.stripe.com" }, hue: 250, desc: "Pelanggan, produk, dan pembayaran di akun Stripe." },
    ],
  },
  {
    title: "Alat bantu berpikir",
    desc: "Server kecil yang berjalan di komputer ini.",
    items: [
      { id: "memory", name: "Memory", by: "Model Context Protocol", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] }, hue: 175, desc: "Catatan pengetahuan berbentuk graf yang bertahan antar sesi." },
      { id: "sequential-thinking", name: "Sequential Thinking", by: "Model Context Protocol", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-sequential-thinking"] }, hue: 95, desc: "Memecah masalah rumit menjadi langkah pemikiran yang bisa direvisi." },
    ],
  },
];

/** Kunci pembanding nama: huruf kecil tanpa spasi dan tanda baca. */
export function nameKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Rona ubin untuk nama yang tidak ada di katalog, supaya warnanya tetap sama tiap kali tampil. */
export function hueFor(name: string): number {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}
