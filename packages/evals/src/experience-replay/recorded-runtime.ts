import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, copyFile, mkdtemp, open, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { replayMemoryTimeouts } from "./core/memory-timeouts.js";
import { resolveDockerBridgeHost } from "./bridge.js";
import { execFileSync, spawnSync } from "node:child_process";
import type {
  ExperienceReplayRunPlan,
  ResolvedExperienceReplayConfig
} from "./core/index.js";
import type { ExperienceReplayCodexAuthMode } from "./core/index.js";
import { resolveRecordedCodexAuthentication } from "./codex-auth.js";
import { resolveRecordedClaudeAuthentication } from "./claude-auth.js";
import { createExperienceReplayCoordinatorDependencies } from "./coordinator-dependencies.js";
import { PREPARED_ARTIFACT_REUSE_RECEIPT_ENV } from "./prepared-artifact-reuse.js";
import type {
  LocalProductAdapterOptions,
  LocalProductTemplateHandle
} from "./local-product-adapter.js";
import type { ProductRuntimeDependencies } from "./product-runtime.js";
import {
  EXPERIENCE_REPLAY_REPOSITORY_ROOT,
  ProductPathPrerequisiteError
} from "./preflight.js";
import {
  createRecordedLcmJobRunner,
  type RecordedLcmNativePromptAttempt
} from "./recorded-runtime-lcm.js";
import { writeTextArtifactAtomic } from "./artifacts.js";
import { createRecordedReplayTelemetryCollector } from "./recorded-runtime-telemetry.js";
import { runTrajectoryJudge } from "./trajectory-judge.js";
import { createRecordedExactEmbeddingTokenizer } from "./exact-embedding-tokenizer.js";
import type { ExactEmbeddingTokenizerOptions } from "./exact-embedding-tokenizer.js";
import { startLocalAiRuntime } from "@koed-labs/mcp-server/runtime-contracts";
import { resolveLcmSummaryWorkerConfig } from "@koed-labs/mcp-server";
import {
  withProcessExecutionBackend,
  type ProcessExecutionBackend
} from "@koed-labs/mcp-server/process-execution";

export interface ExperienceReplayProcessExecution {
  codingAuthAuthorityFile?: string;
  harborPrivateTemp?: string;
  dockerRunLabel?: string;
  helperProcessBackend?: ProcessExecutionBackend;
  tokenizerContainerExecution?: ExactEmbeddingTokenizerOptions["containerExecution"];
  productRuntimeDependencies?: Partial<ProductRuntimeDependencies>;
  databaseArchive?: LocalProductAdapterOptions["databaseArchive"];
}

const persistPreparationLcmUsage = async (
  outputDirectory: string,
  id: string,
  record: unknown
): Promise<void> => {
  const directory = "preparation-lcm-usage";
  await writeTextArtifactAtomic(
    outputDirectory,
    `${directory}/${id}.json`,
    `${JSON.stringify(record, null, 2)}\n`
  );
  for (const target of [
    path.join(outputDirectory, directory),
    outputDirectory
  ]) {
    const handle = await open(target, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
};

export const persistRecordedPreparationLcmAttempt = async (
  outputDirectory: string,
  attempt: RecordedLcmNativePromptAttempt
): Promise<void> => {
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(
      attempt.attemptId
    )
  )
    throw new Error("Invalid LCM native attempt identifier");
  const measured = attempt.measuredUsage;
  await persistPreparationLcmUsage(outputDirectory, attempt.attemptId, {
    schemaVersion: 1,
    kind: "native-lcm-prompt-attempt",
    attemptId: attempt.attemptId,
    nodeId: attempt.nodeId,
    status: attempt.status,
    model: attempt.model,
    promptVersion: attempt.promptVersion,
    measuredUsage: measured
      ? {
          scope: measured.scope,
          inputTokens: measured.inputTokens,
          outputTokens: measured.outputTokens,
          cachedInputTokens: measured.cachedInputTokens,
          cacheWriteInputTokens: measured.cacheWriteInputTokens,
          reasoningOutputTokens: measured.reasoningOutputTokens
        }
      : null
  });
};

/** Preserve completed dispatch usage before later readiness work can fail. */
export const withRecordedPreparationLcmUsage =
  (
    outputDirectory: string,
    run: NonNullable<LocalProductAdapterOptions["runScheduledLcmJobs"]>
  ): NonNullable<LocalProductAdapterOptions["runScheduledLcmJobs"]> =>
  async (input) => {
    const result = await run(input);
    const attestation = {
      nodeIds: result.nodeIds,
      model: result.model,
      promptVersion: result.promptVersion,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      nativePromptUsage: result.nativePromptUsage?.map((usage) => ({
        scope: usage.scope,
        inputTokens: usage.inputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        cacheWriteInputTokens: usage.cacheWriteInputTokens,
        outputTokens: usage.outputTokens,
        reasoningOutputTokens: usage.reasoningOutputTokens
      })),
      nativePromptAttemptCount: result.nativePromptAttemptCount,
      nativePromptUsageComplete: result.nativePromptUsageComplete
    };
    await persistPreparationLcmUsage(outputDirectory, randomUUID(), {
      schemaVersion: 1,
      kind: "completed-lcm-dispatch",
      attestation
    });
    return result;
  };

const required = (
  environment: Readonly<NodeJS.ProcessEnv>,
  name: string
): string => {
  const value = environment[name]?.trim();
  if (!value || /[\0\r\n]/u.test(value)) {
    throw new ProductPathPrerequisiteError([`${name} is required`]);
  }
  return value;
};

const priceForPreparation = (
  template: LocalProductTemplateHandle,
  config: ResolvedExperienceReplayConfig
): number => {
  const usage =
    template.attestation.campaignScheduledLcmJobs ??
    template.attestation.scheduledLcmJobs;
  if (!usage) return 0;
  const price = config.price_table.models[config.lcm_summary.model.id];
  if (!price) throw new Error("Recorded LCM model has no price entry");
  return (
    (usage.inputTokens * price.uncached_input_usd_per_million +
      usage.outputTokens * price.output_usd_per_million) /
    1_000_000
  );
};

const cleanRepositoryCommit = (): string => {
  for (const args of [
    ["diff", "--quiet", "--"],
    ["diff", "--cached", "--quiet", "--"]
  ]) {
    const result = spawnSync("git", args, {
      cwd: EXPERIENCE_REPLAY_REPOSITORY_ROOT,
      stdio: "ignore"
    });
    if (result.error || result.status === null || result.status > 1) {
      throw new ProductPathPrerequisiteError([
        "Git could not attest the tracked Koed source state"
      ]);
    }
    if (result.status === 1) {
      throw new ProductPathPrerequisiteError([
        "Recorded runs require a clean tracked Koed source state"
      ]);
    }
  }
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: EXPERIENCE_REPLAY_REPOSITORY_ROOT,
    encoding: "utf8"
  }).trim();
  if (!/^[a-f0-9]{40}$/u.test(commit)) {
    throw new ProductPathPrerequisiteError([
      "Git returned an invalid Koed source revision"
    ]);
  }
  return commit;
};

const CAMPAIGN_TEMPLATE_MATERIALIZATION_PATHS = [
  "apps/api",
  "apps/worker",
  "packages/core",
  "packages/db",
  "packages/shared",
  "packages/evals/src/experience-replay/atif",
  "packages/evals/src/experience-replay/exact-embedding-tokenizer.ts",
  "packages/evals/src/experience-replay/source-path-policy.ts",
  "packages/evals/src/experience-replay/ingestion.ts",
  "packages/evals/src/experience-replay/local-product-adapter.ts",
  "packages/evals/src/experience-replay/product-api-process.ts",
  "packages/evals/src/experience-replay/product-state.ts",
  "packages/evals/src/experience-replay/recorded-runtime-lcm.ts",
  "packages/evals/src/experience-replay/recorded-runtime.ts",
  "packages/evals/src/experience-replay/product-runtime.ts",
  "packages/mcp-server/src",
  "prompts/ai-client/lcm-summary-base.md",
  "prompts/lcm-summary-leaf.md",
  "prompts/lcm-summary-partial.md",
  "prompts/lcm-summary-reduce.md",
  "prompts/lcm-summary-rollup.md"
] as const;

export const campaignTemplateMaterializationSourceHash = (): string => {
  const entries = CAMPAIGN_TEMPLATE_MATERIALIZATION_PATHS.map((sourcePath) => {
    const objectId = execFileSync("git", ["rev-parse", `HEAD:${sourcePath}`], {
      cwd: EXPERIENCE_REPLAY_REPOSITORY_ROOT,
      encoding: "utf8"
    }).trim();
    if (!/^[a-f0-9]{40,64}$/u.test(objectId)) {
      throw new ProductPathPrerequisiteError([
        `Git returned an invalid materialization source object for ${sourcePath}`
      ]);
    }
    return [sourcePath, objectId] as const;
  });
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(entries))
    .digest("hex")}`;
};

export const createRecordedCliExperienceReplayDependencies = (
  config: ResolvedExperienceReplayConfig,
  environment: Readonly<NodeJS.ProcessEnv>,
  options: ExperienceReplayProcessExecution & {
    runId: string;
    corpusManifest: string;
    postgres?: { adminUrl: string; user: string; password: string };
    executionKind?: ExperienceReplayRunPlan["kind"];
    frozenTaskImages: Readonly<Record<string, string>>;
    codexAuthMode: ExperienceReplayCodexAuthMode;
    productPathProof: boolean;
  }
) => {
  if (
    options.executionKind === "cold_baseline" ||
    options.executionKind === "oracle_corpus_qualification"
  ) {
    const sourceQualification =
      options.executionKind === "oracle_corpus_qualification";
    if (sourceQualification && config.coding_agent.harness !== "codex")
      throw new ProductPathPrerequisiteError([
        "Source qualification requires the configured Codex source harness"
      ]);
    const tokenizer = sourceQualification
      ? createRecordedExactEmbeddingTokenizer(
          config.embedding,
          environment,
          options.tokenizerContainerExecution
        )
      : undefined;
    const claude = config.coding_agent.harness === "claude";
    const authentication = claude
      ? undefined
      : resolveRecordedCodexAuthentication(environment, options.codexAuthMode);
    const claudeAuth = claude
      ? resolveRecordedClaudeAuthentication(environment)
      : undefined;
    return createExperienceReplayCoordinatorDependencies({
      mode: "recorded",
      executionKind: options.executionKind,
      runId: options.runId,
      corpusManifest: options.corpusManifest,
      taskHardware: config.task_hardware ?? "cpu-only",
      countEmbeddingTokens: tokenizer
        ? (text, signal) => tokenizer.count(text, signal)
        : () => {
            throw new Error("Cold baseline cannot count embedding tokens");
          },
      ...(tokenizer
        ? {
            tokenAccounting: tokenizer.identity,
            embeddingTokenTelemetry: () => tokenizer.telemetry(),
            prepareTokenAccounting: () => tokenizer.verifyAssets(),
            closeTokenAccounting: () => tokenizer.close?.() ?? Promise.resolve()
          }
        : {}),
      ...(claude
        ? {
            codingHarness: "claude" as const,
            claudeOAuthToken: claudeAuth!.oauthToken,
            containerClaudeBinary: required(
              environment,
              "KOED_EXPERIENCE_REPLAY_CONTAINER_CLAUDE_BINARY"
            )
          }
        : {
            ...(authentication!.mode === "api_key"
              ? { providerApiKey: authentication!.apiKey }
              : { codexAuthJsonPath: authentication!.authJsonPath }),
            containerCodexBinary: required(
              environment,
              "KOED_EXPERIENCE_REPLAY_CONTAINER_CODEX_BINARY"
            )
          }),
      frozenTaskImages: options.frozenTaskImages,
      codexAuthAuthorityFile: options.codingAuthAuthorityFile,
      privateTempRoot: options.harborPrivateTemp,
      dockerRunLabel: options.dockerRunLabel,
      collectReplayTelemetry: createRecordedReplayTelemetryCollector({
        authMode: authentication?.mode ?? "subscription",
        workflowModels: {
          mcp_memory_answer: "unused",
          lcm_summary: "unused",
          session_title: "unused"
        },
        prices: config.price_table.models
      })
    });
  }
  const dockerBridgeHost =
    environment.KOED_EXPERIENCE_REPLAY_DOCKER_BRIDGE_HOST === undefined
      ? undefined
      : resolveDockerBridgeHost(
          environment.KOED_EXPERIENCE_REPLAY_DOCKER_BRIDGE_HOST
        );
  const exactTokenizer = createRecordedExactEmbeddingTokenizer(
    config.embedding,
    environment,
    options.tokenizerContainerExecution
  );
  const authentication = resolveRecordedCodexAuthentication(
    environment,
    options.codexAuthMode
  );
  const appServerBinary = required(
    environment,
    "MEMORY_CODEX_APP_SERVER_BINARY"
  );
  const claudeCoding = config.coding_agent.harness === "claude";
  const claudeAuth = claudeCoding
    ? resolveRecordedClaudeAuthentication(environment)
    : undefined;
  const containerCodexBinary = claudeCoding
    ? undefined
    : required(environment, "KOED_EXPERIENCE_REPLAY_CONTAINER_CODEX_BINARY");
  const containerClaudeBinary = claudeCoding
    ? required(environment, "KOED_EXPERIENCE_REPLAY_CONTAINER_CLAUDE_BINARY")
    : undefined;
  const embeddingUrl = required(
    environment,
    "KOED_EXPERIENCE_REPLAY_EMBEDDING_URL"
  );
  const embeddingToken = required(
    environment,
    "KOED_EXPERIENCE_REPLAY_EMBEDDING_TOKEN"
  );
  const koedHome =
    environment.KOED_HOME?.trim() || path.join(os.homedir(), ".koed");
  const campaignTemplateCacheDirectory =
    environment.KOED_EXPERIENCE_REPLAY_CAMPAIGN_TEMPLATE_CACHE_DIR?.trim() ||
    path.join(koedHome, "benchmark-cache", "campaign-templates");
  const repositoryCommit = cleanRepositoryCommit();
  const materializationSourceHash = campaignTemplateMaterializationSourceHash();
  let curatedKey: string | undefined;
  if (config.combined_curated) {
    if (environment[PREPARED_ARTIFACT_REUSE_RECEIPT_ENV])
      throw new Error(
        "Combined Recall cannot use transcript-only compatibility receipts"
      );
    const key = readFileSync(
      path.join(campaignTemplateCacheDirectory, "curated.key"),
      "utf8"
    );
    if (
      createHash("sha256").update(key).digest("hex") !==
        config.combined_curated.key_sha256 ||
      Buffer.from(key, "base64").length !== 32
    )
      throw new Error("Combined Recall snapshot key mismatch");
    curatedKey = key;
  }
  const runtimeEnvironment: NodeJS.ProcessEnv = {
    ...(["true", "1"].includes(
      environment.MEMORY_ANSWER_EVIDENCE_REFERENCE_AUDIT ?? ""
    ) &&
    ["true", "1"].includes(
      environment.KOED_EXPERIENCE_REPLAY_REJECTED_CANDIDATE_AUDIT ?? ""
    )
      ? { KOED_EXPERIENCE_REPLAY_REJECTED_CANDIDATE_AUDIT: "true" }
      : {}),
    ...(["true", "1"].includes(
      environment.MEMORY_ANSWER_EVIDENCE_REFERENCE_AUDIT ?? ""
    )
      ? { MEMORY_ANSWER_EVIDENCE_REFERENCE_AUDIT: "true" }
      : {}),
    ...(environment.MEMORY_ANSWER_MAX_ATTEMPTS === undefined
      ? {}
      : {
          MEMORY_ANSWER_MAX_ATTEMPTS: environment.MEMORY_ANSWER_MAX_ATTEMPTS
        }),
    ...(environment.MEMORY_LCM_SUMMARY_MAX_ATTEMPTS === undefined
      ? {}
      : {
          MEMORY_LCM_SUMMARY_MAX_ATTEMPTS:
            environment.MEMORY_LCM_SUMMARY_MAX_ATTEMPTS
        }),
    ...(authentication.mode === "api_key"
      ? { OPENAI_API_KEY: authentication.apiKey }
      : {}),
    EMBEDDING_SERVICE_URL: embeddingUrl,
    EMBEDDING_SERVICE_TOKEN: embeddingToken,
    EMBEDDING_MODEL: config.embedding.model,
    MEMORY_CODEX_APP_SERVER_BINARY: appServerBinary,
    MEMORY_ANSWER_PROVIDER: "codex",
    MEMORY_ANSWER_MODEL: config.memory_answer.model.id,
    MEMORY_ANSWER_REASONING_EFFORT: config.memory_answer.model.reasoning_effort,
    MEMORY_ANSWER_HARD_TIMEOUT_MS: String(
      replayMemoryTimeouts(config.timeouts).workerMs
    ),
    MEMORY_LCM_SUMMARY_PROVIDER: "codex",
    MEMORY_LCM_SUMMARY_MODEL: config.lcm_summary.model.id,
    MEMORY_LCM_SUMMARY_REASONING_EFFORT:
      config.lcm_summary.model.reasoning_effort,
    MEMORY_LCM_SUMMARY_TIMEOUT_MS: String(
      config.timeouts.preparation_seconds * 1_000
    ),
    MEMORY_LCM_SUMMARY_MAX_PROMPT_TOKENS: String(
      config.admission.max_input_tokens_per_call
    )
  };
  const runScheduledLcmJobs = withRecordedPreparationLcmUsage(
    config.output_dir,
    createRecordedLcmJobRunner({
      config,
      environment: runtimeEnvironment,
      onNativePromptAttempt: (attempt) =>
        persistRecordedPreparationLcmAttempt(config.output_dir, attempt)
    })
  );
  const sessionTitleWorkerConfig = resolveLcmSummaryWorkerConfig(
    runtimeEnvironment,
    {
      provider: "codex",
      model: config.session_title.model.id,
      reasoningEffort: config.session_title.model.reasoning_effort,
      executablePath: appServerBinary,
      timeoutMs: config.timeouts.preparation_seconds * 1_000
    }
  );
  const inHelper = <T>(operation: () => T): T =>
    options.helperProcessBackend
      ? withProcessExecutionBackend(options.helperProcessBackend, operation)
      : operation();
  const judgeTrajectory = async (
    input: Parameters<typeof runTrajectoryJudge>[0]
  ) => {
    const judgeHome = await mkdtemp(
      path.join(os.tmpdir(), "koed-experience-replay-judge-")
    );
    try {
      if (
        authentication.mode === "subscription" &&
        !options.helperProcessBackend
      ) {
        const target = path.join(judgeHome, "auth.json");
        await copyFile(authentication.authJsonPath, target);
        await chmod(target, 0o600);
      }
      return await inHelper(() =>
        runTrajectoryJudge(input, {
          config: {
            appServerBinary,
            model: config.trajectory_judge.model.id,
            reasoningEffort: config.trajectory_judge.model.reasoning_effort,
            timeoutMs: config.timeouts.judge_seconds * 1_000,
            cwd: EXPERIENCE_REPLAY_REPOSITORY_ROOT,
            env: {
              ...(authentication.mode === "api_key"
                ? { OPENAI_API_KEY: authentication.apiKey }
                : {}),
              CODEX_HOME: judgeHome
            }
          },
          price: config.price_table.models[config.trajectory_judge.model.id]
        })
      );
    } finally {
      await rm(judgeHome, { recursive: true, force: true });
    }
  };
  return createExperienceReplayCoordinatorDependencies({
    mode: "recorded",
    runId: options.runId,
    corpusManifest: options.corpusManifest,
    taskHardware: config.task_hardware ?? "cpu-only",
    postgres: options.postgres,
    ...(options.databaseArchive
      ? { databaseArchive: options.databaseArchive }
      : {}),
    countEmbeddingTokens: (text, signal) => exactTokenizer.count(text, signal),
    tokenAccounting: exactTokenizer.identity,
    embeddingTokenTelemetry: () => exactTokenizer.telemetry(),
    prepareTokenAccounting: () => exactTokenizer.verifyAssets(),
    closeTokenAccounting: () => exactTokenizer.close?.() ?? Promise.resolve(),
    ...(authentication.mode === "api_key"
      ? { providerApiKey: authentication.apiKey }
      : { codexAuthJsonPath: authentication.authJsonPath }),
    ...(claudeCoding
      ? {
          codingHarness: "claude" as const,
          claudeOAuthToken: claudeAuth!.oauthToken,
          containerClaudeBinary: containerClaudeBinary!
        }
      : { containerCodexBinary: containerCodexBinary! }),
    productPathProof: options.productPathProof,
    ...(dockerBridgeHost !== undefined ? { dockerBridgeHost } : {}),
    frozenTaskImages: options.frozenTaskImages,
    codexAuthAuthorityFile: options.codingAuthAuthorityFile,
    privateTempRoot: options.harborPrivateTemp,
    dockerRunLabel: options.dockerRunLabel,
    collectReplayTelemetry: createRecordedReplayTelemetryCollector({
      authMode: authentication.mode,
      workflowModels: {
        mcp_memory_answer: config.memory_answer.model.id,
        lcm_summary: config.lcm_summary.model.id,
        session_title: config.session_title.model.id
      },
      prices: config.price_table.models
    }),
    recordedEmbedding: {
      url: embeddingUrl,
      token: embeddingToken,
      model: config.embedding.model,
      dimensions: config.embedding.dimensions,
      modelArtifactHash: config.embedding.artifact_sha256
    },
    productApiEnvironment: curatedKey
      ? { API_DATA_ENCRYPTION_KEY: curatedKey }
      : {},
    productRuntimeEnvironment: runtimeEnvironment,
    lcmSummaryConfig: {
      model: config.lcm_summary.model.id,
      promptVersion: config.lcm_summary.prompt_version
    },
    runScheduledLcmJobs: (input) => inHelper(() => runScheduledLcmJobs(input)),
    productRuntimeDependencies: {
      ...options.productRuntimeDependencies,
      startRuntime: (input) =>
        inHelper(() =>
          (
            options.productRuntimeDependencies?.startRuntime ??
            startLocalAiRuntime
          )({ ...input, sessionTitleWorkerConfig })
        ),
      ...(options.helperProcessBackend
        ? {
            usesControlledProcessBackend: true
          }
        : {})
    },
    judgeTrajectory,
    preparationCostUsd: priceForPreparation,
    campaignTemplateCacheDirectory,
    repositoryCommit,
    repositoryRoot: EXPERIENCE_REPLAY_REPOSITORY_ROOT,
    campaignTemplateMaterializationSourceHash: materializationSourceHash,
    preparedArtifactReuseReceiptPath:
      environment[PREPARED_ARTIFACT_REUSE_RECEIPT_ENV],
    preparationRequestTimeoutMs: config.timeouts.preparation_seconds * 1_000
  });
};
