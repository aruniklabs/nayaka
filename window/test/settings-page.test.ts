import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync("src/renderer/index.html", "utf8");
const all = (pattern: RegExp, text = html) => [...text.matchAll(pattern)].map((m) => m[1]);
const settings = html.slice(html.indexOf('id="settings-page"'));

test("every entry of the settings menu has its page, and every page an entry", () => {
  const menu = all(/<button[^>]*\sdata-pane="(\w+)"/g);
  const panes = all(/<section class="set-pane[^"]*" data-pane="(\w+)"/g);
  assert.ok(menu.length > 5);
  assert.equal(new Set(menu).size, menu.length);
  assert.deepEqual([...menu].sort(), [...panes].sort());
});

test("agents, their accounts and voice are pages of their own", () => {
  const pane = (name: string) => settings.slice(settings.indexOf(`data-pane="${name}" aria-labelledby`)).split("</section>")[0];
  assert.match(pane("agents"), /id="ag-mine"/);
  assert.match(pane("agents"), /id="ag-more"/);
  assert.match(pane("accounts"), /id="account/);
  assert.doesNotMatch(pane("agents"), /id="account/);
  assert.match(pane("voice"), /id="voice-models"/);
});

test("no two elements share an id", () => {
  const ids = all(/\sid="([^"]+)"/g);
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), []);
});
