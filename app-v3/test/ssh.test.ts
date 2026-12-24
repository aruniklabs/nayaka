import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSshAgent, shQuote } from "../src/main/ssh";

test("shQuote mengutip karakter berbahaya", () => {
  assert.equal(shQuote("aman-1/a.b"), "aman-1/a.b");
  assert.equal(shQuote("a b; rm -rf /"), "'a b; rm -rf /'");
  assert.equal(shQuote("it's"), `'it'\\''s'`);
});

test("buildSshAgent menyusun argumen ssh", () => {
  const a = buildSshAgent({ name: "VPS", host: "vps.contoh.com", user: "zav", port: "2222", identity: "C:\\k\\id", remoteDir: "/srv/my app", remoteCommand: "claude-code-acp --x" });
  assert.equal(a.command, "ssh");
  assert.deepEqual(a.args.slice(0, 2), ["-T", "-o"]);
  assert.ok(a.args.includes("-p") && a.args.includes("2222"));
  const dd = a.args.indexOf("--");
  assert.equal(a.args[dd + 1], "zav@vps.contoh.com");
  assert.equal(a.args[dd + 2], "cd '/srv/my app' && exec claude-code-acp --x");
});

test("buildSshAgent menolak masukan yang bisa menyelundupkan opsi", () => {
  const base = { name: "X", host: "h.com", remoteCommand: "agent" };
  assert.throws(() => buildSshAgent({ ...base, host: "-oProxyCommand=calc" }));
  assert.throws(() => buildSshAgent({ ...base, host: "a.com\nb" }));
  assert.throws(() => buildSshAgent({ ...base, user: "-x" }));
  assert.throws(() => buildSshAgent({ ...base, port: "99999" }));
  assert.throws(() => buildSshAgent({ ...base, identity: "-oFoo" }));
  assert.throws(() => buildSshAgent({ ...base, remoteCommand: "  " }));
  assert.deepEqual(buildSshAgent({ ...base, remoteCommand: "a;b" }).args.at(-1), "exec 'a;b'");
});
