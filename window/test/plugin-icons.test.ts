import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { brandIcon, CATALOG, logoFile } from "../src/renderer/plugin-catalog";

const dir = "src/renderer/brand-icons";
const files = readdirSync(dir);
const key = (file?: string) => file?.split(".")[0];

test("every plugin in the catalog has its logo, and the list of logos is the folder", () => {
  for (const e of CATALOG.flatMap((g) => g.items)) assert.ok(logoFile(e.icon), `${e.id}: ${e.icon}`);
  for (const f of files) assert.equal(logoFile(key(f)!), f);
  const listed = readFileSync("src/renderer/plugin-catalog.ts", "utf8").match(/"[\w.-]+\.(svg|png)"/g)!.map((f) => f.slice(1, -1));
  assert.deepEqual(listed.sort(), files.sort());
});

test("logos are pictures only", () => {
  for (const f of files.filter((f) => f.endsWith(".svg"))) assert.doesNotMatch(readFileSync(`${dir}/${f}`, "utf8"), /<script|<foreignObject|\son\w+=|href="(?!#)/i, f);
});

test("a connector gets the logo of its product", () => {
  const all: Record<string, string> = {
    github: "github", node_repl: "nodejs", "github-official": "github", "claude.ai Gmail": "gmail", Google_Drive: "google-drive", "aws-documentation": "aws", awslabs: "aws", postgres: "postgresql", "brave-search": "brave",
    "chrome-devtools": "chrome", cloudflare_cloudflare: "cloudflare", linear: "linear", "linear-mcp-server": "linear", make: "make", Box: "box", "sequential-thinking": "mcp", filesystem: "mcp", "microsoft-learn": "microsoft-365",
  };
  for (const [name, logo] of Object.entries(all)) assert.equal(key(brandIcon(name, "mcp")), logo, name);
  for (const name of ["figcraft", "render-farm", "my-notes"]) assert.equal(brandIcon(name, "mcp"), undefined, name);
});

test("a skill gets a logo only when it is about that product", () => {
  const all: Record<string, string> = { "slack-gif-creator": "slack", "claude-api": "claude", docx: "microsoft-word", pptx: "microsoft-powerpoint", xlsx: "microsoft-excel", "mcp-builder": "mcp", "vercel-react-best-practices": "vercel", "write-swift": "swift" };
  for (const [name, logo] of Object.entries(all)) assert.equal(key(brandIcon(name, "skill")), logo, name);
  for (const name of ["canvas-design", "algorithmic-art", "make-pdf", "memory", "linear", "next-steps"]) assert.equal(brandIcon(name, "skill"), undefined, name);
});
