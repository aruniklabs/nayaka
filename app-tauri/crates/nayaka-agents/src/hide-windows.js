// Loaded (--require and NODE_OPTIONS) in Node agents on Windows and in the Node programs they start. Agents such as
// codex-acp start other programs without windowsHide; because Nayaka has no console, Windows then opens an empty
// terminal window. Every way to start a program gets windowsHide: true unless the caller asks otherwise.
"use strict";
const cp = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");

function withHide(args) {
  const out = [...args];
  for (let i = 1; i < out.length; i++) {
    const o = out[i];
    if (typeof o === "object" && o !== null && !Array.isArray(o)) {
      out[i] = { windowsHide: true, ...o };
      return out;
    }
  }
  const at = Array.isArray(out[1]) ? 2 : 1;
  if (out[at] === undefined || out[at] === null) out[at] = { windowsHide: true };
  else out.splice(at, 0, { windowsHide: true });
  return out;
}

const MARK = Symbol.for("nayaka.hideWindows");
if (process.platform === "win32" && !cp[MARK]) {
  cp[MARK] = true;
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    const orig = cp[name];
    if (typeof orig !== "function") continue;
    const wrapped = function (...args) {
      return orig.apply(this, withHide(args));
    };
    // util.promisify(exec/execFile) uses this special function.
    const key = Symbol.for("nodejs.util.promisify.custom");
    const custom = orig[key];
    if (typeof custom === "function") {
      Object.defineProperty(wrapped, key, {
        value: function (...args) {
          return custom.apply(this, withHide(args));
        },
      });
    }
    cp[name] = wrapped;
  }
  syncBuiltinESMExports();
}
