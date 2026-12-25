import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd(); // npm test runs from window
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("permission labels: board.ts and grid.ts use English Allow/Deny buttons", () => {
  for (const rel of ["src/renderer/views/board.ts", "src/renderer/views/grid.ts"]) {
    const code = stripComments(read(rel));
    assert.match(code, /button\("Deny"/, `${rel} should render English Deny button`);
    assert.match(code, /button\("Allow once"/, `${rel} should render English Allow once button`);
  }
});

// Option names come from the agent and are shown as they are, marked with `data-raw`.
test("permission labels: names from the agent stay as they are", () => {
  const renderer = read("src/renderer/renderer.ts");
  const permBlock = renderer.slice(renderer.indexOf('case "permission":'), renderer.indexOf('case "auth":'));
  assert.match(permBlock, /data-raw/, "agent option names must be marked");
  const fake = read("test/fake-agent.ts");
  assert.match(fake, /name: "Allow", kind: "allow_once"/);
  assert.match(fake, /name: "Deny", kind: "reject_once"/);
});
