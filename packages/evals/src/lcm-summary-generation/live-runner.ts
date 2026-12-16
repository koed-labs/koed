import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveLcmSummaryBenchmarkCliConfig } from "./cli-config.js";
import {
  lcmSummaryOptionValue,
  parseLcmSummaryRunsOption,
  parseLcmSummaryThresholdOption
} from "./cli-options.js";
import { lcmSummaryBenchmarkCases } from "./cases.js";
import {
  lcmSummaryBenchmarkReportRedactions,
  redactLcmSummaryBenchmarkValue
} from "./redaction.js";
import { runLcmSummaryBenchmark } from "./runner.js";
import {
  lcmSummaryHardChecks,
  runLcmSummarySemanticJudgeReport
} from "./semantic-judge.js";
import {
  benchmarkQualityPassed,
  summarizeBenchmarkQuality,
  unavailableGroundedJudgeResult
} from "../semantic-judge/index.js";
import { redactKnownExecutionCredentials } from "../semantic-judge/execution-privacy.js";

const args = process.argv.slice(2);

const optionValue = (name: string): string | undefined =>
  lcmSummaryOptionValue(args, name);

const selectedCaseIds = optionValue("--case")
  ?.split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const runsOverride = parseLcmSummaryRunsOption(optionValue("--runs"));
const threshold = parseLcmSummaryThresholdOption(optionValue("--threshold"));
const judgeThreshold = parseLcmSummaryThresholdOption(
  optionValue("--judge-threshold"),
  "--judge-threshold"
);
const currentDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(currentDirectory, "../../../..");
const outputOption = optionValue("--out");
const outputPath = outputOption
  ? resolve(repositoryRoot, outputOption)
  : join(
      repositoryRoot,
      "benchmarks",
      "lcm-summary-generation",
      "artifacts",
      `lcm-summary-generation-${new Date()
        .toISOString()
        .replace(/[:.]/g, "-")}.json`
    );

const {
  generatorConfig: config,
  judgeConfig,
  semanticJudge: semanticJudgeEnabled
} = resolveLcmSummaryBenchmarkCliConfig(args);

const report = await runLcmSummaryBenchmark({
  config,
  caseIds: selectedCaseIds,
  runs: runsOverride,
  threshold,
  redactReport: false
});

const finalReport = semanticJudgeEnabled
  ? {
      ...report,
      semanticJudge: await runLcmSummarySemanticJudgeReport({
        report,
        config: judgeConfig!,
        executionEnvironments: [config.env, judgeConfig!.env],
        ...(judgeThreshold === undefined ? {} : { threshold: judgeThreshold })
      })
    }
  : report;
const quality =
  "semanticJudge" in finalReport
    ? finalReport.semanticJudge.quality
    : summarizeBenchmarkQuality({
        mode: "deterministic_only",
        runs: report.runs.map((run) => ({
          caseId: run.caseId,
          runIndex: run.runIndex,
          hardChecksPassed: Object.values(
            lcmSummaryHardChecks(
              lcmSummaryBenchmarkCases.find((item) => item.id === run.caseId)!,
              run,
              [config.env]
            )
          ).every(Boolean),
          judgment: unavailableGroundedJudgeResult(undefined, "not_requested"),
          passed: null
        })),
        expectedCount: report.runs.length
      });

const selectedCases =
  selectedCaseIds && selectedCaseIds.length > 0
    ? lcmSummaryBenchmarkCases.filter((benchmarkCase) =>
        selectedCaseIds.includes(benchmarkCase.id)
      )
    : lcmSummaryBenchmarkCases;
let serializableReport = redactLcmSummaryBenchmarkValue(
  {
    ...finalReport,
    deterministicPassed: report.passed,
    passed: benchmarkQualityPassed(quality),
    quality
  },
  lcmSummaryBenchmarkReportRedactions(selectedCases)
);
for (const env of [config.env, ...(judgeConfig ? [judgeConfig.env] : [])])
  serializableReport = redactKnownExecutionCredentials(
    serializableReport,
    env
  ).value;
const serialized = `${JSON.stringify(serializableReport, null, 2)}\n`;
await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, serialized);
console.error(`Wrote LCM summary generation benchmark report to ${outputPath}`);
console.log(serialized);

if (
  quality.mode === "deterministic_only"
    ? quality.summary.hardFailureCount > 0
    : benchmarkQualityPassed(quality) !== true
) {
  process.exitCode = 1;
}
