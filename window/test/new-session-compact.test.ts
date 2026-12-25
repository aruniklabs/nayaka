import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Compact New session block: this guards the limits it must keep.
const css = readFileSync("src/renderer/styles.css", "utf8");
const block = css.slice(css.indexOf("/* Compact New session"), css.indexOf("/* Dictation: a line above the message"));

test("compact New session keeps text at 12px or more, including .wt-title", () => {
  assert.ok(block.length > 200, "block present");
  const sizes = [...block.matchAll(/font-size:\s*(\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(sizes.length > 0);
  assert.ok(sizes.every((n) => n >= 12), `font sizes ${sizes}`);
  assert.match(block, /#new-session-box \.wt-title \{ font-size: 12px/);
  assert.doesNotMatch(block, /\.wt-sub \{[^}]*font-size/, ".wt-sub stays hidden at its base size");
});

test("compact New session keeps targets: icons 32px, Start 36px, controls 24px+", () => {
  assert.match(block, /#new-session-box \.agent-option \{ width: 32px; height: 32px; min-width: 32px; min-height: 32px;/);
  assert.match(css, /#new-session-box #start \{ width: 100%; height: 36px; min-height: 36px;/);
  for (const m of block.matchAll(/(?:^|\s)(?:height|min-height):\s*(\d+)px/g)) assert.ok(Number(m[1]) >= 24, m[0]);
  assert.match(block, /\.mode-switch button \{[^}]*white-space: nowrap/, "Single agent on one line");
});
