import { spawn, type ChildProcess } from "node:child_process";
import { realpath } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ResolvedAcceleration } from "./acceleration.js";
import {
  verifyEmbeddingModelArtifact,
  type EmbeddingServiceEnv
} from "./env-config.js";
import {
  EmbeddingHttpClient,
  waitForChildExit,
  type LlamaServerOptions
} from "./llama-server.js";
import { event, type EmbeddingLogger } from "./logging.js";

const retryWindow = 60_000;

// The JS service stays available during idle unload. Only data requests wake
// the authenticated loopback child. Health and capacity are passive snapshots.
export class MlxServerClient extends EmbeddingHttpClient {
  private child: ChildProcess | null = null;
  private verified: ResolvedAcceleration | null = null;
  private loading: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;
  private idleTimer?: NodeJS.Timeout;
  private inflight = 0;
  private closed = false;
  private failures: number[] = [];
  private unavailable = false;
  private readonly token: string;

  constructor(
    private readonly config: EmbeddingServiceEnv,
    private readonly logger: EmbeddingLogger,
    private readonly options: LlamaServerOptions,
    fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
    private readonly spawner: typeof spawn = spawn,
    private readonly verify = verifyEmbeddingModelArtifact
  ) {
    const token = randomBytes(32).toString("hex");
    super(
      options.port,
      config.modelName,
      logger,
      (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${token}`);
        return fetcher(url, { ...init, headers, redirect: "error" });
      },
      "swift-mlx"
    );
    this.token = token;
  }

  acceleration() {
    return this.unavailable ? null : this.verified;
  }
  healthy() {
    return this.isRunning() && !this.unavailable;
  }
  isRunning() {
    return !this.closed && this.verified !== null;
  }

  async start(): Promise<void> {
    await this.ensureReady();
    this.armIdleTimer();
  }

  private armIdleTimer() {
    clearTimeout(this.idleTimer);
    const seconds = this.config.embeddingGpuIdleUnloadSeconds;
    if (!seconds || this.closed || this.inflight || !this.child) return;
    this.idleTimer = setTimeout(() => {
      if (!this.inflight && !this.closed) void this.terminate();
    }, seconds * 1000);
    this.idleTimer.unref();
  }

  protected override async openJson(
    path: string,
    init: RequestInit,
    timeoutMs: number
  ) {
    this.inflight++;
    clearTimeout(this.idleTimer);
    try {
      await this.ensureReady();
      return await super.openJson(path, init, timeoutMs);
    } finally {
      this.inflight--;
      this.armIdleTimer();
    }
  }

  private async ensureReady(): Promise<void> {
    if (this.closed) throw new Error("MLX runtime stopped.");
    if (this.loading) return this.loading;
    if (this.child && this.verified) return;
    this.loading = this.launch()
      .catch((error) => {
        this.unavailable = true;
        throw error;
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  private async launch(): Promise<void> {
    await this.stopping;
    const { runtime } = this.config;
    if (
      runtime.kind !== "swift-mlx" ||
      !["auto", "metal"].includes(this.options.accelerationPolicy)
    )
      throw new Error("MLX requires Metal.");
    const deadline =
      Date.now() + 1000 * this.config.llamaServerStartupTimeoutSeconds;
    while (!this.closed && Date.now() < deadline) {
      this.failures = this.failures.filter(
        (at) => Date.now() - at < retryWindow
      );
      if (this.failures.length >= 3)
        throw new Error(
          "MLX restart limit reached. Check Metal availability and repair the runtime."
        );
      if (this.failures.length) await delay(250 * this.failures.length);
      // Check integrity outside the retry handler, including on wake.
      // Pin a single generation before verification. Foundation does not
      // enumerate weights through a directory symlink, and a concurrent
      // repair may atomically replace the current link while we are loading.
      const modelPath = await realpath(this.options.modelPath);
      await this.verify({ ...this.config, modelPath });
      if (this.closed) break;
      const child = this.spawner(
        runtime.binary,
        ["--model", modelPath, "--port", String(this.options.port)],
        { env: { KOED_MLX_CHILD_TOKEN: this.token }, stdio: "ignore" }
      );
      this.child = child;
      const failed = () => {
        if (this.child !== child) return;
        this.child = null;
        this.failures.push(Date.now());
        this.unavailable = true;
        this.logger.error(
          "Swift MLX exited unexpectedly. Check Metal availability.",
          {
            event: event("embedding.mlx.exited")
          }
        );
      };
      child.once("error", failed);
      child.once("exit", failed);

      while (this.child === child && !this.closed && Date.now() < deadline) {
        const health = await super
          .openJson("/health", { method: "GET" }, 1000)
          .catch(() => null);
        if (this.child !== child || this.closed) break;
        if (
          health?.status === "ok" &&
          health.runtime === "swift" &&
          health.backend === "metal" &&
          health.pid === String(child.pid) &&
          typeof health.device === "string" &&
          health.device
        ) {
          this.unavailable = false;
          this.verified = {
            policy: this.options.accelerationPolicy,
            backend: "metal",
            device: health.device,
            deviceListing: health.device,
            gpuLayers: "all",
            fallbackReason: null
          };
          return;
        }
        await delay(100);
      }
      if (this.child === child) {
        this.failures.push(Date.now());
        await this.terminate();
      }
    }
    throw new Error(
      this.closed ? "MLX startup cancelled." : "MLX startup timed out."
    );
  }

  private async terminate() {
    const child = this.child;
    if (!child) return this.stopping;
    this.child = null;
    this.stopping = (async () => {
      child.kill("SIGTERM");
      if (!(await waitForChildExit(child, 2000))) {
        child.kill("SIGKILL");
        if (!(await waitForChildExit(child, 2000))) {
          this.closed = true;
          this.logger.error("MLX process did not exit.", {
            event: event("embedding.mlx.stop_timeout")
          });
        }
      }
    })();
    await this.stopping;
  }

  async stop() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    await this.terminate();
    await this.loading?.catch(() => undefined);
  }

  shutdown() {
    return this.stop();
  }
}
