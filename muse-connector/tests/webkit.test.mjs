import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

test("legacy WebKit shim installs writable globalThis, ResizeObserver, and AbortController/AbortSignal", async () => {
  const { installLegacyWebkitShims } = await import("../src/lib/webkit.ts");
  const fakeWindow = {};
  installLegacyWebkitShims(fakeWindow);

  assert.equal(fakeWindow.globalThis, fakeWindow);
  const desc = Object.getOwnPropertyDescriptor(fakeWindow, "globalThis");
  assert.equal(desc?.writable, true);
  assert.equal(desc?.configurable, true);
  assert.equal(typeof fakeWindow.ResizeObserver, "function");
  assert.equal(typeof fakeWindow.AbortController, "function");
  assert.equal(typeof fakeWindow.AbortSignal, "function");

  const controller = new fakeWindow.AbortController();
  assert.equal(controller.signal instanceof fakeWindow.AbortSignal, true);
  assert.equal(controller.signal.aborted, false);

  let fnCalls = 0;
  let objCalls = 0;
  let onAbortCalls = 0;
  const fnListener = () => { fnCalls += 1; };
  const objListener = { handleEvent() { objCalls += 1; } };
  controller.signal.addEventListener("abort", fnListener);
  controller.signal.addEventListener("abort", objListener);
  controller.signal.removeEventListener("abort", objListener);
  controller.signal.onabort = () => { onAbortCalls += 1; };

  controller.abort("cancelled");
  assert.equal(controller.signal.aborted, true);
  assert.equal(controller.signal.reason, "cancelled");
  assert.equal(fnCalls, 1);
  assert.equal(objCalls, 0);
  assert.equal(onAbortCalls, 1);
  assert.throws(() => controller.signal.throwIfAborted(), (err) => err === "cancelled");

  // Second abort must be a no-op
  controller.abort("again");
  assert.equal(fnCalls, 1);
  assert.equal(controller.signal.reason, "cancelled");

  // Default AbortError reason when abort() is called with no argument
  const defaultCtrl = new fakeWindow.AbortController();
  defaultCtrl.abort();
  assert.equal(defaultCtrl.signal.reason?.name, "AbortError");
});

test("legacy WebKit shim preserves existing native globals without overwriting", async () => {
  const { installLegacyWebkitShims } = await import("../src/lib/webkit.ts");
  const nativeRO = function NativeRO() {};
  const nativeAC = function NativeAC() {};
  const nativeAS = function NativeAS() {};
  const fakeWindow = {
    ResizeObserver: nativeRO,
    AbortController: nativeAC,
    AbortSignal: nativeAS,
  };
  installLegacyWebkitShims(fakeWindow);
  assert.equal(fakeWindow.ResizeObserver, nativeRO);
  assert.equal(fakeWindow.AbortController, nativeAC);
  assert.equal(fakeWindow.AbortSignal, nativeAS);
});

test("built frontend assets avoid ES2019+ syntax unsupported by Safari 11.1 and lower oklch()", (t) => {
  const assetsDir = path.join(root, "dist", "assets");
  if (!fs.existsSync(assetsDir)) {
    t.skip("dist/assets not built; run pnpm build first");
    return;
  }
  const files = fs.readdirSync(assetsDir);
  const cssFile = files.find((f) => f.endsWith(".css"));
  assert.ok(cssFile, "expected built CSS asset");
  const css = fs.readFileSync(path.join(assetsDir, cssFile), "utf8");
  assert.equal(css.includes("oklch("), false, "built CSS should lower oklch() for Safari 11.1+ target");

  const forbidden = [
    ["logical-assignment", /(\|\|=|&&=|\?\?=)/],
    ["numeric-separator", /\b\d+_\d+\b/],
    ["private-field", /\bthis\.#[a-zA-Z_$]/],
    ["regex-lookbehind", /\(\?<[=!]/],
  ];
  for (const file of files.filter((f) => f.endsWith(".js"))) {
    const code = fs.readFileSync(path.join(assetsDir, file), "utf8");
    for (const [label, pattern] of forbidden) {
      assert.equal(pattern.test(code), false, `${file} contains ${label} unsupported by Safari 11.1`);
    }
  }
});

test("un-transpiled remote approval app.js avoids ES2019-ES2022 syntax/APIs unsupported by older Safari", () => {
  const appJsPath = path.join(root, "src-tauri", "src", "core", "remote_approval_assets", "app.js");
  const code = fs.readFileSync(appJsPath, "utf8");
  const forbidden = [
    ["optional-chaining", /\?\.[a-zA-Z_$(\[]/],
    ["nullish-coalescing", /\?\?/],
    ["Object.fromEntries", /\bObject\.fromEntries\b/],
    ["Array.prototype.flatMap", /\.flatMap\(/],
    ["Array.prototype.at", /\.at\(-?\d+\)/],
    ["logical-assignment", /(\|\|=|&&=|\?\?=)/],
  ];
  for (const [label, pattern] of forbidden) {
    assert.equal(pattern.test(code), false, `remote_approval_assets/app.js contains ${label}`);
  }
});
