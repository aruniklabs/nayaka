import { test } from "node:test";
import assert from "node:assert/strict";
import { saveWarning } from "../src/main/save-warning";
import { EN } from "../src/renderer/i18n-en";

test("a failing save warns once, and again only after a save has worked", () => {
  const session = {};
  const first = saveWarning(session, "ENOSPC: no space left");
  assert.ok(first?.kind === "notice" && first.level === "error" && first.text.includes("ENOSPC"));
  assert.ok(EN[first.text.replace("ENOSPC: no space left", "{}")], "the warning has an English text");
  assert.equal(saveWarning(session, "ENOSPC: no space left"), undefined);
  assert.equal(saveWarning(session), undefined);
  assert.ok(saveWarning(session, "EACCES"));
});
