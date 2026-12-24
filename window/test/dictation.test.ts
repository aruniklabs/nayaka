import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { SpeechModel } from "../src/shared/types";
import { endsOnRelease, spaced } from "../src/renderer/dictation";
import { grade, languageName, recommended } from "../src/renderer/voice-page";

const models = JSON.parse(readFileSync("../app-tauri/crates/nayaka-services/src/speech-models.json", "utf8")) as SpeechModel[];

test("letting go of the shortcut ends a recording only when it was held", () => {
  assert.equal(endsOnRelease("hold", 50), true);
  assert.equal(endsOnRelease("toggle", 5000), false);
  assert.equal(endsOnRelease("auto", 100), false);
  assert.equal(endsOnRelease("auto", 900), true);
});

test("the words do not stick to those before them", () => {
  assert.equal(spaced("", "halo"), "halo");
  assert.equal(spaced("oke", "halo"), " halo");
  assert.equal(spaced("oke\n", "halo"), "halo");
});

test("fewer errors give a better grade", () => {
  assert.deepEqual([0, 4.2, 4.3, 10, 60].map(grade), [0, 0, 1, 2, 4]);
});

test("the recommended model knows the language", () => {
  const first = (l: string) => models.find((m) => m.id === recommended(models, l))!;
  for (const l of ["", "en", "id", "ja", "de", "zh"]) {
    const m = first(l);
    const best = Math.min(...models.map((x) => x.languages[l || "en"]).filter((e): e is number => typeof e === "number").map(grade));
    assert.ok(m, l);
    assert.ok(grade(m.languages[l || "en"]!) <= Math.max(best, 1), `${l}: ${m.name}`);
  }
  assert.equal(recommended(models, "id"), "qwen3");
  assert.equal(recommended(models, "xx"), undefined);
});

test("every model names its source, its license and a checksum", () => {
  assert.equal(models.length, 8);
  for (const m of models as (SpeechModel & { repo: string; revision: string; sha256: string; file: string })[]) {
    assert.match(m.repo, /^[\w.-]+\/[\w.-]+$/);
    assert.match(m.revision, /^[0-9a-f]{40}$/, "a fixed version, so that the file cannot change");
    assert.match(m.sha256, /^[0-9a-f]{64}$/);
    assert.ok(m.license && m.about && m.size > 1e6, m.id);
    for (const l of Object.keys(m.languages)) assert.notEqual(languageName(l), l, `${l} has a name`);
  }
});
