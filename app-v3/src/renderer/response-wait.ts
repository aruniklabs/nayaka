import type { UiEvent } from "../shared/types";

const WAIT_MS = 60_000;

interface MemberWait {
  lastActivity: number;
  tools: Map<string, string>;
  permissions: Set<string>;
}

export class ResponseWait {
  private working = new Map<string, MemberWait>();
  private cancelled = false;

  constructor(private readonly now = () => performance.now()) {}

  update(event: UiEvent, speaker = ""): void {
    if (event.kind === "state") {
      if (event.state !== "busy") {
        this.working.clear();
        this.cancelled = false;
      } else if (!this.cancelled) {
        this.start("");
      }
      return;
    }

    if (this.cancelled) return;
    if (event.kind === "group") {
      const busy = new Set(event.members.filter((member) => member.state === "busy").map((member) => member.id));
      for (const id of this.working.keys()) {
        if (!busy.has(id)) this.working.delete(id);
      }
      for (const id of busy) this.start(id);
      return;
    }

    const member = this.working.get(speaker);
    if (!member) return;
    switch (event.kind) {
      case "turn_end":
        this.working.delete(speaker);
        return;
      case "tool":
        member.tools.set(event.toolCallId, event.status ?? member.tools.get(event.toolCallId) ?? "pending");
        break;
      case "permission":
        member.permissions.add(event.requestId);
        break;
      case "permission_closed":
        member.permissions.delete(event.requestId);
        break;
      case "message":
        break;
      default:
        return;
    }
    member.lastActivity = this.now();
  }

  cancel(): void {
    this.working.clear();
    this.cancelled = true;
  }

  overdue(group: boolean): Map<string, number> {
    const waits = new Map<string, number>();
    const now = this.now();
    for (const [id, member] of this.working) {
      if (group !== !!id || member.permissions.size || [...member.tools.values()].some((status) => status === "pending" || status === "in_progress")) continue;
      const elapsed = now - member.lastActivity;
      if (elapsed >= WAIT_MS) waits.set(id, Math.floor(elapsed / 1000));
    }
    return waits;
  }

  private start(id: string): void {
    if (!this.working.has(id)) {
      this.working.set(id, { lastActivity: this.now(), tools: new Map(), permissions: new Set() });
    }
  }
}
