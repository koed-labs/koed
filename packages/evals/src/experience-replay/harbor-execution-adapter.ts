import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { HarborFreezeManifest } from "./atif/index.js";
import { createTrialCodexConfiguration } from "./codex-config.js";
import { replayMemoryTimeouts } from "./core/memory-timeouts.js";
import type { CoordinatorTask, SourceAttemptExecution } from "./coordinator.js";
import type {
  ReplayCondition,
  ResolvedExperienceReplayConfig
} from "./core/index.js";
import { conditionUsesKoed } from "./core/index.js";
import {
  HarborClient,
  HarborClientError,
  type HarborClientOptions,
  type HarborRunRequest,
  type HarborHarnessPins,
  type HarborRunResult,
  type JsonValue,
  type SubprocessExecutor
} from "./harbor-client.js";
import type { HarborLifecycleCallbacks } from "./harbor-lifecycle.js";
import type {
  AttemptTelemetryIdentity,
  ReplayTelemetryMergeInput,
  TelemetryEnvelope
} from "./telemetry.js";
import { assertCompleteReplayTelemetry } from "./telemetry.js";
import { parseTaskInstructionAdaptation } from "./task-instruction-adaptation.js";
import { parseCodexCaBundle, type CodexCaBundle } from "./codex-ca-bundle.js";
import { parseNativeUsage, type NativeUsage } from "./core/native-usage.js";
import {
  emitSubscriptionQuotaEvidence,
  type SubscriptionQuotaSignal
} from "../benchmark/subscription-quota.js";
import {
  isSubscriptionAdmissionBlocked,
  writeSubscriptionPause
} from "./subscription-pause.js";

const sha256 = (value: string | Buffer): string =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;

const SHA256 = /^sha256:[a-f0-9]{64}$/u;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

const assertFrozenGuidance = (
  manifest: HarborFreezeManifest,
  captured: CapturedHarborExecutionResult,
  harness: "codex" | "claude"
): void => {
  if (
    manifest?.schema_version !== "koed-harbor-freeze-v1" ||
    manifest.source_attempt?.trial_id !== captured.trial.trialId ||
    manifest.source_attempt?.task_name !== captured.trial.taskName ||
    manifest.adapter?.name !== `harbor-${harness}`
  )
    throw new Error("Frozen native trial identity differs from capture");
  const frozenCa =
    manifest.adapter.name === "harbor-codex"
      ? manifest.adapter.codex_ca_bundle
      : undefined;
  if (
    (frozenCa !== undefined) !==
    (captured.runtime.codexCaBundle !== undefined)
  )
    throw new Error("Frozen Codex CA provenance differs from runtime");
  if (frozenCa !== undefined) parseCodexCaBundle(frozenCa);
  const runtime = captured.runtime.taskInstructionAdaptation;
  if (
    ![
      "koed-memory-eval-task-instruction-v3",
      "koed-memory-eval-task-instruction-v4"
    ].includes(runtime.policy)
  )
    return;
  const frozen = parseTaskInstructionAdaptation(
    manifest.task_instruction_adaptation
  );
  if (
    frozen.policy !== runtime.policy ||
    frozen.original_sha256 !== runtime.originalSha256 ||
    frozen.adapted_sha256 !== runtime.adaptedSha256 ||
    frozen.agent_guidance_sha256 !== runtime.agentGuidanceSha256 ||
    frozen.task_agent_guidance_sha256 !== runtime.taskAgentGuidanceSha256 ||
    frozen.injected_agent_guidance_sha256 !==
      runtime.injectedAgentGuidanceSha256 ||
    frozen.guidance_policy !== runtime.guidancePolicy ||
    frozen.native_instruction_channel !== runtime.nativeInstructionChannel ||
    frozen.native_instruction_sha256 !== runtime.nativeInstructionSha256 ||
    frozen.native_instruction_delivery !== runtime.nativeInstructionDelivery
  )
    throw new Error(
      "Frozen installed task guidance differs from runtime attestation"
    );
};

type NonHarborTelemetry = Omit<
  ReplayTelemetryMergeInput,
  "identity" | "harbor"
> & { subscriptionQuotaSignals?: SubscriptionQuotaSignal[] };

export interface CapturedHarborExecutionResult {
  schemaVersion: "koed-harbor-execution-capture-v1";
  attemptKind: "source" | "replay";
  jobLockSha256: string;
  freezeManifestSha256?: string;
  runtime: {
    harborVersion: string | null;
    harborCommit: string | null;
    uvLockSha256: string | null;
    codexCaBundle?: CodexCaBundle;
    taskInstructionAdaptation: {
      policy: string;
      originalSha256: string;
      adaptedSha256: string;
      agentGuidanceSha256: string | null;
      taskAgentGuidanceSha256?: string | null;
      injectedAgentGuidanceSha256?: string | null;
      guidancePolicy?:
        | "koed-mcp-exposed-v1"
        | "koed-native-instructions-v1"
        | "task-only-v1";
      nativeInstructionChannel?:
        | "codex-developer-instructions"
        | "claude-append-system-prompt";
      nativeInstructionSha256?: string | null;
      nativeInstructionDelivery?: "observed";
    };
  };
  trial: {
    jobId: string;
    trialId: string;
    taskName: string;
    rewardField: "reward";
    reward: number | null;
    passed: boolean;
    failureCategory: string | null;
    usage: {
      inputTokens: number | null;
      cachedInputTokens: number | null;
      outputTokens: number | null;
      costUsd: number | null;
    };
    nativeUsage?: NativeUsage;
    phaseTimings: {
      setupMs: number;
      agentMs: number;
      verifierMs: number;
    };
    interactions: { turns: number; toolCalls: number };
  };
  codexConfigSha256?: string;
  claudeConfigSha256?: string;
}

export interface HarborReplayExecution {
  telemetry: ReplayTelemetryMergeInput;
  result: CapturedHarborExecutionResult;
  replayTrajectoryArtifact?: {
    path: string;
    sha256: string;
    freezeManifest: HarborFreezeManifest;
  };
}

export interface HarborExecutionAdapterOptions {
  /** Smoke requires an executor; recorded mode always launches the locked runner. */
  mode: "smoke" | "recorded";
  corpusManifest: string;
  taskHardware?: "cpu-only" | "all";
  providerApiKey?: string;
  /** Host subscription credential uploaded by Harbor into each ephemeral trial. */
  codexAuthJsonPath?: string;
  codexAuthAuthorityFile?: string;
  privateTempRoot?: string;
  dockerRunLabel?: string;
  /** Preflight-approved Linux Codex binary uploaded into each Harbor trial. */
  containerCodexBinary?: string;
  codingHarness?: "codex" | "claude";
  claudeOAuthToken?: string;
  containerClaudeBinary?: string;
  /** Preflight-approved immutable task image by canonical task name. */
  frozenTaskImages?: Readonly<Record<string, string>>;
  /** Requires one real relevant-arm recall only for the non-estimate proof. */
  productPathProof?: boolean;
  executor?: SubprocessExecutor;
  harborProject?: string;
  uvExecutable?: string;
  requestId?: () => string;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  lifecycleEventTimeoutMs?: number;
  collectReplayTelemetry?: (input: {
    identity: AttemptTelemetryIdentity;
    captured: CapturedHarborExecutionResult;
  }) => Promise<NonHarborTelemetry> | NonHarborTelemetry;
}

interface CommonExecutionInput {
  task: CoordinatorTask;
  runRoot: string;
  lifecycle: HarborLifecycleCallbacks;
  config: ResolvedExperienceReplayConfig;
  signal?: AbortSignal;
}

export interface HarborSourceExecutionInput extends CommonExecutionInput {
  attemptId: string;
  executionGeneration: number;
  freezeTrajectoryPath: string;
  freezeManifestPath: string;
  sanitizedTokenQuartile: 0 | 1 | 2 | 3;
  developerInstructions?: string;
}

export interface HarborReplayExecutionInput extends CommonExecutionInput {
  condition: ReplayCondition;
  repeat: number;
  executionGeneration: number;
  resultPath?: string;
  bridgeUrl?: string;
  bridgeToken?: string;
  developerInstructions?: string;
  requireMemoryAnswer?: boolean;
}

const exactRecord = (
  value: unknown,
  keys: readonly string[],
  label: string
): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object`);
  const result = value as Record<string, unknown>;
  const actual = Object.keys(result);
  if (
    actual.length !== keys.length ||
    actual.some((key) => !keys.includes(key))
  )
    throw new Error(`${label} has an invalid shape`);
  return result;
};

const safeString = (value: unknown, label: string): string => {
  if (typeof value !== "string" || !SAFE_ID.test(value))
    throw new Error(`${label} is invalid`);
  return value;
};

const extractCapturedResult = (
  output: HarborRunResult,
  task: CoordinatorTask,
  attemptKind: "source" | "replay",
  codexConfigSha256: string,
  harness: "codex" | "claude" = "codex"
): CapturedHarborExecutionResult => {
  if (!SHA256.test(output.job_lock_sha256))
    throw new Error("Harbor result has an invalid job lock digest");
  if (
    attemptKind === "source" &&
    (!("freeze_manifest_sha256" in output) ||
      typeof output.freeze_manifest_sha256 !== "string" ||
      !SHA256.test(output.freeze_manifest_sha256))
  )
    throw new Error(
      "Harbor source result has an invalid freeze manifest digest"
    );
  if (
    attemptKind === "replay" &&
    (!("replay_trajectory_sha256" in output) ||
      typeof output.replay_trajectory_sha256 !== "string" ||
      !SHA256.test(output.replay_trajectory_sha256))
  )
    throw new Error("Harbor replay result has an invalid trajectory digest");

  const result = exactRecord(
    output.result,
    [
      "job_id",
      "n_total_trials",
      "n_completed_trials",
      "n_errored_trials",
      "phase_timings",
      "interactions",
      "usage",
      ...(output.result.native_usage === undefined ? [] : ["native_usage"]),
      "trials"
    ],
    "Harbor result"
  );
  if (
    result.n_total_trials !== 1 ||
    result.n_completed_trials !== 1 ||
    ![0, 1].includes(result.n_errored_trials as number) ||
    !Array.isArray(result.trials) ||
    result.trials.length !== 1
  )
    throw new Error("Harbor execution was not one completed isolated trial");
  const trial = exactRecord(
    result.trials[0],
    ["trial_id", "task_name", "primary_reward", "errored", "failure_category"],
    "Harbor trial result"
  );
  if (
    trial.task_name !== task.name ||
    typeof trial.errored !== "boolean" ||
    result.n_errored_trials !== (trial.errored ? 1 : 0)
  )
    throw new Error("Harbor trial identity or error count is invalid");
  const primary = exactRecord(
    trial.primary_reward,
    ["field", "value", "passed"],
    "Harbor primary reward"
  );
  const reward = primary.value;
  const failureCategory = trial.failure_category;
  const validFailureCategory = [
    "agent_failed",
    "agent_timeout",
    "verifier_failed",
    "verifier_timeout",
    "other"
  ].includes(failureCategory as string);
  if (
    primary.field !== "reward" ||
    typeof primary.passed !== "boolean" ||
    (trial.errored &&
      (reward !== null || primary.passed || !validFailureCategory))
  )
    throw new Error(
      "Harbor primary reward violates the CoordinatorTask contract"
    );
  const usage = exactRecord(
    result.usage,
    ["input_tokens", "cached_input_tokens", "output_tokens", "cost_usd"],
    "Harbor usage"
  );
  const nativeUsage =
    result.native_usage === undefined
      ? undefined
      : parseNativeUsage(result.native_usage);
  if (
    nativeUsage &&
    (nativeUsage.provider !== (harness === "claude" ? "anthropic" : "openai") ||
      nativeUsage.phase !==
        (attemptKind === "source" ? "source" : "evaluation"))
  )
    throw new Error("Native usage provider or phase differs from request");
  if (
    !nativeUsage &&
    trial.errored &&
    Object.values(usage).some((value) => typeof value !== "number")
  ) {
    const contractCode = String(failureCategory).toUpperCase();
    throw new HarborClientError(
      "process-exit",
      `Harbor trial failed before complete telemetry: ${contractCode}`,
      { contractCode }
    );
  }
  const phaseTimings = exactRecord(
    result.phase_timings,
    ["setup_ms", "agent_ms", "verifier_ms"],
    "Harbor phase timings"
  );
  const interactions = exactRecord(
    result.interactions,
    ["turns", "tool_calls"],
    "Harbor ATIF interactions"
  );
  for (const [key, value] of Object.entries(usage)) {
    if (value === null && nativeUsage && trial.errored) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      throw new Error(`Harbor usage ${key} is invalid`);
  }
  for (const [key, value] of Object.entries(phaseTimings)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      throw new Error(`Harbor phase timing ${key} is invalid`);
  }
  for (const [key, value] of Object.entries(interactions)) {
    if (!Number.isSafeInteger(value) || (value as number) < 0)
      throw new Error(`Harbor ATIF interaction ${key} is invalid`);
  }
  if (
    !trial.errored &&
    (typeof reward !== "number" ||
      !Number.isFinite(reward) ||
      reward < task.reward.minimum ||
      reward > task.reward.maximum ||
      primary.passed !== (reward === task.reward.successValue) ||
      failureCategory !== null)
  )
    throw new Error(
      "Harbor primary reward violates the CoordinatorTask contract"
    );

  const runtime = exactRecord(
    output.runtime,
    [
      "harbor_version",
      "harbor_commit",
      "uv_lock_sha256",
      "task_instruction_adaptation",
      ...(typeof output.runtime === "object" &&
      output.runtime !== null &&
      Object.hasOwn(output.runtime, "codex_ca_bundle")
        ? ["codex_ca_bundle"]
        : [])
    ],
    "Harbor runtime attestation"
  );
  const nullableRuntimeString = (key: string): string | null => {
    const value = runtime[key];
    if (value === undefined || value === null) return null;
    if (
      typeof value !== "string" ||
      value.length > 256 ||
      /[\0\r\n]/u.test(value)
    )
      throw new Error(`Harbor runtime ${key} is invalid`);
    return value;
  };
  const uvLockSha256 = nullableRuntimeString("uv_lock_sha256");
  if (harness !== "codex" && runtime.codex_ca_bundle !== undefined)
    throw new Error("Codex CA provenance is invalid for another harness");
  if (uvLockSha256 !== null && !SHA256.test(uvLockSha256))
    throw new Error("Harbor runtime uv lock digest is invalid");
  const taskInstructionAdaptation = parseTaskInstructionAdaptation(
    runtime.task_instruction_adaptation
  );

  return {
    schemaVersion: "koed-harbor-execution-capture-v1",
    attemptKind,
    jobLockSha256: output.job_lock_sha256,
    ...("freeze_manifest_sha256" in output
      ? { freezeManifestSha256: output.freeze_manifest_sha256 }
      : {}),
    runtime: {
      harborVersion: nullableRuntimeString("harbor_version"),
      harborCommit: nullableRuntimeString("harbor_commit"),
      uvLockSha256,
      ...(runtime.codex_ca_bundle !== undefined
        ? { codexCaBundle: parseCodexCaBundle(runtime.codex_ca_bundle) }
        : {}),
      taskInstructionAdaptation: {
        policy: taskInstructionAdaptation.policy,
        originalSha256: taskInstructionAdaptation.original_sha256,
        adaptedSha256: taskInstructionAdaptation.adapted_sha256,
        agentGuidanceSha256: taskInstructionAdaptation.agent_guidance_sha256,
        ...(taskInstructionAdaptation.policy !==
        "koed-memory-eval-task-instruction-v2"
          ? {
              taskAgentGuidanceSha256:
                taskInstructionAdaptation.task_agent_guidance_sha256,
              injectedAgentGuidanceSha256:
                taskInstructionAdaptation.injected_agent_guidance_sha256,
              guidancePolicy: taskInstructionAdaptation.guidance_policy
            }
          : {}),
        ...(taskInstructionAdaptation.policy ===
        "koed-memory-eval-task-instruction-v4"
          ? {
              nativeInstructionChannel:
                taskInstructionAdaptation.native_instruction_channel,
              nativeInstructionSha256:
                taskInstructionAdaptation.native_instruction_sha256,
              nativeInstructionDelivery:
                taskInstructionAdaptation.native_instruction_delivery
            }
          : {})
      }
    },
    trial: {
      jobId: safeString(result.job_id, "Harbor job id"),
      trialId: safeString(trial.trial_id, "Harbor trial id"),
      taskName: task.name,
      rewardField: "reward",
      reward: reward as number | null,
      passed: primary.passed,
      failureCategory: failureCategory as string | null,
      usage: {
        inputTokens: usage.input_tokens as number | null,
        cachedInputTokens: usage.cached_input_tokens as number | null,
        outputTokens: usage.output_tokens as number | null,
        costUsd: usage.cost_usd as number | null
      },
      ...(nativeUsage ? { nativeUsage } : {}),
      phaseTimings: {
        setupMs: phaseTimings.setup_ms as number,
        agentMs: phaseTimings.agent_ms as number,
        verifierMs: phaseTimings.verifier_ms as number
      },
      interactions: {
        turns: interactions.turns as number,
        toolCalls: interactions.tool_calls as number
      }
    },
    ...(harness === "claude"
      ? { claudeConfigSha256: codexConfigSha256 }
      : { codexConfigSha256 })
  };
};

const safeJobPart = (value: string): string =>
  value.replace(/^terminal-bench\//u, "").replace(/[^A-Za-z0-9._-]/gu, "-");

export const recordedCodexAllowedHosts = (
  authentication: "api_key" | "subscription"
): readonly string[] =>
  authentication === "api_key"
    ? ["api.openai.com"]
    : ["chatgpt.com", "auth.openai.com"];

export const createTrialClaudeConfiguration = (
  input: Parameters<typeof createTrialCodexConfiguration>[0] & {
    version: string;
  }
): ReturnType<typeof createTrialCodexConfiguration> => {
  if (input.reasoningEffort === "xhigh")
    throw new Error("Claude does not support xhigh effort");
  const validated = createTrialCodexConfiguration(input);
  const inline = {
    version: input.version,
    effort: input.reasoningEffort,
    config: {
      disableAutoMemory: true,
      enableAllProjectMcpServers: false,
      enabledMcpjsonServers: [],
      permissions: { defaultMode: "bypassPermissions" },
      env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }
    },
    ...(validated.inline.developer_instructions
      ? { append_system_prompt: validated.inline.developer_instructions }
      : {}),
    ...(input.bridgeUrl ? { koed_mcp_url: input.bridgeUrl } : {})
  };
  return {
    serialized: JSON.stringify(inline),
    inline,
    agentEnvironment: validated.agentEnvironment
  };
};

export const createHarborJobConfig = (
  input: CommonExecutionInput,
  jobName: string,
  condition: ReplayCondition,
  codex: ReturnType<typeof createTrialCodexConfiguration>,
  authentication: "api_key" | "subscription",
  mode: "smoke" | "recorded"
): Record<string, JsonValue> => {
  if (input.config.coding_agent.harness === "claude") {
    const bridge = codex.inline.koed_mcp_url as string | undefined;
    return {
      job_name: jobName,
      quiet: true,
      retry: { max_retries: 0 },
      environment: { delete: true },
      verifier: { disable: false },
      agents: [
        {
          name: "claude-code",
          model_name: input.config.coding_agent.id.startsWith("anthropic/")
            ? input.config.coding_agent.id
            : `anthropic/${input.config.coding_agent.id}`,
          n_concurrent: 1,
          extra_allowed_hosts: [
            "api.anthropic.com",
            "claude.ai",
            "platform.claude.com",
            "console.anthropic.com",
            ...(bridge ? [new URL(bridge).hostname] : [])
          ],
          env: {
            CLAUDE_CODE_OAUTH_TOKEN: "${CLAUDE_CODE_OAUTH_TOKEN}",
            CLAUDE_FORCE_OAUTH: "1",
            ...(bridge
              ? {
                  MCP_TOOL_TIMEOUT: String(
                    replayMemoryTimeouts(input.config.timeouts).transportMs
                  )
                }
              : {}),
            ...(codex.agentEnvironment
              ? { KOED_BENCHMARK_MCP_TOKEN: "${KOED_BENCHMARK_MCP_TOKEN}" }
              : {})
          },
          kwargs: codex.inline as JsonValue
        }
      ]
    };
  }
  return {
    job_name: jobName,
    quiet: true,
    retry: { max_retries: 0 },
    environment: { delete: true },
    verifier: {
      disable: false,
      ...(mode === "smoke"
        ? { override_timeout_sec: input.config.timeouts.verifier_seconds }
        : {})
    },
    agents: [
      {
        name: "codex",
        model_name: input.config.coding_agent.id,
        n_concurrent: 1,
        ...(mode === "smoke"
          ? { override_timeout_sec: input.config.timeouts.agent_seconds }
          : {}),
        extra_allowed_hosts: [
          ...(!conditionUsesKoed(condition)
            ? []
            : [
                new URL(
                  (codex.inline.mcp_servers as { koed: { url: string } }).koed
                    .url
                ).hostname
              ]),
          ...(input.config.profile === "smoke"
            ? []
            : recordedCodexAllowedHosts(authentication))
        ],
        env: {
          ...(input.config.profile === "smoke" || authentication !== "api_key"
            ? {}
            : { OPENAI_API_KEY: "${OPENAI_API_KEY}" }),
          ...(codex.agentEnvironment
            ? { KOED_BENCHMARK_MCP_TOKEN: "${KOED_BENCHMARK_MCP_TOKEN}" }
            : {})
        },
        kwargs: {
          config: codex.inline as JsonValue,
          version: input.config.codex_cli.version
        }
      }
    ]
  };
};

const available = (
  identity: AttemptTelemetryIdentity,
  metrics: Record<string, unknown>
): TelemetryEnvelope => ({ identity, status: "available", metrics });

const inactiveWorkerTelemetry = {
  calls: 0,
  failures: 0,
  durationMs: 0,
  tokens: { uncachedInput: 0, cachedInput: 0, output: 0, reasoning: 0 },
  costs: { providerBilledUsd: 0, apiEquivalentUsd: 0, subscriptionUsd: 0 }
};

/** Complete, zero-cost observer output for deterministic smoke executions. */
export const createDeterministicSmokeTelemetry = (
  identity: AttemptTelemetryIdentity
): NonHarborTelemetry => {
  const recallRan = conditionUsesKoed(identity.condition);
  const evidenceCount =
    identity.condition === "placebo" ||
    identity.condition === "relevant" ||
    identity.condition === "irrelevant" ||
    identity.condition.startsWith("relevant_")
      ? 1
      : 0;
  return {
    codex: available(identity, {
      tokens: { uncachedInput: 0, cachedInput: 0, output: 0, reasoning: 0 },
      costs: {
        providerBilledUsd: 0,
        apiEquivalentUsd: 0,
        subscriptionUsd: 0
      },
      turns: 1,
      toolCalls: recallRan ? 1 : 0,
      toolFailures: 0,
      mcpCalls: recallRan ? 1 : 0,
      mcpFailures: 0,
      memoryAnswerCalls: recallRan ? 1 : 0,
      memoryAnswerFailures: 0
    }),
    koedRecall: available(identity, {
      searches: recallRan ? 1 : 0,
      expansions: 0,
      stages: recallRan ? 1 : 0,
      evidenceCount,
      projectionMs: null,
      lcmMs: null,
      queueMs: null,
      memoryAnswerRequests: recallRan
        ? [{ responseDetail: "answer_only", searchDomain: "project" }]
        : []
    }),
    modelWorkflows: available(identity, {
      // Smoke exercises the contract with a deterministic executor, not an LLM.
      memoryAnswer: inactiveWorkerTelemetry,
      lcmSummary: inactiveWorkerTelemetry,
      sessionTitle: inactiveWorkerTelemetry
    }),
    embeddings: available(identity, {
      calls: 0,
      tokens: 0,
      durationMs: 0
    }),
    processRss: available(identity, {
      apiBytes: null,
      runtimeBytes: null,
      workerBytes: null
    })
  };
};

export class HarborExecutionAdapter {
  constructor(private readonly options: HarborExecutionAdapterOptions) {
    if (!path.isAbsolute(options.corpusManifest))
      throw new Error("Harbor corpus manifest path must be absolute");
    if (options.mode === "smoke" && !options.executor)
      throw new Error(
        "Deterministic smoke requires an injected subprocess executor"
      );
    if (options.mode === "recorded" && options.executor)
      throw new Error(
        "Recorded mode cannot replace the real Harbor subprocess executor"
      );
    if (options.mode === "recorded" && !options.frozenTaskImages)
      throw new Error("Recorded mode requires preflight-approved task images");
    if (
      options.mode === "recorded" &&
      options.codingHarness !== "claude" &&
      Boolean(options.providerApiKey) === Boolean(options.codexAuthJsonPath)
    )
      throw new Error(
        "Recorded mode requires exactly one Codex authentication source"
      );
    if (
      options.mode === "recorded" &&
      options.codingHarness !== "claude" &&
      !path.isAbsolute(options.containerCodexBinary ?? "")
    ) {
      throw new Error(
        "Recorded mode requires an absolute pinned container Codex binary"
      );
    }
    if (
      options.mode === "recorded" &&
      options.codingHarness === "claude" &&
      (!options.claudeOAuthToken ||
        !path.isAbsolute(options.containerClaudeBinary ?? ""))
    )
      throw new Error(
        "Recorded Claude requires explicit OAuth credentials and a pinned container binary"
      );
  }

  private taskImage(task: CoordinatorTask): string {
    if (this.options.mode === "smoke")
      return `koed.invalid/${safeJobPart(task.name)}@sha256:${"0".repeat(64)}`;
    const image = this.options.frozenTaskImages?.[task.name];
    if (!image)
      throw new Error(`No preflight-approved task image for ${task.name}`);
    return image;
  }

  private client(
    input: CommonExecutionInput,
    task: CoordinatorTask,
    environment: NodeJS.ProcessEnv
  ): HarborClient {
    const timeoutMs =
      (input.config.timeouts.setup_seconds +
        (this.options.mode === "smoke"
          ? input.config.timeouts.agent_seconds +
            input.config.timeouts.verifier_seconds
          : task.agentTimeoutSeconds + task.verifierTimeoutSeconds) +
        input.config.timeouts.teardown_seconds) *
      1_000;
    const clientOptions: HarborClientOptions = {
      environment,
      timeoutMs,
      terminationGraceMs:
        Math.min(input.config.timeouts.teardown_seconds * 1_000, 300_000) +
        1_000,
      lifecycle: input.lifecycle,
      ...(this.options.executor ? { executor: this.options.executor } : {}),
      ...(this.options.harborProject
        ? { harborProject: this.options.harborProject }
        : {}),
      ...(this.options.uvExecutable
        ? { uvExecutable: this.options.uvExecutable }
        : {}),
      ...(this.options.requestId ? { requestId: this.options.requestId } : {}),
      ...(this.options.maxStdoutBytes
        ? { maxStdoutBytes: this.options.maxStdoutBytes }
        : {}),
      ...(this.options.maxStderrBytes
        ? { maxStderrBytes: this.options.maxStderrBytes }
        : {}),
      ...(this.options.lifecycleEventTimeoutMs
        ? { lifecycleEventTimeoutMs: this.options.lifecycleEventTimeoutMs }
        : {})
    };
    return new HarborClient(clientOptions);
  }

  private codex(
    input: CommonExecutionInput,
    condition: ReplayCondition,
    bridgeUrl?: string,
    bridgeToken?: string,
    developerInstructions?: string,
    requireMemoryAnswer = false
  ) {
    if (
      this.options.mode === "recorded" &&
      (input.config.coding_agent.harness ?? "codex") !==
        (this.options.codingHarness ?? "codex")
    )
      throw new Error("Coding harness differs from the runtime adapter");
    const arguments_ = {
      condition,
      model: input.config.coding_agent.id,
      reasoningEffort: input.config.coding_agent.reasoning_effort,
      requireMemoryAnswer:
        requireMemoryAnswer ||
        (this.options.productPathProof === true &&
          (condition === "relevant" || condition.startsWith("relevant_"))),
      ...(bridgeUrl ? { bridgeUrl } : {}),
      ...(bridgeUrl
        ? {
            mcpToolTimeoutSeconds:
              replayMemoryTimeouts(input.config.timeouts).transportMs / 1_000
          }
        : {}),
      ...(bridgeToken ? { bridgeToken } : {}),
      ...(developerInstructions ? { developerInstructions } : {})
    };
    if (input.config.coding_agent.harness !== "claude")
      return createTrialCodexConfiguration(arguments_);
    if (!input.config.claude_cli)
      throw new Error("Claude CLI pins are required");
    return createTrialClaudeConfiguration({
      ...arguments_,
      version: input.config.claude_cli.version
    });
  }

  private harnessPins(input: CommonExecutionInput): HarborHarnessPins {
    if (input.config.coding_agent.harness === "claude") {
      if (!input.config.claude_cli)
        throw new Error("Claude CLI pins are required");
      return {
        harness: "claude",
        claude_version: input.config.claude_cli.version,
        claude_binary_sha256: `sha256:${input.config.claude_cli.container_sha256}`
      };
    }
    return {
      codex_version: input.config.codex_cli.version,
      codex_binary_sha256: `sha256:${input.config.codex_cli.container_sha256}`,
      codex_code_mode_host_sha256: `sha256:${input.config.codex_cli.container_code_mode_host_sha256}`
    };
  }

  private codingEnvironment(): NodeJS.ProcessEnv {
    if (this.options.codingHarness === "claude")
      return {
        ...(this.options.dockerRunLabel
          ? { KOED_BENCHMARK_DOCKER_RUN_LABEL: this.options.dockerRunLabel }
          : {}),
        ...(this.options.privateTempRoot
          ? { KOED_BENCHMARK_PRIVATE_TEMP: this.options.privateTempRoot }
          : {}),
        CLAUDE_CODE_OAUTH_TOKEN: this.options.claudeOAuthToken,
        KOED_HARBOR_CLAUDE_BINARY: this.options.containerClaudeBinary
      };
    return {
      ...(this.options.dockerRunLabel
        ? { KOED_BENCHMARK_DOCKER_RUN_LABEL: this.options.dockerRunLabel }
        : {}),
      ...(this.options.privateTempRoot
        ? { KOED_BENCHMARK_PRIVATE_TEMP: this.options.privateTempRoot }
        : {}),
      ...(this.options.providerApiKey
        ? { OPENAI_API_KEY: this.options.providerApiKey }
        : {}),
      ...(this.options.codexAuthJsonPath
        ? { CODEX_AUTH_JSON_PATH: this.options.codexAuthJsonPath }
        : {}),
      ...(this.options.codexAuthAuthorityFile
        ? {
            KOED_BENCHMARK_CODEX_AUTHORITY_FILE:
              this.options.codexAuthAuthorityFile
          }
        : {}),
      ...(this.options.containerCodexBinary
        ? { KOED_HARBOR_CODEX_BINARY: this.options.containerCodexBinary }
        : {})
    };
  }

  async runSource(
    input: HarborSourceExecutionInput
  ): Promise<SourceAttemptExecution> {
    if (input.config.coding_agent.harness === "claude")
      throw new Error(
        "Claude evaluation requires a verified frozen Codex source collection; Claude source generation is not supported"
      );
    const codex = this.codex(
      input,
      "cold",
      undefined,
      undefined,
      input.developerInstructions
    );
    const sourceJobName = `source-${safeJobPart(input.task.name)}-${input.executionGeneration}${input.attemptId.startsWith("qualify:") ? `-${createHash("sha256").update(input.attemptId).digest("hex").slice(0, 12)}` : ""}`;
    const request: HarborRunRequest = {
      schema_version: "koed-harbor-run-v1",
      attempt_kind: "source",
      task_name: input.task.name,
      task_image: this.taskImage(input.task),
      task_hardware: this.options.taskHardware ?? "cpu-only",
      ...this.harnessPins(input),
      job_config: createHarborJobConfig(
        input,
        sourceJobName,
        "cold",
        codex,
        this.options.codexAuthJsonPath ? "subscription" : "api_key",
        this.options.mode
      ),
      corpus_manifest: this.options.corpusManifest,
      run_root: input.runRoot,
      result_path: `harbor-results/${sourceJobName}.json`,
      freeze_manifest_path: input.freezeManifestPath,
      freeze_trajectory_to: input.freezeTrajectoryPath,
      ...(input.developerInstructions
        ? {
            developer_instructions_sha256: createHash("sha256")
              .update(input.developerInstructions)
              .digest("hex")
          }
        : {})
    };
    const output = await this.client(input, input.task, {
      ...this.codingEnvironment()
    }).run(request, input.signal);
    const captured = extractCapturedResult(
      output,
      input.task,
      "source",
      sha256(codex.serialized),
      input.config.coding_agent.harness ?? "codex"
    );
    const [frozenTrajectory, manifestText] = await Promise.all([
      readFile(path.join(input.runRoot, input.freezeTrajectoryPath), "utf8"),
      readFile(path.join(input.runRoot, input.freezeManifestPath), "utf8")
    ]);
    if (sha256(manifestText) !== captured.freezeManifestSha256)
      throw new Error(
        "Frozen source manifest differs from the Harbor result digest"
      );
    const freezeManifest = JSON.parse(manifestText) as HarborFreezeManifest;
    assertFrozenGuidance(
      freezeManifest,
      captured,
      input.config.coding_agent.harness ?? "codex"
    );
    if (
      freezeManifest?.schema_version !== "koed-harbor-freeze-v1" ||
      freezeManifest.source_attempt?.task_name !== input.task.name ||
      freezeManifest.frozen_artifact?.sha256 !== sha256(frozenTrajectory)
    )
      throw new Error(
        "Frozen source artifacts do not match their Harbor manifest"
      );
    return {
      frozenTrajectory,
      freezeManifest,
      reward: captured.trial.reward,
      passed: captured.trial.passed,
      failureCategory: captured.trial.failureCategory,
      // Numeric source ledger is an admission estimate, not observed billing.
      costUsd:
        captured.trial.usage.costUsd ??
        input.config.maximum_top_level_attempt_cost_usd,
      sanitizedTokenQuartile: input.sanitizedTokenQuartile,
      result: captured as unknown as Record<string, unknown>
    };
  }

  async runReplay(
    input: HarborReplayExecutionInput
  ): Promise<HarborReplayExecution> {
    const codex = this.codex(
      input,
      input.condition,
      input.bridgeUrl,
      input.bridgeToken,
      input.developerInstructions,
      input.requireMemoryAnswer
    );
    const identity: AttemptTelemetryIdentity = {
      taskDigest: input.task.taskDigest,
      condition: input.condition,
      repeat: input.repeat
    };
    const replayTrajectoryPath = `harbor-replay-trajectories/${safeJobPart(input.task.name)}-${input.condition}-${input.repeat}-${input.executionGeneration}.atif.json`;
    const replayManifestPath = `harbor-replay-trajectories/${safeJobPart(input.task.name)}-${input.condition}-${input.repeat}-${input.executionGeneration}.freeze-manifest.json`;
    const request: HarborRunRequest = {
      schema_version: "koed-harbor-run-v1",
      attempt_kind: "replay",
      task_name: input.task.name,
      task_image: this.taskImage(input.task),
      task_hardware: this.options.taskHardware ?? "cpu-only",
      ...this.harnessPins(input),
      job_config: createHarborJobConfig(
        input,
        `replay-${safeJobPart(input.task.name)}-${input.condition}-${input.repeat}-${input.executionGeneration}`,
        input.condition,
        codex,
        this.options.codexAuthJsonPath ? "subscription" : "api_key",
        this.options.mode
      ),
      corpus_manifest: this.options.corpusManifest,
      run_root: input.runRoot,
      replay_trajectory_path: replayTrajectoryPath,
      freeze_manifest_path: replayManifestPath,
      result_path:
        input.resultPath ??
        `harbor-results/replay-${safeJobPart(input.task.name)}-${input.condition}-${input.repeat}-${input.executionGeneration}.json`,
      ...(input.config.coding_agent.harness === "claude" &&
      typeof codex.inline.append_system_prompt === "string"
        ? {
            developer_instructions_sha256: createHash("sha256")
              .update(codex.inline.append_system_prompt)
              .digest("hex")
          }
        : input.developerInstructions
          ? {
              developer_instructions_sha256: createHash("sha256")
                .update(input.developerInstructions)
                .digest("hex")
            }
          : {})
    };
    const output = await this.client(input, input.task, {
      ...this.codingEnvironment(),
      ...(codex.agentEnvironment ?? {})
    }).run(request, input.signal);
    const captured = extractCapturedResult(
      output,
      input.task,
      "replay",
      sha256(codex.serialized),
      input.config.coding_agent.harness ?? "codex"
    );
    if (!("replay_trajectory_sha256" in output))
      throw new Error("Harbor replay result has no trajectory digest");
    const replayTrajectorySha256 = output.replay_trajectory_sha256;
    let replayTrajectory: Buffer;
    try {
      replayTrajectory = await readFile(
        path.join(input.runRoot, replayTrajectoryPath)
      );
    } catch (error) {
      throw new HarborClientError(
        "invalid-output",
        "Harbor replay trajectory artifact is missing",
        { cause: error }
      );
    }
    if (sha256(replayTrajectory) !== replayTrajectorySha256)
      throw new HarborClientError(
        "invalid-output",
        "Harbor replay trajectory artifact differs from its attested digest"
      );
    let replayFreezeManifest: HarborFreezeManifest;
    try {
      const rawManifest = await readFile(
        path.join(input.runRoot, replayManifestPath)
      );
      if (sha256(rawManifest) !== output.freeze_manifest_sha256)
        throw new Error("digest mismatch");
      replayFreezeManifest = JSON.parse(
        rawManifest.toString("utf8")
      ) as HarborFreezeManifest;
      assertFrozenGuidance(
        replayFreezeManifest,
        captured,
        input.config.coding_agent.harness ?? "codex"
      );
    } catch (error) {
      throw new HarborClientError(
        "invalid-output",
        "Harbor replay freeze manifest is missing or invalid",
        { cause: error }
      );
    }
    let observers;
    try {
      observers =
        this.options.mode === "smoke"
          ? createDeterministicSmokeTelemetry(identity)
          : await this.options.collectReplayTelemetry?.({ identity, captured });
    } catch (error) {
      throw new HarborClientError(
        "invalid-output",
        "Recorded replay telemetry collection failed",
        { cause: error, contractCode: "REPLAY_TELEMETRY_COLLECTION_FAILED" }
      );
    }
    if (!observers)
      throw new HarborClientError(
        "invalid-output",
        "Recorded replay requires complete non-Harbor telemetry collectors"
      );
    const { subscriptionQuotaSignals = [], ...nonHarborTelemetry } = observers;
    emitSubscriptionQuotaEvidence(subscriptionQuotaSignals);
    const blockedHelperQuota = subscriptionQuotaSignals.find((signal) =>
      isSubscriptionAdmissionBlocked(signal)
    );
    if (blockedHelperQuota)
      await writeSubscriptionPause(input.runRoot, blockedHelperQuota);
    const telemetry: ReplayTelemetryMergeInput = {
      identity,
      harbor: available(identity, {
        reward: captured.trial.reward,
        passed: captured.trial.passed,
        setupMs: captured.trial.phaseTimings.setupMs,
        agentMs: captured.trial.phaseTimings.agentMs,
        verifierMs: captured.trial.phaseTimings.verifierMs,
        failureCategory: captured.trial.failureCategory,
        failureKind: captured.trial.failureCategory
          ? captured.trial.failureCategory.startsWith("agent")
            ? "agent"
            : "infrastructure"
          : null,
        failurePhase: captured.trial.failureCategory
          ? captured.trial.failureCategory.startsWith("agent")
            ? "agent"
            : "verifier"
          : null
      }),
      ...nonHarborTelemetry
    };
    assertCompleteReplayTelemetry(telemetry);
    return {
      result: captured,
      telemetry,
      replayTrajectoryArtifact: {
        path: replayTrajectoryPath,
        sha256: replayTrajectorySha256,
        freezeManifest: replayFreezeManifest
      }
    };
  }
}
