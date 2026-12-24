import { test } from "node:test";
import assert from "node:assert/strict";
import { fixNames, hear, keyPage, listening } from "../src/renderer/voice";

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
