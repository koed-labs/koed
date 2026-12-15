#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { validatedElectronRuntime } from "./koed-component-runtime-policy.mjs";
import { extractFrozenComponents } from "./component-runtime-extraction.mjs";
import { resolveElectronExecutable } from "./electron-executable.mjs";
import { platformKey } from "./koed-server-package-lib.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const options = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  const name = process.argv[index];
  const value = process.argv[index + 1];
  if (
    !new Set([
      "--release-dir",
      "--electron-bin",
      "--privacy-transformers-cache",
      "--variant"
    ]).has(name) ||
    !value
  )
    throw new Error(`Unknown or incomplete option: ${name}`);
  options.set(name, value);
}
const releaseDir = resolve(options.get("--release-dir") ?? "");
if (!options.has("--release-dir"))
  throw new Error(
    "Provide --release-dir with the assembled component release."
  );
const releaseRelative = relative(repoRoot, releaseDir);
if (
  !isAbsolute(releaseRelative) &&
  !releaseRelative.startsWith(`..${sep}`) &&
  releaseRelative !== ".."
)
  throw new Error("The assembled release must be outside the source checkout.");
const electronBin = options.get("--electron-bin")
  ? resolve(options.get("--electron-bin"))
  : process.platform === "darwin" || process.platform === "win32"
    ? resolveElectronExecutable(repoRoot)
    : undefined;
const distributionPath = readdirSync(releaseDir)
  .filter((name) => /^koed-distribution-.*\.json$/.test(name))
  .map((name) => resolve(releaseDir, name));
assert.equal(distributionPath.length, 1, "expected one distribution manifest");
const distribution = JSON.parse(readFileSync(distributionPath[0], "utf8"));
const isLinux = distribution.target.platform === "linux";
assert.equal(
  distribution.target.platform,
  platformKey(),
  "run this smoke on the native artifact target"
);
assert.equal(
  distribution.target.architecture,
  process.arch,
  "run this smoke on the native artifact architecture"
);
const variant = options.get("--variant") ?? (isLinux ? "cpu" : undefined);
if (isLinux ? !["cpu", "cuda"].includes(variant) : variant !== undefined)
  throw new Error("--variant cpu|cuda applies only to Linux x64 components.");
const privacyIdentity = variant ? `privacy-${variant}` : "privacy";
const electronSupported = !isLinux;
for (const component of ["base", privacyIdentity]) {
  const artifact = distribution.components[component];
  const manifest = JSON.parse(
    readFileSync(resolve(releaseDir, artifact.manifest), "utf8")
  );
  assert.ok(
    manifest.runtimes.some(
      (runtime) =>
        runtime.kind === "node" &&
        runtime.runtimeRange === ">=24 <27" &&
        runtime.nodeRange === ">=24 <27" &&
        runtime.minimumNapi === 10 &&
        runtime.modulesAbi === undefined
    ),
    `${component} is missing the Node 24–26 N-API compatibility record`
  );
  if (electronSupported)
    assert.ok(
      manifest.runtimes.some(
        (runtime) =>
          runtime.kind === "electron" &&
          runtime.runtimeRange === `=${validatedElectronRuntime.version}` &&
          runtime.nodeRange === `=${validatedElectronRuntime.nodeVersion}` &&
          runtime.modulesAbi === validatedElectronRuntime.modulesAbi &&
          runtime.minimumNapi === validatedElectronRuntime.napiVersion
      ),
      `${component} is missing the measured Electron compatibility record`
    );
}

const nativeSmoke = String.raw`
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const root = process.argv[2];
const base = createRequire(path.join(root, 'components/base/package.json'));
const privacy = createRequire(path.join(process.argv[3], 'package.json'));
(async () => {
  const argon2 = base('argon2');
  const hash = await argon2.hash('compatibility-fixture', { type: argon2.argon2id });
  assert.equal(await argon2.verify(hash, 'compatibility-fixture'), true);
  assert.equal(await argon2.verify(hash, 'wrong-fixture'), false);
  const sharp = privacy('sharp');
  const png = await sharp({ create: { width: 2, height: 3, channels: 4, background: '#336699' } }).png().toBuffer();
  assert.deepEqual(await sharp(png).metadata().then(({width,height}) => [width,height]), [2,3]);
  const onnx = privacy('onnxruntime-node');
  assert.equal(typeof onnx.InferenceSession.create, 'function');
  const msgpackr = base('msgpackr');
  const windows = process.platform === 'win32';
  if (process.platform === 'linux' || windows) {
    const msgpackrRequire = createRequire(base.resolve('msgpackr'));
    const extractorEntry = msgpackrRequire.resolve('msgpackr-extract');
    assert.equal(extractorEntry, path.join(root, 'components/base/node_modules/msgpackr-extract/index.js'));
    const extractorRequire = createRequire(extractorEntry);
    const loader = extractorRequire('node-gyp-build-optional-packages');
    const selected = loader.resolve(path.dirname(extractorEntry));
    const binary = windows ? 'msgpackr-extract-win32-x64/node.napi.node' : 'msgpackr-extract-linux-x64/node.napi.glibc.node';
    assert.equal(selected, path.join(root, 'components/base/node_modules/@msgpackr-extract', binary));
    const extractor = msgpackrRequire('msgpackr-extract');
    const input = Uint8Array.from([0xa3, 0x66, 0x6f, 0x6f]);
    assert.equal(extractor.extractStrings(0, input.length, input.buffer), 'foo');
    assert.equal(msgpackr.isNativeAccelerationEnabled, true);
  }
  const value = { id: 7, name: 'native-addon-fixture', values: [1, 2, 3] };
  const packr = new msgpackr.Packr({ useRecords: false });
  assert.deepEqual(packr.unpack(packr.pack(value)), value);
  const pty = base('node-pty');
  const terminal = pty.spawn(
    windows ? path.join(process.env.SystemRoot, 'System32', 'cmd.exe') : '/bin/sh',
    windows ? ['/d', '/q', '/c', 'echo koed-pty-ok&exit /b 7'] : ['-c', 'printf koed-pty-ok; exit 7'],
    { name: 'xterm-color', cols: 80, rows: 24, cwd: path.dirname(root), env: process.env, ...(windows ? { useConptyDll: true } : {}) }
  );
  let output = '';
  const result = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { terminal.kill(); reject(new Error('PTY timeout')); }, 5000);
    terminal.onData((chunk) => { output += chunk; });
    terminal.onExit((event) => { clearTimeout(timeout); resolve(event); });
  });
  assert.match(output, /koed-pty-ok/);
  assert.equal(result.exitCode, 7);
  console.log(JSON.stringify({ok:true,checks:['argon2 hash/verify','sharp image encode/decode','onnxruntime addon load','msgpackr pack/unpack','node-pty terminal IO/exit']}));
})().catch((error) => { console.error(error); process.exitCode = 1; });
`;
const scratch = mkdtempSync(resolve(tmpdir(), "koed-component-runtime-"));
const privacyRoot = resolve(scratch, "components/privacy");
const nativeSmokePath = resolve(scratch, "native-smoke.cjs");
writeFileSync(nativeSmokePath, nativeSmoke);
const run = (executable, args, env = process.env) => {
  const environment = { ...env };
  delete environment.NODE_PATH;
  const result = spawnSync(executable, args, {
    cwd: scratch,
    encoding: "utf8",
    env: environment,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${executable} ${args.join(" ")} failed (${result.status}): ${result.stderr}\n${result.stdout}`
    );
  return JSON.parse(result.stdout.trim());
};

let completed = false;
try {
  await extractFrozenComponents(
    releaseDir,
    distribution.components,
    privacyIdentity,
    scratch
  );
  const electronIdentity = electronSupported
    ? run(
        electronBin,
        [
          "-p",
          "JSON.stringify({electron:process.versions.electron,node:process.versions.node,modules:process.versions.modules,napi:Number(process.versions.napi),platform:process.platform,arch:process.arch})"
        ],
        { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
      )
    : null;
  if (electronSupported) {
    assert.equal(electronIdentity.platform, process.platform);
    assert.equal(electronIdentity.arch, process.arch);
    assert.deepEqual(
      {
        version: electronIdentity.electron,
        nodeVersion: electronIdentity.node,
        modulesAbi: electronIdentity.modules,
        napiVersion: electronIdentity.napi
      },
      validatedElectronRuntime
    );
  }
  const nodeResult = run(process.execPath, [
    nativeSmokePath,
    scratch,
    privacyRoot
  ]);
  const electronResult = electronSupported
    ? run(electronBin, [nativeSmokePath, scratch, privacyRoot], {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1"
      })
    : null;
  const nodeIdentity = {
    node: process.versions.node,
    modules: process.versions.modules,
    napi: Number(process.versions.napi),
    platform: process.platform,
    arch: process.arch
  };
  let inference;
  if (options.has("--privacy-transformers-cache")) {
    const cache = resolve(options.get("--privacy-transformers-cache"));
    const validator = resolve(
      repoRoot,
      "scripts/validate-packaged-privacy-runtime.mjs"
    );
    const args = [
      validator,
      "--runtime-root",
      privacyRoot,
      "--transformers-cache",
      cache,
      "--provider",
      "cpu"
    ];
    inference = {
      node: run(process.execPath, args),
      electron: electronSupported
        ? run(electronBin, args, {
            ...process.env,
            ELECTRON_RUN_AS_NODE: "1"
          })
        : null
    };
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        releaseDir,
        variant,
        privacyRoot,
        electronSupported,
        archives: Object.fromEntries(
          Object.entries(distribution.components).map(
            ([component, artifact]) => [
              component,
              {
                name: artifact.archive,
                sha256: artifact.archiveSha256,
                manifestSha256: artifact.manifestSha256
              }
            ]
          )
        ),
        nodeIdentity,
        electronIdentity,
        node: nodeResult,
        electron: electronResult,
        privacyInference:
          inference ?? "skipped; provide --privacy-transformers-cache"
      },
      null,
      2
    )
  );
  completed = true;
} catch (error) {
  console.error(`Compatibility smoke diagnostics are preserved at ${scratch}`);
  throw error;
} finally {
  if (completed) rmSync(scratch, { recursive: true, force: true });
}
