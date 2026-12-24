import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { VOICE_PRESETS, type VoiceSettings, type VoiceView } from "../shared/types";

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta";

export const VOICE_DEFAULTS: VoiceSettings = { provider: "gemini", ...VOICE_PRESETS.gemini, sounds: true };

export interface VoiceSecrets {
  available(): boolean;
  encrypt(plain: string): string;
  decrypt(cipher: string): string;
}

/** Kunci dan rekaman hanya boleh lewat http di komputer sendiri; alamat lain harus https. */
function cleanUrl(raw: unknown): string {
  const url = new URL(String(raw).trim());
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("Use an https address, or http on this computer.");
  if (url.username || url.password || url.search || url.hash) throw new Error("The address cannot contain a password or query.");
  return url.href.replace(/\/+$/, "");
}

export class VoiceStore {
  private data: VoiceSettings & { key?: string } = { ...VOICE_DEFAULTS };

  constructor(private readonly file: string, private readonly secrets: VoiceSecrets, private readonly geminiUrl = GEMINI_URL) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      // Berkas lama tanpa pilihan layanan: alamat dan modelnya khusus router lokal, jadi hanya kunci dan bunyi yang dibawa.
      this.data = saved.provider ? { ...VOICE_DEFAULTS, ...saved } : { ...VOICE_DEFAULTS, sounds: saved.sounds !== false, ...(saved.key ? { key: saved.key } : {}) };
    } catch {
      // belum ada
    }
  }

  view(): VoiceView {
    const { key, ...settings } = this.data;
    return { ...settings, hasKey: Boolean(key) };
  }

  /** `key` kosong berarti kunci lama tetap; "" hanya menghapus kalau `removeKey`. */
  set(input: unknown): VoiceView {
    const v = (input ?? {}) as Partial<VoiceSettings> & { key?: unknown; removeKey?: unknown };
    let next = { ...this.data };
    if (v.provider === "gemini" || v.provider === "openai") {
      if (v.provider !== next.provider) next = { ...next, ...VOICE_PRESETS[v.provider], provider: v.provider };
    }
    if (next.provider === "openai" && v.url !== undefined) next.url = cleanUrl(v.url);
    for (const name of ["sttModel", "ttsModel", "voice"] as const) {
      const value = v[name];
      if (typeof value !== "string") continue;
      // Sebagian layanan menentukan suaranya lewat nama model, jadi suara boleh kosong.
      if (value.trim() || name === "voice") next[name] = value.trim().slice(0, 200);
    }
    if (typeof v.sounds === "boolean") next.sounds = v.sounds;
    // Kunci milik satu layanan: pindah layanan atau server tanpa kunci baru berarti kunci lama dibuang.
    const server = (d: VoiceSettings) => (d.provider === "openai" ? new URL(d.url).origin : d.provider);
    if (server(next) !== server(this.data) || v.removeKey === true) delete next.key;
    if (v.removeKey !== true && typeof v.key === "string" && v.key.trim()) {
      if (!this.secrets.available()) throw new Error("This computer cannot encrypt the key, so it was not saved.");
      next.key = this.secrets.encrypt(v.key.trim());
    }
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    this.data = next;
    return this.view();
  }

  private async post(url: string, headers: Record<string, string>, body: FormData | string): Promise<Response> {
    if (typeof body === "string") headers["content-type"] = "application/json";
    const res = await fetch(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (res.ok) return res;
    const detail = await res.text().catch(() => "");
    let message = detail;
    try {
      message = JSON.parse(detail).error?.message ?? detail;
    } catch {
      // bukan JSON
    }
    // Gemini menjawab 400 untuk kunci yang salah.
    if (res.status === 401 || /api.?key.*(not valid|invalid)/i.test(message)) throw new Error("The voice service rejected the API key. Check it in Settings › Voice.");
    throw new Error(`Voice service error ${res.status}: ${String(message).slice(0, 200)}`);
  }

  private key(): string {
    return this.data.key ? this.secrets.decrypt(this.data.key) : "";
  }

  private openai(path: string, body: FormData | string): Promise<Response> {
    const key = this.key();
    return this.post(this.data.url + path, key ? { authorization: `Bearer ${key}` } : {}, body);
  }

  /** Isi bertipe `type` dari jawaban model di Gemini Interactions API. */
  private async gemini(type: "text" | "audio", request: object): Promise<string[]> {
    const res = await this.post(`${this.geminiUrl}/interactions`, { "x-goog-api-key": this.key() }, JSON.stringify(request));
    const out = (await res.json()) as { steps?: { type?: string; content?: { type?: string; text?: string; data?: string }[] }[] };
    return (out.steps ?? [])
      .filter((s) => s.type === "model_output")
      .flatMap((s) => s.content ?? [])
      .flatMap((c) => (c.type === type ? [(type === "text" ? c.text : c.data) ?? ""] : []));
  }

  async transcribe(wav: Uint8Array): Promise<string> {
    if (!(wav instanceof Uint8Array) || !wav.length || wav.length > 8 * 1024 * 1024) throw new Error("The recording is empty or too long.");
    if (this.data.provider === "gemini") {
      const parts = await this.gemini("text", {
        model: this.data.sttModel,
        store: false,
        input: [
          { type: "text", text: "Write down exactly what is said, in the language spoken (often Indonesian or English). The speaker may call a coding agent named Claude, Codex, OpenCode or Antigravity, said as \"at\" plus the name; write that as @ plus the name. Reply with the transcript only, or nothing if there is no speech." },
          { type: "audio", data: Buffer.from(wav).toString("base64"), mime_type: "audio/wav" },
        ],
      });
      return parts.join("").trim();
    }
    const form = new FormData();
    form.append("model", this.data.sttModel);
    form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "speech.wav");
    const out = (await (await this.openai("/audio/transcriptions", form)).json()) as { text?: unknown };
    if (typeof out.text !== "string") throw new Error("The voice service returned no text.");
    return out.text.trim();
  }

  async speak(text: string): Promise<Uint8Array> {
    const input = String(text).trim().slice(0, 4000);
    if (!input) throw new Error("There is nothing to read.");
    let audio: unknown;
    if (this.data.provider === "gemini") {
      audio = (await this.gemini("audio", {
        model: this.data.ttsModel,
        store: false,
        input: [{ type: "user_input", content: [{ type: "text", text: input }] }],
        response_format: { type: "audio" },
        generation_config: { speech_config: [{ voice: this.data.voice || "Kore" }] },
      })).at(-1);
    } else {
      const res = await this.openai("/audio/speech", JSON.stringify({ model: this.data.ttsModel, input, ...(this.data.voice ? { voice: this.data.voice } : {}) }));
      if (!res.headers.get("content-type")?.includes("json")) return new Uint8Array(await res.arrayBuffer());
      audio = ((await res.json()) as { audio?: unknown }).audio;
    }
    if (typeof audio !== "string" || !audio) throw new Error("The voice service returned no audio.");
    return new Uint8Array(Buffer.from(audio, "base64"));
  }
}
