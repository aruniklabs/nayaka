// Search in the terminal history: the button in the corner of the terminal, or Ctrl+Shift+F.
import { SearchAddon } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";
import { keyText, modKey } from "./keys";

export function termSearch(xterm: Terminal, host: HTMLElement): void {
  const search = new SearchAddon();
  xterm.loadAddon(search);
  const button = (label: string, text: string, onClick: () => void) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ghost small";
    b.textContent = text;
    b.title = label;
    b.setAttribute("aria-label", label);
    b.addEventListener("click", onClick);
    return b;
  };
  const input = document.createElement("input");
  input.type = "search";
  input.placeholder = "Search terminal";
  input.setAttribute("aria-label", "Search terminal");
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  const find = (back: boolean) => {
    const found = !input.value || (back ? search.findPrevious(input.value) : search.findNext(input.value));
    status.textContent = found ? "" : "Not found";
  };
  const bar = document.createElement("div");
  bar.className = "term-search";
  bar.hidden = true;
  const show = (on: boolean) => {
    bar.hidden = !on;
    toggle.hidden = on;
    if (on) {
      input.focus();
      input.select();
    } else {
      search.clearDecorations();
      xterm.clearSelection();
      xterm.focus();
    }
  };
  const toggle = button(keyText("Search terminal (Ctrl+Shift+F)"), "Search", () => show(true));
  toggle.classList.add("term-search-toggle");
  // The search starts at the newest lines.
  input.addEventListener("input", () => find(true));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") find(!e.shiftKey);
    else if (e.key === "Escape") show(false);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  bar.append(input, status, button("Previous match", "↑", () => find(true)), button("Next match", "↓", () => find(false)), button("Close search", "✕", () => show(false)));
  host.append(toggle, bar);
  xterm.attachCustomKeyEventHandler((e) => {
    if (!(modKey(e) && e.shiftKey && e.key.toLowerCase() === "f")) return true;
    if (e.type === "keydown") {
      e.preventDefault();
      e.stopPropagation();
      show(true);
    }
    return false;
  });
}
