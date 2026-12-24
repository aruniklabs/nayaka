import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { compareVersions, installAgent, npmName, parseRegistry, pickMethod, platformTarget, type RegistryAgent } from "../src/main/acp-registry";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

test("isi registry diperiksa; entri yang tidak aman atau tidak lengkap dilewati", () => {
  const list = parseRegistry(JSON.stringify({
    version: "1.0.0",
    agents: [
      { id: "qwen-code", name: "Qwen Code", version: "0.29.7", description: "Qwen", distribution: { npx: { package: "@qwen-code/qwen-code@0.29.7", args: ["--acp"] } } },
      { id: "kiro", name: "Kiro CLI", version: "3.10.0", description: "", distribution: { binary: { "linux-x86_64": { archive: "https://x.dev/k.tar.gz", cmd: "./kiro", args: ["acp"] } } } },
      { id: "Bad ID", name: "x", version: "1.0.0", distribution: { npx: { package: "a@1.0.0" } } },
      { id: "http", name: "x", version: "1.0.0", distribution: { binary: { "linux-x86_64": { archive: "http://x/a.zip", cmd: "a" } } } },
      { id: "nover", name: "x", version: "1.0.0", distribution: { npx: { package: "paket-tanpa-versi" } } },
    ],
  }));
  assert.deepEqual(list.map((a) => a.id), ["kiro", "qwen-code"]);
  assert.equal(platformTarget("win32", "x64"), "windows-x86_64");
  assert.equal(platformTarget("darwin", "arm64"), "darwin-aarch64");
  assert.equal(pickMethod(list[0], "linux-x86_64"), "binary");
  assert.equal(pickMethod(list[0], "windows-x86_64"), null);
  assert.equal(pickMethod(list[1], "windows-x86_64"), "npx");
  assert.equal(npmName("@qwen-code/qwen-code@0.29.7"), "@qwen-code/qwen-code");
  assert.equal(npmName("paket@1.2.3"), "paket");
  assert.ok(compareVersions("1.10.0", "1.9.9") > 0);
  assert.ok(compareVersions("1.9.0", "1.9.0-preview.2") > 0);
  assert.equal(compareVersions("2.0.0", "v2.0.0"), 0);
});

function binaryAgent(archive: string, cmd: string, digest?: string): RegistryAgent {
  return {
    id: "contoh", name: "Contoh", version: "1.0.0", description: "",
    distribution: { binary: { "linux-x86_64": { archive, cmd, args: ["acp"], env: { A: "1" }, ...(digest ? { sha256: digest } : {}) } } },
  };
}

test("pasang binary dari zip: SHA-256 dicek, program dicari di arsip, versi lama diganti", async () => {
  const tools = mkdtempSync(join(tmpdir(), "tools-"));
  const zip = Buffer.from(zipSync({ "bin/agent": strToU8("#!/bin/sh\necho hai\n") }));
  const agent = binaryAgent("https://x.dev/agent.zip", "./bin/agent", sha(zip));
  const r = await installAgent(agent, { toolsDir: tools, target: "linux-x86_64", get: async () => zip });
  assert.equal(r.command, join(tools, "contoh", "1.0.0", "bin", "agent"));
  assert.deepEqual(r.args, ["acp"]);
  assert.deepEqual(r.env, { A: "1" });
  assert.ok(existsSync(r.command));
  await assert.rejects(installAgent(binaryAgent("https://x.dev/agent.zip", "./bin/agent", "0".repeat(64)), { toolsDir: tools, target: "linux-x86_64", get: async () => zip }), /SHA-256/);
  assert.ok(existsSync(r.command), "pemasangan gagal tidak merusak versi yang sudah ada");
  const evil = Buffer.from(zipSync({ "../../keluar.txt": strToU8("x") }));
  await assert.rejects(installAgent(binaryAgent("https://x.dev/e.zip", "./a"), { toolsDir: tools, target: "linux-x86_64", get: async () => evil }), /is outside the agent folder/);
  await assert.rejects(installAgent(binaryAgent("https://x.dev/agent.zip", "./tidak-ada"), { toolsDir: tools, target: "linux-x86_64", get: async () => zip }), /was not found/);
});

test("pasang binary dari tar.gz dan program tunggal", async (t) => {
  if (process.platform === "win32") return t.skip("butuh tar dari sistem");
  const tools = mkdtempSync(join(tmpdir(), "tools-"));
  const src = mkdtempSync(join(tmpdir(), "src-"));
  mkdirSync(join(src, "pkg", "bin"), { recursive: true });
  writeFileSync(join(src, "pkg", "bin", "kiro"), "#!/bin/sh\n");
  execFileSync("tar", ["-czf", join(src, "a.tar.gz"), "-C", src, "pkg"]);
  const tgz = readFileSync(join(src, "a.tar.gz"));
  const r = await installAgent(binaryAgent("https://x.dev/a.tar.gz", "./pkg/bin/kiro"), { toolsDir: tools, target: "linux-x86_64", get: async () => tgz });
  assert.ok(existsSync(r.command));
  const raw = await installAgent(binaryAgent("https://x.dev/download/agent-linux", "./agent"), { toolsDir: tools, target: "linux-x86_64", get: async () => Buffer.from("#!/bin/sh\n") });
  assert.equal(readFileSync(raw.command, "utf8"), "#!/bin/sh\n");
});

test("pasang lewat npm: program paket dicari dari field bin; file JavaScript dijalankan dengan Node bawaan", async () => {
  const tools = mkdtempSync(join(tmpdir(), "tools-"));
  const agent: RegistryAgent = { id: "qwen-code", name: "Qwen Code", version: "0.29.7", description: "", distribution: { npx: { package: "@qwen-code/qwen-code@0.29.7", args: ["--acp"] } } };
  let called: string[] = [];
  const r = await installAgent(agent, {
    toolsDir: tools,
    target: "windows-x86_64",
    runNpm: async (args, cwd) => {
      called = args;
      const dir = join(cwd, "node_modules", "@qwen-code", "qwen-code");
      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@qwen-code/qwen-code", bin: { qwen: "dist/cli.js" } }));
      writeFileSync(join(dir, "dist", "cli.js"), "#!/usr/bin/env node\n");
    },
  });
  assert.ok(called.includes("@qwen-code/qwen-code@0.29.7"));
  assert.equal(r.runtime, "node");
  assert.equal(r.command, join(tools, "qwen-code", "0.29.7", "node_modules", "@qwen-code", "qwen-code", "dist", "cli.js"));
  assert.ok(existsSync(r.command));
  assert.deepEqual(r.args, ["--acp"]);
});
