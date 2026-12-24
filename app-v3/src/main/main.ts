import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, safeStorage, shell, Tray } from "electron";
import type { SavedSessionSummary } from "./preload";
import { NoticeThrottle, TEXT, noticeFor } from "./notify";
import { searchFiles, searchTranscripts } from "./quick-search";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { AgentId, AttachmentView, ConfigChoice, CostView, QuickSearchResult, AgentToggles, BuiltinAgentId, CleanupReport, CloseResult, DiffSourceView, GroupLayout, GroupSettings, ImportPreview, ImportResult, McpInput, MergeView, RepoStatus, SessionEvent, StartResult, UiEvent, UsageView } from "../shared/types";
import { ActionLog } from "./action-log";
import { MAX_ATTACHMENTS, describeAttachment } from "./attachments";
import { AgentSession, nextDefaults } from "./agent-session";
import { loginShellPath, resolveCommand, terminalShell } from "./command";
import { AGENT_IDS, Registry } from "./registry";
import type { ScanResult } from "./importer";
import { ProjectMemory } from "./project-memory";
import { INSTALL, scriptLaunch, cleanAcpInput, setCustomAcp, getAgent, installLaunch, listAgents, loginLaunch, resolveLaunch, type CustomAcpRecord } from "./agents";
import { fetchRegistry, installAgent, pickMethod, removeAgentFiles, type RegistryAgent } from "./acp-registry";
import { AccountStore, ACCOUNT_AGENTS, isAccountAgent } from "./accounts";
import { DelegationHub, type DelegationParent } from "./delegation";
import type { QuotaInfo } from "./usage-history";
import { PtySession } from "./pty-session";
import { saveWarning } from "./save-warning";
import { listDir, usedBy, workspacePath } from "./workspace-files";
import { MAX_MEMBERS } from "../shared/types";
import { GroupSession, type GroupRouter, type GroupWorkspace } from "./group-session";
import { dshUsage, routerUsage } from "./agent-usage";
import { CostTracker, detectLocalAgents, localDate, type ExternalUsage } from "./costs";
import { Checkpoints, type CheckpointRecord } from "./checkpoints";
import { PromptQueue } from "./prompt-queue";
import { ProjectScriptStore, runScript, suggestSetup } from "./project-scripts";
import type { Schedule, ScheduleStore } from "./scheduler";
import type { RemoteServer } from "./remote";
import type { ControlServer } from "./control";
import type { WebhookServer, WebhookStore } from "./webhooks";
import { claudeDir, codexDir, listForeign, readForeign, type ForeignAgent } from "./session-import";
import { SessionStore, appendItem, type CheckpointState, type SavedItem, type SavedSession, type SavedSessionMetadata } from "./session-store";
import { RouterStore, route } from "./router";
import * as git from "./git";

interface Entry {
  /** Penyimpanan terakhir gagal; peringatannya sudah ditampilkan. */
  saveFailed?: boolean;
  session: AgentSession | PtySession | GroupSession;
  agentName: string;
  /** Agent ACP sesi satu agent; dipakai saat sesi diubah menjadi grup. */
  agentId?: AgentId;
  /** Folder tempat agent bekerja (folder asli, atau salinan terpisah). */
  agentCwd: string;
  /** Folder yang dipilih pengguna. */
  cwd: string;
  log: ActionLog;
  /** Pilihan izin yang sedang ditanyakan, untuk mencatat jawaban di log aksi. */
  pendingPermissions: Map<string, { title: string; options: Map<string, string> }>;
  /** Ada kalau sesi bekerja di salinan terpisah (git worktree). */
  wt?: git.Worktree;
  /** Grup dengan salinan per agent: salinan dan folder kerja tiap anggota. */
  memberWts?: Map<string, { wt: git.Worktree; cwd: string }>;
  /** Catatan percakapan untuk disimpan. Tidak ada untuk agent terminal dan terminal login (tidak disimpan). */
  transcript?: SavedItem[];
  createdAt?: number;
  title?: string;
  into?: string | null;
  shareMemory?: boolean;
  /** Checkpoint per pesan (hanya untuk folder yang memakai Git). */
  checkpoints?: CheckpointState;
  /** Pesan yang menunggu giliran, dikirim otomatis setelah giliran berjalan selesai. */
  queue?: PromptQueue;
  /** Sebuah pesan sedang diproses (termasuk membuat checkpoint sebelum agent mulai bekerja). */
  running?: boolean;
  /** Pesan user yang sudah ditampilkan main sebelum checkpoint; salinan dari sesi dibuang sekali. */
  echo?: string;
  pinned?: boolean;
  archived?: boolean;
  /** Pesan-pesan sesi: posisi riwayat agent dan checkpoint sebelum pesan itu. */
  turns?: { historyIndex: number; cpId?: number }[];
  /** Script persiapan salinan yang masih berjalan; pesan pertama menunggu ini selesai. */
  setup?: Promise<void>;
  /** Proses script (persiapan atau aksi) yang dihentikan saat sesi ditutup. */
  scripts?: Set<() => void>;
  /** Sesi yang diimpor dari Claude Code/Codex: file aslinya. */
  importedFrom?: string;
  /** Last cost the agent reported, saved with the session. */
  cost?: UsageView["cost"];
  /** Aksi proyek yang sedang berjalan. */
  action?: { name: string; kill: () => void };
}

let sessionStore: SessionStore | null = null;
function store(): SessionStore {
  sessionStore ??= new SessionStore(join(app.getPath("userData"), "sessions"));
  return sessionStore;
}

const saveTimers = new Map<string, NodeJS.Timeout>();

/** Menyimpan sesi (ditunda sebentar supaya tidak menulis file untuk setiap potongan jawaban). */
function scheduleSave(key: string): void {
  if (saveTimers.has(key)) return;
  saveTimers.set(key, setTimeout(() => {
    saveTimers.delete(key);
    const e = sessions.get(key);
    if (e) saveEntry(key, e);
  }, 1500));
}

function saveEntry(key: string, e: Entry): boolean {
  const t = saveTimers.get(key);
  if (t) {
    clearTimeout(t);
    saveTimers.delete(key);
  }
  if (!e.transcript || e.session instanceof PtySession) return false;
  const base = {
    version: 1 as const,
    key,
    title: e.title ?? e.agentName,
    createdAt: e.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    cwd: e.cwd,
    agentCwd: e.agentCwd,
    ...(e.wt ? { wt: e.wt } : {}),
    into: e.into ?? null,
    transcript: e.transcript,
    ...(e.checkpoints ? { checkpoints: e.checkpoints } : {}),
    ...(e.pinned ? { pinned: true } : {}),
    ...(e.archived ? { archived: true } : {}),
    ...(e.turns?.length ? { turns: e.turns } : {}),
    ...(e.importedFrom ? { importedFrom: e.importedFrom } : {}),
    ...(e.cost ? { cost: e.cost } : {}),
  };
  const data: SavedSession =
    e.session instanceof GroupSession
      ? {
          ...base,
          kind: "group",
          group: e.session.snapshot(),
          ...(e.memberWts ? { memberWts: [...e.memberWts].map(([id, m]) => ({ id, wt: m.wt, cwd: m.cwd })) } : {}),
        }
      : { ...base, kind: "single", agentId: e.agentId, agentName: e.agentName, acpSessionId: e.session.acpSessionId, history: [...e.session.history], ...(e.session.configChoices.length ? { config: e.session.configChoices } : {}), shareMemory: e.shareMemory };
  try {
    store().save(data);
    saveWarning(e);
    return true;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    e.log.write("session_save_failed", { error });
    const event = saveWarning(e, error);
    // Langsung ke layar, tidak lewat send(): send() akan mencatat lalu menjadwalkan simpan lagi.
    if (event && win && !win.isDestroyed()) win.webContents.send("mao:event", { sessionKey: key, event });
    return false;
  }
}

let costTracker: CostTracker | null = null;
/** Biaya dan token per agent per hari. */
function costs(): CostTracker {
  costTracker ??= new CostTracker(join(app.getPath("userData"), "costs.json"), undefined, detectLocalAgents(app.getPath("home")));
  return costTracker;
}

let routerStore: RouterStore | null = null;
function routerConfig(): RouterStore {
  routerStore ??= new RouterStore(join(app.getPath("userData"), "router.json"));
  return routerStore;
}

let externalUsage: { at: number; value: ExternalUsage } | null = null;
/**
 * Costs plus usage that the local router and DeepSeek Harness record themselves.
 * Read at most once a minute: the view is refreshed after every turn and the logs can be large.
 */
function costView(): CostView {
  if (!externalUsage || Date.now() - externalUsage.at > 60_000) {
    const since = new Date(Date.now() - 14 * 86_400_000);
    const sinceDay = localDate(since);
    const home = app.getPath("home");
    const dsh = dshUsage(join(home, ".dsh", "sessions"), sinceDay, since.getTime());
    externalUsage = { at: Date.now(), value: { router: routerUsage(join(home, ".9router", "db", "data.sqlite"), sinceDay), agents: { deepseek: dsh.days } } };
  }
  return costs().view(externalUsage.value);
}

/** Router untuk mode otomatis: aturan kata kunci, lalu cadangan berdasarkan biaya hari ini. */
const groupRouter: GroupRouter = (text, members, ctx) => {
  const today = costs().view().days[0];
  const isToday = today?.date === localDate(new Date());
  const stat = (agent: string) => (isToday ? today.lines.find((l) => l.agent === agent) : undefined);
  return route(
    text,
    members.map((m) => ({ ...m, costToday: stat(m.agentId)?.costs.USD ?? stat(m.agentId)?.measuredUsd ?? stat(m.agentId)?.estUsd ?? 0, tokensToday: stat(m.agentId)?.tokens ?? 0 })),
    routerConfig().get(),
    ctx,
  );
};

/** Agent yang memakai biaya untuk event ini: agent sesi, atau anggota grup yang mengirimnya. */
function costAgent(key: string, speaker?: string): string | undefined {
  const e = sessions.get(key);
  if (!e || e.session instanceof PtySession) return undefined;
  if (e.session instanceof GroupSession) return speaker ? e.session.memberInfo(speaker)?.agentId : undefined;
  return e.agentId;
}

const sessions = new Map<string, Entry>();

/** Pengecekan enkripsi safeStorage tanpa memakai API yang deprecated di Electron 45. */
const safeStorageGuard = {
  asyncAvailable: undefined as boolean | undefined,
  available(): boolean {
    // SecretBox.available() sinkron, jadi hasil varian async dipakai bila sudah ada.
    // Varian lama hanya dipanggil saat hasil async belum ada (Electron < 45 atau
    // sebelum app siap).
    if (this.asyncAvailable !== undefined) return this.asyncAvailable;
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  },
  async init(timeoutMs = 2000): Promise<void> {
    // Gagal di varian baru: biarkan undefined supaya available() memakai varian lama,
    // bukan menulis rahasia sebagai teks biasa. Batas waktu: hasil yang menggantung tidak
    // boleh menahan startup; available() lalu memakai varian lama.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (typeof safeStorage.isAsyncEncryptionAvailable === "function") {
        const ask = safeStorage.isAsyncEncryptionAvailable().then((v) => {
          this.asyncAvailable = v;
        });
        await Promise.race([ask, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
      }
    } catch {
      this.asyncAvailable = undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  },
};

let registryInstance: Registry | null = null;
/** Registry MCP & Skill. Rahasia (env/header) dienkripsi dengan safeStorage (Windows: DPAPI). */
function registry(): Registry {
  if (!registryInstance) {
    registryInstance = new Registry({
      dataDir: app.getPath("userData"),
      secrets: {
        available: () => safeStorageGuard.available(),
        encrypt: (plain) => safeStorage.encryptString(plain).toString("base64"),
        decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, "base64")),
      },
    });
  }
  return registryInstance;
}

const logsDir = () => join(app.getPath("userData"), "logs");

/** Menyiapkan server MCP dari registry untuk satu agent dalam bentuk ACP. Yang bermasalah dilewati dengan catatan. */
function mcpServersFor(agentId: AgentId, notes: UiEvent[]): acp.McpServer[] {
  const out: acp.McpServer[] = [];
  // Agent ACP buatan sendiri belum ikut registry MCP & Skill.
  if (agentId.startsWith("acp:")) return out;
  for (const m of registry().mcpFor(agentId as BuiltinAgentId)) {
    try {
      if (m.transport === "stdio") {
        const r = resolveCommand(m.command ?? "", m.args);
        if (r.warning) notes.push({ kind: "notice", level: "info", text: `Server MCP "${m.name}": ${r.warning}` });
        out.push({ name: m.name, command: r.command, args: r.args, env: Object.entries(m.env).map(([name, value]) => ({ name, value })) });
      } else {
        out.push({ type: m.transport, name: m.name, url: m.url!, headers: Object.entries(m.headers).map(([name, value]) => ({ name, value })) });
      }
    } catch (err) {
      notes.push({ kind: "notice", level: "error", text: `Server MCP "${m.name}" skipped: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return out;
}

/** Mencatat kejadian penting dari agent ke log aksi. */
function logEvent(entry: Entry, event: UiEvent): void {
  switch (event.kind) {
    case "tool":
      if (event.status === "completed" || event.status === "failed" || event.title) {
        entry.log.write("tool", { id: event.toolCallId, title: event.title, kind: event.toolKind, status: event.status });
      }
      break;
    case "permission":
      entry.pendingPermissions.set(event.requestId, { title: event.title, options: new Map(event.options.map((o) => [o.optionId, o.name])) });
      entry.log.write("permission_request", { title: event.title, options: event.options.map((o) => o.name) });
      break;
    case "turn_end":
      entry.log.write("turn_end", { stopReason: event.stopReason });
      break;
    case "notice":
      entry.log.write("notice", { level: event.level, text: event.text });
      break;
    case "state":
      if (event.state === "error" || event.state === "closed") entry.log.write("state", { state: event.state, detail: event.detail });
      break;
  }
}
let win: BrowserWindow | null = null;

function createWindow(): void {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 820,
    minHeight: 560,
    title: "Nayaka",
    backgroundColor: "#161a24",
    icon: appIcon(),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      // Jendela yang disembunyikan ke tray tetap menjalankan jadwal dan webhook tanpa diperlambat.
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // Dibuka lewat login komputer dengan --hidden: tetap di tray, jendela baru muncul kalau diminta.
  // macOS tidak meneruskan argumen ke aplikasi login, jadi di sana sistem yang ditanya.
  win.once("ready-to-show", () => {
    const s = readSettings();
    const hidden = process.platform === "darwin" ? s.startHidden && app.getLoginItemSettings().wasOpenedAtLogin : process.argv.includes("--hidden");
    if (!(hidden && s.tray)) win?.show();
  });
  // Jangan buka jendela atau halaman lain dari dalam aplikasi.
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  void win.loadFile(join(__dirname, "renderer", "index.html"));
  win.on("close", (e) => {
    if (quitting || !tray || !readSettings().tray) return;
    // Menutup jendela hanya menyembunyikannya; agent tetap bekerja di latar belakang.
    e.preventDefault();
    win?.hide();
    if (!readSettings().trayHintShown) {
      writeSettings({ ...readSettings(), trayHintShown: true });
      const t = TEXT;
      showNotice(t.tray, t.trayBody);
    }
  });
  win.on("closed", () => {
    win = null;
  });
}

// ---------- Tray dan notifikasi ----------

let tray: Tray | null = null;
let quitting = false;
const noticeThrottle = new NoticeThrottle();
/** Notifikasi yang masih tampil; disimpan supaya tidak dibersihkan sebelum diklik. */
const liveNotices = new Set<Notification>();

function appIcon(): string {
  return join(__dirname, "..", "assets", process.platform === "win32" ? "icon.ico" : "icon.png");
}

function showWindow(sessionKey?: string): void {
  if (!win || win.isDestroyed()) createWindow();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (sessionKey) {
    const target = win;
    const go = () => target.webContents.send("mao:focusSession", sessionKey);
    if (target.webContents.isLoading()) target.webContents.once("did-finish-load", go);
    else go();
  }
}

function showNotice(title: string, body: string, sessionKey?: string): void {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: join(__dirname, "..", "assets", "icon.png") });
  liveNotices.add(n);
  const drop = () => liveNotices.delete(n);
  n.on("click", () => {
    drop();
    showWindow(sessionKey);
  });
  n.on("close", drop);
  n.on("failed", drop);
  n.show();
}

/** Memberi tahu kejadian penting sesi saat pengguna tidak sedang melihat Nayaka. */
let activeSessionKey: string | undefined;
ipcMain.handle("mao:setActiveSession", (_e, key: unknown) => {
  activeSessionKey = typeof key === "string" ? key : undefined;
});

function maybeNotify(sessionKey: string, event: UiEvent, speaker?: string): void {
  if (event.kind !== "turn_end" && event.kind !== "permission" && event.kind !== "auth" && event.kind !== "state" && event.kind !== "notice") return;
  const st = readSettings();
  if (!st.notify) return;
  // Jendela sedang dilihat: sesi yang terbuka tidak pernah diberitahukan; sesi lain hanya kalau diaktifkan.
  if (win && !win.isDestroyed() && win.isVisible() && win.isFocused() && (!st.notifyOthers || sessionKey === activeSessionKey)) return;
  const entry = sessions.get(sessionKey);
  if (!entry || !entry.transcript) return; // terminal login dan sesi sementara tidak diberitahukan
  const who = speaker || entry.agentName;
  const notice = noticeFor(event, who);
  if (!notice) return;
  if (!noticeThrottle.allow(`${sessionKey}:${speaker ?? ""}:${event.kind}`)) return;
  if (entry.title) notice.body = `${entry.title.slice(0, 60)} · ${notice.body}`;
  showNotice(notice.title, notice.body, sessionKey);
}

/** Agent yang sedang mengerjakan giliran, per sesi dan anggota grup. */
const working = new Set<string>();

function trackWorking(sessionKey: string, event: UiEvent, speaker?: string): void {
  const id = `${sessionKey}\u0000${speaker ?? ""}`;
  const before = working.size;
  if (event.kind === "turn_start") working.add(id);
  else if (event.kind === "turn_end" || (event.kind === "state" && (event.state === "ready" || event.state === "error" || event.state === "closed"))) working.delete(id);
  else return;
  if (working.size !== before) refreshTray();
}

function forgetWorking(sessionKey: string): void {
  for (const id of [...working]) if (id.startsWith(`${sessionKey}\u0000`)) working.delete(id);
  refreshTray();
}

function busyCount(): number {
  return working.size;
}

function refreshTray(): void {
  if (!tray) return;
  const t = TEXT;
  tray.setToolTip(`Nayaka · ${t.working(busyCount())}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: t.open, click: () => showWindow() },
      { label: t.working(busyCount()), enabled: false },
      { type: "separator" },
      {
        label: t.quit,
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function setupTray(): void {
  if (tray || !readSettings().tray) return;
  try {
    let img = nativeImage.createFromPath(appIcon());
    if (process.platform !== "win32" && !img.isEmpty()) img = img.resize({ width: 22, height: 22 });
    tray = new Tray(img);
  } catch {
    tray = null;
    return;
  }
  // Di macOS satu klik sudah membuka menu; memunculkan jendela juga akan menutupi menu itu.
  if (process.platform !== "darwin") {
    tray.on("click", () => showWindow());
    tray.on("double-click", () => showWindow());
  }
  refreshTray();
}

function removeTray(): void {
  tray?.destroy();
  tray = null;
}

ipcMain.handle("mao:setUiLang", () => {
  refreshTray();
});
function reopenFile(): string {
  return join(app.getPath("userData"), "reopen.json");
}

/** Kunci sesi yang terbuka saat aplikasi terakhir ditutup (sekali baca), kalau pemulihan otomatis aktif. */
ipcMain.handle("mao:takeReopen", (): string[] => {
  let keys: unknown = [];
  try {
    keys = JSON.parse(readFileSync(reopenFile(), "utf8"));
    unlinkSync(reopenFile());
  } catch {
    return [];
  }
  if (!readSettings().restore || !Array.isArray(keys)) return [];
  return keys
    .filter((k): k is string => typeof k === "string" && !sessions.has(k))
    .filter((k) => {
      const saved = store().get(k);
      return !!saved && !saved.archived && !resumeBlocker(saved);
    })
    .slice(0, 6);
});

ipcMain.handle("mao:setZoom", (e, factor: unknown) => {
  const f = typeof factor === "number" && factor >= 0.8 && factor <= 1.5 ? factor : 1;
  e.sender.setZoomFactor(f);
});

const loginSupported = () => app.isPackaged && (process.platform === "win32" || process.platform === "darwin");

function loginView() {
  const hidden = readSettings().startHidden;
  if (!loginSupported()) return { supported: false, enabled: false, hidden };
  return { supported: true, enabled: app.getLoginItemSettings({ args: hidden ? ["--hidden"] : [] }).openAtLogin, hidden };
}

ipcMain.handle("mao:getLogin", () => loginView());
ipcMain.handle("mao:setLogin", (_e, v: unknown) => {
  const o = (v && typeof v === "object" ? v : {}) as { enabled?: unknown; hidden?: unknown };
  const cur = loginView();
  const hidden = typeof o.hidden === "boolean" ? o.hidden : cur.hidden;
  const enabled = typeof o.enabled === "boolean" ? o.enabled : cur.enabled;
  writeSettings({ ...readSettings(), startHidden: hidden });
  if (loginSupported()) {
    app.setLoginItemSettings({ openAtLogin: false });
    app.setLoginItemSettings({ openAtLogin: enabled, args: hidden ? ["--hidden"] : [] });
  }
  return loginView();
});

ipcMain.handle("mao:appInfo", () => {
  let changelog = "";
  try {
    changelog = readFileSync(join(__dirname, "CHANGELOG.md"), "utf8").slice(0, 200_000);
  } catch {
    changelog = "";
  }
  return {
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: `${process.platform} ${process.arch}`,
    dataDir: app.getPath("userData"),
    changelog,
  };
});

ipcMain.handle("mao:getBackground", () => {
  const s = readSettings();
  return { tray: s.tray, notify: s.notify, restore: s.restore, notifyOthers: s.notifyOthers };
});
ipcMain.handle("mao:setBackground", (_e, v: unknown) => {
  const o = (v && typeof v === "object" ? v : {}) as { tray?: unknown; notify?: unknown; restore?: unknown; notifyOthers?: unknown };
  const s = readSettings();
  const next = { ...s, tray: typeof o.tray === "boolean" ? o.tray : s.tray, notify: typeof o.notify === "boolean" ? o.notify : s.notify, restore: typeof o.restore === "boolean" ? o.restore : s.restore, notifyOthers: typeof o.notifyOthers === "boolean" ? o.notifyOthers : s.notifyOthers };
  writeSettings(next);
  if (next.tray) setupTray();
  else removeTray();
  return { tray: next.tray, notify: next.notify, restore: next.restore, notifyOthers: next.notifyOthers };
});

function send(sessionKey: string, event: UiEvent, speaker?: string): void {
  if (event.kind === "usage" || event.kind === "tokens" || event.kind === "turn_end") {
    const agent = costAgent(sessionKey, speaker);
    if (agent) {
      costs().observe(`${sessionKey}:${speaker ?? ""}`, agent, event);
      if (event.kind === "turn_end") {
        try {
          costs().save();
        } catch {
          // Gagal menyimpan catatan biaya tidak boleh mengganggu sesi.
        }
      }
    }
  }
  const entry = sessions.get(sessionKey);
  if (entry && !speaker && event.kind === "usage" && event.usage.cost) {
    entry.cost = event.usage.cost;
    scheduleSave(sessionKey);
  }
  if (entry?.echo !== undefined && !speaker && event.kind === "message" && event.role === "user" && !event.steered && event.text === entry.echo) {
    entry.echo = undefined;
    return;
  }
  if (entry?.transcript && appendItem(entry.transcript, event, speaker)) {
    if (!entry.title && event.kind === "message" && event.role === "user" && event.text.trim()) entry.title = event.text.trim().slice(0, 80);
    scheduleSave(sessionKey);
  }
  const payload: SessionEvent = { sessionKey, event, ...(speaker ? { speaker } : {}) };
  trackWorking(sessionKey, event, speaker);
  maybeNotify(sessionKey, event, speaker);
  if (win && !win.isDestroyed()) win.webContents.send("mao:event", payload);
}

function entryOf(key: unknown): Entry {
  const e = typeof key === "string" ? sessions.get(key) : undefined;
  if (!e) throw new Error("Session not found.");
  return e;
}

/** Sesi ACP saja; sesi agent terminal tidak punya prompt, izin, atau pengaturan. */
function sessionOf(key: unknown): AgentSession {
  return acpOf(entryOf(key));
}

function acpOf(e: Entry): AgentSession {
  if (e.session instanceof PtySession) throw new Error("Terminal agent sessions do not support this. Type directly in the terminal.");
  if (e.session instanceof GroupSession) throw new Error("This is a group session.");
  return e.session;
}

function ptyOf(key: unknown): PtySession {
  const s = entryOf(key).session;
  if (!(s instanceof PtySession)) throw new Error("This is not a terminal session.");
  return s;
}

function worktreeOf(key: unknown, member?: unknown): { entry: Entry; wt: git.Worktree; who: string } {
  const entry = entryOf(key);
  if (entry.memberWts) {
    const m = typeof member === "string" ? entry.memberWts.get(member) : undefined;
    if (!m) throw new Error("Choose the agent whose copy you want to see.");
    const who = entry.session instanceof GroupSession ? entry.session.memberInfo(member as string)?.name ?? "agent" : "agent";
    return { entry, wt: m.wt, who };
  }
  if (!entry.wt) throw new Error("This session works directly in the original folder, not in a separate copy.");
  return { entry, wt: entry.wt, who: entry.agentName };
}

function validDir(cwd: unknown): cwd is string {
  return typeof cwd === "string" && isAbsolute(cwd) && existsSync(cwd) && statSync(cwd).isDirectory();
}

async function repoStatus(cwd: string): Promise<RepoStatus> {
  if (!(await git.gitVersion())) return { gitAvailable: false, isRepo: false };
  return { gitAvailable: true, ...(await git.repoInfo(cwd)) };
}

// ---------- Agent ACP buatan sendiri ----------

const acpFile = () => join(app.getPath("userData"), "acp-agents.json");

function customAcpList(): CustomAcpRecord[] {
  try {
    const v: unknown = JSON.parse(readFileSync(acpFile(), "utf8"));
    return Array.isArray(v)
      ? v.filter((d) => !!d && typeof d.id === "string" && d.id.startsWith("acp:") && typeof d.name === "string" && typeof d.command === "string" && Array.isArray(d.args))
      : [];
  } catch {
    return [];
  }
}

function saveCustomAcp(list: CustomAcpRecord[]): void {
  mkdirSync(app.getPath("userData"), { recursive: true });
  const clean = list.map(({ id, name, command, args, env, runtime, registry }) => ({
    id, name, command, args, ...(env && Object.keys(env).length ? { env } : {}), ...(runtime ? { runtime } : {}), ...(registry ? { registry } : {}),
  }));
  writeFileSync(`${acpFile()}.tmp`, JSON.stringify(clean, null, 2));
  renameSync(`${acpFile()}.tmp`, acpFile());
  setCustomAcp(list);
}

/** Daftar agent lengkap; agent ACP buatan sendiri dimuat ulang dari file supaya selalu terbaru. */
function allAgents() {
  setCustomAcp(customAcpList());
  return listAgents(app.getAppPath());
}

// ---------- ACP Registry ----------

const toolsDir = () => join(app.getPath("userData"), "tools");
let registryCache: { at: number; agents: RegistryAgent[] } | undefined;
const installing = new Set<string>();

async function registryAgents(fresh = false): Promise<RegistryAgent[]> {
  if (!fresh && registryCache && Date.now() - registryCache.at < 5 * 60_000) return registryCache.agents;
  const agents = await fetchRegistry();
  registryCache = { at: Date.now(), agents };
  return agents;
}

ipcMain.handle("mao:listRegistry", async (_e, fresh: unknown) => {
  const list = await registryAgents(fresh === true);
  const mine = customAcpList();
  const builtin = new Map<string, string>([["claude-acp", "Claude Code"], ["codex-acp", "Codex"], ["opencode", "OpenCode"], ["antigravity-acp", "Antigravity"]]);
  return list.map((a) => {
    const have = mine.find((d) => d.registry?.id === a.id);
    return {
      id: a.id,
      name: a.name,
      version: a.version,
      description: a.description,
      website: a.website ?? a.repository,
      license: a.license,
      authors: a.authors,
      method: pickMethod(a),
      ...(have ? { installedVersion: have.registry!.version, agentId: have.id } : {}),
      ...(builtin.has(a.id) ? { builtinName: builtin.get(a.id) } : {}),
    };
  });
});

ipcMain.handle("mao:installRegistryAgent", async (_e, id: unknown) => {
  if (typeof id !== "string") throw new Error("Invalid agent.");
  if (installing.has(id)) throw new Error("This agent is being installed.");
  const agent = (await registryAgents(true)).find((a) => a.id === id);
  if (!agent) throw new Error("Agent is not in the ACP Registry.");
  installing.add(id);
  try {
    const list = customAcpList();
    const agentId = `acp:${agent.id}`;
    const clash = list.find((d) => d.id === agentId && !d.registry);
    if (clash) throw new Error(`There is already a custom agent "${clash.name}" with the same name. Delete that agent first.`);
    const done = await installAgent(agent, { toolsDir: toolsDir(), onLog: (t) => win?.webContents.send("mao:registryLog", { id, text: t }) });
    const rec: CustomAcpRecord = {
      id: agentId, name: agent.name, command: done.command, args: done.args,
      ...(Object.keys(done.env).length ? { env: done.env } : {}),
      ...(done.runtime ? { runtime: done.runtime } : {}),
      registry: { id: agent.id, version: agent.version },
    };
    const old = list.find((d) => d.id === agentId);
    saveCustomAcp(old ? list.map((d) => (d.id === agentId ? rec : d)) : [...list, rec]);
    // Versi lama dibuang setelah versi baru siap.
    if (old?.registry && old.registry.version !== agent.version) {
      rmSync(join(toolsDir(), agent.id, old.registry.version), { recursive: true, force: true });
    }
    return allAgents();
  } finally {
    installing.delete(id);
  }
});

/** Login lewat terminal (ACP "terminal auth"): agent dijalankan dengan argumen login dari agent itu sendiri. */
ipcMain.handle("mao:startAuthTerminal", async (_e, key: unknown, methodId: unknown, speaker: unknown): Promise<StartResult> => {
  const e = entryOf(key);
  const s = e.session instanceof GroupSession ? e.session.memberSession(typeof speaker === "string" ? speaker : "") : e.session instanceof AgentSession ? e.session : undefined;
  const agentId = e.session instanceof GroupSession ? e.session.memberInfo(String(speaker))?.agentId : e.agentId;
  const m = typeof methodId === "string" ? s?.authMethodRaw(methodId) : undefined;
  const def = agentId ? getAgent(agentId) : undefined;
  if (!m || !def) throw new Error("This login method is not available.");
  const launch = resolveLaunch(app.getAppPath(), { ...def, args: m.args ?? [] } as typeof def, { ...agentEnv(def.id), ...(m.env ?? {}) });
  if (!launch) throw new Error(`${def.name} not found.`);
  const pty = launch.shell
    ? { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/c", launch.command.replace(/^"|"$/g, ""), ...launch.args], env: launch.env ?? process.env }
    : { command: launch.command, args: launch.args, env: launch.env ?? process.env };
  return startPtyTask(`Login ${def.name}`, pty, homedir(), `login-${def.id.replace(/[^\w-]/g, "-")}`);
});

ipcMain.handle("mao:listAgents", () => allAgents());

ipcMain.handle("mao:addAcpAgent", (_e, input: unknown) => {
  const list = customAcpList();
  if (list.length >= 20) throw new Error("At most 20 custom ACP agents.");
  list.push(cleanAcpInput(input, list));
  saveCustomAcp(list);
  return allAgents();
});

ipcMain.handle("mao:addSshAgent", async (_e, input: unknown) => {
  const { buildSshAgent } = await import("./ssh");
  const list = customAcpList();
  if (list.length >= 20) throw new Error("At most 20 custom ACP agents.");
  list.push(cleanAcpInput(buildSshAgent(input), list));
  saveCustomAcp(list);
  return allAgents();
});

ipcMain.handle("mao:removeCustomAgent", (_e, id: unknown) => {
  if (typeof id !== "string" || !id.startsWith("acp:")) throw new Error("This agent cannot be deleted.");
  const list = customAcpList();
  const gone = list.find((d) => d.id === id);
  saveCustomAcp(list.filter((d) => d.id !== id));
  // Agent dari ACP Registry: file programnya ikut dihapus.
  if (gone?.registry) removeAgentFiles(toolsDir(), gone.registry.id);
  return allAgents();
});

ipcMain.handle("mao:ptyWrite", (_e, key: unknown, data: unknown) => {
  if (typeof data !== "string" || data.length > 1_000_000) throw new Error("Invalid input.");
  ptyOf(key).write(data);
});

ipcMain.handle("mao:ptyResize", (_e, key: unknown, cols: unknown, rows: unknown) => {
  const c = Number(cols);
  const r = Number(rows);
  if (!Number.isInteger(c) || !Number.isInteger(r) || c < 2 || r < 2 || c > 1000 || r > 500) throw new Error("Invalid terminal size.");
  ptyOf(key).resize(c, r);
});

let pickedProject: string | null = null;

ipcMain.handle("mao:pickFolder", async () => {
  if (!win) return null;
  const res = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
  if (res.canceled || !res.filePaths[0]) return null;
  pickedProject = res.filePaths[0];
  return pickedProject;
});

ipcMain.handle("mao:repoStatus", async (_e, cwd: unknown) => {
  if (!validDir(cwd)) throw new Error("Invalid working folder.");
  return repoStatus(cwd);
});

ipcMain.handle("mao:initRepo", async (_e, cwd: unknown) => {
  if (!validDir(cwd)) throw new Error("Invalid working folder.");
  const info = await git.repoInfo(cwd);
  // Hanya untuk folder yang belum memakai Git atau belum punya commit; repo yang sudah ada tidak disentuh.
  if (info.isRepo && info.hasCommits) return repoStatus(cwd);
  await git.initRepo(cwd);
  return repoStatus(cwd);
});

ipcMain.handle("mao:startSession", async (_e, agentId: unknown, cwd: unknown, useWorktree: unknown, shareMemory: unknown): Promise<StartResult> => {
  const agent = typeof agentId === "string" ? getAgent(agentId) : undefined;
  if (!agent) throw new Error("Unknown agent.");
  if (!validDir(cwd)) throw new Error("Invalid working folder.");
  const launch = resolveLaunch(app.getAppPath(), agent);
  if (!launch) throw new Error(`${agent.name} is not installed. ${agent.installHint}`);

  const { wt, agentCwd, into } = await prepareWorkspace(cwd, useWorktree === true, agent.id);

  const key = randomUUID();
  const log = new ActionLog(logsDir(), key, agent.id);
  const item: Entry = {
    session: undefined as unknown as AgentSession, agentName: agent.name, agentId: agent.id, agentCwd, cwd, wt, log, pendingPermissions: new Map(),
    transcript: [], createdAt: Date.now(), into, shareMemory: shareMemory === true,
  };
  const { session, notes, mcpNames } = makeAgentSession(agent.id, agentCwd, (event) => {
    logEvent(item, event);
    send(key, event);
  }, shareMemory === true ? new ProjectMemory(app.getPath("userData"), cwd, agent.name, wt?.branch) : undefined, key);
  session.restoreChoices(defaultChoices()[agent.id]);
  item.session = session;
  log.write("session_start", { agent: agent.id, cwd, agentCwd, worktreeBranch: wt?.branch, mcpServers: mcpNames });
  sessions.set(key, item);
  for (const n of notes) {
    logEvent(item, n);
    send(key, n);
  }
  void session.start();
  if (wt) startSetup(key, item, agentCwd);
  return { key, worktree: wt ? { branch: wt.branch, into } : undefined };
});

/** Membuat sesi ACP untuk satu agent (belum dijalankan). Catatan MCP dikembalikan supaya bisa ditampilkan. */
function makeAgentSession(
  agentId: AgentId,
  agentCwd: string,
  emit: (event: UiEvent) => void,
  memory?: ProjectMemory,
  /** Kunci sesi Nayaka: kalau diisi dan pembagian tugas aktif, agent mendapat alat delegate_task. */
  delegKey?: string,
): { session: AgentSession; notes: UiEvent[]; mcpNames: string[] } {
  const agent = getAgent(agentId);
  if (!agent) throw new Error("Unknown agent.");
  const launch = resolveLaunch(app.getAppPath(), agent, agentEnv(agent.id));
  if (!launch) throw new Error(`${agent.name} is not installed. ${agent.installHint}`);
  const notes: UiEvent[] = [];
  const mcpServers = mcpServersFor(agent.id, notes);
  if (delegKey) {
    const d = delegationServer(delegKey, agent.id, agent.name, agentCwd);
    if (d) mcpServers.push(d);
  }
  const saveBeforeSleep = delegKey ? () => {
    const entry = sessions.get(delegKey);
    if (!entry || entry.running || entry.setup || entry.action || entry.scripts?.size) return false;
    if (entry.session !== session && !(entry.session instanceof GroupSession)) return false;
    return saveEntry(delegKey, entry);
  } : undefined;
  const session: AgentSession = new AgentSession(launch, agentCwd, agent.loginHint, emit, mcpServers, memory, saveBeforeSleep);
  if (["opencode", "deepseek", "pi"].includes(agent.id)) {
    session.queueNote("Reuse successful tool results while inputs are unchanged. Batch independent read-only checks when possible. After a failure, diagnose it before retrying. Recheck after changes or when verification is requested.");
  }
  return { session, notes, mcpNames: mcpServers.map((m) => m.name) };
}

/** Folder kerja grup: snapshot dan diff Git, untuk mode periksa. */
function groupWorkspace(dir: string): GroupWorkspace {
  const usable = async () => {
    const info = await git.repoInfo(dir);
    return info.isRepo && info.hasCommits === true;
  };
  return {
    snapshot: async () => ((await usable()) ? git.snapshotTree(dir) : null),
    diff: async (since) => {
      if (!(await usable())) return null;
      const d = await git.diffText(dir, since ?? "HEAD", 40_000);
      return d.truncated ? `${d.text}
[diff truncated because it is too long; read the file directly]` : d.text;
    },
  };
}

/** Grup untuk entry: event tiap anggota diberi tanda pengirimnya dan dicatat di log aksi sesi. */
function newGroup(key: string, entry: Entry, layout: GroupLayout = "shared"): GroupSession {
  if (layout === "separate") entry.memberWts = new Map();
  return new GroupSession(
    (event, speaker) => {
      logEvent(entry, event);
      send(key, event, speaker);
    },
    (id) => groupWorkspace(entry.memberWts?.get(id)?.cwd ?? entry.agentCwd),
    layout,
    groupRouter,
  );
}

/** Menambah agent baru ke grup dan menjalankannya. Di grup dengan salinan per agent, agent mendapat salinannya sendiri. */
async function addToGroup(key: string, entry: Entry, group: GroupSession, agentId: AgentId): Promise<void> {
  const agent = getAgent(agentId);
  if (!agent) throw new Error("Unknown agent.");
  if (group.has(agent.id)) throw new Error(`${agent.name} is already in this group.`);
  if (group.size >= MAX_MEMBERS) throw new Error(`A group can have at most ${MAX_MEMBERS} agent.`);
  let cwd = entry.agentCwd;
  let own: { branch: string; into: string | null } | undefined;
  if (entry.memberWts) {
    const ws = await prepareWorkspace(entry.cwd, true, agent.id);
    entry.memberWts.set(group.peekId(), { wt: ws.wt!, cwd: ws.agentCwd });
    cwd = ws.agentCwd;
    own = { branch: ws.wt!.branch, into: ws.into };
    startSetup(key, entry, cwd);
  }
  const { session, notes, mcpNames } = makeAgentSession(agent.id, cwd, () => undefined, undefined, key);
  session.restoreChoices(defaultChoices()[agent.id]);
  const id = group.addMember(agent.id, agent.name, session, own);
  entry.log.write("group_join", { agent: agent.id, member: id, mcpServers: mcpNames, worktreeBranch: own?.branch });
  for (const n of notes) send(key, n, id);
  void session.start();
}

ipcMain.handle("mao:startGroup", async (_e, agentIds: unknown, cwd: unknown, useWorktree: unknown, layoutArg: unknown): Promise<StartResult> => {
  const layout: GroupLayout = layoutArg === "separate" ? "separate" : "shared";
  if (!Array.isArray(agentIds) || agentIds.length < 2 || agentIds.length > MAX_MEMBERS) throw new Error(`Choose 2 to ${MAX_MEMBERS} agents for a group.`);
  const ids = [...new Set(agentIds)];
  if (ids.length !== agentIds.length) throw new Error("The same agent was selected twice.");
  const list = ids.map((id) => (typeof id === "string" ? getAgent(id) : undefined));
  if (list.some((a) => !a)) throw new Error("A group can only contain ACP agents (Claude Code, Codex, Antigravity, OpenCode).");
  for (const a of list) if (!resolveLaunch(app.getAppPath(), a!)) throw new Error(`${a!.name} is not installed. ${a!.installHint}`);
  if (!validDir(cwd)) throw new Error("Invalid working folder.");
  if (layout === "separate") {
    const info = await git.repoInfo(cwd);
    if (!info.isRepo || !info.hasCommits) throw new Error("Per-agent copies need a folder that uses Git. Enable Git in this folder first.");
  }
  const { wt, agentCwd, into } = await prepareWorkspace(cwd, layout === "shared" && useWorktree === true, "group");
  const key = randomUUID();
  const names = list.map((a) => a!.name).join(", ");
  const entry: Entry = {
    session: undefined as unknown as GroupSession, agentName: `Group ${names}`, agentCwd, cwd, wt, log: new ActionLog(logsDir(), key, "group"), pendingPermissions: new Map(),
    transcript: [], createdAt: Date.now(), into,
  };
  entry.log.write("session_start", { agents: ids, kind: "group", layout, cwd, agentCwd, worktreeBranch: wt?.branch });
  const group = newGroup(key, entry, layout);
  entry.session = group;
  sessions.set(key, entry);
  try {
    for (const a of list) await addToGroup(key, entry, group, a!.id);
  } catch (err) {
    await closeEntry(key, entry);
    throw err;
  }
  return { key, group: true, worktree: wt ? { branch: wt.branch, into } : undefined };
});

ipcMain.handle("mao:inviteAgent", async (_e, key: unknown, agentId: unknown) => {
  const entry = entryOf(key);
  const agent = typeof agentId === "string" ? getAgent(agentId) : undefined;
  if (!agent) throw new Error("Only ACP agents can join a group.");
  if (entry.session instanceof PtySession) throw new Error("A terminal agent session cannot become a group.");
  if (entry.session.isBusy) throw new Error("Wait for the agent to finish working first.");
  // r29: a held prompt cannot be resent once the session is a group (resend needs the solo agent), so refuse first.
  if (entry.queue?.hasHeld) throw new Error("Resend or cancel the interrupted prompt first, then add another agent.");
  let group: GroupSession;
  if (entry.session instanceof GroupSession) {
    group = entry.session;
  } else {
    // Sesi satu agent menjadi grup: agent lama tetap berjalan dengan riwayatnya, agent baru menerima riwayat itu.
    const solo = entry.session;
    if (!entry.agentId) throw new Error("The agent for this session is unknown.");
    if (entry.agentId === agent.id) throw new Error(`${agent.name} is already in this session.`);
    group = newGroup(key as string, entry);
    group.addMember(entry.agentId, entry.agentName.replace(/^Grup /, ""), solo);
    entry.session = group;
    entry.log.write("group_start", { from: entry.agentId });
  }
  await addToGroup(key as string, entry, group, agent.id);
  entry.agentName = `Group ${[...new Set([entry.agentName.replace(/^Grup /, ""), agent.name])].join(", ")}`;
});

ipcMain.handle("mao:startLogin", async (_e, agentId: unknown, accountId: unknown): Promise<StartResult> => {
  const agent = typeof agentId === "string" ? getAgent(agentId) : undefined;
  if (!agent) throw new Error("Unknown agent.");
  const env = { ...process.env, ...accounts().envFor(agent.id, typeof accountId === "string" ? accountId : undefined) };
  const launch = loginLaunch(app.getAppPath(), agent, env);
  if (!launch) throw new Error(`Login command ${agent.name} not found. ${agent.loginHint}`);
  return startPtyTask(`Login ${agent.name}`, launch, homedir(), `login-${agent.id}`);
});

ipcMain.handle("mao:installAgent", async (_e, agentId: unknown): Promise<StartResult | { url: string }> => {
  const agent = typeof agentId === "string" ? getAgent(agentId) : undefined;
  if (!agent) throw new Error("Unknown agent.");
  const plan = agent.kind === "custom" ? undefined : INSTALL[agent.id as BuiltinAgentId];
  if (!plan) throw new Error(agent.installHint);
  if (plan.kind === "url") {
    await shell.openExternal(plan.url);
    return { url: plan.url };
  }
  if (plan.kind === "script") return startPtyTask(`Install ${agent.name}`, scriptLaunch(plan), homedir(), `install-${agent.id}`);
  // Di aplikasi yang sudah dipasang lewat installer, alat pengembangan (Electron, TypeScript) tidak perlu diunduh.
  const launch = installLaunch(app.isPackaged && plan.where === "app" ? { ...plan, args: [...plan.args, "--omit=dev"] } : plan);
  return startPtyTask(`Install ${agent.name}`, launch, plan.where === "app" ? app.getAppPath() : homedir(), `install-${agent.id}`);
});

/** Menjalankan perintah sekali jalan (login, pemasangan) di terminal di dalam aplikasi. */
async function startPtyTask(name: string, launch: import("./pty-session").PtyLaunch, cwd: string, logName: string): Promise<StartResult> {
  const key = randomUUID();
  const log = new ActionLog(logsDir(), key, logName);
  log.write("session_start", { kind: logName, command: [launch.command, ...launch.args].join(" ") });
  const { spawn } = await import("@lydell/node-pty");
  let item: Entry | undefined;
  const session = new PtySession(
    launch,
    cwd,
    (data) => {
      if (win && !win.isDestroyed()) win.webContents.send("mao:pty", { sessionKey: key, data });
    },
    (event) => {
      if (item) logEvent(item, event);
      send(key, event);
    },
    spawn,
  );
  item = { session, agentName: name, agentCwd: cwd, cwd, log, pendingPermissions: new Map() };
  sessions.set(key, item);
  return { key, terminal: true };
}

ipcMain.handle("mao:restartAgent", async (_e, key: unknown, member: unknown) => {
  const entry = entryOf(key);
  if (entry.session instanceof PtySession) throw new Error("A terminal agent session cannot be restarted from here.");
  if (entry.session.isBusy) throw new Error("Wait for the agent to finish working first.");
  if (entry.session instanceof GroupSession) {
    const group = entry.session;
    const info = typeof member === "string" ? group.memberInfo(member) : undefined;
    if (!info) throw new Error("Group member not found.");
    const cwd = entry.memberWts?.get(member as string)?.cwd ?? entry.agentCwd;
    const { session, notes } = makeAgentSession(info.agentId, cwd, () => undefined, undefined, key as string);
    group.replaceMember(member as string, session);
    costs().forget(`${key as string}:${member as string}`);
    entry.log.write("agent_restart", { member, agent: info.agentId });
    for (const n of notes) send(key as string, n, member as string);
    void session.start();
    return;
  }
  if (!entry.agentId) throw new Error("The agent for this session is unknown.");
  // Kegagalan memulai agent sudah tampil sebagai status sesi.
  replaceSolo(key as string, entry, entry.session.history).catch(() => undefined);
  entry.log.write("agent_restart", { agent: entry.agentId });
});

/**
 * Mengganti agent sesi satu agent dengan proses baru yang menerima ringkasan `history` bersama pesan berikutnya.
 * Selesai saat agent baru siap.
 */
async function replaceSolo(key: string, entry: Entry, history: AgentSession["history"]): Promise<AgentSession> {
  if (!entry.agentId) throw new Error("The agent for this session is unknown.");
  const old = entry.session as AgentSession;
  old.setEmit(() => undefined);
  old.close();
  const { session, notes } = makeAgentSession(entry.agentId, entry.agentCwd, (event) => {
    logEvent(entry, event);
    send(key, event);
  }, old.projectMemory, key);
  session.continueFrom(history);
  session.restoreChoices(old.configChoices);
  entry.session = session;
  costs().forget(key);
  for (const n of notes) send(key, n);
  await session.start();
  return session;
}

ipcMain.handle("mao:editPrompt", async (_e, keyArg: unknown, turnArg: unknown, text: unknown, revertFiles: unknown) => {
  const entry = entryOf(keyArg);
  const key = keyArg as string;
  if (!(entry.session instanceof AgentSession)) throw new Error("Editing messages is only for single-agent sessions.");
  if (entry.queue?.hasHeld) throw new Error("Resend or cancel the interrupted prompt first.");
  if (entry.session.isBusy || entry.running) throw new Error("Wait for the agent to finish working first.");
  if (typeof text !== "string" || !text.trim()) throw new Error("Empty message.");
  const t = typeof turnArg === "number" ? entry.turns?.[turnArg] : undefined;
  if (!t) throw new Error("This message can no longer be edited.");
  if (revertFiles === true && t.cpId !== undefined) {
    try {
      await checkpointsOf(key, entry).restore(t.cpId);
    } catch (err) {
      if (!/Tidak ada file/.test(err instanceof Error ? err.message : "")) throw err;
    }
  }
  const history = entry.session.history.slice(0, t.historyIndex);
  entry.turns = entry.turns!.slice(0, turnArg as number);
  entry.log.write("edit_prompt", { turn: turnArg, revertFiles: revertFiles === true });
  send(key, { kind: "rewind", turn: turnArg as number });
  await replaceSolo(key, entry, history);
  await runPrompt(key, entry, text, []);
  void entry.queue?.drain();
});

ipcMain.handle("mao:setGroupSettings", (_e, key: unknown, settings: unknown) => {
  const entry = entryOf(key);
  if (!(entry.session instanceof GroupSession)) throw new Error("This is not a group session.");
  if (!settings || typeof settings !== "object") throw new Error("Invalid group settings.");
  const s = settings as Partial<GroupSettings>;
  entry.session.setSettings({ mode: s.mode, rounds: s.rounds, fixRounds: s.fixRounds, lead: s.lead, judge: s.judge });
  entry.log.write("group_settings", { ...entry.session.settings });
});

/** Salinan terpisah untuk sesi baru, kalau diminta. Kalau yang dipilih subfolder repo, agent bekerja di subfolder yang sama. */
async function prepareWorkspace(cwd: string, useWorktree: boolean, label: string): Promise<{ wt?: git.Worktree; agentCwd: string; into: string | null }> {
  if (!useWorktree) return { agentCwd: cwd, into: null };
  const info = await git.repoInfo(cwd);
  if (!info.isRepo || !info.hasCommits) throw new Error("This folder does not use Git yet, so a separate copy cannot be made.");
  // Git memberi path tanpa symlink, jadi folder yang dipilih disamakan dulu.
  const sub = relative(info.root!, realpathSync(cwd));
  if (sub && !(await isCommittedFolder(info.root!, sub))) {
    throw new Error(`The folder ${cwd} is not in this project's last Git commit, so a separate copy would not contain it. Choose another folder, or turn off "Work in a separate copy".`);
  }
  const wt = await git.createWorktree(info.root!, join(app.getPath("userData"), "worktrees"), label);
  return { wt, agentCwd: join(wt.path, sub), into: info.branch ?? null };
}

/** Salinan terpisah dibuat dari HEAD, jadi hanya folder yang ada di commit itu yang ikut tersalin. */
function isCommittedFolder(root: string, sub: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("git", ["cat-file", "-t", `HEAD:${sub.split(sep).join("/")}`], { cwd: root, windowsHide: true }, (err, out) => resolve(!err && out.trim() === "tree"));
  });
}

/** Folder yang ditampilkan panel Perubahan: salinan (dengan titik awalnya), atau folder Git biasa (dibandingkan HEAD). */
async function viewOf(key: unknown, member?: unknown): Promise<{ entry: Entry; dir: string; base: string; wt?: git.Worktree; who: string }> {
  const entry = entryOf(key);
  if (entry.memberWts || entry.wt) {
    const { wt, who } = worktreeOf(key, member);
    await git.syncBase(wt);
    return { entry, dir: wt.path, base: wt.base, wt, who };
  }
  const info = await git.repoInfo(entry.agentCwd);
  if (!info.isRepo || !info.hasCommits || !info.root) throw new Error("This session's folder does not use Git.");
  return { entry, dir: info.root, base: "HEAD", who: entry.agentName };
}

/** Sumber diff dari tampilan menjadi sumber Git. Checkpoint: dari checkpoint itu sampai checkpoint berikutnya (atau sekarang). */
function sourceOf(entry: Entry, dir: string, raw: unknown): git.DiffSource {
  const v = raw as DiffSourceView | undefined;
  if (!v || v.kind === "all") return { kind: "all" };
  if (v.kind === "uncommitted") return { kind: "uncommitted" };
  if (v.kind === "commit" && typeof v.sha === "string") return { kind: "commit", sha: v.sha };
  if (v.kind === "checkpoint") {
    const list = entry.checkpoints?.list ?? [];
    const i = list.findIndex((c) => c.id === v.id);
    const sameDir = (c: (typeof list)[number]) => c.dirs.find((d) => resolvePath(d.dir).startsWith(resolvePath(dir)) || resolvePath(dir).startsWith(resolvePath(d.dir)));
    const from = i >= 0 ? sameDir(list[i]) : undefined;
    if (!from) throw new Error("Checkpoint not found.");
    const next = list.slice(i + 1).map(sameDir).find(Boolean);
    return { kind: "checkpoint", from: from.before, to: next?.before };
  }
  throw new Error("Unknown diff source.");
}

ipcMain.handle("mao:getChanges", async (_e, key: unknown, member: unknown, source: unknown) => {
  const v = await viewOf(key, member);
  return git.listChangesFor(v.dir, sourceOf(v.entry, v.dir, source), v.base);
});

ipcMain.handle("mao:getFileDiff", async (_e, key: unknown, path: unknown, member: unknown, source: unknown) => {
  if (typeof path !== "string") throw new Error("Invalid path.");
  const v = await viewOf(key, member);
  const src = sourceOf(v.entry, v.dir, source);
  // Path harus salah satu file yang memang berubah.
  const files = await git.listChangesFor(v.dir, src, v.base);
  if (!files.some((f) => f.path === path)) throw new Error("File is not in the change list.");
  return git.fileDiffFor(v.dir, src, v.base, path);
});

ipcMain.handle("mao:listCommits", async (_e, key: unknown, member: unknown) => {
  const v = await viewOf(key, member);
  return git.listCommits(v.dir, v.wt ? v.base : undefined);
});

/** Folder kerja sesi itu sendiri (salinan bila ada), juga untuk folder tanpa Git. */
function folderOf(entry: Entry, member: unknown): string {
  return (typeof member === "string" ? entry.memberWts?.get(member)?.cwd : undefined) ?? entry.agentCwd;
}

/** Penjelajah file memakai path relatif folder kerja; panel Perubahan relatif akar Git. */
async function fileRoot(key: unknown, member: unknown, inFolder: unknown): Promise<{ entry: Entry; dir: string }> {
  if (inFolder !== true) return viewOf(key, member);
  const entry = entryOf(key);
  return { entry, dir: folderOf(entry, member) };
}

ipcMain.handle("mao:listDir", (_e, key: unknown, rel: unknown, member: unknown) => listDir(folderOf(entryOf(key), member), rel));

/** Shell biasa di folder kerja sesi, tampil sebagai sesi terminal. */
ipcMain.handle("mao:openShell", async (_e, key: unknown, member: unknown) => {
  const cwd = folderOf(entryOf(key), member);
  if (!existsSync(cwd)) throw new Error("The session folder no longer exists.");
  return { ...(await startPtyTask("Terminal", { ...terminalShell(), env: { ...process.env } }, cwd, "shell")), cwd };
});

const MAX_EDIT = 1024 * 1024;

ipcMain.handle("mao:readWorkspaceFile", async (_e, key: unknown, rel: unknown, member: unknown, inFolder: unknown) => {
  const v = await fileRoot(key, member, inFolder);
  const abs = workspacePath(v.dir, rel);
  if (!existsSync(abs)) throw new Error("This file no longer exists.");
  if (statSync(abs).size > MAX_EDIT) throw new Error("File is over 1 MB, open it in a regular editor.");
  const buf = readFileSync(abs);
  if (buf.includes(0)) throw new Error("Binary files cannot be opened here.");
  return buf.toString("utf8");
});

const MEDIA_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".ico": "image/x-icon" };

/** Gambar dari folder kerja sesi, untuk pratinjau di panel kanan. SVG sengaja tidak termasuk (bisa berisi skrip). */
ipcMain.handle("mao:readWorkspaceMedia", async (_e, key: unknown, rel: unknown, member: unknown) => {
  const v = await viewOf(key, member);
  const abs = workspacePath(v.dir, rel);
  const mime = MEDIA_MIME[extname(abs).toLowerCase()];
  if (!mime) throw new Error("This file type cannot be previewed.");
  if (!existsSync(abs)) throw new Error("This file no longer exists.");
  if (statSync(abs).size > 15 * 1024 * 1024) throw new Error("Image is over 15 MB.");
  return { mime, base64: readFileSync(abs).toString("base64") };
});

let pdfWin: BrowserWindow | null = null;
/** PDF dibuka di jendela terpisah memakai penampil PDF bawaan Chromium. */
ipcMain.handle("mao:previewWorkspacePdf", async (_e, key: unknown, rel: unknown, member: unknown) => {
  const v = await viewOf(key, member);
  const abs = workspacePath(v.dir, rel);
  if (extname(abs).toLowerCase() !== ".pdf") throw new Error("Not a PDF file.");
  if (!existsSync(abs)) throw new Error("This file no longer exists.");
  if (!pdfWin || pdfWin.isDestroyed()) {
    pdfWin = new BrowserWindow({
      width: 900, height: 1000, title: basename(abs), autoHideMenuBar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, plugins: true, partition: "pdf-preview" },
    });
    pdfWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    pdfWin.webContents.on("will-navigate", (ev) => ev.preventDefault());
    pdfWin.on("closed", () => (pdfWin = null));
  }
  pdfWin.setTitle(basename(abs));
  await pdfWin.loadFile(abs);
  pdfWin.show();
  pdfWin.focus();
});

ipcMain.handle("mao:writeWorkspaceFile", async (_e, key: unknown, rel: unknown, content: unknown, member: unknown, inFolder: unknown) => {
  if (typeof content !== "string" || content.length > MAX_EDIT) throw new Error("Invalid file contents or over 1 MB.");
  const v = await fileRoot(key, member, inFolder);
  if (v.entry.session.isBusy) throw new Error("Wait for the agent to finish before changing files.");
  const abs = workspacePath(v.dir, rel);
  writeFileSync(abs, content);
  v.entry.log.write("file_edit", { path: rel });
  noteToAgents(v.entry, `The user changed file ${rel as string} manually. Read it again before changing that file.`);
});

ipcMain.handle("mao:gitCommit", async (_e, key: unknown, message: unknown, member: unknown) => {
  if (typeof message !== "string" || !message.trim()) throw new Error("Enter a commit message first.");
  const { entry, wt } = worktreeOf(key, member);
  if (entry.session.isBusy) throw new Error("Wait for the agent to finish working first.");
  const done = await git.commitAll(wt, message.trim());
  entry.log.write("commit", { branch: wt.branch, message, committed: done });
  return done;
});

ipcMain.handle("mao:gitPush", async (_e, key: unknown, member: unknown) => {
  const { entry, wt } = worktreeOf(key, member);
  if (entry.session.isBusy) throw new Error("Wait for the agent to finish working first.");
  const out = await git.pushBranch(wt);
  entry.log.write("push", { branch: wt.branch });
  return out;
});

ipcMain.handle("mao:createPullRequest", async (_e, key: unknown, title: unknown, body: unknown, member: unknown) => {
  if (typeof title !== "string" || !title.trim()) throw new Error("Enter the pull request title first.");
  const { entry, wt } = worktreeOf(key, member);
  if (entry.session.isBusy) throw new Error("Wait for the agent to finish working first.");
  const info = await git.repoInfo(wt.root);
  const base = info.branch ?? "main";
  await git.pushBranch(wt);
  const { createPullRequest } = await import("./forge");
  const url = await createPullRequest(wt.path, wt.branch, base, title.trim(), typeof body === "string" ? body : "");
  entry.log.write("pull_request", { branch: wt.branch, base, url });
  return url;
});

ipcMain.handle("mao:githubOverview", async (_e, key: unknown) => {
  const entry = typeof key === "string" ? sessions.get(key) : undefined;
  if (!entry || entry.session instanceof PtySession) throw new Error("Session not found.");
  const { githubOverview } = await import("./forge");
  return githubOverview(entry.agentCwd);
});

ipcMain.handle("mao:mergeChanges", async (_e, key: unknown, member: unknown): Promise<MergeView> => {
  const { entry, wt, who } = worktreeOf(key, member);
  if (entry.session.isBusy) throw new Error("Wait for the agent to finish before merging.");
  const res = await git.mergeWorktree(wt, `Result ${who} from Nayaka`);
  entry.log.write("merge", { ok: res.ok, into: res.into, branch: wt.branch, message: res.message, conflicts: res.conflicts });
  return { ok: res.ok, message: res.message, conflicts: res.conflicts };
});

ipcMain.handle("mao:discardChanges", async (_e, key: unknown, member: unknown) => {
  const { entry, wt } = worktreeOf(key, member);
  if (entry.session.isBusy) throw new Error("Wait for the agent to finish before discarding changes.");
  await git.resetWorktree(wt);
  entry.log.write("discard", { branch: wt.branch });
});

ipcMain.handle("mao:sendPrompt", async (_e, key: unknown, text: unknown, attachments: unknown, force: unknown) => {
  if (typeof text !== "string") throw new Error("Invalid prompt.");
  if (force !== true && costs().overBudget()) {
    throw new Error(`BATAS_BIAYA: Today's cost is already US$${costs().todayUsd().toFixed(2)}, over the daily limit of US$${costs().budget!.toFixed(2)}.`);
  }
  const paths = attachments === undefined ? [] : attachments;
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) throw new Error("Invalid attachment.");
  if (!text.trim() && !paths.length) throw new Error("Empty prompt.");
  const e = entryOf(key);
  if (e.session.isBusy || e.running) throw new Error("The agent is still working.");
  const q = queueOf(key as string, e);
  const trackExternal = !q.hasHeld;
  if (trackExternal) q.beginExternal(text, paths);
  try {
    await runPrompt(key as string, e, text, paths);
  } finally {
    if (trackExternal) q.endExternal();
    // Pesan biasa melanjutkan antrean yang dijeda.
    if (e.queue?.isPaused) e.queue.resume();
    else void e.queue?.drain();
  }
});

/** Mengirim satu pesan ke agent atau grup, dengan checkpoint sebelum dan sesudahnya. */
async function runPrompt(key: string, e: Entry, text: string, paths: string[]): Promise<void> {
  if (e.queue?.hasHeld) {
    e.queue.add(text, paths);
    return;
  }
  if (e.running) throw new Error("The agent is still working.");
  e.running = true;
  try {
    // Penanda pesan ke-n, supaya pesan ini bisa diubah lalu diulang.
    e.turns ??= [];
    const turn = e.turns.length;
    const record: { historyIndex: number; cpId?: number } = { historyIndex: e.session instanceof AgentSession ? e.session.history.length : 0 };
    e.turns.push(record);
    send(key, { kind: "turn_start", turn });
    // Pesan tampil saat Enter; checkpoint (git add -A) bisa makan detik di folder besar.
    if (!(e.session instanceof PtySession) && (text.trim() || paths.length)) {
      const views = paths.map(describeAttachment);
      send(key, { kind: "message", role: "user", text, ...(views.length ? { attachments: views } : {}) });
      e.echo = text;
    }
    if (e.setup) {
      // Salinan baru masih disiapkan (mis. npm install); agent baru mulai setelah selesai.
      send(key, { kind: "step", text: "Waiting for the copy setup to finish…", tone: "info" });
      await e.setup;
      e.setup = undefined;
    }
    e.log.write("prompt", { text, attachments: paths });
    const slow = setTimeout(() => send(key, { kind: "step", text: "Saving checkpoint…", tone: "info" }), 300);
    const cp = await beginCheckpoint(key, e).finally(() => clearTimeout(slow));
    if (cp) record.cpId = cp.id;
    let stopReason = "error";
    let response = "";
    let interrupted: Awaited<ReturnType<AgentSession["prompt"]>>["interrupted"];
    try {
      if (e.session instanceof GroupSession) {
        await e.session.prompt(text, paths, paths.map(describeAttachment));
        stopReason = "end_turn";
      } else {
        const r = await acpOf(e).prompt(text, paths);
        stopReason = r.stopReason;
        response = r.response;
        interrupted = r.interrupted;
      }
    } finally {
      if (cp) await finishCheckpoint(key, e, cp);
      notifyOutgoing(key, e, text, stopReason, response);
    }
    if (interrupted && sessions.get(key) === e) {
      queueOf(key, e).hold(interrupted.text, interrupted.attachments, `Interrupted prompt: ${interrupted.reason}. Resend or cancel.`);
    }
  } finally {
    e.running = false;
    e.echo = undefined;
  }
}

// ---------- Antrean pesan ----------

function readyForQueue(e: Entry): boolean {
  if (e.session instanceof PtySession || e.session.isBusy || e.running) return false;
  return e.session instanceof GroupSession ? true : e.session.isReady;
}

function queueOf(key: string, e: Entry): PromptQueue {
  if (e.queue) return e.queue;
  const q = new PromptQueue({
    run: (text, paths) => runPrompt(key, e, text, paths),
    canRun: () => sessions.get(key) === e && readyForQueue(e),
    overBudget: () => costs().overBudget(),
    emit: (event) => {
      send(key, event);
      persistQueue(key, e);
    },
    failed: (err) => send(key, { kind: "notice", level: "error", text: `Queued message failed to send: ${err instanceof Error ? err.message : String(err)}` }),
  });
  e.queue = q;
  const saved = store().loadQueue(key);
  if (saved) q.restoreState(saved);
  return q;
}

/** Menyimpan antrean sesi setelah berubah; file dihapus saat tidak ada prompt tersimpan atau berjalan. */
function persistQueue(key: string, e: Entry): void {
  if (!e.queue) return;
  try {
    if (!e.queue.hasPendingWork) store().deleteQueue(key);
    else store().saveQueue(key, e.queue.saveState());
  } catch {
    // Gagal tulis disk tidak boleh menghentikan antrean yang sedang berjalan.
  }
}

ipcMain.handle("mao:queuePrompt", async (_e, keyArg: unknown, text: unknown, attachments: unknown) => {
  const e = entryOf(keyArg);
  if (e.session instanceof PtySession) throw new Error("Terminal sessions have no queue.");
  if (typeof text !== "string") throw new Error("Invalid message.");
  const paths = attachments === undefined ? [] : attachments;
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) throw new Error("Invalid attachment.");
  queueOf(keyArg as string, e).add(text, paths);
  e.log.write("queue_add", { text, attachments: paths });
});

ipcMain.handle("mao:steerPrompt", async (_e, keyArg: unknown, text: unknown): Promise<"injected" | "queued"> => {
  const e = entryOf(keyArg);
  if (typeof text !== "string" || !text.trim()) throw new Error("Empty message.");
  if (e.session instanceof PtySession || e.session instanceof GroupSession) throw new Error("Message inserts are only for single-agent sessions.");
  if (e.queue?.hasHeld) {
    e.queue.add(text, []);
    return "queued";
  }
  e.log.write("steer", { text });
  if ((await e.session.steer(text)) === "injected") return "injected";
  // Agent sudah selesai bekerja: kirim sebagai pesan biasa, paling depan di antrean.
  const q = queueOf(keyArg as string, e);
  const item = q.add(text, [], true);
  q.moveToFront(item.id);
  return "queued";
});

ipcMain.handle("mao:removeQueued", (_e, keyArg: unknown, id: unknown) => {
  queueOf(keyArg as string, entryOf(keyArg)).remove(id);
});

ipcMain.handle("mao:sendQueuedNow", async (_e, keyArg: unknown, id: unknown) => {
  const e = entryOf(keyArg);
  const q = queueOf(keyArg as string, e);
  const item = q.find(id);
  if (!item) throw new Error("This message is no longer in the queue.");
  if (q.hasHeld) {
    if (!q.isHeld(id)) throw new Error("Resend or cancel the interrupted prompt first.");
    if (e.running || e.session.isBusy) throw new Error("Wait for the agent to finish working first.");
    const key = keyArg as string;
    const session = acpOf(e);
    if (!session.isReady) {
      e.running = true;
      try {
        const restarted = await replaceSolo(key, e, session.history);
        if (!restarted.isReady) throw new Error("Agent not ready. The prompt is still held.");
      } finally {
        e.running = false;
      }
    }
    if (sessions.get(key) === e && q.isHeld(id)) q.moveToFront(id);
    return;
  }
  if (e.session.isBusy || e.running) {
    if (e.session instanceof GroupSession || e.session instanceof PtySession || !e.session.supportsSteer) {
      throw new Error("This agent cannot accept inserts while working. The message will be sent after the turn finishes.");
    }
    if (item.attachments.length) throw new Error("Messages with attachments cannot be inserted. This message will be sent after the turn finishes.");
    if ((await e.session.steer(item.text)) === "injected") {
      q.remove(item.id);
      e.log.write("steer", { text: item.text, fromQueue: true });
      return;
    }
  }
  // Tidak sedang bekerja: pesan ini dikirim duluan.
  q.moveToFront(item.id);
});

ipcMain.handle("mao:resumeQueue", (_e, keyArg: unknown) => {
  queueOf(keyArg as string, entryOf(keyArg)).resume();
});

// ---------- Checkpoint ----------

/** Folder kerja sesi yang bisa diberi checkpoint: folder agent, atau salinan tiap anggota grup. */
async function checkpointDirs(e: Entry): Promise<{ dir: string; member?: string }[]> {
  const dirs = e.memberWts?.size ? [...e.memberWts].map(([member, m]) => ({ dir: m.cwd, member })) : [{ dir: e.agentCwd }];
  const out: { dir: string; member?: string }[] = [];
  for (const d of dirs) {
    const info = await git.repoInfo(d.dir).catch(() => null);
    if (info?.isRepo && info.hasCommits) out.push(d);
  }
  return out;
}

function checkpointsOf(key: string, e: Entry): Checkpoints {
  e.checkpoints ??= { next: 1, list: [], undos: [] };
  return new Checkpoints(key, e.checkpoints);
}

/** Menyimpan keadaan folder sebelum pesan dikirim. Kegagalan checkpoint tidak menghalangi pesan. */
async function beginCheckpoint(key: string, e: Entry): Promise<CheckpointRecord | null> {
  if (e.session instanceof PtySession) return null;
  try {
    return await checkpointsOf(key, e).begin(await checkpointDirs(e));
  } catch (err) {
    e.log.write("checkpoint_failed", { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** Setelah pesan selesai: catat file yang berubah, lalu tampilkan di percakapan. */
async function finishCheckpoint(key: string, e: Entry, rec: CheckpointRecord): Promise<void> {
  try {
    const files = await checkpointsOf(key, e).finish(rec);
    if (files.length) send(key, { kind: "checkpoint", id: rec.id, files });
    else scheduleSave(key);
  } catch (err) {
    e.log.write("checkpoint_failed", { error: err instanceof Error ? err.message : String(err) });
  }
}

function noteToAgents(e: Entry, text: string): void {
  if (e.session instanceof GroupSession) e.session.note(text);
  else if (!(e.session instanceof PtySession)) e.session.queueNote(text);
}

ipcMain.handle("mao:restoreCheckpoint", async (_e, keyArg: unknown, idArg: unknown) => {
  const e = entryOf(keyArg);
  const key = keyArg as string;
  if (e.session.isBusy) throw new Error("Wait for the agent to finish working first.");
  if (typeof idArg !== "number") throw new Error("Invalid checkpoint.");
  const { undoId, files } = await checkpointsOf(key, e).restore(idArg);
  e.log.write("checkpoint_restore", { id: idArg, files });
  noteToAgents(e, `The user restored ${files} files in the working folder to their state before message #${idArg} in this session. File changes from that message and later were reverted, even if they are still in the conversation. Check the files now before continuing.`);
  send(key, { kind: "checkpoint_restored", id: idArg, undoId, files });
});

ipcMain.handle("mao:undoRestore", async (_e, keyArg: unknown, undoArg: unknown) => {
  const e = entryOf(keyArg);
  if (e.session.isBusy) throw new Error("Wait for the agent to finish working first.");
  if (typeof undoArg !== "number") throw new Error("Invalid data.");
  await checkpointsOf(keyArg as string, e).undo(undoArg);
  e.log.write("checkpoint_undo", { undo: undoArg });
  noteToAgents(e, "The user undid the file restore: files are back to how they were before it. Check the files now before continuing.");
  send(keyArg as string, { kind: "checkpoint_undone", undoId: undoArg });
});

ipcMain.handle("mao:pickAttachments", async () => {
  if (!win) return [];
  const res = await dialog.showOpenDialog(win, { title: "Attach file", properties: ["openFile", "multiSelections"] });
  if (res.canceled) return [];
  return res.filePaths.slice(0, MAX_ATTACHMENTS).map(describeAttachment);
});

ipcMain.handle("mao:pickAttachmentFolder", async () => {
  if (!win) return null;
  const res = await dialog.showOpenDialog(win, { title: "Attach folder", properties: ["openDirectory"] });
  return res.canceled || !res.filePaths[0] ? null : describeAttachment(res.filePaths[0]);
});

ipcMain.handle("mao:describeAttachments", (_e, paths: unknown) => {
  if (!Array.isArray(paths)) throw new Error("Invalid attachment.");
  return paths.filter((p): p is string => typeof p === "string" && p.length > 0).slice(0, MAX_ATTACHMENTS).map(describeAttachment);
});

ipcMain.handle("mao:cancel", (_e, key: unknown) => cancelSession(key));

async function cancelSession(key: unknown): Promise<void> {
  const e = entryOf(key);
  const s = e.session;
  // Sesi terminal: Hentikan = Ctrl+C, seperti di terminal biasa.
  if (s instanceof PtySession) s.interrupt();
  else {
    // Hentikan juga menahan antrean, supaya pesan berikutnya tidak langsung jalan tanpa sepengetahuan pengguna.
    e.queue?.pause("Queue paused because the work was stopped.");
    await s.cancel();
  }
}

ipcMain.handle("mao:answerPermission", (_e, key: unknown, requestId: unknown, optionId: unknown) => answerPermissionFor(key, requestId, optionId));

function answerPermissionFor(key: unknown, requestId: unknown, optionId: unknown): void {
  if (typeof requestId !== "string") throw new Error("Invalid requestId.");
  const e = entryOf(key);
  const deleg = delegPerms.get(requestId);
  if (deleg) {
    // Izin dari agent yang sedang mengerjakan tugas titipan.
    delegPerms.delete(requestId);
    e.pendingPermissions.delete(requestId);
    e.log.write("permission_answer", { delegated: true, answer: typeof optionId === "string" ? optionId : "cancelled" });
    deleg.session.answerPermission(deleg.id, typeof optionId === "string" ? optionId : null);
    return;
  }
  const pending = e.pendingPermissions.get(requestId);
  e.pendingPermissions.delete(requestId);
  const choice = typeof optionId === "string" ? pending?.options.get(optionId) : undefined;
  e.log.write("permission_answer", { title: pending?.title, answer: choice ?? "cancelled" });
  const option = typeof optionId === "string" ? optionId : null;
  if (e.session instanceof GroupSession) e.session.answerPermission(requestId, option);
  else acpOf(e).answerPermission(requestId, option);
}

ipcMain.handle("mao:authenticate", async (_e, key: unknown, methodId: unknown, member: unknown) => {
  if (typeof methodId !== "string") throw new Error("Invalid methodId.");
  const s = entryOf(key).session;
  if (s instanceof GroupSession) await s.authenticate(member, methodId);
  else await sessionOf(key).authenticate(methodId);
});

const defaultsFile = () => join(app.getPath("userData"), "last-choices.json");
let lastChoices: Record<string, ConfigChoice[]> | undefined;

/** Model dan upaya terakhir yang dipilih pengguna per agent, dipakai untuk sesi baru. */
function defaultChoices(): Record<string, ConfigChoice[]> {
  if (lastChoices) return lastChoices;
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(defaultsFile(), "utf8"));
  } catch {
    // Belum ada: mulai dari pilihan di sesi tersimpan, yang terbaru menang.
  }
  if (v && typeof v === "object" && !Array.isArray(v)) return (lastChoices = v as Record<string, ConfigChoice[]>);
  lastChoices = {};
  for (const s of store().list()) {
    for (const m of s.group?.members ?? [{ agentId: s.agentId, config: s.config }]) {
      if (!m.agentId || !Array.isArray(m.config)) continue;
      for (const c of m.config) lastChoices[m.agentId] = nextDefaults(lastChoices[m.agentId] ?? [], m.config, c.id);
    }
  }
  return lastChoices;
}

function rememberDefaults(e: Entry, configId: string, member: unknown): void {
  const agentId = e.session instanceof GroupSession ? e.session.memberInfo(member as string)?.agentId : e.agentId;
  if (!agentId) return;
  const session = e.session instanceof GroupSession ? e.session.memberSession(member) : acpOf(e);
  try {
    const all = defaultChoices();
    all[agentId] = nextDefaults(all[agentId] ?? [], session.configChoices, configId);
    writeJsonAtomic(defaultsFile(), all);
  } catch (err) {
    // Pilihan untuk sesi ini sudah berlaku; hanya bawaan sesi baru yang tidak tersimpan.
    e.log.write("defaults_save_failed", { error: err instanceof Error ? err.message : String(err) });
  }
}

ipcMain.handle("mao:setConfigOption", async (_e, key: unknown, configId: unknown, value: unknown, member: unknown) => {
  if (typeof configId !== "string" || (typeof value !== "string" && typeof value !== "boolean")) {
    throw new Error("Invalid settings.");
  }
  const e = entryOf(key);
  if (e.session instanceof GroupSession) await e.session.setConfigOption(member, configId, value);
  else await acpOf(e).setConfigOption(configId, value);
  scheduleSave(key as string);
  rememberDefaults(e, configId, member);
  e.log.write("config_change", { configId, value, ...(typeof member === "string" ? { member } : {}) });
});

// ---------- Registry MCP & Skill ----------

function toggles(v: unknown): Partial<AgentToggles> {
  if (!v || typeof v !== "object") throw new Error("Invalid agent selection.");
  const out: Partial<AgentToggles> = {};
  for (const k of AGENT_IDS) {
    const x = (v as Record<string, unknown>)[k];
    if (typeof x === "boolean") out[k] = x;
  }
  return out;
}

function strRecord(v: unknown): Record<string, string> | undefined {
  if (v === undefined) return undefined;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Invalid data.");
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]));
}

ipcMain.handle("mao:getRegistry", () => registry().view());

// P12: baseline snapshot (names, sources, hashes; never config values) for skill/MCP change detection.
const extensionBaseline = () => join(app.getPath("userData"), "extension-snapshot.json");
const BASELINE_VERSION = 2;
let lastExtensionSnapshot: import("./extension-inventory").ExtensionSnapshotEntry[] | undefined;

ipcMain.handle("mao:getExtensionInventory", async () => {
  const { extensionDrift, extensionSnapshot } = await import("./extension-inventory");
  const configs: Record<string, unknown> = {};
  const inv = await scanExtensions(configs);
  const snap = extensionSnapshot(inv, configs);
  lastExtensionSnapshot = snap;
  let base: typeof snap | undefined;
  try {
    // r22 wrote a bare array with an older hash; reading it would mark every entry "changed", so start over.
    const raw = JSON.parse(readFileSync(extensionBaseline(), "utf8")) as { v?: number; entries?: unknown };
    if (raw?.v === BASELINE_VERSION && Array.isArray(raw.entries)) base = raw.entries as typeof snap;
  } catch {
    // no baseline yet: the first scan becomes it
  }
  if (!base) {
    writeJsonAtomic(extensionBaseline(), { v: BASELINE_VERSION, entries: snap });
    return { ...inv, drift: [] };
  }
  return { ...inv, drift: extensionDrift(base, snap) };
});

ipcMain.handle("mao:ackExtensionDrift", async () => {
  const { extensionSnapshot } = await import("./extension-inventory");
  const configs: Record<string, unknown> = {};
  writeJsonAtomic(extensionBaseline(), { v: BASELINE_VERSION, entries: lastExtensionSnapshot ?? extensionSnapshot(await scanExtensions(configs), configs) });
});

function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
}

async function scanExtensions(configs?: Record<string, unknown>) {
  const { discoverExtensions } = await import("./extension-inventory");
  const shared = registry();
  const claudeHome = shared.agentConfigDir("claude");
  return discoverExtensions({
    claudeHome,
    claudeSettings: process.env.CLAUDE_CONFIG_DIR ? join(claudeHome, ".claude.json") : join(homedir(), ".claude.json"),
    codexHome: shared.agentConfigDir("codex"),
    antigravityHome: shared.agentConfigDir("antigravity"),
    opencodeHome: shared.agentConfigDir("opencode"),
    project: pickedProject,
    managedSkills: new Set(shared.view().skills.map((skill) => skill.name)),
  }, configs);
}

ipcMain.handle("mao:addMcp", (_e, input: unknown) => {
  if (!input || typeof input !== "object") throw new Error("Invalid MCP server data.");
  const i = input as Record<string, unknown>;
  const transport = i.transport === "http" || i.transport === "sse" ? i.transport : "stdio";
  const clean: McpInput = {
    name: String(i.name ?? ""),
    transport,
    command: typeof i.command === "string" ? i.command : undefined,
    args: Array.isArray(i.args) ? i.args.map(String) : undefined,
    env: strRecord(i.env),
    url: typeof i.url === "string" ? i.url : undefined,
    headers: strRecord(i.headers),
    agents: i.agents === undefined ? undefined : toggles(i.agents),
  };
  registry().addMcp(clean);
  return registry().view();
});

ipcMain.handle("mao:importMcpJson", (_e, text: unknown) => {
  if (typeof text !== "string") throw new Error("Invalid JSON text.");
  const added = registry().importJson(text);
  return { added, registry: registry().view() };
});

ipcMain.handle("mao:setMcpAgents", (_e, id: unknown, agents: unknown) => {
  if (typeof id !== "string") throw new Error("Invalid ID.");
  registry().setMcpAgents(id, toggles(agents));
  return registry().view();
});

ipcMain.handle("mao:removeMcp", (_e, id: unknown) => {
  if (typeof id !== "string") throw new Error("Invalid ID.");
  registry().removeMcp(id);
  return registry().view();
});

ipcMain.handle("mao:addSkill", async () => {
  if (!win) return null;
  const res = await dialog.showOpenDialog(win, { title: "Choose a skill folder (containing SKILL.md)", properties: ["openDirectory"] });
  if (res.canceled || !res.filePaths[0]) return null;
  registry().addSkill(res.filePaths[0]);
  return registry().view();
});

ipcMain.handle("mao:setSkillAgents", (_e, name: unknown, agents: unknown) => {
  if (typeof name !== "string") throw new Error("Invalid skill name.");
  registry().setSkillAgents(name, toggles(agents));
  return registry().view();
});

ipcMain.handle("mao:removeSkill", (_e, name: unknown) => {
  if (typeof name !== "string") throw new Error("Invalid skill name.");
  registry().removeSkill(name);
  return registry().view();
});

// ---------- Impor plugin & skill ----------

/** Impor yang sedang ditinjau: hasil pindai dan folder temp-nya (dihapus saat selesai atau batal). */
const pendingImports = new Map<string, { scan: ScanResult; source: string; temp?: string }>();

function cleanupImportTemp(dir: string | undefined): void {
  if (!dir) return;
  const m = /^(.*[\\/]aruniklabs-impor-[^\\/]+)/.exec(dir);
  if (m) rmSync(m[1], { recursive: true, force: true });
}

function clearImports(): void {
  for (const p of pendingImports.values()) cleanupImportTemp(p.temp);
  pendingImports.clear();
}

function previewOf(scan: ScanResult, source: string, temp?: string): ImportPreview {
  clearImports();
  const id = randomUUID();
  pendingImports.set(id, { scan, source, temp });
  const marks = registry().previewItems(scan);
  return {
    id,
    title: scan.title,
    source,
    notes: scan.notes,
    skills: marks.skills,
    plugins: scan.plugins.map((p, i) => ({
      name: p.name,
      description: p.description,
      format: p.format,
      exists: marks.plugins[i].exists,
      skills: marks.plugins[i].skills,
      mcp: marks.plugins[i].mcp,
      notes: p.notes,
    })),
  };
}

async function scanOrCleanup(dir: string, source: string, temp?: string, title?: string): Promise<ImportPreview> {
  try {
    const { scanFolder } = await import("./importer");
    return previewOf(scanFolder(dir, title), source, temp);
  } catch (err) {
    cleanupImportTemp(temp);
    throw err;
  }
}

ipcMain.handle("mao:importPick", async (_e, kind: unknown): Promise<ImportPreview | null> => {
  if (!win) return null;
  if (kind === "folder") {
    const res = await dialog.showOpenDialog(win, { title: "Choose a plugin or skill folder", properties: ["openDirectory"] });
    if (res.canceled || !res.filePaths[0]) return null;
    return scanOrCleanup(res.filePaths[0], res.filePaths[0]);
  }
  const res = await dialog.showOpenDialog(win, {
    title: "Choose a plugin or skill file",
    properties: ["openFile"],
    filters: [{ name: "Plugin or skill (.zip, .skill, .plugin)", extensions: ["zip", "skill", "plugin"] }],
  });
  if (res.canceled || !res.filePaths[0]) return null;
  const file = res.filePaths[0];
  const { extractZip } = await import("./importer");
  const dir = extractZip(file);
  return scanOrCleanup(dir, file, dir, file.replace(/^.*[\\/]/, "").replace(/\.(zip|skill|plugin)$/i, ""));
});

ipcMain.handle("mao:importUrl", async (_e, url: unknown): Promise<ImportPreview> => {
  if (typeof url !== "string") throw new Error("Invalid address.");
  const { parseGitUrl, newTempDir, gitSubdir } = await import("./importer");
  const src = parseGitUrl(url);
  const temp = newTempDir();
  const clone = join(temp, "repo");
  try {
    await git.cloneShallow(src.url, clone, src.branch);
  } catch (err) {
    cleanupImportTemp(temp);
    throw new Error(`The repo could not be downloaded. Make sure the address is correct and the repo is public. (${err instanceof Error ? err.message : String(err)})`);
  }
  let dir: string;
  try {
    dir = gitSubdir(clone, src.subdir);
  } catch (err) {
    cleanupImportTemp(temp);
    throw err;
  }
  const title = (src.subdir?.split("/").pop() || src.url.replace(/\.git$/, "").split("/").pop()) ?? "repo";
  return scanOrCleanup(dir, url.trim(), temp, title);
});

ipcMain.handle("mao:importApply", (_e, id: unknown, keys: unknown): ImportResult => {
  const p = typeof id === "string" ? pendingImports.get(id) : undefined;
  if (!p) throw new Error("The import preview has expired. Import again.");
  if (!Array.isArray(keys)) throw new Error("Invalid import selection.");
  try {
    const res = registry().importScan(p.scan, p.source, new Set(keys.filter((k): k is string => typeof k === "string")));
    return { registry: registry().view(), ...res };
  } finally {
    cleanupImportTemp(p.temp);
    pendingImports.delete(id as string);
  }
});

ipcMain.handle("mao:importCancel", () => {
  clearImports();
});

ipcMain.handle("mao:removePlugin", (_e, name: unknown) => {
  if (typeof name !== "string") throw new Error("Invalid plugin name.");
  registry().removePlugin(name);
  return registry().view();
});

ipcMain.handle("mao:openSessionFolder", async (_e, key: unknown) => {
  const e = entryOf(key);
  await shell.openPath(e.agentCwd);
});

ipcMain.handle("mao:openLogsFolder", async () => {
  mkdirSync(logsDir(), { recursive: true });
  await shell.openPath(logsDir());
});

ipcMain.handle("mao:closeSession", async (_e, key: unknown): Promise<CloseResult> => closeEntry(key as string, entryOf(key)));

/** Salinan yang tidak boleh dihapus karena masih ada terminal hidup di dalamnya; dicoba lagi saat terminalnya ditutup. */
const heldWorktrees = new Set<git.Worktree>();

function terminalIn(dir: string): boolean {
  return usedBy(dir, [...sessions.values()].filter((e) => e.session instanceof PtySession && e.session.isRunning).map((e) => e.cwd));
}

async function removeHeldWorktrees(): Promise<void> {
  // Sesi yang dilanjutkan bisa memakai salinan itu lagi.
  const used = new Set([...sessions.values()].flatMap((e) => [e.wt?.path, ...[...(e.memberWts?.values() ?? [])].map((m) => m.wt.path)]));
  for (const wt of heldWorktrees) {
    if (used.has(wt.path) || terminalIn(wt.path)) continue;
    heldWorktrees.delete(wt);
    try {
      if (!(await git.hasUnmergedWork(wt))) await git.removeWorktree(wt);
    } catch {
      // Salinan dibiarkan; lebih aman daripada kehilangan perubahan.
    }
  }
}

/** Menutup sesi. Salinan tanpa perubahan yang belum digabung dihapus; yang masih berisi perubahan disimpan sebagai branch. */
async function closeEntry(key: string, entry: Entry): Promise<CloseResult> {
  for (const kill of entry.scripts ?? []) kill();
  hub().dropSession(key);
  entry.session.close(); // hentikan agent dulu supaya file di salinan tidak sedang dipakai
  saveEntry(key, entry);
  entry.log.write("session_close");
  sessions.delete(key);
  forgetWorking(key);
  costs().forget(key);
  const wts = [...(entry.wt ? [entry.wt] : []), ...[...(entry.memberWts?.values() ?? [])].map((m) => m.wt)];
  const kept: string[] = [];
  let keptForTerminal = false;
  for (const wt of wts) {
    try {
      if (await git.hasUnmergedWork(wt)) kept.push(wt.branch);
      else if (terminalIn(wt.path)) {
        heldWorktrees.add(wt);
        keptForTerminal = true;
      } else await git.removeWorktree(wt);
    } catch {
      kept.push(wt.branch);
    }
  }
  if (entry.session instanceof PtySession) await removeHeldWorktrees();
  return { ...(kept.length ? { keptBranch: kept.join(", ") } : {}), ...(keptForTerminal ? { keptForTerminal } : {}) };
}

// ---------- Sesi tersimpan ----------

function savedWorktrees(s: SavedSession | SavedSessionMetadata): git.Worktree[] {
  return [...(s.wt ? [s.wt] : []), ...(s.memberWts ?? []).map((m) => m.wt)];
}

/** Sesi yang sedang dilanjutkan; mencegah klik ganda menjalankan dua agent selagi salinan dibuat ulang. */
const resuming = new Set<string>();

/** Alasan sesi tersimpan tidak bisa dilanjutkan, atau null kalau bisa. */
function resumeBlocker(s: SavedSession | SavedSessionMetadata): string | null {
  if (s.cleaned) return "This session's working copy was cleaned up, so the session is read-only.";
  const dirs = s.memberWts?.length ? s.memberWts.map((m) => m.cwd) : [s.agentCwd];
  // Folder di dalam salinan yang repo asalnya masih ada bisa dibuat ulang saat sesi dilanjutkan.
  const wts = savedWorktrees(s);
  if (dirs.some((d) => !existsSync(d) && !wts.some((w) => existsSync(w.root) && (d === w.path || d.startsWith(w.path + sep))))) {
    return s.wt || s.memberWts?.length
      ? "This session's working copy was deleted (usually when the session was closed without unmerged changes)."
      : "This session's working folder no longer exists.";
  }
  const ids = s.kind === "group" ? (s.group?.members ?? []).map((m) => m.agentId) : s.agentId ? [s.agentId] : [];
  if (!ids.length) return "Incomplete session data.";
  for (const id of ids) {
    const a = getAgent(id);
    if (!a || !resolveLaunch(app.getAppPath(), a)) return `${a?.name ?? id} is not installed on this computer.`;
  }
  return null;
}

ipcMain.handle("mao:listSaved", (): SavedSessionSummary[] =>
  store()
    .listMetadata()
    .filter((s) => !sessions.has(s.key))
    .map((s) => ({
      key: s.key,
      kind: s.kind,
      title: s.title,
      cwd: s.cwd,
      agentId: s.agentId,
      ...(s.group ? { group: { layout: s.group.layout, settings: s.group.settings, members: s.group.members.map((m) => ({ id: m.id, agentId: m.agentId, name: m.name, state: "closed" as const, ...(m.worktree ? { worktree: m.worktree } : {}) })) } } : {}),
      ...(s.wt ? { worktree: { branch: s.wt.branch, into: s.into ?? null } } : {}),
      eventCount: s.eventCount,
      updatedAt: s.updatedAt,
      blocked: resumeBlocker(s),
      ...(s.pinned ? { pinned: true } : {}),
      ...(s.archived ? { archived: true } : {}),
      ...(s.cost ? { cost: s.cost } : {}),
    })),
);

ipcMain.handle("mao:loadSavedEvents", (_e, key: unknown): SavedItem[] => {
  const saved = typeof key === "string" ? store().get(key) : undefined;
  if (!saved) throw new Error("Saved session not found.");
  return saved.transcript;
});

ipcMain.handle("mao:searchSavedEvents", (_e, query: unknown): string[] =>
  typeof query === "string" ? store().searchKeys(query.slice(0, 512)) : [],
);

ipcMain.handle("mao:forgetSession", (_e, key: unknown) => {
  if (typeof key !== "string") throw new Error("Invalid session key.");
  const t = saveTimers.get(key);
  if (t) clearTimeout(t);
  saveTimers.delete(key);
  if (sessions.has(key)) {
    void removeHeldWorktrees();
    return;
  }
  const saved = store().get(key);
  store().remove(key);
  // Salinan kerja sesi yang dihapus ikut dibersihkan, kecuali masih berisi perubahan yang belum digabung.
  if (saved) void cleanWorktrees(saved).catch(() => undefined);
  // Ref checkpoint sesi ini tidak dibutuhkan lagi.
  if (saved?.checkpoints) {
    // Salinan berbagi ref dengan repo aslinya, jadi cukup dari satu folder yang masih ada.
    const dirs = [...new Set([...saved.checkpoints.list.flatMap((c) => c.dirs.map((d) => d.dir)), saved.cwd])];
    const dir = dirs.find((d) => existsSync(d));
    if (dir) void git.dropCheckpoints(dir, `refs/aruniklabs/cp/${key}/`).catch(() => undefined);
  }
});

ipcMain.handle("mao:resumeSession", async (_e, keyArg: unknown): Promise<StartResult> => {
  if (typeof keyArg !== "string") throw new Error("Invalid session key.");
  if (resuming.has(keyArg)) throw new Error("This session is already being resumed.");
  resuming.add(keyArg);
  try {
    return await resumeSession(keyArg);
  } finally {
    resuming.delete(keyArg);
  }
});

async function resumeSession(key: string): Promise<StartResult> {
  const running = sessions.get(key);
  if (running) {
    // Sesi yang agent-nya sudah berhenti (ditutup atau terputus): hentikan sisanya tanpa menghapus salinannya.
    if (running.session instanceof PtySession) throw new Error("A terminal agent session cannot be resumed.");
    if (running.session.isBusy || running.running) throw new Error("This session is still working.");
    if (running.queue?.hasHeld) throw new Error("Resend or cancel the interrupted prompt first.");
    saveEntry(key, running);
    running.session.close();
    sessions.delete(key);
    forgetWorking(key);
  }
  const saved = store().get(key);
  if (!saved) throw new Error("Session notes not found.");
  const blocked = resumeBlocker(saved);
  if (blocked) throw new Error(blocked);
  for (const wt of savedWorktrees(saved)) await git.restoreWorktree(wt);
  // Subfolder yang tidak ada di Git tidak ikut kembali.
  if ((saved.memberWts?.length ? saved.memberWts.map((m) => m.cwd) : [saved.agentCwd]).some((d) => !existsSync(d))) {
    throw new Error("This session's working folder no longer exists.");
  }

  const entry: Entry = {
    session: undefined as unknown as AgentSession,
    agentName: saved.agentName ?? saved.title,
    agentId: saved.agentId,
    agentCwd: saved.agentCwd,
    cwd: saved.cwd,
    wt: saved.wt,
    log: new ActionLog(logsDir(), key, saved.kind === "group" ? "group" : saved.agentId ?? "agent"),
    pendingPermissions: new Map(),
    transcript: saved.transcript,
    createdAt: saved.createdAt,
    title: saved.title,
    into: saved.into ?? null,
    shareMemory: saved.shareMemory,
    checkpoints: saved.checkpoints,
    pinned: saved.pinned,
    turns: saved.turns,
    importedFrom: saved.importedFrom,
    cost: saved.cost,
  };
  entry.log.write("session_resume", { kind: saved.kind });
  if (saved.archived) send(key, { kind: "meta", archived: false });
  // Pulihkan antrean tersimpan (termasuk prompt yang sedang berjalan saat aplikasi berhenti).
  queueOf(key, entry);

  if (saved.kind === "group" && saved.group) {
    const g = saved.group;
    const group = newGroup(key, entry, g.layout);
    for (const m of saved.memberWts ?? []) entry.memberWts!.set(m.id, { wt: m.wt, cwd: m.cwd });
    group.restore(g);
    entry.session = group;
    entry.agentName = `Group ${g.members.map((m) => m.name).join(", ")}`;
    sessions.set(key, entry);
    for (const m of g.members) {
      const cwd = entry.memberWts?.get(m.id)?.cwd ?? entry.agentCwd;
      const { session } = makeAgentSession(m.agentId, cwd, () => undefined, undefined, key);
      session.resumeFrom(m.acpSessionId, []);
      group.restoreMember(m, session);
      void session.start();
    }
    return { key, group: true, worktree: saved.wt ? { branch: saved.wt.branch, into: saved.into ?? null } : undefined };
  }

  const agent = saved.agentId ? getAgent(saved.agentId) : undefined;
  if (!agent) throw new Error("The agent for this session is unknown.");
  const memory = saved.shareMemory ? new ProjectMemory(app.getPath("userData"), saved.cwd, agent.name, saved.wt?.branch) : undefined;
  const { session, notes } = makeAgentSession(agent.id, saved.agentCwd, (event) => {
    logEvent(entry, event);
    send(key, event);
  }, memory, key);
  session.resumeFrom(saved.acpSessionId, saved.history ?? []);
  session.restoreChoices(saved.config);
  entry.session = session;
  entry.agentName = agent.name;
  sessions.set(key, entry);
  for (const n of notes) send(key, n);
  void session.start();
  return { key, worktree: saved.wt ? { branch: saved.wt.branch, into: saved.into ?? null } : undefined };
}

// ---------- Script proyek ----------

let scriptStore: ProjectScriptStore | undefined;
function scripts(): ProjectScriptStore {
  scriptStore ??= new ProjectScriptStore(join(app.getPath("userData"), "project-scripts.json"));
  return scriptStore;
}

function track(entry: Entry, kill: () => void): () => void {
  entry.scripts ??= new Set();
  entry.scripts.add(kill);
  return () => entry.scripts?.delete(kill);
}

function tail(text: string, lines = 12): string {
  return text.trimEnd().split(/\r?\n/).slice(-lines).join("\n");
}

/** Menjalankan script persiapan proyek di salinan baru. Pesan pertama ke agent menunggu ini selesai. */
function startSetup(key: string, entry: Entry, dir: string): void {
  const cmd = scripts().get(entry.cwd).setup;
  if (!cmd) return;
  send(key, { kind: "step", text: `Preparing copy: ${cmd}`, tone: "info" });
  entry.log.write("setup_start", { command: cmd, dir });
  const run = runScript(cmd, dir, (t) => send(key, { kind: "log", text: t }));
  const untrack = track(entry, run.kill);
  const p = run.done.then((r) => {
    untrack();
    entry.log.write("setup_end", { code: r.code, timedOut: r.timedOut });
    if (r.code === 0) send(key, { kind: "step", text: "Copy setup finished.", tone: "ok" });
    else {
      send(key, {
        kind: "notice",
        level: "error",
        text: `Copy setup failed${r.timedOut ? " (timed out)" : r.code !== null ? ` (code ${r.code})` : ""}. The agent can still be used. End of output:
${tail(r.output)}`,
      });
    }
  });
  entry.setup = Promise.all([entry.setup, p]).then(() => undefined);
}

ipcMain.handle("mao:getProjectScripts", (_e, cwd: unknown) => {
  if (!validDir(cwd)) throw new Error("Invalid folder.");
  return { ...scripts().get(cwd), suggested: suggestSetup(cwd) };
});

ipcMain.handle("mao:setProjectScripts", (_e, cwd: unknown, value: unknown) => {
  if (!validDir(cwd)) throw new Error("Invalid folder.");
  return { ...scripts().set(cwd, value), suggested: suggestSetup(cwd) };
});

ipcMain.handle("mao:runAction", (_e, keyArg: unknown, name: unknown) => {
  const entry = entryOf(keyArg);
  const key = keyArg as string;
  if (entry.action) throw new Error(`Action "${entry.action.name}" is still running.`);
  const action = scripts().get(entry.cwd).actions.find((a) => a.name === name);
  if (!action) throw new Error("Action not found. Check the project script.");
  send(key, { kind: "step", text: `Running action ${action.name}: ${action.command}`, tone: "info" });
  entry.log.write("action_start", { name: action.name, command: action.command });
  const run = runScript(action.command, entry.agentCwd, (t) => send(key, { kind: "log", text: t }), 60 * 60_000);
  const untrack = track(entry, run.kill);
  entry.action = { name: action.name, kill: run.kill };
  send(key, { kind: "action", name: action.name });
  void run.done.then((r) => {
    untrack();
    entry.action = undefined;
    send(key, { kind: "action", name: null });
    entry.log.write("action_end", { name: action.name, code: r.code });
    if (r.code === 0) send(key, { kind: "step", text: `Action ${action.name} finished.`, tone: "ok" });
    else send(key, { kind: "notice", level: "error", text: `Action ${action.name} ${r.code === null ? "stopped" : `failed (code ${r.code})`}. End of output:
${tail(r.output)}` });
  });
});

ipcMain.handle("mao:stopAction", (_e, keyArg: unknown) => {
  entryOf(keyArg).action?.kill();
});

// ---------- Jadwal ----------

let schedulerModule: Promise<typeof import("./scheduler")> | undefined;
function loadScheduler(): Promise<typeof import("./scheduler")> {
  return (schedulerModule ??= import("./scheduler"));
}
let scheduleStore: ScheduleStore | undefined;
function scheduleStoreOf(mod: typeof import("./scheduler")): ScheduleStore {
  scheduleStore ??= new mod.ScheduleStore(join(app.getPath("userData"), "schedules.json"));
  return scheduleStore;
}
let scheduleTimer: NodeJS.Timeout | undefined;

const scheduleView = (mod: typeof import("./scheduler"), s: Schedule) => ({ ...s, nextRun: mod.nextRun(s, new Date()) });

ipcMain.handle("mao:listSchedules", async () => {
  const mod = await loadScheduler();
  return scheduleStoreOf(mod).list().map((s) => scheduleView(mod, s));
});
ipcMain.handle("mao:saveSchedule", async (_e, input: unknown) => {
  const cwd = input && typeof input === "object" ? (input as { cwd?: unknown }).cwd : undefined;
  if (!validDir(cwd)) throw new Error("Invalid working folder.");
  const mod = await loadScheduler();
  return scheduleView(mod, scheduleStoreOf(mod).save(input));
});
ipcMain.handle("mao:removeSchedule", async (_e, id: unknown) => {
  if (typeof id === "string") {
    const mod = await loadScheduler();
    scheduleStoreOf(mod).remove(id);
  }
});

/** Memeriksa jadwal tiap 30 detik. Yang sudah waktunya diteruskan ke tampilan, yang membuka sesi dan mengirim perintahnya. */
async function checkSchedules(): Promise<void> {
  if (!win || win.isDestroyed()) return;
  const mod = await loadScheduler();
  if (!win || win.isDestroyed()) return;
  const store = scheduleStoreOf(mod);
  const now = new Date();
  for (const s of mod.dueSchedules(store.list(), now)) {
    store.markRun(s.id, now.getTime());
    win.webContents.send("mao:scheduleDue", scheduleView(mod, { ...s, lastRun: now.getTime() }));
  }
}

// ---------- Impor sesi lama Claude Code / Codex ----------

ipcMain.handle("mao:listForeignSessions", () => {
  const imported = new Map<string, string>();
  for (const s of store().listMetadata()) if (s.importedFrom) imported.set(s.importedFrom, s.key);
  return listForeign().map((f) => ({ ...f, ...(imported.has(f.file) ? { imported: imported.get(f.file) } : {}) }));
});

ipcMain.handle("mao:importForeignSession", (_e, file: unknown, agentArg: unknown) => {
  if (typeof file !== "string" || (agentArg !== "claude" && agentArg !== "codex")) throw new Error("Invalid data.");
  const agent = getAgent(agentArg);
  if (!agent) throw new Error("Unknown agent.");
  const parsed = readForeign(file, agentArg as ForeignAgent);
  if (!parsed.cwd) throw new Error("This session's working folder is not recorded, so it cannot be imported.");
  const key = randomUUID();
  const now = Date.now();
  const transcript: SavedSession["transcript"] = [];
  appendItem(transcript, { kind: "step", text: `Imported from ${agent.name}. When resumed, the agent receives a summary of this conversation.`, tone: "info" });
  for (const t of parsed.history) {
    appendItem(transcript, { kind: "message", role: "user", text: t.request });
    if (t.response) appendItem(transcript, { kind: "message", role: "agent", text: t.response });
    else if (t.tools?.length) appendItem(transcript, { kind: "step", text: `${t.tools.length} tool steps without a text answer`, tone: "info" });
  }
  const title = parsed.history[0].request.replace(/\s+/g, " ").slice(0, 80);
  store().save({
    version: 1, key, kind: "single", title, createdAt: now, updatedAt: now,
    cwd: parsed.cwd, agentCwd: parsed.cwd, agentId: agent.id, agentName: agent.name,
    // Claude Code bisa memuat ulang sesinya sendiri lewat ACP; kalau gagal, ringkasan riwayat yang dipakai.
    ...(agentArg === "claude" && parsed.id ? { acpSessionId: parsed.id } : {}),
    history: parsed.history, importedFrom: file, transcript,
  });
  return key;
});

// ---------- Akun agent ----------

let accountStore: AccountStore | undefined;
function accounts(): AccountStore {
  accountStore ??= new AccountStore(join(app.getPath("userData"), "accounts.json"), join(app.getPath("userData"), "accounts"));
  return accountStore;
}

/** Lingkungan untuk menjalankan agent: akun aktif. */
function agentEnv(agentId: string): NodeJS.ProcessEnv {
  return { ...process.env, ...accounts().envFor(agentId) };
}

ipcMain.handle("mao:listAccounts", () =>
  Object.fromEntries(ACCOUNT_AGENTS.map((a) => [a, { accounts: accounts().list(a), active: accounts().active(a) }])));
ipcMain.handle("mao:addAccount", (_e, agent: unknown, name: unknown) => {
  if (!isAccountAgent(agent) || typeof name !== "string") throw new Error("Invalid data.");
  return accounts().add(agent, name);
});
ipcMain.handle("mao:removeAccount", (_e, agent: unknown, id: unknown) => {
  if (!isAccountAgent(agent) || typeof id !== "string") throw new Error("Invalid data.");
  accounts().remove(agent, id);
});
ipcMain.handle("mao:setActiveAccount", (_e, agent: unknown, id: unknown) => {
  if (!isAccountAgent(agent) || (id !== null && typeof id !== "string")) throw new Error("Invalid data.");
  accounts().setActive(agent, id as string | null);
});

// ---------- Pemakaian dari riwayat lokal agent ----------

ipcMain.handle("mao:getAgentUsage", async () => {
  const { usageHistory } = await import("./usage-history");
  const claude = [claudeDir(), ...accounts().list("claude").map((a) => join(accounts().dir("claude", a.id), "projects"))];
  const codex = [codexDir(), ...accounts().list("codex").map((a) => join(accounts().dir("codex", a.id), "sessions"))];
  return usageHistory(claude, codex, 14);
});

ipcMain.handle("mao:getQuota", async () => {
  const { quotaFor } = await import("./usage-history");
  const out: Record<string, QuotaInfo> = {};
  out["claude:"] = quotaFor("claude", claudeDir());
  out["codex:"] = quotaFor("codex", codexDir());
  for (const a of accounts().list("claude")) out[`claude:${a.id}`] = quotaFor("claude", join(accounts().dir("claude", a.id), "projects"));
  for (const a of accounts().list("codex")) out[`codex:${a.id}`] = quotaFor("codex", join(accounts().dir("codex", a.id), "sessions"));
  return out;
});

let voiceStore: Promise<import("./voice").VoiceStore> | undefined;
function voice(): Promise<import("./voice").VoiceStore> {
  voiceStore ??= import("./voice").then((mod) => new mod.VoiceStore(join(app.getPath("userData"), "voice.json"), {
    available: () => safeStorageGuard.available(),
    encrypt: (plain) => safeStorage.encryptString(plain).toString("base64"),
    decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, "base64")),
  }));
  return voiceStore;
}
ipcMain.handle("mao:getVoice", async () => (await voice()).view());
ipcMain.handle("mao:setVoice", async (_e, input: unknown) => (await voice()).set(input));
ipcMain.handle("mao:transcribe", async (_e, wav: Uint8Array) => (await voice()).transcribe(wav));
ipcMain.handle("mao:speak", async (_e, text: string) => (await voice()).speak(text));

const limitReads = new Map<string, { at: number; result: Promise<QuotaInfo["limits"]> }>();
ipcMain.handle("mao:getAccountLimits", async () => {
  const mod = await import("./account-limits");
  const out: Record<string, QuotaInfo["limits"]> = {};
  const readNow = async (agent: "claude" | "antigravity", id: string | null): Promise<QuotaInfo["limits"]> => {
    const env = { ...process.env, ...accounts().envFor(agent, id) };
    const launch = resolveLaunch(app.getAppPath(), getAgent(agent)!, env);
    if (agent === "claude") return mod.readClaudeLimits(await mod.loadQuery(app.getAppPath()), launch?.env ?? env, homedir());
    if (!launch) throw new Error("Antigravity is not installed.");
    return mod.readAntigravityLimits(launch.command, launch.env ?? env, homedir());
  };
  await Promise.all((["claude", "antigravity"] as const).flatMap((agent) => [null, ...accounts().list(agent).map((a) => a.id)].map(async (id) => {
    const key = `${agent}:${id ?? ""}`;
    let read = limitReads.get(key);
    // Setiap pembacaan menyalakan proses agent sebentar, jadi hasilnya dipakai ulang selama satu menit.
    if (!read || Date.now() - read.at > 60_000) {
      read = { at: Date.now(), result: readNow(agent, id) };
      limitReads.set(key, read);
      read.result.catch(() => limitReads.delete(key));
    }
    try {
      out[key] = await read.result;
    } catch {
      // Tidak masuk hasil: tampilan menulis "Quota unavailable".
    }
  })));
  return out;
});

// ---------- Pembagian tugas antar agent ----------

let delegationHub: DelegationHub | undefined;
/** Izin yang diminta agent penerima tugas titipan: id yang ditampilkan → sesi dan id aslinya. */
const delegPerms = new Map<string, { session: AgentSession; id: string }>();

function hub(): DelegationHub {
  delegationHub ??= new DelegationHub(runDelegated);
  return delegationHub;
}

/** Server MCP "nayaka" untuk sesi ini, atau null kalau pembagian tugas tidak aktif. */
function delegationServer(key: string, agentId: AgentId, agentName: string, cwd: string): acp.McpServer | null {
  if (!readSettings().delegation) return null;
  const others: Record<string, string> = {};
  for (const a of listAgents(app.getAppPath())) {
    if (a.kind === "acp" && a.installed && a.id !== agentId) others[a.id] = a.name;
  }
  if (!Object.keys(others).length) return null;
  const reg = hub().registerSync({ key, cwd, from: agentName, agents: others });
  if (!reg) return null;
  const script = join(__dirname, "delegate-mcp.js");
  if (!existsSync(script)) return null;
  return {
    name: "nayaka",
    command: process.execPath,
    args: [script],
    env: [
      { name: "ELECTRON_RUN_AS_NODE", value: "1" },
      { name: "ARUNIK_URL", value: reg.url },
      { name: "ARUNIK_TOKEN", value: reg.token },
      { name: "ARUNIK_FROM", value: agentName },
      { name: "ARUNIK_AGENTS", value: Object.entries(others).map(([id, n]) => `${id}=${n}`).join(";") },
    ],
  };
}

/** Menjalankan tugas titipan: agent lain di folder yang sama, tanpa percakapan sebelumnya. */
function runDelegated(parent: DelegationParent, agentId: string, task: string, taskId: string) {
  const key = parent.key;
  const name = parent.agents[agentId] ?? agentId;
  const entry = sessions.get(key);
  entry?.log.write("delegate_start", { id: taskId, from: parent.from, to: agentId, task });
  send(key, { kind: "step", text: `${parent.from} asked ${name} to work on: ${task.length > 160 ? `${task.slice(0, 160)}…` : task}`, tone: "info" });
  let failure = "";
  const mine = new Set<string>();
  const { session } = makeAgentSession(agentId as AgentId, parent.cwd, (ev) => {
    if (ev.kind === "permission") {
      const shown = `deleg-${taskId}-${ev.requestId}`;
      delegPerms.set(shown, { session, id: ev.requestId });
      mine.add(shown);
      const e2 = { ...ev, requestId: shown, title: `${name} (task from ${parent.from}): ${ev.title}` };
      if (entry) logEvent(entry, e2);
      send(key, e2);
    } else if (ev.kind === "state" && (ev.state === "error" || ev.state === "needs_auth")) {
      failure = ev.state === "needs_auth" ? `${name} needs login first.` : ev.detail ?? `${name} stopped because of an error.`;
    }
  });
  const stopFns = entry ? track(entry, () => session.close()) : () => undefined;
  const done = (async () => {
    try {
      await session.start();
      if (!session.isReady) throw new Error(failure || `${name} could not start.`);
      const r = await session.prompt(task, [], { display: false });
      if (r.stopReason === "cancelled") throw new Error(`${name} was stopped before finishing.`);
      return r.response.trim() || `(${name} finished without a text answer)`;
    } finally {
      stopFns();
      session.close();
      for (const id of mine) delegPerms.delete(id);
    }
  })();
  done.then(
    (text) => {
      entry?.log.write("delegate_end", { id: taskId, to: agentId, chars: text.length, answer: text.slice(0, 20_000) });
      send(key, { kind: "step", text: `${name} finished the task from ${parent.from}.`, tone: "ok" });
    },
    (err) => {
      entry?.log.write("delegate_end", { id: taskId, to: agentId, error: String(err) });
      send(key, { kind: "notice", level: "error", text: `Task for ${name} failed: ${err instanceof Error ? err.message : String(err)}` });
    },
  );
  return { done, stop: () => session.close() };
}

ipcMain.handle("mao:getDelegation", () => readSettings().delegation);
ipcMain.handle("mao:setDelegation", (_e, on: unknown) => {
  writeSettings({ ...readSettings(), delegation: on === true });
});

// ---------- Akses jarak jauh (HP) ----------

interface RemoteConfig {
  enabled: boolean;
  lan: boolean;
  port: number;
  token: string;
}

function remoteFile(): string {
  return join(app.getPath("userData"), "remote.json");
}

function newRemoteToken(): string {
  return randomBytes(24).toString("hex");
}

function readRemote(): RemoteConfig {
  try {
    const v = JSON.parse(readFileSync(remoteFile(), "utf8")) as Partial<RemoteConfig>;
    const port = typeof v.port === "number" && Number.isInteger(v.port) && v.port >= 1024 && v.port <= 65535 ? v.port : 47822;
    return { enabled: v.enabled === true, lan: v.lan === true, port, token: typeof v.token === "string" && v.token.length >= 32 ? v.token : newRemoteToken() };
  } catch {
    return { enabled: false, lan: false, port: 47822, token: newRemoteToken() };
  }
}

function writeRemote(c: RemoteConfig): void {
  writeFileSync(remoteFile(), JSON.stringify(c), { mode: 0o600 });
}

let remoteModule: Promise<typeof import("./remote")> | undefined;
function loadRemote(): Promise<typeof import("./remote")> {
  return (remoteModule ??= import("./remote"));
}
let remoteServer: RemoteServer | undefined;
async function remote(): Promise<RemoteServer> {
  const { RemoteServer: RemoteServerClass } = await loadRemote();
  remoteServer ??= new RemoteServerClass(
    {
      list: () =>
        [...sessions.entries()]
          .filter(([, e]) => !(e.session instanceof PtySession))
          .map(([key, e]) => ({
            key,
            title: e.title ?? e.agentName,
            agent: e.agentName,
            state: e.session instanceof PtySession ? ("idle" as const) : e.session.isBusy || e.running ? ("busy" as const) : ("idle" as const),
            pending: e.pendingPermissions.size,
          })),
      messages: (key, limit) =>
        (entryOf(key).transcript ?? [])
          .flatMap((i) => (i.event.kind === "message" && (i.event.role === "user" || i.event.role === "agent") ? [{ role: i.event.role, text: i.event.text.slice(0, 6000) }] : []))
          .slice(-limit),
      permissions: (key) => [...entryOf(key).pendingPermissions.entries()].map(([id, p]) => ({ id, title: p.title, options: [...p.options.entries()].map(([oid, name]) => ({ id: oid, name })) })),
      send: async (key, text) => {
        const e = entryOf(key);
        if (e.session instanceof PtySession) throw new Error("Terminal sessions do not accept prompts here.");
        if (e.session.isBusy || e.running) throw new Error("The agent is still working.");
        if (costs().overBudget()) throw new Error("Daily cost limit exceeded.");
        await runPrompt(key, e, text, []);
      },
      cancel: (key) => cancelSession(key),
      answer: (key, id, option) => answerPermissionFor(key, id, option),
    },
    readRemote().token,
  );
  return remoteServer;
}

/** Base URLs for the remote access page: localhost, plus LAN addresses when LAN mode is on. */
function remoteHosts(c: RemoteConfig): string[] {
  const hosts = ["localhost"];
  if (c.lan) {
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) hosts.push(a.address);
    }
  }
  return hosts.map((host) => `http://${host}:${c.port}`);
}

function remoteViewOf(r: RemoteServer) {
  const c = readRemote();
  const running = r.running;
  const urls = running ? remoteHosts(c).map((base) => `${base}/?t=${c.token}`) : [];
  return { enabled: c.enabled, lan: c.lan, port: c.port, running, urls };
}

async function remoteView() {
  return remoteViewOf(await remote());
}

function pairViewOf(r: RemoteServer): { expiresAt: number; urls: string[] } {
  if (!r.running) throw new Error("Remote access is off. Turn it on in Settings first.");
  const c = readRemote();
  const { code, expiresAt } = r.createPairing();
  return { expiresAt, urls: remoteHosts(c).map((base) => `${base}/#pair=${code}`) };
}

/** One-time pairing links, used by the CLI and Settings. */
async function createPairView(): Promise<{ expiresAt: number; urls: string[] }> {
  return pairViewOf(await remote());
}

function createPairViewSync(): { expiresAt: number; urls: string[] } {
  if (!remoteServer) throw new Error("Remote access is off. Turn it on in Settings first.");
  return pairViewOf(remoteServer);
}

async function applyRemote(): Promise<void> {
  const c = readRemote();
  const r = await remote();
  r.setToken(c.token);
  if (c.enabled) await r.start({ port: c.port, lan: c.lan });
  else await r.stop();
}

ipcMain.handle("mao:getRemote", () => remoteView());
ipcMain.handle("mao:createRemotePair", () => createPairView());
ipcMain.handle("mao:setRemote", async (_e, v: unknown) => {
  const o = (v && typeof v === "object" ? v : {}) as { enabled?: unknown; lan?: unknown; newToken?: unknown };
  const c = readRemote();
  const next: RemoteConfig = {
    ...c,
    enabled: typeof o.enabled === "boolean" ? o.enabled : c.enabled,
    lan: typeof o.lan === "boolean" ? o.lan : c.lan,
    token: o.newToken === true ? newRemoteToken() : c.token,
  };
  writeRemote(next);
  try {
    await applyRemote();
  } catch (err) {
    writeRemote({ ...next, enabled: false });
    await (await remote()).stop();
    throw new Error(`Server could not start on port ${next.port}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return remoteView();
});

// ---------- Kontrol lokal (CLI nayaka) ----------

let controlModule: Promise<typeof import("./control")> | undefined;
function loadControl(): Promise<typeof import("./control")> {
  return (controlModule ??= import("./control"));
}
let controlServer: ControlServer | undefined;
async function control(): Promise<ControlServer> {
  const { ControlServer: ControlServerClass } = await loadControl();
  controlServer ??= new ControlServerClass(
    {
      list: () =>
        [...sessions.entries()].map(([key, e]) => ({
          key,
          title: e.title ?? e.agentName,
          agent: e.agentName,
          cwd: e.cwd,
          state: e.session instanceof PtySession ? ("idle" as const) : e.session.isBusy || e.running ? ("busy" as const) : ("idle" as const),
        })),
      send: async (key, text, noWait) => {
        const e = entryOf(key);
        if (e.session instanceof PtySession) throw new Error("Terminal sessions do not accept prompts from the CLI.");
        if (e.session.isBusy || e.running) throw new Error("The agent is still working.");
        if (costs().overBudget()) throw new Error("Daily cost limit exceeded.");
        const after = () => {
          if (e.queue?.isPaused) e.queue.resume();
          else void e.queue?.drain();
        };
        if (!noWait) {
          try {
            await runPrompt(key, e, text, []);
          } finally {
            after();
          }
          return;
        }
        void runPrompt(key, e, text, [])
          .catch((err) => send(key, { kind: "notice", level: "error", text: `Could not send prompt: ${err instanceof Error ? err.message : String(err)}` }))
          .finally(after);
      },
      cancel: (key) => cancelSession(key),
      run: ({ agent, cwd, prompt, worktree }) => {
        if (!win || win.isDestroyed()) throw new Error("The app window is not ready.");
        win.webContents.send("mao:automationDue", { name: "CLI", agentId: agent, cwd, worktree, prompt, origin: "cli" });
      },
      wait: async (key, opts) => {
        if (!sessions.has(key)) throw new Error("Session not found.");
        const deadline = Date.now() + opts.timeoutMs;
        for (;;) {
          const e = sessions.get(key);
          if (!e) return { reason: "closed" as const };
          if (e.transcript && opts.output) {
            const hit = e.transcript
              .slice(-200)
              .some((i) => i.event.kind === "message" && i.event.role === "agent" && i.event.text.includes(opts.output!));
            if (hit) return { reason: "output" as const };
          }
          if (e.pendingPermissions.size) return { reason: "permission" as const };
          const busy = !(e.session instanceof PtySession) && (e.session.isBusy || !!e.running);
          if (!busy) return { reason: "idle" as const };
          const left = deadline - Date.now();
          if (left <= 0) return { reason: "timeout" as const };
          await new Promise((r) => setTimeout(r, Math.min(100, left)));
        }
      },
      pair: createPairViewSync,
    },
    join(app.getPath("userData"), "control.json"),
  );
  return controlServer;
}

// ---------- Webhook ----------

let webhookModule: Promise<typeof import("./webhooks")> | undefined;
function loadWebhooks(): Promise<typeof import("./webhooks")> {
  return (webhookModule ??= import("./webhooks"));
}
let webhookStore: WebhookStore | undefined;
let webhookServer: WebhookServer | undefined;
function webhookStoreOf(mod: typeof import("./webhooks")): WebhookStore {
  webhookStore ??= new mod.WebhookStore(join(app.getPath("userData"), "webhooks.json"));
  return webhookStore;
}
function hookServerOf(mod: typeof import("./webhooks")): WebhookServer {
  webhookServer ??= new mod.WebhookServer(webhookStoreOf(mod), ({ hook, prompt }) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send("mao:automationDue", {
      name: hook.name, agentId: hook.agentId, cwd: hook.cwd, worktree: hook.worktree, prompt, origin: "webhook",
    });
  });
  return webhookServer;
}
async function hookServer(): Promise<WebhookServer> {
  return hookServerOf(await loadWebhooks());
}

function webhookViewOf(mod: typeof import("./webhooks")) {
  const store = webhookStoreOf(mod);
  const server = store.server();
  const host = server.public ? "<this-computer-address>" : "127.0.0.1";
  return {
    server,
    running: hookServerOf(mod).isRunning(),
    hooks: store.hooks().map(({ secret, token, ...h }) => ({ ...h, hasSecret: !!secret, url: `http://${host}:${server.port}/hook/${token}` })),
    outgoing: store.outgoing(),
  };
}

ipcMain.handle("mao:getWebhooks", async () => webhookViewOf(await loadWebhooks()));
ipcMain.handle("mao:setWebhookServer", async (_e, value: unknown) => {
  const mod = await loadWebhooks();
  const store = webhookStoreOf(mod);
  const server = hookServerOf(mod);
  store.setServer(value);
  try {
    await server.apply();
  } catch (err) {
    // Gagal menyala (mis. port dipakai): simpan sebagai mati supaya tidak gagal lagi tiap aplikasi dibuka.
    store.setServer({ ...store.server(), enabled: false });
    throw err;
  }
  return webhookViewOf(mod);
});
ipcMain.handle("mao:saveWebhook", async (_e, input: unknown) => {
  const cwd = input && typeof input === "object" ? (input as { cwd?: unknown }).cwd : undefined;
  if (!validDir(cwd)) throw new Error("Invalid working folder.");
  const mod = await loadWebhooks();
  webhookStoreOf(mod).saveHook(input);
  return webhookViewOf(mod);
});
ipcMain.handle("mao:removeWebhook", async (_e, id: unknown) => {
  const mod = await loadWebhooks();
  if (typeof id === "string") webhookStoreOf(mod).removeHook(id);
  return webhookViewOf(mod);
});
ipcMain.handle("mao:setOutgoingWebhook", async (_e, url: unknown) => {
  const mod = await loadWebhooks();
  webhookStoreOf(mod).setOutgoing(url);
  return webhookViewOf(mod);
});
ipcMain.handle("mao:testOutgoingWebhook", async () => {
  const mod = await loadWebhooks();
  const url = webhookStoreOf(mod).outgoing();
  if (!url) throw new Error("Enter the outgoing webhook address first.");
  const err = await mod.sendOutgoing(url, { event: "test", app: "Nayaka", at: new Date().toISOString() });
  if (err) throw new Error(`Test failed: ${err}`);
});

/** Memberi tahu webhook keluar bahwa agent selesai menjawab. */
function notifyOutgoing(key: string, e: Entry, request: string, stopReason: string, response: string): void {
  const at = new Date().toISOString();
  void (async () => {
    const mod = await loadWebhooks();
    const url = webhookStoreOf(mod).outgoing();
    if (!url) return;
    const payload = {
      event: "turn_end",
      app: "Nayaka",
      session: key,
      title: e.title ?? null,
      agent: e.agentName,
      folder: e.cwd,
      stopReason,
      request: request.slice(0, 2000),
      response: response.slice(0, 4000),
      at,
    };
    const err = await mod.sendOutgoing(url, payload);
    if (err) e.log.write("webhook_out_failed", { url, error: err });
  })().catch(() => undefined);
}

// ---------- Judul, sematan, arsip ----------

ipcMain.handle("mao:updateSession", (_e, keyArg: unknown, meta: unknown) => {
  if (typeof keyArg !== "string" || !meta || typeof meta !== "object") throw new Error("Invalid data.");
  const m = meta as { title?: unknown; pinned?: unknown; archived?: unknown };
  const patch: { title?: string; pinned?: boolean; archived?: boolean } = {};
  if (typeof m.title === "string") {
    const t = m.title.trim().slice(0, 120);
    if (!t) throw new Error("Title cannot be empty.");
    patch.title = t;
  }
  if (typeof m.pinned === "boolean") patch.pinned = m.pinned;
  if (typeof m.archived === "boolean") patch.archived = m.archived;
  const e = sessions.get(keyArg);
  if (e) {
    if (patch.title) e.title = patch.title;
    if (patch.pinned !== undefined) e.pinned = patch.pinned;
    if (patch.archived !== undefined) e.archived = patch.archived;
    saveEntry(keyArg, e);
  } else {
    const saved = store().get(keyArg);
    if (saved) {
      if (patch.title) saved.title = patch.title;
      if (patch.pinned !== undefined) saved.pinned = patch.pinned || undefined;
      if (patch.archived !== undefined) saved.archived = patch.archived || undefined;
      store().save(saved);
    }
  }
  send(keyArg, { kind: "meta", ...patch });
});

// ---------- Pembersihan salinan kerja ----------

interface AppSettings {
  cleanupDays: number;
  /** Menutup jendela menyembunyikannya ke tray; agent tetap berjalan. */
  tray: boolean;
  /** Saat dibuka lewat login komputer, mulai di tray tanpa jendela. */
  startHidden: boolean;
  /** Saat jendela terbuka, tetap beri tahu kejadian di sesi lain (bukan yang sedang dilihat). */
  notifyOthers: boolean;
  /** Sesi yang masih terbuka saat aplikasi ditutup dilanjutkan otomatis saat dibuka lagi. */
  restore: boolean;
  /** Notifikasi sistem saat agent selesai, minta izin, atau gagal (hanya saat jendela tidak dilihat). */
  notify: boolean;
  /** Pesan "tetap berjalan di tray" sudah pernah ditampilkan. */
  trayHintShown: boolean;
  /** Agent boleh membagi tugas ke agent lain (alat delegate_task). */
  delegation: boolean;
}

function settingsFile(): string {
  return join(app.getPath("userData"), "settings.json");
}

function readSettings(): AppSettings {
  try {
    const v = JSON.parse(readFileSync(settingsFile(), "utf8")) as Partial<AppSettings>;
    return {
      cleanupDays: typeof v.cleanupDays === "number" && v.cleanupDays >= 0 ? v.cleanupDays : 7,
      delegation: v.delegation === true,
      tray: v.tray !== false,
      restore: v.restore !== false,
      startHidden: v.startHidden !== false,
      notifyOthers: v.notifyOthers === true,
      notify: v.notify !== false,
      trayHintShown: v.trayHintShown === true,
    };
  } catch {
    return { cleanupDays: 7, delegation: false, tray: true, restore: true, startHidden: true, notifyOthers: false, notify: true, trayHintShown: false };
  }
}

function writeSettings(s: AppSettings): void {
  writeFileSync(`${settingsFile()}.tmp`, JSON.stringify(s, null, 2));
  renameSync(`${settingsFile()}.tmp`, settingsFile());
}

/** Menghapus salinan kerja sesi tersimpan yang tidak berisi perubahan yang belum digabung. */
async function cleanWorktrees(s: SavedSession): Promise<{ removed: string[]; kept: string[] }> {
  const wts = [...(s.wt ? [s.wt] : []), ...(s.memberWts ?? []).map((m) => m.wt)];
  const removed: string[] = [];
  const kept: string[] = [];
  for (const wt of wts) {
    if (!existsSync(wt.path)) continue;
    try {
      if (await git.hasUnmergedWork(wt)) {
        kept.push(wt.branch);
        continue;
      }
      if (terminalIn(wt.path)) {
        heldWorktrees.add(wt);
        kept.push(wt.branch);
        continue;
      }
      await git.removeWorktree(wt);
      removed.push(wt.branch);
    } catch {
      kept.push(wt.branch);
    }
  }
  return { removed, kept };
}

/**
 * Membersihkan salinan kerja sesi yang tidak berjalan: yang diarsipkan, atau yang tidak dipakai lebih dari `days` hari.
 * Salinan yang masih berisi perubahan yang belum digabung tidak pernah dihapus.
 */
async function runCleanup(days: number): Promise<CleanupReport> {
  const report: CleanupReport = { removed: [], kept: [], days };
  const now = Date.now();
  for (const s of store().listMetadata()) {
    if (sessions.has(s.key) || s.cleaned || (!s.wt && !s.memberWts?.length)) continue;
    const old = days > 0 && now - s.updatedAt > days * 86_400_000;
    if (!s.archived && !old) continue;
    const saved = store().get(s.key);
    if (!saved) continue;
    const r = await cleanWorktrees(saved);
    report.removed.push(...r.removed);
    report.kept.push(...r.kept);
    if (!r.kept.length && r.removed.length) store().save({ ...saved, cleaned: true });
  }
  return report;
}

ipcMain.handle("mao:getCleanupDays", () => readSettings().cleanupDays);
ipcMain.handle("mao:setCleanupDays", (_e, days: unknown) => {
  if (typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > 365) throw new Error("Enter a number of days from 0 to 365.");
  writeSettings({ ...readSettings(), cleanupDays: days });
  return days;
});
ipcMain.handle("mao:cleanupWorktrees", () => runCleanup(readSettings().cleanupDays));

// ---------- Tempelan panjang ----------

ipcMain.handle("mao:saveTextAttachment", (_e, text: unknown) => {
  if (typeof text !== "string" || !text) throw new Error("Empty text.");
  if (text.length > 5_000_000) throw new Error("Text is too long (over 5 MB).");
  const dir = join(app.getPath("userData"), "pastes");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `tempelan-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`);
  writeFileSync(file, text);
  return describeAttachment(file);
});

ipcMain.handle("mao:saveImageAttachment", (_e, base64: unknown) => {
  if (typeof base64 !== "string" || !base64) throw new Error("Empty image.");
  const buf = Buffer.from(base64, "base64");
  if (buf.length > 20 * 1024 * 1024) throw new Error("Image is too large (over 20 MB).");
  // Hanya PNG (dari papan klip); tanda tangan file diperiksa.
  if (buf.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("Image must be PNG.");
  const dir = join(app.getPath("userData"), "pastes");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `image-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
  writeFileSync(file, buf);
  return describeAttachment(file);
});

// ---------- Pratinjau di dalam aplikasi ----------

let previewWin: BrowserWindow | null = null;

ipcMain.handle("mao:openPreview", async (_e, raw: unknown) => {
  if (typeof raw !== "string") throw new Error("Invalid address.");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Invalid address. Example: http://localhost:3000");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Preview only supports http or https addresses.");
  if (url.hostname === "0.0.0.0") url.hostname = "localhost";
  if (!previewWin || previewWin.isDestroyed()) {
    previewWin = new BrowserWindow({
      width: 1180,
      height: 820,
      title: "Preview",
      backgroundColor: "#ffffff",
      autoHideMenuBar: true,
      // Halaman pratinjau tidak punya akses ke Node atau ke API aplikasi.
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: "preview" },
    });
    previewWin.webContents.setWindowOpenHandler(({ url: u }) => {
      void previewWin?.loadURL(u);
      return { action: "deny" };
    });
    previewWin.on("closed", () => (previewWin = null));
  }
  await previewWin.loadURL(url.toString()).catch((err: Error) => {
    throw new Error(`Page could not be opened: ${err.message}. Make sure the server is running.`);
  });
  previewWin.show();
  previewWin.focus();
});

// ---------- Design Mode: pilih elemen di pratinjau ----------

let designPicking = false;

ipcMain.handle("mao:designPick", async (): Promise<{ text: string; attachment?: AttachmentView } | null> => {
  const win = previewWin;
  if (!win || win.isDestroyed()) throw new Error("Open the preview first, then pick an element.");
  if (designPicking) throw new Error("The element picker is running in the preview.");
  designPicking = true;
  const wc = win.webContents;
  const WORLD = 1000; // dunia terisolasi: skrip halaman tidak bisa menyentuh pemilih
  try {
    const { CANCEL_SCRIPT, POLL_SCRIPT, PICK_SCRIPT, captureRect, cleanPick, formatPick } = await import("./design-pick");
    win.show();
    win.focus();
    await wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: PICK_SCRIPT }]);
    const deadline = Date.now() + 120_000;
    let picked: unknown = null;
    for (;;) {
      await new Promise((r) => setTimeout(r, 250));
      if (win.isDestroyed()) return null;
      if (Date.now() > deadline) {
        await wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: CANCEL_SCRIPT }]).catch(() => undefined);
        return null;
      }
      const raw = await wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: POLL_SCRIPT }]).catch(() => "gone");
      if (raw === "gone" || typeof raw !== "string") return null; // halaman berganti
      const st = JSON.parse(raw) as { state: string; result: unknown };
      if (st.state === "done") {
        picked = st.result;
        break;
      }
    }
    const pick = cleanPick(picked);
    if (!pick) return null;
    let attachment: AttachmentView | undefined;
    try {
      const [vw, vh] = win.getContentSize();
      const r = captureRect(pick.rect, { width: vw, height: vh });
      if (r) {
        const img = await wc.capturePage(r);
        const dir = join(app.getPath("userData"), "pastes");
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `element-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
        writeFileSync(file, img.toPNG());
        attachment = describeAttachment(file);
      }
    } catch {
      // tangkapan layar hanya pelengkap
    }
    return { text: formatPick(pick, !!attachment), attachment };
  } finally {
    designPicking = false;
  }
});

// ---------- Pencarian cepat ----------

ipcMain.handle("mao:quickSearch", async (_e, key: unknown, query: unknown): Promise<QuickSearchResult> => {
  const q = typeof query === "string" ? query.slice(0, 120) : "";
  const entry = typeof key === "string" ? sessions.get(key) : undefined;
  const files = entry && !(entry.session instanceof PtySession) ? (await searchFiles(entry.agentCwd, q, 8)).map((h) => h.path) : [];
  const searchable = [...sessions.entries()]
    .filter(([, e]) => e.transcript)
    .sort((a, b) => (b[1].createdAt ?? 0) - (a[1].createdAt ?? 0))
    .map(([k, e]) => ({ key: k, title: e.title ?? e.agentName, transcript: e.transcript! }));
  return { files, texts: searchTranscripts(searchable, q, 6) };
});

/** Melampirkan file proyek ke prompt: jalurnya harus ada di dalam folder kerja sesi. */
ipcMain.handle("mao:attachProjectFile", (_e, key: unknown, rel: unknown): AttachmentView => {
  const entry = typeof key === "string" ? sessions.get(key) : undefined;
  if (!entry || entry.session instanceof PtySession) throw new Error("Session not found.");
  if (typeof rel !== "string" || !rel || rel.includes("\0")) throw new Error("Invalid file.");
  const root = resolvePath(entry.agentCwd);
  const abs = resolvePath(root, rel);
  if (abs !== root && !abs.startsWith(root + sep)) throw new Error("File is outside the working folder.");
  if (!existsSync(abs)) throw new Error("File not found.");
  return describeAttachment(abs);
});

ipcMain.handle("mao:getCosts", () => costView());
ipcMain.handle("mao:setBudget", (_e, daily: unknown) => {
  if (daily !== null && typeof daily !== "number") throw new Error("Invalid daily limit.");
  costs().setBudget(daily);
  return costView();
});
ipcMain.handle("mao:getRouter", () => routerConfig().get());
ipcMain.handle("mao:setRouter", (_e, config: unknown) => routerConfig().set(config));

ipcMain.handle("mao:openExternal", async (_e, url: unknown) => {
  if (typeof url !== "string") return;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  // Hanya http/https; skema lain (file:, javascript:, dll.) diabaikan.
  if (parsed.protocol === "http:" || parsed.protocol === "https:") await shell.openExternal(parsed.toString());
});

app.setName("Nayaka");
if (process.platform === "win32") app.setAppUserModelId("id.aruniklabs.nayaka");
if (process.platform === "linux" && !process.env.ELECTRON_OZONE_PLATFORM_HINT) {
  app.commandLine.appendSwitch("ozone-platform-hint", "auto");
}
migrateFromAruniklabs();

/**
 * Aplikasi ini dulu bernama Aruniklabs. Sekali saja, salin folder datanya (sesi, pengaturan, akun) ke folder
 * Nayaka supaya tidak ada yang hilang. Folder lama dibiarkan sebagai cadangan.
 */
function migrateFromAruniklabs(): void {
  try {
    const now = app.getPath("userData");
    const old = join(dirname(now), "Aruniklabs");
    if (existsSync(old) && (!existsSync(now) || readdirSync(now).length === 0)) {
      cpSync(old, now, {
        recursive: true,
        filter: (src) => !/[\\/](Cache|Code Cache|GPUCache|DawnCache|DawnGraphiteCache|Crashpad|Singleton\w*|control\.json)$/.test(src),
      });
    }
  } catch {
    // tidak kritis: aplikasi tetap jalan dengan data baru
  }
}

// Satu Nayaka saja: membuka aplikasi lagi memunculkan jendela yang sudah ada (mis. dari tray).
const firstInstance = app.requestSingleInstanceLock();
if (!firstInstance) app.quit();
else app.on("second-instance", () => showWindow());

let servicesStarted = false;
let servicesFallback: NodeJS.Timeout | undefined;
function startServices(): void {
  if (servicesStarted) return;
  servicesStarted = true;
  if (servicesFallback) clearTimeout(servicesFallback);
  void (async () => {
    await applyRemote().catch(() => undefined);
    const server = await control().catch(() => undefined);
    if (server) await server.start().catch(() => undefined);
  })();
  void hookServer().then((server) => server.apply()).catch(() => undefined);
  void checkSchedules().catch(() => undefined);
}

app.whenReady().then(async () => {
  if (!firstInstance) return;
  const shellPath = loginShellPath();
  // Harus selesai sebelum Registry dan window ada: SecretBox.available() sinkron dan
  // memilih enkripsi atau teks biasa dari hasil ini.
  await safeStorageGuard.init();
  const path = await shellPath;
  if (path) process.env.PATH = path;
  setCustomAcp(customAcpList());
  createWindow();
  setupTray();
  void hub().listen().catch(() => undefined);
  servicesFallback = setTimeout(startServices, 4000);
  if (win && win.webContents.isLoading()) win.webContents.once("did-finish-load", startServices);
  else startServices();
  scheduleTimer = setInterval(() => void checkSchedules().catch(() => undefined), 30_000);
  // Pembersihan salinan kerja berjalan sekali, sebentar setelah aplikasi dibuka.
  setTimeout(() => {
    const days = readSettings().cleanupDays;
    if (days > 0) void runCleanup(days).catch(() => undefined);
  }, 30_000);
  // macOS: klik ikon Dock, juga saat jendela hanya disembunyikan ke tray.
  app.on("activate", (_e, visible) => {
    if (!visible) showWindow();
  });
});

app.on("before-quit", () => {
  quitting = true;
  removeTray();
  // Salinan (worktree) sengaja tidak dihapus saat keluar, supaya perubahan yang belum digabung tidak hilang
  // dan sesi bisa dilanjutkan saat aplikasi dibuka lagi.
  const openKeys: string[] = [];
  for (const [key, e] of sessions) {
    saveEntry(key, e);
    if (!(e.session instanceof PtySession)) openKeys.push(key);
    for (const kill of e.scripts ?? []) kill();
    e.session.close();
  }
  try {
    writeFileSync(reopenFile(), JSON.stringify(openKeys));
  } catch {
    // tidak kritis
  }
  if (scheduleTimer) clearInterval(scheduleTimer);
  void webhookServer?.stop();
  void controlServer?.stop();
  void remoteServer?.stop();
  sessions.clear();
  clearImports();
  try {
    costTracker?.save();
  } catch {
    // abaikan
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
