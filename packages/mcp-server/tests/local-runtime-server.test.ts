import { createServer } from "node:net";
import {
  aiClientConnectionRevision,
  confirmPendingHistory,
  grantAiClientConnection,
  grantGrokBuildConsent,
  readAiClientConnections,
  setGrokBuildHistory,
  revokeAiClientConnection,
  type AiClientConnectionId
} from "@koed-labs/shared/ai-client-connections";
import {
  discoverConnectedAntigravityInstallations,
  ensureDeviceIdentity,
  readSourceFolderObservation,
  readCurrentSourceFolderObservation,
  resolveKoedServerPaths,
  setupAntigravityProduct
} from "@koed-labs/server";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalAiRuntimeClient } from "../src/local-runtime-client.js";
import {
  localRuntimeRegistrationPath,
  readLocalRuntimeRegistration,
  resolveKoedHome
} from "../src/local-runtime-protocol.js";
import {
  startDefaultLocalAiRuntimeServices,
  startLocalAiRuntime,
  type LocalAiRuntimeServiceDependencies,
  type LocalAiRuntimeServiceFactory,
  type LocalAiRuntimeToolExecutor
} from "../src/local-runtime-server.js";
import { MemoryApiClient, MemoryApiError } from "../src/index.js";
import { MemoryToolExecutor } from "../src/memory-tool-executor.js";

const roots: string[] = [];
const tempHome = (): string => {
  const root = mkdtempSync(resolve(tmpdir(), "koed-local-ai-runtime-"));
  roots.push(root);
  return root;
};

// The runtime reads only AI Clients that setup connected.
const setConnections = (
  home: string,
  connected: Partial<Record<AiClientConnectionId, boolean>>
) => {
  for (const [id, value] of Object.entries(connected) as [
    AiClientConnectionId,
    boolean
  ][]) {
    if (value)
      grantAiClientConnection(home, id, aiClientConnectionRevision(home, id));
    else revokeAiClientConnection(home, id);
  }
};
const connectedHome = (
  connected: Partial<Record<AiClientConnectionId, boolean>>
): string => {
  const home = tempHome();
  setConnections(home, connected);
  return home;
};

afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const fixture = (
  executor: LocalAiRuntimeToolExecutor,
  close = vi.fn(async () => undefined)
): { serviceFactory: LocalAiRuntimeServiceFactory; close: typeof close } => ({
  serviceFactory: async () => ({ executor, close }),
  close
});

const defaultExecutor = (): LocalAiRuntimeToolExecutor => ({
  capabilities: async () => ({ curatedMemoryIntakeAvailable: true }),
  execute: async (name, input, caller) => ({ name, input, caller }),
  executeDesktopAsk: async (input, caller) => ({ input, caller })
});

describe("Local AI Runtime", () => {
  it.each([
    { externalSessionId: "native-pi-session", sourceRuntime: "pi" as const },
    {
      externalSessionId: "native-codex-thread",
      sourceRuntime: "codex-cli" as const
    },
    { sessionId: "e19cf47b-a553-4043-9bb5-c02134392c4a" }
  ])(
    "preserves per-call Conversation identity through authenticated HTTP (%j)",
    async (conversation) => {
      const environment = { NODE_ENV: "test", KOED_HOME: tempHome() };
      const executor = defaultExecutor();
      const runtime = await startLocalAiRuntime({
        environment,
        serviceFactory: fixture(executor).serviceFactory
      });
      try {
        const caller = { cwd: "/same/folder", conversation };
        await expect(
          new LocalAiRuntimeClient(environment).callTool(
            "memory_answer",
            { query: "decision" },
            caller
          )
        ).resolves.toMatchObject({ caller });
      } finally {
        await runtime.close();
      }
    }
  );

  it("authenticates Pi Folder observations and preserves the source's original context", async () => {
    const koedHome = tempHome(),
      environment = { NODE_ENV: "test", KOED_HOME: koedHome };
    const paths = resolveKoedServerPaths(environment);
    await ensureDeviceIdentity(paths, { environment });
    const cwd = join(koedHome, "checkout"),
      later = join(cwd, "sub");
    mkdirSync(later, { recursive: true });
    const runtime = await startLocalAiRuntime({
      environment,
      serviceFactory: fixture(defaultExecutor()).serviceFactory
    });
    try {
      const registration = readLocalRuntimeRegistration(environment);
      const input = {
        sourceKind: "pi",
        externalSessionId: "native-pi",
        cwd,
        newConversation: true
      };
      const endpoint = `${runtime.url}/v1/capture/folder-context`;
      expect(
        (await fetch(endpoint, { method: "POST", body: JSON.stringify(input) }))
          .status
      ).toBe(401);
      const send = (body: unknown) =>
        fetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: registration.authorization
          },
          body: JSON.stringify(body)
        });
      expect((await send(input)).status).toBe(200);
      const key = {
        sourceKind: "pi" as const,
        externalSessionId: input.externalSessionId
      };
      const original = readSourceFolderObservation(paths, key);
      expect(original?.normalizedPath).toBe(cwd);
      expect(
        (await send({ ...input, cwd: later, newConversation: false })).status
      ).toBe(200);
      expect(readSourceFolderObservation(paths, key)).toEqual(original);
      expect(
        readCurrentSourceFolderObservation(paths, key)?.normalizedPath
      ).toBe(later);
      expect((await send({ ...input, sourceKind: "unknown" })).status).toBe(
        400
      );
    } finally {
      await runtime.close();
    }
  });
  it.each([
    ["local", "Local Koed API request limit reached. Retry later."],
    ["remote", "Remote Team Backend request limit reached. Retry later."]
  ] as const)(
    "transports %s API throttle diagnostics without upstream error text",
    async (rateLimitSource, message) => {
      const environment = { KOED_HOME: tempHome() };
      const runtime = await startLocalAiRuntime({
        environment,
        serviceFactory: fixture({
          ...defaultExecutor(),
          execute: async () => {
            throw new MemoryApiError("PRIVATE_PROVIDER_MESSAGE", {
              status: 429,
              retryAfterMs: 7000,
              rateLimitSource
            });
          }
        }).serviceFactory
      });
      try {
        await expect(
          new LocalAiRuntimeClient(environment).callTool(
            "memory_answer",
            { query: "dinner" },
            { cwd: "/fixture" }
          )
        ).rejects.toMatchObject({
          statusCode: 429,
          retryAfterMs: 7000,
          rateLimitSource,
          message
        });
      } finally {
        await runtime.close();
      }
    }
  );
  it.each([
    2000,
    0,
    -1,
    0.5,
    300_001,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "2000"
  ])(
    "transports only bounded numeric 429 retry metadata: %s",
    async (retryAfterMs) => {
      const environment = { KOED_HOME: tempHome() };
      const runtime = await startLocalAiRuntime({
        environment,
        serviceFactory: fixture({
          ...defaultExecutor(),
          execute: async () => {
            throw new MemoryApiError("PRIVATE_PROVIDER_MESSAGE", {
              status: 429,
              retryAfterMs: retryAfterMs as number
            });
          }
        }).serviceFactory
      });
      try {
        const client = new LocalAiRuntimeClient(environment);
        await expect(
          client.callTool(
            "memory_answer",
            { query: "decision" },
            { cwd: "/fixture" }
          )
        ).rejects.toMatchObject({
          statusCode: 429,
          message: "Koed memory API is busy. Retry later.",
          retryAfterMs: retryAfterMs === 2000 ? 2000 : undefined
        });
      } finally {
        await runtime.close();
      }
    }
  );

  it("reports the runtime's own full queue separately from an upstream rate limit", async () => {
    const environment = { KOED_HOME: tempHome() };
    const runtime = await startLocalAiRuntime({
      environment,
      serviceFactory: fixture({
        ...defaultExecutor(),
        execute: async () => {
          throw Object.assign(new Error("PRIVATE"), {
            statusCode: 429,
            retryAfterMs: 2000
          });
        }
      }).serviceFactory
    });
    try {
      await expect(
        new LocalAiRuntimeClient(environment).callTool(
          "memory_answer",
          { query: "decision" },
          { cwd: "/fixture" }
        )
      ).rejects.toMatchObject({
        statusCode: 429,
        message: "Koed Memory Answer queue is full",
        retryAfterMs: 2000
      });
    } finally {
      await runtime.close();
    }
  });

  it.each([
    [401, 502, "Koed memory API rejected the configured API Token."],
    [403, 502, "Koed memory API denied this memory operation."],
    [404, 502, "Koed memory API request failed."],
    [410, 502, "Koed memory API request failed."],
    [500, 502, "Koed memory API request failed."],
    [
      undefined,
      503,
      "Koed memory API is unavailable or did not respond. Check that Koed is running."
    ]
  ])(
    "reports upstream API status %s on tool and Desktop routes as HTTP %s",
    async (upstream, statusCode, message) => {
      const environment = { KOED_HOME: tempHome() };
      const fail = async (): Promise<never> => {
        throw new MemoryApiError("PRIVATE_UPSTREAM_DETAIL", {
          status: upstream
        });
      };
      const runtime = await startLocalAiRuntime({
        environment,
        serviceFactory: fixture({
          ...defaultExecutor(),
          execute: fail,
          executeDesktopAsk: fail
        }).serviceFactory
      });
      try {
        const client = new LocalAiRuntimeClient(environment);
        await expect(
          client.callTool(
            "memory_search",
            { query: "decision" },
            { cwd: "/fixture" }
          )
        ).rejects.toMatchObject({ statusCode, message });
        const registration = readLocalRuntimeRegistration(environment);
        const desktop = await fetch(`${runtime.url}/v1/desktop/ask`, {
          method: "POST",
          headers: {
            authorization: registration.authorization,
            "content-type": "application/json"
          },
          body: JSON.stringify({
            input: { idempotencyKey: "ask-1", query: "decision" },
            caller: { cwd: "/fixture" }
          })
        });
        expect(desktop.status).toBe(statusCode);
        const body = JSON.stringify(await desktop.json());
        expect(body).toContain(message);
        expect(body).not.toContain("PRIVATE");
      } finally {
        await runtime.close();
      }
    }
  );

  it.each([
    [
      "failed",
      "hard_timeout",
      500,
      "Memory Answer exceeded its time limit. Try a narrower question."
    ],
    ["failed", "toString", 500, "Memory Answer failed. Try again."],
    ["cancelled", "cancelled", 409, "Memory Answer was cancelled."]
  ])(
    "returns static blocking recall text for a %s task (%s)",
    async (status, lastErrorCode, statusCode, message) => {
      const environment = { KOED_HOME: tempHome() };
      const task = (overrides: Record<string, unknown>) => ({
        id: "7c07a3cc-5679-4df2-bb67-c86571df93c2",
        invocationKey: "invocation-1",
        status: "accepted",
        version: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        lastErrorCode: null,
        lastErrorMessage: null,
        result: null,
        ...overrides
      });
      const runtime = await startLocalAiRuntime({
        environment,
        serviceFactory: async ({ apiClient }) => {
          apiClient.acceptMemoryAnswerTask = vi.fn(async () => ({
            task: task({})
          })) as unknown as typeof apiClient.acceptMemoryAnswerTask;
          apiClient.getMemoryAnswerTask = vi.fn(async () => ({
            task: task({
              status,
              version: 3,
              lastErrorCode,
              lastErrorMessage: "PRIVATE_PROVIDER_FAILURE"
            })
          })) as unknown as typeof apiClient.getMemoryAnswerTask;
          apiClient.claimMemoryAnswerTask = vi.fn(async () => ({
            task: null,
            reconciled: []
          }));
          apiClient.deleteExpiredMemoryAnswerTasks = vi.fn(async () => ({
            deleted: 0
          }));
          return {
            executor: {
              ...defaultExecutor(),
              executeMemoryAnswerTask: vi.fn()
            },
            close: vi.fn(async () => undefined)
          };
        }
      });
      try {
        await expect(
          new LocalAiRuntimeClient(environment).callTool(
            "memory_answer",
            // Global recall skips repository pinning for the missing fixture cwd.
            { query: "decision", search_domain: "global" },
            { cwd: "/fixture" },
            undefined,
            "invocation-1"
          )
        ).rejects.toMatchObject({ statusCode, message });
      } finally {
        await runtime.close();
      }
    }
  );

  it.each([401, 403, 404, 410])(
    "preserves task denial HTTP %s before stream headers and remains alive",
    async (status) => {
      const environment = { KOED_HOME: tempHome() };
      const runtime = await startLocalAiRuntime({
        environment,
        serviceFactory: async ({ apiClient }) => {
          apiClient.getMemoryAnswerTask = vi.fn(async () => {
            throw new MemoryApiError("MEMORY_CREDENTIAL_SECRET", { status });
          });
          apiClient.claimMemoryAnswerTask = vi.fn(async () => ({
            task: null,
            reconciled: []
          }));
          apiClient.deleteExpiredMemoryAnswerTasks = vi.fn(async () => ({
            deleted: 0
          }));
          return {
            executor: {
              ...defaultExecutor(),
              executeMemoryAnswerTask: vi.fn()
            },
            close: vi.fn(async () => undefined)
          };
        }
      });
      try {
        const registration = readLocalRuntimeRegistration(environment);
        const taskId = "7c07a3cc-5679-4df2-bb67-c86571df93c2";
        const denied = await fetch(`${runtime.url}/v1/tasks/${taskId}/events`, {
          headers: { authorization: registration.authorization }
        });
        expect(denied.status).toBe(status);
        expect(denied.headers.get("content-type")).toContain(
          "application/json"
        );
        expect(JSON.stringify(await denied.json())).not.toContain(
          "MEMORY_CREDENTIAL_SECRET"
        );
        await expect(
          new LocalAiRuntimeClient(environment).getMemoryAnswerTask(taskId)
        ).rejects.toMatchObject({ statusCode: status });
        const ready = await fetch(`${runtime.url}/ready`, {
          headers: { authorization: registration.authorization }
        });
        expect(ready.status).toBe(200);
      } finally {
        await runtime.close();
      }
    }
  );

  it("recovers durable Desktop Ask turns before starting runtime services", async () => {
    const callOrder: string[] = [];
    const recoverPendingDesktopAsks = vi.fn(async () => {
      callOrder.push("recover");
      return { recovered: 1 };
    });
    const dependencies = {
      recoverPendingDesktopAsks,
      startLcmSummaryService: vi.fn(() => {
        callOrder.push("services");
        return null;
      }),
      watchKoedLocalWork: vi.fn(),
      startCuratedMemoryReviewService: vi.fn(() => ({ stop: vi.fn() })),
      startCodexTranscriptWatcher: vi.fn(() => ({ stop: vi.fn() })),
      startClaudeTranscriptWatcher: vi.fn(() => ({ stop: vi.fn() })),
      createExecutor: vi.fn(() => defaultExecutor())
    } as unknown as LocalAiRuntimeServiceDependencies;
    const apiClient = new MemoryApiClient({
      apiUrl: "http://127.0.0.1:3300",
      apiToken: "test-token"
    });

    const services = await startDefaultLocalAiRuntimeServices(
      { apiClient, environment: {}, koedHome: tempHome() },
      dependencies
    );

    expect(recoverPendingDesktopAsks).toHaveBeenCalledWith(apiClient);
    expect(callOrder).toEqual(["recover", "services"]);
    await services.close();
  });

  it("owns and stops both transcript watchers", async () => {
    const lcmStop = vi.fn();
    const lcmWorkStop = vi.fn();
    const curatedStop = vi.fn();
    const codexStop = vi.fn(async () => undefined);
    const claudeStop = vi.fn(async () => undefined);
    const dependencies = {
      startLcmSummaryService: vi.fn(() => ({
        stop: lcmStop,
        nudge: vi.fn()
      })),
      watchKoedLocalWork: vi.fn(async () => ({ stop: lcmWorkStop })),
      startCuratedMemoryReviewService: vi.fn(() => ({ stop: curatedStop })),
      startCodexTranscriptWatcher: vi.fn(() => ({ stop: codexStop })),
      startClaudeTranscriptWatcher: vi.fn(() => ({ stop: claudeStop })),
      createExecutor: vi.fn(() => defaultExecutor())
    } as unknown as LocalAiRuntimeServiceDependencies;
    const apiClient = new MemoryApiClient({
      apiUrl: "http://127.0.0.1:3300",
      apiToken: "test-token"
    });

    const services = await startDefaultLocalAiRuntimeServices(
      {
        apiClient,
        environment: {},
        koedHome: connectedHome({ codex: true, claude: true })
      },
      dependencies
    );

    expect(dependencies.startCodexTranscriptWatcher).toHaveBeenCalledTimes(1);
    const backgroundClient = vi.mocked(dependencies.startCodexTranscriptWatcher)
      .mock.calls[0]?.[0];
    expect(backgroundClient).not.toBe(apiClient);
    expect((backgroundClient as MemoryApiClient).config.requestClass).toBe(
      "background"
    );
    expect(dependencies.startClaudeTranscriptWatcher).toHaveBeenCalledWith(
      backgroundClient,
      {}
    );
    expect(dependencies.startLcmSummaryService).toHaveBeenCalledWith(
      backgroundClient,
      expect.any(Object)
    );
    expect(dependencies.startCuratedMemoryReviewService).toHaveBeenCalledWith(
      backgroundClient,
      expect.any(Object)
    );
    expect(dependencies.createExecutor).toHaveBeenCalledWith(
      apiClient,
      {},
      expect.any(Object)
    );
    await services.close();
    expect(codexStop).toHaveBeenCalledTimes(1);
    expect(claudeStop).toHaveBeenCalledTimes(1);
    expect(lcmWorkStop).toHaveBeenCalledTimes(1);
    expect(lcmStop).toHaveBeenCalledTimes(1);
    expect(curatedStop).toHaveBeenCalledTimes(1);
  });

  it.each(["all", "none"])(
    "keeps live watchers running with history set to %s",
    async (range) => {
      const historicalAdapter = (aiClient: string) => ({
        aiClient,
        discoverCandidates: async () => [],
        candidateId: (candidate: { id: string }) => candidate.id,
        selectCandidates: () => [],
        processNextBatch: vi.fn()
      });
      const createClaudeHistoricalProviderAdapter = vi.fn(() =>
        historicalAdapter("claude")
      );
      const createPiHistoricalProviderAdapter = vi.fn(() =>
        historicalAdapter("pi")
      );
      const dependencies = {
        startLcmSummaryService: vi.fn(() => null),
        watchKoedLocalWork: vi.fn(),
        startCuratedMemoryReviewService: vi.fn(() => ({ stop: vi.fn() })),
        startCodexTranscriptWatcher: vi.fn(() => ({ stop: vi.fn() })),
        startClaudeTranscriptWatcher: vi.fn(() => ({ stop: vi.fn() })),
        startPiTranscriptWatcher: vi.fn(() => ({ stop: vi.fn() })),
        createClaudeHistoricalProviderAdapter,
        createPiHistoricalProviderAdapter,
        createExecutor: vi.fn(() => defaultExecutor())
      } as unknown as LocalAiRuntimeServiceDependencies;
      const apiClient = new MemoryApiClient({
        apiUrl: "http://127.0.0.1:3300",
        apiToken: "test-token"
      });
      const environment = {
        MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS: range,
        KOED_HOME: connectedHome({ codex: true, claude: true, pi: true })
      };

      const services = await startDefaultLocalAiRuntimeServices(
        { apiClient, environment, koedHome: environment.KOED_HOME },
        dependencies
      );

      const backgroundClient = vi.mocked(
        dependencies.startCodexTranscriptWatcher
      ).mock.calls[0]?.[0];
      expect(dependencies.startClaudeTranscriptWatcher).toHaveBeenCalledOnce();
      expect(dependencies.startPiTranscriptWatcher).toHaveBeenCalledOnce();
      expect(dependencies.startCodexTranscriptWatcher).toHaveBeenCalledOnce();
      if (range === "none") {
        expect(
          vi.mocked(dependencies.startCodexTranscriptWatcher).mock.calls[0]?.[2]
        ).toBeUndefined();
        expect(createClaudeHistoricalProviderAdapter).not.toHaveBeenCalled();
        expect(createPiHistoricalProviderAdapter).not.toHaveBeenCalled();
      } else {
        expect(createClaudeHistoricalProviderAdapter).toHaveBeenCalledWith({
          client: backgroundClient,
          env: environment
        });
        expect(createPiHistoricalProviderAdapter).toHaveBeenCalledWith({
          client: backgroundClient,
          env: environment
        });
      }
      await services.close();
    }
  );

  it("resumes Grok Build when a range replaces New conversations only, preserving explicit stops", async () => {
    vi.useFakeTimers();
    const home = tempHome();
    const read = () => readAiClientConnections(home)!.clients["grok-build"]!;
    expect(
      grantGrokBuildConsent(
        home,
        0,
        { cli: "a".repeat(64), desktop: "b".repeat(64) },
        "pending"
      )
    ).toBe(true);
    const original = read();
    const watch = () => ({ stop: vi.fn() });
    const dependencies = {
      startLcmSummaryService: vi.fn(() => null),
      watchKoedLocalWork: vi.fn(),
      startCuratedMemoryReviewService: vi.fn(watch),
      startGrokBuildWatcher: vi.fn(watch),
      createExecutor: vi.fn(() => defaultExecutor())
    } as unknown as LocalAiRuntimeServiceDependencies;
    const apiClient = new MemoryApiClient({
      apiUrl: "http://127.0.0.1:3300",
      apiToken: "test-token"
    });
    const restart = async (range: string) => {
      const service = await startDefaultLocalAiRuntimeServices(
        {
          apiClient,
          koedHome: home,
          environment: {
            KOED_HOME: home,
            MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS: range
          }
        },
        dependencies
      );
      await service.close();
    };
    await restart("30");
    expect(read().cli?.historyId).toBeUndefined();
    confirmPendingHistory(home, false);
    await restart("none");
    expect(read().cli?.historyId).toBeUndefined();
    expect(setGrokBuildHistory(home, "desktop", read().revision, false)).toBe(
      true
    );
    await restart("30");
    const resumed = read().cli!;
    expect(resumed.historyId).toBeTruthy();
    expect(resumed.updatedAt).toBe(original.cli?.updatedAt);
    expect(resumed.revision).toBe(original.cli?.revision);
    await restart("all");
    expect(read().cli).toEqual(resumed);
    expect(read().desktop?.historyId).toBeUndefined();
  });

  it("keeps new clients live across a restart and starts their history only after confirmation", async () => {
    vi.useFakeTimers();
    const home = connectedHome({ pi: true });
    for (const id of ["codex", "claude"] as const)
      grantAiClientConnection(home, id, 0, undefined, { deferHistory: true });
    const environment = {
      KOED_HOME: home,
      MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS: "30",
      MEMORY_CODEX_TRANSCRIPT_ROOTS: join(home, "codex")
    };
    const watch = () => ({ stop: vi.fn() });
    const adapter = (aiClient: string) => ({
      aiClient,
      discoverCandidates: async () => [],
      candidateId: () => "",
      selectCandidates: () => [],
      processNextBatch: vi.fn()
    });
    const dependencies = {
      startLcmSummaryService: vi.fn(() => null),
      watchKoedLocalWork: vi.fn(),
      startCuratedMemoryReviewService: vi.fn(watch),
      startCodexTranscriptWatcher: vi.fn(watch),
      startClaudeTranscriptWatcher: vi.fn(watch),
      startPiTranscriptWatcher: vi.fn(watch),
      createClaudeHistoricalProviderAdapter: vi.fn(() => adapter("claude")),
      createPiHistoricalProviderAdapter: vi.fn(() => adapter("pi")),
      createExecutor: vi.fn(() => defaultExecutor())
    } as unknown as LocalAiRuntimeServiceDependencies;
    const apiClient = new MemoryApiClient({
      apiUrl: "http://127.0.0.1:3300",
      apiToken: "test-token"
    });
    const start = () =>
      startDefaultLocalAiRuntimeServices(
        { apiClient, environment, koedHome: home },
        dependencies
      );
    const first = await start();
    await first.close();
    const services = await start();
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      const codex = vi.mocked(dependencies.startCodexTranscriptWatcher);
      const claude = vi.mocked(dependencies.startClaudeTranscriptWatcher);
      expect(codex).toHaveBeenCalledTimes(2);
      expect(claude).toHaveBeenCalledTimes(2);
      for (const call of codex.mock.calls) expect(call[2]).toBeUndefined();
      for (const call of claude.mock.calls)
        expect(call[1]?.MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS).toBe("none");
      expect(
        dependencies.createClaudeHistoricalProviderAdapter
      ).not.toHaveBeenCalled();
      expect(
        dependencies.createPiHistoricalProviderAdapter
      ).toHaveBeenCalledTimes(2);
      confirmPendingHistory(home);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(codex.mock.calls[2]?.[2]).toBeDefined();
      expect(claude.mock.calls[2]?.[1]).toEqual(environment);
      expect(
        dependencies.createClaudeHistoricalProviderAdapter
      ).toHaveBeenCalledOnce();
      expect(dependencies.startPiTranscriptWatcher).toHaveBeenCalledTimes(2);
    } finally {
      await services.close();
    }
  });

  it("propagates initial watcher failure even when historical discovery stalls", async () => {
    let finishDiscovery!: (candidates: never[]) => void;
    const discovery = new Promise<never[]>((resolve) => {
      finishDiscovery = resolve;
    });
    const failure = new Error("watcher failed");
    const dependencies = {
      startLcmSummaryService: vi.fn(() => null),
      watchKoedLocalWork: vi.fn(),
      startCuratedMemoryReviewService: vi.fn(() => ({ stop: vi.fn() })),
      startCodexTranscriptWatcher: vi.fn(),
      startClaudeTranscriptWatcher: vi.fn(() => {
        throw failure;
      }),
      createClaudeHistoricalProviderAdapter: vi.fn(() => ({
        aiClient: "claude",
        discoverCandidates: () => discovery,
        candidateId: (candidate: { id: string }) => candidate.id,
        selectCandidates: () => [],
        processNextBatch: vi.fn()
      })),
      createExecutor: vi.fn(() => defaultExecutor())
    } as unknown as LocalAiRuntimeServiceDependencies;
    const apiClient = new MemoryApiClient({
      apiUrl: "http://127.0.0.1:3300",
      apiToken: "test-token"
    });
    let settled = false;
    const startup = startDefaultLocalAiRuntimeServices(
      { apiClient, environment: {}, koedHome: connectedHome({ claude: true }) },
      dependencies
    ).catch((error: unknown) => {
      settled = true;
      return error;
    });
    try {
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500 });
      expect(await startup).toBe(failure);
    } finally {
      finishDiscovery([]);
    }
  });

  it("retries capture without waiting for stalled historical discovery", async () => {
    vi.useFakeTimers();
    let finishDiscovery!: (candidates: never[]) => void;
    const discovery = new Promise<never[]>((resolve) => {
      finishDiscovery = resolve;
    });
    const discoverCandidates = vi
      .fn()
      .mockReturnValueOnce(discovery)
      .mockResolvedValue([]);
    const watcherStop = vi.fn(async () => undefined);
    const startWatcher = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("watcher failed");
      })
      .mockReturnValue({ stop: watcherStop });
    const dependencies = {
      startLcmSummaryService: vi.fn(() => null),
      watchKoedLocalWork: vi.fn(),
      startCuratedMemoryReviewService: vi.fn(() => ({ stop: vi.fn() })),
      startCodexTranscriptWatcher: vi.fn(),
      startClaudeTranscriptWatcher: startWatcher,
      createClaudeHistoricalProviderAdapter: vi.fn(() => ({
        aiClient: "claude",
        discoverCandidates,
        candidateId: (candidate: { id: string }) => candidate.id,
        selectCandidates: () => [],
        processNextBatch: vi.fn()
      })),
      createExecutor: vi.fn(() => defaultExecutor())
    } as unknown as LocalAiRuntimeServiceDependencies;
    const apiClient = new MemoryApiClient({
      apiUrl: "http://127.0.0.1:3300",
      apiToken: "test-token"
    });
    const home = connectedHome({ claude: false });
    const services = await startDefaultLocalAiRuntimeServices(
      { apiClient, environment: {}, koedHome: home },
      dependencies
    );
    try {
      setConnections(home, { claude: true });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(startWatcher).toHaveBeenCalledTimes(2);
      expect(discoverCandidates).toHaveBeenCalledTimes(2);
    } finally {
      finishDiscovery([]);
      await services.close();
    }
    expect(watcherStop).toHaveBeenCalledTimes(1);
  });

  it("reads only the AI Clients the User has connected", async () => {
    const createClaudeHistoricalProviderAdapter = vi.fn();
    const dependencies = {
      startLcmSummaryService: vi.fn(() => null),
      watchKoedLocalWork: vi.fn(),
      startCuratedMemoryReviewService: vi.fn(() => ({ stop: vi.fn() })),
      startCodexTranscriptWatcher: vi.fn(() => ({ stop: vi.fn() })),
      startClaudeTranscriptWatcher: vi.fn(() => ({ stop: vi.fn() })),
      startPiTranscriptWatcher: vi.fn(() => ({ stop: vi.fn() })),
      createClaudeHistoricalProviderAdapter,
      createExecutor: vi.fn(() => defaultExecutor())
    } as unknown as LocalAiRuntimeServiceDependencies;
    const apiClient = new MemoryApiClient({
      apiUrl: "http://127.0.0.1:3300",
      apiToken: "test-token"
    });

    const services = await startDefaultLocalAiRuntimeServices(
      {
        apiClient,
        environment: {},
        // Claude Code detected but not connected; Pi never recorded.
        koedHome: connectedHome({ codex: true, claude: false })
      },
      dependencies
    );

    expect(dependencies.startCodexTranscriptWatcher).toHaveBeenCalledTimes(1);
    expect(dependencies.startClaudeTranscriptWatcher).not.toHaveBeenCalled();
    expect(dependencies.startPiTranscriptWatcher).not.toHaveBeenCalled();
    expect(createClaudeHistoricalProviderAdapter).not.toHaveBeenCalled();
    await services.close();
  });

  it.each(["cli", "app"] as const)(
    "starts live capture for a late Antigravity install after %s-only setup and holds both imports until confirmation",
    async (initial) => {
      const root = tempHome();
      const home = join(root, "home");
      const dist = join(root, "source", "packages", "mcp-server", "dist");
      mkdirSync(home);
      mkdirSync(dist, { recursive: true });
      writeFileSync(join(dist, "cli.js"), "");
      writeFileSync(join(dist, "capture-hook.js"), "");
      const cli = join(home, "agy");
      const app = join(home, "antigravity-app");
      const install = (surface: "cli" | "app") =>
        writeFileSync(
          surface === "cli" ? cli : app,
          "#!/bin/sh\nprintf '%s\\n' 1.5.21\n",
          { mode: 0o700 }
        );
      install(initial);
      const environment = {
        HOME: home,
        KOED_HOME: join(root, "koed"),
        KOED_REPO_ROOT: join(root, "source"),
        MEMORY_NODE_COMMAND: process.execPath,
        KOED_ANTIGRAVITY_EXECUTABLE: cli,
        KOED_ANTIGRAVITY_APP_EXECUTABLE: app
      };
      expect(await setupAntigravityProduct(environment)).toMatchObject({
        ok: true
      });
      expect(
        grantAiClientConnection(
          environment.KOED_HOME,
          "antigravity",
          0,
          undefined,
          {
            antigravityUnified: true,
            historicalImport: "default",
            deferHistory: true
          }
        )
      ).toBe(true);
      const stop = vi.fn(async () => undefined);
      const startAntigravityTranscriptWatcher = vi.fn(
        async (_input: { surface?: "cli" | "app" }) => ({
          stop,
          scanNow: async () => undefined
        })
      );
      const createAntigravityHistoricalProviderAdapter = vi.fn(
        ({ surface }: { surface: string }) => ({
          aiClient: surface === "cli" ? "antigravity" : "antigravity-app",
          discoverCandidates: async () => [],
          candidateId: () => "",
          selectCandidates: () => [],
          processNextBatch: vi.fn()
        })
      );
      const dependencies = {
        createAntigravityHistoricalProviderAdapter,
        startLcmSummaryService: vi.fn(),
        watchKoedLocalWork: vi.fn(),
        startCuratedMemoryReviewService: vi.fn(() => ({ stop: vi.fn() })),
        startCodexTranscriptWatcher: vi.fn(),
        startClaudeTranscriptWatcher: vi.fn(),
        startAntigravityTranscriptWatcher,
        discoverConnectedAntigravityInstallations,
        createExecutor: vi.fn(() => defaultExecutor())
      } as unknown as LocalAiRuntimeServiceDependencies;
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      const services = await startDefaultLocalAiRuntimeServices(
        {
          apiClient: new MemoryApiClient({
            apiUrl: "http://127.0.0.1:3300",
            apiToken: "test-token"
          }),
          environment,
          koedHome: environment.KOED_HOME
        },
        dependencies
      );
      try {
        expect(
          startAntigravityTranscriptWatcher.mock.calls.map(
            ([input]) => input.surface
          )
        ).toEqual([initial]);
        const later = initial === "cli" ? "app" : "cli";
        install(later);
        await vi.advanceTimersByTimeAsync(25_000);
        expect(
          startAntigravityTranscriptWatcher.mock.calls.map(
            ([input]) => input.surface
          )
        ).toEqual([initial, later]);
        expect(
          createAntigravityHistoricalProviderAdapter
        ).not.toHaveBeenCalled();
        confirmPendingHistory(environment.KOED_HOME);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(
          createAntigravityHistoricalProviderAdapter.mock.calls
            .map(([input]) => input.surface)
            .sort()
        ).toEqual(["app", "cli"]);
        expect(stop).toHaveBeenCalledTimes(2);
        revokeAiClientConnection(environment.KOED_HOME, "antigravity");
        await vi.advanceTimersByTimeAsync(5_000);
        expect(stop).toHaveBeenCalledTimes(4);
      } finally {
        await services.close();
      }
    }
  );

  it("publishes capabilities during runtime startup and stops publisher on close", async () => {
    const refresh = vi.fn(async () => []);
    const stop = vi.fn();
    const dependencies = {
      startLcmSummaryService: vi.fn(() => null),
      watchKoedLocalWork: vi.fn(),
      startCuratedMemoryReviewService: vi.fn(() => ({ stop: vi.fn() })),
      startCodexTranscriptWatcher: vi.fn(() => ({ stop: vi.fn() })),
      startClaudeTranscriptWatcher: vi.fn(() => ({ stop: vi.fn() })),
      startAiClientCapabilityPublisher: vi.fn(() => ({ refresh, stop })),
      createExecutor: vi.fn(() => defaultExecutor())
    } as unknown as LocalAiRuntimeServiceDependencies;
    const apiClient = new MemoryApiClient({
      apiUrl: "http://127.0.0.1:3300",
      apiToken: "test-token"
    });
    const environment = { KOED_HOME: tempHome() };

    const services = await startDefaultLocalAiRuntimeServices(
      { apiClient, environment, koedHome: environment.KOED_HOME },
      dependencies
    );

    expect(dependencies.startAiClientCapabilityPublisher).toHaveBeenCalledWith(
      apiClient,
      environment
    );
    expect(refresh).toHaveBeenCalledTimes(1);
    await services.close();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("does not await a hanging capability refresh during startup", async () => {
    let resolveRefresh!: () => void;
    const refresh = vi.fn(
      () =>
        new Promise<[]>((resolve) => {
          resolveRefresh = () => resolve([]);
        })
    );
    const stop = vi.fn();
    const dependencies = {
      startLcmSummaryService: vi.fn(() => null),
      watchKoedLocalWork: vi.fn(),
      startCuratedMemoryReviewService: vi.fn(() => ({ stop: vi.fn() })),
      startCodexTranscriptWatcher: vi.fn(() => ({ stop: vi.fn() })),
      startClaudeTranscriptWatcher: vi.fn(() => ({ stop: vi.fn() })),
      startAiClientCapabilityPublisher: vi.fn(() => ({ refresh, stop })),
      createExecutor: vi.fn(() => defaultExecutor())
    } as unknown as LocalAiRuntimeServiceDependencies;
    const services = await startDefaultLocalAiRuntimeServices(
      {
        apiClient: new MemoryApiClient({ apiUrl: "http://127.0.0.1:3300" }),
        environment: {},
        koedHome: tempHome()
      },
      dependencies
    );
    expect(refresh).toHaveBeenCalledTimes(1);
    await services.close();
    expect(stop).toHaveBeenCalledTimes(1);
    resolveRefresh();
  });

  it("does not start disabled transcript watchers", async () => {
    const dependencies = {
      startLcmSummaryService: vi.fn(() => null),
      watchKoedLocalWork: vi.fn(),
      startCuratedMemoryReviewService: vi.fn(() => ({ stop: vi.fn() })),
      startCodexTranscriptWatcher: vi.fn(),
      startClaudeTranscriptWatcher: vi.fn(),
      createExecutor: vi.fn(() => defaultExecutor())
    } as unknown as LocalAiRuntimeServiceDependencies;
    const services = await startDefaultLocalAiRuntimeServices(
      {
        apiClient: new MemoryApiClient({ apiUrl: "http://127.0.0.1:3300" }),
        environment: {
          MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED: "false",
          MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED: "false"
        },
        koedHome: tempHome()
      },
      dependencies
    );

    expect(dependencies.startCodexTranscriptWatcher).not.toHaveBeenCalled();
    expect(dependencies.startClaudeTranscriptWatcher).not.toHaveBeenCalled();
    await services.close();
  });

  it("expands a home-relative KOED_HOME from Codex TOML", () => {
    expect(resolveKoedHome({ KOED_HOME: "~" })).toBe(homedir());
    expect(resolveKoedHome({ KOED_HOME: "~/.koed-test" })).toBe(
      join(homedir(), ".koed-test")
    );
  });

  it("leaves tool duration to the runtime worker and caller cancellation", async () => {
    vi.useFakeTimers();
    const koedHome = tempHome();
    const registrationPath = localRuntimeRegistrationPath(koedHome);
    mkdirSync(resolve(koedHome, "run"), { recursive: true, mode: 0o700 });
    writeFileSync(
      registrationPath,
      JSON.stringify({
        protocolVersion: 1,
        url: "http://127.0.0.1:32123",
        authorization: `Bearer ${"a".repeat(32)}`,
        pid: process.pid,
        startedAt: new Date().toISOString()
      }),
      { mode: 0o600 }
    );
    let requestSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) =>
        await new Promise<Response>((_resolveResponse, rejectResponse) => {
          requestSignal = init?.signal ?? undefined;
          requestSignal?.addEventListener(
            "abort",
            () => rejectResponse(requestSignal?.reason),
            { once: true }
          );
        })
    );
    const caller = new AbortController();
    const pending = new LocalAiRuntimeClient(
      { KOED_HOME: koedHome },
      fetchImpl as typeof fetch
    ).callTool(
      "memory_answer",
      { query: "long answer" },
      { cwd: "/work" },
      caller.signal
    );

    await vi.waitFor(() => expect(requestSignal).toBeDefined());
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
    expect(requestSignal?.aborted).toBe(false);
    caller.abort();
    await expect(pending).rejects.toThrow("cancelled");
  });

  it("propagates a caller signal that was aborted before dispatch", async () => {
    const koedHome = tempHome();
    const registrationPath = localRuntimeRegistrationPath(koedHome);
    mkdirSync(resolve(koedHome, "run"), { recursive: true, mode: 0o700 });
    writeFileSync(
      registrationPath,
      JSON.stringify({
        protocolVersion: 1,
        url: "http://127.0.0.1:32123",
        authorization: `Bearer ${"a".repeat(32)}`,
        pid: process.pid,
        startedAt: new Date().toISOString()
      }),
      { mode: 0o600 }
    );
    const caller = new AbortController();
    caller.abort(new Error("caller stopped"));
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        expect(init?.signal?.aborted).toBe(true);
        throw init?.signal?.reason;
      }
    );

    await expect(
      new LocalAiRuntimeClient(
        { KOED_HOME: koedHome },
        fetchImpl as typeof fetch
      ).callTool(
        "memory_answer",
        { query: "cancelled answer" },
        { cwd: "/work" },
        caller.signal
      )
    ).rejects.toThrow("cancelled");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "false"])(
    "disables Team discovery when the local Team flag is %s",
    async (teamFlag) => {
      const environment = {
        KOED_HOME: tempHome(),
        KOED_TEAM_COLLABORATION_ENABLED: teamFlag
      };
      const runtime = await startLocalAiRuntime({
        environment,
        serviceFactory: async ({ apiClient, teamRecallAvailable }) => {
          vi.spyOn(apiClient, "capabilities").mockResolvedValue({});
          vi.spyOn(apiClient, "accessCheck").mockResolvedValue({
            ok: true,
            auth: "bearer_api_token",
            user: {
              id: "user-1",
              email: "solo@example.com",
              displayName: null
            },
            canWritePersonal: true
          });
          return {
            executor: new MemoryToolExecutor(apiClient, environment, {
              teamRecallAvailable
            }),
            close: async () => {}
          };
        }
      });
      try {
        const client = new LocalAiRuntimeClient(environment);
        const capabilities = await client.capabilities();
        expect(capabilities.memoryAnswerTeamBackendAvailable).toBe(false);
        expect(capabilities.supportedTools).toContain("memory_answer");
        expect(capabilities.supportedTools).not.toContain("memory_workspaces");
        await expect(
          client.callTool("memory_workspaces", {}, { cwd: "/work" })
        ).rejects.toMatchObject({ statusCode: 403 });
        const diagnostics = await client.callTool(
          "memory_access_check",
          { include_lcm_pending_count: false },
          { cwd: "/work" }
        );
        expect(diagnostics.exposedTools).toContain("memory_answer");
        expect(diagnostics.exposedTools).not.toContain("memory_workspaces");
      } finally {
        await runtime.close();
      }
    }
  );

  it("publishes an owner-only registration and authenticates adapter calls", async () => {
    const koedHome = tempHome();
    const environment = {
      KOED_HOME: koedHome,
      KOED_TEAM_COLLABORATION_ENABLED: "true"
    };
    const execute = vi.fn(defaultExecutor().execute);
    const executeDesktopAsk = vi.fn(defaultExecutor().executeDesktopAsk);
    const services = fixture({
      capabilities: defaultExecutor().capabilities,
      execute,
      executeDesktopAsk
    });
    const runtime = await startLocalAiRuntime({
      environment,
      serviceFactory: services.serviceFactory
    });

    try {
      const registrationPath = localRuntimeRegistrationPath(koedHome);
      expect(statSync(registrationPath).mode & 0o777).toBe(0o600);
      const registration = readLocalRuntimeRegistration(environment);
      expect(registration.url).toBe(runtime.url);
      expect(registration.authorization).toMatch(/^Bearer /);

      const unauthorized = await fetch(`${runtime.url}/ready`);
      expect(unauthorized.status).toBe(401);
      expect(unauthorized.headers.get("cache-control")).toBe("no-store");

      const client = new LocalAiRuntimeClient(environment);
      await expect(client.capabilities()).resolves.toMatchObject({
        curatedMemoryIntakeAvailable: true,
        protocolVersion: 1,
        supportedTools: expect.arrayContaining([
          "memory_answer",
          "memory_workspaces"
        ]) as unknown,
        memoryAnswerTeamBackendAvailable: true
      });
      await expect(
        client.callTool(
          "memory_answer",
          { query: "Where is the launch plan?" },
          { cwd: "/work/project", protocolVersion: "2026-07-28" }
        )
      ).resolves.toMatchObject({
        name: "memory_answer",
        input: { query: "Where is the launch plan?" },
        caller: { cwd: "/work/project", protocolVersion: "2026-07-28" }
      });
      expect(execute).toHaveBeenCalledTimes(1);
      await expect(
        client.askDesktop(
          {
            idempotencyKey: "desktop-ask-request-1",
            query: "What did I decide?"
          },
          { cwd: "/work/project" }
        )
      ).resolves.toMatchObject({
        input: {
          idempotencyKey: "desktop-ask-request-1",
          query: "What did I decide?"
        },
        caller: { cwd: "/work/project" }
      });
      expect(executeDesktopAsk).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.close();
    }

    expect(services.close).toHaveBeenCalledTimes(1);
    expect(() =>
      readFileSync(localRuntimeRegistrationPath(koedHome))
    ).toThrow();
  });

  it.each([undefined, "claude"] as const)(
    "refreshes capabilities through authenticated bounded runtime client (%s)",
    async (driverId) => {
      const koedHome = tempHome();
      const refresh = vi.fn(async () => [
        {
          instanceId: "codex.default",
          driverId: "codex",
          published: true,
          error: null
        }
      ]);
      const runtime = await startLocalAiRuntime({
        environment: { KOED_HOME: koedHome },
        serviceFactory: async () => ({
          executor: defaultExecutor(),
          capabilityPublisher: { refresh, stop: vi.fn() },
          close: vi.fn(async () => undefined)
        })
      });
      try {
        await expect(
          new LocalAiRuntimeClient({ KOED_HOME: koedHome }).refreshCapabilities(
            undefined,
            5000,
            driverId
          )
        ).resolves.toMatchObject({ protocolVersion: 1 });
        expect(refresh).toHaveBeenCalledWith(driverId);
      } finally {
        await runtime.close();
      }
    }
  );

  it("reports capability publication failures as unavailable", async () => {
    const koedHome = tempHome();
    const runtime = await startLocalAiRuntime({
      environment: { KOED_HOME: koedHome },
      serviceFactory: async () => ({
        executor: defaultExecutor(),
        capabilityPublisher: {
          refresh: vi.fn(async () => [
            {
              instanceId: "codex.default",
              driverId: "codex",
              published: false,
              error: "Codex is not authenticated"
            }
          ]),
          stop: vi.fn()
        },
        close: vi.fn(async () => undefined)
      })
    });
    try {
      await expect(
        new LocalAiRuntimeClient({ KOED_HOME: koedHome }).refreshCapabilities()
      ).rejects.toThrow("Capability refresh failed for 1 AI Client instance");
    } finally {
      await runtime.close();
    }
  });

  it("rejects refresh when capability publisher is unavailable", async () => {
    const koedHome = tempHome();
    const runtime = await startLocalAiRuntime({
      environment: { KOED_HOME: koedHome },
      serviceFactory: async () => ({
        executor: defaultExecutor(),
        close: vi.fn(async () => undefined)
      })
    });
    try {
      await expect(
        new LocalAiRuntimeClient({ KOED_HOME: koedHome }).refreshCapabilities()
      ).rejects.toThrow("Local AI Client capability publisher is unavailable");
    } finally {
      await runtime.close();
    }
  });

  it("rejects malformed, oversized, and unknown requests without dispatch", async () => {
    const koedHome = tempHome();
    const environment = { KOED_HOME: koedHome };
    const execute = vi.fn(defaultExecutor().execute);
    const runtime = await startLocalAiRuntime({
      environment,
      serviceFactory: fixture({
        capabilities: defaultExecutor().capabilities,
        execute,
        executeDesktopAsk: defaultExecutor().executeDesktopAsk
      }).serviceFactory
    });
    const registration = readLocalRuntimeRegistration(environment);
    const headers = {
      authorization: registration.authorization,
      "content-type": "application/json"
    };

    try {
      const malformed = await fetch(`${runtime.url}/v1/tools/memory_answer`, {
        method: "POST",
        headers,
        body: JSON.stringify({ input: {}, caller: { cwd: "relative" } })
      });
      expect(malformed.status).toBe(400);

      const unknown = await fetch(`${runtime.url}/v1/tools/not-a-tool`, {
        method: "POST",
        headers,
        body: JSON.stringify({ input: {}, caller: { cwd: "/work" } })
      });
      expect(unknown.status).toBe(404);

      const oversized = await fetch(`${runtime.url}/v1/tools/memory_answer`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          input: { query: "x".repeat(257 * 1024) },
          caller: { cwd: "/work" }
        })
      });
      expect(oversized.status).toBe(413);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
    }
  });

  it.runIf(process.platform !== "win32")(
    "refuses a registration credential exposed to other operating-system users",
    async () => {
      const koedHome = tempHome();
      const environment = { KOED_HOME: koedHome };
      const runtime = await startLocalAiRuntime({
        environment,
        serviceFactory: fixture(defaultExecutor()).serviceFactory
      });
      try {
        chmodSync(localRuntimeRegistrationPath(koedHome), 0o644);
        expect(() => readLocalRuntimeRegistration(environment)).toThrow(
          "registration is invalid"
        );
      } finally {
        await runtime.close();
      }
    }
  );

  it("bounds concurrent Memory Answers and removes cancelled queued work", async () => {
    const koedHome = tempHome();
    const environment = {
      KOED_HOME: koedHome,
      KOED_LOCAL_AI_RUNTIME_MAX_ACTIVE_ANSWERS: "1",
      KOED_LOCAL_AI_RUNTIME_MAX_QUEUED_ANSWERS: "1"
    };
    let releaseActive!: () => void;
    const active = new Promise<void>((resolveActive) => {
      releaseActive = resolveActive;
    });
    const execute = vi.fn(async () => {
      await active;
      return { ok: true };
    });
    const runtime = await startLocalAiRuntime({
      environment,
      serviceFactory: fixture({
        capabilities: defaultExecutor().capabilities,
        execute,
        executeDesktopAsk: defaultExecutor().executeDesktopAsk
      }).serviceFactory
    });
    const client = new LocalAiRuntimeClient(environment);
    const first = client.callTool(
      "memory_answer",
      { query: "first" },
      { cwd: "/work" }
    );
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    const queuedAbort = new AbortController();
    const queued = client.callTool(
      "memory_answer",
      { query: "queued" },
      { cwd: "/work" },
      queuedAbort.signal
    );
    await vi.waitFor(async () => {
      const registration = readLocalRuntimeRegistration(environment);
      const ready = await fetch(`${runtime.url}/ready`, {
        headers: { authorization: registration.authorization }
      });
      expect(await ready.json()).toMatchObject({
        memoryAnswers: { active: 1, queued: 1 }
      });
    });

    await expect(
      client.callTool("memory_answer", { query: "overflow" }, { cwd: "/work" })
    ).rejects.toThrow("queue is full");
    queuedAbort.abort();
    await expect(queued).rejects.toThrow("cancelled");
    await vi.waitFor(async () => {
      const registration = readLocalRuntimeRegistration(environment);
      const ready = await fetch(`${runtime.url}/ready`, {
        headers: { authorization: registration.authorization }
      });
      expect(await ready.json()).toMatchObject({
        memoryAnswers: { active: 1, queued: 0 }
      });
    });
    releaseActive();
    await expect(first).resolves.toEqual({ ok: true });
    expect(execute).toHaveBeenCalledTimes(1);
    await runtime.close();
  });

  it("serves multiple adapter clients from one durable runtime", async () => {
    const koedHome = tempHome();
    const environment = { KOED_HOME: koedHome };
    const execute = vi.fn(defaultExecutor().execute);
    const services = fixture({
      capabilities: defaultExecutor().capabilities,
      execute,
      executeDesktopAsk: defaultExecutor().executeDesktopAsk
    });
    const runtime = await startLocalAiRuntime({
      environment,
      serviceFactory: services.serviceFactory
    });
    const firstClient = new LocalAiRuntimeClient(environment);
    const secondClient = new LocalAiRuntimeClient(environment);

    try {
      await expect(
        Promise.all([
          firstClient.callTool(
            "memory_access_check",
            { include_notes: true },
            { cwd: "/work/first" }
          ),
          secondClient.callTool(
            "memory_search",
            { query: "shared runtime" },
            { cwd: "/work/second" }
          )
        ])
      ).resolves.toMatchObject([
        { name: "memory_access_check", caller: { cwd: "/work/first" } },
        { name: "memory_search", caller: { cwd: "/work/second" } }
      ]);
      expect(execute).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.close();
    }
    expect(services.close).toHaveBeenCalledTimes(1);
  });

  it("isolates registrations and credentials between KOED_HOME instances", async () => {
    const firstHome = tempHome();
    const secondHome = tempHome();
    const firstEnvironment = { KOED_HOME: firstHome };
    const secondEnvironment = { KOED_HOME: secondHome };
    const firstRuntime = await startLocalAiRuntime({
      environment: firstEnvironment,
      serviceFactory: fixture({
        capabilities: defaultExecutor().capabilities,
        execute: async () => ({ instance: "first" }),
        executeDesktopAsk: defaultExecutor().executeDesktopAsk
      }).serviceFactory
    });
    const secondRuntime = await startLocalAiRuntime({
      environment: secondEnvironment,
      serviceFactory: fixture({
        capabilities: defaultExecutor().capabilities,
        execute: async () => ({ instance: "second" }),
        executeDesktopAsk: defaultExecutor().executeDesktopAsk
      }).serviceFactory
    });

    try {
      const firstRegistration = readLocalRuntimeRegistration(firstEnvironment);
      const secondRegistration =
        readLocalRuntimeRegistration(secondEnvironment);
      expect(firstRegistration.url).not.toBe(secondRegistration.url);
      expect(firstRegistration.authorization).not.toBe(
        secondRegistration.authorization
      );
      await expect(
        new LocalAiRuntimeClient(firstEnvironment).callTool(
          "memory_access_check",
          {},
          { cwd: "/work" }
        )
      ).resolves.toEqual({ instance: "first" });
      const crossed = await fetch(`${secondRuntime.url}/ready`, {
        headers: { authorization: firstRegistration.authorization }
      });
      expect(crossed.status).toBe(401);
    } finally {
      await Promise.all([firstRuntime.close(), secondRuntime.close()]);
    }
  });

  it("cleans up services when the runtime cannot bind", async () => {
    const koedHome = tempHome();
    const occupied = createServer();
    await new Promise<void>((resolveListen) =>
      occupied.listen(0, "127.0.0.1", resolveListen)
    );
    const address = occupied.address();
    if (!address || typeof address === "string")
      throw new Error("missing port");
    const services = fixture(defaultExecutor());

    await expect(
      startLocalAiRuntime({
        environment: { KOED_HOME: koedHome },
        port: address.port,
        serviceFactory: services.serviceFactory
      })
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(services.close).toHaveBeenCalledTimes(1);
    await new Promise<void>((resolveClose) =>
      occupied.close(() => resolveClose())
    );
  });
});
