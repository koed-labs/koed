import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { createPackage } from "@electron/asar";
import {
  chmodSync,
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import process from "node:process";
import { comparePackageTrees } from "../../../scripts/compare-package-trees.mjs";
import { checkWindowsDesktopCopy } from "./after-pack.mjs";
import {
  prepareWindowsDesktopBuild,
  verifyWindowsDesktopBuild
} from "./windows-desktop-build.mjs";
import {
  desktopRuntimeTarget,
  writeDesktopBundleManifest
} from "./finalize-runtime-manifests.mjs";

test("Desktop runtime targets use canonical platform names", () => {
  assert.deepEqual(desktopRuntimeTarget("win32", "x64"), {
    platform: "windows",
    architecture: "x64"
  });
  assert.deepEqual(desktopRuntimeTarget("darwin", "arm64"), {
    platform: "macos",
    architecture: "arm64"
  });
  assert.deepEqual(desktopRuntimeTarget("linux", "x64"), {
    platform: "linux",
    architecture: "x64"
  });
});

test("Windows Desktop packaging preserves the manifest and the complete service tree", () => {
  const sha256 = "7".repeat(64);
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      component: "base",
      target: { platform: "windows", architecture: "x64" },
      files: [{ path: "app.js", kind: "file", sha256 }]
    })
  );
  const file = {
    location: "filesystem",
    path: "resources/koed-runtime/app.js",
    sha256
  };
  const copy = (files, links = [], actual = manifest) =>
    checkWindowsDesktopCopy({ files, links }, manifest, actual);
  copy([file]);
  assert.throws(() => copy([file], [], Buffer.from("{}")), /manifest changed/);
  assert.throws(() => copy([]), /copy mismatch/);
  assert.throws(
    () => copy([{ ...file, sha256: "8".repeat(64) }]),
    /copy mismatch/
  );
  assert.throws(
    () => copy([file, { ...file, path: file.path + ".old" }]),
    /Unexpected Windows Desktop runtime/
  );
  assert.throws(
    () => copy([file], [file.path + ".link"]),
    /Unexpected Windows Desktop runtime/
  );
  assert.throws(
    () =>
      copy([
        file,
        { location: "asar", path: "resources/app.asar/vendor/agent.exe" }
      ]),
    /binary in ASAR/
  );
});

test("the Windows archive binds the local Electron addons and console launchers to its runtime inventory", async (t) => {
  const checkout = mkdtempSync(resolve(tmpdir(), "koed-desktop-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const app = resolve(checkout, "apps/desktop");
  const staged = resolve(checkout, "scratch/windows-native/electron");
  const launcherRoot = resolve(checkout, "scratch/windows-native/launchers");
  const launcher = "koed-capture-hook.exe";
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const record = resolve(staged, "../build.json");
  const native = resolve(app, ".windows-native");
  const runtime = resolve(app, ".koed-runtime");
  const archive = resolve(app, "archive");
  const sources = resolve(
    import.meta.dirname,
    "../../../scripts/windows-native-addon"
  );
  const components = [
    "desktop-bundle",
    "held-root",
    "dpapi",
    "electron-delay-hook",
    "desktop-launcher"
  ];
  const build = {
    target: "win32-x64",
    electronVersion: "45.2.3",
    sources: Object.fromEntries(
      components.map((name) => [
        name,
        hash(readFileSync(resolve(sources, name + ".cc")))
      ])
    ),
    files: {
      "electron/desktop-bundle.node": hash("reader"),
      "electron/held-root.node": hash("held-root"),
      "electron/dpapi.node": hash("dpapi"),
      "launchers/koed-capture-hook.exe": hash("launcher"),
      "launchers/koed.exe": hash("cli")
    }
  };
  mkdirSync(staged, { recursive: true });
  mkdirSync(launcherRoot);
  mkdirSync(runtime, { recursive: true });
  mkdirSync(archive);
  mkdirSync(resolve(archive, "dist-electron"));
  for (const name of ["preload.cjs", "floating-kin-preload.cjs"])
    writeFileSync(
      resolve(archive, "dist-electron", name),
      'require("electron");'
    );
  writeFileSync(resolve(runtime, "desktop-bundle-manifest.json"), "inventory");
  const prepare = () => prepareWindowsDesktopBuild(app, build.electronVersion);
  for (const mismatch of [
    { target: "win32-arm64" },
    { electronVersion: "0.0.0" }
  ]) {
    writeFileSync(record, JSON.stringify({ ...build, ...mismatch }));
    assert.throws(prepare, /matching local Windows Electron build/);
  }
  for (const name of components) {
    writeFileSync(
      record,
      JSON.stringify({
        ...build,
        sources: { ...build.sources, [name]: hash("changed") }
      })
    );
    assert.throws(prepare, /native source changed/);
  }
  writeFileSync(record, JSON.stringify(build));
  assert.throws(() => prepareWindowsDesktopBuild(app, "0.0.0"), /matching/);
  writeFileSync(resolve(staged, "desktop-bundle.node"), "reader");
  writeFileSync(resolve(staged, "held-root.node"), "held-root");
  writeFileSync(resolve(staged, "dpapi.node"), "dpapi");
  writeFileSync(resolve(launcherRoot, launcher), "launcher");
  writeFileSync(resolve(launcherRoot, "koed.exe"), "cli");
  for (const [file, content] of [
    [launcher, "launcher"],
    ["koed.exe", "cli"]
  ]) {
    writeFileSync(resolve(launcherRoot, file), "different");
    assert.throws(prepare, /digest mismatch/);
    writeFileSync(resolve(launcherRoot, file), content);
  }
  for (const name of ["held-root", "dpapi", "desktop-bundle"]) {
    const addon = resolve(staged, name + ".node");
    writeFileSync(addon, "different");
    assert.throws(prepare, /digest mismatch/);
    writeFileSync(addon, name === "desktop-bundle" ? "reader" : name);
  }
  prepare();
  assert.deepEqual(
    JSON.parse(
      readFileSync(resolve(native, "windows-desktop-build.json"), "utf8")
    ),
    {
      schemaVersion: 1,
      electronVersion: build.electronVersion,
      readerSha256: hash("reader"),
      heldRootSha256: hash("held-root"),
      dpapiSha256: hash("dpapi"),
      captureHookSha256: hash("launcher"),
      cliLauncherSha256: hash("cli"),
      manifestSha256: hash("inventory")
    }
  );
  cpSync(
    resolve(native, "windows-desktop-build.json"),
    resolve(archive, "windows-desktop-build.json")
  );
  await createPackage(archive, resolve(app, "app.asar"));
  const packaged = resolve(app, "windows-native");
  const binaries = [
    "desktop-bundle.node",
    "held-root.node",
    "dpapi.node",
    launcher,
    "bin/koed.exe"
  ];
  mkdirSync(resolve(packaged, "bin"), { recursive: true });
  for (const name of binaries)
    cpSync(resolve(native, name), resolve(packaged, name));
  cpSync(runtime, resolve(app, "koed-runtime"), { recursive: true });
  verifyWindowsDesktopBuild(app, app);
  for (const name of binaries) {
    const binary = resolve(packaged, name);
    writeFileSync(binary, "different");
    assert.throws(
      () => verifyWindowsDesktopBuild(app, app),
      /identity mismatch/
    );
    cpSync(resolve(native, name), binary);
  }
  writeFileSync(
    resolve(app, "koed-runtime/desktop-bundle-manifest.json"),
    "different"
  );
  assert.throws(() => verifyWindowsDesktopBuild(app, app), /identity mismatch/);
});

test("Desktop bundle manifest matches Electron Builder's packaged mode", () => {
  const root = mkdtempSync(resolve(tmpdir(), "koed-bundle-manifest-"));
  const source = resolve(root, "source");
  const packaged = resolve(root, "packaged");
  mkdirSync(source);
  try {
    const bundle = {
      schemaVersion: 1,
      productVersion: "0.8.1",
      component: "base",
      target: desktopRuntimeTarget(process.platform, process.arch),
      files: []
    };
    writeDesktopBundleManifest(source, bundle);
    cpSync(source, packaged, { recursive: true });
    const copy = resolve(packaged, "desktop-bundle-manifest.json");
    assert.deepEqual(JSON.parse(readFileSync(copy, "utf8")), bundle);
    // Windows does not represent separate owner/group/other permission bits.
    if (process.platform !== "win32") {
      chmodSync(copy, 0o644);
      assert.equal(
        statSync(resolve(source, "desktop-bundle-manifest.json")).mode & 0o777,
        0o644
      );
    }
    assert.equal(comparePackageTrees(source, packaged).ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
