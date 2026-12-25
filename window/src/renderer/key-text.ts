import { IS_MAC, keyText } from "./keys";

/** Locale for dates and numbers. */
export function uiLocale(): string {
  return "en-US";
}

/** Text that stays as it is: conversations, code, terminals, names, and everything marked by raw(). */
const SKIP = "[data-raw], .md, .prose, .thought, .work-head, .tool .title, .plan-list li > span:last-child, pre, code, .xterm, script, style, .diff-table, .session-title, .s-title, .who-name, .mc-cell-title, .mc-card-title, .mc-tile-title, .log-pane, bdi, kbd";
const ATTRS = ["placeholder", "title", "aria-label"];

function fixText(n: Text): void {
  const v = n.nodeValue ?? "";
  if (!v.includes("Ctrl") || n.parentElement?.closest(SKIP)) return;
  const out = keyText(v);
  if (out !== v) n.nodeValue = out;
}

function fixAttrs(e: Element): void {
  if (e.closest(SKIP)) return;
  for (const a of ATTRS) {
    const v = e.getAttribute(a);
    const out = v && keyText(v);
    if (out && out !== v) e.setAttribute(a, out);
  }
}

function fixTree(root: Node): void {
  if (root instanceof Text) return fixText(root);
  if (!(root instanceof Element) || root.closest(SKIP)) return;
  fixAttrs(root);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (n) => (n instanceof Element && n.matches(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n instanceof Text) fixText(n);
    else fixAttrs(n as Element);
  }
}

/** On a Mac, shortcuts anywhere on the screen show Cmd instead of Ctrl. Called once when the app opens. */
export function startKeyText(): void {
  if (!IS_MAC) return;
  // The observer sees its own changes once more; keyText leaves them alone then.
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "childList") r.addedNodes.forEach(fixTree);
      else if (r.type === "characterData") fixText(r.target as Text);
      else fixAttrs(r.target as Element);
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  fixTree(document.body);
}
