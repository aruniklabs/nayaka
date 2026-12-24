import { EN } from "./i18n-en";
import { keyText } from "./keys";

/**
 * The app UI is English only. Source strings are still written in Indonesian and are mapped to
 * English through the dictionary (i18n-en.ts), including elements added later.
 * Conversation content (your prompts, agent replies, code, terminal) is never translated.
 */

/** Locale for dates and numbers. */
export function uiLocale(): string {
  return "en-US";
}

interface Pattern {
  re: RegExp;
  out: string;
  prefix: string;
  ord: number;
  /** Parts between quotes are names or text of the user and stay as they are. */
  quoted: boolean[];
}

const exact = new Map<string, string>();
const patterns: Pattern[] = [];

for (const [source, en] of Object.entries(EN)) {
  // tr() merapikan spasi sebelum mencari, jadi kunci kamus yang berbaris-baris dirapikan dengan cara yang sama.
  const id = source.replace(/\s+/g, " ");
  if (id !== source && id in EN) continue; // kunci satu baris yang sudah ada tetap dipakai
  if (!id.includes("{}")) {
    exact.set(id, en);
    continue;
  }
  const parts = id.split("{}");
  const re = new RegExp(`^${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("([\\s\\S]+?)")}$`);
  patterns.push({ re, out: en, prefix: parts[0], ord: 0, quoted: parts.slice(1).map((p, i) => /["“]$/.test(parts[i]) && /^["”]/.test(p)) });
}
// Pola yang lebih panjang dicoba dulu supaya yang lebih khusus menang.
patterns.sort((a, b) => b.re.source.length - a.re.source.length);
patterns.forEach((p, i) => { p.ord = i; });

const buckets = new Map<string, Pattern[]>();
const loose: Pattern[] = [];
for (const p of patterns) {
  if (!p.prefix) {
    loose.push(p);
    continue;
  }
  const bucket = buckets.get(p.prefix);
  if (bucket) bucket.push(p);
  else buckets.set(p.prefix, [p]);
}
// Awalan terpanjang di kamus: awalan teks yang lebih panjang dari ini tidak mungkin ada di buckets.
const maxPrefix = Math.max(0, ...[...buckets.keys()].map((k) => k.length));

const CACHE_LIMIT = 5000;
const cache = new Map<string, string>();

/** Menerjemahkan satu teks (tanpa spasi di awal/akhir). Hasilnya teks asli kalau tidak ada di kamus. */
function lookup(s: string): string {
  const cached = cache.get(s);
  if (cached !== undefined) return cached;
  let out = exact.get(s);
  if (out === undefined) {
    let candidates: Pattern[] | null = null;
    for (let i = 1, end = Math.min(s.length, maxPrefix); i <= end; i++) {
      const bucket = buckets.get(s.slice(0, i));
      if (bucket) (candidates ??= []).push(...bucket);
    }
    if (loose.length) (candidates ??= []).push(...loose);
    if (candidates) {
      if (candidates.length > 1) candidates.sort((a, b) => a.ord - b.ord);
      for (const p of candidates) {
        const m = p.re.exec(s);
        if (m) {
          out = p.out.replace(/\{(\d+)\}/g, (_, i: string) => {
            const part = m[Number(i) + 1] ?? "";
            return p.quoted[Number(i)] ? part : tr(part);
          });
          break;
        }
      }
    }
    if (out === undefined) out = s;
  }
  if (s.length <= 200) {
    if (cache.size >= CACHE_LIMIT) {
      const first = cache.keys().next();
      if (!first.done) cache.delete(first.value);
    }
    cache.set(s, out);
  }
  return out;
}

/** Terjemahan untuk teks bahasa Indonesia sesuai bahasa yang dipilih. Spasi di awal/akhir dipertahankan. */
export function tr(s: string): string {
  if (!s) return s;
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s)!;
  if (!m[2]) return s;
  // Teks dari HTML bisa terpotong baris; spasi berlebih dirapikan sebelum dicari di kamus.
  const key = m[2].replace(/\s+/g, " ");
  const out = lookup(key);
  return out === key ? s : `${m[1]}${out}${m[3]}`;
}

export const alertT = (msg: string): void => window.alert(tr(msg));

// ---------- Terjemahan isi layar ----------

/** Bagian yang tidak diterjemahkan: isi percakapan, kode, terminal, dan kolom isian. */
const SKIP = "[data-no-i18n], .md, .prose, .thought, .work-head, .tool .title, .plan-list li > span:last-child, pre, code, .xterm, script, style, .diff-table, .session-title, .s-title, .who-name, .mc-cell-title, .mc-card-title, .mc-tile-title, .log-pane, bdi, kbd";
const ATTRS = ["placeholder", "title", "aria-label"] as const;


function skip(el: Element | null): boolean {
  return !!el?.closest(SKIP);
}

function translateTextNode(n: Text): void {
  const v = n.nodeValue ?? "";
  if (!/[A-Za-z]/.test(v) || skip(n.parentElement)) return;
  const out = keyText(tr(v));
  if (out !== v) {
    n.nodeValue = out;
  }
}

function translateAttrs(e: Element): void {
  if (skip(e)) return;
  for (const a of ATTRS) {
    const v = e.getAttribute(a);
    if (!v) continue;
    const out = keyText(tr(v));
    if (out !== v) {
      e.setAttribute(a, out);
    }
  }
}

function translateTree(root: Node): void {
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
  if (applying) return;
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
});

/** Start translating the screen. Called once when the app opens. */
export function startI18n(): void {
  document.documentElement.lang = "en";
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: [...ATTRS] });
  applying = true;
  translateTree(document.body);
  applying = false;
}
