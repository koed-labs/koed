import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  type PathLike
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  aggregateState,
  fetchHistoricalActivity,
  collectKoedServerDoctor,
  collectKoedServerStartupStatus,
  collectKoedServerStatus,
  healthy,
  inspectCodex,
  inspectPrivacyRuntimeConfiguration,
  inspectAiClientFlowReadiness,
  inspectAiClientInstanceReadiness,
  inspectAiClientReadiness,
  inspectHistoricalIngestion,
  inspectClaudeCode,
  inspectPi,
  needsAttention,
  notConfigured,
  statusFromApiReady
} from "./status.js";
import {
  aiClientConnectionRevision,
  grantAiClientConnection,
  readAiClientConnections,
  readAntigravityHistoricalImportConsent,
  revokeAiClientConnection
} from "@koed-labs/shared/ai-client-connections";
import { resolveKoedServerPaths } from "./paths.js";
import { repairCodexIntegration } from "./setup.js";
const temps: string[] = [];
const tempDir = () => {
  const path = mkdtempSync(resolve(tmpdir(), "koed-server-status-"));
  temps.push(path);
  return path;
};

const response = (
  ok: boolean,
  status: number,
  body: unknown,
  headers: HeadersInit = {}
): Response =>
  ({
    ok,
    status,
    headers: new Headers(headers),
    text: async () => JSON.stringify(body),
    json: async () => body
  }) as Response;

describe("historical activity", () => {
  it.each(["signed out", "unknown", "expired"] as const)(
    "reports an actionable LCM wait only for a current signed-out assignment (%s)",
    async (authentication) => {
      const root = tempDir();
      const now = new Date("2026-01-01T00:01:00.000Z");
      const state = resolve(root, "state");
      mkdirSync(state);
      writeFileSync(
        resolve(state, "codex-historical-ingestion.json"),
        JSON.stringify({
          version: 2,
          selectionFrozen: true,
          selections: [{ candidateId: "codex", rawExhausted: true }],
          progress: {
            updatedAt: now.toISOString(),
            lastBatchState: "source_exhausted",
            waitReason: "lcm_summary"
          }
        })
      );
      const instanceId = "codex.default";
      const status = await collectKoedServerStatus(
        {
          KOED_HOME: root,
          KOED_REPO_ROOT: root,
          KOED_RUNTIME_MODE: "external",
          KOED_DEPENDENCY_MODE: "external",
          MEMORY_API_TOKEN: "local-token"
        },
        {
          now: () => now,
          spawnSync: () => spawnResult(""),
          fetch: async (url) => {
            if (
              new URL(String(url)).pathname !==
              "/v1/memory/local-agent-settings"
            )
              return response(true, 200, { checks: [] });
            return response(true, 200, {
              settings: [
                {
                  flowKey: "lcm_summary",
                  provider: "codex",
                  aiClientInstanceId: instanceId,
                  model: "test-model",
                  reasoningEffort: "low",
                  timeoutMs: 30_000,
                  maxAttempts: 1
                }
              ],
              defaults: {},
              instances: [
                {
                  instanceId,
                  driverId: "codex",
                  displayName: "Codex",
                  configIdentityHash: "identity"
                }
              ],
              capabilitySnapshots: [
                {
                  instanceId,
                  installationIdentityHash: "identity",
                  authenticationState:
                    authentication === "unknown"
                      ? "unknown"
                      : "unauthenticated",
                  healthState: "healthy",
                  observedAt: "2026-01-01T00:00:00.000Z",
                  expiresAt:
                    authentication === "expired"
                      ? "2026-01-01T00:00:30.000Z"
                      : "2026-01-01T00:10:00.000Z",
                  models: [],
                  capabilities: {}
                }
              ]
            });
          }
        }
      );
      expect(status.historicalIngestion.codex).toMatchObject({
        phase: "processing",
        lifecycle: "waiting",
        waitReason:
          authentication === "signed out"
            ? "lcm_summary_sign_in_required"
            : "lcm_summary"
      });
    }
  );

  it("reports Antigravity App-only progress under the enabled product grant", async () => {
    const koedHome = tempDir();
    const now = new Date("2026-08-10T00:00:00.000Z");
    expect(
      grantAiClientConnection(koedHome, "antigravity", 0, now, {
        antigravityUnified: true,
        historicalImport: true
      })
    ).toBe(true);
    const grant = readAntigravityHistoricalImportConsent(
      koedHome,
      "antigravity-app"
    )!;
    const state = resolve(
      koedHome,
      "state",
      "antigravity-app-historical-ingestion.json"
    );
    writeFileSync(
      state,
      JSON.stringify({
        version: 1,
        selectionScope: grant.id,
        selectionFrozen: true,
        runCompleted: true,
        selections: [{ candidateId: "app-session", terminalState: "completed" }]
      })
    );
    const status = inspectHistoricalIngestion(
      { koedHome },
      {
        readFileSync,
        existsSync,
        now: () => now
      }
    );
    expect(status.antigravity).toBeUndefined();
    expect(status["antigravity-app"]).toMatchObject({
      lifecycle: "completed",
      completed: 1
    });
    const app = {
      id: "app-source",
      aiClient: "antigravity-app",
      sourceSessionId: "app-session",
      rawIngestedRecordCount: 9,
      embeddedEventCount: 6,
      embeddingEligibleEventCount: 7
    };
    const result = await fetchHistoricalActivity({
      koedHome,
      apiUrl: "http://localhost:43300",
      token: "test",
      readFile: (file) => readFileSync(file, "utf8"),
      fetcher: (async (url) =>
        new URL(String(url)).pathname === "/v1/historical-imports"
          ? response(true, 200, { runs: [{ id: "app-run" }] })
          : response(true, 200, { run: { sources: [app] } })) as typeof fetch
    });
    expect(result).toEqual({
      "antigravity-app": { recordsRead: 9, embedded: 6, eligible: 7 }
    });
  });

  it("sums only selected source records and searchable items across runs", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === "/v1/historical-imports")
        return response(true, 200, { runs: [{ id: "run-1" }] });
      return response(true, 200, {
        run: {
          sources: [
            {
              id: "a",
              aiClient: "codex",
              sourceSessionId: "selected",
              rawIngestedRecordCount: 47,
              embeddedEventCount: 8,
              embeddingEligibleEventCount: 20
            },
            {
              id: "b",
              aiClient: "codex",
              sourceSessionId: "other",
              rawIngestedRecordCount: 999,
              embeddedEventCount: 999,
              embeddingEligibleEventCount: 999
            }
          ]
        }
      });
    }) as unknown as typeof fetch;
    const activity = await fetchHistoricalActivity({
      koedHome: "/fixture",
      apiUrl: "http://localhost:43300",
      token: "test",
      fetcher,
      readFile: (path) => {
        if (!path.includes("codex-")) throw new Error("missing");
        return JSON.stringify({
          selectionFrozen: true,
          selections: [{ candidateId: "selected" }]
        });
      }
    });
    expect(activity).toEqual({
      codex: { recordsRead: 47, embedded: 8, eligible: 20 }
    });
  });
  it("counts indexed Conversations awaiting summaries, not individual sources", async () => {
    const source = (
      sourceSessionId: string,
      semanticReady: boolean,
      lcmComplete: boolean
    ) => ({
      id: `${sourceSessionId}-source`,
      aiClient: "codex",
      sourceSessionId,
      rawIngestedRecordCount: 1,
      embeddedEventCount: Number(semanticReady),
      embeddingEligibleEventCount: 1,
      semanticReady,
      lcmComplete
    });
    const activity = await fetchHistoricalActivity({
      koedHome: "/fixture",
      apiUrl: "http://localhost:43300",
      token: "test",
      readFile: (file) => {
        if (!file.includes("codex-")) throw new Error("missing");
        return JSON.stringify({
          selectionFrozen: true,
          selections: [
            { candidateId: "one" },
            { candidateId: "child", adapterState: { parentThreadId: "one" } },
            { candidateId: "two" },
            { candidateId: "three" },
            { candidateId: "four", terminalState: "skipped" },
            { candidateId: "partial", terminalState: "completed" },
            {
              candidateId: "skipped-child",
              terminalState: "skipped",
              adapterState: { parentThreadId: "partial" }
            },
            {
              candidateId: "partial-root",
              terminalState: "skipped",
              terminalPartial: true
            },
            { candidateId: "five" },
            {
              candidateId: "unfinished-child",
              adapterState: { parentThreadId: "five" }
            }
          ]
        });
      },
      fetcher: (async (url) =>
        new URL(String(url)).pathname === "/v1/historical-imports"
          ? response(true, 200, { runs: [{ id: "run" }] })
          : response(true, 200, {
              run: {
                sources: [
                  source("one", true, true),
                  source("child", true, false),
                  source("two", true, true),
                  source("three", false, false),
                  source("four", true, false),
                  source("partial", true, false),
                  source("skipped-child", true, true),
                  source("partial-root", true, false),
                  source("five", true, false)
                ]
              }
            })) as typeof fetch
    });
    expect(activity?.codex).toMatchObject({
      indexing: { indexed: 2, pendingSummaries: 1 }
    });
  });

  it("waits for each frozen Claude Code component before reporting searchable history", async () => {
    const source = (
      sourceComponentId: string,
      semanticReady = true,
      lcmComplete = true
    ) => ({
      id: sourceComponentId,
      aiClient: "claude",
      sourceSessionId: "session",
      sourceComponentId,
      rawIngestedRecordCount: 1,
      embeddedEventCount: Number(semanticReady),
      embeddingEligibleEventCount: 1,
      semanticReady,
      lcmComplete
    });
    const sources = [source("main")];
    const activity = () =>
      fetchHistoricalActivity({
        koedHome: "/fixture",
        apiUrl: "http://localhost:43300",
        token: "test",
        readFile: (file) => {
          if (!file.includes("claude-")) throw new Error("missing");
          return JSON.stringify({
            selectionFrozen: true,
            selections: [
              {
                candidateId: "session",
                adapterState: {
                  componentFrontiers: [
                    { componentId: "main" },
                    { componentId: "subagent.one" }
                  ]
                }
              }
            ]
          });
        },
        fetcher: (async (url) =>
          new URL(String(url)).pathname === "/v1/historical-imports"
            ? response(true, 200, { runs: [{ id: "run" }] })
            : response(true, 200, { run: { sources } })) as typeof fetch
      });
    await expect(activity()).resolves.toMatchObject({
      claude: { indexing: { indexed: 0, pendingSummaries: 0 } }
    });
    sources.push(source("history.subagent.one", false, false));
    await expect(activity()).resolves.toMatchObject({
      claude: { indexing: { indexed: 0, pendingSummaries: 0 } }
    });
    sources[1] = source("history.subagent.one", true, false);
    await expect(activity()).resolves.toMatchObject({
      claude: { indexing: { indexed: 1, pendingSummaries: 1 } }
    });
  });

  it("omits incomplete totals when the run list reaches its bound", async () => {
    const fetcher = vi.fn(async () =>
      response(true, 200, {
        runs: Array.from({ length: 20 }, (_, i) => ({ id: String(i) }))
      })
    ) as unknown as typeof fetch;
    const result = await fetchHistoricalActivity({
      koedHome: "/fixture",
      apiUrl: "http://localhost:43300",
      token: "test",
      fetcher,
      readFile: () => JSON.stringify({ selectionFrozen: true, selections: [] })
    });
    expect(result).toBeNull();
  });
});

const healthyReadyPayload = {
  status: "ok",
  checks: [
    { service: "api", status: "ok" },
    { service: "postgres", status: "ok" },
    { service: "postgres-version", status: "ok" },
    { service: "migrations", status: "ok" },
    { service: "pgvector", status: "ok" },
    { service: "redis", status: "ok" },
    { service: "work-queue", status: "ok" },
    { service: "embedding-service", status: "ok" },
    { service: "embedding-model", status: "ok" }
  ]
};

const writeStartupRuntime = (
  root: string,
  runtimeMode: "external" | "developer" | "local-personal"
): void => {
  mkdirSync(resolve(root, "run"), { recursive: true });
  writeFileSync(
    resolve(root, "run/koed-server.json"),
    JSON.stringify({
      pid: 42,
      startedAt: "2026-01-01T00:00:00.000Z",
      repoRoot: root,
      apiUrl: "http://127.0.0.1:43300",
      runtimeMode,
      dependencyMode: "external",
      automaticPorts: false,
      services: [
        "api",
        "worker",
        ...(runtimeMode === "external" ? [] : ["local-ai-runtime"])
      ],
      processes: {
        api: 43,
        worker: 44,
        ...(runtimeMode === "external" ? {} : { localAiRuntime: 45 })
      }
    })
  );
};

const healthyStartupFetcher = (apiTokenStatus = 200): typeof fetch =>
  (async (input) => {
    const url = String(input);
    if (url.endsWith("/ready")) {
      return response(true, 200, healthyReadyPayload);
    }
    if (url.endsWith("/health")) {
      return response(true, 200, { status: "ok" });
    }
    if (url.endsWith("/v1/runtime/status")) {
      return response(true, 200, { status: "ok" });
    }
    if (url.endsWith("/v1/access/check")) {
      return response(apiTokenStatus === 200, apiTokenStatus, {});
    }
    return response(true, 200, {});
  }) as typeof fetch;

const spawnResult = (stdout: string, status = 0) =>
  ({ stdout, stderr: "", status, signal: null, pid: 1, output: [] }) as never;

const codexIntegrationConfig = (
  repoRoot: string,
  koedHome = repoRoot,
  codexHome = resolve(repoRoot, ".codex")
) => {
  const guidance = "# Koed Memory\n\nConsult Koed before substantive work.";
  mkdirSync(resolve(repoRoot, "packages/mcp-server/dist/prompts"), {
    recursive: true
  });
  writeFileSync(
    resolve(
      repoRoot,
      "packages/mcp-server/dist/prompts/codex-global-agent-guidance.md"
    ),
    `${guidance}\n`
  );
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(
    resolve(codexHome, "AGENTS.md"),
    `<!-- >>> koed-memory-guidance -->\n${guidance}\n<!-- <<< koed-memory-guidance -->\n`
  );
  return `# >>> koed
[mcp_servers.koed]
command = "node"
args = ["${resolve(repoRoot, "packages/mcp-server/dist/cli.js")}"]

[mcp_servers.koed.env]
KOED_HOME = "${koedHome}"

${[
  "PreToolUse",
  "SessionStart",
  "UserPromptSubmit",
  "PostToolUse",
  "Stop",
  "SubagentStart",
  "SubagentStop"
]
  .map(
    (eventName) => `[[hooks.${eventName}]]
[[hooks.${eventName}.hooks]]
type = "command"
command = "node /opt/koed/capture-hook.js"
timeout = 10`
  )
  .join("\n\n")}
# <<< koed
`;
};

afterEach(() => {
  for (const path of temps.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe("Codex installation status", () => {
  it("detects fallback-discovered Codex before first-time configuration", async () => {
    const root = tempDir();
    const environment = { HOME: root, PATH: "/usr/bin:/bin", KOED_HOME: root };
    const status = await inspectCodex(
      environment,
      resolveKoedServerPaths(environment),
      {
        fetch: globalThis.fetch.bind(globalThis),
        spawnSync: (() => spawnResult("codex-cli 0.152.1\n")) as never,
        existsSync,
        readFileSync,
        resolvePiExecutable: () => "/bin/sh",
        resolveClaudeExecutable: () => "/bin/sh",
        resolveCodexExecutable: () => "/opt/homebrew/bin/codex",
        checkPid: () => true,
        delay: async () => undefined,
        now: () => new Date()
      },
      true
    );

    expect(status).toMatchObject({
      state: "not_configured",
      configured: false,
      detected: true,
      details: {
        executable: "/opt/homebrew/bin/codex",
        version: "codex-cli 0.152.1"
      }
    });
  });

  it("detects fallback-discovered Codex with an existing unconfigured profile", async () => {
    const root = tempDir();
    const codexHome = resolve(root, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(resolve(codexHome, "config.toml"), 'profile = "default"\n');
    const environment = { HOME: root, PATH: "/usr/bin:/bin", KOED_HOME: root };
    const status = await inspectCodex(
      environment,
      resolveKoedServerPaths(environment),
      {
        fetch: globalThis.fetch.bind(globalThis),
        spawnSync: (() => spawnResult("codex-cli 0.152.1\n")) as never,
        existsSync,
        readFileSync,
        resolvePiExecutable: () => "/bin/sh",
        resolveClaudeExecutable: () => "/bin/sh",
        resolveCodexExecutable: () => "/opt/homebrew/bin/codex",
        checkPid: () => true,
        delay: async () => undefined,
        now: () => new Date()
      },
      true
    );

    expect(status).toMatchObject({
      state: "not_configured",
      configured: false,
      detected: true,
      details: {
        executable: "/opt/homebrew/bin/codex",
        version: "codex-cli 0.152.1",
        codexConfigPath: resolve(codexHome, "config.toml")
      }
    });
  });
});

describe("startup status", () => {
  it.each(["team_self_hosted", "private_vps"])(
    "keeps a %s external Team backend healthy without a Personal API Token",
    async (deploymentProfile) => {
      const root = tempDir();
      writeStartupRuntime(root, "external");

      const status = await collectKoedServerStartupStatus(
        {
          KOED_HOME: root,
          KOED_REPO_ROOT: root,
          KOED_RUNTIME_MODE: "external",
          KOED_DEPENDENCY_MODE: "external",
          KOED_DEPLOYMENT_PROFILE: deploymentProfile,
          KOED_TEAM_COLLABORATION_ENABLED: "true",
          DATABASE_URL: "postgres://operator/database",
          REDIS_URL: "redis://operator:6379",
          EMBEDDING_SERVICE_URL: "http://embedding:8000",
          PRIVACY_SERVICE_URL: "http://privacy:8092",
          PRIVACY_SERVICE_TOKEN: "privacy-service-token",
          PRIVACY_RUNTIME_CONTROL_TOKEN: "privacy-control-token"
        },
        {
          fetch: healthyStartupFetcher(),
          checkPid: (pid) => [42, 43, 44].includes(pid),
          now: () => new Date("2026-01-01T00:00:00.000Z")
        }
      );

      expect(status).toMatchObject({
        ok: true,
        state: "healthy",
        runtimeMode: "external",
        api: { state: "healthy" },
        database: { state: "healthy" },
        redis: { state: "healthy" },
        workerQueues: { state: "healthy" },
        embeddingService: { state: "healthy" },
        privacyService: { state: "healthy" },
        localAiRuntime: { state: "healthy" },
        apiToken: { state: "not_configured", configured: false }
      });
    }
  );

  it.each([401, 403])(
    "reports an external runtime's rejected Personal API Token at HTTP %s without failing startup",
    async (apiTokenStatus) => {
      const root = tempDir();
      writeStartupRuntime(root, "external");

      const status = await collectKoedServerStartupStatus(
        {
          KOED_HOME: root,
          KOED_REPO_ROOT: root,
          KOED_RUNTIME_MODE: "external",
          KOED_DEPENDENCY_MODE: "external",
          DATABASE_URL: "postgres://operator/database",
          REDIS_URL: "redis://operator:6379",
          EMBEDDING_SERVICE_URL: "http://embedding:8000",
          MEMORY_API_TOKEN: "rejected-personal-token"
        },
        {
          fetch: healthyStartupFetcher(apiTokenStatus),
          checkPid: (pid) => [42, 43, 44].includes(pid),
          now: () => new Date("2026-01-01T00:00:00.000Z")
        }
      );

      expect(status).toMatchObject({
        ok: true,
        state: "healthy",
        apiToken: { state: "needs_attention", configured: true }
      });
    }
  );

  it("never connects AI Clients from a status check", async () => {
    const root = tempDir();
    writeStartupRuntime(root, "external");
    mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
    writeFileSync(resolve(root, "packages/mcp-server/dist/cli.js"), "");
    const revokeAiClientConnection = vi.fn(() => true);
    await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_RUNTIME_MODE: "external",
        KOED_DEPENDENCY_MODE: "external",
        DATABASE_URL: "postgres://operator/database",
        REDIS_URL: "redis://operator:6379",
        EMBEDDING_SERVICE_URL: "http://embedding:8000"
      },
      {
        fetch: healthyStartupFetcher(),
        spawnSync: () => spawnResult("", 0),
        checkPid: (pid: number) => [42, 43, 44].includes(pid),
        now: () => new Date("2026-01-01T00:00:00.000Z"),
        revokeAiClientConnection
      }
    );

    expect(readAiClientConnections(root)).toBeNull();
    // Nothing was connected, so there was nothing to disconnect.
    expect(revokeAiClientConnection).not.toHaveBeenCalled();
  });

  it.each([
    ["pi", "locator failure", true, true],
    ["pi", "version failure", true, true],
    ["pi", "list failure", true, true],
    ["pi", "list failure", false, false],
    ["pi", "absent", true, false],
    ["claude", "version failure", true, true],
    ["claude", "mcp failure", true, true],
    ["claude", "mcp failure", false, false],
    ["claude", "mcp exit failure", true, true],
    ["claude", "mcp missing", true, false],
    ["claude", "absent", true, false],
    ["claude", "absent after reconnect", true, true],
    ["claude", "healthy", false, false],
    ["claude", "healthy", true, true]
  ] as const)(
    "keeps %s connection on %s when previously %s unless positively removed",
    async (client, scenario, previous, expected) => {
      const root = tempDir();
      writeStartupRuntime(root, "external");
      const runtime = resolve(root, "packages/mcp-server/dist");
      const hook = resolve(runtime, "capture-hook.js");
      const settings = resolve(root, ".claude/settings.json");
      mkdirSync(runtime, { recursive: true });
      mkdirSync(resolve(root, ".claude"), { recursive: true });
      mkdirSync(resolve(root, "integrations/pi/extensions"), {
        recursive: true
      });
      writeFileSync(resolve(runtime, "cli.js"), "");
      writeFileSync(hook, "");
      writeFileSync(resolve(root, "integrations/pi/extensions/koed.mjs"), "");
      writeFileSync(
        settings,
        JSON.stringify({
          hooks: Object.fromEntries(
            [
              "PreToolUse",
              "SessionStart",
              "UserPromptSubmit",
              "PostToolUse",
              "PostToolUseFailure",
              "Stop",
              "StopFailure",
              "SubagentStart",
              "SubagentStop",
              "SessionEnd"
            ].map((event) => [
              event,
              [{ hooks: [{ command: `node ${hook}` }] }]
            ])
          )
        })
      );
      if (previous)
        grantAiClientConnection(
          root,
          client,
          aiClientConnectionRevision(root, client)
        );
      else revokeAiClientConnection(root, client);
      const failure = {
        stdout: "",
        stderr: "",
        status: null,
        signal: "SIGTERM",
        pid: 1,
        output: [],
        error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })
      } as never;
      const status = await collectKoedServerStatus(
        {
          HOME: root,
          KOED_HOME: root,
          KOED_REPO_ROOT: root,
          CLAUDE_SETTINGS_PATH: settings,
          KOED_RUNTIME_MODE: "external",
          KOED_DEPENDENCY_MODE: "external",
          DATABASE_URL: "postgres://operator/database",
          REDIS_URL: "redis://operator:6379",
          EMBEDDING_SERVICE_URL: "http://embedding:8000"
        },
        {
          fetch: healthyStartupFetcher(),
          resolvePiExecutable: () => {
            if (scenario === "locator failure")
              throw new Error("Pi was not found.");
            return "/opt/pi";
          },
          resolveClaudeExecutable: () => "/opt/claude",
          spawnSync: (command: string, args: string[]) => {
            const isPi = command === "/opt/pi";
            const isClaude = command === "/opt/claude";
            if (
              ((client === "pi" && isPi) ||
                (client === "claude" && isClaude)) &&
              ((scenario === "version failure" && args[0] === "--version") ||
                (scenario === "list failure" && args[0] === "list") ||
                (scenario === "mcp failure" && args[0] === "mcp"))
            )
              return failure;
            if (args[0] === "--version")
              return spawnResult(isPi ? "0.85.1" : "2.1.227 (Claude Code)");
            if (isPi && args[0] === "list")
              return spawnResult(
                scenario === "absent" && client === "pi"
                  ? ""
                  : resolve(root, "integrations/pi")
              );
            if (isClaude && args[0] === "mcp") {
              if (scenario === "absent after reconnect") {
                // Removal and a new setup finish while this check runs.
                revokeAiClientConnection(root, "claude");
                grantAiClientConnection(
                  root,
                  "claude",
                  aiClientConnectionRevision(root, "claude")
                );
              }
              if (client === "claude" && scenario === "mcp exit failure")
                return spawnResult("unexpected failure", 1);
              if (client === "claude" && scenario === "mcp missing")
                return spawnResult("MCP server not found", 1);
              return spawnResult(
                scenario.startsWith("absent") && client === "claude"
                  ? "unrelated"
                  : `Command: node\nArgs: ${resolve(runtime, "cli.js")}\nKOED_HOME=${root}`
              );
            }
            return spawnResult('{"loggedIn":true}');
          },
          checkPid: (pid: number) => [42, 43, 44].includes(pid)
        }
      );
      expect(readAiClientConnections(root)?.clients[client]?.connected).toBe(
        expected
      );
      if (scenario === "healthy") {
        expect(status.claudeCode).toMatchObject({
          configured: true,
          state: previous ? "healthy" : "needs_attention",
          details: { captureConnected: previous }
        });
      }
    }
  );

  it("keeps full external core status healthy while reporting a missing Personal API Token", async () => {
    const root = tempDir();
    writeStartupRuntime(root, "external");
    mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
    writeFileSync(resolve(root, "packages/mcp-server/dist/cli.js"), "");
    const environment = {
      KOED_HOME: root,
      KOED_REPO_ROOT: root,
      KOED_RUNTIME_MODE: "external",
      KOED_DEPENDENCY_MODE: "external",
      DATABASE_URL: "postgres://operator/database",
      REDIS_URL: "redis://operator:6379",
      EMBEDDING_SERVICE_URL: "http://embedding:8000"
    };
    const dependencies = {
      fetch: healthyStartupFetcher(),
      spawnSync: () => spawnResult("", 0),
      checkPid: (pid: number) => [42, 43, 44].includes(pid),
      now: () => new Date("2026-01-01T00:00:00.000Z")
    };

    const status = await collectKoedServerStatus(environment, dependencies);
    const doctor = await collectKoedServerDoctor(environment, dependencies);

    expect(status).toMatchObject({
      ok: true,
      state: "healthy",
      runtimeMode: "external",
      apiToken: { state: "not_configured", configured: false },
      localAiRuntime: { state: "healthy" },
      core: { state: "healthy" }
    });
    expect(Object.keys(status.core.components)).toEqual([
      "api",
      "database",
      "redis",
      "workerQueues",
      "embeddingService",
      "privacyService",
      "mcpServer"
    ]);
    expect(status.core.components).not.toHaveProperty("apiToken");
    expect(status.core.components).not.toHaveProperty("localAiRuntime");
    expect(doctor).toMatchObject({
      ok: true,
      state: "healthy",
      summary: "Koed local control plane is healthy.",
      runtimeMode: "external"
    });
    expect(
      doctor.checks.find((check) => check.id === "apiToken")
    ).toMatchObject({ state: "not_configured", configured: false });
  });

  it.each(["developer", "local-personal"] as const)(
    "keeps the Personal API Token blocking for %s runtime startup",
    async (runtimeMode) => {
      const root = tempDir();
      writeStartupRuntime(root, runtimeMode);

      const status = await collectKoedServerStartupStatus(
        {
          KOED_HOME: root,
          KOED_REPO_ROOT: root,
          KOED_RUNTIME_MODE: runtimeMode,
          KOED_DEPENDENCY_MODE: "external",
          DATABASE_URL: "postgres://operator/database",
          REDIS_URL: "redis://operator:6379",
          EMBEDDING_SERVICE_URL: "http://embedding:8000"
        },
        {
          fetch: healthyStartupFetcher(),
          checkPid: (pid) => [42, 43, 44, 45].includes(pid),
          now: () => new Date("2026-01-01T00:00:00.000Z")
        }
      );

      expect(status).toMatchObject({
        ok: false,
        state: "not_configured",
        localAiRuntime: { state: "healthy" },
        apiToken: { state: "not_configured", configured: false }
      });
    }
  );

  it("uses individual readiness checks and live process health without deep diagnostics", async () => {
    const root = tempDir();
    mkdirSync(resolve(root, "run"), { recursive: true });
    writeFileSync(
      resolve(root, "run/koed-server.json"),
      JSON.stringify({
        pid: 42,
        startedAt: "2026-01-01T00:00:00.000Z",
        repoRoot: root,
        apiUrl: "http://127.0.0.1:43300",
        runtimeMode: "developer",
        dependencyMode: "bundled-local",
        automaticPorts: true,
        services: [
          "api",
          "worker",
          "local-ai-runtime",
          "privacy-service-native"
        ],
        processes: { api: 45, worker: 43, localAiRuntime: 44 }
      })
    );
    const fetchedUrls: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.endsWith("/ready")) {
        return response(false, 503, {
          status: "error",
          checks: [
            { service: "api", status: "ok" },
            { service: "postgres", status: "ok" },
            { service: "postgres-version", status: "ok" },
            { service: "migrations", status: "ok" },
            { service: "pgvector", status: "ok" },
            { service: "work-queue", status: "ok" },
            { service: "embedding-service", status: "degraded" },
            { service: "embedding-model", status: "degraded" }
          ]
        });
      }
      if (url.endsWith("/health")) {
        return response(true, 200, { status: "ok" });
      }
      return response(true, 200, {});
    });

    const status = await collectKoedServerStartupStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_AUTO_PORTS: "1",
        KOED_DEPENDENCY_MODE: "bundled-local",
        KOED_RUNTIME_MODE: "developer",
        KOED_TEAM_COLLABORATION_ENABLED: "true",
        WORK_QUEUE_BACKEND: "local",
        MEMORY_API_TOKEN: "test-token",
        PRIVACY_RUNTIME_CONTROL_TOKEN: "privacy-control-token"
      },
      {
        existsSync: () => true,
        fetch: fetcher,
        checkPid: (pid) => [42, 43, 44].includes(pid),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status).toMatchObject({
      ok: false,
      state: "needs_attention",
      generatedAt: "2026-01-01T00:00:00.000Z",
      api: { state: "healthy", url: "http://127.0.0.1:43300" },
      database: { state: "healthy" },
      redis: { state: "healthy" },
      workerQueues: { state: "healthy" },
      embeddingService: { state: "needs_attention" },
      privacyService: { state: "healthy" },
      localAiRuntime: { state: "healthy" },
      apiToken: { state: "healthy", configured: true }
    });
    expect(fetchedUrls).toContain("http://127.0.0.1:43300/ready");
    expect(fetchedUrls.some((url) => url.endsWith(":8092/health"))).toBe(true);
    expect(fetchedUrls.every((url) => !url.includes("models/status"))).toBe(
      true
    );
  });

  it("does not trust health responses when Desktop runtime ownership is stale", async () => {
    const root = tempDir();
    mkdirSync(resolve(root, "run"), { recursive: true });
    writeFileSync(
      resolve(root, "run/koed-server.json"),
      JSON.stringify({
        pid: 42,
        startedAt: "2026-01-01T00:00:00.000Z",
        repoRoot: root,
        apiUrl: "http://127.0.0.1:43300",
        runtimeMode: "local-personal",
        dependencyMode: "bundled-local",
        automaticPorts: true,
        services: ["api"],
        processes: { api: 43 }
      })
    );
    const fetcher = vi.fn<typeof fetch>(async () =>
      response(true, 200, {
        checks: [{ service: "api", status: "ok" }]
      })
    );

    const status = await collectKoedServerStartupStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_AUTO_PORTS: "1",
        KOED_DEPENDENCY_MODE: "bundled-local"
      },
      {
        fetch: fetcher,
        checkPid: () => false,
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.api.state).toBe("needs_attention");
    expect(status.localAiRuntime.state).toBe("needs_attention");
    expect(
      fetcher.mock.calls.some(([url]) => String(url).endsWith("/ready"))
    ).toBe(false);
  });
});

describe("status state aggregation", () => {
  it("reports client-neutral capability readiness without treating core as client setup", async () => {
    const component = (
      state: "healthy" | "needs_attention" | "not_configured"
    ) => ({
      state,
      message: `${state} check`
    });
    const clients = inspectAiClientReadiness({
      codex: { ...component("healthy"), configured: true },
      claudeCode: {
        ...component("needs_attention"),
        configured: false,
        detected: true
      },
      pi: {
        ...component("healthy"),
        configured: true,
        detected: true,
        details: { version: "0.84.2", authenticated: true }
      },
      codexTranscriptWatcher: component("healthy"),
      claudeTranscriptWatcher: component("healthy"),
      mcpServer: component("healthy"),
      localAiRuntime: component("healthy"),
      now: "2026-01-01T00:00:00.000Z"
    });

    expect(clients.codex!.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "automatic_capture",
          readiness: "ready"
        }),
        expect.objectContaining({ id: "mcp_recall", readiness: "unknown" })
      ])
    );
    expect(clients.claude!.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "automatic_capture",
          readiness: "not_ready"
        })
      ])
    );
    expect(clients.pi!.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "managed_conversation_start",
          support: "unsupported"
        })
      ])
    );
    expect(clients.claude!.profile.state).toBe("needs_attention");
    expect(clients.codex!.profile.state).toBe("healthy");
  });
  it.each([true, false])(
    "identifies missing registration only for configured profiles (configured: %s)",
    (configured) => {
      const component = (
        state: "healthy" | "needs_attention" | "not_configured"
      ) => ({
        state,
        message: `${state} check`
      });
      const clients = inspectAiClientReadiness({
        codex: { ...component("healthy"), configured: true },
        claudeCode: {
          ...component(configured ? "healthy" : "not_configured"),
          configured,
          detected: true
        },
        pi: {
          ...component("healthy"),
          configured: true,
          detected: true,
          details: { version: "0.84.2", authenticated: true }
        },
        codexTranscriptWatcher: component("healthy"),
        claudeTranscriptWatcher: component("healthy"),
        mcpServer: component("healthy"),
        localAiRuntime: component("healthy"),
        capabilityReadModel: { instances: [], capabilitySnapshots: [] },
        now: "2026-01-01T00:00:00.000Z"
      });

      const synthesis = clients.claude!.capabilities.find(
        (capability) => capability.id === "local_synthesis"
      );
      expect(synthesis?.readiness).toBe(configured ? "not_ready" : "unknown");
      expect(
        synthesis?.diagnostics.some(
          (diagnostic) => diagnostic.code === "instance_not_registered"
        )
      ).toBe(configured);
    }
  );
  it.each([
    ["registered", undefined],
    ["missing", "local_registration_missing"],
    ["missing custom", "local_registration_missing"],
    ["disabled", "local_registration_disabled"],
    ["conflict", "local_registration_conflict"],
    ["unreadable", "local_registry_unreadable"]
  ])(
    "distinguishes %s local registration from a retained backend instance",
    (registration, expectedDiagnostic) => {
      const instanceId =
        registration === "missing custom" ? "claude.custom" : "claude.default";
      const component = (
        state: "healthy" | "needs_attention" | "not_configured"
      ) => ({
        state,
        message: `${state} check`
      });
      const clients = inspectAiClientReadiness({
        codex: { ...component("healthy"), configured: true },
        claudeCode: {
          ...component("healthy"),
          configured: true,
          detected: true
        },
        pi: {
          ...component("healthy"),
          configured: true,
          detected: true,
          details: { version: "0.84.2", authenticated: true }
        },
        codexTranscriptWatcher: component("healthy"),
        claudeTranscriptWatcher: component("healthy"),
        mcpServer: component("healthy"),
        localAiRuntime: component("healthy"),
        capabilityReadModel: {
          instances: [
            {
              instanceId,
              driverId: "claude",
              displayName: "Claude Code"
            }
          ],
          capabilitySnapshots: []
        },
        instanceId,
        localAiClientInstances:
          registration === "unreadable"
            ? undefined
            : registration.startsWith("missing")
              ? []
              : [
                  {
                    instanceId,
                    driverId: registration === "conflict" ? "codex" : "claude",
                    enabled: registration !== "disabled"
                  }
                ],
        localAiClientRegistryError:
          registration === "unreadable"
            ? "Registry could not be read"
            : undefined,
        now: "2026-01-01T00:00:00.000Z"
      });

      const synthesis = clients.claude!.capabilities.find(
        (capability) => capability.id === "local_synthesis"
      );
      expect(synthesis?.readiness).toBe(
        expectedDiagnostic ? "not_ready" : "unknown"
      );
      expect(
        synthesis?.diagnostics
          .map(({ code }) => code)
          .filter((code) => code.startsWith("local_registr"))
      ).toEqual(expectedDiagnostic ? [expectedDiagnostic] : []);
      expect(
        synthesis?.diagnostics.some(
          (diagnostic) => diagnostic.code === "instance_not_registered"
        )
      ).toBe(registration === "missing");
    }
  );

  it.each([
    ["codex", "hook"],
    ["codex", "consent"],
    ["claude", "consent"],
    ["pi", "consent"],
    ["codex", "unknown"]
  ] as const)(
    "reports %s capture with %s independently of watcher health",
    (id, fault) => {
      const profile = {
        ...healthy("Profile configured", {
          captureConnected: fault !== "consent"
        }),
        configured: true,
        detected: true
      };
      const watcher = healthy("Watcher is running");
      const input = {
        codex: profile,
        claudeCode: profile,
        pi: profile,
        captureHook:
          fault === "hook"
            ? {
                state: "needs_attention" as const,
                message: "Hook ownership invalid",
                details: { missingEvents: [] }
              }
            : {
                state: "needs_attention" as const,
                details: { kind: "inspection_error" }
              },
        codexTranscriptWatcher: watcher,
        claudeTranscriptWatcher: watcher,
        piTranscriptWatcher: watcher,
        mcpServer: healthy(),
        localAiRuntime: healthy(),
        now: "2026-01-01T00:01:00.000Z"
      };
      const capture = inspectAiClientReadiness(input)[id]?.capabilities.find(
        ({ id }) => id === "automatic_capture"
      );
      expect(capture?.readiness).toBe(
        fault === "unknown" ? "unknown" : "not_ready"
      );
      expect(capture?.diagnostics[0]?.message).not.toContain(
        "Watcher is running"
      );
      expect(watcher.state).toBe("healthy");
    }
  );

  it("keeps Claude capture ready when MCP profile configuration needs repair", async () => {
    const clients = inspectAiClientReadiness({
      codex: { ...notConfigured("Codex unavailable"), configured: false },
      claudeCode: {
        ...notConfigured("Claude MCP configuration is incomplete", undefined, {
          captureConfigured: true,
          mcpConfigured: false,
          version: "2.1.227"
        }),
        configured: false,
        detected: true
      },
      pi: {
        ...notConfigured("Pi unavailable"),
        configured: false,
        detected: false
      },
      codexTranscriptWatcher: notConfigured("Codex watcher disabled"),
      claudeTranscriptWatcher: healthy("Claude watcher is running"),
      mcpServer: healthy("MCP Server is running"),
      localAiRuntime: healthy("Local AI Runtime is running"),
      now: "2026-01-01T00:01:00.000Z"
    });

    expect(clients.claude!.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "automatic_capture",
          readiness: "ready"
        }),
        expect.objectContaining({ id: "mcp_recall", readiness: "unknown" })
      ])
    );
  });

  it("does not trust a ready Claude MCP descriptor when authentication is unknown", async () => {
    const clients = inspectAiClientReadiness({
      codex: { ...notConfigured("Codex unavailable"), configured: false },
      claudeCode: { ...healthy(), configured: true, detected: true },
      pi: {
        ...notConfigured("Pi unavailable"),
        configured: false,
        detected: false
      },
      codexTranscriptWatcher: notConfigured("Codex watcher disabled"),
      claudeTranscriptWatcher: healthy("Claude watcher running"),
      mcpServer: healthy("MCP Server running"),
      localAiRuntime: healthy("Local AI Runtime running"),
      capabilityReadModel: {
        instances: [
          {
            instanceId: "claude.default",
            driverId: "claude",
            displayName: "Claude Code"
          }
        ],
        capabilitySnapshots: [
          {
            instanceId: "claude.default",
            clientVersion: "2.1.227",
            authenticationState: "unknown",
            healthState: "healthy",
            models: [],
            capabilities: {
              descriptors: {
                mcp_recall: {
                  id: "mcp_recall",
                  support: "supported",
                  readiness: "ready",
                  diagnostics: []
                }
              }
            },
            observedAt: "2026-01-01T00:00:00.000Z",
            expiresAt: "2026-01-01T00:10:00.000Z"
          }
        ]
      },
      now: "2026-01-01T00:01:00.000Z"
    });

    expect(
      clients.claude!.capabilities.find(
        (capability) => capability.id === "mcp_recall"
      )
    ).toMatchObject({ readiness: "unknown" });
  });

  it("keeps Claude automatic capture ready while signed-out execution stays unavailable", async () => {
    const unauthenticated = (id: string) => ({
      id,
      support: "supported" as const,
      readiness: "unauthenticated" as const,
      diagnostics: []
    });
    const clients = inspectAiClientReadiness({
      codex: {
        ...notConfigured("Codex is not configured."),
        configured: false
      },
      claudeCode: {
        ...needsAttention("Claude Code sign-in required", undefined, {
          version: "2.1.227",
          authenticated: false
        }),
        configured: true,
        detected: true
      },
      pi: {
        ...notConfigured("Pi is not configured."),
        configured: false,
        detected: false
      },
      codexTranscriptWatcher: notConfigured("Codex watcher disabled"),
      claudeTranscriptWatcher: healthy("Claude watcher is running"),
      mcpServer: healthy("MCP Server is running"),
      localAiRuntime: healthy("Local AI Runtime is running"),
      capabilityReadModel: {
        instances: [
          {
            instanceId: "claude.default",
            driverId: "claude",
            displayName: "Claude Code"
          }
        ],
        capabilitySnapshots: [
          {
            instanceId: "claude.default",
            clientVersion: "2.1.227",
            authenticationState: "unauthenticated",
            healthState: "unavailable",
            models: [],
            capabilities: {
              descriptors: {
                automatic_capture: {
                  id: "automatic_capture",
                  support: "supported",
                  readiness: "unknown",
                  diagnostics: []
                },
                mcp_recall: unauthenticated("mcp_recall"),
                local_synthesis: unauthenticated("local_synthesis"),
                managed_conversation_start: unauthenticated(
                  "managed_conversation_start"
                )
              }
            },
            observedAt: "2026-01-01T00:00:00.000Z",
            expiresAt: "2026-01-01T00:10:00.000Z"
          }
        ]
      },
      now: "2026-01-01T00:01:00.000Z"
    });

    expect(clients.claude).toMatchObject({
      authentication: "unauthenticated",
      profile: { state: "needs_attention" }
    });
    expect(clients.claude!.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "automatic_capture",
          readiness: "ready"
        }),
        expect.objectContaining({
          id: "mcp_recall",
          readiness: "unauthenticated"
        }),
        expect.objectContaining({
          id: "local_synthesis",
          readiness: "unauthenticated"
        }),
        expect.objectContaining({
          id: "managed_conversation_start",
          readiness: "unauthenticated"
        }),
        expect.objectContaining({
          id: "managed_conversation_send",
          readiness: "unauthenticated"
        })
      ])
    );
  });

  it.each(["unauthenticated", "unknown"] as const)(
    "overrides an older authenticated snapshot when Claude authentication is %s",
    (authentication) => {
      const unauthenticated = (id: string) => ({
        id,
        support: "supported" as const,
        readiness: "ready" as const,
        diagnostics: []
      });
      const clients = inspectAiClientReadiness({
        codex: {
          ...notConfigured("Codex is not configured."),
          configured: false
        },
        claudeCode: {
          ...needsAttention("Claude Code sign-in required", undefined, {
            version: "2.1.227",
            ...(authentication === "unauthenticated"
              ? { authenticated: false }
              : { authenticationState: "unknown" })
          }),
          configured: true,
          detected: true
        },
        pi: {
          ...notConfigured("Pi is not configured."),
          configured: false,
          detected: false
        },
        codexTranscriptWatcher: notConfigured("Codex watcher disabled"),
        claudeTranscriptWatcher: healthy("Claude watcher is running"),
        mcpServer: healthy("MCP Server is running"),
        localAiRuntime: healthy("Local AI Runtime is running"),
        capabilityReadModel: {
          instances: [
            {
              instanceId: "claude.default",
              driverId: "claude",
              displayName: "Claude Code"
            }
          ],
          capabilitySnapshots: [
            {
              instanceId: "claude.default",
              clientVersion: "2.1.227",
              authenticationState: "authenticated",
              healthState: "healthy",
              models: [{ id: "claude-sonnet", displayName: "Sonnet" }],
              capabilities: {
                descriptors: {
                  automatic_capture: {
                    id: "automatic_capture",
                    support: "supported",
                    readiness: "unknown",
                    diagnostics: []
                  },
                  mcp_recall: unauthenticated("mcp_recall"),
                  local_synthesis: unauthenticated("local_synthesis"),
                  managed_conversation_start: unauthenticated(
                    "managed_conversation_start"
                  )
                }
              },
              observedAt: "2026-01-01T00:00:00.000Z",
              expiresAt: "2026-01-01T00:10:00.000Z"
            }
          ]
        },
        now: "2026-01-01T00:01:00.000Z"
      });

      expect(clients.claude).toMatchObject({
        authentication,
        profile: { state: "needs_attention" }
      });
      expect(clients.claude!.capabilities).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "automatic_capture",
            readiness: "ready"
          }),
          expect.objectContaining({
            id: "mcp_recall",
            readiness: authentication
          }),
          expect.objectContaining({
            id: "local_synthesis",
            readiness: authentication
          }),
          expect.objectContaining({
            id: "managed_conversation_start",
            readiness: authentication
          }),
          expect.objectContaining({
            id: "managed_conversation_send",
            readiness: authentication
          })
        ])
      );
    }
  );

  it("keeps Pi automatic capture ready while model authentication is unavailable", async () => {
    const unauthenticated = (id: string) => ({
      id,
      support: "supported" as const,
      readiness: "unauthenticated" as const,
      diagnostics: []
    });
    const clients = inspectAiClientReadiness({
      codex: { ...notConfigured("Codex unavailable"), configured: false },
      claudeCode: {
        ...notConfigured("Claude unavailable"),
        configured: false,
        detected: false
      },
      pi: {
        ...needsAttention("Pi model authentication required", undefined, {
          version: "0.84.2",
          packageRegistered: true,
          authenticated: false
        }),
        configured: true,
        detected: true
      },
      codexTranscriptWatcher: notConfigured("Codex watcher disabled"),
      claudeTranscriptWatcher: notConfigured("Claude watcher disabled"),
      piTranscriptWatcher: healthy("Pi watcher running"),
      mcpServer: healthy("MCP Server running"),
      localAiRuntime: healthy("Local AI Runtime running"),
      capabilityReadModel: {
        instances: [
          {
            instanceId: "pi.default",
            driverId: "pi",
            displayName: "Pi"
          }
        ],
        capabilitySnapshots: [
          {
            instanceId: "pi.default",
            clientVersion: "0.84.2",
            authenticationState: "unauthenticated",
            healthState: "unavailable",
            models: [],
            capabilities: {
              descriptors: {
                automatic_capture: {
                  id: "automatic_capture",
                  support: "supported",
                  readiness: "unknown",
                  diagnostics: []
                },
                mcp_recall: unauthenticated("mcp_recall"),
                local_synthesis: unauthenticated("local_synthesis")
              }
            },
            observedAt: "2026-01-01T00:00:00.000Z",
            expiresAt: "2026-01-01T00:10:00.000Z"
          }
        ]
      },
      now: "2026-01-01T00:01:00.000Z"
    });

    expect(clients.pi).toMatchObject({ authentication: "unauthenticated" });
    expect(clients.pi!.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "automatic_capture",
          readiness: "ready"
        }),
        expect.objectContaining({
          id: "mcp_recall",
          readiness: "unauthenticated"
        }),
        expect.objectContaining({
          id: "local_synthesis",
          readiness: "unauthenticated"
        }),
        expect.objectContaining({
          id: "managed_conversation_start",
          support: "unsupported"
        })
      ])
    );
  });

  it("reports independent flow assignment readiness from defaults and settings", async () => {
    const readModel = {
      instances: [
        {
          instanceId: "codex.default",
          driverId: "codex" as const,
          displayName: "Codex",
          configIdentityHash: "hash"
        }
      ],
      settings: [
        {
          flowKey: "lcm_summary" as const,
          provider: "codex" as const,
          aiClientInstanceId: "codex.default",
          model: "missing/model",
          reasoningEffort: "low",
          timeoutMs: 120_000,
          maxAttempts: 2
        }
      ],
      defaults: {},
      capabilitySnapshots: [
        {
          instanceId: "codex.default",
          installationIdentityHash: "hash",
          clientVersion: "1.0.0",
          authenticationState: "authenticated" as const,
          healthState: "healthy" as const,
          models: [{ id: "gpt-5.6-luna", supportedReasoningEfforts: ["low"] }],
          capabilities: {
            descriptors: {
              local_synthesis: {
                id: "local_synthesis",
                support: "supported" as const,
                readiness: "ready" as const,
                diagnostics: []
              }
            }
          },
          observedAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2026-01-01T00:10:00.000Z"
        }
      ]
    };
    const readiness = inspectAiClientFlowReadiness({
      environment: {},
      capabilityReadModel: readModel,
      now: "2026-01-01T00:01:00.000Z"
    });
    expect(readiness.lcm_summary.state).toBe("needs_attention");
    expect(readiness.mcp_memory_answer.state).toBe("healthy");
    expect(readiness.session_title.state).toBe("healthy");
    expect(readiness.curated_memory_review.state).toBe("healthy");
    expect(readiness.conversations.state).toBe("needs_attention");
    const conversationReady = inspectAiClientFlowReadiness({
      environment: {},
      capabilityReadModel: {
        ...readModel,
        capabilitySnapshots: readModel.capabilitySnapshots.map((snapshot) => ({
          ...snapshot,
          capabilities: {
            descriptors: {
              managed_conversation_start: {
                id: "managed_conversation_start",
                support: "supported",
                readiness: "ready",
                diagnostics: []
              }
            }
          }
        }))
      },
      now: "2026-01-01T00:01:00.000Z"
    });
    expect(conversationReady.conversations.state).toBe("healthy");
    expect(conversationReady.mcp_memory_answer.state).toBe("needs_attention");
  });

  it("reports explicit unavailable defaults as nonblocking attention", async () => {
    const readiness = inspectAiClientFlowReadiness({
      environment: { MEMORY_ANSWER_PROVIDER: "pi" },
      capabilityReadModel: {
        instances: [],
        capabilitySnapshots: [],
        defaults: {
          mcp_memory_answer: {
            source: "code",
            available: false,
            assignment: null,
            reason: "Operator selected no default."
          }
        }
      },
      now: "2026-01-01T00:00:00.000Z"
    });
    expect(readiness.mcp_memory_answer).toMatchObject({
      state: "needs_attention",
      source: "unavailable",
      assignment: null
    });
  });

  it("keeps CLI Capture separate from a signed-out private Antigravity Memory Model profile", () => {
    const now = "2026-01-01T00:00:00.000Z";
    const clients = inspectAiClientReadiness({
      codex: { ...healthy(), configured: true },
      claudeCode: {
        ...notConfigured("Claude Code not configured."),
        configured: false,
        detected: false
      },
      pi: {
        ...notConfigured("Pi not configured."),
        configured: false,
        detected: false
      },
      antigravity: {
        ...healthy(),
        configured: true,
        detected: true,
        details: {
          captureConnected: true,
          privateMemoryProfile: "selected",
          version: "1.5.24"
        }
      },
      codexTranscriptWatcher: healthy(),
      claudeTranscriptWatcher: notConfigured(
        "Claude Transcript Watcher not configured."
      ),
      mcpServer: healthy(),
      localAiRuntime: healthy(),
      capabilityReadModel: {
        instances: [
          {
            instanceId: "antigravity.default",
            driverId: "antigravity",
            displayName: "Antigravity CLI"
          }
        ],
        capabilitySnapshots: [
          {
            instanceId: "antigravity.default",
            clientVersion: "1.5.22",
            authenticationState: "unauthenticated",
            healthState: "unavailable",
            models: [],
            capabilities: { descriptors: {} },
            observedAt: now,
            expiresAt: "2026-01-01T00:10:00.000Z"
          }
        ]
      },
      now
    });
    expect(clients.antigravity?.version).toBe("1.5.24");
    const capabilities = clients.antigravity?.capabilities;
    expect(
      capabilities?.find(({ id }) => id === "automatic_capture")?.readiness
    ).toBe("ready");
    expect(capabilities?.find(({ id }) => id === "mcp_recall")?.readiness).toBe(
      "unknown"
    );
    expect(
      capabilities?.find(({ id }) => id === "local_synthesis")?.readiness
    ).toBe("unauthenticated");
  });

  it("reports every AI Client instance without removing provider readiness", async () => {
    const baseInput: Parameters<typeof inspectAiClientReadiness>[0] = {
      codex: { ...healthy(), configured: true },
      claudeCode: {
        ...notConfigured("Claude Code is not configured."),
        configured: false,
        detected: false
      },
      pi: {
        ...notConfigured("Pi is not configured."),
        configured: false,
        detected: false
      },
      codexTranscriptWatcher: healthy(),
      claudeTranscriptWatcher: notConfigured(
        "Claude Transcript Watcher is not configured."
      ),
      mcpServer: healthy(),
      localAiRuntime: healthy(),
      capabilityReadModel: {
        instances: [
          {
            instanceId: "codex.default",
            driverId: "codex",
            displayName: "Codex"
          },
          {
            instanceId: "codex.work",
            driverId: "codex",
            displayName: "Codex Work"
          }
        ],
        capabilitySnapshots: ["codex.default", "codex.work"].map(
          (instanceId) => ({
            instanceId,
            clientVersion: "1.0.0",
            authenticationState: "authenticated" as const,
            healthState: "healthy" as const,
            models: [{ id: "model", supportedReasoningEfforts: ["high"] }],
            capabilities: {
              descriptors: {
                local_synthesis: {
                  id: "local_synthesis",
                  support: "supported" as const,
                  readiness: "ready" as const,
                  diagnostics: []
                }
              }
            },
            observedAt: "2026-01-01T00:00:00.000Z",
            expiresAt: "2026-01-01T00:10:00.000Z"
          })
        )
      },
      now: "2026-01-01T00:00:00.000Z"
    };
    const aiClients = inspectAiClientReadiness(baseInput);
    const aiClientInstances = inspectAiClientInstanceReadiness(baseInput);

    expect(aiClients.codex?.instanceId).toBe("codex.default");
    expect(Object.keys(aiClientInstances)).toEqual([
      "codex.default",
      "codex.work"
    ]);
    expect(aiClientInstances["codex.default"]?.instanceId).toBe(
      "codex.default"
    );
    expect(aiClientInstances["codex.work"]).toMatchObject({
      instanceId: "codex.work",
      displayName: "Codex Work"
    });
  });

  it("isolates a broken client inspector from other clients and core status", async () => {
    const root = tempDir();
    const configPath = resolve(root, "config.toml");
    writeFileSync(configPath, "# malformed");
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        CODEX_HOME: root,
        CODEX_CONFIG_PATH: configPath,
        WORK_QUEUE_BACKEND: "local"
      },
      {
        fetch: async () => response(true, 200, { checks: [] }),
        readFileSync: ((path: PathLike) => {
          if (String(path) === configPath)
            throw new Error("broken Codex config");
          return readFileSync(path, "utf8");
        }) as typeof readFileSync,
        spawnSync: () => spawnResult(""),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );
    expect(status.codex.state).toBe("needs_attention");
    expect(status.aiClients.claude).toBeDefined();
    expect(status.aiClients.pi).toBeDefined();
    expect(status.core.state).toBeDefined();
  });

  it.each([
    ["codex", "Codex"],
    ["claude", "Claude Code"],
    ["pi", "Pi"]
  ] as const)(
    "uses %s capability snapshot for readiness",
    (driverId, displayName) => {
      const descriptor = (
        id: string,
        support: "supported" | "unsupported" = "supported"
      ) => ({
        id,
        support,
        readiness: support === "unsupported" ? "unknown" : "ready",
        diagnostics: []
      });
      const clients = inspectAiClientReadiness({
        codex: { ...healthy(), configured: true },
        claudeCode: { ...healthy(), configured: true, detected: true },
        pi: { ...healthy(), configured: true, detected: true },
        codexTranscriptWatcher: healthy(),
        claudeTranscriptWatcher: healthy(),
        mcpServer: healthy(),
        localAiRuntime: needsAttention("runtime unavailable"),
        capabilityReadModel: {
          instances: [
            { instanceId: `${driverId}.default`, driverId, displayName }
          ],
          capabilitySnapshots: [
            {
              instanceId: `${driverId}.default`,
              clientVersion: "1.2.3",
              authenticationState: "authenticated",
              healthState: "healthy",
              models: [{ id: "model" }],
              capabilities: {
                descriptors: {
                  automatic_capture: descriptor("automatic_capture"),
                  mcp_recall: descriptor("mcp_recall"),
                  local_synthesis: descriptor("local_synthesis"),
                  managed_conversation_start: descriptor(
                    "managed_conversation_start",
                    driverId === "pi" ? "unsupported" : "supported"
                  )
                }
              },
              observedAt: "2026-01-01T00:00:00.000Z",
              expiresAt: "2026-01-02T00:00:00.000Z"
            }
          ]
        },
        now: "2026-01-01T00:00:00.000Z"
      });
      const readiness = clients[driverId];
      expect(readiness!.snapshotState).toBe("current");
      expect(readiness!.version).toBe("1.2.3");
      expect(readiness!.capabilities).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "local_synthesis",
            readiness: "ready"
          }),
          expect.objectContaining({
            id: "managed_conversation_start",
            support: driverId === "pi" ? "unsupported" : "supported",
            readiness: driverId === "pi" ? "unknown" : "ready"
          })
        ])
      );
    }
  );

  it("overlays current profile readiness only for unknown capture and recall descriptors", async () => {
    const unknown = (id: string) => ({
      id,
      support: "supported" as const,
      readiness: "unknown" as const,
      diagnostics: []
    });
    const clients = inspectAiClientReadiness({
      codex: { ...healthy(), configured: true },
      claudeCode: { ...healthy(), configured: true, detected: true },
      pi: { ...healthy(), configured: true, detected: true },
      codexTranscriptWatcher: healthy(),
      claudeTranscriptWatcher: healthy(),
      mcpServer: healthy(),
      localAiRuntime: healthy(),
      capabilityReadModel: {
        instances: [
          {
            instanceId: "codex.default",
            driverId: "codex",
            displayName: "Codex"
          }
        ],
        capabilitySnapshots: [
          {
            instanceId: "codex.default",
            clientVersion: "1.2.3",
            authenticationState: "authenticated",
            healthState: "healthy",
            models: [{ id: "model" }],
            capabilities: {
              descriptors: {
                automatic_capture: unknown("automatic_capture"),
                mcp_recall: unknown("mcp_recall"),
                local_synthesis: unknown("local_synthesis"),
                managed_conversation_start: unknown(
                  "managed_conversation_start"
                )
              }
            },
            observedAt: "2026-01-01T00:00:00.000Z",
            expiresAt: "2026-01-02T00:00:00.000Z"
          }
        ]
      },
      now: "2026-01-01T00:00:00.000Z"
    });

    expect(clients.codex!.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "automatic_capture",
          readiness: "ready"
        }),
        expect.objectContaining({ id: "mcp_recall", readiness: "ready" }),
        expect.objectContaining({
          id: "local_synthesis",
          readiness: "unknown"
        }),
        expect.objectContaining({
          id: "managed_conversation_start",
          readiness: "unknown"
        })
      ])
    );
  });

  it("keeps stale execution snapshots non-runnable without downgrading capture", async () => {
    const descriptor = (id: string) => ({
      id,
      support: "supported" as const,
      readiness: "ready" as const,
      diagnostics: []
    });
    const clients = inspectAiClientReadiness({
      codex: { ...healthy(), configured: true },
      claudeCode: { ...healthy(), configured: true, detected: true },
      pi: { ...healthy(), configured: true, detected: true },
      codexTranscriptWatcher: healthy(),
      claudeTranscriptWatcher: healthy(),
      mcpServer: healthy(),
      localAiRuntime: healthy(),
      capabilityReadModel: {
        instances: [
          {
            instanceId: "codex.default",
            driverId: "codex",
            displayName: "Codex"
          }
        ],
        capabilitySnapshots: [
          {
            instanceId: "codex.default",
            clientVersion: "1.2.3",
            authenticationState: "authenticated",
            healthState: "healthy",
            models: [{ id: "model" }],
            capabilities: {
              descriptors: {
                automatic_capture: descriptor("automatic_capture"),
                mcp_recall: descriptor("mcp_recall"),
                local_synthesis: descriptor("local_synthesis"),
                managed_conversation_start: descriptor(
                  "managed_conversation_start"
                )
              }
            },
            observedAt: "2025-12-01T00:00:00.000Z",
            expiresAt: "2025-12-02T00:00:00.000Z"
          }
        ]
      },
      now: "2026-01-01T00:00:00.000Z"
    });
    expect(clients.codex!.snapshotState).toBe("stale");
    expect(clients.codex!.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "automatic_capture",
          readiness: "ready"
        }),
        expect.objectContaining({ id: "mcp_recall", readiness: "stale" }),
        expect.objectContaining({ id: "local_synthesis", readiness: "stale" }),
        expect.objectContaining({
          id: "managed_conversation_start",
          readiness: "stale"
        })
      ])
    );
  });

  it("isolates broken client snapshot from healthy client snapshot", async () => {
    const snapshot = (
      driverId: "codex" | "claude",
      healthState: "healthy" | "unavailable"
    ) => ({
      instanceId: `${driverId}.default`,
      clientVersion: healthState === "healthy" ? "1.2.3" : null,
      authenticationState:
        healthState === "healthy"
          ? ("authenticated" as const)
          : ("unknown" as const),
      healthState,
      models: healthState === "healthy" ? [{ id: "model" }] : [],
      capabilities: {
        descriptors: Object.fromEntries(
          [
            "automatic_capture",
            "mcp_recall",
            "local_synthesis",
            "managed_conversation_start"
          ].map((id) => [
            id,
            {
              id,
              support: "supported",
              readiness: healthState === "healthy" ? "ready" : "unavailable",
              diagnostics: []
            }
          ])
        )
      },
      observedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-02T00:00:00.000Z"
    });
    const clients = inspectAiClientReadiness({
      codex: { ...healthy(), configured: true },
      claudeCode: { ...healthy(), configured: true, detected: true },
      pi: { ...healthy(), configured: true, detected: true },
      codexTranscriptWatcher: healthy(),
      claudeTranscriptWatcher: healthy(),
      mcpServer: healthy(),
      localAiRuntime: healthy(),
      capabilityReadModel: {
        instances: [
          {
            instanceId: "codex.default",
            driverId: "codex",
            displayName: "Codex"
          },
          {
            instanceId: "claude.default",
            driverId: "claude",
            displayName: "Claude Code"
          }
        ],
        capabilitySnapshots: [
          snapshot("codex", "unavailable"),
          snapshot("claude", "healthy")
        ]
      },
      now: "2026-01-01T00:00:00.000Z"
    });
    expect(clients.codex!.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "local_synthesis",
          readiness: "unknown"
        })
      ])
    );
    expect(clients.claude!.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "local_synthesis", readiness: "ready" })
      ])
    );
  });

  it("isolates capability API failure from core status", async () => {
    const root = tempDir();
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        MEMORY_API_TOKEN: "local-token",
        WORK_QUEUE_BACKEND: "local"
      },
      {
        fetch: async (url) => {
          if (String(url).endsWith("/v1/access/check"))
            return response(true, 200, {});
          if (String(url).endsWith("/v1/memory/local-agent-settings")) {
            throw new Error("capability API unavailable");
          }
          return response(true, 200, { checks: [] });
        },
        spawnSync: () => spawnResult(""),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );
    expect(status.core.state).toBeDefined();
    expect(status.aiClients.codex!.snapshotState).toBe("unknown");
    expect(
      status.aiClients.codex!.capabilities.find(
        (capability) => capability.id === "local_synthesis"
      )
    ).toMatchObject({ readiness: "unknown" });
    expect(JSON.stringify(status)).not.toContain("local-token");
  });

  it("includes embedding state, drops malformed payloads, and omits unsupported state", async () => {
    const collect = (embeddingStateBody: unknown, status = 200) =>
      collectKoedServerStatus(
        {
          KOED_HOME: tempDir(),
          KOED_REPO_ROOT: tempDir(),
          HOME: tempDir(),
          MEMORY_API_TOKEN: "local-token",
          WORK_QUEUE_BACKEND: "local"
        },
        {
          fetch: async (url, init) => {
            const path = new URL(String(url)).pathname;
            if (path === "/ready")
              return response(true, 200, healthyReadyPayload);
            if (path === "/v1/embedding-state") {
              expect(new Headers(init?.headers).get("authorization")).toBe(
                "Bearer local-token"
              );
              return response(status === 200, status, embeddingStateBody);
            }
            return response(true, 200, {});
          },
          spawnSync: () => spawnResult(""),
          now: () => new Date("2026-01-01T00:00:00.000Z")
        }
      );
    const state = {
      generatedAt: "2026-01-01T00:00:00.000Z",
      activity: "idle",
      service: { healthy: true, compatible: true },
      queues: { memory: null, lcm: null }
    };

    expect((await collect(state)).embeddingState).toEqual(state);
    expect((await collect({ activity: 3 })).embeddingState).toBeNull();
    expect((await collect({}, 500)).embeddingState).toBeNull();
    expect((await collect({}, 404)).embeddingState).toBeUndefined();
    expect((await collect({}, 403)).embeddingState).toBeUndefined();
  });

  it("reads embedding state when readiness is degraded but not before the managed runtime starts", async () => {
    const state = {
      generatedAt: "2026-01-01T00:00:00.000Z",
      activity: "unavailable",
      service: { healthy: false, compatible: false },
      queues: { memory: null, lcm: null }
    };
    const requested: string[] = [];
    const collect = (environment: NodeJS.ProcessEnv) =>
      collectKoedServerStatus(
        {
          KOED_HOME: tempDir(),
          KOED_REPO_ROOT: tempDir(),
          HOME: tempDir(),
          MEMORY_API_TOKEN: "local-token",
          WORK_QUEUE_BACKEND: "local",
          ...environment
        },
        {
          fetch: async (url) => {
            const path = new URL(String(url)).pathname;
            requested.push(path);
            if (path === "/ready")
              return response(false, 503, healthyReadyPayload);
            if (path === "/v1/embedding-state")
              return response(true, 200, state);
            return response(true, 200, {});
          },
          spawnSync: () => spawnResult(""),
          now: () => new Date("2026-01-01T00:00:00.000Z")
        }
      );

    expect((await collect({})).embeddingState).toEqual(state);
    requested.length = 0;
    expect((await collect({ KOED_AUTO_PORTS: "1" })).embeddingState).toBeNull();
    expect(requested).not.toContain("/v1/embedding-state");
  });

  it("loads persisted User flow assignments into status readiness", async () => {
    const root = tempDir();
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_RUNTIME_MODE: "external",
        KOED_DEPENDENCY_MODE: "external",
        MEMORY_API_TOKEN: "local-token",
        MEMORY_ANSWER_PROVIDER: "claude"
      },
      {
        fetch: async (url) => {
          const pathname = new URL(String(url)).pathname;
          if (pathname === "/v1/access/check") return response(true, 200, {});
          if (pathname === "/v1/memory/local-agent-settings") {
            return response(true, 200, {
              instances: [
                {
                  instanceId: "codex.default",
                  driverId: "codex",
                  displayName: "Codex",
                  enabled: true,
                  configIdentityHash: "identity"
                }
              ],
              settings: [
                {
                  flowKey: "mcp_memory_answer",
                  provider: "codex",
                  aiClientInstanceId: "codex.default",
                  model: "openai/gpt-test",
                  reasoningEffort: "high",
                  timeoutMs: 30_000,
                  maxAttempts: 1
                }
              ],
              defaults: {},
              capabilitySnapshots: [
                {
                  instanceId: "codex.default",
                  installationIdentityHash: "identity",
                  clientVersion: "1.0.0",
                  authenticationState: "authenticated",
                  healthState: "healthy",
                  models: [
                    {
                      fullId: "openai/gpt-test",
                      supportedReasoningEfforts: ["high"]
                    }
                  ],
                  capabilities: {
                    descriptors: {
                      local_synthesis: {
                        id: "local_synthesis",
                        support: "supported",
                        readiness: "ready",
                        diagnostics: []
                      }
                    }
                  },
                  observedAt: "2026-01-01T00:00:00.000Z",
                  expiresAt: "2026-01-01T00:10:00.000Z",
                  stale: false
                }
              ]
            });
          }
          return response(true, 200, { checks: [] });
        },
        spawnSync: () => spawnResult(""),
        now: () => new Date("2026-01-01T00:01:00.000Z")
      }
    );

    expect(status.aiClientFlowReadiness.mcp_memory_answer).toMatchObject({
      state: "healthy",
      source: "setting",
      assignment: {
        provider: "codex",
        model: "openai/gpt-test"
      }
    });
  });

  it("retries a local access-check rate limit once after a short Retry-After", async () => {
    const root = tempDir();
    const delay = vi.fn(async () => undefined);
    let accessAttempts = 0;
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_DEPENDENCY_MODE: "external",
        MEMORY_API_TOKEN: "local-token"
      },
      {
        fetch: async (url) => {
          if (String(url).endsWith("/v1/access/check")) {
            accessAttempts += 1;
            return accessAttempts === 1
              ? response(
                  false,
                  429,
                  {},
                  {
                    "retry-after": "1",
                    "x-koed-rate-limit-source": "local"
                  }
                )
              : response(true, 200, {});
          }
          return response(true, 200, { checks: [] });
        },
        delay,
        spawnSync: () => spawnResult(""),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(accessAttempts).toBe(2);
    expect(delay).toHaveBeenCalledWith(1_000);
    expect(status.apiToken.state).toBe("healthy");
  });

  it("gives the API Token check a longer request timeout", async () => {
    const root = tempDir();
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_DEPENDENCY_MODE: "external",
        MEMORY_API_TOKEN: "local-token"
      },
      {
        fetch: async (url) => {
          if (String(url).endsWith("/v1/access/check"))
            throw new DOMException("aborted", "AbortError");
          return response(true, 200, { checks: [] });
        },
        spawnSync: () => spawnResult(""),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.apiToken.state).toBe("needs_attention");
    expect(JSON.stringify(status.apiToken.details)).toContain(
      "API request timeout after 15000ms"
    );
  });

  it("reports local rate-limit retry metadata when Retry-After exceeds cap", async () => {
    const root = tempDir();
    const delay = vi.fn(async () => undefined);
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_DEPENDENCY_MODE: "external",
        MEMORY_API_TOKEN: "local-token"
      },
      {
        fetch: async (url) =>
          String(url).endsWith("/v1/access/check")
            ? response(
                false,
                429,
                {},
                {
                  "retry-after": "3",
                  "x-koed-rate-limit-source": "local"
                }
              )
            : response(true, 200, { checks: [] }),
        delay,
        spawnSync: () => spawnResult(""),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(delay).not.toHaveBeenCalled();
    expect(status.apiToken).toMatchObject({
      state: "needs_attention",
      details: {
        httpStatus: 429,
        rateLimitSource: "local",
        retryAfter: "3"
      }
    });
  });

  it.each([
    [200, "healthy", "Local API Token authenticated successfully."],
    [401, "needs_attention", "Run koed setup core --json"],
    [403, "needs_attention", "Run koed setup core --json"],
    [503, "needs_attention", "Check Koed API health and rerun diagnostics."]
  ])(
    "maps API Token HTTP %s to safe status action",
    async (httpStatus, state, action) => {
      const root = tempDir();
      const status = await collectKoedServerStatus(
        {
          KOED_HOME: root,
          KOED_REPO_ROOT: root,
          KOED_DEPENDENCY_MODE: "external",
          MEMORY_API_TOKEN: "local-token"
        },
        {
          fetch: async (url) =>
            String(url).endsWith("/v1/access/check")
              ? response(httpStatus === 200, httpStatus, {})
              : response(true, 200, { checks: [] }),
          spawnSync: () => spawnResult(""),
          now: () => new Date("2026-01-01T00:00:00.000Z")
        }
      );

      expect(status.apiToken.state).toBe(state);
      if (httpStatus === 200) {
        expect(status.apiToken.message).toContain(action);
      } else {
        expect(status.apiToken.action).toContain(action);
      }
    }
  );

  it("keeps token unchanged and reports network action when validation fails to connect", async () => {
    const root = tempDir();
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_DEPENDENCY_MODE: "external",
        MEMORY_API_TOKEN: "local-token"
      },
      {
        fetch: async (url) => {
          if (String(url).endsWith("/v1/access/check")) {
            throw new Error("connection refused");
          }
          return response(true, 200, { checks: [] });
        },
        spawnSync: () => spawnResult(""),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.apiToken.state).toBe("needs_attention");
    expect(status.apiToken.action).toContain("Token was not rotated");
  });

  it("prioritizes needs_attention, then not_configured, then starting", async () => {
    expect(aggregateState([healthy(), notConfigured("missing")])).toBe(
      "not_configured"
    );
    expect(aggregateState([healthy(), { state: "starting" }])).toBe("starting");
    expect(
      aggregateState([{ state: "starting" }, notConfigured("missing")])
    ).toBe("not_configured");
    expect(
      aggregateState([{ state: "starting" }, needsAttention("broken")])
    ).toBe("needs_attention");
  });
});

describe("Claude collision diagnostic", () => {
  it.each([true, false])(
    "directs repair to replace the conflicting entry (settings present: %s)",
    async (settingsPresent) => {
      const root = tempDir();
      const environment = { KOED_HOME: root, KOED_REPO_ROOT: root, HOME: root };
      const status = await inspectClaudeCode(
        environment,
        resolveKoedServerPaths(environment),
        {
          existsSync: (path: string) =>
            settingsPresent || !path.endsWith("settings.json"),
          readFileSync: () => "{}",
          resolveClaudeExecutable: () => "/bin/sh",
          spawnSync: (_command: string, args: string[]) =>
            args[0] === "--version"
              ? spawnResult("2.1.267 (Claude Code)")
              : spawnResult(
                  "koed:\n  Args: /other/cli.js\n  Environment:\n    KOED_HOME=/other\n"
                )
        } as never
      );
      expect(status.action).toContain("Repair the Claude Code integration");
      expect(status.action).toContain(
        "replace the user-scoped MCP entry named koed"
      );
      expect(status.action).not.toContain("Rename or remove");
      expect(status.details).toMatchObject({
        mcpEntryConflict: true,
        mcpName: "koed"
      });
    }
  );
});

describe("Pi integration status", () => {
  const discoveredPi = (
    authenticationState:
      | "authenticated"
      | "unauthenticated"
      | "unknown" = "authenticated"
  ) => ({
    now: "2026-01-01T00:01:00.000Z",
    snapshot: {
      instanceId: "pi.default",
      clientVersion: "0.84.2",
      authenticationState,
      healthState: "healthy" as const,
      models:
        authenticationState === "authenticated"
          ? [{ id: "openai/working" }]
          : [],
      capabilities: {},
      observedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:10:00.000Z",
      stale: false
    }
  });

  it.each([false, true])(
    "uses profile evidence after a failed Pi version check (profile present: %s)",
    (hasProfile) => {
      const environment = { KOED_HOME: tempDir() };
      const status = inspectPi(
        environment,
        resolveKoedServerPaths(environment),
        {
          existsSync: () => hasProfile,
          resolvePiExecutable: () => "/opt/pi",
          spawnSync: () => spawnResult("", 127)
        } as never
      );
      expect(status.detected).toBe(hasProfile);
      expect(status.message).toContain("Pi version check failed");
      expect(status.action).toContain("dependencies");
      expect(status.details).toMatchObject({ inspectionState: "unknown" });
    }
  );

  it("explains a Pi profile inspection timeout without recommending repair", async () => {
    const root = tempDir();
    const environment = { KOED_HOME: root };
    const status = inspectPi(environment, resolveKoedServerPaths(environment), {
      existsSync: () => true,
      resolvePiExecutable: () => "/opt/pi",
      spawnSync: (_command: string, args: string[]) =>
        args[0] === "--version"
          ? spawnResult("0.85.1\n")
          : {
              stdout: "",
              stderr: "",
              signal: "SIGTERM",
              pid: 1,
              output: [],
              status: null,
              error: Object.assign(new Error("spawnSync ETIMEDOUT"), {
                code: "ETIMEDOUT"
              })
            }
    } as never);
    expect(status.state).toBe("needs_attention");
    expect(status.message).toContain("timed out");
    expect(status.action).toContain("Check again");
    expect(status.action).not.toContain("Repair");
    expect(status.details).toMatchObject({
      inspectionState: "unknown",
      inspectionErrorCode: "ETIMEDOUT"
    });
  });

  it.each(["missing", "expired", "future", "stale"] as const)(
    "does not trust %s Pi discovery or probe the catalog again",
    (kind) => {
      const root = tempDir();
      const discovery = discoveredPi();
      if (kind === "expired")
        discovery.snapshot.expiresAt = "2026-01-01T00:00:30.000Z";
      if (kind === "future")
        discovery.snapshot.observedAt = "2026-01-01T00:02:00.000Z";
      if (kind === "stale") discovery.snapshot.stale = true;
      const calls: string[] = [];
      const status = inspectPi(
        { KOED_HOME: root },
        resolveKoedServerPaths({ KOED_HOME: root }),
        {
          existsSync: () => true,
          resolvePiExecutable: () => "/opt/pi",
          spawnSync: (_command: string, args: string[]) => {
            calls.push(args[0]!);
            return spawnResult(
              args[0] === "--version"
                ? "0.84.2"
                : `${resolve(root, "integrations/pi")}\n`
            );
          }
        } as never,
        {
          ...discovery,
          snapshot: kind === "missing" ? null : discovery.snapshot
        }
      );
      expect(calls).toEqual(["--version", "list"]);
      expect(status.state).toBe(
        kind === "missing" ? "starting" : "needs_attention"
      );
      expect(status.details?.authenticationState).toBe("unknown");
      expect(status.action).toContain("Click Check again");
    }
  );

  it("reports a registered Koed package in the active Pi profile", async () => {
    const root = tempDir();
    const packagePath = resolve(root, "integrations/pi");
    mkdirSync(resolve(packagePath, "extensions"), { recursive: true });
    writeFileSync(resolve(packagePath, "extensions/koed.mjs"), "export {};\n");
    const environment = { KOED_HOME: root, KOED_PI_EXECUTABLE: "/opt/pi" };

    const status = inspectPi(
      environment,
      resolveKoedServerPaths(environment),
      {
        existsSync: (path: PathLike) =>
          path === resolve(packagePath, "extensions/koed.mjs"),
        resolvePiExecutable: () => "/opt/pi",
        spawnSync: (_command: string, args: string[]) =>
          args[0] === "--version"
            ? spawnResult("0.84.2\n")
            : args[0] === "--list-models"
              ? spawnResult("provider model\nopenai gpt-5.4\n")
              : spawnResult(`${packagePath}\n`)
      } as never,
      discoveredPi()
    );

    expect(status).toMatchObject({
      state: "healthy",
      configured: true,
      detected: true
    });
    expect(status.details).toMatchObject({
      executable: "/opt/pi",
      packagePath,
      version: "0.84.2",
      authenticated: true,
      modelCount: 1
    });
  });

  it("uses execution discovery on ordinary Pi status checks without a second model catalog probe", async () => {
    const root = tempDir();
    const calls: string[] = [];
    const status = inspectPi(
      { KOED_HOME: root },
      resolveKoedServerPaths({ KOED_HOME: root }),
      {
        existsSync: () => true,
        resolvePiExecutable: () => "/opt/pi",
        spawnSync: (_command: string, args: string[]) => {
          calls.push(args[0]!);
          return args[0] === "--version"
            ? spawnResult("0.84.2")
            : args[0] === "list"
              ? spawnResult(`${resolve(root, "integrations/pi")}\n`)
              : spawnResult("catalog unavailable", 1);
        }
      } as never,
      {
        now: "2026-01-01T00:01:00.000Z",
        snapshot: {
          instanceId: "pi.default",
          clientVersion: "0.84.2",
          authenticationState: "authenticated",
          healthState: "healthy",
          models: [{ id: "openai/working-model" }],
          capabilities: {},
          observedAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2026-01-01T00:10:00.000Z",
          stale: false
        }
      }
    );
    expect(calls).toEqual(["--version", "list"]);
    expect(status.state).toBe("healthy");
    expect(status.details?.modelCount).toBe(1);
  });

  it.each([
    ["2026-01-01T00:00:01.000Z", "0.84.2", false],
    ["2025-12-31T23:59:59.000Z", "0.84.2", true],
    ["2026-01-01T00:00:01.000Z", "0.85.1", true]
  ] as const)(
    "rejects outdated or mismatched discovery without a catalog fallback (%s, %s)",
    (observedAt, clientVersion, probesModels) => {
      const root = tempDir();
      const packagePath = resolve(root, "integrations/pi");
      const calls: string[] = [];
      const status = inspectPi(
        { KOED_HOME: root },
        resolveKoedServerPaths({ KOED_HOME: root }),
        {
          existsSync: () => true,
          resolvePiExecutable: () => "/opt/pi",
          spawnSync: (_command: string, args: string[]) => {
            calls.push(args[0]!);
            return spawnResult(
              args[0] === "--version"
                ? "0.84.2"
                : args[0] === "--list-models"
                  ? "provider model\nopenai fallback\n"
                  : `${packagePath}\n`
            );
          }
        } as never,
        {
          refreshedSince: "2026-01-01T00:00:00.000Z",
          now: "2026-01-01T00:00:02.000Z",
          snapshot: {
            instanceId: "pi.default",
            clientVersion,
            authenticationState: "authenticated",
            healthState: "healthy",
            models: [{ id: "fresh-model" }],
            capabilities: {},
            observedAt,
            expiresAt: "2026-01-01T00:10:00.000Z",
            stale: false
          }
        }
      );
      expect(calls.includes("--list-models")).toBe(false);
      expect(status.state).toBe(probesModels ? "needs_attention" : "healthy");
      expect(status.details?.modelCount).toBe(probesModels ? 0 : 1);
    }
  );

  it("separates registered-package health from authenticated-model health", async () => {
    const root = tempDir();
    const packagePath = resolve(root, "integrations/pi");

    const status = inspectPi(
      { KOED_HOME: root },
      resolveKoedServerPaths({ KOED_HOME: root }),
      {
        existsSync: (path: PathLike) =>
          path === resolve(packagePath, "extensions/koed.mjs"),
        resolvePiExecutable: () => "/opt/pi",
        spawnSync: (_command: string, args: string[]) =>
          args[0] === "--version"
            ? spawnResult("0.84.2\n")
            : args[0] === "--list-models"
              ? spawnResult("No models available.\n")
              : spawnResult(`${packagePath}\n`)
      } as never,
      discoveredPi("unauthenticated")
    );

    expect(status).toMatchObject({
      state: "needs_attention",
      configured: true
    });
    expect(status.details).toMatchObject({
      packageRegistered: true,
      authenticated: false,
      modelCount: 0
    });
  });

  it("distinguishes Pi model discovery failure from missing authentication", async () => {
    const root = tempDir();
    const packagePath = resolve(root, "integrations/pi");

    const status = inspectPi(
      { KOED_HOME: root },
      resolveKoedServerPaths({ KOED_HOME: root }),
      {
        existsSync: (path: PathLike) =>
          path === resolve(packagePath, "extensions/koed.mjs"),
        resolvePiExecutable: () => "/opt/pi",
        spawnSync: (_command: string, args: string[]) =>
          args[0] === "--version"
            ? spawnResult("0.84.2\n")
            : args[0] === "--list-models"
              ? spawnResult("", 1)
              : spawnResult(`${packagePath}\n`)
      } as never,
      discoveredPi("unknown")
    );

    expect(status).toMatchObject({
      state: "needs_attention",
      configured: true,
      details: {
        packageRegistered: true,
        authenticationState: "unknown",
        modelCount: 0
      }
    });
    expect(status.action).toContain("Click Check again");
    expect(status.action).not.toContain("Fix Pi model discovery");
  });

  it("keeps missing Pi optional but actionable", async () => {
    const root = tempDir();
    const environment = { KOED_HOME: root };

    const status = inspectPi(environment, resolveKoedServerPaths(environment), {
      existsSync: () => false,
      resolvePiExecutable: () => {
        throw new Error("Pi was not found.");
      }
    } as never);

    expect(status).toMatchObject({
      state: "not_configured",
      configured: false,
      detected: false
    });
    expect(status.action).toContain("Install Pi");
  });

  it("detects Pi from its global profile when the executable is unavailable", async () => {
    const root = tempDir();
    const profilePath = resolve(root, ".pi/agent");
    mkdirSync(profilePath, { recursive: true });
    writeFileSync(resolve(profilePath, "settings.json"), "{}");
    const environment = { HOME: root, KOED_HOME: root };

    const status = inspectPi(environment, resolveKoedServerPaths(environment), {
      existsSync,
      resolvePiExecutable: () => {
        throw new Error("Pi was not found.");
      }
    } as never);

    expect(status).toMatchObject({
      state: "not_configured",
      configured: false,
      detected: true
    });
  });
});

describe("Claude Code integration status", () => {
  it("reports configured MCP, hooks, and authentication", async () => {
    const root = tempDir();
    const settingsPath = resolve(root, ".claude/settings.json");
    const captureHook = resolve(
      root,
      "packages/mcp-server/dist/capture-hook.js"
    );
    mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
    mkdirSync(resolve(root, ".claude"), { recursive: true });
    writeFileSync(resolve(root, "packages/mcp-server/dist/cli.js"), "");
    writeFileSync(captureHook, "");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: Object.fromEntries(
          [
            "PreToolUse",
            "SessionStart",
            "UserPromptSubmit",
            "PostToolUse",
            "PostToolUseFailure",
            "Stop",
            "StopFailure",
            "SubagentStart",
            "SubagentStop",
            "SessionEnd"
          ].map((eventName) => [
            eventName,
            [{ hooks: [{ command: `node ${captureHook}` }] }]
          ])
        )
      })
    );
    const settingsContent = readFileSync(settingsPath, "utf8");
    const claudeExecutable = resolve(root, "claude/cli.js");
    const environment = {
      HOME: root,
      KOED_HOME: resolve(root, "koed"),
      KOED_REPO_ROOT: root,
      CLAUDE_SETTINGS_PATH: settingsPath,
      PATH: "/usr/bin:/bin",
      ELECTRON_RUN_AS_NODE: "1"
    };
    const commands: Array<{
      command: string;
      rawArgs: string[];
      env?: NodeJS.ProcessEnv;
    }> = [];

    const status = await inspectClaudeCode(
      environment,
      resolveKoedServerPaths(environment),
      {
        existsSync,
        readFileSync: () => settingsContent,
        resolveClaudeExecutable: () => claudeExecutable,
        spawnSync: (
          command: string,
          rawArgs: string[],
          options?: { env?: NodeJS.ProcessEnv }
        ) => {
          commands.push({ command, rawArgs, env: options?.env });
          const args =
            command === process.execPath ? rawArgs.slice(1) : rawArgs;
          return args[0] === "--version"
            ? spawnResult("2.1.227 (Claude Code)\n")
            : args[0] === "mcp" && args[1] === "get"
              ? spawnResult(
                  `koed:\n  Type: stdio\n  Command: node\n  Args: ${resolve(root, "packages/mcp-server/dist/cli.js")}\n  Environment:\n    KOED_HOME=${resolve(root, "koed")}\n`
                )
              : spawnResult('{"loggedIn":true}\n');
        }
      } as never
    );

    expect(status).toMatchObject({
      state: "healthy",
      configured: true,
      detected: true
    });
    expect(status.details).toMatchObject({
      version: "2.1.227 (Claude Code)",
      settingsPath
    });
    expect(commands).toHaveLength(3);
    expect(commands.map(({ env }) => env?.MCP_TIMEOUT)).toEqual([
      undefined,
      "5000",
      undefined
    ]);
    expect(commands.every(({ command }) => command === process.execPath)).toBe(
      true
    );
    expect(
      commands.every(({ rawArgs }) => rawArgs[0] === claudeExecutable)
    ).toBe(true);
    expect(commands.every(({ env }) => env?.ELECTRON_RUN_AS_NODE === "1")).toBe(
      true
    );
  });

  it("reports configured capture separately from signed-out execution", async () => {
    const root = tempDir();
    const settingsPath = resolve(root, ".claude/settings.json");
    const runtimeDirectory = resolve(root, "packages/mcp-server/dist");
    const captureHook = resolve(runtimeDirectory, "capture-hook.js");
    const mcpCli = resolve(runtimeDirectory, "cli.js");
    mkdirSync(runtimeDirectory, { recursive: true });
    mkdirSync(resolve(root, ".claude"), { recursive: true });
    writeFileSync(mcpCli, "");
    writeFileSync(captureHook, "");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: Object.fromEntries(
          [
            "PreToolUse",
            "SessionStart",
            "UserPromptSubmit",
            "PostToolUse",
            "PostToolUseFailure",
            "Stop",
            "StopFailure",
            "SubagentStart",
            "SubagentStop",
            "SessionEnd"
          ].map((eventName) => [
            eventName,
            [{ hooks: [{ command: `node ${captureHook}` }] }]
          ])
        )
      })
    );
    const environment = {
      HOME: root,
      KOED_HOME: resolve(root, "koed"),
      KOED_REPO_ROOT: root,
      CLAUDE_SETTINGS_PATH: settingsPath
    };

    const status = await inspectClaudeCode(
      environment,
      resolveKoedServerPaths(environment),
      {
        existsSync,
        readFileSync,
        resolveClaudeExecutable: () => "/bin/sh",
        spawnSync: (_command: string, args: string[]) => {
          if (args[0] === "--version") {
            return spawnResult("2.1.227 (Claude Code)\n");
          }
          if (args[0] === "mcp") {
            return spawnResult(
              `koed:\n  Command: node\n  Args: ${mcpCli}\n  Environment:\n    KOED_HOME=${resolve(root, "koed")}\n`
            );
          }
          return spawnResult(
            '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}',
            1
          );
        }
      } as never
    );

    expect(status).toMatchObject({
      state: "needs_attention",
      configured: true,
      detected: true,
      details: {
        profileConfigured: true,
        authenticated: false
      }
    });
    expect(status.action).toContain("Claude Desktop sign-in");
  });

  it("keeps missing Claude Code optional but actionable", async () => {
    const root = tempDir();
    const environment = { HOME: root, KOED_HOME: root, KOED_REPO_ROOT: root };

    const status = await inspectClaudeCode(
      environment,
      resolveKoedServerPaths(environment),
      {
        existsSync: () => false,
        resolveClaudeExecutable: () => {
          throw new Error("missing");
        },
        spawnSync: () => spawnResult("", 1)
      } as never
    );

    expect(status).toMatchObject({
      state: "not_configured",
      configured: false,
      detected: false
    });
    expect(status.action).toContain("Install Claude Code");
  });

  it("detects Claude Code from its global settings when the executable is unavailable", async () => {
    const root = tempDir();
    const settingsPath = resolve(root, ".claude/settings.json");
    mkdirSync(resolve(root, ".claude"), { recursive: true });
    writeFileSync(settingsPath, "{}");
    const environment = { HOME: root, KOED_HOME: root, KOED_REPO_ROOT: root };

    const status = await inspectClaudeCode(
      environment,
      resolveKoedServerPaths(environment),
      {
        existsSync,
        resolveClaudeExecutable: () => {
          throw new Error("missing");
        },
        spawnSync: () => spawnResult("", 1)
      } as never
    );

    expect(status).toMatchObject({
      state: "not_configured",
      configured: false,
      detected: true
    });
  });
});

describe("process status/probe mapping", () => {
  it("maps ready payload checks to healthy components", async () => {
    const result = await statusFromApiReady("http://localhost:3300", async () =>
      response(true, 200, {
        checks: [
          { service: "postgres", status: "ok" },
          { service: "postgres-version", status: "ok" },
          { service: "migrations", status: "ok" },
          { service: "pgvector", status: "ok" },
          { service: "redis", status: "ok" },
          { service: "work-queue", status: "ok" },
          { service: "embedding-service", status: "ok" },
          { service: "embedding-model", status: "ok" }
        ]
      })
    );

    expect(result.api.state).toBe("healthy");
    expect(result.database.state).toBe("healthy");
    expect(result.redis.state).toBe("healthy");
    expect(result.embeddingService.state).toBe("healthy");
    expect(result.workerQueues.state).toBe("healthy");
  });

  it("maps 503 readiness details to component actions", async () => {
    const result = await statusFromApiReady("http://localhost:3300", async () =>
      response(false, 503, {
        checks: [
          { service: "postgres", status: "ok" },
          { service: "postgres-version", status: "ok" },
          { service: "migrations", status: "error" },
          { service: "pgvector", status: "ok" },
          { service: "work-queue", status: "ok" },
          { service: "embedding-service", status: "ok" },
          { service: "embedding-model", status: "ok" }
        ]
      })
    );

    expect(result.api.state).toBe("starting");
    expect(result.database.state).toBe("needs_attention");
    expect(result.database.action).toContain("migrations");
  });

  it("maps unhealthy dependency checks to needs_attention", async () => {
    const result = await statusFromApiReady("http://localhost:3300", async () =>
      response(true, 200, {
        checks: [{ service: "postgres", status: "error" }]
      })
    );

    expect(result.database.state).toBe("needs_attention");
    expect(result.redis.state).toBe("starting");
  });
});

describe("status and doctor JSON contracts", () => {
  it("maps missing config to not_configured", async () => {
    const root = tempDir();
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        REDIS_URL: "redis://operator:6379"
      },
      {
        fetch: async () => response(true, 200, { checks: [] }),
        spawnSync: () => spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.koedHome).toBe(root);
    expect(status.runtimeMode).toBe("local-personal");
    expect(status.dependencyMode).toBe("bundled-local");
    expect(status.codex.configured).toBe(false);
    expect(status.captureHook.state).toBe("not_configured");
    expect(status.state).toBe("not_configured");
  });

  it("treats external local work queue as Redis-free", async () => {
    const root = tempDir();
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        WORK_QUEUE_BACKEND: "local"
      },
      {
        fetch: async () => response(true, 200, { checks: [] }),
        spawnSync: () => spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.redis.state).toBe("healthy");
    expect(status.redis.message).toBe(
      "Postgres-backed local queue does not require Redis."
    );
    expect(status.redis.details).toMatchObject({
      backend: "local",
      required: false
    });
    expect(status.workerQueues.state).toBe("starting");
  });

  it("reports registered upstreams without degrading local Personal Memory health", async () => {
    const root = tempDir();
    const dependencies = {
      fetch: async () => response(true, 200, { checks: [] }),
      spawnSync: () => spawnResult("", 0),
      now: () => new Date("2026-01-01T00:00:00.000Z")
    };
    const environment = {
      KOED_HOME: root,
      KOED_REPO_ROOT: root,
      HOME: root,
      WORK_QUEUE_BACKEND: "local"
    };
    const baseline = await collectKoedServerStatus(environment, dependencies);
    const baselineDoctor = await collectKoedServerDoctor(
      environment,
      dependencies
    );
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config", "upstream-backends.json"),
      JSON.stringify({
        schemaVersion: 2,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activeBackendId: "team-vps",
        backends: [
          {
            id: "team-vps",
            displayName: "Team VPS",
            baseUrl: "https://team.example.test",
            profile: "private_vps",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            routePolicy: {
              personalMemoryRead: "disabled",
              teamWorkspaceRead: "disabled",
              shareGrantManagement: "disabled",
              captureWrites: "disabled",
              sync: "disabled",
              admin: "disabled"
            },
            credential: { status: "not_configured" },
            capabilities: {
              state: "validated",
              checkedAt: "2025-12-31T22:00:00.000Z",
              expiresAt: "2025-12-31T23:00:00.000Z",
              schemaVersion: 3,
              profile: "private_vps",
              releaseVersion: "1.0.0"
            }
          }
        ]
      })
    );

    const status = await collectKoedServerStatus(environment, dependencies);
    const doctor = await collectKoedServerDoctor(environment, dependencies);

    expect(status.upstreamBackends).toMatchObject({
      state: "needs_attention",
      registered: 1,
      notChecked: 0,
      failed: 0,
      stale: 1
    });
    expect(status.state).toBe(baseline.state);
    expect(doctor.ok).toBe(baselineDoctor.ok);
    expect(doctor.summary).toBe(baselineDoctor.summary);
    expect(
      doctor.checks.find((check) => check.id === "upstreamBackends")
    ).toMatchObject({ state: "needs_attention" });
    expect(JSON.stringify(status.upstreamBackends)).not.toContain("token");
  });

  it("reports malformed upstream registry config as needing attention", async () => {
    const root = tempDir();
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(resolve(root, "config", "upstream-backends.json"), "{nope");

    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        WORK_QUEUE_BACKEND: "local"
      },
      {
        fetch: async () => response(true, 200, { checks: [] }),
        spawnSync: () => spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.upstreamBackends).toMatchObject({
      state: "needs_attention",
      registered: 0,
      message: "Upstream backend registry is malformed."
    });
    expect(status.upstreamBackends.details).toMatchObject({
      error: "Upstream backend registry is malformed."
    });
  });

  it("treats bundled-local mode from .env as Redis-free by default", async () => {
    const root = tempDir();
    writeFileSync(
      resolve(root, ".env"),
      "KOED_DEPENDENCY_MODE=bundled-local\nWORK_QUEUE_BACKEND=bullmq\n"
    );
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root
      },
      {
        fetch: async () =>
          response(true, 200, {
            checks: [
              { service: "postgres", status: "ok" },
              { service: "postgres-version", status: "ok" },
              { service: "migrations", status: "ok" },
              { service: "pgvector", status: "ok" },
              { service: "work-queue", status: "ok" },
              { service: "embedding-service", status: "ok" },
              { service: "embedding-model", status: "ok" }
            ]
          }),
        spawnSync: () => spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.dependencyMode).toBe("bundled-local");
    expect(status.redis.state).toBe("healthy");
    expect(status.redis.message).toBe(
      "Postgres-backed local queue does not require Redis."
    );
    expect(status.workerQueues.state).toBe("starting");
  });

  it("does not trust a foreign API before the Desktop-managed runtime starts", async () => {
    const root = tempDir();
    const fetcher = vi.fn<typeof fetch>(async () =>
      response(true, 200, {
        checks: [
          { service: "postgres", status: "ok" },
          { service: "work-queue", status: "ok" },
          { service: "embedding-service", status: "ok" }
        ]
      })
    );

    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        KOED_AUTO_PORTS: "1",
        KOED_DEPENDENCY_MODE: "bundled-local"
      },
      {
        fetch: fetcher,
        spawnSync: () => spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.api).toMatchObject({
      state: "starting",
      message: "Waiting for Koed Desktop to start its managed API."
    });
    expect(
      fetcher.mock.calls.some(([url]) => String(url).endsWith("/ready"))
    ).toBe(false);
  });

  it("uses native Postgres status before API readiness", async () => {
    const root = tempDir();
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        KOED_DEPENDENCY_MODE: "bundled-local",
        KOED_BUNDLED_POSTGRES_MODE: "native",
        KOED_POSTGRES_BIN_DIR: resolve(root, "bin")
      },
      {
        existsSync: (filePath) =>
          String(filePath).includes("/bin/") ||
          String(filePath).endsWith("PG_VERSION"),
        fetch: async () => response(false, 503, {}),
        spawnSync: (command, args) =>
          command.endsWith("pg_ctl") && args.includes("status")
            ? spawnResult("", 0)
            : spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.database.state).toBe("healthy");
    expect(status.database.message).toContain("native Postgres");
    expect(status.database.details?.dataDir).toBe(
      resolve(root, "data", "postgres")
    );
  });

  it("uses native Embedding Service status before API readiness", async () => {
    const root = tempDir();
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        KOED_DEPENDENCY_MODE: "bundled-local",
        KOED_BUNDLED_EMBEDDING_MODE: "native"
      },
      {
        existsSync: (filePath) =>
          String(filePath).endsWith("dist/index.js") ||
          String(filePath).endsWith("llama-server"),
        fetch: async (url) =>
          String(url).endsWith(":3800/health")
            ? response(true, 200, { status: "ok" })
            : response(false, 503, {}),
        spawnSync: () => spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.embeddingService.state).toBe("healthy");
    expect(status.embeddingService.message).toContain(
      "native Embedding Service"
    );
    expect(status.embeddingService.details?.healthUrl).toBe(
      "http://127.0.0.1:3800/health"
    );
  });

  it("honors bundled-local BullMQ override from environment", async () => {
    const root = tempDir();
    writeFileSync(
      resolve(root, ".env"),
      "KOED_DEPENDENCY_MODE=bundled-local\nREDIS_URL=redis://operator:6379\n"
    );
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        WORK_QUEUE_BACKEND: "bullmq"
      },
      {
        fetch: async () =>
          response(true, 200, {
            checks: [
              { service: "postgres", status: "ok" },
              { service: "postgres-version", status: "ok" },
              { service: "migrations", status: "ok" },
              { service: "pgvector", status: "ok" },
              { service: "redis", status: "ok" },
              { service: "work-queue", status: "ok" },
              { service: "embedding-service", status: "ok" },
              { service: "embedding-model", status: "ok" }
            ]
          }),
        spawnSync: () => spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.dependencyMode).toBe("bundled-local");
    expect(status.redis.state).toBe("healthy");
    expect(status.redis.message).not.toBe(
      "Postgres-backed local queue does not require Redis."
    );
  });

  it("preserves Redis errors in local queue mode when API reports Redis", async () => {
    const root = tempDir();
    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        WORK_QUEUE_BACKEND: "local"
      },
      {
        fetch: async () =>
          response(true, 200, {
            checks: [{ service: "redis", status: "error" }]
          }),
        spawnSync: () => spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.redis.state).toBe("needs_attention");
    expect(status.workerQueues.state).toBe("starting");
  });

  it("includes packaged artifact source diagnostics in status and doctor", async () => {
    const root = tempDir();
    const environment = {
      KOED_HOME: root,
      KOED_PACKAGED_DESKTOP: "1",
      KOED_PACKAGED_RESOURCES_PATH: root,
      KOED_DEPENDENCY_MODE: "bundled-local",
      HOME: root,
      MEMORY_API_TOKEN: "token"
    };
    const dependencies = {
      existsSync: (filePath: PathLike) =>
        String(filePath).startsWith(resolve(root, "koed-runtime")) ||
        String(filePath).endsWith("PG_VERSION"),
      fetch: async (url: string | URL | Request) =>
        String(url).endsWith(":3800/health")
          ? response(true, 200, { status: "ok" })
          : response(false, 503, {}),
      spawnSync: () => spawnResult("", 0),
      now: () => new Date("2026-01-01T00:00:00.000Z")
    };

    const status = await collectKoedServerStatus(environment, dependencies);
    const doctor = await collectKoedServerDoctor(environment, dependencies);

    expect(status.database.details?.artifactSource).toBe("packaged-resource");
    expect(status.embeddingService.details?.artifactSource).toBe(
      "packaged-resource"
    );
    expect(status.mcpServer.details?.artifactSource).toBe("source-checkout");
    expect(
      doctor.checks.find((check) => check.id === "database")?.details
        ?.artifactSource
    ).toBe("packaged-resource");
  });

  it("formats doctor result with actionable checks", async () => {
    const root = tempDir();
    const doctor = await collectKoedServerDoctor(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        KOED_RUNTIME_MODE: "developer",
        KOED_DEPENDENCY_MODE: "external"
      },
      {
        fetch: async () => response(false, 503, {}),
        spawnSync: () => spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(doctor.ok).toBe(false);
    expect(doctor.state).toBe("needs_attention");
    expect(doctor.summary).toContain("Operator-managed Redis URL");
    expect(doctor.checks.map((check) => check.id)).toContain("mcpServer");
    expect(doctor.checks.map((check) => check.id)).toEqual(
      expect.arrayContaining([
        "aiClientFlow:mcp_memory_answer",
        "aiClientFlow:lcm_summary",
        "aiClientFlow:session_title",
        "aiClientFlow:curated_memory_review"
      ])
    );
  });

  it("keeps API Tokens out of MCP doctor checks", async () => {
    const root = tempDir();
    mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
    writeFileSync(resolve(root, "packages/mcp-server/dist/cli.js"), "");
    const doctorEnvironments: Array<NodeJS.ProcessEnv | undefined> = [];

    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        MEMORY_API_TOKEN: "env_token"
      },
      {
        fetch: async () => response(false, 503, {}),
        spawnSync: (_command, args, options) => {
          if (args.includes("doctor")) {
            expect(args).toContain("--readiness");
            doctorEnvironments.push(options?.env);
            return spawnResult("", 0);
          }
          return spawnResult("", 0);
        },
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.apiToken.state).toBe("needs_attention");
    expect(status.apiToken.configured).toBe(true);
    expect(status.apiToken.action).not.toContain("setup core");
    expect(status.mcpServer.state).toBe("healthy");
    expect(doctorEnvironments[0]?.MEMORY_API_TOKEN).toBeUndefined();
    expect(doctorEnvironments[0]?.MEMORY_API_URL).toBeUndefined();
    expect(doctorEnvironments[0]?.KOED_HOME).toBe(root);
  });

  it.each(["home", "adapter"])(
    "disconnects Codex for a mismatched %s",
    async (mismatch) => {
      const root = tempDir();
      const otherHome = tempDir();
      mkdirSync(resolve(root, ".codex"), { recursive: true });
      mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
      writeFileSync(resolve(root, "packages/mcp-server/dist/cli.js"), "");
      writeFileSync(
        resolve(root, ".codex/config.toml"),
        mismatch === "home"
          ? codexIntegrationConfig(root, otherHome)
          : codexIntegrationConfig(root).replace(
              resolve(root, "packages/mcp-server/dist/cli.js"),
              resolve(otherHome, "cli.js")
            )
      );
      grantAiClientConnection(root, "codex", 0);

      const status = await collectKoedServerStatus(
        {
          KOED_HOME: root,
          KOED_REPO_ROOT: root,
          HOME: root,
          API_HOST_PORT: "43300",
          MEMORY_API_TOKEN: "token",
          WORK_QUEUE_BACKEND: "local"
        },
        {
          fetch: async () =>
            response(true, 200, {
              checks: [
                { service: "postgres", status: "ok" },
                { service: "postgres-version", status: "ok" },
                { service: "migrations", status: "ok" },
                { service: "pgvector", status: "ok" },
                { service: "work-queue", status: "ok" },
                { service: "embedding-service", status: "ok" },
                { service: "embedding-model", status: "ok" }
              ]
            }),
          spawnSync: () => spawnResult("", 0),
          now: () => new Date("2026-01-01T00:00:00.000Z")
        }
      );

      expect(status.codex.state).toBe("needs_attention");
      expect(status.codex.message).toContain("different Local AI Runtime");
      expect(status.codex.configured).toBe(true);
      expect(readAiClientConnections(root)?.clients.codex?.connected).toBe(
        false
      );
      expect(status.captureHook.state).toBe("healthy");

      if (mismatch === "home") {
        const otherStatus = await collectKoedServerStatus(
          {
            KOED_HOME: otherHome,
            KOED_REPO_ROOT: root,
            HOME: root,
            WORK_QUEUE_BACKEND: "local"
          },
          {
            fetch: async () => response(false, 503, {}),
            spawnSync: () => spawnResult("", 0),
            now: () => new Date("2026-01-01T00:00:00.000Z")
          }
        );
        expect(otherStatus.codex.configured).toBe(true);
        // Status never connects a client, even one configured for this home.
        expect(readAiClientConnections(otherHome)).toBeNull();
      }
    }
  );

  it.each(["comment", "unrelated", "command"])(
    "does not authorize Codex when adapter appears only in %s",
    async (location) => {
      const root = tempDir();
      const adapter = resolve(root, "packages/mcp-server/dist/cli.js");
      mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
      writeFileSync(adapter, "");
      const original = `command = "node"\nargs = ["${adapter}"]`;
      const replacement =
        location === "comment"
          ? `command = "node"\nargs = ["other.js"]\n# "${adapter}"`
          : location === "unrelated"
            ? `command = "node"\nargs = ["other.js"]\nnote = "${adapter}"`
            : `command = "other"\nargs = ["${adapter}"]`;
      writeFileSync(
        resolve(root, ".codex/config.toml"),
        codexIntegrationConfig(root).replace(original, replacement)
      );
      const status = await collectKoedServerStatus(
        {
          KOED_HOME: root,
          KOED_REPO_ROOT: root,
          HOME: root,
          WORK_QUEUE_BACKEND: "local"
        },
        {
          fetch: async () => response(false, 503, {}),
          spawnSync: () => spawnResult("", 0)
        }
      );
      expect(status.codex.state).toBe("needs_attention");
      expect(status.codex.configured).toBe(true);
      expect(readAiClientConnections(root)).toBeNull();
    }
  );

  it("rejects retired API credentials in the Codex MCP environment", async () => {
    const root = tempDir();
    mkdirSync(resolve(root, ".codex"), { recursive: true });
    mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
    writeFileSync(resolve(root, "packages/mcp-server/dist/cli.js"), "");
    writeFileSync(
      resolve(root, ".codex/config.toml"),
      codexIntegrationConfig(root).replace(
        `KOED_HOME = "${root}"`,
        `KOED_HOME = "${root}"\nMEMORY_API_URL = "http://localhost:3300"\nMEMORY_API_TOKEN = "retired-token"`
      )
    );

    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        WORK_QUEUE_BACKEND: "local"
      },
      {
        fetch: async () => response(false, 503, {}),
        spawnSync: () => spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.codex.state).toBe("needs_attention");
    expect(status.codex.message).toContain("retired API credentials");
    expect(status.captureHook.state).toBe("healthy");
  });

  it("uses CODEX_HOME for isolated device diagnostics", async () => {
    const root = tempDir();
    // Setup connected Codex; status alone never would.
    grantAiClientConnection(root, "codex", 0);
    const codexHome = resolve(root, "isolated-codex");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
    writeFileSync(resolve(root, "packages/mcp-server/dist/cli.js"), "");
    writeFileSync(
      resolve(codexHome, "config.toml"),
      codexIntegrationConfig(root, root, codexHome)
    );

    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: resolve(root, "unrelated-home"),
        CODEX_HOME: codexHome,
        API_HOST_PORT: "43300",
        MEMORY_API_TOKEN: "token",
        WORK_QUEUE_BACKEND: "local"
      },
      {
        fetch: async () =>
          response(true, 200, {
            checks: [
              { service: "postgres", status: "ok" },
              { service: "postgres-version", status: "ok" },
              { service: "migrations", status: "ok" },
              { service: "pgvector", status: "ok" },
              { service: "work-queue", status: "ok" },
              { service: "embedding-service", status: "ok" },
              { service: "embedding-model", status: "ok" }
            ]
          }),
        spawnSync: () => spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.codex.state).toBe("healthy");
    expect(status.captureHook.state).toBe("healthy");
    expect(status.codex.details?.codexConfigPath).toBe(
      resolve(codexHome, "config.toml")
    );
    expect(status.codex.details?.codexInstructionsPath).toBe(
      resolve(codexHome, "AGENTS.md")
    );
  });

  it.each([
    ["missing", null],
    [
      "stale",
      "<!-- >>> koed-memory-guidance -->\nold\n<!-- <<< koed-memory-guidance -->\n"
    ],
    ["malformed", "<!-- >>> koed-memory-guidance -->\nbroken\n"]
  ])("reports %s Codex global memory guidance", async (expected, content) => {
    const root = tempDir();
    mkdirSync(resolve(root, ".codex"), { recursive: true });
    mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
    writeFileSync(resolve(root, "packages/mcp-server/dist/cli.js"), "");
    writeFileSync(
      resolve(root, ".codex/config.toml"),
      codexIntegrationConfig(root)
    );
    if (content === null) {
      rmSync(resolve(root, ".codex/AGENTS.md"));
    } else {
      writeFileSync(resolve(root, ".codex/AGENTS.md"), content);
    }

    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        WORK_QUEUE_BACKEND: "local"
      },
      {
        fetch: async () => response(false, 503, {}),
        spawnSync: () => spawnResult("", 0),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.codex.state).toBe("needs_attention");
    expect(status.codex.message).toContain(expected);
    expect(status.codex.action).toContain(
      expected === "malformed" ? "Repair or remove" : "Fix Codex integration"
    );
  });

  it("reports healthy task collection setup and detects a mismatched MCP runtime", async () => {
    const root = tempDir();
    // Setup connected Codex; status alone never would.
    grantAiClientConnection(root, "codex", 0);
    const dist = resolve(root, "packages/mcp-server/dist");
    const profile = resolve(root, ".codex");
    mkdirSync(dist, { recursive: true });
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "generated-token" })
    );
    for (const name of ["cli.js", "capture-hook.js"])
      writeFileSync(resolve(dist, name), "");
    const environment = {
      KOED_HOME: root,
      KOED_REPO_ROOT: root,
      HOME: root,
      CODEX_HOME: profile,
      KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED: "false",
      KOED_CODEX_STOP_DELIVERY: "1"
    };
    const repaired = await repairCodexIntegration({
      environment,
      resolveCodexExecutable: () => "/bin/sh",
      registerAiClient: () => true
    });
    expect(repaired.ok).toBe(true);
    const config = resolve(profile, "config.toml");
    const original = readFileSync(config, "utf8");
    const check = async () =>
      (
        await collectKoedServerStatus(environment, {
          fetch: async () => response(false, 503, {}),
          spawnSync: () => spawnResult("", 0)
        })
      ).codex;
    expect((await check()).state).toBe("healthy");
    const broken = original.replace("cli.js", "wrong-cli.js");
    writeFileSync(config, broken);
    expect((await check()).state).toBe("needs_attention");
    expect(readFileSync(config, "utf8")).toBe(broken);
    // The mismatch disconnected Codex. Restoring the file is not consent, so
    // status never reconnects it; repair does.
    writeFileSync(config, original);
    expect(await check()).toMatchObject({
      state: "needs_attention",
      configured: true,
      details: { captureConnected: false }
    });
    grantAiClientConnection(
      root,
      "codex",
      aiClientConnectionRevision(root, "codex")
    );
    expect((await check()).state).toBe("healthy");
  });

  it("accepts Codex Capture Hooks whose runtime path needs quoting", async () => {
    const root = resolve(tempDir(), "koed's home");
    // Setup connected Codex; status alone never would.
    grantAiClientConnection(root, "codex", 0);
    const dist = resolve(root, "packages/mcp-server/dist");
    const profile = resolve(root, ".codex");
    mkdirSync(dist, { recursive: true });
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "generated-token" })
    );
    for (const name of ["cli.js", "capture-hook.js", "codex-memory-hook.js"])
      writeFileSync(resolve(dist, name), "");
    const environment = {
      KOED_HOME: root,
      KOED_REPO_ROOT: root,
      HOME: root,
      CODEX_HOME: profile,
      KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED: "false",
      KOED_CODEX_STOP_DELIVERY: "1"
    };
    expect(
      (
        await repairCodexIntegration({
          environment,
          resolveCodexExecutable: () => "/bin/sh",
          registerAiClient: () => true
        })
      ).ok
    ).toBe(true);
    const status = await collectKoedServerStatus(environment, {
      fetch: async () => response(false, 503, {}),
      spawnSync: () => spawnResult("", 0)
    });
    expect(status.codex.state).toBe("healthy");
  });

  it("reports healthy Codex integration when global guidance is disabled", async () => {
    const root = tempDir();
    // Setup connected Codex; status alone never would.
    grantAiClientConnection(root, "codex", 0);
    mkdirSync(resolve(root, ".codex"), { recursive: true });
    mkdirSync(resolve(root, "config"), { recursive: true });
    mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
    writeFileSync(resolve(root, "packages/mcp-server/dist/cli.js"), "");
    writeFileSync(
      resolve(root, ".codex/config.toml"),
      codexIntegrationConfig(root)
    );
    rmSync(resolve(root, ".codex/AGENTS.md"));
    writeFileSync(
      resolve(root, "config/server.json"),
      JSON.stringify({ codexGlobalMemoryGuidanceEnabled: false })
    );

    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        WORK_QUEUE_BACKEND: "local"
      },
      {
        fetch: async () => response(false, 503, {}),
        spawnSync: () => spawnResult("", 0)
      }
    );

    expect(status.codex.state).toBe("healthy");
    expect(status.codex.message).toContain("guidance is disabled");
    expect(status.codex.details?.guidanceState).toBe("disabled");
  });

  it("honors the repo environment global guidance opt-out", async () => {
    const root = tempDir();
    // Setup connected Codex; status alone never would.
    grantAiClientConnection(root, "codex", 0);
    mkdirSync(resolve(root, ".codex"), { recursive: true });
    mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
    writeFileSync(resolve(root, "packages/mcp-server/dist/cli.js"), "");
    writeFileSync(
      resolve(root, ".codex/config.toml"),
      codexIntegrationConfig(root)
    );
    rmSync(resolve(root, ".codex/AGENTS.md"));
    writeFileSync(
      resolve(root, ".env"),
      "KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED=false\n"
    );

    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        HOME: root,
        WORK_QUEUE_BACKEND: "local"
      },
      {
        fetch: async () => response(false, 503, {}),
        spawnSync: () => spawnResult("", 0)
      }
    );

    expect(status.codex.state).toBe("healthy");
    expect(status.codex.details?.guidanceState).toBe("disabled");
  });

  it("fails core readiness when prepared local runtime supervisor is stopped", async () => {
    const root = tempDir();
    mkdirSync(resolve(root, ".codex"), { recursive: true });
    mkdirSync(resolve(root, "hook"), { recursive: true });
    mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
    writeFileSync(resolve(root, ".env"), "MEMORY_API_TOKEN=token\n");
    writeFileSync(
      resolve(root, ".codex/config.toml"),
      codexIntegrationConfig(root)
    );
    writeFileSync(resolve(root, "packages/mcp-server/dist/cli.js"), "");
    mkdirSync(resolve(root, "run"), { recursive: true });
    writeFileSync(
      resolve(root, "run/last-verification.json"),
      JSON.stringify({ ok: true, checkedAt: "2026-01-01T00:00:00.000Z" })
    );
    writeFileSync(
      resolve(root, "run/koed-server.json"),
      JSON.stringify({ pid: 10, processes: { worker: 11 }, services: [] })
    );

    const status = await collectKoedServerStatus(
      {
        KOED_HOME: root,
        KOED_RUNTIME_MODE: "developer",
        KOED_DEPENDENCY_MODE: "external",
        KOED_REPO_ROOT: root,
        HOME: root,
        REDIS_URL: "redis://operator:6379",
        PRIVACY_SERVICE_URL: "http://privacy.test:8092",
        PRIVACY_SERVICE_TOKEN: "privacy-token",
        PRIVACY_RUNTIME_CONTROL_TOKEN: "privacy-control-token",
        KOED_TEAM_COLLABORATION_ENABLED: "true"
      },
      {
        fetch: async (input) =>
          String(input).includes("privacy.test")
            ? response(true, 200, { status: "ok" })
            : response(true, 200, {
                checks: [
                  { service: "postgres", status: "ok" },
                  { service: "postgres-version", status: "ok" },
                  { service: "migrations", status: "ok" },
                  { service: "pgvector", status: "ok" },
                  { service: "redis", status: "ok" },
                  { service: "work-queue", status: "ok" },
                  { service: "embedding-service", status: "ok" },
                  { service: "embedding-model", status: "ok" }
                ]
              }),
        spawnSync: (_command, args) =>
          args.includes("doctor")
            ? spawnResult("", 0)
            : spawnResult(
                '{"Service":"redis","State":"running"}\n{"Service":"worker","State":"running"}\n',
                0
              ),
        checkPid: (pid) => pid === 11,
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(status.runtimeMode).toBe("developer");
    expect(status.dependencyMode).toBe("external");
    expect(status.state).toBe("needs_attention");
    expect(status.codexTranscriptWatcher.state).toBe("starting");
  });
  it("prefers running runtime state over plain-shell dependency defaults", async () => {
    const root = tempDir();
    // Setup connected Codex; status alone never would.
    grantAiClientConnection(root, "codex", 0);
    mkdirSync(resolve(root, "run"), { recursive: true });
    writeFileSync(
      resolve(root, ".env"),
      "KOED_DEPENDENCY_MODE=external\nWORK_QUEUE_BACKEND=bullmq\nMEMORY_API_TOKEN=repo-token\n"
    );
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "desktop-token" })
    );
    mkdirSync(resolve(root, ".codex"), { recursive: true });
    writeFileSync(
      resolve(root, ".codex/config.toml"),
      codexIntegrationConfig(root)
    );
    mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
    writeFileSync(resolve(root, "packages/mcp-server/package.json"), "{}");
    writeFileSync(resolve(root, "packages/mcp-server/dist/cli.js"), "");
    writeFileSync(
      resolve(root, "run/koed-server.json"),
      JSON.stringify({
        pid: 42,
        startedAt: "2026-01-01T00:00:00.000Z",
        repoRoot: root,
        apiUrl: "http://localhost:43300",
        runtimeMode: "local-personal",
        dependencyMode: "bundled-local",
        automaticPorts: true,
        services: [
          "postgres-native",
          "embedding-service-native",
          "api",
          "worker",
          "local-ai-runtime"
        ],
        codexTranscriptWatcherEnabled: true,
        piTranscriptWatcherEnabled: false,
        processes: {
          api: 43,
          worker: 44,
          localAiRuntime: 46
        }
      })
    );

    const fetchedUrls: string[] = [];
    const status = await collectKoedServerStatus(
      { KOED_HOME: root, KOED_REPO_ROOT: root, HOME: root },
      {
        fetch: async (url) => {
          fetchedUrls.push(String(url));
          return response(true, 200, {
            checks: [
              { service: "postgres", status: "ok" },
              { service: "postgres-version", status: "ok" },
              { service: "migrations", status: "ok" },
              { service: "pgvector", status: "ok" },
              { service: "work-queue", status: "ok" },
              { service: "embedding-service", status: "ok" },
              { service: "embedding-model", status: "ok" }
            ]
          });
        },
        spawnSync: () => spawnResult("", 0),
        checkPid: (pid) => [42, 44, 46].includes(pid),
        now: () => new Date("2026-01-01T00:00:00.000Z")
      }
    );

    expect(fetchedUrls).toContain("http://localhost:43300/ready");
    expect(status.runtimeMode).toBe("local-personal");
    expect(status.dependencyMode).toBe("bundled-local");
    expect(status.codexTranscriptWatcher.state).toBe("healthy");
    expect(status.claudeTranscriptWatcher.state).toBe("healthy");
    expect(status.piTranscriptWatcher?.state).toBe("not_configured");
    expect(status.codex.state).toBe("healthy");
    expect(status.mcpServer.state).toBe("healthy");
    expect(status.redis.message).toContain("local queue");
  });
});

describe("Privacy Filter supervisor configuration", () => {
  it("requests restart when a running supervisor omitted Privacy Filter", async () => {
    expect(
      inspectPrivacyRuntimeConfiguration({ services: ["api", "worker"] }, true)
    ).toMatchObject({
      state: "needs_attention",
      details: { reason: "runtime_configuration_changed" }
    });
  });
  it("allows health checks during startup and when Privacy Filter was launched", async () => {
    expect(inspectPrivacyRuntimeConfiguration(null, false)).toBeNull();
    expect(
      inspectPrivacyRuntimeConfiguration({ services: [] }, false)
    ).toBeNull();
    expect(
      inspectPrivacyRuntimeConfiguration(
        { services: ["privacy-service-native"] },
        true
      )
    ).toBeNull();
  });
});
