// node scripts/check-package.mjs <folder with the package's files>
// Fails when the package holds a file we did not mean to ship, a credential, or the home folder of the builder.
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const SHIPPED = [
  /^usr\/bin\/nayaka$/, /^usr\/share\/applications\/nayaka\.desktop$/, /^usr\/share\/icons\/hicolor\/(\d+x\d+|scalable)\/apps\/nayaka\.(png|svg)$/, /^usr\/share\/metainfo\/id\.aruniklabs\.nayaka\.metainfo\.xml$/, /^usr\/share\/doc\/nayaka\/copyright$/, /^usr\/share\/licenses\/nayaka\/(LICENSE|THIRD-PARTY\.md)$/,
  // Tauri names these itself, and adds the part that plays sounds of the window.
  /^usr\/share\/applications\/Nayaka\.desktop$/, /^usr\/lib\/Nayaka\/(LICENSE|THIRD-PARTY\.md|gstreamer-1\.0\/libgsttauriasset\.so)$/,
  /^Contents\/(MacOS\/nayaka|Info\.plist|PkgInfo|Resources\/((Nayaka|icon)\.icns|LICENSE|THIRD-PARTY\.md)|_CodeSignature\/CodeResources)$/,
  /^(nayaka|uninstall)\.exe$/,
];
/** The files of the window. They are packed inside the program, so they are read before that. */
const WINDOW = /^[\w/-]+(\.tile)?\.(html|js|css|svg|png|woff2)$/;
const SECRETS = {
  "Anthropic, OpenAI or OpenRouter key": /sk-(ant|proj|or|svcacct)-[\w-]{16,}/,
  "GitHub token": /gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,}/,
  "GitLab token": /glpat-[\w-]{18,}/,
  "AWS key": /(AKIA|ASIA)[0-9A-Z]{16}/,
  "Google key": /AIza[\w-]{35}|ya29\.[\w-]{30,}/,
  "Slack token": /xox[abprs]-[\w-]{20,}/,
  "npm token": /npm_[A-Za-z0-9]{36}/,
  "Hugging Face token": /hf_[A-Za-z0-9]{32,}/,
  "signed login token": /eyJ[\w-]{16,}\.eyJ[\w-]{16,}\.[\w-]{16,}/,
  "private key": /-----BEGIN [A-Z ]*PRIVATE KEY-----(\\n|\s)+[A-Za-z0-9+/]{32}/,
};

const VERSION = JSON.parse(readFileSync(new URL("../app/tauri.conf.json", import.meta.url))).version;

const files = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory())
  .map((e) => `${e.parentPath}/${e.name}`.replaceAll("\\", "/").slice(dir.length + 1));

const problems = [];
let read = 0;
function check(folder, allowed) {
  const dir = folder.replaceAll("\\", "/").replace(/\/$/, "");
  const all = files(dir);
  if (!all.length) problems.push(`${dir} is empty`);
  for (const file of all) {
    if (!allowed.some((re) => re.test(file))) problems.push(`${file} does not belong in the package`);
    const text = readFileSync(`${dir}/${file}`).toString("latin1");
    read++;
    // Software centers show the first release of this file as the version of the app.
    if (file.endsWith(".metainfo.xml") && !text.includes(`<releases>\n    <release version="${VERSION}"`)) problems.push(`${file} does not start its releases with ${VERSION}`);
    for (const [name, re] of Object.entries(SECRETS)) if (re.test(text)) problems.push(`${file} contains something like a ${name}`);
    // Tauri builds this one on GitHub too, so it names the same home folder as ours.
    if (!file.endsWith("/libgsttauriasset.so") && [homedir(), homedir().replaceAll("\\", "/")].some((home) => text.includes(home))) problems.push(`${file} contains the home folder of this computer`);
  }
}

check(process.argv[2], SHIPPED);
check(fileURLToPath(new URL("../app/dist", import.meta.url)), [WINDOW]);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`Clean: ${read} files, nothing extra, no credentials.`);
