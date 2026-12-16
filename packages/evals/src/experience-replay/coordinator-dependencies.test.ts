import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MemoryApiClient } from "@koed-labs/mcp-server";
import * as recordedTelemetry from "./recorded-runtime-telemetry.js";
import * as nativeConversation from "./replay-native-conversation.js";
import { immutableHash } from "./core/hash.js";
import type { AtifSanitizationResult } from "./atif/index.js";
import {
  createExperienceReplayCoordinatorDependencies,
  type ExperienceReplayCoordinatorDependencyFactoryOptions
} from "./coordinator-dependencies.js";
import type {
  CoordinatorTask,
  PreparedTemplate,
  SourceAttemptExecution
} from "./coordinator.js";
import type { ResolvedExperienceReplayConfig } from "./core/index.js";
import { createRecordedExactEmbeddingTokenizer } from "./exact-embedding-tokenizer.js";
import {
  createDeterministicSmokeTelemetry,
  type HarborReplayExecution,
  type HarborReplayExecutionInput,
  type HarborSourceExecutionInput
} from "./harbor-execution-adapter.js";
import type {
  LocalProductReplayProvision,
  LocalProductTemplateHandle
} from "./local-product-adapter.js";
import type {
  ExperienceReplayProductRuntimeHandle,
  ProductRuntimeDependencies,
  StartExperienceReplayProductRuntimeOptions
} from "./product-runtime.js";

const task: CoordinatorTask = {
  name: "terminal-bench/task-a",
  taskDigest: `sha256:${"a".repeat(64)}`,
  category: "fixture",
  expertTimeSeconds: 10,
  agentTimeoutSeconds: 60,
  verifierTimeoutSeconds: 30,
  resourceClass: "cpu",
  reward: { minimum: 0, maximum: 1, successValue: 1 }
};

const config = {
  profile: "smoke",
  coding_agent: { id: "fixture-model", reasoning_effort: "low" },
  timeouts: {
    setup_seconds: 1,
    agent_seconds: 1,
    verifier_seconds: 1,
    teardown_seconds: 1
  }
} as ResolvedExperienceReplayConfig;

const sanitized = {
  normalizedItems: [
    {
      adapterVersion: "1.0.0",
      sourceIdentity: "item-1",
      atifIdentity: "step-1",
      sequence: 0,
      stepId: 1,
      timestamp: null,
      type: "user_message",
      content: "  Which   deployment decision did we make?  "
    }
  ],
  manifest: {},
  trajectory: {},
  canonicalJson: "{}"
} as unknown as AtifSanitizationResult;

const localTemplateHandle = {
  templateId: "koed_eval_template_1",
  sourceStateHash: `sha256:${"b".repeat(64)}`,
  attestation: {
    project: {
      id: "fixture-project",
      canonicalProjectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      anchorSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      cwd: "/fixture/workspace/task-a/relevant"
    }
  }
} as unknown as LocalProductTemplateHandle;

const templateHandle = {
  ...localTemplateHandle,
  preparationCostUsd: 0
} as unknown as PreparedTemplate;

const fixture = () => {
  const runSource = vi.fn(
    async (
      input: HarborSourceExecutionInput
    ): Promise<SourceAttemptExecution> => {
      void input;
      return {
        frozenTrajectory: "{}",
        freezeManifest: {} as SourceAttemptExecution["freezeManifest"],
        reward: 1,
        passed: true,
        failureCategory: null,
        costUsd: 0,
        sanitizedTokenQuartile: 0,
        result: {}
      };
    }
  );
  const runReplay = vi.fn(
    async (
      input: HarborReplayExecutionInput
    ): Promise<HarborReplayExecution> => {
      const identity = {
        taskDigest: input.task.taskDigest,
        condition: input.condition,
        repeat: input.repeat
      };
      return {
        result: {} as HarborReplayExecution["result"],
        replayTrajectoryArtifact: {
          path: "harbor-replay-trajectories/replay.json",
          sha256: `sha256:${"a".repeat(64)}`,
          freezeManifest:
            {} as HarborReplayExecution["replayTrajectoryArtifact"] extends {
              freezeManifest: infer T;
            }
              ? T
              : never
        },
        telemetry: {
          identity,
          harbor: {
            identity,
            status: "available",
            metrics: { reward: 1, passed: true }
          },
          ...createDeterministicSmokeTelemetry(identity)
        }
      };
    }
  );
  const prepareTemplate = vi.fn(async () => localTemplateHandle);
  const prepareCampaignTemplate = vi.fn(async () => localTemplateHandle);
  const campaignTemplateLockCalls: string[] = [];
  const withCampaignTemplateLock = async <T>(
    contentIdentity: string,
    operation: () => Promise<T>
  ): Promise<T> => {
    campaignTemplateLockCalls.push(contentIdentity);
    return operation();
  };
  const adoptTemplate = vi.fn(
    async (
      template: LocalProductTemplateHandle,
      cachedContentIdentity?: string
    ) => {
      void template;
      void cachedContentIdentity;
      return localTemplateHandle;
    }
  );
  const provisionClose = vi.fn(async () => ({
    api: {
      pid: 11,
      graceful: true,
      forced: false,
      exitCode: 0,
      signal: null
    }
  }));
  const api = {
    url: "http://127.0.0.1:4101",
    request: vi.fn(),
    close: vi.fn()
  };
  const cloneForReplay = vi.fn(
    async (
      template: LocalProductTemplateHandle,
      targetTaskDigest?: string
    ): Promise<LocalProductReplayProvision> => ({
      cloneId: "koed_eval_clone_1",
      databaseUrl: "postgres://eval:secret@127.0.0.1/koed_eval_clone_1",
      actor: { userId: "user-1" },
      authorization: "Bearer api-token",
      api: api as LocalProductReplayProvision["api"],
      taskDigest: targetTaskDigest ?? template.attestation.taskDigest,
      projectId: template.attestation.project.id,
      project: template.attestation.project,
      templateAttestationHash: `sha256:${"c".repeat(64)}`,
      close: provisionClose
    })
  );
  const productClose = vi.fn(async () => undefined);
  const runtimeClose = vi.fn(async () => ({
    scopeId: "scope",
    trigger: "explicit",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:00.001Z",
    durationMs: 1,
    cleanupCount: 1,
    omittedCleanupCount: 0,
    errorCount: 0,
    omittedErrorCount: 0,
    deadlineExceeded: false,
    cleanups: [],
    errors: []
  }));
  const bridge = {
    url: "http://127.0.0.1:4104/mcp",
    token: "bridge-token",
    revoke: vi.fn(),
    activate: vi.fn(),
    credentialId: "credential-1",
    attestation: vi.fn(),
    close: vi.fn()
  };
  const activateBridgeCredential = vi.fn();
  const startProductRuntime = vi.fn(
    async (
      input: StartExperienceReplayProductRuntimeOptions
    ): Promise<ExperienceReplayProductRuntimeHandle> => {
      void input;
      return {
        api,
        redis: { url: "redis://default:secret@127.0.0.1/0" },
        runtime: { url: "http://127.0.0.1:4103" },
        environment: {
          MEMORY_API_TOKEN: "api-token",
          API_TOKEN_PEPPER: "fixture-pepper"
        },
        bridge,
        activateBridgeCredential,
        close: runtimeClose
      } as unknown as ExperienceReplayProductRuntimeHandle;
    }
  );
  const workspaceClose = vi.fn(async () => undefined);
  const materializeProjectWorkspace = vi.fn(async () => ({
    trialWorkspaceRoot: "/fixture/workspace",
    close: workspaceClose
  }));
  const product: NonNullable<
    ExperienceReplayCoordinatorDependencyFactoryOptions["product"]
  > = {
    prepareTemplate,
    prepareCampaignTemplate,
    async withCampaignTemplateLock(contentIdentity, operation) {
      expect(this).toBe(product);
      return withCampaignTemplateLock(contentIdentity, operation);
    },
    async adoptTemplate(template, cachedContentIdentity) {
      expect(this).toBe(product);
      return cachedContentIdentity === undefined
        ? adoptTemplate(template)
        : adoptTemplate(template, cachedContentIdentity);
    },
    cloneForReplay,
    close: productClose
  };
  const options: ExperienceReplayCoordinatorDependencyFactoryOptions = {
    mode: "smoke",
    runId: "fixture-run",
    corpusManifest: "/fixture/corpus.json",
    postgres: {
      adminUrl: "postgres://127.0.0.1/postgres",
      user: "eval",
      password: "secret"
    },
    countEmbeddingTokens: (text: string) => text.split(/\s+/u).length,
    harbor: { runSource, runReplay },
    product,
    startProductRuntime,
    materializeProjectWorkspace
  };
  return {
    options,
    runSource,
    runReplay,
    prepareTemplate,
    prepareCampaignTemplate,
    withCampaignTemplateLock,
    campaignTemplateLockCalls,
    adoptTemplate,
    cloneForReplay,
    productClose,
    provisionClose,
    startProductRuntime,
    activateBridgeCredential,
    bridge,
    runtimeClose,
    workspaceClose,
    materializeProjectWorkspace
  };
};

describe("Experience Replay coordinator dependency factory", () => {
  it("attaches the host-owned native registrar while preserving the configured bridge factory", async () => {
    const f = fixture();
    const reference = {
      externalSessionId: "01a1d6ca-037e-7283-969c-e80d7a227087",
      sourceRuntime: "codex-cli" as const
    };
    const registrar = vi.fn(async () => reference);
    const create = vi
      .spyOn(nativeConversation, "createReplayNativeConversationRegistrar")
      .mockReturnValue(registrar);
    const bridgeFactory = vi.fn<ProductRuntimeDependencies["startBridge"]>(
      async () => f.bridge as never
    );
    const dependencies = createExperienceReplayCoordinatorDependencies({
      ...f.options,
      productRuntimeDependencies: { startBridge: bridgeFactory }
    });
    const replay = await dependencies.createReplay({
      task,
      condition: "relevant",
      repeat: 0,
      executionGeneration: 1,
      template: templateHandle,
      sourceTaskDigest: task.taskDigest,
      runRoot: "/run",
      config
    });
    try {
      const runtimeOptions = f.startProductRuntime.mock.calls[0]![0];
      const input = {
        runtimeClient: {} as never,
        projectCwd: runtimeOptions.projectCwd,
        trialWorkspaceRoot: runtimeOptions.trialWorkspaceRoot,
        identity: runtimeOptions.identity
      };
      await runtimeOptions.dependencies!.startBridge!(input);
      expect(bridgeFactory).toHaveBeenCalledWith({
        ...input,
        nativeConversationRegistrar: registrar
      });
      const provision = (await f.cloneForReplay.mock.results[0]!
        .value) as LocalProductReplayProvision;
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          api: provision.api,
          authorization: provision.authorization,
          ownerUserId: provision.actor.userId,
          cloneId: provision.cloneId,
          canonicalProjectId:
            templateHandle.attestation.project.canonicalProjectId,
          historicalSessionIds: [
            templateHandle.attestation.project.anchorSessionId
          ]
        })
      );
      expect(
        await bridgeFactory.mock.calls[0]![0].nativeConversationRegistrar!(
          reference
        )
      ).toEqual(reference);
    } finally {
      create.mockRestore();
      await replay.close();
      await dependencies.teardown();
    }
  });
  it("keeps normal recorded observers active during private callbacks and unregisters on success or failure without running Harbor", async () => {
    const f = fixture();
    const register = vi.spyOn(
      recordedTelemetry,
      "registerRecordedAttemptObservation"
    );
    const dependencies = createExperienceReplayCoordinatorDependencies({
      ...f.options,
      mode: "recorded",
      dockerBridgeHost: "172.20.1.2",
      providerApiKey: "fixture-provider-key",
      containerCodexBinary: "/fixture/codex",
      recordedEmbedding: {
        url: "http://127.0.0.1:18000",
        token: "fixture-token",
        model: "qwen3-0.6b",
        dimensions: 1024,
        modelArtifactHash: `sha256:${"e".repeat(64)}`
      },
      preparationCostUsd: () => 0,
      runScheduledLcmJobs: vi.fn(),
      productRuntimeDependencies: { startAppServer: vi.fn() as never }
    });
    try {
      const replay = await dependencies.createReplay({
        task,
        condition: "relevant",
        repeat: 0,
        executionGeneration: 1,
        template: templateHandle,
        sourceTaskDigest: task.taskDigest,
        runRoot: "/run",
        config
      });
      const result = await replay.withObservation!(async (bridge) => {
        expect(bridge).toEqual({
          bridgeUrl: "http://127.0.0.1:4104/mcp",
          bridgeToken: "bridge-token"
        });
        const observation = register.mock.calls[0]![0];
        expect(observation.readMemoryQuestion).toBeTypeOf("function");
        expect(observation.privateMemoryBudgetReceipt).toEqual({
          runRoot: "/run",
          executionGeneration: 1
        });
        expect(() =>
          recordedTelemetry.registerRecordedAttemptObservation(observation)
        ).toThrow("already registered");
        await expect(
          replay.withObservation!(async () => "nested")
        ).rejects.toThrow("already registered");
        return "private-result";
      });
      expect(result).toBe("private-result");
      const observation = register.mock.calls[0]![0];
      recordedTelemetry.registerRecordedAttemptObservation(observation)();
      await expect(
        replay.withObservation!(async () => {
          throw new Error("fixture callback failed");
        })
      ).rejects.toThrow("fixture callback failed");
      recordedTelemetry.registerRecordedAttemptObservation(observation)();
      expect(f.runReplay).not.toHaveBeenCalled();
      expect(f.runSource).not.toHaveBeenCalled();
      expect(f.activateBridgeCredential).not.toHaveBeenCalled();
      await replay.run({ lifecycle: {} });
      expect(f.runReplay).toHaveBeenCalledOnce();
      recordedTelemetry.registerRecordedAttemptObservation(observation)();
      await replay.close();
    } finally {
      register.mockRestore();
      await dependencies.teardown();
    }
  });

  it("wires authorized cloned-API question reads into recorded observations", async () => {
    const f = fixture();
    const register = vi
      .spyOn(recordedTelemetry, "registerRecordedAttemptObservation")
      .mockReturnValue(() => undefined);
    const read = vi
      .spyOn(MemoryApiClient.prototype, "getQuestion")
      .mockResolvedValue({ question: {} });
    const dependencies = createExperienceReplayCoordinatorDependencies({
      ...f.options,
      mode: "recorded",
      dockerBridgeHost: "172.20.1.2",
      providerApiKey: "fixture-provider-key",
      recordedEmbedding: {
        url: "http://127.0.0.1:18000",
        token: "fixture-token",
        model: "qwen3-0.6b",
        dimensions: 1024,
        modelArtifactHash: `sha256:${"e".repeat(64)}`
      },
      preparationCostUsd: () => 0,
      runScheduledLcmJobs: vi.fn(),
      productRuntimeDependencies: { startAppServer: vi.fn() as never },
      containerCodexBinary: "/fixture/codex"
    });
    try {
      const replay = await dependencies.createReplay({
        task,
        condition: "relevant",
        repeat: 0,
        executionGeneration: 1,
        template: templateHandle,
        sourceTaskDigest: task.taskDigest,
        runRoot: "/run",
        config
      });
      await replay.run({ lifecycle: {} });
      const observation = register.mock.calls[0]![0];
      expect(f.startProductRuntime).toHaveBeenCalledWith(
        expect.objectContaining({
          bridgeCredentialLifetimeMs: 32_000,
          bridgeRequestTimeoutMs: 31_000,
          dockerBridgeHost: "172.20.1.2",
          dockerAccessibleBridge: true
        })
      );
      await observation.readMemoryQuestion!(
        "00000000-0000-4000-8000-000000000001"
      );
      expect(read).toHaveBeenCalledWith("00000000-0000-4000-8000-000000000001");
      const client = read.mock.contexts[0] as MemoryApiClient;
      expect(client.config.apiUrl).toBe("http://127.0.0.1:4101");
      expect(client.config.requestTimeoutMs).toBe(2_000);
      expect(await client.config.authorizationProvider!()).toBe(
        "Bearer api-token"
      );
      await replay.close();
    } finally {
      await dependencies.teardown();
      register.mockRestore();
      read.mockRestore();
    }
  });

  it.each(["claude", "codex"] as const)(
    "runs a provider-only %s cold baseline without product prerequisites",
    async (codingHarness) => {
      const f = fixture();
      const options: ExperienceReplayCoordinatorDependencyFactoryOptions = {
        mode: "recorded",
        executionKind: "cold_baseline",
        runId: "cold-provider-only",
        corpusManifest: "/fixture/corpus.json",
        codingHarness,
        countEmbeddingTokens: vi.fn(),
        harbor: f.options.harbor,
        product: f.options.product,
        startProductRuntime: f.startProductRuntime,
        ...(codingHarness === "claude"
          ? {
              claudeOAuthToken: "explicit-test-token",
              containerClaudeBinary: "/tools/claude"
            }
          : {
              providerApiKey: "explicit-test-key",
              containerCodexBinary: "/tools/codex"
            })
      };
      const dependencies =
        createExperienceReplayCoordinatorDependencies(options);
      const signal = new AbortController().signal;
      const replay = await dependencies.createReplay({
        task,
        condition: "cold",
        repeat: 0,
        executionGeneration: 1,
        template: null,
        sourceTaskDigest: null,
        runRoot: "/run",
        config
      });
      await replay.run({ lifecycle: {}, signal });
      expect(f.runReplay).toHaveBeenCalledWith(
        expect.objectContaining({ condition: "cold", signal })
      );
      expect(replay.cloneId).toBeNull();
      expect(replay.withObservation).toBeUndefined();
      await replay.close();
      await dependencies.teardown();
      expect(f.cloneForReplay).not.toHaveBeenCalled();
      expect(f.startProductRuntime).not.toHaveBeenCalled();
      expect(f.productClose).not.toHaveBeenCalled();
      expect(() =>
        createExperienceReplayCoordinatorDependencies({
          ...options,
          providerApiKey: undefined,
          claudeOAuthToken: undefined
        })
      ).toThrow(
        codingHarness === "claude" ? "Claude OAuth" : "Codex authentication"
      );
    }
  );

  it("delegates source execution with a stable source-only quartile", async () => {
    const f = fixture();
    const prepareTokenAccounting = vi.fn(async () => undefined);
    const dependencies = createExperienceReplayCoordinatorDependencies({
      ...f.options,
      prepareTokenAccounting
    });
    const input = {
      task,
      attemptId: `source:${task.taskDigest}`,
      executionGeneration: 1,
      runRoot: "/run",
      freezeTrajectoryPath: "source/trajectory.json",
      freezeManifestPath: "source/manifest.json",
      lifecycle: {},
      config
    };
    await dependencies.runSource(input);
    await dependencies.runSource(input);
    expect(prepareTokenAccounting).toHaveBeenCalledTimes(2);
    expect(prepareTokenAccounting.mock.invocationCallOrder[0]).toBeLessThan(
      f.runSource.mock.invocationCallOrder[0]!
    );

    const quartiles = f.runSource.mock.calls.map(
      ([call]) => call.sanitizedTokenQuartile
    );
    expect(quartiles).toHaveLength(2);
    expect(quartiles[0]).toBe(quartiles[1]);
    expect([0, 1, 2, 3]).toContain(quartiles[0]);
    await dependencies.teardown();
  });

  it("rejects a pinned non-executable tokenizer before source execution", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "koed-source-tokenizer-"));
    const f = fixture();
    const binary = path.join(dir, "tokenize");
    const modelPath = path.join(dir, "model.gguf");
    const program = "#!/bin/sh\nexit 0\n";
    const model = "pinned-model";
    const sha = (text: string) =>
      createHash("sha256").update(text).digest("hex");
    await writeFile(binary, program, { mode: 0o700 });
    await writeFile(modelPath, model, { mode: 0o600 });
    await chmod(binary, 0o600);
    const counter = createRecordedExactEmbeddingTokenizer(
      {
        artifact_sha256: sha(model),
        tokenizer_binary_sha256: sha(program)
      },
      {
        KOED_EXPERIENCE_REPLAY_TOKENIZER_BINARY: binary,
        KOED_EXPERIENCE_REPLAY_TOKENIZER_MODEL_PATH: modelPath
      }
    );
    const dependencies = createExperienceReplayCoordinatorDependencies({
      ...f.options,
      prepareTokenAccounting: () => counter.verifyAssets()
    });
    try {
      await expect(
        dependencies.runSource({
          task,
          attemptId: `source:${task.taskDigest}`,
          executionGeneration: 1,
          runRoot: "/run",
          freezeTrajectoryPath: "source/trajectory.json",
          freezeManifestPath: "source/manifest.json",
          lifecycle: {},
          config
        })
      ).rejects.toThrow(/^EXACT_TOKENIZER_BINARY_NOT_EXECUTABLE$/);
      expect(f.runSource).not.toHaveBeenCalled();
      expect(counter.telemetry().processCount).toBe(0);
    } finally {
      await dependencies.teardown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("derives a stable semantic probe and delegates canonical preparation", async () => {
    const f = fixture();
    const dependencies = createExperienceReplayCoordinatorDependencies(
      f.options
    );
    const prepared = await dependencies.prepareTemplate({
      task,
      condition: "relevant",
      sourceTask: task,
      sanitizedSource: sanitized,
      runRoot: "/run",
      config
    });

    expect(f.prepareTemplate).toHaveBeenCalledWith({
      condition: "relevant",
      taskDigest: task.taskDigest,
      sourceTaskDigest: task.taskDigest,
      sourceAttemptId: `source:${task.taskDigest}`,
      sanitizedSource: sanitized,
      recallQuery: "Which deployment decision did we make?"
    });
    expect(prepared.preparationCostUsd).toBe(0);
    await dependencies.teardown();
  });

  it.each([false, true])(
    "reuses the recorded archive and restores an interrupted campaign (archive=%s)",
    async (archive) => {
      const f = fixture();
      const product = f.options.product!;
      const restore = vi.fn(
        async (
          template: LocalProductTemplateHandle,
          identity: string,
          file: string
        ) => {
          expect(await readFile(file, "utf8")).toBe(
            "immutable PostgreSQL archive fixture"
          );
          return product.adoptTemplate!(template, identity);
        }
      );
      if (archive) {
        product.exportCachedCampaignTemplate = async (
          _template,
          _identity,
          file
        ) => {
          await writeFile(file, "immutable PostgreSQL archive fixture", {
            mode: 0o600
          });
        };
        product.restoreCachedCampaignTemplate = restore;
      }
      const originalUsage = {
        nodeIds: ["summary-node"],
        model: "gpt-5.6-luna",
        promptVersion: "lcm-v1",
        inputTokens: 120,
        outputTokens: 20,
        nativePromptUsage: [
          {
            scope: "cumulative-total" as const,
            inputTokens: 120,
            cachedInputTokens: 40,
            cacheWriteInputTokens: null,
            outputTokens: 20,
            reasoningOutputTokens: 5
          }
        ],
        nativePromptAttemptCount: 1,
        nativePromptUsageComplete: true
      };
      f.prepareCampaignTemplate.mockResolvedValue({
        ...localTemplateHandle,
        attestation: {
          ...localTemplateHandle.attestation,
          campaignScheduledLcmJobs: originalUsage
        }
      });
      f.adoptTemplate.mockImplementation(async (template) => template);
      const root = await mkdtemp(
        path.join(os.tmpdir(), "koed-campaign-cache-")
      );
      const campaignConfig = {
        ...config,
        profile: "quick",
        semantic_config_hash: `sha256:${"f".repeat(64)}`,
        lcm_summary: {
          model: { id: "gpt-5.6-luna", reasoning_effort: "low" },
          prompt_version: "lcm-v1",
          output_schema_version: "lcm-summary-v1"
        },
        memory_answer: {
          model: { id: "gpt-5.6-luna", reasoning_effort: "low" },
          prompt_version: "memory-answer-v9"
        },
        admission: {
          max_input_tokens_per_call: 32_768
        },
        embedding: {
          model: "qwen3-0.6b",
          artifact_sha256: `sha256:${"e".repeat(64)}`,
          tokenizer: "qwen3",
          transform: "query-prefix-v1",
          dimensions: 1024
        }
      } as unknown as ResolvedExperienceReplayConfig;
      const dependencies = createExperienceReplayCoordinatorDependencies({
        ...f.options,
        mode: "recorded",
        providerApiKey: "test-provider-key",
        recordedEmbedding: {
          url: "http://127.0.0.1:18000",
          token: "embedding-token",
          model: "qwen3-0.6b",
          dimensions: 1024,
          modelArtifactHash: `sha256:${"e".repeat(64)}`
        },
        preparationCostUsd: () => 1.25,
        runScheduledLcmJobs: vi.fn(),
        productRuntimeDependencies: { startAppServer: vi.fn() as never },
        containerCodexBinary: "/fixture/codex",
        campaignTemplateCacheDirectory: path.join(root, "cache"),
        repositoryCommit: "a".repeat(40),
        campaignTemplateMaterializationSourceHash: `sha256:${"b".repeat(64)}`
      });
      const input = {
        tasks: [
          {
            task,
            corpusAttestationSha256: `sha256:${"c".repeat(64)}`,
            sourceAttemptId: `oracle:relevant_full:${task.taskDigest}`,
            sanitizedSource: sanitized
          }
        ],
        corpusCollectionManifestSha256: `sha256:${"d".repeat(64)}`,
        runRoot: "/run",
        config: campaignConfig
      };
      try {
        const built = await dependencies.prepareCampaignTemplate!(input);
        const reused = await dependencies.prepareCampaignTemplate!(input);
        const reusedAfterReplayPromptChange =
          await dependencies.prepareCampaignTemplate!({
            ...input,
            config: {
              ...campaignConfig,
              semantic_config_hash: `sha256:${"1".repeat(64)}`,
              coding_agent: {
                id: "another-coding-agent",
                reasoning_effort: "high"
              },
              memory_answer: {
                ...campaignConfig.memory_answer,
                model: { id: "another-answer-model", reasoning_effort: "high" },
                prompt_version: "memory-answer-v10"
              }
            }
          });
        const rebuiltAfterLcmPromptChange =
          await dependencies.prepareCampaignTemplate!({
            ...input,
            config: {
              ...campaignConfig,
              lcm_summary: {
                ...campaignConfig.lcm_summary,
                prompt_version: "lcm-v2"
              }
            }
          });

        expect(built.preparationCostUsd).toBe(1.25);
        expect(built.preparationCache).toEqual({
          disposition: "created",
          contentIdentity: f.campaignTemplateLockCalls[0],
          physicalPreparationId: immutableHash(built.attestation)
        });
        expect(reused.preparationCostUsd).toBe(0);
        expect(reused.preparationCache).toEqual({
          ...built.preparationCache,
          disposition: "reused"
        });
        expect(reused.attestation.campaignScheduledLcmJobs).toEqual(
          originalUsage
        );
        expect(reusedAfterReplayPromptChange.preparationCostUsd).toBe(0);
        expect(reusedAfterReplayPromptChange.preparationCache).toEqual(
          reused.preparationCache
        );
        expect(
          reusedAfterReplayPromptChange.attestation.campaignScheduledLcmJobs
        ).toEqual(originalUsage);
        expect(rebuiltAfterLcmPromptChange.preparationCostUsd).toBe(1.25);
        expect(rebuiltAfterLcmPromptChange.preparationCache?.disposition).toBe(
          "created"
        );
        expect(
          rebuiltAfterLcmPromptChange.preparationCache?.contentIdentity
        ).not.toBe(built.preparationCache?.contentIdentity);
        expect(f.prepareCampaignTemplate).toHaveBeenCalledTimes(2);
        expect(f.adoptTemplate).toHaveBeenCalledTimes(2);
        expect(f.adoptTemplate.mock.calls[0]?.[1]).toMatch(
          /^sha256:[a-f0-9]{64}$/u
        );
        expect(f.campaignTemplateLockCalls).toHaveLength(4);
        expect(new Set(f.campaignTemplateLockCalls)).toHaveLength(2);
        restore.mockClear();
        expect(
          await dependencies.restoreCampaignTemplate!({
            template: reused,
            config: campaignConfig,
            corpusCollectionManifestSha256: input.corpusCollectionManifestSha256
          })
        ).toEqual(reused);
        expect(restore).toHaveBeenCalledTimes(archive ? 1 : 0);
        expect(f.prepareCampaignTemplate).toHaveBeenCalledTimes(2);
        if (archive) {
          const restorePath = restore.mock.calls[0]![2];
          await writeFile(restorePath, "corrupt archive");
          await expect(
            dependencies.restoreCampaignTemplate!({
              template: reused,
              config: campaignConfig,
              corpusCollectionManifestSha256:
                input.corpusCollectionManifestSha256
            })
          ).rejects.toThrow(/archive/i);
          expect(restore).toHaveBeenCalledTimes(1);
          expect(f.prepareCampaignTemplate).toHaveBeenCalledTimes(2);
        }
      } finally {
        await dependencies.teardown({ preserveTemplates: true });
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it("re-attests persisted templates without reconstructing credentials", async () => {
    const f = fixture();
    const dependencies = createExperienceReplayCoordinatorDependencies(
      f.options
    );

    const adopted = await dependencies.adoptTemplate(templateHandle);

    expect(f.adoptTemplate).toHaveBeenCalledWith(templateHandle);
    expect(adopted).toEqual(templateHandle);
    await dependencies.teardown({ preserveTemplates: true });
    expect(f.productClose).toHaveBeenCalledWith({ preserveTemplates: true });
  });

  it("keeps cold replay free of every Koed product resource", async () => {
    const f = fixture();
    const dependencies = createExperienceReplayCoordinatorDependencies(
      f.options
    );
    const replay = await dependencies.createReplay({
      task,
      condition: "cold",
      repeat: 0,
      executionGeneration: 1,
      template: null,
      sourceTaskDigest: null,
      runRoot: "/run",
      config
    });
    await replay.run({ lifecycle: {} });

    expect(replay.cloneId).toBeNull();
    expect(replay.productPathAttestation).toBeNull();
    expect(f.cloneForReplay).not.toHaveBeenCalled();
    expect(f.startProductRuntime).not.toHaveBeenCalled();
    expect(f.runReplay.mock.calls[0]?.[0]).not.toHaveProperty("bridgeUrl");
    await dependencies.teardown();
  });

  it("starts the cloned full product path, forwards only the live bridge pair, and attests cleanup", async () => {
    const f = fixture();
    const before = process.env.KOED_BENCHMARK_MCP_TOKEN;
    const dependencies = createExperienceReplayCoordinatorDependencies(
      f.options
    );
    const replay = await dependencies.createReplay({
      task,
      condition: "relevant",
      repeat: 0,
      executionGeneration: 1,
      template: templateHandle,
      sourceTaskDigest: task.taskDigest,
      runRoot: "/run",
      config
    });

    await replay.activateCredential();
    await replay.run({ lifecycle: {} });
    await replay.revokeCredential();
    await replay.close();

    expect(f.startProductRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        databaseUrl: "postgres://eval:secret@127.0.0.1/koed_eval_clone_1",
        apiToken: "api-token",
        projectCwd: "/fixture/workspace/task-a/relevant",
        trialWorkspaceRoot: "/fixture/workspace",
        environment: {}
      })
    );
    expect(f.runReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        bridgeUrl: "http://127.0.0.1:4104/mcp",
        bridgeToken: "bridge-token"
      })
    );
    expect(f.activateBridgeCredential).toHaveBeenCalledOnce();
    expect(f.bridge.revoke).toHaveBeenCalledOnce();
    expect(dependencies.cleanupAttestations()).toEqual([
      expect.objectContaining({ cloneId: "koed_eval_clone_1", complete: true })
    ]);
    expect(process.env.KOED_BENCHMARK_MCP_TOKEN).toBe(before);
    await dependencies.teardown();
    expect(f.productClose).toHaveBeenCalledOnce();
  });

  it("recovers an interrupted run's stale owned Project workspace", async () => {
    const f = fixture();
    const runPart = `resume-${process.pid}-${Date.now()}`;
    const projectCwd = path.join(
      os.tmpdir(),
      "koed-eval",
      runPart,
      "task-a",
      "relevant"
    );
    const staleFile = path.join(projectCwd, "stale.txt");
    await mkdir(projectCwd, { recursive: true });
    await writeFile(staleFile, "stale", "utf8");
    const resumedTemplate = {
      ...templateHandle,
      attestation: {
        ...templateHandle.attestation,
        project: { ...templateHandle.attestation.project, cwd: projectCwd }
      }
    } as PreparedTemplate;
    const dependencies = createExperienceReplayCoordinatorDependencies({
      ...f.options,
      materializeProjectWorkspace: undefined
    });

    const replay = await dependencies.createReplay({
      task,
      condition: "relevant",
      repeat: 0,
      executionGeneration: 2,
      template: resumedTemplate,
      sourceTaskDigest: task.taskDigest,
      runRoot: "/run",
      config
    });

    await expect(readFile(staleFile, "utf8")).rejects.toMatchObject({
      code: "ENOENT"
    });
    await replay.close();
    await dependencies.teardown();
  });

  it("fails closed before allocation when recorded collectors and providers are absent", () => {
    const f = fixture();
    expect(() =>
      createExperienceReplayCoordinatorDependencies({
        ...f.options,
        mode: "recorded"
      })
    ).toThrow(
      "exactly one Codex authentication source, recorded Embedding Service credentials, preparation cost collector, Local AI Runtime preparation collector, Local AI Runtime provider"
    );
    expect(f.prepareTemplate).not.toHaveBeenCalled();
    expect(f.cloneForReplay).not.toHaveBeenCalled();
  });
});
