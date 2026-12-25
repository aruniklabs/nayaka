import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Reads the source of renderer.ts and views.css, so a merge cannot silently bring back an older one.

const root = join(__dirname, "..");
const rendererPath = join(root, "src", "renderer", "renderer.ts");
const cssPath = join(root, "src", "renderer", "views.css");

const renderer = readFileSync(rendererPath, "utf8");
const viewsCss = readFileSync(cssPath, "utf8");

const has = (source: string, needle: string, msg: string) => {
  if (!source.includes(needle)) throw new Error(msg);
};

test("renderer.ts v3 guard: logReply, loadSkillHints, updateSlashMenu", () => {
  has(renderer, "function logReply(", "renderer.ts is missing logReply: an older renderer was merged");
  has(renderer, "function loadSkillHints(", "renderer.ts is missing loadSkillHints: an older renderer was merged");
  has(renderer, "function updateSlashMenu(", "renderer.ts is missing updateSlashMenu: an older renderer was merged");
  has(renderer, '"@"', 'renderer.ts updateSlashMenu does not handle "@" trigger: an older renderer was merged');
  has(renderer, '"$"', 'renderer.ts updateSlashMenu does not handle "$" trigger: an older renderer was merged');
});

test("renderer.ts v3 guard: pairing and remote", () => {
  has(renderer, "Create pairing link", "renderer.ts is missing 'Create pairing link': an older renderer was merged");
  has(renderer, "createRemotePair", "renderer.ts is missing createRemotePair: an older renderer was merged");
});

test("renderer.ts v3 guard: review view and ship", () => {
  has(renderer, "renderReview", "renderer.ts is missing renderReview: an older renderer was merged");
  has(renderer, "reviewShip", "renderer.ts is missing reviewShip: an older renderer was merged");
});

test("renderer.ts v3 guard: grid layout", () => {
  has(renderer, "gridLayout", "renderer.ts is missing gridLayout: an older renderer was merged");
});

test("renderer.ts v3 guard: offline sync", () => {
  has(renderer, "function syncOffline(", "renderer.ts is missing syncOffline: an older renderer was merged");
});

test("renderer.ts v3 guard: imports ./views/review and ./views/dom", () => {
  has(renderer, 'from "./views/review"', "renderer.ts is missing import from ./views/review: an older renderer was merged");
  has(renderer, 'from "./views/dom"', "renderer.ts is missing import from ./views/dom: an older renderer was merged");
});

test("views.css v3 guard: contract classes", () => {
  const classes = [".mc-show-sidebar", ".mc-split", ".mc-files", ".mc-ship", ".mc-diff-split", ".mc-term-grid", ".mc-toast", ".mc-banner"];
  for (const cls of classes) {
    has(viewsCss, cls, `views.css is missing ${cls}: an older views.css was merged`);
  }
});