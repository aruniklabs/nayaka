// Agent palsu yang berbicara ACP sungguhan lewat stdio. Dipakai untuk mengetes
// AgentSession tanpa login ke Claude, Codex, atau Gemini.
//   FAKE_REQUIRE_AUTH=1 → session/new menolak sampai `authenticate` dipanggil.
//   FAKE_PROMPT_AUTH=1  → sesi dibuat, tapi setiap prompt ditolak karena belum login.
//   FAKE_MODES_ONLY=1   → agent hanya mengirim "modes" (tanpa configOptions).
//   Setiap prompt mengirim usage_update.
//   Prompt "minta izin" → agent meminta izin lalu melaporkan hasilnya.
//   Prompt "tunggu"     → agent menunggu sampai dibatalkan.
//   Prompt "lampiran?"  → agent menyebut jenis blok yang diterima (mis. "text,image,resource_link").
//   FAKE_PROMPT_CAPS=1  → agent menerima gambar dan isi file (promptCapabilities).
//   FAKE_STEER=1        → agent menerima _session/steering selama prompt "tunggu".
//   FAKE_LOAD=1         → agent mendukung session/load untuk sesi "lama-1".
//   FAKE_ECHO=<nama>    → agent menjawab "<nama>:" lalu seluruh teks prompt (untuk tes grup).
//                         Prompt pemeriksaan dijawab dengan keputusan dari FAKE_VERDICTS (mis. "fix,pass"), urut.
//                         Prompt koordinator dijawab "TASKS:" + FAKE_PLAN (JSON).
//                         Prompt pembanding dijawab "CHOICE: <FAKE_PICK>". FAKE_DELAY=<ms> menunda jawaban.
//   FAKE_CANCEL=ignore  → agent mengabaikan cancel: tool diselesaikan dan giliran berakhir end_turn.
//   FAKE_CANCEL=late    → agent menjawab cancel terlambat (FAKE_CANCEL_MS, default 500 ms).
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

let authenticated = process.env.FAKE_REQUIRE_AUTH !== "1";
let cancelWaiter: (() => void) | null = null;
let model = "a";
let mcpNames: string[] = [];
let effort = "low";
let reviews = 0;
let steered = false;

// FAKE_MODELS=a        → hanya model itu yang ditawarkan.  FAKE_STRICT=1 → upaya "high" hanya ada di model b, dan ganti model mengulang upaya.
// FAKE_MODE_OPTION=1   → ada pengaturan mode: ask, plan, read-only.  FAKE_CONFIG_FAIL=<id> → mengubah pengaturan itu ditolak.
// FAKE_CONFIG_DELAY=ms → jawaban perubahan pengaturan ditunda.
// Prompt berisi "config?" dijawab "<model>/<upaya>/<mode>"; "keluar plan" → agent sendiri mengganti mode ke ask.
let mode = "ask";
const strict = process.env.FAKE_STRICT === "1";
const configOptions = (): acp.SessionConfigOption[] => [
  {
    id: "model", name: "Model", category: "model", type: "select", currentValue: model,
    options: [{ value: "a", name: "Model A" }, { value: "b", name: "Model B", description: "lebih pintar" }].filter((o) => (process.env.FAKE_MODELS ?? "a,b").split(",").includes(o.value)),
  },
  {
    id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: effort,
    options: [{ group: "g", name: "Tingkat", options: [{ value: "low", name: "Low" }, ...(strict && model !== "b" ? [] : [{ value: "high", name: "High" }])] }],
  },
  ...(process.env.FAKE_MODE_OPTION === "1"
    ? [{
        id: "mode", name: "Mode", category: "mode", type: "select" as const, currentValue: mode,
        options: [{ value: "ask", name: "Ask" }, { value: "plan", name: "Plan" }, { value: "read-only", name: "Read only" }],
      }]
    : []),
];

const say = (client: acp.AgentContext, sessionId: string, text: string) =>
  client.notify(acp.methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  });

acp
  .agent({ name: "fake-agent" })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      mcpCapabilities: { http: true, sse: false },
      ...(process.env.FAKE_PROMPT_CAPS === "1" ? { promptCapabilities: { image: true, embeddedContext: true } } : {}),
      ...(process.env.FAKE_LOAD === "1" ? { loadSession: true } : {}),
    },
    authMethods: [{ id: "fake-login", name: "Login palsu" }],
    ...(process.env.FAKE_STEER === "1" ? { _meta: { steering: { supported: true } } } : {}),
  }))
  .onRequest(acp.methods.agent.authenticate, () => {
    authenticated = true;
    return {};
  })
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    if (!authenticated) throw acp.RequestError.authRequired();
    mcpNames = params.mcpServers.map((m) => m.name);
    const failed = process.env.FAKE_FAILED_MCP;
    if (failed && mcpNames.includes(failed)) {
      throw acp.RequestError.internalError({ details: `mcp-client(${failed}): initial connection or tool synchronization failed` });
    }
    if (process.env.FAKE_MODES_ONLY === "1") {
      return {
        sessionId: "sesi-1",
        modes: { currentModeId: "ask", availableModes: [{ id: "ask", name: "Tanya" }, { id: "plan", name: "Rencana" }] },
      };
    }
    return { sessionId: "sesi-1", configOptions: configOptions() };
  })
  .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
    if (params.sessionId !== "lama-1") throw new Error("Session not found");
    // Agent memutar ulang percakapan lama sebagai notifikasi.
    await say(client, params.sessionId, "PUTAR ULANG");
    return { configOptions: configOptions() };
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async ({ params }) => {
    if (process.env.FAKE_CONFIG_DELAY) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_CONFIG_DELAY)));
    if (process.env.FAKE_CONFIG_FAIL === params.configId) throw acp.RequestError.internalError({ details: "ditolak" });
    if (params.configId === "model") {
      model = String(params.value);
      if (strict) effort = "low";
    }
    if (params.configId === "mode") mode = String(params.value);
    if (params.configId === "effort") effort = String(params.value);
    return { configOptions: configOptions() };
  })
  .onRequest(acp.methods.agent.session.setMode, async ({ params, client }) => {
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: params.modeId },
    });
    return {};
  })
  .onRequest("_session/steering", (raw: unknown) => raw as { sessionId: string; prompt: { text: string }[] }, async ({ params, client }) => {
    // Hanya selama "tunggu": sisipan dijawab di giliran yang sama, lalu giliran selesai.
    if (!cancelWaiter) return { outcome: "promptRequired" };
    steered = true;
    await say(client, params.sessionId, `sisipan: ${params.prompt[0].text}`);
    cancelWaiter();
    return { outcome: "injected" };
  })
  .onNotification(acp.methods.agent.session.cancel, () => {
    cancelWaiter?.();
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
    const sid = params.sessionId;

    if (process.env.FAKE_PROMPT_AUTH === "1") throw acp.RequestError.authRequired();

    if (text.includes("kuota habis")) throw acp.RequestError.internalError({ message: "You've hit your usage limit. Try again at Dec 27th, 2026 5:43 AM.", codexErrorInfo: "usageLimitExceeded" });
    if (text.includes("config?")) {
      await say(client, sid, `${model}/${effort}/${mode}`);
      return { stopReason: "end_turn" };
    }
    if (text === "keluar plan") {
      mode = "ask";
      await client.notify(acp.methods.client.session.update, { sessionId: sid, update: { sessionUpdate: "config_option_update", configOptions: configOptions() } });
      return { stopReason: "end_turn" };
    }

    if (process.env.FAKE_ECHO) {
      if (process.env.FAKE_DELAY) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_DELAY)));
      if (text.includes("CHOICE: <agent name>")) {
        await say(client, sid, `${process.env.FAKE_ECHO}: membandingkan\nCHOICE: ${process.env.FAKE_PICK ?? "tidak tahu"}`);
        return { stopReason: "end_turn" };
      }
      if (text.includes('End your answer with a "TASKS:" line') && process.env.FAKE_PLAN) {
        await say(client, sid, `${process.env.FAKE_ECHO}: rencana\nTASKS:\n${process.env.FAKE_PLAN}`);
        return { stopReason: "end_turn" };
      }
      if (text.includes("DECISION: PASS or")) {
        const verdicts = (process.env.FAKE_VERDICTS ?? "pass").split(",");
        const v = verdicts[Math.min(reviews++, verdicts.length - 1)];
        await say(client, sid, `${process.env.FAKE_ECHO}: periksa ${reviews}\nDECISION: ${v === "fix" ? "NEEDS FIXES" : "PASS"}`);
      } else {
        await say(client, sid, `${process.env.FAKE_ECHO}: ${text}`);
      }
      return { stopReason: "end_turn" };
    }

    if (process.env.FAKE_CHECK_MEMORY === "1") {
      await say(client, sid, text.includes("Keputusan proyek: gunakan D1.") ? "ada riwayat|" : "tanpa riwayat|");
      return { stopReason: "end_turn" };
    }

    if (text === "token?") {
      await say(client, sid, "ok");
      return {
        stopReason: "end_turn",
        usage: { totalTokens: 1500, inputTokens: 1000, outputTokens: 300, thoughtTokens: 50, cachedReadTokens: 150 },
      } as acp.PromptResponse;
    }

    if (text === "lampiran?") {
      await say(client, sid, params.prompt.map((b) => b.type).join(","));
      return { stopReason: "end_turn" };
    }

    if (text === "mcp?") {
      await say(client, sid, mcpNames.join(","));
      return { stopReason: "end_turn" };
    }

    if (text === "kerja lalu tunggu") {
      await client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: { sessionUpdate: "tool_call", toolCallId: "k1", title: "Edit src/login.ts", kind: "edit", status: "in_progress" },
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: { sessionUpdate: "tool_call_update", toolCallId: "k1", status: "completed" },
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: { sessionUpdate: "tool_call", toolCallId: "k2", title: "Jalankan npm test", kind: "execute", status: "in_progress" },
      });
      await say(client, sid, "Validasi sudah ditambah, sekarang menjalankan tes");
      await new Promise<void>((resolve) => (cancelWaiter = resolve));
      cancelWaiter = null;
      // Agent yang mengabaikan cancel: tidak pernah menjawab prompt, tool k2 tetap terbuka.
      if (process.env.FAKE_CANCEL === "ignore") await new Promise<void>(() => undefined);
      // Agent yang menjawab cancel terlambat: masih membuka tool baru sebelum menjawab cancelled.
      if (process.env.FAKE_CANCEL === "late") {
        await new Promise((r) => setTimeout(r, Number(process.env.FAKE_CANCEL_MS ?? 500)));
        await client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", toolCallId: "k3", title: "Sisa pekerjaan", kind: "execute", status: "in_progress" },
        });
      }
      return { stopReason: "cancelled" };
    }

    if (text === "tunggu") {
      steered = false;
      await new Promise<void>((resolve) => (cancelWaiter = resolve));
      cancelWaiter = null;
      return { stopReason: steered ? "end_turn" : "cancelled" };
    }

    await client.notify(acp.methods.client.session.update, {
      sessionId: sid,
      update: { sessionUpdate: "usage_update", used: 1200, size: 200000, cost: { amount: 0.01, currency: "USD" } },
    });
    await say(client, sid, "Halo ");
    await say(client, sid, "dunia");

    if (text.startsWith("minta izin")) {
      await client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Tulis file", kind: "edit", status: "pending" },
      });
      const res = await client.request(acp.methods.client.session.requestPermission, {
        sessionId: sid,
        toolCall: { toolCallId: "t1", title: "Tulis file", ...(text.endsWith("keluar rencana") ? { kind: "switch_mode" as const } : {}) },
        options: [
          ...(text.endsWith("dengan pilihan") ? [{ optionId: "ok2", name: "Allow the other", kind: "allow_once" as const }] : []),
          { optionId: "ok", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Deny", kind: "reject_once" },
        ],
      });
      const chosen = res.outcome.outcome === "selected" ? res.outcome.optionId : "cancelled";
      await say(client, sid, ` | izin:${chosen}`);
    }
    return { stopReason: "end_turn" };
  })
  .connect(
    acp.ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    ),
  );
