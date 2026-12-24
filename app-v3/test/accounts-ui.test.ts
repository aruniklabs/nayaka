import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { runInNewContext } from "node:vm";

// Exercise the renderer's local component without starting Electron or a real login.
const source = readFileSync("src/renderer/renderer.ts", "utf8");
const component = source.slice(source.indexOf("function resetLabel"), source.indexOf("async function loadAccounts"));
const js = transformSync(component, { loader: "ts" }).code;

class ElementStub {
  children: ElementStub[] = [];
  style = {};
  dataset = {};
  text: string;
  constructor(text = "") { this.text = text; }
  get childElementCount() { return this.children.length; }
  append(...nodes: ElementStub[]) { this.children.push(...nodes); }
  setAttribute() {}
  content(): string { return [this.text, ...this.children.map(n => n.content())].join(" "); }
}

function render(percent?: number, messages5h = 0) {
  return runInNewContext(js + "\nquotaNode(q)", {
    el: (_tag: string, _cls: string, text?: string) => new ElementStub(text),
    q: { messages5h, tokens5h: 0, limits: percent === undefined ? [] :
      [300, 10080].map(windowMinutes => ({ windowMinutes, percent, resetsAt: Date.now() + 7200000 })) },
  }) as ElementStub;
}

test("Claude activity without limits never implies remaining quota", () => {
  assert.match(render(undefined, 1).content(), /Quota unavailable Last 5h · 1 reply/);
  assert.doesNotMatch(render(undefined, 1).content(), /%|0 tokens/);
  assert.match(render(20, 1).content(), /80% left/);
});

test("Codex five-hour and weekly limits report remaining usage", () => {
  const box = render(44);
  assert.equal(box.childElementCount, 2);
  assert.match(box.content(), /5h.*56% left.*Resets in 2h.*Weekly.*56% left/);
  assert.deepEqual(Object.values(box.children[0].children[1].children[0].style), ["56%"]);
});

test("invalid and missing limits remain distinct from exhausted quota", () => {
  for (const value of [undefined, NaN, -1, 101]) assert.match(render(value).content(), /Quota unavailable/);
  assert.match(render(100).content(), /0% left/);
  assert.match(render(99.8).content(), /<1% left/);
  assert.match(render(0).content(), /100% left/);
});
