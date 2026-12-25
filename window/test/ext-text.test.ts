import { test } from "node:test";
import assert from "node:assert/strict";
import { importedText, plural } from "../src/renderer/ext-text";

test("texts after an import count and name things", () => {
  assert.equal(plural(1, "item"), "1 item");
  assert.equal(plural(3, "item"), "3 items");
  assert.equal(importedText(1, 0, [], []), "Installed for all agents: 1 skill.");
  assert.equal(importedText(2, 1, ["Claude Code", "OpenCode"], []), "Installed: 2 skills and 1 MCP server. Your own copy with the same name was kept for Claude Code, OpenCode.");
  assert.equal(importedText(0, 0, [], ['Skill "x" already exists, so it was skipped.']), 'Nothing installed. Skill "x" already exists, so it was skipped.');
});

test("text of the user is marked, so its shortcuts are never rewritten", async () => {
  const { readFileSync } = await import("node:fs");
  for (const view of ["board", "grid"]) {
    const code = readFileSync(`src/renderer/views/${view}.ts`, "utf8");
    assert.match(code, /raw\(div\("mc-cmd", \w+\.command\)\)/, view);
    assert.match(code, /raw\(div\("mc-cmd mc-prompt", \w+\.prompt\)\)/, view);
  }
});
