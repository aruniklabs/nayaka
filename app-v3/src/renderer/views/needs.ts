import { raw } from "./dom";

export type NeedItem = { id: string; title: string };
export type NeedActions = { openSession: (id: string) => void };

/** Renders the "Needs you" sidebar group: pending permissions, held prompts, recoverable errors. */
export function renderNeeds(host: HTMLElement, items: NeedItem[], actions: NeedActions): void {
  host.textContent = "";
  if (items.length === 0) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  const group = document.createElement("div");
  group.className = "mc-nav-group";
  const title = document.createElement("div");
  title.className = "mc-nav-title";
  title.append(document.createTextNode("Needs you"));
  const badge = document.createElement("span");
  badge.className = "attention-count";
  badge.textContent = String(items.length);
  title.append(badge);
  group.append(title);
  for (const item of items) {
    const row = document.createElement("div");
    // Own class: .mc-nav-item rows stay hidden until the nav binds them (views.css), which hid these.
    row.className = "mc-needs-item mc-status";
    row.setAttribute("data-tone", "warn");
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.title = item.title;
    raw(row);
    const text = document.createElement("span");
    text.textContent = item.title;
    row.append(text);
    row.addEventListener("click", () => actions.openSession(item.id));
    row.addEventListener("keydown", (event) => {
      const key = (event as KeyboardEvent).key;
      if (key === "Enter" || key === " ") {
        event.preventDefault();
        actions.openSession(item.id);
      }
    });
    group.append(row);
  }
  host.append(group);
}
