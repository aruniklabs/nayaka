import type { PermissionOptionView, SessionState } from "../../shared/types";

export type LaneId = "needs" | "working" | "review" | "done";
export type CardState = "permission" | "held" | "error" | "failed" | "working" | "review" | "done";
export type StatusTone = "accent" | "warn" | "error" | "review" | "neutral";

export interface SessionPermission {
  requestId: string;
  title: string;
  options: PermissionOptionView[];
  /** Group member id that asked, when the session is a group. */
  member?: string;
}

export interface SessionHeld {
  id: number;
  text: string;
}

/** The session data that Board and Agent grid need. Holds no DOM elements. */
export interface SessionViewInput {
  key: string;
  title: string;
  agentName: string;
  agentId: string;
  folder: string;
  state: SessionState;
  lastAt: number;
  createdAt?: number;
  archived?: boolean;
  pinned?: boolean;
  branch?: string;
  permission?: SessionPermission;
  held?: SessionHeld;
  error?: string;
  /** The last prompt failed, the agent is still ready. */
  failed?: string;
  changedFiles?: number;
  progress?: { step: number; total: number };
  cost?: string;
  logs?: string[];
  /** Saved session whose history has not been loaded in this run. */
  saved?: boolean;
  turn?: number;
}

export interface CardModel {
  key: string;
  title: string;
  meta: string;
  lane: LaneId;
  state: CardState;
  status: string;
  tone: StatusTone;
  agentName: string;
  folder: string;
  branch?: string;
  command?: string;
  prompt?: string;
  detail?: string;
  progress?: { step: number; total: number };
  changedFiles?: number;
  permission?: SessionPermission;
  allowOptionId?: string;
  denyOptionId?: string;
  heldId?: number;
  error?: string;
  age: string;
  pinned: boolean;
}

export interface TileModel extends CardModel {
  logs: string[];
  saved: boolean;
  live: boolean;
  cost?: string;
  turn?: number;
}

export const LANES: { id: LaneId; title: string; empty: string }[] = [
  { id: "needs", title: "Needs you", empty: "Nothing is waiting on you." },
  { id: "working", title: "Working", empty: "No agent is working right now." },
  { id: "review", title: "In review", empty: "Nothing is ready to review." },
  { id: "done", title: "Done", empty: "Sessions with nothing left to do collect here." },
];

/** One place for the priority rules: a session may only be in one lane. */
/** The agent is on for this turn, also while it waits for permission. */
export function isLive(input: Pick<SessionViewInput, "state">): boolean {
  return input.state === "starting" || input.state === "busy";
}

export function sessionToLane(input: SessionViewInput): LaneId {
  if (input.permission || input.held || input.error || input.state === "error" || input.state === "needs_auth") {
    return "needs";
  }
  if (isLive(input)) return "working";
  if (input.failed) return "needs";
  if ((input.changedFiles ?? 0) > 0) return "review";
  return "done";
}

function ageLabel(at: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function permissionChoices(options: PermissionOptionView[]): { allow?: PermissionOptionView; deny?: PermissionOptionView } {
  const allow = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind.startsWith("allow"));
  const deny = options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind.startsWith("reject"));
  return { allow, deny };
}

function stateOf(input: SessionViewInput, lane: LaneId): CardState {
  if (input.permission) return "permission";
  if (input.held) return "held";
  if (input.error || input.state === "error" || input.state === "needs_auth") return "error";
  if (lane === "needs") return "failed";
  if (lane === "working") return "working";
  if (lane === "review") return "review";
  return "done";
}

/** One word per state, for every place that shows a session. */
export const STATE_LABEL: Record<CardState, string> = {
  permission: "Needs approval",
  held: "Prompt interrupted",
  error: "Could not continue",
  failed: "Prompt failed",
  working: "Working",
  review: "In review",
  done: "Done",
};

/** Status of a session. Without the step count, for the table and the sidebar. */
export function sessionStatus(input: SessionViewInput): { status: string; tone: StatusTone } {
  const state = stateOf(input, sessionToLane(input));
  const { status, tone } = statusOf(input, state);
  return { status: state === "working" ? STATE_LABEL.working : status, tone };
}

function statusOf(input: SessionViewInput, state: CardState): { status: string; tone: StatusTone; detail?: string } {
  switch (state) {
    case "permission":
      return { status: STATE_LABEL.permission, tone: "warn" };
    case "held":
      return { status: STATE_LABEL.held, tone: "warn", detail: "It stopped while running, so part of the work may be done. Resend or cancel." };
    case "error":
      return {
        status: input.state === "needs_auth" ? "Needs sign in" : STATE_LABEL.error,
        tone: "error",
        detail: input.error,
      };
    case "failed":
      return { status: STATE_LABEL.failed, tone: "error", detail: input.failed };
    case "working":
      return {
        status: input.progress ? `Step ${input.progress.step} of ${input.progress.total}` : STATE_LABEL.working,
        tone: "accent",
      };
    case "review":
      return {
        status: STATE_LABEL.review,
        tone: "review",
        detail: `${input.changedFiles ?? 0} ${input.changedFiles === 1 ? "file" : "files"} changed`,
      };
    case "done":
      return { status: STATE_LABEL.done, tone: "neutral" };
  }
}

export function toCard(input: SessionViewInput, now = Date.now()): CardModel {
  const lane = sessionToLane(input);
  const state = stateOf(input, lane);
  const { status, tone, detail } = statusOf(input, state);
  const choices = input.permission ? permissionChoices(input.permission.options) : {};
  const parts = [input.agentName, input.branch ?? input.folder, ageLabel(input.lastAt, now)].filter(Boolean);
  return {
    key: input.key,
    title: input.title || input.agentName,
    meta: parts.join(" · "),
    lane,
    state,
    status,
    tone,
    agentName: input.agentName,
    folder: input.folder,
    branch: input.branch,
    command: input.permission?.title,
    prompt: input.held?.text,
    detail,
    progress: input.progress,
    changedFiles: input.changedFiles,
    permission: input.permission,
    allowOptionId: choices.allow?.optionId,
    denyOptionId: choices.deny?.optionId,
    heldId: input.held?.id,
    error: input.error,
    age: ageLabel(input.lastAt, now),
    pinned: !!input.pinned,
  };
}

export function toTile(input: SessionViewInput, now = Date.now()): TileModel {
  return {
    ...toCard(input, now),
    live: isLive(input),
    logs: (input.logs ?? []).slice(-5),
    saved: !!input.saved,
    cost: input.cost,
    turn: input.turn,
  };
}
