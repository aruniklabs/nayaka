/**
 * Dimuat (--require dan NODE_OPTIONS) di proses agent berbasis Node di Windows, termasuk proses Node turunannya.
 * Agent seperti codex-acp menjalankan program lain (mis. bin/codex.js → codex.exe) tanpa windowsHide. Karena
 * Nayaka adalah aplikasi jendela tanpa konsol, Windows lalu membuka jendela terminal kosong untuk program itu.
 * Di sini semua cara menjalankan proses diberi windowsHide: true kecuali pemanggilnya meminta lain.
 */
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

type AnyFn = (...args: unknown[]) => unknown;

function isOptions(v: unknown): v is object {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Menambahkan windowsHide: true ke argumen spawn/exec/execFile/fork (dan versi Sync-nya).
 * Bentuk umumnya: (perintah, [daftar argumen], [opsi], [callback]).
 */
export function withHide(args: unknown[]): unknown[] {
  const out = [...args];
  for (let i = 1; i < out.length; i++) {
    const o = out[i];
    if (isOptions(o)) {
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

if (process.platform === "win32") {
  const cp = childProcess as unknown as Record<string | symbol, AnyFn | boolean>;
  if (!cp[MARK]) {
    cp[MARK] = true;
    for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
      const orig = cp[name] as AnyFn;
      if (typeof orig !== "function") continue;
      const wrapped = function (this: unknown, ...args: unknown[]) {
        return orig.apply(this, withHide(args));
      };
      // util.promisify(exec/execFile) memakai fungsi khusus ini; ikut dibungkus.
      const key = Symbol.for("nodejs.util.promisify.custom");
      const custom = (orig as unknown as Record<symbol, unknown>)[key];
      if (typeof custom === "function") {
        Object.defineProperty(wrapped, key, {
          value: function (this: unknown, ...args: unknown[]) {
            return (custom as AnyFn).apply(this, withHide(args));
          },
        });
      }
      cp[name] = wrapped;
    }
    syncBuiltinESMExports();
  }
}
