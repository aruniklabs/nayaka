import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { AgentSession } from "../src/main/agent-session";
import type { UiEvent } from "../src/shared/types";

function run(args: string[], command = process.execPath): Promise<UiEvent[]> {
  const seen: UiEvent[] = [];
  const s = new AgentSession({ command, args, env: process.env }, tmpdir(), "", (e) => seen.push(e));
  void s.start().catch(() => undefined);
  return new Promise((resolve) => {
    const t = setInterval(() => {
      if (seen.some((e) => e.kind === "state" && e.state === "closed")) {
        clearInterval(t);
        resolve(seen);
      }
    }, 20);
  });
}

const closedDetail = (seen: UiEvent[]) => {
  const e = seen.find((x) => x.kind === "state" && x.state === "closed");
  return e && e.kind === "state" ? e.detail ?? "" : "";
};

test("agent yang keluar dengan kode selain 0 dilaporkan berhenti mendadak", async () => {
  assert.match(closedDetail(await run(["-e", "process.exit(3)"])), /stopped unexpectedly \(code 3\)/);
});

test("agent yang tidak bisa dijalankan ditandai berhenti supaya bisa dicoba lagi", async () => {
  assert.match(closedDetail(await run([], "/tidak/ada/program-agent")), /failed to start/);
});
