import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Regression guard for r30 English-only UI labels (busy tooltip + provider failure states).
const root = typeof __dirname === "string"
  ? join(__dirname, "..")
  : existsSync(resolve("app-v3/src/renderer/i18n-en.ts"))
    ? resolve("app-v3")
    : resolve(".");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

test("r30 english labels: i18n-en.ts maps busy tooltip and provider failure statuses", () => {
  const dict = read("src/renderer/i18n-en.ts");
  assert.match(
    dict,
    /"Durasi fase aktif\. Model mencakup waktu tunggu dan respons\. Dalam grup, tool aktif didahulukan\."\s*:\s*"Active phase duration\. Model includes waiting and response time\. In a group, active tool takes priority\."/,
  );
  assert.match(dict, /"Batas provider"\s*:\s*"Provider limit"/);
  assert.match(dict, /"Provider gagal"\s*:\s*"Provider failed"/);
  assert.match(dict, /"\{\} · Batas provider"\s*:\s*"\{0\} · Provider limit"/);
  assert.match(dict, /"\{\} · Provider gagal"\s*:\s*"\{0\} · Provider failed"/);
});

test("r30 english labels: tr() translates busy tooltip and provider states when i18n.ts is present", async (t) => {
  if (!existsSync(join(root, "src", "renderer", "i18n.ts"))) {
    t.skip("i18n.ts not present in sparse overlay (runs in merged tree)");
    return;
  }
  (globalThis as unknown as { MutationObserver?: unknown }).MutationObserver ??= class {
    observe() {}
  };
  const { tr } = await import("../src/renderer/i18n");
  assert.equal(
    tr("Durasi fase aktif. Model mencakup waktu tunggu dan respons. Dalam grup, tool aktif didahulukan."),
    "Active phase duration. Model includes waiting and response time. In a group, active tool takes priority.",
  );
  assert.equal(tr("Batas provider"), "Provider limit");
  assert.equal(tr("Provider gagal"), "Provider failed");
  assert.equal(tr("Model 2s · Batas provider"), "Model 2s · Provider limit");
  assert.equal(tr("Tool 1s · Provider gagal"), "Tool 1s · Provider failed");
  // Agent-supplied arbitrary text not in dictionary stays untouched.
  assert.equal(tr("[AUDIT_AGENT_MSG] custom agent output"), "[AUDIT_AGENT_MSG] custom agent output");
});
