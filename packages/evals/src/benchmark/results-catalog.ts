import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { assertNoSymlinkComponents } from "../experience-replay/artifacts.js";
import { loadRun } from "./execution.js";
import { hashValue } from "./provenance.js";

const beamManifestSchema = z.object({
  schemaVersion: z.literal("koed-beam-pilot-run-v1"),
  runId: z.string().min(1),
  setupHash: z.string().min(1),
  status: z.enum(["running", "completed", "failed", "interrupted"]),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  setup: z.record(z.string(), z.unknown()),
  reportPath: z.literal("native-report.json").optional()
});
const beamReportSchema = z.object({
  schemaVersion: z.literal("koed-beam-pilot-report-v1"),
  runId: z.string(),
  setupHash: z.string(),
  status: z.enum(["completed", "partial"]),
  rows: z.array(z.unknown())
});
const unifiedReportSchema = z.object({
  schema_version: z.literal(1),
  plan_id: z.string(),
  jobs: z.array(z.unknown())
});
const referenceManifestSchema = beamManifestSchema.extend({
  schemaVersion: z.literal("koed-reference-memory-run-v1"),
  setup: z
    .object({
      suite: z.enum([
        "longmemeval",
        "memoryagentbench",
        "curated-comparison",
        "curated-intake-wording",
        "curated-rapid"
      ])
    })
    .passthrough()
});
const referenceReportSchema = z.object({
  schemaVersion: z.literal("koed-reference-memory-report-v1"),
  runId: z.string(),
  setupHash: z.string(),
  status: z.enum(["completed", "partial"]),
  rows: z.array(z.object({ id: z.string(), status: z.string() })),
  summary: z.object({ expected: z.number().int().nonnegative() })
});
const executionIntegritySchema = z.object({
  status: z.enum(["valid", "invalid"]),
  reason: z.string().optional()
});
const retrievalManifestSchema = z.object({
  schemaVersion: z.literal("koed-retrieval-run-v1"),
  runId: z.string().min(1),
  setupHash: z.string().min(1),
  status: z.enum(["running", "completed", "failed"]),
  firstStartedAt: z.string(),
  endedAt: z.string().optional(),
  executionIntegrity: executionIntegritySchema.optional(),
  setup: z
    .object({
      protocol: z.literal("koed-longmemeval-retrieval-pilot-v1"),
      selectedQuestionIds: z.array(z.string().min(1)).min(1),
      configuration: z
        .object({
          benchmark: z.literal("longmemeval"),
          evaluation_mode: z.literal("retrieval")
        })
        .passthrough()
    })
    .passthrough()
});
const retrievalReportSchema = z.object({
  schemaVersion: z.literal("koed-retrieval-report-v1"),
  runId: z.string(),
  setupHash: z.string(),
  status: z.enum(["completed", "partial"]),
  executionIntegrity: executionIntegritySchema.optional(),
  rows: z.array(
    z.object({
      itemId: z.string().min(1),
      questionId: z.string().min(1),
      score: z.object({
        questionId: z.string().min(1),
        status: z.enum(["scored", "excluded", "failed", "unavailable"])
      })
    })
  )
});

export interface CatalogEntry {
  directory: string;
  format: "unified" | "beam-pilot" | "reference-memory" | "reference-retrieval";
  evaluation_mode?: "retrieval";
  run_id?: string;
  started_at?: string;
  ended_at?: string;
  status: string;
  suites: string[];
  setup: string[];
  reports: string[];
  error?: string;
}

async function exists(file: string): Promise<boolean> {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink())
      throw new Error("Symlink artifacts are not supported");
    if (!info.isFile()) throw new Error("Expected a regular artifact file");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function timestamp(value: unknown): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    throw new Error("Invalid run timestamp");
  return value;
}

async function inspect(directory: string): Promise<CatalogEntry | undefined> {
  // Recognize filenames only, never recursively interpret arbitrary private reports.
  const names = await readdir(directory);
  const beam = names.includes("beam-run.json");
  const reference = names.includes("reference-run.json");
  const retrieval = names.includes("retrieval-run.json");
  if (
    !beam &&
    !reference &&
    !retrieval &&
    !names.includes("plan.json") &&
    !names.includes("manifest.json")
  )
    return;
  const entry: CatalogEntry = {
    directory,
    format: retrieval
      ? "reference-retrieval"
      : beam
        ? "beam-pilot"
        : reference
          ? "reference-memory"
          : "unified",
    ...(retrieval ? { evaluation_mode: "retrieval" as const } : {}),
    status: "invalid",
    suites: [],
    setup: [],
    reports: []
  };
  try {
    await assertNoSymlinkComponents(directory);
    if (retrieval) {
      if (
        beam ||
        reference ||
        names.includes("plan.json") ||
        names.includes("manifest.json")
      )
        throw new Error("Conflicting canonical run artifacts");
      const file = path.join(directory, "retrieval-run.json");
      if (!(await exists(file))) throw new Error("Missing retrieval manifest");
      const run = retrievalManifestSchema.parse(
        JSON.parse(await readFile(file, "utf8"))
      );
      const selected = new Set(run.setup.selectedQuestionIds);
      if (
        selected.size !== run.setup.selectedQuestionIds.length ||
        hashValue(run.setup) !== run.setupHash
      )
        throw new Error("Invalid retrieval setup identity");
      entry.run_id = run.runId;
      entry.started_at = timestamp(run.firstStartedAt);
      if (run.endedAt !== undefined) entry.ended_at = timestamp(run.endedAt);
      entry.status = run.status;
      entry.suites = ["longmemeval"];
      entry.setup = [file];
      const reportFile = path.join(directory, "retrieval-report.json");
      if (await exists(reportFile)) {
        const report = retrievalReportSchema.parse(
          JSON.parse(await readFile(reportFile, "utf8"))
        );
        if (
          report.runId !== run.runId ||
          report.setupHash !== run.setupHash ||
          new Set(report.rows.map((row) => row.itemId)).size !==
            report.rows.length ||
          new Set(report.rows.map((row) => row.questionId)).size !==
            report.rows.length ||
          report.rows.some(
            (row) =>
              !selected.has(row.itemId) ||
              row.score.questionId !== row.questionId ||
              (row.score.status === "excluded" &&
                !row.questionId.includes("_abs")) ||
              (row.score.status === "scored" && row.questionId.includes("_abs"))
          )
        )
          throw new Error("Mismatched retrieval report identities");
        const complete =
          report.rows.length === selected.size &&
          report.rows.every(
            (row) =>
              row.score.status === "scored" || row.score.status === "excluded"
          );
        if (
          (report.status === "completed" && !complete) ||
          (run.status === "completed" && report.status !== "completed")
        )
          throw new Error("Incomplete retrieval execution coverage");
        if (
          (run.status === "completed" || report.status === "completed") &&
          (run.executionIntegrity?.status !== "valid" ||
            report.executionIntegrity?.status !== "valid" ||
            hashValue(run.executionIntegrity) !==
              hashValue(report.executionIntegrity))
        )
          throw new Error(
            "Completed retrieval run lacks matching valid execution integrity"
          );
        entry.reports.push(reportFile);
      }
      if (
        entry.status === "completed" &&
        (!entry.ended_at || !entry.reports.length)
      )
        throw new Error("Completed retrieval run lacks timestamp or report");
    } else if (reference) {
      const file = path.join(directory, "reference-run.json");
      if (!(await exists(file))) throw new Error("Missing reference manifest");
      const run = referenceManifestSchema.parse(
        JSON.parse(await readFile(file, "utf8"))
      );
      if (
        run.setup.suite === "curated-comparison" &&
        run.setup.assertionPassages !== "authorized-hydration-v1"
      )
        throw new Error(
          "Curated Memory comparison did not hydrate its assertions"
        );
      if (
        run.setup.suite === "curated-intake-wording" &&
        (run.setup.nativeToolTransport !==
          "verified-native-turn-mcp-relay-v1" ||
          run.setup.evidenceBinding !== "captured-session-quote-v1")
      )
        throw new Error(
          "Curated Memory intake did not verify tool availability and fixture evidence binding"
        );
      entry.run_id = run.runId;
      entry.started_at = timestamp(run.startedAt);
      if (run.endedAt !== undefined) entry.ended_at = timestamp(run.endedAt);
      entry.status = run.status;
      entry.suites = [run.setup.suite];
      entry.setup = [file];
      const reportFile = path.join(directory, "native-report.json");
      if (await exists(reportFile)) {
        const report = referenceReportSchema.parse(
          JSON.parse(await readFile(reportFile, "utf8"))
        );
        if (
          report.runId !== run.runId ||
          report.setupHash !== run.setupHash ||
          new Set(report.rows.map((row) => row.id)).size !== report.rows.length
        )
          throw new Error("Mismatched reference report");
        if (
          run.status === "completed" &&
          (report.status !== "completed" ||
            report.rows.length !== report.summary.expected ||
            report.rows.some((row) => row.status !== "completed"))
        )
          throw new Error("Incomplete reference execution coverage");
        entry.reports.push(reportFile);
      }
      if (
        entry.status === "completed" &&
        (!entry.ended_at || !entry.reports.length)
      )
        throw new Error("Completed reference run lacks timestamp or report");
    } else if (beam) {
      const file = path.join(directory, "beam-run.json");
      if (!(await exists(file))) throw new Error("Missing BEAM manifest");
      const run = beamManifestSchema.parse(
        JSON.parse(await readFile(file, "utf8")) as unknown
      );
      entry.run_id = run.runId;
      entry.started_at = timestamp(run.startedAt);
      if (run.endedAt !== undefined) entry.ended_at = timestamp(run.endedAt);
      entry.status = run.status;
      entry.suites = ["beam"];
      entry.setup = [file];
      if (
        run.reportPath &&
        (await exists(path.join(directory, run.reportPath)))
      ) {
        const report = beamReportSchema.parse(
          JSON.parse(
            await readFile(path.join(directory, run.reportPath), "utf8")
          ) as unknown
        );
        if (
          report.runId !== run.runId ||
          report.setupHash !== run.setupHash ||
          (run.status === "completed" && report.status !== "completed")
        )
          throw new Error("Mismatched BEAM report");
        entry.reports.push(path.join(directory, run.reportPath));
      }
      if (
        entry.status === "completed" &&
        (!entry.ended_at || !entry.reports.length)
      )
        throw new Error("Completed BEAM run lacks end timestamp or report");
    } else {
      for (const name of ["plan.json", "manifest.json", "journal.jsonl"]) {
        if (!(await exists(path.join(directory, name))))
          throw new Error(`Missing ${name}`);
      }
      const { plan, observations } = await loadRun(directory);
      if (
        plan.schema_version !== 1 ||
        typeof plan.id !== "string" ||
        !plan.jobs.length ||
        !plan.config ||
        typeof plan.config !== "object"
      )
        throw new Error("Unsupported unified run plan");
      const statuses = new Set([
        "queued",
        "running",
        "paused",
        "succeeded",
        "failed",
        "blocked",
        "cancelled"
      ]);
      if (observations.some((row) => !statuses.has(row.status)))
        throw new Error("Unsupported job status");
      entry.run_id = plan.id;
      entry.started_at = timestamp(plan.created_at);
      entry.suites = [...new Set(plan.jobs.map((job) => job.suite))];
      entry.setup = ["plan.json", "manifest.json"].map((name) =>
        path.join(directory, name)
      );
      entry.status = observations.every((row) => row.status === "succeeded")
        ? "completed"
        : observations.some((row) => row.status === "failed")
          ? "failed"
          : observations.some((row) => row.status === "cancelled")
            ? "interrupted"
            : observations.some((row) => row.status === "paused")
              ? "paused"
              : observations.some((row) => row.status === "blocked")
                ? "blocked"
                : observations.some((row) => row.status === "running")
                  ? "running"
                  : "queued";
      const ends = observations.flatMap((row) =>
        row.ended_at ? [timestamp(row.ended_at)] : []
      );
      if (ends.length === observations.length)
        entry.ended_at = ends.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
      for (const name of ["results.json", "results.csv", "report.md"]) {
        if (await exists(path.join(directory, name)))
          entry.reports.push(path.join(directory, name));
      }
      if (entry.reports.includes(path.join(directory, "results.json"))) {
        const report = unifiedReportSchema.parse(
          JSON.parse(
            await readFile(path.join(directory, "results.json"), "utf8")
          ) as unknown
        );
        if (report.plan_id !== plan.id)
          throw new Error("Unsupported or mismatched unified report");
      }
      if (
        entry.status === "completed" &&
        (!entry.ended_at ||
          !entry.reports.includes(path.join(directory, "results.json")))
      )
        entry.status = "awaiting-report";
    }
  } catch (error) {
    entry.status = "invalid";
    // Diagnostics are deliberately generic: private artifact contents may contain credentials.
    entry.error =
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "Missing run artifact"
        : "Invalid, unsupported, or unsafe run artifacts";
  }
  return entry;
}

export async function catalogBenchmarkResults(root: string) {
  const directory = path.resolve(root);
  await assertNoSymlinkComponents(directory);
  if (!(await lstat(directory)).isDirectory())
    throw new Error("Results root must be a directory");
  const entries: CatalogEntry[] = [];
  const own = await inspect(directory);
  if (own) entries.push(own);
  else {
    for (const child of await readdir(directory, { withFileTypes: true })) {
      if (!child.isDirectory() || child.isSymbolicLink()) continue;
      const entry = await inspect(path.join(directory, child.name));
      if (entry) entries.push(entry);
    }
  }
  entries.sort(
    (a, b) =>
      (Date.parse(b.started_at ?? "") || 0) -
        (Date.parse(a.started_at ?? "") || 0) ||
      a.directory.localeCompare(b.directory)
  );
  const groupKeys = new Map<
    string,
    { suite: string; evaluation_mode?: "retrieval" }
  >();
  for (const entry of entries)
    for (const suite of entry.suites)
      groupKeys.set(JSON.stringify([suite, entry.evaluation_mode ?? null]), {
        suite,
        ...(entry.evaluation_mode
          ? { evaluation_mode: entry.evaluation_mode }
          : {})
      });
  const groups = [...groupKeys.values()].map((group) => {
    const runs = entries.filter(
      (entry) =>
        entry.suites.includes(group.suite) &&
        entry.evaluation_mode === group.evaluation_mode
    );
    return {
      ...group,
      latest_attempt: runs[0]?.directory ?? null,
      latest_completed_result:
        runs
          .filter((entry) => entry.status === "completed")
          .sort((a, b) => Date.parse(b.ended_at!) - Date.parse(a.ended_at!))[0]
          ?.directory ?? null
    };
  });
  return {
    schema_version: "koed-benchmark-results-catalog-v1",
    root: directory,
    scope:
      "Root or immediate child canonical unified, BEAM pilot, reference-memory and reference-retrieval run artifacts only; legacy private reports are not imported or comparable. Retrieval and QA remain separate. No aggregate scores.",
    entries,
    suites: groups
  };
}
