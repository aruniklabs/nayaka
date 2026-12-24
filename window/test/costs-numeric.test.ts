import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

test("rendered costs distinguish tiny charges, explicit zero and missing data", () => {
  const source = readFileSync("src/renderer/renderer.ts", "utf8");
  const functions = source.slice(source.indexOf("function usd("), source.indexOf("function tokenCell("));
  const js = transformSync(functions, { loader: "ts" }).code;
  const render = runInNewContext(js + "\n(line) => costCell(line).textContent", {
    el: () => ({ style: {}, setAttribute() {} }),
    formatTokens: String,
    AGENT_NAME: {},
  });
  const router = { router: true, costs: {}, prompts: 1 };
  assert.equal(render({ ...router, measuredUsd: 0.00001 }), "US$0.00001");
  assert.equal(render({ ...router, measuredUsd: 0 }), "US$0.00");
  assert.equal(render(router), "");
  assert.equal(render({ costs: { USD: 0 } }), "US$0.00");
});
