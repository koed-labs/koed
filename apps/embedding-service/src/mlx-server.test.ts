import { EventEmitter } from "node:events";
import { type ChildProcess, type spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mlxCheckpointHash, mlxModelKey } from "@koed-labs/shared";
import { MlxServerClient } from "./mlx-server.js";
import { EmbeddingRuntime } from "./runtime.js";
import { createEmbeddingService } from "./server.js";
import { resolveEnv } from "./env-config.js";
import { testLogger } from "./test-helpers.js";

const environment = {
  MODEL_KEY: mlxModelKey,
  MODEL_PATH: process.cwd(),
  KOED_INTERNAL_EMBEDDING_RUNTIME: "swift-mlx",
  KOED_INTERNAL_MLX_BINARY: "/candidate/koed-mlx-server"
};
function fixture(idle = 1) {
  const config = resolveEnv({
    ...environment,
    EMBEDDING_SERVICE_TOKEN: "fixture-token",
    KOED_EMBEDDING_GPU_IDLE_UNLOAD_SECONDS: String(idle)
  });
  const children: ChildProcess[] = [];
  const spawner = vi.fn((_binary: string) => {
    const child = Object.assign(new EventEmitter(), {
      pid: children.length + 1,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => {
        Object.assign(child, { exitCode: 1 });
        child.emit("exit", 1);
        return true;
      })
    }) as unknown as ChildProcess;
    children.push(child);
    return child;
  });
  const fetcher = vi.fn(
    async (url: URL | string | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toMatch(
        /^Bearer [a-f0-9]{64}$/
      );
      return Response.json(
        String(url).endsWith("/health")
          ? {
              status: "ok",
              runtime: "swift",
              backend: "metal",
              pid: String(children.length),
              device: "synthetic"
            }
          : { tokens: [{ id: 14990, piece: "hello" }] }
      );
    }
  );
  const verify = vi.fn(async () => {});
  const client = new MlxServerClient(
    config,
    testLogger(),
    {
      name: "embedding",
      modelPath: environment.MODEL_PATH,
      port: 18080,
      pooling: "last",
      embedding: true,
      nCtx: 8192,
      nThreads: 1,
      nBatch: 8192,
      nUbatch: 512,
      parallel: 1,
      promptCacheEnabled: false,
      accelerationPolicy: "auto",
      accelerationDevice: null
    },
    fetcher,
    spawner as unknown as typeof spawn,
    verify
  );
  return { config, client, children, spawner, verify, fetcher };
}

describe("Swift MLX process", () => {
  afterEach(() => vi.useRealTimers());
  it("keeps the GGUF default and refuses incompatible selections", () => {
    expect(resolveEnv({}).runtime.kind).toBe("llama-server");
    expect(resolveEnv(environment).modelArtifactSha256).toBe(mlxCheckpointHash);
    for (const override of [
      { MODEL_KEY: "qwen3-0.6b" },
      { KOED_EMBEDDING_ACCELERATION: "cpu" },
      { KOED_EMBEDDING_ACCELERATION: "cuda" },
      { MODEL_ARTIFACT_SHA256: "0".repeat(64) },
      { KOED_INTERNAL_EMBEDDING_RUNTIME: "llama-server" }
    ]) {
      expect(() => resolveEnv({ ...environment, ...override })).toThrow();
    }
  });
  it("unloads when idle, coalesces wake requests and leaves health passive", async () => {
    vi.useFakeTimers();
    const { client, children, verify } = fixture();
    await client.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(children[0]?.kill).toHaveBeenCalledOnce();
    expect(client.healthy()).toBe(true);
    expect(children).toHaveLength(1);
    await Promise.all([client.tokenize("hello"), client.tokenize("hello")]);
    expect(children).toHaveLength(2);
    expect(verify).toHaveBeenCalledTimes(2);
    await client.shutdown();
    expect(children[1]?.kill).toHaveBeenCalledOnce();
  });
  it("leaves an active request alone and allows a zero delay", async () => {
    vi.useFakeTimers();
    for (const seconds of [0, 1]) {
      const { client, children, fetcher } = fixture(seconds);
      await client.start();
      const pending = Promise.withResolvers<Response>();
      fetcher.mockReturnValueOnce(pending.promise);
      const result = client.tokenize("hello");
      await vi.advanceTimersByTimeAsync(10000);
      expect(children[0]?.kill).not.toHaveBeenCalled();
      pending.resolve(Response.json({ tokens: [] }));
      await result;
      await vi.advanceTimersByTimeAsync(10000);
      expect(children[0]?.kill).toHaveBeenCalledTimes(seconds);
      await client.shutdown();
    }
  });
  it("bounds repeated crashes and never starts a CPU child", async () => {
    const { config, client, children, spawner } = fixture(0);
    const runtime = new EmbeddingRuntime(config, testLogger(), () => client);
    await client.start();
    runtime.embeddingServer = client;
    const service = createEmbeddingService(config, runtime, testLogger());
    for (let i = 0; i < 3; i++) {
      children[i]!.emit("exit", 1);
      expect(client.healthy()).toBe(false);
      if (i < 2) await client.tokenize("hello");
    }
    await expect(client.tokenize("hello")).rejects.toThrow("restart limit");
    const headers = { "x-koed-embedding-token": "fixture-token" };
    const response = await service.handle(
      new Request("http://localhost/embed", {
        method: "POST",
        headers,
        body: JSON.stringify({ texts: ["private input"] })
      })
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      detail: "embedding service is temporarily unavailable",
      code: "embedding_unavailable"
    });
    const health = await service.handle(
      new Request("http://localhost/health", { headers })
    );
    expect(health.status).toBe(503);
    expect(await health.json()).toMatchObject({
      runtimeKind: "swift-mlx",
      requestedPolicy: "auto",
      acceleration: "loading",
      runtimeIssue: expect.stringContaining("Check Metal")
    });
    const publicHealth = await service.handle(
      new Request("http://localhost/health")
    );
    const body = await publicHealth.json();
    expect(body).not.toHaveProperty("runtimeIssue");
    expect(body).not.toHaveProperty("requestedPolicy");
    expect(spawner).toHaveBeenCalledTimes(3);
    for (const args of spawner.mock.calls)
      expect(args[0]).toBe(environment.KOED_INTERNAL_MLX_BINARY);
    await client.shutdown();
  });
  it("recovers a transient startup exit without losing the restart budget", async () => {
    const { client, children, fetcher, verify } = fixture(0);
    fetcher.mockImplementationOnce(async () => {
      children[0]!.emit("exit", 1);
      throw new Error("startup exited");
    });
    await client.start();
    expect(client.healthy()).toBe(true);
    expect(children).toHaveLength(2);
    expect(verify).toHaveBeenCalledTimes(2);
    await client.shutdown();
  });
  it("keeps a failed wake recoverable and cancels verification before another spawn", async () => {
    vi.useFakeTimers();
    const { client, children, verify } = fixture();
    await client.start();
    await vi.advanceTimersByTimeAsync(1000);
    verify.mockRejectedValueOnce(new Error("changed tokenizer"));
    await expect(client.tokenize("hello")).rejects.toThrow("changed tokenizer");
    expect(client.healthy()).toBe(false);
    await client.tokenize("hello");
    expect(client.healthy()).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    const verifying = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    verify.mockImplementationOnce(async () => {
      entered.resolve();
      await verifying.promise;
    });
    const wake = client.tokenize("hello");
    await entered.promise;
    const stop = client.shutdown();
    verifying.resolve();
    await expect(wake).rejects.toThrow("cancelled");
    await stop;
    expect(children).toHaveLength(2);
  });
  it("does not retry a failed integrity check", async () => {
    const { client, verify, spawner } = fixture();
    verify.mockRejectedValueOnce(new Error("bad tokenizer"));
    await expect(client.start()).rejects.toThrow("bad tokenizer");
    expect(spawner).not.toHaveBeenCalled();
    await client.shutdown();
  });
});
