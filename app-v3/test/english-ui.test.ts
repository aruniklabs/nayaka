import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

// The UI is English only. Source strings may be Indonesian when the dictionary knows them; this test runs every
// string of the app through tr() and fails when an Indonesian word is left.

/** Never on screen: tags and field names for agents, file prefixes, the old group words that are still read. */
const NOT_UI = [
  /^\.?(unduhan|pasang)-/, /^aruniklabs-impor-/, /^BATAS_BIAYA:/, /^(hasil|perubahan_git|data_elemen|jawaban|jawaban_sebagian|untuk|tugas|LULUS)$/,
  /^The data_elemen content/, /^\(\?i\)/, /open \?kode/, /^nama="/,
];

const words = (s: string) => s.toLowerCase().match(/[a-z]{3,}/g) ?? [];

function files(dir: string, end: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    if (/^(target|node_modules|tests|gen|dist|release)$/.test(name)) return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path, end) : path.endsWith(end) ? [path] : [];
  });
}

test("no string of the app is left in Indonesian", async () => {
  (globalThis as unknown as { MutationObserver?: unknown }).MutationObserver ??= class {
    observe() {}
  };
  const { tr } = await import("../src/renderer/i18n");
  const { EN } = await import("../src/renderer/i18n-en");
  const ts = createRequire(resolve("package.json"))("typescript") as typeof import("typescript");

  const english = new Set([...Object.values(EN).flatMap(words), "header", "query"]);
  const indonesian = new Set(Object.keys(EN).flatMap(words).filter((w) => !english.has(w)));
  for (const w of "dan yang ini itu untuk dari dengan tidak belum sudah akan bisa ada atau karena supaya agar saat kalau lalu juga masih hanya semua sesi gagal buka tutup".split(" ")) indonesian.add(w);
  assert.ok(indonesian.size > 500, "the dictionary was read");

  const left: string[] = [];
  let seen = 0;
  const check = (where: string, text: string) => {
    seen++;
    if (NOT_UI.some((re) => text.search(re) >= 0)) return;
    const found = words(tr(text.replace(/<[^<>]*>/g, " "))).filter((w) => indonesian.has(w));
    if (found.length) left.push(`${where} [${found.slice(0, 4).join(" ")}] ${text.slice(0, 120)}`);
  };

  // Texts put together from parts, as they reach the screen: every branch of the parts, with a name or a number for what
  // is only known at run time.
  type Node = import("typescript").Node;
  const cross = (parts: string[][]) => parts.reduce((all, next) => all.flatMap((a) => next.map((b) => a + b)).slice(0, 60), [""]);
  const values = (n: Node, decl: Map<string, Node[]>, depth = 0): string[] => {
    const of = (x: Node) => values(x, decl, depth);
    if (ts.isParenthesizedExpression(n)) return of(n.expression);
    if (ts.isStringLiteralLike(n)) return [n.text];
    if (ts.isConditionalExpression(n)) return [...of(n.whenTrue), ...of(n.whenFalse)];
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) return cross([of(n.left), of(n.right)]);
    if (ts.isTemplateExpression(n)) return cross([[n.head.text], ...n.templateSpans.flatMap((s) => [of(s.expression), [s.literal.text]])]);
    const own = ts.isIdentifier(n) ? decl.get(n.text) : undefined;
    if (own?.length === 1 && depth < 3 && (ts.isConditionalExpression(own[0]) || ts.isTemplateExpression(own[0]))) return values(own[0], decl, depth + 1);
    return [/length|count|\bn\b|size|rounds/i.test(n.getText()) && !/join|title|name/.test(n.getText()) ? "3" : "Foo"];
  };

  for (const file of files("src", ".ts").filter((f) => !f.endsWith("i18n-en.ts"))) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const decl = new Map<string, Node[]>();
    const declare = (node: Node): void => {
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) decl.set(node.name.text, [...(decl.get(node.name.text) ?? []), node.initializer]);
      ts.forEachChild(node, declare);
    };
    declare(source);
    const composed = (n: Node) => ts.isTemplateExpression(n) || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken);
    const visit = (node: import("typescript").Node): void => {
      if (ts.isImportDeclaration(node)) return;
      const where = () => `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
      if (ts.isStringLiteralLike(node)) check(where(), node.text);
      else if (ts.isTemplateExpression(node)) check(where(), node.head.text + node.templateSpans.map((s, i) => `X${i}${s.literal.text}`).join(""));
      const up = node.parent;
      const part = up && (ts.isTemplateSpan(up) || ts.isConditionalExpression(up) || ts.isParenthesizedExpression(up) || ts.isBinaryExpression(up) || (ts.isCallExpression(up) && up.expression.getText() === "tr"));
      if (file.includes("renderer") && composed(node) && !part) for (const text of values(node, decl)) check(where(), text);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const html = readFileSync("src/renderer/index.html", "utf8").replace(/<!--[\s\S]*?-->/g, "");
  for (const m of html.matchAll(/>([^<>]+)<|(?:title|aria-label|placeholder|alt)="([^"]*)"/g)) check("index.html", (m[1] ?? m[2]).replace(/&amp;/g, "&").trim());
  for (const file of files("../app-tauri", ".rs")) {
    readFileSync(file, "utf8").split(/#\[cfg\(test\)\]\s*mod/)[0].split("\n").forEach((line, n) => {
      if (/^\s*\/\//.test(line)) return;
      for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
        let i = 0;
        check(`${file}:${n + 1}`, m[1].replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\{[^{}]*\}/g, () => `X${i++}`));
      }
    });
  }
  assert.ok(seen > 3000, `strings checked: ${seen}`);
  assert.deepEqual(left, []);
});
