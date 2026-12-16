import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrompt, runLcmSummary } from "@koed-labs/mcp-server";
import { withProcessExecutionBackend } from "@koed-labs/mcp-server/process-execution";
import {
  hashFile,
  hashValue,
  repositoryProvenance
} from "../benchmark/provenance.js";
import { acquireBeamRunLock } from "../beam/checkpoint.js";
import { prepareBeamContainers } from "../beam/container.js";
import { beamProductStateSchema } from "../beam/product-state.js";
import { createRecordedLcmJobRunner } from "../experience-replay/recorded-runtime-lcm.js";
import { prepareReferenceProduct } from "./product.js";
import { loadPreparedQaRun, longMemEvalSourceSessions } from "./prepared-qa.js";
import {
  assertPrivateRetrievalFile,
  resolveLongMemEvalRetrievalConfig
} from "./retrieval-config.js";
import {
  aggregateLongMemEvalRetrieval,
  parseExternalRetrievalJsonl,
  scoreLongMemEvalRetrieval,
  type LongMemEvalRetrievalScore,
  type SessionRetrievalObservation
} from "./retrieval-metrics.js";
import {
  createReferenceNativeRecorder,
  readReferenceJson as read,
  saveReferenceJson as save,
  referenceError
} from "./native-task.js";

const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const defaults = {
  resolve: resolveLongMemEvalRetrievalConfig,
  provenance: repositoryProvenance,
  containers: prepareBeamContainers,
  product: prepareReferenceProduct,
  lcm: runLcmSummary,
  backend: withProcessExecutionBackend,
  output: (text: string) => {
    process.stdout.write(text);
  }
};
export type RetrievalCliDependencies = typeof defaults;
type Row = {
  itemId: string;
  questionId: string;
  observation: SessionRetrievalObservation;
  score: LongMemEvalRetrievalScore;
  details?: unknown;
};
async function destination(directory: string): Promise<string> {
  try {
    return await realpath(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return path.join(
      await destination(path.dirname(directory)),
      path.basename(directory)
    );
  }
}
async function assertPrivate(directory: string) {
  const target = await destination(path.resolve(directory));
  // Reject any Git checkout, including a different worktree from this runner.
  for (let current = target; ; current = path.dirname(current)) {
    try {
      await realpath(path.join(current, ".git"));
      throw new Error("Keep retrieval inputs/results outside Git checkouts");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (path.dirname(current) === current) break;
  }
}
const usage =
  "benchmark longmemeval --mode retrieval --config <private.json> [--plan | --resume <run-directory>]\n";

/** Offline injection changes dependencies, never the native product query contract. */
export async function runLongMemEvalRetrievalCli(
  args: string[],
  overrides: Partial<RetrievalCliDependencies> = {}
): Promise<number> {
  const deps = { ...defaults, ...overrides };
  if (!args.length || args.includes("--help")) {
    deps.output(usage);
    return 0;
  }
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (!["--config", "--plan", "--resume"].includes(flag) || flags.has(flag))
      throw new Error(usage);
    if (flag === "--plan") flags.set(flag, true);
    else {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error(usage);
      flags.set(flag, value);
    }
  }
  if (
    typeof flags.get("--config") !== "string" ||
    (flags.has("--plan") && flags.has("--resume"))
  )
    throw new Error(usage);
  await assertPrivateRetrievalFile(flags.get("--config") as string);
  const resolved = await deps.resolve(flags.get("--config") as string);
  const { config, sources, labels } = resolved;
  await assertPrivate(config.output_directory);
  await assertPrivate(config.dataset_directory);
  if (config.backend.type === "rankings-file")
    await assertPrivateRetrievalFile(config.backend.file);
  const source =
    config.backend.type === "koed-api"
      ? await deps.provenance(repositoryRoot)
      : null;
  if (
    source &&
    (!resolved.runtime ||
      resolved.runtime.source.repository_commit !== source.repository_commit ||
      resolved.runtime.source.repository_fingerprint !==
        source.source_fingerprint ||
      resolved.runtime.source.execution_fingerprint !==
        source.execution_fingerprint)
  )
    throw new Error(
      "Native runtime source/build fingerprint does not match current checkout"
    );
  const evaluator: Record<string, string> = {};
  const extension = path.extname(fileURLToPath(import.meta.url));
  for (const module of [
    "retrieval-cli",
    "retrieval-metrics",
    "retrieval-config",
    "prepared-qa"
  ])
    evaluator[module] = await hashFile(
      fileURLToPath(new URL(`./${module}${extension}`, import.meta.url))
    );
  const preparedQa =
    config.backend.type === "koed-api" && config.backend.prepared_qa_run
      ? await loadPreparedQaRun({
          directory: config.backend.prepared_qa_run,
          source,
          runtime: resolved.runtime,
          services: resolved.services,
          lcm: config.backend.lcm,
          histories: sources.map((item) => ({
            id: item.item_id,
            sourceSessions: longMemEvalSourceSessions(item)
          }))
        })
      : undefined;
  const setup = {
    ...resolved.setup,
    source,
    evaluator,
    ...(preparedQa ? { preparedQa: preparedQa.evidence } : {})
  };
  const setupHash = hashValue(setup);
  if (flags.has("--plan")) {
    deps.output(
      JSON.stringify({
        setupHash,
        setup,
        expected: sources.length,
        startsModels: false
      }) + "\n"
    );
    return 0;
  }
  const resume = flags.get("--resume");
  const directory =
    typeof resume === "string"
      ? path.resolve(resume)
      : path.join(
          config.output_directory,
          `longmemeval-retrieval-${Date.now()}-${randomBytes(4).toString("hex")}`
        );
  await assertPrivate(directory);
  await mkdir(config.output_directory, { recursive: true, mode: 0o700 });
  await mkdir(directory, {
    recursive: typeof resume === "string",
    mode: 0o700
  });
  const release = await acquireBeamRunLock(directory);
  try {
    const manifestFile = path.join(directory, "retrieval-run.json");
    const previous = await read(manifestFile);
    if (typeof resume === "string" && !previous)
      throw new Error("No retrieval run to resume");
    if (
      previous &&
      (previous.schemaVersion !== "koed-retrieval-run-v1" ||
        previous.setupHash !== setupHash)
    )
      throw new Error("Resume requires unchanged retrieval setup");
    const prior = await read(path.join(directory, "retrieval-report.json"));
    const runId = previous?.runId ?? path.basename(directory);
    const rows = (prior?.rows ?? []) as Row[];
    if (
      prior &&
      (prior.setupHash !== setupHash ||
        prior.runId !== runId ||
        !Array.isArray(prior.rows))
    )
      throw new Error("Retrieval checkpoint mismatch");
    if (
      new Set(rows.map((row) => row.itemId)).size !== rows.length ||
      rows.some(
        (row) =>
          !sources.some((item) => item.item_id === row.itemId) ||
          labels.find((label) => label.itemId === row.itemId)?.question_id !==
            row.questionId
      )
    )
      throw new Error("Invalid retrieval checkpoint identities");
    for (const row of rows) {
      const item = sources.find((item) => item.item_id === row.itemId)!;
      const label = labels.find((label) => label.itemId === row.itemId)!;
      if (
        hashValue(row.score) !==
        hashValue(
          scoreLongMemEvalRetrieval(
            {
              questionId: label.question_id,
              corpusSessionIds: item.haystack_session_ids,
              requiredSessionIds: label.answer_session_ids,
              observation: row.observation
            },
            config.ks
          )
        )
      )
        throw new Error("Retrieval checkpoint score mismatch");
    }
    let ignoredOutsideSelected = Number(prior?.ignoredOutsideSelected ?? 0);
    let cleanup: unknown = prior?.cleanup ?? null;
    let executionIntegrity: { status: "valid" | "invalid"; reason?: string } =
      (prior?.executionIntegrity as {
        status: "valid" | "invalid";
        reason?: string;
      }) ?? { status: "valid" };
    const manifest = {
      schemaVersion: "koed-retrieval-run-v1",
      runId,
      setupHash,
      setup,
      firstStartedAt: previous?.firstStartedAt ?? new Date().toISOString()
    };
    const report = async (status: string) => {
      const calls = [];
      try {
        for (const file of await readdir(path.join(directory, "calls")))
          if (file.endsWith(".json")) {
            const call = await read(path.join(directory, "calls", file));
            if (call) {
              const metadata = { ...call };
              delete metadata.result;
              calls.push(metadata);
            }
          }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const summary = aggregateLongMemEvalRetrieval(
        sources.map((item) => {
          const recorded = rows.find((row) => row.itemId === item.item_id);
          if (recorded) return recorded.score;
          const label = labels.find((label) => label.itemId === item.item_id)!;
          return scoreLongMemEvalRetrieval(
            {
              questionId: label.question_id,
              corpusSessionIds: item.haystack_session_ids,
              requiredSessionIds: label.answer_session_ids,
              observation: {
                status: "unavailable",
                reason: "Selected question not yet observed"
              }
            },
            config.ks
          );
        }),
        config.ks
      );
      await save(path.join(directory, "retrieval-report.json"), {
        schemaVersion: "koed-retrieval-report-v1",
        runId,
        setupHash,
        status,
        rows,
        ignoredOutsideSelected,
        executionIntegrity,
        summary:
          executionIntegrity.status === "invalid"
            ? { ...summary, overall: null, completedOnly: null }
            : summary,
        usage: {
          calls,
          tokens: null,
          cost: null,
          billing: "Unknown is not zero"
        },
        cleanup
      });
    };
    const progress = (phase: string, extra: Record<string, unknown> = {}) =>
      deps.output(
        JSON.stringify({
          phase,
          runDirectory: directory,
          recorded: rows.length,
          expected: sources.length,
          ...extra
        }) + "\n"
      );
    const append = async (
      itemId: string,
      observation: SessionRetrievalObservation,
      details?: unknown
    ) => {
      const item = sources.find((item) => item.item_id === itemId)!;
      const label = labels.find((label) => label.itemId === itemId)!;
      let score: LongMemEvalRetrievalScore;
      try {
        score = scoreLongMemEvalRetrieval(
          {
            questionId: label.question_id,
            corpusSessionIds: item.haystack_session_ids,
            requiredSessionIds: label.answer_session_ids,
            observation
          },
          config.ks
        );
      } catch (error) {
        observation = {
          status: "failed",
          reason: referenceError(error).message
        };
        score = { questionId: label.question_id, ...observation };
      }
      rows.push({
        itemId,
        questionId: label.question_id,
        observation,
        score,
        ...(details === undefined ? {} : { details })
      });
      await report("partial");
      progress("question-recorded", { itemId, status: score.status });
    };
    if (previous?.status === "completed") {
      if (
        executionIntegrity.status === "invalid" ||
        rows.length !== sources.length ||
        rows.some((row) => !["scored", "excluded"].includes(row.score.status))
      )
        throw new Error("Completed retrieval run lacks coverage");
      progress("already-completed");
      return 0;
    }
    await save(manifestFile, { ...manifest, status: "running" });
    await save(path.join(directory, "resolved-config.private.json"), config);
    let terminalError: unknown;
    let containers:
      | Awaited<ReturnType<typeof prepareBeamContainers>>
      | undefined;
    let interrupted = false;
    const stop = () => {
      interrupted = true;
      void containers?.close();
    };
    const checkInterrupted = () => {
      if (interrupted) throw new Error("Retrieval interrupted");
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
      for (const item of sources)
        if (
          !rows.some((row) => row.itemId === item.item_id) &&
          labels.find((label) => label.itemId === item.item_id)!.abstention
        )
          await append(item.item_id, {
            status: "unavailable",
            reason: "Abstention excluded without query"
          });
      if (config.backend.type === "rankings-file") {
        progress("rankings-import-starting");
        const rankingsFile = await assertPrivateRetrievalFile(
          config.backend.file
        );
        const rankingsBytes = await readFile(rankingsFile);
        if (
          createHash("sha256").update(rankingsBytes).digest("hex") !==
          config.backend.sha256
        )
          throw new Error("Rankings changed after configuration resolution");
        const imported = parseExternalRetrievalJsonl(
          rankingsBytes.toString("utf8"),
          {
            source: config.backend.format,
            granularity: config.backend.granularity
          }
        );
        const ids = new Set(labels.map((label) => label.question_id));
        ignoredOutsideSelected = imported.filter(
          (row) => !ids.has(row.questionId)
        ).length;
        for (const item of sources) {
          checkInterrupted();
          if (rows.some((row) => row.itemId === item.item_id)) continue;
          const label = labels.find((label) => label.itemId === item.item_id)!;
          await append(
            item.item_id,
            imported.find((row) => row.questionId === label.question_id)
              ?.observation ?? {
              status: "unavailable",
              reason: "Selected question missing from rankings file"
            }
          );
        }
      } else if (rows.length < sources.length) {
        const native = config.backend;
        if (!resolved.runtime || !resolved.services)
          throw new Error("Missing native runtime");
        const runtime = resolved.runtime;
        const executionDirectory = path.join(
          directory,
          `execution-${Date.now()}-${randomBytes(4).toString("hex")}`
        );
        await mkdir(executionDirectory, { mode: 0o700 });
        progress("services-starting");
        containers = await deps.containers({
          jobId: "longmemeval-retrieval",
          directory: executionDirectory,
          runtimeManifest: runtime,
          serviceProfile: resolved.services,
          authDescriptor: native.auth_descriptor,
          authGrant: native.auth_grant,
          planId: hashValue({ runId, setupHash })
        });
        const encryptionFile = path.join(
          directory,
          "encryption-key.private.json"
        );
        const encryption = (await read(encryptionFile)) ?? {
          key: preparedQa?.key ?? randomBytes(32).toString("base64")
        };
        if (typeof encryption.key !== "string")
          throw new Error("Invalid database encryption key");
        if (preparedQa && encryption.key !== preparedQa.key)
          throw new Error(
            "Prepared QA encryption key differs from retrieval checkpoint"
          );
        await save(encryptionFile, encryption);
        const environment = {
          ...containers.services.hostEnvironment,
          KOED_HOME: path.join(executionDirectory, "koed-home"),
          API_TOKEN_PEPPER: randomBytes(32).toString("hex"),
          API_DATA_ENCRYPTION_KEY: encryption.key,
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          KOED_DEPENDENCY_MODE: "external",
          KOED_RUNTIME_MODE: "external",
          KOED_DEPLOYMENT_PROFILE: "personal_self_hosted",
          WORK_QUEUE_BACKEND: "local",
          CACHE_STORE: "memory",
          RATE_LIMIT_STORE: "memory",
          MEMORY_CODEX_APP_SERVER_BINARY: runtime.binaries.codex.path,
          MEMORY_LCM_SUMMARY_MODEL: native.lcm.model,
          MEMORY_LCM_SUMMARY_REASONING_EFFORT: native.lcm.reasoning,
          MEMORY_LCM_SUMMARY_MAX_ATTEMPTS: "2",
          KOED_EMBEDDING_MODEL_SHA256:
            resolved.services.embedding.model_artifact_sha256
        };
        const record = createReferenceNativeRecorder({
          directory,
          setupHash,
          checkInterrupted,
          progress
        });
        await deps.backend(containers.backend, async () => {
          for (const item of sources) {
            checkInterrupted();
            if (rows.some((row) => row.itemId === item.item_id)) continue;
            const historyDirectory = path.join(
              directory,
              "histories",
              hashValue(item.item_id)
            );
            await mkdir(historyDirectory, { recursive: true, mode: 0o700 });
            const sourceSessions = longMemEvalSourceSessions(item);
            let product:
              | Awaited<ReturnType<typeof prepareReferenceProduct>>
              | undefined;
            try {
              progress("memory-preparation-starting", { itemId: item.item_id });
              const importedPreparation = preparedQa?.histories[item.item_id];
              const state =
                importedPreparation?.state ??
                (await read(
                  path.join(historyDirectory, "prepared-state.private.json")
                ));
              const dump = await read(
                path.join(historyDirectory, "prepared-database.json")
              );
              const admission = path.join(
                historyDirectory,
                "preparation-attempt.json"
              );
              const dumpFile =
                importedPreparation?.dumpFile ??
                path.join(historyDirectory, "prepared-memory.dump");
              if (
                state &&
                !importedPreparation &&
                (!dump ||
                  dump.setupHash !== setupHash ||
                  dump.historySha256 !== hashValue(sourceSessions) ||
                  (await hashFile(dumpFile)) !== dump.sha256)
              )
                throw new Error("Prepared database changed or missing");
              if (!state && (await read(admission)))
                throw new Error(
                  "Unresolved preparation attempt; automatic LCM replay prohibited"
                );
              if (!state)
                await save(admission, { setupHash, status: "pending" });
              product = await deps.product({
                directory: historyDirectory,
                environment,
                sourceSessions,
                ...(state
                  ? {
                      restore: {
                        state: beamProductStateSchema.parse(state),
                        restoreDatabase: async (url: string) => {
                          if (
                            importedPreparation &&
                            (await hashFile(dumpFile)) !==
                              importedPreparation.dumpSha256
                          )
                            throw new Error(
                              "Prepared QA dump changed after validation"
                            );
                          await containers!.restoreDatabase(url, dumpFile);
                        }
                      }
                    }
                  : {}),
                runtimeDependencies: {
                  runLcmJobs: importedPreparation
                    ? () =>
                        Promise.reject(
                          new Error(
                            "Prepared QA reuse prohibits fresh LCM preparation"
                          )
                        )
                    : createRecordedLcmJobRunner({
                        environment,
                        config: {
                          lcm_summary: {
                            model: {
                              id: native.lcm.model,
                              reasoning_effort: native.lcm.reasoning
                            },
                            prompt_version: loadPrompt("lcm-summary-leaf", {
                              env: environment
                            }).version,
                            output_schema_version: "lcm-semantic-summary-v1"
                          },
                          timeouts: {
                            preparation_seconds:
                              native.preparation_timeout_seconds
                          },
                          admission: { max_input_tokens_per_call: 128000 }
                        },
                        runner: (prompt, worker, timeout) =>
                          record({
                            role: "lcm",
                            cache: false,
                            prompt,
                            profile: native.lcm,
                            context: item.item_id,
                            run: () => deps.lcm(prompt, worker, timeout)
                          })
                      })
                }
              });
              if (!state) {
                await containers!.dumpDatabase(product.databaseUrl, dumpFile);
                await save(
                  path.join(historyDirectory, "prepared-database.json"),
                  {
                    setupHash,
                    historySha256: hashValue(sourceSessions),
                    sha256: await hashFile(dumpFile)
                  }
                );
                await save(
                  path.join(historyDirectory, "prepared-state.private.json"),
                  product.state
                );
                await save(admission, { setupHash, status: "completed" });
              }
              await save(
                path.join(historyDirectory, "preparation.json"),
                product.preparation
              );
              checkInterrupted();
              progress("retrieval-starting", { itemId: item.item_id });
              const retrieval = await product.retrieveSourceSessions(
                item.question,
                { candidateLimit: 50 }
              );
              await append(
                item.item_id,
                retrieval.status === "available"
                  ? {
                      status: "available",
                      rankedSessionIds: retrieval.sourceSessionIds,
                      candidateCount: null,
                      truncation: { limit: 50, truncated: null }
                    }
                  : {
                      status: "unavailable",
                      reason: retrieval.reason ?? "Native retrieval unavailable"
                    },
                {
                  retrieval,
                  returnedTextBytes: retrieval.returnedTextBytes,
                  tokens: null
                }
              );
            } catch (error) {
              await append(item.item_id, {
                status: "failed",
                reason: referenceError(error).message
              });
            } finally {
              await product?.close();
            }
          }
        });
        try {
          if (
            hashValue(await deps.provenance(repositoryRoot)) !==
            hashValue(source)
          )
            throw new Error("Source changed during retrieval run");
        } catch (error) {
          executionIntegrity = {
            status: "invalid",
            reason:
              "Source/build fingerprint changed or could not be verified at run end"
          };
          throw error;
        }
      }
      if (
        executionIntegrity.status === "invalid" ||
        rows.length !== sources.length ||
        rows.some((row) => ["unavailable", "failed"].includes(row.score.status))
      )
        throw new Error(
          "Retrieval coverage incomplete; recorded failures are not automatically retried"
        );
      checkInterrupted();
    } catch (error) {
      terminalError = error;
    } finally {
      try {
        cleanup = (await containers?.close()) ?? cleanup;
      } catch (error) {
        terminalError ??= error;
      }
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
    // Service failure still produces explicit outcomes for every selected item.
    for (const item of sources)
      if (!rows.some((row) => row.itemId === item.item_id))
        await append(item.item_id, {
          status: "unavailable",
          reason: "Run stopped before retrieval observation"
        });
    await report(terminalError ? "partial" : "completed");
    await save(manifestFile, {
      ...manifest,
      executionIntegrity,
      status: terminalError ? "failed" : "completed",
      endedAt: new Date().toISOString(),
      ...(terminalError ? { diagnostics: referenceError(terminalError) } : {})
    });
    progress(terminalError ? "failed" : "completed");
    return terminalError ? 1 : 0;
  } finally {
    await release();
  }
}
