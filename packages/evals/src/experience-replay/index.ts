import { pathToFileURL } from "node:url";
import {
  renderFailureDiagnostic,
  withFailurePreservingCleanup
} from "./failure-diagnostics.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseExperienceReplayCommand } from "./command.js";
import { mergeOracleCampaignRuns } from "./campaign-merge.js";
import {
  reportExistingRun,
  readExperienceReplayResumeIdentity,
  resumeExperienceReplay,
  runExperienceReplay,
  sanitizeRunReport
} from "./coordinator.js";
import {
  EXPERIENCE_REPLAY_REPOSITORY_ROOT,
  loadExperienceReplayConfig,
  preflightExperienceReplay
} from "./preflight.js";
import { createRecordedPreflightRuntime } from "./recorded-preflight-runtime.js";
import {
  readSubscriptionPause,
  assertSubscriptionPauseResumable
} from "./subscription-pause.js";
import {
  createCliExperienceReplayDependencies,
  requiresForcedMemoryAnswerProof
} from "./runtime-options.js";
import {
  inspectOracleCorpusArtifact,
  loadOracleCorpusArtifact,
  type OracleCorpusArtifactEntry,
  type OracleCorpusArtifactIdentity,
  type OracleCorpusArtifactLocation
} from "./oracle-corpus-artifact.js";
import {
  inspectOracleCorpusCollection,
  loadPersistedOracleCorpusCollection
} from "./oracle-corpus-collection.js";
import { inspectOracleCampaignDefinition } from "./oracle-campaign-manifest.js";
import { inspectOracleQualificationManifest } from "./oracle-qualification-manifest.js";
import {
  qualifyOracleCorpusCollection,
  readOracleQualificationResumeIdentity
} from "./oracle-corpus-qualifier.js";
import type {
  OracleCampaignProtocol,
  OracleCampaignShardManifest
} from "./core/index.js";
import { assertExperienceReplayHostPlatform } from "./host-platform.js";
import {
  extractExperienceReplayContainerArguments,
  assertContainerResumeBinding,
  writeContainerRunBinding,
  prepareExperienceReplayContainerRuntime
} from "./container-runtime.js";

const oracleArtifactLocation = (
  corpusDirectory: string,
  repositoryRoot: string
): OracleCorpusArtifactLocation => ({ corpusDirectory, repositoryRoot });

const oracleArtifactIdentity = (
  result: Awaited<ReturnType<typeof preflightExperienceReplay>>,
  corpus?: OracleCorpusArtifactEntry,
  taskDigest?: string
): OracleCorpusArtifactIdentity => {
  const selectedDigest = taskDigest ?? corpus?.identity.task.digest;
  const task = selectedDigest
    ? result.pins.selectedTasks.find(
        (candidate) => candidate.task_digest === selectedDigest
      )
    : result.pins.selectedTasks[0];
  const image = selectedDigest
    ? result.recordedRunAttestation?.taskImages.find(
        (candidate) => candidate.taskDigest === selectedDigest
      )
    : result.recordedRunAttestation?.taskImages[0];
  if (!task || !image) {
    throw new Error(
      "Oracle corpus requires one recorded task-image attestation"
    );
  }
  return {
    model: corpus?.identity.model ?? result.config.coding_agent.id,
    reasoningEffort:
      corpus?.identity.reasoningEffort ??
      result.config.coding_agent.reasoning_effort,
    ...(corpus?.identity.sourcePathPolicy
      ? { sourcePathPolicy: corpus.identity.sourcePathPolicy }
      : {}),
    task: { name: task.name, digest: task.task_digest },
    ...(corpus
      ? "codex" in corpus.identity
        ? { codex: corpus.identity.codex }
        : { sourceAgent: corpus.identity.sourceAgent }
      : result.config.coding_agent.harness === "claude"
        ? {
            sourceAgent: {
              name: "claude-code" as const,
              version: result.config.claude_cli!.version,
              binarySha256: result.config.claude_cli!.container_sha256
            }
          }
        : { codex: { version: result.config.codex_cli.version } }),
    taskImage: {
      ...image,
      resolvedBaseImageDigests: [...image.resolvedBaseImageDigests]
    },
    sanitizer: { name: "koed-atif-sanitizer", version: "ATIF-v1.7" }
  };
};

const campaignShardEntries = (
  collection: Awaited<ReturnType<typeof inspectOracleCorpusCollection>>,
  shardTaskDigests: readonly string[]
): readonly OracleCorpusArtifactEntry[] =>
  shardTaskDigests.map((taskDigest) => {
    const entry = collection.entries.get(taskDigest);
    if (!entry)
      throw new Error(`Oracle campaign shard corpus is missing ${taskDigest}`);
    return entry;
  });

const assertCampaignCorpusIdentity = (
  entries: Iterable<OracleCorpusArtifactEntry>
): void => {
  for (const entry of entries) {
    if (
      entry.identity.sanitizer.name !== "koed-atif-sanitizer" ||
      entry.identity.sanitizer.version !== "ATIF-v1.7"
    ) {
      throw new Error(
        `Oracle campaign corpus sanitizer differs from the supported import policy for ${entry.identity.task.digest}`
      );
    }
  }
};

export * from "./artifacts.js";
export * from "./campaign-merge.js";
export * from "./command.js";
export * from "./coordinator.js";
export * from "./cost-admission.js";
export * from "./journal.js";
export * from "./local-product-adapter.js";
export * from "./oracle-corpus.js";
export * from "./oracle-corpus-artifact.js";
export * from "./oracle-corpus-collection.js";
export * from "./oracle-campaign-manifest.js";
export * from "./oracle-qualification-manifest.js";
export * from "./oracle-corpus-qualifier.js";
export * from "./preflight.js";
export * from "./recorded-preflight-runtime.js";
export * from "./replay-scheduler.js";
export * from "./runtime-options.js";
export * from "./host-platform.js";

export const runExperienceReplayCli = async (
  argv: readonly string[],
  options: {
    signal?: AbortSignal;
    processExecution?: import("./recorded-runtime.js").ExperienceReplayProcessExecution;
    environment?: Readonly<NodeJS.ProcessEnv>;
    listModels?: import("./recorded-preflight-runtime.js").RecordedPreflightRuntimeOperations["listModels"];
    containerProfileSha256?: string;
  } = {}
): Promise<unknown> => {
  options.signal?.throwIfAborted();
  const containerArguments = extractExperienceReplayContainerArguments(argv);
  const command = parseExperienceReplayCommand(containerArguments.argv);
  if (containerArguments.profilePath) {
    if (
      options.processExecution ||
      !["preflight", "run", "resume"].includes(command.name)
    )
      throw new Error(
        "Container profile is valid only for native run/preflight/resume without another execution binding"
      );
    const qualificationResume =
      command.name === "resume"
        ? await readOracleQualificationResumeIdentity(command.runDirectory)
        : null;
    const resume =
      command.name === "resume"
        ? qualificationResume
          ? {
              ...qualificationResume,
              runRoot: path.resolve(command.runDirectory)
            }
          : await readExperienceReplayResumeIdentity(command.runDirectory)
        : undefined;
    if (!resume && command.name !== "preflight" && command.name !== "run")
      throw new Error("Controlled command is invalid");
    const config =
      resume?.config ??
      (await loadExperienceReplayConfig(
        (command as Extract<typeof command, { name: "run" | "preflight" }>)
          .configPath,
        {
          coldBaseline: (
            command as Extract<typeof command, { name: "run" | "preflight" }>
          ).coldBaseline
        }
      ));
    const selected = command as Extract<
      typeof command,
      { name: "run" | "preflight" }
    >;
    const kind =
      resume?.runPlan.kind ??
      (selected.coldBaseline
        ? "cold_baseline"
        : selected.oracleCorpusQualification
          ? "oracle_corpus_qualification"
          : "oracle_seeded_repeated_study");
    if (
      ((config.coding_agent.harness ?? "codex") === "codex" ||
        kind !== "cold_baseline") &&
      (resume
        ? resume.runPlan.codexAuthMode !== "subscription"
        : !selected.codexSubscription)
    )
      throw new Error(
        "Controlled TB4 Codex coding/helpers require explicit --codex-subscription"
      );
    if (resume) {
      const profileSha256 = createHash("sha256")
        .update(await readFile(containerArguments.profilePath))
        .digest("hex");
      await assertContainerResumeBinding(resume.runRoot, profileSha256);
    }
    const controlled = await prepareExperienceReplayContainerRuntime({
      profilePath: containerArguments.profilePath,
      authDescriptorPath: containerArguments.authDescriptorPath!,
      config,
      kind,
      environment: options.environment ?? process.env,
      signal: options.signal
    });
    return withFailurePreservingCleanup(
      async () => {
        try {
          const result = await runExperienceReplayCli(containerArguments.argv, {
            ...options,
            environment: controlled.environment,
            processExecution: controlled.processExecution,
            listModels: controlled.listModels,
            containerProfileSha256: controlled.profileSha256
          });
          if (
            command.name === "run" &&
            result &&
            typeof result === "object" &&
            "runDirectory" in result &&
            typeof result.runDirectory === "string"
          )
            await writeContainerRunBinding(
              result.runDirectory,
              controlled.profileSha256
            );
          return result;
        } catch (error) {
          if (
            command.name === "run" &&
            (await readSubscriptionPause(config.output_dir))
          )
            await writeContainerRunBinding(
              config.output_dir,
              controlled.profileSha256
            );
          throw error;
        }
      },
      () => controlled.close()
    );
  }
  const environment = options.environment ?? process.env;
  if (["preflight", "run", "resume"].includes(command.name)) {
    assertExperienceReplayHostPlatform();
  }
  switch (command.name) {
    case "campaign-merge": {
      const manifest = JSON.parse(
        await readFile(command.manifestPath, "utf8")
      ) as { run_directories?: unknown };
      if (
        !Array.isArray(manifest.run_directories) ||
        manifest.run_directories.some((value) => typeof value !== "string")
      ) {
        throw new Error(
          "Campaign merge manifest requires a run_directories string array"
        );
      }
      return mergeOracleCampaignRuns({
        runDirectories: manifest.run_directories as string[],
        outputDirectory: command.outputDirectory,
        repositoryRoot: EXPERIENCE_REPLAY_REPOSITORY_ROOT
      });
    }
    case "preflight": {
      const config = await loadExperienceReplayConfig(command.configPath, {
        coldBaseline: command.coldBaseline
      });
      const oracleBrief = command.oracleBriefPath
        ? await readFile(command.oracleBriefPath, "utf8")
        : undefined;
      const oracleBriefSha256 = oracleBrief
        ? createHash("sha256").update(oracleBrief).digest("hex")
        : undefined;
      const codexAuthMode = command.codexSubscription
        ? "subscription"
        : "api_key";
      const inspectedCorpus = command.oracleRepeatedStudy
        ? await inspectOracleCorpusArtifact(
            oracleArtifactLocation(
              command.oracleCorpusPath!,
              EXPERIENCE_REPLAY_REPOSITORY_ROOT
            )
          )
        : undefined;
      const inspectedCollection = command.oracleCampaign
        ? await inspectOracleCorpusCollection({
            corpusRoot: command.oracleCorpusPath!,
            repositoryRoot: EXPERIENCE_REPLAY_REPOSITORY_ROOT
          })
        : undefined;
      const campaignDefinition = command.oracleCampaign
        ? await inspectOracleCampaignDefinition({
            manifestPath: command.oracleCampaignManifestPath!,
            repositoryRoot: EXPERIENCE_REPLAY_REPOSITORY_ROOT
          })
        : undefined;
      const qualificationManifest = command.oracleCorpusQualification
        ? await inspectOracleQualificationManifest({
            manifestPath: command.oracleQualificationManifestPath!,
            repositoryRoot: EXPERIENCE_REPLAY_REPOSITORY_ROOT
          })
        : undefined;
      if (
        inspectedCollection &&
        campaignDefinition &&
        (inspectedCollection.entries.size !==
          campaignDefinition.taskUniverseDigests.length ||
          campaignDefinition.taskUniverseDigests.some(
            (digest) => !inspectedCollection.entries.has(digest)
          ))
      ) {
        throw new Error(
          "Oracle campaign corpus collection must exactly cover the declared task universe"
        );
      }
      if (inspectedCollection)
        assertCampaignCorpusIdentity(inspectedCollection.entries.values());
      const recorded =
        config.profile === "smoke"
          ? null
          : createRecordedPreflightRuntime(
              config,
              environment,
              { listModels: options.listModels },
              codexAuthMode,
              inspectedCollection && campaignDefinition
                ? campaignShardEntries(
                    inspectedCollection,
                    campaignDefinition.shardTaskDigests
                  ).map((entry) => entry.identity.taskImage)
                : inspectedCorpus
                  ? [inspectedCorpus.identity.taskImage]
                  : undefined,
              command.coldBaseline ? "cold_baseline" : undefined
            );
      const result = await preflightExperienceReplay({
        config,
        confirmPaidRun: command.confirmPaidRun || command.codexSubscription,
        executionKind: command.coldBaseline
          ? "cold_baseline"
          : command.oracleSeededProof
            ? "oracle_seeded_product_proof"
            : command.oracleRepeatedStudy
              ? "oracle_seeded_repeated_study"
              : command.oracleCampaign
                ? "oracle_seeded_campaign"
                : command.oracleCorpusQualification
                  ? "oracle_corpus_qualification"
                  : command.productPathProof
                    ? "product_path_proof"
                    : "benchmark_profile",
        baselineRepeats: command.baselineRepeats,
        baselineTaskDigests: command.baselineTaskDigests,
        oracleBriefSha256,
        oracleCorpusManifestSha256: inspectedCorpus?.attestationSha256,
        ...(qualificationManifest
          ? { oracleCorpusManifestSha256: qualificationManifest.manifestSha256 }
          : {}),
        oracleCorpusCollectionManifestSha256:
          inspectedCollection?.manifest.manifestSha256,
        oracleCampaignDefinitionSha256: campaignDefinition?.manifestSha256,
        campaignTaskDigests: campaignDefinition?.shardTaskDigests,
        ...(qualificationManifest
          ? {
              campaignTaskDigests: qualificationManifest.tasks.map(
                (task) => task.taskDigest
              ),
              oracleQualificationMaximumAttempts:
                qualificationManifest.tasks.reduce(
                  (sum, task) => sum + task.maximumAttempts,
                  0
                )
            }
          : {}),
        campaignTaskUniverseDigests: campaignDefinition?.taskUniverseDigests,
        campaignId: campaignDefinition?.campaignId,
        campaignShardId: campaignDefinition?.shardId,
        campaignReferenceScore: campaignDefinition?.referenceScore,
        ...(command.oracleRepeats === null
          ? {}
          : { oracleRepeats: command.oracleRepeats }),
        codexAuthMode,
        requireRunnable: true,
        ...(recorded
          ? {
              recordedRunAdapters: recorded.adapters,
              productPathReady: recorded.productPathReady
            }
          : {})
      });
      if (command.oracleRepeatedStudy) {
        await loadOracleCorpusArtifact(
          oracleArtifactLocation(
            command.oracleCorpusPath!,
            EXPERIENCE_REPLAY_REPOSITORY_ROOT
          ),
          oracleArtifactIdentity(result, inspectedCorpus)
        );
      }
      if (inspectedCollection) {
        const shardTaskDigests = new Set(campaignDefinition!.shardTaskDigests);
        for (const entry of inspectedCollection.entries.values()) {
          await loadOracleCorpusArtifact(
            oracleArtifactLocation(
              inspectedCollection.directories.get(entry.identity.task.digest)!,
              EXPERIENCE_REPLAY_REPOSITORY_ROOT
            ),
            shardTaskDigests.has(entry.identity.task.digest)
              ? oracleArtifactIdentity(
                  result,
                  entry,
                  entry.identity.task.digest
                )
              : entry.identity
          );
        }
      }
      return {
        executionKind: result.runPlan.kind,
        codexAuthMode: result.runPlan.codexAuthMode,
        profile: result.config.profile,
        semanticConfigHash: result.config.semantic_config_hash,
        codingAgentAttempts: result.runPlan.codingAgentAttemptCount,
        sourceTasks: result.runPlan.sourceTaskDigests.length,
        replayTargetTasks: result.runPlan.replayTargetTaskDigests.length,
        concurrency: result.config.concurrency,
        paidCostStopUsd: result.config.paid_cost_stop_usd ?? null,
        capacity: result.capacity,
        recordedModelPathReady: result.recordedModelPathReady
      };
    }
    case "run": {
      const config = await loadExperienceReplayConfig(command.configPath, {
        coldBaseline: command.coldBaseline
      });
      const oracleBrief = command.oracleBriefPath
        ? await readFile(command.oracleBriefPath, "utf8")
        : undefined;
      const oracleBriefSha256 = oracleBrief
        ? createHash("sha256").update(oracleBrief).digest("hex")
        : undefined;
      const codexAuthMode = command.codexSubscription
        ? "subscription"
        : "api_key";
      const artifactLocation = command.oracleCorpusPath
        ? oracleArtifactLocation(
            command.oracleCorpusPath,
            EXPERIENCE_REPLAY_REPOSITORY_ROOT
          )
        : undefined;
      const inspectedCorpus = command.oracleRepeatedStudy
        ? await inspectOracleCorpusArtifact(artifactLocation!)
        : undefined;
      const inspectedCollection = command.oracleCampaign
        ? await inspectOracleCorpusCollection({
            corpusRoot: command.oracleCorpusPath!,
            repositoryRoot: EXPERIENCE_REPLAY_REPOSITORY_ROOT
          })
        : undefined;
      const campaignDefinition = command.oracleCampaign
        ? await inspectOracleCampaignDefinition({
            manifestPath: command.oracleCampaignManifestPath!,
            repositoryRoot: EXPERIENCE_REPLAY_REPOSITORY_ROOT
          })
        : undefined;
      const qualificationManifest = command.oracleCorpusQualification
        ? await inspectOracleQualificationManifest({
            manifestPath: command.oracleQualificationManifestPath!,
            repositoryRoot: EXPERIENCE_REPLAY_REPOSITORY_ROOT
          })
        : undefined;
      if (
        inspectedCollection &&
        campaignDefinition &&
        (inspectedCollection.entries.size !==
          campaignDefinition.taskUniverseDigests.length ||
          campaignDefinition.taskUniverseDigests.some(
            (digest) => !inspectedCollection.entries.has(digest)
          ))
      ) {
        throw new Error(
          "Oracle campaign corpus collection must exactly cover the declared task universe"
        );
      }
      if (inspectedCollection)
        assertCampaignCorpusIdentity(inspectedCollection.entries.values());
      const recorded =
        config.profile === "smoke"
          ? null
          : createRecordedPreflightRuntime(
              config,
              environment,
              { listModels: options.listModels },
              codexAuthMode,
              inspectedCollection && campaignDefinition
                ? campaignShardEntries(
                    inspectedCollection,
                    campaignDefinition.shardTaskDigests
                  ).map((entry) => entry.identity.taskImage)
                : inspectedCorpus
                  ? [inspectedCorpus.identity.taskImage]
                  : undefined,
              command.coldBaseline ? "cold_baseline" : undefined
            );
      const result = await preflightExperienceReplay({
        config,
        confirmPaidRun: command.confirmPaidRun || command.codexSubscription,
        executionKind: command.coldBaseline
          ? "cold_baseline"
          : command.oracleSeededProof
            ? "oracle_seeded_product_proof"
            : command.oracleRepeatedStudy
              ? "oracle_seeded_repeated_study"
              : command.oracleCampaign
                ? "oracle_seeded_campaign"
                : command.oracleCorpusQualification
                  ? "oracle_corpus_qualification"
                  : command.productPathProof
                    ? "product_path_proof"
                    : "benchmark_profile",
        baselineRepeats: command.baselineRepeats,
        baselineTaskDigests: command.baselineTaskDigests,
        oracleBriefSha256,
        oracleCorpusManifestSha256: inspectedCorpus?.attestationSha256,
        ...(qualificationManifest
          ? { oracleCorpusManifestSha256: qualificationManifest.manifestSha256 }
          : {}),
        oracleCorpusCollectionManifestSha256:
          inspectedCollection?.manifest.manifestSha256,
        oracleCampaignDefinitionSha256: campaignDefinition?.manifestSha256,
        campaignTaskDigests: campaignDefinition?.shardTaskDigests,
        ...(qualificationManifest
          ? {
              campaignTaskDigests: qualificationManifest.tasks.map(
                (task) => task.taskDigest
              ),
              oracleQualificationMaximumAttempts:
                qualificationManifest.tasks.reduce(
                  (sum, task) => sum + task.maximumAttempts,
                  0
                )
            }
          : {}),
        campaignTaskUniverseDigests: campaignDefinition?.taskUniverseDigests,
        campaignId: campaignDefinition?.campaignId,
        campaignShardId: campaignDefinition?.shardId,
        campaignReferenceScore: campaignDefinition?.referenceScore,
        ...(command.oracleRepeats === null
          ? {}
          : { oracleRepeats: command.oracleRepeats }),
        codexAuthMode,
        requireRunnable: true,
        ...(recorded
          ? {
              recordedRunAdapters: recorded.adapters,
              productPathReady: recorded.productPathReady
            }
          : {})
      });
      const oracleCorpus: OracleCorpusArtifactEntry | undefined =
        command.oracleRepeatedStudy
          ? await loadOracleCorpusArtifact(
              artifactLocation!,
              oracleArtifactIdentity(result, inspectedCorpus)
            )
          : undefined;
      const oracleCorpusCollection = inspectedCollection
        ? new Map(
            await Promise.all(
              [...inspectedCollection.entries.values()].map(
                async (entry) =>
                  [
                    entry.identity.task.digest,
                    await loadOracleCorpusArtifact(
                      oracleArtifactLocation(
                        inspectedCollection.directories.get(
                          entry.identity.task.digest
                        )!,
                        EXPERIENCE_REPLAY_REPOSITORY_ROOT
                      ),
                      campaignDefinition!.shardTaskDigests.includes(
                        entry.identity.task.digest
                      )
                        ? oracleArtifactIdentity(
                            result,
                            entry,
                            entry.identity.task.digest
                          )
                        : entry.identity
                    )
                  ] as const
              )
            )
          )
        : undefined;
      options.signal?.throwIfAborted();
      const dependencies = createCliExperienceReplayDependencies(
        config,
        environment,
        undefined,
        result.frozenTaskImages,
        codexAuthMode,
        requiresForcedMemoryAnswerProof(result.runPlan.kind),
        result.runPlan.kind,
        options.processExecution
      );
      if (qualificationManifest) {
        return qualifyOracleCorpusCollection({
          signal: options.signal,
          preflight: result,
          dependencies,
          manifest: qualificationManifest,
          corpusDirectory: command.oracleCorpusPath!
        });
      }
      return runExperienceReplay(config, {
        signal: options.signal,
        preflight: result,
        dependencies,
        ...(oracleBrief ? { oracleBrief } : {}),
        ...(oracleCorpus ? { oracleCorpusArtifactEntry: oracleCorpus } : {}),
        ...(oracleCorpusCollection
          ? { oracleCorpusArtifactEntries: oracleCorpusCollection }
          : {}),
        ...(command.oracleSeededProof && artifactLocation
          ? {
              oracleCorpusArtifactTarget: {
                location: artifactLocation,
                identity: oracleArtifactIdentity(result)
              }
            }
          : {})
      });
    }
    case "resume": {
      const qualification = await readOracleQualificationResumeIdentity(
        command.runDirectory
      );
      if (qualification) {
        await assertContainerResumeBinding(
          command.runDirectory,
          options.containerProfileSha256
        );
        await assertSubscriptionPauseResumable(command.runDirectory, {
          acknowledgeUnknownReset: command.acknowledgeUnknownQuotaReset
        });
        const recorded =
          qualification.config.profile === "smoke"
            ? null
            : createRecordedPreflightRuntime(
                qualification.config,
                environment,
                { listModels: options.listModels },
                qualification.runPlan.codexAuthMode,
                undefined,
                "oracle_corpus_qualification"
              );
        const preflight = await preflightExperienceReplay({
          config: qualification.config,
          confirmPaidRun: qualification.config.profile !== "smoke",
          executionKind: "oracle_corpus_qualification",
          oracleCorpusManifestSha256: qualification.manifest.manifestSha256,
          campaignTaskDigests: qualification.manifest.tasks.map(
            (task) => task.taskDigest
          ),
          oracleQualificationMaximumAttempts:
            qualification.manifest.tasks.reduce(
              (sum, task) => sum + task.maximumAttempts,
              0
            ),
          codexAuthMode: qualification.runPlan.codexAuthMode,
          requireRunnable: true,
          ...(recorded
            ? {
                recordedRunAdapters: recorded.adapters,
                productPathReady: recorded.productPathReady
              }
            : {})
        });
        const dependencies = createCliExperienceReplayDependencies(
          qualification.config,
          environment,
          undefined,
          preflight.frozenTaskImages,
          qualification.runPlan.codexAuthMode,
          false,
          "oracle_corpus_qualification",
          options.processExecution
        );
        return qualifyOracleCorpusCollection({
          signal: options.signal,
          preflight,
          dependencies,
          manifest: qualification.manifest,
          corpusDirectory: qualification.corpusDirectory,
          resume: true,
          acknowledgeUnknownQuotaReset: command.acknowledgeUnknownQuotaReset
        });
      }
      const identity = await readExperienceReplayResumeIdentity(
        command.runDirectory
      );
      await assertContainerResumeBinding(
        identity.runRoot,
        options.containerProfileSha256
      );
      const persistedCampaignProtocol =
        identity.runPlan.kind === "oracle_seeded_campaign"
          ? (JSON.parse(
              await readFile(
                path.join(identity.runRoot, "campaign/protocol.json"),
                "utf8"
              )
            ) as OracleCampaignProtocol)
          : undefined;
      const persistedCampaignShard =
        identity.runPlan.kind === "oracle_seeded_campaign"
          ? (JSON.parse(
              await readFile(
                path.join(identity.runRoot, "campaign/shard.json"),
                "utf8"
              )
            ) as OracleCampaignShardManifest)
          : undefined;
      const recorded =
        identity.config.profile === "smoke"
          ? null
          : createRecordedPreflightRuntime(
              identity.config,
              environment,
              { listModels: options.listModels },
              identity.runPlan.codexAuthMode,
              identity.recordedRunAttestation?.taskImages,
              identity.runPlan.kind
            );
      const result = await preflightExperienceReplay({
        config: identity.config,
        confirmPaidRun: identity.config.profile !== "smoke",
        executionKind: identity.runPlan.kind,
        ...(identity.runPlan.kind === "cold_baseline"
          ? {
              baselineTaskDigests: identity.runPlan.replayTargetTaskDigests,
              baselineRepeats: identity.runPlan.replayAttemptsPerCondition
            }
          : {}),
        oracleBriefSha256: identity.runPlan.oracleBriefSha256,
        oracleCorpusManifestSha256: identity.runPlan.oracleCorpusManifestSha256,
        oracleCorpusCollectionManifestSha256:
          identity.runPlan.oracleCorpusCollectionManifestSha256,
        oracleCampaignDefinitionSha256:
          identity.runPlan.oracleCampaignDefinitionSha256,
        campaignTaskDigests:
          identity.runPlan.kind === "oracle_seeded_campaign"
            ? identity.runPlan.replayTargetTaskDigests
            : undefined,
        campaignShardId: persistedCampaignShard?.shardId,
        persistedCampaignProtocol,
        codexAuthMode: identity.runPlan.codexAuthMode,
        requireRunnable: true,
        ...(recorded
          ? {
              recordedRunAdapters: recorded.adapters,
              productPathReady: recorded.productPathReady
            }
          : {})
      });
      options.signal?.throwIfAborted();
      const dependencies = createCliExperienceReplayDependencies(
        identity.config,
        environment,
        identity.runId,
        result.frozenTaskImages,
        identity.runPlan.codexAuthMode,
        requiresForcedMemoryAnswerProof(identity.runPlan.kind),
        identity.runPlan.kind,
        options.processExecution
      );
      const resumedCorpusLocation = oracleArtifactLocation(
        path.join(identity.runRoot, "oracle-private"),
        EXPERIENCE_REPLAY_REPOSITORY_ROOT
      );
      const inspectedResumedCorpus = identity.runPlan.oracleCorpusManifestSha256
        ? await inspectOracleCorpusArtifact(resumedCorpusLocation)
        : undefined;
      const resumedOracleCorpus = inspectedResumedCorpus
        ? await loadOracleCorpusArtifact(
            resumedCorpusLocation,
            oracleArtifactIdentity(result, inspectedResumedCorpus)
          )
        : undefined;
      const resumedOracleCorpusCollection =
        identity.runPlan.kind === "oracle_seeded_campaign"
          ? await loadPersistedOracleCorpusCollection(identity.runRoot)
          : undefined;
      return {
        reportPath: await resumeExperienceReplay(identity.runRoot, {
          acknowledgeUnknownQuotaReset: command.acknowledgeUnknownQuotaReset,
          signal: options.signal,
          preflight: result,
          dependencies,
          ...(resumedOracleCorpus
            ? { oracleCorpusArtifactEntry: resumedOracleCorpus }
            : {}),
          ...(resumedOracleCorpusCollection
            ? { oracleCorpusArtifactEntries: resumedOracleCorpusCollection }
            : {})
        })
      };
    }
    case "report":
      return { reportPath: await reportExistingRun(command.runDirectory) };
    case "sanitize":
      return {
        publicationDirectory: await sanitizeRunReport(command.runDirectory)
      };
  }
};

export const runExperienceReplayCliMain = async (
  argv: readonly string[],
  options: {
    run?: typeof runExperienceReplayCli;
    signals?: {
      on(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
      off(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
    };
    writeOutput?: (value: string) => void;
    writeError?: (value: string) => void;
  } = {}
): Promise<number> => {
  const signals = options.signals ?? process;
  const shutdown = new AbortController();
  let shutdownExitCode = 0;
  const interrupt = (signal: "SIGINT" | "SIGTERM") => {
    if (shutdown.signal.aborted) return;
    shutdownExitCode = signal === "SIGINT" ? 130 : 143;
    shutdown.abort(new Error(`Experience Replay cancelled by ${signal}`));
  };
  const onInterrupt = () => interrupt("SIGINT");
  const onTerminate = () => interrupt("SIGTERM");
  signals.on("SIGINT", onInterrupt);
  signals.on("SIGTERM", onTerminate);
  try {
    const result = await (options.run ?? runExperienceReplayCli)([...argv], {
      signal: shutdown.signal
    });
    if (shutdown.signal.aborted) return shutdownExitCode;
    (
      options.writeOutput ??
      ((value) => {
        process.stdout.write(value);
      })
    )(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = renderFailureDiagnostic(error);
    (
      options.writeError ??
      ((value) => {
        process.stderr.write(value);
      })
    )(`experience-replay: ${message}\n`);
    return shutdownExitCode || 1;
  } finally {
    signals.off("SIGINT", onInterrupt);
    signals.off("SIGTERM", onTerminate);
  }
};

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  void runExperienceReplayCliMain(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode;
  });
}
