import type { GroupMemberView, SessionState } from "../../shared/types";
import { div } from "./dom";

/** One row of the Members panel: a group member plus whether it waits on the user. */
export interface MemberRow {
  member: GroupMemberView;
  /** An open permission question from this member. */
  needsPermission: boolean;
}

const STATUS: Record<SessionState, string> = {
  starting: "Starting",
  needs_auth: "Needs sign-in",
  ready: "Ready",
  busy: "Working",
  error: "Error",
  closed: "Closed",
};

export function memberStatus(row: MemberRow): string {
  return row.needsPermission ? "Needs permission" : STATUS[row.member.state];
}

function logoFor(agentId: string): HTMLSpanElement {
  const logo = document.createElement("span");
  logo.className = "logo";
  logo.dataset.agent = agentId.startsWith("acp:") ? "custom" : agentId;
  // Custom ACP agents have no mark yet: first letter of the id.
  if (agentId.startsWith("acp:")) logo.textContent = agentId.slice(4, 5).toUpperCase();
  logo.setAttribute("aria-hidden", "true");
  return logo;
}

/**
 * Members panel for a group session. Rows are a roving-tabindex list:
 * Up/Down/Home/End move focus, Enter calls `onOpen` (jump to that member's last message).
 */
export function renderMembers(rows: MemberRow[], onOpen?: (memberId: string) => void): HTMLDivElement {
  const panel = div("mc-members-panel");
  if (!rows.length) {
    panel.append(div("mc-member-empty", "No agents in this group"));
    return panel;
  }
  const list = document.createElement("ul");
  list.className = "mc-member-list";
  list.setAttribute("aria-label", "Group members");
  const items: HTMLLIElement[] = [];
  rows.forEach((row, i) => {
    const li = document.createElement("li");
    li.className = "mc-member-card";
    li.tabIndex = i === 0 ? 0 : -1;
    li.dataset.member = row.member.id;
    li.dataset.state = row.needsPermission ? "permission" : row.member.state;
    const status = memberStatus(row);
    const text = div("mc-member-text");
    text.append(div("mc-member-name", row.member.name), div("mc-member-status", status));
    if (row.member.worktree) text.append(div("mc-member-branch", row.member.worktree.branch));
    li.append(logoFor(row.member.agentId), text);
    li.setAttribute("aria-label", `${row.member.name}, ${status}`);
    items.push(li);
    list.append(li);
  });
  list.addEventListener("keydown", (e) => {
    const at = items.indexOf(document.activeElement as HTMLLIElement);
    if (at < 0) return;
    let next = at;
    if (e.key === "ArrowDown") next = Math.min(at + 1, items.length - 1);
    else if (e.key === "ArrowUp") next = Math.max(at - 1, 0);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onOpen?.(items[at].dataset.member!);
      return;
    } else return;
    e.preventDefault();
    items[at].tabIndex = -1;
    items[next].tabIndex = 0;
    items[next].focus();
  });
  list.addEventListener("click", (e) => {
    const li = (e.target as HTMLElement).closest<HTMLLIElement>(".mc-member-card");
    if (li) onOpen?.(li.dataset.member!);
  });
  panel.append(list);
  return panel;
}
