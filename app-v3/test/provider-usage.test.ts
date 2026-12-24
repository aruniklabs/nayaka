import test from "node:test";
import assert from "node:assert";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { quotaFor, usageHistory } from "../src/main/usage-history";

test("quotaFor and usageHistory parse Claude and Codex history", () => {
  const tmp = join(tmpdir(), `nayaka-test-${Math.random().toString(36).slice(2)}`);
  const claudeDir = join(tmp, "claude-projects");
  const codexDir = join(tmp, "codex-sessions");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });

  const now = Date.now();
  const recentTimestamp = new Date(now - 1000 * 60 * 30).toISOString(); // 30 mins ago

  // Claude jsonl log
  const claudeLog = JSON.stringify({
    type: "assistant",
    timestamp: recentTimestamp,
    requestId: "req-1",
    message: {
      id: "msg-1",
      usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 5 }
    }
  });
  writeFileSync(join(claudeDir, "session.jsonl"), claudeLog + "\n");

  // Codex jsonl log
  const codexLog = JSON.stringify({
    timestamp: recentTimestamp,
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: 200, output_tokens: 80, cached_input_tokens: 20 }
      },
      rate_limits: {
        primary: { used_percent: 45, window_minutes: 300, resets_in_seconds: 3600 }
      }
    }
  });
  writeFileSync(join(codexDir, "rollout-test.jsonl"), codexLog + "\n");

  // Test quotaFor Claude
  const claudeQuota = quotaFor("claude", claudeDir, now);
  assert.equal(claudeQuota.tokens5h, 160); // 100 + 10 + 50
  assert.equal(claudeQuota.messages5h, 1);

  // Test quotaFor Codex
  const codexQuota = quotaFor("codex", codexDir, now);
  assert.equal(codexQuota.limits.length, 1);
  assert.equal(codexQuota.limits[0].percent, 45);
  assert.equal(codexQuota.limits[0].windowMinutes, 300);

  // Test usageHistory
  const history = usageHistory([claudeDir], [codexDir], 1, new Date(now));
  assert.ok(history.length >= 2);

  rmSync(tmp, { recursive: true, force: true });
});
