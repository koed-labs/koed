import { loadLocalAppCredential } from "../../../packages/koed-server/dist/credentials.js";
import {
  captureDuringOutage,
  checkDiagnostics,
  verifyRecoveryJob
} from "./recovery.mjs";
import { readLocalServiceSecrets } from "../../../packages/koed-server/dist/local-service-secrets.js";
import { resolveKoedServerPaths } from "../../../packages/koed-server/dist/paths.js";
import { embeddingProvenanceSql } from "../../../packages/db/dist/embedding-provenance-sql.js";
import { createRequire } from "node:module";
import {
  mlxModelConfig,
  resolveSupportedEmbeddingModelConfig
} from "../../../packages/shared/dist/index.js";
import process from "node:process";
import console from "node:console";
import assert from "node:assert/strict";
import {
  rmSync,
  mkdtempSync,
  existsSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  lstatSync
} from "node:fs";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import {
  buildBundledLocalSmokeEnvironment,
  createBundledLocalSmokeDeps,
  createSmokeApiToken,
  waitForBundledLocalHealthy,
  runFullPersonalSmoke,
  cleanupBundledLocalSmoke
} from "../../../scripts/bundled-local-smoke-lib.mjs";

const cpu = process.env.MLX_CPU_TEST;
assert([undefined, "fresh", "switch"].includes(cpu));
const switching = process.env.MLX_SWITCH_TEST;
const upgrade = process.env.MLX_UPGRADE_TEST === "1";
assert(!(upgrade && cpu));
const gguf = upgrade || !!cpu;
if (gguf) assert(process.env.GGUF_STAGE_DIR && process.env.GGUF_FIXTURE_PATH);
const recovery = process.env.MLX_RECOVERY_TEST === "1";
assert(!(recovery && (gguf || process.env.MLX_DESKTOP_TEST === "1")));
const idleSeconds = recovery ? 2 : 30;
const expected = gguf ? resolveSupportedEmbeddingModelConfig() : mlxModelConfig;
const root = resolve(import.meta.dirname, "../../..");
const { Client } = createRequire(resolve(root, "packages/db/package.json"))(
  "pg"
);
let storedFingerprint;
async function withDatabase(connectionString, check) {
  const url = new globalThis.URL(connectionString);
  assert(["localhost", "127.0.0.1"].includes(url.hostname));
  assert.equal(url.port, String(context.ports.postgres));
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 5000
  });
  await client.connect();
  try {
    return await check(client);
  } finally {
    await client.end();
  }
}
async function checkVectors(connectionString, expectedMinimum) {
  return withDatabase(connectionString, async (client) => {
    const { rows } = await client.query(`
      SELECT embedding_model, model_artifact_hash, embedding_dimensions, embedding_version,
        tokenizer, input_transform, pooling, normalization, count(*)::int AS count
      FROM memory_embeddings m
      JOIN memory_embeddings_1024 v ON v.memory_embedding_id = m.id
      GROUP BY 1,2,3,4,5,6,7,8`);
    assert.equal(rows.length, 1, "Expected one indexed identity");
    const {
      rows: [stored]
    } = await client.query(`
      SELECT md5(string_agg(v::text || v.xmin::text, ',' ORDER BY v.memory_embedding_id)) AS fingerprint
      FROM memory_embeddings_1024 v`);
    if (storedFingerprint)
      assert.equal(
        stored.fingerprint,
        storedFingerprint,
        "Stored vectors changed on restart"
      );
    storedFingerprint = stored.fingerprint;
    const { count, ...identity } = rows[0];
    assert(count >= expectedMinimum);
    assert.deepEqual(identity, {
      embedding_model: expected.key,
      model_artifact_hash: expected.defaultArtifactSha256,
      embedding_dimensions: expected.dimensions,
      embedding_version: expected.key,
      tokenizer: expected.tokenizer,
      input_transform: expected.inputTransform,
      pooling: expected.pooling,
      normalization: expected.normalization
    });
    // Deliberately rank a wrong identity and a missing fingerprint above a
    // valid row. The production predicate must reject them before LIMIT.
    const filtered = await client.query(
      `
      WITH samples AS (
        SELECT m.*, s.score FROM memory_embeddings m CROSS JOIN (VALUES (1),(2),(3)) s(score)
      ), me AS (
        SELECT CASE WHEN score = 3 THEN $2 ELSE embedding_model END AS embedding_model,
          CASE WHEN score = 2 THEN NULL ELSE model_artifact_hash END AS model_artifact_hash,
          embedding_dimensions, embedding_version, tokenizer, input_transform, pooling, normalization, score
        FROM samples
      ) SELECT score FROM me WHERE embedding_model=$1 AND ${embeddingProvenanceSql("me")}
        ORDER BY score DESC LIMIT 1`,
      [expected.key, gguf ? mlxModelConfig.key : "qwen3-0.6b"]
    );
    assert.equal(filtered.rows[0]?.score, gguf ? 2 : 1);
    return count;
  });
}
const sourceCli = resolve(root, "packages/koed-server/dist/cli.js");
const packaged = process.env.MLX_PACKAGE_CLI;
const cli = packaged ? realpathSync(packaged) : sourceCli;
const version = JSON.parse(
  readFileSync(resolve(root, "packages/koed-server/package.json"), "utf8")
).version;
if (packaged) {
  assert(
    cli.startsWith(realpathSync(root) + "/scratch/mlx-npm-") &&
      cli.endsWith("/package/bin/koed.js")
  );
  assert(process.env.MLX_COMPONENT_DIR && process.env.GGUF_STAGE_DIR);
  assert(!upgrade && !cpu && process.env.MLX_DESKTOP_TEST !== "1");
}
if (switching) {
  assert(["gguf-metal", "mlx-metal"].includes(switching));
  assert(
    !upgrade && !cpu && !recovery && !packaged && !process.env.MLX_DESKTOP_TEST
  );
  assert(process.env.GGUF_STAGE_DIR && process.env.GGUF_FIXTURE_PATH);
}
const preload = [
  "--import",
  resolve(import.meta.dirname, "candidate-fixture.mjs")
];
const deps = createBundledLocalSmokeDeps();
const baseEnv = {
  PATH: process.env.PATH,
  LANG: "en_US.UTF-8",
  MLX_BENCH_DIR: resolve(process.env.MLX_BENCH_DIR),
  MLX_STAGE_DIR: resolve(process.env.MLX_STAGE_DIR),
  GGUF_STAGE_DIR: process.env.GGUF_STAGE_DIR,
  GGUF_FIXTURE_PATH: process.env.GGUF_FIXTURE_PATH,
  MLX_CPU_TEST: cpu,
  ...(switching ? { MLX_SWITCH_TEST: switching } : {}),
  ...(upgrade ? { MLX_UPGRADE_TEST: "legacy" } : {}),
  ...(cpu === "fresh" ? { KOED_EMBEDDING_ACCELERATION: "cpu" } : {}),
  KOED_EMBEDDING_GPU_IDLE_UNLOAD_SECONDS: String(idleSeconds),
  MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED: "false",
  MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED: "false"
};
const home = mkdtempSync(resolve(root, "scratch/mlx-smoke-"));
const context = await buildBundledLocalSmokeEnvironment({
  root,
  deps,
  koedHome: home,
  baseEnv
});
const env = context.env;
if (switching) {
  // The switch path requires the standard data directory, not an override.
  delete env.KOED_POSTGRES_HOST;
  delete env.KOED_POSTGRES_DATA_DIR;
}
if (packaged) {
  delete env.KOED_REPO_ROOT;
  env.MLX_PACKAGE_VERSION = version;
  env.MLX_COMPONENT_DIR = resolve(process.env.MLX_COMPONENT_DIR);
}
if (upgrade) {
  env.KOED_EMBEDDING_MODEL_PATH = resolve(home, "models/operator.gguf");
  env.KOED_EMBEDDING_MODEL_SHA256 = expected.defaultArtifactSha256;
}
env.HOME = mkdtempSync(resolve(root, "scratch/mlx-host-"));
env.KOED_DEVICE_PROOF_DIR = resolve(env.HOME, "proof");
writeFileSync(
  context.envPath,
  "KOED_DEPENDENCY_MODE=bundled-local\nWORK_QUEUE_BACKEND=local\n",
  {
    mode: 0o600
  }
);
const invoke = (...args) => {
  const result = spawnSync(
    process.execPath,
    [...preload, cli, ...args, "--json"],
    { env, cwd: root, encoding: "utf8", timeout: 120000 }
  );
  if (
    result.status !== 0 &&
    !(
      (args[0] === "doctor" ||
        (switching &&
          args[0] === "runtime" &&
          args[1] === "status" &&
          args.includes("--check-embedding-switch")) ||
        (args[0] === "models" && args[1] === "status")) &&
      result.status === 1 &&
      result.stdout
    )
  )
    throw new Error(
      args.join(" ") +
        " failed: " +
        (result.error?.message ?? result.stderr + result.stdout).slice(-750)
    );
  return JSON.parse(result.stdout);
};
function checkFailedStart() {
  const failed = spawnSync(process.execPath, [...preload, cli, "start"], {
    env: { ...env, MLX_OFFLINE: "1" },
    cwd: root,
    encoding: "utf8",
    timeout: 45000
  });
  assert.ifError(failed.error);
  assert.equal(failed.status, 1);
  assert.match(failed.stdout + failed.stderr, /models install/);
}
const run = deps.spawnSync;
deps.spawnSync = (command, args, options) =>
  run(
    command,
    args[0] === sourceCli ? [...preload, cli, ...args.slice(1)] : args,
    options
  );
let child;
const steps = [];
async function runInstallerSmoke() {
  if (packaged) {
    const asset = `https://github.com/koed-labs/koed/releases/download/v${version}/koed-base-${version}-macos-arm64.tar.gz`;
    const base = invoke(
      "components",
      "install",
      "--component",
      "base",
      "--version",
      version,
      "--archive-url",
      asset,
      "--manifest-url",
      asset + ".manifest.json"
    );
    assert.equal(base.state, "active");
    const status = invoke("components", "status");
    assert.equal(status.components.base, "active");
    assert.equal(status.activeVersion, version);
    console.log("Packaged CLI activated its verified Base component");
  }
  if (process.env.MLX_DESKTOP_TEST === "1") {
    assert(!gguf);
    const setup = spawnSync(
      process.execPath,
      [...preload, resolve(import.meta.dirname, "desktop-setup.mjs")],
      { cwd: root, env, encoding: "utf8", timeout: 150000 }
    );
    assert.equal(setup.status, 0, setup.stderr.slice(-700));
  } else {
    const install = invoke(
      "runtime",
      "install",
      "--provider",
      "release",
      "--dependency-mode",
      "bundled-local"
    );
    assert(install.ok);
  }
  if (!upgrade && cpu !== "fresh")
    assert(!existsSync(resolve(home, "runtime/llama.cpp")));
  if (cpu === "switch") {
    const status = invoke("runtime", "status", "--provider", "release");
    assert.equal(
      status.cpuTransition.allowed,
      true,
      status.cpuTransition.reason
    );
    const switched = invoke(
      "runtime",
      "install",
      "--provider",
      "release",
      "--dependency-mode",
      "bundled-local",
      "--confirm-cpu-switch",
      status.selectionId
    );
    assert.equal(switched.executionPolicy, "cpu");
    assert.equal(
      invoke("runtime", "status", "--provider", "release").executionPolicy,
      "cpu"
    );
  }
  console.log("Verified native release installed");
  const model = invoke(
    "models",
    cpu === "switch" ? "status" : "install",
    "--kind",
    "embedding"
  );
  assert.equal(model.state, "installed");
  assert.equal(model.manifest.key, expected.key);
  if (!gguf)
    assert(!existsSync(resolve(home, "models/Qwen3-Embedding-0.6B-Q8_0.gguf")));
  const damageCheckpoint = () => {
    const generation = realpathSync(model.modelPath);
    assert(generation.startsWith(realpathSync(home) + "/models/.mlx-"));
    const tokenizer = resolve(generation, "tokenizer.json");
    const file = lstatSync(tokenizer);
    assert(file.isFile() && file.nlink === 1);
    writeFileSync(tokenizer, "broken fixture");
    return generation;
  };
  if (process.env.MLX_DESKTOP_TEST === "1") {
    const nativeStatus = () =>
      invoke("runtime", "status", "--provider", "release");
    const selectionId = nativeStatus().selectionId;
    const generation = damageCheckpoint();
    assert.throws(() => invoke("runtime", "validate"), /models install/);
    checkFailedStart();
    // Full status requires a credential. Exercise both status and doctor
    // after an initialized home fails to restart in the recovery test below.
    assert(
      !existsSync(
        resolve(resolveKoedServerPaths(env).postgresDataDir, "PG_VERSION")
      )
    );
    assert.equal(
      invoke("models", "status", "--kind", "embedding").state,
      "checksum_mismatch"
    );
    console.log("Failed offline start detected before database launch");
    const repair = invoke("models", "install", "--kind", "embedding");
    assert.equal(repair.state, "installed");
    assert.notEqual(realpathSync(repair.modelPath), generation);
    assert.equal(nativeStatus().selectionId, selectionId);
    console.log(
      "Desktop low disk rejection and isolated checkpoint repair passed"
    );
  }
  env.MLX_OFFLINE = "1";
  if (!gguf)
    assert.equal(
      invoke("models", "install", "--kind", "embedding").state,
      "installed"
    );
  assert.equal(
    invoke("models", "status", "--kind", "embedding").state,
    "installed"
  );
  console.log("Pinned bundle installed and verified offline");
  const validation = invoke("runtime", "validate");
  assert.equal(validation.backend, cpu ? "cpu" : "metal");
  assert.equal(
    validation.embeddingRuntime,
    gguf ? "llama-server" : "swift-mlx"
  );
  assert.equal(validation.executionPolicy, cpu ? "cpu" : "auto");
  assert.equal(validation.artifactHash, model.sha256);
  console.log(
    "Verified installed inference",
    validation.embeddingRuntime,
    validation.backend
  );
  let count = 0;
  let marker;
  const isolated = { ...context, env: { ...env } };
  let previousCapacity, interrupted, jobId;
  for (let pass = 0; pass < 2; pass++) {
    if (upgrade && pass) {
      const status = () => invoke("runtime", "status", "--provider", "release");
      const original = status();
      assert.equal(original.embeddingRuntime, "llama-server");
      env.MLX_UPGRADE_TEST = "dual";
      const repaired = invoke(
        "runtime",
        "install",
        "--provider",
        "release",
        "--dependency-mode",
        "bundled-local"
      );
      assert.equal(repaired.changed, false);
      assert.equal(status().selectionId, original.selectionId);
      assert.equal(
        invoke("models", "status", "--kind", "embedding").modelPath,
        env.KOED_EMBEDDING_MODEL_PATH
      );
      console.log(
        "Legacy GGUF selection and custom model path preserved offline"
      );
    }
    const logs = [];
    child = spawn(process.execPath, [...preload, cli, "start"], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        logs.push(chunk.toString());
        if (logs.length > 40) logs.shift();
      });
    await waitForBundledLocalHealthy({
      deps,
      context,
      child,
      logs,
      timeoutMs: packaged ? 240000 : 90000,
      pollIntervalMs: 1500
    });
    const health = await (
      await globalThis.fetch(env.EMBEDDING_SERVICE_URL + "/health")
    ).json();
    assert.equal(health.runtimeKind, gguf ? "llama-server" : "swift-mlx");
    assert.equal(health.artifactHash, expected.defaultArtifactSha256);
    if (cpu) assert.match(health.acceleration, /^cpu;runtime=llama.cpp;/);
    else if (upgrade)
      assert.match(health.acceleration, /^metal;runtime=llama\.cpp;/);
    else assert.equal(health.acceleration, "metal;runtime=swift-mlx");
    const secrets = readLocalServiceSecrets(resolveKoedServerPaths(env));
    assert.equal(secrets.state, "valid");
    const capacity = await globalThis.fetch(
      env.EMBEDDING_SERVICE_URL + "/capacity/identity",
      {
        headers: {
          "x-koed-embedding-token": secrets.secrets.EMBEDDING_SERVICE_TOKEN
        },
        redirect: "error"
      }
    );
    assert.equal(capacity.status, 200);
    const identity = await capacity.json();
    assert.equal(identity.runtimeKind, health.runtimeKind);
    assert.equal(identity.backendClass, cpu ? "cpu" : "metal");
    assert.equal(
      identity.runtimeSettings.gpuIdleUnloadSeconds,
      cpu ? 0 : idleSeconds
    );
    if (!gguf)
      assert.match(identity.runtimeVersion, /^swift-mlx-[0-9a-f]{64}$/);
    if (previousCapacity) assert.deepEqual(identity, previousCapacity);
    previousCapacity = identity;
    if (!pass) checkDiagnostics(invoke, identity);
    // The API Token helper hydrates database credentials and its own queue
    // defaults from the generated env file. Keep those out of the next launch.
    if (recovery && !pass) {
      isolated.env.MEMORY_API_TOKEN = await createSmokeApiToken({
        deps,
        context: isolated
      });
      interrupted = await captureDuringOutage(
        isolated.env,
        secrets.secrets.EMBEDDING_SERVICE_TOKEN,
        damageCheckpoint,
        resolveKoedServerPaths(env).runtimeStatePath
      );
      marker = interrupted.marker;
      jobId = await withDatabase(isolated.env.DATABASE_URL, (client) =>
        verifyRecoveryJob(client, interrupted.eventId)
      );
      checkDiagnostics(invoke, identity, true);
    } else if (!pass) {
      let provisionedToken;
      if (packaged) {
        invoke("setup", "core");
        provisionedToken = loadLocalAppCredential(
          resolveKoedServerPaths(env)
        )?.apiToken;
        assert(
          provisionedToken,
          "Expected packaged setup to provision its local credential"
        );
      }
      const smoke = await runFullPersonalSmoke({
        provisionedToken,
        deps,
        context: isolated,
        steps
      });
      marker = smoke.marker;
      count = await checkVectors(isolated.env.DATABASE_URL, 1);
    } else {
      if (recovery) {
        await withDatabase(isolated.env.DATABASE_URL, (client) =>
          verifyRecoveryJob(client, interrupted.eventId, jobId)
        );
        count = await checkVectors(isolated.env.DATABASE_URL, 1);
        checkDiagnostics(invoke, identity);
      }
      // Re-query the original event. Creating another near-identical event
      // would test timestamp ranking instead of persisted-vector reuse.
      const response = await globalThis.fetch(
        env.MEMORY_API_URL + "/v1/memory/search",
        {
          method: "POST",
          redirect: "error",
          signal: globalThis.AbortSignal.timeout(30000),
          headers: {
            authorization: "Bearer " + isolated.env.MEMORY_API_TOKEN,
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
      const recall = await response.json();
      assert.equal(recall.embeddingModel, expected.key);
      assert.equal(recall.embeddingDimensions, 1024);
      assert(
        recall.vectorHitsCount > 0,
        "Expected a semantic hit on the existing event"
      );
      assert(
        JSON.stringify(recall.hits[0]).includes(marker),
        "Expected the original event as the first hit"
      );
      assert.equal(await checkVectors(isolated.env.DATABASE_URL, count), count);
    }
    console.log(
      pass
        ? "Offline restart and Recall passed"
        : recovery
          ? "Failed wake diagnosed and original job retained"
          : "First start and Recall passed"
    );
    // Let the parent event loop reap the supervisor while the CLI polls it.
    const exited = once(child, "exit", {
      signal: globalThis.AbortSignal.timeout(90_000)
    });
    const stop = spawn(process.execPath, [...preload, cli, "stop", "--json"], {
      env,
      cwd: root,
      stdio: "ignore",
      timeout: 90_000
    });
    const [[code]] = await Promise.all([once(stop, "exit"), exited]);
    assert.equal(code, 0, "koed stop failed");
    child = null;
    if (recovery && !pass) {
      assert.throws(() => invoke("runtime", "validate"), /models install/);
      checkFailedStart();
      for (const diagnostic of [
        invoke("status").embeddingService,
        invoke("doctor").checks.find((c) => c.id === "embeddingService")
      ]) {
        assert.equal(diagnostic.state, "needs_attention");
        assert.equal(diagnostic.details.runtimeKind, "swift-mlx");
        assert.equal(diagnostic.details.backend, undefined);
        assert.match(diagnostic.action, /models install/);
      }
      delete env.MLX_OFFLINE;
      assert.equal(
        invoke("models", "install", "--kind", "embedding").state,
        "installed"
      );
      env.MLX_OFFLINE = "1";
    }
    if (!gguf) {
      const status = invoke("runtime", "status", "--provider", "release");
      assert.equal(status.cpuTransition.allowed, false);
    }
  }
}
try {
  if (switching) {
    const { runSwitchSmoke } = await import("./switch-smoke.mjs");
    await runSwitchSmoke({ deps, context, cli, preload, invoke, withDatabase });
  } else await runInstallerSmoke();
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit", {
      signal: globalThis.AbortSignal.timeout(60_000)
    });
    child.kill("SIGTERM");
    await exited;
  }
  await cleanupBundledLocalSmoke({ deps, context, child: null });
  rmSync(env.HOME, { recursive: true, force: true });
}
