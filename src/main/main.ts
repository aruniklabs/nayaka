import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, safeStorage, shell, Tray } from "electron";
import { NoticeThrottle, noticeFor, texts, type UiLang } from "./notify";
import { searchFiles, searchTranscripts } from "./quick-search";
import { CANCEL_SCRIPT, POLL_SCRIPT, PICK_SCRIPT, captureRect, cleanPick, formatPick } from "./design-pick";
import { homedir } from "node:os";
import { discoverExtensions } from "./extension-inventory";
import { randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { AgentId, AttachmentView, QuickSearchResult, AgentToggles, BuiltinAgentId, CleanupReport, CloseResult, DiffSourceView, GroupLayout, GroupSettings, SavedSessionView, ImportPreview, ImportResult, McpInput, MergeView, RepoStatus, SessionEvent, StartResult, UiEvent } from "../shared/types";
import { ActionLog } from "./action-log";
import { MAX_ATTACHMENTS, describeAttachment } from "./attachments";
import { AgentSession } from "./agent-session";
import { resolveCommand } from "./command";
import { AGENT_IDS, Registry } from "./registry";
import { extractZip, gitSubdir, newTempDir, parseGitUrl, removeTemp, scanFolder, type ScanResult } from "./importer";
import { ProjectMemory } from "./project-memory";
import { INSTALL, scriptLaunch, cleanAcpInput, setCustomAcp, getAgent, installLaunch, listAgents, loginLaunch, resolveLaunch, type CustomAcpRecord } from "./agents";
import { fetchRegistry, installAgent, pickMethod, removeAgentFiles, type RegistryAgent } from "./acp-registry";
import { AccountStore, ACCOUNT_AGENTS, isAccountAgent } from "./accounts";
import { DelegationHub, type DelegationParent } from "./delegation";
import { usageHistory, quotaFor, type QuotaInfo } from "./usage-history";
import { PtySession } from "./pty-session";
import { GroupSession, MAX_MEMBERS, type GroupRouter, type GroupWorkspace } from "./group-session";
import { CostTracker, localDate } from "./costs";
import { Checkpoints, type CheckpointRecord } from "./checkpoints";
import { PromptQueue } from "./prompt-queue";
import { createPullRequest, githubOverview } from "./forge";
import { ProjectScriptStore, runScript, suggestSetup } from "./project-scripts";
import { ScheduleStore, dueSchedules, nextRun, type Schedule } from "./scheduler";
import { RemoteServer, newToken } from "./remote";
import { buildSshAgent } from "./ssh";
import { ControlServer } from "./control";
import { WebhookServer, WebhookStore, sendOutgoing } from "./webhooks";
import { claudeDir, codexDir, listForeign, readForeign, type ForeignAgent } from "./session-import";
import { SessionStore, appendItem, type CheckpointState, type SavedItem, type SavedSession } from "./session-store";
import { RouterStore, route } from "./router";
import * as git from "./git";

interface Entry {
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

function saveEntry(key: string, e: Entry): void {
  const t = saveTimers.get(key);
  if (t) {
    clearTimeout(t);
    saveTimers.delete(key);
  }
  if (!e.transcript || e.session instanceof PtySession) return;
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
  };
  const data: SavedSession =
    e.session instanceof GroupSession
      ? {
          ...base,
          kind: "group",
          group: e.session.snapshot(),
          ...(e.memberWts ? { memberWts: [...e.memberWts].map(([id, m]) => ({ id, wt: m.wt, cwd: m.cwd })) } : {}),
        }
      : { ...base, kind: "single", agentId: e.agentId, agentName: e.agentName, acpSessionId: e.session.acpSessionId, history: [...e.session.history], shareMemory: e.shareMemory };
  try {
    store().save(data);
  } catch (err) {
    e.log.write("session_save_failed", { error: err instanceof Error ? err.message : String(err) });
  }
}

let costTracker: CostTracker | null = null;
/** Biaya dan token per agent per hari. */
function costs(): CostTracker {
  costTracker ??= new CostTracker(join(app.getPath("userData"), "costs.json"));
  return costTracker;
}

let routerStore: RouterStore | null = null;
function routerConfig(): RouterStore {
  routerStore ??= new RouterStore(join(app.getPath("userData"), "router.json"));
  return routerStore;
}

/** Router untuk mode otomatis: aturan kata kunci, lalu cadangan berdasarkan biaya hari ini. */
const groupRouter: GroupRouter = (text, members, ctx) => {
  const today = costs().view().days[0];
  const isToday = today?.date === localDate(new Date());
  const stat = (agent: string) => (isToday ? today.lines.find((l) => l.agent === agent) : undefined);
  return route(
    text,
    members.map((m) => ({ ...m, costToday: stat(m.agentId)?.costs.USD ?? 0, tokensToday: stat(m.agentId)?.tokens ?? 0 })),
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

let registryInstance: Registry | null = null;
/** Registry MCP & Skill. Rahasia (env/header) dienkripsi dengan safeStorage (Windows: DPAPI). */
function registry(): Registry {
  if (!registryInstance) {
    registryInstance = new Registry({
      dataDir: app.getPath("userData"),
      secrets: {
        available: () => safeStorage.isEncryptionAvailable(),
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
      notes.push({ kind: "notice", level: "error", text: `Server MCP "${m.name}" dilewati: ${err instanceof Error ? err.message : String(err)}` });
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
  win.once("ready-to-show", () => {
    if (!(process.argv.includes("--hidden") && readSettings().tray)) win?.show();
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
      const t = texts(uiLang);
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
let uiLang: UiLang = "id";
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
  const notice = noticeFor(event, who, uiLang);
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
  const t = texts(uiLang);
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
  tray.on("click", () => showWindow());
  tray.on("double-click", () => showWindow());
  refreshTray();
}

function removeTray(): void {
  tray?.destroy();
  tray = null;
}

ipcMain.handle("mao:setUiLang", (_e, lang: unknown) => {
  uiLang = lang === "en" ? "en" : "id";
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
  if (!e) throw new Error("Sesi tidak ditemukan.");
  return e;
}

/** Sesi ACP saja; sesi agent terminal tidak punya prompt, izin, atau pengaturan. */
function sessionOf(key: unknown): AgentSession {
  return acpOf(entryOf(key));
}

function acpOf(e: Entry): AgentSession {
  if (e.session instanceof PtySession) throw new Error("Sesi agent terminal tidak mendukung ini. Ketik langsung di terminalnya.");
  if (e.session instanceof GroupSession) throw new Error("Ini sesi grup.");
  return e.session;
}

function ptyOf(key: unknown): PtySession {
  const s = entryOf(key).session;
  if (!(s instanceof PtySession)) throw new Error("Sesi ini bukan sesi terminal.");
  return s;
}

function worktreeOf(key: unknown, member?: unknown): { entry: Entry; wt: git.Worktree; who: string } {
  const entry = entryOf(key);
  if (entry.memberWts) {
    const m = typeof member === "string" ? entry.memberWts.get(member) : undefined;
    if (!m) throw new Error("Pilih agent yang salinannya mau dilihat.");
    const who = entry.session instanceof GroupSession ? entry.session.memberInfo(member as string)?.name ?? "agent" : "agent";
    return { entry, wt: m.wt, who };
  }
  if (!entry.wt) throw new Error("Sesi ini bekerja langsung di folder asli, bukan di salinan terpisah.");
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
  const builtin = new Map<string, string>([["claude-acp", "Claude Code"], ["codex-acp", "Codex"], ["opencode", "OpenCode"], ["antigravity-acp", "Antigravity CLI"]]);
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
  if (typeof id !== "string") throw new Error("Agent tidak valid.");
  if (installing.has(id)) throw new Error("Agent ini sedang dipasang.");
  const agent = (await registryAgents(true)).find((a) => a.id === id);
  if (!agent) throw new Error("Agent tidak ada di ACP Registry.");
  installing.add(id);
  try {
    const list = customAcpList();
    const agentId = `acp:${agent.id}`;
    const clash = list.find((d) => d.id === agentId && !d.registry);
    if (clash) throw new Error(`Sudah ada agent tambahan "${clash.name}" dengan nama yang sama. Hapus dulu agent itu.`);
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
  if (!m || !def) throw new Error("Cara login ini tidak tersedia.");
  const launch = resolveLaunch(app.getAppPath(), { ...def, args: m.args ?? [] } as typeof def, { ...agentEnv(def.id), ...(m.env ?? {}) });
  if (!launch) throw new Error(`${def.name} tidak ditemukan.`);
  const pty = launch.shell
    ? { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/c", launch.command.replace(/^"|"$/g, ""), ...launch.args], env: launch.env ?? process.env }
    : { command: launch.command, args: launch.args, env: launch.env ?? process.env };
  return startPtyTask(`Login ${def.name}`, pty, homedir(), `login-${def.id.replace(/[^\w-]/g, "-")}`);
});

ipcMain.handle("mao:listAgents", () => allAgents());

ipcMain.handle("mao:addAcpAgent", (_e, input: unknown) => {
  const list = customAcpList();
  if (list.length >= 20) throw new Error("Maksimal 20 agent ACP buatan sendiri.");
  list.push(cleanAcpInput(input, list));
  saveCustomAcp(list);
  return allAgents();
});

ipcMain.handle("mao:addSshAgent", (_e, input: unknown) => {
  const list = customAcpList();
  if (list.length >= 20) throw new Error("Maksimal 20 agent ACP buatan sendiri.");
  list.push(cleanAcpInput(buildSshAgent(input), list));
  saveCustomAcp(list);
  return allAgents();
});

ipcMain.handle("mao:removeCustomAgent", (_e, id: unknown) => {
  if (typeof id !== "string" || !id.startsWith("acp:")) throw new Error("Agent ini tidak bisa dihapus.");
  const list = customAcpList();
  const gone = list.find((d) => d.id === id);
  saveCustomAcp(list.filter((d) => d.id !== id));
  // Agent dari ACP Registry: file programnya ikut dihapus.
  if (gone?.registry) removeAgentFiles(toolsDir(), gone.registry.id);
  return allAgents();
});

ipcMain.handle("mao:ptyWrite", (_e, key: unknown, data: unknown) => {
  if (typeof data !== "string" || data.length > 1_000_000) throw new Error("Ketikan tidak valid.");
  ptyOf(key).write(data);
});

ipcMain.handle("mao:ptyResize", (_e, key: unknown, cols: unknown, rows: unknown) => {
  const c = Number(cols);
  const r = Number(rows);
  if (!Number.isInteger(c) || !Number.isInteger(r) || c < 2 || r < 2 || c > 1000 || r > 500) throw new Error("Ukuran terminal tidak valid.");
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
  if (!validDir(cwd)) throw new Error("Folder kerja tidak valid.");
  return repoStatus(cwd);
});

ipcMain.handle("mao:initRepo", async (_e, cwd: unknown) => {
  if (!validDir(cwd)) throw new Error("Folder kerja tidak valid.");
  const info = await git.repoInfo(cwd);
  // Hanya untuk folder yang belum memakai Git atau belum punya commit; repo yang sudah ada tidak disentuh.
  if (info.isRepo && info.hasCommits) return repoStatus(cwd);
  await git.initRepo(cwd);
  return repoStatus(cwd);
});

ipcMain.handle("mao:startSession", async (_e, agentId: unknown, cwd: unknown, useWorktree: unknown, shareMemory: unknown): Promise<StartResult> => {
  const agent = typeof agentId === "string" ? getAgent(agentId) : undefined;
  if (!agent) throw new Error("Agent tidak dikenal.");
  if (!validDir(cwd)) throw new Error("Folder kerja tidak valid.");
  const launch = resolveLaunch(app.getAppPath(), agent);
  if (!launch) throw new Error(`${agent.name} belum terpasang. ${agent.installHint}`);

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
  if (!agent) throw new Error("Agent tidak dikenal.");
  const launch = resolveLaunch(app.getAppPath(), agent, agentEnv(agent.id));
  if (!launch) throw new Error(`${agent.name} belum terpasang. ${agent.installHint}`);
  const notes: UiEvent[] = [];
  const mcpServers = mcpServersFor(agent.id, notes);
  if (delegKey) {
    const d = delegationServer(delegKey, agent.id, agent.name, agentCwd);
    if (d) mcpServers.push(d);
  }
  const session = new AgentSession(launch, agentCwd, agent.loginHint, emit, mcpServers, memory);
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
      return d.truncated ? `${d.text}\n[diff dipotong karena terlalu panjang; baca file-nya langsung]` : d.text;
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
  if (!agent) throw new Error("Agent tidak dikenal.");
  if (group.has(agent.id)) throw new Error(`${agent.name} sudah ada di grup ini.`);
  if (group.size >= MAX_MEMBERS) throw new Error(`Grup paling banyak ${MAX_MEMBERS} agent.`);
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
  const id = group.addMember(agent.id, agent.name, session, own);
  entry.log.write("group_join", { agent: agent.id, member: id, mcpServers: mcpNames, worktreeBranch: own?.branch });
  for (const n of notes) send(key, n, id);
  void session.start();
}

ipcMain.handle("mao:startGroup", async (_e, agentIds: unknown, cwd: unknown, useWorktree: unknown, layoutArg: unknown): Promise<StartResult> => {
  const layout: GroupLayout = layoutArg === "separate" ? "separate" : "shared";
  if (!Array.isArray(agentIds) || agentIds.length < 2 || agentIds.length > MAX_MEMBERS) throw new Error(`Pilih 2 sampai ${MAX_MEMBERS} agent untuk grup.`);
  const ids = [...new Set(agentIds)];
  if (ids.length !== agentIds.length) throw new Error("Agent yang sama dipilih dua kali.");
  const list = ids.map((id) => (typeof id === "string" ? getAgent(id) : undefined));
  if (list.some((a) => !a)) throw new Error("Grup hanya bisa berisi agent ACP (Claude Code, Codex, Antigravity CLI, OpenCode).");
  for (const a of list) if (!resolveLaunch(app.getAppPath(), a!)) throw new Error(`${a!.name} belum terpasang. ${a!.installHint}`);
  if (!validDir(cwd)) throw new Error("Folder kerja tidak valid.");
  if (layout === "separate") {
    const info = await git.repoInfo(cwd);
    if (!info.isRepo || !info.hasCommits) throw new Error("Salinan per agent butuh folder yang memakai Git. Aktifkan Git di folder ini dulu.");
  }
  const { wt, agentCwd, into } = await prepareWorkspace(cwd, layout === "shared" && useWorktree === true, "grup");
  const key = randomUUID();
  const names = list.map((a) => a!.name).join(", ");
  const entry: Entry = {
    session: undefined as unknown as GroupSession, agentName: `Grup ${names}`, agentCwd, cwd, wt, log: new ActionLog(logsDir(), key, "group"), pendingPermissions: new Map(),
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
  if (!agent) throw new Error("Hanya agent ACP yang bisa diajak ke grup.");
  if (entry.session instanceof PtySession) throw new Error("Sesi agent terminal tidak bisa dijadikan grup.");
  if (entry.session.isBusy) throw new Error("Tunggu agent selesai bekerja dulu.");
  let group: GroupSession;
  if (entry.session instanceof GroupSession) {
    group = entry.session;
  } else {
    // Sesi satu agent menjadi grup: agent lama tetap berjalan dengan riwayatnya, agent baru menerima riwayat itu.
    const solo = entry.session;
    if (!entry.agentId) throw new Error("Agent sesi ini tidak dikenal.");
    if (entry.agentId === agent.id) throw new Error(`${agent.name} sudah ada di sesi ini.`);
    group = newGroup(key as string, entry);
    group.addMember(entry.agentId, entry.agentName.replace(/^Grup /, ""), solo);
    entry.session = group;
    entry.log.write("group_start", { from: entry.agentId });
  }
  await addToGroup(key as string, entry, group, agent.id);
  entry.agentName = `Grup ${[...new Set([entry.agentName.replace(/^Grup /, ""), agent.name])].join(", ")}`;
});

ipcMain.handle("mao:startLogin", async (_e, agentId: unknown, accountId: unknown): Promise<StartResult> => {
  const agent = typeof agentId === "string" ? getAgent(agentId) : undefined;
  if (!agent) throw new Error("Agent tidak dikenal.");
  const env = { ...process.env, ...accounts().envFor(agent.id, typeof accountId === "string" ? accountId : undefined) };
  const launch = loginLaunch(app.getAppPath(), agent, env);
  if (!launch) throw new Error(`Perintah login ${agent.name} tidak ditemukan. ${agent.loginHint}`);
  return startPtyTask(`Login ${agent.name}`, launch, homedir(), `login-${agent.id}`);
});

ipcMain.handle("mao:installAgent", async (_e, agentId: unknown): Promise<StartResult | { url: string }> => {
  const agent = typeof agentId === "string" ? getAgent(agentId) : undefined;
  if (!agent) throw new Error("Agent tidak dikenal.");
  const plan = agent.kind === "custom" ? undefined : INSTALL[agent.id as BuiltinAgentId];
  if (!plan) throw new Error(agent.installHint);
  if (plan.kind === "url") {
    await shell.openExternal(plan.url);
    return { url: plan.url };
  }
  if (plan.kind === "script") return startPtyTask(`Pasang ${agent.name}`, scriptLaunch(plan), homedir(), `install-${agent.id}`);
  // Di aplikasi yang sudah dipasang lewat installer, alat pengembangan (Electron, TypeScript) tidak perlu diunduh.
  const launch = installLaunch(app.isPackaged && plan.where === "app" ? { ...plan, args: [...plan.args, "--omit=dev"] } : plan);
  return startPtyTask(`Pasang ${agent.name}`, launch, plan.where === "app" ? app.getAppPath() : homedir(), `install-${agent.id}`);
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
  if (entry.session instanceof PtySession) throw new Error("Sesi agent terminal tidak bisa dijalankan ulang dari sini.");
  if (entry.session.isBusy) throw new Error("Tunggu agent selesai bekerja dulu.");
  if (entry.session instanceof GroupSession) {
    const group = entry.session;
    const info = typeof member === "string" ? group.memberInfo(member) : undefined;
    if (!info) throw new Error("Anggota grup tidak ditemukan.");
    const cwd = entry.memberWts?.get(member as string)?.cwd ?? entry.agentCwd;
    const { session, notes } = makeAgentSession(info.agentId, cwd, () => undefined, undefined, key as string);
    group.replaceMember(member as string, session);
    costs().forget(`${key as string}:${member as string}`);
    entry.log.write("agent_restart", { member, agent: info.agentId });
    for (const n of notes) send(key as string, n, member as string);
    void session.start();
    return;
  }
  if (!entry.agentId) throw new Error("Agent sesi ini tidak dikenal.");
  // Kegagalan memulai agent sudah tampil sebagai status sesi.
  replaceSolo(key as string, entry, entry.session.history).catch(() => undefined);
  entry.log.write("agent_restart", { agent: entry.agentId });
});

/**
 * Mengganti agent sesi satu agent dengan proses baru yang menerima ringkasan `history` bersama pesan berikutnya.
 * Selesai saat agent baru siap.
 */
async function replaceSolo(key: string, entry: Entry, history: AgentSession["history"]): Promise<AgentSession> {
  if (!entry.agentId) throw new Error("Agent sesi ini tidak dikenal.");
  const old = entry.session as AgentSession;
  old.setEmit(() => undefined);
  old.close();
  const { session, notes } = makeAgentSession(entry.agentId, entry.agentCwd, (event) => {
    logEvent(entry, event);
    send(key, event);
  }, old.projectMemory, key);
  session.continueFrom(history);
  entry.session = session;
  costs().forget(key);
  for (const n of notes) send(key, n);
  await session.start();
  return session;
}

ipcMain.handle("mao:editPrompt", async (_e, keyArg: unknown, turnArg: unknown, text: unknown, revertFiles: unknown) => {
  const entry = entryOf(keyArg);
  const key = keyArg as string;
  if (!(entry.session instanceof AgentSession)) throw new Error("Ubah pesan hanya untuk sesi satu agent.");
  if (entry.session.isBusy || entry.running) throw new Error("Tunggu agent selesai bekerja dulu.");
  if (typeof text !== "string" || !text.trim()) throw new Error("Pesan kosong.");
  const t = typeof turnArg === "number" ? entry.turns?.[turnArg] : undefined;
  if (!t) throw new Error("Pesan ini tidak bisa diubah lagi.");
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
  if (!(entry.session instanceof GroupSession)) throw new Error("Ini bukan sesi grup.");
  if (!settings || typeof settings !== "object") throw new Error("Pengaturan grup tidak valid.");
  const s = settings as Partial<GroupSettings>;
  entry.session.setSettings({ mode: s.mode, rounds: s.rounds, fixRounds: s.fixRounds, lead: s.lead, judge: s.judge });
  entry.log.write("group_settings", { ...entry.session.settings });
});

/** Salinan terpisah untuk sesi baru, kalau diminta. Kalau yang dipilih subfolder repo, agent bekerja di subfolder yang sama. */
async function prepareWorkspace(cwd: string, useWorktree: boolean, label: string): Promise<{ wt?: git.Worktree; agentCwd: string; into: string | null }> {
  if (!useWorktree) return { agentCwd: cwd, into: null };
  const info = await git.repoInfo(cwd);
  if (!info.isRepo || !info.hasCommits) throw new Error("Folder ini belum memakai Git, jadi tidak bisa dibuat salinan terpisah.");
  const wt = await git.createWorktree(info.root!, join(app.getPath("userData"), "worktrees"), label);
  return { wt, agentCwd: join(wt.path, relative(info.root!, cwd)), into: info.branch ?? null };
}

/** Folder yang ditampilkan panel Perubahan: salinan (dengan titik awalnya), atau folder Git biasa (dibandingkan HEAD). */
async function viewOf(key: unknown, member?: unknown): Promise<{ entry: Entry; dir: string; base: string; wt?: git.Worktree; who: string }> {
  const entry = entryOf(key);
  if (entry.memberWts || entry.wt) {
    const { wt, who } = worktreeOf(key, member);
    return { entry, dir: wt.path, base: wt.base, wt, who };
  }
  const info = await git.repoInfo(entry.agentCwd);
  if (!info.isRepo || !info.hasCommits || !info.root) throw new Error("Folder sesi ini tidak memakai Git.");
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
    if (!from) throw new Error("Checkpoint ini tidak ditemukan.");
    const next = list.slice(i + 1).map(sameDir).find(Boolean);
    return { kind: "checkpoint", from: from.before, to: next?.before };
  }
  throw new Error("Sumber diff tidak dikenal.");
}

ipcMain.handle("mao:getChanges", async (_e, key: unknown, member: unknown, source: unknown) => {
  const v = await viewOf(key, member);
  return git.listChangesFor(v.dir, sourceOf(v.entry, v.dir, source), v.base);
});

ipcMain.handle("mao:getFileDiff", async (_e, key: unknown, path: unknown, member: unknown, source: unknown) => {
  if (typeof path !== "string") throw new Error("Path tidak valid.");
  const v = await viewOf(key, member);
  const src = sourceOf(v.entry, v.dir, source);
  // Path harus salah satu file yang memang berubah.
  const files = await git.listChangesFor(v.dir, src, v.base);
  if (!files.some((f) => f.path === path)) throw new Error("File tidak ada di daftar perubahan.");
  return git.fileDiffFor(v.dir, src, v.base, path);
});

ipcMain.handle("mao:listCommits", async (_e, key: unknown, member: unknown) => {
  const v = await viewOf(key, member);
  return git.listCommits(v.dir, v.wt ? v.base : undefined);
});

/** Path file di folder kerja sesi; tidak boleh keluar dari folder itu. */
function workspacePath(root: string, rel: unknown): string {
  if (typeof rel !== "string" || !rel || isAbsolute(rel)) throw new Error("Path tidak valid.");
  const abs = resolvePath(root, rel);
  if (!abs.startsWith(resolvePath(root) + sep)) throw new Error("File harus berada di dalam folder kerja.");
  return abs;
}

const MAX_EDIT = 1024 * 1024;

ipcMain.handle("mao:readWorkspaceFile", async (_e, key: unknown, rel: unknown, member: unknown) => {
  const v = await viewOf(key, member);
  const abs = workspacePath(v.dir, rel);
  if (!existsSync(abs)) throw new Error("File ini sudah tidak ada.");
  if (statSync(abs).size > MAX_EDIT) throw new Error("File lebih dari 1 MB, buka dengan editor biasa.");
  const buf = readFileSync(abs);
  if (buf.includes(0)) throw new Error("File biner tidak bisa dibuka di sini.");
  return buf.toString("utf8");
});

const MEDIA_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".ico": "image/x-icon" };

/** Gambar dari folder kerja sesi, untuk pratinjau di panel kanan. SVG sengaja tidak termasuk (bisa berisi skrip). */
ipcMain.handle("mao:readWorkspaceMedia", async (_e, key: unknown, rel: unknown, member: unknown) => {
  const v = await viewOf(key, member);
  const abs = workspacePath(v.dir, rel);
  const mime = MEDIA_MIME[extname(abs).toLowerCase()];
  if (!mime) throw new Error("Jenis file ini tidak bisa dipratinjau.");
  if (!existsSync(abs)) throw new Error("File ini sudah tidak ada.");
  if (statSync(abs).size > 15 * 1024 * 1024) throw new Error("Gambar lebih dari 15 MB.");
  return { mime, base64: readFileSync(abs).toString("base64") };
});

let pdfWin: BrowserWindow | null = null;
/** PDF dibuka di jendela terpisah memakai penampil PDF bawaan Chromium. */
ipcMain.handle("mao:previewWorkspacePdf", async (_e, key: unknown, rel: unknown, member: unknown) => {
  const v = await viewOf(key, member);
  const abs = workspacePath(v.dir, rel);
  if (extname(abs).toLowerCase() !== ".pdf") throw new Error("Bukan file PDF.");
  if (!existsSync(abs)) throw new Error("File ini sudah tidak ada.");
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

ipcMain.handle("mao:writeWorkspaceFile", async (_e, key: unknown, rel: unknown, content: unknown, member: unknown) => {
  if (typeof content !== "string" || content.length > MAX_EDIT) throw new Error("Isi file tidak valid atau lebih dari 1 MB.");
  const v = await viewOf(key, member);
  if (v.entry.session.isBusy) throw new Error("Tunggu agent selesai bekerja sebelum mengubah file.");
  const abs = workspacePath(v.dir, rel);
  writeFileSync(abs, content);
  v.entry.log.write("file_edit", { path: rel });
  noteToAgents(v.entry, `Pengguna mengubah file ${rel as string} secara manual. Baca ulang isinya sebelum mengubah file itu lagi.`);
});

ipcMain.handle("mao:gitCommit", async (_e, key: unknown, message: unknown, member: unknown) => {
  if (typeof message !== "string" || !message.trim()) throw new Error("Isi pesan commit dulu.");
  const { entry, wt } = worktreeOf(key, member);
  if (entry.session.isBusy) throw new Error("Tunggu agent selesai bekerja dulu.");
  const done = await git.commitAll(wt, message.trim());
  entry.log.write("commit", { branch: wt.branch, message, committed: done });
  return done;
});

ipcMain.handle("mao:gitPush", async (_e, key: unknown, member: unknown) => {
  const { entry, wt } = worktreeOf(key, member);
  if (entry.session.isBusy) throw new Error("Tunggu agent selesai bekerja dulu.");
  const out = await git.pushBranch(wt);
  entry.log.write("push", { branch: wt.branch });
  return out;
});

ipcMain.handle("mao:createPullRequest", async (_e, key: unknown, title: unknown, body: unknown, member: unknown) => {
  if (typeof title !== "string" || !title.trim()) throw new Error("Isi judul pull request dulu.");
  const { entry, wt } = worktreeOf(key, member);
  if (entry.session.isBusy) throw new Error("Tunggu agent selesai bekerja dulu.");
  const info = await git.repoInfo(wt.root);
  const base = info.branch ?? "main";
  await git.pushBranch(wt);
  const url = await createPullRequest(wt.path, wt.branch, base, title.trim(), typeof body === "string" ? body : "");
  entry.log.write("pull_request", { branch: wt.branch, base, url });
  return url;
});

ipcMain.handle("mao:githubOverview", async (_e, key: unknown) => {
  const entry = typeof key === "string" ? sessions.get(key) : undefined;
  if (!entry || entry.session instanceof PtySession) throw new Error("Sesi tidak ditemukan.");
  return githubOverview(entry.agentCwd);
});

ipcMain.handle("mao:mergeChanges", async (_e, key: unknown, member: unknown): Promise<MergeView> => {
  const { entry, wt, who } = worktreeOf(key, member);
  if (entry.session.isBusy) throw new Error("Tunggu agent selesai bekerja sebelum menggabungkan.");
  const res = await git.mergeWorktree(wt, `Hasil ${who} dari Nayaka`);
  entry.log.write("merge", { ok: res.ok, into: res.into, branch: wt.branch, message: res.message, conflicts: res.conflicts });
  return { ok: res.ok, message: res.message, conflicts: res.conflicts };
});

ipcMain.handle("mao:discardChanges", async (_e, key: unknown, member: unknown) => {
  const { entry, wt } = worktreeOf(key, member);
  if (entry.session.isBusy) throw new Error("Tunggu agent selesai bekerja sebelum membuang perubahan.");
  await git.resetWorktree(wt);
  entry.log.write("discard", { branch: wt.branch });
});

ipcMain.handle("mao:sendPrompt", async (_e, key: unknown, text: unknown, attachments: unknown, force: unknown) => {
  if (typeof text !== "string") throw new Error("Prompt tidak valid.");
  if (force !== true && costs().overBudget()) {
    throw new Error(`BATAS_BIAYA: Biaya hari ini sudah US$${costs().todayUsd().toFixed(2)}, melewati batas harian US$${costs().budget!.toFixed(2)}.`);
  }
  const paths = attachments === undefined ? [] : attachments;
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) throw new Error("Lampiran tidak valid.");
  if (!text.trim() && !paths.length) throw new Error("Prompt kosong.");
  const e = entryOf(key);
  if (e.session.isBusy || e.running) throw new Error("Agent masih bekerja.");
  try {
    await runPrompt(key as string, e, text, paths);
  } finally {
    // Pesan biasa melanjutkan antrean yang dijeda.
    if (e.queue?.isPaused) e.queue.resume();
    else void e.queue?.drain();
  }
});

/** Mengirim satu pesan ke agent atau grup, dengan checkpoint sebelum dan sesudahnya. */
async function runPrompt(key: string, e: Entry, text: string, paths: string[]): Promise<void> {
  if (e.running) throw new Error("Agent masih bekerja.");
  e.running = true;
  try {
    if (e.setup) {
      // Salinan baru masih disiapkan (mis. npm install); agent baru mulai setelah selesai.
      send(key, { kind: "step", text: "Menunggu persiapan salinan selesai…", tone: "info" });
      await e.setup;
      e.setup = undefined;
    }
    e.log.write("prompt", { text, attachments: paths });
    const cp = await beginCheckpoint(key, e);
    // Penanda pesan ke-n, supaya pesan ini bisa diubah lalu diulang.
    e.turns ??= [];
    const turn = e.turns.length;
    e.turns.push({ historyIndex: e.session instanceof AgentSession ? e.session.history.length : 0, ...(cp ? { cpId: cp.id } : {}) });
    send(key, { kind: "turn_start", turn });
    let stopReason = "error";
    let response = "";
    try {
      if (e.session instanceof GroupSession) {
        await e.session.prompt(text, paths, paths.map(describeAttachment));
        stopReason = "end_turn";
      } else {
        const r = await acpOf(e).prompt(text, paths);
        stopReason = r.stopReason;
        response = r.response;
      }
    } finally {
      if (cp) await finishCheckpoint(key, e, cp);
      notifyOutgoing(key, e, text, stopReason, response);
    }
  } finally {
    e.running = false;
  }
}

// ---------- Antrean pesan ----------

function readyForQueue(e: Entry): boolean {
  if (e.session instanceof PtySession || e.session.isBusy || e.running) return false;
  return e.session instanceof GroupSession ? true : e.session.isReady;
}

function queueOf(key: string, e: Entry): PromptQueue {
  e.queue ??= new PromptQueue({
    run: (text, paths) => runPrompt(key, e, text, paths),
    canRun: () => sessions.get(key) === e && readyForQueue(e),
    overBudget: () => costs().overBudget(),
    emit: (event) => send(key, event),
    failed: (err) => send(key, { kind: "notice", level: "error", text: `Pesan dari antrean gagal dikirim: ${err instanceof Error ? err.message : String(err)}` }),
  });
  return e.queue;
}

ipcMain.handle("mao:queuePrompt", async (_e, keyArg: unknown, text: unknown, attachments: unknown) => {
  const e = entryOf(keyArg);
  if (e.session instanceof PtySession) throw new Error("Sesi terminal tidak punya antrean.");
  if (typeof text !== "string") throw new Error("Pesan tidak valid.");
  const paths = attachments === undefined ? [] : attachments;
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) throw new Error("Lampiran tidak valid.");
  queueOf(keyArg as string, e).add(text, paths);
  e.log.write("queue_add", { text, attachments: paths });
});

ipcMain.handle("mao:steerPrompt", async (_e, keyArg: unknown, text: unknown): Promise<"injected" | "queued"> => {
  const e = entryOf(keyArg);
  if (typeof text !== "string" || !text.trim()) throw new Error("Pesan kosong.");
  if (e.session instanceof PtySession || e.session instanceof GroupSession) throw new Error("Sisipan pesan hanya untuk sesi satu agent.");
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
  if (!item) throw new Error("Pesan ini sudah tidak ada di antrean.");
  if (e.session.isBusy || e.running) {
    if (e.session instanceof GroupSession || e.session instanceof PtySession || !e.session.supportsSteer) {
      throw new Error("Agent ini tidak bisa menerima sisipan saat bekerja. Pesan ini akan dikirim setelah giliran selesai.");
    }
    if (item.attachments.length) throw new Error("Pesan dengan lampiran tidak bisa disisipkan. Pesan ini akan dikirim setelah giliran selesai.");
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
  if (e.session.isBusy) throw new Error("Tunggu agent selesai bekerja dulu.");
  if (typeof idArg !== "number") throw new Error("Checkpoint tidak valid.");
  const { undoId, files } = await checkpointsOf(key, e).restore(idArg);
  e.log.write("checkpoint_restore", { id: idArg, files });
  noteToAgents(e, `Pengguna mengembalikan ${files} file di folder kerja ke keadaan sebelum pesan ke-${idArg} di sesi ini. Perubahan file dari pesan itu dan sesudahnya sudah dibatalkan, walau masih ada di percakapan. Periksa isi file sekarang sebelum melanjutkan.`);
  send(key, { kind: "checkpoint_restored", id: idArg, undoId, files });
});

ipcMain.handle("mao:undoRestore", async (_e, keyArg: unknown, undoArg: unknown) => {
  const e = entryOf(keyArg);
  if (e.session.isBusy) throw new Error("Tunggu agent selesai bekerja dulu.");
  if (typeof undoArg !== "number") throw new Error("Data tidak valid.");
  await checkpointsOf(keyArg as string, e).undo(undoArg);
  e.log.write("checkpoint_undo", { undo: undoArg });
  noteToAgents(e, "Pengguna mengurungkan pengembalian file tadi: file kembali seperti sebelum dikembalikan. Periksa isi file sekarang sebelum melanjutkan.");
  send(keyArg as string, { kind: "checkpoint_undone", undoId: undoArg });
});

ipcMain.handle("mao:pickAttachments", async () => {
  if (!win) return [];
  const res = await dialog.showOpenDialog(win, { title: "Lampirkan file", properties: ["openFile", "multiSelections"] });
  if (res.canceled) return [];
  return res.filePaths.slice(0, MAX_ATTACHMENTS).map(describeAttachment);
});

ipcMain.handle("mao:pickAttachmentFolder", async () => {
  if (!win) return null;
  const res = await dialog.showOpenDialog(win, { title: "Lampirkan folder", properties: ["openDirectory"] });
  return res.canceled || !res.filePaths[0] ? null : describeAttachment(res.filePaths[0]);
});

ipcMain.handle("mao:describeAttachments", (_e, paths: unknown) => {
  if (!Array.isArray(paths)) throw new Error("Lampiran tidak valid.");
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
    e.queue?.pause("Antrean dijeda karena pekerjaan dihentikan.");
    await s.cancel();
  }
}

ipcMain.handle("mao:answerPermission", (_e, key: unknown, requestId: unknown, optionId: unknown) => answerPermissionFor(key, requestId, optionId));

function answerPermissionFor(key: unknown, requestId: unknown, optionId: unknown): void {
  if (typeof requestId !== "string") throw new Error("requestId tidak valid.");
  const e = entryOf(key);
  const deleg = delegPerms.get(requestId);
  if (deleg) {
    // Izin dari agent yang sedang mengerjakan tugas titipan.
    delegPerms.delete(requestId);
    e.pendingPermissions.delete(requestId);
    e.log.write("permission_answer", { delegated: true, answer: typeof optionId === "string" ? optionId : "dibatalkan" });
    deleg.session.answerPermission(deleg.id, typeof optionId === "string" ? optionId : null);
    return;
  }
  const pending = e.pendingPermissions.get(requestId);
  e.pendingPermissions.delete(requestId);
  const choice = typeof optionId === "string" ? pending?.options.get(optionId) : undefined;
  e.log.write("permission_answer", { title: pending?.title, answer: choice ?? "dibatalkan" });
  const option = typeof optionId === "string" ? optionId : null;
  if (e.session instanceof GroupSession) e.session.answerPermission(requestId, option);
  else acpOf(e).answerPermission(requestId, option);
}

ipcMain.handle("mao:authenticate", async (_e, key: unknown, methodId: unknown, member: unknown) => {
  if (typeof methodId !== "string") throw new Error("methodId tidak valid.");
  const s = entryOf(key).session;
  if (s instanceof GroupSession) await s.authenticate(member, methodId);
  else await sessionOf(key).authenticate(methodId);
});

ipcMain.handle("mao:setConfigOption", async (_e, key: unknown, configId: unknown, value: unknown, member: unknown) => {
  if (typeof configId !== "string" || (typeof value !== "string" && typeof value !== "boolean")) {
    throw new Error("Pengaturan tidak valid.");
  }
  const e = entryOf(key);
  if (e.session instanceof GroupSession) await e.session.setConfigOption(member, configId, value);
  else await acpOf(e).setConfigOption(configId, value);
  e.log.write("config_change", { configId, value, ...(typeof member === "string" ? { member } : {}) });
});

// ---------- Registry MCP & Skill ----------

function toggles(v: unknown): Partial<AgentToggles> {
  if (!v || typeof v !== "object") throw new Error("Pilihan agent tidak valid.");
  const out: Partial<AgentToggles> = {};
  for (const k of AGENT_IDS) {
    const x = (v as Record<string, unknown>)[k];
    if (typeof x === "boolean") out[k] = x;
  }
  return out;
}

function strRecord(v: unknown): Record<string, string> | undefined {
  if (v === undefined) return undefined;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Data tidak valid.");
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]));
}

ipcMain.handle("mao:getRegistry", () => registry().view());

ipcMain.handle("mao:getExtensionInventory", () => {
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
  });
});

ipcMain.handle("mao:addMcp", (_e, input: unknown) => {
  if (!input || typeof input !== "object") throw new Error("Data server MCP tidak valid.");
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
  if (typeof text !== "string") throw new Error("Teks JSON tidak valid.");
  const added = registry().importJson(text);
  return { added, registry: registry().view() };
});

ipcMain.handle("mao:setMcpAgents", (_e, id: unknown, agents: unknown) => {
  if (typeof id !== "string") throw new Error("Id tidak valid.");
  registry().setMcpAgents(id, toggles(agents));
  return registry().view();
});

ipcMain.handle("mao:removeMcp", (_e, id: unknown) => {
  if (typeof id !== "string") throw new Error("Id tidak valid.");
  registry().removeMcp(id);
  return registry().view();
});

ipcMain.handle("mao:addSkill", async () => {
  if (!win) return null;
  const res = await dialog.showOpenDialog(win, { title: "Pilih folder skill (berisi SKILL.md)", properties: ["openDirectory"] });
  if (res.canceled || !res.filePaths[0]) return null;
  registry().addSkill(res.filePaths[0]);
  return registry().view();
});

ipcMain.handle("mao:setSkillAgents", (_e, name: unknown, agents: unknown) => {
  if (typeof name !== "string") throw new Error("Nama skill tidak valid.");
  registry().setSkillAgents(name, toggles(agents));
  return registry().view();
});

ipcMain.handle("mao:removeSkill", (_e, name: unknown) => {
  if (typeof name !== "string") throw new Error("Nama skill tidak valid.");
  registry().removeSkill(name);
  return registry().view();
});

// ---------- Impor plugin & skill ----------

/** Impor yang sedang ditinjau: hasil pindai dan folder temp-nya (dihapus saat selesai atau batal). */
const pendingImports = new Map<string, { scan: ScanResult; source: string; temp?: string }>();

function clearImports(): void {
  for (const p of pendingImports.values()) removeTemp(p.temp);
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

function scanOrCleanup(dir: string, source: string, temp?: string, title?: string): ImportPreview {
  try {
    return previewOf(scanFolder(dir, title), source, temp);
  } catch (err) {
    removeTemp(temp);
    throw err;
  }
}

ipcMain.handle("mao:importPick", async (_e, kind: unknown): Promise<ImportPreview | null> => {
  if (!win) return null;
  if (kind === "folder") {
    const res = await dialog.showOpenDialog(win, { title: "Pilih folder plugin atau skill", properties: ["openDirectory"] });
    if (res.canceled || !res.filePaths[0]) return null;
    return scanOrCleanup(res.filePaths[0], res.filePaths[0]);
  }
  const res = await dialog.showOpenDialog(win, {
    title: "Pilih file plugin atau skill",
    properties: ["openFile"],
    filters: [{ name: "Plugin atau skill (.zip, .skill, .plugin)", extensions: ["zip", "skill", "plugin"] }],
  });
  if (res.canceled || !res.filePaths[0]) return null;
  const file = res.filePaths[0];
  const dir = extractZip(file);
  return scanOrCleanup(dir, file, dir, file.replace(/^.*[\\/]/, "").replace(/\.(zip|skill|plugin)$/i, ""));
});

ipcMain.handle("mao:importUrl", async (_e, url: unknown): Promise<ImportPreview> => {
  if (typeof url !== "string") throw new Error("Alamat tidak valid.");
  const src = parseGitUrl(url);
  const temp = newTempDir();
  const clone = join(temp, "repo");
  try {
    await git.cloneShallow(src.url, clone, src.branch);
  } catch (err) {
    removeTemp(temp);
    throw new Error(`Repo tidak bisa diunduh. Pastikan alamatnya benar dan repo-nya publik. (${err instanceof Error ? err.message : String(err)})`);
  }
  let dir: string;
  try {
    dir = gitSubdir(clone, src.subdir);
  } catch (err) {
    removeTemp(temp);
    throw err;
  }
  const title = (src.subdir?.split("/").pop() || src.url.replace(/\.git$/, "").split("/").pop()) ?? "repo";
  return scanOrCleanup(dir, url.trim(), temp, title);
});

ipcMain.handle("mao:importApply", (_e, id: unknown, keys: unknown): ImportResult => {
  const p = typeof id === "string" ? pendingImports.get(id) : undefined;
  if (!p) throw new Error("Pratinjau impor sudah tidak berlaku. Ulangi impor.");
  if (!Array.isArray(keys)) throw new Error("Pilihan impor tidak valid.");
  try {
    const res = registry().importScan(p.scan, p.source, new Set(keys.filter((k): k is string => typeof k === "string")));
    return { registry: registry().view(), ...res };
  } finally {
    removeTemp(p.temp);
    pendingImports.delete(id as string);
  }
});

ipcMain.handle("mao:importCancel", () => {
  clearImports();
});

ipcMain.handle("mao:removePlugin", (_e, name: unknown) => {
  if (typeof name !== "string") throw new Error("Nama plugin tidak valid.");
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
  for (const wt of wts) {
    try {
      if (await git.hasUnmergedWork(wt)) kept.push(wt.branch);
      else await git.removeWorktree(wt);
    } catch {
      kept.push(wt.branch);
    }
  }
  return kept.length ? { keptBranch: kept.join(", ") } : {};
}

// ---------- Sesi tersimpan ----------

/** Alasan sesi tersimpan tidak bisa dilanjutkan, atau null kalau bisa. */
function resumeBlocker(s: SavedSession): string | null {
  if (s.cleaned) return "Salinan kerja sesi ini sudah dibersihkan, jadi sesi ini hanya bisa dibaca.";
  const dirs = s.memberWts?.length ? s.memberWts.map((m) => m.cwd) : [s.agentCwd];
  if (dirs.some((d) => !existsSync(d))) {
    return s.wt || s.memberWts?.length
      ? "Salinan kerja sesi ini sudah dihapus (biasanya saat sesi ditutup tanpa perubahan yang belum digabung)."
      : "Folder kerja sesi ini sudah tidak ada.";
  }
  const ids = s.kind === "group" ? (s.group?.members ?? []).map((m) => m.agentId) : s.agentId ? [s.agentId] : [];
  if (!ids.length) return "Data sesi tidak lengkap.";
  for (const id of ids) {
    const a = getAgent(id);
    if (!a || !resolveLaunch(app.getAppPath(), a)) return `${a?.name ?? id} belum terpasang di komputer ini.`;
  }
  return null;
}

ipcMain.handle("mao:listSaved", (): SavedSessionView[] =>
  store()
    .list()
    .filter((s) => !sessions.has(s.key))
    .map((s) => ({
      key: s.key,
      kind: s.kind,
      title: s.title,
      cwd: s.cwd,
      agentId: s.agentId,
      ...(s.group ? { group: { layout: s.group.layout, settings: s.group.settings, members: s.group.members.map((m) => ({ id: m.id, agentId: m.agentId, name: m.name, state: "closed" as const, ...(m.worktree ? { worktree: m.worktree } : {}) })) } } : {}),
      ...(s.wt ? { worktree: { branch: s.wt.branch, into: s.into ?? null } } : {}),
      transcript: s.transcript,
      updatedAt: s.updatedAt,
      blocked: resumeBlocker(s),
      ...(s.pinned ? { pinned: true } : {}),
      ...(s.archived ? { archived: true } : {}),
    })),
);

ipcMain.handle("mao:forgetSession", (_e, key: unknown) => {
  if (typeof key !== "string") throw new Error("Kunci sesi tidak valid.");
  const t = saveTimers.get(key);
  if (t) clearTimeout(t);
  saveTimers.delete(key);
  if (sessions.has(key)) return;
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
  if (typeof keyArg !== "string") throw new Error("Kunci sesi tidak valid.");
  const key = keyArg;
  const running = sessions.get(key);
  if (running) {
    // Sesi yang agent-nya sudah berhenti (ditutup atau terputus): hentikan sisanya tanpa menghapus salinannya.
    if (running.session instanceof PtySession) throw new Error("Sesi agent terminal tidak bisa dilanjutkan.");
    if (running.session.isBusy) throw new Error("Sesi ini masih bekerja.");
    saveEntry(key, running);
    running.session.close();
    sessions.delete(key);
    forgetWorking(key);
  }
  const saved = store().get(key);
  if (!saved) throw new Error("Catatan sesi ini tidak ditemukan.");
  const blocked = resumeBlocker(saved);
  if (blocked) throw new Error(blocked);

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
  };
  entry.log.write("session_resume", { kind: saved.kind });
  if (saved.archived) send(key, { kind: "meta", archived: false });

  if (saved.kind === "group" && saved.group) {
    const g = saved.group;
    const group = newGroup(key, entry, g.layout);
    for (const m of saved.memberWts ?? []) entry.memberWts!.set(m.id, { wt: m.wt, cwd: m.cwd });
    group.restore(g);
    entry.session = group;
    entry.agentName = `Grup ${g.members.map((m) => m.name).join(", ")}`;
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
  if (!agent) throw new Error("Agent sesi ini tidak dikenal.");
  const memory = saved.shareMemory ? new ProjectMemory(app.getPath("userData"), saved.cwd, agent.name, saved.wt?.branch) : undefined;
  const { session, notes } = makeAgentSession(agent.id, saved.agentCwd, (event) => {
    logEvent(entry, event);
    send(key, event);
  }, memory, key);
  session.resumeFrom(saved.acpSessionId, saved.history ?? []);
  entry.session = session;
  entry.agentName = agent.name;
  sessions.set(key, entry);
  for (const n of notes) send(key, n);
  void session.start();
  return { key, worktree: saved.wt ? { branch: saved.wt.branch, into: saved.into ?? null } : undefined };
});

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
  send(key, { kind: "step", text: `Menyiapkan salinan: ${cmd}`, tone: "info" });
  entry.log.write("setup_start", { command: cmd, dir });
  const run = runScript(cmd, dir, (t) => send(key, { kind: "log", text: t }));
  const untrack = track(entry, run.kill);
  const p = run.done.then((r) => {
    untrack();
    entry.log.write("setup_end", { code: r.code, timedOut: r.timedOut });
    if (r.code === 0) send(key, { kind: "step", text: "Persiapan salinan selesai.", tone: "ok" });
    else {
      send(key, {
        kind: "notice",
        level: "error",
        text: `Persiapan salinan gagal${r.timedOut ? " (terlalu lama)" : r.code !== null ? ` (kode ${r.code})` : ""}. Agent tetap bisa dipakai. Akhir keluarannya:\n${tail(r.output)}`,
      });
    }
  });
  entry.setup = Promise.all([entry.setup, p]).then(() => undefined);
}

ipcMain.handle("mao:getProjectScripts", (_e, cwd: unknown) => {
  if (!validDir(cwd)) throw new Error("Folder tidak valid.");
  return { ...scripts().get(cwd), suggested: suggestSetup(cwd) };
});

ipcMain.handle("mao:setProjectScripts", (_e, cwd: unknown, value: unknown) => {
  if (!validDir(cwd)) throw new Error("Folder tidak valid.");
  return { ...scripts().set(cwd, value), suggested: suggestSetup(cwd) };
});

ipcMain.handle("mao:runAction", (_e, keyArg: unknown, name: unknown) => {
  const entry = entryOf(keyArg);
  const key = keyArg as string;
  if (entry.action) throw new Error(`Aksi "${entry.action.name}" masih berjalan.`);
  const action = scripts().get(entry.cwd).actions.find((a) => a.name === name);
  if (!action) throw new Error("Aksi ini tidak ditemukan. Periksa script proyek.");
  send(key, { kind: "step", text: `Menjalankan aksi ${action.name}: ${action.command}`, tone: "info" });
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
    if (r.code === 0) send(key, { kind: "step", text: `Aksi ${action.name} selesai.`, tone: "ok" });
    else send(key, { kind: "notice", level: "error", text: `Aksi ${action.name} ${r.code === null ? "dihentikan" : `gagal (kode ${r.code})`}. Akhir keluarannya:\n${tail(r.output)}` });
  });
});

ipcMain.handle("mao:stopAction", (_e, keyArg: unknown) => {
  entryOf(keyArg).action?.kill();
});

// ---------- Jadwal ----------

let scheduleStore: ScheduleStore | undefined;
function schedules(): ScheduleStore {
  scheduleStore ??= new ScheduleStore(join(app.getPath("userData"), "schedules.json"));
  return scheduleStore;
}
let scheduleTimer: NodeJS.Timeout | undefined;

const scheduleView = (s: Schedule) => ({ ...s, nextRun: nextRun(s, new Date()) });

ipcMain.handle("mao:listSchedules", () => schedules().list().map(scheduleView));
ipcMain.handle("mao:saveSchedule", (_e, input: unknown) => {
  const cwd = input && typeof input === "object" ? (input as { cwd?: unknown }).cwd : undefined;
  if (!validDir(cwd)) throw new Error("Folder kerja tidak valid.");
  return scheduleView(schedules().save(input));
});
ipcMain.handle("mao:removeSchedule", (_e, id: unknown) => {
  if (typeof id === "string") schedules().remove(id);
});

/** Memeriksa jadwal tiap 30 detik. Yang sudah waktunya diteruskan ke tampilan, yang membuka sesi dan mengirim perintahnya. */
function checkSchedules(): void {
  if (!win || win.isDestroyed()) return;
  const now = new Date();
  for (const s of dueSchedules(schedules().list(), now)) {
    schedules().markRun(s.id, now.getTime());
    win.webContents.send("mao:scheduleDue", scheduleView({ ...s, lastRun: now.getTime() }));
  }
}

// ---------- Impor sesi lama Claude Code / Codex ----------

ipcMain.handle("mao:listForeignSessions", () => {
  const imported = new Map<string, string>();
  for (const s of store().list()) if (s.importedFrom) imported.set(s.importedFrom, s.key);
  return listForeign().map((f) => ({ ...f, ...(imported.has(f.file) ? { imported: imported.get(f.file) } : {}) }));
});

ipcMain.handle("mao:importForeignSession", (_e, file: unknown, agentArg: unknown) => {
  if (typeof file !== "string" || (agentArg !== "claude" && agentArg !== "codex")) throw new Error("Data tidak valid.");
  const agent = getAgent(agentArg);
  if (!agent) throw new Error("Agent tidak dikenal.");
  const parsed = readForeign(file, agentArg as ForeignAgent);
  if (!parsed.cwd) throw new Error("Folder kerja sesi ini tidak tercatat, jadi tidak bisa diimpor.");
  const key = randomUUID();
  const now = Date.now();
  const transcript: SavedSession["transcript"] = [];
  appendItem(transcript, { kind: "step", text: `Diimpor dari ${agent.name}. Saat dilanjutkan, agent menerima ringkasan percakapan ini.`, tone: "info" });
  for (const t of parsed.history) {
    appendItem(transcript, { kind: "message", role: "user", text: t.request });
    if (t.response) appendItem(transcript, { kind: "message", role: "agent", text: t.response });
    else if (t.tools?.length) appendItem(transcript, { kind: "step", text: `${t.tools.length} langkah alat tanpa jawaban teks`, tone: "info" });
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

/** Lingkungan untuk menjalankan agent: akun yang aktif untuk agent itu. */
function agentEnv(agentId: string): NodeJS.ProcessEnv {
  return { ...process.env, ...accounts().envFor(agentId) };
}

ipcMain.handle("mao:listAccounts", () =>
  Object.fromEntries(ACCOUNT_AGENTS.map((a) => [a, { accounts: accounts().list(a), active: accounts().active(a) }])));
ipcMain.handle("mao:addAccount", (_e, agent: unknown, name: unknown) => {
  if (!isAccountAgent(agent) || typeof name !== "string") throw new Error("Data tidak valid.");
  return accounts().add(agent, name);
});
ipcMain.handle("mao:removeAccount", (_e, agent: unknown, id: unknown) => {
  if (!isAccountAgent(agent) || typeof id !== "string") throw new Error("Data tidak valid.");
  accounts().remove(agent, id);
});
ipcMain.handle("mao:setActiveAccount", (_e, agent: unknown, id: unknown) => {
  if (!isAccountAgent(agent) || (id !== null && typeof id !== "string")) throw new Error("Data tidak valid.");
  accounts().setActive(agent, id as string | null);
});

// ---------- Pemakaian dari riwayat lokal agent ----------

ipcMain.handle("mao:getAgentUsage", () => {
  const claude = [claudeDir(), ...accounts().list("claude").map((a) => join(accounts().dir("claude", a.id), "projects"))];
  const codex = [codexDir(), ...accounts().list("codex").map((a) => join(accounts().dir("codex", a.id), "sessions"))];
  return usageHistory(claude, codex, 14);
});

ipcMain.handle("mao:getQuota", () => {
  const out: Record<string, QuotaInfo> = {};
  out["claude:"] = quotaFor("claude", claudeDir());
  out["codex:"] = quotaFor("codex", codexDir());
  for (const a of accounts().list("claude")) out[`claude:${a.id}`] = quotaFor("claude", join(accounts().dir("claude", a.id), "projects"));
  for (const a of accounts().list("codex")) out[`codex:${a.id}`] = quotaFor("codex", join(accounts().dir("codex", a.id), "sessions"));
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
  send(key, { kind: "step", text: `${parent.from} meminta ${name} mengerjakan: ${task.length > 160 ? `${task.slice(0, 160)}…` : task}`, tone: "info" });
  let failure = "";
  const mine = new Set<string>();
  const { session } = makeAgentSession(agentId as AgentId, parent.cwd, (ev) => {
    if (ev.kind === "permission") {
      const shown = `deleg-${taskId}-${ev.requestId}`;
      delegPerms.set(shown, { session, id: ev.requestId });
      mine.add(shown);
      const e2 = { ...ev, requestId: shown, title: `${name} (tugas dari ${parent.from}): ${ev.title}` };
      if (entry) logEvent(entry, e2);
      send(key, e2);
    } else if (ev.kind === "state" && (ev.state === "error" || ev.state === "needs_auth")) {
      failure = ev.state === "needs_auth" ? `${name} perlu login dulu.` : ev.detail ?? `${name} berhenti karena error.`;
    }
  });
  const stopFns = entry ? track(entry, () => session.close()) : () => undefined;
  const done = (async () => {
    try {
      await session.start();
      if (!session.isReady) throw new Error(failure || `${name} tidak bisa dimulai.`);
      const r = await session.prompt(task, [], { display: false });
      if (r.stopReason === "cancelled") throw new Error(`${name} dihentikan sebelum selesai.`);
      return r.response.trim() || `(${name} selesai tanpa jawaban teks)`;
    } finally {
      stopFns();
      session.close();
      for (const id of mine) delegPerms.delete(id);
    }
  })();
  done.then(
    (text) => {
      entry?.log.write("delegate_end", { id: taskId, to: agentId, chars: text.length, answer: text.slice(0, 20_000) });
      send(key, { kind: "step", text: `${name} selesai mengerjakan tugas dari ${parent.from}.`, tone: "ok" });
    },
    (err) => {
      entry?.log.write("delegate_end", { id: taskId, to: agentId, error: String(err) });
      send(key, { kind: "notice", level: "error", text: `Tugas untuk ${name} gagal: ${err instanceof Error ? err.message : String(err)}` });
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

function readRemote(): RemoteConfig {
  try {
    const v = JSON.parse(readFileSync(remoteFile(), "utf8")) as Partial<RemoteConfig>;
    const port = typeof v.port === "number" && Number.isInteger(v.port) && v.port >= 1024 && v.port <= 65535 ? v.port : 47822;
    return { enabled: v.enabled === true, lan: v.lan === true, port, token: typeof v.token === "string" && v.token.length >= 32 ? v.token : newToken() };
  } catch {
    return { enabled: false, lan: false, port: 47822, token: newToken() };
  }
}

function writeRemote(c: RemoteConfig): void {
  writeFileSync(remoteFile(), JSON.stringify(c), { mode: 0o600 });
}

let remoteServer: RemoteServer | undefined;
function remote(): RemoteServer {
  remoteServer ??= new RemoteServer(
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
        if (e.session instanceof PtySession) throw new Error("Sesi terminal tidak menerima prompt dari sini.");
        if (e.session.isBusy || e.running) throw new Error("Agent masih bekerja.");
        if (costs().overBudget()) throw new Error("Batas biaya harian terlewati.");
        await runPrompt(key, e, text, []);
      },
      cancel: (key) => cancelSession(key),
      answer: (key, id, option) => answerPermissionFor(key, id, option),
    },
    readRemote().token,
  );
  return remoteServer;
}

function remoteView() {
  const c = readRemote();
  const running = remote().running;
  const urls: string[] = [];
  if (running) {
    urls.push(`http://localhost:${c.port}/?t=${c.token}`);
    if (c.lan) {
      for (const list of Object.values(networkInterfaces())) {
        for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) urls.push(`http://${a.address}:${c.port}/?t=${c.token}`);
      }
    }
  }
  return { enabled: c.enabled, lan: c.lan, port: c.port, running, urls };
}

async function applyRemote(): Promise<void> {
  const c = readRemote();
  remote().setToken(c.token);
  if (c.enabled) await remote().start({ port: c.port, lan: c.lan });
  else await remote().stop();
}

ipcMain.handle("mao:getRemote", () => remoteView());
ipcMain.handle("mao:setRemote", async (_e, v: unknown) => {
  const o = (v && typeof v === "object" ? v : {}) as { enabled?: unknown; lan?: unknown; newToken?: unknown };
  const c = readRemote();
  const next: RemoteConfig = {
    ...c,
    enabled: typeof o.enabled === "boolean" ? o.enabled : c.enabled,
    lan: typeof o.lan === "boolean" ? o.lan : c.lan,
    token: o.newToken === true ? newToken() : c.token,
  };
  writeRemote(next);
  try {
    await applyRemote();
  } catch (err) {
    writeRemote({ ...next, enabled: false });
    await remote().stop();
    throw new Error(`Server tidak bisa dijalankan di port ${next.port}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return remoteView();
});

// ---------- Kontrol lokal (CLI nayaka) ----------

let controlServer: ControlServer | undefined;
function control(): ControlServer {
  controlServer ??= new ControlServer(
    {
      list: () =>
        [...sessions.entries()].map(([key, e]) => ({
          key,
          title: e.title ?? e.agentName,
          agent: e.agentName,
          cwd: e.cwd,
          state: e.session instanceof PtySession ? ("idle" as const) : e.session.isBusy || e.running ? ("busy" as const) : ("idle" as const),
        })),
      send: async (key, text) => {
        const e = entryOf(key);
        if (e.session instanceof PtySession) throw new Error("Sesi terminal tidak menerima prompt dari CLI.");
        if (e.session.isBusy || e.running) throw new Error("Agent masih bekerja.");
        if (costs().overBudget()) throw new Error("Batas biaya harian terlewati.");
        await runPrompt(key, e, text, []);
      },
      cancel: (key) => cancelSession(key),
      run: ({ agent, cwd, prompt, worktree }) => {
        if (!win || win.isDestroyed()) throw new Error("Jendela aplikasi belum siap.");
        win.webContents.send("mao:automationDue", { name: "CLI", agentId: agent, cwd, worktree, prompt, origin: "cli" });
      },
    },
    join(app.getPath("userData"), "control.json"),
  );
  return controlServer;
}

// ---------- Webhook ----------

let webhookStore: WebhookStore | undefined;
let webhookServer: WebhookServer | undefined;
function webhooks(): WebhookStore {
  webhookStore ??= new WebhookStore(join(app.getPath("userData"), "webhooks.json"));
  return webhookStore;
}
function hookServer(): WebhookServer {
  webhookServer ??= new WebhookServer(webhooks(), ({ hook, prompt }) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send("mao:automationDue", {
      name: hook.name, agentId: hook.agentId, cwd: hook.cwd, worktree: hook.worktree, prompt, origin: "webhook",
    });
  });
  return webhookServer;
}

function webhookView() {
  const server = webhooks().server();
  const host = server.public ? "<alamat-komputer-ini>" : "127.0.0.1";
  return {
    server,
    running: hookServer().isRunning(),
    hooks: webhooks().hooks().map(({ secret, token, ...h }) => ({ ...h, hasSecret: !!secret, url: `http://${host}:${server.port}/hook/${token}` })),
    outgoing: webhooks().outgoing(),
  };
}

ipcMain.handle("mao:getWebhooks", () => webhookView());
ipcMain.handle("mao:setWebhookServer", async (_e, value: unknown) => {
  webhooks().setServer(value);
  try {
    await hookServer().apply();
  } catch (err) {
    // Gagal menyala (mis. port dipakai): simpan sebagai mati supaya tidak gagal lagi tiap aplikasi dibuka.
    webhooks().setServer({ ...webhooks().server(), enabled: false });
    throw err;
  }
  return webhookView();
});
ipcMain.handle("mao:saveWebhook", (_e, input: unknown) => {
  const cwd = input && typeof input === "object" ? (input as { cwd?: unknown }).cwd : undefined;
  if (!validDir(cwd)) throw new Error("Folder kerja tidak valid.");
  webhooks().saveHook(input);
  return webhookView();
});
ipcMain.handle("mao:removeWebhook", (_e, id: unknown) => {
  if (typeof id === "string") webhooks().removeHook(id);
  return webhookView();
});
ipcMain.handle("mao:setOutgoingWebhook", (_e, url: unknown) => {
  webhooks().setOutgoing(url);
  return webhookView();
});
ipcMain.handle("mao:testOutgoingWebhook", async () => {
  const url = webhooks().outgoing();
  if (!url) throw new Error("Isi alamat webhook keluar dulu.");
  const err = await sendOutgoing(url, { event: "test", app: "Nayaka", at: new Date().toISOString() });
  if (err) throw new Error(`Tes gagal: ${err}`);
});

/** Memberi tahu webhook keluar bahwa agent selesai menjawab. */
function notifyOutgoing(key: string, e: Entry, request: string, stopReason: string, response: string): void {
  const url = webhooks().outgoing();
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
    at: new Date().toISOString(),
  };
  void sendOutgoing(url, payload).then((err) => {
    if (err) e.log.write("webhook_out_failed", { url, error: err });
  });
}

// ---------- Judul, sematan, arsip ----------

ipcMain.handle("mao:updateSession", (_e, keyArg: unknown, meta: unknown) => {
  if (typeof keyArg !== "string" || !meta || typeof meta !== "object") throw new Error("Data tidak valid.");
  const m = meta as { title?: unknown; pinned?: unknown; archived?: unknown };
  const patch: { title?: string; pinned?: boolean; archived?: boolean } = {};
  if (typeof m.title === "string") {
    const t = m.title.trim().slice(0, 120);
    if (!t) throw new Error("Judul tidak boleh kosong.");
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
  for (const s of store().list()) {
    if (sessions.has(s.key) || s.cleaned || (!s.wt && !s.memberWts?.length)) continue;
    const old = days > 0 && now - s.updatedAt > days * 86_400_000;
    if (!s.archived && !old) continue;
    const r = await cleanWorktrees(s);
    report.removed.push(...r.removed);
    report.kept.push(...r.kept);
    if (!r.kept.length && r.removed.length) store().save({ ...s, cleaned: true });
  }
  return report;
}

ipcMain.handle("mao:getCleanupDays", () => readSettings().cleanupDays);
ipcMain.handle("mao:setCleanupDays", (_e, days: unknown) => {
  if (typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > 365) throw new Error("Isi jumlah hari 0 sampai 365.");
  writeSettings({ ...readSettings(), cleanupDays: days });
  return days;
});
ipcMain.handle("mao:cleanupWorktrees", () => runCleanup(readSettings().cleanupDays));

// ---------- Tempelan panjang ----------

ipcMain.handle("mao:saveTextAttachment", (_e, text: unknown) => {
  if (typeof text !== "string" || !text) throw new Error("Teks kosong.");
  if (text.length > 5_000_000) throw new Error("Teks terlalu panjang (lebih dari 5 MB).");
  const dir = join(app.getPath("userData"), "pastes");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `tempelan-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`);
  writeFileSync(file, text);
  return describeAttachment(file);
});

ipcMain.handle("mao:saveImageAttachment", (_e, base64: unknown) => {
  if (typeof base64 !== "string" || !base64) throw new Error("Gambar kosong.");
  const buf = Buffer.from(base64, "base64");
  if (buf.length > 20 * 1024 * 1024) throw new Error("Gambar terlalu besar (lebih dari 20 MB).");
  // Hanya PNG (dari papan klip); tanda tangan file diperiksa.
  if (buf.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("Gambar harus PNG.");
  const dir = join(app.getPath("userData"), "pastes");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `gambar-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
  writeFileSync(file, buf);
  return describeAttachment(file);
});

// ---------- Pratinjau di dalam aplikasi ----------

let previewWin: BrowserWindow | null = null;

ipcMain.handle("mao:openPreview", async (_e, raw: unknown) => {
  if (typeof raw !== "string") throw new Error("Alamat tidak valid.");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Alamat tidak valid. Contoh: http://localhost:3000");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Pratinjau hanya untuk alamat http atau https.");
  if (url.hostname === "0.0.0.0") url.hostname = "localhost";
  if (!previewWin || previewWin.isDestroyed()) {
    previewWin = new BrowserWindow({
      width: 1180,
      height: 820,
      title: "Pratinjau",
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
    throw new Error(`Halaman tidak bisa dibuka: ${err.message}. Pastikan server-nya sudah berjalan.`);
  });
  previewWin.show();
  previewWin.focus();
});

// ---------- Design Mode: pilih elemen di pratinjau ----------

let designPicking = false;

ipcMain.handle("mao:designPick", async (): Promise<{ text: string; attachment?: AttachmentView } | null> => {
  const win = previewWin;
  if (!win || win.isDestroyed()) throw new Error("Buka pratinjau dulu, lalu pilih elemennya.");
  if (designPicking) throw new Error("Pemilih elemen sedang berjalan di pratinjau.");
  designPicking = true;
  const wc = win.webContents;
  const WORLD = 1000; // dunia terisolasi: skrip halaman tidak bisa menyentuh pemilih
  try {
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
        const file = join(dir, `elemen-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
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
  if (!entry || entry.session instanceof PtySession) throw new Error("Sesi tidak ditemukan.");
  if (typeof rel !== "string" || !rel || rel.includes("\0")) throw new Error("File tidak valid.");
  const root = resolvePath(entry.agentCwd);
  const abs = resolvePath(root, rel);
  if (abs !== root && !abs.startsWith(root + sep)) throw new Error("File di luar folder kerja.");
  if (!existsSync(abs)) throw new Error("File tidak ditemukan.");
  return describeAttachment(abs);
});

ipcMain.handle("mao:getCosts", () => costs().view());
ipcMain.handle("mao:setBudget", (_e, daily: unknown) => {
  if (daily !== null && typeof daily !== "number") throw new Error("Batas harian tidak valid.");
  costs().setBudget(daily);
  return costs().view();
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

app.whenReady().then(() => {
  if (!firstInstance) return;
  setCustomAcp(customAcpList());
  createWindow();
  setupTray();
  void hub().listen().catch(() => undefined);
  void applyRemote().catch(() => undefined);
  void control().start().catch(() => undefined);
  void hookServer().apply().catch(() => undefined);
  scheduleTimer = setInterval(checkSchedules, 30_000);
  // Pembersihan salinan kerja berjalan sekali, sebentar setelah aplikasi dibuka.
  setTimeout(() => {
    const days = readSettings().cleanupDays;
    if (days > 0) void runCleanup(days).catch(() => undefined);
  }, 30_000);
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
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
