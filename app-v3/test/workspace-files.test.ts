import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDir, usedBy, workspacePath } from "../src/main/workspace-files";
import { hasFolder } from "../src/renderer/file-tree";

test("file access stays inside the session folder, also through symlinks", (t) => {
  const top = mkdtempSync(join(tmpdir(), "nyk-files-"));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const root = join(top, "work");
  mkdirSync(join(root, "sub"), { recursive: true });
  mkdirSync(join(root, ".git"));
  mkdirSync(join(top, "outside"));
  writeFileSync(join(root, "a.txt"), "a");
  writeFileSync(join(top, "outside", "secret"), "s");

  assert.equal(workspacePath(root, "sub/new.txt"), join(root, "sub", "new.txt"));
  for (const bad of ["../outside/secret", "/etc/passwd", ".", ""]) assert.throws(() => workspacePath(root, bad), bad);

  if (process.platform !== "win32") {
    symlinkSync(join(top, "outside"), join(root, "out"));
    symlinkSync(join(top, "outside", "missing"), join(root, "dangling"));
    for (const bad of ["out/secret", "out/new.txt", "dangling"]) assert.throws(() => workspacePath(root, bad), bad);
    assert.throws(() => listDir(root, "out"));
  }
  const names = listDir(root, "").map((e) => e.name);
  assert.equal(names.includes(".git"), false);
  assert.deepEqual(names.filter((n) => n === "sub" || n === "a.txt"), ["sub", "a.txt"]);
});

test("closed agent sessions offer no terminal or files; a finished terminal still does", () => {
  assert.equal(hasFolder({ state: "closed" }), false);
  assert.equal(hasFolder({ state: "ready" }), true);
  assert.equal(hasFolder({ state: "closed", term: {} }), true);
});

test("a folder counts as used when a terminal sits in it or below it", () => {
  const wt = join(tmpdir(), "wt-a");
  assert.equal(usedBy(wt, [wt]), true);
  assert.equal(usedBy(wt, [join(wt, "app")]), true);
  assert.equal(usedBy(wt, [`${wt}-lain`, tmpdir()]), false);
});
