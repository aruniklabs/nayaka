import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MANAGED_MARKER, Registry, readSkillMeta, type SecretBox } from "../src/main/registry";
import { discoverExtensions } from "../src/main/extension-inventory";
import { loginShellPath, resolveCommand, terminalShell } from "../src/main/command";
import { findOnPath } from "../src/main/agents";

// Enkripsi tiruan untuk tes: membalik string dan memberi awalan, supaya terlihat nilai asli tidak tersimpan.
const fakeBox: SecretBox = {
  available: () => true,
  encrypt: (s) => "X" + [...s].reverse().join(""),
  decrypt: (s) => [...s.slice(1)].reverse().join(""),
};

function setup(secrets: SecretBox = fakeBox) {
  const base = mkdtempSync(join(tmpdir(), "reg-"));
  const home = join(base, "home");
  mkdirSync(home);
  const reg = new Registry({ dataDir: join(base, "data"), secrets, home, env: {} });
  return { base, home, reg, dataDir: join(base, "data") };
}

test("tambah MCP stdio: rahasia terenkripsi di file, tidak ikut ke tampilan, terbuka untuk agent", () => {
  const { reg, dataDir } = setup();
  const v = reg.addMcp({ name: "github", transport: "stdio", command: "npx", args: ["-y", "server-github"], env: { TOKEN: "rahasia123" } });
  assert.deepEqual(v.envKeys, ["TOKEN"]);
  assert.equal(JSON.stringify(reg.view()).includes("rahasia123"), false);
  assert.equal(readFileSync(join(dataDir, "registry.json"), "utf8").includes("rahasia123"), false);
  assert.deepEqual(reg.mcpFor("claude")[0].env, { TOKEN: "rahasia123" });
});

test("impor JSON format mcpServers (perintah dan URL), dan menolak nama ganda tanpa impor setengah jadi", () => {
  const { reg } = setup();
  const names = reg.importJson(JSON.stringify({
    mcpServers: {
      fs: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "C:\\\\data"] },
      web: { type: "http", url: "https://contoh.test/mcp", headers: { Authorization: "Bearer abc" } },
    },
  }));
  assert.deepEqual(names, ["fs", "web"]);
  assert.equal(reg.view().mcpServers[1].transport, "http");
  assert.throws(() => reg.importJson(JSON.stringify({ baru: { command: "x" }, fs: { command: "y" } })), /already exists/);
  assert.equal(reg.view().mcpServers.length, 2);
  assert.throws(() => reg.importJson("bukan json"), /JSON/);
  assert.throws(() => reg.importJson(JSON.stringify({ aneh: { foo: 1 } })), /command.*url/);
});

test("toggle per agent menentukan server yang dikirim", () => {
  const { reg } = setup();
  const v = reg.addMcp({ name: "a", transport: "http", url: "https://a.test/mcp" });
  reg.setMcpAgents(v.id, { codex: false });
  assert.equal(reg.mcpFor("claude").length, 1);
  assert.equal(reg.mcpFor("codex").length, 0);
  assert.throws(() => reg.addMcp({ name: "b", transport: "http", url: "file:///etc/passwd" }), /http or https/);
});

test("skill dipasang ke folder tiap agent dengan penanda, dilepas saat dimatikan, skill milik user tidak ditimpa", () => {
  const { base, home, reg } = setup();
  const src = join(base, "skill-src");
  mkdirSync(src);
  writeFileSync(join(src, "SKILL.md"), "---\nname: nota-pdf\ndescription: Membuat nota PDF\n---\nIsi skill\n");
  // User sudah punya skill bernama sama di Antigravity CLI
  mkdirSync(join(home, ".gemini", "antigravity-cli", "skills", "nota-pdf"), { recursive: true });
  writeFileSync(join(home, ".gemini", "antigravity-cli", "skills", "nota-pdf", "SKILL.md"), "punya user\n");

  const v = reg.addSkill(src);
  assert.equal(v.description, "Membuat nota PDF");
  assert.deepEqual(v.blockedFor, ["antigravity"]);
  assert.ok(existsSync(join(home, ".claude", "skills", "nota-pdf", MANAGED_MARKER)));
  assert.ok(existsSync(join(home, ".codex", "skills", "nota-pdf", "SKILL.md")));
  assert.equal(readFileSync(join(home, ".gemini", "antigravity-cli", "skills", "nota-pdf", "SKILL.md"), "utf8"), "punya user\n");

  reg.setSkillAgents("nota-pdf", { claude: false });
  assert.ok(!existsSync(join(home, ".claude", "skills", "nota-pdf")));
  reg.removeSkill("nota-pdf");
  assert.ok(!existsSync(join(home, ".codex", "skills", "nota-pdf")));
  assert.ok(existsSync(join(home, ".gemini", "antigravity-cli", "skills", "nota-pdf", "SKILL.md")), "skill milik user tetap ada");
});

test("CODEX_HOME dipakai untuk folder skill Codex", () => {
  const base = mkdtempSync(join(tmpdir(), "reg-"));
  const reg = new Registry({ dataDir: join(base, "d"), secrets: fakeBox, home: join(base, "h"), env: { CODEX_HOME: join(base, "ch") } });
  assert.equal(reg.skillDir("codex"), join(base, "ch", "skills"));
});

test("folder tanpa SKILL.md ditolak; frontmatter dibaca", () => {
  const { base, reg } = setup();
  assert.throws(() => reg.addSkill(base), /SKILL\.md/);
  assert.deepEqual(readSkillMeta("---\r\nname: 'abc'\r\ndescription: Hai\r\n---\r\n"), { name: "abc", description: "Hai" });
});

test("resolveCommand: cari di PATH, path absolut, dan tolak path relatif", () => {
  const files = new Set(["/usr/bin/uvx", "/opt/tool"]);
  const has = (p: string) => files.has(p);
  assert.deepEqual(resolveCommand("uvx", ["a"], { PATH: "/bin:/usr/bin" }, "linux", has), { command: "/usr/bin/uvx", args: ["a"] });
  assert.deepEqual(resolveCommand("/opt/tool", [], {}, "linux", has), { command: "/opt/tool", args: [] });
  assert.throws(() => resolveCommand("./tool", [], {}, "linux", has), /not a relative path/);
  assert.throws(() => resolveCommand("tidakada", [], { PATH: "/bin" }, "linux", has), /not found/);
});

test("resolveCommand di Windows: npx.cmd diganti node.exe + npx-cli.js", () => {
  const files = new Set([
    "C:\\Program Files\\nodejs\\npx.cmd",
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js",
    "C:\\Tools\\lain.bat",
  ].map((f) => f.toLowerCase()));
  const has = (p: string) => files.has(p.toLowerCase()); // sistem file Windows tidak peka huruf besar/kecil
  const env = { Path: "C:\\Windows;C:\\Program Files\\nodejs;C:\\Tools", PATHEXT: ".EXE;.CMD;.BAT" };
  assert.deepEqual(resolveCommand("npx", ["-y", "srv"], env, "win32", has), {
    command: "C:\\Program Files\\nodejs\\node.exe",
    args: ["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js", "-y", "srv"],
  });
  const bat = resolveCommand("lain", [], env, "win32", has);
  assert.equal(bat.command.toLowerCase(), "c:\\tools\\lain.bat");
  assert.match(bat.warning ?? "", /\.cmd\/\.bat/);
});

test("session terminal uses the usual shell of each system", () => {
  assert.deepEqual(terminalShell({ SHELL: "/bin/zsh" }, "win32"), { command: "powershell.exe", args: [] });
  assert.deepEqual(terminalShell({}, "darwin"), { command: "/bin/zsh", args: ["-l"] });
  assert.deepEqual(terminalShell({ SHELL: "/usr/bin/fish" }, "linux"), { command: "/usr/bin/fish", args: [] });
});

test("on macOS the PATH from the login shell is added, and a broken shell setup does not block startup", { skip: process.platform === "win32" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const env = { HOME: home, SHELL: "/bin/sh", PATH: "/usr/bin:/bin:/only/app" };
  writeFileSync(join(home, ".profile"), "echo welcome\nPATH=/opt/tools/bin:$PATH\nexport PATH\n");
  const found = (await loginShellPath(env, "darwin"))!.split(":");
  assert.equal(found[0], "/opt/tools/bin");
  assert.ok(found.includes("/only/app"));
  assert.equal(new Set(found).size, found.length);
  assert.equal(await loginShellPath(env, "linux"), null);
  assert.equal(await loginShellPath({ ...env, TERM: "xterm" }, "darwin"), null);
  writeFileSync(join(home, ".profile"), "while :; do :; done\n");
  assert.equal(await loginShellPath(env, "darwin", 300), null);
});

test("inventaris membaca metadata dari agen dan proyek tanpa menyalin rahasia atau skill yang sudah dikelola", () => {
  const { base, home, reg } = setup();
  const project = join(base, "workspace");
  const fixture = (dir: string, file: string, contents: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), contents);
  };
  const claudeHome = join(home, ".claude");
  const codexHome = join(home, ".codex");
  const antigravityHome = join(home, ".gemini", "antigravity-cli");
  const opencodeHome = join(home, ".config", "opencode");
  const claudeSettings = join(home, ".claude.json");
  const shared = join(base, "shared");
  fixture(shared, "SKILL.md", "---\nname: cloudflare\n---\n");
  reg.addSkill(shared);
  fixture(home, ".claude.json", JSON.stringify({ mcpServers: { docs: { url: "https://test.invalid/mcp?token=internal-value" } } }));
  fixture(project, ".mcp.json", JSON.stringify({ mcpServers: { projectDocs: { command: "tool", args: ["internal-value"] } } }));
  fixture(codexHome, "config.toml", '[mcp_servers."local.tools"]\ncommand = "tool"\nenabled = false\n[mcp_servers."local.tools".env]\nTOKEN = "internal-value"\n');
  fixture(join(codexHome, "skills", ".system", "built-in"), "SKILL.md", "---\nname: built-in\n---\n");
  fixture(join(home, ".gemini", "config"), "mcp_config.json", '{ // komentar lokal\n "mcpServers": {"agyServer": {"serverUrl": "https://test.invalid/", "disabled": true}},\n}');
  fixture(join(home, ".gemini", "config", "skills", "review"), "SKILL.md", "---\nname: review\n---\n");
  fixture(join(antigravityHome, "plugins", "kit"), "plugin.json", '{"name": "kit"}');
  fixture(join(antigravityHome, "plugins", "kit"), "mcp_config.json", JSON.stringify({ mcpServers: { kitTools: { command: "tool", env: { KEY: "internal-value" } } } }));
  fixture(join(project, ".agents"), "mcp_config.json", JSON.stringify({ mcpServers: { localAgy: { command: "tool" } } }));
  fixture(opencodeHome, "opencode.jsonc", '{ // komentar\n "mcp": {"ocTools": {"type": "local", "command": ["tool", "internal-value"], "enabled": false}},\n}');
  fixture(join(opencodeHome, "skills", "oc-skill"), "SKILL.md", "---\nname: oc-skill\n---\n");
  fixture(project, "opencode.json", JSON.stringify({ mcp: { ocProject: { type: "remote", url: "https://test.invalid/?k=internal-value" } } }));
  fixture(join(project, ".agents", "skills", "work"), "SKILL.md", "---\nname: work\n---\n");

  const inventory = discoverExtensions({ claudeHome, claudeSettings, codexHome, antigravityHome, opencodeHome, project, managedSkills: new Set(["cloudflare"]) });
  assert.deepEqual(inventory.unreadable, []);
  assert.deepEqual(inventory.mcpServers.map(({ agent, name, enabled, source }) => [agent, name, enabled, source]), [
    ["antigravity", "agyServer", false, "Personal"],
    ["claude", "docs", true, "Personal"],
    ["antigravity", "kitTools", true, "kit"],
    ["codex", "local.tools", false, "Personal"],
    ["antigravity", "localAgy", true, "Project"],
    ["opencode", "ocProject", true, "Project"],
    ["opencode", "ocTools", false, "Personal"],
    ["claude", "projectDocs", true, "Project"],
  ]);
  assert.deepEqual(inventory.skills.map(({ name, agent, enabled }) => [name, agent, enabled]), [
    ["built-in", "codex", true],
    ["oc-skill", "opencode", true],
    ["review", "antigravity", true],
    ["work", "codex", true],
    ["work", "antigravity", true],
  ]);
  assert.deepEqual(reg.view().skills[0].installedFor, ["claude", "codex", "antigravity", "opencode"]);
  assert.ok(!JSON.stringify(inventory).includes("internal-value"));
});

test("data lama Gemini CLI dipindah ke Antigravity CLI: pilihan, salinan skill bertanda dilepas, skill dipasang ulang", () => {
  const base = mkdtempSync(join(tmpdir(), "reg-"));
  const home = join(base, "home");
  const dataDir = join(base, "data");
  mkdirSync(join(dataDir, "skills", "nota-pdf"), { recursive: true });
  writeFileSync(join(dataDir, "skills", "nota-pdf", "SKILL.md"), "---\nname: nota-pdf\n---\n");
  const legacy = join(home, ".gemini", "skills", "nota-pdf");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "SKILL.md"), "lama\n");
  writeFileSync(join(legacy, MANAGED_MARKER), "");
  const own = join(home, ".gemini", "skills", "milik-user");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "SKILL.md"), "punya user\n");
  writeFileSync(join(dataDir, "registry.json"), JSON.stringify({
    version: 1,
    mcpServers: [{ id: "m1", name: "docs", transport: "http", url: "https://test.invalid/", headers: {}, agents: { claude: true, codex: false, gemini: true } }],
    skills: [{ name: "nota-pdf", description: "", agents: { claude: false, codex: false, gemini: true } }],
  }));

  const reg = new Registry({ dataDir, secrets: fakeBox, home, env: {} });
  assert.deepEqual(reg.view().mcpServers[0].agents, { claude: true, codex: false, antigravity: true, opencode: false });
  assert.equal(reg.mcpFor("antigravity").length, 1);
  assert.ok(!existsSync(legacy), "salinan lama yang bertanda dilepas");
  assert.ok(existsSync(join(own, "SKILL.md")), "skill milik user tidak disentuh");
  assert.ok(existsSync(join(home, ".gemini", "antigravity-cli", "skills", "nota-pdf", MANAGED_MARKER)));
  assert.ok(!readFileSync(join(dataDir, "registry.json"), "utf8").includes("gemini"));
});

test("findOnPath: AGY_PATH, PATH, lalu folder pemasangan umum", () => {
  const files = new Set(["/custom/agy", "/usr/bin/agy", "/home/u/.local/bin/agy"]);
  const has = (p: string) => files.has(p);
  assert.equal(findOnPath("agy", "AGY_PATH", { AGY_PATH: "/custom/agy", PATH: "/usr/bin" }, "linux", has, "/home/u"), "/custom/agy");
  assert.equal(findOnPath("agy", "AGY_PATH", { AGY_PATH: "/salah/agy" }, "linux", has, "/home/u"), null);
  assert.equal(findOnPath("agy", "AGY_PATH", { PATH: "/usr/bin" }, "linux", has, "/home/u"), "/usr/bin/agy");
  assert.equal(findOnPath("agy", "AGY_PATH", { PATH: "/kosong" }, "linux", has, "/home/u"), "/home/u/.local/bin/agy");
  assert.equal(findOnPath("agy", "AGY_PATH", { PATH: "/kosong" }, "linux", () => false, "/home/u"), null);
  const win = "C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe";
  assert.equal(findOnPath("agy", "AGY_PATH", { Path: "C:\\kosong", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "win32", (p) => p === win, "C:\\Users\\u"), win);
});

test("folder skill OpenCode ada di ~/.config/opencode/skills", () => {
  const { home, reg } = setup();
  assert.equal(reg.skillDir("opencode"), join(home, ".config", "opencode", "skills"));
});

test("findOnPath OpenCode: folder ~/.opencode/bin dicek kalau tidak ada di PATH", () => {
  const has = (p: string) => p === "/home/u/.opencode/bin/opencode";
  assert.equal(findOnPath("opencode", "OPENCODE_PATH", { PATH: "/kosong" }, "linux", has, "/home/u"), "/home/u/.opencode/bin/opencode");
});

test("locked keyring rejects secrets but permits ordinary servers and legacy reads", () => {
  const secrets = { ...fakeBox, available: () => false };
  const { reg, dataDir, home } = setup(secrets);
  const file = join(dataDir, "registry.json");
  const input = { name: "local", transport: "stdio" as const, command: "demo" };
  assert.throws(() => reg.addMcp({ ...input, env: { TOKEN: "synthetic" } }), /unlock.*keyring.*try again/i);
  assert.equal(existsSync(file), false);
  reg.addMcp(input);
  const legacy = JSON.parse(readFileSync(file, "utf8"));
  legacy.mcpServers[0].env = { TOKEN: { plain: "legacy" } };
  writeFileSync(file, JSON.stringify(legacy));
  const reopened = new Registry({ dataDir, secrets, home, env: {} });
  assert.deepEqual(reopened.mcpFor("claude")[0].env, { TOKEN: "legacy" });
});

test("failed encryption of the second server leaves disk and memory intact", () => {
  const { reg, dataDir } = setup({ ...fakeBox, encrypt(value) {
    if (value === "synthetic") throw new Error(value);
    return fakeBox.encrypt(value);
  } });
  reg.addMcp({ name: "existing", transport: "stdio", command: "demo" });
  const file = join(dataDir, "registry.json");
  const before = readFileSync(file, "utf8");
  const batch = JSON.stringify({
    first: { command: "demo", env: { KEY: "one" } },
    second: { url: "https://example.test", headers: { Authorization: "synthetic" } },
  });
  assert.throws(() => reg.importJson(batch), (error: Error) =>
    /unlock.*keyring.*try again/i.test(error.message) && !error.message.includes("synthetic"));
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(reg.view().mcpServers.map(m => m.name), ["existing"]);
});

test("secretsEncrypted follows actual encryption failure and recovery before any write", () => {
  const secrets = { ...fakeBox };
  const { reg, dataDir } = setup(secrets);
  const file = join(dataDir, "registry.json");
  assert.equal(reg.view().secretsEncrypted, true);

  secrets.encrypt = () => { throw new Error("keyring locked"); };
  assert.equal(reg.view().secretsEncrypted, false);
  const input = { name: "demo", transport: "stdio" as const, command: "demo", env: { KEY: "synthetic" } };
  assert.throws(() => reg.addMcp(input), /unlock.*keyring/i);
  secrets.encrypt = () => "";
  assert.equal(reg.view().secretsEncrypted, false);
  assert.throws(() => reg.addMcp(input), /unlock.*keyring/i);

  secrets.encrypt = fakeBox.encrypt;
  assert.equal(reg.view().secretsEncrypted, true);
  assert.equal(existsSync(file), false);
  reg.addMcp(input);
  assert.deepEqual(reg.mcpFor("claude")[0].env, input.env);
});
