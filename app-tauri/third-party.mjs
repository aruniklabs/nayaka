// node third-party.mjs
// Writes THIRD-PARTY.md: the license texts of everything from others inside the packages. Run it after a change of
// dependencies; it needs `npm ci` in window and the sources of the Rust packages (cargo gets them).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const v3 = join(here, "../window");
const FILE = /^(licen[sc]es?|copying|copyright|notice|unlicense|third-party-licen[sc]es)([-._].*)?$/i;
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;
const mit = (who) => `MIT License\n\nCopyright (c) ${who}\n\n${MIT}`;

/** Text -> the parts it belongs to. */
const texts = new Map();
function add(name, text) {
  const clean = text.replaceAll("\r\n", "\n").split("\n").map((l) => l.trimEnd()).join("\n").replace(/^\n+|\n+$/g, "");
  const key = clean.replace(/\s+/g, " ");
  if (!texts.has(key)) texts.set(key, { clean, names: new Set() });
  texts.get(key).names.add(name);
}
function addFolder(name, license, dir) {
  let files = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && FILE.test(e.name)).map((e) => e.name);
  // Where one may choose, MIT is chosen.
  const mitFile = files.filter((f) => /mit/i.test(f));
  if (mitFile.length && !/\bAND\b/.test(license)) files = [...mitFile, ...files.filter((f) => /^notice/i.test(f))];
  for (const f of files) add(name, readFileSync(join(dir, f), "utf8"));
  return files.length > 0;
}

// ---------- Rust ----------
const crates = new Map();
for (const target of ["x86_64-unknown-linux-gnu", "x86_64-pc-windows-msvc", "aarch64-apple-darwin"]) {
  const out = execFileSync("cargo", ["metadata", "--locked", "--format-version", "1", "--filter-platform", target], { cwd: join(here, "app"), encoding: "utf8", maxBuffer: 1 << 28 });
  const { packages, resolve } = JSON.parse(out);
  const by = new Map(packages.map((p) => [p.id, p]));
  const nodes = new Map(resolve.nodes.map((n) => [n.id, n]));
  const todo = [resolve.root], seen = new Set();
  for (let id; (id = todo.pop()); ) {
    // What only runs during the build is not in the program.
    if (seen.has(id) || by.get(id).targets.some((t) => t.kind.includes("proc-macro"))) continue;
    seen.add(id);
    if (by.get(id).source) crates.set(id, by.get(id));
    for (const d of nodes.get(id).deps) if (d.dep_kinds.some((k) => k.kind === null)) todo.push(d.pkg);
  }
}
const all = [...crates.values()].sort((a, b) => a.name.localeCompare(b.name));
const mpl = all.map((p) => dirname(p.manifest_path)).map((d) => join(d, "LICENSE")).find((f) => existsSync(f) && readFileSync(f, "utf8").startsWith("Mozilla Public License Version 2.0"));
for (const p of all) {
  const name = `${p.name} ${p.version}`, dir = dirname(p.manifest_path);
  if (/\b(A?GPL|SSPL|BUSL)/.test(p.license ?? "") && !/\bOR\b/.test(p.license)) throw new Error(`${name} is ${p.license}`);
  if (p.name === "zstd-sys") add(`zstd (in ${name})`, readFileSync(join(dir, "zstd/LICENSE"), "utf8"));
  if (addFolder(name, p.license ?? "", dir)) continue;
  const who = p.authors.map((a) => a.replace(/ *<.*>/, "")).join(", ") || `the authors of ${p.name} (${p.repository})`;
  if (/\bMIT\b/.test(p.license)) add(name, mit(who));
  else if (p.license === "MPL-2.0") add(name, readFileSync(mpl, "utf8"));
  else if (p.license === "BSD-3-Clause") {
    const sister = all.find((q) => q.name === "alloc-no-stdlib");
    if (p.name !== "alloc-stdlib" || !sister || !addFolder(name, "", dirname(sister.manifest_path))) throw new Error(`no license text for ${name}`);
  } else throw new Error(`no license text for ${name} (${p.license})`);
}
add("The Rust standard library", mit("The Rust Project Contributors"));

// ---------- Window ----------
const { build } = createRequire(`${v3}/`)("esbuild");
const { metafile } = await build({
  bundle: true, platform: "browser", format: "iife", write: false, metafile: true, logLevel: "error", absWorkingDir: v3, outdir: "x",
  entryPoints: ["src/renderer/renderer.ts", join(here, "app/ui/bridge.ts")],
});
const npm = new Set(["@xterm/xterm", "@fontsource-variable/inter", "@fontsource-variable/jetbrains-mono"]);
for (const f of Object.keys(metafile.inputs)) {
  const m = f.match(/.*node_modules\/((?:@[^/]+\/)?[^/]+)/);
  if (m) npm.add(m[1]);
}
const window = [];
for (const n of [...npm].sort()) {
  const p = JSON.parse(readFileSync(join(v3, "node_modules", n, "package.json"), "utf8"));
  window.push(`${n} ${p.version} (${p.license})`);
  if (!addFolder(`${n} ${p.version}`, p.license, join(v3, "node_modules", n))) throw new Error(`no license text for ${n}`);
}
add("The logo of Hermes, from LobeHub Icons", mit("LobeHub"));

const row = (p) => `- ${p.name} ${p.version} (${p.license}): https://crates.io/crates/${p.name}/${p.version}`;
const groups = [...texts.values()].map((t) => ({ ...t, names: [...t.names].sort((a, b) => a.localeCompare(b)) })).sort((a, b) => a.names[0].localeCompare(b.names[0]));
writeFileSync(join(here, "THIRD-PARTY.md"), `# Other software inside Nayaka

Nayaka's own license is in \`LICENSE\`. The packages also contain the parts below, each under its own license. The license texts are at the end. This file is written by \`third-party.mjs\`.

- The parts under the Mozilla Public License 2.0 are used unchanged; their source is at the address in the list.
- transcribe.cpp turns speech into text. It is in the Rust package transcribe-cpp-sys, with the parts named after its license.
- The deb, rpm and AppImage packages contain \`libgsttauriasset.so\` of Tauri (MIT or Apache-2.0). The AppImage also contains system libraries of Ubuntu, such as WebKitGTK and GTK (LGPL). Their licenses are in \`usr/share/doc\` of the AppImage, and Ubuntu publishes their source.
- The logos of agents come from the ACP Registry (Apache-2.0) and LobeHub Icons (MIT). The logos of connectors and skills come from the makers themselves, the plugin directory of Claude, svgl (MIT) and Simple Icons (CC0). Names and logos belong to their owners.
- Speech models are not included. Settings › Voice shows the source and license of each before you download it.

## Window

${window.map((w) => `- ${w}`).join("\n")}

## Rust packages

Not every package is in the program for every system.

${all.map(row).join("\n")}

## License texts

${groups.map((g) => `### ${g.names.join(", ")}\n\n\`\`\`\`text\n${g.clean}\n\`\`\`\``).join("\n\n")}
`);
console.log(`${all.length} Rust packages, ${window.length} packages of the window, ${groups.length} license texts`);
