// Builds the window from the sources in ../../../window into dist/.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("../../../window", import.meta.url)));
const { build } = createRequire(`${process.cwd()}/`)("esbuild");
const page = "src/renderer";
const out = fileURLToPath(new URL("../dist", import.meta.url));

rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/fonts`, { recursive: true });
await build({
  bundle: true, platform: "browser", format: "iife", target: ["chrome130", "safari16.4"], minify: true, logLevel: "warning",
  entryPoints: { renderer: `${page}/renderer.ts`, bridge: fileURLToPath(new URL("bridge.ts", import.meta.url)) }, outdir: out,
});
const html = readFileSync(`${page}/index.html`, "utf8");
const changed = html
  .replace(/^.*http-equiv="Content-Security-Policy".*\n/m, "") // tauri.conf.json has it, with the address of the app
  .replace('<script src="renderer.js">', '<script src="bridge.js"></script>\n    <script src="renderer.js">');
if (changed.includes("Content-Security-Policy") || !changed.includes("bridge.js")) throw new Error("index.html changed, adjust ui/build.mjs");
writeFileSync(`${out}/index.html`, changed);
const icon = (_, file) => `url("data:image/svg+xml;base64,${readFileSync(`${page}/agent-icons/${file}`).toString("base64")}")`;
writeFileSync(`${out}/styles.css`, readFileSync(`${page}/styles.css`, "utf8").replace(/url\("agent-icons\/([\w-]+\.svg)"\)/g, icon));
for (const f of ["views.css", "select.css", "diff-notes.css", "agent-icons", "brand-icons"]) cpSync(`${page}/${f}`, `${out}/${f}`, { recursive: true });
cpSync("node_modules/@xterm/xterm/css/xterm.css", `${out}/xterm.css`);
for (const f of ["inter", "jetbrains-mono"]) {
  cpSync(`node_modules/@fontsource-variable/${f}/files/${f}-latin-wght-normal.woff2`, `${out}/fonts/${f}-latin-wght-normal.woff2`);
}
