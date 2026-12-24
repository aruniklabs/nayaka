// Gives the window the same `window.mao` as the preload script of the Electron version.
import type { LazySessionApi } from "../../../app-v3/src/main/preload";
import type { AppApi } from "../../../app-v3/src/shared/types";

interface Internals {
  invoke(command: string, args?: unknown): Promise<unknown>;
  transformCallback(callback: (value: unknown) => void): number;
}
const tauri = (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;

const call = (channel: string, ...args: unknown[]): Promise<any> =>
  tauri.invoke("call", { channel, args }).catch((e) => {
    throw e instanceof Error ? e : new Error(String(e));
  });

const listeners = new Map<string, Set<(value: any) => void>>();
function on(channel: string, listener: (value: any) => void): () => void {
  const all = listeners.get(channel) ?? new Set();
  listeners.set(channel, all.add(listener));
  return () => void all.delete(listener);
}

/** Dropped files: the page never sees their paths, so each stands for a place in this list. */
let dropped: string[] = [];

/** Calls run side by side in the app, but keys must arrive in the order they were typed. */
let typing: Promise<unknown> = Promise.resolve();

const special: Partial<LazySessionApi & AppApi> = {
  sendPrompt: (key, text, attachments, force) => call("sendPrompt", key, text, attachments ?? [], force === true),
  queuePrompt: (key, text, attachments) => call("queuePrompt", key, text, attachments ?? []),
  ptyWrite: (key, data) => {
    const written = typing.then(() => call("ptyWrite", key, data));
    typing = written.catch(() => undefined);
    return written;
  },
  transcribe: (wav) => {
    let text = "";
    for (let i = 0; i < wav.length; i += 0x8000) text += String.fromCharCode(...wav.subarray(i, i + 0x8000));
    return call("transcribe", btoa(text));
  },
  speak: async (text) => Uint8Array.from(atob(await call("speak", text)), (c) => c.charCodeAt(0)),
  pathForFile: (file) => dropped[Number(file.name)] ?? "",
  onScheduleDue: (f) => on("mao:scheduleDue", f),
  onAutomationDue: (f) => on("mao:automationDue", f),
  onRegistryLog: (f) => on("mao:registryLog", f),
  onSpeechModel: (f) => on("mao:speechModel", f),
  onFocusSession: (f) => on("mao:focusSession", f),
  onEvent: (f) => on("mao:event", f),
  onPtyData: (f) => on("mao:pty", (v: { sessionKey: string; data: string }) => f(v.sessionKey, v.data)),
};

window.mao = new Proxy(special, {
  get: (own, name: string) => own[name as keyof typeof own] ?? ((...args: unknown[]) => call(name, ...args)),
}) as LazySessionApi;

/** The system reports a file drag to the app; here it becomes the drag events the page knows. */
let over: Element | null = null;
function drag(v: { type: string; x: number; y: number; paths: string[] }): void {
  const at = v.type === "leave" ? null : document.elementFromPoint(v.x * innerWidth, v.y * innerHeight);
  if (v.type === "drop") dropped = v.paths;
  const files = new DataTransfer();
  (v.type === "drop" ? v.paths : [""]).forEach((_, i) => files.items.add(new File([], String(i))));
  const send = (target: Element, type: string, relatedTarget: Element | null) =>
    target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: files, relatedTarget }));
  if (over && over !== at) send(over, "dragleave", at);
  over = v.type === "drop" ? null : at;
  if (at) send(at, v.type === "drop" ? "drop" : "dragover", null);
}
on("nayaka:drag", drag);

// The menu of the browser offers "Reload"; it stays where text can be copied or pasted.
addEventListener("contextmenu", (e) => {
  const target = e.target as Element;
  if (!target.closest("input, textarea, [contenteditable], .xterm") && !getSelection()?.toString()) e.preventDefault();
});

const listen = tauri.invoke("plugin:event|listen", {
  event: "nayaka",
  target: { kind: "WebviewWindow", label: "main" },
  handler: tauri.transformCallback((e) => {
    const [channel, value] = (e as { payload: [string, unknown] }).payload;
    for (const f of listeners.get(channel) ?? []) f(value);
  }),
});
// Schedules and webhooks may start sessions, so they wait until the page can hear about them.
addEventListener("load", () => void listen.then(() => call("nayaka:ready")));
