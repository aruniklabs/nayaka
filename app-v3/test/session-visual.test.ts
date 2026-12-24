import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync("src/renderer/styles.css", "utf8");
function rule(selector: string) {
  const start = css.lastIndexOf("\n" + selector + " {");
  assert.ok(start >= 0, selector);
  return css.slice(start, css.indexOf("}", start));
}

test("the picker distinguishes selection, focus and group order without an accent", () => {
  assert.match(css, /:root \{[^}]*--agent-ink: #fff;/);
  assert.match(css, /data-theme="light"\] \{[^}]*--agent-ink: #000;/);
  assert.match(rule("#agent-picker .agent-option"), /background: transparent; border: 0; box-shadow: none/);
  assert.match(rule('.agent-option[aria-checked="true"]::after'), /background: var\(--agent-ink\)/);
  assert.match(rule("#agent-picker .agent-option:focus-visible"), /outline: 2px solid/);
  assert.match(rule("#agent-picker .pick-order"), /color: var\(--agent-ink\)/);
  assert.doesNotMatch(css, /\.agent-option[^{}]*\{[^}]*--accent/);
});

test("button press respects motion preference and keeps layout stable", () => {
  assert.match(css, /prefers-reduced-motion: no-preference\) \{\s*button:enabled[^{}]*:active \{ scale: \.98;/);
  assert.match(css, /--motion-state: 1[2-6]0ms/);
  assert.match(css, /prefers-reduced-motion: reduce[^}]*transition-duration: \.01ms/);
});

test("cost statistics are unboxed and warnings stay visible", () => {
  assert.doesNotMatch(rule(".cost-stat"), /background|border|box-shadow/);
  assert.match(rule(".cost-stat.warn .cost-stat-value"), /var\(--warn\)/);
});

test("transcript text runs to the same edge as thinking boxes and the composer", () => {
  assert.doesNotMatch(css, /\.prose (p|li|blockquote)[^{}]*\{[^}]*max-width: \d+ch/);
  assert.match(css, /\.prose table \{[^}]*max-width: 100%; overflow-x: auto/);
});

test("cards and cost rows answer hover with a surface step, not a glow", () => {
  const views = readFileSync("src/renderer/views.css", "utf8");
  const start = views.lastIndexOf("@media (hover: hover)");
  const hover = views.slice(start, views.indexOf("\n}", start) + 2);
  assert.match(hover, /\.mc-card:hover \{ background:/);
  assert.match(hover, /\.mc-tile:hover \{ border-color: var\(--hairline-strong\)/);
  assert.match(hover, /\.cost-table tr:hover > td \{ background: var\(--panel\)/);
  assert.doesNotMatch(hover, /box-shadow|--accent/);
});

test("labels inside untranslated areas are written in English", () => {
  const r = readFileSync("src/renderer/renderer.ts", "utf8");
  assert.doesNotMatch(r, /Proses berpikir|"Giliran agent"|row.dataset.title \?\? "Alat"/);
  assert.match(readFileSync("src/renderer/i18n.ts", "utf8"), /\.mc-cell-title, \.mc-card-title, \.mc-tile-title/);
  // The header activity timer is rebuilt every second, so it is written in English at the source.
  assert.doesNotMatch(readFileSync("src/renderer/activity.ts", "utf8"), /dtk|Menunggu izin/);
});

test("transcript dividers start on the text edge (no leftover badge indent)", () => {
  assert.match(rule(".step"), /margin-left: 0;/);
  assert.match(rule(".checkpoint"), /margin-left: 0;/);
});

test("composer and transcript share one column whatever the scrollbar width", () => {
  assert.match(css, /\.chat \{[^}]*container-type: inline-size; --col-pad: 24px;/);
  assert.match(css, /#scroller:not\(\.term-mode\) \{ scrollbar-gutter: stable both-edges; \}/);
  assert.match(rule("#transcripts > .transcript:not(.transcript-term)"), /padding-inline: calc\(var\(--col-pad\) - \(100cqw - 100%\) \/ 2\)/);
  assert.match(rule("#composer .composer-box, #composer .queue-box"), /max-width: calc\(clamp\(720px, 70cqw, 1040px\) - 2 \* var\(--col-pad\)\)/);
  assert.match(rule("#composer"), /padding-inline: var\(--col-pad\)/);
});

test("composer focus ring is visible and neutral", () => {
  const r = rule(".composer-box:focus-within");
  assert.match(r, /box-shadow: 0 0 0 1px var\(--muted\)/);
  assert.doesNotMatch(r, /--accent/);
});

test("Single agent label stays on one line", () => {
  assert.match(rule(".mode-row .mode-switch button"), /height: 24px/);
  assert.match(css, /\.mode-row \.mode-switch button \{ padding: 0 6px; white-space: nowrap;/);
});
