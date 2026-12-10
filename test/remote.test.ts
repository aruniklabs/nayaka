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
    assert.match(await page.text(), /Nayaka/);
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
