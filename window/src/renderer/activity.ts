import type { UiEvent } from "../shared/types";

/** The reason in a note "Prompt failed: ..." (in a group it starts with the agent's name); undefined for other notes. */
export function promptFailure(text: string): string | undefined {
  return /^(?:[^:\n]{1,60}: )?Prompt failed: ([\s\S]+)$/.exec(text)?.[1].trim();
}

// ACP exposes tool boundaries, but no server-side inference timer.
export class Activity {
  private tools = new Set<string>();
  private permissions = new Set<string>();
  private phase = "";
  private since = 0;
  private failure = "";
  private running = false;

  update(e: UiEvent, now: number) {
    if (e.kind === "state") {
      if (e.state === "busy" && !this.running) {
        this.running = true;
        this.failure = "";
      } else if (e.state !== "busy") {
        this.running = false;
        this.tools.clear();
        this.permissions.clear();
      }
    }
    const error = e.kind === "notice" && e.level === "error" ? e.text :
      e.kind === "state" && e.state === "error" ? e.detail : "";
    if (error && /quota|usage limit|weekly limit|rate.limit|\b429\b|insufficient.balance/i.test(error))
      this.failure = "Provider limit";
    else if (error && /provider|AI_APICallError|\b50[234]\b/i.test(error))
      this.failure = "Provider failed";
    if (this.running) {
      if (e.kind === "tool") {
        if (e.status === "completed" || e.status === "failed") this.tools.delete(e.toolCallId);
        else if (e.status === "pending" || e.status === "in_progress") this.tools.add(e.toolCallId);
      }
      if (e.kind === "permission") this.permissions.add(e.requestId);
      if (e.kind === "permission_closed") this.permissions.delete(e.requestId);
    }
    const phase = !this.running ? "" : this.permissions.size ? "Waiting for permission" : this.tools.size ? "Tool" : "Model";
    if (phase !== this.phase) {
      this.phase = phase;
      this.since = now;
    }
  }

  label(now: number) {
    const elapsed = this.phase && `${this.phase} ${Math.floor(Math.max(0, now - this.since) / 1000)}s`;
    return [elapsed, this.failure].filter(Boolean).join(" · ");
  }
  get failed() { return !!this.failure; }
}
