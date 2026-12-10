import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentSession } from "../src/main/agent-session";
import { ProjectMemory } from "../src/main/project-memory";
import type { UiEvent } from "../src/shared/types";

const FAKE = join(__dirname, "fake-agent.js");

function harness(env: NodeJS.ProcessEnv = {}, mcp: import("@agentclientprotocol/sdk").McpServer[] = [], memory?: ProjectMemory) {
  const events: UiEvent[] = [];
  const waiters: { pred: (e: UiEvent) => boolean; resolve: (e: UiEvent) => void }[] = [];
  const session = new AgentSession(
    { command: process.execPath, args: [FAKE], env: { ...process.env, ...env } },
    tmpdir(),
    "petunjuk login",
    (e) => {
      events.push(e);
      for (const w of [...waiters]) if (w.pred(e)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(e); }
    },
    mcp,
    memory,
  );
  const waitFor = (pred: (e: UiEvent) => boolean, ms = 10000) =>
    new Promise<UiEvent>((resolve, reject) => {
      const found = events.find(pred);
      if (found) return resolve(found);
      const t = setTimeout(() => reject(new Error("timeout; events=" + JSON.stringify(events))), ms);
      waiters.push({ pred, resolve: (e) => { clearTimeout(t); resolve(e); } });
    });
  return { session, events, waitFor };
}

const isState = (s: string) => (e: UiEvent) => e.kind === "state" && e.state === s;
const agentText = (events: UiEvent[]) =>
  events.filter((e) => e.kind === "message" && e.role === "agent").map((e) => (e as { text: string }).text).join("");

test("riwayat tersimpan lintas agent, terisolasi per folder, dan dimuat sekali per sesi", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "aruniklabs-memory-"));
  const project = join(data, "project");
  const other = join(data, "other");
  mkdirSync(project);
  mkdirSync(other);
  const first = harness({}, [], new ProjectMemory(data, project, "Claude Code", "branch-claude"));
  const next = harness({ FAKE_CHECK_MEMORY: "1" }, [], new ProjectMemory(data, project, "Codex", "branch-codex"));
  t.after(() => {
    first.session.close();
    next.session.close();
  });

  await first.session.start();
  await first.waitFor(isState("ready"));
  await first.session.prompt("Keputusan proyek: gunakan D1.");
  first.session.close();
  assert.equal(new ProjectMemory(data, other, "Gemini").context(), "");

  await next.session.start();
  await next.waitFor(isState("ready"));
  await next.session.prompt("Lanjutkan proyek.");
  await next.session.prompt("Perbarui status.");
  assert.equal(agentText(next.events), "ada riwayat|tanpa riwayat|");
  assert.ok(next.events.some((e) => e.kind === "message" && e.role === "user" && e.text === "Lanjutkan proyek."));
  assert.match(new ProjectMemory(data, project, "Gemini").context(), /branch-codex/);
});

test("sesi siap lalu prompt mengalirkan teks agent", async () => {
  const { session, events, waitFor } = harness();
  await session.start();
  await waitFor(isState("ready"));
  await session.prompt("halo");
  assert.equal(agentText(events), "Halo dunia");
  assert.ok(events.some((e) => e.kind === "turn_end" && e.stopReason === "end_turn"));
  assert.ok(events.some((e) => e.kind === "message" && e.role === "user" && e.text === "halo"));
  session.close();
});

test("permintaan izin diteruskan dan jawabannya sampai ke agent", async () => {
  const { session, events, waitFor } = harness();
  await session.start();
  await waitFor(isState("ready"));
  const done = session.prompt("minta izin");
  const perm = await waitFor((e) => e.kind === "permission");
  assert.equal(perm.kind === "permission" && perm.options.length, 2);
  session.answerPermission(perm.kind === "permission" ? perm.requestId : "", "ok");
  await done;
  assert.equal(agentText(events), "Halo dunia | izin:ok");
  assert.ok(events.some((e) => e.kind === "permission_closed"));
  session.close();
});

test("optionId palsu dijawab sebagai cancelled", async () => {
  const { session, events, waitFor } = harness();
  await session.start();
  await waitFor(isState("ready"));
  const done = session.prompt("minta izin");
  const perm = await waitFor((e) => e.kind === "permission");
  session.answerPermission(perm.kind === "permission" ? perm.requestId : "", "bukan-pilihan");
  await done;
  assert.match(agentText(events), /izin:cancelled$/);
  session.close();
});

test("agent yang minta login menampilkan metode, lalu authenticate membuat sesi", async () => {
  const { session, events, waitFor } = harness({ FAKE_REQUIRE_AUTH: "1" });
  await session.start();
  const auth = await waitFor((e) => e.kind === "auth");
  assert.deepEqual(auth.kind === "auth" && auth.methods, [{ id: "fake-login", name: "Login palsu", description: undefined, type: "agent" }]);
  await waitFor(isState("needs_auth"));
  await session.authenticate("fake-login");
  await waitFor(isState("ready"));
  await session.prompt("halo");
  assert.equal(agentText(events), "Halo dunia");
  session.close();
});

test("agent yang baru minta login saat prompt memunculkan kartu login", async () => {
  const { session, events, waitFor } = harness({ FAKE_PROMPT_AUTH: "1" });
  await session.start();
  await waitFor(isState("ready"));
  await session.prompt("halo");
  const auth = events.find((e) => e.kind === "auth");
  assert.ok(auth && auth.kind === "auth" && auth.loginHint === "petunjuk login");
  assert.ok(!events.some((e) => e.kind === "notice"));
  session.close();
});

test("cancel menghentikan giliran yang sedang berjalan", async () => {
  const { session, events, waitFor } = harness();
  await session.start();
  await waitFor(isState("ready"));
  const done = session.prompt("tunggu");
  await waitFor(isState("busy"));
  await session.cancel();
  await done;
  assert.ok(events.some((e) => e.kind === "turn_end" && e.stopReason === "cancelled"));
  session.close();
});

test("close menghentikan proses agent", async () => {
  const { session, waitFor } = harness();
  await session.start();
  await waitFor(isState("ready"));
  session.close();
  await waitFor(isState("closed"));
});

test("pengaturan sesi dari agent diteruskan, grup diratakan", async () => {
  const { session, waitFor } = harness();
  await session.start();
  const cfg = await waitFor((e) => e.kind === "config");
  assert.ok(cfg.kind === "config");
  assert.deepEqual(cfg.options.map((o) => [o.id, o.category, o.currentValue]), [["model", "model", "a"], ["effort", "thought_level", "low"]]);
  assert.deepEqual(cfg.options[1].options, [
    { value: "low", name: "Low", description: undefined, group: "Tingkat" },
    { value: "high", name: "High", description: undefined, group: "Tingkat" },
  ]);
  session.close();
});

test("mengganti model mengirim set_config_option dan menampilkan nilai baru", async () => {
  const { session, events, waitFor } = harness();
  await session.start();
  await waitFor(isState("ready"));
  await session.setConfigOption("model", "b");
  const last = [...events].reverse().find((e) => e.kind === "config");
  assert.ok(last && last.kind === "config" && last.options[0].currentValue === "b");
  session.close();
});

test("nilai yang tidak ditawarkan agent ditolak sebelum dikirim", async () => {
  const { session, waitFor } = harness();
  await session.start();
  await waitFor(isState("ready"));
  await assert.rejects(session.setConfigOption("model", "z"), /tidak tersedia/);
  await assert.rejects(session.setConfigOption("tidak-ada", "a"), /tidak dikenal/);
  session.close();
});

test("agent yang hanya punya modes tetap bisa ganti mode", async () => {
  const { session, events, waitFor } = harness({ FAKE_MODES_ONLY: "1" });
  await session.start();
  const cfg = await waitFor((e) => e.kind === "config");
  assert.ok(cfg.kind === "config" && cfg.options[0].id === "__mode" && cfg.options[0].currentValue === "ask");
  await session.setConfigOption("__mode", "plan");
  await waitFor(() => {
    const last = [...events].reverse().find((e) => e.kind === "config");
    return !!last && last.kind === "config" && last.options[0].currentValue === "plan";
  });
  session.close();
});

test("penggunaan konteks dan biaya diteruskan ke tampilan", async () => {
  const { session, waitFor } = harness();
  await session.start();
  await waitFor(isState("ready"));
  await session.prompt("halo");
  const u = await waitFor((e) => e.kind === "usage");
  assert.deepEqual(u.kind === "usage" && u.usage, { used: 1200, size: 200000, cost: { amount: 0.01, currency: "USD" } });
  session.close();
});

test("server MCP dikirim saat sesi dibuat; jenis yang tidak didukung agent dilewati", async () => {
  const { session, events, waitFor } = harness({}, [
    { name: "lokal", command: process.execPath, args: [], env: [] },
    { type: "http", name: "web", url: "https://contoh.test/mcp", headers: [] },
    { type: "sse", name: "lama", url: "https://contoh.test/sse", headers: [] },
  ]);
  await session.start();
  await waitFor(isState("ready"));
  assert.ok(events.some((e) => e.kind === "notice" && e.level === "error" && /"lama".*SSE/.test(e.text)));
  assert.ok(events.some((e) => e.kind === "notice" && e.level === "info" && e.text === "Server MCP aktif: lokal, web"));
  await session.prompt("mcp?");
  assert.equal(agentText(events), "lokal,web");
  session.close();
});

function attachmentFixtures() {
  const dir = mkdtempSync(join(tmpdir(), "aruniklabs-lampiran-"));
  const img = join(dir, "foto.png");
  const txt = join(dir, "catatan.md");
  const bin = join(dir, "data.bin");
  writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  writeFileSync(txt, "# Catatan\nisi\n");
  writeFileSync(bin, Buffer.from([1, 0, 2, 0, 3]));
  return { dir, img, txt, bin };
}

test("lampiran: agent tanpa kemampuan khusus menerima tautan file (resource_link)", async () => {
  const { session, events, waitFor } = harness();
  await session.start();
  await waitFor(isState("ready"));
  const f = attachmentFixtures();
  await session.prompt("lampiran?", [f.img, f.txt, f.bin, f.dir]);
  assert.equal(agentText(events), "text,resource_link,resource_link,resource_link,resource_link");
  const user = events.find((e) => e.kind === "message" && e.role === "user");
  assert.deepEqual(user?.kind === "message" ? user.attachments?.map((a) => [a.name, a.kind]) : [], [
    ["foto.png", "image"], ["catatan.md", "text"], ["data.bin", "file"], [f.dir.split(/[\\/]/).pop(), "folder"],
  ]);
  session.close();
});

test("lampiran: gambar dan isi file teks dikirim langsung kalau agent mendukung", async () => {
  const { session, events, waitFor } = harness({ FAKE_PROMPT_CAPS: "1" });
  await session.start();
  await waitFor(isState("ready"));
  const f = attachmentFixtures();
  await session.prompt("lampiran?", [f.img, f.txt, f.bin]);
  assert.equal(agentText(events), "text,image,resource,resource_link");
  session.close();
});

test("lampiran yang tidak ada ditolak sebelum pesan ditampilkan", async () => {
  const { session, events, waitFor } = harness();
  await session.start();
  await waitFor(isState("ready"));
  await assert.rejects(session.prompt("halo", [join(tmpdir(), "tidak-ada-sama-sekali.txt")]), /tidak ditemukan/);
  await assert.rejects(session.prompt("halo", ["relatif.txt"]), /path lengkap/);
  assert.ok(!events.some((e) => e.kind === "message" && e.role === "user"));
  assert.equal(session.isBusy, false);
  session.close();
});


test("jumlah token dari jawaban prompt dijumlahkan per sesi", async () => {
  const { session, events, waitFor } = harness();
  await session.start();
  await waitFor(isState("ready"));
  await session.prompt("token?");
  await session.prompt("token?");
  const last = events.filter((e) => e.kind === "tokens").pop();
  assert.ok(last && last.kind === "tokens");
  assert.deepEqual(last.tokens, {
    total: 3000, input: 2000, output: 600, thought: 100, cachedRead: 300, cachedWrite: 0, turns: 2,
    last: { total: 1500, input: 1000, output: 300 },
  });
  session.close();
});
