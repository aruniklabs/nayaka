import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { FailLimiter, RemoteServer, type RemoteHandlers } from "../src/main/remote";

function handlers(log: string[]): RemoteHandlers {
  return {
    list: () => [{ key: "s1", title: "T", agent: "Codex", state: "idle", pending: 0 }],
    messages: () => [{ role: "user", text: "hai" }],
    permissions: () => [{ id: "p1", title: "Edit", options: [{ id: "o1", name: "Izinkan" }] }],
    send: async (k, t) => void log.push(`send:${k}:${t}`),
    cancel: async (k) => void log.push(`cancel:${k}`),
    answer: (k, id, o) => void log.push(`answer:${k}:${id}:${o}`),
  };
}

test("FailLimiter memblokir setelah 10 kegagalan dan pulih setelah jendela waktu", () => {
  const l = new FailLimiter(3, 1000);
  for (let i = 0; i < 3; i++) l.record("a", 0);
  assert.equal(l.blocked("a", 500), true);
  assert.equal(l.blocked("b", 500), false);
  assert.equal(l.blocked("a", 1500), false);
});

test("server: token wajib, data dan aksi lewat HTTP sungguhan", async () => {
  const log: string[] = [];
  const srv = new RemoteServer(handlers(log), "rahasia");
  const port = 40000 + Math.floor(Math.random() * 10000);
  await srv.start({ port, lan: false });
  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: "Bearer rahasia", "Content-Type": "application/json" };
  try {
    const page = await fetch(base + "/");
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Nayaka/);
    assert.match(html, /id="host-status"/);
    assert.match(html, /Needs you/);
    assert.equal((await fetch(base + "/api/sessions")).status, 401);
    assert.equal((await fetch(base + "/api/sessions", { headers: { Authorization: "Bearer salah" } })).status, 401);
    const list = await (await fetch(base + "/api/sessions", { headers: auth })).json();
    assert.equal(list.data[0].key, "s1");
    const one = await (await fetch(base + "/api/session/s1", { headers: auth })).json();
    assert.equal(one.data.permissions[0].id, "p1");
    await fetch(base + "/api/send", { method: "POST", headers: auth, body: JSON.stringify({ key: "s1", text: "kerjakan" }) });
    await fetch(base + "/api/answer", { method: "POST", headers: auth, body: JSON.stringify({ key: "s1", id: "p1", option: "o1" }) });
    const empty = await fetch(base + "/api/send", { method: "POST", headers: auth, body: JSON.stringify({ key: "s1", text: " " }) });
    assert.equal(empty.status, 400);
    assert.deepEqual(log, ["send:s1:kerjakan", "answer:s1:p1:o1"]);
    // Host selain localhost ditolak di mode lokal (DNS rebinding).
    const status = await new Promise<number>((res, rej) => {
      const r = request({ host: "127.0.0.1", port, path: "/", headers: { Host: "evil.example" } }, (m) => (m.resume(), res(m.statusCode ?? 0)));
      r.on("error", rej);
      r.end();
    });
    assert.equal(status, 403);
  } finally {
    await srv.stop();
  }
});

test("needs: triage lists only sessions with a pending permission, and needs a token", async () => {
  const srv = new RemoteServer(
    {
      list: () => [
        { key: "s1", title: "Refactor Auth", agent: "Codex", state: "busy", pending: 1 },
        { key: "s2", title: "Quiet one", agent: "Pi", state: "idle", pending: 0 },
      ],
      messages: () => [{ role: "user", text: "secret prompt text" }],
      permissions: (k) => (k === "s1" ? [{ id: "p1", title: "Edit src/auth.ts", options: [{ id: "o1", name: "Allow" }] }] : []),
      send: async () => undefined,
      cancel: async () => undefined,
      answer: () => undefined,
    },
    "tok",
  );
  const port = 40000 + Math.floor(Math.random() * 10000);
  await srv.start({ port, lan: false });
  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: "Bearer tok" };
  try {
    // No token, and a wrong one: both refused.
    assert.equal((await fetch(base + "/api/needs")).status, 401);
    assert.equal((await fetch(base + "/api/needs", { headers: { Authorization: "Bearer nope" } })).status, 401);
    const r = await fetch(base + "/api/needs", { headers: auth });
    assert.equal(r.status, 200);
    const text = await r.text();
    const needs = JSON.parse(text).data;
    assert.equal(needs.length, 1);
    assert.equal(needs[0].key, "s1");
    assert.equal(needs[0].permissions[0].id, "p1");
    // Only the session title may leak, never the prompt text.
    assert.doesNotMatch(text, /secret prompt text/);
  } finally {
    await srv.stop();
  }
});

test("pairing: one-time code yields a working browser token, then is burned", async () => {
  const srv = new RemoteServer(handlers([]), "host-token");
  const port = 40000 + Math.floor(Math.random() * 10000);
  await srv.start({ port, lan: false });
  const base = `http://127.0.0.1:${port}`;
  try {
    const p = srv.createPairing(60_000);
    const bad = await fetch(base + "/api/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: "nope" }) });
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).error, "Pairing code is invalid or expired.");
    const first = await fetch(base + "/api/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: p.code }) });
    assert.equal(first.status, 200);
    const token = (await first.json()).data.token;
    assert.match(token, /^[0-9a-f]{48}$/);
    const list = await fetch(base + "/api/sessions", { headers: { Authorization: "Bearer " + token } });
    assert.equal(list.status, 200);
    const second = await fetch(base + "/api/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: p.code }) });
    assert.equal(second.status, 401);
    srv.setToken("new-host-token");
    assert.equal((await fetch(base + "/api/sessions", { headers: { Authorization: "Bearer " + token } })).status, 401);
    const expired = srv.createPairing(1, Date.now() - 100);
    const late = await fetch(base + "/api/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: expired.code }) });
    assert.equal(late.status, 401);
  } finally {
    await srv.stop();
  }
});
