import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import type { AutomationRun, MaoApi, ScheduleView, SessionEvent, SavedSessionView } from "../shared/types";

// Hanya fungsi-fungsi ini yang bisa dipakai tampilan; tampilan tidak punya akses Node.
export type SavedSessionSummary = Omit<SavedSessionView, "transcript"> & { eventCount: number };
export interface LazySessionApi extends Omit<MaoApi, "listSaved"> {
  listSaved(): Promise<SavedSessionSummary[]>;
  loadSavedEvents(key: string): Promise<SavedSessionView["transcript"]>;
  searchSavedEvents(query: string): Promise<string[]>;
}

const api: LazySessionApi = {
  listAgents: () => ipcRenderer.invoke("mao:listAgents"),
  pickFolder: () => ipcRenderer.invoke("mao:pickFolder"),
  repoStatus: (cwd) => ipcRenderer.invoke("mao:repoStatus", cwd),
  initRepo: (cwd) => ipcRenderer.invoke("mao:initRepo", cwd),
  startSession: (agentId, cwd, useWorktree, shareMemory) => ipcRenderer.invoke("mao:startSession", agentId, cwd, useWorktree, shareMemory),
  getChanges: (key, member, source) => ipcRenderer.invoke("mao:getChanges", key, member, source),
  getFileDiff: (key, path, member, source) => ipcRenderer.invoke("mao:getFileDiff", key, path, member, source),
  listCommits: (key, member) => ipcRenderer.invoke("mao:listCommits", key, member),
  readWorkspaceFile: (key, path, member, inFolder) => ipcRenderer.invoke("mao:readWorkspaceFile", key, path, member, inFolder),
  listDir: (key, path, member) => ipcRenderer.invoke("mao:listDir", key, path, member),
  openShell: (key, member) => ipcRenderer.invoke("mao:openShell", key, member),
  writeWorkspaceFile: (key, path, content, member, inFolder) => ipcRenderer.invoke("mao:writeWorkspaceFile", key, path, content, member, inFolder),
  gitCommit: (key, message, member) => ipcRenderer.invoke("mao:gitCommit", key, message, member),
  gitPush: (key, member) => ipcRenderer.invoke("mao:gitPush", key, member),
  createPullRequest: (key, title, body, member) => ipcRenderer.invoke("mao:createPullRequest", key, title, body, member),
  editPrompt: (key, turn, text, revertFiles) => ipcRenderer.invoke("mao:editPrompt", key, turn, text, revertFiles),
  getProjectScripts: (cwd) => ipcRenderer.invoke("mao:getProjectScripts", cwd),
  setProjectScripts: (cwd, scripts) => ipcRenderer.invoke("mao:setProjectScripts", cwd, scripts),
  runAction: (key, name) => ipcRenderer.invoke("mao:runAction", key, name),
  stopAction: (key) => ipcRenderer.invoke("mao:stopAction", key),
  listSchedules: () => ipcRenderer.invoke("mao:listSchedules"),
  saveSchedule: (input) => ipcRenderer.invoke("mao:saveSchedule", input),
  removeSchedule: (id) => ipcRenderer.invoke("mao:removeSchedule", id),
  onScheduleDue: (listener) => {
    const handler = (_e: IpcRendererEvent, s: ScheduleView) => listener(s);
    ipcRenderer.on("mao:scheduleDue", handler);
    return () => ipcRenderer.removeListener("mao:scheduleDue", handler);
  },
  listForeignSessions: () => ipcRenderer.invoke("mao:listForeignSessions"),
  installAgent: (agentId) => ipcRenderer.invoke("mao:installAgent", agentId),
  listAccounts: () => ipcRenderer.invoke("mao:listAccounts"),
  addAccount: (agent, name) => ipcRenderer.invoke("mao:addAccount", agent, name),
  removeAccount: (agent, id) => ipcRenderer.invoke("mao:removeAccount", agent, id),
  setActiveAccount: (agent, id) => ipcRenderer.invoke("mao:setActiveAccount", agent, id),
  getAgentUsage: () => ipcRenderer.invoke("mao:getAgentUsage"),
  getDelegation: () => ipcRenderer.invoke("mao:getDelegation"),
  getWebhooks: () => ipcRenderer.invoke("mao:getWebhooks"),
  setWebhookServer: (value) => ipcRenderer.invoke("mao:setWebhookServer", value),
  saveWebhook: (input) => ipcRenderer.invoke("mao:saveWebhook", input),
  removeWebhook: (id) => ipcRenderer.invoke("mao:removeWebhook", id),
  setOutgoingWebhook: (url) => ipcRenderer.invoke("mao:setOutgoingWebhook", url),
  testOutgoingWebhook: () => ipcRenderer.invoke("mao:testOutgoingWebhook"),
  onAutomationDue: (listener) => {
    const handler = (_e: IpcRendererEvent, run: AutomationRun) => listener(run);
    ipcRenderer.on("mao:automationDue", handler);
    return () => ipcRenderer.removeListener("mao:automationDue", handler);
  },
  saveImageAttachment: (base64) => ipcRenderer.invoke("mao:saveImageAttachment", base64),
  openPreview: (url) => ipcRenderer.invoke("mao:openPreview", url),
  githubOverview: (key) => ipcRenderer.invoke("mao:githubOverview", key),
  designPick: () => ipcRenderer.invoke("mao:designPick"),
  setDelegation: (on) => ipcRenderer.invoke("mao:setDelegation", on),
  importForeignSession: (file, agent) => ipcRenderer.invoke("mao:importForeignSession", file, agent),
  mergeChanges: (key, member) => ipcRenderer.invoke("mao:mergeChanges", key, member),
  discardChanges: (key, member) => ipcRenderer.invoke("mao:discardChanges", key, member),
  sendPrompt: (key, text, attachments, force) => ipcRenderer.invoke("mao:sendPrompt", key, text, attachments ?? [], force === true),
  pickAttachments: () => ipcRenderer.invoke("mao:pickAttachments"),
  pickAttachmentFolder: () => ipcRenderer.invoke("mao:pickAttachmentFolder"),
  describeAttachments: (paths) => ipcRenderer.invoke("mao:describeAttachments", paths),
  pathForFile: (file) => webUtils.getPathForFile(file),
  cancel: (key) => ipcRenderer.invoke("mao:cancel", key),
  answerPermission: (key, requestId, optionId) => ipcRenderer.invoke("mao:answerPermission", key, requestId, optionId),
  authenticate: (key, methodId, member) => ipcRenderer.invoke("mao:authenticate", key, methodId, member),
  closeSession: (key) => ipcRenderer.invoke("mao:closeSession", key),
  setConfigOption: (key, configId, value, member) => ipcRenderer.invoke("mao:setConfigOption", key, configId, value, member),
  startGroup: (agentIds, cwd, useWorktree, layout) => ipcRenderer.invoke("mao:startGroup", agentIds, cwd, useWorktree, layout),
  getCosts: () => ipcRenderer.invoke("mao:getCosts"),
  setBudget: (daily) => ipcRenderer.invoke("mao:setBudget", daily),
  getRouter: () => ipcRenderer.invoke("mao:getRouter"),
  setRouter: (config) => ipcRenderer.invoke("mao:setRouter", config),
  inviteAgent: (key, agentId) => ipcRenderer.invoke("mao:inviteAgent", key, agentId),
  setGroupSettings: (key, settings) => ipcRenderer.invoke("mao:setGroupSettings", key, settings),
  startLogin: (agentId, accountId) => ipcRenderer.invoke("mao:startLogin", agentId, accountId),
  listSaved: () => ipcRenderer.invoke("mao:listSaved"),
  loadSavedEvents: (key) => ipcRenderer.invoke("mao:loadSavedEvents", key),
  searchSavedEvents: (query) => ipcRenderer.invoke("mao:searchSavedEvents", query),
  resumeSession: (key) => ipcRenderer.invoke("mao:resumeSession", key),
  forgetSession: (key) => ipcRenderer.invoke("mao:forgetSession", key),
  restoreCheckpoint: (key, id) => ipcRenderer.invoke("mao:restoreCheckpoint", key, id),
  updateSession: (key, meta) => ipcRenderer.invoke("mao:updateSession", key, meta),
  getCleanupDays: () => ipcRenderer.invoke("mao:getCleanupDays"),
  setCleanupDays: (days) => ipcRenderer.invoke("mao:setCleanupDays", days),
  cleanupWorktrees: () => ipcRenderer.invoke("mao:cleanupWorktrees"),
  saveTextAttachment: (text) => ipcRenderer.invoke("mao:saveTextAttachment", text),
  queuePrompt: (key, text, attachments) => ipcRenderer.invoke("mao:queuePrompt", key, text, attachments ?? []),
  steerPrompt: (key, text) => ipcRenderer.invoke("mao:steerPrompt", key, text),
  removeQueued: (key, id) => ipcRenderer.invoke("mao:removeQueued", key, id),
  sendQueuedNow: (key, id) => ipcRenderer.invoke("mao:sendQueuedNow", key, id),
  resumeQueue: (key) => ipcRenderer.invoke("mao:resumeQueue", key),
  undoRestore: (key, undoId) => ipcRenderer.invoke("mao:undoRestore", key, undoId),
  restartAgent: (key, member) => ipcRenderer.invoke("mao:restartAgent", key, member),
  getExtensionInventory: () => ipcRenderer.invoke("mao:getExtensionInventory"),
  ackExtensionDrift: () => ipcRenderer.invoke("mao:ackExtensionDrift"),
  getRegistry: () => ipcRenderer.invoke("mao:getRegistry"),
  addMcp: (input) => ipcRenderer.invoke("mao:addMcp", input),
  importMcpJson: (text) => ipcRenderer.invoke("mao:importMcpJson", text),
  setMcpAgents: (id, agents) => ipcRenderer.invoke("mao:setMcpAgents", id, agents),
  removeMcp: (id) => ipcRenderer.invoke("mao:removeMcp", id),
  addSkill: () => ipcRenderer.invoke("mao:addSkill"),
  setSkillAgents: (name, agents) => ipcRenderer.invoke("mao:setSkillAgents", name, agents),
  removeSkill: (name) => ipcRenderer.invoke("mao:removeSkill", name),
  importPick: (kind) => ipcRenderer.invoke("mao:importPick", kind),
  importUrl: (url) => ipcRenderer.invoke("mao:importUrl", url),
  importApply: (id, keys) => ipcRenderer.invoke("mao:importApply", id, keys),
  importCancel: () => ipcRenderer.invoke("mao:importCancel"),
  removePlugin: (name) => ipcRenderer.invoke("mao:removePlugin", name),
  openLogsFolder: () => ipcRenderer.invoke("mao:openLogsFolder"),
  openExternal: (url) => ipcRenderer.invoke("mao:openExternal", url),
  ptyWrite: (key, data) => ipcRenderer.invoke("mao:ptyWrite", key, data),
  ptyResize: (key, cols, rows) => ipcRenderer.invoke("mao:ptyResize", key, cols, rows),
  onPtyData: (listener) => {
    const handler = (_e: IpcRendererEvent, payload: { sessionKey: string; data: string }) => listener(payload.sessionKey, payload.data);
    ipcRenderer.on("mao:pty", handler);
    return () => ipcRenderer.removeListener("mao:pty", handler);
  },
  addSshAgent: (input) => ipcRenderer.invoke("mao:addSshAgent", input),
  addAcpAgent: (input) => ipcRenderer.invoke("mao:addAcpAgent", input),
  removeCustomAgent: (id) => ipcRenderer.invoke("mao:removeCustomAgent", id),
  listRegistry: (fresh) => ipcRenderer.invoke("mao:listRegistry", fresh),
  installRegistryAgent: (id) => ipcRenderer.invoke("mao:installRegistryAgent", id),
  onRegistryLog: (listener) => {
    const handler = (_e: IpcRendererEvent, v: { id: string; text: string }) => listener(v);
    ipcRenderer.on("mao:registryLog", handler);
    return () => ipcRenderer.removeListener("mao:registryLog", handler);
  },
  startAuthTerminal: (key, methodId, member) => ipcRenderer.invoke("mao:startAuthTerminal", key, methodId, member),
  quickSearch: (key, query) => ipcRenderer.invoke("mao:quickSearch", key, query),
  attachProjectFile: (key, path) => ipcRenderer.invoke("mao:attachProjectFile", key, path),
  setUiLang: (lang) => ipcRenderer.invoke("mao:setUiLang", lang),
  takeReopen: () => ipcRenderer.invoke("mao:takeReopen"),
  getRemote: () => ipcRenderer.invoke("mao:getRemote"),
  setRemote: (v) => ipcRenderer.invoke("mao:setRemote", v),
  createRemotePair: () => ipcRenderer.invoke("mao:createRemotePair"),
  setZoom: (f) => ipcRenderer.invoke("mao:setZoom", f),
  getLogin: () => ipcRenderer.invoke("mao:getLogin"),
  setLogin: (v) => ipcRenderer.invoke("mao:setLogin", v),
  openSessionFolder: (key) => ipcRenderer.invoke("mao:openSessionFolder", key),
  setActiveSession: (key) => ipcRenderer.invoke("mao:setActiveSession", key),
  readWorkspaceMedia: (key, path, member) => ipcRenderer.invoke("mao:readWorkspaceMedia", key, path, member),
  previewWorkspacePdf: (key, path, member) => ipcRenderer.invoke("mao:previewWorkspacePdf", key, path, member),
  getQuota: () => ipcRenderer.invoke("mao:getQuota"),
  getVoice: () => ipcRenderer.invoke("mao:getVoice"),
  setVoice: (input: unknown) => ipcRenderer.invoke("mao:setVoice", input),
  transcribe: (wav: Uint8Array) => ipcRenderer.invoke("mao:transcribe", wav),
  speak: (text: string) => ipcRenderer.invoke("mao:speak", text),
  getAccountLimits: () => ipcRenderer.invoke("mao:getAccountLimits"),
  appInfo: () => ipcRenderer.invoke("mao:appInfo"),
  getBackground: () => ipcRenderer.invoke("mao:getBackground"),
  setBackground: (v) => ipcRenderer.invoke("mao:setBackground", v),
  onFocusSession: (listener) => {
    const handler = (_e: IpcRendererEvent, key: string) => listener(key);
    ipcRenderer.on("mao:focusSession", handler);
    return () => ipcRenderer.removeListener("mao:focusSession", handler);
  },
  onEvent: (listener) => {
    const handler = (_e: IpcRendererEvent, payload: SessionEvent) => listener(payload);
    ipcRenderer.on("mao:event", handler);
    return () => ipcRenderer.removeListener("mao:event", handler);
  },
};

contextBridge.exposeInMainWorld("mao", api);
