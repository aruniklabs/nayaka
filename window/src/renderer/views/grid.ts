import type { BoardActions } from "./board";
import type { TileModel } from "./model";
import { button, div, ensureFoot, ensureHead, openLink, raw } from "./dom";

function logText(tile: TileModel, lines: string[]): string {
  if (lines.length) return lines.join("\n");
  return tile.saved ? "Open the session to see its output." : "No output yet.";
}

function renderTile(tile: TileModel, actions: BoardActions): HTMLElement {
  const node = document.createElement("article");
  node.className = "mc-tile";
  node.dataset.state = tile.state === "failed" ? "error" : tile.state;
  node.dataset.key = tile.key;

  const head = div("mc-tile-head");
  const who = div("mc-tile-who");
  who.append(div("mc-tile-agent", tile.agentName), div("mc-tile-title", tile.title));
  const pill = div("mc-pill", tile.status);
  pill.dataset.tone = tile.tone;
  head.append(who, pill);
  node.append(head);

  const log = document.createElement("pre");
  log.className = "mc-log";
  log.textContent = logText(tile, tile.logs);
  node.append(log);

  if (tile.command) node.append(raw(div("mc-cmd", tile.command)));
  if (tile.prompt) node.append(raw(div("mc-cmd mc-prompt", tile.prompt)));
  if (tile.state === "working" && tile.progress && tile.progress.total > 0) {
    const total = Math.max(1, tile.progress.total);
    const bar = div("mc-progress");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", String(total));
    bar.setAttribute("aria-valuenow", String(tile.progress.step));
    const fill = document.createElement("span");
    fill.style.width = `${Math.round(Math.max(0, Math.min(1, tile.progress.step / total)) * 100)}%`;
    bar.append(fill);
    node.append(bar);
  }

  const foot = div("mc-tile-foot");
  const facts = div("mc-meta");
  facts.textContent = [tile.cost, tile.turn ? `turn ${tile.turn}` : undefined, tile.age].filter(Boolean).join(" · ");
  foot.append(facts);

  const actionRow = div("mc-actions");
  if (tile.state === "permission" && tile.permission) {
    const requestId = tile.permission.requestId;
    if (tile.allowOptionId) {
      actionRow.append(button("Allow once", true, () => actions.allow(tile.key, requestId, tile.allowOptionId!)));
    }
    if (tile.denyOptionId) {
      actionRow.append(button("Deny", false, () => actions.deny(tile.key, requestId, tile.denyOptionId ?? null)));
    }
  } else if (tile.state === "held" && tile.heldId !== undefined) {
    actionRow.append(
      button("Cancel", false, () => actions.cancelHeld(tile.key, tile.heldId!)),
      button("Resend", false, () => actions.resend(tile.key, tile.heldId!)),
    );
  } else if (tile.state === "error") {
    actionRow.append(button("Retry", false, () => actions.retry(tile.key)));
  }
  actionRow.append(openLink("Open session", () => actions.open(tile.key)));
  foot.append(actionRow);
  node.append(foot);
  return node;
}

export type GridLayout = "tiles" | "terminal";

/** Terminal layout (Stitch terminal grid): one mono pane per session, inline question on blocked panes. */
function renderTerm(tile: TileModel, actions: BoardActions): HTMLElement {
  const node = div("mc-term");
  node.dataset.state = tile.state === "failed" ? "error" : tile.state;
  node.dataset.key = tile.key;
  const head = div("mc-term-head");
  head.append(raw(div("", [tile.agentName, tile.title !== tile.agentName ? tile.title : ""].filter(Boolean).join(" · "))), div("", tile.state === "permission" || tile.state === "held" ? "needs you" : tile.status.toLowerCase()));
  head.addEventListener("dblclick", () => actions.open(tile.key));
  head.title = "Double-click to open the session";
  const log = document.createElement("pre");
  log.className = "mc-log";
  log.textContent = logText(tile, tile.logs.slice(-12));
  node.append(head, log);
  if (tile.state === "permission" && tile.permission) {
    const requestId = tile.permission.requestId;
    const ask = div("mc-term-ask");
    ask.tabIndex = 0;
    ask.setAttribute("role", "group");
    ask.setAttribute("aria-label", "Permission request. Enter allows once, Escape denies");
    ask.append(raw(div("", tile.command ? `Allow ${tile.command}?` : tile.status)), div("", "Enter allow · Esc deny"));
    ask.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && tile.allowOptionId) actions.allow(tile.key, requestId, tile.allowOptionId);
      else if (event.key === "Escape") actions.deny(tile.key, requestId, tile.denyOptionId ?? null);
      else return;
      event.preventDefault();
    });
    node.append(ask);
  } else if (tile.state === "held" && tile.prompt) {
    const ask = div("mc-term-ask");
    ask.append(raw(div("", `Interrupted: ${tile.prompt}`)), openLink("Open", () => actions.open(tile.key)));
    node.append(ask);
  }
  return node;
}

/** Menggambar Agent grid. Header, wadah .mc-grid, dan bilah kunci milik shell dipakai ulang. */
export function renderGrid(host: HTMLElement, tiles: TileModel[], actions: BoardActions, layout: GridLayout = "tiles", setLayout?: (layout: GridLayout) => void): void {
  let body = host.querySelector<HTMLElement>(".mc-grid-body");
  if (!body) {
    body = div("mc-grid-body");
    host.append(body);
  }

  const viewHead = ensureHead(host, "Agent grid");
  const live = tiles.filter((tile) => tile.live).length;
  viewHead.sub.textContent = `${tiles.length} ${tiles.length === 1 ? "session" : "sessions"} · ${live} live`;
  const head = host.querySelector<HTMLElement>(".mc-head");
  let seg = head?.querySelector<HTMLElement>(".mc-seg");
  if (head && !seg && setLayout) {
    seg = div("mc-seg");
    seg.setAttribute("role", "radiogroup");
    seg.setAttribute("aria-label", "Grid layout");
    for (const [value, label] of [["tiles", "Tiles"], ["terminal", "Terminal"]] as const) {
      const b = button(label, false, () => setLayout(value));
      b.setAttribute("role", "radio");
      b.dataset.layout = value;
      seg.append(b);
    }
    head.append(seg);
  }
  for (const b of seg?.querySelectorAll<HTMLElement>("[data-layout]") ?? []) b.setAttribute("aria-checked", String(b.dataset.layout === layout));
  if (head && actions.showSidebar && !head.querySelector(".mc-show-sidebar")) {
    const peek = button("Sessions", false, () => actions.showSidebar?.());
    peek.classList.add("mc-show-sidebar");
    peek.setAttribute("aria-controls", "sidebar");
    head.append(peek);
  }

  ensureFoot(host);

  if (!tiles.length) {
    body.replaceChildren(div("mc-grid", ""));
    body.firstElementChild!.append(div("mc-grid-empty", "No agent sessions yet. Start one to see it here."));
    return;
  }
  const wrap = div(layout === "terminal" ? "mc-term-grid" : "mc-grid");
  for (const tile of tiles) wrap.append(layout === "terminal" ? renderTerm(tile, actions) : renderTile(tile, actions));
  body.replaceChildren(wrap);
}
