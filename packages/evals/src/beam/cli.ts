import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { loadPrompt, runCodexAppServerJsonTask } from "@koed-labs/mcp-server";
import { withProcessExecutionBackend } from "@koed-labs/mcp-server/process-execution";
import type {
  ProcessExecutionHandle,
  ProcessExecutionBackend
} from "@koed-labs/mcp-server/process-execution";
import {
  hashFile,
  hashValue,
  repositoryProvenance
} from "../benchmark/provenance.js";
import { createRecordedLcmJobRunner } from "../experience-replay/recorded-runtime-lcm.js";
import { referenceCompactionTelemetry } from "../reference-memory/native-task.js";
import { resolveBeamConfig } from "./config.js";
import { prepareBeamContainers } from "./container.js";
import {
  prepareBeamProduct,
  BeamMemoryAnswerFallbackError
} from "./product.js";
import { beamProductStateSchema } from "./product-state.js";
import { scoreBeamAnswer } from "./scoring.js";
import {
  acquireBeamRunLock,
  appendBeamAttempt,
  validateBeamResumeReport
} from "./checkpoint.js";
import { buildBeamUsageReport } from "./metrics.js";
import {
  benchmarkMemoryAnswerPresentation,
  presentBenchmarkMemoryAnswer
} from "../benchmark/memory-answer-presentation.js";

const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const usage =
  "benchmark beam --config <private.json> [--plan | --resume <run-directory>]\n";
type JsonRecord = Record<string, unknown>;
const read = async (file: string): Promise<JsonRecord> =>
  JSON.parse(await readFile(file, "utf8")) as JsonRecord;
async function save(file: string, value: unknown) {
  const temporary = `${file}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", {
    mode: 0o600
  });
  await rename(temporary, file);
}
async function optional(file: string): Promise<JsonRecord | undefined> {
  try {
    return await read(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
function readerPrompt(context: string, question: string) {
  return `You are an assistant that MUST answer questions using ONLY the information provided in the context below.\u0020

STRICT INSTRUCTIONS:
1. Answer ONLY based on the provided context
2. Do NOT use your internal knowledge

CONTEXT:
${context}

QUESTION:
${question}

ANSWER REQUIREMENTS:
- Be direct and concise
- Only output the answer to the question without any explanation\u0020

RESPONSE:
`;
}
export const beamReaderPrompt = readerPrompt;

function normalizedUsage(value: unknown) {
  const record = (v: unknown): JsonRecord =>
    v && typeof v === "object" ? (v as JsonRecord) : {};
  const raw = record(value);
  const selected = record(raw.total ?? raw.last ?? raw);
  const valid = (v: unknown): number | null =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
  return {
    input: valid(selected.inputTokens),
    cached: valid(selected.cachedInputTokens),
    output: valid(selected.outputTokens),
    reasoning: valid(selected.reasoningOutputTokens)
  };
}
export { normalizedUsage as beamNativeUsage };

export async function runBeamCli(args: string[]): Promise<number> {
  if (args.length === 0 || args.includes("--help")) {
    process.stdout.write(usage);
    return 0;
  }
  const options = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (!["--config", "--plan", "--resume"].includes(key) || options.has(key))
      throw new Error("Use " + usage);
    if (key === "--plan") options.set(key, true);
    else {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error("Use " + usage);
      options.set(key, value);
    }
  }
  if (
    typeof options.get("--config") !== "string" ||
    (options.has("--plan") && options.has("--resume"))
  )
    throw new Error("Use " + usage);
  const resolved = await resolveBeamConfig(options.get("--config") as string);
  const { config, dataset, runtime } = resolved;
  const relativeOutput = path.relative(repositoryRoot, config.output_directory);
  if (
    !relativeOutput.startsWith(`..${path.sep}`) &&
    relativeOutput !== ".." &&
    !path.isAbsolute(relativeOutput)
  )
    throw new Error("Keep BEAM results outside the source repository");
  const source = await repositoryProvenance(repositoryRoot);
  const compatibility = resolved.setup.preparationOrigin?.compatibility as
    | { currentSource?: unknown }
    | undefined;
  if (
    compatibility &&
    hashValue(compatibility.currentSource) !== hashValue(source)
  )
    throw new Error("Reviewed continuation controller source changed");
  const setup = {
    ...resolved.setup,
    memoryAnswerPresentation: benchmarkMemoryAnswerPresentation,
    source,
    readerPromptSha256: hashValue(readerPrompt("<context>", "<question>"))
  };
  const setupHash = hashValue(setup);
  const questions = dataset.questions
    .filter((q) => !config.question_ids || config.question_ids.includes(q.id))
    .slice(0, config.question_limit);
  const selectedIds = questions.flatMap((q) =>
    config.arms.map((arm) => `${q.id}-${arm}`)
  );
  if (config.exclude_outcomes.some((row) => !selectedIds.includes(row.id)))
    throw new Error("Excluded outcome is outside the selected cohort");
  const excludedIds = new Set(config.exclude_outcomes.map((row) => row.id));
  const expected = selectedIds.length - excludedIds.size;
  if (options.has("--plan")) {
    process.stdout.write(
      JSON.stringify(
        {
          setupHash,
          setup,
          questions: questions.length,
          arms: config.arms,
          expected,
          startsModels: false
        },
        null,
        2
      ) + "\n"
    );
    return 0;
  }
  const resume = options.get("--resume");
  const directory =
    typeof resume === "string"
      ? path.resolve(resume)
      : path.join(
          config.output_directory,
          `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}`
        );
  await mkdir(directory, {
    recursive: typeof resume === "string",
    mode: 0o700
  });
  const releaseRunLock = await acquireBeamRunLock(directory);
  try {
    await mkdir(path.join(directory, "calls"), {
      recursive: true,
      mode: 0o700
    });
    const manifestFile = path.join(directory, "beam-run.json");
    const previous = await optional(manifestFile);
    if (
      previous &&
      (previous.setupHash !== setupHash || previous.status === "completed")
    )
      throw new Error(
        "Resume requires unchanged setup/source and an unfinished run"
      );
    if (typeof resume === "string" && !previous)
      throw new Error("No BEAM run manifest to resume");
    const runId =
      typeof previous?.runId === "string"
        ? previous.runId
        : path.basename(directory);
    const priorReport = await optional(
      path.join(directory, "native-report.json")
    );
    const expectedIds = selectedIds.filter((id) => !excludedIds.has(id));
    const rows: JsonRecord[] = priorReport
      ? validateBeamResumeReport(priorReport, runId, setupHash, expectedIds)
      : [];
    if (previous) await appendBeamAttempt(directory, previous);
    const manifest = {
      schemaVersion: "koed-beam-pilot-run-v1",
      runId,
      status: "running",
      firstStartedAt:
        previous?.firstStartedAt ??
        previous?.startedAt ??
        new Date().toISOString(),
      startedAt: new Date().toISOString(),
      setupHash,
      setup,
      reportPath: "native-report.json"
    };
    await save(manifestFile, manifest);
    await save(path.join(directory, "resolved-config.json"), config);
    const progress = (phase: string, extra: JsonRecord = {}) =>
      process.stdout.write(
        JSON.stringify({
          at: new Date().toISOString(),
          phase,
          completed: rows.length,
          expected,
          activeNativeLimit: 1,
          runDirectory: directory,
          ...extra
        }) + "\n"
      );
    let containers:
      | Awaited<ReturnType<typeof prepareBeamContainers>>
      | undefined;
    let product: Awaited<ReturnType<typeof prepareBeamProduct>> | undefined;
    let activeHelperOutcomeId: string | undefined;
    let preparation: unknown = null;
    let cleanup: unknown = null;
    let terminalError: unknown;
    let interrupted: NodeJS.Signals | undefined;
    const activeNative = new Set<ProcessExecutionHandle>();
    const onSignal = (signal: NodeJS.Signals) => {
      interrupted = signal;
      void Promise.allSettled(
        [...activeNative].map((handle) => handle.close())
      );
    };
    const onInterrupt = () => onSignal("SIGINT");
    const onTerminate = () => onSignal("SIGTERM");
    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onTerminate);
    const checkInterrupted = () => {
      if (interrupted) throw new Error(`BEAM interrupted by ${interrupted}`);
    };
    const allCalls: JsonRecord[] =
      ((await optional(path.join(directory, "usage-ledger.json")))?.calls as
        | JsonRecord[]
        | undefined) ?? [];
    const report = async (status: "partial" | "completed") => {
      const categories = Object.fromEntries(
        config.arms.map((arm) => [
          arm,
          Object.fromEntries(
            [...new Set(questions.map((q) => q.category))].map((category) => {
              const matches = rows.filter(
                (r) => r.arm === arm && r.category === category
              );
              const scores = matches
                .map((r) => (r.score as JsonRecord)?.score)
                .filter(
                  (v): v is number =>
                    typeof v === "number" && Number.isFinite(v)
                );
              return [
                category,
                {
                  observed: matches.length,
                  scored: scores.length,
                  mean: scores.length
                    ? scores.reduce((a, b) => a + b, 0) / scores.length
                    : null
                }
              ];
            })
          )
        ])
      );
      const usage = await buildBeamUsageReport(directory, config.pricing);
      await save(path.join(directory, "usage-report.json"), usage);
      await save(path.join(directory, "native-report.json"), {
        schemaVersion: "koed-beam-pilot-report-v1",
        runId,
        setupHash,
        status,
        generatedAt: new Date().toISOString(),
        setup,
        preparation,
        rows,
        usage,
        summary: {
          selectedOutcomes: selectedIds.length,
          excludedOutcomes: config.exclude_outcomes,
          expected,
          completed: rows.length,
          byArmAndAbility: categories,
          confidenceIntervals: null,
          confidenceIntervalReason: "only one independent history",
          aggregateOverallScore: null
        },
        cleanup
      });
    };
    try {
      progress("services-starting");
      const executionDirectory = path.join(
        directory,
        `execution-${Date.now()}-${randomBytes(4).toString("hex")}`
      );
      await mkdir(executionDirectory, { mode: 0o700 });
      containers = await prepareBeamContainers({
        directory: executionDirectory,
        runtimeManifest: runtime,
        serviceProfile: resolved.services,
        authDescriptor: config.auth_descriptor,
        authGrant: config.auth_grant,
        planId: hashValue({ runId, setupHash })
      });
      checkInterrupted();
      const nativeBackend: ProcessExecutionBackend = {
        isolation: containers.backend.isolation,
        acquire: containers.backend.acquire?.bind(containers.backend),
        spawn(request) {
          checkInterrupted();
          const handle = containers!.backend.spawn(request);
          activeNative.add(handle);
          void handle.terminal.then(
            () => activeNative.delete(handle),
            () => activeNative.delete(handle)
          );
          return handle;
        }
      };
      const encryptionFile = path.join(
        directory,
        "encryption-key.private.json"
      );
      const encryption = (await optional(encryptionFile)) ??
        (config.prepared_from
          ? await read(
              path.join(config.prepared_from, "encryption-key.private.json")
            )
          : undefined) ?? {
          key: randomBytes(32).toString("base64")
        };
      if (typeof encryption.key !== "string")
        throw new Error("Invalid private prepared database encryption key");
      await save(encryptionFile, encryption);
      const environment: NodeJS.ProcessEnv = {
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
        MEMORY_ANSWER_EVIDENCE_DELIVERY:
          config.evidence_delivery ?? "progressive",
        MEMORY_ANSWER_MODEL: config.helper.model,
        MEMORY_ANSWER_REASONING_EFFORT: config.helper.reasoning,
        MEMORY_ANSWER_HARD_TIMEOUT_MS: String(config.timeout_seconds * 1000),
        MEMORY_ANSWER_MAX_ATTEMPTS: "2",
        MEMORY_LCM_SUMMARY_MODEL: config.lcm.model,
        MEMORY_LCM_SUMMARY_REASONING_EFFORT: config.lcm.reasoning,
        MEMORY_LCM_SUMMARY_MAX_ATTEMPTS: "2",
        KOED_EMBEDDING_MODEL_SHA256:
          resolved.services.embedding.model_artifact_sha256
      };
      const call = async (
        role: string,
        prompt: string,
        profile: typeof config.reader,
        context: string
      ) => {
        const key = hashValue({ role, prompt, profile, context, setupHash });
        const file = path.join(directory, "calls", `${key}.json`);
        const cached = await optional(file);
        if (cached?.status === "completed")
          return cached.result as Awaited<
            ReturnType<typeof runCodexAppServerJsonTask>
          >;
        const start = performance.now();
        checkInterrupted();
        progress("model-starting", { role, context });
        try {
          const result = await runCodexAppServerJsonTask(
            prompt,
            {
              processExecutionBackend: nativeBackend,
              appServerBinary: runtime.binaries.codex.path,
              model: profile.model,
              reasoningEffort: profile.reasoning,
              cwd: "/role/work",
              env: {},
              clientName: "koed-beam-benchmark",
              baseInstructions: "You are an assistant.",
              developerInstructions: ""
            },
            config.timeout_seconds * 1000
          );
          const safe = {
            text: result.text,
            model: result.model,
            tokenUsage: result.tokenUsage,
            processMetrics: result.processMetrics,
            compaction: referenceCompactionTelemetry(
              result.rawEvents,
              result.tokenUsage
            )
          };
          await save(file, {
            status: "completed",
            role,
            context,
            promptSha256: hashValue(prompt),
            profile,
            result: safe,
            latencyMs: performance.now() - start
          });
          allCalls.push({
            id: key,
            role,
            context,
            model: result.model,
            usage: normalizedUsage(result.tokenUsage),
            compaction: safe.compaction,
            latencyMs: performance.now() - start
          });
          await save(path.join(directory, "usage-ledger.json"), {
            calls: allCalls,
            pricing: config.pricing ?? null,
            billing:
              "native subscription; estimates are not subscription charges"
          });
          return safe;
        } catch (error) {
          await save(
            path.join(directory, "calls", `${key}-failure-${Date.now()}.json`),
            {
              status: "failed",
              role,
              context,
              profile,
              errorClass: error instanceof Error ? error.name : "unknown",
              errorSha256: hashValue(String(error)),
              tokenUsage: (error as { tokenUsage?: unknown })?.tokenUsage,
              latencyMs: performance.now() - start
            }
          );
          throw error;
        }
      };
      await withProcessExecutionBackend(nativeBackend, async () => {
        if (config.arms.includes("koed")) {
          progress("memory-preparation-starting");
          const ownState = await optional(
            path.join(directory, "prepared-state.private.json")
          );
          const preparationDirectory = ownState
            ? directory
            : (config.prepared_from ?? directory);
          const savedState =
            ownState ??
            (await optional(
              path.join(preparationDirectory, "prepared-state.private.json")
            ));
          const savedDump = await optional(
            path.join(preparationDirectory, "prepared-database.json")
          );
          if (
            savedState &&
            (!savedDump ||
              (preparationDirectory === directory &&
                savedDump.setupHash !== setupHash) ||
              (await hashFile(
                path.join(preparationDirectory, "prepared-memory.dump")
              )) !== savedDump.sha256)
          )
            throw new Error("Prepared database snapshot is missing or changed");
          const start = performance.now();
          product = await prepareBeamProduct({
            directory,
            environment,
            history: dataset.history,
            ...(savedState
              ? {
                  restore: {
                    state: beamProductStateSchema.parse(savedState),
                    restoreDatabase: (url: string) =>
                      containers!.restoreDatabase(
                        url,
                        path.join(preparationDirectory, "prepared-memory.dump")
                      )
                  }
                }
              : {}),
            runtimeDependencies: {
              onMemoryAnswer: async (result) => {
                if (!activeHelperOutcomeId)
                  throw new Error(
                    "Memory Answer has no active benchmark outcome"
                  );
                await save(
                  path.join(
                    directory,
                    "calls",
                    `${activeHelperOutcomeId}-memory.json`
                  ),
                  presentBenchmarkMemoryAnswer(result)
                );
              },
              runLcmJobs: createRecordedLcmJobRunner({
                environment,
                config: {
                  lcm_summary: {
                    model: {
                      id: config.lcm.model,
                      reasoning_effort: config.lcm.reasoning
                    },
                    prompt_version: loadPrompt("lcm-summary-leaf", {
                      env: environment
                    }).version,
                    output_schema_version: "lcm-semantic-summary-v1"
                  },
                  timeouts: {
                    preparation_seconds: config.preparation_timeout_seconds
                  },
                  admission: { max_input_tokens_per_call: 128_000 }
                }
              })
            }
          });
          preparation = {
            ...(preparationDirectory === directory
              ? product.preparation
              : {
                  restoredFromExternal: preparationDirectory,
                  inheritedPreparation: product.preparation,
                  newLcmModelCalls: 0
                }),
            wallTimeMs: performance.now() - start,
            restored: !!savedState
          };
          if (!savedState) {
            await containers!.dumpDatabase(
              product.databaseUrl,
              path.join(directory, "prepared-memory.dump")
            );
            await save(path.join(directory, "prepared-database.json"), {
              sha256: await hashFile(
                path.join(directory, "prepared-memory.dump")
              ),
              setupHash
            });
            await save(
              path.join(directory, "prepared-state.private.json"),
              product.state
            );
          }
          await save(path.join(directory, "preparation.json"), preparation);
          progress("memory-prepared", { restored: !!savedState });
        }
        for (const question of questions) {
          for (const arm of config.arms) {
            checkInterrupted();
            const id = `${question.id}-${arm}`;
            if (excludedIds.has(id)) continue;
            if (rows.some((row) => row.id === id)) continue;
            const start = performance.now();
            let context = "";
            let memory: unknown;
            if (arm === "full-history")
              context = dataset.history
                .map((m) => `${m.role}: ${m.content}`)
                .join("\n\n");
            if (arm === "koed") {
              progress("memory-answer-starting", { questionId: question.id });
              const helperFile = path.join(
                directory,
                "calls",
                `${id}-memory.json`
              );
              const existing = await optional(helperFile);
              let answer = existing;
              if (!answer) {
                activeHelperOutcomeId = id;
                try {
                  answer = await product!.answer(question.question);
                } catch (error) {
                  if (!(error instanceof BeamMemoryAnswerFallbackError))
                    throw error;
                  answer = presentBenchmarkMemoryAnswer(error.diagnostics);
                } finally {
                  activeHelperOutcomeId = undefined;
                }
              }
              if (!existing) await save(helperFile, answer);
              context = String(answer.text);
              memory = answer;
            }
            const candidate = await call(
              "reader",
              readerPrompt(context, question.question),
              config.reader,
              id
            );
            const scoring = await scoreBeamAnswer(
              question,
              candidate.text,
              async (prompt) => ({
                ...(await call("judge", prompt, config.judge, id))
              })
            );
            rows.push({
              id,
              questionId: question.id,
              category: question.category,
              arm,
              status: "completed",
              answer: candidate.text,
              nativeUsage: candidate.tokenUsage,
              memory,
              score: scoring,
              latencyMs: performance.now() - start
            });
            await report("partial");
            progress("question-completed", {
              questionId: question.id,
              arm,
              score: scoring.score
            });
          }
        }
      });
      const after = await repositoryProvenance(repositoryRoot);
      if (hashValue(after) !== hashValue(source))
        throw new Error(
          "Source/build changed while BEAM was running; results preserved but not marked complete"
        );
      if (rows.length !== expected)
        throw new Error("BEAM result coverage incomplete");
      checkInterrupted();
    } catch (error) {
      terminalError = error;
    } finally {
      try {
        await product?.close();
      } catch (error) {
        terminalError ??= error;
      }
      try {
        cleanup = await containers?.close();
      } catch (error) {
        terminalError ??= error;
      }
      process.removeListener("SIGINT", onInterrupt);
      process.removeListener("SIGTERM", onTerminate);
    }
    if (terminalError) {
      await report("partial");
      const failed = {
        ...manifest,
        status: interrupted ? "interrupted" : "failed",
        endedAt: new Date().toISOString(),
        errorClass:
          terminalError instanceof Error ? terminalError.name : "unknown",
        errorSha256: hashValue(
          terminalError instanceof Error
            ? { name: terminalError.name, message: terminalError.message }
            : { type: typeof terminalError }
        )
      };
      await save(manifestFile, failed);
      await appendBeamAttempt(directory, failed);
      progress("failed", {
        error:
          terminalError instanceof Error ? terminalError.message : "unknown"
      });
      return 1;
    }
    await report("completed");
    await save(manifestFile, {
      ...manifest,
      status: "completed",
      endedAt: new Date().toISOString()
    });
    progress("completed");
    return 0;
  } finally {
    await releaseRunLock();
  }
}
