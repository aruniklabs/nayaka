import test from "node:test";
import assert from "node:assert/strict";
import { reviewText, validateNotes, type DiffNote } from "../src/renderer/views/diff-notes";
const note: DiffNote = {path:"a.ts", line:7, side:"new", code:"+x", text:"minta izin", source:"all", patch:"v1"};
test("two files retain their references and verbatim comments once", () => {
  const text = reviewText([note, {...note,path:"b.ts",line:3,side:"old",text:"second"}]);
  assert.equal(text, "Review notes:\n- a.ts:7 · +x\n  minta izin\n- b.ts:3 (old) · +x\n  second");
});
test("reject stale, missing and cross-source notes", async () => {
  await assert.rejects(validateNotes([note],"all",async () => "v2"), /Diff changed/);
  await assert.rejects(validateNotes([note],"all",async () => { throw Error("missing"); }), /missing/);
  await assert.rejects(validateNotes([note],"other",async () => "v1"), /original diff/);
});
test("validate each file once per send", async () => {
  let reads = 0;
  await validateNotes([note,{...note,line:8}],"all",async () => { reads++; return "v1"; });
  assert.equal(reads,1);
});
test("a note on an empty line has no dangling separator", () => {
  assert.equal(reviewText([{ ...note, code: "   " }]), "Review notes:\n- a.ts:7\n  minta izin");
});
test("note chips share the composer column and say they go with the next message", async () => {
  const { readFileSync } = await import("node:fs");
  assert.match(readFileSync("src/renderer/diff-notes.css", "utf8"), /#composer \.review-chip[^{]*\{ max-width: calc\(clamp\(720px, 70cqw, 1040px\) - 2 \* var\(--col-pad\)\); margin-inline: auto; \}/);
  assert.match(readFileSync("src/renderer/index.html", "utf8"), /id="review-chip"[^>]*aria-label="Diff notes, sent with your next message"/);
});
