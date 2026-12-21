// Exercise the packaged supervisor IPC and Electron Node runtime without
// starting a GUI. A local bundle digest is not Developer ID attestation.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import console from "node:console";
import {
  inventoryRuntime,
  writeDesktopBundleManifest
} from "../../../apps/desktop/scripts/finalize-runtime-manifests.mjs";
import {
  connectSupervisor,
  requestSupervisor
} from "../../../apps/desktop/src/koed-server/private-supervisor.ts";
import { selectDesktopRuntimeProvider } from "../../../apps/desktop/src/koed-server/runtime-provider.ts";
import { resolveElectronExecutable } from "../../../scripts/electron-executable.mjs";
import { loadLocalAppCredential } from "../../../packages/koed-server/dist/credentials.js";
import { resolveKoedServerPaths } from "../../../packages/koed-server/dist/paths.js";
import { mlxModelConfig } from "../../../packages/shared/dist/index.js";
import {
  buildBundledLocalSmokeEnvironment,
  createBundledLocalSmokeDeps,
  runFullPersonalSmoke
} from "../../../scripts/bundled-local-smoke-lib.mjs";

const root = resolve(import.meta.dirname, "../../..");
const electron = resolveElectronExecutable(root);
const components = resolve(process.env.MLX_COMPONENT_DIR);
const base = resolve(components, "components/base");
const version = JSON.parse(
  readFileSync(
    resolve(base, "node_modules/@koed-labs/server/package.json"),
    "utf8"
  )
).version;
assert.equal(process.platform, "darwin");
assert.equal(process.arch, "arm64");
assert(
  process.env.GGUF_STAGE_DIR &&
    process.env.MLX_STAGE_DIR &&
    process.env.MLX_BENCH_DIR
);
assert(!process.env.MLX_UPGRADE_TEST && !process.env.MLX_CPU_TEST);
process.env.MLX_PACKAGE_VERSION = version;
const { catalog } = await import("./candidate-catalog.mjs");
const work = mkdtempSync(resolve(root, "scratch/mlx-electron-"));
const resources = resolve(work, "Resources");
const runtime = resolve(resources, "koed-runtime");
const server = resolve(runtime, "node_modules/@koed-labs/server/dist");
const koedHome = resolve(work, "mlx-smoke-desktop");
const preload = [
  "--import",
  resolve(import.meta.dirname, "candidate-fixture.mjs")
];
const deps = createBundledLocalSmokeDeps();
let child;
const stop = async () => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit", {
    signal: globalThis.AbortSignal.timeout(90000)
  });
  if (child.connected) child.disconnect();
  else child.kill("SIGTERM");
  await ended;
};
try {
  mkdirSync(koedHome, { mode: 0o700 });
  cpSync(base, runtime, { recursive: true, verbatimSymlinks: true });
  // Include the same legacy native asset tree Desktop ships. Its presence
  // must not override an approved fresh release selection.
  const legacy = resolve(process.env.GGUF_STAGE_DIR, "koed-runtime");
  for (const name of ["postgres", "llama.cpp", "third-party-licenses"])
    cpSync(resolve(legacy, name), resolve(runtime, name), {
      recursive: true,
      verbatimSymlinks: true
    });
  copyFileSync(
    resolve(legacy, "runtime-asset-manifest.json"),
    resolve(runtime, "runtime-asset-manifest.json")
  );
  writeFileSync(
    resolve(server, "native-runtime-catalog-data.mjs"),
    "export const productionNativeRuntimeCatalog = " +
      JSON.stringify(catalog) +
      ";\n"
  );
  writeDesktopBundleManifest(runtime, {
    schemaVersion: 1,
    productVersion: version,
    component: "base",
    target: { platform: "macos", architecture: "arm64" },
    files: inventoryRuntime(runtime)
  });
  const context = await buildBundledLocalSmokeEnvironment({
    root,
    deps,
    koedHome,
    baseEnv: {
      PATH: process.env.PATH,
      HOME: work,
      LANG: "en_US.UTF-8",
      KOED_DEVICE_PROOF_DIR: resolve(work, "proof"),
      ELECTRON_RUN_AS_NODE: "1",
      MLX_STAGE_DIR: process.env.MLX_STAGE_DIR,
      GGUF_STAGE_DIR: process.env.GGUF_STAGE_DIR,
      MLX_BENCH_DIR: process.env.MLX_BENCH_DIR,
      MLX_PACKAGE_VERSION: version,
      MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED: "false",
      MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED: "false"
    }
  });
  const { env } = context;
  delete env.KOED_REPO_ROOT;
  writeFileSync(
    context.envPath,
    "KOED_DEPENDENCY_MODE=bundled-local\nWORK_QUEUE_BACKEND=local\n",
    { mode: 0o600 }
  );
  const open = async (mode) => {
    child = spawn(
      electron,
      [...preload, resolve(server, "desktop-supervisor-entrypoint.js")],
      {
        cwd: work,
        env,
        stdio: ["ignore", "ignore", "pipe", "ipc"]
      }
    );
    let reason = "";
    child.stderr.on("data", (chunk) => {
      reason = (reason + chunk).slice(-900);
    });
    try {
      return await connectSupervisor(child, resources, mode);
    } catch (error) {
      // Keep service output out of the report.
      const code = reason.match(/ERR_[A-Z_]+/)?.[0];
      throw new Error(
        `${mode} handshake failed ${code ?? ""}: ${error.message}`,
        { cause: error }
      );
    }
  };
  const manager = await open("acceleration-management");
  const plan = await requestSupervisor(
    manager,
    "acceleration",
    "runtime-status"
  );
  assert.equal(plan.embeddingRuntime, "swift-mlx");
  assert.equal(
    selectDesktopRuntimeProvider({
      platform: process.platform,
      koedHome,
      plannedEmbeddingRuntime: plan.embeddingRuntime,
      packagedManifest: resolve(runtime, "runtime-asset-manifest.json"),
      exists: existsSync
    }),
    "release"
  );
  const before = await requestSupervisor(manager, "acceleration", "inspect", {
    refresh: true
  });
  assert.equal(before.runtimeReadOnlyReason, null);
  const phases = new Set();
  const installation = await requestSupervisor(
    manager,
    "acceleration",
    "install",
    { mode: "core", expectedRevision: before.revision },
    180000,
    ({ progress }) => phases.add(progress.phase)
  );
  assert(installation.changed);
  for (const phase of ["checking", "downloading", "verifying", "activating"])
    assert(phases.has(phase));
  assert.equal(installation.snapshot.model.key, mlxModelConfig.key);
  await stop();
  console.log("Desktop management supervisor selected and installed MLX");
  const model = JSON.parse(
    execFileSync(
      electron,
      [
        ...preload,
        resolve(runtime, "koed-server/dist/cli.js"),
        "models",
        "install",
        "--kind",
        "embedding",
        "--json"
      ],
      { cwd: work, env, timeout: 150000, encoding: "utf8" }
    )
  );
  assert.equal(model.state, "installed");
  assert.equal(model.sha256, mlxModelConfig.defaultArtifactSha256);
  assert(!existsSync(resolve(koedHome, "runtime/llama.cpp")));
  assert(
    !existsSync(resolve(koedHome, "models/Qwen3-Embedding-0.6B-Q8_0.gguf"))
  );
  env.MLX_OFFLINE = "1";
  let marker;
  for (let pass = 0; pass < 2; pass++) {
    const session = await open("runtime");
    const rpc = (action) =>
      requestSupervisor(session, "status", action, { startup: false });
    if (!pass) await rpc("setup-core");
    const status = await rpc("status");
    assert.equal(status.embeddingService.details.runtimeKind, "swift-mlx");
    assert.equal(status.embeddingService.details.backend, "metal");
    const token = loadLocalAppCredential(resolveKoedServerPaths(env))?.apiToken;
    assert(token);
    if (!pass) {
      const smoke = await runFullPersonalSmoke({
        deps,
        context: { ...context, env: { ...env } },
        steps: [],
        provisionedToken: token
      });
      marker = smoke.marker;
    } else {
      const response = await globalThis.fetch(
        env.MEMORY_API_URL + "/v1/memory/search",
        {
          method: "POST",
          redirect: "error",
          signal: globalThis.AbortSignal.timeout(30000),
          headers: {
            authorization: "Bearer " + token,
            "content-type": "application/json"
          },
          body: JSON.stringify({
            query: marker,
            retrieval_scope: "personal",
            limit: 5
          })
        }
      );
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.embeddingModel, mlxModelConfig.key);
      assert(
        result.vectorHitsCount > 0 &&
          JSON.stringify(result.hits[0]).includes(marker)
      );
    }
    await stop();
    console.log(
      pass
        ? "Desktop offline restart and original event Recall passed"
        : "Desktop first launch and Recall passed"
    );
  }
} finally {
  await stop();
  rmSync(work, { recursive: true, force: true });
}
