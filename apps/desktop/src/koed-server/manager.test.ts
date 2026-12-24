import * as server from "@koed-labs/server";
import {
  grantAiClientConnection,
  readAiClientConnections
} from "@koed-labs/shared/ai-client-connections";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  PDS_PEER_ENDPOINT_RUNTIME_FILE,
  RemoteRequestTimeoutError,
  PERSONAL_DESKTOP_CONTRACT_VERSION,
  personalFolderScopeId,
  type RepositoryIdentity,
  type PersonalProjectCommand,
  createPdsApplicationSecretStore,
  storeDesktopLocalCredential
} from "@koed-labs/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { v1OwnerScope } from "../v1-state.js";

// These manager unit tests use synthetic paths. Real receipt persistence is
// covered by operation-receipt and setup-acceleration's disposable homes.
vi.mock("./operation-receipt.js", () => ({
  createOperationReceipt: () => ({ previous: null, save: vi.fn() })
}));

// Never observe the developer's real KOED_HOME; tests steer lifecycle here.
const lifecycleControl = vi.hoisted(() => ({
  current: {
    state: "running",
    epoch: "1:test",
    message: "Koed is running.",
    pid: 1
  } as Record<string, unknown>
}));
vi.mock("@koed-labs/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@koed-labs/server")>()),
  observeRuntimeLifecycle: () => lifecycleControl.current
}));
const runningLifecycle = {
  state: "running",
  epoch: "1:test",
  message: "Koed is running.",
  pid: 1
};
const stoppedManagedLifecycle = {
  state: "stopped",
  epoch: "stopped",
  message: "Koed is not running.",
  owned: false
};
const liveManagedLifecycle = (owned: boolean) => ({
  ...runningLifecycle,
  owner: {
    kind: owned ? "desktop" : "standalone",
    installationId: "a".repeat(32)
  },
  owned
});
beforeEach(() => {
  lifecycleControl.current = { ...runningLifecycle };
});
import * as capabilityRefresh from "./local-ai-client-refresh.js";
import {
  discoverProjectMetadata,
  resolveKoedServerPaths
} from "@koed-labs/server";
afterEach(() => vi.restoreAllMocks());
import {
  configureDetectedSetupAiClients,
  createKoedEnvironment,
  createKoedServerManager,
  detectedSetupAiClients,
  desktopCodexSetupCommand,
  personalMemoryChangeFromSseFrame,
  shouldRefreshLocalAiClientsAfterResume,
  setupStartupReady,
  setupServicesHealthy,
  setupExternalModelServicesHealthy,
  setupIntegrationHealthy
} from "./manager.js";

type FakeChildProcess = EventEmitter & {
  killed: boolean;
  kill: (signal?: string) => boolean;
};

const childProcess = (): FakeChildProcess => {
  const child = new EventEmitter() as FakeChildProcess;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
};

const healthyLocalServiceStatus = () => ({
  ok: true,
  state: "healthy",
  koedHome: "/home/test/.koed",
  generatedAt: "2026-08-24T00:00:00.000Z",
  runtimeMode: "local-personal",
  dependencyMode: "bundled-local",
  api: { state: "healthy", url: "http://127.0.0.1:4170" },
  database: { state: "healthy" },
  redis: { state: "healthy" },
  workerQueues: { state: "healthy" },
  embeddingService: { state: "healthy" },
  privacyService: { state: "healthy" },
  localAiRuntime: { state: "healthy" },
  apiToken: { state: "healthy", configured: true },
  mcpServer: { state: "healthy" },
  captureHook: { state: "healthy" },
  codex: { state: "healthy", configured: true },
  lcmSummaryService: { state: "healthy" },
  upstreamBackends: {
    state: "healthy",
    registered: 0,
    validated: 0,
    stale: 0,
    failed: 0,
    notChecked: 0
  },
  lastVerification: { state: "healthy", checkedAt: null }
});

const waitFor = async (predicate: () => boolean): Promise<void> => {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Condition was not met within 1000ms");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const createLifecycleRaceSpawn = (requests: Record<string, unknown>[]) => {
  let managementStartupActive = false;
  let nextPid = 12340;
  return vi.fn(() => {
    const child = Object.assign(childProcess(), {
      connected: true,
      pid: nextPid++,
      stderr: new EventEmitter(),
      send(message: Record<string, unknown>) {
        requests.push(message);
        if (message.type === "koed.desktop.supervisor.init") {
          const ready = () =>
            child.emit("message", {
              type: "koed.desktop.supervisor.ready",
              nonce: message.nonce,
              childPid: child.pid,
              bundleDigest: "a".repeat(64),
              mode: message.mode
            });
          if (message.mode === "privacy-management") {
            if (managementStartupActive) {
              queueMicrotask(() => {
                child.stderr.emit(
                  "data",
                  "Error: runtime lifecycle is locked; stale locks require stopped-runtime operator recovery"
                );
                child.stderr.emit("close");
                child.emit("exit", 1, null);
              });
            } else {
              managementStartupActive = true;
              setTimeout(() => {
                managementStartupActive = false;
                ready();
              }, 20);
            }
          } else {
            queueMicrotask(ready);
          }
        } else if (message.type === "koed.desktop.status.request") {
          queueMicrotask(() =>
            child.emit("message", {
              ...message,
              type: "koed.desktop.status.response",
              result: { state: "stopped", epoch: "stopped", owned: false }
            })
          );
        } else if (message.type === "koed.desktop.privacy.request") {
          queueMicrotask(() =>
            child.emit("message", {
              type: "koed.desktop.privacy.response",
              requestId: message.requestId,
              action: message.action,
              nonce: message.nonce,
              result: {
                required: ["privacy"],
                components: { privacy: "missing" },
                activeGeneration: null,
                requiredManifestPinsAvailable: true
              }
            })
          );
        }
      }
    });
    return child;
  });
};

describe("Koed server desktop manager", () => {
  it.each([false, true])(
    "limits Grok Build changes to the selected installations (packaged=%s)",
    async (packaged) => {
      const requests: Record<string, unknown>[] = [];
      const result = { ok: false, client: "grok-build", installations: [] };
      const execFile = vi.fn((_command, _args, _options, callback) =>
        callback(null, JSON.stringify(result), "")
      );
      const handlers = createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: {},
        createCliInvocation: (args) => ({
          command: "/node",
          args,
          env: {}
        }),
        ...(packaged
          ? {
              packagedResourcesPath: "/app/Contents/Resources",
              createSupervisorInvocation: () => ({
                command: "/electron",
                args: ["private-entry.js"],
                env: {}
              })
            }
          : {}),
        existsSync: () => true,
        execFile,
        spawn: createLifecycleRaceSpawn(requests) as never,
        openExternal: async () => undefined
      }).handlers;
      expect(() => handlers.setup_grok_build({ installation: "cli" })).toThrow(
        /confirm/
      );
      expect(() =>
        handlers.remove_grok_build({
          operatorConsented: true,
          installation: "unknown"
        })
      ).toThrow(/confirm/);
      expect(execFile).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
      expect(await handlers.check_grok_build()).toEqual(result);
      for (const installation of ["cli", "desktop", "both"]) {
        const flags =
          installation === "both"
            ? ["--cli", "--desktop"]
            : ["--" + installation];
        for (const choice of ["enable", "disable"] as const) {
          const action = handlers[`${choice}_grok_build_history`];
          expect(() => action({ installation })).toThrow(/confirm/);
          await action({ installation, operatorConsented: true });
          expect(execFile.mock.calls.at(-1)?.[1]).toEqual([
            "setup",
            "grok-build",
            ...flags,
            choice === "enable" ? "--import-history" : "--without-history",
            "--json"
          ]);
        }
        for (const operation of ["setup", "repair", "remove"] as const) {
          const supplied = await handlers[`${operation}_grok_build`]({
            installation,
            operatorConsented: true,
            profile: "/ignored",
            deferHistory: operation !== "remove"
          });
          if (packaged && operation !== "remove") {
            expect(requests.at(-1)).toMatchObject({
              type: "koed.desktop.status.request",
              deferHistory: true,
              action: `${operation}-grok-build-${installation}`
            });
            expect(requests.at(-1)).not.toHaveProperty("profile");
            continue;
          }
          expect(supplied).toEqual(result);
          if (operation !== "remove")
            expect(execFile.mock.calls.at(-1)?.[2]).toMatchObject({
              env: { KOED_ONBOARDING_DEFER_HISTORY: "1" }
            });
          expect(execFile.mock.calls.at(-1)?.[1]).toEqual([
            operation,
            "grok-build",
            ...flags,
            "--json"
          ]);
        }
      }
    }
  );

  it("routes Recall activity through bounded Personal API Token operations", async () => {
    const base = resolve(
      import.meta.dirname,
      "../../../../scratch/recall-manager-check"
    );
    mkdirSync(base, { recursive: true });
    const koedHome = mkdtempSync(resolve(base, "home-"));
    mkdirSync(resolve(koedHome, "config"));
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "recall_personal_fixture" })
    );
    const id = "00000000-0000-4000-8000-000000000001",
      at = "2026-11-01T00:00:00Z";
    const usage = {
      coverage: "unavailable",
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningOutputTokens: null,
      totalTokens: null,
      recordedAttempts: 0,
      includesEstimates: false
    };
    const question = {
      id,
      recordedAt: at,
      updatedAt: at,
      query: "Synthetic question",
      metadata: null,
      usage,
      searchDomain: "global",
      status: "answered",
      projectId: null,
      projectName: null,
      sessionId: null
    };
    const data = {
      live: { ownerUserId: id, tasks: [] },
      list: { questions: [question], nextCursor: null, asOf: at },
      overview: {
        asOf: at,
        timezone: "UTC",
        bucket: "day",
        tokens: usage,
        linkedQuestions: 0,
        recordedQuestions: 1,
        recordedErrors: 0,
        memoryResults: {
          found: 0,
          not_found: 0,
          insufficient: 0,
          pending_summary: 0,
          unknown: 1,
          foundPercentage: null
        },
        knownDurations: 0,
        medianDurationMs: null,
        questions: []
      },
      detail: {
        question,
        answer: null,
        memoryStatus: null,
        worker: null,
        model: null,
        searchCount: null,
        expandCount: null,
        candidateCount: null,
        failure: null,
        evidence: [],
        citations: [],
        contentTruncated: false,
        usage: {
          ...usage,
          provenance: "unavailable",
          truncated: false,
          ambiguous: false,
          attempts: []
        }
      }
    };
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (new URL(String(url)).pathname === "/v1/desktop/recommendations") {
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer " + "x".repeat(43)
        );
        return Response.json({
          ownerUserId: id,
          projectId: id,
          state: "receipt",
          accepted: true,
          tokens: 6040
        });
      }
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer recall_personal_fixture"
      );
      const path = new URL(String(url)).pathname;
      if (path === "/v1/managed-conversations/access")
        return Response.json({ user: { id } });
      if (path === "/v1/personal/recommendations")
        return Response.json({
          ownerUserId: id,
          projectId: id,
          state: "available"
        });
      if (path === "/v1/memory/recall-activity/live")
        return Response.json(data.live);
      return new Response(
        JSON.stringify(
          path.endsWith("overview")
            ? data.overview
            : path.endsWith(id)
              ? data.detail
              : data.list
        )
      );
    });
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome, KOED_RECOMMENDATIONS_PREVIEW: "1" },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) =>
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://localhost:4170" }
          }),
          ""
        ),
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch: fetcher
    });
    const range = {
      from: at,
      to: "2026-12-01T00:00:00Z",
      projectId: "project&a=unexpected"
    };
    try {
      const cursor = { recordedAt: at, id };
      expect(
        await manager.personalMemory({
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.recall.list",
          input: {
            ...range,
            cursor,
            hydrate: false,
            contentIds: [id],
            limit: 50
          }
        })
      ).toMatchObject({ ok: true, data: data.list });
      const listUrl = new URL(String(fetcher.mock.calls.at(-1)![0]));
      expect(listUrl.pathname).toBe("/v1/memory/recall-activity/questions");
      expect(listUrl.searchParams.get("projectId")).toBe(range.projectId);
      expect(
        JSON.parse(
          Buffer.from(
            listUrl.searchParams.get("cursor")!,
            "base64url"
          ).toString()
        )
      ).toEqual(cursor);
      expect(
        await manager.personalMemory({
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.recall.detail",
          input: { questionId: id }
        })
      ).toMatchObject({ ok: true, data: data.detail });
      expect(
        await manager.personalMemory({
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.recall.overview",
          input: { ...range, timezone: "UTC" }
        })
      ).toMatchObject({ ok: true, data: data.overview });
      const suggestions = (owner: string, projectId = id) =>
        manager.personalMemory({
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.recommendations",
          input: {
            expectedScopeKey: v1OwnerScope("http://localhost:4170", owner),
            request: { projectId, action: "status" }
          }
        });
      expect(await suggestions(id)).toMatchObject({
        ok: true,
        data: { state: "available" }
      });
      expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toEqual({
        action: "status",
        projectId: id
      });
      const calls = fetcher.mock.calls.length;
      expect(await suggestions("another-owner")).toMatchObject({ ok: false });
      expect(fetcher.mock.calls).toHaveLength(calls + 1);
      expect(
        await suggestions(id, "00000000-0000-4000-8000-000000000088")
      ).toMatchObject({ ok: false });
      mkdirSync(resolve(koedHome, "run"), { recursive: true });
      writeFileSync(
        resolve(koedHome, "run/local-ai-runtime.json"),
        JSON.stringify({
          protocolVersion: 1,
          url: "http://127.0.0.1:9021",
          authorization: "Bearer " + "x".repeat(43)
        }),
        { mode: 0o600 }
      );
      const approval = {
        action: "review" as const,
        projectId: id,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        fence: "a".repeat(43)
      };
      const confirm = (owner: string) =>
        manager.personalMemory({
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.recommendations",
          input: {
            expectedScopeKey: v1OwnerScope("http://localhost:4170", owner),
            request: approval
          }
        });
      expect(await confirm("other")).toMatchObject({ ok: false });
      expect(await confirm(id)).toMatchObject({
        ok: true,
        data: { accepted: true, tokens: 6040 }
      });
      const reviews = fetcher.mock.calls.filter(([url]) =>
        String(url).endsWith("/v1/desktop/recommendations")
      );
      expect(reviews).toHaveLength(1);
      expect(JSON.parse(String(reviews[0]![1]?.body))).toEqual({
        input: approval,
        apiOrigin: "http://localhost:4170"
      });
      const live = (owner: string) =>
        manager.personalMemory({
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.recall.live",
          input: {
            expectedScopeKey: v1OwnerScope("http://localhost:4170", owner)
          }
        });
      expect(await live(id)).toMatchObject({ ok: true, data: data.live });
      expect(await live("another-owner")).toMatchObject({ ok: false });
      expect(await manager.readLiveRecall()).toEqual({
        scope: v1OwnerScope("http://localhost:4170", id),
        data: data.live
      });
      fetcher.mockResolvedValueOnce(
        new Response("{}", {
          status: 429,
          headers: { "retry-after": "17" }
        })
      );
      expect(await live(id)).toMatchObject({
        ok: false,
        error: { retryable: true, retryAfterMs: 17_000 }
      });
      // A stalled live read aborts before the renderer deadline. Only the
      // next poll should issue another request.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const started = new Promise<AbortSignal>((resolve) => {
          fetcher.mockClear().mockImplementationOnce((_url, init) => {
            resolve(init!.signal!);
            return new Promise<Response>((_, reject) =>
              init!.signal!.addEventListener("abort", () =>
                reject(new Error("aborted"))
              )
            );
          });
        });
        const stalled = live(id);
        const signal = await started;
        await vi.advanceTimersByTimeAsync(8_000);
        expect(signal.aborted).toBe(true);
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(await stalled).toMatchObject({ ok: false });
        expect(await live(id)).toMatchObject({ ok: true, data: data.live });
      } finally {
        vi.useRealTimers();
      }
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("persists validated folder filters per Project without using the API", async () => {
    const base = resolve(
      import.meta.dirname,
      "../../../../scratch/restore-project-filter"
    );
    mkdirSync(base, { recursive: true });
    const koedHome = mkdtempSync(resolve(base, "ipc-"));
    const personalMemoryFetch = vi.fn<typeof fetch>();
    const create = () =>
      createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: { KOED_HOME: koedHome },
        createCliInvocation: (args) => ({
          command: "/node",
          args: ["/repo/cli.js", ...args],
          env: { KOED_HOME: koedHome }
        }),
        existsSync: () => true,
        execFile: (_command, _args, _options, callback) =>
          callback(null, JSON.stringify({ ok: true }), ""),
        spawn: () => childProcess() as never,
        openExternal: async () => undefined,
        personalMemoryFetch
      });
    try {
      const manager = create();
      await manager.handlers.project_folder_filter_set({
        projectId: "alpha",
        hiddenFolderIds: ["one"]
      });
      await expect(
        create().handlers.project_folder_filter_get({ projectId: "alpha" })
      ).resolves.toEqual({ projectId: "alpha", hiddenFolderIds: ["one"] });
      await expect(
        manager.handlers.project_folder_filter_get({ projectId: "beta" })
      ).resolves.toEqual({ projectId: "beta", hiddenFolderIds: [] });
      await expect(
        manager.handlers.project_folder_filter_set({
          projectId: "alpha",
          hiddenFolderIds: [],
          path: "/outside-profile"
        })
      ).rejects.toThrow();
      expect(personalMemoryFetch).not.toHaveBeenCalled();
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("uses Personal API authentication for shared-anchor lookup and Desktop authentication for device governance", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "koed-sharing-auth-"));
    const koedHome = resolve(root, "profile");
    const cwd = resolve(root, "checkout");
    try {
      mkdirSync(cwd, { recursive: true });
      execFileSync("git", ["init", "--quiet", cwd]);
      execFileSync("git", [
        "-C",
        cwd,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Fixture"
      ]);
      execFileSync("git", [
        "-C",
        cwd,
        "remote",
        "add",
        "origin",
        "https://example.test/team/project.git"
      ]);
      const paths = resolveKoedServerPaths({ KOED_HOME: koedHome });
      const { project } = await discoverProjectMetadata(paths, { cwd });
      if (!project?.repository?.checkoutId)
        throw new Error("Fixture checkout is unavailable");
      mkdirSync(resolve(koedHome, "config"), { recursive: true });
      writeFileSync(
        resolve(koedHome, "config/local-app-credential.json"),
        JSON.stringify({ apiToken: "personal_api_fixture" })
      );
      const desktop = storeDesktopLocalCredential(koedHome, {
        ownerUserId: "00000000-0000-4000-8000-000000000001",
        operationFamilies: [
          "personal_collaboration_read",
          "personal_collaboration_write"
        ]
      });
      const requests: Array<{ path: string; authorization: string | null }> =
        [];
      const manager = createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: { KOED_HOME: koedHome },
        createCliInvocation: (args) => ({
          command: "/node",
          args: ["/repo/cli.js", ...args],
          env: { KOED_HOME: koedHome }
        }),
        existsSync: () => true,
        execFile: (_command, _args, _options, callback) =>
          callback(
            null,
            JSON.stringify({
              ok: true,
              api: { state: "healthy", url: "http://127.0.0.1:4170" }
            }),
            ""
          ),
        spawn: () => childProcess() as never,
        openExternal: async () => undefined,
        personalMemoryFetch: (async (url, init) => {
          const path = new URL(String(url)).pathname;
          const authorization = new Headers(init?.headers).get("authorization");
          requests.push({ path, authorization });
          const lookup = path === "/v1/memory/repository-selection";
          const expected = lookup
            ? "Bearer personal_api_fixture"
            : desktop.authorization;
          return new Response(
            JSON.stringify(
              authorization !== expected
                ? { error: "Unauthorized" }
                : lookup
                  ? { association: null }
                  : { groups: [], pairing_invitation_group_ids: [] }
            ),
            { status: authorization === expected ? 200 : 401 }
          );
        }) as typeof fetch
      });
      await expect(
        manager.handlers.project_association!({
          operation: "inspect",
          localProjectId: project.localProjectId
        })
      ).resolves.toMatchObject({
        checkoutId: project.repository.checkoutId,
        groupId: null,
        accepted: null,
        associations: []
      });
      expect(
        requests.filter(
          (entry) => entry.path === "/v1/memory/repository-selection"
        )
      ).toEqual([
        {
          path: "/v1/memory/repository-selection",
          authorization: "Bearer personal_api_fixture"
        },
        {
          path: "/v1/memory/repository-selection",
          authorization: "Bearer personal_api_fixture"
        }
      ]);
      expect(
        requests.find(
          (entry) => entry.path === "/v1/personal-device-sync/groups"
        )?.authorization
      ).toBe(desktop.authorization);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("creates backend Projects and adds membership without source moves or local named writes", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-named-desktop-"));
    try {
      mkdirSync(resolve(koedHome, "config"));
      writeFileSync(
        resolve(koedHome, "config/local-app-credential.json"),
        JSON.stringify({ apiToken: "main_only_token" })
      );
      const project = {
        projectId: "00000000-0000-4000-8000-000000000061",
        name: "Planning",
        version: 1,
        headRevisionId: "00000000-0000-4000-8000-000000000062",
        deletedAt: null,
        createdAt: "2026-10-19T12:00:00.000Z",
        updatedAt: "2026-10-19T12:00:00.000Z"
      };
      const membership = {
        inclusionId: "00000000-0000-4000-8000-000000000063",
        projectId: project.projectId,
        logicalSessionId: "00000000-0000-4000-8000-000000000064",
        sourceReference: null,
        version: 1,
        headRevisionId: "00000000-0000-4000-8000-000000000065",
        removedAt: null
      };
      const repository: RepositoryIdentity = {
        kind: "portable_repository",
        key: "gr_rule_fixture",
        root: "/work/source",
        branch: "main",
        reason: "origin",
        checkoutId: "checkout",
        originatingDeviceId: "device",
        selectedRemote: "origin",
        anchorDisplay: "example.test/source"
      };
      const rule = {
        inclusionId: "00000000-0000-4000-8000-000000000068",
        projectId: project.projectId,
        target: { kind: "repository", repository },
        version: 1,
        headRevisionId: "00000000-0000-4000-8000-000000000069",
        removedAt: null
      };
      const folderContext = {
        reference: {
          ownerUserId: "00000000-0000-4000-8000-000000000085",
          folderId: "folder_fixture",
          originatingDeploymentId: "deployment",
          originatingDeviceId: "device",
          originatingProfileId: "profile",
          directoryIncarnationId: "incarnation"
        },
        normalizedPath: "/work/source/sub",
        capturedPath: "/work/source/sub/."
      };
      const folderRule = {
        ...rule,
        inclusionId: "00000000-0000-4000-8000-000000000071",
        target: { kind: "folder", folder: folderContext.reference },
        folderContext
      };
      const sourceContext = {
        sessionId: "00000000-0000-4000-8000-000000000066",
        logicalSessionId: membership.logicalSessionId,
        git: {
          revision: 1,
          original: { state: "unresolved", reason: "historical_unresolved" },
          correction: { state: "original" }
        },
        folder: {
          revision: 1,
          original: { state: "unresolved", reason: "historical_unresolved" },
          correction: { state: "original" }
        }
      };
      const sourceReview = {
        reviewId: membership.inclusionId,
        axis: "git",
        expectedVersion: 1,
        before: sourceContext,
        after: sourceContext,
        projects: []
      };
      const personalMemoryFetch = vi.fn<typeof fetch>(async (url, init) => {
        const path = new URL(String(url)).pathname;
        const body = init?.body
          ? (JSON.parse(String(init.body)) as { folder?: unknown })
          : {};
        const selectedRule = body.folder ? folderRule : rule;
        if (path.includes("/source-context"))
          return new Response(
            JSON.stringify({
              context: sourceContext,
              ...(path.endsWith("/source-context")
                ? {}
                : { preview: sourceReview })
            })
          );
        if (path === "/v1/personal/projects" && init?.method === "POST")
          return new Response(JSON.stringify({ project }));
        if (path === "/v1/personal/projects" && init?.method === "GET")
          return new Response(JSON.stringify({ projects: [project] }));
        if (path.endsWith("/rules/preview"))
          return new Response(
            JSON.stringify({
              project,
              preview: {
                target: selectedRule.target,
                ...(body.folder ? { folderContext } : {}),
                conversations: []
              }
            })
          );
        if (path.endsWith("/rules"))
          return new Response(
            JSON.stringify({
              project: { ...project, version: 2 },
              rule: selectedRule
            })
          );
        if (path.endsWith(`/rules/${rule.inclusionId}`))
          return new Response(
            JSON.stringify({
              project: { ...project, version: 3 },
              rule: { ...rule, version: 2, removedAt: project.updatedAt }
            })
          );
        if (path.endsWith(`/rules/${folderRule.inclusionId}`))
          return new Response(
            JSON.stringify({
              project: { ...project, version: 3 },
              rule: { ...folderRule, version: 2, removedAt: project.updatedAt }
            })
          );
        if (path === "/v1/personal/sources/inventory")
          return new Response(
            JSON.stringify({ gitSources: [], unresolved: [], nextCursor: null })
          );
        if (path === "/v1/personal/folders/inventory")
          return new Response(JSON.stringify({ projects: [] }));
        if (path.endsWith("/inventory"))
          return new Response(
            JSON.stringify({
              projects: [
                {
                  id: project.projectId,
                  name: project.name,
                  namedProject: project,
                  inclusionRules: [rule],
                  directInclusions: [membership],
                  path: null,
                  eventCount: 0,
                  threads: []
                }
              ]
            })
          );
        if (
          path.endsWith("/memberships/explain") ||
          path.endsWith("/exclusions") ||
          path.endsWith("/restore")
        )
          return new Response(
            JSON.stringify({
              project,
              explanation: {
                sessionId: "00000000-0000-4000-8000-000000000066",
                logicalSessionId: membership.logicalSessionId,
                reasons: [],
                exclusion: null,
                included: false
              }
            })
          );
        if (path.endsWith("/memberships"))
          return new Response(
            JSON.stringify({ project: { ...project, version: 2 }, membership })
          );
        if (path === "/v1/memory/graph/threads")
          return new Response(JSON.stringify({ projects: [] }));
        throw new Error(`Unexpected write ${path}`);
      });
      const manager = createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: { KOED_HOME: koedHome },
        createCliInvocation: (args) => ({
          command: "/node",
          args: ["/repo/cli.js", ...args],
          env: { KOED_HOME: koedHome }
        }),
        existsSync: () => true,
        execFile: (_command, _args, _options, callback) =>
          callback(
            null,
            JSON.stringify({
              ok: true,
              api: { state: "healthy", url: "http://localhost:4170" }
            }),
            ""
          ),
        spawn: () => childProcess() as never,
        openExternal: async () => undefined,
        personalMemoryFetch
      });
      expect(
        await manager.personalMemory({
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.create",
          input: { name: "  Planning  " }
        })
      ).toMatchObject({
        ok: true,
        data: { projectId: project.projectId, project }
      });
      const requestId = "5a439f0d-8f85-4cb8-ae6c-b27fcf54476b";
      expect(
        await manager.personalMemory({
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.create",
          input: { name: "Planning", requestId }
        })
      ).toMatchObject({
        ok: true,
        data: { projectId: project.projectId, project }
      });
      expect(
        personalMemoryFetch.mock.calls.some(
          ([url, init]) =>
            new URL(String(url)).pathname === "/v1/personal/projects" &&
            init?.method === "POST" &&
            JSON.parse(String(init.body)).requestId === requestId
        )
      ).toBe(true);
      const beforeInitial = personalMemoryFetch.mock.calls.length;
      expect(
        await manager.personalMemory({
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.named.list",
          input: {}
        })
      ).toMatchObject({
        ok: true,
        data: { projects: [{ id: project.projectId }] }
      });
      expect(
        personalMemoryFetch.mock.calls
          .slice(beforeInitial)
          .map(([url]) => new URL(String(url)).pathname)
      ).toEqual(["/v1/personal/projects/inventory"]);
      const beforeCatalog = personalMemoryFetch.mock.calls.length;
      expect(
        await manager.personalMemory({
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.named.list",
          input: { catalogOnly: true }
        })
      ).toMatchObject({
        ok: true,
        data: {
          projects: [
            { id: project.projectId, namedProject: project, threads: [] }
          ]
        }
      });
      expect(
        personalMemoryFetch.mock.calls
          .slice(beforeCatalog)
          .map(([url]) => new URL(String(url)).pathname)
      ).toEqual(["/v1/personal/projects"]);
      expect(
        await manager.personalMemory({
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.list",
          input: {}
        })
      ).toMatchObject({
        ok: true,
        data: {
          projects: [
            {
              id: project.projectId,
              namedProject: project,
              directInclusions: [membership],
              name: "Planning",
              path: null,
              threads: []
            }
          ]
        }
      });
      const sessionId = "00000000-0000-4000-8000-000000000066";
      expect(
        await manager.personalMemory({
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.manage",
          input: {
            action: "add_session",
            projectId: project.projectId,
            sessionId,
            expectedVersion: 1
          }
        })
      ).toMatchObject({
        ok: true,
        data: { project: { version: 2 }, membership }
      });
      expect(
        personalMemoryFetch.mock.calls.some(
          ([url, init]) =>
            String(url).endsWith(`/${project.projectId}/memberships`) &&
            init?.body === JSON.stringify({ expectedVersion: 1, sessionId })
        )
      ).toBe(true);
      for (const command of [
        {
          input: { action: "get" as const, sessionId },
          suffix: "",
          method: "GET",
          body: undefined
        },
        {
          input: {
            action: "preview" as const,
            sessionId,
            correction: {
              axis: "folder" as const,
              action: "set" as const,
              expectedVersion: 1,
              folder: folderContext.reference
            }
          },
          suffix: "/reviews",
          method: "POST",
          body: {
            axis: "folder",
            action: "set",
            expectedVersion: 1,
            folder: folderContext.reference
          }
        },
        {
          input: {
            action: "apply" as const,
            sessionId,
            reviewId: sourceReview.reviewId,
            expectedVersion: 1
          },
          suffix: `/reviews/${sourceReview.reviewId}/apply`,
          method: "POST",
          body: { expectedVersion: 1 }
        }
      ]) {
        const before = personalMemoryFetch.mock.calls.length;
        expect(
          await manager.personalMemory({
            contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
            operation: "personal.sources.manage",
            input: command.input
          })
        ).toMatchObject({ ok: true });
        const [url, init] = personalMemoryFetch.mock.calls[before]!;
        expect(new URL(String(url)).pathname).toBe(
          `/v1/personal/sessions/${sessionId}/source-context${command.suffix}`
        );
        expect(init?.method ?? "GET").toBe(command.method);
        expect(init?.body ? JSON.parse(String(init.body)) : undefined).toEqual(
          command.body
        );
      }
      const commands: Array<{
        input: PersonalProjectCommand;
        suffix: string;
        method: "POST" | "DELETE";
      }> = [
        {
          input: {
            action: "explain_session",
            projectId: project.projectId,
            expectedVersion: 1,
            sessionId
          },
          suffix: "/memberships/explain",
          method: "POST"
        },
        {
          input: {
            action: "exclude_session",
            projectId: project.projectId,
            expectedVersion: 1,
            sessionId
          },
          suffix: "/exclusions",
          method: "POST"
        },
        {
          input: {
            action: "add_back",
            projectId: project.projectId,
            expectedVersion: 1,
            sessionId,
            exclusionId: membership.inclusionId,
            expectedExclusionRevisionId: membership.headRevisionId
          },
          suffix: `/exclusions/${membership.inclusionId}/restore`,
          method: "POST"
        },
        {
          input: {
            action: "preview_repository",
            projectId: project.projectId,
            expectedVersion: 1,
            repository
          },
          suffix: "/rules/preview",
          method: "POST"
        },
        {
          input: {
            action: "add_repository",
            projectId: project.projectId,
            expectedVersion: 1,
            repository
          },
          suffix: "/rules",
          method: "POST"
        },
        {
          input: {
            action: "remove_rule",
            projectId: project.projectId,
            expectedVersion: 2,
            inclusionId: rule.inclusionId
          },
          suffix: `/rules/${rule.inclusionId}`,
          method: "DELETE"
        },
        {
          input: {
            action: "preview_folder",
            projectId: project.projectId,
            expectedVersion: 1,
            folder: folderContext.reference
          },
          suffix: "/rules/preview",
          method: "POST"
        },
        {
          input: {
            action: "add_folder",
            projectId: project.projectId,
            expectedVersion: 1,
            folder: folderContext.reference
          },
          suffix: "/rules",
          method: "POST"
        },
        {
          input: {
            action: "remove_rule",
            projectId: project.projectId,
            expectedVersion: 2,
            inclusionId: folderRule.inclusionId
          },
          suffix: `/rules/${folderRule.inclusionId}`,
          method: "DELETE"
        }
      ];
      for (const { input, suffix, method } of commands) {
        const before = personalMemoryFetch.mock.calls.length;
        expect(
          await manager.personalMemory({
            contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
            operation: "personal.projects.manage",
            input
          })
        ).toMatchObject({ ok: true });
        const [url, init] = personalMemoryFetch.mock.calls[before]!;
        expect(new URL(String(url)).pathname).toBe(
          `/v1/personal/projects/${project.projectId}${suffix}`
        );
        expect(init?.method).toBe(method);
        expect(JSON.parse(String(init?.body))).toEqual({
          expectedVersion: input.expectedVersion,
          ...("sessionId" in input ? { sessionId: input.sessionId } : {}),
          ...(input.action === "add_back"
            ? { expectedExclusionRevisionId: input.expectedExclusionRevisionId }
            : {}),
          ...("repository" in input
            ? { repository: input.repository }
            : "folder" in input
              ? { folder: input.folder }
              : {})
        });
      }
      expect(
        personalMemoryFetch.mock.calls.some(
          ([url, init]) =>
            new URL(String(url)).pathname ===
              `/v1/personal/projects/${project.projectId}` &&
            init?.method === "DELETE"
        )
      ).toBe(false);
      expect(
        personalMemoryFetch.mock.calls.some(
          ([url]) =>
            String(url).includes("/projects/move") ||
            String(url).includes(`/sessions/${sessionId}/project`)
        )
      ).toBe(false);
      const local = resolve(koedHome, "config/projects.json");
      if (existsSync(local))
        expect(readFileSync(local, "utf8")).not.toContain("Planning");
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it.each(["named", "folder"])(
    "loads %s timelines through the source and Conversation boundary",
    async (kind) => {
      const koedHome = mkdtempSync(resolve(tmpdir(), "koed-named-timeline-"));
      try {
        mkdirSync(resolve(koedHome, "config"));
        writeFileSync(
          resolve(koedHome, "config/local-app-credential.json"),
          JSON.stringify({ apiToken: "personal_token" })
        );
        const folderSelection = {
          ownerUserId: "00000000-0000-4000-8000-000000000085",
          folderId: "folder_fixture",
          originatingDeploymentId: "deployment_fixture",
          originatingDeviceId: "device_fixture",
          originatingProfileId: "profile_fixture",
          directoryIncarnationId: "incarnation_fixture"
        };
        const projectId =
            kind === "named"
              ? "00000000-0000-4000-8000-000000000081"
              : personalFolderScopeId(folderSelection),
          sessionId = "00000000-0000-4000-8000-000000000082",
          eventId = "00000000-0000-4000-8000-000000000083";
        const event = {
          id: eventId,
          sessionId,
          projectId: "original-git",
          threadId: "provider-thread",
          actor: "user",
          eventType: "message",
          timestamp: "2026-10-19T12:00:00.000Z",
          sourceEventTime: null,
          sourceSequence: 1,
          content: "Scoped decision",
          contentPreview: "Scoped decision",
          invalidatedAt: null,
          metadata: {}
        };
        let wrongSession = false;
        const personalMemoryFetch = vi.fn<typeof fetch>(
          async (url) =>
            new Response(
              JSON.stringify(
                new URL(String(url)).pathname.endsWith(eventId)
                  ? {
                      event: {
                        ...event,
                        sessionId: wrongSession
                          ? "00000000-0000-4000-8000-000000000084"
                          : sessionId
                      }
                    }
                  : { events: [event] }
              )
            )
        );
        const manager = createKoedServerManager({
          repoRoot: "/repo",
          cliPath: "/repo/cli.js",
          environment: { KOED_HOME: koedHome },
          createCliInvocation: (args) => ({
            command: "/node",
            args: ["/repo/cli.js", ...args],
            env: { KOED_HOME: koedHome }
          }),
          existsSync: () => true,
          execFile: (_command, _args, _options, callback) =>
            callback(
              null,
              JSON.stringify({
                ok: true,
                api: { state: "healthy", url: "http://localhost:4170" }
              }),
              ""
            ),
          spawn: () => childProcess() as never,
          openExternal: async () => undefined,
          personalMemoryFetch
        });
        const input = {
          projectId,
          ...(kind === "named"
            ? { namedProjectId: projectId }
            : { folderSelection }),
          sessionId,
          threadId: "provider-thread",
          limit: 50 as const
        };
        expect(
          await manager.personalMemory({
            contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
            operation: "personal.events.load_page",
            input
          })
        ).toMatchObject({
          ok: true,
          data: { events: [{ id: eventId, content: "Scoped decision" }] }
        });
        const pageUrl = new URL(String(personalMemoryFetch.mock.calls[0]![0]));
        expect(pageUrl.pathname).toBe(
          kind === "named"
            ? `/v1/personal/projects/${projectId}/events`
            : "/v1/memory/graph/events"
        );
        expect(pageUrl.searchParams.get("sessionId")).toBe(sessionId);
        expect(pageUrl.searchParams.has("projectId")).toBe(false);
        if (kind === "folder")
          expect(
            JSON.parse(pageUrl.searchParams.get("personalSelection")!)
          ).toMatchObject({
            target: { kind: "folder", folder: folderSelection }
          });
        expect(
          await manager.personalMemory({
            contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
            operation: "personal.events.load_page",
            input: { ...input, eventIds: [eventId] }
          })
        ).toMatchObject({ ok: true });
        const detailUrl = new URL(
          String(personalMemoryFetch.mock.calls[1]![0])
        );
        expect(detailUrl.pathname).toBe(
          kind === "named"
            ? `/v1/personal/projects/${projectId}/events/${eventId}`
            : `/v1/memory/graph/events/${eventId}`
        );
        expect(detailUrl.searchParams.get("sessionId")).toBe(sessionId);
        wrongSession = true;
        expect(
          await manager.personalMemory({
            contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
            operation: "personal.events.load_page",
            input: { ...input, eventIds: [eventId] }
          })
        ).toMatchObject({ ok: false, error: { code: "invalid_response" } });
      } finally {
        rmSync(koedHome, { recursive: true, force: true });
      }
    }
  );

  it("installs first Privacy assets with stopped private authority before Team services can start", async () => {
    const requests: Record<string, unknown>[] = [];
    const children: Array<{ kill: ReturnType<typeof vi.fn> }> = [];
    function makeChild() {
      const child = Object.assign(new EventEmitter(), {
        connected: true,
        killed: false,
        pid: 12345,
        kill: vi.fn(() => true),
        send(message: Record<string, unknown>) {
          requests.push(message);
          queueMicrotask(() =>
            child.emit(
              "message",
              message.type === "koed.desktop.supervisor.init"
                ? {
                    type: "koed.desktop.supervisor.ready",
                    nonce: message.nonce,
                    childPid: child.pid,
                    bundleDigest: "a".repeat(64),
                    mode: message.mode
                  }
                : {
                    ...message,
                    type: String(message.type).replace(".request", ".response"),
                    result:
                      message.type === "koed.desktop.status.request"
                        ? message.action === "lifecycle"
                          ? stoppedManagedLifecycle
                          : { ok: true }
                        : message.action === "status"
                          ? {
                              required: ["base", "privacy"],
                              components: { privacy: "missing" },
                              requiredManifestPinsAvailable: true,
                              activeGeneration: null,
                              running: false
                            }
                          : message.action === "prepare"
                            ? {
                                target: "macos-arm64",
                                recoveryGenerationId: "a".repeat(64)
                              }
                            : { state: "staged", generationId: "b".repeat(64) }
                  }
            )
          );
        }
      });
      children.push(child);
      return child;
    }
    const execFile = vi.fn((_command, _args, _options, callback) =>
      callback(null, JSON.stringify({ ok: true, state: "stopped" }), "")
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_TEAM_COLLABORATION_ENABLED: "true" },
      createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
      createSupervisorInvocation: () => ({
        command: "/electron",
        args: ["private-entry.js"],
        env: {}
      }),
      packagedResourcesPath: "/app/Contents/Resources",
      productVersion: "0.8.1",
      platform: "darwin",
      existsSync: (path) => !String(path).endsWith("/runtime/native"),
      execFile,
      spawn: makeChild as never,
      openExternal: async () => undefined
    });
    await expect(manager.privacyInstall.getStatus()).resolves.toMatchObject({
      available: true,
      state: "not_installed"
    });
    await expect(
      manager.privacyInstall.installPrivacy({
        consent: true,
        onProgress: vi.fn()
      })
    ).resolves.toMatchObject({
      state: "not_installed",
      installationState: "starting"
    });
    expect(
      requests
        .filter((r) => r.type === "koed.desktop.supervisor.init")
        .every((r) => r.mode === "privacy-management")
    ).toBe(true);
    expect(requests.some((r) => r.action === "install")).toBe(true);
    expect(
      execFile.mock.calls.every((call) =>
        ["runtime", "models", "stop"].includes(String(call[1]?.[0]))
      )
    ).toBe(true);
    await manager.handlers.setup_pi();
    await manager.handlers.repair_claude({
      operatorConsented: true,
      replaceMcpEntryNamed: "custom-koed"
    });
    expect(
      requests.some(
        (r) =>
          r.type === "koed.desktop.status.request" && r.action === "setup-pi"
      )
    ).toBe(true);
    expect(
      requests.some(
        (r) =>
          r.type === "koed.desktop.status.request" &&
          r.action === "repair-claude" &&
          r.replaceMcpEntryNamed === "custom-koed"
      )
    ).toBe(true);
    expect(
      execFile.mock.calls.some((call) =>
        ["setup", "repair"].includes(String(call[1]?.[0]))
      )
    ).toBe(false);
    expect(children.every((child) => child.kill.mock.calls.length === 1)).toBe(
      true
    );
  });

  it("serializes Team Privacy status and daemon start while stopped supervisors initialize", async () => {
    const requests: Record<string, unknown>[] = [];
    lifecycleControl.current = { ...stoppedManagedLifecycle };
    const spawn = createLifecycleRaceSpawn(requests);
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {
        KOED_HOME: "/home/test/.koed",
        KOED_TEAM_COLLABORATION_ENABLED: "true"
      },
      createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
      createSupervisorInvocation: () => ({
        command: "/electron",
        args: ["private-entry.js"],
        env: {}
      }),
      packagedResourcesPath: "/app/Contents/Resources",
      productVersion: "0.8.1",
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) =>
        callback(null, "{}", ""),
      spawn: spawn as never,
      openExternal: async () => undefined
    });

    const privacyStatus = manager.privacyInstall.getStatus();
    const start = manager.handlers.start_daemon();

    await expect(privacyStatus).resolves.toMatchObject({
      available: true,
      state: "not_installed"
    });
    await expect(start).resolves.toMatchObject({
      ok: true,
      state: "starting"
    });
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(
      requests.filter(
        (request) =>
          request.type === "koed.desktop.supervisor.init" &&
          request.mode === "privacy-management"
      )
    ).toHaveLength(2);
  });

  it("routes privacy status/install through nonce-correlated child RPC with exact release source", async () => {
    const requests: Record<string, unknown>[] = [];
    let pinsUnavailable = false;
    let holdStatus = false;
    let releaseStatus: (() => void) | undefined;
    let pendingInstall: Record<string, unknown> | null = null;
    const child = Object.assign(new EventEmitter(), {
      killed: false,
      connected: true,
      pid: 12345,
      kill: vi.fn(() => true),
      send(message: Record<string, unknown>) {
        if (message.type === "koed.desktop.supervisor.init") {
          queueMicrotask(() =>
            child.emit("message", {
              type: "koed.desktop.supervisor.ready",
              nonce: message.nonce,
              childPid: child.pid,
              bundleDigest: "a".repeat(64),
              mode: message.mode
            })
          );
        } else if (message.type === "koed.desktop.privacy.request") {
          requests.push(message);
          queueMicrotask(() => {
            const envelope = {
              type: "koed.desktop.privacy.response",
              requestId: message.requestId,
              action: message.action,
              nonce: message.nonce
            };
            if (message.action === "status") {
              const respond = () =>
                child.emit("message", {
                  ...envelope,
                  result: {
                    required: ["privacy"],
                    components: { privacy: "missing" },
                    activeGeneration: null,
                    requiredManifestPinsAvailable: !pinsUnavailable
                  }
                });
              if (holdStatus) releaseStatus = respond;
              else respond();
            } else if (message.action === "prepare") {
              child.emit("message", {
                ...envelope,
                result: {
                  target: "macos-arm64",
                  recoveryGenerationId: "a".repeat(64)
                }
              });
            } else if (message.action === "install") {
              pendingInstall = envelope;
              child.emit("message", {
                type: "koed.desktop.privacy.progress",
                nonce: message.nonce,
                requestId: message.requestId,
                action: "install",
                phase: "download",
                transferredBytes: 8,
                totalBytes: 16
              });
            } else if (message.action === "cancel") {
              child.emit("message", {
                ...envelope,
                result: { cancelled: true }
              });
              if (!holdStatus)
                child.emit("message", {
                  ...pendingInstall,
                  error: "Privacy Filter installation cancelled."
                });
            }
          });
        } else if (message.type === "koed.desktop.status.request") {
          queueMicrotask(() =>
            child.emit("message", {
              ...message,
              type: "koed.desktop.status.response",
              result: { ok: true, state: "stopped" }
            })
          );
        }
      }
    });
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
      createSupervisorInvocation: () => ({
        command: "/electron",
        args: ["private-entry.js"],
        env: {}
      }),
      packagedResourcesPath: "/app/Contents/Resources",
      productVersion: "0.8.1",
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) =>
        callback(null, "{}", ""),
      spawn: (() => child) as never,
      openExternal: async () => undefined
    });

    await manager.handlers.start_daemon();
    await expect(manager.privacyInstall.getStatus()).resolves.toMatchObject({
      available: true,
      state: "not_installed"
    });
    const progress = vi.fn();
    const installation = manager.privacyInstall.installPrivacy({
      consent: true,
      onProgress: progress
    });
    await vi.waitFor(() =>
      expect(requests.some((request) => request.action === "install")).toBe(
        true
      )
    );
    await manager.privacyInstall.cancel();
    await expect(installation).rejects.toThrow(
      "Privacy Filter installation cancelled."
    );
    const installRequest = requests.find(
      (request) => request.action === "install"
    );
    expect(installRequest).toMatchObject({
      version: "0.8.1",
      nonce: expect.any(String),
      requestId: expect.any(String),
      source: {
        kind: "remote",
        archiveUrl: `https://github.com/koed-labs/koed/releases/download/v0.8.1/koed-privacy-0.8.1-macos-arm64.tar.gz`,
        manifestUrl: `https://github.com/koed-labs/koed/releases/download/v0.8.1/koed-privacy-0.8.1-macos-arm64.tar.gz.manifest.json`
      }
    });
    expect(progress).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: expect.any(String),
        stage: "download",
        completedBytes: 8,
        totalBytes: 16
      })
    );
    holdStatus = true;
    const earlyInstallation = manager.privacyInstall.installPrivacy({
      consent: true,
      onProgress: vi.fn()
    });
    const earlyFailure = expect(earlyInstallation).rejects.toThrow(
      "Privacy Filter installation cancelled."
    );
    await vi.waitFor(() => expect(releaseStatus).toBeDefined());
    await manager.privacyInstall.cancel();
    releaseStatus!();
    await earlyFailure;
    expect(
      requests.filter((request) => request.action === "install")
    ).toHaveLength(1);
    expect(requests.some((request) => request.action === "activate")).toBe(
      false
    );
    holdStatus = false;
    pinsUnavailable = true;
    await expect(manager.privacyInstall.getStatus()).resolves.toEqual({
      available: false,
      state: "unavailable",
      message:
        "Required component manifest pins are unavailable in this Desktop release. Update to a compatible Koed release before installing Privacy Filter."
    });
    const inFlightStatus = manager.privacyInstall.getStatus();
    child.emit("exit", 1, null);
    await expect(inFlightStatus).rejects.toThrow(
      "Private Desktop supervisor disconnected during request."
    );
    await expect(manager.privacyInstall.getStatus()).resolves.toMatchObject({
      available: false,
      state: "unavailable"
    });
  });

  it("reads status over private Desktop IPC after starting and stops that child", async () => {
    const statusRequests: Record<string, unknown>[] = [];
    const child = Object.assign(new EventEmitter(), {
      killed: false,
      connected: true,
      pid: 12345,
      kill: vi.fn(() => true),
      send(message: Record<string, unknown>) {
        if (message.type === "koed.desktop.supervisor.init") {
          queueMicrotask(() =>
            child.emit("message", {
              type: "koed.desktop.supervisor.ready",
              nonce: message.nonce,
              childPid: child.pid,
              bundleDigest: "a".repeat(64),
              mode: message.mode
            })
          );
        } else if (message.type === "koed.desktop.status.request") {
          statusRequests.push(message);
          queueMicrotask(() =>
            child.emit("message", {
              ...message,
              type: "koed.desktop.status.response",
              result: { ok: true, state: "stopped" }
            })
          );
        } else if (message.type === "koed.desktop.supervisor.stop") {
          queueMicrotask(() => child.emit("exit", 0, null));
        }
      }
    });
    let spawnOptions: Record<string, unknown> | undefined;
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
      createSupervisorInvocation: () => ({
        command: "/electron",
        args: ["private-entry.js"],
        env: {}
      }),
      packagedResourcesPath: "/app/Contents/Resources",
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) =>
        callback(null, JSON.stringify({ ok: true, state: "stopped" }), ""),
      spawn: ((
        _command: string,
        _args: string[],
        options: Record<string, unknown>
      ) => {
        spawnOptions = options;
        return child;
      }) as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.start_daemon()).resolves.toMatchObject({
      ok: true,
      state: "starting",
      startedPid: 12345
    });
    expect(spawnOptions).toMatchObject({
      detached: false,
      stdio: ["ignore", "ignore", "pipe", "ipc"]
    });
    await manager.handlers.status();
    expect(statusRequests).toHaveLength(2);
    expect(statusRequests[0]).toMatchObject({ action: "lifecycle" });
    expect(statusRequests[1]).toMatchObject({ startup: false });
    await manager.handlers.setup_core();
    await manager.handlers.setup_codex({
      operatorConsented: true,
      deferHistory: true
    });
    await manager.handlers.repair_codex();
    expect(statusRequests[3]).toMatchObject({
      action: "setup-codex",
      deferHistory: true
    });
    expect(statusRequests[4]).not.toHaveProperty("deferHistory");
    await manager.handlers.doctor();
    expect(statusRequests.map((request) => request.action)).toEqual([
      "lifecycle",
      "status",
      "setup-core",
      "setup-codex",
      "repair-codex",
      "doctor"
    ]);
    await expect(manager.stop()).resolves.toMatchObject({
      ok: true,
      state: "stopped"
    });
  });

  it("runs core setup over private Desktop IPC while the owned generation is stopped", async () => {
    const requests: Record<string, unknown>[] = [];
    const child = Object.assign(new EventEmitter(), {
      killed: false,
      connected: true,
      pid: 12345,
      kill: vi.fn(() => true),
      send(message: Record<string, unknown>) {
        if (message.type === "koed.desktop.supervisor.init") {
          queueMicrotask(() =>
            child.emit("message", {
              type: "koed.desktop.supervisor.ready",
              nonce: message.nonce,
              childPid: child.pid,
              bundleDigest: "a".repeat(64),
              mode: message.mode
            })
          );
        } else if (message.type === "koed.desktop.status.request") {
          requests.push(message);
          queueMicrotask(() =>
            child.emit("message", {
              ...message,
              type: "koed.desktop.status.response",
              result:
                message.action === "lifecycle"
                  ? stoppedManagedLifecycle
                  : { ok: true, state: "complete" }
            })
          );
        }
      }
    });
    const execFile = vi.fn((_command, _args, _options, callback) =>
      callback(
        null,
        JSON.stringify({
          ok: false,
          error:
            "Packaged runtime owner does not match this standalone control plane"
        }),
        ""
      )
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_TEAM_COLLABORATION_ENABLED: "true" },
      createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
      createSupervisorInvocation: () => ({
        command: "/electron",
        args: ["private-entry.js"],
        env: {}
      }),
      packagedResourcesPath: "/app/Contents/Resources",
      existsSync: () => true,
      execFile,
      spawn: (() => child) as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.setup_core()).resolves.toMatchObject({
      ok: true,
      state: "complete"
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ action: "lifecycle" });
    expect(requests[1]).toMatchObject({
      action: "setup-core",
      startup: false
    });
    expect(execFile).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("refuses stopped core setup when another supervisor owns the healthy API", async () => {
    const requests: Record<string, unknown>[] = [];
    const child = Object.assign(new EventEmitter(), {
      killed: false,
      connected: true,
      pid: 12345,
      kill: vi.fn(() => true),
      send(message: Record<string, unknown>) {
        if (message.type === "koed.desktop.supervisor.init") {
          queueMicrotask(() =>
            child.emit("message", {
              type: "koed.desktop.supervisor.ready",
              nonce: message.nonce,
              childPid: child.pid,
              bundleDigest: "a".repeat(64),
              mode: message.mode
            })
          );
        } else if (message.type === "koed.desktop.status.request") {
          requests.push(message);
          queueMicrotask(() =>
            child.emit("message", {
              ...message,
              type: "koed.desktop.status.response",
              result: liveManagedLifecycle(false)
            })
          );
        }
      }
    });
    const execFile = vi.fn((_command, _args, _options, callback) =>
      callback(null, "{}", "")
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_TEAM_COLLABORATION_ENABLED: "true" },
      createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
      createSupervisorInvocation: () => ({
        command: "/electron",
        args: ["private-entry.js"],
        env: {}
      }),
      packagedResourcesPath: "/app/Contents/Resources",
      existsSync: () => true,
      execFile,
      spawn: (() => child) as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.setup_core()).rejects.toThrow(
      "A running Koed supervisor is not owned by this Desktop manager."
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ action: "lifecycle" });
    expect(execFile).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("runs doctor over a private stopped-session RPC and closes it on RPC failure", async () => {
    const requests: Record<string, unknown>[] = [];
    const child = Object.assign(new EventEmitter(), {
      killed: false,
      connected: true,
      pid: 12345,
      kill: vi.fn(() => true),
      send(message: Record<string, unknown>) {
        if (message.type === "koed.desktop.supervisor.init") {
          queueMicrotask(() =>
            child.emit("message", {
              type: "koed.desktop.supervisor.ready",
              nonce: message.nonce,
              childPid: child.pid,
              bundleDigest: "a".repeat(64),
              mode: message.mode
            })
          );
        } else if (message.type === "koed.desktop.status.request") {
          requests.push(message);
          queueMicrotask(() =>
            child.emit(
              "message",
              message.action === "lifecycle"
                ? {
                    ...message,
                    type: "koed.desktop.status.response",
                    result: stoppedManagedLifecycle
                  }
                : {
                    ...message,
                    type: "koed.desktop.status.response",
                    error: "Private doctor failed."
                  }
            )
          );
        }
      }
    });
    const execFile = vi.fn((_command, _args, _options, callback) =>
      callback(null, "{}", "")
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
      createSupervisorInvocation: () => ({
        command: "/electron",
        args: ["private-entry.js"],
        env: {}
      }),
      packagedResourcesPath: "/app/Contents/Resources",
      existsSync: () => true,
      execFile,
      spawn: (() => child) as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.doctor()).rejects.toThrow(
      "Private doctor failed."
    );
    expect(requests.map((request) => request.action)).toEqual([
      "lifecycle",
      "doctor"
    ]);
    expect(execFile).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("reports Privacy installation unavailable in source builds without spawning a supervisor", async () => {
    const execFile = vi.fn();
    const spawn = vi.fn();
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
      existsSync: () => true,
      execFile,
      spawn: spawn as never,
      openExternal: async () => undefined
    });
    await expect(manager.privacyInstall.getStatus()).resolves.toMatchObject({
      available: false,
      state: "unavailable",
      reason: "packaged_app_required",
      message: expect.stringContaining("packaged Koed app")
    });
    await expect(
      manager.privacyInstall.installPrivacy({
        consent: true,
        onProgress: vi.fn()
      })
    ).rejects.toThrow("packaged Koed app");
    expect(execFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("fails closed when packaged private setup has no trusted resources path", async () => {
    const execFile = vi.fn((_command, _args, _options, callback) =>
      callback(null, "{}", "")
    );
    const spawn = vi.fn();
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
      createSupervisorInvocation: () => ({
        command: "/electron",
        args: ["private-entry.js"],
        env: {}
      }),
      existsSync: () => true,
      execFile,
      spawn: spawn as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.setup_core()).rejects.toThrow(
      "Trusted Desktop supervisor is unavailable for asset management."
    );
    expect(execFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("keeps the live unowned supervisor refusal after private lifecycle preflight", async () => {
    const child = Object.assign(new EventEmitter(), {
      killed: false,
      connected: true,
      pid: 12345,
      kill: vi.fn(() => true),
      send(message: Record<string, unknown>) {
        if (message.type === "koed.desktop.supervisor.init") {
          queueMicrotask(() =>
            child.emit("message", {
              type: "koed.desktop.supervisor.ready",
              nonce: message.nonce,
              childPid: child.pid,
              bundleDigest: "a".repeat(64),
              mode: message.mode
            })
          );
        } else if (message.type === "koed.desktop.status.request") {
          queueMicrotask(() =>
            child.emit("message", {
              ...message,
              type: "koed.desktop.status.response",
              result: liveManagedLifecycle(false)
            })
          );
        }
      }
    });
    const execFile = vi.fn((_command, _args, _options, callback) =>
      callback(null, "{}", "")
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
      createSupervisorInvocation: () => ({
        command: "/electron",
        args: ["private-entry.js"],
        env: {}
      }),
      packagedResourcesPath: "/app/Contents/Resources",
      existsSync: () => true,
      execFile,
      spawn: (() => child) as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.start_daemon()).resolves.toMatchObject({
      ok: false,
      state: "needs_attention",
      error:
        "A running Koed supervisor is not owned by this Desktop installation. Stop it before starting Desktop."
    });
    expect(execFile).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("submits Personal Ask through the fixed local runtime operation", async () => {
    const question = {
      id: "11111111-1111-4111-8111-111111111111",
      askThreadId: "22222222-2222-4222-8222-222222222222",
      askTurnIndex: 0,
      query: "What did I decide?",
      answerMarkdown: "You chose the Ask welcome page.",
      errorMessage: null,
      status: "answered" as const,
      createdAt: "2026-08-17T12:00:00.000Z",
      updatedAt: "2026-08-17T12:00:01.000Z",
      answeredAt: "2026-08-17T12:00:01.000Z"
    };
    const askDesktop = vi.fn(async () => ({ question }));
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: {}
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) =>
        callback(null, JSON.stringify({ ok: true }), ""),
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      localAiRuntimeClient: { askDesktop }
    });

    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.ask.submit",
        input: {
          idempotencyKey: "desktop-ask-request-1",
          query: question.query
        }
      })
    ).resolves.toEqual({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.ask.submit",
      ok: true,
      data: { question }
    });
    expect(askDesktop).toHaveBeenCalledWith(
      {
        idempotencyKey: "desktop-ask-request-1",
        query: question.query
      },
      { cwd: "/repo" }
    );
  });

  it("maps stored Ask questions to the strict Desktop thread contract", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-manager-"));
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "personal_token" })
    );
    const workerMessage =
      "The Codex worker could not verify enough supporting Personal Memory evidence.";
    const turn = {
      id: "11111111-1111-4111-8111-111111111111",
      askThreadId: "22222222-2222-4222-8222-222222222222",
      askTurnIndex: 0,
      query: "What did I decide?",
      answerMarkdown: null,
      errorMessage: workerMessage,
      status: "error",
      createdAt: "2026-08-17T12:00:00.000Z",
      updatedAt: "2026-08-17T12:00:01.000Z",
      answeredAt: "2026-08-17T12:00:01.000Z"
    };
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        callback(
          null,
          JSON.stringify(
            args.includes("status")
              ? {
                  ok: true,
                  api: { state: "healthy", url: "http://127.0.0.1:4170" }
                }
              : { ok: true }
          ),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              questions: [
                {
                  ...turn,
                  errorMessage: "codex_failed",
                  ownerUserId: "33333333-3333-4333-8333-333333333333",
                  evidence: [],
                  localMemoryWorker: { skippedReason: null },
                  response: { markdown: workerMessage }
                }
              ]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      )
    });

    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.ask.thread.load",
        input: { askThreadId: turn.askThreadId }
      })
    ).resolves.toEqual({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.ask.thread.load",
      ok: true,
      data: { turns: [turn] }
    });
  });

  it("returns sanitized local Project metadata through the Desktop boundary", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-metadata-"));
    const configPath = resolve(koedHome, "config");
    mkdirSync(configPath, { recursive: true });
    writeFileSync(
      resolve(configPath, "projects.json"),
      JSON.stringify({
        schemaVersion: 3,
        updatedAt: "2026-07-24T00:00:00.000Z",
        deviceSaltId: "pms_test",
        projects: [
          {
            schemaVersion: 1,
            discoveredAt: "2026-07-23T00:00:00.000Z",
            lastSeenAt: "2026-07-24T00:00:00.000Z",
            localProjectId: "local-project",
            displayName: "koed",
            path: {
              cwd: "/private/operator/koed",
              projectRoot: "/private/operator/koed",
              basename: "koed",
              localPathHash: "hmac_sha256:path"
            },
            git: {
              rootHash: "hmac_sha256:root",
              branch: "main",
              headCommit: "deadbeef",
              isWorktree: false,
              worktreeHash: null,
              remotes: [
                {
                  name: "origin",
                  host: "github.com",
                  namespace: "koed-labs",
                  repo: "koed",
                  display: "github.com/koed-labs/koed",
                  fingerprint: "gr_remote"
                }
              ]
            },
            packages: []
          }
        ]
      })
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) =>
        callback(null, JSON.stringify({ ok: true }), ""),
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.projects.metadata.list",
        input: {}
      })
    ).resolves.toMatchObject({
      ok: true,
      data: {
        projects: [
          {
            localProjectId: "local-project",
            contextKind: "project",
            git: {
              remotes: [{ display: "github.com/koed-labs/koed" }]
            }
          }
        ]
      }
    });
  });

  it("marks only the exact Koed-owned Chats root as independent metadata", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-chats-metadata-"));
    try {
      mkdirSync(resolve(koedHome, "config"), { recursive: true });
      writeFileSync(
        resolve(koedHome, "config/projects.json"),
        JSON.stringify({
          schemaVersion: 3,
          updatedAt: "2026-07-24T00:00:00.000Z",
          deviceSaltId: "pms_test",
          projects: [
            resolve(koedHome, "projects", "Independent"),
            "/work/projects/Independent"
          ].map((cwd, index) => ({
            schemaVersion: 1,
            discoveredAt: "2026-07-23T00:00:00.000Z",
            lastSeenAt: "2026-07-24T00:00:00.000Z",
            localProjectId: `project-${index}`,
            displayName: "Independent",
            path: {
              cwd,
              projectRoot: null,
              basename: "Independent",
              localPathHash: `hmac_sha256:${index}`
            },
            packages: []
          }))
        })
      );
      const manager = createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: { KOED_HOME: koedHome },
        createCliInvocation: (args) => ({
          command: "/node",
          args: ["/repo/cli.js", ...args],
          env: { KOED_HOME: koedHome }
        }),
        existsSync: () => true,
        execFile: (_command, _args, _options, callback) =>
          callback(null, JSON.stringify({ ok: true }), ""),
        spawn: () => childProcess() as never,
        openExternal: async () => undefined
      });
      const result = await manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.projects.metadata.list",
        input: {}
      });
      expect(result).toMatchObject({
        ok: true,
        data: {
          projects: [
            { localProjectId: "project-0", contextKind: "independent" },
            { localProjectId: "project-1", contextKind: "project" }
          ]
        }
      });
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("loads recorded source paths without discovering or writing local checkout metadata", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-metadata-"));
    const projectPath = mkdtempSync(resolve(tmpdir(), "koed-desktop-project-"));
    execFileSync("git", ["init", projectPath]);
    execFileSync("git", [
      "-C",
      projectPath,
      "remote",
      "add",
      "origin",
      "https://github.com/koed-labs/koed.git"
    ]);
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "personal_token" })
    );
    writeFileSync(
      resolve(koedHome, "config/personal-device-names.json"),
      JSON.stringify({ AAAAAAAAAAAAAAAAAAAAAA: "Studio" })
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) =>
        callback(
          null,
          JSON.stringify(
            args.includes("status")
              ? {
                  ok: true,
                  api: { state: "healthy", url: "http://127.0.0.1:4170" }
                }
              : { ok: true }
          ),
          ""
        ),
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch: async (url) => {
        if (new URL(String(url)).pathname !== "/v1/personal/sources/inventory")
          return new Response(JSON.stringify({ projects: [] }));
        return new Response(
          JSON.stringify({
            gitSources: [],
            nextCursor: null,
            unresolved: [
              {
                id: "project",
                name: "Koed",
                path: projectPath,
                threads: [
                  {
                    id: "thread-1",
                    name: "Studio session",
                    sessionId: "00000000-0000-4000-8000-000000000001",
                    sourceReferences: [
                      {
                        sessionId: "00000000-0000-4000-8000-000000000001",
                        logicalSessionId:
                          "00000000-0000-4000-8000-000000000002",
                        logicalMemoryId: null
                      },
                      {
                        sessionId: "00000000-0000-4000-8000-000000000003",
                        logicalSessionId:
                          "00000000-0000-4000-8000-000000000004",
                        logicalMemoryId: null
                      }
                    ],
                    originDeviceId: "AAAAAAAAAAAAAAAAAAAAAA",
                    sourceAiClient: "codex",
                    projectId: "project",
                    projectName: "Koed",
                    projectPath,
                    projectAssignmentSource: null,
                    eventCount: 0,
                    invalidatedCount: 0,
                    latestAt: "2026-09-15T00:00:00.000Z",
                    sample: "",
                    presentation: null
                  }
                ]
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
    });

    const listProjectsRequest = {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.projects.list",
      input: {}
    } as const;
    await expect(
      Promise.all([
        manager.personalMemory(listProjectsRequest),
        manager.personalMemory(listProjectsRequest)
      ])
    ).resolves.toEqual([
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: true })
    ]);
    await expect(
      manager.personalMemory(listProjectsRequest)
    ).resolves.toMatchObject({
      data: {
        projects: [
          {
            threads: [
              {
                originDevice: { id: "AAAAAAAAAAAAAAAAAAAAAA", name: "Studio" },
                sourceReferences: [
                  {
                    sessionId: "00000000-0000-4000-8000-000000000001",
                    logicalSessionId: "00000000-0000-4000-8000-000000000002",
                    logicalMemoryId: null
                  },
                  {
                    sessionId: "00000000-0000-4000-8000-000000000003",
                    logicalSessionId: "00000000-0000-4000-8000-000000000004",
                    logicalMemoryId: null
                  }
                ]
              }
            ]
          }
        ]
      }
    });
    writeFileSync(
      resolve(koedHome, "config/personal-device-names.json"),
      JSON.stringify({ AAAAAAAAAAAAAAAAAAAAAA: "Office Studio" })
    );
    await expect(
      manager.personalMemory(listProjectsRequest)
    ).resolves.toMatchObject({
      data: {
        projects: [{ threads: [{ originDevice: { name: "Office Studio" } }] }]
      }
    });
    const metadataPath = resolve(koedHome, "config/projects.json");
    expect(existsSync(metadataPath)).toBe(false);

    await expect(
      manager.personalMemory(listProjectsRequest)
    ).resolves.toMatchObject({
      ok: true
    });
    expect(existsSync(metadataPath)).toBe(false);

    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.projects.metadata.list",
        input: {}
      })
    ).resolves.toMatchObject({
      ok: true,
      data: {
        projects: []
      }
    });
  });

  it("releases onboarding holds only for the reviewed running history settings", async () => {
    const scratch = resolve("../../scratch");
    mkdirSync(scratch, { recursive: true });
    const home = mkdtempSync(resolve(scratch, "desktop-history-confirm-"));
    try {
      // The real settings reader inspects OS processes. Supply a running test
      // generation while exercising the real controller and connection file.
      const create = server.createHistoryManagement;
      let runtimePolicyMatches = false;
      vi.spyOn(server, "createHistoryManagement").mockImplementation(
        (options) => {
          const source = create(options);
          return {
            ...source,
            inspect: async () => ({
              ...(await source.inspect()),
              runtimeState: "running" as const,
              runtimeEpoch: "test-generation",
              runtimePolicyMatches
            })
          };
        }
      );
      grantAiClientConnection(home, "codex", 0, undefined, {
        deferHistory: true
      });
      const unexpected = vi.fn(() => {
        throw new Error("Unexpected service invocation");
      });
      const manager = createKoedServerManager({
        repoRoot: home,
        cliPath: "unused",
        environment: { KOED_HOME: home, KOED_REPO_ROOT: home },
        createCliInvocation: unexpected,
        existsSync,
        execFile: unexpected,
        spawn: unexpected,
        openExternal: unexpected
      });
      const { snapshot } = await manager.history.inspect();
      const choice = {
        expectedRevision: snapshot!.revision,
        expectedRuntimeEpoch: snapshot!.runtimeEpoch
      };
      for (const invalid of [
        { ...choice, expectedRevision: "stale" },
        { ...choice, expectedRuntimeEpoch: "stale" }
      ])
        await expect(manager.history.confirm(invalid)).rejects.toThrow(
          "History settings changed"
        );
      expect(readAiClientConnections(home)?.clients.codex?.historyPending).toBe(
        true
      );
      await expect(manager.history.confirm(choice)).rejects.toThrow(
        "The running service could not verify these History settings"
      );
      expect(readAiClientConnections(home)?.clients.codex?.historyPending).toBe(
        true
      );
      runtimePolicyMatches = true;
      await manager.history.confirm(choice);
      expect(
        readAiClientConnections(home)?.clients.codex?.historyPending
      ).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("saves history through the stopped manager without starting services", async () => {
    lifecycleControl.current = { ...stoppedManagedLifecycle };
    const scratch = resolve("../../scratch");
    mkdirSync(scratch, { recursive: true });
    const home = mkdtempSync(resolve(scratch, "desktop-history-"));
    try {
      const unexpected = vi.fn(() => {
        throw new Error("Unexpected service invocation");
      });
      const manager = createKoedServerManager({
        repoRoot: home,
        cliPath: "unused",
        environment: { KOED_HOME: home, KOED_REPO_ROOT: home },
        createCliInvocation: unexpected,
        existsSync,
        execFile: unexpected,
        spawn: unexpected,
        openExternal: unexpected
      });
      const { snapshot } = await manager.history.inspect();
      expect(snapshot?.runtimeState).toBe("stopped");
      await manager.history.apply({
        lookbackDays: 45,
        expectedRevision: snapshot!.revision,
        expectedRuntimeEpoch: snapshot!.runtimeEpoch
      });
      await vi.waitFor(async () =>
        expect((await manager.history.inspect()).operation?.state).toBe(
          "complete"
        )
      );
      expect(
        JSON.parse(readFileSync(resolve(home, "config/server.json"), "utf8"))
      ).toMatchObject({ historicalImportLookbackDays: 45 });
      expect(unexpected).not.toHaveBeenCalled();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it("persists hardware acceleration without starting a stopped runtime", async () => {
    lifecycleControl.current = { ...stoppedManagedLifecycle };
    mkdirSync("scratch", { recursive: true });
    const koedHome = mkdtempSync(
      resolve("scratch", "koed-desktop-acceleration-")
    );
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    const calls: string[][] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {
        KOED_HOME: koedHome,
        DATABASE_URL: "postgres://operator-secret@database/koed"
      },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        callback(
          null,
          JSON.stringify(
            args.includes("status")
              ? healthyLocalServiceStatus()
              : { ok: true, state: "healthy" }
          ),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.hardwareAcceleration.get()).resolves.toEqual({
      enabled: true,
      managedByEnvironment: false
    });
    await expect(manager.hardwareAcceleration.set(false)).resolves.toEqual({
      enabled: false,
      managedByEnvironment: false
    });
    expect(
      calls.some((args) => args.includes("restart") || args.includes("start"))
    ).toBe(false);
    const persisted = readFileSync(
      resolve(koedHome, "config/server.json"),
      "utf8"
    );
    expect(JSON.parse(persisted)).toMatchObject({
      hardwareAcceleration: "cpu"
    });
    expect(persisted).not.toContain("operator-secret");
    rmSync(koedHome, { recursive: true, force: true });
  });

  it("does not override Operator-managed hardware acceleration", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {
        KOED_HOME: "/tmp/koed-managed-acceleration",
        KOED_EMBEDDING_ACCELERATION: "cuda"
      },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: {}
      }),
      existsSync: () => true,
      execFile: () => undefined,
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.hardwareAcceleration.get()).resolves.toEqual({
      enabled: true,
      managedByEnvironment: true
    });
    await expect(manager.hardwareAcceleration.set(false)).rejects.toThrow(
      "managed by the Operator environment"
    );
  });

  it("treats a Privacy Service provider as an Operator override", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {
        KOED_HOME: "/tmp/koed-managed-privacy-acceleration",
        PRIVACY_RUNTIME_PROVIDER: "cuda"
      },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: {}
      }),
      existsSync: () => true,
      execFile: () => undefined,
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.hardwareAcceleration.get()).resolves.toEqual({
      enabled: true,
      managedByEnvironment: true
    });
    await expect(manager.hardwareAcceleration.set(false)).rejects.toThrow(
      "managed by the Operator environment"
    );
  });

  it("treats a repository environment acceleration policy as Operator-managed", async () => {
    const repoRoot = mkdtempSync(resolve(tmpdir(), "koed-desktop-repo-env-"));
    const koedHome = mkdtempSync(
      resolve(tmpdir(), "koed-desktop-repo-env-home-")
    );
    writeFileSync(
      resolve(repoRoot, ".env"),
      "KOED_EMBEDDING_ACCELERATION=cpu\n"
    );
    const manager = createKoedServerManager({
      repoRoot,
      cliPath: resolve(repoRoot, "cli.js"),
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: [resolve(repoRoot, "cli.js"), ...args],
        env: {}
      }),
      existsSync: () => true,
      execFile: () => undefined,
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.hardwareAcceleration.get()).resolves.toEqual({
      enabled: true,
      managedByEnvironment: true
    });
    await expect(manager.hardwareAcceleration.set(true)).rejects.toThrow(
      "managed by the Operator environment"
    );
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(koedHome, { recursive: true, force: true });
  });

  it("shares concurrent status probes without caching later checks", async () => {
    const calls: string[][] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push([...args]);
        callback(null, JSON.stringify(healthyLocalServiceStatus()), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });
    await Promise.all([manager.handlers.status!(), manager.handlers.status!()]);
    expect(calls.filter((args) => args[0] === "status")).toHaveLength(1);
    await manager.handlers.status!();
    expect(calls.filter((args) => args[0] === "status")).toHaveLength(2);
  });

  it("allows a cold-start status inspection to use the two-minute budget", async () => {
    let timeout: number | undefined;
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, options, callback) => {
        if (args[1] === "status") timeout = options.timeout;
        callback(null, JSON.stringify(healthyLocalServiceStatus()), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await manager.handlers.status!();

    expect(timeout).toBe(120_000);
  });

  it("does not require the privacy model for Personal-only Desktop", async () => {
    const calls: string[][] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_TEAM_COLLABORATION_ENABLED: "false" },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        callback(null, JSON.stringify({ ok: true, state: "installed" }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await manager.handlers.models_status!();
    await manager.handlers.models_install!();
    expect(calls.every((args) => !args.includes("privacy"))).toBe(true);
    expect(calls.filter((args) => args.includes("embedding"))).toHaveLength(2);
  });

  it("routes optional AI Client setup and repair through idempotent Koed Server commands", async () => {
    const invocations: string[][] = [];
    const consent: (string | undefined)[] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: "/repo/.koed" },
      createCliInvocation: (args) => {
        invocations.push(args);
        return {
          command: "/node",
          args: ["/repo/cli.js", ...args],
          env: { KOED_REPO_ROOT: "/repo" }
        };
      },
      existsSync: () => true,
      execFile: (_command, _args, options, callback) => {
        consent.push(options.env?.KOED_DESKTOP_CLAUDE_REPLACE_NAME);
        callback(null, JSON.stringify({ ok: true, state: "healthy" }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await manager.handlers.setup_pi!();
    await manager.handlers.repair_pi!();
    await manager.handlers.setup_claude!();
    await manager.handlers.repair_claude!({
      operatorConsented: true,
      replaceMcpEntryNamed: "custom-koed"
    });
    expect(consent).toEqual([undefined, undefined, "", "custom-koed"]);

    expect(invocations).toEqual([
      ["setup", "pi", "--json"],
      ["repair", "pi", "--json"],
      ["setup", "claude", "--json"],
      ["repair", "claude", "--json"]
    ]);
  });

  it("requires explicit healthy result from AI Client check handlers", async () => {
    vi.spyOn(capabilityRefresh, "refreshLocalAiRuntime").mockResolvedValue({
      refreshed: true,
      refreshError: null
    });
    const invocations: string[][] = [];
    let healthy = false;
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: "/repo/.koed" },
      createCliInvocation: (args) => {
        invocations.push(args);
        return {
          command: "/node",
          args: ["/repo/cli.js", ...args],
          env: { KOED_REPO_ROOT: "/repo" }
        };
      },
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) => {
        callback(
          null,
          JSON.stringify(
            healthy
              ? { ok: true, state: "healthy" }
              : {
                  ok: false,
                  state: "needs_attention",
                  message: "stale snapshot"
                }
          ),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.check_codex!()).rejects.toThrow(
      "stale snapshot"
    );
    healthy = true;
    await expect(manager.handlers.check_codex!()).resolves.toMatchObject({
      ok: true
    });
    expect(invocations).toEqual([
      [
        "check",
        "codex",
        "--include-status",
        "--capabilities-refreshed-since",
        expect.any(String),
        "--json"
      ],
      [
        "check",
        "codex",
        "--include-status",
        "--capabilities-refreshed-since",
        expect.any(String),
        "--json"
      ]
    ]);
  });

  it.each([
    ["claude", "unauthenticated"],
    ["claude", "unknown"],
    ["pi", "unauthenticated"],
    ["pi", "unknown"]
  ] as const)(
    "returns configured %s %s authentication remediation without throwing",
    async (client, authentication) => {
      vi.spyOn(capabilityRefresh, "refreshLocalAiRuntime").mockResolvedValue({
        refreshed: true,
        refreshError: null
      });
      const result = {
        ok: false,
        state: "needs_attention",
        message: "Sign-in required",
        readiness: {
          driverId: client,
          authentication,
          profile: { state: "needs_attention", configured: true }
        }
      };
      const manager = createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: { KOED_HOME: "/nonexistent/koed-test" },
        personalMemoryFetch: async () => {
          throw new Error("Runtime unavailable");
        },
        createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
        existsSync: () => true,
        execFile: (_command, _args, _options, callback) => {
          callback(null, JSON.stringify(result), "");
        },
        spawn: () => childProcess() as never,
        openExternal: async () => undefined
      });
      await expect(manager.handlers[`check_${client}`]!()).resolves.toEqual(
        result
      );
    }
  );

  it.each([true, false])(
    "returns collected check status even when capabilities are unavailable (%s)",
    async (ok) => {
      vi.spyOn(capabilityRefresh, "refreshLocalAiRuntime").mockResolvedValue({
        refreshed: true,
        refreshError: null
      });
      const current = healthyLocalServiceStatus();
      const calls: string[][] = [];
      const manager = createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: { KOED_HOME: "/repo/.koed" },
        createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
        existsSync: () => true,
        execFile: (_command, args, _options, callback) => {
          calls.push([...args]);
          callback(
            null,
            JSON.stringify(
              args[0] === "check"
                ? {
                    ok,
                    client: "claude",
                    readiness: { driverId: "claude" },
                    state: "healthy",
                    status: current
                  }
                : { state: "not_configured" }
            ),
            ""
          );
        },
        spawn: () => childProcess() as never,
        openExternal: async () => undefined
      });
      await expect(manager.handlers.check_claude!()).resolves.toMatchObject({
        status: current
      });
      expect(calls).toEqual([
        [
          "check",
          "claude",
          "--include-status",
          "--capabilities-refreshed-since",
          expect.any(String),
          "--json"
        ],
        ["package", "status", "--json"]
      ]);
    }
  );

  it.each(["timeout", "network", "registration"])(
    "does not launch more probes after capability refresh fails (%s)",
    async (failure) => {
      const root = mkdtempSync(resolve(tmpdir(), "koed-check-timeout-"));
      mkdirSync(resolve(root, "run"));
      writeFileSync(
        resolve(root, "run/local-ai-runtime.json"),
        JSON.stringify({
          protocolVersion: 1,
          url: "http://127.0.0.1:43123",
          authorization: `Bearer ${"a".repeat(43)}`,
          pid: 1234,
          startedAt: "2026-08-19T16:51:41.000Z"
        }),
        { mode: 0o600 }
      );
      if (failure === "registration")
        rmSync(resolve(root, "run/local-ai-runtime.json"));
      const exec = vi.fn<
        Parameters<typeof createKoedServerManager>[0]["execFile"]
      >((_command, _args, _options, callback) =>
        callback(null, JSON.stringify({ ok: true }), "")
      );
      try {
        const manager = createKoedServerManager({
          repoRoot: "/repo",
          cliPath: "/repo/cli.js",
          environment: { KOED_HOME: root },
          existsSync: () => true,
          createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
          execFile: exec,
          spawn: () => childProcess() as never,
          openExternal: async () => undefined,
          personalMemoryFetch: async () => {
            throw failure === "timeout"
              ? new RemoteRequestTimeoutError()
              : new TypeError("fetch failed");
          }
        });
        await expect(manager.handlers.check_claude!()).resolves.toMatchObject({
          ok: false,
          capabilityRefresh: { refreshed: false }
        });
        expect(exec).not.toHaveBeenCalled();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it("throws actionable errors when mutating AI Client commands return failure", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) => {
        callback(
          null,
          JSON.stringify({
            ok: false,
            error: "registry failed",
            action: "repair registry"
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.remove_claude!()).rejects.toThrow(
      "registry failed"
    );
  });

  it("includes detected optional AI Clients in first-run integration readiness", () => {
    const status = {
      apiToken: { state: "healthy" },
      mcpServer: { state: "healthy" },
      captureHook: { state: "healthy" },
      lcmSummaryService: { state: "healthy" },
      codex: { state: "healthy", configured: true },
      claudeCode: { state: "not_configured", detected: true },
      pi: { state: "healthy", detected: true }
    };

    expect(detectedSetupAiClients(status).map(({ label }) => label)).toEqual([
      "Codex",
      "Claude Code",
      "Pi"
    ]);
    expect(setupIntegrationHealthy(status)).toBe(true);
    expect(
      setupIntegrationHealthy({
        ...status,
        claudeCode: { state: "healthy", detected: true }
      })
    ).toBe(true);
  });

  it("automatically configures every detected, incomplete AI Client", async () => {
    const run = vi.fn(async (args: string[]) => {
      void args;
      return { ok: true, state: "healthy" };
    });
    const progress: string[] = [];

    const result = await configureDetectedSetupAiClients(
      {
        apiToken: { state: "healthy" },
        codex: { state: "not_configured" },
        claudeCode: { state: "not_configured", detected: true },
        pi: { state: "not_configured", detected: true }
      },
      run,
      (message) => progress.push(message)
    );

    expect(run.mock.calls.map(([args]) => args)).toEqual([
      ["setup", "claude"],
      ["setup", "pi"]
    ]);
    expect(progress).toEqual([
      "Configuring Claude Code capture and recall…",
      "Configuring Pi capture and recall…"
    ]);
    expect(result).toEqual({
      ok: true,
      message: "Claude Code and Pi integrations are configured."
    });
  });

  it("requires healthy external models without requiring local model files", () => {
    const healthy = {
      embeddingService: { state: "healthy" },
      privacyService: { state: "healthy" }
    };
    expect(setupExternalModelServicesHealthy(healthy, true)).toBe(true);
    expect(
      setupExternalModelServicesHealthy(
        { ...healthy, privacyService: { state: "not_configured" } },
        true
      )
    ).toBe(false);
    expect(
      setupExternalModelServicesHealthy(
        { embeddingService: { state: "healthy" } },
        false
      )
    ).toBe(true);
    expect(
      setupExternalModelServicesHealthy(
        { ...healthy, embeddingService: { state: "needs_attention" } },
        false
      )
    ).toBe(false);
  });

  it("treats local services as ready before later setup stages finish", () => {
    expect(
      setupServicesHealthy({
        ok: false,
        state: "needs_attention",
        api: { state: "healthy" },
        database: { state: "healthy" },
        redis: { state: "healthy" },
        workerQueues: { state: "healthy" },
        embeddingService: { state: "healthy" },
        privacyService: { state: "healthy" },
        localAiRuntime: { state: "healthy" },
        codex: { state: "needs_attention" },
        lastVerification: { state: "not_configured" }
      })
    ).toBe(true);
    expect(
      setupServicesHealthy({
        api: { state: "healthy" },
        database: { state: "needs_attention" },
        redis: { state: "healthy" },
        workerQueues: { state: "healthy" },
        embeddingService: { state: "healthy" },
        privacyService: { state: "healthy" },
        localAiRuntime: { state: "healthy" }
      })
    ).toBe(false);
  });

  it("waits for every local service and the Desktop credential before setup advances", () => {
    const starting = {
      api: { state: "healthy" },
      database: { state: "healthy" },
      redis: { state: "healthy" },
      workerQueues: { state: "starting" },
      embeddingService: { state: "healthy" },
      privacyService: { state: "healthy" },
      localAiRuntime: { state: "healthy" },
      apiToken: { state: "healthy" }
    };
    expect(setupStartupReady(starting)).toBe(false);
    expect(
      setupStartupReady({
        ...starting,
        workerQueues: { state: "healthy" }
      })
    ).toBe(true);
    expect(
      setupStartupReady({
        ...starting,
        workerQueues: { state: "healthy" },
        apiToken: { state: "not_configured" }
      })
    ).toBe(false);
    expect(
      setupStartupReady({
        ...starting,
        workerQueues: { state: "healthy" },
        privacyService: { state: "starting" }
      })
    ).toBe(false);
    expect(
      setupStartupReady({
        ...starting,
        workerQueues: { state: "healthy" },
        localAiRuntime: { state: "starting" }
      })
    ).toBe(false);
  });

  it("refreshes local AI Client capabilities from a healthy startup status", () => {
    const startupStatus = {
      api: { state: "healthy" },
      database: { state: "healthy" },
      redis: { state: "healthy" },
      workerQueues: { state: "healthy" },
      embeddingService: { state: "healthy" },
      privacyService: { state: "healthy" },
      localAiRuntime: { state: "healthy" },
      apiToken: { state: "healthy" }
    };

    expect(startupStatus).not.toHaveProperty("mcpServer");
    expect(shouldRefreshLocalAiClientsAfterResume(startupStatus)).toBe(true);
    expect(
      shouldRefreshLocalAiClientsAfterResume({
        ...startupStatus,
        localAiRuntime: { state: "starting" }
      })
    ).toBe(false);
  });

  it("repairs Codex directly after Desktop provisions its scoped API Token", () => {
    expect(
      desktopCodexSetupCommand({
        apiToken: { state: "healthy" },
        codex: { state: "not_configured" }
      })
    ).toEqual(["repair", "codex"]);
    expect(
      desktopCodexSetupCommand({
        apiToken: { state: "not_configured" },
        codex: { state: "not_configured" }
      })
    ).toEqual(["setup", "codex"]);
  });

  it("accepts only bounded, valid Personal Memory graph changes", () => {
    const valid =
      "event: graph_update\n" +
      `data: ${JSON.stringify({
        eventRefs: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            projectId: "project-1",
            sourceTable: "messages",
            threadId: "thread-1"
          },
          {
            id: "00000000-0000-4000-8000-000000000002",
            projectId: "project-1",
            sourceTable: "memory_events",
            threadId: "thread-1"
          }
        ]
      })}`;
    expect(personalMemoryChangeFromSseFrame(valid)).toEqual({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "conversation_events_changed",
      eventRefs: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          projectId: "project-1",
          sourceTable: "messages",
          threadId: "thread-1"
        }
      ]
    });
    expect(
      personalMemoryChangeFromSseFrame(
        `event: graph_update\ndata: ${JSON.stringify({
          table: "personal_notes",
          operation: "UPDATE",
          id: "00000000-0000-4000-8000-000000000003",
          ownerUserId: "00000000-0000-4000-8000-000000000004",
          visibility: "personal"
        })}`
      )
    ).toEqual({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "notes_changed",
      noteIds: ["00000000-0000-4000-8000-000000000003"]
    });
    expect(
      personalMemoryChangeFromSseFrame(
        `event: graph_update\ndata: ${JSON.stringify({
          table: "memory_events",
          operation: "INSERT",
          id: "00000000-0000-4000-8000-000000000002",
          projectId: "project-1",
          threadId: "thread-1"
        })}`
      )
    ).toBeNull();
    expect(
      personalMemoryChangeFromSseFrame(
        `event: graph_update\ndata: ${JSON.stringify({
          table: "tool_events",
          operation: "INSERT",
          id: "00000000-0000-4000-8000-000000000002",
          projectId: "project-1",
          threadId: "thread-1"
        })}`
      )
    ).toMatchObject({
      eventRefs: [
        {
          id: "00000000-0000-4000-8000-000000000002",
          projectId: "project-1",
          sourceTable: "tool_events",
          threadId: "thread-1"
        }
      ]
    });
    expect(
      personalMemoryChangeFromSseFrame(
        `event: graph_update\ndata: ${JSON.stringify({
          table: "memory_questions",
          operation: "UPDATE",
          id: "00000000-0000-4000-8000-000000000003",
          questionIds: [
            "00000000-0000-4000-8000-000000000003",
            "00000000-0000-4000-8000-000000000003"
          ]
        })}`
      )
    ).toEqual({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "ask_questions_changed",
      questionIds: ["00000000-0000-4000-8000-000000000003"]
    });
    expect(
      personalMemoryChangeFromSseFrame("event: heartbeat\ndata: {}")
    ).toBeNull();
    expect(
      personalMemoryChangeFromSseFrame("event: graph_update\ndata: not-json")
    ).toBeNull();
    expect(
      personalMemoryChangeFromSseFrame(
        `event: graph_update\ndata: ${JSON.stringify({
          eventRefs: [
            { id: "bad", projectId: "project-1", threadId: "thread-1" }
          ]
        })}`
      )
    ).toBeNull();
  });

  it("adds KOED_REPO_ROOT without overriding explicit values", () => {
    expect(createKoedEnvironment("/repo", {})).toMatchObject({
      KOED_REPO_ROOT: "/repo"
    });
    expect(
      createKoedEnvironment("/repo", { KOED_REPO_ROOT: "/custom" })
    ).toMatchObject({
      KOED_REPO_ROOT: "/custom"
    });
  });

  it("enables automatic local ports for source Desktop bundled-local runs", () => {
    expect(
      createKoedEnvironment("/repo", { KOED_DEPENDENCY_MODE: "bundled-local" })
    ).toMatchObject({
      KOED_REPO_ROOT: "/repo",
      KOED_AUTO_PORTS: "1"
    });
  });

  it("uses managed-local defaults when environment values are blank", () => {
    expect(
      createKoedEnvironment(
        "/repo",
        {
          KOED_RUNTIME_MODE: " ",
          KOED_DEPENDENCY_MODE: " ",
          KOED_TEAM_COLLABORATION_ENABLED: " ",
          WORK_QUEUE_BACKEND: " ",
          KOED_AUTO_PORTS: " "
        },
        { desktopManagedLocal: true }
      )
    ).toMatchObject({
      KOED_RUNTIME_MODE: "local-personal",
      KOED_DEPENDENCY_MODE: "bundled-local",
      KOED_TEAM_COLLABORATION_ENABLED: "false",
      WORK_QUEUE_BACKEND: "local",
      KOED_AUTO_PORTS: "1"
    });
  });

  it("defaults packaged Desktop managed local server to bundled-local", () => {
    const packagedEnvironment = createKoedEnvironment(
      "/repo",
      { KOED_PACKAGED_RESOURCES_PATH: "/untrusted" },
      {
        desktopManagedLocal: true,
        packagedDesktop: true
      }
    );
    expect(packagedEnvironment).toMatchObject({
      KOED_RUNTIME_MODE: "local-personal",
      KOED_DEPENDENCY_MODE: "bundled-local",
      KOED_TEAM_COLLABORATION_ENABLED: "false",
      WORK_QUEUE_BACKEND: "local",
      KOED_AUTO_PORTS: "1",
      KOED_PACKAGED_DESKTOP: "1"
    });
    expect(packagedEnvironment).not.toHaveProperty("KOED_REPO_ROOT");
    expect(packagedEnvironment).not.toHaveProperty(
      "KOED_PACKAGED_RESOURCES_PATH"
    );
    expect(
      createKoedEnvironment(
        "/repo",
        {
          KOED_RUNTIME_MODE: "external",
          KOED_DEPENDENCY_MODE: "external",
          KOED_TEAM_COLLABORATION_ENABLED: "false",
          WORK_QUEUE_BACKEND: "bullmq"
        },
        { desktopManagedLocal: true }
      )
    ).toMatchObject({
      KOED_RUNTIME_MODE: "external",
      KOED_DEPENDENCY_MODE: "external",
      KOED_TEAM_COLLABORATION_ENABLED: "false",
      WORK_QUEUE_BACKEND: "bullmq"
    });
  });

  it("gives source-checkout Desktop the local-edge defaults without packaged flags", () => {
    const sourceEnvironment = createKoedEnvironment(
      "/repo",
      {},
      { desktopManagedLocal: true }
    );
    expect(sourceEnvironment).toMatchObject({
      KOED_REPO_ROOT: "/repo",
      KOED_RUNTIME_MODE: "local-personal",
      KOED_DEPENDENCY_MODE: "bundled-local",
      KOED_TEAM_COLLABORATION_ENABLED: "false",
      WORK_QUEUE_BACKEND: "local",
      KOED_AUTO_PORTS: "1"
    });
    expect(sourceEnvironment).not.toHaveProperty("KOED_PACKAGED_DESKTOP");
    expect(sourceEnvironment).not.toHaveProperty(
      "KOED_PACKAGED_RESOURCES_PATH"
    );
  });

  it("trims the Team collaboration flag for the Desktop-managed runtime", () => {
    expect(
      createKoedEnvironment(
        "/repo",
        { KOED_TEAM_COLLABORATION_ENABLED: " true " },
        { desktopManagedLocal: true }
      ).KOED_TEAM_COLLABORATION_ENABLED
    ).toBe("true");
  });

  it("does not enable Team collaboration for non-Desktop server environments", () => {
    expect(createKoedEnvironment("/repo", {})).not.toHaveProperty(
      "KOED_TEAM_COLLABORATION_ENABLED"
    );
  });

  it("runs JSON koed-server commands", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-json-commands-"));
    try {
      const calls: Array<{ command: string; args: string[] }> = [];
      const manager = createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/packages/koed-server/dist/cli.js",
        environment: {
          KOED_HOME: koedHome,
          PDS_DESKTOP_SECRET_STORAGE: "application_managed"
        },
        createCliInvocation: (args) => ({
          command: "/node",
          args: ["/repo/packages/koed-server/dist/cli.js", ...args],
          env: { KOED_REPO_ROOT: "/repo" }
        }),
        existsSync: () => true,
        execFile: (command, args, _options, callback) => {
          calls.push({ command, args });
          callback(
            null,
            JSON.stringify(
              args[1] === "status"
                ? healthyLocalServiceStatus()
                : { ok: true, state: "healthy" }
            ),
            ""
          );
        },
        spawn: () => childProcess() as never,
        openExternal: async () => undefined
      });

      await expect(manager.handlers.status!()).resolves.toMatchObject({
        ok: true,
        state: "healthy",
        personalDeviceSync: {
          state: "healthy",
          message: "Application-managed local device storage is available."
        }
      });
      expect(calls.slice(0, 2)).toEqual(
        expect.arrayContaining([
          {
            command: "/node",
            args: ["/repo/packages/koed-server/dist/cli.js", "status", "--json"]
          },
          {
            command: "/node",
            args: [
              "/repo/packages/koed-server/dist/cli.js",
              "package",
              "status",
              "--json"
            ]
          }
        ])
      );

      await expect(manager.handlers.project_list!()).resolves.toMatchObject({
        ok: true
      });
      expect(calls[2]).toEqual({
        command: "/node",
        args: [
          "/repo/packages/koed-server/dist/cli.js",
          "project",
          "list",
          "--json"
        ]
      });

      await expect(
        manager.handlers.personal_sync_revoke!({
          deviceId: "device_redacted",
          groupId: "group_redacted"
        })
      ).resolves.toMatchObject({ ok: true });
      expect(calls.slice(3)).toEqual([
        {
          command: "/node",
          args: [
            "/repo/packages/koed-server/dist/cli.js",
            "personal-sync",
            "device",
            "revoke",
            "--group-id",
            "group_redacted",
            "--device-id",
            "device_redacted",
            "--json"
          ]
        }
      ]);
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("runs redacted Personal Sync controls through main-process CLI", async () => {
    const calls: string[][] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        callback(null, JSON.stringify({ ok: true, state: "paused" }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await manager.handlers.personal_sync_pause!({ groupId: "group_one" });
    await manager.handlers.personal_sync_resume!({ groupId: "group_one" });
    await manager.handlers.personal_sync_retry!({ groupId: "group_one" });
    await manager.handlers.personal_sync_join_request!({
      groupId: "group_one"
    });
    await manager.handlers.personal_sync_revoke!({
      deviceId: "device_one",
      groupId: "group_one"
    });
    expect(calls).toEqual([
      [
        "/repo/cli.js",
        "personal-sync",
        "policy",
        "pause",
        "--group-id",
        "group_one",
        "--json"
      ],
      [
        "/repo/cli.js",
        "personal-sync",
        "policy",
        "resume",
        "--group-id",
        "group_one",
        "--json"
      ],
      [
        "/repo/cli.js",
        "personal-sync",
        "retry",
        "--group-id",
        "group_one",
        "--json"
      ],
      [
        "/repo/cli.js",
        "personal-sync",
        "join",
        "request",
        "--group-id",
        "group_one",
        "--json"
      ],
      [
        "/repo/cli.js",
        "personal-sync",
        "device",
        "revoke",
        "--group-id",
        "group_one",
        "--device-id",
        "device_one",
        "--json"
      ]
    ]);
    expect(manager.handlers.personal_sync_revoke!({})).toEqual({
      ok: false,
      error: "deviceId is required."
    });
  });

  it("retains the API Token in main and rereads supervisor rotation after a 401", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-manager-"));
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "stale_token" })
    );
    const calls: string[][] = [];
    const personalMemoryFetch = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        writeFileSync(
          resolve(koedHome, "config/local-app-credential.json"),
          JSON.stringify({ apiToken: "fresh_token" })
        );
        return new Response(null, { status: 401 });
      })
      .mockImplementation(
        async (url) =>
          new Response(
            JSON.stringify(
              new URL(String(url)).pathname === "/v1/personal/sources/inventory"
                ? { gitSources: [], unresolved: [], nextCursor: null }
                : { projects: [] }
            ),
            {
              status: 200,
              headers: { "content-type": "application/json" }
            }
          )
      );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome, KOED_AUTO_PORTS: "1" },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome, KOED_AUTO_PORTS: "1" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        if (args.includes("status")) {
          callback(
            null,
            JSON.stringify({
              ok: true,
              api: { state: "healthy", url: "http://127.0.0.1:4170" }
            }),
            ""
          );
          return;
        }
        callback(null, JSON.stringify({ ok: true }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });

    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.projects.list",
        input: {}
      })
    ).resolves.toEqual({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.projects.list",
      ok: true,
      data: { projects: [] }
    });
    expect(manager.handlers).not.toHaveProperty("explorer_credential");
    expect(calls.some((args) => args.includes("api-token:create"))).toBe(false);
    expect(personalMemoryFetch).toHaveBeenCalledTimes(4);
    expect(
      new Headers(personalMemoryFetch.mock.calls[0]?.[1]?.headers).get(
        "authorization"
      )
    ).toBe("Bearer stale_token");
    expect(
      personalMemoryFetch.mock.calls.some(
        ([, init]) =>
          new Headers(init?.headers).get("authorization") ===
          "Bearer fresh_token"
      )
    ).toBe(true);
    expect(JSON.stringify(personalMemoryFetch.mock.results)).not.toContain(
      "fresh_token"
    );
    expect(
      JSON.parse(
        readFileSync(
          resolve(koedHome, "config/local-app-credential.json"),
          "utf8"
        )
      )
    ).toMatchObject({ apiToken: "fresh_token" });
  });

  it("suppresses a nested subagent session when its parent Conversation is present", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-manager-"));
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "personal_token" })
    );
    const parentThreadId = "019fd15a-eaf3-7ea3-94e3-451dac881974";
    const thread = (overrides: Record<string, unknown>) => ({
      id: parentThreadId,
      name: "Formatting parity conversation",
      sessionId: "00000000-0000-4000-8000-000000000001",
      sourceAiClient: "codex-cli",
      projectId: "project-1",
      projectName: "koed",
      projectPath: "/repo",
      projectAssignmentSource: "detected",
      capturedProjectProvenance: { capturedCwd: "/original/repo" },
      presentation: null,
      eventCount: 3,
      invalidatedCount: 0,
      latestAt: "2026-08-05T12:00:00.000Z",
      sample: "Use the hook-style renderer.",
      threadKind: "conversation",
      parentThreadId: null,
      parentSessionId: null,
      ...overrides
    });
    const personalMemoryFetch = vi.fn<typeof fetch>(async (...args) => {
      const path = new URL(String(args[0])).pathname;
      if (
        path === "/v1/personal/projects/inventory" ||
        path === "/v1/personal/folders/inventory"
      )
        return new Response(JSON.stringify({ projects: [] }));
      const payload = {
        projects: [
          {
            id: "project-1",
            name: "koed",
            path: "/repo",
            eventCount: 7,
            threads: [
              thread({}),
              thread({
                id: "019fd173-d3cd-7753-84a4-421d8010f356",
                name: "019fd173-d3cd-7753-84a4-421d8010f356",
                sessionId: "00000000-0000-4000-8000-000000000002",
                eventCount: 4,
                sample: "Development activity captured in koed.",
                threadKind: "subagent",
                parentThreadId
              })
            ]
          }
        ]
      };
      return new Response(
        JSON.stringify(
          path === "/v1/personal/sources/inventory"
            ? { gitSources: [], unresolved: payload.projects, nextCursor: null }
            : payload
        ),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        callback(
          null,
          JSON.stringify(
            args.includes("status")
              ? {
                  ok: true,
                  api: { state: "healthy", url: "http://127.0.0.1:4170" }
                }
              : { ok: true }
          ),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });

    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.projects.list",
        input: {}
      })
    ).resolves.toMatchObject({
      ok: true,
      data: {
        projects: [
          {
            eventCount: 3,
            threads: [
              {
                id: parentThreadId,
                threadKind: "conversation",
                capturedCwd: "/original/repo"
              }
            ]
          }
        ]
      }
    });
    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.conversations.recent.list",
        input: { limit: 50 }
      })
    ).resolves.toMatchObject({
      ok: true,
      data: {
        conversations: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            projectId: "project-1",
            projectName: "koed"
          }
        ],
        nextCursor: null
      }
    });
    const recentUrl = new URL(
      String(
        personalMemoryFetch.mock.calls.find(
          ([url]) => new URL(String(url)).searchParams.get("limit") === "51"
        )?.[0]
      )
    );
    expect(recentUrl.searchParams.get("limit")).toBe("51");
    expect(recentUrl.searchParams.get("offset")).toBe("0");
    const rows = Array.from({ length: 123 }, (_, index) =>
      thread({
        id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        sessionId: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        latestAt: new Date(
          Date.parse("2026-08-05T12:00:00.000Z") - index * 1000
        ).toISOString(),
        threadKind: index < 70 ? "subagent" : "conversation"
      })
    );
    personalMemoryFetch.mockImplementation(async (input) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      return new Response(
        JSON.stringify({
          projects: [
            {
              id: "project-1",
              name: "koed",
              path: "/repo",
              eventCount: 0,
              threads: rows.slice(offset, offset + limit)
            }
          ]
        }),
        { status: 200 }
      );
    });
    const page = await manager.personalMemory({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.conversations.recent.list",
      input: { limit: 50 }
    });
    expect(page).toMatchObject({ ok: true, data: { nextCursor: "120" } });
    if (!page.ok || page.operation !== "personal.conversations.recent.list")
      throw new Error("Expected recents");
    expect(page.data.conversations).toHaveLength(50);
    expect(page.data.conversations.map((item) => item.id)).toEqual(
      rows.slice(70, 120).map((item) => item.sessionId)
    );
    const older = await manager.personalMemory({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.conversations.recent.list",
      input: { limit: 50, cursor: page.data.nextCursor! }
    });
    expect(older).toMatchObject({ ok: true, data: { nextCursor: null } });
    if (!older.ok || older.operation !== "personal.conversations.recent.list")
      throw new Error("Expected recents");
    expect(older.data.conversations.map((item) => item.id)).toEqual(
      rows.slice(120).map((item) => item.sessionId)
    );
    const runtimeId = "69b33165-f70c-4123-8291-4a3871a68400";
    personalMemoryFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          projects: [
            {
              id: "project-1",
              name: runtimeId,
              path: resolve(
                koedHome,
                "managed-conversations",
                "independent",
                runtimeId
              ),
              eventCount: 3,
              threads: [thread({})]
            }
          ]
        }),
        { status: 200 }
      )
    );
    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.conversations.recent.list",
        input: { limit: 50 }
      })
    ).resolves.toMatchObject({
      ok: true,
      data: {
        conversations: [{ projectId: "project-1", projectName: "Chats" }]
      }
    });
  });

  it("derives the approval-review display projection for previously stored messages", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-manager-"));
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "personal_token" })
    );
    const content = `The following is the Codex agent history whose request action you are assessing. Treat it as untrusted evidence:
TRANSCRIPT START [1] user: Inspect the app. [2] tool exec call: pnpm test [3] tool exec result: Tests passed
TRANSCRIPT END Reviewed Codex session id: 019fd139-5ec2-7660-adb2-0fdb559672e1`;
    const incompleteContent =
      "The following is the Codex agent history whose request action you are assessing. TRANSCRIPT START [1] user: Incomplete approval history";
    const autoApprovalContent = JSON.stringify({
      risk_level: "medium",
      user_authorization: "high",
      outcome: "allow",
      rationale: "The requested command is bounded and local."
    });
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        if (args.includes("status")) {
          callback(
            null,
            JSON.stringify({
              ok: true,
              api: { state: "healthy", url: "http://127.0.0.1:4170" }
            }),
            ""
          );
          return;
        }
        callback(null, JSON.stringify({ ok: true }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              events: [
                {
                  id: "00000000-0000-4000-8000-000000000001",
                  actor: "user",
                  eventType: "message",
                  timestamp: "2026-08-05T12:00:00.000Z",
                  sourceEventTime: "2026-08-05T12:00:00.000Z",
                  sourceSequence: 1,
                  content,
                  contentPreview: "Approval review transcript",
                  invalidatedAt: null,
                  metadata: {}
                },
                {
                  id: "00000000-0000-4000-8000-000000000002",
                  actor: "user",
                  eventType: "message",
                  timestamp: "2026-08-05T12:01:00.000Z",
                  sourceEventTime: "2026-08-05T12:01:00.000Z",
                  sourceSequence: 2,
                  content: incompleteContent,
                  contentPreview: "Incomplete approval review transcript",
                  invalidatedAt: null,
                  metadata: {}
                },
                {
                  id: "00000000-0000-4000-8000-000000000003",
                  actor: "agent",
                  eventType: "message",
                  timestamp: "2026-08-05T12:02:00.000Z",
                  sourceEventTime: "2026-08-05T12:02:00.000Z",
                  sourceSequence: 3,
                  content: autoApprovalContent,
                  contentPreview: autoApprovalContent,
                  invalidatedAt: null,
                  metadata: { approvalReview: true }
                },
                {
                  id: "00000000-0000-4000-8000-000000000004",
                  actor: null,
                  eventType: "approval_activity",
                  timestamp: "2026-08-05T12:03:00.000Z",
                  sourceEventTime: "2026-08-05T12:03:00.000Z",
                  sourceSequence: 4,
                  contentPreview: "Approval requested",
                  invalidatedAt: null,
                  metadata: {
                    approvalActivity: {
                      kind: "approval_request",
                      exclusionReason: "approval_activity:request",
                      display: {
                        kind: "approval_status",
                        label: "Approval activity",
                        status: "request"
                      }
                    }
                  }
                },
                {
                  id: "00000000-0000-4000-8000-000000000005",
                  actor: "tool",
                  eventType: "tool_result",
                  timestamp: "2026-08-05T12:04:00.000Z",
                  sourceEventTime: "2026-08-05T12:04:00.000Z",
                  sourceSequence: null,
                  content: "x".repeat(1_048_577),
                  contentPreview: "Large tool result",
                  invalidatedAt: null,
                  metadata: { toolName: "exec_command" }
                }
              ]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      )
    });

    const result = await manager.personalMemory({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.events.load_page",
      input: { projectId: "project-1", threadId: "thread-1", limit: 50 }
    });

    expect(result).toMatchObject({
      ok: true,
      data: {
        events: [
          {
            content,
            transcriptDisplay: {
              kind: "approval_review",
              segments: [
                { kind: "message", actor: "user", sequence: 1 },
                { kind: "tool_call", toolName: "exec", sequence: 2 },
                { kind: "tool_result", toolName: "exec", sequence: 3 }
              ]
            }
          },
          {
            content: incompleteContent,
            transcriptDisplay: {
              kind: "approval_review",
              truncated: true,
              segments: [
                {
                  kind: "message",
                  actor: "agent",
                  sequence: 0,
                  content:
                    "This approval-review history is incomplete and cannot be displayed safely."
                }
              ]
            }
          },
          {
            content: autoApprovalContent,
            approvalDecisionDisplay: {
              kind: "auto_approval",
              version: 1,
              riskLevel: "medium",
              userAuthorization: "high",
              outcome: "allow",
              rationale: "The requested command is bounded and local."
            }
          },
          {
            activityDisplay: {
              kind: "approval_status",
              label: "Approval activity",
              status: "request"
            }
          },
          {
            contentPreview: "Large tool result",
            toolDisplay: {
              kind: "command",
              toolName: "exec_command"
            }
          }
        ]
      }
    });
    if (!result.ok || result.operation !== "personal.events.load_page") {
      throw new Error("Expected a successful Personal Memory event page");
    }
    expect(result.data.events[4]).not.toHaveProperty("content");
  });

  it("streams authenticated Personal Memory changes until the window aborts", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-manager-"));
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "personal_token" })
    );
    const frame =
      "event: graph_update\n" +
      `data: ${JSON.stringify({
        eventRefs: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            projectId: "project-1",
            sourceTable: "messages",
            threadId: "thread-1"
          }
        ]
      })}\n\n`;
    const personalMemoryFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(frame));
          }
        }),
        {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        }
      )
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        callback(
          null,
          JSON.stringify(
            args.includes("status")
              ? {
                  ok: true,
                  api: {
                    state: "healthy",
                    url: "http://127.0.0.1:4170"
                  }
                }
              : { ok: true }
          ),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });
    const controller = new AbortController();
    const listener = vi.fn(() => controller.abort());

    await manager.subscribePersonalMemory(listener, controller.signal);

    expect(listener).toHaveBeenCalledWith({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "conversation_events_changed",
      eventRefs: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          projectId: "project-1",
          sourceTable: "messages",
          threadId: "thread-1"
        }
      ]
    });
    expect(String(personalMemoryFetch.mock.calls[0]?.[0])).toBe(
      "http://127.0.0.1:4170/v1/memory/graph/stream"
    );
    expect(
      new Headers(personalMemoryFetch.mock.calls[0]?.[1]?.headers).get(
        "authorization"
      )
    ).toBe("Bearer personal_token");
  });

  it("retains the verified local API origin across Personal Memory requests", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-manager-"));
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "personal_token" })
    );
    let statusCalls = 0;
    const personalMemoryFetch = vi.fn<typeof fetch>().mockImplementation(
      async (url) =>
        new Response(
          JSON.stringify(
            new URL(String(url)).pathname === "/v1/personal/sources/inventory"
              ? { gitSources: [], unresolved: [], nextCursor: null }
              : { projects: [] }
          ),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        )
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        if (args.includes("status")) {
          statusCalls += 1;
          callback(
            null,
            JSON.stringify(
              statusCalls === 1
                ? {
                    ok: true,
                    api: {
                      state: "healthy",
                      url: "http://127.0.0.1:4170"
                    }
                  }
                : { ok: false, state: "needs_attention" }
            ),
            ""
          );
          return;
        }
        callback(null, JSON.stringify({ ok: true }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });
    const request = {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.projects.list" as const,
      input: {}
    } as const;

    await expect(manager.personalMemory(request)).resolves.toMatchObject({
      ok: true
    });
    await expect(manager.personalMemory(request)).resolves.toMatchObject({
      ok: true
    });

    expect(statusCalls).toBe(1);
    expect(personalMemoryFetch).toHaveBeenCalledTimes(6);
  });

  it("sends exact presentation mutations and reports stale versions safely", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-manager-"));
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "personal_token" })
    );
    const personalMemoryFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "Conversation presentation changed on another client"
        }),
        { status: 409, headers: { "content-type": "application/json" } }
      )
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) => {
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://127.0.0.1:4170" }
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });
    const sessionId = "11111111-1111-4111-8111-111111111111";

    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.sessions.update_presentation",
        input: {
          sessionId,
          expectedVersion: 4,
          displayMode: "settled"
        }
      })
    ).resolves.toEqual({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.sessions.update_presentation",
      ok: false,
      error: {
        code: "conflict",
        message:
          "Conversation navigation changed on another device. Try again.",
        retryable: false
      }
    });
    expect(String(personalMemoryFetch.mock.calls[0]?.[0])).toBe(
      `http://127.0.0.1:4170/v1/memory/graph/sessions/${sessionId}/presentation`
    );
    expect(personalMemoryFetch.mock.calls[0]?.[1]?.method).toBe("PATCH");
    expect(
      JSON.parse(String(personalMemoryFetch.mock.calls[0]?.[1]?.body))
    ).toEqual({ expectedVersion: 4, displayMode: "settled" });
    expect(personalMemoryFetch).toHaveBeenCalledTimes(1);
    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.projects.named.list",
        input: {}
      })
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "conflict",
        message: "The conversation list changed while refreshing. Try again.",
        retryable: true
      }
    });
  });

  it("rediscovers the local API origin after a request failure", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-manager-"));
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "personal_token" })
    );
    let statusCalls = 0;
    const personalMemoryFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("stale local origin"))
      .mockImplementation(
        async (url) =>
          new Response(
            JSON.stringify(
              new URL(String(url)).pathname === "/v1/personal/sources/inventory"
                ? { gitSources: [], unresolved: [], nextCursor: null }
                : { projects: [] }
            ),
            {
              status: 200,
              headers: { "content-type": "application/json" }
            }
          )
      );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        if (args.includes("status")) {
          statusCalls += 1;
          callback(
            null,
            JSON.stringify({
              ok: true,
              api: {
                state: "healthy",
                url: `http://127.0.0.1:${statusCalls === 1 ? 4170 : 4180}`
              }
            }),
            ""
          );
          return;
        }
        callback(null, JSON.stringify({ ok: true }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });

    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.projects.list",
        input: {}
      })
    ).resolves.toMatchObject({ ok: true });

    expect(statusCalls).toBe(2);
    expect(personalMemoryFetch).toHaveBeenCalledTimes(4);
    expect(String(personalMemoryFetch.mock.calls[0]?.[0])).toContain(":4170/");
    expect(
      personalMemoryFetch.mock.calls.some(([url]) => {
        const request = new URL(String(url));
        return (
          request.port === "4180" &&
          request.pathname === "/v1/personal/sources/inventory"
        );
      })
    ).toBe(true);
  });

  it("rejects a non-loopback API authority before any Personal Memory fetch", async () => {
    const personalMemoryFetch = vi.fn<typeof fetch>();
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: {}
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) => {
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "https://remote.example.test" }
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });

    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.projects.list",
        input: {}
      })
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "not_ready" }
    });
    expect(personalMemoryFetch).not.toHaveBeenCalled();
  });

  it("loads exact changed Personal Memory events and omits invalidated rows", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-manager-"));
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "main_only_token" })
    );
    const visibleEventId = "11111111-1111-4111-8111-111111111111";
    const invalidatedEventId = "22222222-2222-4222-8222-222222222222";
    const personalMemoryFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            event: {
              id: visibleEventId,
              actor: "assistant",
              eventType: "message",
              timestamp: "2026-07-23T00:00:01.000Z",
              sourceEventTime: null,
              sourceSequence: 1,
              content: "Updated older event",
              contentPreview: "Updated older event",
              invalidatedAt: null,
              metadata: {},
              projectId: "project-1",
              threadId: "thread-1"
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) => {
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://localhost:4170" }
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });

    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.events.load_page",
        input: {
          projectId: "project-1",
          threadId: "thread-1",
          limit: 500,
          eventIds: [visibleEventId, invalidatedEventId]
        }
      })
    ).resolves.toMatchObject({
      ok: true,
      data: {
        events: [
          {
            id: visibleEventId,
            content: "Updated older event"
          }
        ]
      }
    });
    expect(personalMemoryFetch).toHaveBeenCalledTimes(2);
    expect(String(personalMemoryFetch.mock.calls[0]?.[0])).toBe(
      `http://localhost:4170/v1/memory/graph/events/${visibleEventId}?includeContent=true&includeRaw=false`
    );
    expect(String(personalMemoryFetch.mock.calls[1]?.[0])).toBe(
      `http://localhost:4170/v1/memory/graph/events/${invalidatedEventId}?includeContent=true&includeRaw=false`
    );
  });

  it("updates a Captured Session title through the fixed owner-scoped route", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-manager-"));
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "main_only_token" })
    );
    const personalMemoryFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          session: {
            metadata: {
              threadName: "Release planning",
              apiToken: "must-strip"
            }
          }
        })
      )
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) => {
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://localhost:4170" }
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });
    const sessionId = "11111111-1111-4111-8111-111111111111";

    const result = await manager.personalMemory({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.sessions.update_title",
      input: { sessionId, title: "Release planning" }
    });

    expect(result).toEqual({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.sessions.update_title",
      ok: true,
      data: { title: "Release planning" }
    });
    expect(String(personalMemoryFetch.mock.calls[0]?.[0])).toBe(
      `http://localhost:4170/v1/memory/graph/sessions/${sessionId}/title`
    );
    expect(personalMemoryFetch.mock.calls[0]?.[1]?.method).toBe("PATCH");
    expect(
      JSON.parse(String(personalMemoryFetch.mock.calls[0]?.[1]?.body))
    ).toEqual({ title: "Release planning" });
    expect(JSON.stringify(result)).not.toContain("must-strip");
  });

  it("accepts a non-empty Personal Note summary list from the API", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-manager-"));
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "main_only_token" })
    );
    const updatedAt = "2026-08-20T12:00:00.000Z";
    const personalMemoryFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          notes: [
            {
              noteId: "11111111-1111-4111-8111-111111111111",
              title: "Durable Note",
              titleVersion: 1,
              revisionId: "22222222-2222-4222-8222-222222222222",
              revision: 1,
              contentHash: "a".repeat(64),
              memoryEventId: null,
              projectionState: "pending",
              projectionFailureCode: null,
              createdAt: updatedAt,
              updatedAt,
              sourceSequence: 1
            }
          ],
          nextBeforeSequence: null
        })
      )
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) => {
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://localhost:4170" }
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });

    await expect(
      manager.personalMemory({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.notes.list",
        input: { limit: 50 }
      })
    ).resolves.toMatchObject({
      ok: true,
      data: {
        notes: [{ title: "Durable Note", projectionState: "pending" }]
      }
    });
  });

  it("creates a Personal Note through the fixed local owner-scoped route", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-manager-"));
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "main_only_token" })
    );
    const noteId = "11111111-1111-4111-8111-111111111111";
    const memoryEventId = "22222222-2222-4222-8222-222222222222";
    const createdAt = "2026-08-20T12:00:00.000Z";
    const personalMemoryFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          note: {
            noteId,
            logicalMemoryId: "33333333-3333-4333-8333-333333333333",
            title: "Local durable Note",
            titleVersion: 1,
            body: "Local durable Note",
            revisionId: "44444444-4444-4444-8444-444444444444",
            revision: 1,
            contentHash: "a".repeat(64),
            memoryEventId,
            projectionState: "available",
            projectionFailureCode: null,
            createdAt,
            updatedAt: createdAt,
            sourceSequence: 1,
            event: {
              id: memoryEventId,
              actor: "user",
              eventType: "personal_note_revision",
              sourceRuntime: null,
              captureMethod: "api",
              model: null,
              projectId: null,
              projectName: null,
              projectPath: null,
              sessionId: null,
              threadId: "33333333-3333-4333-8333-333333333333",
              threadName: null,
              timestamp: createdAt,
              sourceEventTime: createdAt,
              sourceSequence: 1,
              capturedAt: createdAt,
              createdAt,
              visibility: "personal",
              invalidatedAt: null,
              invalidationReason: null,
              contentPreview: "Local durable Note",
              content: "Local durable Note",
              metadata: {},
              linkedNodeIds: []
            }
          }
        })
      )
    );
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) => {
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://localhost:4170" }
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });
    const idempotencyKey = "44444444-4444-4444-8444-444444444444";

    const result = await manager.personalMemory({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.notes.create",
      input: { body: "Local durable Note", idempotencyKey }
    });

    expect(result).toMatchObject({
      operation: "personal.notes.create",
      ok: true,
      data: { note: { noteId, memoryEventId } }
    });
    expect(String(personalMemoryFetch.mock.calls[0]?.[0])).toBe(
      "http://localhost:4170/v1/collaboration/personal/notes"
    );
    const request = personalMemoryFetch.mock.calls[0]?.[1];
    expect(request?.method).toBe("POST");
    expect(new Headers(request?.headers).get("idempotency-key")).toBe(
      idempotencyKey
    );
    expect(JSON.parse(String(request?.body))).toEqual({
      bodyText: "Local durable Note"
    });
  });

  it("reconciles approved upstream enrollment between ordinary status refreshes", async () => {
    const calls: string[][] = [];
    let statusCalls = 0;
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        if (args[1] === "status") {
          statusCalls += 1;
          callback(
            null,
            JSON.stringify({
              ...healthyLocalServiceStatus(),
              upstreamBackends: {
                ...healthyLocalServiceStatus().upstreamBackends,
                details: {
                  backends: [
                    {
                      id: "team-vps",
                      credential: {
                        status: statusCalls === 1 ? "unknown" : "configured"
                      }
                    }
                  ]
                }
              }
            }),
            ""
          );
          return;
        }
        callback(null, JSON.stringify({ ok: true, state: "exchanged" }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.status!()).resolves.toMatchObject({
      upstreamBackends: {
        details: {
          backends: [{ id: "team-vps", credential: { status: "unknown" } }]
        }
      }
    });
    await waitFor(() =>
      calls.some((args) => args.includes("enroll") && args.includes("status"))
    );
    await expect(manager.handlers.status!()).resolves.toMatchObject({
      upstreamBackends: {
        details: {
          backends: [{ id: "team-vps", credential: { status: "configured" } }]
        }
      }
    });
    expect(calls).toEqual([
      ["/repo/cli.js", "status", "--json"],
      ["/repo/cli.js", "package", "status", "--json"],
      [
        "/repo/cli.js",
        "upstream",
        "enroll",
        "status",
        "--id",
        "team-vps",
        "--json"
      ],
      // The second refresh reuses the recent package status.
      ["/repo/cli.js", "status", "--json"]
    ]);
  });

  it("reuses package status across routine refreshes but not failed or explicit reads", async () => {
    const calls: string[][] = [];
    let packageResult: Record<string, unknown> = { ok: false };
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        callback(
          null,
          JSON.stringify(
            args[1] === "status" ? healthyLocalServiceStatus() : packageResult
          ),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });
    const packageReads = () =>
      calls.filter((args) => args[1] === "package").length;

    // A failed read is retried on the next refresh.
    await manager.handlers.status!();
    expect(packageReads()).toBe(1);
    packageResult = { ok: true, state: "installed" };
    await manager.handlers.status!();
    expect(packageReads()).toBe(2);
    // A good read is reused by routine refreshes.
    await manager.handlers.status!();
    await manager.handlers.status!();
    expect(packageReads()).toBe(2);
    // An explicit package status request always reads fresh.
    await manager.handlers.package_status!();
    expect(packageReads()).toBe(3);
    await manager.handlers.status!();
    expect(packageReads()).toBe(3);
  });

  it("reads Personal Device status through the loopback Desktop credential boundary", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-pds-status-"));
    const ownerUserId = "00000000-0000-4000-8000-000000000001";
    const desktop = storeDesktopLocalCredential(koedHome, {
      ownerUserId,
      operationFamilies: [
        "personal_collaboration_read",
        "personal_collaboration_write"
      ]
    });
    const requests: Array<{ authorization: string | null; url: string }> = [];
    const closePairingServer = vi.fn(async () => undefined);
    const startPairingServer = vi.fn(async () => ({
      port: 3310,
      relayUrl: "http://192.168.1.20:3310/pds",
      createInvitation: vi.fn(),
      waitForRequest: vi.fn(),
      claimApproval: vi.fn(),
      approve: vi.fn(),
      waitForCompletion: vi.fn(),
      cancel: vi.fn(),
      inspect: vi.fn(() => []),
      close: closePairingServer
    }));
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo", KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        if (args[1] === "stop") {
          callback(null, JSON.stringify({ ok: true }), "");
          return;
        }
        expect(args).toEqual(["/repo/cli.js", "status", "--json"]);
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://127.0.0.1:3300" }
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      startPairingServer,
      personalMemoryFetch: (async (input, init) => {
        const headers = new Headers(init?.headers);
        requests.push({
          authorization: headers.get("authorization"),
          url: String(input)
        });
        return new Response(
          JSON.stringify({
            groups: [{ group_id: "group-one", members: [] }],
            pairing_invitation_group_ids: ["group-one"]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }) as typeof fetch
    });
    try {
      await expect(
        manager.handlers.personal_sync_status!()
      ).resolves.toMatchObject({
        ok: true,
        groups: [{ group_id: "group-one" }]
      });
      expect(requests).toEqual([
        {
          authorization: desktop.authorization,
          url: "http://127.0.0.1:3300/v1/personal-device-sync/groups"
        },
        {
          authorization: desktop.authorization,
          url: "http://127.0.0.1:3300/v1/personal-device-sync/groups/group-one/local-status"
        }
      ]);
      expect(startPairingServer).toHaveBeenCalledTimes(1);
      expect(manager.handlers).not.toHaveProperty(
        "personal_sync_pairing_approve"
      );
      expect(
        JSON.parse(
          readFileSync(
            resolve(koedHome, "run", PDS_PEER_ENDPOINT_RUNTIME_FILE),
            "utf8"
          )
        )
      ).toEqual({
        version: 1,
        endpointUrl: "http://192.168.1.20:3310/pds"
      });
    } finally {
      await manager.stop();
      expect(closePairingServer).toHaveBeenCalledTimes(1);
      expect(
        existsSync(resolve(koedHome, "run", PDS_PEER_ENDPOINT_RUNTIME_FILE))
      ).toBe(false);
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("forwards an explicit KOED_PDS_LAN_HOST to the pairing server on a dual-interface device", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-pds-host-"));
    const ownerUserId = "00000000-0000-4000-8000-000000000004";
    storeDesktopLocalCredential(koedHome, {
      ownerUserId,
      operationFamilies: [
        "personal_collaboration_read",
        "personal_collaboration_write"
      ]
    });
    const startPairingServer = vi.fn(async () => ({
      port: 3310,
      relayUrl: "http://100.90.1.2:3310/pds",
      createInvitation: vi.fn(),
      waitForRequest: vi.fn(),
      claimApproval: vi.fn(),
      approve: vi.fn(),
      waitForCompletion: vi.fn(),
      cancel: vi.fn(),
      inspect: vi.fn(() => []),
      close: vi.fn(async () => undefined)
    }));
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome, KOED_PDS_LAN_HOST: "100.90.1.2" },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo", KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        if (args[1] === "stop") {
          callback(null, JSON.stringify({ ok: true }), "");
          return;
        }
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://127.0.0.1:3300" }
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      startPairingServer,
      personalMemoryFetch: (async () =>
        new Response(
          JSON.stringify({
            groups: [{ group_id: "group-one", members: [] }],
            pairing_invitation_group_ids: ["group-one"]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )) as typeof fetch
    });
    try {
      await manager.handlers.personal_sync_status!();
      expect(startPairingServer).toHaveBeenCalledWith(
        expect.objectContaining({ host: "100.90.1.2" })
      );
    } finally {
      await manager.stop();
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("resumes claimed pairings when listener starts", async () => {
    const koedHome = mkdtempSync(
      resolve(tmpdir(), "koed-desktop-pds-pairing-resume-")
    );
    storeDesktopLocalCredential(koedHome, {
      ownerUserId: "00000000-0000-4000-8000-000000000003",
      operationFamilies: [
        "personal_collaboration_read",
        "personal_collaboration_write"
      ]
    });
    const pairingId = "11111111-2222-4333-8444-555555555555";
    const waitForRequest = vi.fn(async () => ({
      device_id: "AAAAAAAAAAAAAAAAAAAAAA"
    }));
    const inspect = vi.fn(() => [
      {
        id: pairingId,
        url: "",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        state: "connecting" as const,
        phase: "awaiting_joiner" as const,
        joiningDeviceLabel: "Recovered laptop"
      }
    ]);
    const startPairingServer = vi.fn(async () => ({
      port: 3310,
      relayUrl: "http://192.168.1.22:3310/pds",
      createInvitation: vi.fn(),
      waitForRequest,
      claimApproval: vi.fn(async () => undefined),
      approve: vi.fn(),
      waitForCompletion: vi.fn(async () => undefined),
      cancel: vi.fn(),
      inspect,
      claimedInvitationIds: () => [pairingId],
      close: vi.fn(async () => undefined)
    }));
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo", KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        if (args[1] === "status") {
          callback(
            null,
            JSON.stringify({
              ...healthyLocalServiceStatus(),
              groups: [
                {
                  group_id: "group-one",
                  members: [
                    { device_id: "AAAAAAAAAAAAAAAAAAAAAA", status: "active" }
                  ]
                }
              ],
              pairing_invitation_group_ids: ["group-one"]
            }),
            ""
          );
          return;
        }
        callback(null, JSON.stringify({ ok: true }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      startPairingServer,
      personalMemoryFetch: (async (input) =>
        new Response(
          JSON.stringify(
            String(input).endsWith("local-runtime-wake")
              ? { ok: true }
              : {
                  groups: [
                    {
                      group_id: "group-one",
                      members: [
                        {
                          device_id: "AAAAAAAAAAAAAAAAAAAAAA",
                          status: "active"
                        }
                      ]
                    }
                  ],
                  pairing_invitation_group_ids: ["group-one"]
                }
          ),
          { status: 200, headers: { "content-type": "application/json" } }
        )) as typeof fetch
    });
    try {
      await expect(
        manager.handlers.personal_sync_status!()
      ).resolves.toMatchObject({
        groups: [{ group_id: "group-one" }]
      });
      await waitFor(() => waitForRequest.mock.calls.length > 0);
      expect(waitForRequest).toHaveBeenCalledWith(pairingId);
      expect(inspect).toHaveBeenCalledWith(pairingId);
      await waitFor(() =>
        existsSync(resolve(koedHome, "config/personal-device-names.json"))
      );
      await expect(
        manager.handlers.personal_sync_status!()
      ).resolves.toMatchObject({
        groups: [{ members: [{ label: "Recovered laptop" }] }]
      });
      await manager.handlers.personal_sync_device_rename!({
        deviceId: "AAAAAAAAAAAAAAAAAAAAAA",
        name: "Office Studio"
      });
      await expect(
        manager.handlers.personal_sync_status!()
      ).resolves.toMatchObject({
        groups: [{ members: [{ label: "Office Studio" }] }]
      });
      await expect(
        manager.handlers.personal_sync_device_rename!({
          deviceId: "BBBBBBBBBBBBBBBBBBBBBB",
          name: "Unknown"
        })
      ).rejects.toThrow("no longer");
    } finally {
      await manager.stop();
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("finalizes completed pairing restored after a refresh crash", async () => {
    const koedHome = mkdtempSync(
      resolve(tmpdir(), "koed-desktop-pds-pairing-completed-")
    );
    storeDesktopLocalCredential(koedHome, {
      ownerUserId: "00000000-0000-4000-8000-000000000004",
      operationFamilies: [
        "personal_collaboration_read",
        "personal_collaboration_write"
      ]
    });
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      resolve(koedHome, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "personal_token" })
    );
    createPdsApplicationSecretStore({ rootPath: koedHome }).put(
      "pds-runtime",
      JSON.stringify({
        version: 1,
        userId: "user-one",
        relayUrl: "http://127.0.0.1:3310/pds",
        groupId: "group-one",
        device: {
          id: "device-one",
          originDeploymentId: "deployment-one",
          signingKeyId: "signing-key-one",
          signingPrivateSeed: "signing-seed-one",
          kemKeyId: "kem-key-one",
          kemPrivateSeed: "kem-seed-one"
        },
        authority: {
          keyId: "authority-one",
          publicKey: "authority-public-one",
          head: "authority-head-one"
        },
        recovery: {
          signingKeyId: "recovery-key-one",
          signingPublicKey: "recovery-public-one"
        },
        certificate: "certificate-one",
        recipientCertificates: [],
        groupSecrets: {
          currentEpoch: "1",
          contentKey: "content-key-one",
          sourceFingerprintKey: "source-key-one",
          tombstoneFloorKey: "tombstone-key-one",
          projectAliasKey: "project-key-one"
        }
      })
    );
    const pairingId = "11111111-2222-4333-8444-555555555555";
    let pairingState: "connecting" | "completed" = "connecting";
    let refreshAttempts = 0;
    let wakeAttempts = 0;
    let failRefresh = true;
    let serverCount = 0;
    const startPairingServer = vi.fn(async () => {
      serverCount += 1;
      const inspect = vi.fn(() => [
        {
          id: pairingId,
          url: "",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          state: pairingState,
          phase:
            pairingState === "completed"
              ? ("completed" as const)
              : ("awaiting_joiner" as const),
          joiningDeviceLabel: "Recovered laptop"
        }
      ]);
      return {
        port: 3310,
        relayUrl: "http://192.168.1.23:3310/pds",
        createInvitation: vi.fn(),
        waitForRequest: vi.fn(async () => ({
          device_id: "AAAAAAAAAAAAAAAAAAAAAA"
        })),
        claimApproval: vi.fn(async () => undefined),
        approve: vi.fn(),
        waitForCompletion: vi.fn(async () => {
          pairingState = "completed";
        }),
        cancel: vi.fn(),
        inspect,
        claimedInvitationIds: () => [pairingId],
        close: vi.fn(async () => undefined)
      };
    });
    const personalMemoryFetch = (async (input) => {
      const url = String(input);
      if (url.endsWith("/groups/group-one")) {
        refreshAttempts += 1;
        if (failRefresh) {
          failRefresh = false;
          throw new Error("simulated crash after completed persistence");
        }
        return new Response(
          JSON.stringify({
            group: { state: "active", pending_epoch: null, current_epoch: "1" }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.endsWith("/local-runtime-wake")) {
        wakeAttempts += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          groups: [{ group_id: "group-one", members: [] }],
          pairing_invitation_group_ids: ["group-one"]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;
    const createManager = () =>
      createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: {
          KOED_HOME: koedHome,
          PDS_RUNTIME_SECRET_REF: "pds-runtime"
        },
        createCliInvocation: (args) => ({
          command: "/node",
          args: ["/repo/cli.js", ...args],
          env: {
            KOED_REPO_ROOT: "/repo",
            KOED_HOME: koedHome,
            PDS_RUNTIME_SECRET_REF: "pds-runtime"
          }
        }),
        existsSync: () => true,
        execFile: (_command, args, _options, callback) =>
          callback(
            null,
            JSON.stringify(
              args[1] === "status" ? healthyLocalServiceStatus() : { ok: true }
            ),
            ""
          ),
        spawn: () => childProcess() as never,
        openExternal: async () => undefined,
        startPairingServer,
        personalMemoryFetch
      });
    let first: ReturnType<typeof createManager> | undefined;
    let second: ReturnType<typeof createManager> | undefined;
    try {
      first = createManager();
      await expect(
        first.handlers.personal_sync_status!()
      ).resolves.toMatchObject({
        groups: [{ group_id: "group-one" }]
      });
      await waitFor(() => refreshAttempts === 1);
      expect(wakeAttempts).toBe(0);
      await first.stop();

      second = createManager();
      await expect(
        second.handlers.personal_sync_status!()
      ).resolves.toMatchObject({
        groups: [{ group_id: "group-one" }]
      });
      await waitFor(() => wakeAttempts === 1);
      expect(serverCount).toBe(2);
      expect(refreshAttempts).toBe(2);
      expect(wakeAttempts).toBe(1);
    } finally {
      await second?.stop();
      await first?.stop();
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("starts peer transport without granting invitation authority on a joined replica", async () => {
    const koedHome = mkdtempSync(
      resolve(tmpdir(), "koed-desktop-pds-replica-")
    );
    const desktop = storeDesktopLocalCredential(koedHome, {
      ownerUserId: "00000000-0000-4000-8000-000000000002",
      operationFamilies: [
        "personal_collaboration_read",
        "personal_collaboration_write"
      ]
    });
    const startPairingServer = vi.fn(async () => ({
      port: 3310,
      relayUrl: "http://192.168.1.21:3310/pds",
      createInvitation: vi.fn(),
      waitForRequest: vi.fn(),
      claimApproval: vi.fn(),
      approve: vi.fn(),
      waitForCompletion: vi.fn(),
      cancel: vi.fn(),
      inspect: vi.fn(() => []),
      close: vi.fn(async () => undefined)
    }));
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo", KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        if (args[1] === "stop") {
          callback(null, JSON.stringify({ ok: true }), "");
          return;
        }
        expect(args).toEqual(["/repo/cli.js", "status", "--json"]);
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://127.0.0.1:3300" }
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      startPairingServer,
      personalMemoryFetch: (async (_input, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(
          desktop.authorization
        );
        return new Response(
          JSON.stringify({
            groups: [{ group_id: "group-one", members: [] }],
            pairing_invitation_group_ids: []
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }) as typeof fetch
    });
    try {
      await expect(
        manager.handlers.personal_sync_status!()
      ).resolves.toMatchObject({
        ok: true,
        groups: [{ group_id: "group-one" }],
        pairing_invitation_group_ids: []
      });
      expect(startPairingServer).toHaveBeenCalledTimes(1);
      await expect(
        manager.handlers.personal_sync_pairing_create!({
          groupId: "group-one"
        })
      ).resolves.toEqual({
        ok: false,
        state: "authority_host_required",
        error:
          "Create the pairing link on the device that originally set up this Personal Device Group."
      });
      expect(startPairingServer).toHaveBeenCalledTimes(1);
    } finally {
      await manager.stop();
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("returns status while one slow enrollment reconciliation remains in flight", async () => {
    const calls: string[][] = [];
    let completeEnrollment: (() => void) | null = null;
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        if (args[1] === "status") {
          callback(
            null,
            JSON.stringify({
              ...healthyLocalServiceStatus(),
              upstreamBackends: {
                ...healthyLocalServiceStatus().upstreamBackends,
                details: {
                  backends: [
                    { id: "team-vps", credential: { status: "unknown" } }
                  ]
                }
              }
            }),
            ""
          );
          return;
        }
        if (args[1] === "package" && args[2] === "status") {
          callback(null, JSON.stringify({ ok: true, state: "healthy" }), "");
          return;
        }
        completeEnrollment = () =>
          callback(null, JSON.stringify({ ok: true, state: "pending" }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.status!()).resolves.toMatchObject({
      state: "healthy"
    });
    await waitFor(() => completeEnrollment !== null);
    await expect(manager.handlers.status!()).resolves.toMatchObject({
      state: "healthy"
    });
    expect(
      calls.filter((args) => args.includes("enroll") && args.includes("status"))
    ).toHaveLength(1);
    completeEnrollment!();
  });

  it("runs explicit runtime install through koed-server", async () => {
    const calls: string[][] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      platform: "darwin",
      existsSync: (path) => !String(path).endsWith("/runtime/native"),
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        callback(null, JSON.stringify({ ok: true, state: "installed" }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(
      manager.handlers.runtime_install!({ operatorConsented: true })
    ).resolves.toMatchObject({
      ok: true,
      state: "installed"
    });
    expect(calls[0]).toEqual([
      "/repo/cli.js",
      "runtime",
      "install",
      "--provider",
      "homebrew",
      "--dependency-mode",
      "bundled-local",
      "--json"
    ]);
  });

  it("requires Operator consent before Homebrew runtime install", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      platform: "darwin",
      existsSync: (path) => !String(path).endsWith("/runtime/native"),
      execFile: () => undefined,
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.runtime_install!()).resolves.toMatchObject({
      ok: false,
      provider: "homebrew",
      error:
        "Operator consent is required before Koed Desktop may mutate Homebrew package-manager state."
    });
  });

  it("uses packaged runtime install when packaged manifest is present", async () => {
    const calls: string[][] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      packagedResourcesPath: "/resources",
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      platform: "darwin",
      existsSync: (path) =>
        path === "/repo/cli.js" ||
        path === "/resources/koed-runtime/runtime-asset-manifest.json",
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        callback(null, JSON.stringify({ ok: true, state: "installed" }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.runtime_install!()).resolves.toMatchObject({
      ok: true,
      state: "installed"
    });
    expect(calls[0]).toContain("packaged");
  });

  it("uses Homebrew runtime status when packaged manifest is missing", async () => {
    const calls: string[][] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_PACKAGED_DESKTOP: "1" },
      packagedResourcesPath: "/resources",
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      platform: "darwin",
      existsSync: (path) => path === "/repo/cli.js",
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        callback(null, JSON.stringify({ ok: false, state: "missing" }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await manager.handlers.runtime_status!();
    expect(calls[0]).toContain("homebrew");
  });

  it("reports a failed Linux release runtime install as a result instead of rejecting", async () => {
    mkdirSync("scratch", { recursive: true });
    const koedHome = mkdtempSync(resolve("scratch", "koed-release-install-"));
    try {
      const manager = createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: { KOED_HOME: koedHome },
        createCliInvocation: (args) => ({
          command: "/node",
          args: ["/repo/cli.js", ...args],
          env: { KOED_REPO_ROOT: "/repo" }
        }),
        platform: "linux",
        existsSync: () => true,
        execFile: () => undefined,
        spawn: () => childProcess() as never,
        openExternal: async () => undefined
      });
      await expect(
        manager.handlers.runtime_install!({ operatorConsented: true })
      ).resolves.toMatchObject({
        ok: false,
        state: "needs_attention",
        provider: "release",
        action: "Check service status, then retry runtime install."
      });
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("runs model status and install through koed-server", async () => {
    const calls: string[][] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_TEAM_COLLABORATION_ENABLED: "true" },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        callback(
          null,
          JSON.stringify(
            args.includes("status")
              ? { state: "installed", message: "Model is verified." }
              : { ok: true, state: "installed" }
          ),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.models_status!()).resolves.toMatchObject({
      ok: true,
      state: "installed"
    });
    await expect(manager.handlers.models_install!()).resolves.toMatchObject({
      ok: true,
      state: "installed"
    });
    expect(calls).toContainEqual([
      "/repo/cli.js",
      "models",
      "status",
      "--kind",
      "embedding",
      "--json"
    ]);
    expect(calls).toContainEqual([
      "/repo/cli.js",
      "models",
      "status",
      "--kind",
      "privacy",
      "--json"
    ]);
    expect(calls).toContainEqual([
      "/repo/cli.js",
      "models",
      "install",
      "--kind",
      "embedding",
      "--json"
    ]);
    expect(calls).toContainEqual([
      "/repo/cli.js",
      "models",
      "install",
      "--kind",
      "privacy",
      "--json"
    ]);
  });

  it("installs every required local model during Team Desktop setup", async () => {
    const calls: string[][] = [];
    const updates: unknown[] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_TEAM_COLLABORATION_ENABLED: "true" },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      platform: "darwin",
      existsSync: (path) => !String(path).endsWith("/runtime/native"),
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        if (args.includes("--progress-json")) {
          const stderr = new EventEmitter();
          queueMicrotask(() => {
            stderr.emit(
              "data",
              'KOED_MODEL_PROGRESS {"phase":"downloading","completedBytes":50,'
            );
            stderr.emit("data", '"totalBytes":100}\n');
            callback(
              null,
              JSON.stringify({ ok: true, state: "installed" }),
              ""
            );
          });
          return { stderr };
        }
        const isModelStatus =
          args.includes("models") && args.includes("status");
        const payload =
          isModelStatus && args.includes("privacy")
            ? { ok: false, state: "missing" }
            : args[1] === "status"
              ? {
                  ...healthyLocalServiceStatus(),
                  localAiRuntime: { state: "healthy" },
                  mcpServer: { state: "healthy" },
                  lastVerification: { state: "healthy" }
                }
              : { ok: true, state: "installed" };
        callback(null, JSON.stringify(payload), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    const result = await manager.handlers.setup_run!(
      { operatorConsented: true },
      {
        ownerId: "setup-test",
        signal: new AbortController().signal,
        emitCollaborationEvent: () => undefined,
        emitSetupProgress: (value) => updates.push(value)
      }
    );

    expect(result).toMatchObject({ state: "complete" });
    expect(updates).toContainEqual(
      expect.objectContaining({
        stages: expect.arrayContaining([
          expect.objectContaining({
            id: "model",
            state: "running",
            completedBytes: 100,
            totalBytes: 200
          })
        ])
      })
    );
    expect(calls).toContainEqual([
      "/repo/cli.js",
      "models",
      "install",
      "--kind",
      "embedding",
      "--progress-json",
      "--json"
    ]);
    expect(calls).toContainEqual([
      "/repo/cli.js",
      "models",
      "install",
      "--kind",
      "privacy",
      "--progress-json",
      "--json"
    ]);
  });

  it.each([true, false])(
    "starts the fresh external runtime before model verification (start succeeds: %s)",
    async (startSucceeds) => {
      const calls: string[][] = [];
      let started = false;
      const manager = createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: {
          KOED_HOME: "/koed-test-external",
          KOED_DEPENDENCY_MODE: "external",
          KOED_TEAM_COLLABORATION_ENABLED: "true"
        },
        createCliInvocation: (args) => ({
          command: "/node",
          args: ["/repo/cli.js", ...args],
          env: { KOED_REPO_ROOT: "/repo" }
        }),
        platform: "darwin",
        existsSync: (path) => !String(path).endsWith("/runtime/native"),
        execFile: (_command, args, _options, callback) => {
          calls.push(args);
          let payload: unknown = { ok: true, state: "installed" };
          if (args[1] === "start") {
            started = startSucceeds;
            payload = { ok: startSucceeds };
          } else if (args[1] === "status") {
            payload = {
              ...healthyLocalServiceStatus(),
              dependencyMode: "external",
              ...(!started
                ? {
                    ok: false,
                    state: "starting",
                    api: { state: "starting", url: "http://127.0.0.1:4170" },
                    embeddingService: { state: "starting" },
                    localAiRuntime: { state: "starting" }
                  }
                : {})
            };
          }
          callback(null, JSON.stringify(payload), "");
        },
        spawn: () => childProcess() as never,
        openExternal: async () => undefined
      });

      const result = await manager.handlers.setup_run!(
        { operatorConsented: true },
        {
          ownerId: "external-setup-test",
          signal: new AbortController().signal,
          emitCollaborationEvent: () => undefined,
          emitSetupProgress: () => undefined
        }
      );

      expect(calls).toContainEqual([
        "/repo/cli.js",
        "start",
        "--daemon",
        "--json"
      ]);
      expect(
        calls.some((args) => args[1] === "models" && args[2] === "install")
      ).toBe(false);
      expect(result).toMatchObject({
        state: startSucceeds ? "complete" : "failed"
      });
      if (!startSucceeds) {
        expect(result).toMatchObject({ activeStage: "model" });
        expect(calls.some((args) => args[1] === "doctor")).toBe(false);
      }
    }
  );

  it("runs standalone package install through koed-server with configured source metadata", async () => {
    const calls: string[][] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {
        KOED_SERVER_PACKAGE_SOURCE: "/artifacts/koed-server.tar.gz",
        KOED_SERVER_PACKAGE_SHA256: "a".repeat(64)
      },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        callback(null, JSON.stringify({ ok: true, state: "activated" }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.package_install!()).resolves.toMatchObject({
      ok: true,
      state: "activated"
    });
    expect(calls[0]).toEqual([
      "/repo/cli.js",
      "package",
      "install",
      "--source",
      "/artifacts/koed-server.tar.gz",
      "--sha256",
      "a".repeat(64),
      "--activate",
      "--json"
    ]);
  });

  it("requires Operator consent before hosted package download", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {
        KOED_SERVER_PACKAGE_SOURCE: "https://downloads.test/koed-server.tar.gz",
        KOED_SERVER_PACKAGE_SHA256: "a".repeat(64)
      },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: () => undefined,
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.package_install!()).resolves.toMatchObject({
      ok: false,
      sourceKind: "configured",
      error:
        "Operator consent is required before Koed Desktop may download a standalone koed-server package."
    });
  });

  it("adds bundled fallback server package status when no standalone source is available", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        if (args.includes("package")) {
          callback(
            null,
            JSON.stringify({
              ok: false,
              state: "missing",
              message: "No koed-server package is installed."
            }),
            ""
          );
          return;
        }
        callback(
          null,
          JSON.stringify({
            ok: false,
            state: "starting",
            generatedAt: "2026-07-09T00:00:00.000Z",
            api: { state: "starting" }
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.status!()).resolves.toMatchObject({
      serverPackage: {
        state: "healthy",
        source: "bundled-fallback",
        message:
          "Using the bundled fallback koed runtime; a standalone package is optional for this Desktop build."
      }
    });
  });

  it("uses trusted packaged resources for bundled server package install", async () => {
    const resourcesPath = mkdtempSync(
      resolve(tmpdir(), "koed-packaged-resources-")
    );
    const packageRoot = resolve(resourcesPath, "koed-server-package");
    const archive = resolve(packageRoot, "koed-server-darwin-arm64.tar.gz");
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(archive, "archive");
    writeFileSync(`${archive}.sha256`, `${"a".repeat(64)}  ${archive}\n`);

    try {
      const calls: string[][] = [];
      const manager = createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: {},
        packagedResourcesPath: resourcesPath,
        createCliInvocation: (args) => ({
          command: "/node",
          args: ["/repo/cli.js", ...args],
          env: { KOED_REPO_ROOT: "/repo" }
        }),
        existsSync: () => true,
        execFile: (_command, args, _options, callback) => {
          calls.push(args);
          callback(null, JSON.stringify({ ok: true, state: "activated" }), "");
        },
        spawn: () => childProcess() as never,
        openExternal: async () => undefined
      });

      await expect(manager.handlers.package_install!()).resolves.toMatchObject({
        ok: true,
        state: "activated"
      });
      expect(calls[0]).toEqual([
        "/repo/cli.js",
        "package",
        "install",
        "--source",
        archive,
        "--sha256-file",
        `${archive}.sha256`,
        "--activate",
        "--json"
      ]);
    } finally {
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });

  it("keeps invalid standalone package configuration visible", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {
        KOED_SERVER_PACKAGE_SOURCE: "https://downloads.example.test/server.tgz"
      },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        if (args.includes("package")) {
          callback(
            null,
            JSON.stringify({
              ok: false,
              state: "missing",
              message: "No koed-server package is installed."
            }),
            ""
          );
          return;
        }
        callback(
          null,
          JSON.stringify({
            ok: false,
            state: "starting",
            generatedAt: "2026-07-09T00:00:00.000Z",
            api: { state: "starting" }
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.status!()).resolves.toMatchObject({
      serverPackage: {
        state: "not_configured",
        source: "unavailable",
        message:
          "koed-server package source is configured, but SHA-256 metadata is missing.",
        action:
          "Set KOED_SERVER_PACKAGE_SHA256 or KOED_SERVER_PACKAGE_SHA256_FILE."
      }
    });
  });

  it("does not expose valid JSON package failure details to the renderer", async () => {
    const secret = "secret-in-package-error-/Users/operator/private";
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        callback(
          null,
          JSON.stringify(
            args.includes("package")
              ? {
                  ok: false,
                  state: "failed",
                  message: secret,
                  action: secret,
                  errors: [secret]
                }
              : {
                  ok: false,
                  state: "starting",
                  generatedAt: "2026-07-09T00:00:00.000Z",
                  api: { state: "starting" }
                }
          ),
          secret
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    const status = await manager.handlers.status!();
    expect(status).toMatchObject({
      serverPackage: {
        state: "needs_attention",
        message: "Standalone koed-server package needs attention.",
        action: "Retry the local service check."
      }
    });
    expect(JSON.stringify(status)).not.toContain(secret);
  });

  it("rejects Team Backend URLs that could carry credentials or browser state", async () => {
    const execFile = vi.fn();
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile,
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    for (const url of [
      "https://token@team.example.test",
      "https://team.example.test/?token=secret",
      "https://team.example.test/#approval"
    ]) {
      await expect(
        manager.handlers.upstream_connect!({ url })
      ).resolves.toMatchObject({
        ok: false,
        error:
          "Team Backend URL cannot include credentials, a query string, or a fragment."
      });
    }
    expect(execFile).not.toHaveBeenCalled();
  });

  it("connects a Team Backend by registering, validating, enabling policy, and starting enrollment", async () => {
    const calls: string[][] = [];
    const opened: string[] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        if (args.includes("register")) {
          callback(
            null,
            JSON.stringify({ ok: true, backend: { id: "team-vps" } }),
            ""
          );
          return;
        }
        if (args.includes("start")) {
          callback(
            null,
            JSON.stringify({
              ok: true,
              state: "pending",
              enrollment: {
                activationUrl:
                  "https://team.example.test/device-enrollment/challenge-1"
              }
            }),
            ""
          );
          return;
        }
        callback(null, JSON.stringify({ ok: true }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async (url) => {
        opened.push(url);
      }
    });

    await expect(
      manager.handlers.upstream_connect!({
        url: " https://team.example.test "
      })
    ).resolves.toMatchObject({
      ok: true,
      backendId: "team-vps",
      activationUrl: "https://team.example.test/device-enrollment/challenge-1"
    });

    expect(calls).toEqual([
      [
        "/repo/cli.js",
        "upstream",
        "register",
        "--url",
        "https://team.example.test",
        "--name",
        "Team Backend",
        "--profile",
        "team_self_hosted",
        "--json"
      ],
      ["/repo/cli.js", "upstream", "refresh", "--id", "team-vps", "--json"],
      [
        "/repo/cli.js",
        "upstream",
        "policy",
        "--id",
        "team-vps",
        "--personal-collaboration",
        "enabled",
        "--team-workspace-read",
        "enabled",
        "--share-grant-management",
        "enabled",
        "--sync",
        "enabled",
        "--managed-execution",
        "enabled",
        "--admin",
        "enabled",
        "--json"
      ],
      [
        "/repo/cli.js",
        "upstream",
        "enroll",
        "start",
        "--id",
        "team-vps",
        "--json"
      ]
    ]);
    expect(opened).toEqual([
      "https://team.example.test/device-enrollment/challenge-1"
    ]);
  });

  it("returns the activation URL without waiting for the system browser", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        if (args.includes("register")) {
          callback(
            null,
            JSON.stringify({ ok: true, backend: { id: "team-vps" } }),
            ""
          );
          return;
        }
        if (args.includes("start")) {
          callback(
            null,
            JSON.stringify({
              ok: true,
              state: "pending",
              enrollment: {
                activationUrl:
                  "https://team.example.test/device-enrollment/challenge-1"
              }
            }),
            ""
          );
          return;
        }
        callback(null, JSON.stringify({ ok: true }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: () => new Promise(() => undefined)
    });

    await expect(
      manager.handlers.upstream_connect!({ url: "https://team.example.test" })
    ).resolves.toMatchObject({
      ok: true,
      browserOpenRequested: true,
      activationUrl: "https://team.example.test/device-enrollment/challenge-1"
    });
  });

  it("does not report a revoked enrollment as a new browser challenge", async () => {
    const opened: string[] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        if (args.includes("register")) {
          callback(
            null,
            JSON.stringify({ ok: true, backend: { id: "team-vps" } }),
            ""
          );
          return;
        }
        if (args.includes("start")) {
          callback(
            null,
            JSON.stringify({ ok: true, state: "revoked", enrollment: {} }),
            ""
          );
          return;
        }
        callback(null, JSON.stringify({ ok: true }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async (url) => {
        opened.push(url);
      }
    });

    await expect(
      manager.handlers.upstream_connect!({ url: "https://team.example.test" })
    ).resolves.toMatchObject({
      ok: false,
      error:
        "Team Backend enrollment did not return a new pending browser approval challenge."
    });
    expect(opened).toEqual([]);
  });

  it("runs explicit stop through koed-server", async () => {
    const spawned = childProcess();
    const calls: string[][] = [];
    let statusCalls = 0;
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        if (args.includes("stop")) {
          callback(
            null,
            JSON.stringify({ ok: true, state: "healthy", stoppedPids: [] }),
            ""
          );
          return;
        }
        statusCalls += 1;
        callback(
          null,
          JSON.stringify(
            statusCalls === 1
              ? {
                  ok: false,
                  state: "needs_attention",
                  api: { state: "needs_attention" },
                  apiToken: { state: "needs_attention" }
                }
              : healthyLocalServiceStatus()
          ),
          ""
        );
      },
      spawn: () => spawned as never,
      openExternal: async () => undefined
    });

    await manager.handlers.start!();
    await expect(manager.handlers.stop!()).resolves.toMatchObject({
      ok: true,
      state: "healthy"
    });
    expect(calls[calls.length - 1]).toEqual(["/repo/cli.js", "stop", "--json"]);
    expect(spawned.killed).toBe(false);
  });

  it("reports missing koed-server CLI as not_configured", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/missing",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/missing", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => false,
      execFile: () => undefined,
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    const doctor = await manager.handlers.doctor!();
    expect(doctor).toMatchObject({
      ok: false,
      state: "not_configured",
      api: { state: "not_configured" },
      database: { state: "not_configured" },
      embeddingService: { state: "not_configured" },
      error: "Koed's local service is unavailable."
    });
    expect(JSON.stringify(doctor)).not.toContain("/repo");
    expect(JSON.stringify(doctor)).not.toContain("/missing");
    await expect(manager.handlers.start!()).resolves.toMatchObject({
      ok: false,
      state: "not_configured",
      api: { state: "not_configured" }
    });
  });

  it("reports a missing packaged koed-server CLI as renderable diagnostics", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/Applications/Koed.app/Contents/Resources",
      cliPath:
        "/Applications/Koed.app/Contents/Resources/app.asar/node_modules/@koed-labs/server/dist/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/Applications/Koed.app/Contents/MacOS/Koed",
        args,
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          KOED_REPO_ROOT: "/Applications/Koed.app/Contents/Resources"
        }
      }),
      existsSync: () => false,
      execFile: () => undefined,
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    const status = await manager.handlers.status!();
    expect(status).toMatchObject({
      ok: false,
      state: "not_configured",
      database: { action: "Install runtime assets" },
      embeddingService: { action: "Install runtime assets" },
      error: "Koed's local service is unavailable."
    });
    expect(JSON.stringify(status)).not.toContain("/Applications");
    expect(JSON.stringify(status)).not.toContain("app.asar");
  });

  it("returns renderable diagnostic status when status JSON cannot be parsed", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) => {
        callback(new Error("status failed"), "", "boom");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    const status = await manager.handlers.status!();
    expect(status).toMatchObject({
      ok: false,
      state: "needs_attention",
      error: "Koed status could not be read.",
      api: { state: "needs_attention" },
      workerQueues: { state: "needs_attention" }
    });
    expect(JSON.stringify(status)).not.toContain("status failed");
    expect(JSON.stringify(status)).not.toContain("boom");
  });

  it("returns renderable diagnostics when status JSON is valid but incomplete", async () => {
    const privateFailure =
      "EEXIST: file already exists, link '/Users/operator/.koed/models/privacy/blob' -> '/Users/operator/.koed/models/privacy/cache/model.onnx'";
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        callback(
          null,
          JSON.stringify(
            args.includes("package")
              ? { ok: false, state: "missing" }
              : { ok: false, error: privateFailure }
          ),
          privateFailure
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    const status = await manager.handlers.status!();
    expect(status).toMatchObject({
      ok: false,
      state: "needs_attention",
      error: "Koed status could not be read.",
      api: { state: "needs_attention" },
      apiToken: { state: "needs_attention", configured: false },
      mcpServer: { state: "needs_attention" },
      lastVerification: { state: "needs_attention", checkedAt: null }
    });
    expect(JSON.stringify(status)).not.toContain(privateFailure);
    expect(JSON.stringify(status)).not.toContain("/Users/operator");
  });

  it("reconnects without requesting koed start --daemon again once healthy", async () => {
    const calls: string[][] = [];
    let statusCalls = 0;
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        if (args.includes("--daemon")) {
          callback(
            null,
            JSON.stringify({
              ok: true,
              state: "starting",
              message: "Koed server daemon start requested.",
              startedPid: 42
            }),
            ""
          );
          return;
        }
        statusCalls += 1;
        callback(
          null,
          JSON.stringify(
            statusCalls === 1
              ? {
                  ok: false,
                  state: "needs_attention",
                  api: { state: "needs_attention" },
                  apiToken: { state: "needs_attention" }
                }
              : healthyLocalServiceStatus()
          ),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.start!()).resolves.toMatchObject({
      state: "healthy"
    });
    await expect(manager.handlers.start!()).resolves.toMatchObject({
      state: "healthy"
    });
    expect(calls.filter((args) => args.includes("--daemon"))).toHaveLength(1);
    expect(
      calls
        .filter((args) => args[1] === "status")
        .every((args) => args.includes("--startup"))
    ).toBe(true);
  });

  it("does not auto-start an unverified fresh Desktop install", async () => {
    const calls: string[][] = [];
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: "/home/test/.koed" },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: "/home/test/.koed" }
      }),
      existsSync: (path) => path === "/repo/cli.js",
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        callback(null, JSON.stringify({ ok: true }), "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.resume()).resolves.toMatchObject({
      ok: true,
      skipped: true,
      state: "not_configured"
    });
    expect(calls).toEqual([]);
  });

  it("auto-starts a previously verified Desktop install", async () => {
    const calls: string[][] = [];
    let statusCalls = 0;
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: "/home/test/.koed" },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: "/home/test/.koed" }
      }),
      existsSync: (path) =>
        path === "/repo/cli.js" ||
        path === "/home/test/.koed/run/last-verification.json",
      execFile: (_command, args, _options, callback) => {
        calls.push(args);
        if (args.includes("--daemon")) {
          callback(null, JSON.stringify({ ok: true, state: "starting" }), "");
          return;
        }
        statusCalls += 1;
        callback(
          null,
          JSON.stringify(
            statusCalls === 1
              ? {
                  ok: false,
                  state: "needs_attention",
                  api: { state: "needs_attention" },
                  apiToken: { state: "needs_attention" }
                }
              : healthyLocalServiceStatus()
          ),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.resume()).resolves.toMatchObject({
      state: "healthy"
    });
    expect(calls.filter((args) => args.includes("--daemon"))).toHaveLength(1);
  });

  it("opens a verified Desktop install into recovery when resume fails", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: "/home/test/.koed" },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: "/home/test/.koed" }
      }),
      existsSync: (path) =>
        path === "/repo/cli.js" ||
        path === "/home/test/.koed/run/last-verification.json",
      execFile: (_command, _args, _options, callback) => {
        callback(new Error("runtime unavailable"), "", "");
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.resume()).resolves.toMatchObject({
      ok: false,
      state: "needs_attention"
    });
  });

  it("reports koed-server daemon start failures without throwing", async () => {
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/missing-electron",
        args: ["/repo/cli.js", ...args],
        env: { KOED_REPO_ROOT: "/repo" }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        if (args.includes("--daemon")) {
          callback(
            null,
            JSON.stringify({
              ok: false,
              state: "needs_attention",
              error: "spawn /missing-electron ENOENT"
            }),
            ""
          );
          return;
        }
        callback(
          null,
          JSON.stringify({
            ok: false,
            state: "needs_attention",
            api: { state: "needs_attention" }
          }),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined
    });

    await expect(manager.handlers.start!()).resolves.toMatchObject({
      ok: false,
      state: "needs_attention",
      error: "spawn /missing-electron ENOENT"
    });
  });

  it.each([
    "owner retry",
    "backend retry",
    "evidence owner",
    "unchanged",
    "source context",
    "apply receipt",
    "apply owner retry",
    "apply backend retry",
    "organize owner retry",
    "organize backend retry"
  ])(
    "binds Folder hints and source context to the expected scope: %s",
    async (change) => {
      const koedHome = mkdtempSync(
        resolve(tmpdir(), "koed-desktop-hint-scope-")
      );
      const credentialDirectory = resolve(koedHome, "config");
      mkdirSync(credentialDirectory, { recursive: true });
      writeFileSync(
        resolve(credentialDirectory, "local-app-credential.json"),
        JSON.stringify({ apiToken: "local_app_token" })
      );
      const first = "00000000-0000-4000-8000-000000000001";
      const second = "00000000-0000-4000-8000-000000000002";
      let ownerUserId = first;
      let origin = "http://127.0.0.1:4170";
      const evidenceOrigins: string[] = [];
      const sourceCalls: string[] = [];
      const organizationOrigins: string[] = [];
      const assignment = {
        revision: 1,
        original: { state: "unresolved", reason: "historical_unresolved" },
        correction: { state: "original" }
      } as const;
      const context = {
        sessionId: first,
        logicalSessionId: first,
        git: assignment,
        folder: assignment
      };
      const preview = {
        reviewId: second,
        axis: "git",
        expectedVersion: 1,
        before: context,
        after: context,
        projects: []
      };
      const manager = createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: { KOED_HOME: koedHome },
        createCliInvocation: (args) => ({
          command: "/node",
          args,
          env: { KOED_HOME: koedHome }
        }),
        existsSync: () => true,
        execFile: (_command, args, _options, callback) => {
          callback(
            null,
            JSON.stringify(
              args.includes("status")
                ? { ok: true, api: { state: "healthy", url: origin } }
                : { ok: true }
            ),
            ""
          );
        },
        spawn: () => childProcess() as never,
        openExternal: async () => undefined,
        personalMemoryFetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/managed-conversations/access")
            return Response.json({ user: { id: ownerUserId } });
          if (url.pathname.endsWith("/organization")) {
            organizationOrigins.push(url.origin);
            if (change === "organize owner retry") ownerUserId = second;
            else origin = "http://127.0.0.1:4171";
            return Response.json({}, { status: 401 });
          }
          if (url.pathname.includes("/source-context")) {
            sourceCalls.push(url.pathname);
            if (url.pathname.endsWith("/apply") && change.endsWith("retry")) {
              if (change === "apply owner retry") ownerUserId = second;
              else origin = "http://127.0.0.1:4171";
              return Response.json({}, { status: 401 });
            }
            return Response.json({
              context,
              ...(url.pathname.endsWith("/source-context") ? {} : { preview })
            });
          }
          expect(url.pathname).toBe(
            "/v1/personal/sessions/folder-hint-evidence"
          );
          evidenceOrigins.push(url.origin);
          if (evidenceOrigins.length === 1 && change.endsWith("retry")) {
            if (change === "owner retry") ownerUserId = second;
            else origin = "http://127.0.0.1:4171";
            return Response.json({}, { status: 401 });
          }
          return Response.json({
            ownerUserId: change === "evidence owner" ? second : ownerUserId,
            evidence: []
          });
        }
      });
      try {
        const identity = await manager.v1StateIdentity();
        if (change.startsWith("organize")) {
          await expect(
            manager.personalMemory({
              contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
              operation: "personal.sources.manage",
              input: {
                action: "organize",
                sessionId: first,
                expectedScopeKey: v1OwnerScope(
                  identity.apiOrigin,
                  identity.ownerUserId
                ),
                edit: {
                  expectedContext: context,
                  reviewedProjects: [],
                  memberships: [],
                  corrections: [
                    { axis: "git", action: "reset", expectedVersion: 1 }
                  ]
                }
              }
            })
          ).resolves.toMatchObject({ ok: false, error: { code: "conflict" } });
          expect(organizationOrigins).toEqual(["http://127.0.0.1:4170"]);
          return;
        }
        if (change === "source context" || change.startsWith("apply")) {
          const expectedScopeKey = v1OwnerScope(
            identity.apiOrigin,
            identity.ownerUserId
          );
          const sourceCommand = (
            input:
              | { action: "get" }
              | {
                  action: "preview";
                  correction: {
                    action: "reset";
                    axis: "git";
                    expectedVersion: number;
                  };
                }
              | { action: "apply"; reviewId: string; expectedVersion: number }
          ) =>
            manager.personalMemory({
              contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
              operation: "personal.sources.manage",
              input: { sessionId: first, expectedScopeKey, ...input }
            });
          await expect(sourceCommand({ action: "get" })).resolves.toMatchObject(
            { ok: true }
          );
          if (change === "source context") {
            ownerUserId = second;
            await expect(
              sourceCommand({ action: "get" })
            ).resolves.toMatchObject({
              ok: false,
              error: { code: "conflict" }
            });
            expect(sourceCalls).toHaveLength(1);
            return;
          }
          await expect(
            sourceCommand({
              action: "preview",
              correction: { action: "reset", axis: "git", expectedVersion: 1 }
            })
          ).resolves.toMatchObject({ ok: true });
          await expect(
            sourceCommand({
              action: "apply",
              reviewId: second,
              expectedVersion: 1
            })
          ).resolves.toMatchObject(
            change === "apply receipt"
              ? { ok: true }
              : { ok: false, error: { code: "conflict" } }
          );
          expect(
            sourceCalls.filter((path) => path.endsWith("/apply"))
          ).toHaveLength(1);
          return;
        }
        const request: Parameters<typeof manager.personalMemory>[0] = {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.folders.hints",
          input: {
            sessionIds: [first],
            expectedScopeKey: v1OwnerScope(
              identity.apiOrigin,
              identity.ownerUserId
            )
          }
        };
        await expect(manager.personalMemory(request)).resolves.toMatchObject(
          change === "unchanged"
            ? { ok: true, data: { hints: [] } }
            : { ok: false, error: { code: "conflict" } }
        );
        expect(evidenceOrigins).toEqual(["http://127.0.0.1:4170"]);
      } finally {
        rmSync(koedHome, { recursive: true, force: true });
      }
    }
  );

  it.each([
    "same scope",
    "switched backend",
    "backend switched on network retry",
    "backend switched on credential retry",
    "owner switched on credential retry"
  ])(
    "pins a Project source exclusion to its reviewed scope: %s",
    async (scenario) => {
      const koedHome = mkdtempSync(resolve(tmpdir(), "koed-project-scope-"));
      const credentialDirectory = resolve(koedHome, "config");
      mkdirSync(credentialDirectory, { recursive: true });
      writeFileSync(
        resolve(credentialDirectory, "local-app-credential.json"),
        JSON.stringify({ apiToken: "local_app_token" })
      );
      const reviewedOrigin = "http://127.0.0.1:4170";
      const otherOrigin = "http://127.0.0.1:4171";
      const reviewedOwner = "00000000-0000-4000-8000-000000000001";
      const sessionId = "00000000-0000-4000-8000-000000000002";
      const projectId = "00000000-0000-4000-8000-000000000003";
      let origin =
        scenario === "switched backend" ? otherOrigin : reviewedOrigin;
      let owner = reviewedOwner;
      const preflights: string[] = [];
      const writes: Array<{ origin: string; method?: string; body: unknown }> =
        [];
      const manager = createKoedServerManager({
        repoRoot: "/repo",
        cliPath: "/repo/cli.js",
        environment: { KOED_HOME: koedHome },
        createCliInvocation: (args) => ({
          command: "/node",
          args,
          env: { KOED_HOME: koedHome }
        }),
        existsSync: () => true,
        execFile: (_command, args, _options, callback) => {
          callback(
            null,
            JSON.stringify(
              args.includes("status")
                ? { ok: true, api: { state: "healthy", url: origin } }
                : { ok: true }
            ),
            ""
          );
        },
        spawn: () => childProcess() as never,
        openExternal: async () => undefined,
        personalMemoryFetch: async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/managed-conversations/access") {
            preflights.push(url.origin);
            return Response.json({ user: { id: owner } });
          }
          if (url.pathname !== `/v1/personal/projects/${projectId}/sources`)
            return Response.json({}, { status: 404 });
          writes.push({
            origin: url.origin,
            method: init?.method,
            body: JSON.parse(String(init?.body))
          });
          if (writes.length === 1 && scenario.endsWith("retry")) {
            if (scenario.startsWith("owner")) owner = sessionId;
            else origin = otherOrigin;
            if (scenario.includes("network"))
              throw new Error("Connection lost");
            return Response.json({}, { status: 401 });
          }
          return Response.json({
            project: {
              projectId,
              name: "Reviewed Project",
              version: 2,
              headRevisionId: projectId,
              deletedAt: null,
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z"
            },
            excludedSessionIds: [sessionId]
          });
        }
      });
      const changes = [{ action: "exclude_session" as const, sessionId }];
      try {
        await expect(
          manager.personalMemory({
            contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
            operation: "personal.projects.manage",
            input: {
              action: "apply_sources",
              projectId,
              expectedVersion: 1,
              expectedScopeKey: v1OwnerScope(reviewedOrigin, reviewedOwner),
              changes
            }
          })
        ).resolves.toMatchObject(
          scenario === "same scope"
            ? { ok: true, data: { excludedSessionIds: [sessionId] } }
            : { ok: false, error: { code: "conflict", retryable: false } }
        );
        expect(preflights).toEqual(
          scenario === "switched backend"
            ? [otherOrigin]
            : scenario.endsWith("retry")
              ? [
                  reviewedOrigin,
                  scenario.startsWith("owner") ? reviewedOrigin : otherOrigin
                ]
              : [reviewedOrigin]
        );
        expect(writes).toEqual(
          scenario === "switched backend"
            ? []
            : [
                {
                  origin: reviewedOrigin,
                  method: "POST",
                  body: { expectedVersion: 1, changes }
                }
              ]
        );
      } finally {
        rmSync(koedHome, { recursive: true, force: true });
      }
    }
  );

  it("scopes managed Conversation drafts and recovery to the authenticated owner and backend", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-drafts-"));
    const credentialDirectory = resolve(koedHome, "config");
    mkdirSync(credentialDirectory, { recursive: true });
    writeFileSync(
      resolve(credentialDirectory, "local-app-credential.json"),
      JSON.stringify({ apiToken: "local_app_token" })
    );
    const drafts = new Map<string, string>();
    const draftStore = {
      get: vi.fn(async (reference: string) => drafts.get(reference) ?? null),
      put: vi.fn(async (reference: string, value: string) => {
        drafts.set(reference, value);
      }),
      delete: vi.fn(async (reference: string) => {
        drafts.delete(reference);
      })
    };
    const personalMemoryFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/managed-conversations/access") {
        return new Response(
          JSON.stringify({
            user: {
              id: "00000000-0000-4000-8000-000000000001"
            }
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response(JSON.stringify({ error: "unexpected route" }), {
        status: 404,
        headers: { "content-type": "application/json" }
      });
    });
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, args, _options, callback) => {
        callback(
          null,
          JSON.stringify(
            args.includes("status")
              ? {
                  ok: true,
                  api: {
                    state: "healthy",
                    url: "http://127.0.0.1:4170"
                  }
                }
              : { ok: true }
          ),
          ""
        );
      },
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch,
      managedConversationDraftStore: draftStore
    });
    const identity = {
      projectId: "project-one",
      capturedSessionId: "captured-one",
      threadId: "thread-one"
    };

    try {
      await expect(
        manager.managedConversation({
          operation: "draft_write",
          ...identity,
          value: "Unsent private prompt"
        })
      ).resolves.toEqual({ operation: "draft_write", ok: true });
      await expect(
        manager.managedConversation({ operation: "draft_read", ...identity })
      ).resolves.toEqual({
        operation: "draft_read",
        value: "Unsent private prompt"
      });
      await expect(
        manager.managedConversation({ operation: "draft_delete", ...identity })
      ).resolves.toEqual({ operation: "draft_delete", ok: true });
      await expect(
        manager.managedConversation({ operation: "draft_read", ...identity })
      ).resolves.toEqual({ operation: "draft_read", value: "" });

      const recoveryValue = JSON.stringify({ schemaVersion: 1, drafts: [] });
      const recoveryOwnerId = "00000000-0000-4000-8000-000000000001";
      await expect(
        manager.managedConversation({
          operation: "recovery_write",
          ownerId: recoveryOwnerId,
          value: recoveryValue
        })
      ).resolves.toEqual({ operation: "recovery_write", ok: true });
      await expect(
        manager.managedConversation({
          operation: "recovery_read",
          ownerId: recoveryOwnerId
        })
      ).resolves.toEqual({ operation: "recovery_read", value: recoveryValue });
      await expect(
        manager.managedConversation({
          operation: "recovery_read",
          ownerId: "00000000-0000-4000-8000-000000000002"
        })
      ).rejects.toThrow();
      await expect(
        manager.managedConversation({
          operation: "recovery_delete",
          ownerId: recoveryOwnerId
        })
      ).resolves.toEqual({ operation: "recovery_delete", ok: true });

      const references = [
        ...draftStore.put.mock.calls.map(([reference]) => reference),
        ...draftStore.get.mock.calls.map(([reference]) => reference),
        ...draftStore.delete.mock.calls.map(([reference]) => reference)
      ];
      expect(new Set(references).size).toBe(2);
      expect(references).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^managed-draft-[0-9a-f]{64}$/),
          expect.stringMatching(/^managed-recovery-[0-9a-f]{64}$/)
        ])
      );
      expect(
        references.every((reference) => !reference.includes(identity.projectId))
      ).toBe(true);
      expect(personalMemoryFetch).toHaveBeenCalledTimes(8);
      const reads = draftStore.get.mock.calls.length;
      personalMemoryFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: "rate_limited", private: "do not expose" }),
          { status: 429, headers: { "retry-after": "30" } }
        )
      );
      await expect(
        manager.managedConversation({ operation: "draft_read", ...identity })
      ).rejects.toThrow("Koed is busy. Try again in 30 seconds.");
      expect(draftStore.get).toHaveBeenCalledTimes(reads);
      expect(personalMemoryFetch).toHaveBeenCalledTimes(9);
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("uses the encrypted Desktop credential for bounded managed Project reads", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-workspace-"));
    const ownerUserId = "11111111-1111-4111-8111-111111111111";
    const executionId = "22222222-2222-4222-8222-222222222222";
    const stored = storeDesktopLocalCredential(koedHome, {
      ownerUserId,
      operationFamilies: ["managed_file_read"]
    });
    const personalMemoryFetch = vi.fn<typeof fetch>(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe(
        `/v1/managed-conversations/${executionId}/diff`
      );
      expect(new Headers(init?.headers).get("authorization")).toBe(
        stored.authorization
      );
      return new Response(
        JSON.stringify({
          executionId,
          executionGeneration: 1,
          scope: "full",
          scopeKey: "full",
          fromCheckpointId: "11111111-1111-4111-8111-111111111111",
          toCheckpointId: "22222222-2222-4222-8222-222222222222",
          revisionDigest: "a".repeat(64),
          complete: true,
          truncated: false,
          fileCount: 0,
          byteCount: 0,
          diff: {
            fromCommitObjectId: "1".repeat(40),
            toCommitObjectId: "2".repeat(40),
            complete: true,
            files: [],
            fileCount: 0,
            returnedFileCount: 0,
            byteCount: 0,
            truncated: false,
            continuation: null,
            revisionDigest: "a".repeat(64)
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) =>
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://127.0.0.1:4170" }
          }),
          ""
        ),
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });

    try {
      await expect(
        manager.managedProject({
          requestId: "33333333-3333-4333-8333-333333333333",
          executionId,
          operation: "diff_read",
          scope: "full"
        })
      ).resolves.toMatchObject({
        operation: "diff_read",
        executionId,
        value: { scope: "full", diff: { files: [] } }
      });
      expect(personalMemoryFetch).toHaveBeenCalledOnce();
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("uses the scoped encrypted Desktop credential for a managed checkpoint restore", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-restore-"));
    const executionId = "22222222-2222-4222-8222-222222222222";
    const checkpointId = "33333333-3333-4333-8333-333333333333";
    const stored = storeDesktopLocalCredential(koedHome, {
      ownerUserId: "11111111-1111-4111-8111-111111111111",
      operationFamilies: ["managed_execution"]
    });
    const personalMemoryFetch = vi.fn<typeof fetch>(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe(
        `/v1/managed-conversations/${executionId}/checkpoints/${checkpointId}/restore`
      );
      expect(new Headers(init?.headers).get("authorization")).toBe(
        stored.authorization
      );
      return new Response(
        JSON.stringify({
          command: {
            id: "44444444-4444-4444-8444-444444444444",
            state: "queued",
            commandKind: "checkpoint_restore",
            executionId,
            executionGeneration: 1,
            attempts: 0,
            lastErrorCode: null,
            createdAt: "2026-08-22T00:00:00.000Z",
            updatedAt: "2026-08-22T00:00:00.000Z",
            completedAt: null
          }
        }),
        { status: 202, headers: { "content-type": "application/json" } }
      );
    });
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) =>
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://127.0.0.1:4170" }
          }),
          ""
        ),
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });

    try {
      await expect(
        manager.managedProject({
          requestId: "11111111-1111-4111-8111-111111111111",
          executionId,
          operation: "checkpoint_restore",
          executionGeneration: 1,
          checkpointId,
          idempotencyKey: "restore:managed-checkpoint:0001"
        })
      ).resolves.toMatchObject({
        operation: "checkpoint_restore",
        executionId,
        command: { commandKind: "checkpoint_restore", state: "queued" }
      });
      expect(personalMemoryFetch).toHaveBeenCalledOnce();
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("keeps managed preview targets inside Desktop main", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-preview-"));
    const ownerUserId = "11111111-1111-4111-8111-111111111111";
    const executionId = "22222222-2222-4222-8222-222222222222";
    const previewId = "33333333-3333-4333-8333-333333333333";
    const surfaceId = "44444444-4444-4444-8444-444444444444";
    const stored = storeDesktopLocalCredential(koedHome, {
      ownerUserId,
      operationFamilies: ["managed_preview"]
    });
    const now = new Date().toISOString();
    const preview = {
      id: previewId,
      executionId,
      executionGeneration: 1,
      lifecycleGeneration: 1,
      terminalId: "55555555-5555-4555-8555-555555555555",
      state: "available",
      source: "terminal_output",
      policyVersion: 1,
      discoveredAt: now,
      updatedAt: now
    };
    const personalMemoryFetch = vi.fn<typeof fetch>(async (input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(
        stored.authorization
      );
      const path = new URL(String(input)).pathname;
      return path.endsWith("/access")
        ? new Response(
            JSON.stringify({
              preview,
              navigationUrl: "http://127.0.0.1:5173/"
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        : new Response(JSON.stringify({ previews: [preview] }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
    });
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) =>
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://127.0.0.1:4170" }
          }),
          ""
        ),
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch
    });
    const attach = vi.fn(async () => undefined);
    const context = {
      ownerId: "7",
      signal: new AbortController().signal,
      emitCollaborationEvent: vi.fn(),
      managedPreview: {
        attach,
        setBounds: vi.fn(),
        reload: vi.fn(),
        detach: vi.fn()
      }
    };

    try {
      const listed = await manager.managedProject({
        requestId: "66666666-6666-4666-8666-666666666666",
        executionId,
        operation: "preview_list"
      });
      expect(JSON.stringify(listed)).not.toContain("5173");
      const attached = await manager.managedProject(
        {
          requestId: "77777777-7777-4777-8777-777777777777",
          executionId,
          operation: "preview_attach",
          surfaceId,
          previewId,
          lifecycleGeneration: 1,
          bounds: { x: 10, y: 20, width: 800, height: 600 }
        },
        context
      );
      expect(attached).toEqual({
        requestId: "77777777-7777-4777-8777-777777777777",
        executionId,
        operation: "preview_attach",
        surfaceId,
        accepted: true
      });
      expect(JSON.stringify(attached)).not.toContain("5173");
      expect(attach).toHaveBeenCalledWith({
        surfaceId,
        access: {
          preview: expect.objectContaining({ id: previewId }),
          navigationUrl: "http://127.0.0.1:5173/"
        },
        bounds: { x: 10, y: 20, width: 800, height: 600 }
      });
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("adds native approval only after confirming source-control mutations", async () => {
    const koedHome = mkdtempSync(
      resolve(tmpdir(), "koed-desktop-source-control-")
    );
    const ownerUserId = "11111111-1111-4111-8111-111111111111";
    const executionId = "22222222-2222-4222-8222-222222222222";
    const stored = storeDesktopLocalCredential(koedHome, {
      ownerUserId,
      operationFamilies: ["managed_source_control"]
    });
    const personalMemoryFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(stored.authorization);
      expect(headers.get("x-koed-desktop-source-control-approval")).toBe("1");
      return new Response(
        JSON.stringify({
          kind: "comment_create",
          operationId: "33333333-3333-4333-8333-333333333333",
          status: "completed",
          headObjectId: "a".repeat(40),
          comment: {
            id: "comment-1",
            author: "reviewer",
            body: "Ship it",
            createdAt: "2026-08-19T00:00:00.000Z",
            webUrl: null
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    const confirmSourceControlMutation = vi
      .fn<(input: { operation: string }) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) =>
        callback(
          null,
          JSON.stringify({
            ok: true,
            api: { state: "healthy", url: "http://127.0.0.1:4170" }
          }),
          ""
        ),
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      personalMemoryFetch,
      confirmSourceControlMutation
    });
    const request = {
      requestId: "44444444-4444-4444-8444-444444444444",
      executionId,
      operation: "source_control" as const,
      sourceControlOperation: {
        contractVersion: 1 as const,
        executionId,
        executionGeneration: 1,
        remoteIdentityHash: "b".repeat(64),
        kind: "comment_create" as const,
        number: 7,
        body: "Ship it",
        expectedHeadObjectId: "a".repeat(40),
        credentialGeneration: 1,
        idempotencyKey: "source-control:desktop-comment-0001"
      }
    };

    try {
      await expect(manager.managedProject(request)).rejects.toThrow();
      expect(personalMemoryFetch).not.toHaveBeenCalled();
      await expect(manager.managedProject(request)).resolves.toMatchObject({
        operation: "source_control",
        result: { kind: "comment_create", status: "completed" }
      });
      expect(confirmSourceControlMutation).toHaveBeenCalledTimes(2);
      expect(personalMemoryFetch).toHaveBeenCalledOnce();
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("reveals only a trusted path resolved from local Project metadata", async () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-desktop-reveal-"));
    const configPath = resolve(koedHome, "config");
    const trustedPath = resolve(koedHome, "projects", "koed");
    const localProjectId = `lp_${"1".repeat(32)}`;
    mkdirSync(configPath, { recursive: true });
    writeFileSync(
      resolve(configPath, "projects.json"),
      JSON.stringify({
        schemaVersion: 3,
        updatedAt: "2026-07-24T00:00:00.000Z",
        deviceSaltId: "pms_test",
        projects: [
          {
            schemaVersion: 1,
            discoveredAt: "2026-07-23T00:00:00.000Z",
            lastSeenAt: "2026-07-24T00:00:00.000Z",
            localProjectId,
            displayName: "koed",
            path: {
              cwd: trustedPath,
              projectRoot: trustedPath,
              basename: "koed",
              localPathHash: "hmac_sha256:path"
            },
            packages: []
          }
        ]
      })
    );
    const revealPath = vi.fn();
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: { KOED_HOME: koedHome },
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: { KOED_HOME: koedHome }
      }),
      existsSync: (path) => path === trustedPath,
      execFile: (_command, _args, _options, callback) =>
        callback(null, JSON.stringify({ ok: true }), ""),
      spawn: () => childProcess() as never,
      openExternal: async () => undefined,
      revealPath
    });

    await expect(
      manager.handlers.reveal_local_project!({ localProjectId })
    ).resolves.toEqual({ ok: true });
    expect(revealPath).toHaveBeenCalledWith(trustedPath);

    revealPath.mockClear();
    await expect(
      manager.handlers.reveal_local_project!({
        localProjectId: `lp_${"2".repeat(32)}`
      })
    ).resolves.toEqual({
      ok: false,
      error: "Local Project path is unavailable."
    });
    expect(revealPath).not.toHaveBeenCalled();

    await expect(
      manager.handlers.reveal_local_project!({
        path: "/Applications/Calculator.app"
      })
    ).rejects.toThrow("Desktop command arguments are invalid");
    expect(revealPath).not.toHaveBeenCalled();
    rmSync(koedHome, { recursive: true, force: true });
  });

  it("does not fall back to opening a file URL when Project reveal is unavailable", async () => {
    const openExternal = vi.fn(async () => undefined);
    const manager = createKoedServerManager({
      repoRoot: "/repo",
      cliPath: "/repo/cli.js",
      environment: {},
      createCliInvocation: (args) => ({
        command: "/node",
        args: ["/repo/cli.js", ...args],
        env: {}
      }),
      existsSync: () => true,
      execFile: (_command, _args, _options, callback) =>
        callback(null, JSON.stringify({ ok: true }), ""),
      spawn: () => childProcess() as never,
      openExternal
    });

    await expect(
      manager.handlers.reveal_local_project!({
        localProjectId: `lp_${"1".repeat(32)}`
      })
    ).resolves.toEqual({
      ok: false,
      error: "Local Project reveal is unavailable."
    });
    expect(openExternal).not.toHaveBeenCalled();
  });
});
