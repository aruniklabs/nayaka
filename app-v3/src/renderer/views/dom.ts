import { keyText } from "../keys";

export function div(className: string, text?: string): HTMLDivElement {
  const node = document.createElement("div");
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Marks text from the user or an agent (prompts, names, commands), so the dictionary never changes it. */
export function raw<T extends HTMLElement>(node: T): T {
  node.setAttribute("data-no-i18n", "");
  return node;
}

export function button(label: string, primary: boolean, run: () => void): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  if (primary) node.classList.add("primary");
  node.addEventListener("click", run);
  return node;
}

export function openLink(label: string, run: () => void): HTMLAnchorElement {
  const node = document.createElement("a");
  node.className = "mc-open";
  node.href = "#";
  node.textContent = label;
  node.addEventListener("click", (event) => {
    event.preventDefault();
    run();
  });
  return node;
}

export interface ViewHead {
  title: HTMLElement;
  sub: HTMLElement;
}

/** Memakai kembali kepala halaman milik shell; membuatnya kalau belum ada. */
export function ensureHead(host: HTMLElement, title: string): ViewHead {
  let head = host.querySelector<HTMLElement>(".mc-head");
  if (!head) {
    head = div("mc-head");
    const main = div("mc-head-main");
    const heading = document.createElement("h1");
    heading.className = "mc-title";
    heading.textContent = title;
    const sub = document.createElement("p");
    sub.className = "mc-sub";
    main.append(heading, sub);
    head.append(main);
    host.prepend(head);
  }
  return {
    title: head.querySelector<HTMLElement>(".mc-title") ?? document.createElement("h1"),
    sub: head.querySelector<HTMLElement>(".mc-sub") ?? document.createElement("p"),
  };
}

export function keysBar(): HTMLElement {
  const keys = div("mc-keys");
  for (const [keysText, label] of [
    ["Ctrl 1", "Board"],
    ["Ctrl 2", "Sessions"],
    ["Ctrl 3", "Agent grid"],
  ]) {
    const item = document.createElement("span");
    const kbd = document.createElement("kbd");
    kbd.textContent = keyText(keysText);
    item.append(kbd, document.createTextNode(label));
    keys.append(item);
  }
  return keys;
}

export interface ViewFoot {
  note: HTMLElement;
  keys: HTMLElement;
}

/** Memakai kembali kaki halaman milik shell; membuatnya kalau belum ada. */
export function ensureFoot(host: HTMLElement): ViewFoot {
  let foot = host.querySelector<HTMLElement>(".mc-foot");
  const existingKeys = host.querySelector<HTMLElement>(".mc-keys");
  if (!foot) {
    foot = div("mc-foot");
    const note = document.createElement("p");
    note.className = "mc-foot-note";
    foot.append(note, existingKeys ?? keysBar());
    host.append(foot);
  } else if (existingKeys && !foot.contains(existingKeys)) {
    foot.append(existingKeys);
  }
  return {
    note: foot.querySelector<HTMLElement>(".mc-foot-note") ?? document.createElement("p"),
    keys: foot.querySelector<HTMLElement>(".mc-keys") ?? keysBar(),
  };
}

export type ToastTone = "ok" | "warn" | "err" | "info";

/** Short feedback (Stitch states sheet). Position is inline because views.css styles only the toast itself. */
export function toast(text: string, tone: ToastTone = "info", action?: { label: string; run: () => void }, ms = 5000): HTMLElement {
  let stack = document.getElementById("mc-toasts");
  if (!stack) {
    stack = div("");
    stack.id = "mc-toasts";
    stack.setAttribute("role", "status");
    stack.setAttribute("aria-live", "polite");
    Object.assign(stack.style, { position: "fixed", right: "16px", bottom: "48px", zIndex: "1100", display: "flex", flexDirection: "column", gap: "8px", maxWidth: "min(420px, calc(100vw - 32px))" });
    document.body.append(stack);
  }
  const node = div("mc-toast");
  node.dataset.tone = tone;
  node.append(document.createElement("span"));
  node.firstElementChild!.textContent = text;
  if (action) {
    const b = button(action.label, false, () => {
      action.run();
      node.remove();
    });
    b.className = "mc-link";
    node.append(b);
  }
  stack.append(node);
  setTimeout(() => node.remove(), ms);
  return node;
}
