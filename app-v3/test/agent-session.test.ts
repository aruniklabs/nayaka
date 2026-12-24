import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RequestError } from "@agentclientprotocol/sdk";
import { AgentSession, errorText, nextDefaults } from "../src/main/agent-session";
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
  await assert.rejects(session.setConfigOption("model", "z"), /not available/);
  await assert.rejects(session.setConfigOption("tidak-ada", "a"), /Unknown setting/);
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

test("server MCP dikirim saat sesi dibuat; jenis yang skipped: this agent does not support", async () => {
  const { session, events, waitFor } = harness({}, [
    { name: "lokal", command: process.execPath, args: [], env: [] },
    { type: "http", name: "web", url: "https://contoh.test/mcp", headers: [] },
    { type: "sse", name: "lama", url: "https://contoh.test/sse", headers: [] },
  ]);
  await session.start();
  await waitFor(isState("ready"));
  assert.ok(events.some((e) => e.kind === "notice" && e.level === "error" && /"lama".*SSE/.test(e.text)));
  assert.ok(events.some((e) => e.kind === "notice" && e.level === "info" && e.text === "MCP servers active: lokal, web"));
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
  await assert.rejects(session.prompt("halo", [join(tmpdir(), "tidak-ada-sama-sekali.txt")]), /Attachment not found/);
  await assert.rejects(session.prompt("halo", ["relatif.txt"]), /full path/);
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

test("sesi tetap siap jika satu server MCP gagal saat startup", async (t) => {
  const { session, events } = harness({ FAKE_FAILED_MCP: "figcraft" }, [
    { name: "figcraft", command: process.execPath, args: [], env: [] },
    { type: "http", name: "stitch", url: "https://example.test/mcp", headers: [] },
  ]);
  t.after(() => session.close());
  session.resumeFrom("lama-1", []);
  await session.start();
  assert.ok(events.some(isState("ready")), JSON.stringify(events));
  assert.ok(events.some((e) => e.kind === "notice" && e.text.includes('"figcraft"')));
  assert.ok(events.some((e) => e.kind === "notice" && e.text === "MCP servers active: stitch"));
  assert.ok(!events.some(isState("error")));
});

test("prompt interrupted: agent crash saat bekerja, prompt ditahan dan tidak dikirim ulang", async (t) => {
  const { session, events, waitFor } = harness();
  t.after(() => session.close());
  await session.start();
  await waitFor(isState("ready"));
  const done = session.prompt("tunggu", []);
  await waitFor(isState("busy"));
  (Reflect.get(session, "child") as import("node:child_process").ChildProcess).kill("SIGKILL");
  const r = await done;
  assert.deepEqual(r.interrupted && { text: r.interrupted.text, attachments: r.interrupted.attachments }, { text: "tunggu", attachments: [] });
  assert.match(r.interrupted!.reason, /stopped unexpectedly/);
  assert.ok(events.some((e) => e.kind === "notice" && e.level === "error" && e.text.includes("not resent automatically")));
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(events.filter((e) => e.kind === "message" && e.role === "user").length, 1, "tidak ada kiriman ulang");
  assert.equal(session.isReady, false);
  assert.equal(session.history.at(-1)?.incomplete?.startsWith("interrupted"), true);
});

test("prompt interrupted: connection|stopped|stopped ke agent putus, prompt ditahan lalu bisa dikirim ulang manual", async (t) => {
  const { session, events, waitFor } = harness({ FAKE_ECHO: "gema", FAKE_DELAY: "3000" });
  t.after(() => session.close());
  await session.start();
  await waitFor(isState("ready"));
  const done = session.prompt("halo", []);
  await waitFor(isState("busy"));
  (Reflect.get(session, "child") as import("node:child_process").ChildProcess).stdout!.destroy();
  const r = await done;
  assert.equal(r.interrupted?.text, "halo");
  assert.match(r.interrupted!.reason, /connection|stopped|stopped|stopped unexpectedly|connection|stopped|stopped/);
  assert.ok(!events.slice(events.findIndex(isState("busy"))).some(isState("ready")), "tidak kembali siap palsu");
  assert.equal(agentText(events), "", "tidak ada jawaban dari kiriman ulang otomatis");

  // Kirim ulang hanya lewat perintah eksplisit, ke agent baru.
  const again = harness({ FAKE_ECHO: "gema" });
  t.after(() => again.session.close());
  await again.session.start();
  await again.waitFor(isState("ready"));
  const r2 = await again.session.prompt(r.interrupted!.text, r.interrupted!.attachments);
  assert.equal(r2.stopReason, "end_turn");
  assert.equal(agentText(again.events), "gema: halo");
});

test("prompt interrupted: agent gagal bangun setelah ditidurkan idle-reaper, prompt tidak hilang", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { AGENT_IDLE_MS } = await import("../src/main/idle-reaper");
  const events: UiEvent[] = [];
  const spec = { command: process.execPath, args: [FAKE], env: { ...process.env, FAKE_ECHO: "gema" } };
  const session = new AgentSession(spec, tmpdir(), "", (e) => events.push(e), [], undefined, () => true);
  t.after(() => session.close());
  await session.start();
  await session.prompt("pertama");
  const exited = new Promise((res) => (Reflect.get(session, "child") as import("node:child_process").ChildProcess).once("exit", res));
  t.mock.timers.tick(AGENT_IDLE_MS);
  await exited;
  spec.args = [join(tmpdir(), "nayaka-agent-yang-tidak-ada.js")];
  const r = await session.prompt("kedua", []);
  assert.equal(r.interrupted?.text, "kedua");
  assert.match(r.interrupted!.reason, /wake/);
  assert.equal(agentText(events), "gema: pertama", "prompt kedua tidak terkirim");
  assert.ok(events.some((e) => e.kind === "notice" && e.text.includes("not resent automatically")));
});

// ---------- Pilihan model, upaya, dan mode dipakai lagi ----------

const STRICT = { FAKE_STRICT: "1", FAKE_MODE_OPTION: "1" };
const choice = (id: string, value: string, category: string, name = id, valueName = value) => ({ id, value, category, name, valueName });
const lastConfig = (events: UiEvent[]) => {
  const c = [...events].reverse().find((e) => e.kind === "config");
  return Object.fromEntries((c?.kind === "config" ? c.options : []).map((o) => [o.id, o.currentValue]));
};

test("pilihan pengguna: hanya yang diubah pengguna yang dicatat", async (t) => {
  const { session } = harness(STRICT);
  t.after(() => session.close());
  await session.start();
  assert.equal(session.configChoices.length, 0);
  await session.setConfigOption("model", "b");
  await session.setConfigOption("effort", "high");
  assert.deepEqual(session.configChoices.map((c) => [c.id, c.value, c.valueName]), [["model", "b", "Model B"], ["effort", "high", "High"]]);
  // Agent mengulang upaya saat model diganti; catatan mengikuti keadaan sebenarnya.
  await session.setConfigOption("model", "a");
  assert.deepEqual(session.configChoices.map((c) => c.value), ["a", "low"]);
});

test("pilihan tersimpan diterapkan sebelum siap, model sebelum upaya, di session/new dan session/load", async (t) => {
  for (const load of [false, true]) {
    const { session, events } = harness({ ...STRICT, FAKE_CONFIG_DELAY: "40", ...(load ? { FAKE_LOAD: "1" } : {}) });
    t.after(() => session.close());
    session.resumeFrom("lama-1", []);
    // Urutan di file sengaja terbalik: upaya "high" baru ada setelah model b dipilih.
    session.restoreChoices([choice("mode", "plan", "mode"), choice("effort", "high", "thought_level"), choice("model", "b", "model")]);
    const starting = session.start();
    let early = 0;
    const poll = setInterval(() => session.isReady || void session.prompt("config?").then(() => early++, () => undefined), 5);
    await starting;
    clearInterval(poll);
    assert.equal(session.loadedPrevious, load);
    assert.equal(early, 0, "pesan ditolak selama pilihan diterapkan");
    assert.deepEqual(lastConfig(events), { model: "b", effort: "high", mode: "plan" });
    const at = (k: string) => events.findIndex((e) => e.kind === k && (k !== "state" || (e as { state: string }).state === "ready"));
    assert.ok(at("config") < at("state"), "tampilan menerima pengaturan sebelum siap");
    assert.equal((await session.prompt("config?")).response, "b/high/plan");
  }
});

test("bangun dari tidur: pilihan dipakai lagi sebelum pesan pertama", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { AGENT_IDLE_MS } = await import("../src/main/idle-reaper");
  const session = new AgentSession({ command: process.execPath, args: [FAKE], env: { ...process.env, ...STRICT } }, tmpdir(), "", () => undefined, [], undefined, () => true);
  t.after(() => session.close());
  await session.start();
  await session.setConfigOption("model", "b");
  await session.setConfigOption("effort", "high");
  const exited = new Promise((res) => (Reflect.get(session, "child") as import("node:child_process").ChildProcess).once("exit", res));
  t.mock.timers.tick(AGENT_IDLE_MS);
  await exited;
  assert.equal((await session.prompt("config?")).response, "b/high/ask");
});

test("pilihan yang tidak tersedia: bawaan agent dipakai dan pengguna diberi tahu sekali", async (t) => {
  const { session, events } = harness({ FAKE_MODELS: "a" });
  t.after(() => session.close());
  session.restoreChoices([choice("model", "b", "model", "Model", "Model B"), choice("mode", "plan", "mode", "Mode", "Plan")]);
  await session.start();
  assert.ok(session.isReady);
  const notices = events.flatMap((e) => (e.kind === "notice" ? [e.text] : []));
  assert.ok(notices.some((n) => n === 'Your saved Model "Model B" is no longer available. Using "Model A" instead.'), notices.join("|"));
  assert.ok(notices.some((n) => /saved Mode setting "Plan" is not offered/.test(n)));
  assert.equal(lastConfig(events).model, "a");
  assert.equal(session.configChoices.length, 0);
});

test("pilihan gagal diterapkan: sesi tetap siap, pilihannya tetap disimpan untuk dicoba lagi", async (t) => {
  const { session, events } = harness({ FAKE_CONFIG_FAIL: "model" });
  t.after(() => session.close());
  session.restoreChoices([choice("model", "b", "model", "Model", "Model B")]);
  await session.start();
  assert.ok(session.isReady);
  assert.ok(events.some((e) => e.kind === "notice" && /"Model B" could not be applied .*Using "Model A"/.test(e.text)));
  assert.deepEqual(session.configChoices.map((c) => c.value), ["b"]);
});

test("data pilihan yang rusak diabaikan", async (t) => {
  const { session } = harness();
  t.after(() => session.close());
  for (const bad of [undefined, null, "x", [null, 3, {}, { id: "model" }, { id: 1, value: "b" }]]) session.restoreChoices(bad);
  await session.start();
  assert.ok(session.isReady);
  assert.equal(session.configChoices.length, 0);
});

test("mode: penggantian sementara tidak dicatat, tetapi mode yang diganti agent sendiri diikuti", async (t) => {
  const { session } = harness(STRICT);
  t.after(() => session.close());
  await session.start();
  await session.setConfigOption("mode", "plan");
  const restore = await session.setTemporaryOption("mode", "read-only");
  assert.equal((await session.prompt("config?")).response, "a/low/read-only");
  // Perubahan pengaturan lain menyamakan semua catatan, tetapi mode sementara tetap tidak ikut.
  await session.setConfigOption("model", "a");
  assert.equal(session.configChoices.find((c) => c.id === "mode")?.value, "plan");
  await restore();
  assert.equal((await session.prompt("config?")).response, "a/low/plan");
  // Pilihan pengguna di tengah penggantian sementara menang.
  const again = await session.setTemporaryOption("mode", "read-only");
  await session.setConfigOption("mode", "ask");
  await again();
  assert.equal((await session.prompt("config?")).response, "a/low/ask");
  await session.setConfigOption("mode", "plan");
  await session.prompt("keluar plan");
  assert.equal(session.configChoices.find((c) => c.id === "mode")?.value, "ask");
});

test("folder kerja hilang: pesannya menyebut folder, bukan program agent", async () => {
  const gone = join(tmpdir(), "nayaka-folder-yang-tidak-ada");
  const events: UiEvent[] = [];
  const session = new AgentSession({ command: process.execPath, args: [FAKE] }, gone, "", (e) => events.push(e));
  await session.start();
  const details = events.flatMap((e) => (e.kind === "state" && e.detail ? [e.detail] : [])).join("\n");
  assert.ok(details.includes(`Working folder not found: ${gone}`), details);
  assert.doesNotMatch(details, /ENOENT|installation|Failed to start agent/);
  assert.equal(session.isReady, false);
  assert.ok(events.some(isState("closed")));
});

test("bawaan sesi baru: model dan upaya terakhir dibawa, mode izin tidak", () => {
  const model = (v: string) => choice("model", v, "model");
  const effort = (v: string) => choice("effort", v, "thought_level");
  const mode = choice("mode", "bypass", "mode");
  const first = nextDefaults([], [model("a"), effort("high"), mode], "model");
  assert.deepEqual(first.map((c) => c.value), ["a", "high"]);
  assert.equal(nextDefaults(first, [model("a"), mode], "mode"), first);
  assert.deepEqual(nextDefaults(first, [effort("low")], "effort").map((c) => c.value), ["a", "low"]);
  assert.deepEqual(nextDefaults(first, [model("b")], "model").map((c) => c.value), ["b"], "upaya model lama tidak ikut");
});

test("prompt gagal: alasan dari data error ditampilkan, bukan hanya \"Internal error\"", async (t) => {
  const { session, events, waitFor } = harness();
  t.after(() => session.close());
  await session.start();
  await waitFor(isState("ready"));
  assert.equal((await session.prompt("kuota habis")).stopReason, "error");
  const notice = events.find((e) => e.kind === "notice" && e.level === "error") as { text: string } | undefined;
  assert.equal(notice?.text, "Prompt failed: You've hit your usage limit. Try again at Dec 27th, 2026 5:43 AM.");
});

test("errorText: bentuk error tiap agent", () => {
  const internal = RequestError.internalError;
  assert.equal(errorText(new Error("biasa")), "biasa");
  assert.equal(errorText(internal()), "Internal error");
  assert.equal(errorText(internal({ details: "ditolak" })), "ditolak");
  assert.equal(errorText(internal({ details: "rinci" }, "Umum")), "Umum (rinci)");
  assert.equal(errorText(internal({ details: "sama" }, "Pesan sama")), "Pesan sama");
  assert.equal(errorText(internal({ errorKind: "server_error" })), "Internal error (server error)");
  const resetsAt = Date.UTC(2026, 11, 27, 5, 43) / 1000;
  assert.match(errorText(internal({ errorKind: "rate_limit", rateLimit: { resetsAt } }, "Limit reached")), /^Limit reached \(available again 2\d Dec 2026, \d\d:\d\d\)$/);
  assert.equal(errorText(internal({ errorKind: "rate_limit", rateLimit: { resetsAt } }, "Limit reached, resets 5am")), "Limit reached, resets 5am");
  assert.equal(errorText(internal({ details: "x".repeat(2000) })).length, 601);
});
