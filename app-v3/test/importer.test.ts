import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zipSync, strToU8 } from "fflate";
import { MANAGED_MARKER, Registry, expandVars, type SecretBox } from "../src/main/registry";
import { extractZip, gitSubdir, parseGitUrl, removeTemp, scanFolder } from "../src/main/importer";

const fakeBox: SecretBox = { available: () => true, encrypt: (s) => "X" + s, decrypt: (s) => s.slice(1) };

function tree(root: string, files: Record<string, string>): string {
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return root;
}

const skill = (name: string, desc = "Deskripsi") => `---\nname: ${name}\ndescription: ${desc}\n---\n# ${name}\n`;

function setup(env: NodeJS.ProcessEnv = {}) {
  const base = mkdtempSync(join(tmpdir(), "imp-"));
  const home = join(base, "home");
  mkdirSync(home);
  const reg = new Registry({ dataDir: join(base, "data"), secrets: fakeBox, home, env });
  return { base, home, reg, dataDir: join(base, "data") };
}

test("pindai satu skill", () => {
  const dir = tree(mkdtempSync(join(tmpdir(), "src-")), { "SKILL.md": skill("Nota PDF", "Membuat nota") });
  const r = scanFolder(dir);
  assert.equal(r.plugins.length, 0);
  assert.deepEqual(r.skills.map((s) => [s.name, s.description]), [["nota-pdf", "Membuat nota"]]);
});

test("pindai plugin Claude Code: skill, .mcp.json, ${CLAUDE_PLUGIN_ROOT}, dan catatan bagian khusus Claude", () => {
  const dir = tree(mkdtempSync(join(tmpdir(), "src-")), {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "kasir", description: "Alat kasir" }),
    "skills/struk/SKILL.md": skill("struk"),
    "skills/stok/SKILL.md": skill("stok"),
    ".mcp.json": JSON.stringify({ mcpServers: { "kasir-db": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"], env: { DB_TOKEN: "${KASIR_TOKEN}" } } } }),
    "commands/laporan.md": "# laporan",
  });
  const r = scanFolder(dir);
  assert.equal(r.plugins.length, 1);
  const p = r.plugins[0];
  assert.equal(p.name, "kasir");
  assert.equal(p.format, "claude");
  assert.deepEqual(p.skills.map((s) => s.name), ["stok", "struk"]);
  assert.deepEqual(p.mcp.map((m) => [m.name, m.envVars]), [["kasir-db", ["KASIR_TOKEN"]]]);
  assert.match(p.notes.join(" "), /slash commands/);
});

test("pindai plugin Antigravity, ekstensi Gemini, marketplace, dan kumpulan skill", () => {
  const ag = tree(mkdtempSync(join(tmpdir(), "src-")), {
    "plugin.json": JSON.stringify({ name: "ag-kit" }),
    "mcp_config.json": JSON.stringify({ mcpServers: { web: { serverUrl: "https://contoh.test/mcp" }, mati: { command: "x", disabled: true } } }),
    "skills/a/SKILL.md": skill("a"),
  });
  const agScan = scanFolder(ag).plugins[0];
  assert.equal(agScan.format, "antigravity");
  assert.deepEqual(agScan.mcp.map((m) => [m.name, m.input.transport, m.input.url]), [["web", "http", "https://contoh.test/mcp"]]);
  assert.match(agScan.notes.join(" "), /disabled/);

  const gem = tree(mkdtempSync(join(tmpdir(), "src-")), {
    "gemini-extension.json": JSON.stringify({ name: "gem-ext", mcpServers: { cari: { command: ["npx", "-y", "cari-mcp"] } } }),
  });
  const g = scanFolder(gem).plugins[0];
  assert.equal(g.format, "gemini");
  assert.deepEqual([g.mcp[0].input.command, g.mcp[0].input.args], ["npx", ["-y", "cari-mcp"]]);

  const market = tree(mkdtempSync(join(tmpdir(), "src-")), {
    ".claude-plugin/marketplace.json": JSON.stringify({
      name: "toko",
      plugins: [{ name: "satu", source: "./plugins/satu" }, { name: "luar", source: { source: "github", repo: "x/y" } }, { name: "jahat", source: "../../luar" }],
    }),
    "plugins/satu/.claude-plugin/plugin.json": JSON.stringify({ name: "satu" }),
    "plugins/satu/skills/s1/SKILL.md": skill("s1"),
  });
  const m = scanFolder(market);
  assert.equal(m.title, "toko");
  assert.deepEqual(m.plugins.map((p) => p.name), ["satu"]);
  assert.equal(m.notes.length, 2, "plugin di repo lain dan path keluar repo dilewati dengan catatan");

  const coll = tree(mkdtempSync(join(tmpdir(), "src-")), { "skills/x/SKILL.md": skill("x"), "y/SKILL.md": skill("y"), "README.md": "hai" });
  assert.deepEqual(scanFolder(coll).skills.map((s) => s.name).sort(), ["x", "y"]);

  assert.throws(() => scanFolder(tree(mkdtempSync(join(tmpdir(), "src-")), { "README.md": "kosong" })), /No recognizable skill/);
});

test("zip: folder pembungkus dilewati, dan path yang keluar folder ditolak", () => {
  const dir = mkdtempSync(join(tmpdir(), "zip-"));
  const good = join(dir, "ok.zip");
  writeFileSync(good, zipSync({ "nota/SKILL.md": strToU8(skill("nota")), "nota/ref.txt": strToU8("isi") }));
  const out = extractZip(good, dir);
  assert.ok(existsSync(join(out, "SKILL.md")));
  assert.equal(scanFolder(out).skills[0].name, "nota");
  removeTemp(out);
  assert.equal(existsSync(out), false);

  const bad = join(dir, "jahat.zip");
  writeFileSync(bad, zipSync({ "../../keluar.txt": strToU8("x") }));
  assert.throws(() => extractZip(bad, dir), /Unsafe zip/);
  assert.throws(() => { writeFileSync(join(dir, "bukan.zip"), "bukan zip"); extractZip(join(dir, "bukan.zip"), dir); }, /not a valid zip/);
});

test("alamat Git: hanya https, alamat GitHub tree dipecah, subfolder tidak boleh keluar repo", () => {
  assert.deepEqual(parseGitUrl("https://github.com/anthropics/skills"), { url: "https://github.com/anthropics/skills.git" });
  assert.deepEqual(parseGitUrl("https://github.com/o/r/tree/main/skills/pdf"), { url: "https://github.com/o/r.git", branch: "main", subdir: "skills/pdf" });
  assert.deepEqual(parseGitUrl("https://gitlab.com/o/r.git"), { url: "https://gitlab.com/o/r.git" });
  assert.throws(() => parseGitUrl("git@github.com:o/r.git"), /Invalid address/);
  assert.throws(() => parseGitUrl("file:///C:/rahasia"), /https/);
  assert.throws(() => parseGitUrl("http://github.com/o/r"), /https/);
  assert.throws(() => parseGitUrl("https://user:pass@github.com/o/r"), /password/);
  const repo = tree(mkdtempSync(join(tmpdir(), "repo-")), { "skills/pdf/SKILL.md": skill("pdf") });
  assert.equal(gitSubdir(repo, "skills/pdf"), join(repo, "skills", "pdf"));
  assert.throws(() => gitSubdir(repo, "../.."), /does not exist/);
});

test("impor plugin: semua agent dapat skill & MCP, isi plugin disalin, pilihan dihormati, lalu hapus plugin membersihkan semuanya", () => {
  const { home, reg, dataDir } = setup({ KASIR_TOKEN: "t0ken" });
  const dir = tree(mkdtempSync(join(tmpdir(), "src-")), {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "Kasir Toko", description: "Alat kasir" }),
    "skills/struk/SKILL.md": skill("struk"),
    "skills/stok/SKILL.md": skill("stok"),
    "server.js": "console.log(1)",
    ".mcp.json": JSON.stringify({ mcpServers: {
      "kasir-db": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"], env: { DB_TOKEN: "${KASIR_TOKEN}", MODE: "${MODE:-prod}" } },
      "kasir-web": { url: "https://contoh.test/mcp" },
    } }),
  });
  const scan = scanFolder(dir);

  const preview = reg.previewItems(scan);
  assert.deepEqual(preview.plugins[0].mcp.map((m) => [m.key, m.missingEnv]), [["Kasir Toko::kasir-db", []], ["Kasir Toko::kasir-web", []]]);

  // Pilih semua kecuali skill "stok" dan server web.
  const res = reg.importScan(scan, dir, new Set(["struk", "Kasir Toko::kasir-db"]));
  assert.deepEqual(res, { addedSkills: ["struk"], addedMcp: ["kasir-db"], skipped: [] });

  const v = reg.view();
  assert.deepEqual(v.plugins.map((p) => [p.name, p.skills, p.mcpServers, p.format]), [["Kasir Toko", ["struk"], ["kasir-db"], "claude"]]);
  assert.deepEqual(v.skills[0].installedFor, ["claude", "codex", "antigravity", "opencode"]);
  assert.ok(existsSync(join(home, ".claude", "skills", "struk", MANAGED_MARKER)));
  assert.ok(existsSync(join(home, ".config", "opencode", "skills", "struk", "SKILL.md")));

  const copied = join(dataDir, "plugins", "kasir-toko");
  assert.ok(existsSync(join(copied, "server.js")), "isi plugin disalin ke folder data aplikasi");
  for (const agent of ["claude", "codex", "antigravity", "opencode"] as const) {
    const m = reg.mcpFor(agent)[0];
    assert.deepEqual([m.args, m.env], [[`${copied}/server.js`], { DB_TOKEN: "t0ken", MODE: "prod" }]);
  }

  // Impor ulang ditolak dengan catatan, tanpa menggandakan apa pun.
  const again = reg.importScan(scan, dir);
  assert.match(again.skipped.join(" "), /already imported/);
  assert.equal(reg.view().mcpServers.length, 1);

  reg.removePlugin("Kasir Toko");
  const after = reg.view();
  assert.deepEqual([after.plugins.length, after.skills.length, after.mcpServers.length], [0, 0, 0]);
  assert.equal(existsSync(join(home, ".claude", "skills", "struk")), false);
  assert.equal(existsSync(copied), false);
  assert.ok(existsSync(join(dir, "server.js")), "sumber asli tidak disentuh");
});

test("impor kumpulan skill: yang sudah ada dilewati, sisanya terpasang untuk semua agent", () => {
  const { reg } = setup();
  const one = tree(mkdtempSync(join(tmpdir(), "src-")), { "SKILL.md": skill("pdf") });
  reg.importScan(scanFolder(one), one);
  const coll = tree(mkdtempSync(join(tmpdir(), "src-")), { "pdf/SKILL.md": skill("pdf"), "xlsx/SKILL.md": skill("xlsx") });
  const scan = scanFolder(coll);
  assert.deepEqual(reg.previewItems(scan).skills.map((s) => [s.name, s.exists]), [["pdf", true], ["xlsx", false]]);
  const res = reg.importScan(scan, coll);
  assert.deepEqual(res.addedSkills, ["xlsx"]);
  assert.match(res.skipped[0], /pdf.*already exists/);
  assert.deepEqual(reg.view().skills.map((s) => s.agents), [
    { claude: true, codex: true, antigravity: true, opencode: true },
    { claude: true, codex: true, antigravity: true, opencode: true },
  ]);
});

test("expandVars: ${NAMA}, ${NAMA:-bawaan}, dan yang tidak di-set menjadi kosong", () => {
  assert.equal(expandVars("a=${A} b=${B:-dua} c=${C}", { A: "satu" }), "a=satu b=dua c=");
  assert.equal(readFileSync(__filename, "utf8").length > 0, true);
});

test("plugin bernama \"..\" tidak menghapus folder data", () => {
  const { reg, dataDir } = setup();
  const src = tree(mkdtempSync(join(tmpdir(), "src-")), {
    ".claude-plugin/plugin.json": JSON.stringify({ name: ".." }),
    ".mcp.json": JSON.stringify({ mcpServers: { satu: { command: "alat" } } }),
  });
  tree(dataDir, { "sessions/penting.json": "{}" });
  const scan = scanFolder(src);
  reg.importScan(scan, "tes", new Set(["..::satu"]));
  assert.ok(existsSync(join(dataDir, "sessions/penting.json")));
  assert.ok(existsSync(join(dataDir, "plugins/plugin/.mcp.json")));
  reg.removePlugin("..");
  assert.ok(existsSync(join(dataDir, "sessions/penting.json")));
});
