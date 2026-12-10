import { EN } from "./i18n-en";

/**
 * Tampilan dua bahasa. Teks aplikasi ditulis dalam bahasa Indonesia; saat bahasa Inggris dipilih,
 * teks di layar diterjemahkan dari kamus (i18n-en.ts), termasuk elemen yang muncul belakangan.
 * Isi percakapan (pesanmu, jawaban agent, kode, terminal) tidak pernah diterjemahkan.
 */

export type Lang = "id" | "en";

let lang: Lang = readLang();

function readLang(): Lang {
  try {
    return localStorage.getItem("lang") === "en" ? "en" : "id";
  } catch {
    return "id";
  }
}

export function currentLang(): Lang {
  return lang;
}

/** Locale untuk tanggal dan angka. */
export function uiLocale(): string {
  return lang === "en" ? "en-US" : "id-ID";
}

interface Pattern {
  re: RegExp;
  out: string;
}

const exact = new Map<string, string>();
const patterns: Pattern[] = [];

for (const [id, en] of Object.entries(EN)) {
  if (!id.includes("{}")) {
    exact.set(id, en);
    continue;
  }
  const re = new RegExp(`^${id.split("{}").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("([\\s\\S]+?)")}$`);
  patterns.push({ re, out: en });
}
// Pola yang lebih panjang dicoba dulu supaya yang lebih khusus menang.
patterns.sort((a, b) => b.re.source.length - a.re.source.length);

/** Menerjemahkan satu teks (tanpa spasi di awal/akhir). Hasilnya teks asli kalau tidak ada di kamus. */
function lookup(s: string): string {
  const hit = exact.get(s);
  if (hit !== undefined) return hit;
  for (const p of patterns) {
    const m = p.re.exec(s);
    if (m) return p.out.replace(/\{(\d+)\}/g, (_, i: string) => tr(m[Number(i) + 1] ?? ""));
  }
  return s;
}

/** Terjemahan untuk teks bahasa Indonesia sesuai bahasa yang dipilih. Spasi di awal/akhir dipertahankan. */
export function tr(s: string): string {
  if (lang === "id" || !s) return s;
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s)!;
  if (!m[2]) return s;
  // Teks dari HTML bisa terpotong baris; spasi berlebih dirapikan sebelum dicari di kamus.
  const key = m[2].replace(/\s+/g, " ");
  const out = lookup(key);
  return out === key ? s : `${m[1]}${out}${m[3]}`;
}

export const confirmT = (msg: string): boolean => window.confirm(tr(msg));
export const alertT = (msg: string): void => window.alert(tr(msg));

// ---------- Terjemahan isi layar ----------

/** Bagian yang tidak diterjemahkan: isi percakapan, kode, terminal, dan kolom isian. */
const SKIP = "[data-no-i18n], .md, .prose, .thought, .work-head, .tool .title, .plan-list li > span:last-child, pre, code, .xterm, script, style, .diff-table, .session-title, .s-title, .who-name, .log-pane, kbd";
const ATTRS = ["placeholder", "title", "aria-label"] as const;

/** Teks asli (bahasa Indonesia) dari node yang sudah diterjemahkan, untuk kembali ke bahasa Indonesia. */
const originals: { node: WeakRef<Node>; attr?: string; text: string }[] = [];

function skip(el: Element | null): boolean {
  return !!el?.closest(SKIP);
}

function translateTextNode(n: Text): void {
  const v = n.nodeValue ?? "";
  if (!/[A-Za-z]/.test(v) || skip(n.parentElement)) return;
  const out = tr(v);
  if (out !== v) {
    originals.push({ node: new WeakRef(n), text: v });
    n.nodeValue = out;
  }
}

function translateAttrs(e: Element): void {
  if (skip(e)) return;
  for (const a of ATTRS) {
    const v = e.getAttribute(a);
    if (!v) continue;
    const out = tr(v);
    if (out !== v) {
      originals.push({ node: new WeakRef(e), attr: a, text: v });
      e.setAttribute(a, out);
    }
  }
}

function translateTree(root: Node): void {
  if (lang === "id") return;
  if (root.nodeType === Node.TEXT_NODE) {
    translateTextNode(root as Text);
    return;
  }
  if (!(root instanceof Element) && !(root instanceof DocumentFragment)) return;
  if (root instanceof Element) {
    if (skip(root)) return;
    translateAttrs(root);
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (n) => (n instanceof Element && n.matches(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) translateTextNode(n as Text);
    else translateAttrs(n as Element);
  }
}

let applying = false;
const observer = new MutationObserver((records) => {
  if (applying || lang === "id") return;
  applying = true;
  try {
    for (const r of records) {
      if (r.type === "childList") r.addedNodes.forEach(translateTree);
      else if (r.type === "characterData") translateTextNode(r.target as Text);
      else if (r.type === "attributes" && r.target instanceof Element) translateAttrs(r.target);
    }
  } finally {
    applying = false;
  }
  if (originals.length > 20_000) prune();
});

function prune(): void {
  for (let i = originals.length - 1; i >= 0; i--) {
    const n = originals[i].node.deref();
    if (!n || !n.isConnected) originals.splice(i, 1);
  }
}

/** Mulai menerjemahkan layar sesuai bahasa yang dipilih. Dipanggil sekali saat aplikasi dibuka. */
export function startI18n(): void {
  document.documentElement.lang = lang;
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: [...ATTRS] });
  applying = true;
  translateTree(document.body);
  applying = false;
}

/** Mengganti bahasa tanpa membuka ulang aplikasi. */
export function setLang(next: Lang): void {
  if (next === lang) return;
  try {
    localStorage.setItem("lang", next);
  } catch {
    // penyimpanan tidak tersedia; bahasa hanya berlaku sampai aplikasi ditutup
  }
  applying = true;
  try {
    // Kembalikan dulu semua teks ke bahasa Indonesia.
    for (let i = originals.length - 1; i >= 0; i--) {
      const o = originals[i];
      const n = o.node.deref();
      if (!n) continue;
      if (o.attr && n instanceof Element) n.setAttribute(o.attr, o.text);
      else if (!o.attr) n.nodeValue = o.text;
    }
    originals.length = 0;
    lang = next;
    document.documentElement.lang = lang;
    translateTree(document.body);
  } finally {
    applying = false;
  }
}
