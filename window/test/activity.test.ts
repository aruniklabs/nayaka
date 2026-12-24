import { test } from "node:test";
import assert from "node:assert/strict";
import { Activity } from "../src/renderer/activity";

test("parallel tools and permission wait use distinct clocks", () => {
  const a = new Activity();
  a.update({ kind: "state", state: "busy" }, 0);
  assert.equal(a.label(2000), "Model 2s");
  for (const id of ["a", "b"]) a.update({ kind: "tool", toolCallId: id, status: "in_progress" }, 2000);
  a.update({ kind: "tool", toolCallId: "a", status: "completed" }, 3000);
  assert.equal(a.label(5000), "Tool 3s");
  a.update({ kind: "permission", requestId: "p", title: "Run", options: [] }, 5000);
  assert.equal(a.label(6000), "Waiting for permission 1s");
  a.update({ kind: "permission_closed", requestId: "p" }, 6000);
  a.update({ kind: "tool", toolCallId: "b", status: "failed" }, 8000);
  assert.equal(a.label(9000), "Model 1s");
  a.update({ kind: "notice", level: "error", text: "Free usage limit reached" }, 9000);
  a.update({ kind: "state", state: "ready" }, 9500);
  assert.equal(a.label(10000), "Batas provider");
  a.update({ kind: "state", state: "busy" }, 11000);
  assert.equal(a.label(11000), "Model 0s");
});
