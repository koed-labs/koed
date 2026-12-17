import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { assertNoSymlinkComponents } from "../experience-replay/artifacts.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const date = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const label = z.string().min(1).max(256);
export const catalogArtifactReferenceSchema = z
  .object({
    root: label,
    path: z.string().min(1),
    sha256: digest,
    bytes: z
      .number()
      .int()
      .nonnegative()
      .max(64 * 1024 * 1024)
  })
  .strict();
export const catalogTrackSchema = z
  .object({
    id: label,
    comparison_sha256: digest,
    model: label,
    reasoning: label,
    instruction_condition: label,
    protocol: label
  })
  .strict();
export const catalogIndexSchema = z
  .object({
    schema_version: z.literal("koed-benchmark-catalog-index-v1"),
    entries: z.array(
      z
        .object({
          id: label,
          suite: label,
          producer: label,
          track: catalogTrackSchema,
          report: catalogArtifactReferenceSchema,
          setup: catalogArtifactReferenceSchema,
          provenance: z.array(catalogArtifactReferenceSchema).default([]),
          assessment: z
            .object({
              state: z.enum(["accepted", "rejected", "incomplete"]),
              reference: catalogArtifactReferenceSchema
            })
            .strict()
            .optional(),
          status: z.enum([
            "running",
            "completed",
            "partial",
            "failed",
            "interrupted"
          ]),
          attempted_at: date,
          completed_at: date.optional(),
          supersedes: z.array(label).default([]),
          constituents: z.array(label).default([])
        })
        .strict()
    )
  })
  .strict();
export const catalogRootsSchema = z
  .object({
    schema_version: z.literal("koed-benchmark-private-roots-v1"),
    roots: z.record(z.string(), z.string().min(1))
  })
  .strict();
export type IndexedBenchmarkRegistration = z.infer<
  typeof catalogIndexSchema
>["entries"][number];
type ArtifactReference = z.infer<typeof catalogArtifactReferenceSchema>;
type StructuralValidation = "validated" | "unvalidated" | "invalid";
export interface IndexedBenchmarkResult extends IndexedBenchmarkRegistration {
  structural_validation: StructuralValidation;
  validation_scope: "artifact-integrity-and-producer-structure-only";
  declared_assessment: "accepted" | "rejected" | "incomplete" | "not-assessed";
  metrics: Record<string, unknown> | null;
  error?: string;
}

async function readRegular(file: string, expectedBytes?: number) {
  await assertNoSymlinkComponents(file);
  const before = await lstat(file);
  if (
    !before.isFile() ||
    before.size > 64 * 1024 * 1024 ||
    (expectedBytes !== undefined && before.size !== expectedBytes)
  )
    throw new Error("Unsafe or mismatched artifact");
  const bytes = await readFile(file);
  const after = await lstat(file);
  if (
    before.ino !== after.ino ||
    before.dev !== after.dev ||
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs
  )
    throw new Error("Artifact changed while reading");
  return bytes;
}

const trackKey = (entry: IndexedBenchmarkRegistration) =>
  JSON.stringify([
    entry.suite,
    entry.track.id,
    entry.track.comparison_sha256,
    entry.track.model,
    entry.track.reasoning,
    entry.track.instruction_condition,
    entry.track.protocol
  ]);

function validateLineage(entries: IndexedBenchmarkRegistration[]) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  if (byId.size !== entries.length)
    throw new Error("Duplicate catalogue identity");
  const visiting = new Set<string>(),
    visited = new Set<string>();
  function visit(id: string) {
    if (visiting.has(id)) throw new Error("Cyclic catalogue lineage");
    if (visited.has(id)) return;
    visiting.add(id);
    const entry = byId.get(id)!;
    for (const relation of [entry.supersedes, entry.constituents]) {
      if (new Set(relation).size !== relation.length)
        throw new Error("Duplicate lineage reference");
      for (const target of relation) {
        if (!byId.has(target)) throw new Error("Unknown lineage reference");
        visit(target);
      }
    }
    for (const target of entry.supersedes)
      if (trackKey(entry) !== trackKey(byId.get(target)!))
        throw new Error("Incompatible supersession tracks");
    visiting.delete(id);
    visited.add(id);
  }
  for (const entry of entries) visit(entry.id);
  function leaves(id: string): string[] {
    const entry = byId.get(id)!;
    return entry.constituents.length
      ? entry.constituents.flatMap(leaves)
      : [
          JSON.stringify([
            entry.producer,
            entry.report.sha256,
            entry.track.model,
            entry.track.instruction_condition
          ])
        ];
  }
  for (const entry of entries) {
    const ids = leaves(entry.id);
    if (new Set(ids).size !== ids.length)
      throw new Error("Overlapping composite constituents");
  }
}

const tb4Schema = z.object({
  schema: z.literal("koed-tb4-full20-luna-haiku-final-v1"),
  scope: z.object({
    tasks: z.literal(20),
    models: z.literal(2),
    repeats: z.literal(3),
    outcomes: z.literal(240)
  }),
  attempts: z.array(
    z.object({
      task: label,
      taskSha256: z.string(),
      model: label,
      condition: z.enum(["cold", "memory"]),
      repeat: z.number().int().min(1).max(3),
      score: z.number().min(0).max(1).nullable()
    })
  ),
  summary: z.array(
    z.object({
      model: label,
      condition: z.enum(["cold", "memory"]),
      attempts: z.number().int(),
      passes: z.number().int(),
      successRate: z.number().nullable()
    })
  ),
  provenanceComplete: z.boolean()
});
const beamReportSchema = z.object({
  schemaVersion: z.literal("koed-beam-pilot-report-v1"),
  runId: label,
  setupHash: digest,
  status: z.enum(["completed", "partial"]),
  rows: z.array(
    z.object({ id: label, questionId: label, arm: label, status: label })
  ),
  summary: z.unknown().optional()
});
const beamSetupSchema = z.object({
  schemaVersion: z.literal("koed-beam-pilot-run-v1"),
  runId: label,
  setupHash: digest,
  status: z.enum(["running", "completed", "failed", "interrupted"]),
  setup: z.record(z.string(), z.unknown())
});
const beamHistories = ["Coding1", "Writing6", "Recommendation13"] as const;
const beamArms = ["koed", "full-history", "no-history"] as const;
const finiteScore = z.number().finite().nullable();
const beamThreeHistorySchema = z.object({
  schemaVersion: z.literal("koed-beam-three-history-analysis-v1"),
  validation: z.object({
    histories: z.literal(3),
    sourceQuestions: z.literal(60),
    outcomes: z.literal(180),
    allInputHashesUnchanged: z.boolean()
  }),
  rows: z.array(
    z.object({
      history: z.enum(beamHistories),
      questionId: label,
      arm: z.enum(beamArms),
      metric: z.enum(["llm_judge_score", "tau_norm"]),
      score: finiteScore
    })
  ),
  quality: z.array(
    z.object({
      history: z.enum(beamHistories),
      ability: label,
      n: z.number().int().positive(),
      koed: finiteScore,
      "full-history": finiteScore,
      "no-history": finiteScore,
      delta: finiteScore
    })
  )
});

function normalizeProducer(
  entry: IndexedBenchmarkRegistration,
  report: unknown,
  setup: unknown
) {
  if (entry.producer === "beam-three-history-v1") {
    if (entry.suite !== "beam") throw new Error("Mismatched suite");
    const parsed = beamThreeHistorySchema.parse(report);
    const rowKeys = new Set(
      parsed.rows.map((row) =>
        JSON.stringify([row.history, row.questionId, row.arm])
      )
    );
    if (parsed.rows.length !== 180 || rowKeys.size !== 180)
      throw new Error("Incomplete or duplicate BEAM composite matrix");
    const quality = beamHistories.map((history) => {
      const rows = parsed.rows.filter((row) => row.history === history);
      const questions = new Set(rows.map((row) => row.questionId));
      const summaries = parsed.quality.filter(
        (row) => row.history === history && row.ability === "ALL"
      );
      if (
        rows.length !== 60 ||
        questions.size !== 20 ||
        summaries.length !== 1 ||
        summaries[0]!.n !== 20
      )
        throw new Error("Incomplete BEAM history");
      const summary = summaries[0]!;
      const meanValidation = Object.fromEntries(
        beamArms.map((arm) => {
          const values = rows.filter((row) => row.arm === arm);
          if (values.length !== 20) throw new Error("Incomplete BEAM arm");
          const known = values.every((row) => row.score !== null);
          if (known) {
            const mean =
              values.reduce((sum, row) => sum + row.score!, 0) / values.length;
            if (summary[arm] === null || Math.abs(mean - summary[arm]) > 1e-12)
              throw new Error("Mismatched BEAM history mean");
          }
          return [arm, known ? "validated" : "incomplete"];
        })
      );
      if (
        summary.koed !== null &&
        summary["full-history"] !== null &&
        (summary.delta === null ||
          Math.abs(summary.delta - (summary.koed - summary["full-history"])) >
            1e-12)
      )
        throw new Error("Mismatched BEAM descriptive delta");
      return { ...summary, mean_validation: meanValidation };
    });
    return {
      structural_validation: "validated" as const,
      metrics: {
        quality,
        validation: {
          ...parsed.validation,
          unique_rows: rowKeys.size,
          null_scores: parsed.rows.filter((row) => row.score === null).length
        },
        interpretation:
          "Descriptive per-history means mix llm_judge_score and event-ordering tau_norm; no cross-history aggregate or additional constituent totals.",
        resources: null,
        resource_validation:
          "not-normalized; consult the registered source artifact"
      }
    };
  }
  if (entry.producer === "tb4-full20-v1") {
    if (entry.suite !== "experience-replay")
      throw new Error("Mismatched suite");
    const parsed = tb4Schema.parse(report);
    const keys = new Set<string>(),
      tasks = new Set<string>(),
      models = new Set<string>();
    for (const row of parsed.attempts) {
      if (row.score !== null && row.score !== 0 && row.score !== 1)
        throw new Error("Nonbinary score");
      keys.add(
        JSON.stringify([row.taskSha256, row.model, row.condition, row.repeat])
      );
      tasks.add(row.taskSha256);
      models.add(row.model);
    }
    if (
      parsed.attempts.length !== 240 ||
      keys.size !== 240 ||
      tasks.size !== 20 ||
      models.size !== 2 ||
      !models.has(entry.track.model)
    )
      throw new Error("Incomplete or duplicate full20 matrix");
    const summaries = new Set<string>();
    for (const model of models)
      for (const condition of ["cold", "memory"] as const) {
        const rows = parsed.attempts.filter(
          (row) => row.model === model && row.condition === condition
        );
        const summary = parsed.summary.filter(
          (row) => row.model === model && row.condition === condition
        );
        if (rows.length !== 60 || summary.length !== 1)
          throw new Error("Incomplete full20 arm");
        const value = summary[0]!;
        const known = rows.every((row) => row.score !== null);
        const passes = rows.reduce((sum, row) => sum + (row.score ?? 0), 0);
        if (
          value.attempts !== 60 ||
          (known &&
            (value.passes !== passes || value.successRate !== passes / 60))
        )
          throw new Error("Mismatched full20 summary");
        summaries.add(JSON.stringify([model, condition]));
      }
    if (parsed.summary.length !== summaries.size)
      throw new Error("Duplicate full20 summary");
    return {
      structural_validation: "validated" as const,
      metrics: {
        summary: parsed.summary.filter(
          (row) => row.model === entry.track.model
        ),
        provenanceComplete: parsed.provenanceComplete
      }
    };
  }
  if (entry.producer === "beam-native-v1") {
    if (entry.suite !== "beam") throw new Error("Mismatched suite");
    const parsed = beamReportSchema.parse(report),
      manifest = beamSetupSchema.parse(setup);
    if (
      parsed.runId !== manifest.runId ||
      parsed.setupHash !== manifest.setupHash ||
      (entry.status === "completed" &&
        (parsed.status !== "completed" || manifest.status !== "completed"))
    )
      throw new Error("Mismatched BEAM identity");
    const ids = new Set<string>(),
      pairs = new Set<string>();
    for (const row of parsed.rows) {
      ids.add(row.id);
      pairs.add(JSON.stringify([row.questionId, row.arm]));
      if (entry.status === "completed" && row.status !== "completed")
        throw new Error("Incomplete BEAM row");
    }
    if (
      !parsed.rows.length ||
      ids.size !== parsed.rows.length ||
      pairs.size !== parsed.rows.length
    )
      throw new Error("Empty or duplicate BEAM rows");
    return {
      structural_validation: "validated" as const,
      metrics: { summary: parsed.summary ?? null, rows: parsed.rows.length }
    };
  }
  return { structural_validation: "unvalidated" as const, metrics: null };
}

/** Explicit private registration only; never discovers reports or synthesizes scores. */
export async function loadIndexedBenchmarkResults(
  indexPath: string,
  rootsPath: string
) {
  let index: z.infer<typeof catalogIndexSchema>,
    roots: z.infer<typeof catalogRootsSchema>;
  try {
    index = catalogIndexSchema.parse(
      JSON.parse((await readRegular(path.resolve(indexPath))).toString("utf8"))
    );
    roots = catalogRootsSchema.parse(
      JSON.parse((await readRegular(path.resolve(rootsPath))).toString("utf8"))
    );
  } catch {
    throw new Error("Invalid or unsafe private catalogue configuration");
  }
  validateLineage(index.entries);
  for (const root of Object.values(roots.roots)) {
    if (!path.isAbsolute(root))
      throw new Error("Catalogue roots must be absolute directories");
    await assertNoSymlinkComponents(root);
    if (!(await lstat(root)).isDirectory())
      throw new Error("Catalogue roots must be directories");
  }
  async function artifact(reference: ArtifactReference) {
    const root = roots.roots[reference.root];
    if (
      !root ||
      path.isAbsolute(reference.path) ||
      reference.path.split(/[\\/]/).includes("..")
    )
      throw new Error("Unconfined artifact reference");
    const file = path.resolve(root, reference.path),
      relative = path.relative(root, file);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unconfined artifact reference");
    const bytes = await readRegular(file, reference.bytes);
    if (createHash("sha256").update(bytes).digest("hex") !== reference.sha256)
      throw new Error("Changed artifact");
    return bytes;
  }
  const entries: IndexedBenchmarkResult[] = [];
  for (const entry of index.entries) {
    const result: IndexedBenchmarkResult = {
      ...entry,
      structural_validation: "invalid",
      validation_scope: "artifact-integrity-and-producer-structure-only",
      declared_assessment: entry.assessment?.state ?? "not-assessed",
      metrics: null
    };
    try {
      if (
        entry.completed_at &&
        Date.parse(entry.completed_at) < Date.parse(entry.attempted_at)
      )
        throw new Error("Invalid chronology");
      if (entry.status === "completed" && !entry.completed_at)
        throw new Error("Missing completion timestamp");
      const report = await artifact(entry.report),
        setup = await artifact(entry.setup);
      for (const reference of entry.provenance) await artifact(reference);
      if (entry.assessment) await artifact(entry.assessment.reference);
      if (
        ["tb4-full20-v1", "beam-native-v1", "beam-three-history-v1"].includes(
          entry.producer
        )
      )
        Object.assign(
          result,
          normalizeProducer(
            entry,
            JSON.parse(report.toString("utf8")),
            JSON.parse(setup.toString("utf8"))
          )
        );
      else
        Object.assign(result, {
          structural_validation: "unvalidated",
          metrics: null
        });
    } catch {
      result.error =
        "Invalid, unsupported, changed, or unsafe registered artifacts";
    }
    entries.push(result);
  }
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const checked = new Set<string>();
  function validateConstituents(entry: IndexedBenchmarkResult) {
    if (checked.has(entry.id)) return;
    for (const id of entry.constituents) {
      const constituent = byId.get(id)!;
      validateConstituents(constituent);
      if (constituent.structural_validation === "invalid") {
        entry.structural_validation = "invalid";
        entry.error = "Invalid registered constituent artifacts";
      }
    }
    checked.add(entry.id);
  }
  for (const entry of entries) validateConstituents(entry);
  entries.sort(
    (a, b) =>
      Date.parse(b.attempted_at) - Date.parse(a.attempted_at) ||
      a.id.localeCompare(b.id)
  );
  const tracks = [...new Set(entries.map(trackKey))].map((key) => {
    const rows = entries.filter((entry) => trackKey(entry) === key);
    const completed = rows
      .filter(
        (entry) =>
          entry.status === "completed" &&
          entry.structural_validation !== "invalid"
      )
      .sort(
        (a, b) =>
          Date.parse(b.completed_at!) - Date.parse(a.completed_at!) ||
          a.id.localeCompare(b.id)
      );
    return {
      suite: rows[0]!.suite,
      track: rows[0]!.track,
      latest_attempt: rows[0]!.id,
      latest_completed_result: completed[0]?.id ?? null,
      latest_validated_result:
        completed.find(
          (entry) =>
            entry.structural_validation === "validated" &&
            entry.declared_assessment !== "rejected"
        )?.id ?? null,
      latest_assessed_result:
        completed.find((entry) => entry.declared_assessment === "accepted")
          ?.id ?? null
    };
  });
  return {
    schema_version: "koed-benchmark-indexed-results-v1" as const,
    scope:
      "Explicit registrations; structural validation is not semantic correctness. Constituent results are never added to composite totals.",
    entries,
    tracks
  };
}
