import { test } from "node:test";
import assert from "node:assert/strict";
import { NoticeThrottle, noticeFor } from "../src/main/notify";

test("noticeFor memilih kejadian yang perlu diberitahukan", () => {
  assert.equal(noticeFor({ kind: "turn_end", stopReason: "end_turn" }, "Codex", "id")?.title, "Codex selesai");
  assert.equal(noticeFor({ kind: "turn_end", stopReason: "end_turn" }, "Codex", "en")?.title, "Codex is done");
  assert.equal(noticeFor({ kind: "turn_end", stopReason: "cancelled" }, "Codex", "id"), null);
  assert.match(noticeFor({ kind: "turn_end", stopReason: "max_tokens" }, "Codex", "id")!.body, /max_tokens/);
  assert.equal(noticeFor({ kind: "permission", requestId: "1", title: "Jalankan  npm\ntest", options: [] }, "Claude", "id")?.body, "Jalankan npm test");
  assert.equal(noticeFor({ kind: "state", state: "ready" }, "Claude", "id"), null);
  assert.equal(noticeFor({ kind: "state", state: "error", detail: "putus" }, "Claude", "id")?.body, "putus");
  assert.equal(noticeFor({ kind: "notice", level: "error", text: "Prompt gagal: kuota habis" }, "Claude", "id")?.body, "kuota habis");
  assert.equal(noticeFor({ kind: "notice", level: "error", text: "Jawaban gagal disimpan" }, "Claude", "id"), null);
  assert.equal(noticeFor({ kind: "message", role: "agent", text: "hai" }, "Claude", "id"), null);
});

test("NoticeThrottle menahan notifikasi beruntun", () => {
  const t = new NoticeThrottle(3000);
  assert.equal(t.allow("a", 0), true);
  assert.equal(t.allow("a", 1000), false);
  assert.equal(t.allow("b", 1000), true);
  assert.equal(t.allow("a", 3500), true);
});
