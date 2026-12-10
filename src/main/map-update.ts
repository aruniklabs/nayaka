import type { SessionUpdate, ContentBlock, SessionConfigOption, SessionModeState } from "@agentclientprotocol/sdk";
import type { ConfigOptionView, UiEvent } from "../shared/types";

/** Id buatan untuk agent lama yang hanya mengirim "modes", bukan configOptions. */
export const MODE_OPTION_ID = "__mode";

function textOf(content: ContentBlock): string {
  if (content.type === "text") return content.text;
  return `[${content.type}]`;
}

/** Mengubah configOptions ACP menjadi bentuk sederhana untuk tampilan (grup diratakan). */
export function toConfigViews(options: SessionConfigOption[]): ConfigOptionView[] {
  return options.map((o) => {
    const base = {
      id: o.id,
      name: o.name,
      description: o.description ?? undefined,
      category: o.category ?? undefined,
    };
    if (o.type === "boolean") return { ...base, type: "boolean", currentValue: o.currentValue, options: [] };
    const flat: ConfigOptionView["options"] = [];
    for (const item of o.options) {
      if ("group" in item) {
        for (const opt of item.options) flat.push({ value: opt.value, name: opt.name, description: opt.description ?? undefined, group: item.name });
      } else {
        flat.push({ value: item.value, name: item.name, description: item.description ?? undefined });
      }
    }
    return { ...base, type: "select", currentValue: o.currentValue, options: flat };
  });
}

/** Agent yang belum memakai configOptions tetap bisa ganti mode lewat "modes". */
export function modesToConfigView(modes: SessionModeState): ConfigOptionView {
  return {
    id: MODE_OPTION_ID,
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: modes.currentModeId,
    options: modes.availableModes.map((m) => ({ value: m.id, name: m.name, description: m.description ?? undefined })),
  };
}

/**
 * Menerjemahkan satu `session/update` ACP menjadi event untuk tampilan.
 * Mengembalikan null untuk jenis update yang belum ditampilkan.
 */
export function mapUpdate(update: SessionUpdate): UiEvent | null {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return { kind: "message", role: "agent", text: textOf(update.content) };
    case "agent_thought_chunk":
      return { kind: "message", role: "thought", text: textOf(update.content) };
    case "user_message_chunk":
      return { kind: "message", role: "user", text: textOf(update.content) };
    case "tool_call":
      return {
        kind: "tool",
        toolCallId: update.toolCallId,
        title: update.title,
        status: update.status ?? undefined,
        toolKind: update.kind ?? undefined,
      };
    case "tool_call_update":
      return {
        kind: "tool",
        toolCallId: update.toolCallId,
        title: update.title ?? undefined,
        status: update.status ?? undefined,
        toolKind: update.kind ?? undefined,
      };
    case "plan":
      return {
        kind: "plan",
        entries: update.entries.map((e) => ({ content: e.content, status: e.status })),
      };
    case "config_option_update":
      return { kind: "config", options: toConfigViews(update.configOptions) };
    case "available_commands_update":
      return {
        kind: "commands",
        commands: update.availableCommands.map((c) => ({ name: c.name, description: c.description, ...(c.input?.hint ? { hint: c.input.hint } : {}) })),
      };
    case "usage_update":
      return {
        kind: "usage",
        usage: {
          used: update.used,
          size: update.size,
          cost: update.cost ? { amount: update.cost.amount, currency: update.cost.currency } : undefined,
        },
      };
    default:
      return null;
  }
}
