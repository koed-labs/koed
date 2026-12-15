import assert from "node:assert/strict";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  appRuntimePackages,
  finalizeStagedAppRuntime,
  packageDirectories,
  pruneSharedAppRuntimeMetadata
} from "./app-runtime-staging.mjs";

const roots = [];
test.afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const write = (path, content = "export {};\n") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

test("enumerates packages without pnpm lifecycle temporary directories", () => {
  const root = mkdtempSync(resolve(tmpdir(), "koed-shared-runtime-"));
  roots.push(root);
  const modules = resolve(root, "node_modules");
  const packages = [
    "argon2",
    "@koed-labs/shared",
    "argon2/node_modules/native-addon"
  ];
  for (const name of packages)
    write(resolve(modules, name, "package.json"), "{}\n");
  for (const name of [".tmp", "argon2/node_modules/.tmp", ".pnpm", ".bin"])
    mkdirSync(resolve(modules, name), { recursive: true });

  assert.deepEqual(
    packageDirectories(modules).sort(),
    packages.map((name) => resolve(modules, name)).sort()
  );
});

const requiredSharedFixtures = [
  "node_modules/@koed-labs/api/dist/browser-approval/index.html",
  "node_modules/@koed-labs/db/dist/index.js",
  "node_modules/@koed-labs/db/dist/connection.js",
  "node_modules/@koed-labs/db/dist/user-api-token-repository.js",
  "node_modules/@koed-labs/db/drizzle/meta/_journal.json",
  "node_modules/@koed-labs/mcp-server/dist/prompts/mcp-server-instructions.md",
  "node_modules/@koed-labs/mcp-server/dist/prompts/codex-global-agent-guidance.md",
  "node_modules/@koed-labs/mcp-server/integrations/pi/package.json",
  "node_modules/@koed-labs/mcp-server/integrations/pi/extensions/koed.mjs",
  "node_modules/@koed-labs/mcp-server/integrations/pi/extensions/structured-result.mjs",
  "node_modules/@koed-labs/mcp-server/integrations/pi/koed-home.mjs",
  "node_modules/@koed-labs/mcp-server/integrations/pi/runtime-client.mjs",
  "node_modules/@koed-labs/mcp-server/integrations/pi/memory-answer-delivery-policy.mjs",
  "node_modules/@koed-labs/mcp-server/integrations/pi/memory-answer-delivery-policy.d.mts",
  "node_modules/@koed-labs/mcp-server/integrations/pi/pi-memory-delivery.mjs",
  "node_modules/@koed-labs/mcp-server/integrations/pi/pi-memory-delivery.d.mts",
  "node_modules/@koed-labs/mcp-server/integrations/pi/managed-rpc-host.mjs",
  "node_modules/@koed-labs/mcp-server/integrations/pi/managed-permissions.mjs"
];

test("staged services can link Desktop entrypoints but only use registered file operations", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "koed-shared-runtime-"));
  roots.push(root);
  for (const entry of requiredSharedFixtures) write(resolve(root, entry));
  const shared = resolve(root, "node_modules/@koed-labs/shared");
  write(resolve(shared, "package.json"), '{"type":"module"}');
  const source = resolve(root, "source.mjs");
  write(source, "export const source = true;");
  const entry = resolve(shared, "dist/service.js");
  write(
    resolve(shared, "dist/windows-runtime.js"),
    "export const withWindowsLocalServiceSecrets = () => 2;"
  );
  write(
    entry,
    [
      'export { reopenInstalledWindowsCli, reopenInstalledWindowsServer, installedWindowsAddons } from "./windows-installed.js";',
      'export { reopenWindowsDevelopmentServer } from "./windows-development.js";',
      'export { withWindowsLocalServiceSecrets } from "./windows-runtime.js";'
    ].join("\n")
  );
  for (const name of ["windows-development", "windows-installed"])
    linkSync(source, resolve(shared, "dist", name + ".js"));
  finalizeStagedAppRuntime(root);
  const api = await import(pathToFileURL(entry).href);
  assert.equal(api.withWindowsLocalServiceSecrets(), 2);
  for (const open of [
    api.reopenInstalledWindowsCli,
    api.reopenInstalledWindowsServer,
    api.installedWindowsAddons,
    api.reopenWindowsDevelopmentServer
  ])
    assert.throws(open, /cannot open a Windows Desktop profile/);
  assert.equal((await import(pathToFileURL(source).href)).source, true);
});

test("Windows Desktop services retain the installed profile opener only", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "koed-windows-runtime-"));
  roots.push(root);
  for (const entry of requiredSharedFixtures) write(resolve(root, entry));
  const shared = resolve(root, "node_modules/@koed-labs/shared");
  write(resolve(shared, "package.json"), '{"type":"module"}');
  const installed = resolve(shared, "dist/windows-installed.js");
  const development = resolve(shared, "dist/windows-development.js");
  write(
    installed,
    "export const reopenInstalledWindowsServer = env => env.KOED_HOME;"
  );
  write(
    development,
    "export const reopenWindowsDevelopmentServer = () => true;"
  );
  finalizeStagedAppRuntime(root, { unsignedWindowsDesktop: true });
  const { reopenInstalledWindowsServer } = await import(
    pathToFileURL(installed).href
  );
  assert.equal(reopenInstalledWindowsServer({ KOED_HOME: root }), root);
  const { reopenWindowsDevelopmentServer } = await import(
    pathToFileURL(development).href
  );
  assert.throws(
    reopenWindowsDevelopmentServer,
    /cannot open a Windows Desktop profile/
  );
});

test("finalizes one symlink-free shared app-runtime graph with stable wrappers", () => {
  const root = mkdtempSync(resolve(tmpdir(), "koed-shared-runtime-"));
  roots.push(root);
  for (const service of appRuntimePackages) {
    for (const entry of service.entries) {
      write(resolve(root, "node_modules", service.package, entry));
    }
  }
  for (const entry of requiredSharedFixtures) {
    write(resolve(root, entry), "fixture\n");
  }
  const bin = resolve(root, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync("../@koed-labs/api/dist/index.js", resolve(bin, "api"));
  write(resolve(root, "node_modules", ".pnpm", "lock.yaml"));
  write(resolve(root, "package.json"), "{}\n");

  const runtimeCatalog = resolve(
    root,
    "node_modules/@koed-labs/server/dist/component-manifest-catalog-data.js"
  );
  write(
    runtimeCatalog,
    'export const productionComponentManifestCatalog = { productVersion: "must-not-survive" };\n'
  );
  const result = finalizeStagedAppRuntime(root);
  assert.equal(
    readFileSync(runtimeCatalog, "utf8"),
    "export const productionComponentManifestCatalog = null;\n"
  );
  write(
    runtimeCatalog,
    'export const productionComponentManifestCatalog = { productVersion: "rebuild" };\n'
  );
  finalizeStagedAppRuntime(root);
  assert.equal(
    readFileSync(runtimeCatalog, "utf8"),
    "export const productionComponentManifestCatalog = null;\n"
  );
  assert.equal(result.required.length > 10, true);
  assert.equal(existsSync(bin), false);
  assert.equal(existsSync(resolve(root, "node_modules", ".pnpm")), false);
  assert.equal(existsSync(resolve(root, "package.json")), false);
  const wrapper = readFileSync(
    resolve(root, "api", "dist", "index.js"),
    "utf8"
  );
  assert.match(wrapper, /node_modules\/@koed-labs\/api\/dist\/index\.js/);
  assert.match(wrapper, /process\.argv\[1\]/);
  const serverWrapper = readFileSync(
    resolve(root, "koed-server", "dist", "cli.js"),
    "utf8"
  );
  assert.match(
    serverWrapper,
    /node_modules\/@koed-labs\/server\/dist\/cli\.js/
  );
  const guidancePath = resolve(
    root,
    "mcp-server/dist/prompts/codex-global-agent-guidance.md"
  );
  assert.equal(readFileSync(guidancePath, "utf8"), "fixture\n");
  assert.equal(
    result.required.includes(
      "mcp-server/dist/prompts/codex-global-agent-guidance.md"
    ),
    true
  );
  pruneSharedAppRuntimeMetadata(root);
  assert.equal(readFileSync(guidancePath, "utf8"), "fixture\n");
  const piPackage = resolve(
    root,
    "node_modules/@koed-labs/mcp-server/integrations/pi/package.json"
  );
  assert.equal(readFileSync(piPackage, "utf8"), "fixture\n");
  rmSync(piPackage);
  assert.throws(
    () => finalizeStagedAppRuntime(root),
    /integrations\/pi\/package\.json/
  );
});

test("nulls the runtime catalog without rewriting its hard-linked workspace source", () => {
  const root = mkdtempSync(resolve(tmpdir(), "koed-shared-runtime-"));
  roots.push(root);
  const runtimeRoot = resolve(root, "runtime");
  for (const service of appRuntimePackages) {
    for (const entry of service.entries) {
      write(resolve(runtimeRoot, "node_modules", service.package, entry));
    }
  }
  for (const entry of requiredSharedFixtures) {
    write(resolve(runtimeRoot, entry), "fixture\n");
  }
  const workspaceCatalog = resolve(
    root,
    "packages/koed-server/dist/component-manifest-catalog-data.js"
  );
  const embedded =
    'export const productionComponentManifestCatalog = { productVersion: "0.0.0" };\n';
  write(workspaceCatalog, embedded);
  const runtimeCatalog = resolve(
    runtimeRoot,
    "node_modules/@koed-labs/server/dist/component-manifest-catalog-data.js"
  );
  linkSync(workspaceCatalog, runtimeCatalog);

  finalizeStagedAppRuntime(runtimeRoot);
  assert.equal(
    readFileSync(runtimeCatalog, "utf8"),
    "export const productionComponentManifestCatalog = null;\n"
  );
  assert.equal(readFileSync(workspaceCatalog, "utf8"), embedded);
});

test("prunes package documentation but preserves runtime MCP prompt Markdown", () => {
  const root = mkdtempSync(resolve(tmpdir(), "koed-shared-runtime-"));
  roots.push(root);
  const prompt = resolve(
    root,
    "node_modules/@koed-labs/mcp-server/dist/prompts/ai-client/worker-developer.md"
  );
  const documentation = resolve(root, "node_modules/example/README.md");
  const lockfile = resolve(root, "node_modules/example/pnpm-lock.yaml");
  const nativeSource = resolve(root, "node_modules/sharp/src/pipeline.cc");
  write(prompt, "Runtime prompt\n");
  write(documentation, "Package documentation\n");
  write(lockfile, "lockfileVersion: 9\n");
  write(nativeSource, "build-only source\n");
  write(
    resolve(root, "node_modules/example/package.json"),
    '{"name":"example","version":"1.0.0"}\n'
  );

  pruneSharedAppRuntimeMetadata(root);

  assert.equal(existsSync(prompt), true);
  assert.equal(existsSync(documentation), false);
  assert.equal(existsSync(lockfile), false);
  assert.equal(existsSync(nativeSource), false);
});

test("prunes repository placeholders and directories left empty", () => {
  const root = mkdtempSync(resolve(tmpdir(), "koed-shared-runtime-"));
  roots.push(root);
  const packageRoot = resolve(root, "node_modules/runtime-fixture");
  const emptyTypes = resolve(packageRoot, "types/nested");
  const placeholder = resolve(packageRoot, "lib/llhttp/.gitkeep");
  const runtimeFile = resolve(packageRoot, "lib/index.js");
  mkdirSync(emptyTypes, { recursive: true });
  write(placeholder, "");
  write(runtimeFile);
  write(resolve(packageRoot, "lib/.tsbuildinfo"));
  write(resolve(packageRoot, "lib/tsconfig-cjs.tsbuildinfo"));
  write(resolve(packageRoot, ".env.example"));
  write(
    resolve(packageRoot, "package.json"),
    '{"name":"runtime-fixture","version":"1.0.0"}\n'
  );

  pruneSharedAppRuntimeMetadata(root);

  assert.equal(existsSync(resolve(packageRoot, "types")), false);
  assert.equal(existsSync(resolve(packageRoot, "lib/llhttp")), false);
  assert.deepEqual(readdirSync(resolve(packageRoot, "lib")), ["index.js"]);
  assert.deepEqual(readdirSync(packageRoot).sort(), ["lib", "package.json"]);
});
