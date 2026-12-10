import { test } from "node:test";
import assert from "node:assert/strict";
import { captureRect, cleanPick, formatPick } from "../src/main/design-pick";

test("cleanPick menolak data tak valid dan membatasi panjang", () => {
  assert.equal(cleanPick(null), null);
  assert.equal(cleanPick({}), null);
  const p = cleanPick({ html: "x".repeat(9000), selector: "div", tag: "d<iv>", css: { color: "red", "bad key!": "1", w: 5 }, rect: { x: 1, y: 2, width: -5, height: "a" } })!;
  assert.equal(p.html.length, 3500);
  assert.equal(p.tag, "div");
  assert.deepEqual(p.css, { color: "red" });
  assert.equal(p.rect.width, 0);
  assert.equal(p.rect.height, 0);
});

test("captureRect memotong ke jendela", () => {
  assert.deepEqual(captureRect({ x: -10, y: 5, width: 100, height: 50 }, { width: 80, height: 200 }), { x: 0, y: 5, width: 80, height: 50 });
  assert.equal(captureRect({ x: 500, y: 0, width: 10, height: 10 }, { width: 100, height: 100 }), null);
});

test("formatPick memagari isi halaman sebagai data", () => {
  const t = formatPick(cleanPick({ html: "<b>hi</b>", selector: "b", tag: "b", css: { color: "red" }, rect: { x: 0, y: 0, width: 10, height: 5 }, url: "http://localhost:3000/" })!, true);
  assert.match(t, /<data_elemen>/);
  assert.match(t, /color: red;/);
  assert.match(t, /terlampir/);
});
