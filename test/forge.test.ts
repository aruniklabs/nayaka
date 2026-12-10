import { test } from "node:test";
import assert from "node:assert/strict";
import { ciOf, parseIssues, parsePrs } from "../src/main/forge";

test("ciOf meringkas hasil pemeriksaan", () => {
  assert.equal(ciOf([]), "none");
  assert.equal(ciOf([{ status: "COMPLETED", conclusion: "SUCCESS" }]), "success");
  assert.equal(ciOf([{ status: "COMPLETED", conclusion: "SUCCESS" }, { status: "COMPLETED", conclusion: "FAILURE" }]), "failure");
  assert.equal(ciOf([{ status: "IN_PROGRESS", conclusion: "" }]), "pending");
  assert.equal(ciOf([{ state: "SUCCESS" }]), "success");
});

test("parsePrs dan parseIssues tahan data rusak", () => {
  assert.deepEqual(parsePrs("bukan json"), []);
  const prs = parsePrs(JSON.stringify([{ number: 3, title: "A", url: "https://github.com/a/b/pull/3", headRefName: "x", author: { login: "u" }, isDraft: true, statusCheckRollup: [] }, { number: 4, title: "B", url: "javascript:alert(1)" }]));
  assert.equal(prs.length, 1);
  assert.equal(prs[0].draft, true);
  const is = parseIssues(JSON.stringify([{ number: 9, title: "T", url: "https://github.com/a/b/issues/9", author: { login: "v" }, labels: [{ name: "bug" }] }]));
  assert.deepEqual(is[0].labels, ["bug"]);
});
