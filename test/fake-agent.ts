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
//                         Prompt koordinator dijawab "TUGAS:" + FAKE_PLAN (JSON).
//                         Prompt pembanding dijawab "PILIHAN: <FAKE_PICK>". FAKE_DELAY=<ms> menunda jawaban.
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

let authenticated = process.env.FAKE_REQUIRE_AUTH !== "1";
let cancelWaiter: (() => void) | null = null;
let model = "a";
let mcpNames: string[] = [];
let effort = "low";
let reviews = 0;
let steered = false;

const configOptions = (): acp.SessionConfigOption[] => [
  {
    id: "model", name: "Model", category: "model", type: "select", currentValue: model,
    options: [{ value: "a", name: "Model A" }, { value: "b", name: "Model B", description: "lebih pintar" }],
  },
  {
    id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: effort,
    options: [{ group: "g", name: "Tingkat", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }],
  },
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
  .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
    if (params.configId === "model") model = String(params.value);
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

    if (process.env.FAKE_ECHO) {
      if (process.env.FAKE_DELAY) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_DELAY)));
      if (text.includes("PILIHAN: <nama agent>")) {
        await say(client, sid, `${process.env.FAKE_ECHO}: membandingkan\nPILIHAN: ${process.env.FAKE_PICK ?? "tidak tahu"}`);
        return { stopReason: "end_turn" };
      }
      if (text.includes('Akhiri jawabanmu dengan baris "TUGAS:"') && process.env.FAKE_PLAN) {
        await say(client, sid, `${process.env.FAKE_ECHO}: rencana\nTUGAS:\n${process.env.FAKE_PLAN}`);
        return { stopReason: "end_turn" };
      }
      if (text.includes("KEPUTUSAN: LULUS atau")) {
        const verdicts = (process.env.FAKE_VERDICTS ?? "pass").split(",");
        const v = verdicts[Math.min(reviews++, verdicts.length - 1)];
        await say(client, sid, `${process.env.FAKE_ECHO}: periksa ${reviews}\nKEPUTUSAN: ${v === "fix" ? "PERLU PERBAIKAN" : "LULUS"}`);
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

    if (text === "minta izin") {
      await client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Tulis file", kind: "edit", status: "pending" },
      });
      const res = await client.request(acp.methods.client.session.requestPermission, {
        sessionId: sid,
        toolCall: { toolCallId: "t1", title: "Tulis file" },
        options: [
          { optionId: "ok", name: "Izinkan", kind: "allow_once" },
          { optionId: "no", name: "Tolak", kind: "reject_once" },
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
