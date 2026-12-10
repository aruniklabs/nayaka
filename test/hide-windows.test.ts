import { test } from "node:test";
import assert from "node:assert/strict";
import { withHide } from "../src/hide-windows";
import { hideWindowsEnv } from "../src/main/agents";

test("withHide menambahkan windowsHide di semua bentuk pemanggilan", () => {
  const cb = () => {};
  assert.deepEqual(withHide(["a"]), ["a", { windowsHide: true }]);
  assert.deepEqual(withHide(["a", ["x"]]), ["a", ["x"], { windowsHide: true }]);
  assert.deepEqual(withHide(["a", ["x"], { cwd: "c" }]), ["a", ["x"], { windowsHide: true, cwd: "c" }]);
  assert.deepEqual(withHide(["a", { cwd: "c" }]), ["a", { windowsHide: true, cwd: "c" }]);
  assert.deepEqual(withHide(["a", cb]), ["a", { windowsHide: true }, cb]);
  assert.deepEqual(withHide(["a", ["x"], cb]), ["a", ["x"], { windowsHide: true }, cb]);
  assert.deepEqual(withHide(["a", ["x"], undefined, cb]), ["a", ["x"], { windowsHide: true }, cb]);
  assert.deepEqual(withHide(["a", { windowsHide: false }]), ["a", { windowsHide: false }]);
});

test("hideWindowsEnv memasang NODE_OPTIONS hanya di Windows", () => {
  const yes = () => true;
  const f = "E:\\Program Files\\Nayaka\\dist\\hide-windows.js";
  assert.deepEqual(hideWindowsEnv({ A: "1" }, "linux", f, yes), { A: "1" });
  const e = hideWindowsEnv({ A: "1" }, "win32", f, yes);
  assert.equal(e.NODE_OPTIONS, '--require "E:/Program Files/Nayaka/dist/hide-windows.js"');
  const e2 = hideWindowsEnv({ NODE_OPTIONS: "--max-old-space-size=4096" }, "win32", f, yes);
  assert.equal(e2.NODE_OPTIONS, '--max-old-space-size=4096 --require "E:/Program Files/Nayaka/dist/hide-windows.js"');
  assert.equal(hideWindowsEnv(e2, "win32", f, yes).NODE_OPTIONS, e2.NODE_OPTIONS);
  assert.deepEqual(hideWindowsEnv({}, "win32", f, () => false), {});
});
