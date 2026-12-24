import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VoiceStore } from "../src/main/voice";
import { fixNames, hear, keyPage, listening } from "../src/renderer/voice";

const secrets = { available: () => true, encrypt: (s: string) => Buffer.from(s).toString("base64"), decrypt: (s: string) => Buffer.from(s, "base64").toString() };
const file = () => join(mkdtempSync(join(tmpdir(), "voice-")), "voice.json");

test("the key is stored encrypted, never returned, and stays with its service", () => {
  const f = file();
  const store = new VoiceStore(f, secrets);
  const view = store.set({ key: " rahasia-123 " });
  assert.equal(view.provider, "gemini");
  assert.equal(view.hasKey, true);
  assert.doesNotMatch(JSON.stringify(view) + readFileSync(f, "utf8"), /rahasia/);
  assert.equal(store.set({ key: "", url: "https://lain.example" }).hasKey, true);
  assert.equal(store.set({ provider: "openai" }).hasKey, false);
  for (const url of ["http://example.com/v1", "file:///etc", "https://u:p@example.com", "nope"]) assert.throws(() => store.set({ url }), url);
  assert.equal(store.set({ key: "k" }).hasKey, true);
  assert.equal(store.set({ url: "https://api.openai.com/v2/" }).hasKey, true);
  assert.equal(store.set({ url: "https://example.com/v1/" }).hasKey, false);
  assert.equal(new VoiceStore(f, secrets).set({ removeKey: true }).hasKey, false);
  assert.throws(() => new VoiceStore(file(), { ...secrets, available: () => false }).set({ key: "x" }), /not saved/);
});

test("an older router-only setting keeps the key and moves to Gemini", () => {
  const f = file();
  writeFileSync(f, JSON.stringify({ url: "http://localhost:20128/v1", sttModel: "gemini/x", ttsModel: "edge-tts/y", sounds: false, key: "abc" }));
  assert.deepEqual(new VoiceStore(f, secrets).view(), { provider: "gemini", url: "", sttModel: "gemini-3.5-flash-lite", ttsModel: "gemini-3.8-flash-lite-tts", voice: "Kore", sounds: false, hasKey: true });
});

test("speech goes to the chosen service and errors are readable", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push(req.url!);
      const json = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      const step = (content: object) => json(200, { steps: [{ type: "thought" }, { type: "model_output", content: [content] }] });
      if (req.url === "/g/interactions") {
        if (req.headers["x-goog-api-key"] !== "k") return json(400, { error: { message: "API key not valid. Please pass a valid API key." } });
        return JSON.parse(body).response_format ? step({ type: "audio", data: Buffer.from("WAV").toString("base64") }) : step({ type: "text", text: " halo " });
      }
      if (req.headers.authorization !== "Bearer k") return json(401, {});
      if (req.url === "/v1/audio/speech") return res.writeHead(200, { "content-type": "audio/mpeg" }).end("MP3");
      assert.match(body, /speech\.wav/);
      json(200, { text: " halo " });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const store = new VoiceStore(file(), secrets, `${base}/g`);
    store.set({ key: "salah" });
    await assert.rejects(store.speak("x"), /Settings › Voice/);
    for (const [input, audio] of [[{ key: "k" }, "WAV"], [{ provider: "openai", url: `${base}/v1`, key: "k" }, "MP3"]] as const) {
      store.set(input);
      assert.equal(await store.transcribe(new Uint8Array([1, 2])), "halo");
      assert.equal(Buffer.from(await store.speak("halo")).toString(), audio);
    }
    await assert.rejects(store.transcribe(new Uint8Array()), /empty/);
    assert.equal(seen.length, 5);
  } finally {
    server.close();
  }
});

test("voice chat sends after a pause, ignores clicks and gives up on silence", () => {
  const run = (levels: number[]) => {
    const state = listening();
    for (let i = 0; i < levels.length; i++) {
      const out = hear(state, levels[i]);
      if (out) return [out, i + 1];
    }
    return [undefined, levels.length];
  };
  const quiet = (n: number) => Array<number>(n).fill(0.002);
  const talk = (n: number) => Array<number>(n).fill(0.2);
  assert.deepEqual(run([...quiet(5), ...talk(10), ...quiet(10), ...talk(5), ...quiet(20)]), ["send", 45]);
  assert.deepEqual(run([...talk(10), ...quiet(20)]), ["send", 25]);
  assert.deepEqual(run([...quiet(5), ...talk(1), ...quiet(700)]), ["idle", 600]);
});

test("Get API key only offers the provider's own page", () => {
  assert.equal(keyPage("gemini", ""), "https://aistudio.google.com/apikey");
  assert.equal(keyPage("openai", "https://api.openai.com/v1"), "https://platform.openai.com/api-keys");
  assert.equal(keyPage("openai", "https://api.groq.com/openai/v1"), "https://console.groq.com/keys");
  for (const url of ["http://localhost:20128/v1", "https://api.openai.com.evil.example/v1"]) assert.equal(keyPage("openai", url), "");
});

test("misheard agent names in dictation become mentions", () => {
  for (const [heard, fixed] of [
    ["@ploude Ini tes", "@claude Ini tes"],
    ["App Cloud, Ini tes kedua", "@claude, Ini tes kedua"],
    ["Okay, @cloud", "Okay, @claude"],
    ["at kodeks cek lagi", "@codex cek lagi"],
    ["add cloud ini tes", "@claude ini tes"],
    ["Add crowd eh", "@claude eh"],
    ["<noise>", ""],
    ["cek lagi [inaudible] ya", "cek lagi ya"],
    ["At anti-gravity. Tolong cek", "@antigravity. Tolong cek"],
    ["at kodak cek", "@codex cek"],
    ["at open court cek", "@opencode cek"],
    ["Add Claude. Ini tes kedua.", "@claude. Ini tes kedua."],
    ["tolong @Open Code cek", "tolong @opencode cek"],
  ]) assert.equal(fixNames(heard), fixed);
  for (const same of ["cloud storage penuh", "lihat app cloud kami", "@cloudflare deploy", "at cloudy day", "a class tolong cek", "kamera Kodak lama"]) assert.equal(fixNames(same), same);
});
