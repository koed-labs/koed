import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { createCoordinatorHarborLifecycle } from "./harbor-lifecycle.js";
import { RunJournal, readRunJournal } from "./journal.js";
import { SafeRunDirectory } from "./output-path.js";
import {
  isCleanupUnconfirmedError,
  scheduleReplayJobs,
  type ReplaySchedulerJob
} from "./replay-scheduler.js";
import { CostAdmissionController } from "./cost-admission.js";
import {
  AtifSanitizationError,
  sanitizeAtifTrajectoryAsync
} from "./atif/index.js";
import { buildOracleCorpus } from "./oracle-corpus.js";
import {
  admitOracleCorpusDirectory,
  persistOracleCorpusArtifact,
  type OracleCorpusArtifactEntry,
  type OracleCorpusArtifactIdentity
} from "./oracle-corpus-artifact.js";
import { inspectOracleCorpusCollection } from "./oracle-corpus-collection.js";
import { HarborClientError } from "./harbor-client.js";
import type {
  CoordinatorTask,
  SourceAttemptExecution,
  ExperienceReplayCoordinatorDependencies
} from "./coordinator.js";
import type { PreflightResult, RecordedRunAttestation } from "./preflight.js";
import {
  immutableHash,
  verifyExperienceReplayRunPlan,
  type ExperienceReplayRunPlan,
  type ResolvedExperienceReplayConfig
} from "./core/index.js";
import type {
  OracleQualificationManifest,
  OracleQualificationTask
} from "./oracle-qualification-manifest.js";
import { parseOracleQualificationManifest } from "./oracle-qualification-manifest.js";
import {
  readJsonArtifact,
  readTextFileNoFollow,
  writeTextArtifactAtomic
} from "./artifacts.js";
import {
  assertSubscriptionPauseResumable,
  readSubscriptionPause,
  subscriptionQuotaSignalFromError,
  SubscriptionQuotaExhaustedError,
  writeSubscriptionPause
} from "./subscription-pause.js";
import { canonicalJson } from "./core/hash.js";
import {
  assertSourcePathPolicyBinding,
  type SourcePathPolicy
} from "./source-path-policy.js";

const validatePathPolicy = (
  policy: SourcePathPolicy | undefined,
  taskDigest: string,
  preflight: PreflightResult
): void => {
  if (!policy) return;
  const task = preflight.pins.selectedTasks.find(
    (t) => t.task_digest === taskDigest
  );
  assertSourcePathPolicyBinding(policy, {
    taskDigest,
    agentImage: task?.environment_image ?? "",
    verifierImage: task?.verifier_image ?? ""
  });
};

export interface OracleQualificationResult {
  taskDigest: string;
  taskName: string;
  status: "qualified" | "unqualified" | "infrastructure_failed";
  attempts: number;
  corpusAttestationSha256: string | null;
  lastReward: number | null;
  lastFailureCategory: string | null;
  infrastructureCategory: string | null;
  infrastructureCode: string | null;
}

export interface OracleQualificationRunResult {
  runDirectory: string;
  corpusDirectory: string;
  results: readonly OracleQualificationResult[];
}

const safeTaskName = (name: string): string =>
  name.replace(/^terminal-bench\//u, "").replace(/[^a-zA-Z0-9._-]/gu, "-");

const safeInfrastructureFailure = (
  error: unknown
): {
  category: string;
  code: string | null;
} => {
  if (isCleanupUnconfirmedError(error)) {
    return {
      category: "cleanup-unconfirmed",
      code: "HARBOR_CLEANUP_UNCONFIRMED"
    };
  }
  const pending = [error];
  const visited = new Set<unknown>();
  while (pending.length > 0) {
    const candidate = pending.shift();
    if (candidate === null || candidate === undefined || visited.has(candidate))
      continue;
    visited.add(candidate);
    if (candidate instanceof HarborClientError) {
      return {
        category: candidate.category,
        code:
          candidate.message.match(/:\s([A-Z][A-Z0-9_]{0,127})$/u)?.[1] ?? null
      };
    }
    if (candidate instanceof AtifSanitizationError) {
      return {
        category: "atif-sanitization",
        code: /^[A-Z][A-Z0-9_]{0,127}$/u.test(candidate.reason)
          ? candidate.reason
          : null
      };
    }
    if (candidate instanceof AggregateError) {
      const errors: unknown[] = candidate.errors;
      pending.push(...errors);
    }
    if (candidate instanceof Error && candidate.cause)
      pending.push(candidate.cause);
  }
  return { category: "infrastructure", code: null };
};

const taskFromPreflight = (
  admitted: PreflightResult,
  taskDigest: string
): CoordinatorTask => {
  const task = admitted.pins.selectedTasks.find(
    (candidate) => candidate.task_digest === taskDigest
  );
  if (!task) throw new Error(`Qualification task is not pinned: ${taskDigest}`);
  return {
    name: task.name,
    taskDigest: task.task_digest,
    category: task.category,
    expertTimeSeconds: task.expert_time_seconds,
    agentTimeoutSeconds: task.agent_timeout_seconds,
    verifierTimeoutSeconds: task.verifier_timeout_seconds,
    resourceClass: task.resource_class,
    reward: {
      minimum: task.primary_reward.minimum,
      maximum: task.primary_reward.maximum,
      successValue: task.primary_reward.success.value
    }
  };
};

const assertReusableCorpus = (
  entry: OracleCorpusArtifactEntry,
  task: CoordinatorTask,
  preflight: PreflightResult,
  sourcePathPolicy?: SourcePathPolicy
): void => {
  const expectedImage = preflight.recordedRunAttestation?.taskImages.find(
    (candidate) => candidate.taskDigest === task.taskDigest
  );
  if (!expectedImage) {
    throw new Error(
      `Qualification image attestation is missing for ${task.name}`
    );
  }
  const identity = entry.identity;
  validatePathPolicy(sourcePathPolicy, task.taskDigest, preflight);
  if (
    canonicalJson(identity.sourcePathPolicy ?? null) !==
    canonicalJson(sourcePathPolicy ?? null)
  )
    throw new Error("Existing oracle corpus source path policy differs");
  const expectedBaseImages = [...expectedImage.resolvedBaseImageDigests].sort();
  const corpusBaseImages = [
    ...identity.taskImage.resolvedBaseImageDigests
  ].sort();
  if (
    identity.task.digest !== task.taskDigest ||
    identity.task.name !== task.name ||
    identity.model !== preflight.config.coding_agent.id ||
    identity.reasoningEffort !==
      preflight.config.coding_agent.reasoning_effort ||
    (preflight.config.coding_agent.harness === "claude"
      ? !("sourceAgent" in identity) ||
        identity.sourceAgent.version !== preflight.config.claude_cli!.version ||
        identity.sourceAgent.binarySha256 !==
          preflight.config.claude_cli!.container_sha256
      : !("codex" in identity) ||
        identity.codex.version !== preflight.config.codex_cli.version) ||
    identity.sanitizer.name !== "koed-atif-sanitizer" ||
    identity.sanitizer.version !== "ATIF-v1.7" ||
    identity.taskImage.dockerfileSha256 !== expectedImage.dockerfileSha256 ||
    corpusBaseImages.length !== expectedBaseImages.length ||
    corpusBaseImages.some(
      (digest, index) => digest !== expectedBaseImages[index]
    )
  ) {
    throw new Error(
      `Existing oracle corpus identity differs from qualification policy for ${task.name}`
    );
  }
};

const feedbackInstructions = (
  specification: OracleQualificationTask,
  prior: {
    reward: number | null;
    failureCategory: string | null;
    result: unknown;
  } | null
): string => {
  if (!prior) return specification.oracleBrief;
  const feedback = JSON.stringify({
    reward: prior.reward,
    failureCategory: prior.failureCategory,
    verifierResult: prior.result
  });
  return `${specification.oracleBrief}\n\nThe previous qualification attempt did not pass the unchanged task verifier. Diagnose and correct the implementation using this verifier evidence. Do not weaken or modify the verifier.\n\n${feedback.slice(0, 128 * 1024)}`;
};

export interface OracleQualificationResumeIdentity {
  schemaVersion: "koed-oracle-qualification-resume-v1";
  config: ResolvedExperienceReplayConfig;
  runPlan: ExperienceReplayRunPlan;
  manifest: Readonly<OracleQualificationManifest>;
  corpusDirectory: string;
  recordedRunAttestation: RecordedRunAttestation | null;
}

export const readOracleQualificationResumeIdentity = async (
  runRoot: string
): Promise<OracleQualificationResumeIdentity | null> => {
  try {
    const value = await readJsonArtifact<OracleQualificationResumeIdentity>(
      runRoot,
      "qualification/identity.json"
    );
    if (
      value.schemaVersion !== "koed-oracle-qualification-resume-v1" ||
      value.runPlan.kind !== "oracle_corpus_qualification" ||
      !path.isAbsolute(value.corpusDirectory) ||
      value.manifest.manifestSha256 !== value.runPlan.oracleCorpusManifestSha256
    )
      throw new Error("Invalid qualification resume identity");
    verifyExperienceReplayRunPlan(value.runPlan);
    const hashableConfig = Object.fromEntries(
      Object.entries(value.config).filter(
        ([key]) => key !== "semantic_config_hash" && key !== "output_dir"
      )
    );
    if (immutableHash(hashableConfig) !== value.config.semantic_config_hash)
      throw new Error("Qualification resolved configuration changed");
    const manifest = parseOracleQualificationManifest({
      schema_version: value.manifest.schemaVersion,
      tasks: value.manifest.tasks.map((task) => ({
        task_digest: task.taskDigest,
        oracle_brief: task.oracleBrief,
        maximum_attempts: task.maximumAttempts,
        ...(task.sourcePathPolicy
          ? { public_test_path_policy: task.sourcePathPolicy }
          : {})
      }))
    });
    if (manifest.manifestSha256 !== value.manifest.manifestSha256)
      throw new Error("Qualification manifest changed");
    if (path.resolve(value.config.output_dir) !== path.resolve(runRoot))
      throw new Error("Qualification run directory changed");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

export const qualifyOracleCorpusCollection = async (input: {
  resume?: boolean;
  acknowledgeUnknownQuotaReset?: boolean;
  signal?: AbortSignal;
  preflight: PreflightResult;
  dependencies: ExperienceReplayCoordinatorDependencies;
  manifest: Readonly<OracleQualificationManifest>;
  corpusDirectory: string;
}): Promise<OracleQualificationRunResult> => {
  if (input.preflight.config.coding_agent.harness === "claude") {
    throw new Error(
      "Claude source qualification is not supported; generate a verified source corpus with the Codex harness before Claude evaluation"
    );
  }
  if (input.preflight.runPlan.kind !== "oracle_corpus_qualification")
    throw new Error(
      "Oracle corpus qualifier requires a qualification run plan"
    );
  if (
    input.preflight.runPlan.oracleCorpusManifestSha256 !==
    input.manifest.manifestSha256
  ) {
    throw new Error("Oracle qualification manifest differs from the run plan");
  }
  const expectedDigests = new Set(input.preflight.runPlan.sourceTaskDigests);
  if (
    input.manifest.tasks.length !== expectedDigests.size ||
    input.manifest.tasks.some((task) => !expectedDigests.has(task.taskDigest))
  ) {
    throw new Error("Oracle qualification tasks differ from the run plan");
  }
  const created = await SafeRunDirectory.create({
    outputPath: input.preflight.config.output_dir,
    repositoryRoot: input.preflight.repositoryRoot,
    requiredBytes: input.preflight.capacity.requiredBytes,
    reserveBytes: input.preflight.capacity.reserveBytes
  });
  if (input.resume)
    await assertSubscriptionPauseResumable(created.directory.root, {
      acknowledgeUnknownReset: input.acknowledgeUnknownQuotaReset
    });
  const identity: OracleQualificationResumeIdentity = {
    schemaVersion: "koed-oracle-qualification-resume-v1",
    config: input.preflight.config,
    runPlan: input.preflight.runPlan,
    manifest: input.manifest,
    corpusDirectory: path.resolve(input.corpusDirectory),
    recordedRunAttestation: input.preflight.recordedRunAttestation
  };
  if (input.resume) {
    const persisted = await readOracleQualificationResumeIdentity(
      created.directory.root
    );
    if (
      canonicalJson(persisted) !==
      canonicalJson(JSON.parse(JSON.stringify(identity)))
    )
      throw new Error("Qualification resume identity changed");
  } else
    await writeTextArtifactAtomic(
      created.directory.root,
      "qualification/identity.json",
      `${JSON.stringify(identity)}\n`
    );
  const corpusDirectory = await admitOracleCorpusDirectory(
    {
      corpusDirectory: input.corpusDirectory,
      repositoryRoot: input.preflight.repositoryRoot
    },
    true
  );
  const priorEntries = input.resume
    ? await readRunJournal(
        path.join(created.directory.root, "journal.jsonl"),
        input.preflight.config.semantic_config_hash
      )
    : [];
  const journal = new RunJournal(
    created.directory,
    input.preflight.config.semantic_config_hash,
    priorEntries
  );
  const results = new Map<string, OracleQualificationResult>();
  const attemptsStarted = new Map<string, number>();
  let ledgerWrite = Promise.resolve();
  let ledgerSequence = input.resume
    ? (
        await readdir(
          path.join(created.directory.root, "qualification/ledger")
        ).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        })
      ).length
    : 0;
  if (ledgerSequence > 0) {
    const ledger = await readJsonArtifact<{
      manifestSha256: string;
      results: OracleQualificationResult[];
    }>(
      created.directory.root,
      `qualification/ledger/${String(ledgerSequence).padStart(4, "0")}.json`
    );
    if (ledger.manifestSha256 !== input.manifest.manifestSha256)
      throw new Error("Qualification ledger manifest changed");
    for (const result of ledger.results) {
      if (
        !expectedDigests.has(result.taskDigest) ||
        !["qualified", "unqualified", "infrastructure_failed"].includes(
          result.status
        )
      )
        throw new Error("Invalid retained qualification result");
      results.set(result.taskDigest, result);
    }
  }
  const writeLedger = (): Promise<void> => {
    ledgerWrite = ledgerWrite.then(() => {
      ledgerSequence += 1;
      return writeTextArtifactAtomic(
        created.directory.root,
        `qualification/ledger/${String(ledgerSequence).padStart(4, "0")}.json`,
        `${JSON.stringify(
          {
            schemaVersion: "koed-oracle-qualification-ledger-v1",
            manifestSha256: input.manifest.manifestSha256,
            results: [...results.values()].sort((left, right) =>
              left.taskDigest.localeCompare(right.taskDigest)
            )
          },
          null,
          2
        )}\n`
      );
    });
    return ledgerWrite;
  };
  const corpusChildren = await readdir(corpusDirectory);
  if (corpusChildren.length > 0) {
    const existing = await inspectOracleCorpusCollection({
      corpusRoot: corpusDirectory,
      repositoryRoot: input.preflight.repositoryRoot
    });
    for (const specification of input.manifest.tasks) {
      const entry = existing.entries.get(specification.taskDigest);
      if (!entry) continue;
      const task = taskFromPreflight(input.preflight, specification.taskDigest);
      assertReusableCorpus(
        entry,
        task,
        input.preflight,
        specification.sourcePathPolicy
      );
      if (!results.has(task.taskDigest))
        results.set(task.taskDigest, {
          taskDigest: task.taskDigest,
          taskName: task.name,
          status: "qualified",
          attempts: 0,
          corpusAttestationSha256: entry.attestationSha256,
          lastReward: entry.source.reward,
          lastFailureCategory: null,
          infrastructureCategory: null,
          infrastructureCode: null
        });
    }
    if (results.size > 0) await writeLedger();
  }
  const pendingSpecifications = input.manifest.tasks.filter(
    (specification) => !results.has(specification.taskDigest)
  );
  const jobs: ReplaySchedulerJob<OracleQualificationResult>[] =
    pendingSpecifications.map((specification) => {
      const task = taskFromPreflight(input.preflight, specification.taskDigest);
      validatePathPolicy(
        specification.sourcePathPolicy,
        task.taskDigest,
        input.preflight
      );
      return {
        id: `qualify:${task.taskDigest}`,
        exclusiveKey: task.taskDigest,
        maximumCostUsd: Math.max(
          Number.EPSILON,
          input.preflight.config.maximum_top_level_attempt_cost_usd *
            specification.maximumAttempts
        ),
        async run({ signal, observeCost, reportError }) {
          let prior: {
            reward: number | null;
            failureCategory: string | null;
            result: unknown;
          } | null = null;
          let observedCostUsd = 0;
          for (
            let attempt = 1;
            attempt <= specification.maximumAttempts;
            attempt += 1
          ) {
            if (signal.aborted)
              throw new Error("Qualification cancelled before source attempt");
            const sourceAttemptIdentity = `qualify:${task.taskDigest}:${attempt}`;
            const priorAttempt = priorEntries.filter(
              (entry) =>
                entry.type !== "phase" &&
                entry.attemptId === sourceAttemptIdentity
            );
            const latestGeneration = priorAttempt.reduce(
              (maximum, entry) =>
                entry.type === "phase"
                  ? maximum
                  : Math.max(maximum, entry.executionGeneration),
              0
            );
            const terminal = priorAttempt.find(
              (entry) =>
                entry.type === "attempt_result" &&
                entry.executionGeneration === latestGeneration
            );
            const quotaInterrupted =
              terminal?.type === "attempt_result" &&
              terminal.failureCategory === "subscription_quota_interrupted";
            const generation =
              latestGeneration === 0
                ? 1
                : quotaInterrupted
                  ? latestGeneration + 1
                  : latestGeneration;
            const reuse =
              terminal?.type === "attempt_result" && !quotaInterrupted;
            attemptsStarted.set(task.taskDigest, attempt);
            if (!reuse && priorAttempt.length && !quotaInterrupted)
              throw new Error(
                "Qualification prior source has no terminal result; refusing to rerun irreversible work"
              );
            if (!reuse)
              await journal.append({
                type: "attempt_state",
                attemptId: sourceAttemptIdentity,
                executionGeneration: generation,
                state: "admitted"
              });
            const lifecycle = createCoordinatorHarborLifecycle({
              attemptId: sourceAttemptIdentity,
              executionGeneration: generation,
              journal,
              activateCredential: () => undefined,
              revokeCredential: () => undefined
            });
            const baseRoot = `qualification/${safeTaskName(task.name)}/attempt-${attempt}`;
            const root =
              generation === 1
                ? baseRoot
                : `${baseRoot}/generation-${generation}`;
            const attemptInstructions = feedbackInstructions(
              specification,
              prior
            );
            const startedAt = Date.now();
            let retainedSource: SourceAttemptExecution | undefined;
            if (reuse) {
              const artifact = await readTextFileNoFollow(
                path.join(created.directory.root, terminal.resultPath),
                256 * 1024 * 1024
              );
              if (
                `sha256:${createHash("sha256").update(artifact).digest("hex")}` !==
                terminal.resultSha256
              )
                throw new Error("Retained qualification source result changed");
              retainedSource = JSON.parse(artifact) as SourceAttemptExecution;
              if (
                retainedSource.reward === undefined ||
                retainedSource.frozenTrajectory === undefined
              )
                throw new Error(
                  "Retained qualification source is unavailable; refusing to rerun"
                );
            }
            const source =
              retainedSource ??
              (await input.dependencies
                .runSource({
                  task,
                  attemptId: sourceAttemptIdentity,
                  executionGeneration: generation,
                  runRoot: created.directory.root,
                  freezeTrajectoryPath: `${root}/frozen-trajectory.json`,
                  freezeManifestPath: `${root}/freeze-manifest.json`,
                  lifecycle,
                  config: input.preflight.config,
                  developerInstructions: attemptInstructions,
                  signal
                })
                .catch(async (error: unknown) => {
                  const quota = subscriptionQuotaSignalFromError(error);
                  const pause = await readSubscriptionPause(
                    created.directory.root
                  );
                  if (pause && Date.parse(pause.pausedAt) >= startedAt)
                    reportError(
                      new SubscriptionQuotaExhaustedError(pause.signal)
                    );
                  if (quota) {
                    reportError(error);
                    await writeSubscriptionPause(created.directory.root, quota);
                    const resultPath = `${root}/quota-interruption.json`;
                    const artifact = `${JSON.stringify({ attemptId: sourceAttemptIdentity, executionGeneration: generation, quotaSignal: quota, reward: null })}\n`;
                    await writeTextArtifactAtomic(
                      created.directory.root,
                      resultPath,
                      artifact
                    );
                    await journal.append({
                      type: "attempt_result",
                      attemptId: sourceAttemptIdentity,
                      executionGeneration: generation,
                      resultPath,
                      resultSha256: `sha256:${createHash("sha256").update(artifact).digest("hex")}`,
                      resultIdentity: {
                        attemptId: sourceAttemptIdentity,
                        executionGeneration: generation
                      },
                      reward: null,
                      failureCategory:
                        quota.kind === "subscription_exhausted"
                          ? "subscription_quota_interrupted"
                          : "missing_outcome"
                    });
                  }
                  throw error;
                }));
            observedCostUsd += source.costUsd;
            observeCost(source.costUsd);
            if (!reuse) {
              const artifact = `${JSON.stringify({ ...source, attemptId: sourceAttemptIdentity, executionGeneration: generation }, null, 2)}\n`;
              await writeTextArtifactAtomic(
                created.directory.root,
                `${root}/result.json`,
                artifact
              );
              await journal.append({
                type: "attempt_result",
                attemptId: sourceAttemptIdentity,
                executionGeneration: generation,
                resultPath: `${root}/result.json`,
                resultSha256: `sha256:${createHash("sha256").update(artifact).digest("hex")}`,
                resultIdentity: {
                  attemptId: sourceAttemptIdentity,
                  executionGeneration: generation
                },
                reward: source.reward,
                failureCategory: source.failureCategory
              });
            }
            const pause = !reuse
              ? await readSubscriptionPause(created.directory.root)
              : null;
            const quotaAfterResult =
              pause && Date.parse(pause.pausedAt) >= startedAt
                ? pause.signal
                : undefined;
            if (quotaAfterResult)
              reportError(
                new SubscriptionQuotaExhaustedError(quotaAfterResult)
              );
            if (source.failureCategory === "other")
              throw new Error(
                `Qualification infrastructure failed for ${task.name}`
              );
            if (
              source.passed &&
              source.reward === task.reward.successValue &&
              source.failureCategory === null
            ) {
              const sanitization = await sanitizeAtifTrajectoryAsync(
                source.frozenTrajectory,
                {
                  taskDigest: task.taskDigest,
                  sourceAttemptId: sourceAttemptIdentity,
                  countEmbeddingTokens: input.dependencies.countEmbeddingTokens,
                  tokenAccounting: input.dependencies.tokenAccounting,
                  signal,
                  onAccounting: (report) =>
                    created.directory.writeJson(
                      `${root}/token-accounting.json`,
                      {
                        ...report,
                        tokenizerCumulative:
                          input.dependencies.embeddingTokenTelemetry?.()
                      }
                    ),
                  freezeManifest: source.freezeManifest,
                  ...(specification.sourcePathPolicy
                    ? { sourcePathPolicy: specification.sourcePathPolicy }
                    : {})
                }
              );
              const successfulSource = {
                taskDigest: task.taskDigest,
                sourceAttemptId: sourceAttemptIdentity,
                passed: true,
                reward: source.reward,
                expectedSuccessValue: task.reward.successValue,
                failureCategory: null,
                sanitization
              };
              const oracleBriefSha256 = createHash("sha256")
                .update(attemptInstructions)
                .digest("hex");
              const corpus = buildOracleCorpus({
                oracleBrief: attemptInstructions,
                oracleBriefSha256,
                source: successfulSource
              });
              const image =
                input.preflight.recordedRunAttestation?.taskImages.find(
                  (candidate) => candidate.taskDigest === task.taskDigest
                );
              if (!image)
                throw new Error(
                  `Qualification image attestation is missing for ${task.name}`
                );
              const identity: OracleCorpusArtifactIdentity = {
                ...(specification.sourcePathPolicy
                  ? { sourcePathPolicy: specification.sourcePathPolicy }
                  : {}),
                model: input.preflight.config.coding_agent.id,
                reasoningEffort:
                  input.preflight.config.coding_agent.reasoning_effort,
                task: { name: task.name, digest: task.taskDigest },
                ...(input.preflight.config.coding_agent.harness === "claude"
                  ? {
                      sourceAgent: {
                        name: "claude-code" as const,
                        version: input.preflight.config.claude_cli!.version,
                        binarySha256:
                          input.preflight.config.claude_cli!.container_sha256
                      }
                    }
                  : {
                      codex: {
                        version: input.preflight.config.codex_cli.version
                      }
                    }),
                taskImage: {
                  ...image,
                  resolvedBaseImageDigests: [...image.resolvedBaseImageDigests]
                },
                sanitizer: {
                  name: "koed-atif-sanitizer",
                  version: "ATIF-v1.7"
                }
              };
              const artifact: OracleCorpusArtifactEntry =
                await persistOracleCorpusArtifact(
                  {
                    corpusDirectory: path.join(
                      corpusDirectory,
                      `${safeTaskName(task.name)}-${task.taskDigest.slice(-12)}`
                    ),
                    repositoryRoot: input.preflight.repositoryRoot
                  },
                  {
                    identity,
                    oracleBrief: attemptInstructions,
                    source: successfulSource,
                    corpus
                  }
                );
              const result: OracleQualificationResult = {
                taskDigest: task.taskDigest,
                taskName: task.name,
                status: "qualified",
                attempts: attempt,
                corpusAttestationSha256: artifact.attestationSha256,
                lastReward: source.reward,
                lastFailureCategory: source.failureCategory,
                infrastructureCategory: null,
                infrastructureCode: null
              };
              results.set(task.taskDigest, result);
              await writeLedger();
              return { value: result, observedCostUsd };
            }
            prior = {
              reward: source.reward,
              failureCategory: source.failureCategory,
              result: source.result
            };
            if (quotaAfterResult)
              throw new SubscriptionQuotaExhaustedError(quotaAfterResult);
          }
          const result: OracleQualificationResult = {
            taskDigest: task.taskDigest,
            taskName: task.name,
            status: "unqualified",
            attempts: specification.maximumAttempts,
            corpusAttestationSha256: null,
            lastReward: prior?.reward ?? null,
            lastFailureCategory: prior?.failureCategory ?? null,
            infrastructureCategory: null,
            infrastructureCode: null
          };
          results.set(task.taskDigest, result);
          await writeLedger();
          return { value: result, observedCostUsd };
        }
      };
    });
  const subscription = input.preflight.runPlan.codexAuthMode === "subscription";
  const costAdmission = subscription
    ? undefined
    : new CostAdmissionController(
        input.preflight.config.paid_cost_stop_usd!,
        input.preflight.config.admission.provider_spending_limit_usd!,
        input.preflight.config.concurrency
      );
  let primaryFailure: unknown;
  let cleanupFailure: unknown;
  let runResult: OracleQualificationRunResult | undefined;
  try {
    const scheduled = await scheduleReplayJobs({
      signal: input.signal,
      jobs,
      concurrency: input.preflight.config.concurrency,
      ...(subscription
        ? { mode: "subscription" as const }
        : {
            mode: "paid" as const,
            paidCostStopUsd: input.preflight.config.paid_cost_stop_usd!,
            providerSpendingLimitUsd:
              input.preflight.config.admission.provider_spending_limit_usd!,
            costAdmission
          })
    });
    for (const outcome of scheduled.results) {
      if (outcome.status === "completed") continue;
      if (outcome.status === "failed" || outcome.status === "cancelled") {
        if (subscriptionQuotaSignalFromError(outcome.error)) continue;
        if (process.env.KOED_EXPERIENCE_REPLAY_DEBUG_SETUP_ERRORS === "1") {
          console.error(
            "[experience-replay qualification diagnostic]",
            outcome.error
          );
        }
        const digest = outcome.id.split(":").slice(1).join(":");
        const task = taskFromPreflight(input.preflight, digest);
        const failure = safeInfrastructureFailure(outcome.error);
        results.set(digest, {
          taskDigest: digest,
          taskName: task.name,
          status: "infrastructure_failed",
          attempts: attemptsStarted.get(digest) ?? 0,
          corpusAttestationSha256: null,
          lastReward: null,
          lastFailureCategory: "infrastructure",
          infrastructureCategory: failure.category,
          infrastructureCode: failure.code
        });
      }
    }
    await writeLedger();
    if (scheduled.snapshot.stopReason === "subscription_exhausted") {
      const pause = await readSubscriptionPause(created.directory.root);
      if (pause) throw new SubscriptionQuotaExhaustedError(pause.signal);
    }
    if (scheduled.snapshot.stopReason === "cleanup_unconfirmed") {
      await created.directory.writeJson(
        "qualification-scheduler-failure.json",
        {
          ...scheduled.snapshot,
          jobs: scheduled.results.map((outcome) => ({
            id: outcome.id,
            status: outcome.status,
            observedCostUsd: outcome.observedCostUsd,
            ...(outcome.status === "not_started"
              ? { reason: outcome.reason }
              : {})
          }))
        }
      );
      for (const outcome of scheduled.results) {
        if (
          (outcome.status === "failed" || outcome.status === "cancelled") &&
          isCleanupUnconfirmedError(outcome.error)
        )
          throw outcome.error;
      }
    }
    input.signal?.throwIfAborted();
    runResult = {
      runDirectory: created.directory.root,
      corpusDirectory,
      results: [...results.values()].sort((left, right) =>
        left.taskDigest.localeCompare(right.taskDigest)
      )
    };
  } catch (error) {
    const quota = subscriptionQuotaSignalFromError(error);
    if (quota) await writeSubscriptionPause(created.directory.root, quota);
    primaryFailure = error;
  } finally {
    try {
      await input.dependencies.teardown();
    } catch (cleanupError) {
      cleanupFailure = cleanupError;
    }
  }
  if (primaryFailure !== undefined && cleanupFailure !== undefined)
    throw new AggregateError(
      [primaryFailure, cleanupFailure],
      "Qualification execution and cleanup failed",
      { cause: primaryFailure }
    );
  if (primaryFailure !== undefined) throw primaryFailure;
  if (cleanupFailure !== undefined) throw cleanupFailure;
  if (!runResult) throw new Error("Qualification completed without a result");
  return runResult;
};
