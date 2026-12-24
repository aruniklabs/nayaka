/** Suara: membacakan jawaban, obrolan suara, dan bunyi pemberitahuan. */
import { VOICE_PRESETS, type AppApi, type MaoApi, type UiEvent, type VoiceProvider } from "../shared/types";

type VoiceApi = Pick<MaoApi, "getVoice" | "setVoice" | "onEvent" | "openExternal"> &
  Pick<AppApi, "getDictation" | "startRecording" | "recordingState" | "finishRecording" | "cancelRecording" | "playSound" | "loadReading" | "playReading" | "stopReading">;
let api: VoiceApi;
let sounds = true;
let playing: { button?: HTMLButtonElement } | undefined;

const clean = (err: unknown): string => String(err).replace(/^(\w*Error: )?(Error invoking remote method '[^']+': )?(Error: )?/, "");

function status(message: string): void {
  const box = document.getElementById("voice-status")!;
  box.textContent = message;
  box.hidden = !message;
}

// ---------- Bunyi ----------

type Beep = "done" | "permission" | "error";
let lastBeep = 0;

function beep(kind: Beep): void {
  if (!sounds || Date.now() - lastBeep < 1000) return;
  lastBeep = Date.now();
  // Tanpa pengeras suara tidak ada yang perlu diberitahukan.
  void api.playSound(kind).catch(() => undefined);
}

export function soundFor(event: UiEvent): Beep | undefined {
  if (event.kind === "permission") return "permission";
  if (event.kind === "turn_end") return event.stopReason === "cancelled" ? undefined : event.stopReason === "end_turn" ? "done" : "error";
  if (event.kind === "state" && event.state === "error") return "error";
  return undefined;
}

// ---------- Nama agent ----------

/** Ejaan yang sering keluar dari pengenal suara untuk nama agent. */
const NAMES: [string, string][] = [
  ["claude", "claude|cloude?|claud|clode?|cloth|clot|crowd|ploude|plaude|klaud|klod|klot"],
  ["codex", "codex|code ?x|kodex|kodeks|kodak|codec"],
  ["opencode", "open ?code|open ?kode|open ?kod|open ?court"],
  ["antigravity", "anti[- ]?gravit(?:asi|y|i)"],
];

/**
 * "@cloud" di mana saja, atau "at/app cloud" di awal pesan, menjadi "@claude". Kata "cloud" tanpa
 * penanda panggilan dibiarkan, karena bisa memang berarti cloud.
 */
export function fixNames(text: string): string {
  // Penanda dari pengenal suara untuk bunyi tanpa ucapan bukan bagian dari pesan.
  let out = text.replace(/ *(?:<|\[)(?:noise|inaudible|silence|music)(?:>|\]) */gi, " ").trim();
  for (const [name, heard] of NAMES) {
    out = out
      .replace(new RegExp(`@ ?(?:${heard})(?![\\p{L}\\p{N}_])`, "giu"), `@${name}`)
      .replace(new RegExp(`^(\\s*(?:(?:hello|halo|hai|hi|oke|okay)[,.]? +)?)(?:at|add|app|et|ad) +(?:${heard})(?![\\p{L}\\p{N}_])`, "iu"), `$1@${name}`);
  }
  return out;
}

function insert(prompt: HTMLTextAreaElement, text: string): void {
  prompt.setRangeText(text, 0, prompt.value.length, "end");
  prompt.dispatchEvent(new Event("input"));
}

// ---------- Membacakan jawaban ----------

function silent(): void {
  playing?.button?.setAttribute("aria-pressed", "false");
  if (playing?.button) playing.button.title = "Read aloud";
  playing = undefined;
}

function stopReading(): void {
  if (playing) void api.stopReading();
  silent();
}

/** Blok kode tidak dibacakan. */
const spoken = (prose: HTMLElement): string => {
  const copy = prose.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("pre, button").forEach((n) => n.remove());
  return copy.textContent?.trim() ?? "";
};

/** Selesai saat suara habis atau dihentikan. `wanted` false = dibatalkan selagi audio disiapkan. */
async function read(text: string, button?: HTMLButtonElement, wanted: () => boolean = () => true): Promise<void> {
  await api.loadReading(text);
  if (!wanted()) return;
  // The next one stops the one before it.
  silent();
  const mine = (playing = { button });
  button?.setAttribute("aria-pressed", "true");
  if (button) button.title = "Stop reading";
  status(button ? "" : "Reading the reply…");
  try {
    await api.playReading();
  } finally {
    if (playing === mine) silent();
  }
}

/** Tombol di tiap jawaban agent. */
export function readButton(prose: HTMLElement): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon-btn read-btn";
  button.title = "Read aloud";
  button.setAttribute("aria-label", "Read aloud");
  button.setAttribute("aria-pressed", "false");
  button.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M5 3.2v9.6L12.6 8z"/></svg>';
  button.addEventListener("click", async () => {
    const stopping = playing?.button === button;
    stopReading();
    if (stopping) return;
    button.disabled = true;
    status("Preparing audio…");
    const done = read(spoken(prose), button);
    button.disabled = false;
    try {
      await done;
    } catch (err) {
      status(clean(err));
    }
  });
  return button;
}

// ---------- Mode obrolan ----------

export interface Listening {
  floor: number;
  frames: number;
  loud: number;
  quiet: number;
}

export const listening = (): Listening => ({ floor: 0, frames: 0, loud: 0, quiet: 0 });

/**
 * Satu potongan 100 ms dengan kekerasan `rms`. "send": orangnya sudah bicara lalu diam 1,5 detik.
 * "idle": satu menit tanpa suara. Tiga potongan pertama mengukur bising ruangan.
 */
export function hear(state: Listening, rms: number): "send" | "idle" | undefined {
  state.frames += 1;
  if (state.frames <= 3) {
    state.floor = Math.max(state.floor, rms);
    return;
  }
  // Batas atas: orang yang langsung bicara saat bising diukur tetap terdengar.
  const threshold = Math.min(0.05, Math.max(0.015, state.floor * 3));
  if (rms >= threshold) {
    state.loud += 1;
    state.quiet = 0;
  } else {
    state.quiet += 1;
  }
  // Bunyi sesaat (ketukan, klik) bukan ucapan.
  if (state.loud >= 3 && state.quiet >= 15) return "send";
  if (state.loud < 3 && state.frames >= 600) return "idle";
  return state.frames >= 1200 ? "send" : undefined;
}

/** Keadaan sesi yang sedang dibuka, disediakan renderer. */
export interface Chat {
  active(): string | null;
  busy(key: string): boolean;
  replies(key: string): HTMLElement[];
  /** Dictation has the microphone. */
  dictating(): boolean;
}

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

/** Merekam satu ucapan; null kalau mode dimatikan atau tidak ada suara. */
async function utterance(on: () => boolean): Promise<string | null> {
  await api.startRecording();
  const state = listening();
  let result: "send" | "idle" | undefined;
  while (on() && !result) {
    await sleep(100);
    const now = await api.recordingState();
    if (!now) break;
    result = hear(state, now.level);
  }
  if (!on() || result !== "send") {
    await api.cancelRecording();
    return null;
  }
  status("Turning speech into text…");
  return (await api.finishRecording()) ?? "";
}

/** Dengarkan, kirim, bacakan jawaban, ulangi. Izin agent tetap harus diklik sendiri. */
async function converse(chat: Chat, prompt: HTMLTextAreaElement, on: () => boolean): Promise<string> {
  const key = chat.active();
  if (!key) throw new Error("Open a session first.");
  if (chat.dictating()) throw new Error("Finish dictating first.");
  if (prompt.value.trim()) throw new Error("Send or clear the typed message first.");
  const here = () => on() && chat.active() === key;
  while (here()) {
    while (here() && chat.busy(key)) await sleep(300);
    if (!here()) break;
    status("Listening… pause to send.");
    const heard = await utterance(here);
    if (heard === null) return here() ? "Voice chat stopped after a minute of silence." : "";
    const text = fixNames(heard);
    if (!here()) break;
    if (!text) continue;
    const before = new Set(chat.replies(key));
    insert(prompt, text);
    (prompt.form as HTMLFormElement).requestSubmit();
    status("Waiting for the reply… If the agent asks for permission, answer on screen.");
    let waited = 0;
    const answered = () => chat.replies(key).some((n) => !before.has(n));
    // Tunggu agent mulai (atau menjawab), lalu tunggu selesai. 30 detik tanpa keduanya = pesan tidak terkirim.
    while (here() && !chat.busy(key) && !answered()) {
      await sleep(300);
      if ((waited += 300) > 30_000) throw new Error("No reply arrived. Check the message in the session.");
    }
    while (here() && chat.busy(key)) await sleep(300);
    const reply = chat.replies(key).filter((n) => !before.has(n)).at(-1);
    if (here() && reply && spoken(reply)) await read(spoken(reply), undefined, here);
  }
  return "";
}

function talkButton(chat: Chat, prompt: HTMLTextAreaElement): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.id = "talk-btn";
  button.className = "icon-btn";
  button.innerHTML = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M2.5 6.5v3M5.2 4v8M8 2.5v11M10.8 4.5v7M13.5 6.5v3"/></svg>';
  const show = (active: boolean) => {
    button.classList.toggle("recording", active);
    button.setAttribute("aria-pressed", String(active));
    button.title = active ? "End voice chat" : "Voice chat: speak, pause to send, and hear the reply";
    button.setAttribute("aria-label", button.title);
  };
  show(false);
  let run = 0;
  let active = false;
  button.addEventListener("click", async () => {
    const mine = ++run;
    active = !active;
    show(active);
    stopReading();
    status("");
    if (!active) return;
    const on = () => active && run === mine;
    let message = "";
    try {
      if (!(await api.getVoice()).hasKey) throw new Error("Voice chat reads the replies with the cloud voice service. Add its API key in Settings › Voice first.");
      if (!(await api.getDictation()).ready) throw new Error("Download a speech model in Settings › Voice first.");
      message = await converse(chat, prompt, on);
    } catch (err) {
      message = clean(err);
    }
    if (run !== mine) return;
    active = false;
    show(false);
    status(message);
  });
  return button;
}

// ---------- Pengaturan ----------

function fill(provider: VoiceProvider, v: (typeof VOICE_PRESETS)[VoiceProvider]): void {
  const field = (id: string) => document.getElementById(id) as HTMLInputElement;
  field("voice-provider").value = provider;
  field("voice-url").value = v.url;
  field("voice-stt").value = v.sttModel;
  field("voice-tts").value = v.ttsModel;
  field("voice-name").value = v.voice;
  document.getElementById("voice-url-field")!.hidden = provider !== "openai";
  document.getElementById("voice-hint")!.textContent = provider === "gemini"
    ? "Create a key at aistudio.google.com/apikey. It is sent only to Google."
    : "The key is sent only to the service address. Changing the provider or server removes the saved key.";
  showGetKey();
}

/** Halaman resmi pembuatan key; layanan lain tidak punya alamat yang bisa ditebak. */
export function keyPage(provider: string, url: string): string {
  if (provider === "gemini") return "https://aistudio.google.com/apikey";
  return url.startsWith("https://api.openai.com/") ? "https://platform.openai.com/api-keys"
    : url.startsWith("https://api.groq.com/") ? "https://console.groq.com/keys" : "";
}

function showGetKey(): void {
  const field = (id: string) => document.getElementById(id) as HTMLInputElement;
  document.getElementById("voice-get-key")!.hidden = !keyPage(field("voice-provider").value, field("voice-url").value);
}

async function loadSettings(): Promise<void> {
  const v = await api.getVoice();
  sounds = v.sounds;
  const field = (id: string) => document.getElementById(id) as HTMLInputElement;
  fill(v.provider, v);
  field("voice-sounds").checked = v.sounds;
  field("voice-key").value = "";
  field("voice-key").placeholder = v.hasKey ? "Saved. Type to replace." : "Paste your API key";
}

export interface VoiceSetup {
  /** The line above the message box that tells what happens. */
  line: HTMLElement;
  /** Settings > Voice is on screen. */
  load(): void;
}

/** `saved`: the voice service or its key changed. */
export function initVoice(mao: VoiceApi, chat: Chat, saved: () => void): VoiceSetup {
  api = mao;
  const prompt = document.getElementById("prompt") as HTMLTextAreaElement;
  document.getElementById("send")!.before(talkButton(chat, prompt));
  const line = document.createElement("div");
  line.id = "voice-status";
  line.className = "voice-status";
  line.setAttribute("role", "status");
  line.hidden = true;
  prompt.before(line);
  mao.onEvent((p) => {
    const kind = soundFor(p.event);
    if (kind) beep(kind);
  });
  const field = (id: string) => document.getElementById(id) as HTMLInputElement;
  const save = async (input: Parameters<VoiceApi["setVoice"]>[0]) => {
    const result = document.getElementById("voice-result")!;
    try {
      await api.setVoice(input);
      await loadSettings();
      result.textContent = "Saved.";
      saved();
    } catch (err) {
      result.textContent = clean(err);
    }
  };
  field("voice-sounds").addEventListener("change", () => {
    sounds = field("voice-sounds").checked;
    void save({ sounds }).then(() => beep("done"));
  });
  document.getElementById("voice-save")!.addEventListener("click", () =>
    void save({
      provider: field("voice-provider").value as VoiceProvider, url: field("voice-url").value, key: field("voice-key").value,
      sttModel: field("voice-stt").value, ttsModel: field("voice-tts").value, voice: field("voice-name").value,
    }));
  field("voice-provider").addEventListener("change", () => {
    const provider = field("voice-provider").value as VoiceProvider;
    fill(provider, VOICE_PRESETS[provider]);
  });
  field("voice-url").addEventListener("input", showGetKey);
  document.getElementById("voice-get-key")!.addEventListener("click", () =>
    void api.openExternal(keyPage(field("voice-provider").value, field("voice-url").value)));
  document.getElementById("voice-remove-key")!.addEventListener("click", () => void save({ removeKey: true }));
  void loadSettings();
  return { line, load: () => void loadSettings() };
}
