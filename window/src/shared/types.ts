// Tipe yang dipakai bersama oleh proses utama (main) dan tampilan (renderer).
// Renderer tidak pernah melihat pesan ACP mentah: semua diterjemahkan dulu ke UiEvent.

/** Agent ACP bawaan. */
export type BuiltinAgentId = "claude" | "codex" | "antigravity" | "opencode" | "deepseek" | "pi";
/** Agent ACP yang ditambahkan sendiri: "acp:<nama>", mis. Qwen Code dengan perintah "qwen --acp". */
export type CustomAcpId = `acp:${string}`;
export type AgentId = BuiltinAgentId | CustomAcpId;

export const MAX_MEMBERS = 6;

/** Agent terminal (adapter PTY): "term:<nama>". */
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
  /** Cara memasang di komputer ini; null kalau belum tersedia untuk sistem ini. */
  method?: "binary" | "npx" | "uvx" | null;
  /** The site the program is downloaded from, e.g. "github.com". */
  from?: string | null;
  /** The logo as SVG text. */
  icon?: string;
  /** Sudah dipasang: versinya dan id agent di Nayaka. */
  installedVersion?: string;
  agentId?: string;
  /** Agent ini sudah bawaan Nayaka (mis. Claude Code). */
  builtinName?: string;
}

export interface AgentInfo {
  id: AgentId | TerminalId;
  name: string;
  /** "acp": percakapan terstruktur lewat ACP. "terminal": program CLI dijalankan apa adanya di terminal (PTY). */
  kind: "acp" | "terminal";
  /** Agent terminal yang ditambahkan sendiri (bisa dihapus). */
  custom?: boolean;
  /** Dipasang dari ACP Registry: id registry dan versinya. */
  registry?: { id: string; version: string };
  /** Perintah yang dijalankan, untuk agent terminal. */
  command?: string;
  /** false kalau agent belum terpasang (paket tidak ada di node_modules, atau perintahnya tidak ditemukan). */
  installed: boolean;
  /** Cara memasang agent, ditampilkan kalau belum terpasang. */
  installHint: string;
  /** Perintah login resmi, ditampilkan kalau agent minta login. */
  loginHint: string;
  /** Agent ACP: perintah login-nya bisa dijalankan di terminal di dalam aplikasi. */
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
  | "starting" // proses agent sedang dijalankan + initialize
  | "needs_auth" // agent minta login sebelum sesi dibuat
  | "ready" // sesi siap menerima prompt
  | "busy" // sedang mengerjakan prompt
  | "error"
  | "closed";

export interface AuthMethodView {
  id: string;
  name: string;
  description?: string;
  /** "agent": aplikasi bisa memanggil authenticate. Selain itu: login lewat terminal. */
  type: string;
}

export interface PermissionOptionView {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

/** Satu pilihan pengaturan sesi dari agent (model, upaya, mode izin, dll.). */
export interface ConfigOptionView {
  id: string;
  name: string;
  description?: string;
  /** "model", "thought_level" (upaya), "mode", "speed", atau kategori lain dari agent. */
  category?: string;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options: { value: string; name: string; description?: string; group?: string }[];
}

/** Pengaturan sesi yang dipilih pengguna, disimpan supaya dipakai lagi saat sesi dilanjutkan. Nama hanya untuk pesan. */
export interface ConfigChoice {
  id: string;
  value: string | boolean;
  category?: string;
  name: string;
  valueName: string;
}

/** Jumlah token yang dipakai sesi ini, dijumlahkan dari jawaban tiap prompt (kalau agent mengirimkannya). */
export interface TokenUsageView {
  total: number;
  input: number;
  output: number;
  thought: number;
  cachedRead: number;
  cachedWrite: number;
  /** Jumlah pesan yang punya data token. */
  turns: number;
  last: { total: number; input: number; output: number };
}

export interface UsageView {
  /** Token yang sedang terpakai di konteks. */
  used: number;
  /** Ukuran jendela konteks (token). */
  size: number;
  cost?: { amount: number; currency: string };
}

export type UiEvent =
  | { kind: "state"; state: SessionState; detail?: string }
  | { kind: "message"; role: "agent" | "thought" | "user"; text: string; attachments?: AttachmentView[]; steered?: boolean }
  /** Perintah garis miring (/) yang ditawarkan agent, mis. /review atau skill. */
  | { kind: "commands"; commands: { name: string; description: string; hint?: string }[] }
  /** Pesan ke-n sesi ini dimulai (untuk Ubah & ulang). */
  | { kind: "turn_start"; turn: number }
  /** Percakapan diulang dari pesan ke-n; pesan sesudahnya tidak dipakai lagi oleh agent. */
  | { kind: "rewind"; turn: number }
  /** Aksi proyek yang sedang berjalan di sesi ini (null: tidak ada). */
  | { kind: "action"; name: string | null }
  /** Judul, sematan, atau arsip sesi berubah. */
  | { kind: "meta"; title?: string; pinned?: boolean; archived?: boolean }
  /** Kemampuan sesi: bisa menyisipkan pesan ke pekerjaan yang sedang berjalan. */
  | { kind: "caps"; steer: boolean }
  /** Antrean pesan yang menunggu giliran. paused: antrean berhenti (mis. setelah Hentikan) sampai dilanjutkan. */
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
  /** Keluaran stderr agent: untuk diagnosis, ditampilkan terlipat. */
  | { kind: "log"; text: string }
  /** Sesi grup: daftar anggota dan cara kerja grup. */
  | { kind: "group"; members: GroupMemberView[]; settings: GroupSettings; layout: GroupLayout }
  /** Sesi grup: penanda langkah, mis. "Codex memeriksa pekerjaan Claude Code". */
  | { kind: "step"; text: string; tone?: "info" | "ok" | "warn" }
  /** Checkpoint: file yang diubah agent untuk satu pesan; folder bisa dikembalikan ke sebelum pesan itu. */
  | { kind: "checkpoint"; id: number; files: CheckpointFileView[] }
  | { kind: "checkpoint_restored"; id: number; undoId: number; files: number }
  | { kind: "checkpoint_undone"; undoId: number };

/** Sumber diff di panel Perubahan. */
export type DiffSourceView = { kind: "all" } | { kind: "uncommitted" } | { kind: "checkpoint"; id: number } | { kind: "commit"; sha: string };

export interface CommitView {
  sha: string;
  subject: string;
  at: number;
}

export interface ProjectScriptsView {
  setup?: string;
  actions: { name: string; command: string }[];
  /** Saran perintah persiapan dari isi folder, mis. "npm install". */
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

/** Tugas otomatis dari webhook: buka sesi baru lalu kirim perintahnya. */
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
  /** Sudah pernah diimpor (kunci sesi di Nayaka). */
  imported?: string;
}

export interface QueuedView {
  id: number;
  text: string;
  attachments: string[];
  held?: true;
}

export interface CheckpointFileView {
  /** Path relatif terhadap akar repo. */
  path: string;
  status: "added" | "modified" | "deleted";
  /** Grup dengan salinan per agent: anggota yang salinannya berubah. */
  member?: string;
}

/**
 * Cara kerja grup:
 * - discuss: berdiskusi bergiliran
 * - review: satu agent mengerjakan, yang lain memeriksa
 * - auto: aplikasi memilih satu agent untuk tiap pesan (router)
 * - parallel: semua agent mengerjakan pesan yang sama sekaligus, masing-masing di salinannya sendiri
 * - coordinator: agent utama memecah tugas, agent lain mengerjakan bagiannya, lalu agent utama merangkum
 */
export type GroupMode = "discuss" | "review" | "auto" | "parallel" | "coordinator";

/** shared: semua agent di satu folder kerja. separate: tiap agent di salinan (worktree) sendiri. */
export type GroupLayout = "shared" | "separate";

export interface GroupSettings {
  mode: GroupMode;
  /** Mode diskusi: berapa kali tiap agent mendapat giliran per pesan (1-3). */
  rounds: number;
  /** Mode periksa: berapa kali pelaksana boleh memperbaiki setelah diperiksa (0-2). */
  fixRounds: number;
  /** Mode periksa: id anggota yang mengerjakan. */
  lead: string;
  /** Mode paralel: id anggota yang membandingkan hasil semua agent. "" = tanpa pembanding. */
  judge: string;
}

/** Agents that support several accounts (P14). */
export type AccountAgentId = "claude" | "codex" | "antigravity";

export interface GroupMemberView {
  /** id anggota di dalam grup, mis. "m1". */
  id: string;
  agentId: AgentId;
  name: string;
  state: SessionState;
  /** Grup dengan salinan per agent: branch salinan anggota ini. */
  worktree?: { branch: string; into: string | null };
}

// ---------- Sesi tersimpan ----------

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
  /** null kalau sesi bisa dilanjutkan; kalau tidak, alasannya. */
  blocked: string | null;
  pinned?: boolean;
  archived?: boolean;
  /** Last cost the agent reported. */
  cost?: UsageView["cost"];
}

export interface CleanupReport {
  removed: string[];
  /** Salinan yang dibiarkan karena masih berisi perubahan yang belum digabung. */
  kept: string[];
  days: number;
}

// ---------- Biaya ----------

/** Pemakaian satu agent dalam satu hari. */
export interface CostLine {
  agent: string;
  /** Biaya per mata uang, dari laporan agent. Agent yang tidak melaporkan biaya: kosong. */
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
  /** Tanggal lokal, YYYY-MM-DD. */
  date: string;
  lines: CostLine[];
}

export interface CostView {
  /** Hari terbaru lebih dulu, paling banyak 14 hari. */
  days: CostDay[];
  /** Batas biaya harian dalam USD. null = tanpa batas. */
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
  /** Kata atau frasa; cocok kalau muncul di pesan (huruf besar/kecil diabaikan). */
  keywords: string[];
  agent: AgentId;
}

export interface RouterConfig {
  rules: RouteRule[];
  /** Kalau tidak ada aturan yang cocok: agent termurah hari ini, pelaksana grup, atau bergantian. */
  fallback: "cheapest" | "lead" | "rotate";
}

/** Event yang dikirim main → renderer, ditandai dengan sesi asalnya. */
export interface SessionEvent {
  sessionKey: string;
  event: UiEvent;
  /** Sesi grup: id anggota yang mengirim event ini. */
  speaker?: string;
}

/** Keadaan Git di folder yang dipilih. */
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
  /** Sesi agent terminal: tampilannya terminal, bukan percakapan. */
  terminal?: boolean;
  /** Sesi grup (beberapa agent dalam satu percakapan). */
  group?: boolean;
  /** Ada kalau sesi bekerja di salinan terpisah (git worktree). */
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
  /** Branch yang disimpan karena masih berisi perubahan yang belum digabung. */
  keptBranch?: string;
  /** Salinan belum dihapus karena masih ada terminal yang berjalan di dalamnya. */
  keptForTerminal?: boolean;
}

// ---------- Registry MCP & Skill ----------

/** Agents offered for MCP servers and skills. DeepSeek and Pi stay in BuiltinAgentId only so old sessions can be read. */
export type AgentToggles = Record<Exclude<BuiltinAgentId, "deepseek" | "pi">, boolean> & Partial<Record<"deepseek" | "pi", boolean>>;

/** Bentuk yang aman dikirim ke tampilan: nilai rahasia tidak pernah ikut. */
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
  /** Agent yang folder skill-nya sudah berisi skill bernama sama yang bukan milik Nayaka. */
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
  /** Asal impor: path folder/zip atau URL Git. */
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

/** Satu skill atau server MCP di pratinjau impor. */
export interface ImportItem {
  /** Kunci pilihan: nama skill, atau "<plugin>::<server>" untuk MCP. */
  key: string;
  name: string;
  description?: string;
  transport?: "stdio" | "http" | "sse";
  /** Sudah ada di registry dengan nama sama, jadi akan dilewati. */
  exists: boolean;
  /** Variabel lingkungan yang dirujuk tapi belum di-set di komputer ini. */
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

/** File atau folder yang dilampirkan ke prompt. */
export interface AttachmentView {
  path: string;
  name: string;
  /** "image" dikirim sebagai gambar, "text" disisipkan isinya, "file"/"folder" dikirim sebagai tautan. */
  kind: "image" | "text" | "file" | "folder";
  size?: number;
}

/** API yang dibuka preload ke renderer (window.mao). */
export interface MaoApi {
  listAgents(): Promise<AgentInfo[]>;
  pickFolder(): Promise<string | null>;
  repoStatus(cwd: string): Promise<RepoStatus>;
  initRepo(cwd: string): Promise<RepoStatus>;
  startSession(agentId: AgentInfo["id"], cwd: string, useWorktree: boolean, shareMemory?: boolean): Promise<StartResult>;
  /** Mengetik ke terminal sesi agent terminal. */
  ptyWrite(sessionKey: string, data: string): Promise<void>;
  /** Ukuran terminal berubah. Panggilan pertama sekaligus menjalankan programnya. */
  ptyResize(sessionKey: string, cols: number, rows: number): Promise<void>;
  onPtyData(listener: (sessionKey: string, data: string) => void): () => void;
  /** Menambah agent terminal sendiri (nama + perintah + argumen). */
  /** Menambah agent ACP sendiri, mis. { name: "Qwen Code", command: "qwen", args: ["--acp"] }. */
  /** Agent ACP yang dijalankan di komputer lain lewat SSH. */
  addSshAgent(input: { name: string; host: string; user?: string; port?: string; identity?: string; remoteDir?: string; remoteCommand: string }): Promise<AgentInfo[]>;
  addAcpAgent(input: { name: string; command: string; args: string[] | string; terminal?: boolean }): Promise<AgentInfo[]>;
  /** Menghapus agent ACP tambahan; agent dari ACP Registry ikut dihapus file programnya. */
  removeCustomAgent(id: string): Promise<AgentInfo[]>;
  /** Daftar agent di ACP Registry. fresh: abaikan salinan 5 menit terakhir. */
  listRegistry(fresh?: boolean): Promise<RegistryAgentView[]>;
  /** Memasang atau memperbarui agent dari ACP Registry. */
  installRegistryAgent(id: string): Promise<AgentInfo[]>;
  onRegistryLog(listener: (e: { id: string; text: string }) => void): () => void;
  /** Login lewat terminal dengan cara yang diberikan agent sendiri (ACP terminal auth). */
  startAuthTerminal(sessionKey: string, methodId: string, member?: string): Promise<StartResult>;
  /** member: grup dengan salinan per agent; salinan anggota mana yang dilihat. */
  getChanges(sessionKey: string, member?: string, source?: DiffSourceView): Promise<ChangedFileView[]>;
  listCommits(sessionKey: string, member?: string): Promise<CommitView[]>;
  /** Membaca/menyimpan file di folder kerja sesi (path relatif terhadap akar repo, maks. 1 MB, teks saja). */
  readWorkspaceFile(sessionKey: string, path: string, member?: string, inFolder?: boolean): Promise<string>;
  listDir(sessionKey: string, path: string, member?: string): Promise<DirEntry[]>;
  openShell(sessionKey: string, member?: string): Promise<StartResult & { cwd: string }>;
  writeWorkspaceFile(sessionKey: string, path: string, content: string, member?: string, inFolder?: boolean): Promise<void>;
  gitCommit(sessionKey: string, message: string, member?: string): Promise<boolean>;
  gitPush(sessionKey: string, member?: string): Promise<string>;
  /** Membuat pull request (GitHub) atau merge request (GitLab) dari branch salinan. Mengembalikan alamatnya. */
  createPullRequest(sessionKey: string, title: string, body: string, member?: string): Promise<string>;
  /** Mengubah pesan ke-n lalu mengulang dari situ (sesi satu agent). revertFiles: kembalikan file ke sebelum pesan itu. */
  editPrompt(sessionKey: string, turn: number, text: string, revertFiles: boolean): Promise<void>;
  /** Script proyek untuk folder ini: persiapan salinan baru dan tombol aksi. */
  getProjectScripts(cwd: string): Promise<ProjectScriptsView>;
  setProjectScripts(cwd: string, scripts: { setup?: string; actions: { name: string; command: string }[] }): Promise<ProjectScriptsView>;
  runAction(sessionKey: string, name: string): Promise<void>;
  stopAction(sessionKey: string): Promise<void>;
  /** Jadwal: buka sesi dan kirim perintah otomatis pada jam tertentu (aplikasi harus terbuka). */
  listSchedules(): Promise<ScheduleView[]>;
  saveSchedule(input: ScheduleInput): Promise<ScheduleView>;
  removeSchedule(id: string): Promise<void>;
  onScheduleDue(listener: (s: ScheduleView) => void): () => void;
  /** Sesi lama Claude Code dan Codex di komputer ini. */
  listForeignSessions(): Promise<ForeignSessionView[]>;
  /** Mengimpor sesi lama menjadi sesi tersimpan. Mengembalikan kuncinya. */
  importForeignSession(file: string, agent: "claude" | "codex"): Promise<string>;
  getFileDiff(sessionKey: string, path: string, member?: string, source?: DiffSourceView): Promise<{ patch: string; truncated: boolean }>;
  mergeChanges(sessionKey: string, member?: string): Promise<MergeView>;
  discardChanges(sessionKey: string, member?: string): Promise<void>;
  /** force: tetap kirim walau batas biaya harian sudah tercapai. */
  sendPrompt(sessionKey: string, text: string, attachments?: string[], force?: boolean): Promise<void>;
  /** Dialog pilih file untuk dilampirkan. Kosong kalau dibatalkan. */
  pickAttachments(): Promise<AttachmentView[]>;
  /** Dialog pilih folder untuk dilampirkan. null kalau dibatalkan. */
  pickAttachmentFolder(): Promise<AttachmentView | null>;
  /** Keterangan file yang ditarik ke kotak tulis. */
  describeAttachments(paths: string[]): Promise<AttachmentView[]>;
  /** Path asli file yang ditarik ke jendela (webUtils.getPathForFile). */
  pathForFile(file: File): string;
  cancel(sessionKey: string): Promise<void>;
  answerPermission(sessionKey: string, requestId: string, optionId: string | null): Promise<void>;
  authenticate(sessionKey: string, methodId: string, member?: string): Promise<void>;
  closeSession(sessionKey: string): Promise<CloseResult>;
  setConfigOption(sessionKey: string, configId: string, value: string | boolean, member?: string): Promise<void>;
  /** Grup baru berisi 2-6 agent ACP yang bekerja di folder yang sama. */
  /** layout "separate": tiap agent di salinan sendiri (perlu Git); dipakai untuk mode paralel. */
  startGroup(agentIds: AgentId[], cwd: string, useWorktree: boolean, layout?: GroupLayout): Promise<StartResult>;
  /** Mengajak agent lain ke sesi ini. Sesi satu agent berubah menjadi grup; riwayatnya diteruskan ke agent baru. */
  inviteAgent(sessionKey: string, agentId: AgentId): Promise<void>;
  setGroupSettings(sessionKey: string, settings: Partial<GroupSettings>): Promise<void>;
  /** Sesi tersimpan dari pemakaian sebelumnya (yang tidak sedang berjalan). */
  listSaved(): Promise<SavedSessionView[]>;
  /** Menjalankan lagi sesi tersimpan atau sesi yang sudah berhenti, dengan kunci yang sama. */
  resumeSession(sessionKey: string): Promise<StartResult>;
  /** Menghapus catatan sesi tersimpan. */
  forgetSession(sessionKey: string): Promise<void>;
  /** Mengubah judul, sematan, atau arsip sesi (yang berjalan maupun tersimpan). */
  updateSession(sessionKey: string, meta: { title?: string; pinned?: boolean; archived?: boolean }): Promise<void>;
  /** Pembersihan salinan kerja: berapa hari sesi tidak dipakai sebelum salinannya dihapus (0 = tidak otomatis). */
  getCleanupDays(): Promise<number>;
  setCleanupDays(days: number): Promise<number>;
  cleanupWorktrees(): Promise<CleanupReport>;
  /** Menyimpan teks panjang sebagai file lampiran. */
  saveTextAttachment(text: string): Promise<AttachmentView>;
  /** Menaruh pesan di antrean; dikirim otomatis setelah giliran yang sedang berjalan selesai. */
  queuePrompt(sessionKey: string, text: string, attachments?: string[]): Promise<void>;
  /**
   * Menyisipkan pesan ke pekerjaan agent yang sedang berjalan (kalau agent mendukung).
   * "queued": agent sudah selesai, jadi pesan dikirim sebagai pesan biasa lewat antrean.
   */
  steerPrompt(sessionKey: string, text: string): Promise<"injected" | "queued">;
  removeQueued(sessionKey: string, id: number): Promise<void>;
  /** Pesan antrean ini dikirim sekarang: disisipkan kalau agent sedang bekerja, atau dikirim duluan kalau tidak. */
  sendQueuedNow(sessionKey: string, id: number): Promise<void>;
  resumeQueue(sessionKey: string): Promise<void>;
  /** Mengembalikan file yang diubah sejak checkpoint `id` ke keadaan sebelum pesan itu. Bisa diurungkan. */
  restoreCheckpoint(sessionKey: string, id: number): Promise<void>;
  undoRestore(sessionKey: string, undoId: number): Promise<void>;
  /** Membuka terminal di dalam aplikasi yang menjalankan perintah login resmi agent. */
  /** accountId: login untuk akun tertentu (lihat listAccounts); kosong = akun yang aktif. */
  startLogin(agentId: AgentId, accountId?: string | null): Promise<StartResult>;
  /** Memasang agent: terminal yang menjalankan npm, atau membuka halaman unduhan resminya. */
  installAgent(agentId: AgentId): Promise<StartResult | { url: string }>;
  /** Antigravity accounts report only whether a login file exists in their isolated profile (never its contents). */
  listAccounts(): Promise<Record<AccountAgentId, { accounts: { id: string; name: string; credentialFilePresent?: boolean }[]; active: string | null }>>;
  addAccount(agent: AccountAgentId, name: string): Promise<{ id: string; name: string }>;
  removeAccount(agent: AccountAgentId, id: string): Promise<void>;
  setActiveAccount(agent: AccountAgentId, id: string | null): Promise<void>;
  /** Token per hari dari riwayat lokal Claude Code dan Codex (termasuk pemakaian di luar Nayaka). */
  getAgentUsage(): Promise<{ day: string; agent: "claude" | "codex"; input: number; output: number; cached: number; messages: number }[]>;
  getDelegation(): Promise<boolean>;
  getWebhooks(): Promise<WebhooksView>;
  setWebhookServer(value: { enabled: boolean; port: number; public: boolean }): Promise<WebhooksView>;
  /** secret: kosong = hapus, tidak diisi (undefined) = tetap. */
  saveWebhook(input: { id?: string; name: string; agentId: string; cwd: string; prompt: string; worktree: boolean; enabled: boolean; secret?: string }): Promise<WebhooksView>;
  removeWebhook(id: string): Promise<WebhooksView>;
  setOutgoingWebhook(url: string): Promise<WebhooksView>;
  testOutgoingWebhook(): Promise<void>;
  onAutomationDue(listener: (run: AutomationRun) => void): () => void;
  /** Menyimpan gambar dari papan klip (base64 PNG) sebagai lampiran. */
  saveImageAttachment(base64: string): Promise<AttachmentView>;
  /** Membuka alamat (mis. http://localhost:3000) di jendela pratinjau di dalam aplikasi. */
  openPreview(url: string): Promise<void>;
  githubOverview(key: string): Promise<GithubOverview>;
  /** Design Mode: pengguna mengklik elemen di pratinjau; null kalau dibatalkan. */
  designPick(): Promise<{ text: string; attachment?: AttachmentView } | null>;
  setDelegation(on: boolean): Promise<void>;
  /** Cari file proyek sesi ini dan isi percakapan semua sesi, untuk palet perintah. */
  quickSearch(key: string | undefined, query: string): Promise<QuickSearchResult>;
  /** Menyiapkan file proyek (jalur relatif) sebagai lampiran prompt. */
  attachProjectFile(key: string, path: string): Promise<AttachmentView>;
  /** Bahasa tampilan, untuk menu tray dan notifikasi. */
  setUiLang(lang: "id" | "en"): Promise<void>;
  /** Tetap berjalan di tray saat jendela ditutup, dan notifikasi sistem. */
  /** Sesi yang terbuka saat aplikasi terakhir ditutup, untuk dilanjutkan otomatis. */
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
  /** Kuota per akun; kunci "claude:" / "codex:" untuk akun bawaan, "agent:id" untuk akun tambahan. */
  getQuota(): Promise<Record<string, QuotaView>>;
  /** Batas tiap akun Claude ("claude:<id>"), ditanyakan ke Claude Code (beberapa detik). Akun yang gagal dibaca tidak ada di hasil. */
  getVoice(): Promise<VoiceView>;
  setVoice(input: Partial<VoiceSettings> & { key?: string; removeKey?: boolean }): Promise<VoiceView>;
  transcribe(wav: Uint8Array): Promise<string>;
  speak(text: string): Promise<Uint8Array>;
  getAccountLimits(): Promise<Record<string, QuotaView["limits"]>>;
  appInfo(): Promise<{ version: string; electron?: string; chrome?: string; node?: string; tauri?: string; webview?: string; platform: string; dataDir: string; changelog: string }>;
  getBackground(): Promise<BackgroundSettings>;
  setBackground(v: Partial<BackgroundSettings>): Promise<BackgroundSettings>;
  /** Notifikasi diklik: buka sesi ini. */
  onFocusSession(listener: (key: string) => void): () => void;
  /** Menjalankan ulang agent di sesi ini (mis. setelah login). member: anggota grup. */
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
  /** Membuka dialog pilih folder skill (berisi SKILL.md), lalu menambahkannya. null kalau dibatalkan. */
  addSkill(): Promise<RegistryView | null>;
  setSkillAgents(name: string, agents: Partial<AgentToggles>): Promise<RegistryView>;
  removeSkill(name: string): Promise<RegistryView>;
  /** Pilih folder atau file .zip/.skill/.plugin lalu tampilkan pratinjau impor. null kalau dibatalkan. */
  importPick(kind: "folder" | "file"): Promise<ImportPreview | null>;
  /** Unduh repo Git (https) lalu tampilkan pratinjau impor. */
  importUrl(url: string): Promise<ImportPreview>;
  /** Pasang item yang dipilih (kunci dari ImportItem) untuk semua agent. */
  importApply(id: string, keys: string[]): Promise<ImportResult>;
  importCancel(): Promise<void>;
  removePlugin(name: string): Promise<RegistryView>;
  openLogsFolder(): Promise<void>;
  /** Membuka tautan http(s) dari balasan agent di browser bawaan sistem. */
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
  /** Jalur relatif file proyek yang cocok. */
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
  /** Alamat untuk dibuka dari HP; sudah berisi token, jadi jangan dibagikan. */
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
  /** Hanya dipakai layanan "openai"; Gemini selalu ke alamat Google. */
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

/** Kunci API tidak pernah dikirim ke tampilan, hanya ada atau tidaknya. */
export interface VoiceView extends VoiceSettings {
  hasKey: boolean;
}

export interface DirEntry {
  name: string;
  /** Relatif terhadap folder kerja, selalu dengan "/". */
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
