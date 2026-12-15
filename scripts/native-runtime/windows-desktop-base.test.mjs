import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  verifyWindowsDesktopBase,
  verifyWindowsDesktopPrivacy
} from "./windows-desktop-base.mjs";
import {
  verifyWindowsDesktopEngines,
  verifyWindowsEngineTree
} from "./windows-desktop-engines.mjs";

const pinnedAddon = "node_modules/node-pty/prebuilds/win32-x64/pty.node";

function stage(t) {
  const root = mkdtempSync(join(tmpdir(), "koed-windows-base-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("a local engine pin covers names, contents and notices", (t) => {
  const root = stage(t);
  const sha = (value) => createHash("sha256").update(value).digest("hex");
  const expected = sha(
    JSON.stringify([
      ["LICENSE", sha("terms")],
      ["bin/app.exe", sha("MZ")]
    ])
  );
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/app.exe"), "MZ");
  const notice = join(root, "LICENSE");
  writeFileSync(notice, "terms");
  assert.deepEqual(verifyWindowsEngineTree(root, expected), [
    "LICENSE",
    "bin/app.exe"
  ]);
  writeFileSync(notice, "changed");
  assert.throws(
    () => verifyWindowsEngineTree(root, expected),
    /inventory mismatch/
  );
  writeFileSync(notice, "terms");
  writeFileSync(join(root, "bin/extra.dll"), "MZ");
  assert.throws(
    () => verifyWindowsEngineTree(root, expected),
    /inventory mismatch/
  );
});

test("engine sources must contain exactly the pinned pair; a shell-only build remains possible", (t) => {
  const root = stage(t);
  assert.deepEqual(verifyWindowsDesktopEngines(root, { packaged: true }), []);
  mkdirSync(join(root, "postgres"));
  assert.throws(() => verifyWindowsDesktopEngines(root), /Expected only/);
  assert.throws(
    () => verifyWindowsDesktopBase(root, { packaged: true }),
    /Empty Windows engine/
  );
  mkdirSync(join(root, "llama.cpp"));
  writeFileSync(join(root, "postgres/initdb.exe"), "fixture");
  assert.throws(() => verifyWindowsDesktopEngines(root), /inventory mismatch/);
  writeFileSync(join(root, "service.js"), "fixture");
  assert.throws(() => verifyWindowsDesktopEngines(root), /Expected only/);
});

test("reports missing pinned binaries while ignoring ordinary assets", (t) => {
  const root = stage(t);
  writeFileSync(join(root, "helper.dll.txt"), "documentation");
  assert.throws(
    () => verifyWindowsDesktopBase(root),
    (error) => {
      assert.match(error.message, /^Missing Windows Base binaries: /);
      assert.ok(error.message.includes(pinnedAddon));
      return true;
    }
  );
});

test("checks the digest even at a reviewed addon path", (t) => {
  const root = stage(t);
  const file = join(root, pinnedAddon);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "MZchanged");
  assert.throws(() => verifyWindowsDesktopBase(root), {
    message: "Windows Base binary digest mismatch: " + pinnedAddon
  });
});

test("Windows Privacy staging requires the pinned ONNX and Sharp binaries", (t) => {
  const root = stage(t);
  assert.throws(
    () => verifyWindowsDesktopPrivacy(root),
    (error) => {
      assert.match(error.message, /sharp-win32-x64\.node/);
      assert.match(error.message, /onnxruntime_binding\.node/);
      return true;
    }
  );
  const dll = join(
    root,
    "node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll"
  );
  mkdirSync(dirname(dll), { recursive: true });
  writeFileSync(dll, "changed");
  assert.throws(
    () => verifyWindowsDesktopPrivacy(root),
    /Windows Privacy binary digest mismatch/
  );
});

for (const [name, contents] of [
  ["extra.NoDe", "addon"],
  ["extra.DLL", "library"],
  ["extra.exe", "executable"],
  ["extra.pdb", "symbols"],
  ["extra.so.1.2", "shared library"],
  ["extra.dylib", "dynamic library"],
  ["disguised.js", "MZpayload"],
  ["disguised.json", "\x7fELFpayload"]
]) {
  test(`rejects an unreviewed binary named ${name}`, (t) => {
    const root = stage(t);
    mkdirSync(join(root, "nested"));
    writeFileSync(join(root, "nested", name), contents);
    assert.throws(() => verifyWindowsDesktopBase(root), {
      message: "Unreviewed Windows Base binary: nested/" + name
    });
  });
}
