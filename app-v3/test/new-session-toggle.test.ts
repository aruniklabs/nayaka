import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// r28, from OpenCode: New Session toggle keeps aria in sync, returns focus on close and closes on Escape.
// Source checks only; the runtime keyboard check is the packed probe.
const renderer = readFileSync("src/renderer/renderer.ts", "utf8");
const html = readFileSync("src/renderer/index.html", "utf8");

test("new-session toggle wiring: aria and controls", () => {
  assert.match(html, /id="new-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="new-session-box"/);
  assert.match(html, /id="new-session-box"[^>]*hidden/);
  assert.match(renderer, /function setNewOpen\(open: boolean\): void \{[\s\S]*?newBox\.hidden = !open;[\s\S]*?newToggle\.setAttribute\("aria-expanded", String\(open\)\);/);
});

test("new-session toggle: closing returns focus to the toggle, Escape closes it unless a menu is open", () => {
  assert.match(renderer, /newToggle\.addEventListener\("click", \(\) => \{\s*if \(newBox\.hidden\) newSession\(\);\s*else setNewOpen\(false\);/);
  assert.match(renderer, /if \(!open && newBox\.contains\(document\.activeElement\)\) newToggle\.focus\(\);/);
  const esc = renderer.match(/newBox\.addEventListener\("keydown", \(event\) => \{[\s\S]*?\n\}\);/)?.[0] ?? "";
  assert.match(esc, /event\.key !== "Escape" \|\| newBox\.hidden \|\| !popoverLayer\.hidden/, "an open menu takes Escape first");
  assert.match(esc, /setNewOpen\(false\)/);
});

test("new-session open path focuses an in-panel target and keeps the picked state", () => {
  assert.match(renderer, /function newSession\(\): void \{[\s\S]*?setNewOpen\(true\);[\s\S]*?const target = \(folder \? startBtn : \$<HTMLButtonElement>\("pick-folder"\)\) as HTMLButtonElement;[\s\S]*?target\.focus\(\);/);
  const body = renderer.match(/function setNewOpen[\s\S]*?\n\}/)?.[0] ?? "";
  assert.doesNotMatch(body, /folder\s*=|selectedAgent\s*=/, "toggling never resets the folder or agent");
});
