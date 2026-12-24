/** Suara: dikte ke kotak pesan, membacakan jawaban, dan bunyi pemberitahuan. */
import { VOICE_PRESETS, type MaoApi, type UiEvent, type VoiceProvider } from "../shared/types";

type VoiceApi = Pick<MaoApi, "getVoice" | "setVoice" | "transcribe" | "speak" | "onEvent" | "openExternal">;
let api: VoiceApi;
let sounds = true;
let audio: AudioContext | undefined;
let playing: { source: AudioBufferSourceNode; button?: HTMLButtonElement; done: () => void } | undefined;

const context = (): AudioContext => (audio ??= new AudioContext());
const clean = (err: unknown): string => String(err).replace(/^Error: (Error invoking remote method '[^']+': )?(Error: )?/, "");

function status(message: string): void {
  const box = document.getElementById("voice-status")!;
  box.textContent = message;
  box.hidden = !message;
}

// ---------- Bunyi ----------

const TONES = { done: [660, 880], permission: [880, 880], error: [330, 220] };
let lastBeep = 0;

function beep(kind: keyof typeof TONES): void {
  if (!sounds || Date.now() - lastBeep < 1000) return;
  lastBeep = Date.now();
  const ctx = context();
  void ctx.resume();
  TONES[kind].forEach((frequency, i) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const at = ctx.currentTime + i * 0.16;
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.12, at + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.14);
    osc.connect(gain).connect(ctx.destination);
    osc.start(at);
    osc.stop(at + 0.15);
  });
}

export function soundFor(event: UiEvent): keyof typeof TONES | undefined {
  if (event.kind === "permission") return "permission";
  if (event.kind === "turn_end") return event.stopReason === "cancelled" ? undefined : event.stopReason === "end_turn" ? "done" : "error";
  if (event.kind === "state" && event.state === "error") return "error";
  return undefined;
}

// ---------- Dikte ----------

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

/** WAV PCM 16-bit mono: format yang diterima semua penyedia suara ke teks. */
export function wav(samples: Float32Array, rate: number): Uint8Array {
  const out = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const ascii = (at: number, s: string) => [...s].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  out.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, "WAVEfmt ");
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, rate, true);
  out.setUint32(28, rate * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  ascii(36, "data");
  out.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => out.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 32767, true));
  return new Uint8Array(out.buffer);
}

async function toWav(blob: Blob): Promise<Uint8Array> {
  const decoded = await context().decodeAudioData(await blob.arrayBuffer());
  const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000), 16000);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  return wav((await offline.startRendering()).getChannelData(0), 16000);
}

function insert(prompt: HTMLTextAreaElement, text: string): void {
  const start = prompt.selectionStart;
  const space = start > 0 && !/\s/.test(prompt.value[start - 1]) ? " " : "";
  prompt.setRangeText(space + text, start, prompt.selectionEnd, "end");
  prompt.dispatchEvent(new Event("input"));
  prompt.focus();
}

function micButton(prompt: HTMLTextAreaElement): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.id = "mic-btn";
  button.className = "icon-btn";
  button.innerHTML = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><rect x="5.8" y="1.8" width="4.4" height="7.8" rx="2.2"/><path d="M3.2 7.5a4.8 4.8 0 0 0 9.6 0M8 12.3v2"/></svg>';
  const label = (s: string) => {
    button.title = s;
    button.setAttribute("aria-label", s);
  };
  label("Dictate a message (sends audio to the voice service)");
  let recorder: MediaRecorder | undefined;
  button.addEventListener("click", async () => {
    if (recorder) return recorder.stop();
    status("");
    button.disabled = true;
    try {
      // Tanpa kunci, rekaman pasti ditolak: beri tahu sebelum mikrofon dinyalakan.
      if (!(await api.getVoice()).hasKey) throw new Error("Add the voice service API key in Settings › Voice first.");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks: Blob[] = [];
      const rec = new MediaRecorder(stream);
      const limit = window.setTimeout(() => rec.state === "recording" && rec.stop(), 120_000);
      rec.ondataavailable = (e) => chunks.push(e.data);
      rec.onstop = async () => {
        window.clearTimeout(limit);
        stream.getTracks().forEach((t) => t.stop());
        recorder = undefined;
        button.classList.remove("recording");
        button.disabled = true;
        label("Dictate a message (sends audio to the voice service)");
        status("Turning speech into text…");
        try {
          const text = fixNames(await api.transcribe(await toWav(new Blob(chunks, { type: rec.mimeType }))));
          if (text) insert(prompt, text);
          status(text ? "" : "No speech was heard.");
        } catch (err) {
          status(clean(err));
        }
        button.disabled = false;
      };
      rec.start();
      recorder = rec;
      button.classList.add("recording");
      label("Stop recording");
      status("Recording… click the microphone to stop.");
    } catch (err) {
      status(clean(err));
    }
    button.disabled = false;
  });
  return button;
}

// ---------- Membacakan jawaban ----------

function stopReading(): void {
  const now = playing;
  playing = undefined;
  if (!now) return;
  now.button?.setAttribute("aria-pressed", "false");
  if (now.button) now.button.title = "Read aloud";
  now.source.stop();
  now.done();
}

/** Blok kode tidak dibacakan. */
const spoken = (prose: HTMLElement): string => {
  const copy = prose.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("pre, button").forEach((n) => n.remove());
  return copy.textContent?.trim() ?? "";
};

/** Selesai saat suara habis atau dihentikan. `wanted` false = dibatalkan selagi audio disiapkan. */
async function read(text: string, button?: HTMLButtonElement, wanted: () => boolean = () => true): Promise<void> {
  const bytes = await api.speak(text);
  const ctx = context();
  await ctx.resume();
  const buffer = await ctx.decodeAudioData(new Uint8Array(bytes).buffer);
  if (!wanted()) return;
  stopReading();
  await new Promise<void>((done) => {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.onended = () => playing?.source === source && stopReading();
    playing = { source, button, done };
    button?.setAttribute("aria-pressed", "true");
    if (button) button.title = "Stop reading";
    source.start();
    status(button ? "" : "Reading the reply…");
  });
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
}

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

/** Merekam satu ucapan; null kalau mode dimatikan atau tidak ada suara. */
async function utterance(on: () => boolean): Promise<Uint8Array | null> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const ctx = context();
  await ctx.resume();
  const input = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  input.connect(analyser);
  const rec = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => chunks.push(e.data);
  const stopped = new Promise((r) => (rec.onstop = r));
  rec.start();
  const samples = new Float32Array(analyser.fftSize);
  const state = listening();
  let result: "send" | "idle" | undefined;
  while (on() && !result) {
    await sleep(100);
    analyser.getFloatTimeDomainData(samples);
    result = hear(state, Math.sqrt(samples.reduce((n, x) => n + x * x, 0) / samples.length));
  }
  rec.stop();
  await stopped;
  input.disconnect();
  stream.getTracks().forEach((t) => t.stop());
  return on() && result === "send" ? toWav(new Blob(chunks, { type: rec.mimeType })) : null;
}

/** Dengarkan, kirim, bacakan jawaban, ulangi. Izin agent tetap harus diklik sendiri. */
async function converse(chat: Chat, prompt: HTMLTextAreaElement, on: () => boolean): Promise<string> {
  const key = chat.active();
  if (!key) throw new Error("Open a session first.");
  if (prompt.value.trim()) throw new Error("Send or clear the typed message first.");
  const here = () => on() && chat.active() === key;
  while (here()) {
    while (here() && chat.busy(key)) await sleep(300);
    if (!here()) break;
    status("Listening… pause to send.");
    const audio = await utterance(here);
    if (!audio) return here() ? "Voice chat stopped after a minute of silence." : "";
    status("Turning speech into text…");
    const text = fixNames(await api.transcribe(audio));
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
      if (!(await api.getVoice()).hasKey) throw new Error("Add the voice service API key in Settings › Voice first.");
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

export function initVoice(mao: VoiceApi, chat: Chat): void {
  api = mao;
  const prompt = document.getElementById("prompt") as HTMLTextAreaElement;
  document.getElementById("send")!.before(micButton(prompt), talkButton(chat, prompt));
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
  document.getElementById("open-settings")!.addEventListener("click", () => void loadSettings());
  void loadSettings();
}
