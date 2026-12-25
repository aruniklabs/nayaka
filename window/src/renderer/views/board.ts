import { LANES, type CardModel } from "./model";
import { button, div, ensureFoot, ensureHead, openLink, raw } from "./dom";

export interface BoardActions {
  allow(key: string, requestId: string, optionId: string): void;
  deny(key: string, requestId: string, optionId: string | null): void;
  resend(key: string, itemId: number): void;
  cancelHeld(key: string, itemId: number): void;
  retry(key: string): void;
  open(key: string): void;
  /** Narrow window: show the folded session sidebar. */
  showSidebar?(): void;
  /** Opens the form for a new session. */
  start?(): void;
}

function renderCard(card: CardModel, actions: BoardActions): HTMLElement {
  const node = document.createElement("article");
  node.className = "mc-card";
  node.dataset.state = card.state === "failed" ? "error" : card.state;
  node.dataset.key = card.key;

  node.append(div("mc-card-title", card.title), raw(div("mc-meta", card.meta)));

  const status = div("mc-status", card.status);
  status.dataset.tone = card.tone;
  node.append(status);

  if (card.command) node.append(raw(div("mc-cmd", card.command)));
  if (card.prompt) node.append(raw(div("mc-cmd mc-prompt", card.prompt)));
  if (card.detail) node.append(div("mc-detail", card.detail));

  if (card.state === "working" && card.progress && card.progress.total > 0) {
    const total = Math.max(1, card.progress.total);
    const ratio = Math.max(0, Math.min(1, card.progress.step / total));
    const bar = div("mc-progress");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", String(total));
    bar.setAttribute("aria-valuenow", String(card.progress.step));
    const fill = document.createElement("span");
    fill.style.width = `${Math.round(ratio * 100)}%`;
    bar.append(fill);
    node.append(bar);
  }

  const actionRow = div("mc-actions");
  if (card.state === "permission" && card.permission) {
    const requestId = card.permission.requestId;
    if (card.allowOptionId) {
      actionRow.append(button("Allow once", true, () => actions.allow(card.key, requestId, card.allowOptionId!)));
    }
    if (card.denyOptionId) {
      actionRow.append(button("Deny", false, () => actions.deny(card.key, requestId, card.denyOptionId ?? null)));
    }
    actionRow.append(openLink("Open", () => actions.open(card.key)));
  } else if (card.state === "held" && card.heldId !== undefined) {
    actionRow.append(
      button("Cancel", false, () => actions.cancelHeld(card.key, card.heldId!)),
      button("Resend", false, () => actions.resend(card.key, card.heldId!)),
      openLink("Open", () => actions.open(card.key)),
    );
  } else if (card.state === "error") {
    actionRow.append(button("Retry", false, () => actions.retry(card.key)), openLink("Open", () => actions.open(card.key)));
  } else {
    actionRow.append(openLink("Open", () => actions.open(card.key)));
  }
  node.append(actionRow);
  return node;
}

/** Draws the Board. The header and the .mc-lanes container of the shell are used again. */
export function renderBoard(host: HTMLElement, cards: CardModel[], actions: BoardActions): void {
  let lanes = host.querySelector<HTMLElement>(".mc-lanes");
  if (!lanes) {
    let body = host.querySelector<HTMLElement>(".mc-board-body");
    if (!body) {
      body = div("mc-board-body");
      host.append(body);
    }
    lanes = div("mc-lanes");
    body.append(lanes);
  }

  const viewHead = ensureHead(host, "Board");
  const head = host.querySelector<HTMLElement>(".mc-head");
  if (head && actions.showSidebar && !head.querySelector(".mc-show-sidebar")) {
    const peek = button("Sessions", false, () => actions.showSidebar?.());
    peek.classList.add("mc-show-sidebar");
    peek.setAttribute("aria-controls", "sidebar");
    head.append(peek);
  }
  const agents = new Set(cards.map((card) => card.agentName)).size;
  viewHead.sub.textContent = `${cards.length} ${cards.length === 1 ? "session" : "sessions"} across ${agents} ${agents === 1 ? "agent" : "agents"}`;

  const foot = ensureFoot(host);
  const needs = cards.filter((card) => card.lane === "needs").length;
  foot.note.textContent =
    needs > 0 ? `${needs} ${needs === 1 ? "session needs" : "sessions need"} you` : "Nothing needs you right now.";
  lanes.replaceChildren();
  for (const lane of LANES) {
    const section = document.createElement("section");
    section.className = "mc-lane";
    section.dataset.lane = lane.id;
    section.setAttribute("aria-label", lane.title);

    const head = div("mc-lane-head");
    const laneCards = cards.filter((card) => card.lane === lane.id);
    head.append(div("mc-lane-title", lane.title), div("mc-lane-count", laneCards.length ? String(laneCards.length) : ""));
    section.append(head);

    if (laneCards.length === 0) {
      section.dataset.empty = "";
      section.append(div("mc-lane-empty", lane.empty));
      if (lane.id === "working" && actions.start) section.append(openLink("Start a session", actions.start));
    } else {
      for (const card of laneCards) section.append(renderCard(card, actions));
    }
    if (lane.id === "done") {
      section.append(div("mc-history-note", "Older sessions are in the full history."));
    }
    lanes.append(section);
  }
}
