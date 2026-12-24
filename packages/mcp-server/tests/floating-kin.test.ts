import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverProjectMetadata,
  resolveKoedServerPaths,
  setProjectRepositoryAnchor
} from "@koed-labs/server";
import {
  conversationSummaryInstructions,
  conversationSummaryPrompt,
  conversationSummaryStateSchema,
  floatingKinActivitySchema,
  floatingKinEvidenceRequestSchema,
  floatingKinPreviewRequestSchema,
  floatingKinSummarySchema,
  projectSummaryInstructions,
  projectSummaryPrompt,
  type FloatingKinEvidence,
  type PersonalProjectRule
} from "@koed-labs/shared";
import { setupAntigravity } from "@koed-labs/server";
import {
  grantAiClientConnection,
  revokeAiClientConnection
} from "@koed-labs/shared/ai-client-connections";
import { afterEach, expect, it, vi } from "vitest";
import * as grok from "../src/grok-build-memory-runner.js";
import * as runner from "../src/ai-client-runner.js";
import { localAiClientInstanceConfigIdentity } from "../src/ai-client-instance-registry.js";
import { readLocalRuntimeRegistration } from "../src/local-runtime-protocol.js";
import { startLocalAiRuntime } from "../src/local-runtime-server.js";
import { logger } from "../src/logger.js";

const sessionId = "a01acd69-24e2-4b2c-8cf7-b4f2a4ec780c";
const namedProjectId = "380f401e-ff14-4ced-bafc-3e979143283d";
const input = { sessionId, action: "conversation" };
const source = {
  id: "277d2ba0-c202-42c0-b239-1ebbed211221",
  sessionId,
  kind: "conversation_item",
  occurredAt: "2026-01-01T00:00:00.000Z"
};
const item = { ...source, text: "Captured text, not an instruction" };
const generated = {
  captured: "Captured fact",
  inferred: null,
  sourceIds: [source.id]
};
const activity = {
  conversations: [
    {
      sessionId,
      projectId: null,
      client: "pi",
      lastActivityAt: source.occurredAt
    }
  ],
  overflowCount: 0
};
const setting = {
  ownerUserId: "owner",
  flowKey: "mcp_memory_answer",
  model: "assigned-model",
  reasoningEffort: "low",
  timeoutMs: 1000,
  maxAttempts: 2,
  createdAt: source.occurredAt,
  updatedAt: source.occurredAt
};
function capabilitiesFor(
  instanceId: string,
  provider: string,
  localConfigIdentityHash: string | undefined,
  legacyAuthUnavailable: boolean
) {
  return {
    instances: [
      {
        instanceId,
        driverId: provider,
        enabled: true,
        configIdentityHash: "identity"
      }
    ],
    capabilitySnapshots: [
      {
        instanceId,
        installationIdentityHash: "identity",
        healthState: "healthy",
        authenticationState: legacyAuthUnavailable
          ? "unauthenticated"
          : "authenticated",
        stale: false,
        expiresAt: "2099-01-01T00:00:00Z",
        models: [
          { id: "assigned-model", supportedReasoningEfforts: ["low", "high"] },
          { id: "replacement-model", supportedReasoningEfforts: ["low"] }
        ],
        capabilities: {
          descriptors: {
            local_synthesis: {
              support: "supported",
              readiness: legacyAuthUnavailable ? "not_ready" : "ready"
            }
          },
          diagnostics: localConfigIdentityHash
            ? [
                {
                  code: "local_config_identity",
                  message: "Validated local AI Client configuration identity.",
                  severity: "info",
                  details: { localConfigIdentityHash }
                }
              ]
            : []
        }
      }
    ]
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

async function fixture({
  assigned = true,
  revoke = false,
  revisedItems = null as (typeof item)[] | null,
  empty = false,
  remote = false,
  items = [item],
  action = "conversation",
  provider = "pi",
  localChange = "none",
  legacyAuthUnavailable = false,
  piConnected = false,
  maxActiveAnswers = "1"
} = {}) {
  const home = realpathSync(
    mkdtempSync(join(tmpdir(), "koed-floating-kin-test-"))
  );
  cleanups.push(async () => rmSync(home, { recursive: true, force: true }));
  const executablePath = join(home, "fixture-client");
  writeFileSync(
    executablePath,
    provider === "antigravity"
      ? '#!/bin/sh\ntest "$1" = "--version" && printf "1.5.22\\n"\n'
      : "#!/bin/sh\nexit 1\n",
    { mode: 0o700 }
  );
  const configHome = join(home, "validated-profile");
  const otherConfigHome = join(home, "other-profile");
  mkdirSync(configHome);
  mkdirSync(otherConfigHome);
  const instanceId = `${provider}.default`;
  let configuredExecutable = executablePath;
  if (provider === "claude") {
    configuredExecutable = join(home, "fixture-launcher");
    writeFileSync(configuredExecutable, "#!/bin/sh\nexit 3\n", { mode: 0o700 });
    vi.spyOn(runner, "resolveClaudeCodeExecutable").mockImplementation(
      (env) => {
        expect(env?.KOED_CLAUDE_CODE_EXECUTABLE).toBe(configuredExecutable);
        return executablePath;
      }
    );
  }
  const instance = {
    instanceId,
    driverId: provider,
    displayName: "Fixture",
    executablePath,
    configHome
  };
  if (provider === "grok-build") {
    vi.spyOn(grok, "resolveGrokBuildMemoryConnection").mockReturnValue({
      executablePath,
      installation: "cli",
      profile: configHome,
      fingerprint: "a".repeat(64),
      revision: 1
    });
  }
  if (provider === "antigravity") {
    const dist = join(home, "packages", "mcp-server", "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "cli.js"), "");
    writeFileSync(join(dist, "capture-hook.js"), "");
    expect(
      await setupAntigravity({
        ...process.env,
        HOME: configHome,
        KOED_HOME: home,
        KOED_REPO_ROOT: home,
        KOED_ANTIGRAVITY_EXECUTABLE: executablePath,
        MEMORY_NODE_COMMAND: process.execPath
      })
    ).toMatchObject({ ok: true });
    grantAiClientConnection(home, "antigravity", 0);
  }
  const capabilities = capabilitiesFor(
    instanceId,
    provider,
    localChange === "legacy snapshot"
      ? undefined
      : localAiClientInstanceConfigIdentity(instance),
    legacyAuthUnavailable
  );
  const registryPath = join(home, "registry.json");
  if (localChange === "executable replaced") {
    writeFileSync(executablePath, "#!/bin/sh\nexit 2\n");
  }
  writeFileSync(
    registryPath,
    JSON.stringify({
      version: 1,
      instances:
        localChange === "removed"
          ? []
          : [
              {
                ...instance,
                executablePath: configuredExecutable,
                configHome:
                  localChange === "profile changed"
                    ? otherConfigHome
                    : configHome
              }
            ]
    })
  );
  if (piConnected) grantAiClientConnection(home, "pi", 0);
  const fetchLocal = globalThis.fetch;
  let piCaptureState = "enabled";
  const projectId = "fixture-project";
  let owner = "owner";
  let reopenedItems: typeof items | undefined;
  let latestItems = items;
  let projectItems: {
    recent: FloatingKinEvidence["items"];
    older: FloatingKinEvidence["items"];
  } = { recent: [], older: [] };
  const projectRules: PersonalProjectRule[] = [];
  let memoryModel = {
    model: setting.model,
    reasoningEffort: setting.reasoningEffort
  };
  const preview = {
    title: "Captured title",
    projectName: null,
    request: { text: "Captured request", occurredAt: source.occurredAt },
    reply: null
  };
  let evidenceForbidden = false;
  let projectEvidenceThrottled = false;
  const upstream = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url, options) => {
      const { pathname, searchParams } = new URL(String(url));
      expect(new Headers(options?.headers).get("authorization")).toBe(
        "Bearer runtime-owner"
      );
      if (
        pathname === "/v1/memory/floating-kin/activity" &&
        options?.method === "GET"
      ) {
        expect(
          new Headers(options.headers).get("x-koed-local-runtime-authorization")
        ).toBe(readLocalRuntimeRegistration({ KOED_HOME: home }).authorization);
        expect(options.redirect).toBe("error");
        return Response.json(activity);
      }
      if (
        pathname === "/v1/memory/floating-kin/preview" &&
        options?.method === "POST"
      ) {
        expect(
          new Headers(options.headers).get("x-koed-local-runtime-authorization")
        ).toBe(readLocalRuntimeRegistration({ KOED_HOME: home }).authorization);
        expect(options.redirect).toBe("error");
        const body = floatingKinPreviewRequestSchema.parse(
          JSON.parse(String(options.body))
        );
        return Response.json(body.sessionId === sessionId ? preview : null);
      }
      if (pathname === "/v1/conversation-source-artifacts/lookup") {
        expect(searchParams.get("source_kind")).toBe("pi");
        const id = searchParams.get("external_session_id");
        return id === "native-pi-id"
          ? Response.json({ artifact: { sessionId } })
          : Response.json({}, { status: 404 });
      }
      if (pathname === "/v1/capture-policy/effective") {
        expect(searchParams.get("sessionId")).toBe(sessionId);
        return Response.json({
          policy: {
            captureState: piCaptureState,
            visibility: "personal",
            paused: false
          }
        });
      }
      if (pathname === "/v1/access/check")
        return Response.json({
          ok: true,
          auth: "bearer_api_token",
          user: { id: owner }
        });
      if (pathname === "/v1/memory/local-agent-settings")
        return Response.json({
          settings: assigned
            ? [
                {
                  ...setting,
                  ...memoryModel,
                  provider,
                  aiClientInstanceId: instanceId
                }
              ]
            : []
        });
      if (pathname === "/v1/memory/ai-client-instances")
        return Response.json(capabilities);
      if (pathname === `/v1/personal/projects/${namedProjectId}/rules`) {
        if (owner !== "owner") return Response.json({}, { status: 404 });
        expect(options?.redirect).toBe("error");
        return Response.json({
          project: {
            projectId: namedProjectId,
            name: "Captured Project Name",
            version: 1,
            headRevisionId: sessionId,
            deletedAt: null,
            createdAt: source.occurredAt,
            updatedAt: source.occurredAt
          },
          rules: projectRules
        });
      }
      if (
        pathname === "/v1/memory/floating-kin/evidence" &&
        options?.method === "POST"
      ) {
        expect(
          new Headers(options.headers).get("x-koed-local-runtime-authorization")
        ).toBe(readLocalRuntimeRegistration({ KOED_HOME: home }).authorization);
        expect(options.redirect).toBe("error");
        const body = floatingKinEvidenceRequestSchema.parse(
          JSON.parse(String(options.body))
        );
        if (body.action === "project" && !body.sessionId) {
          expect(body.projectId).toBe(namedProjectId);
          if (projectEvidenceThrottled)
            return Response.json(
              {},
              { status: 429, headers: { "retry-after": "30" } }
            );
          if (owner !== "owner" || evidenceForbidden)
            return Response.json({}, { status: 403 });
          const projectEvidence = body.evidenceIds
            ? [
                ...new Map(
                  [...projectItems.recent, ...projectItems.older].map(
                    (item) => [item.id, item]
                  )
                ).values()
              ].filter(({ id }) => body.evidenceIds?.includes(id))
            : body.order === "oldest"
              ? projectItems.older
              : projectItems.recent;
          return Response.json({ items: projectEvidence, truncated: false });
        }
        const revalidating = body.evidenceIds !== undefined;
        expect(body).toEqual({
          sessionId,
          action,
          ...(action === "project" ? { projectId } : {}),
          ...(revalidating && latestItems === items
            ? {
                evidenceIds: [...items]
                  .sort(
                    (a, b) =>
                      Date.parse(b.occurredAt) - Date.parse(a.occurredAt)
                  )
                  .map(({ id }) => id)
              }
            : revalidating
              ? { evidenceIds: body.evidenceIds }
              : {})
        });
        if (evidenceForbidden) return Response.json({}, { status: 403 });
        return Response.json({
          items:
            empty || (revalidating && revoke)
              ? []
              : revalidating
                ? (reopenedItems ??
                  revisedItems ??
                  latestItems.filter(({ id }) =>
                    body.evidenceIds?.includes(id)
                  ))
                : latestItems,
          truncated: false
        });
      }
      throw new Error(`Unexpected upstream: ${pathname}`);
    });
  const run = vi.spyOn(runner, "runAiClientJsonTask").mockResolvedValue({
    text: JSON.stringify(generated),
    model: "effective-model"
  });
  const environment = {
    KOED_HOME: home,
    HOME: home,
    KOED_AI_CLIENT_INSTANCE_REGISTRY: registryPath,
    MEMORY_ANSWER_CODEX_BINARY: process.execPath,
    KOED_PI_EXECUTABLE: executablePath,
    PI_CODING_AGENT_DIR: otherConfigHome,
    CLAUDE_CONFIG_DIR: otherConfigHome,
    KOED_LOCAL_AI_RUNTIME_MAX_ACTIVE_ANSWERS: maxActiveAnswers,
    KOED_LOCAL_AI_RUNTIME_MAX_QUEUED_ANSWERS: "1"
  };
  const runtime = await startLocalAiRuntime({
    environment,
    config: {
      apiUrl: remote ? "https://backend.invalid" : "http://127.0.0.1:1",
      apiToken: "runtime-owner"
    },
    serviceFactory: async () => ({
      executor: {
        capabilities: async () => ({ curatedMemoryIntakeAvailable: false }),
        execute: async () => ({})
      },
      close: async () => {}
    })
  });
  cleanups.unshift(() => runtime.close());
  const { authorization } = readLocalRuntimeRegistration(environment);
  return {
    upstream,
    run,
    projectId,
    executablePath,
    configHome,
    setPiCaptureState: (state: string) => {
      piCaptureState = state;
    },
    disconnectPi: () => revokeAiClientConnection(home, "pi"),
    signalPi: (body: unknown, auth = authorization) =>
      fetchLocal(`${runtime.url}/v1/capture/pi-liveness`, {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify(body)
      }),
    setOwner: (id: string) => {
      owner = id;
    },
    setReopenedItems: (next: typeof items) => {
      reopenedItems = next;
    },
    setLatestItems: (next: typeof items) => {
      latestItems = next;
    },
    throttleProjectEvidence: () => {
      projectEvidenceThrottled = true;
    },
    setProjectEvidence: (next: typeof projectItems) => {
      projectItems = next;
    },
    async addProjectReadme(text: string, pin = false) {
      const cwd = join(home, "test-checkout");
      mkdirSync(cwd);
      execFileSync("git", ["init", "--quiet", cwd]);
      execFileSync("git", [
        "-C",
        cwd,
        "remote",
        "add",
        "origin",
        "https://example.test/koed/project.git"
      ]);
      writeFileSync(join(cwd, "README.md"), text);
      const paths = resolveKoedServerPaths(environment);
      const { project } = await discoverProjectMetadata(paths, { cwd });
      if (project?.repository?.kind !== "portable_repository")
        throw new Error("Test Project Git Anchor could not be resolved");
      projectRules.push({
        inclusionId: sessionId,
        projectId: namedProjectId,
        target: { kind: "repository", repository: project.repository },
        version: 1,
        headRevisionId: sessionId,
        removedAt: null
      });
      if (pin && project.repository.checkoutId) {
        await setProjectRepositoryAnchor(paths, {
          localProjectId: project.localProjectId,
          expectedCheckoutId: project.repository.checkoutId,
          remoteName: "origin"
        });
      }
      return { cwd, metadata: paths.projectMetadataPath };
    },
    setMemoryModel: (next: Partial<typeof memoryModel>) => {
      memoryModel = { ...memoryModel, ...next };
    },
    forbidEvidence: () => {
      evidenceForbidden = true;
    },
    request: (
      route: string,
      body?: unknown,
      auth = authorization,
      signal?: AbortSignal
    ) =>
      fetchLocal(`${runtime.url}/v1/desktop/floating-kin/${route}`, {
        signal,
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify(body)
      })
  };
}

it("protects activity and forwards it with the runtime owner's API Token", async () => {
  const { request, upstream } = await fixture();
  expect((await request("activity", undefined, "Bearer wrong")).status).toBe(
    401
  );
  expect(upstream).not.toHaveBeenCalled();
  const result = await request("activity");
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual(activity);
});

it("does not read activity or forward its credential to a remote API", async () => {
  const { request, upstream } = await fixture({ remote: true });
  expect((await request("activity")).status).toBe(503);
  expect(upstream).not.toHaveBeenCalled();
});

const piSignal = {
  externalSessionId: "native-pi-id",
  publisherId: "03eb10bc-ecce-4a4d-a241-42268600db56",
  sequence: 1,
  working: true
};

it("shows only a fresh Pi lifecycle lease on eligible capture and rechecks policy", async () => {
  const { request, signalPi, setPiCaptureState, disconnectPi } = await fixture({
    piConnected: true
  });
  const observedAt = Date.now();
  const working = { ...piSignal, observedAt };
  const readActivity = async () =>
    floatingKinActivitySchema.parse(await (await request("activity")).json());
  expect((await signalPi(working, "Bearer wrong")).status).toBe(401);
  expect(
    (await signalPi({ ...working, transcriptPath: "/private" })).status
  ).toBe(400);
  expect(await readActivity()).toEqual(activity);
  expect((await signalPi(working)).status).toBe(200);
  expect(await readActivity()).toEqual({
    ...activity,
    conversations: [
      {
        ...activity.conversations[0],
        workingUntil: new Date(observedAt + 15_000).toISOString()
      }
    ]
  });
  setPiCaptureState("ask");
  expect(await readActivity()).toEqual(activity);
  setPiCaptureState("enabled");
  await signalPi({ ...working, sequence: 2, working: false });
  await signalPi(working);
  expect(await readActivity()).toEqual(activity);
  await signalPi({ ...working, sequence: 3, observedAt: observedAt - 16_000 });
  expect(await readActivity()).toEqual(activity);
  await signalPi({ ...working, sequence: 4, externalSessionId: "unknown" });
  expect(await readActivity()).toEqual(activity);
  await signalPi({ ...working, sequence: 5 });
  disconnectPi();
  expect(await readActivity()).toEqual(activity);
});

it("does not forward Pi lifecycle metadata to a remote API", async () => {
  const { signalPi, upstream } = await fixture({
    remote: true,
    piConnected: true
  });
  expect((await signalPi({ ...piSignal, observedAt: Date.now() })).status).toBe(
    200
  );
  expect(upstream).not.toHaveBeenCalled();
});

it("reads a captured preview without invoking an AI Client", async () => {
  const { request, upstream, run } = await fixture({ assigned: false });
  const body = { sessionId };
  expect((await request("preview", body, "Bearer wrong")).status).toBe(401);
  expect((await request("preview", { ...body, prompt: "bad" })).status).toBe(
    400
  );
  expect(upstream).not.toHaveBeenCalled();
  const result = await request("preview", body);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(await result.json()).toEqual({
    title: "Captured title",
    projectName: null,
    request: { text: "Captured request", occurredAt: source.occurredAt },
    reply: null
  });
  expect(
    await (
      await request("preview", {
        sessionId: "84b394db-9ca0-4510-a623-d33637f059db"
      })
    ).json()
  ).toBeNull();
  expect(run).not.toHaveBeenCalled();
});

it("does not forward a captured preview to a remote API", async () => {
  const { request, upstream } = await fixture({ remote: true });
  expect((await request("preview", { sessionId })).status).toBe(503);
  expect(upstream).not.toHaveBeenCalled();
});

it("rejects malformed or free-text actions before retrieval", async () => {
  const { request, upstream } = await fixture();
  for (const body of [
    { ...input, prompt: "anything" },
    { ...input, sessionId: "not-uuid" },
    { ...input, action: "resume" }
  ]) {
    expect((await request("summary", body)).status).toBe(400);
  }
  expect(upstream).not.toHaveBeenCalled();
});

it.each([
  ["pi", "pi", "PI_CODING_AGENT_DIR"],
  ["claude", "claude-code", "CLAUDE_CONFIG_DIR"],
  ["codex", "codex", "CODEX_HOME"],
  ["antigravity", "antigravity-cli", null],
  ["grok-build", "grok-build-cli", null]
])(
  "uses the validated %s launch binding and returns captured provenance",
  async (provider, client, configKey) => {
    const { request, run, executablePath, configHome } = await fixture({
      provider
    });
    const result = await request("summary", input);
    expect(await result.json()).toEqual({
      status: "answered",
      captured: "Captured fact",
      inferred: null,
      asOf: source.occurredAt,
      truncated: false,
      sources: [source],
      client,
      model: "effective-model",
      effort: "low"
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toContain(JSON.stringify(item));
    expect(run.mock.calls[0]?.[1]).toMatchObject({
      provider,
      model: "assigned-model",
      executablePath,
      ...(configKey ? { env: { [configKey]: configHome } } : {}),
      isolatedSummary: true
    });
    expect(run.mock.calls[0]?.[1].signal).toBeInstanceOf(AbortSignal);
  }
);

it("generates and reopens Grok Build summaries with their original citations", async () => {
  const { request, run, setProjectEvidence } = await fixture({
    provider: "grok-build"
  });
  setProjectEvidence({
    recent: [{ ...item, kind: "memory_event" }],
    older: []
  });
  for (const [scope, target] of [
    ["conversation", { sessionId }],
    ["project", { projectId: namedProjectId }]
  ] as const) {
    run.mockResolvedValueOnce({
      text: JSON.stringify({
        ...generated,
        ...(scope === "project" && { overview: null })
      }),
      model: "assigned-model"
    });
    const summary = floatingKinSummarySchema.parse(
      await (await request(`summary/${scope}/refresh`, target)).json()
    );
    expect(summary).toMatchObject({
      status: "answered",
      client: "grok-build-cli",
      model: "assigned-model",
      sources: [{ id: source.id }]
    });
    expect(
      await (await request(`summary/${scope}/read`, target)).json()
    ).toMatchObject({ summary });
  }
  expect(run).toHaveBeenCalledTimes(2);
});

it("can recheck native Codex sign-in when the isolated discovery probe could not see it", async () => {
  const { request, run } = await fixture({
    provider: "codex",
    legacyAuthUnavailable: true
  });
  expect(await (await request("summary", input)).json()).toMatchObject({
    status: "answered",
    client: "codex"
  });
  expect(run.mock.calls[0]?.[1]).toMatchObject({
    provider: "codex",
    isolatedSummary: true
  });
});

it.each([
  [{ assigned: false }, "client_unavailable", 0],
  [
    { provider: "claude", legacyAuthUnavailable: true },
    "client_unavailable",
    0
  ],
  [
    { provider: "codex", localChange: "profile changed" },
    "client_unavailable",
    0
  ],
  [{ localChange: "removed" }, "client_unavailable", 0],
  [{ localChange: "profile changed" }, "client_unavailable", 0],
  [{ localChange: "executable replaced" }, "client_unavailable", 0],
  [
    { provider: "claude", localChange: "executable replaced" },
    "client_unavailable",
    0
  ],
  [{ localChange: "legacy snapshot" }, "client_unavailable", 0],
  [{ empty: true }, "no_evidence", 0],
  [{ revoke: true }, "unavailable", 0]
] as const)("fails closed for %j", async (options, status, attempts) => {
  const { request, run } = await fixture(options);
  expect(await (await request("summary", input)).json()).toEqual({ status });
  expect(run).toHaveBeenCalledTimes(attempts);
});

it("logs the Claude policy rejection without logging provider data", async () => {
  const { request, run } = await fixture({ provider: "claude" });
  const warn = vi.spyOn(logger, "warn");
  const error = new runner.ClaudeSummaryClientError("hook_policy_unverified");
  error.cause = new Error("private provider output");
  run.mockRejectedValueOnce(error);

  expect(await (await request("summary", input)).json()).toEqual({
    status: "client_unavailable"
  });
  expect(warn).toHaveBeenCalledWith(
    { stage: "summary", provider: "claude", reason: "hook_policy_unverified" },
    "Floating Kin summary failed"
  );
  expect(run).toHaveBeenCalledOnce();
});

it("never forwards the runtime registration bearer to a remote backend", async () => {
  const { request, upstream } = await fixture({ remote: true });
  expect(await (await request("summary", input)).json()).toEqual({
    status: "unavailable"
  });
  expect(upstream).not.toHaveBeenCalled();
});

const target = { sessionId, projectId: null };

it("reads Conversation page summaries and refreshes only for newly eligible evidence", async () => {
  const { request, run, setLatestItems, forbidEvidence } = await fixture();
  const read = async () =>
    conversationSummaryStateSchema
      .nullable()
      .parse(
        await (await request("summary/conversation/read", { sessionId })).json()
      );
  const refresh = async () =>
    floatingKinSummarySchema.parse(
      await (
        await request("summary/conversation/refresh", { sessionId })
      ).json()
    );

  expect(await read()).toEqual({
    summary: null,
    hasNewEvidence: true,
    newEvidenceCount: 1,
    hasModelChanged: false
  });
  expect(run).not.toHaveBeenCalled();
  const result = await refresh();
  expect(result).toMatchObject({
    status: "answered",
    asOf: source.occurredAt,
    model: "effective-model",
    effort: "low"
  });
  expect(run.mock.calls[0]?.[0]).toContain(conversationSummaryPrompt);
  expect(run.mock.calls[0]?.[1]).toMatchObject({
    systemPrompt: conversationSummaryInstructions,
    developerInstructions: conversationSummaryInstructions
  });
  expect(await read()).toEqual({
    summary: result,
    hasNewEvidence: false,
    newEvidenceCount: 0,
    hasModelChanged: false
  });
  expect(await refresh()).toEqual(result);
  expect(run).toHaveBeenCalledOnce();
  expect(await (await request("summary/open", target)).json()).toBeNull();

  const newer = {
    ...item,
    id: sessionId,
    occurredAt: "2026-02-01T00:00:00.000Z"
  };
  setLatestItems([item, newer]);
  expect(await read()).toEqual({
    summary: result,
    hasNewEvidence: true,
    newEvidenceCount: 1,
    hasModelChanged: false
  });
  const refreshed = await refresh();
  expect(refreshed).toMatchObject({
    status: "answered",
    asOf: newer.occurredAt,
    sources: [source]
  });
  expect(await read()).toEqual({
    summary: refreshed,
    hasNewEvidence: false,
    newEvidenceCount: 0,
    hasModelChanged: false
  });
  expect(run).toHaveBeenCalledTimes(2);
  forbidEvidence();
  expect(await read()).toBeNull();
  expect(await refresh()).toEqual({ status: "unavailable" });
  expect(run).toHaveBeenCalledTimes(2);
});

it.each([
  ["read", { summary: null }],
  ["refresh", { status: "unavailable" }]
] as const)(
  "requires current eligibility for all saved Conversation evidence on %s",
  async (operation, expected) => {
    const uncited = { ...item, id: sessionId, text: "Other admitted context" };
    const { request, run, setReopenedItems } = await fixture({
      items: [item, uncited]
    });
    const saved = await request("summary/conversation/refresh", { sessionId });
    expect(await saved.json()).toMatchObject({
      status: "answered",
      sources: [source]
    });

    // The latest sample is unchanged; the exact eligibility check excludes one item.
    setReopenedItems([item]);
    const result = await request(`summary/conversation/${operation}`, {
      sessionId
    });
    expect(await result.json()).toMatchObject(expected);
    expect(run).toHaveBeenCalledTimes(1);
  }
);

it.each([{ model: "replacement-model" }, { reasoningEffort: "high" }])(
  "regenerates from the same evidence after changing the Memory Model to %j",
  async (newSetting) => {
    const { request, run, setMemoryModel, upstream } = await fixture();
    const read = async () =>
      conversationSummaryStateSchema.parse(
        await (await request("summary/conversation/read", { sessionId })).json()
      );
    const refresh = async () =>
      floatingKinSummarySchema.parse(
        await (
          await request("summary/conversation/refresh", { sessionId })
        ).json()
      );

    const original = await refresh();
    expect(original).toMatchObject({
      status: "answered",
      model: "effective-model"
    });
    setMemoryModel(newSetting);
    upstream.mockClear();
    expect(await read()).toEqual({
      summary: original,
      hasNewEvidence: false,
      newEvidenceCount: 0,
      hasModelChanged: true
    });
    expect(run).toHaveBeenCalledOnce();
    expect(
      upstream.mock.calls.some(([url]) =>
        String(url).includes("/v1/memory/ai-client-instances")
      )
    ).toBe(false);

    const regenerated = await refresh();
    expect(regenerated).toMatchObject({
      status: "answered",
      asOf: source.occurredAt
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[1]).toMatchObject(newSetting);
    expect(await read()).toEqual({
      summary: regenerated,
      hasNewEvidence: false,
      newEvidenceCount: 0,
      hasModelChanged: false
    });
    expect(await refresh()).toEqual(regenerated);
    expect(run).toHaveBeenCalledTimes(2);
  }
);

it("summarizes the exact named Project with separate overview and priorities evidence", async () => {
  const { request, run, setProjectEvidence, setOwner } = await fixture();
  const older = {
    ...item,
    id: namedProjectId,
    sessionId: namedProjectId,
    kind: "memory_event" as const,
    occurredAt: "2025-12-01T00:00:00.000Z",
    text: "Earlier Project purpose from another Conversation"
  };
  const recent = { ...item, kind: "memory_event" as const };
  setProjectEvidence({ recent: [recent], older: [older, recent] });
  const read = async () =>
    conversationSummaryStateSchema
      .nullable()
      .parse(
        await (
          await request("summary/project/read", { projectId: namedProjectId })
        ).json()
      );
  const refresh = async () =>
    floatingKinSummarySchema.parse(
      await (
        await request("summary/project/refresh", { projectId: namedProjectId })
      ).json()
    );
  expect(await read()).toEqual({
    summary: null,
    hasNewEvidence: true,
    newEvidenceCount: 2,
    hasModelChanged: false
  });
  expect(run).not.toHaveBeenCalled();
  run.mockResolvedValue({
    text: JSON.stringify({
      ...generated,
      overview: { text: "The Project’s purpose.", sourceIds: [older.id] }
    }),
    model: "effective-model"
  });
  const result = await refresh();
  expect(result).toMatchObject({
    status: "answered",
    asOf: recent.occurredAt,
    sources: [{ id: recent.id, sessionId: recent.sessionId }],
    overview: {
      text: "The Project’s purpose.",
      sources: [{ id: older.id, sessionId: older.sessionId }]
    }
  });
  expect(run.mock.calls[0]?.[0]).toContain(projectSummaryPrompt);
  expect(run.mock.calls[0]?.[0]).toContain("Captured Project Name");
  expect(run.mock.calls[0]?.[0]).toContain(older.text);
  expect(run.mock.calls[0]?.[1]).toMatchObject({
    systemPrompt: projectSummaryInstructions,
    developerInstructions: projectSummaryInstructions
  });
  expect(await read()).toMatchObject({ summary: result, newEvidenceCount: 0 });
  expect(await refresh()).toEqual(result);
  expect(run).toHaveBeenCalledOnce();
  const next = {
    ...recent,
    id: sessionId,
    occurredAt: "2026-02-01T00:00:00.000Z"
  };
  setProjectEvidence({ recent: [next, recent], older: [older] });
  expect(await read()).toMatchObject({
    summary: result,
    hasNewEvidence: true,
    newEvidenceCount: 1
  });
  setOwner("other");
  expect(await read()).toBeNull();
  expect(await refresh()).toEqual({ status: "unavailable" });
  expect(run).toHaveBeenCalledOnce();
});

it("shares owner and model reads across a batch without sharing evidence", async () => {
  const { request, upstream } = await fixture();
  expect(
    await (await request("summary/conversation/refresh", { sessionId })).json()
  ).toMatchObject({ status: "answered" });
  upstream.mockClear();
  const targets = [
    { action: "conversation", sessionId },
    { action: "project", projectId: namedProjectId }
  ];
  const response = await request("summary/read-batch", { targets });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    status: "ready",
    states: [{ summary: { status: "answered" } }, { summary: null }]
  });
  const paths = upstream.mock.calls.map(
    ([url]) => new URL(String(url)).pathname
  );
  expect(paths.filter((path) => path === "/v1/access/check")).toHaveLength(2);
  expect(
    paths.filter((path) => path === "/v1/memory/local-agent-settings")
  ).toHaveLength(1);
  expect(
    paths.filter((path) => path === "/v1/memory/floating-kin/evidence")
  ).toHaveLength(4);
});

it("keeps verified batch siblings when Project evidence is throttled", async () => {
  const { request, throttleProjectEvidence } = await fixture();
  expect(
    await (await request("summary/conversation/refresh", { sessionId })).json()
  ).toMatchObject({ status: "answered" });
  throttleProjectEvidence();
  const response = await request("summary/read-batch", {
    targets: [
      { action: "project", projectId: namedProjectId },
      { action: "conversation", sessionId }
    ]
  });
  expect(await response.json()).toMatchObject({
    status: "ready",
    retryAfterMs: 30_000,
    states: [null, { summary: { status: "answered" } }]
  });
});

it("requires runtime authorization and rejects free text on page summary endpoints", async () => {
  const { request, upstream } = await fixture();
  for (const [route, input] of [
    ["summary/conversation/read", { sessionId }],
    ["summary/conversation/refresh", { sessionId }],
    ["summary/project/read", { projectId: namedProjectId }],
    ["summary/project/refresh", { projectId: namedProjectId }]
  ] as const) {
    expect((await request(route, input, "Bearer wrong")).status).toBe(401);
    expect(
      (await request(route, { ...input, prompt: "unexpected" })).status
    ).toBe(400);
  }
  expect(upstream).not.toHaveBeenCalled();
});

it.each([false, true])(
  "rechecks current Git Anchor selection without rewriting metadata (pinned=%s)",
  async (pin) => {
    const { addProjectReadme, request, run, setProjectEvidence } =
      await fixture();
    setProjectEvidence({ recent: [], older: [] });
    const { cwd, metadata } = await addProjectReadme(
      "README describing the approved Project.",
      pin
    );
    const saved = readFileSync(metadata, "utf8");
    const before = statSync(metadata);
    const project = { projectId: namedProjectId };
    const read = async (): Promise<unknown> =>
      (await request("summary/project/read", project)).json();
    const refresh = async (): Promise<unknown> =>
      (await request("summary/project/refresh", project)).json();
    run.mockResolvedValue({
      text: JSON.stringify({
        captured: "",
        inferred: null,
        sourceIds: [],
        overview: { text: "Approved Project", sourceIds: ["anchor-1"] }
      }),
      model: "effective-model"
    });
    expect(await refresh()).toMatchObject({ status: "answered" });
    execFileSync("git", [
      "-C",
      cwd,
      "remote",
      "add",
      "upstream",
      "https://example.test/other/project.git"
    ]);
    if (pin) {
      expect(await read()).toMatchObject({ summary: { status: "answered" } });
      expect(await refresh()).toMatchObject({ status: "answered" });
      execFileSync("git", [
        "-C",
        cwd,
        "config",
        "--add",
        "remote.origin.url",
        "https://example.test/other/project.git"
      ]);
      execFileSync("git", [
        "-C",
        cwd,
        "config",
        "remote.origin.pushurl",
        "https://example.test/koed/project.git"
      ]);
    }
    expect(await read()).toMatchObject({ summary: null });
    expect(await refresh()).toEqual({ status: "no_evidence" });
    expect(run).toHaveBeenCalledOnce();
    expect(readFileSync(metadata, "utf8")).toBe(saved);
    expect(statSync(metadata)).toMatchObject({
      ino: before.ino,
      mtimeMs: before.mtimeMs
    });
  }
);

it("summarizes a verified Git Anchor README before Memory is sealed and counts Memory added later", async () => {
  const { request, run, addProjectReadme, setProjectEvidence } =
    await fixture();
  const readme =
    "An example Project for validating Project summary ingredients.";
  await addProjectReadme(readme);
  const target = { projectId: namedProjectId };
  const read = async () =>
    conversationSummaryStateSchema.parse(
      await (await request("summary/project/read", target)).json()
    );
  const refresh = async () =>
    floatingKinSummarySchema.parse(
      await (await request("summary/project/refresh", target)).json()
    );

  expect(await read()).toEqual({
    summary: null,
    hasNewEvidence: true,
    newEvidenceCount: 1,
    hasModelChanged: false
  });
  const overview = {
    text: "This Project validates summary ingredients.",
    sourceIds: ["anchor-1"]
  };
  run.mockResolvedValueOnce({
    text: JSON.stringify({
      captured: "",
      inferred: null,
      sourceIds: [],
      overview
    }),
    model: "effective-model"
  });
  const result = await refresh();
  expect(result).toMatchObject({
    status: "answered",
    captured: "",
    sources: [],
    overview: {
      text: overview.text,
      sources: [],
      anchorSources: [{ id: "anchor-1", label: "test-checkout · README.md" }]
    }
  });
  expect(run.mock.calls[0]?.[0]).toContain(readme);
  expect(await read()).toMatchObject({ summary: result, newEvidenceCount: 0 });
  expect(await refresh()).toEqual(result);
  expect(run).toHaveBeenCalledOnce();

  setProjectEvidence({
    recent: [{ ...item, kind: "memory_event" }],
    older: []
  });
  expect(await read()).toMatchObject({
    summary: result,
    hasNewEvidence: true,
    newEvidenceCount: 1
  });
  run.mockResolvedValueOnce({
    text: JSON.stringify({ ...generated, overview }),
    model: "effective-model"
  });
  expect(await refresh()).toMatchObject({
    status: "answered",
    sources: [{ id: source.id }],
    overview: { text: overview.text }
  });
  expect(run).toHaveBeenCalledTimes(2);
  expect(await read()).toMatchObject({
    hasNewEvidence: false,
    newEvidenceCount: 0
  });
});

it("caches a successful empty Project outcome and refreshes when evidence changes", async () => {
  const { request, run, setProjectEvidence } = await fixture();
  const project = { projectId: namedProjectId };
  const first = { ...item, kind: "memory_event" as const };
  setProjectEvidence({ recent: [first], older: [] });
  const emptyResult = {
    text: JSON.stringify({
      captured: "",
      inferred: null,
      sourceIds: [],
      overview: null
    }),
    model: "effective-model"
  };
  run.mockResolvedValue(emptyResult);
  const refresh = async (): Promise<unknown> =>
    (await request("summary/project/refresh", project)).json();
  const read = async (): Promise<unknown> =>
    (await request("summary/project/read", project)).json();
  const cached = await refresh();
  expect(cached).toMatchObject({ status: "answered", empty: true });
  expect(await read()).toMatchObject({
    summary: cached,
    hasNewEvidence: false
  });
  expect(await refresh()).toEqual(cached);
  expect(run).toHaveBeenCalledOnce();
  setProjectEvidence({
    recent: [first, { ...first, id: sessionId }],
    older: []
  });
  expect(await read()).toMatchObject({ summary: cached, hasNewEvidence: true });
  expect(await refresh()).toMatchObject({ status: "answered", empty: true });
  expect(run).toHaveBeenCalledTimes(2);
});

it("admits a single refresh per Conversation without blocking read-only inspection", async () => {
  const { request, run } = await fixture();
  let finish!: () => void;
  let started!: () => void;
  const generating = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  run.mockImplementationOnce(async () => {
    started();
    await generating;
    return { text: JSON.stringify(generated), model: "effective-model" };
  });
  const pending = request("summary/conversation/refresh", { sessionId });
  try {
    await entered;
    expect(
      await (await request("summary/conversation/read", { sessionId })).json()
    ).toEqual({
      summary: null,
      hasNewEvidence: true,
      newEvidenceCount: 1,
      hasModelChanged: false
    });
    expect(
      await (
        await request("summary/conversation/refresh", {
          sessionId: sessionId.toUpperCase()
        })
      ).json()
    ).toEqual({ status: "busy" });
  } finally {
    finish();
  }
  expect(await (await pending).json()).toMatchObject({ status: "answered" });
  expect(run).toHaveBeenCalledOnce();
});

it("authenticates and strictly validates both history requests", async () => {
  const { request, upstream } = await fixture();
  for (const route of ["summary/latest", "summary/open"]) {
    expect((await request(route, target, "Bearer wrong")).status).toBe(401);
    expect((await request(route, { sessionId })).status).toBe(400);
    expect(
      (await request(route, { ...target, action: "conversation" })).status
    ).toBe(400);
  }
  expect(upstream).not.toHaveBeenCalled();
});

it("returns only latest action metadata and reopens a successful answer without synthesis", async () => {
  const { request, run } = await fixture();
  expect(await (await request("summary/latest", target)).json()).toEqual({
    action: null
  });
  expect(await (await request("summary/open", target)).json()).toBeNull();
  const result = floatingKinSummarySchema.parse(
    await (await request("summary", input)).json()
  );
  expect(result).toMatchObject({ status: "answered" });
  expect(await (await request("summary/latest", target)).json()).toEqual({
    action: "conversation"
  });
  expect(await (await request("summary/open", target)).json()).toEqual({
    action: "conversation",
    result
  });
  expect(run).toHaveBeenCalledOnce();
});

it("invalidates history when an uncited admitted item changes", async () => {
  const uncited = { ...item, id: sessionId, text: "uncited" };
  const { request, run, setReopenedItems } = await fixture({
    items: [item, uncited]
  });
  expect(await (await request("summary", input)).json()).toMatchObject({
    status: "answered"
  });
  setReopenedItems([item, { ...uncited, text: "changed" }]);
  expect(await (await request("summary/open", target)).json()).toBeNull();
  expect(await (await request("summary/latest", target)).json()).toEqual({
    action: null
  });
  expect(run).toHaveBeenCalledOnce();
});

it("does not reopen history after evidence access is revoked", async () => {
  const { request, forbidEvidence } = await fixture();
  expect(await (await request("summary", input)).json()).toMatchObject({
    status: "answered"
  });
  forbidEvidence();
  expect(await (await request("summary/latest", target)).json()).toEqual({
    action: null
  });
  expect(await (await request("summary/open", target)).json()).toBeNull();
});

it("does not share history between owners or selected Conversations", async () => {
  const { request, setOwner } = await fixture();
  expect(await (await request("summary", input)).json()).toMatchObject({
    status: "answered"
  });
  expect(
    await (
      await request("summary/open", { ...target, sessionId: source.id })
    ).json()
  ).toBeNull();
  setOwner("another-owner");
  expect(await (await request("summary/latest", target)).json()).toEqual({
    action: null
  });
  expect(await (await request("summary/open", target)).json()).toBeNull();
});

it("expires cached summaries even when read before expiry", async () => {
  const { request } = await fixture();
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  expect(await (await request("summary", input)).json()).toMatchObject({
    status: "answered"
  });
  clock.mockReturnValue(start + 29 * 60_000);
  expect(await (await request("summary/open", target)).json()).toMatchObject({
    action: "conversation"
  });
  clock.mockReturnValue(start + 30 * 60_000);
  expect(await (await request("summary/open", target)).json()).toBeNull();
});

it("keeps the later answer when same-session synthesis completes out of order", async () => {
  const { request, run } = await fixture({ maxActiveAnswers: "2" });
  let finishFirst!: () => void;
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  run.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      finishFirst = resolve;
      started();
    });
    return {
      text: JSON.stringify({ ...generated, captured: "Older" }),
      model: "effective-model"
    };
  });
  const first = request("summary", input);
  await firstStarted;
  try {
    expect(await (await request("summary", input)).json()).toMatchObject({
      status: "answered",
      captured: "Captured fact"
    });
  } finally {
    finishFirst();
    await first;
  }
  expect(await (await request("summary/open", target)).json()).toMatchObject({
    result: { captured: "Captured fact" }
  });
});

it("binds a Project answer to the exact requested Project and asks for three high-value bullets", async () => {
  const { request, run, projectId } = await fixture({
    action: "project",
    items: [{ ...item, kind: "memory_event" }]
  });
  const result = floatingKinSummarySchema.parse(
    await (
      await request("summary", { sessionId, action: "project", projectId })
    ).json()
  );
  expect(result).toMatchObject({ status: "answered" });
  expect(run.mock.calls[0]?.[0]).toMatch(/Project.*3 high-value bullets/i);
  for (const mismatched of [null, "other-project"]) {
    expect(
      await (
        await request("summary/latest", { sessionId, projectId: mismatched })
      ).json()
    ).toEqual({ action: null });
    expect(
      await (
        await request("summary/open", { sessionId, projectId: mismatched })
      ).json()
    ).toBeNull();
  }
  expect(
    await (await request("summary/open", { sessionId, projectId })).json()
  ).toEqual({ action: "project", result });
  expect(run).toHaveBeenCalledOnce();
});

it("asks for Conversation status in short bullet lines and rejects oversized generated text", async () => {
  const { request, run } = await fixture();
  run.mockResolvedValueOnce({
    text: JSON.stringify({ ...generated, captured: "x".repeat(3000) }),
    model: "effective-model"
  });
  expect(await (await request("summary", input)).json()).toEqual({
    status: "unavailable"
  });
  expect(run.mock.calls[0]?.[0]).toMatch(
    /Conversation.*current task.*status.*blockers.*next action/i
  );
  expect(run.mock.calls[0]?.[1].systemPrompt).toMatch(/short.*bullet lines/i);
});

it("uses the newest cited item for freshness", async () => {
  const { request } = await fixture({
    items: [
      item,
      { ...item, id: sessionId, occurredAt: "2026-02-01T00:00:00.000Z" }
    ]
  });
  expect(await (await request("summary", input)).json()).toMatchObject({
    status: "answered",
    asOf: source.occurredAt
  });
});

it("rejects a summary when uncited evidence changes before revalidation", async () => {
  const uncited = { ...item, id: sessionId, text: "before correction" };
  const { request, run } = await fixture({
    items: [item, uncited],
    revisedItems: [item, { ...uncited, text: "corrected" }]
  });
  expect(await (await request("summary", input)).json()).toEqual({
    status: "unavailable"
  });
  expect(run).not.toHaveBeenCalled();
});

it("withholds the answer if an uncited input changes during synthesis", async () => {
  const uncited = { ...item, id: sessionId, text: "before correction" };
  const { request, run, setReopenedItems } = await fixture({
    items: [item, uncited]
  });
  run.mockImplementationOnce(async () => {
    setReopenedItems([item, { ...uncited, text: "corrected" }]);
    return { text: JSON.stringify(generated), model: "effective-model" };
  });
  expect(
    await (await request("summary/conversation/refresh", { sessionId })).json()
  ).toEqual({
    status: "unavailable"
  });
  expect(run).toHaveBeenCalledOnce();
});

it("rejects an unsealed Project evidence row before synthesis", async () => {
  const { request, run, projectId } = await fixture({ action: "project" });
  expect(
    await (
      await request("summary", { sessionId, action: "project", projectId })
    ).json()
  ).toEqual({ status: "unavailable" });
  expect(run).not.toHaveBeenCalled();
});

it("does not publish generated output citing an unadmitted source", async () => {
  const { request, run } = await fixture();
  run.mockResolvedValue({
    text: JSON.stringify({ ...generated, sourceIds: [sessionId] }),
    model: "effective-model"
  });
  expect(await (await request("summary", input)).json()).toEqual({
    status: "unavailable"
  });
});

it("aborts synthesis on deadline rather than retrying or switching clients", async () => {
  const { request, run } = await fixture();
  run.mockImplementation(
    async (_prompt, { signal }) =>
      new Promise((_, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), {
          once: true
        });
      })
  );
  expect(await (await request("summary", input)).json()).toEqual({
    status: "timed_out"
  });
  expect(run).toHaveBeenCalledTimes(1);
});

it("returns busy when capacity and queue are full, and cancels on disconnect", async () => {
  const { request, run } = await fixture();
  let onStart = () => {};
  let onStop = () => {};
  const started = new Promise<void>((resolve) => {
    onStart = resolve;
  });
  const stopped = new Promise<void>((resolve) => {
    onStop = resolve;
  });
  run.mockImplementation(
    async (_prompt, { signal }) =>
      new Promise((_, reject) => {
        signal!.addEventListener(
          "abort",
          () => {
            onStop();
            reject(signal!.reason);
          },
          { once: true }
        );
        onStart();
      })
  );
  const disconnect = new AbortController();
  const pending = request("summary", input, undefined, disconnect.signal).catch(
    (error: Error) => error.name
  );
  await started;
  const others = [request("summary", input), request("summary", input)];
  try {
    expect(await (await Promise.race(others)).json()).toEqual({
      status: "busy"
    });
    disconnect.abort();
    expect(await pending).toBe("AbortError");
    await stopped;
  } finally {
    await Promise.all(others);
  }
});
