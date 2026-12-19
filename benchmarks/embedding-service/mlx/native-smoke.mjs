import process from "node:process";
import console from "node:console";
// Small, untimed acceptance check through the production service client.
import { spawn, execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { once } from "node:events";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { parseArgs } from "node:util";
import { loadServiceModules } from "./service-modules.mjs";

const { values: flags } = parseArgs({
  options: { staged: { type: "boolean" } }
});
const { staged, serviceModule, shared } = await loadServiceModules(
  flags.staged
);
const { MlxServerClient, mlxSocketRequest } = await serviceModule("mlx-server");
const { resolveEnv } = await serviceModule("env-config");
const { EmbeddingRuntime } = await serviceModule("runtime");
const { createEmbeddingLogger } = await serviceModule("logging");
const { mlxModelKey, verifyMlxCheckpoint } = shared;
const work = process.env.MLX_BENCH_DIR;
assert(work);
await verifyMlxCheckpoint(resolve(work, "model"));
if (staged)
  console.log({
    base: staged.pins.baseArchiveSha256,
    mlx: staged.pins.swift.archiveSha256
  });
// Keep the configured TCP port occupied across startup, wake and recovery.
let connections = 0;
const listener = createServer((socket) => {
  connections++;
  socket.destroy();
}).listen(0, "127.0.0.1");
await once(listener, "listening");
const port = listener.address().port;
listener.unref();
const config = resolveEnv({
  KOED_INTERNAL_EMBEDDING_RUNTIME: "swift-mlx",
  KOED_INTERNAL_MLX_BINARY:
    staged?.mlx ?? resolve(work, "swift/koed-mlx-server"),
  MODEL_PATH: resolve(work, "model"),
  MODEL_KEY: mlxModelKey,
  LLAMA_EMBEDDING_SERVER_PORT: String(port),
  LLAMA_SERVER_STARTUP_TIMEOUT_SECONDS: "15",
  KOED_EMBEDDING_GPU_IDLE_UNLOAD_SECONDS: "1"
});
const children = [];
let authorization;
let socketPath;
const childRequest = (url, init) => mlxSocketRequest(socketPath, url, init);
const logger = createEmbeddingLogger("critical");
const runtime = new EmbeddingRuntime(
  config,
  logger,
  (options) =>
    new MlxServerClient(config, logger, options, undefined, (...args) => {
      assert.equal(args[1][2], "--socket");
      assert.notEqual(args[1][3], socketPath);
      socketPath = args[1][3];
      authorization = "Bearer " + args[2].env.KOED_MLX_CHILD_TOKEN;
      const child = spawn(...args);
      children.push(child);
      return child;
    })
);
function rssMiB() {
  const child = children.at(-1);
  if (child.exitCode !== null || child.signalCode !== null) return 0;
  return (
    Number(
      execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], {
        encoding: "utf8"
      }).trim()
    ) / 1024
  );
}
const url = "http://127.0.0.1:" + port + "/health";
try {
  await runtime.loadEmbeddingModel();
  console.log("Metal readiness passed");
  const server = await runtime.requireEmbeddingServer();
  assert.equal(runtime.embeddingAcceleration().backend, "metal");
  assert.equal((await childRequest(url)).status, 401);
  const text = "漢字と日本語 🧑🏽‍💻 café e\u0301";
  const ids = (await server.tokenize(text)).map((t) => t.tokenId);
  assert.equal(await server.detokenize(ids), text);
  const first = await runtime.embedText([text], "interactive");
  const batch = await runtime.embedText(["hello", text], "background");
  assert.equal(batch.measuredTokens, ids.length + 3);
  assert.equal(batch.vectors.length, 2);
  for (const v of batch.vectors) {
    assert.equal(v.length, 1024);
    assert(Math.abs(Math.hypot(...v) - 1) < 1e-5);
  }
  const matches = (v) =>
    assert(v.reduce((s, n, i) => s + n * first.vectors[0][i], 0) > 0.9999);
  matches(batch.vectors[1]);
  await assert.rejects(server.detokenize([-1]), /HTTP 400/);
  await assert.rejects(server.embed(Array(513).fill("a")), /HTTP 400/);
  const request = async (path, body) => {
    const response = await childRequest(new globalThis.URL(path, url), {
      method: "POST",
      headers: { authorization },
      body,
      signal: globalThis.AbortSignal.timeout(5000)
    });
    await response.body?.cancel();
    return response.status;
  };
  assert.equal(await request("/tokenize", "{"), 400);
  assert.equal(await request("/unsupported", "{}"), 404);
  await assert.rejects(server.detokenize(Array(32769).fill(1)), /HTTP 400/);
  await assert.rejects(server.embed([" hello".repeat(8192)]), /HTTP 400/);
  assert.equal(await request("/tokenize", "a".repeat(4000001)), 413);
  // Occupy the single compute worker with CPU tokenization. Check that
  // excess requests are rejected while health stays responsive, even with
  // clients disconnecting before their queued work starts.
  const word = "a".repeat(100000);
  const pieces = await server.tokenize(word);
  const controller = new globalThis.AbortController();
  const requests = Array.from({ length: 12 }, async () => {
    try {
      const res = await childRequest(new globalThis.URL("/tokenize", url), {
        method: "POST",
        headers: { authorization },
        body: JSON.stringify({ content: "x".repeat(30000) }),
        signal: globalThis.AbortSignal.any([
          controller.signal,
          globalThis.AbortSignal.timeout(5000)
        ])
      });
      await res.body?.cancel();
      return res.status;
    } catch (error) {
      if (controller.signal.aborted && error.name === "AbortError")
        return "disconnected";
      throw error;
    }
  });
  const overload = await Promise.race(requests);
  const health = await childRequest(url, {
    headers: { authorization },
    signal: globalThis.AbortSignal.timeout(2000)
  });
  await health.body?.cancel();
  controller.abort();
  const results = await Promise.all(requests);
  assert.equal(health.status, 200);
  assert.equal(overload, 429);
  assert(results.includes("disconnected"));
  // Work already accepted may finish after the client disconnects.
  for (let attempt = 0; ; attempt++) {
    try {
      assert.equal(await server.detokenize(pieces.map((t) => t.tokenId)), word);
      break;
    } catch (error) {
      if (attempt >= 20 || !error.message.includes("HTTP 429")) throw error;
      await delay(50);
    }
  }
  console.log("Token, batch, queue, disconnect and input checks passed");
  const before = rssMiB();
  assert(before > 0);
  await delay(1600);
  assert(runtime.isModelLoaded());
  await assert.rejects(
    childRequest(url, { signal: globalThis.AbortSignal.timeout(500) }),
    /ENOENT/
  );
  const idle = rssMiB();
  assert.equal(idle, 0);
  assert.equal(children.length, 1);
  const started = performance.now();
  const [wake, concurrent] = await Promise.all([
    runtime.embedText([text], "interactive"),
    server.tokenize("hello")
  ]);
  const wakeMs = performance.now() - started;
  matches(wake.vectors[0]);
  assert.equal(children.length, 2);
  const after = rssMiB();
  assert(after > 0);
  console.log({ childRssMiB: { before, idle, after }, wakeMs });
  assert.equal(concurrent[0].tokenId, 14990);
  // Terminate only our own disposable child during a small real batch.
  const child = children.at(-1);
  const exited = once(child, "exit");
  const interrupted = assert.rejects(
    server.embed([text, "small second input"])
  );
  await delay(5);
  child.kill("SIGKILL");
  await Promise.all([exited, interrupted]);
  assert(!runtime.isModelLoaded());
  const repaired = await runtime.embedText([text], "interactive");
  matches(repaired.vectors[0]);
  assert.equal(children.length, 3);
  assert(runtime.isModelLoaded());
  console.log(
    "Interrupted batch failed visibly and the next request recovered on Metal"
  );
} finally {
  listener.close();
  await runtime.shutdownRuntime();
}
await assert.rejects(
  childRequest(url, { signal: globalThis.AbortSignal.timeout(500) }),
  /ENOENT/
);
assert.equal(connections, 0);
console.log(
  "Swift MLX private socket, authentication, tokens, batch, limits, unload, wake and shutdown passed"
);
