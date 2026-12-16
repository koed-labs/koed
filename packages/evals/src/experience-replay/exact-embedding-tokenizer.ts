import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, open, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type { PersistentContainerExecution } from "@koed-labs/mcp-server/process-execution";

export interface ExactEmbeddingTokenAccounting {
  schemaVersion: "koed-exact-embedding-token-accounting-v1";
  implementation: "llama-tokenize";
  binarySha256: string;
  modelArtifactSha256: string;
  addSpecial: false;
  parseSpecial: true;
}

export interface ExactTokenizerTelemetry {
  processCount: number;
  cacheHits: number;
  /** Includes native process startup and vocabulary loading, not agent time. */
  processElapsedMs: number;
}

export interface ExactEmbeddingTokenCounter {
  readonly identity: Readonly<ExactEmbeddingTokenAccounting>;
  count(text: string, signal?: AbortSignal): Promise<number>;
  verifyAssets(): Promise<void>;
  telemetry(): Readonly<ExactTokenizerTelemetry>;
  close?(): Promise<void>;
}

export interface ExactEmbeddingTokenizerOptions {
  binary: string;
  binarySha256: string;
  modelPath: string;
  modelArtifactSha256: string;
  concurrency?: 1 | 2;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxCacheEntries?: number;
  maxCacheBytes?: number;
  containerExecution?: {
    process: PersistentContainerExecution;
    executable: string;
    modelPath: string;
    cwd: string;
  };
}

export const createRecordedExactEmbeddingTokenizer = (
  embedding: { artifact_sha256: string; tokenizer_binary_sha256?: string },
  environment: Readonly<NodeJS.ProcessEnv>,
  containerExecution?: ExactEmbeddingTokenizerOptions["containerExecution"]
): ExactEmbeddingTokenCounter => {
  if (!embedding.tokenizer_binary_sha256)
    throw failure("CONFIG_BINARY_PIN_REQUIRED");
  const suppliedHash =
    environment.KOED_EXPERIENCE_REPLAY_TOKENIZER_BINARY_SHA256;
  if (
    suppliedHash !== undefined &&
    suppliedHash.trim() !== embedding.tokenizer_binary_sha256
  )
    throw failure("ENV_BINARY_PIN_MISMATCH");
  const binary = environment.KOED_EXPERIENCE_REPLAY_TOKENIZER_BINARY?.trim();
  const modelPath =
    environment.KOED_EXPERIENCE_REPLAY_TOKENIZER_MODEL_PATH?.trim();
  if (!binary || !modelPath) throw failure("ASSET_PATH_REQUIRED");
  return createExactEmbeddingTokenizer({
    binary,
    modelPath,
    binarySha256: embedding.tokenizer_binary_sha256,
    modelArtifactSha256: embedding.artifact_sha256,
    containerExecution
  });
};

const failure = (code: string): Error => new Error(`EXACT_TOKENIZER_${code}`);
const digest = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

const inspect = async (file: string): Promise<string> => {
  const info = await lstat(file, { bigint: true });
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    (await realpath(file)) !== file
  )
    throw failure("UNSAFE_ASSET");
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
};

const verify = async (file: string, expected: string): Promise<string> => {
  const before = await inspect(file);
  const hash = createHash("sha256");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      if (!(chunk instanceof Uint8Array)) throw failure("ASSET_READ_FAILED");
      hash.update(chunk);
    }
  } finally {
    await handle.close();
  }
  if (hash.digest("hex") !== expected) throw failure("ASSET_DIGEST_MISMATCH");
  if ((await inspect(file)) !== before) throw failure("ASSET_CHANGED");
  return before;
};

const boundedInteger = (value: number, maximum: number): number => {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
    throw failure("INVALID_CONFIGURATION");
  return value;
};

export const createExactEmbeddingTokenizer = (
  options: ExactEmbeddingTokenizerOptions
): ExactEmbeddingTokenCounter => {
  options = { ...options };
  for (const file of [options.binary, options.modelPath]) {
    if (
      !path.isAbsolute(file) ||
      path.normalize(file) !== file ||
      /[\0\r\n]/u.test(file)
    )
      throw failure("INVALID_ASSET_PATH");
  }
  for (const hash of [options.binarySha256, options.modelArtifactSha256]) {
    if (!/^[a-f0-9]{64}$/u.test(hash)) throw failure("INVALID_ASSET_DIGEST");
  }
  const concurrency = boundedInteger(options.concurrency ?? 1, 2);
  const timeoutMs = boundedInteger(options.timeoutMs ?? 60_000, 300_000);
  const maxOutputBytes = boundedInteger(
    options.maxOutputBytes ?? 64 * 1024 * 1024,
    128 * 1024 * 1024
  );
  const maxCacheEntries = boundedInteger(
    options.maxCacheEntries ?? 10_000,
    10_000
  );
  const maxCacheBytes = boundedInteger(
    options.maxCacheBytes ?? 32 * 1024 * 1024,
    32 * 1024 * 1024
  );
  const identity = Object.freeze({
    schemaVersion: "koed-exact-embedding-token-accounting-v1" as const,
    implementation: "llama-tokenize" as const,
    binarySha256: options.binarySha256,
    modelArtifactSha256: options.modelArtifactSha256,
    addSpecial: false as const,
    parseSpecial: true as const
  });
  const namespace = digest(JSON.stringify(identity));
  let pins: Promise<readonly [string, string]> | undefined;
  const checkPins = async () => {
    try {
      try {
        await access(options.binary, constants.X_OK);
      } catch {
        throw failure("BINARY_NOT_EXECUTABLE");
      }
      pins ??= Promise.all([
        verify(options.binary, options.binarySha256),
        verify(options.modelPath, options.modelArtifactSha256)
      ]);
      const expected = await pins;
      const actual = await Promise.all([
        inspect(options.binary),
        inspect(options.modelPath)
      ]);
      if (actual.some((value, index) => value !== expected[index]))
        throw failure("ASSET_CHANGED");
    } catch (error) {
      if (
        error instanceof Error &&
        /^EXACT_TOKENIZER_[A-Z_]+$/u.test(error.message)
      )
        throw error;
      throw failure("ASSET_UNAVAILABLE");
    }
  };
  const cache = new Map<string, { count: number; bytes: number }>();
  let cacheBytes = 0;
  const metrics: ExactTokenizerTelemetry = {
    processCount: 0,
    cacheHits: 0,
    processElapsedMs: 0
  };
  let active = 0;
  const pending: Array<() => void> = [];
  const acquire = async (signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    if (active < concurrency) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        const index = pending.indexOf(ready);
        if (index >= 0) pending.splice(index, 1);
        reject(failure("ABORTED"));
      };
      const ready = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      pending.push(ready);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  };
  const release = () => {
    const next = pending.shift();
    if (next) next();
    else active -= 1;
  };
  const run = (text: string, signal?: AbortSignal): Promise<number> =>
    new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const started = performance.now();
      const arguments_ = [
        "--model",
        options.containerExecution?.modelPath ?? options.modelPath,
        "--stdin",
        "--no-bos",
        "--no-escape",
        "--ids",
        "--log-disable"
      ];
      const controlled = options.containerExecution?.process.spawn({
        executable: options.containerExecution.executable,
        cwd: options.containerExecution.cwd,
        env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
        args: arguments_
      });
      const child =
        controlled?.child ??
        spawn(options.binary, arguments_, {
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
          env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" }
        });
      metrics.processCount += 1;
      let error: Error | undefined;
      let outputBytes = 0;
      let stderrBytes = 0;
      const chunks: Buffer[] = [];
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let cleanup = Promise.resolve();
      const stop = (reason: Error) => {
        error ??= reason;
        if (controlled) {
          cleanup = controlled.close().catch(() => {
            error = failure("CONTAINER_CLEANUP_FAILED");
          });
          return;
        }
        child.kill("SIGTERM");
        killTimer ??= setTimeout(() => child.kill("SIGKILL"), 500);
      };
      const abort = () => stop(failure("ABORTED"));
      const timer = setTimeout(() => stop(failure("TIMEOUT")), timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      child.on("error", () => {
        error ??= failure("PROCESS_FAILED");
      });
      child.stdin.on("error", () => {
        error ??= failure("INPUT_FAILED");
      });
      child.stdout.on("data", (chunk: Buffer) => {
        outputBytes += chunk.length;
        if (outputBytes > maxOutputBytes) stop(failure("OUTPUT_LIMIT"));
        else chunks.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > 64 * 1024) stop(failure("OUTPUT_LIMIT"));
      });
      // Resolve/reject only after close: a cancelled tokenizer must not outlive its call.
      child.once("close", (code) => {
        void cleanup.then(() => {
          clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          signal?.removeEventListener("abort", abort);
          metrics.processElapsedMs += performance.now() - started;
          if (error) {
            reject(error);
            return;
          }
          if (code !== 0) {
            reject(failure("PROCESS_FAILED"));
            return;
          }
          try {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(
              Buffer.concat(chunks)
            );
            const ids: unknown = JSON.parse(text);
            if (
              !Array.isArray(ids) ||
              ids.some((id) => !Number.isSafeInteger(id) || id < 0)
            )
              throw failure("INVALID_OUTPUT");
            resolve(ids.length);
          } catch {
            reject(failure("INVALID_OUTPUT"));
          }
        });
      });
      if (signal?.aborted) abort();
      child.stdin.end(text, "utf8");
    });
  return {
    identity,
    verifyAssets: checkPins,
    telemetry: () => Object.freeze({ ...metrics }),
    ...(options.containerExecution
      ? {
          close: async () => {
            await options.containerExecution!.process.close();
          }
        }
      : {}),
    async count(text, signal) {
      if (typeof text !== "string") throw failure("INVALID_TEXT");
      for (const character of text) {
        const point = character.codePointAt(0)!;
        if (point >= 0xd800 && point <= 0xdfff) throw failure("INVALID_TEXT");
      }
      signal?.throwIfAborted();
      await checkPins();
      signal?.throwIfAborted();
      const key = `${namespace}:${digest(text)}`;
      const hit = cache.get(key);
      if (hit) {
        metrics.cacheHits += 1;
        cache.delete(key);
        cache.set(key, hit);
        return hit.count;
      }
      await acquire(signal);
      try {
        await checkPins();
        const count = await run(text, signal);
        await checkPins();
        const bytes = Buffer.byteLength(text, "utf8");
        if (bytes <= maxCacheBytes) {
          const prior = cache.get(key);
          if (prior) {
            cacheBytes -= prior.bytes;
            cache.delete(key);
          }
          cache.set(key, { count, bytes });
          cacheBytes += bytes;
          while (cache.size > maxCacheEntries || cacheBytes > maxCacheBytes) {
            const oldest = cache.keys().next().value!;
            cacheBytes -= cache.get(oldest)!.bytes;
            cache.delete(oldest);
          }
        }
        return count;
      } finally {
        release();
      }
    }
  };
};
