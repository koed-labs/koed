import { spawn, type ChildProcess } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { WriteStream } from "node:fs";
import type { EmbeddingServiceEnv } from "./env-config.js";
import { extractEmbeddingVectors, normalizeVectors } from "./vectors.js";
import type { EmbeddingLogger } from "./logging.js";
import { errorType, event } from "./logging.js";
import {
  accelerationArgs,
  cpuFallback,
  listLlamaDevices,
  resolveAcceleration,
  type AccelerationPolicy,
  type ResolvedAcceleration
} from "./acceleration.js";

export interface TokenPiece {
  tokenId: number;
  text: string;
}

export interface LlamaServerOptions {
  name: "embedding";
  modelPath: string;
  port: number;
  pooling: "last";
  embedding: boolean;

  nCtx: number;
  nThreads: number;
  nBatch: number;
  nUbatch: number;
  parallel: number;
  promptCacheEnabled: boolean;
  accelerationPolicy: AccelerationPolicy;
  accelerationDevice: string | null;
  gpuIdleUnloadSeconds?: number;
}

export class LlamaServerError extends Error {}

type FetchLike = typeof fetch;
type SpawnLike = typeof spawn;
type ListDevicesLike = typeof listLlamaDevices;
type HostPlatform = { platform: NodeJS.Platform; arch: string };
const llamaServerShutdownGraceMs = 2_000;

const waitForChildExit = (
  child: ChildProcess,
  timeoutMs: number
): Promise<boolean> => {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    child.once("exit", onExit);
  });
};

export const llamaServerEnvironment = (
  llamaServerBinary: string,
  environment: NodeJS.ProcessEnv = process.env,
  backend?: ResolvedAcceleration["backend"]
): NodeJS.ProcessEnv => {
  const llamaDir = dirname(llamaServerBinary);
  const existing = environment.LD_LIBRARY_PATH?.trim();
  const existingDyld = environment.DYLD_LIBRARY_PATH?.trim();
  return {
    ...environment,
    LLAMA_ARG_UI: "false",
    ...(backend ? { KOED_LLAMA_SERVER_BACKEND: backend } : {}),
    LD_LIBRARY_PATH: existing ? `${llamaDir}:${existing}` : llamaDir,
    DYLD_LIBRARY_PATH: existingDyld ? `${llamaDir}:${existingDyld}` : llamaDir
  };
};

export const llamaServerArgs = (
  options: LlamaServerOptions,
  acceleration: ResolvedAcceleration
): string[] => {
  const args = [
    "--model",
    options.modelPath,
    "--ctx-size",
    String(options.nCtx),
    "--threads",
    String(options.nThreads),
    "--threads-batch",
    String(options.nThreads),
    "--batch-size",
    String(options.nBatch),
    "--ubatch-size",
    String(options.nUbatch),
    "--parallel",
    String(options.parallel),
    "--poll",
    "0",
    "--poll-batch",
    "0",
    ...accelerationArgs(acceleration),
    "--host",
    "127.0.0.1",
    "--port",
    String(options.port),
    "--pooling",
    options.pooling,
    "--log-disable"
  ];
  if (
    acceleration.backend !== "cpu" &&
    (options.gpuIdleUnloadSeconds ?? 300) > 0
  ) {
    args.push(
      "--sleep-idle-seconds",
      String(options.gpuIdleUnloadSeconds ?? 300)
    );
  }
  if (!options.promptCacheEnabled) {
    args.push("--no-cache-prompt", "--cache-ram", "0");
  }
  if (options.embedding) {
    args.push("--embedding");
  }
  return args;
};

export const tokenPieceText = (piece: unknown): string => {
  if (typeof piece === "string") {
    return piece;
  }
  if (
    Array.isArray(piece) &&
    piece.every((value) => Number.isInteger(value) && value >= 0)
  ) {
    return Buffer.from(piece).toString("utf8");
  }
  return String(piece);
};

export class LlamaServerClient {
  readonly baseUrl: string;
  readonly logPath: string;
  private process: ChildProcess | null = null;
  private logFile: WriteStream | null = null;
  private resolved: ResolvedAcceleration | null = null;
  private shutdownRequested = false;

  constructor(
    private readonly config: Pick<
      EmbeddingServiceEnv,
      | "llamaServerBinary"
      | "windowsCudaBinary"
      | "llamaServerStartupTimeoutSeconds"
      | "modelName"
    >,
    private readonly logger: EmbeddingLogger,
    private readonly options: LlamaServerOptions,
    private readonly fetcher: FetchLike = globalThis.fetch.bind(globalThis),
    private readonly spawner: SpawnLike = spawn,
    private readonly listDevices: ListDevicesLike = listLlamaDevices,
    private readonly host: HostPlatform = {
      platform: process.platform,
      arch: process.arch
    }
  ) {
    this.baseUrl = `http://127.0.0.1:${options.port}`;
    this.logPath = join(tmpdir(), `koed-${options.name}-llama-server.log`);
  }

  // Shutdown during startup stops the child being started and prevents the CPU
  // fallback from launching another one, so callers need not wait for a load.
  async shutdown(): Promise<void> {
    this.shutdownRequested = true;
    await this.stop();
  }

  private assertNotShuttingDown(): void {
    if (this.shutdownRequested)
      throw new LlamaServerError(
        `${this.options.name} llama-server startup was cancelled for shutdown`
      );
  }

  async start(): Promise<void> {
    if (this.isRunning()) {
      return;
    }
    this.assertNotShuttingDown();
    this.resolved = await this.resolveRequestedAcceleration();
    this.assertNotShuttingDown();
    try {
      await this.startResolved(this.resolved);
    } catch (error) {
      if (
        this.shutdownRequested ||
        this.options.accelerationPolicy !== "auto" ||
        this.resolved.backend === "cpu"
      ) {
        throw error;
      }
      const failedBackend = this.resolved.backend;
      await this.stop();
      this.resolved = cpuFallback(
        "auto",
        `${failedBackend}_startup_failed`,
        this.resolved.deviceListing
      );
      this.logger.warning("llama-server acceleration fell back to CPU", {
        event: event("embedding.llama_server.acceleration_fallback"),
        llama_server: { name: this.options.name, failed_backend: failedBackend }
      });
      await this.startResolved(this.resolved);
    }
  }

  acceleration(): ResolvedAcceleration | null {
    return this.resolved;
  }

  // Unix packages have a launcher that selects the engine. On Windows the
  // optional CUDA executable must never be used to recover from its own failure.
  private get windowsCudaBinary(): string | undefined {
    return this.host.platform === "win32" && this.host.arch === "x64"
      ? this.config.windowsCudaBinary
      : undefined;
  }

  private async resolveRequestedAcceleration(): Promise<ResolvedAcceleration> {
    if (this.options.accelerationPolicy === "cpu") {
      return resolveAcceleration("cpu", []);
    }
    try {
      const policy = this.options.accelerationPolicy;
      const cuda = policy === "metal" ? undefined : this.windowsCudaBinary;
      const discovered = await this.listDevices(
        cuda ?? this.config.llamaServerBinary,
        policy
      );
      const resolved = resolveAcceleration(
        this.options.accelerationPolicy,
        discovered.devices,
        this.options.accelerationDevice,
        { ...this.host, windowsCuda: Boolean(cuda) },
        discovered.listing
      );
      if (resolved.fallbackReason) {
        this.logger.warning("llama-server accelerator is unavailable", {
          event: event("embedding.llama_server.acceleration_fallback"),
          llama_server: {
            name: this.options.name,
            policy: resolved.policy,
            fallback_reason: resolved.fallbackReason
          }
        });
      }
      return resolved;
    } catch (error) {
      if (this.options.accelerationPolicy !== "auto") {
        this.logger.error("required llama-server acceleration is unavailable", {
          event: event("embedding.llama_server.acceleration_unavailable"),
          llama_server: {
            name: this.options.name,
            policy: this.options.accelerationPolicy,
            explicit_device_configured: this.options.accelerationDevice !== null
          }
        });
        throw error;
      }
      return cpuFallback("auto", "accelerator_discovery_failed", null);
    }
  }

  private async startResolved(
    acceleration: ResolvedAcceleration
  ): Promise<void> {
    const args = llamaServerArgs(this.options, acceleration);

    this.logger.info("llama-server process starting", {
      event: event("embedding.llama_server.starting"),
      llama_server: {
        name: this.options.name,
        model_path: this.options.modelPath,
        port: this.options.port,
        pooling: this.options.pooling,
        embedding: this.options.embedding,

        n_ctx: this.options.nCtx,
        n_batch: this.options.nBatch,
        n_ubatch: this.options.nUbatch,
        parallel: this.options.parallel,
        threads: this.options.nThreads,
        poll: 0,
        poll_batch: 0,
        prompt_cache_enabled: this.options.promptCacheEnabled,
        acceleration_policy: acceleration.policy,
        acceleration_backend: acceleration.backend,
        acceleration_device: acceleration.device,
        gpu_layers: acceleration.gpuLayers,
        fallback_reason: acceleration.fallbackReason,
        gpu_idle_unload_seconds:
          acceleration.backend === "cpu"
            ? 0
            : (this.options.gpuIdleUnloadSeconds ?? 300)
      }
    });

    try {
      mkdirSync(dirname(this.logPath), { recursive: true });
      this.logFile = createWriteStream(this.logPath, {
        flags: "a",
        mode: 0o600,
        encoding: "utf8"
      });
      this.logFile.write(
        `\n--- starting ${this.options.name} llama-server ---\n`
      );
      const binary =
        acceleration.backend === "cuda"
          ? (this.windowsCudaBinary ?? this.config.llamaServerBinary)
          : this.config.llamaServerBinary;
      const child = this.spawner(binary, args, {
        env: llamaServerEnvironment(binary, process.env, acceleration.backend),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      this.process = child;
      child.stdout?.pipe(this.logFile, { end: false });
      child.stderr?.pipe(this.logFile, { end: false });
      // spawn may fail asynchronously after a successful device probe.
      let spawnError: Error | undefined;
      child.once("error", (error) => {
        spawnError = error;
      });
      await this.waitReady(
        this.config.llamaServerStartupTimeoutSeconds,
        () => spawnError
      );
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  isRunning(): boolean {
    return this.process !== null && this.process.exitCode === null;
  }

  async waitReady(
    timeoutSeconds: number,
    spawnError?: () => Error | undefined
  ): Promise<void> {
    const deadline = Date.now() + timeoutSeconds * 1000;
    let lastError: string | null = null;
    while (Date.now() < deadline) {
      const failure = spawnError?.();
      if (failure) throw failure;
      // stop() clears the process; do not keep polling a child that is gone.
      if (this.process === null) this.assertNotShuttingDown();
      if (this.process === null)
        throw new LlamaServerError(
          `${this.options.name} llama-server stopped during startup`
        );
      if (this.process.exitCode !== null) {
        throw new LlamaServerError(
          `${this.options.name} llama-server exited during startup: ${this.readLogTail()}`
        );
      }
      try {
        await this.get("/health", 2000);
        this.logger.info("llama-server process ready", {
          event: event("embedding.llama_server.ready"),
          llama_server: { name: this.options.name, port: this.options.port }
        });
        return;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    throw new LlamaServerError(
      `${this.options.name} llama-server did not become ready: ${lastError}; ${this.readLogTail()}`
    );
  }

  async stop(): Promise<void> {
    if (this.process === null) {
      return;
    }
    const child = this.process;
    this.process = null;
    this.logFile?.end();
    this.logFile = null;
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      const exited = await waitForChildExit(child, llamaServerShutdownGraceMs);
      if (!exited && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await waitForChildExit(child, llamaServerShutdownGraceMs);
      }
    }
  }

  async get(path: string, timeoutMs: number): Promise<Record<string, unknown>> {
    return this.openJson(
      path,
      {
        method: "GET"
      },
      timeoutMs
    );
  }

  async post(
    path: string,
    payload: Record<string, unknown>,
    timeoutMs: number
  ): Promise<Record<string, unknown>> {
    return this.openJson(
      path,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      },
      timeoutMs
    );
  }

  async tokenize(text: string): Promise<TokenPiece[]> {
    const response = await this.post(
      "/tokenize",
      {
        content: text,
        add_special: false,
        parse_special: true,
        with_pieces: true
      },
      60000
    );
    if (!Array.isArray(response.tokens)) {
      throw new LlamaServerError(
        "llama-server returned invalid tokenization payload"
      );
    }
    return response.tokens.map((token, index) => {
      if (typeof token !== "object" || token === null) {
        throw new LlamaServerError(
          "llama-server returned token ids without pieces"
        );
      }
      const record = token as Record<string, unknown>;
      return {
        tokenId:
          typeof record.id === "number" && Number.isInteger(record.id)
            ? record.id
            : index,
        text: tokenPieceText(record.piece)
      };
    });
  }

  async detokenize(tokenIds: number[]): Promise<string> {
    const response = await this.post(
      "/detokenize",
      { tokens: tokenIds },
      60000
    );
    if (typeof response.content === "string") {
      return response.content;
    }
    if (typeof response.text === "string") {
      return response.text;
    }
    throw new LlamaServerError(
      "llama-server returned invalid detokenization payload"
    );
  }

  async embed(texts: string[]): Promise<{
    vectors: number[][];
    measuredTokens: number | null;
  }> {
    const response = await this.post(
      "/v1/embeddings",
      { model: this.config.modelName, input: texts },
      600000
    );
    const usage =
      typeof response.usage === "object" && response.usage !== null
        ? (response.usage as Record<string, unknown>)
        : null;
    return {
      vectors: normalizeVectors(extractEmbeddingVectors(response)),
      measuredTokens:
        typeof usage?.prompt_tokens === "number"
          ? Math.trunc(usage.prompt_tokens)
          : null
    };
  }

  private async openJson(
    path: string,
    init: RequestInit,
    timeoutMs: number
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetcher(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal
      });
      const text = await response.text();
      if (!response.ok) {
        throw new LlamaServerError(
          `${this.options.name} llama-server HTTP ${response.status}: ${text.slice(
            0,
            500
          )}`
        );
      }
      const payload = JSON.parse(text) as unknown;
      if (
        typeof payload !== "object" ||
        payload === null ||
        Array.isArray(payload)
      ) {
        throw new LlamaServerError(
          `${this.options.name} llama-server returned a non-object payload`
        );
      }
      return payload as Record<string, unknown>;
    } catch (error) {
      if (error instanceof LlamaServerError) {
        throw error;
      }
      this.logger.debug("llama-server request failed", {
        event: event("embedding.llama_server.request_failed"),
        llama_server: { name: this.options.name, path },
        error: errorType(error)
      });
      throw new LlamaServerError(
        `${this.options.name} llama-server request failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  private readLogTail(): string {
    if (!existsSync(this.logPath)) {
      return "llama-server log file was not created";
    }
    const buffer = readFileSync(this.logPath);
    return buffer.subarray(Math.max(0, buffer.length - 4096)).toString("utf8");
  }
}
