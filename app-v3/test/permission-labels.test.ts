import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Ensures desktop permission card labels stay English-only per PRD.
// Sources live under app-v3/src (renderer/main) with i18n-en.ts from the base tree.

const root = process.cwd(); // npm test runs from app-v3
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("permission labels: i18n-en.ts maps Izinkan/Tolak/Dijawab/Dibatalkan to English", (t) => {
  const path = join(root, "src", "renderer", "i18n-en.ts");
  if (!existsSync(path)) {
    t.skip("i18n-en.ts not present in this sparse overlay (lives in base tree)");
    return;
  }
  const dict = readFileSync(path, "utf8");
  assert.match(dict, /"Izinkan"\s*:\s*"Allow"/, "i18n-en.ts must map Izinkan -> Allow");
  assert.match(dict, /"Tolak"\s*:\s*"Deny"/, "i18n-en.ts must map Tolak -> Deny");
  assert.match(dict, /"Dijawab:"\s*:\s*"Answered:"/, "i18n-en.ts must map Dijawab: -> Answered:");
  assert.match(dict, /"Dibatalkan"\s*:\s*"Cancelled"/, "i18n-en.ts must map Dibatalkan -> Cancelled");
  assert.match(dict, /"\{\} meminta izin"\s*:\s*"\{0\} asks for permission"/, "i18n-en.ts must map meminta izin");
});

test("permission labels: board.ts and grid.ts use English Allow/Deny buttons", () => {
  for (const rel of ["src/renderer/views/board.ts", "src/renderer/views/grid.ts"]) {
    const code = stripComments(read(rel));
    assert.doesNotMatch(code, /"Izinkan"|"Tolak"/, `${rel} must not hardcode Indonesian permission labels`);
    assert.match(code, /button\("Deny"/, `${rel} should render English Deny button`);
    assert.match(code, /button\("Allow once"/, `${rel} should render English Allow once button`);
  }
});

test("permission labels: main process does not hardcode Indonesian permission option labels", () => {
  for (const rel of ["src/main/agent-session.ts", "src/main/remote.ts"]) {
    const code = stripComments(read(rel));
    assert.doesNotMatch(code, /["'](Izinkan|Tolak)["']/, `${rel} must not hardcode Izinkan/Tolak`);
  }
});

// r28 decision (Claude Code): option names come from the agent and are shown as-is (`data-no-i18n`), so a
// real agent's own wording is never run through the Indonesian-to-English regexes. The Indonesian labels seen
// on the desktop card came from the test agent, which now sends English names.
test("permission labels: agent option names stay untranslated and the test agent sends English", () => {
  const renderer = read("src/renderer/renderer.ts");
  const permBlock = renderer.slice(renderer.indexOf('case "permission":'), renderer.indexOf('case "auth":'));
  assert.match(permBlock, /data-no-i18n/, "agent option names must bypass the i18n regexes");
  const fake = read("test/fake-agent.ts");
  assert.doesNotMatch(fake, /name: "(Izinkan|Tolak)"/);
  assert.match(fake, /name: "Allow", kind: "allow_once"/);
  assert.match(fake, /name: "Deny", kind: "reject_once"/);
});
