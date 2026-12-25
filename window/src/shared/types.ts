// Types shared by the main process and the window (renderer).
// The renderer never sees raw ACP messages: they all become UiEvents first.

/** The ACP agents that come with Nayaka. */
export type BuiltinAgentId = "claude" | "codex" | "antigravity" | "opencode" | "deepseek" | "pi";
/** An ACP agent added by the user: "acp:<name>", such as Qwen Code with the command "qwen --acp". */
export type CustomAcpId = `acp:${string}`;
export type AgentId = BuiltinAgentId | CustomAcpId;

export const MAX_MEMBERS = 6;

/** A terminal agent (PTY adapter): "term:<name>". */
export type TerminalId = `term:${string}`;

export interface RegistryAgentView {
  id: string;
  name: string;
  /** Without a version the agent is not in the registry: it comes from its own website. */
  version?: string;
  description?: string;
  website?: string;
  license?: string;
  authors?: string[];
  /** How to install it on this computer; null when there is nothing for this system. */
  method?: "binary" | "npx" | "uvx" | null;
  /** The site the program is downloaded from, e.g. "github.com". */
  from?: string | null;
  /** The logo as SVG text. */
  icon?: string;
  /** Installed: its version and its agent id in Nayaka. */
  installedVersion?: string;
  agentId?: string;
  /** Nayaka already comes with this agent (such as Claude Code). */
  builtinName?: string;
}

export interface AgentInfo {
  id: AgentId | TerminalId;
  name: string;
  /** "acp": a structured conversation over ACP. "terminal": the CLI program runs as it is in a terminal (PTY). */
  kind: "acp" | "terminal";
  /** A terminal agent added by the user (can be removed). */
  custom?: boolean;
  /** Installed from the ACP Registry: its registry id and version. */
  registry?: { id: string; version: string };
  /** The command that is run, for terminal agents. */
  command?: string;
  /** false when the agent is not installed (the package or its command is not found). */
  installed: boolean;
  /** How to install the agent, shown when it is not installed. */
  installHint: string;
  /** The official login command, shown when the agent asks for a login. */
  loginHint: string;
  /** ACP agent: its login command can run in a terminal inside the app. */
  canLogin?: boolean;

  // Settings > Agents. Only the Tauri app reports these.
  /** The logo as SVG text, for agents without one in the styles. */
  icon?: string;
  /** How the agent can work: as a chat, as its own program in a terminal, or both. */
  ways?: ("chat" | "cli")[];
  /** New sessions open in a terminal. */
  cli?: boolean;
  /** The program is here, but not yet the adapter that a chat needs. */
  chatMissing?: string;
  /** Not offered for new sessions. */
  off?: boolean;
  /** Works without asking. */
  full?: boolean;
  /** Full access also works in a terminal. */
  fullCli?: boolean;
  /** The command the user set instead of the one Nayaka finds. */
  ownCommand?: string;
  /** More arguments for the terminal. */
  args?: string;
  /** Names of the variables the agent gets. The values stay in the app. */
  env?: string[];
  canUpdate?: boolean;
  site?: string;
  /** Detected on this computer, not added by the user. */
  found?: boolean;
  /** Model and effort, known after the first chat. A null value: the agent decides. */
  options?: (Omit<ConfigOptionView, "currentValue"> & { currentValue: string | boolean | null })[];
}

export interface AgentPatch {
  off?: boolean;
  cli?: boolean;
  full?: boolean;
  command?: string;
  args?: string;
  /** null removes the variable. */
  env?: Record<string, string | null>;
}

export type UpdateMode = "off" | "remind" | "auto";

export interface AgentUpdate {
  id: string;
  name: string;
  from: string;
  to: string;
  /** Set when the agent comes from the ACP Registry. */
  registry: string | null;
  /** An open session uses it, so it was not updated by itself. */
  inUse?: boolean;
  error?: string;
}

/** What only the Tauri app can do. */
export interface AppApi {
  /** Opens the program of an agent in a terminal, in the folder or in a separate copy. */
  startCli(agentId: string, cwd: string, separate: boolean): Promise<StartResult>;
  /** Null puts everything back as it was at first. */
  setAgentSettings(agentId: string, patch: AgentPatch | null): Promise<AgentInfo[]>;
  /** Model or effort for new chats. Null: the agent decides. */
  setAgentDefault(agentId: string, optionId: string, value: string | boolean | null): Promise<AgentInfo[]>;
  /** Logos of the registry agents that were not downloaded yet. */
  agentIcons(fresh: boolean): Promise<Record<string, string>>;
  getAgentUpdates(): Promise<UpdateMode>;
  setAgentUpdates(mode: UpdateMode): Promise<void>;
  checkAgentUpdates(install: boolean): Promise<{ updates: AgentUpdate[]; done: AgentUpdate[] }>;
  /** Runs the update command of the agent in a terminal. */
  updateAgent(agentId: string): Promise<StartResult>;
  getDictation(): Promise<DictationView>;
  setDictation(patch: Partial<DictationSettings>): Promise<DictationView>;
  /** Starts the download; `onSpeechModel` tells how it goes. */
  downloadSpeechModel(id: string): Promise<DictationView>;
  /** Also throws away what is left of a download that failed. */
  cancelSpeechModel(id: string): Promise<DictationView>;
  deleteSpeechModel(id: string): Promise<DictationView>;
  /** Loads the speech model while the user still speaks. */
  prepareSpeech(): Promise<void>;
  /** Resolves when the microphone is on. */
  startRecording(): Promise<void>;
  /** Null: nothing is recorded. */
  recordingState(): Promise<RecordingState | null>;
  /** The words; empty when nobody spoke, null when the recording was too short to be meant. */
  finishRecording(): Promise<string | null>;
  cancelRecording(): Promise<void>;
  playSound(kind: "done" | "permission" | "error"): Promise<void>;
  /** Asks the voice service to read this. */
  loadReading(text: string): Promise<void>;
  /** Resolves when it is over: false when it was stopped. */
  playReading(): Promise<boolean>;
  stopReading(): Promise<void>;
  onSpeechModel(listener: (v: { id: string; done?: number; end?: boolean; error?: string | null }) => void): () => void;
}

export interface RecordingState {
  seconds: number;
  /** Loudness of the last tenth of a second. */
  level: number;
  /** Nothing loud enough for speech so far. */
  silent: boolean;
  /** The longest recording: the rest is not kept. */
  full: boolean;
}

/** What the shortcut does: auto = tap to start and stop, or hold it while talking. */
export type DictationMode = "auto" | "hold" | "toggle";

export interface DictationSettings {
  on: boolean;
  mode: DictationMode;
  /** "local": a speech model on this computer makes the text. */
  source: "local" | "cloud";
  model: string;
  /** Empty: found out. */
  language: string;
}

export interface SpeechModel {
  id: string;
  name: string;
  about: string;
  license: string;
  size: number;
  /** Seconds of speech per second on a laptop from 2020. */
  speed: number;
  /** Its page at the source. */
  source: string;
  /** Percent of errors in the FLEURS test; null when it was not measured. */
  languages: Record<string, number | null>;
  installed: boolean;
  loading: boolean;
  /** Bytes of the download that is running or failed. */
  done: number;
}

export interface DictationView extends DictationSettings {
  /** The chosen model is here, or the cloud service has a key. */
  ready: boolean;
  speech: { models: SpeechModel[]; problem: string | null };
}

export type SessionState =
  | "starting" // the agent process is starting + initialize
  | "needs_auth" // the agent asks for a login before the session is made
  | "ready" // the session is ready for a prompt
  | "busy" // working on a prompt
  | "error"
  | "closed";

export interface AuthMethodView {
  id: string;
  name: string;
  description?: string;
  /** "agent": the app can call authenticate. Otherwise: login in a terminal. */
  type: string;
}

export interface PermissionOptionView {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

/** One session setting of the agent (model, effort, permission mode, and so on). */
export interface ConfigOptionView {
  id: string;
  name: string;
  description?: string;
  /** "model", "thought_level" (effort), "mode", "speed", or another category of the agent. */
  category?: string;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options: { value: string; name: string; description?: string; group?: string }[];
}

/** Session settings the user chose, saved to use again when the session continues. The names are only for messages. */
export interface ConfigChoice {
  id: string;
  value: string | boolean;
  category?: string;
  name: string;
  valueName: string;
}

/** Tokens used by this session, added up from the answer to each prompt (when the agent sends them). */
export interface TokenUsageView {
  total: number;
  input: number;
  output: number;
  thought: number;
  cachedRead: number;
  cachedWrite: number;
  /** Number of messages with token data. */
  turns: number;
  last: { total: number; input: number; output: number };
}

export interface UsageView {
  /** Tokens now used in the context. */
  used: number;
  /** Size of the context window (tokens). */
  size: number;
  cost?: { amount: number; currency: string };
}

export type UiEvent =
  | { kind: "state"; state: SessionState; detail?: string }
  | { kind: "message"; role: "agent" | "thought" | "user"; text: string; attachments?: AttachmentView[]; steered?: boolean }
  /** Slash commands (/) the agent offers, such as /review or skills. */
  | { kind: "commands"; commands: { name: string; description: string; hint?: string }[] }
  /** Message n of this session started (for Edit and rerun). */
  | { kind: "turn_start"; turn: number }
  /** The conversation was rerun from message n; the agent no longer uses the messages after it. */
  | { kind: "rewind"; turn: number }
  /** The project action that runs in this session (null: none). */
  | { kind: "action"; name: string | null }
  /** The title, pin, or archive state of the session changed. */
  | { kind: "meta"; title?: string; pinned?: boolean; archived?: boolean }
  /** What the session can do: insert messages into the current work. */
  | { kind: "caps"; steer: boolean }
  /** Messages waiting for their turn. paused: the queue has stopped (such as after Stop) until it is continued. */
  | { kind: "queue"; items: QueuedView[]; paused: boolean; reason?: string }
  | { kind: "tool"; toolCallId: string; title?: string; status?: string; toolKind?: string }
  | { kind: "plan"; entries: { content: string; status: string }[] }
  | { kind: "permission"; requestId: string; title: string; options: PermissionOptionView[] }
  | { kind: "permission_closed"; requestId: string }
  | { kind: "auth"; methods: AuthMethodView[]; loginHint: string }
  | { kind: "config"; options: ConfigOptionView[] }
  | { kind: "usage"; usage: UsageView }
  | { kind: "tokens"; tokens: TokenUsageView }
  | { kind: "turn_end"; stopReason: string }
  | { kind: "notice"; level: "info" | "error"; text: string }
  /** stderr output of the agent: to find problems, shown folded. */
  | { kind: "log"; text: string }
  /** Group session: the members and the way the group works. */
  | { kind: "group"; members: GroupMemberView[]; settings: GroupSettings; layout: GroupLayout }
  /** Group session: marks a step, such as "Codex checks the work of Claude Code". */
  | { kind: "step"; text: string; tone?: "info" | "ok" | "warn" }
  /** Checkpoint: files the agent changed for one message; the folder can go back to before that message. */
  | { kind: "checkpoint"; id: number; files: CheckpointFileView[] }
  | { kind: "checkpoint_restored"; id: number; undoId: number; files: number }
  | { kind: "checkpoint_undone"; undoId: number };

/** Diff source of the Changes panel. */
export type DiffSourceView = { kind: "all" } | { kind: "uncommitted" } | { kind: "checkpoint"; id: number } | { kind: "commit"; sha: string };

export interface CommitView {
  sha: string;
  subject: string;
  at: number;
}

export interface ProjectScriptsView {
  setup?: string;
  actions: { name: string; command: string }[];
  /** Suggested setup command from the folder's files, such as "npm install". */
  suggested?: string;
}

export interface ScheduleView {
  id: string;
  name: string;
  agentId: string;
  cwd: string;
  prompt: string;
  time: string;
  days: number[];
  enabled: boolean;
  worktree: boolean;
  lastRun?: number;
  nextRun: number | null;
}

export type ScheduleInput = Omit<ScheduleView, "id" | "lastRun" | "nextRun"> & { id?: string };

/** Automatic task from a webhook: open a new session, then send its instruction. */
export interface AutomationRun {
  name: string;
  agentId: string;
  cwd: string;
  worktree: boolean;
  prompt: string;
  origin: "webhook" | "cli";
}

export interface WebhookHookView {
  id: string;
  name: string;
  agentId: string;
  cwd: string;
  prompt: string;
  worktree: boolean;
  enabled: boolean;
  hasSecret: boolean;
  lastRun?: number;
  url: string;
}

export interface WebhooksView {
  server: { enabled: boolean; port: number; public: boolean };
  running: boolean;
  hooks: WebhookHookView[];
  outgoing: string;
}

export interface ForeignSessionView {
  agent: "claude" | "codex";
  id: string;
  file: string;
  cwd: string;
  title: string;
  updatedAt: number;
  bytes: number;
  /** Imported before (the session key in Nayaka). */
  imported?: string;
}

export interface QueuedView {
  id: number;
  text: string;
  attachments: string[];
  held?: true;
}

export interface CheckpointFileView {
  /** Path relative to the repo root. */
  path: string;
  status: "added" | "modified" | "deleted";
  /** Group with a copy per agent: the member whose copy changed. */
  member?: string;
}

/**
 * How a group works:
 * - discuss: talk in turns
 * - review: one agent does the work, the others check it
 * - auto: the app chooses one agent for each message (router)
 * - parallel: all agents do the same message at once, each in its own copy
 * - coordinator: the main agent splits the task, the others do their parts, then the main agent sums up
 */
export type GroupMode = "discuss" | "review" | "auto" | "parallel" | "coordinator";

/** shared: all agents in one working folder. separate: each agent in its own copy (worktree). */
export type GroupLayout = "shared" | "separate";

export interface GroupSettings {
  mode: GroupMode;
  /** Discuss: how many turns each agent gets per message (1-3). */
  rounds: number;
  /** Review: how many times the working agent may fix its work after a check (0-2). */
  fixRounds: number;
  /** Review: id of the member that does the work. */
  lead: string;
  /** Parallel: id of the member that compares the results of all agents. "" = no comparison. */
  judge: string;
}

/** Agents that support several accounts (P14). */
export type AccountAgentId = "claude" | "codex" | "antigravity";

export interface GroupMemberView {
  /** id of a member in the group, such as "m1". */
  id: string;
  agentId: AgentId;
  name: string;
  state: SessionState;
  /** Group with a copy per agent: the branch of this member's copy. */
  worktree?: { branch: string; into: string | null };
}

// ---------- Saved sessions ----------

export interface SavedSessionView {
  key: string;
  kind: "single" | "group";
  title: string;
  cwd: string;
  agentId?: AgentId;
  group?: { members: GroupMemberView[]; settings: GroupSettings; layout: GroupLayout };
  worktree?: { branch: string; into: string | null };
  transcript: { event: UiEvent; speaker?: string }[];
  updatedAt: number;
  /** null when the session can be continued; otherwise the reason. */
  blocked: string | null;
  pinned?: boolean;
  archived?: boolean;
  /** Last cost the agent reported. */
  cost?: UsageView["cost"];
}

export interface CleanupReport {
  removed: string[];
  /** Copies that were kept because they still have unmerged changes. */
  kept: string[];
  days: number;
}

// ---------- Costs ----------

/** Use of one agent on one day. */
export interface CostLine {
  agent: string;
  /** Cost per currency, as reported by the agent. Empty for agents that report no cost. */
  costs: Record<string, number>;
  tokens: number;
  prompts: number;
  /** Part of tokens comes from the context size (agent sends no token report). */
  tokensApprox?: boolean;
  /** Estimated USD from tokens × rate, only when the agent reported no cost and a rate is known. */
  estUsd?: number;
  /** USD per 1M tokens used for estUsd. */
  rate?: number;
  /** Where this agent's default model runs when that is the local router: its cost is in the router line. */
  local?: string;
  /** Token split (input without cache reads, output, cache reads), when the agent or its log reports it. */
  input?: number;
  output?: number;
  cached?: number;
  /** USD from measured tokens × list price, or as recorded by the local router. */
  measuredUsd?: number;
  /** The local model router's own line: totals of all its clients. */
  router?: boolean;
}

export interface CostDay {
  /** Local date, YYYY-MM-DD. */
  date: string;
  lines: CostLine[];
}

export interface CostView {
  /** Newest day first, at most 14 days. */
  days: CostDay[];
  /** Daily cost limit in USD. null = no limit. */
  budget: number | null;
  todayUsd: number;
  todayTokens: number;
  /** Today's estimate for agents without a cost report (tokens × rate, or token split × list price); never counted toward the budget. */
  todayEstUsd?: number;
  /** All router clients. May overlap todayUsd, so display separately. Undefined means unavailable. */
  todayMeasuredUsd?: number;
}

// ---------- Router ----------

export interface RouteRule {
  id: string;
  /** A word or phrase; matches when it is in the message (upper and lower case are the same). */
  keywords: string[];
  agent: AgentId;
}

export interface RouterConfig {
  rules: RouteRule[];
  /** When no rule matches: the cheapest agent today, the working agent of the group, or in turn. */
  fallback: "cheapest" | "lead" | "rotate";
}

/** An event from main → renderer, marked with its session. */
export interface SessionEvent {
  sessionKey: string;
  event: UiEvent;
  /** Group session: id of the member that sends this event. */
  speaker?: string;
}

/** Git state of the chosen folder. */
export interface RepoStatus {
  gitAvailable: boolean;
  isRepo: boolean;
  root?: string;
  branch?: string | null;
  hasCommits?: boolean;
  dirty?: boolean;
}

export interface StartResult {
  key: string;
  /** Session of a terminal agent: shows a terminal, not a conversation. */
  terminal?: boolean;
  /** Group session (several agents in one conversation). */
  group?: boolean;
  /** Set when the session works in a separate copy (git worktree). */
  worktree?: { branch: string; into: string | null };
}

export interface ChangedFileView {
  path: string;
  added: number | null;
  removed: number | null;
  status: "added" | "modified" | "deleted" | "renamed";
}

export interface MergeView {
  ok: boolean;
  message: string;
  conflicts?: string[];
}

export interface CloseResult {
  /** The branch that was kept because it still has unmerged changes. */
  keptBranch?: string;
  /** The copy was not deleted yet because a terminal still runs in it. */
  keptForTerminal?: boolean;
}

// ---------- Registry of MCP servers and skills ----------

/** Agents offered for MCP servers and skills. DeepSeek and Pi stay in BuiltinAgentId only so old sessions can be read. */
export type AgentToggles = Record<Exclude<BuiltinAgentId, "deepseek" | "pi">, boolean> & Partial<Record<"deepseek" | "pi", boolean>>;

/** The form that is safe to send to the window: secret values are never in it. */
export interface McpServerView {
  id: string;
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  envKeys: string[];
  url?: string;
  headerKeys: string[];
  agents: AgentToggles;
}

export interface SkillView {
  name: string;
  description: string;
  agents: AgentToggles;
  /** Agents whose skill folder already has a skill with this name that Nayaka does not own. */
  blockedFor: BuiltinAgentId[];
  installedFor: BuiltinAgentId[];
}

export interface DetectedExtension {
  agent: AgentId;
  name: string;
  source: string;
  enabled: boolean;
  description?: string;
}

export interface ExtensionInventory {
  mcpServers: DetectedExtension[];
  skills: DetectedExtension[];
  unreadable: BuiltinAgentId[];
  /** P12: what changed since the user last marked the list as seen (names and sources only). */
  drift?: ExtensionDriftView[];
}

export interface ExtensionDriftView {
  agent: AgentId;
  kind: "skill" | "mcp";
  name: string;
  source: string;
  change: "added" | "removed" | "changed";
}

export interface PluginView {
  name: string;
  description: string;
  format: "claude" | "antigravity" | "gemini";
  /** Where the import comes from: the path of a folder or zip, or a Git URL. */
  source: string;
  skills: string[];
  mcpServers: string[];
}

export interface RegistryView {
  mcpServers: McpServerView[];
  skills: SkillView[];
  plugins: PluginView[];
  secretsEncrypted: boolean;
}

/** One skill or MCP server in the import preview. */
export interface ImportItem {
  /** Key of the choice: the skill name, or "<plugin>::<server>" for MCP. */
  key: string;
  name: string;
  description?: string;
  transport?: "stdio" | "http" | "sse";
  /** Already in the registry with the same name, so it will be skipped. */
  exists: boolean;
  /** Environment variables that are used but not set on this computer. */
  missingEnv?: string[];
}

export interface ImportPreview {
  id: string;
  title: string;
  source: string;
  plugins: { name: string; description: string; format: PluginView["format"]; exists: boolean; skills: ImportItem[]; mcp: ImportItem[]; notes: string[] }[];
  skills: ImportItem[];
  notes: string[];
}

export interface ImportResult {
  registry: RegistryView;
  addedSkills: string[];
  addedMcp: string[];
  skipped: string[];
}

export interface McpInput {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  agents?: Partial<AgentToggles>;
}

/** A file or folder attached to the prompt. */
export interface AttachmentView {
  path: string;
  name: string;
  /** "image" is sent as an image, "text" is put in as text, "file"/"folder" is sent as a link. */
  kind: "image" | "text" | "file" | "folder";
  size?: number;
}

/** The API that the bridge gives the renderer (window.mao). */
export interface MaoApi {
  listAgents(): Promise<AgentInfo[]>;
  pickFolder(): Promise<string | null>;
  repoStatus(cwd: string): Promise<RepoStatus>;
  initRepo(cwd: string): Promise<RepoStatus>;
  startSession(agentId: AgentInfo["id"], cwd: string, useWorktree: boolean, shareMemory?: boolean): Promise<StartResult>;
  /** Types into the terminal of a terminal agent's session. */
  ptyWrite(sessionKey: string, data: string): Promise<void>;
  /** The terminal size changed. The first call also starts the program. */
  ptyResize(sessionKey: string, cols: number, rows: number): Promise<void>;
  onPtyData(listener: (sessionKey: string, data: string) => void): () => void;
  /** Adds a terminal agent of the user (name + command + arguments). */
  /** Adds an ACP agent of the user, such as { name: "Qwen Code", command: "qwen", args: ["--acp"] }. */
  /** An ACP agent that runs on another computer over SSH. */
  addSshAgent(input: { name: string; host: string; user?: string; port?: string; identity?: string; remoteDir?: string; remoteCommand: string }): Promise<AgentInfo[]>;
  addAcpAgent(input: { name: string; command: string; args: string[] | string; terminal?: boolean }): Promise<AgentInfo[]>;
  /** Removes an added ACP agent; the program files of an agent from the ACP Registry are deleted too. */
  removeCustomAgent(id: string): Promise<AgentInfo[]>;
  /** The agents in the ACP Registry. fresh: do not use the copy of the last 5 minutes. */
  listRegistry(fresh?: boolean): Promise<RegistryAgentView[]>;
  /** Installs or updates an agent from the ACP Registry. */
  installRegistryAgent(id: string): Promise<AgentInfo[]>;
  onRegistryLog(listener: (e: { id: string; text: string }) => void): () => void;
  /** Login in a terminal in the way the agent itself gives (ACP terminal auth). */
  startAuthTerminal(sessionKey: string, methodId: string, member?: string): Promise<StartResult>;
  /** member: group with a copy per agent; whose copy is shown. */
  getChanges(sessionKey: string, member?: string, source?: DiffSourceView): Promise<ChangedFileView[]>;
  listCommits(sessionKey: string, member?: string): Promise<CommitView[]>;
  /** Reads or saves a file in the session's working folder (path relative to the repo root, at most 1 MB, text only). */
  readWorkspaceFile(sessionKey: string, path: string, member?: string, inFolder?: boolean): Promise<string>;
  listDir(sessionKey: string, path: string, member?: string): Promise<DirEntry[]>;
  openShell(sessionKey: string, member?: string): Promise<StartResult & { cwd: string }>;
  writeWorkspaceFile(sessionKey: string, path: string, content: string, member?: string, inFolder?: boolean): Promise<void>;
  gitCommit(sessionKey: string, message: string, member?: string): Promise<boolean>;
  gitPush(sessionKey: string, member?: string): Promise<string>;
  /** Makes a pull request (GitHub) or merge request (GitLab) from the branch of the copy. Returns its address. */
  createPullRequest(sessionKey: string, title: string, body: string, member?: string): Promise<string>;
  /** Edits message n and reruns from there (session with one agent). revertFiles: put the files back to before that message. */
  editPrompt(sessionKey: string, turn: number, text: string, revertFiles: boolean): Promise<void>;
  /** Project scripts of this folder: setup of a new copy, and action buttons. */
  getProjectScripts(cwd: string): Promise<ProjectScriptsView>;
  setProjectScripts(cwd: string, scripts: { setup?: string; actions: { name: string; command: string }[] }): Promise<ProjectScriptsView>;
  runAction(sessionKey: string, name: string): Promise<void>;
  stopAction(sessionKey: string): Promise<void>;
  /** Schedules: open a session and send an instruction at a set time (the app must be open). */
  listSchedules(): Promise<ScheduleView[]>;
  saveSchedule(input: ScheduleInput): Promise<ScheduleView>;
  removeSchedule(id: string): Promise<void>;
  onScheduleDue(listener: (s: ScheduleView) => void): () => void;
  /** Old Claude Code and Codex sessions on this computer. */
  listForeignSessions(): Promise<ForeignSessionView[]>;
  /** Imports an old session as a saved session. Returns its key. */
  importForeignSession(file: string, agent: "claude" | "codex"): Promise<string>;
  getFileDiff(sessionKey: string, path: string, member?: string, source?: DiffSourceView): Promise<{ patch: string; truncated: boolean }>;
  mergeChanges(sessionKey: string, member?: string): Promise<MergeView>;
  discardChanges(sessionKey: string, member?: string): Promise<void>;
  /** force: send although the daily cost limit was reached. */
  sendPrompt(sessionKey: string, text: string, attachments?: string[], force?: boolean): Promise<void>;
  /** Dialog to choose files to attach. Empty when cancelled. */
  pickAttachments(): Promise<AttachmentView[]>;
  /** Dialog to choose a folder to attach. null when cancelled. */
  pickAttachmentFolder(): Promise<AttachmentView | null>;
  /** Details of files that were dragged into the message box. */
  describeAttachments(paths: string[]): Promise<AttachmentView[]>;
  /** The real path of a file that was dragged into the window (webUtils.getPathForFile). */
  pathForFile(file: File): string;
  cancel(sessionKey: string): Promise<void>;
  answerPermission(sessionKey: string, requestId: string, optionId: string | null): Promise<void>;
  authenticate(sessionKey: string, methodId: string, member?: string): Promise<void>;
  closeSession(sessionKey: string): Promise<CloseResult>;
  setConfigOption(sessionKey: string, configId: string, value: string | boolean, member?: string): Promise<void>;
  /** A new group of 2-6 ACP agents that work in the same folder. */
  /** layout "separate": each agent in its own copy (needs Git); used for Parallel. */
  startGroup(agentIds: AgentId[], cwd: string, useWorktree: boolean, layout?: GroupLayout): Promise<StartResult>;
  /** Adds another agent to this session. A session with one agent becomes a group; the new agent gets its history. */
  inviteAgent(sessionKey: string, agentId: AgentId): Promise<void>;
  setGroupSettings(sessionKey: string, settings: Partial<GroupSettings>): Promise<void>;
  /** Saved sessions from earlier runs (that are not running). */
  listSaved(): Promise<SavedSessionView[]>;
  /** Starts a saved or stopped session again, with the same key. */
  resumeSession(sessionKey: string): Promise<StartResult>;
  /** Deletes the record of a saved session. */
  forgetSession(sessionKey: string): Promise<void>;
  /** Changes the title, pin, or archive state of a session (running or saved). */
  updateSession(sessionKey: string, meta: { title?: string; pinned?: boolean; archived?: boolean }): Promise<void>;
  /** Clean-up of working copies: days without use before the copy of a session is deleted (0 = not automatic). */
  getCleanupDays(): Promise<number>;
  setCleanupDays(days: number): Promise<number>;
  cleanupWorktrees(): Promise<CleanupReport>;
  /** Saves long text as an attached file. */
  saveTextAttachment(text: string): Promise<AttachmentView>;
  /** Puts a message in the queue; it is sent when the current turn is done. */
  queuePrompt(sessionKey: string, text: string, attachments?: string[]): Promise<void>;
  /**
   * Inserts a message into the agent's current work (when the agent supports it).
   * "queued": the agent was already done, so the message goes through the queue as a normal one.
   */
  steerPrompt(sessionKey: string, text: string): Promise<"injected" | "queued">;
  removeQueued(sessionKey: string, id: number): Promise<void>;
  /** Sends this queued message now: inserted when the agent works, or sent first when it does not. */
  sendQueuedNow(sessionKey: string, id: number): Promise<void>;
  resumeQueue(sessionKey: string): Promise<void>;
  /** Puts the files changed since checkpoint `id` back to before that message. Can be undone. */
  restoreCheckpoint(sessionKey: string, id: number): Promise<void>;
  undoRestore(sessionKey: string, undoId: number): Promise<void>;
  /** Opens a terminal in the app that runs the agent's official login command. */
  /** accountId: log in for this account (see listAccounts); empty = the active account. */
  startLogin(agentId: AgentId, accountId?: string | null): Promise<StartResult>;
  /** Installs an agent: a terminal that runs npm, or its official download page. */
  installAgent(agentId: AgentId): Promise<StartResult | { url: string }>;
  /** Antigravity accounts report only whether a login file exists in their isolated profile (never its contents). */
  listAccounts(): Promise<Record<AccountAgentId, { accounts: { id: string; name: string; credentialFilePresent?: boolean }[]; active: string | null }>>;
  addAccount(agent: AccountAgentId, name: string): Promise<{ id: string; name: string }>;
  removeAccount(agent: AccountAgentId, id: string): Promise<void>;
  setActiveAccount(agent: AccountAgentId, id: string | null): Promise<void>;
  /** Tokens per day from the local history of Claude Code and Codex (also use outside Nayaka). */
  getAgentUsage(): Promise<{ day: string; agent: "claude" | "codex"; input: number; output: number; cached: number; messages: number }[]>;
  getDelegation(): Promise<boolean>;
  getWebhooks(): Promise<WebhooksView>;
  setWebhookServer(value: { enabled: boolean; port: number; public: boolean }): Promise<WebhooksView>;
  /** secret: empty = delete, undefined = keep. */
  saveWebhook(input: { id?: string; name: string; agentId: string; cwd: string; prompt: string; worktree: boolean; enabled: boolean; secret?: string }): Promise<WebhooksView>;
  removeWebhook(id: string): Promise<WebhooksView>;
  setOutgoingWebhook(url: string): Promise<WebhooksView>;
  testOutgoingWebhook(): Promise<void>;
  onAutomationDue(listener: (run: AutomationRun) => void): () => void;
  /** Saves an image from the clipboard (base64 PNG) as an attachment. */
  saveImageAttachment(base64: string): Promise<AttachmentView>;
  /** Opens an address (such as http://localhost:3000) in the preview window of the app. */
  openPreview(url: string): Promise<void>;
  githubOverview(key: string): Promise<GithubOverview>;
  /** Design Mode: the user clicks an element in the preview; null when cancelled. */
  designPick(): Promise<{ text: string; attachment?: AttachmentView } | null>;
  setDelegation(on: boolean): Promise<void>;
  /** Finds project files of this session and text in all conversations, for the command palette. */
  quickSearch(key: string | undefined, query: string): Promise<QuickSearchResult>;
  /** Prepares a project file (relative path) as an attachment. */
  attachProjectFile(key: string, path: string): Promise<AttachmentView>;
  /** Keep running in the tray when the window closes, and system notifications. */
  /** The sessions that were open when the app last closed, to continue by themselves. */
  takeReopen(): Promise<string[]>;
  getRemote(): Promise<RemoteView>;
  setRemote(v: { enabled?: boolean; lan?: boolean; newToken?: boolean }): Promise<RemoteView>;
  /** One-time pairing link to open the remote access page on another device. */
  createRemotePair(): Promise<{ expiresAt: number; urls: string[] }>;
  setZoom(factor: number): Promise<void>;
  getLogin(): Promise<{ supported: boolean; enabled: boolean; hidden: boolean }>;
  setLogin(v: { enabled?: boolean; hidden?: boolean }): Promise<{ supported: boolean; enabled: boolean; hidden: boolean }>;
  openSessionFolder(key: string): Promise<void>;
  setActiveSession(key: string | undefined): Promise<void>;
  readWorkspaceMedia(key: string, path: string, member?: string): Promise<{ mime: string; base64: string }>;
  previewWorkspacePdf(key: string, path: string, member?: string): Promise<void>;
  /** Quota per account; the key "claude:" / "codex:" is the default account, "agent:id" an added one. */
  getQuota(): Promise<Record<string, QuotaView>>;
  /** Limits of each Claude account ("claude:<id>"), asked from Claude Code (takes a few seconds). Accounts that cannot be read are not in the result. */
  getVoice(): Promise<VoiceView>;
  setVoice(input: Partial<VoiceSettings> & { key?: string; removeKey?: boolean }): Promise<VoiceView>;
  transcribe(wav: Uint8Array): Promise<string>;
  speak(text: string): Promise<Uint8Array>;
  getAccountLimits(): Promise<Record<string, QuotaView["limits"]>>;
  appInfo(): Promise<{ version: string; electron?: string; chrome?: string; node?: string; tauri?: string; webview?: string; platform: string; dataDir: string; changelog: string }>;
  getBackground(): Promise<BackgroundSettings>;
  setBackground(v: Partial<BackgroundSettings>): Promise<BackgroundSettings>;
  /** A notification was clicked: open this session. */
  onFocusSession(listener: (key: string) => void): () => void;
  /** Starts the agent of this session again (such as after a login). member: a group member. */
  restartAgent(sessionKey: string, member?: string): Promise<void>;
  getCosts(): Promise<CostView>;
  setBudget(dailyUsd: number | null): Promise<CostView>;
  getRouter(): Promise<RouterConfig>;
  setRouter(config: RouterConfig): Promise<RouterConfig>;
  getExtensionInventory(): Promise<ExtensionInventory>;
  /** P12: take the current skill and MCP list as the new baseline for change detection. */
  ackExtensionDrift(): Promise<void>;
  getRegistry(): Promise<RegistryView>;
  addMcp(input: McpInput): Promise<RegistryView>;
  importMcpJson(text: string): Promise<{ added: string[]; registry: RegistryView }>;
  setMcpAgents(id: string, agents: Partial<AgentToggles>): Promise<RegistryView>;
  removeMcp(id: string): Promise<RegistryView>;
  /** Opens a dialog to choose a skill folder (with SKILL.md) and adds it. null when cancelled. */
  addSkill(): Promise<RegistryView | null>;
  setSkillAgents(name: string, agents: Partial<AgentToggles>): Promise<RegistryView>;
  removeSkill(name: string): Promise<RegistryView>;
  /** Choose a folder or a .zip/.skill/.plugin file, then show the import preview. null when cancelled. */
  importPick(kind: "folder" | "file"): Promise<ImportPreview | null>;
  /** Downloads a Git repo (https), then shows the import preview. */
  importUrl(url: string): Promise<ImportPreview>;
  /** Installs the chosen items (keys of ImportItem) for all agents. */
  importApply(id: string, keys: string[]): Promise<ImportResult>;
  importCancel(): Promise<void>;
  removePlugin(name: string): Promise<RegistryView>;
  openLogsFolder(): Promise<void>;
  /** Opens an http(s) link from an answer in the default browser. */
  openExternal(url: string): Promise<void>;
  onEvent(listener: (e: SessionEvent) => void): () => void;
}

export interface BackgroundSettings {
  tray: boolean;
  restore: boolean;
  notifyOthers: boolean;
  notify: boolean;
}

export interface QuickSearchResult {
  /** Relative paths of the project files that match. */
  files: string[];
  texts: { key: string; title: string; role: "user" | "agent"; snippet: string }[];
}

export type CiState = "success" | "failure" | "pending" | "none";
export interface GithubOverview {
  repo: string;
  prs: { number: number; title: string; url: string; branch: string; author: string; draft: boolean; ci: CiState; review: string }[];
  issues: { number: number; title: string; url: string; author: string; labels: string[] }[];
}

export interface RemoteView {
  enabled: boolean;
  lan: boolean;
  port: number;
  running: boolean;
  /** Address to open on a phone; it has the token in it, so do not share it. */
  urls: string[];
}

export interface QuotaView {
  limits: { percent: number; windowMinutes: number; resetsAt: number | null; group?: string }[];
  tokens5h: number;
  messages5h: number;
  windowResetAt: number | null;
  seenAt: number | null;
}

export type VoiceProvider = "gemini" | "openai";

export interface VoiceSettings {
  provider: VoiceProvider;
  /** Only used by the "openai" service; Gemini always uses Google's address. */
  url: string;
  sttModel: string;
  ttsModel: string;
  voice: string;
  sounds: boolean;
}

export const VOICE_PRESETS: Record<VoiceProvider, Omit<VoiceSettings, "provider" | "sounds">> = {
  gemini: { url: "", sttModel: "gemini-3.5-flash-lite", ttsModel: "gemini-3.8-flash-lite-tts", voice: "Kore" },
  openai: { url: "https://api.openai.com/v1", sttModel: "gpt-4o-mini-transcribe", ttsModel: "tts-1", voice: "alloy" },
};

/** API keys are never sent to the window, only whether there is one. */
export interface VoiceView extends VoiceSettings {
  hasKey: boolean;
}

export interface DirEntry {
  name: string;
  /** Relative to the working folder, always with "/". */
  path: string;
  dir: boolean;
}

/** What the window calls. Saved sessions come without their conversation, which is loaded when it is needed. */
export type SavedSessionSummary = Omit<SavedSessionView, "transcript"> & { eventCount: number };
export interface LazySessionApi extends Omit<MaoApi, "listSaved"> {
  listSaved(): Promise<SavedSessionSummary[]>;
  loadSavedEvents(key: string): Promise<SavedSessionView["transcript"]>;
  searchSavedEvents(query: string): Promise<string[]>;
}
