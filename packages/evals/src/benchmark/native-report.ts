import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { assertNoSymlinkComponents } from "../experience-replay/artifacts.js";
import { memoryDiagnosticView } from "./memory-diagnostic-view.js";
import { readNativeScore } from "./native-score.js";
import { safeLabel } from "./progress.js";

const reportSchema = z.object({
  schemaVersion: z.enum([
    "koed-beam-pilot-report-v1",
    "koed-reference-memory-report-v1"
  ]),
  runId: z.string().min(1),
  setupHash: z.string().min(1),
  status: z.string().min(1),
  truncated: z.boolean().optional(),
  setup: z.object({ suite: z.string().optional() }).passthrough().optional(),
  rows: z.array(
    z
      .object({
        id: z.string().min(1),
        questionId: z.string().optional(),
        arm: z.enum([
          "koed",
          "koed-curated-only",
          "full-history",
          "no-history"
        ]),
        status: z.string().min(1),
        category: z.string().optional()
      })
      .passthrough()
  )
});

/** Reporting projection only: does not judge answers or validate a run's methodology. */
export function buildNativeReportView(value: unknown) {
  const report = reportSchema.parse(value);
  const suite =
    report.schemaVersion === "koed-beam-pilot-report-v1"
      ? "beam"
      : report.setup?.suite;
  if (
    suite !== "beam" &&
    suite !== "longmemeval" &&
    suite !== "memoryagentbench"
  )
    throw new Error("Unsupported native benchmark report suite");
  if (new Set(report.rows.map((row) => row.id)).size !== report.rows.length)
    throw new Error("Duplicate native report row identity");
  const rows = report.rows.map((row) => {
    const native = readNativeScore(suite, row);
    return {
      id: row.id,
      questionId: row.questionId ?? null,
      arm: row.arm,
      status: row.status,
      category: row.category ?? null,
      ...native,
      score: row.status === "completed" ? native.score : null,
      memory:
        row.arm === "koed" || row.arm === "koed-curated-only"
          ? memoryDiagnosticView(row, {
              snapshotTruncated: report.truncated === true
            })
          : null
    };
  });
  const groups = new Map<
    string,
    {
      arm: string;
      metric: string;
      recorded: number;
      scored: number;
      sum: number;
    }
  >();
  for (const row of rows) {
    if (row.metric === null) continue;
    const key = JSON.stringify([row.arm, row.metric]);
    const group = groups.get(key) ?? {
      arm: row.arm,
      metric: row.metric,
      recorded: 0,
      scored: 0,
      sum: 0
    };
    group.recorded++;
    if (row.score !== null) {
      group.scored++;
      group.sum += row.score;
    }
    groups.set(key, group);
  }
  return {
    schemaVersion: "koed-native-benchmark-report-view-v1" as const,
    validationScope: "reporting-projection-only-not-run-validation" as const,
    suite,
    runId: report.runId,
    setupHash: report.setupHash,
    status: report.status,
    interpretation:
      suite === "beam"
        ? "BEAM uses llm_judge_score for ordinary abilities and tau_norm for event ordering. A mixed upstream-protocol mean is not factual accuracy. Combined ordering diagnostics are not substituted for the primary score."
        : "Native question scores and metric names are preserved; this view does not rejudge answers.",
    diagnosticsInterpretation:
      "Search hits are occurrences, not unique or necessarily relevant memories. Retained candidates are working-pool snapshots, not final supporting evidence. Missing data is unknown; exhausted budget flags alone do not prove the causal stopping reason.",
    summaryByMetric: [...groups.values()].map(({ sum, ...group }) => ({
      ...group,
      mean: group.scored ? sum / group.scored : null
    })),
    rows
  };
}

export type NativeReportView = ReturnType<typeof buildNativeReportView>;

const cell = (value: string | number | null | undefined) =>
  safeLabel(
    String(value ?? "unknown")
      .replaceAll("\n", " ")
      .replaceAll("\r", " ")
  )
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("|", "\\|");

export function renderNativeReportView(report: NativeReportView): string {
  return [
    "# Native Benchmark Reporting View",
    "",
    `Suite: ${cell(report.suite)}. Run: ${cell(report.runId)}.`,
    "",
    report.interpretation,
    "",
    report.diagnosticsInterpretation,
    "",
    "This is an offline reporting correction, not a new model run or an assessment of method validity.",
    "",
    "| Arm | Native Metric | Recorded | Scored | Mean |",
    "|---|---|---:|---:|---:|",
    ...report.summaryByMetric.map(
      (group) =>
        `| ${cell(group.arm)} | ${cell(group.metric)} | ${group.recorded} | ${group.scored} | ${cell(group.mean)} |`
    ),
    "",
    "Per-question native scores, separate scoring diagnostics and staged Memory Answer diagnostics are in report.json.",
    ""
  ].join("\n");
}

export async function writeNativeReportView(file: string, directory: string) {
  const input = path.resolve(file);
  const output = path.resolve(directory);
  await assertNoSymlinkComponents(input);
  const info = await lstat(input);
  if (!info.isFile() || info.size > 64 * 1024 * 1024)
    throw new Error("Native report must be a regular file of at most 64 MiB");
  const bytes = await readFile(input);
  const view = buildNativeReportView(JSON.parse(bytes.toString("utf8")));
  const report = {
    ...view,
    sourceReport: {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length
    }
  };
  let ancestor = path.dirname(output);
  // Check existing ancestors before recursive creation can follow a symlink.
  for (;;) {
    try {
      await assertNoSymlinkComponents(ancestor);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
  await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
  await assertNoSymlinkComponents(path.dirname(output));
  await mkdir(output, { mode: 0o700 });
  await writeFile(
    path.join(output, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    { flag: "wx", mode: 0o600 }
  );
  await writeFile(
    path.join(output, "report.md"),
    renderNativeReportView(report),
    { flag: "wx", mode: 0o600 }
  );
  return report;
}
