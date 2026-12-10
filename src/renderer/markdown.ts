import { Lexer, type Token, type Tokens } from "marked";

// Mengubah markdown dari agent menjadi elemen DOM.
// marked hanya dipakai untuk MEMBACA struktur (lexer); elemen dibuat sendiri dengan
// createElement + textContent, jadi HTML mentah dari agent tidak pernah dijalankan.

type LinkHandler = (href: string) => void;

function inline(tokens: Token[] | undefined, parent: HTMLElement, onLink: LinkHandler): void {
  for (const t of tokens ?? []) parent.append(inlineNode(t, onLink));
}

function inlineNode(t: Token, onLink: LinkHandler): Node {
  switch (t.type) {
    case "strong": {
      const el = document.createElement("strong");
      inline((t as Tokens.Strong).tokens, el, onLink);
      return el;
    }
    case "em": {
      const el = document.createElement("em");
      inline((t as Tokens.Em).tokens, el, onLink);
      return el;
    }
    case "del": {
      const el = document.createElement("del");
      inline((t as Tokens.Del).tokens, el, onLink);
      return el;
    }
    case "codespan": {
      const el = document.createElement("code");
      el.textContent = (t as Tokens.Codespan).text;
      return el;
    }
    case "br":
      return document.createElement("br");
    case "link": {
      const link = t as Tokens.Link;
      const el = document.createElement("a");
      el.href = "#";
      el.title = link.href;
      inline(link.tokens, el, onLink);
      el.addEventListener("click", (ev) => {
        ev.preventDefault();
        onLink(link.href);
      });
      return el;
    }
    case "text": {
      const text = t as Tokens.Text;
      if (text.tokens?.length) {
        const span = document.createElement("span");
        inline(text.tokens, span, onLink);
        return span;
      }
      return document.createTextNode(text.text);
    }
    default:
      // Gambar, HTML mentah, dsb. ditampilkan sebagai teks apa adanya.
      return document.createTextNode("raw" in t ? String(t.raw) : "");
  }
}

function block(t: Token, onLink: LinkHandler): Node | null {
  switch (t.type) {
    case "space":
      return null;
    case "paragraph": {
      const el = document.createElement("p");
      inline((t as Tokens.Paragraph).tokens, el, onLink);
      return el;
    }
    case "heading": {
      const h = t as Tokens.Heading;
      const el = document.createElement(`h${Math.min(Math.max(h.depth + 2, 3), 6)}`);
      inline(h.tokens, el, onLink);
      return el;
    }
    case "code": {
      const c = t as Tokens.Code;
      const wrap = document.createElement("div");
      wrap.className = "code-block";
      const pre = document.createElement("pre");
      if (c.lang) {
        const lang = document.createElement("div");
        lang.className = "code-lang";
        lang.textContent = c.lang;
        wrap.append(lang);
        if (/^html?$/i.test(c.lang.trim())) lang.append(htmlPreviewToggle(wrap, pre, c.text));
      }
      const code = document.createElement("code");
      code.textContent = c.text;
      pre.append(code);
      wrap.append(pre);
      return wrap;
    }
    case "blockquote": {
      const el = document.createElement("blockquote");
      for (const child of (t as Tokens.Blockquote).tokens) {
        const n = block(child, onLink);
        if (n) el.append(n);
      }
      return el;
    }
    case "list": {
      const list = t as Tokens.List;
      const el = document.createElement(list.ordered ? "ol" : "ul");
      if (list.ordered && typeof list.start === "number" && list.start !== 1) (el as HTMLOListElement).start = list.start;
      for (const item of list.items) {
        const li = document.createElement("li");
        if (item.task) li.textContent = item.checked ? "☑ " : "☐ ";
        for (const child of item.tokens) {
          // Daftar "rapat": isinya token text, bukan paragraph.
          const n = child.type === "text" ? inlineNode(child, onLink) : block(child, onLink);
          if (n) li.append(n);
        }
        el.append(li);
      }
      return el;
    }
    case "table": {
      const tb = t as Tokens.Table;
      const wrap = document.createElement("div");
      wrap.className = "table-wrap";
      const table = document.createElement("table");
      const thead = table.createTHead().insertRow();
      for (const cell of tb.header) {
        const th = document.createElement("th");
        inline(cell.tokens, th, onLink);
        thead.append(th);
      }
      const tbody = table.createTBody();
      for (const row of tb.rows) {
        const tr = tbody.insertRow();
        for (const cell of row) inline(cell.tokens, tr.insertCell(), onLink);
      }
      wrap.append(table);
      return wrap;
    }
    case "hr":
      return document.createElement("hr");
    default: {
      const p = document.createElement("p");
      p.textContent = "raw" in t ? String(t.raw) : "";
      return p;
    }
  }
}

export function renderMarkdown(target: HTMLElement, source: string, onLink: LinkHandler): void {
  const nodes: Node[] = [];
  for (const t of Lexer.lex(source, { gfm: true })) {
    const n = block(t, onLink);
    if (n) nodes.push(n);
  }
  target.replaceChildren(...nodes);
}

/**
 * Tombol "Lihat hasil" untuk blok kode HTML: menampilkan HTML-nya di bingkai terisolasi (sandbox tanpa izin apa pun,
 * jadi skrip, formulir, dan tautan tidak berjalan). Cocok untuk melihat tata letak dan gaya.
 */
function htmlPreviewToggle(wrap: HTMLElement, pre: HTMLElement, html: string): HTMLElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "code-preview-btn";
  btn.textContent = "Lihat hasil";
  let frame: HTMLIFrameElement | null = null;
  btn.addEventListener("click", () => {
    if (frame) {
      frame.remove();
      frame = null;
      pre.hidden = false;
      btn.textContent = "Lihat hasil";
      return;
    }
    frame = document.createElement("iframe");
    frame.className = "code-preview";
    frame.setAttribute("sandbox", "");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.title = "Pratinjau HTML";
    frame.srcdoc = html;
    pre.hidden = true;
    wrap.append(frame);
    btn.textContent = "Lihat kode";
  });
  return btn;
}
