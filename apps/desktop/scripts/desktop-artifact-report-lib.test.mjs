import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { URL } from "node:url";
import { createPackage } from "@electron/asar";
import {
  buildDesktopArtifactReport,
  classifyAsarEntries,
  evaluateDesktopArtifactPolicy
} from "./desktop-artifact-report-lib.mjs";

test("distinguishes Electron main, preload, and metadata bytes", () => {
  assert.deepEqual(
    classifyAsarEntries([
      { path: "/dist-electron/main.js", size: 10 },
      { path: "\\dist-electron\\preload.cjs", size: 20 },
      { path: "/node_modules/@koed-labs/server/dist/cli.js", size: 30 },
      { path: "/package.json", size: 5 }
    ]),
    { main: 40, preload: 20, metadata: 5 }
  );
});

for (const [app, resources, shell, signatureBytes] of [
  ["win-unpacked", "resources", "Koed.exe", 0],
  ["Koed.app", "Contents/Resources", "Contents/MacOS/Koed", 4]
]) {
  test(`inventories the packaged runtime and ASAR in ${app}`, async (t) => {
    const root = mkdtempSync(resolve(tmpdir(), "desktop-report-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const write = (path, content) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    };
    const appPath = resolve(root, app);
    const resourcePath = resolve(appPath, resources);
    write(resolve(appPath, shell), "shell");
    if (signatureBytes)
      write(resolve(appPath, "Contents/_CodeSignature/CodeResources"), "seal");
    write(resolve(resourcePath, "app-dist/index.html"), "renderer");
    write(resolve(resourcePath, "koed-runtime/server.js"), "server");
    write(resolve(resourcePath, "koed-runtime/postgres/bin/postgres"), "pg");
    const source = resolve(root, "source");
    write(resolve(source, "dist-electron/main.js"), "main");
    write(resolve(source, "dist-electron/preload.cjs"), "preload");
    write(resolve(source, "package.json"), '{"name":"desktop"}');
    await createPackage(source, resolve(resourcePath, "app.asar"));

    const { components, payload, totalAppBytes } = buildDesktopArtifactReport({
      appPath
    });
    assert.equal(totalAppBytes, payload.physicalBytes);
    assert.equal(components.electronFrameworkAndShellBytes, 5);
    assert.equal(components.signatureBytes, signatureBytes);
    assert.equal(components.rendererBytes, 8);
    assert.equal(components.appRuntimeBytes, 6);
    assert.equal(components.nativeRuntimeBytes, 2);
    assert.equal(components.mainLogicalBytes, 4);
    assert.equal(components.preloadLogicalBytes, 7);
    assert.equal(components.asarMetadataLogicalBytes, 18);
    assert.deepEqual(payload.packages, [
      { path: `${resources}/app.asar`, name: "desktop", version: null }
    ]);
  });
}

test("enforces Desktop distribution reduction against the fixed baseline", () => {
  const result = evaluateDesktopArtifactPolicy(
    { distributions: { dmgBytes: 90, zipBytes: 70 } },
    { desktopReductionMinimum: 0.2 },
    {
      artifacts: {
        "Koed-0.6.2-arm64.dmg": 100,
        "Koed-0.6.2-arm64.zip": 100
      }
    }
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /dmgBytes/);
});

test("keeps renderer-only packages out of Electron production dependencies", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8")
  );
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
    "@koed-labs/mcp-server",
    "@koed-labs/server",
    "@koed-labs/shared",
    "@workos-inc/node",
    "@workos/authkit-session",
    "ws",
    "zod"
  ]);
  for (const dependency of [
    "@koed-labs/ui",
    "@legendapp/list",
    "@pierre/diffs",
    "@xterm/addon-fit",
    "@xterm/xterm",
    "lucide-react",
    "qrcode",
    "react",
    "react-dom",
    "react-markdown",
    "remark-gfm"
  ]) {
    assert.equal(typeof manifest.devDependencies[dependency], "string");
  }
  const builder = readFileSync(
    new URL("../electron-builder.yml", import.meta.url),
    "utf8"
  );
  assert.match(builder, /from: \.koed-runtime\/node_modules/);
  assert.match(builder, /to: koed-runtime\/node_modules/);
});
