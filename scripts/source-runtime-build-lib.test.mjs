import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import { afterEach, test } from "node:test";
import { spawnPnpm } from "./spawn-pnpm.mjs";
import {
  acquireSourceRuntimeLock,
  calculateSourceRuntimeFingerprint,
  checkSourceRuntime,
  prepareSourceRuntime,
  reclaimStaleSourceRuntimeLock,
  releaseSourceRuntimeLease,
  releaseSourceRuntimeLock,
  resolveSourceRuntimeBuildPaths,
  resolveSourceRuntimePackageClosure,
  verifySourceRuntimeToolchain
} from "./source-runtime-build-lib.mjs";

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const write = (root, path, value = "") => {
  const target = resolve(root, path);
  mkdirSync(resolve(target, ".."), { recursive: true });
  writeFileSync(target, value);
};

const createFixture = () => {
  const scratch = resolve(import.meta.dirname, "../scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(resolve(scratch, "koed-source-runtime-"));
  roots.push(root);
  const lock = "lockfileVersion: '9.0'\n";
  write(
    root,
    "package.json",
    `${JSON.stringify({ packageManager: "pnpm@11.1.2" })}\n`
  );
  write(root, "pnpm-lock.yaml", lock);
  write(root, "node_modules/.pnpm/lock.yaml", lock);
  write(
    root,
    "pnpm-workspace.yaml",
    'packages:\n  - "apps/*"\n  - "packages/*"\n'
  );
  write(root, "build-config.json", '{"target":"node"}\n');
  write(
    root,
    "apps/service/package.json",
    `${JSON.stringify({
      name: "@test/service",
      dependencies: { "@test/shared": "workspace:*" }
    })}\n`
  );
  write(root, "apps/service/src/index.ts", "export const value = 1;\n");
  write(
    root,
    "packages/shared/package.json",
    `${JSON.stringify({ name: "@test/shared" })}\n`
  );
  write(root, "packages/shared/src/index.ts", "export const shared = 1;\n");
  write(root, "assets/prompt.md", "prompt one\n");
  const spec = {
    rootPackages: ["@test/service"],
    extraInputs: [
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "build-config.json",
      "assets"
    ],
    requiredOutputs: ["apps/service/dist/index.js"],
    copiedTrees: [{ source: "assets", output: "apps/service/dist/assets" }]
  };
  return { root, spec };
};

const options = (spec, extra = {}) => ({
  spec,
  pnpmVersion: "11.1.2",
  nodeVersion: "24.1.0",
  platform: "test",
  architecture: "test",
  identify: (pid) => `test-process:${pid}`,
  isRunning: (pid) => pid === process.pid,
  ...extra
});

const writeOutputs = (root) => {
  write(root, "apps/service/dist/index.js", "export const value = 1;\n");
  write(root, "apps/service/dist/assets/prompt.md", "prompt one\n");
};

test(
  "reads the active Windows pnpm version without a command shell",
  { skip: process.platform !== "win32" },
  () => {
    const { root } = createFixture();
    const previous = process.env.npm_execpath;
    try {
      for (const name of ["pnpm.cjs", "pnpm.mjs"]) {
        write(
          root,
          `pnpm test & literal/${name}`,
          'process.stdout.write(process.argv[2] === "--version" ? "11.1.2\\n" : JSON.stringify(process.argv.slice(2)));\n'
        );
        process.env.npm_execpath = resolve(root, "pnpm test & literal", name);
        assert.equal(verifySourceRuntimeToolchain(root), "11.1.2");
        const args = ["deploy", "path with spaces & % ! (x) ' caf\u00e9"];
        const result = spawnPnpm(args, { encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), args);
      }
    } finally {
      if (previous === undefined) delete process.env.npm_execpath;
      else process.env.npm_execpath = previous;
    }
  }
);

test("resolves the transitive workspace package closure", () => {
  const { root, spec } = createFixture();
  assert.deepEqual(
    resolveSourceRuntimePackageClosure(root, spec).map((entry) => entry.name),
    ["@test/service", "@test/shared"]
  );
});

test("calculates a stable fingerprint and includes untracked inputs", () => {
  const { root, spec } = createFixture();
  const first = calculateSourceRuntimeFingerprint(root, options(spec));
  const second = calculateSourceRuntimeFingerprint(root, options(spec));
  assert.equal(first.fingerprint, second.fingerprint);

  write(root, "apps/service/src/untracked.ts", "export const added = true;\n");
  const changed = calculateSourceRuntimeFingerprint(root, options(spec));
  assert.notEqual(first.fingerprint, changed.fingerprint);
});

test("includes root configuration and copied assets", () => {
  const { root, spec } = createFixture();
  const first = calculateSourceRuntimeFingerprint(root, options(spec));
  write(root, "build-config.json", '{"target":"browser"}\n');
  const configChanged = calculateSourceRuntimeFingerprint(root, options(spec));
  assert.notEqual(first.fingerprint, configChanged.fingerprint);

  write(root, "assets/prompt.md", "prompt two\n");
  const assetChanged = calculateSourceRuntimeFingerprint(root, options(spec));
  assert.notEqual(configChanged.fingerprint, assetChanged.fingerprint);
});

test("invalidates source preparation when an explicit release catalog changes", () => {
  const { root, spec } = createFixture();
  const key = "KOED_TEST_RELEASE_CATALOG";
  const previous = process.env[key];
  spec.catalogInputs = [key];
  try {
    const before = calculateSourceRuntimeFingerprint(root, options(spec));
    process.env[key] = resolve(root, "release-catalog.json");
    write(root, "release-catalog.json", '{"manifestSha256":"first"}\n');
    const first = calculateSourceRuntimeFingerprint(root, options(spec));
    assert.notEqual(first.fingerprint, before.fingerprint);
    write(root, "release-catalog.json", '{"manifestSha256":"second"}\n');
    const second = calculateSourceRuntimeFingerprint(root, options(spec));
    assert.notEqual(second.fingerprint, first.fingerprint);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test("optional component pins invalidate preparation when added, changed or removed", async () => {
  const { root, spec } = createFixture();
  const path = "config/source-component-catalog.json";
  spec.optionalInputs = [path];
  const settings = options(spec, { runBuild: () => writeOutputs(root) });
  await prepareSourceRuntime(root, settings);
  write(root, path, '{"version":"first"}');
  await assert.rejects(checkSourceRuntime(root, settings));
  await prepareSourceRuntime(root, settings);
  write(root, path, '{"version":"second"}');
  await assert.rejects(checkSourceRuntime(root, settings));
  await prepareSourceRuntime(root, settings);
  rmSync(resolve(root, path));
  await assert.rejects(checkSourceRuntime(root, settings));
  await prepareSourceRuntime(root, settings);
  await checkSourceRuntime(root, settings);
});

test("builds once and skips a current runtime", async () => {
  const { root, spec } = createFixture();
  let builds = 0;
  const runBuild = () => {
    builds += 1;
    writeOutputs(root);
  };
  const first = await prepareSourceRuntime(root, options(spec, { runBuild }));
  const second = await prepareSourceRuntime(root, options(spec, { runBuild }));
  assert.equal(first.state, "built");
  assert.equal(second.state, "current");
  assert.equal(builds, 1);
});

test("detects catalog outputs overwritten by a later workspace build and refuses a live-runtime rebuild", async () => {
  const { root, spec } = createFixture();
  spec.integrityOutputs = ["apps/service/dist/index.js"];
  const build = () => writeOutputs(root);
  const settings = options(spec, { runBuild: build });
  await prepareSourceRuntime(root, settings);
  await checkSourceRuntime(root, options(spec));
  write(root, "apps/service/dist/index.js", "export const catalog = null;\n");
  await assert.rejects(checkSourceRuntime(root, options(spec)), /do not match/);
  await prepareSourceRuntime(root, settings);
  await checkSourceRuntime(root, options(spec, { leasePid: process.pid }));
  write(root, "apps/service/dist/index.js", "export const catalog = null;\n");
  await assert.rejects(
    prepareSourceRuntime(root, settings),
    /supervisor is using/
  );
});

test("removes deleted-source outputs before rebuilding the runtime closure", async () => {
  const { root, spec } = createFixture();
  await prepareSourceRuntime(
    root,
    options(spec, { runBuild: () => writeOutputs(root) })
  );
  write(
    root,
    "apps/service/dist/removed-route.js",
    "export const old = true;\n"
  );
  write(root, "packages/shared/dist/removed-contract.js", "export {};\n");
  write(root, "packages/shared/tsconfig.tsbuildinfo", "old build state\n");
  write(root, "apps/service/src/index.ts", "export const value = 2;\n");
  await prepareSourceRuntime(
    root,
    options(spec, {
      runBuild: () => {
        assert.equal(
          existsSync(resolve(root, "apps/service/dist/removed-route.js")),
          false
        );
        assert.equal(
          existsSync(resolve(root, "packages/shared/dist/removed-contract.js")),
          false
        );
        assert.equal(
          existsSync(resolve(root, "packages/shared/tsconfig.tsbuildinfo")),
          false
        );
        assert.equal(
          existsSync(resolve(root, "packages/shared/src/index.ts")),
          true
        );
        writeOutputs(root);
      }
    })
  );
  assert.equal(
    (await checkSourceRuntime(root, options(spec))).state,
    "current"
  );
});

test("keeps the dirty marker after a failed build and source revert", async () => {
  const { root, spec } = createFixture();
  await prepareSourceRuntime(
    root,
    options(spec, { runBuild: () => writeOutputs(root) })
  );
  const manifestPath = resolveSourceRuntimeBuildPaths(root).manifestPath;
  const previousManifest = readFileSync(manifestPath, "utf8");
  const originalSource = readFileSync(
    resolve(root, "apps/service/src/index.ts"),
    "utf8"
  );
  write(root, "apps/service/src/index.ts", "export const value = 2;\n");

  await assert.rejects(
    prepareSourceRuntime(
      root,
      options(spec, {
        runBuild: () => {
          write(root, "apps/service/dist/index.js", "partial\n");
          throw new Error("compile failed");
        }
      })
    ),
    /compile failed/
  );
  write(root, "apps/service/src/index.ts", originalSource);

  assert.equal(readFileSync(manifestPath, "utf8"), previousManifest);
  assert.equal(
    existsSync(resolveSourceRuntimeBuildPaths(root).dirtyPath),
    true
  );
  await assert.rejects(
    checkSourceRuntime(root, options(spec)),
    /do not match the current checkout/
  );
});

test("an interrupted service rebuild preserves the complete control-plane CLI", async () => {
  const { root, spec } = createFixture();
  write(
    root,
    "apps/service/package.json",
    JSON.stringify({
      name: "@test/service",
      dependencies: { "@koed-labs/server": "workspace:*" }
    })
  );
  write(
    root,
    "packages/koed-server/package.json",
    JSON.stringify({ name: "@koed-labs/server", type: "module" })
  );
  write(root, "packages/koed-server/src/cli.ts", "export {};\n");
  const cli = resolve(root, "packages/koed-server/dist/cli.js");
  const tree = resolve(root, "packages/koed-server/dist/cli-command-tree.js");
  const writeCli = () => {
    write(
      root,
      "packages/koed-server/dist/cli.js",
      'import { help } from "./cli-command-tree.js"; console.log(help);\n'
    );
    write(
      root,
      "packages/koed-server/dist/cli-command-tree.js",
      'export const help = "Usage: koed [command]";\n'
    );
  };
  await prepareSourceRuntime(
    root,
    options(spec, {
      runBuild: () => {
        writeOutputs(root);
        writeCli();
      }
    })
  );
  const previousTree = readFileSync(tree);
  write(root, "apps/service/src/index.ts", "export const value = 2;\n");
  await assert.rejects(
    prepareSourceRuntime(
      root,
      options(spec, {
        runBuild: () => {
          write(root, "apps/service/dist/index.js", "partial\n");
          write(
            root,
            "packages/koed-server/dist/cli.js",
            'import { help } from "./cli-command-tree.js"; console.log(help);\n'
          );
          throw new Error("service build interrupted");
        }
      })
    ),
    /service build interrupted/
  );
  const help = spawnSync(process.execPath, [cli, "--help"], {
    encoding: "utf8"
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: koed/);
  assert.deepEqual(readFileSync(tree), previousTree);
  await assert.rejects(
    checkSourceRuntime(root, options(spec)),
    /do not match the current checkout/
  );
});

test("does not publish a manifest when inputs change during the build", async () => {
  const { root, spec } = createFixture();
  await assert.rejects(
    prepareSourceRuntime(
      root,
      options(spec, {
        runBuild: () => {
          writeOutputs(root);
          write(root, "apps/service/src/index.ts", "export const value = 3;\n");
        }
      })
    ),
    /inputs changed during the build/
  );
  const paths = resolveSourceRuntimeBuildPaths(root);
  assert.equal(existsSync(paths.manifestPath), false);
  assert.equal(existsSync(paths.dirtyPath), true);
});

test("treats malformed manifests and missing outputs as stale", async () => {
  const { root, spec } = createFixture();
  await prepareSourceRuntime(
    root,
    options(spec, { runBuild: () => writeOutputs(root) })
  );
  const paths = resolveSourceRuntimeBuildPaths(root);
  write(
    root,
    "node_modules/.cache/koed/source-runtime-build.json",
    "bad json\n"
  );
  await assert.rejects(
    checkSourceRuntime(root, options(spec)),
    /do not match the current checkout/
  );

  await prepareSourceRuntime(
    root,
    options(spec, { runBuild: () => writeOutputs(root) })
  );
  rmSync(resolve(root, "apps/service/dist/index.js"));
  await assert.rejects(
    checkSourceRuntime(root, options(spec)),
    /Missing: apps\/service\/dist\/index.js/
  );
  assert.equal(existsSync(paths.dirtyPath), false);
});

test("blocks a stale build while a live supervisor lease exists", async () => {
  const { root, spec } = createFixture();
  await prepareSourceRuntime(
    root,
    options(spec, { runBuild: () => writeOutputs(root) })
  );
  await checkSourceRuntime(root, options(spec, { leasePid: process.pid }));
  write(root, "apps/service/src/index.ts", "export const value = 4;\n");
  await assert.rejects(
    prepareSourceRuntime(
      root,
      options(spec, { runBuild: () => writeOutputs(root) })
    ),
    /source supervisor is using them/
  );
  assert.equal(
    await releaseSourceRuntimeLease(root, process.pid, options(spec)),
    true
  );
});

test("fails when installed dependencies do not match the checkout", () => {
  const { root, spec } = createFixture();
  write(root, "node_modules/.pnpm/lock.yaml", "different\n");
  assert.throws(
    () => calculateSourceRuntimeFingerprint(root, options(spec)),
    /Run: pnpm install/
  );
});

test("uses an exclusive preparation lock", async () => {
  const { root } = createFixture();
  const lockOptions = {
    identify: (pid) => `test-process:${pid}`,
    isRunning: (pid) => pid === process.pid
  };
  const first = await acquireSourceRuntimeLock(root, lockOptions);
  try {
    await assert.rejects(
      acquireSourceRuntimeLock(root, {
        ...lockOptions,
        timeoutMs: 20,
        pollIntervalMs: 5
      }),
      /Timed out/
    );
  } finally {
    assert.equal(releaseSourceRuntimeLock(first), true);
  }
});

test("reclaims a stale lock without deleting its replacement", () => {
  const { root } = createFixture();
  const paths = resolveSourceRuntimeBuildPaths(root);
  mkdirSync(paths.lockDir, { recursive: true });
  const staleOwner = {
    pid: 41,
    processIdentity: "stale-process",
    acquiredAt: "2026-08-27T00:00:00.000Z"
  };
  writeFileSync(
    resolve(paths.lockDir, "owner.json"),
    `${JSON.stringify(staleOwner)}\n`
  );

  const replacement = {
    pid: 42,
    processIdentity: "replacement-process",
    acquiredAt: "2026-08-27T00:00:01.000Z"
  };
  const staleObservation = { owner: staleOwner };
  assert.equal(
    reclaimStaleSourceRuntimeLock(paths.lockDir, staleObservation),
    true
  );
  mkdirSync(paths.lockDir);
  writeFileSync(
    resolve(paths.lockDir, "owner.json"),
    `${JSON.stringify(replacement)}\n`
  );

  assert.equal(
    reclaimStaleSourceRuntimeLock(paths.lockDir, staleObservation),
    false
  );
  assert.deepEqual(
    JSON.parse(readFileSync(resolve(paths.lockDir, "owner.json"), "utf8")),
    replacement
  );
});

test("configures Desktop preparation before Electron startup", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  const rootManifest = JSON.parse(
    readFileSync(resolve(repoRoot, "package.json"), "utf8")
  );
  const desktopManifest = JSON.parse(
    readFileSync(resolve(repoRoot, "apps/desktop/package.json"), "utf8")
  );
  assert.equal(
    rootManifest.scripts["source-runtime:prepare"],
    "node scripts/source-runtime-build.mjs prepare"
  );
  assert.equal(
    rootManifest.scripts["source-runtime:check"],
    "node scripts/source-runtime-build.mjs check"
  );
  assert.equal(
    desktopManifest.scripts.prestart,
    "pnpm -w source-runtime:prepare"
  );
  assert.equal(desktopManifest.scripts.start, "pnpm build && electron .");
});
