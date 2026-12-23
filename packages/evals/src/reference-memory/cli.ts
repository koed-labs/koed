import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import {
  loadPrompt,
  runCodexAppServerJsonTask,
  runLcmSummary
} from "@koed-labs/mcp-server";
import {
  withProcessExecutionBackend,
  type ProcessExecutionBackend,
  type ProcessExecutionHandle
} from "@koed-labs/mcp-server/process-execution";
import {
  hashFile,
  hashValue,
  repositoryProvenance
} from "../benchmark/provenance.js";
import { acquireBeamRunLock } from "../beam/checkpoint.js";
import { prepareBeamContainers } from "../beam/container.js";
import { BeamMemoryAnswerFallbackError } from "../beam/product.js";
import { beamProductStateSchema } from "../beam/product-state.js";
import { createRecordedLcmJobRunner } from "../experience-replay/recorded-runtime-lcm.js";
import { resolveReferenceConfig } from "./config.js";
import {
  attributedChronologyPolicy,
  freezeReferenceProposals,
  replayCuratedReferenceIntake
} from "../curated-comparison/reference-intake.js";
import { attributedCuratedChronologyPrompt } from "../curated-comparison/chronology-prompt.js";
import { verifyRapidProposalStream } from "../curated-comparison/rapid-proposals.js";
import { curatedOnlyClient } from "../curated-comparison/source-boundary.js";
import {
  loadCuratedSessionCheckpoint,
  saveCuratedSessionCheckpoint
} from "../curated-comparison/reference-checkpoint.js";
import { prepareReferenceProduct } from "./product.js";
import { loadPreparedQaRun, type PreparedQaRun } from "./prepared-qa.js";
import { countReferenceTextTokens } from "./tokenizer.js";
import {
  createReferenceNativeRecorder,
  readReferenceJson as read,
  saveReferenceJson as save,
  referenceError,
  type ReferenceJson
} from "./native-task.js";
import type { ReferenceSuite, ReferenceProfile } from "./types.js";
import {
  benchmarkMemoryAnswerPresentation,
  presentBenchmarkMemoryAnswer
} from "../benchmark/memory-answer-presentation.js";

const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const usage = (suite: ReferenceSuite) =>
  `benchmark ${suite} --config <private.json> [--plan | --resume <run-directory>] [--pause-after-curated-sessions <count>]\n`;

const defaults = {
  resolve: resolveReferenceConfig,
  provenance: repositoryProvenance,
  containers: prepareBeamContainers,
  product: prepareReferenceProduct,
  native: runCodexAppServerJsonTask,
  lcm: runLcmSummary,
  tokenize: countReferenceTextTokens,
  backend: withProcessExecutionBackend,
  output: (text: string) => {
    process.stdout.write(text);
  }
};
export type ReferenceCliDependencies = typeof defaults;

async function resolvedDestination(directory: string): Promise<string> {
  try {
    return await realpath(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return path.join(
      await resolvedDestination(path.dirname(directory)),
      path.basename(directory)
    );
  }
}
async function assertPrivateDirectory(directory: string) {
  const relative = path.relative(
    await realpath(repositoryRoot),
    await resolvedDestination(path.resolve(directory))
  );
  if (
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  )
    throw new Error("Keep reference results outside the source repository");
}

export function validateReferenceRows(
  report: ReferenceJson | undefined,
  setupHash: string,
  expected: string[]
) {
  if (!report) return [] as ReferenceJson[];
  if (
    report.schemaVersion !== "koed-reference-memory-report-v1" ||
    report.setupHash !== setupHash ||
    !Array.isArray(report.rows)
  )
    throw new Error("Reference report does not match this frozen run");
  const seen = new Set<string>();
  for (const row of report.rows as ReferenceJson[]) {
    if (
      typeof row.id !== "string" ||
      !expected.includes(row.id) ||
      seen.has(row.id) ||
      !["completed", "pending"].includes(String(row.status))
    )
      throw new Error(
        "Reference checkpoint has an unknown, duplicate or invalid outcome"
      );
    seen.add(row.id);
  }
  return report.rows as ReferenceJson[];
}

/** Dependency injection is for offline runner tests, not an alternative product path. */
export async function runReferenceCli(
  suite: ReferenceSuite,
  args: string[],
  overrides: Partial<ReferenceCliDependencies> = {}
): Promise<number> {
  const deps = { ...defaults, ...overrides };
  if (!args.length || args.includes("--help")) {
    deps.output(usage(suite));
    return 0;
  }
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (
      ![
        "--config",
        "--resume",
        "--plan",
        "--pause-after-curated-sessions"
      ].includes(flag) ||
      flags.has(flag)
    )
      throw new Error("Use " + usage(suite));
    if (flag === "--plan") flags.set(flag, true);
    else {
      const value = args[++i];
      if (!value || value.startsWith("--"))
        throw new Error("Use " + usage(suite));
      flags.set(flag, value);
    }
  }
  if (
    typeof flags.get("--config") !== "string" ||
    (flags.has("--plan") && flags.has("--resume"))
  )
    throw new Error("Use " + usage(suite));
  const resolved = await deps.resolve(flags.get("--config") as string);
  const { config, dataset, runtime } = resolved;
  const pauseAt = flags.has("--pause-after-curated-sessions")
    ? Number(flags.get("--pause-after-curated-sessions"))
    : undefined;
  if (
    pauseAt !== undefined &&
    (!config.curated_replay ||
      flags.has("--plan") ||
      !Number.isSafeInteger(pauseAt) ||
      pauseAt < 1)
  )
    throw new Error(
      "A positive Curated Memory session checkpoint requires a curated replay run"
    );
  if (config.benchmark !== suite || dataset.suite !== suite)
    throw new Error("Reference config suite mismatch");
  const rapid = suite === "curated-rapid";
  const curatedOnly =
    config.arms.length === 1 && config.arms[0] === "koed-curated-only";
  const isComplete = (row: ReferenceJson) =>
    row.status === "completed" &&
    (!(curatedOnly || config.recall_snapshot || frozenPath) ||
      (row.grade as ReferenceJson | undefined)?.status === "completed");
  const frozenPath = config.curated_replay?.frozen_proposals;
  const proposerPolicy = config.curated_replay?.proposer_policy ?? "reviewed";
  const chronologyPrompt =
    proposerPolicy === attributedChronologyPolicy && !(frozenPath && !rapid)
      ? attributedCuratedChronologyPrompt()
      : undefined;
  const frozenInput = frozenPath ? await readFile(frozenPath) : undefined;
  if (
    frozenInput &&
    createHash("sha256").update(frozenInput).digest("hex") !==
      resolved.setup.inputs.frozenProposalsSha256
  )
    throw new Error(
      "Frozen proposals changed while preparing the reference run"
    );
  const importedProposals = frozenInput
    ? verifyRapidProposalStream(
        JSON.parse(frozenInput.toString("utf8")),
        dataset.histories[0]!,
        config.curated_replay!.proposer,
        proposerPolicy
      )
    : undefined;
  await assertPrivateDirectory(config.output_directory);
  const source = await deps.provenance(repositoryRoot);
  const archived = new Map<string, PreparedQaRun>();
  for (const [id, entry] of Object.entries(
    config.recall_snapshot
      ? { [dataset.histories[0]!.id]: config.recall_snapshot }
      : (config.curated_replay?.prepared_qa ?? {})
  )) {
    const history = dataset.histories.find((item) => item.id === id);
    if (!history)
      throw new Error(
        "Prepared QA input is outside the selected Curated Memory cohort"
      );
    const manifestFile = path.join(entry.directory, "reference-run.json");
    if ((await hashFile(manifestFile)) !== entry.manifest_sha256)
      throw new Error("Prepared QA producer manifest changed");
    const manifest = z
      .object({
        setup: z.object({
          source: z.object({ repository_commit: z.string() }).passthrough()
        })
      })
      .parse(await read(manifestFile));
    if (
      manifest.setup.source.repository_commit !==
      runtime.source.repository_commit
    )
      throw new Error(
        "Prepared QA producer does not match the pinned runtime source"
      );
    const prepared = await loadPreparedQaRun({
      directory: entry.directory,
      source: manifest.setup.source,
      runtime,
      services: resolved.services,
      lcm: config.lcm,
      histories: [history]
    });
    if (prepared.evidence.files["reference-run.json"] !== entry.manifest_sha256)
      throw new Error(
        "Prepared QA producer manifest changed during validation"
      );
    if (config.recall_snapshot?.enriched) {
      const { restoreEnrichedHistory } = await import("./restore-enriched.js");
      await restoreEnrichedHistory(
        prepared,
        id,
        config.recall_snapshot.enriched
      );
    }
    archived.set(id, prepared);
  }
  const setup = {
    ...resolved.setup,
    source,
    ...(chronologyPrompt && {
      curatedChronologyPromptSha256: hashValue(chronologyPrompt)
    }),
    ...(archived.size && {
      preparedCuratedBases: [...archived.entries()].map(([id, producer]) => ({
        id,
        evidence: producer.evidence
      }))
    }),
    memoryAnswerPresentation: benchmarkMemoryAnswerPresentation
  };
  const setupHash = hashValue(setup);
  const expectedIds = dataset.questions.flatMap((question) =>
    config.arms.map((arm) => `${question.id}-${arm}`)
  );
  if (
    new Set(expectedIds).size !== expectedIds.length ||
    new Set(dataset.histories.map((history) => history.id)).size !==
      dataset.histories.length ||
    dataset.questions.some(
      (question) =>
        !dataset.histories.some((history) => history.id === question.historyId)
    )
  )
    throw new Error("Reference dataset has invalid identities");
  if (flags.has("--plan")) {
    deps.output(
      JSON.stringify(
        {
          setupHash,
          setup,
          histories: dataset.histories.length,
          questions: dataset.questions.length,
          arms: config.arms,
          expected: expectedIds.length,
          startsModels: false
        },
        null,
        2
      ) + "\n"
    );
    return 0;
  }
  const resume = flags.get("--resume");
  const directory =
    typeof resume === "string"
      ? path.resolve(resume)
      : path.join(
          config.output_directory,
          `${suite}-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}`
        );
  await assertPrivateDirectory(directory);
  if (typeof resume !== "string")
    await mkdir(config.output_directory, { recursive: true, mode: 0o700 });
  await mkdir(directory, {
    recursive: typeof resume === "string",
    mode: 0o700
  });
  const release = await acquireBeamRunLock(directory);
  try {
    const manifestFile = path.join(directory, "reference-run.json");
    const previous = await read(manifestFile);
    if (typeof resume === "string" && !previous)
      throw new Error("No reference manifest to resume");
    if (
      previous &&
      (previous.schemaVersion !== "koed-reference-memory-run-v1" ||
        previous.setupHash !== setupHash)
    )
      throw new Error(
        "Resume requires unchanged source, runtime, dataset and setup"
      );
    const existingRows = validateReferenceRows(
      await read(path.join(directory, "native-report.json")),
      setupHash,
      expectedIds
    );
    const rows =
      config.curated_replay && previous
        ? existingRows.filter((row) => row.retryFromCuratedPreparation !== true)
        : existingRows;
    if (previous) {
      const checkpoint = await read(path.join(directory, "native-report.json"));
      if (checkpoint && checkpoint.runId !== previous.runId)
        throw new Error("Reference report belongs to another run");
    }
    if (previous?.status === "completed") {
      if (rows.length !== expectedIds.length || !rows.every(isComplete))
        throw new Error(
          "Completed reference manifest lacks complete outcome coverage"
        );
      deps.output("Reference run already completed; no calls started\n");
      return 0;
    }
    const manifest = {
      schemaVersion: "koed-reference-memory-run-v1",
      runId: previous?.runId ?? path.basename(directory),
      setupHash,
      setup,
      startedAt: new Date().toISOString(),
      firstStartedAt: previous?.firstStartedAt ?? new Date().toISOString()
    };
    await save(manifestFile, {
      ...manifest,
      status: "running",
      startedAt: manifest.startedAt
    });
    await save(path.join(directory, "resolved-config.json"), config);
    const progress = (phase: string, extra: ReferenceJson = {}) =>
      deps.output(
        JSON.stringify({
          at: new Date().toISOString(),
          phase,
          completed: rows.filter((row) => row.status === "completed").length,
          recorded: rows.length,
          expected: expectedIds.length,
          runDirectory: directory,
          ...extra
        }) + "\n"
      );
    let interrupted: string | undefined;
    const active = new Set<ProcessExecutionHandle>();
    const signal = (name: string) => {
      interrupted = name;
      void Promise.allSettled([...active].map((handle) => handle.close()));
    };
    const sigint = () => signal("SIGINT");
    const sigterm = () => signal("SIGTERM");
    process.on("SIGINT", sigint);
    process.on("SIGTERM", sigterm);
    const checkInterrupted = () => {
      if (interrupted)
        throw new Error(`Reference run interrupted by ${interrupted}`);
    };
    const record = createReferenceNativeRecorder({
      directory,
      setupHash,
      checkInterrupted,
      progress
    });
    let containers:
      | Awaited<ReturnType<typeof prepareBeamContainers>>
      | undefined;
    const preparations: ReferenceJson =
      (await read(path.join(directory, "preparation.json"))) ?? {};
    let cleanup: unknown = null;
    let terminalError: unknown;
    const report = async (status: "partial" | "completed") => {
      const callsDirectory = path.join(directory, "calls");
      const calls: ReferenceJson[] = [];
      try {
        for (const file of await readdir(callsDirectory))
          if (file.endsWith(".json")) {
            const call = await read(path.join(callsDirectory, file));
            if (call) {
              const metadata = { ...call };
              delete metadata.result;
              calls.push(metadata);
            }
          }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const usage = {
        schemaVersion: "koed-reference-memory-usage-v1",
        calls,
        byRole: Object.fromEntries(
          [
            "reader",
            "helper",
            "lcm",
            "judge",
            "curated-proposer",
            "curated-reviewer"
          ].map((role) => [role, calls.filter((call) => call.role === role)])
        ),
        cost: null,
        billing: "native subscription; unknown costs are not zero",
        pricing: config.pricing ?? null
      };
      await save(path.join(directory, "usage-report.json"), usage);
      await save(path.join(directory, "native-report.json"), {
        schemaVersion: "koed-reference-memory-report-v1",
        runId: manifest.runId,
        setupHash,
        setup,
        status,
        rows,
        preparations,
        usage,
        cleanup,
        summary: {
          expected: expectedIds.length,
          completed: rows.filter((row) => row.status === "completed").length,
          pending: rows
            .filter((row) => row.status === "pending")
            .map((row) => row.id),
          byArm: Object.fromEntries(
            config.arms.map((arm) => {
              const selected = rows.filter((row) => row.arm === arm);
              const values = selected
                .map((row) => (row.grade as ReferenceJson | undefined)?.value)
                .filter((value): value is number => typeof value === "number");
              return [
                arm,
                {
                  observed: selected.length,
                  scored: values.length,
                  mean: values.length
                    ? values.reduce((a, b) => a + b, 0) / values.length
                    : null,
                  missing: dataset.questions.length - values.length
                }
              ];
            })
          ),
          officialScore: false,
          confidenceIntervals: null
        }
      });
    };
    try {
      progress("services-starting");
      const executionDirectory = path.join(
        directory,
        `execution-${Date.now()}-${randomBytes(4).toString("hex")}`
      );
      await mkdir(executionDirectory, { mode: 0o700 });
      containers = await deps.containers({
        jobId: suite,
        directory: executionDirectory,
        runtimeManifest: runtime,
        serviceProfile: resolved.services,
        authDescriptor: config.auth_descriptor,
        authGrant: config.auth_grant,
        planId: hashValue({ runId: manifest.runId, setupHash })
      });
      checkInterrupted();
      const backend: ProcessExecutionBackend = {
        isolation: containers.backend.isolation,
        acquire: containers.backend.acquire?.bind(containers.backend),
        spawn(request) {
          checkInterrupted();
          const handle = containers!.backend.spawn(request);
          active.add(handle);
          void handle.terminal.then(
            () => active.delete(handle),
            () => active.delete(handle)
          );
          return handle;
        }
      };
      const encryptionFile = path.join(
        directory,
        "encryption-key.private.json"
      );
      const encryption = (await read(encryptionFile)) ?? {
        key: randomBytes(32).toString("base64")
      };
      if (typeof encryption.key !== "string")
        throw new Error("Invalid prepared database encryption key");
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
      if (chronologyPrompt) {
        const promptDirectory = path.join(executionDirectory, "prompts");
        await mkdir(promptDirectory, { mode: 0o700 });
        await writeFile(
          path.join(promptDirectory, "memory-answer-worker.md"),
          chronologyPrompt,
          { mode: 0o600, flag: "wx" }
        );
        environment.KOED_PROMPT_DIR = promptDirectory;
      }
      const call = (
        role: "reader" | "judge" | "curated-proposer" | "curated-reviewer",
        prompt: string,
        profile: ReferenceProfile,
        context: string
      ) =>
        record({
          role,
          prompt,
          profile,
          context,
          run: () =>
            deps.native(
              prompt,
              {
                processExecutionBackend: backend,
                appServerBinary: runtime.binaries.codex.path,
                model: profile.model,
                reasoningEffort: profile.reasoning,
                cwd: "/role/work",
                env: {},
                clientName: "koed-reference-memory-benchmark",
                baseInstructions: "You are an assistant.",
                developerInstructions: ""
              },
              config.timeout_seconds * 1000
            )
        });
      await deps.backend(backend, async () => {
        for (const history of dataset.histories) {
          checkInterrupted();
          const questions = dataset.questions.filter(
            (question) => question.historyId === history.id
          );
          if (
            questions.every((question) =>
              config.arms.every((arm) =>
                rows.some((row) => row.id === `${question.id}-${arm}`)
              )
            )
          )
            continue;
          const historyDirectory = path.join(
            directory,
            "histories",
            hashValue(history.id)
          );
          await mkdir(historyDirectory, { recursive: true, mode: 0o700 });
          let product:
            | Awaited<ReturnType<typeof prepareReferenceProduct>>
            | undefined;
          let preparationError: unknown;
          progress("history-starting", { historyId: history.id });
          try {
            if (
              questions.some((question) =>
                config.arms.some(
                  (arm) =>
                    (arm === "koed" || arm === "koed-curated-only") &&
                    !rows.some((row) => row.id === `${question.id}-${arm}`)
                )
              )
            ) {
              try {
                progress("memory-preparation-starting", {
                  historyId: history.id
                });
                const state = await read(
                  path.join(historyDirectory, "prepared-state.private.json")
                );
                const dump = await read(
                  path.join(historyDirectory, "prepared-database.json")
                );
                const admission = await read(
                  path.join(historyDirectory, "preparation-attempt.json")
                );
                const curatedCheckpoint =
                  !state && config.curated_replay
                    ? await loadCuratedSessionCheckpoint(
                        historyDirectory,
                        setupHash,
                        history.id
                      )
                    : undefined;
                let previousCheckpointFile = curatedCheckpoint?.file;
                if (
                  state &&
                  (!dump ||
                    dump.setupHash !== setupHash ||
                    dump.historySha256 !== hashValue(history.sourceSessions) ||
                    (await hashFile(
                      path.join(historyDirectory, "prepared-memory.dump")
                    )) !== dump.sha256)
                )
                  throw new Error(
                    "Prepared database snapshot is missing or changed"
                  );
                if (
                  !state &&
                  admission &&
                  !curatedCheckpoint &&
                  !config.recall_snapshot
                )
                  throw new Error(
                    "History preparation has an unresolved prior attempt; automatic LCM replay is prohibited"
                  );
                if (!state && !admission && !config.recall_snapshot)
                  await save(
                    path.join(historyDirectory, "preparation-attempt.json"),
                    {
                      status: "pending",
                      setupHash,
                      historyId: history.id,
                      startedAt: new Date().toISOString()
                    }
                  );
                const imported = archived.get(history.id);
                const importedHistory = imported?.histories[history.id];
                const restore =
                  state || curatedCheckpoint || importedHistory
                    ? {
                        state: state
                          ? beamProductStateSchema.parse(state)
                          : (curatedCheckpoint?.state ??
                            importedHistory!.state),
                        enrichWithCuratedMemory:
                          !state && !!config.curated_replay,
                        curatedCheckpoint: curatedCheckpoint?.checkpoint,
                        restoreDatabase: async (url: string) => {
                          const dumpFile = state
                            ? path.join(
                                historyDirectory,
                                "prepared-memory.dump"
                              )
                            : curatedCheckpoint
                              ? path.join(
                                  historyDirectory,
                                  curatedCheckpoint.file
                                )
                              : importedHistory!.dumpFile;
                          if (
                            !state &&
                            (await hashFile(dumpFile)) !==
                              (curatedCheckpoint?.digest ??
                                importedHistory!.dumpSha256)
                          )
                            throw new Error(
                              "Prepared QA dump changed before restoring"
                            );
                          await containers!.restoreDatabase(url, dumpFile);
                        }
                      }
                    : undefined;
                product = await deps.product({
                  directory: historyDirectory,
                  environment: imported
                    ? { ...environment, API_DATA_ENCRYPTION_KEY: imported.key }
                    : environment,
                  sourceSessions: history.sourceSessions,
                  ...(restore ? { restore } : {}),
                  runtimeDependencies: {
                    ...((proposerPolicy === attributedChronologyPolicy ||
                      config.recall_snapshot?.enriched) && {
                      allowAttributedAgentNotes: true
                    }),
                    ...(config.curated_replay && {
                      onCuratedCheckpoint: async (data) => {
                        const at = data.checkpoint.completedSessions;
                        if (!rapid && at % 4 !== 0 && at !== pauseAt) return;
                        previousCheckpointFile =
                          await saveCuratedSessionCheckpoint({
                            ...data,
                            directory: historyDirectory,
                            setupHash,
                            historyId: history.id,
                            previousFile: previousCheckpointFile,
                            dump: (url, file) =>
                              containers!.dumpDatabase(url, file)
                          });
                        if (at === pauseAt) {
                          interrupted =
                            "requested Curated Memory session checkpoint";
                          checkInterrupted();
                        }
                      },
                      runCuratedIntake: async (input) => {
                        const { proposer, reviewer, treatment } =
                          config.curated_replay!;
                        const propose = async (
                          prompt: string,
                          index: number
                        ) => {
                          const count = await deps.tokenize({
                            python: config.tokenizer.python,
                            cacheDirectory: config.tokenizer.cache_directory,
                            encoding: config.tokenizer.encoding,
                            model: proposer.model,
                            texts: [prompt]
                          });
                          if (count.texts[0]!.tokens > config.max_prompt_tokens)
                            throw new Error(
                              "Curated Memory session exceeds the named-encoding input allowance"
                            );
                          return call(
                            "curated-proposer",
                            prompt,
                            proposer,
                            `${history.id}:${index}`
                          );
                        };
                        const getFrozenProposals = async () => {
                          const file = path.join(
                            historyDirectory,
                            "curated-proposals.private.json"
                          );
                          const current = await read(file);
                          if (current) {
                            const verified = verifyRapidProposalStream(
                              current,
                              history,
                              proposer,
                              proposerPolicy
                            );
                            if (
                              (importedProposals &&
                                verified.sessionsHash !==
                                  importedProposals.sessionsHash) ||
                              verified.producerSetupHash !==
                                (importedProposals?.producerSetupHash ??
                                  setupHash)
                            )
                              throw new Error(
                                "Stored rapid proposal stream changed before replay"
                              );
                            return verified.sessions;
                          }
                          const sessions =
                            importedProposals?.sessions ??
                            (await freezeReferenceProposals(
                              input.sessions,
                              propose,
                              proposerPolicy
                            ));
                          const stream = importedProposals ?? {
                            schemaVersion:
                              "koed-curated-rapid-proposals-v1" as const,
                            sourceHash: hashValue(history.sourceSessions),
                            producerSetupHash: setupHash,
                            sessionsHash: hashValue(sessions),
                            proposer,
                            policy: proposerPolicy,
                            sessions
                          };
                          verifyRapidProposalStream(
                            stream,
                            history,
                            proposer,
                            proposerPolicy
                          );
                          await save(file, stream);
                          return stream.sessions;
                        };
                        return replayCuratedReferenceIntake({
                          ...input,
                          model: proposer.model,
                          reviewReasoning: reviewer.reasoning,
                          timeoutMs: config.timeout_seconds * 1000,
                          executablePath: runtime.binaries.codex.path,
                          treatment,
                          proposerPolicy,
                          writerInstructions:
                            config.curated_replay?.writer_instructions,
                          ...(rapid || importedProposals
                            ? { frozenProposals: await getFrozenProposals() }
                            : { propose }),
                          review: (prompt, _worker, _timeout, location) =>
                            call(
                              "curated-reviewer",
                              prompt,
                              reviewer,
                              `${history.id}:${location.sourceIndex}:${location.candidateIndex}:${location.attempt}`
                            ),
                          onSession: (counts) =>
                            progress("curated-intake", {
                              historyId: history.id,
                              ...counts
                            })
                        });
                      }
                    }),
                    ...(!curatedOnly && {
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
                            preparation_seconds:
                              config.preparation_timeout_seconds
                          },
                          admission: {
                            max_input_tokens_per_call: config.max_prompt_tokens
                          }
                        },
                        runner: (prompt, worker, timeout) =>
                          record({
                            role: "lcm",
                            cache: false,
                            prompt,
                            profile: config.lcm,
                            context: history.id,
                            run: () => deps.lcm(prompt, worker, timeout)
                          })
                      })
                    })
                  }
                });
                if (!state && !config.recall_snapshot) {
                  await containers!.dumpDatabase(
                    product.databaseUrl,
                    path.join(historyDirectory, "prepared-memory.dump")
                  );
                  await save(
                    path.join(historyDirectory, "prepared-database.json"),
                    {
                      sha256: await hashFile(
                        path.join(historyDirectory, "prepared-memory.dump")
                      ),
                      setupHash,
                      historySha256: hashValue(history.sourceSessions)
                    }
                  );
                  await save(
                    path.join(historyDirectory, "prepared-state.private.json"),
                    product.state
                  );
                  await save(
                    path.join(historyDirectory, "preparation-attempt.json"),
                    { status: "completed", setupHash, historyId: history.id }
                  );
                }
                preparations[history.id] = {
                  ...product.preparation,
                  restored: !!state
                };
                await save(
                  path.join(directory, "preparation.json"),
                  preparations
                );
                progress("memory-prepared", {
                  historyId: history.id,
                  restored: !!state
                });
              } catch (error) {
                preparationError = error;
                preparations[history.id] = {
                  status: "pending",
                  diagnostics: referenceError(error)
                };
                await save(
                  path.join(directory, "preparation.json"),
                  preparations
                );
                progress("memory-preparation-blocked", {
                  historyId: history.id,
                  diagnostics: referenceError(error)
                });
              }
            }
            for (const question of questions)
              for (const arm of config.arms) {
                checkInterrupted();
                const id = `${question.id}-${arm}`;
                if (rows.some((row) => row.id === id)) continue;
                progress("question-starting", {
                  historyId: history.id,
                  questionId: question.id,
                  arm
                });
                const start = performance.now();
                try {
                  let context =
                    arm === "full-history" ? history.fullContext : "";
                  let memory: unknown;
                  if (arm === "koed" || arm === "koed-curated-only") {
                    if (preparationError) throw preparationError;
                    const response = await record({
                      role: "helper",
                      prompt: question.memoryQuery ?? question.question,
                      profile: config.helper,
                      context: id,
                      run: async () => {
                        try {
                          const query =
                            question.memoryQuery ?? question.question;
                          if (arm === "koed")
                            return await product!.answer(query);
                          return await product!.answer(query, {
                            restrictClient: (client, request) =>
                              curatedOnlyClient(
                                client,
                                async (id) =>
                                  z
                                    .object({ assertion: z.unknown() })
                                    .parse(
                                      await request(
                                        "GET",
                                        `/v1/memory/curated/assertions/${id}`
                                      )
                                    ).assertion
                              )
                          });
                        } catch (error) {
                          if (
                            config.curated_replay ||
                            config.recall_snapshot ||
                            !(error instanceof BeamMemoryAnswerFallbackError)
                          )
                            throw error;
                          return presentBenchmarkMemoryAnswer(
                            error.diagnostics
                          );
                        }
                      }
                    });
                    memory = response;
                    context = response.text;
                  }
                  const prompt = dataset.readerPrompt(question, context);
                  let tokenAdmission: unknown;
                  if (arm === "full-history") {
                    const count = await deps.tokenize({
                      python: config.tokenizer.python,
                      cacheDirectory: config.tokenizer.cache_directory,
                      encoding: config.tokenizer.encoding,
                      model: config.reader.model,
                      texts: [prompt]
                    });
                    tokenAdmission = count;
                    await save(
                      path.join(
                        historyDirectory,
                        `${hashValue(id)}-token-count.json`
                      ),
                      count
                    );
                    if (count.texts[0]!.tokens > config.max_prompt_tokens)
                      throw new Error(
                        "Full-history named-encoding text exceeds configured limit; no truncation or model call performed"
                      );
                  }
                  const candidate = await call(
                    "reader",
                    prompt,
                    config.reader,
                    id
                  );
                  let grade;
                  try {
                    grade = await dataset.grade(
                      question,
                      candidate.text,
                      (judgePrompt) =>
                        call("judge", judgePrompt, config.judge, id)
                    );
                  } catch (error) {
                    grade = {
                      metric: "unavailable",
                      value: null,
                      status: "unavailable",
                      diagnostics: referenceError(error)
                    };
                  }
                  rows.push({
                    id,
                    historyId: history.id,
                    questionId: question.id,
                    arm,
                    status: "completed",
                    answer: candidate.text,
                    readerContext: context,
                    readerContextSha256: hashValue(context),
                    nativeUsage: candidate.tokenUsage ?? null,
                    model: candidate.model ?? null,
                    processMetrics: candidate.processMetrics ?? null,
                    memory: memory ?? null,
                    tokenAdmission: tokenAdmission ?? null,
                    grade,
                    latencyMs: performance.now() - start
                  });
                } catch (error) {
                  rows.push({
                    id,
                    historyId: history.id,
                    questionId: question.id,
                    arm,
                    status: "pending",
                    diagnostics: referenceError(error),
                    automaticRetry: false,
                    ...(config.curated_replay &&
                      preparationError !== undefined && {
                        retryFromCuratedPreparation: true
                      }),
                    latencyMs: performance.now() - start
                  });
                }
                await report("partial");
                progress("question-recorded", {
                  historyId: history.id,
                  questionId: question.id,
                  arm,
                  status: rows.at(-1)!.status
                });
              }
          } finally {
            await product?.close();
          }
          progress("history-completed", { historyId: history.id });
        }
      });
      if (
        hashValue(await deps.provenance(repositoryRoot)) !== hashValue(source)
      )
        throw new Error(
          "Source/build changed during reference run; results retained but not marked complete"
        );
      checkInterrupted();
      if (rows.length !== expectedIds.length || !rows.every(isComplete))
        throw new Error(
          "Reference coverage incomplete; pending outcomes require explicit reconciliation"
        );
    } catch (error) {
      terminalError = error;
    } finally {
      try {
        cleanup = await containers?.close();
      } catch (error) {
        terminalError ??= error;
      }
      process.removeListener("SIGINT", sigint);
      process.removeListener("SIGTERM", sigterm);
    }
    await report(terminalError ? "partial" : "completed");
    await save(manifestFile, {
      ...manifest,
      status: terminalError
        ? interrupted
          ? "interrupted"
          : "failed"
        : "completed",
      endedAt: new Date().toISOString(),
      ...(terminalError ? { diagnostics: referenceError(terminalError) } : {})
    });
    progress(
      terminalError ? "failed" : "completed",
      terminalError ? { diagnostics: referenceError(terminalError) } : {}
    );
    return terminalError ? 1 : 0;
  } finally {
    await release();
  }
}
