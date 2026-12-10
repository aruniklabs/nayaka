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
  /** Warna dasar ubin ikon (rona HSL), dipakai kalau logo tidak bisa dimuat. */
  hue: number;
  /** Situs resmi; logonya diambil dari ikon situs itu. */
  site?: string;
  /** Akun GitHub pemilik repo; logonya foto profil akun itu. */
  github?: string;
}

export interface CatalogGroup {
  title: string;
  desc: string;
  items: CatalogEntry[];
}

export const FEATURED_ID = "superpowers";

export const CATALOG: CatalogGroup[] = [
  {
    title: "Kumpulan skill",
    desc: "Skill siap pakai yang dibagikan ke semua agent sekaligus.",
    items: [
      { id: "superpowers", github: "obra", name: "Superpowers", by: "obra/superpowers", kind: "skills", repo: "https://github.com/obra/superpowers", hue: 210, desc: "Skill inti untuk agent coding: TDD, debugging sistematis, perencanaan, dan review kode." },
      { id: "anthropic-skills", github: "anthropics", name: "Anthropic Skills", by: "anthropics/skills", kind: "skills", repo: "https://github.com/anthropics/skills", hue: 22, desc: "Contoh skill resmi: dokumen, desain, pengujian aplikasi web, dan membuat skill baru." },
    ],
  },
  {
    title: "Dokumentasi dan riset",
    desc: "Beri agent dokumentasi terbaru dan akses ke web.",
    items: [
      { id: "context7", site: "context7.com", name: "Context7", by: "Upstash", kind: "mcp", mcp: { transport: "http", url: "https://mcp.context7.com/mcp" }, hue: 150, desc: "Dokumentasi pustaka dan framework versi terbaru, langsung di dalam percakapan." },
      { id: "fetch", site: "modelcontextprotocol.io", name: "Fetch", by: "Model Context Protocol", kind: "mcp", mcp: { transport: "stdio", command: "uvx", args: ["mcp-server-fetch"] }, hue: 190, desc: "Mengambil halaman web dan mengubahnya menjadi teks. Butuh uv (uvx)." },
      { id: "cloudflare-docs", site: "cloudflare.com", name: "Cloudflare Docs", by: "Cloudflare", kind: "mcp", mcp: { transport: "http", url: "https://docs.mcp.cloudflare.com/mcp" }, hue: 28, desc: "Mencari dokumentasi Cloudflare: Workers, Pages, R2, D1, dan lainnya." },
      { id: "huggingface", site: "huggingface.co", name: "Hugging Face", by: "Hugging Face", kind: "mcp", mcp: { transport: "http", url: "https://huggingface.co/mcp" }, hue: 45, desc: "Mencari model, dataset, Space, dan makalah di Hugging Face." },
    ],
  },
  {
    title: "Browser dan pengujian",
    desc: "Biarkan agent membuka, mengklik, dan memeriksa aplikasi web.",
    items: [
      { id: "playwright", site: "playwright.dev", name: "Playwright", by: "Microsoft", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["@playwright/mcp@latest"] }, hue: 120, desc: "Mengendalikan browser: membuka halaman, mengisi formulir, dan mengambil tangkapan layar." },
      { id: "chrome-devtools", site: "developer.chrome.com", name: "Chrome DevTools", by: "Google", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] }, hue: 220, desc: "Debugging, rekaman performa, dan inspeksi jaringan lewat Chrome." },
    ],
  },
  {
    title: "Kerja dan produktivitas",
    desc: "Hubungkan alat kerja tim. Login dilakukan lewat agent saat pertama dipakai.",
    items: [
      { id: "github", site: "github.com", name: "GitHub", by: "GitHub", kind: "mcp", mcp: { transport: "http", url: "https://api.githubcopilot.com/mcp/", headerHint: "Authorization: Bearer <token GitHub>" }, hue: 260, desc: "Issue, pull request, dan isi repo. Butuh token akses pribadi GitHub." },
      { id: "notion", site: "notion.so", name: "Notion", by: "Notion", kind: "mcp", mcp: { transport: "http", url: "https://mcp.notion.com/mcp" }, hue: 0, desc: "Mencari, membaca, dan memperbarui halaman serta database Notion." },
      { id: "linear", site: "linear.app", name: "Linear", by: "Linear", kind: "mcp", mcp: { transport: "http", url: "https://mcp.linear.app/mcp" }, hue: 235, desc: "Membuat dan memperbarui issue, proyek, dan siklus di Linear." },
      { id: "figma", site: "figma.com", name: "Figma", by: "Figma", kind: "mcp", mcp: { transport: "http", url: "https://mcp.figma.com/mcp" }, hue: 330, desc: "Membaca desain Figma untuk dijadikan kode yang lebih akurat." },
      { id: "sentry", site: "sentry.io", name: "Sentry", by: "Sentry", kind: "mcp", mcp: { transport: "http", url: "https://mcp.sentry.dev/mcp" }, hue: 280, desc: "Melihat error dan issue Sentry, lalu menelusuri penyebabnya." },
    ],
  },
  {
    title: "Database dan cloud",
    desc: "Kelola layanan backend dan pembayaran.",
    items: [
      { id: "supabase", site: "supabase.com", name: "Supabase", by: "Supabase", kind: "mcp", mcp: { transport: "http", url: "https://mcp.supabase.com/mcp" }, hue: 155, desc: "Tabel, migrasi, dan query di proyek Supabase." },
      { id: "vercel", site: "vercel.com", name: "Vercel", by: "Vercel", kind: "mcp", mcp: { transport: "http", url: "https://mcp.vercel.com" }, hue: 200, desc: "Proyek, deployment, dan log di Vercel." },
      { id: "stripe", site: "stripe.com", name: "Stripe", by: "Stripe", kind: "mcp", mcp: { transport: "http", url: "https://mcp.stripe.com" }, hue: 250, desc: "Pelanggan, produk, dan pembayaran di akun Stripe." },
    ],
  },
  {
    title: "Alat bantu berpikir",
    desc: "Server kecil yang berjalan di komputer ini.",
    items: [
      { id: "memory", site: "modelcontextprotocol.io", name: "Memory", by: "Model Context Protocol", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] }, hue: 175, desc: "Catatan pengetahuan berbentuk graf yang bertahan antar sesi." },
      { id: "sequential-thinking", site: "modelcontextprotocol.io", name: "Sequential Thinking", by: "Model Context Protocol", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-sequential-thinking"] }, hue: 95, desc: "Memecah masalah rumit menjadi langkah pemikiran yang bisa direvisi." },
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

/** Alamat logo: foto profil GitHub pemilik repo, atau ikon situs resmi lewat layanan ikon Google. */
export function logoUrl(e: Pick<CatalogEntry, "site" | "github">): string | undefined {
  if (e.github) return `https://github.com/${encodeURIComponent(e.github)}.png?size=96`;
  if (e.site) return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(e.site)}&sz=64`;
  return undefined;
}
