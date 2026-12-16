import { randomUUID } from "node:crypto";
import {
  acceptMemoryAnswerTaskSchema,
  type MemoryAnswerTask
} from "@koed-labs/shared";
import {
  Client,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client";
import Fastify from "fastify";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  LocalAiRuntimeServiceFactory,
  LocalAiRuntimeToolExecutor
} from "@koed-labs/mcp-server/runtime-contracts";
import { startLocalAiRuntime } from "@koed-labs/mcp-server/runtime-contracts";
import {
  startExperienceReplayProductRuntime,
  type ExperienceReplayProductRuntimeHandle,
  type ProductApiHandle,
  type ProductRuntimeRedisHandle,
  type ProductRuntimeDependencies
} from "./product-runtime.js";
import { startBenchmarkBridge } from "./bridge.js";
import type { ProductApiJson } from "./product-api-process.js";

const open: ExperienceReplayProductRuntimeHandle[] = [];

afterEach(async () => {
  await Promise.allSettled(open.splice(0).map((runtime) => runtime.close()));
});

const identity = {
  runId: "run-product",
  trialId: "trial-product",
  taskDigest: `sha256:${"a".repeat(64)}`,
  condition: "relevant" as const
};

const fakeRedis = (): ProductRuntimeRedisHandle => ({
  url: "redis://default:secret@localhost/0?path=%2Ftmp%2Freplay.sock",
  socketPath: "/tmp/replay.sock",
  password: "secret",
  close: vi.fn(async () => undefined)
});

const startApi = async (
  onAccept: (input: Record<string, unknown>, cwd: string) => void
): Promise<ProductApiHandle> => {
  const app = Fastify({ logger: false });
  app.get("/ready", async () => ({ ok: true }));
  const tasks = new Map<string, MemoryAnswerTask>();
  app.post("/v1/memory/answer-tasks", async (request) => {
    const accepted = acceptMemoryAnswerTaskSchema.parse(request.body);
    const input = accepted.request.input as Record<string, unknown>;
    const caller = accepted.request.caller as { cwd: string };
    onAccept(input, caller.cwd);
    const timestamp = new Date().toISOString();
    const task: MemoryAnswerTask = {
      id: randomUUID(),
      origin: accepted.origin,
      invocationKey: accepted.invocation_key ?? null,
      questionId: null,
      status: "completed",
      statusMessage: null,
      attemptCount: 1,
      maxAttempts: 1,
      fenceGeneration: 1,
      cancelRequestedAt: null,
      startedAt: timestamp,
      lastProgressAt: timestamp,
      completedAt: timestamp,
      failedAt: null,
      cancelledAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      result: { markdown: "The fixture memory answer." },
      version: 2,
      createdAt: timestamp,
      updatedAt: timestamp,
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
    tasks.set(task.id, task);
    return { task };
  });
  app.get<{ Params: { taskId: string } }>(
    "/v1/memory/answer-tasks/:taskId",
    async (request, reply) => {
      const task = tasks.get(request.params.taskId);
      return task ? { task } : reply.code(404).send();
    }
  );
  app.post("/v1/memory/answer-tasks/claim", async () => ({
    task: null,
    reconciled: []
  }));
  app.delete("/v1/memory/answer-tasks/expired", async () => ({ deleted: 0 }));
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("no API port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    async request(input) {
      const payload = input.body;
      const response = await app.inject({
        method: input.method,
        url: input.path,
        headers: {
          ...input.headers,
          ...(payload === null || payload === undefined
            ? {}
            : { "content-type": "application/json" })
        },
        ...(payload === null || payload === undefined
          ? {}
          : { payload: JSON.stringify(payload) })
      });
      const parsed: unknown = JSON.parse(response.body || "{}");
      return parsed as ProductApiJson;
    },
    async close() {
      await app.close();
      return {
        pid: process.pid,
        graceful: true,
        forced: false,
        exitCode: 0,
        signal: null
      };
    }
  };
};

const fixture = async (
  codexAuthJsonPath?: string,
  environment?: NodeJS.ProcessEnv,
  overrides?: Partial<ProductRuntimeDependencies>,
  timeoutOptions: {
    bridgeCredentialLifetimeMs?: number;
    bridgeRequestTimeoutMs?: number;
    dockerBridgeHost?: string;
    dockerAccessibleBridge?: boolean;
  } = {}
) => {
  const calls: Array<{
    name: string;
    input: Record<string, unknown>;
    cwd: string;
  }> = [];
  const executor: LocalAiRuntimeToolExecutor = {
    capabilities: async () => ({ curatedMemoryIntakeAvailable: false }),
    execute: vi.fn(),
    executeMemoryAnswerTask: vi.fn()
  };
  const serviceFactory: LocalAiRuntimeServiceFactory = async () => ({
    executor,
    close: async () => undefined
  });
  const redis = fakeRedis();
  const dependencies: Partial<ProductRuntimeDependencies> = {
    startRedis: async () => redis,
    startEmbeddingService: async () => ({
      environment: {
        EMBEDDING_SERVICE_URL: "http://127.0.0.1:43101",
        EMBEDDING_SERVICE_TOKEN: "deterministic-embedding-token"
      },
      close: async () => undefined
    }),
    startAppServer: async () => ({
      environment: { MEMORY_CODEX_APP_SERVER_BINARY: "/fixture/app-server" },
      close: async () => undefined
    }),
    startApi: async () =>
      startApi((input, cwd) =>
        calls.push({ name: "memory_answer", input, cwd })
      ),
    startRuntime: (options) =>
      startLocalAiRuntime({ ...options, serviceFactory }),
    ...overrides
  };
  const trialWorkspaceRoot = path.join(process.cwd(), "packages", "evals");
  const projectCwd = path.join(trialWorkspaceRoot, "src");
  await mkdir(projectCwd, { recursive: true });
  const runtime = await startExperienceReplayProductRuntime({
    scopeId: "product-runtime-test",
    databaseUrl: "postgres://eval@127.0.0.1:5432/koed_eval_product",
    apiToken: "koed_fixture_token",
    projectCwd,
    trialWorkspaceRoot,
    identity,
    ...timeoutOptions,
    ...(environment ? { environment } : {}),
    ...(codexAuthJsonPath ? { codexAuthJsonPath } : {}),
    dependencies
  });
  open.push(runtime);
  return { runtime, calls, redis };
};

describe("Experience Replay product runtime", () => {
  it("rejects an invalid Docker bridge host before starting any product dependencies", async () => {
    const startRedis = vi.fn(async () => fakeRedis());
    await expect(
      fixture(
        undefined,
        undefined,
        { startRedis },
        {
          dockerAccessibleBridge: true,
          dockerBridgeHost: "8.8.8.8"
        }
      )
    ).rejects.toThrow("private IPv4 or host.docker.internal");
    expect(startRedis).not.toHaveBeenCalled();
  });
  it("propagates the configured bridge budget, scopes HTTP transport, and honors explicit credential lifetime", async () => {
    const startBridge = vi.fn(startBenchmarkBridge);
    const { runtime } = await fixture(
      undefined,
      undefined,
      { startBridge },
      {
        bridgeCredentialLifetimeMs: 2_000,
        bridgeRequestTimeoutMs: 90_000,
        dockerAccessibleBridge: true,
        dockerBridgeHost: "172.20.1.2"
      }
    );
    expect(startBridge).toHaveBeenCalledWith(
      expect.objectContaining({
        requestTimeoutMs: 90_000,
        dockerAccess: true,
        dockerHost: "172.20.1.2"
      })
    );
    expect(runtime.bridge.containerUrl).toMatch(
      /^http:\/\/172\.20\.1\.2:[0-9]+$/u
    );
    const activate = vi.spyOn(runtime.bridge, "activate");
    runtime.activateBridgeCredential();
    expect(activate).toHaveBeenCalledWith(2_000);
    const cleanup = await runtime.close();
    expect(cleanup.errors).toEqual([]);
    expect(cleanup.cleanups).toContainEqual(
      expect.objectContaining({
        cleanupName: "product-runtime:trial-product:runtime-http-transport",
        status: "completed"
      })
    );
  });
  it("waits through the API graceful deadline and confirmed forced exit before declaring cleanup complete", async () => {
    let started!: () => void;
    const closingApi = new Promise<void>((resolve) => {
      started = resolve;
    });
    const closeApi = vi.fn(async () => {
      started();
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        pid: 123,
        graceful: false,
        forced: true,
        exitCode: null,
        signal: "SIGKILL" as const
      };
    });
    const { runtime } = await fixture(undefined, undefined, {
      startApi: async () => ({
        url: "http://127.0.0.1:43102",
        request: async () => ({}),
        close: closeApi
      })
    });
    vi.useFakeTimers();
    try {
      const cleanup = runtime.close();
      await closingApi;
      await vi.advanceTimersByTimeAsync(10_010);
      const proof = await cleanup;
      expect(proof.errorCount).toBe(0);
      expect(
        proof.cleanups.find((entry) => entry.cleanupName.endsWith(":api"))
          ?.status
      ).toBe("completed");
      expect(await closeApi.mock.results[0]!.value).toMatchObject({
        graceful: false,
        forced: true,
        signal: "SIGKILL"
      });
      await expect(access(runtime.root)).rejects.toMatchObject({
        code: "ENOENT"
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the injected authenticated Unix socket Redis transport across product services", async () => {
    const { runtime, redis } = await fixture();
    expect(runtime.redis).toBe(redis);
    expect(runtime.environment).toMatchObject({
      REDIS_URL: redis.url,
      RATE_LIMIT_REDIS_URL: redis.url,
      CACHE_REDIS_URL: redis.url
    });
    await runtime.close();
    expect(redis.close).toHaveBeenCalledOnce();
  });
  it("isolates homes, disables transcript watching, and traverses runtime plus MCP contracts", async () => {
    const { runtime, calls } = await fixture(undefined, {
      KOED_HOME: "/untrusted-host-home",
      KOED_AI_CLIENT_INSTANCE_REGISTRY: "/untrusted-host-registry.json",
      MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED: "true",
      MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED: "true",
      MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED: "true",
      MEMORY_HISTORICAL_IMPORT_ENABLED: "true"
    });
    expect(runtime.koedHome).not.toBe(runtime.codexHome);
    expect(runtime.environment).toMatchObject({
      DATABASE_URL: "postgres://eval@127.0.0.1:5432/koed_eval_product",
      MEMORY_API_URL: runtime.api.url,
      MEMORY_API_TOKEN: "koed_fixture_token",
      MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED: "false",
      MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED: "false",
      MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED: "false",
      MEMORY_HISTORICAL_IMPORT_ENABLED: "false",
      EMBEDDING_SERVICE_URL: "http://127.0.0.1:43101",
      MEMORY_CODEX_APP_SERVER_BINARY: "/fixture/app-server"
    });
    await Promise.all([access(runtime.koedHome), access(runtime.codexHome)]);
    expect(runtime.environment.KOED_HOME).toBe(runtime.koedHome);
    expect(runtime.koedHome).not.toBe("/untrusted-host-home");
    expect(runtime.environment.KOED_AI_CLIENT_INSTANCE_REGISTRY).toBe(
      path.join(runtime.koedHome, "config", "ai-client-instances.json")
    );

    runtime.activateBridgeCredential();

    const client = new Client(
      { name: "product-runtime-test", version: "1.0.0" },
      { capabilities: {}, versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    const transport = new StreamableHTTPClientTransport(
      new URL(runtime.bridge.url),
      {
        authProvider: { token: async () => runtime.bridge.token }
      }
    );
    await client.connect(transport);
    try {
      const response = await client.callTool({
        name: "memory_answer",
        arguments: { query: "fixture recall", search_domain: "global" }
      });
      expect(response.isError).not.toBe(true);
      const block = response.content[0];
      if (block?.type !== "text") throw new Error("Expected answer text");
      expect(JSON.parse(block.text) as unknown).toMatchObject({
        status: "completed",
        answer: { text: "The fixture memory answer." }
      });
      expect(response.structuredContent).toMatchObject({
        status: "completed",
        task_id: expect.any(String) as unknown
      });
    } finally {
      await client.close();
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      name: "memory_answer",
      input: { query: "fixture recall", response_detail: "with_evidence" },
      cwd: path.join(process.cwd(), "packages", "evals", "src")
    });
  });

  it("copies subscription auth into the isolated Codex home and removes it at teardown", async () => {
    const sourceRoot = await mkdtemp(
      path.join(os.tmpdir(), "koed-auth-source-")
    );
    const source = path.join(sourceRoot, "auth.json");
    await writeFile(source, '{"auth_mode":"chatgpt","tokens":{}}', {
      mode: 0o600
    });
    const { runtime } = await fixture(source);
    const isolated = path.join(runtime.codexHome, "auth.json");
    await expect(readFile(isolated, "utf8")).resolves.toBe(
      '{"auth_mode":"chatgpt","tokens":{}}'
    );
    await runtime.close();
    open.splice(open.indexOf(runtime), 1);
    await expect(access(isolated)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("revokes the bridge credential before closing ordinary resources", async () => {
    const { runtime, redis } = await fixture();
    expect(runtime.bridge.attestation().activatedAt).toBeUndefined();
    const attestation = await runtime.close();
    open.splice(open.indexOf(runtime), 1);
    expect(attestation.cleanups[0]).toMatchObject({
      cleanupName: "product-runtime:trial-product:bridge-credential",
      priority: "credential-revocation",
      status: "completed"
    });
    expect(runtime.bridge.attestation().revokedAt).toEqual(expect.any(Number));
    expect(redis.close).toHaveBeenCalledOnce();
    await expect(access(runtime.root)).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  it("rejects unsafe databases before allocating dependencies", async () => {
    const startRedis = vi.fn(async () => fakeRedis());
    await expect(
      startExperienceReplayProductRuntime({
        scopeId: "unsafe",
        databaseUrl: "postgres://127.0.0.1/production",
        apiToken: "token",
        projectCwd: process.cwd(),
        trialWorkspaceRoot: path.dirname(process.cwd()),
        identity,
        dependencies: { startRedis }
      })
    ).rejects.toThrow("koed_eval_");
    expect(startRedis).not.toHaveBeenCalled();
  });
});
