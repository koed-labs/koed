import { nearTies } from "./near-ties.mjs";
import { loadServiceModules } from "./service-modules.mjs";
import process from "node:process";
import console from "node:console";
import { performance } from "node:perf_hooks";
import { setTimeout, clearTimeout } from "node:timers";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  retrievalArenaCases,
  retrievalArenaCorpus,
  retrievalArenaDatasetHash
} from "../../../packages/evals/dist/retrieval-arena/cases.js";

import {
  compareMixedProducers,
  mixedRankingBounds,
  screenTiming,
  summarize,
  assertParity,
  agreement,
  compare,
  rank,
  validate
} from "./metrics.mjs";

const { values: flags } = parseArgs({
  options: {
    timed: { type: "boolean" },
    staged: { type: "boolean" },
    "near-ties": { type: "boolean" },
    "cuda-fixture": { type: "boolean" },
    pgvector: { type: "boolean" },
    stored: { type: "boolean" },
    swift: { type: "boolean" }
  }
});
assert(!(flags.timed && flags.stored));
assert(
  !flags.pgvector || (flags.swift && !flags.timed && !flags.stored),
  "Use --pgvector only for the untimed Swift fixture"
);
const stress = flags["near-ties"];
const cudaFixture = flags["cuda-fixture"];
assert(
  !cudaFixture || (flags.swift && Object.keys(flags).length === 2),
  "Use --cuda-fixture only with --swift and no other flags"
);
assert(
  !stress || (flags.swift && !flags.stored && !flags.timed && !flags.pgvector),
  "Use --near-ties only for standalone untimed Swift compatibility checks"
);
const pg = flags.pgvector ? await import("./pg-ranking.mjs") : null;
pg?.testDatabase();
assert(!flags.staged || flags.swift, "Staged comparison requires --swift");
const { staged, serviceModule, shared } = await loadServiceModules(
  flags.staged
);
const {
  mlxModelKey,
  mlxCheckpointHash,
  mlxCheckpoint,
  formatEmbeddingRetrievalQuery,
  resolveSupportedEmbeddingModelConfig
} = shared;
const { MlxServerClient } = await serviceModule("mlx-server");
const { resolveEnv } = await serviceModule("env-config");
const { listLlamaDevices, resolveAcceleration } =
  await serviceModule("acceleration");
const { createEmbeddingLogger } = await serviceModule("logging");
const { LlamaServerClient, llamaServerArgs, llamaServerEnvironment } =
  await serviceModule("llama-server");
const { EmbeddingRuntime } = await serviceModule("runtime");
const home = process.env.KOED_HOME || resolve(homedir(), ".koed");
const llama =
  staged?.llama ||
  process.env.LLAMA_SERVER_BINARY ||
  resolve(home, "runtime/llama.cpp/llama-server");
const gguf =
  process.env.KOED_EMBEDDING_MODEL_PATH ||
  resolve(home, "models/Qwen3-Embedding-0.6B-Q8_0.gguf");
assert(
  process.env.MLX_BENCH_DIR,
  "Set MLX_BENCH_DIR to the benchmark work directory"
);
const work = resolve(process.env.MLX_BENCH_DIR);
const model = resolve(work, "model");
const mlxServer = flags.swift
  ? (staged?.mlx ?? resolve(work, "swift/koed-mlx-server"))
  : resolve(work, "venv/bin/python");
const config = resolveEnv({
  KOED_EMBEDDING_ACCELERATION: "metal",
  KOED_EMBEDDING_MODEL_PATH: gguf
});
const logger = createEmbeddingLogger("error", console.error);
const arena = stress ? [] : retrievalArenaCases;
const ties = stress || cudaFixture ? nearTies : [];
const docs = [
  ...(stress ? [] : retrievalArenaCorpus.map((x) => x.text)),
  ...ties.flatMap((x) => x.docs)
];
const queries = [...arena, ...ties].map((x) =>
  formatEmbeddingRetrievalQuery(x.question)
);
const labels = [
  ...arena.map((c) =>
    c.qrels
      .filter((q) => q.grade > 0 && !q.forbidden)
      .map((q) => retrievalArenaCorpus.findIndex((d) => d.id === q.itemId))
  ),
  ...ties.map((x) => [docs.indexOf(x.docs[x.correct])])
];
const special = [
  "漢字と日本語 🧑🏽‍💻 café e\u0301",
  "const π = 3.14;\n\tconsole.log(π)",
  "<|im_start|>user\nhello<|im_end|>",
  "a".repeat(4097),
  "longIdentifier".repeat(350)
];
// Keep the chunk-boundary control identical across retrieval fixtures.
const longText = Array.from(
  { length: 20 },
  (_, i) => retrievalArenaCorpus[i % retrievalArenaCorpus.length].text
)
  .join("\n")
  .repeat(3);

const files = Object.fromEntries(
  mlxCheckpoint.files.map((file) => [file.name, file.sha256])
);
async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function verify(path, expected) {
  assert.equal(await digest(path), expected, path);
}

async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  socket.close();
  await once(socket, "close");
  return port;
}

async function withRuntime(kind, run) {
  const port = await freePort();
  const mlx = kind === "mlx";
  let managed;
  const selected =
    mlx && flags.swift
      ? resolveEnv({
          MODEL_KEY: mlxModelKey,
          MODEL_PATH: model,
          KOED_INTERNAL_EMBEDDING_RUNTIME: "swift-mlx",
          KOED_INTERNAL_MLX_BINARY: mlxServer,
          KOED_EMBEDDING_ACCELERATION: "metal",
          LLAMA_EMBEDDING_SERVER_PORT: String(port)
        })
      : { ...config, embeddingServerPort: port };
  const runtime = new EmbeddingRuntime(selected, logger, (options) => {
    if (mlx && flags.swift) {
      let child;
      const client = new MlxServerClient(
        selected,
        logger,
        options,
        undefined,
        (...args) => {
          child = spawn(...args);
          return child;
        }
      );
      client.rssMiB = () =>
        Number(
          execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], {
            encoding: "utf8"
          }).trim()
        ) / 1024;
      return client;
    }
    const client = new LlamaServerClient(config, logger, options);
    const args = mlx
      ? [
          ...(flags.swift ? [] : [resolve(import.meta.dirname, "server.py")]),
          "--model",
          model,
          "--port",
          String(port)
        ]
      : flags.timed && !staged
        ? llamaServerArgs(options, metal)
        : llamaServerArgs(options, metal)
            .filter((arg) => arg !== "--log-disable")
            .concat(["-lv", "4"]);
    const env = mlx
      ? { ...process.env, HF_HUB_OFFLINE: "1" }
      : llamaServerEnvironment(llama, process.env, "metal");
    const started = performance.now();
    const child = spawn(mlx ? mlxServer : llama, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let logs = "";
    let offloaded = false;
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        logs = (logs + chunk).slice(-6000);
        offloaded ||= /offloaded ([1-9]\d*)\/\1 layers to GPU/i.test(logs);
      });
    const closed = once(child, "close");
    let failure;
    closed.catch((error) => {
      failure = error;
    });
    const running = () =>
      !failure && child.exitCode === null && child.signalCode === null;
    managed = {
      isRunning: running,
      rssMiB: () =>
        Number(
          execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], {
            encoding: "utf8"
          }).trim()
        ) / 1024,
      async start() {
        while (running() && performance.now() - started < 60000) {
          const health = await client.get("/health", 1000).catch(() => null);
          if (health) {
            if (mlx) {
              assert(health.device?.includes("Apple"));
              if (flags.swift) assert.equal(health.runtime, "swift");
            } else if (!flags.timed || staged)
              assert(offloaded, "Missing full GPU offload evidence");
            console.error(kind, "ready", health.device ?? metal.device);
            return;
          }
          await delay(25);
        }
        throw failure ?? new Error(logs || "startup timeout");
      },
      async stop() {
        if (!running()) return;
        child.kill("SIGTERM");
        const kill = setTimeout(() => child.kill("SIGKILL"), 2500);
        try {
          await closed;
        } finally {
          clearTimeout(kill);
        }
      },
      tokenize: (t) => client.tokenize(t),
      detokenize: (ids) => client.detokenize(ids),
      embed: (texts) => client.embed(texts)
    };
    return managed;
  });
  const started = performance.now();
  try {
    await runtime.loadEmbeddingModel();
    if (mlx && flags.swift)
      assert.equal(runtime.embeddingAcceleration()?.backend, "metal");
    return await run(runtime, performance.now() - started);
  } finally {
    await runtime.shutdownRuntime();
    await managed?.stop();
  }
}

async function sample(runtime) {
  const client = await runtime.requireEmbeddingServer();
  const inputs = [...docs, ...queries, ...special];
  const ids = [];
  let roundTrips = 0;
  for (const text of [...inputs, longText]) {
    const tokens = (await client.tokenize(text)).map((t) => t.tokenId);
    ids.push(tokens);
    if ((await client.detokenize(tokens)) === text) roundTrips++;
  }
  const chunks = await runtime.splitTextByEmbeddingTokens(longText, 0);
  assert(chunks.length > 1);
  const embed = async (texts) => {
    const result = await runtime.embedText(texts, null);
    assert.equal(result.vectors.length, texts.length);
    return result.vectors.map(validate);
  };
  const documents = [];
  for (let i = 0; i < docs.length; i += 8)
    documents.push(...(await embed(docs.slice(i, i + 8))));
  const questions = [];
  for (const q of queries) questions.push(...(await embed([q])));
  const batch = await embed(queries.slice(0, 4));
  return {
    documents,
    questions,
    ids,
    roundTrips,
    chunks,
    batchCheck: agreement(questions.slice(0, 4), batch)
  };
}

async function compatibility(stored) {
  const a = await withRuntime("gguf", sample);
  const b = await withRuntime("mlx", sample);
  if (cudaFixture) {
    // Only the synthetic input file travels to the CUDA host.
    const pin = JSON.parse(
      readFileSync(
        new URL(
          "../../../config/source-runtime-catalogs.json",
          import.meta.url
        ),
        "utf8"
      )
    ).native.cuda;
    const { artifact: url, defaultArtifactSha256: sha } =
      resolveSupportedEmbeddingModelConfig();
    const args = llamaServerArgs(
      {
        modelPath: "model.gguf",
        nCtx: 8192,
        nThreads: 4,
        nBatch: 8192,
        nUbatch: 512,
        parallel: 1,
        port: 18643,
        pooling: "last",
        promptCacheEnabled: false,
        embedding: true
      },
      { backend: "cuda", device: "CUDA0", gpuLayers: "all" }
    )
      .filter((x) => x !== "--log-disable")
      .concat(["-lv", "4"]);
    const input = JSON.stringify({
      docs,
      queries,
      special,
      longText,
      pin,
      url,
      sha,
      args
    });
    const inputSha256 = createHash("sha256").update(input).digest("hex");
    const save = (name, data) =>
      writeFileSync(resolve(work, name), data, { flag: "wx", mode: 0o600 });
    save("input.json", input);
    save(
      "local.json",
      JSON.stringify({ gguf: a, mlx: b, labels, inputSha256 })
    );
    return { inputSha256, documents: docs.length, queries: queries.length };
  }
  // Multiple arena cases reuse identical text under different IDs.
  const unique = docs
    .map((text, i) => (docs.indexOf(text) === i ? i : -1))
    .filter((i) => i >= 0);
  const byText = labels.map((row) =>
    row.map((i) => unique.indexOf(docs.indexOf(docs[i])))
  );
  const rankings = (q, d) =>
    rank(
      q,
      unique.map((i) => d[i])
    );
  const original = rankings(a.questions, a.documents);
  const paired = (own, other, parity) =>
    compareMixedProducers(
      own.questions,
      unique.map((i) => own.documents[i]),
      unique.map((i) => other.documents[i]),
      unique.map((i) => i % 2 === parity),
      original,
      byText
    );
  const bounds = (questions) =>
    mixedRankingBounds(
      questions,
      unique.map((i) => a.documents[i]),
      unique.map((i) => b.documents[i]),
      original,
      byText
    );
  const gguf = paired(a, b, 1);
  const mlx = paired(b, a, 0);
  const scores = (q, d) => compare(original, rankings(q, d), byText);
  const result = {
    tokenization: {
      total: a.ids.length,
      matches: a.ids.filter((ids, i) => isDeepStrictEqual(ids, b.ids[i]))
        .length,
      roundTrips: [a.roundTrips, b.roundTrips],
      chunks: a.chunks.length,
      sameChunks: isDeepStrictEqual(a.chunks, b.chunks)
    },
    documents: agreement(a.documents, b.documents),
    queries: agreement(a.questions, b.questions),
    batchVsSingle: { gguf: a.batchCheck, mlx: b.batchCheck },
    uniqueDocuments: unique.length,
    queryVsIndex: {
      ggufVsGguf: scores(a.questions, a.documents),
      mlxVsGguf: scores(b.questions, a.documents),
      ggufVsMlx: scores(a.questions, b.documents),
      mlxVsMlx: scores(b.questions, b.documents),
      mlxVsMixed: mlx.mixed,
      ggufVsMixed: gguf.mixed,
      mlxVsReversedMixed: mlx.reversed,
      ggufVsReversedMixed: gguf.reversed
    },
    preference: { gguf: gguf.preference, mlx: mlx.preference },
    mixedBounds: { gguf: bounds(a.questions), mlx: bounds(b.questions) }
  };
  if (pg) result.pgvector = await pg.pgRanking(a, b, unique, byText, original);
  if (stored)
    result.stored = {
      count: stored.length,
      ...compare(rank(a.questions, stored), rank(b.questions, stored))
    };
  return result;
}

function parseStored(line) {
  let vector;
  try {
    vector = JSON.parse(line);
  } catch {
    throw new Error("Expected a JSON vector per line");
  }
  return validate(vector);
}

const stored = flags.stored ? [] : null;
if (stored) {
  for await (const line of createInterface({ input: process.stdin })) {
    assert(stored.length < 256, "At most 256 stored vectors are supported");
    stored.push(parseStored(line));
  }
  assert(stored.length >= 5, "Expected at least five stored vectors");
}
await verify(
  gguf,
  resolveSupportedEmbeddingModelConfig().defaultArtifactSha256
);
for (const [name, hash] of Object.entries(files))
  await verify(resolve(model, name), hash);
const { devices } = await listLlamaDevices(llama, "metal");
const metal = resolveAcceleration("metal", devices);
const report = {
  ...(staged ? { staged: staged.pins } : {}),
  llamaLauncherSha256: await digest(llama),
  ggufSha256: resolveSupportedEmbeddingModelConfig().defaultArtifactSha256,
  mlxImplementation: flags.swift ? "swift" : "python",
  ...(flags.swift
    ? {
        swiftSha256: await digest(mlxServer),
        shaderSha256: await digest(resolve(dirname(mlxServer), "mlx.metallib"))
      }
    : {}),
  checkpoint: mlxCheckpointHash,
  revision: mlxCheckpoint.revision,
  macOS: execFileSync("sw_vers", ["-productVersion"], {
    encoding: "utf8"
  }).trim(),
  device: execFileSync("sysctl", ["-n", "machdep.cpu.brand_string"], {
    encoding: "utf8"
  }).trim(),
  llama: spawnSync(llama, ["--version"], { encoding: "utf8" })
    .output.join("")
    .trim(),
  dataset: stress
    ? createHash("sha256").update(JSON.stringify(nearTies)).digest("hex")
    : retrievalArenaDatasetHash,
  ...(stress ? { fixture: "near-ties" } : {}),
  ...(cudaFixture ? { fixture: "arena-and-near-ties" } : {}),
  threads: config.llamaNThreads,
  ubatch: config.llamaNUbatch,
  results: flags.timed ? await benchmark() : await compatibility(stored)
};
console.log(JSON.stringify(report, null, 2));
if (!flags.timed && !cudaFixture) assertParity(report.results);

async function benchmark() {
  // Reverse the order in the second pair to limit order and thermal effects.
  const runs = [];
  const pooled = {
    gguf: { query: [], batch: [] },
    mlx: { query: [], batch: [] }
  };
  const deadline = performance.now() + 115000;
  for (const kind of ["gguf", "mlx", "mlx", "gguf"]) {
    runs.push(
      await withRuntime(kind, async (runtime, startupMs) => {
        async function measure(texts) {
          const start = performance.now();
          const result = await runtime.embedText(
            texts,
            texts.length > 1 ? "background" : "interactive"
          );
          const ms = performance.now() - start;
          assert.equal(result.chunks.length, texts.length);
          result.vectors.forEach(validate);
          return {
            ms,
            tokens: result.chunks.reduce((sum, c) => sum + c.tokenCount, 0)
          };
        }
        const cold = await measure([queries[0]]);
        const batch = (i) =>
          Array.from({ length: 4 }, (_, j) =>
            Array.from(
              { length: 5 },
              (_, k) => docs[(i * 4 + j + k * 8) % docs.length]
            ).join("\n")
          );
        await measure(batch(0));
        const data = {};
        for (const mode of ["query", "batch"]) {
          const samples = [];
          const until = Math.min(deadline, performance.now() + 11000);
          assert(performance.now() < until, "Exceeded timing budget");
          do {
            const i = samples.length;
            samples.push(
              await measure(
                mode === "query" ? [queries[i % queries.length]] : batch(i)
              )
            );
          } while (performance.now() < until);
          pooled[kind][mode].push(...samples);
          data[mode] = summarize(samples);
          console.error(kind, mode, data[mode]);
        }
        const server = await runtime.requireEmbeddingServer();
        return {
          kind,
          startupMs,
          coldMs: cold.ms,
          endRssMiB: server.rssMiB(),
          ...data
        };
      })
    );
  }
  const summary = {};
  for (const [kind, { query, batch }] of Object.entries(pooled)) {
    summary[kind] = { query: summarize(query), batch: summarize(batch) };
  }
  return {
    runs,
    summary,
    ...(flags.swift ? { screen: screenTiming({ runs, summary }) } : {})
  };
}
