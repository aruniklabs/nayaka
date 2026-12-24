import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";

// Uji guard yang dipakai main.ts tanpa menjalankan Electron: potong objek
// safeStorageGuard dari sumber, lalu jalankan dengan stub safeStorage.
const source = readFileSync("src/main/main.ts", "utf8");
const start = source.indexOf("const safeStorageGuard = {");
const end = source.indexOf("const logsDir");
assert.ok(start > 0 && end > start, "guard is in main.ts, before logsDir");
const js = transformSync(source.slice(start, end), { loader: "ts" }).code;

interface Stub {
  isEncryptionAvailable?: () => boolean;
  isAsyncEncryptionAvailable?: () => Promise<boolean>;
}

interface Guard {
  available(): boolean;
  init(timeoutMs?: number): Promise<void>;
}

function guard(stub: Stub): Guard {
  return new Function("safeStorage", `${js}\nreturn safeStorageGuard;`)(stub) as Guard & { asyncAvailable?: boolean };
}

test("safe-storage guard: varian baru dipakai setelah init", async () => {
  const g = guard({ isAsyncEncryptionAvailable: async () => true });
  assert.equal(g.available(), false, "sebelum init tidak ada varian lama yang bisa dipakai");
  await g.init();
  assert.equal(g.available(), true);
});

test("safe-storage guard: hasil false dari varian baru dihormati, bukan ditimpa varian lama", async () => {
  const g = guard({ isEncryptionAvailable: () => true, isAsyncEncryptionAvailable: async () => false });
  await g.init();
  assert.equal(g.available(), false);
});

test("safe-storage guard: hanya varian lama tersedia", async () => {
  for (const value of [true, false]) {
    const g = guard({ isEncryptionAvailable: () => value });
    await g.init();
    assert.equal(g.available(), value);
  }
});

test("safe-storage guard: varian baru melempar error jatuh ke varian lama", async () => {
  const g = guard({
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => {
      throw new Error("no keyring");
    },
  });
  await g.init();
  assert.equal(g.available(), true, "kegagalan async tidak boleh mematikan enkripsi yang masih bisa dipakai");
});

test("safe-storage guard: varian lama melempar error tetap menghasilkan boolean", () => {
  const g = guard({
    isEncryptionAvailable: () => {
      throw new Error("app not ready");
    },
  });
  assert.equal(g.available(), false);
});

test("safe-storage guard: safeStorage tanpa kedua varian tetap boolean", async () => {
  const g = guard({});
  assert.equal(g.available(), false);
  await g.init();
  assert.equal(g.available(), false);
});

test("safe-storage guard: init yang menggantung tidak menahan startup dan memakai varian lama", async () => {
  const g = guard({ isEncryptionAvailable: () => true, isAsyncEncryptionAvailable: () => new Promise<boolean>(() => {}) });
  const t0 = Date.now();
  await g.init(50);
  assert.ok(Date.now() - t0 < 1000, "kembali setelah batas waktu");
  assert.equal(g.available(), true, "jatuh ke varian lama");
});

test("safe-storage guard: hasil async yang datang setelah batas waktu tetap dipakai", async () => {
  let done!: (v: boolean) => void;
  const g = guard({ isAsyncEncryptionAvailable: () => new Promise<boolean>((r) => { done = r; }) });
  await g.init(20);
  assert.equal(g.available(), false);
  done(true);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(g.available(), true);
});

test("main.ts: init ditunggu di app.whenReady sebelum window dan registry dibuat", () => {
  const ready = source.slice(source.indexOf("app.whenReady().then("));
  const body = ready.slice(0, ready.indexOf("app.on(\"before-quit\""));
  assert.match(body, /whenReady\(\)\.then\(async \(\) =>/);
  const iInit = body.indexOf("await safeStorageGuard.init()");
  const iWin = body.indexOf("createWindow()");
  assert.ok(iInit > 0 && iWin > iInit, "await init sebelum createWindow");
  assert.ok(!/void safeStorageGuard\.init\(\)/.test(source), "tidak ada init tanpa await");
  // registry() hanya dipanggil dari handler/layanan yang dimulai setelah createWindow.
  const iReg = body.search(/\bregistry\(\)/);
  assert.ok(iReg === -1 || iReg > iInit, "registry() tidak dipanggil sebelum init");
});
