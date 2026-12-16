import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { hashValue } from "../benchmark/provenance.js";
import {
  referenceSourceSha256,
  type BeamProductState,
  type BeamSourceSessions
} from "../beam/product.js";
import {
  longMemEvalIngestionRecords,
  type LongMemEvalSource
} from "./longmemeval.js";
import { validateSourceSessionMappings } from "./retrieval-product.js";

export function longMemEvalSourceSessions(
  source: LongMemEvalSource
): BeamSourceSessions {
  return {
    benchmarkId: "longmemeval",
    transformation: "longmemeval-ordered-sessions-verbatim-date-labels-v1",
    sessions: longMemEvalIngestionRecords(source).map((session) => ({
      id: session.originalSessionId,
      dateLabel: session.dateLabel,
      messages: session.turns.map((turn) => {
        if (turn.role !== "user" && turn.role !== "assistant")
          throw new Error("Unsupported source role");
        return { id: turn.id, role: turn.role, content: turn.content };
      })
    }))
  };
}
const object = z.record(z.string(), z.unknown());
export const stateSchema = z
  .object({
    version: z.literal(1),
    userId: z.string().min(1),
    apiToken: z.string().min(1),
    pepper: z.string().min(1),
    projectId: z.string().min(1),
    historySha256: z.string().regex(/^[a-f0-9]{64}$/),
    preparation: object
  })
  .strict();
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** All evidence is evaluator-private. No producer artifacts are mutated. */
export async function loadPreparedQaRun(options: {
  directory: string;
  source: unknown;
  runtime: unknown;
  services: unknown;
  lcm: unknown;
  histories: { id: string; sourceSessions: BeamSourceSessions }[];
}) {
  const directory = await realpath(options.directory);
  for (let current = directory; ; current = path.dirname(current)) {
    try {
      await realpath(path.join(current, ".git"));
      throw new Error("Prepared QA input must be outside Git");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (path.dirname(current) === current) break;
  }
  const files: Record<string, string> = {};
  const readBytes = async (relative: string) => {
    const resolved = await realpath(path.join(directory, relative));
    if (!resolved.startsWith(`${directory}${path.sep}`))
      throw new Error("Prepared QA artifact escapes producer directory");
    const bytes = await readFile(resolved);
    files[relative] = digest(bytes);
    return bytes;
  };
  const readObject = async (relative: string) =>
    object.parse(JSON.parse((await readBytes(relative)).toString("utf8")));
  const manifest = await readObject("reference-run.json");
  const report = await readObject("native-report.json");
  const setup = object.parse(manifest.setup);
  if (
    manifest.schemaVersion !== "koed-reference-memory-run-v1" ||
    manifest.status !== "completed" ||
    typeof manifest.runId !== "string" ||
    manifest.setupHash !== hashValue(setup) ||
    report.schemaVersion !== "koed-reference-memory-report-v1" ||
    report.status !== "completed" ||
    report.runId !== manifest.runId ||
    report.setupHash !== manifest.setupHash ||
    hashValue(report.setup) !== manifest.setupHash
  )
    throw new Error("Prepared QA producer is not a bound completed run");
  const configuration = object.parse(setup.configuration);
  if (
    configuration.benchmark !== "longmemeval" ||
    hashValue(setup.source) !== hashValue(options.source) ||
    hashValue(setup.runtime) !== hashValue(options.runtime) ||
    hashValue(setup.services) !== hashValue(options.services) ||
    hashValue(configuration.lcm) !== hashValue(options.lcm)
  )
    throw new Error("Prepared QA source/runtime/services/LCM profile mismatch");
  if (
    hashValue(await readObject("resolved-config.json")) !==
    hashValue(configuration)
  )
    throw new Error("Prepared QA resolved configuration mismatch");
  const selected = z
    .array(z.string())
    .min(1)
    .parse(object.parse(setup.dataset).selectedQuestionIds);
  const arms = z
    .array(z.enum(["koed", "full-history", "no-history"]))
    .min(1)
    .parse(configuration.arms);
  if (
    !arms.includes("koed") ||
    new Set(selected).size !== selected.length ||
    new Set(arms).size !== arms.length
  )
    throw new Error("Prepared QA producer has no valid Koed cohort");
  const rows = z
    .array(
      z.object({
        id: z.string(),
        questionId: z.string(),
        historyId: z.string(),
        arm: z.string(),
        status: z.literal("completed")
      })
    )
    .parse(report.rows);
  const expected = selected.flatMap((id) => arms.map((arm) => `${id}-${arm}`));
  if (
    rows.length !== expected.length ||
    new Set(rows.map((row) => row.id)).size !== rows.length ||
    rows.some(
      (row) =>
        row.id !== `${row.questionId}-${row.arm}` ||
        row.questionId !== row.historyId ||
        !expected.includes(row.id)
    )
  )
    throw new Error("Prepared QA producer lacks complete outcome coverage");
  const encryption = z
    .object({ key: z.string() })
    .strict()
    .parse(await readObject("encryption-key.private.json"));
  if (
    Buffer.from(encryption.key, "base64").length !== 32 ||
    Buffer.from(encryption.key, "base64").toString("base64") !== encryption.key
  )
    throw new Error(
      "Prepared QA encryption key is not canonical 32-byte base64"
    );
  const preparations = object.parse(report.preparations);
  const lcmCalls = z
    .array(object)
    .parse(object.parse(report.usage).calls)
    .filter((call) => call.role === "lcm");
  const callIds = new Set<string>();
  for (const call of lcmCalls) {
    if (
      typeof call.id !== "string" ||
      !/^[a-f0-9]{64}(?:-[a-f0-9]{16})?$/.test(call.id) ||
      callIds.has(call.id) ||
      (call.status !== "completed" && call.status !== "failed") ||
      typeof call.promptSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(call.promptSha256) ||
      typeof call.startedAt !== "string" ||
      !Number.isFinite(Date.parse(call.startedAt)) ||
      call.setupHash !== manifest.setupHash ||
      hashValue(call.profile) !== hashValue(options.lcm) ||
      typeof call.context !== "string" ||
      !selected.includes(call.context)
    )
      throw new Error("Prepared QA recorded LCM role/profile mismatch");
    callIds.add(call.id);
    const recorded = { ...(await readObject(`calls/${call.id}.json`)) };
    delete recorded.result;
    if (hashValue(recorded) !== hashValue(call))
      throw new Error("Prepared QA LCM call record mismatch");
  }
  // Report calls are ordered by filename, not execution time. Keep every attempt
  // as evidence, but admit failures only when the exact work later succeeded.
  for (const call of lcmCalls.filter((call) => call.status === "failed")) {
    if (
      !lcmCalls.some(
        (retry) =>
          retry.status === "completed" &&
          retry.context === call.context &&
          retry.promptSha256 === call.promptSha256 &&
          Date.parse(String(retry.startedAt)) >
            Date.parse(String(call.startedAt))
      )
    )
      throw new Error("Prepared QA has an unrecovered LCM call failure");
    const admission = await readObject(
      `histories/${hashValue(call.context)}/preparation-attempt.json`
    );
    if (
      admission.status !== "completed" ||
      admission.setupHash !== manifest.setupHash ||
      admission.historyId !== call.context
    )
      throw new Error("Prepared QA history/state/dump binding mismatch");
  }
  const histories: Record<
    string,
    { state: BeamProductState; dumpFile: string; dumpSha256: string }
  > = {};
  for (const history of options.histories) {
    if (!selected.includes(history.id) || histories[history.id])
      throw new Error(
        "Prepared QA history is outside producer cohort or duplicated"
      );
    const prefix = `histories/${hashValue(history.id)}`;
    const state = stateSchema.parse(
      await readObject(`${prefix}/prepared-state.private.json`)
    );
    const database = await readObject(`${prefix}/prepared-database.json`);
    const admission = await readObject(`${prefix}/preparation-attempt.json`);
    const dumpBytes = await readBytes(`${prefix}/prepared-memory.dump`);
    if (
      admission.status !== "completed" ||
      admission.setupHash !== manifest.setupHash ||
      admission.historyId !== history.id ||
      database.setupHash !== manifest.setupHash ||
      database.historySha256 !== hashValue(history.sourceSessions) ||
      database.sha256 !== digest(dumpBytes) ||
      state.historySha256 !== referenceSourceSha256(history.sourceSessions)
    )
      throw new Error("Prepared QA history/state/dump binding mismatch");
    validateSourceSessionMappings(state.preparation, history.sourceSessions);
    const reportedPreparation = { ...object.parse(preparations[history.id]) };
    const statePreparation = { ...state.preparation };
    for (const key of ["restored", "restoredFromDump", "databaseName"]) {
      delete reportedPreparation[key];
      delete statePreparation[key];
    }
    const embedding = object.parse(object.parse(options.services).embedding);
    if (
      hashValue(reportedPreparation) !== hashValue(statePreparation) ||
      state.preparation.transformation !==
        history.sourceSessions.transformation ||
      state.preparation.benchmark !== history.sourceSessions.benchmarkId ||
      state.preparation.embeddingArtifactHash !==
        embedding.model_artifact_sha256
    )
      throw new Error("Prepared QA preparation provenance mismatch");
    histories[history.id] = {
      state,
      dumpFile: await realpath(
        path.join(directory, prefix, "prepared-memory.dump")
      ),
      dumpSha256: digest(dumpBytes)
    };
  }
  return {
    key: encryption.key,
    histories,
    evidence: {
      directory,
      producerRunId: manifest.runId,
      producerSetupHash: manifest.setupHash,
      source: setup.source,
      lcm: configuration.lcm,
      recordedLcmCallIds: lcmCalls.map((call) => call.id),
      completedLcmCallCount: lcmCalls.filter(
        (call) => call.status === "completed"
      ).length,
      failedLcmCallCount: lcmCalls.filter((call) => call.status === "failed")
        .length,
      historyIds: options.histories.map((history) => history.id),
      files
    }
  };
}
export type PreparedQaRun = Awaited<ReturnType<typeof loadPreparedQaRun>>;
