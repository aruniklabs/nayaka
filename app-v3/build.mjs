// Membundel kode TypeScript menjadi JavaScript dengan esbuild.
// `node build.mjs`         → aplikasi ke folder dist/
// `node build.mjs --test`  → aplikasi + tes ke folder dist-test/
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const withTests = process.argv.includes("--test");

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist/renderer", { recursive: true });

const node = { bundle: true, platform: "node", format: "cjs", target: "node22", external: ["esbuild", "electron", "jsonc-parser", "@lydell/node-pty"], sourcemap: true, logLevel: "warning" };
const lazyModules = ["account-limits", "control", "design-pick", "extension-inventory", "forge", "importer", "remote", "scheduler", "ssh", "usage-history", "voice", "webhooks"];
const lazyPlugin = {
  name: "lazy-main-chunks",
  setup(b) {
    b.onResolve({ filter: new RegExp(`^\\./(${lazyModules.join("|")})$`) }, (args) => ({
      path: `./lazy/${args.path.slice(2)}.mjs`,
      external: true,
    }));
  },
};

await build({
  ...node,
  entryPoints: lazyModules.map((name) => `src/main/${name}.ts`),
  outdir: "dist/lazy",
  format: "esm",
  splitting: true,
  minify: true,
  entryNames: "[name]",
  chunkNames: "shared-[hash]",
  outExtension: { ".js": ".mjs" },
});
const mainBuild = await build({ ...node, minify: true, metafile: true, plugins: [lazyPlugin], entryPoints: ["src/main/main.ts"], outfile: "dist/main.js" });
writeFileSync("dist/main.meta.json", JSON.stringify(mainBuild.metafile));
await build({ ...node, entryPoints: ["src/main/preload.ts"], outfile: "dist/preload.js" });
await build({ ...node, entryPoints: ["src/delegate-mcp.ts"], outfile: "dist/delegate-mcp.js" });
await build({ ...node, entryPoints: ["src/cli.ts"], outfile: "dist/cli.js" });
await build({ ...node, entryPoints: ["src/hide-windows.ts"], outfile: "dist/hide-windows.js" });
const rendererBuild = await build({
  bundle: true, platform: "browser", format: "iife", target: "chrome130", sourcemap: true, logLevel: "warning",
  minify: true, metafile: true,
  entryPoints: ["src/renderer/renderer.ts"], outfile: "dist/renderer/renderer.js",
});
writeFileSync("dist/renderer/renderer.meta.json", JSON.stringify(rendererBuild.metafile));
cpSync("src/renderer/index.html", "dist/renderer/index.html");
cpSync("src/renderer/views.css", "dist/renderer/views.css");
cpSync("src/renderer/select.css", "dist/renderer/select.css");
cpSync("src/renderer/diff-notes.css", "dist/renderer/diff-notes.css");
// Ikon agent dipakai sebagai mask CSS. Chromium tidak memuat mask dari file:// (dianggap lintas asal),
// jadi ikonnya disisipkan langsung ke CSS sebagai data URI.
writeFileSync(
  "dist/renderer/styles.css",
  readFileSync("src/renderer/styles.css", "utf8").replace(/url\("agent-icons\/([\w-]+\.svg)"\)/g, (_m, f) =>
    `url("data:image/svg+xml;base64,${readFileSync(`src/renderer/agent-icons/${f}`).toString("base64")}")`),
);
// Gaya dasar terminal (xterm.js) untuk sesi agent terminal.
cpSync("node_modules/@xterm/xterm/css/xterm.css", "dist/renderer/xterm.css");
// Logo Nayaka dan ikon agent.
cpSync("src/renderer/brand", "dist/renderer/brand", { recursive: true });
// Catatan rilis untuk halaman Tentang Nayaka.
cpSync("CHANGELOG.md", "dist/CHANGELOG.md");
cpSync("src/renderer/agent-icons", "dist/renderer/agent-icons", { recursive: true });
// Font disertakan di aplikasi (tidak diunduh dari internet).
mkdirSync("dist/renderer/fonts", { recursive: true });
cpSync("node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2", "dist/renderer/fonts/inter-latin-wght-normal.woff2");
cpSync(
  "node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2",
  "dist/renderer/fonts/jetbrains-mono-latin-wght-normal.woff2",
);

if (withTests) {
  rmSync("dist-test", { recursive: true, force: true });
  await build({
    ...node,
    entryPoints: ["test/fake-agent.ts", "test/map-update.test.ts", "test/agent-session.test.ts", "test/git.test.ts", "test/registry.test.ts", "test/importer.test.ts", "test/pty.test.ts", "test/group.test.ts", "test/costs-router.test.ts", "test/handoff.test.ts", "test/session-store.test.ts", "test/checkpoints.test.ts", "test/prompt-queue.test.ts", "test/automation.test.ts", "test/agents-accounts.test.ts", "test/webhooks.test.ts", "test/acp-registry.test.ts", "test/hide-windows.test.ts", "test/notify.test.ts", "test/quick-search.test.ts", "test/design-pick.test.ts", "test/forge.test.ts", "test/control.test.ts", "test/ssh.test.ts", "test/remote.test.ts", "test/coordinator-quota.test.ts", "test/agent-crash.test.ts", "test/views.test.ts", "test/views-needs.test.ts", "test/renderer-guard.test.ts", "test/i18n-en.test.ts", "test/english-ui.test.ts", "test/provider-usage.test.ts", "test/account-limits.test.ts", "test/costs-numeric.test.ts", "test/accounts-ui.test.ts", "test/session-visual.test.ts", "test/members.test.ts", "test/select.test.ts", "test/extension-inventory.test.ts", "test/select-bridge.test.ts", "test/diff-notes.test.ts", "test/new-session-compact.test.ts", "test/r25-ui.test.ts", "test/extension-r25-upgrade.test.ts", "test/new-session-toggle.test.ts", "test/cancel-tool-status.test.ts", "test/permission-labels.test.ts", "test/invite-held-prompt.test.ts", "test/changes-drive-recovery.test.ts", "test/r30-english-labels.test.ts", "test/cancel-timeout-r29.test.ts", "test/costs-replay.test.ts", "test/cancel-terminal-kill.test.ts", "test/safe-storage-guard.test.ts", "test/response-wait.test.ts", "test/voice.test.ts", "test/workspace-files.test.ts", "test/save-warning.test.ts", "test/settings-page.test.ts", "test/dictation.test.ts"],
    outdir: "dist-test",
  });
}
