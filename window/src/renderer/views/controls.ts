/** Small controls of the settings pages. */
import { div } from "./dom";
import { rovingIndex } from "./picker";

/** A choice of a few words side by side. `host` keeps its own label. */
export function segments<T extends string>(host: HTMLElement, options: readonly (readonly [T, string])[], value: T, pick: (value: T) => void): HTMLElement {
  host.classList.add("segments");
  host.setAttribute("role", "radiogroup");
  const all = options.map(([id, label]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    if (host.id) b.id = `${host.id}-${id}`;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(id === value));
    b.tabIndex = id === value ? 0 : -1;
    b.addEventListener("click", () => {
      if (b.getAttribute("aria-checked") === "true") return;
      for (const other of all) {
        other.setAttribute("aria-checked", String(other === b));
        other.tabIndex = other === b ? 0 : -1;
      }
      pick(id);
    });
    return b;
  });
  host.onkeydown = (ev) => {
    if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"].includes(ev.key)) return;
    ev.preventDefault();
    const next = all[rovingIndex(all.length, all.indexOf(document.activeElement as HTMLButtonElement), ev.key)];
    next?.focus();
    next?.click();
  };
  const focused = host.contains(document.activeElement);
  host.replaceChildren(...all);
  if (focused) all.find((b) => b.tabIndex === 0)?.focus({ preventScroll: true });
  return host;
}

export function switchBox(id: string, label: string, on: boolean, change: (on: boolean) => void): HTMLInputElement {
  const box = document.createElement("input");
  box.type = "checkbox";
  box.id = id;
  box.className = "switch";
  box.setAttribute("role", "switch");
  box.setAttribute("aria-label", label);
  box.checked = on;
  box.addEventListener("change", () => change(box.checked));
  return box;
}

/** One setting: its name and a line about it on the left, the control on the right. */
export function settingRow(name: string, about: string, control: HTMLElement | null, controlId?: string): { row: HTMLElement; about: HTMLElement } {
  const row = div("set-row");
  const text = div("set-text");
  const title = document.createElement(controlId ? "label" : "span");
  title.className = "set-name";
  title.textContent = name;
  if (controlId) title.setAttribute("for", controlId);
  const sub = div("set-sub", about);
  text.append(title, sub);
  row.append(text);
  if (control) row.append(control);
  return { row, about: sub };
}
