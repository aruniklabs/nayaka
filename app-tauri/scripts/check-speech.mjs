// node scripts/check-speech.mjs <program> [model file] [sound file]
// Lets the program turn a known recording into text. Without the files it downloads the smallest model and the recording.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [program, modelFile, soundFile] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), "nayaka-speech-"));

async function get(url, name) {
  let res;
  for (let i = 0; i < 4; i++) {
    if (i) await new Promise((next) => setTimeout(next, i * 10_000));
    res = await fetch(url).catch((e) => ({ ok: false, status: e.message }));
    if (res.ok) break;
  }
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const file = join(dir, name);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return file;
}

const models = JSON.parse(readFileSync(new URL("../crates/nayaka-services/src/speech-models.json", import.meta.url), "utf8"));
const m = models.find((x) => x.id === "whisper-tiny");
const model = modelFile ?? (await get(`https://huggingface.co/${m.repo}/resolve/${m.revision}/${m.file}`, m.file));
if (createHash("sha256").update(readFileSync(model)).digest("hex") !== m.sha256) throw new Error("The model is not the one in speech-models.json.");
const wav = readFileSync(soundFile ?? (await get("https://raw.githubusercontent.com/ggml-org/whisper.cpp/v1.7.6/samples/jfk.wav", "jfk.wav")));
const at = wav.indexOf("data") + 8;
const sound = wav.subarray(at, at + wav.readUInt32LE(at - 4));

const start = Date.now();
const input = Buffer.concat([Buffer.from(`${JSON.stringify({ language: "en", bytes: sound.length })}\n`), sound]);
const run = spawnSync(program, ["--speech-worker", model], { input, encoding: "utf8", timeout: 300_000 });
console.log(run.stdout.trim(), `(${((Date.now() - start) / 1000).toFixed(1)} s for ${(sound.length / 32000).toFixed(1)} s of sound)`);
if (!/ask not what your country can do for you/i.test(run.stdout)) {
  console.error(run.error ?? "", run.stderr.slice(-2000));
  process.exit(1);
}
