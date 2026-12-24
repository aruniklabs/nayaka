import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// r25 UI fixes; geometry is measured in Electron by newsession-probe, this guards the CSS contract.
const css = readFileSync("src/renderer/styles.css", "utf8");
const block = css.slice(css.indexOf("/* r25 Agent row"));

test("Agent row: switch frame and + share one 28px height, buttons stay 24px and on one line", () => {
  assert.ok(block.length > 200, "r25 block present");
  assert.match(block, /\.mode-row \.mode-switch \{ box-sizing: border-box; height: 28px; padding: 1px;/);
  assert.match(block, /\.mode-row \.agent-add \{ box-sizing: border-box; flex: 0 0 28px; width: 28px; height: 28px; \}/);
  assert.match(css, /#new-session-box \.mode-row \.mode-switch button \{ height: 24px; min-height: 24px;[^}]*white-space: nowrap/);
  assert.match(block, /\.mode-switch button:focus-visible, #new-session-box \.agent-add:focus-visible \{ outline: 2px solid/);
  const sizes = [...block.matchAll(/font-size:\s*(\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(sizes.every((n) => n >= 12), `font sizes ${sizes}`);
});

test("custom-agent remove stays a 16px corner dot that shows on keyboard focus, never covering the icon centre", () => {
  assert.match(css, /\.agent-row \.agent-remove \{ position: absolute; top: 0; right: 0; width: 16px; height: 16px;/);
  assert.doesNotMatch(block, /\.agent-remove::before/);
  assert.doesNotMatch(block, /\.agent-remove \{[^}]*width: 2\dpx/);
  assert.match(block, /\.agent-row \.agent-remove:focus-visible \{ opacity: 1;/);
});

test("Running tool row is terracotta (accent-text), not green; failed keeps its own color", () => {
  const rules = [...css.matchAll(/\.tool\[data-status="in_progress"\] > svg, \.tool\[data-status="in_progress"\] \.status \{ color: ([^;]+);/g)].map((m) => m[1]);
  assert.ok(rules.length >= 1);
  assert.equal(rules.at(-1), "var(--accent-text)", "last rule wins the cascade");
  assert.ok(!rules.includes("var(--ok)"), "no green Running left");
  assert.match(css, /\.tool\[data-status="failed"\] > svg, \.tool\[data-status="failed"\] \.status \{ color: var\(--fail\); \}/);
});

test("r26 short window: Start is not sticky, the box does not shrink or scroll, the sidebar scrolls instead", () => {
  assert.doesNotMatch(css, /#start \{[^}]*position: sticky/, "a sticky Start covered the checkboxes");
  const r26 = css.slice(css.indexOf("/* r26 short window"));
  assert.match(css, /#new-session-box\.new-session \{[^}]*flex-shrink: 0; overflow: visible; \}/);
  assert.match(r26, /@media \(min-width: 601px\) \{ #sidebar \{ overflow-y: auto; overflow-x: hidden;/);
  assert.match(r26, /body\.sidebar-peek #sidebar \{ overflow-y: auto; overflow-x: hidden;/);
});

test("closed New session panel really disappears: [hidden] wins over the D18 grid", () => {
  const grid = css.indexOf("#new-session-box.new-session { display: grid;");
  const hidden = css.lastIndexOf("#new-session-box[hidden] { display: none; }");
  assert.ok(grid > 0 && hidden > grid, "the [hidden] rule comes after the grid rule (same specificity, later wins)");
});

test("Close session asks first while the agent is working or waiting for permission", () => {
  const src = readFileSync("src/renderer/renderer.ts", "utf8");
  const handler = src.slice(src.indexOf('closeBtn.addEventListener("click"'), src.indexOf("mao.closeSession(s.key)", src.indexOf('closeBtn.addEventListener("click"')));
  assert.match(handler, /s\.state === "busy" \? \[tr\("Agent sedang bekerja dan akan dihentikan\."\)\]/);
  assert.match(handler, /warnings\.length && !\(await confirmDialog\(/);
});
