import { test } from "node:test";
import assert from "node:assert/strict";
import { hasFolder } from "../src/renderer/file-tree";

test("closed agent sessions offer no terminal or files; a finished terminal still does", () => {
  assert.equal(hasFolder({ state: "closed" }), false);
  assert.equal(hasFolder({ state: "ready" }), true);
  assert.equal(hasFolder({ state: "closed", term: {} }), true);
});
