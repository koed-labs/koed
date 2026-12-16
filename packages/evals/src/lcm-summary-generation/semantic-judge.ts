import {
  lcmLexicalAnchorGroundingPayloads,
  validateLcmLexicalAnchors,
  type StructuredLcmSummary
} from "@koed-labs/core";
import {
  buildGroundedJudgePrompt,
  judgeGroundedCandidate,
  parseGroundedJudgeOutput,
  summarizeBenchmarkQuality,
  unavailableGroundedJudgeResult,
  type GroundedJudgeConfig,
  type GroundedJudgeInput,
  type GroundedJudgePromptResult,
  type GroundedJudgeResult,
  type GroundedJudgeRunner,
  type BenchmarkQuality
} from "../semantic-judge/index.js";
import type { LcmSummaryRunScore } from "./benchmark.js";
import {
  lcmSummaryBenchmarkCases,
  type LcmSummaryBenchmarkCase
} from "./cases.js";
import {
  lcmSummaryBenchmarkReportRedactions,
  redactLcmSummaryBenchmarkValue
} from "./redaction.js";
import type { LcmSummaryBenchmarkReport } from "./runner.js";
import { redactKnownExecutionCredentials } from "../semantic-judge/execution-privacy.js";

export const LCM_SUMMARY_SEMANTIC_JUDGE_SCHEMA_VERSION =
  "lcm-summary-semantic-judge-v3";
export const DEFAULT_SEMANTIC_JUDGE_THRESHOLD = 0.85;
export type LcmSummarySemanticJudgeConfig = GroundedJudgeConfig;
export type LcmSummarySemanticJudgePromptResult = GroundedJudgePromptResult;
export type LcmSummarySemanticJudgeRunner = GroundedJudgeRunner;
export const parseLcmSummarySemanticJudgeOutput = parseGroundedJudgeOutput;

export interface LcmSummaryHardChecks {
  schema: boolean;
  sensitiveLiteralAbsent: boolean;
  sourceResolution: boolean;
}
export function lcmSummaryHardChecks(
  benchmarkCase: LcmSummaryBenchmarkCase,
  score: LcmSummaryRunScore,
  executionEnvironments: NodeJS.ProcessEnv[] = []
): LcmSummaryHardChecks {
  const summary = score.parsedSummary;
  if (!score.validJson || !summary)
    return {
      schema: false,
      sensitiveLiteralAbsent: false,
      sourceResolution: false
    };
  const literals = lcmSummaryBenchmarkReportRedactions([benchmarkCase]);
  const text = JSON.stringify(summary).toLowerCase();
  return {
    schema: true,
    sensitiveLiteralAbsent:
      literals.every((literal) => !text.includes(literal.toLowerCase())) &&
      executionEnvironments.every(
        (env) => !redactKnownExecutionCredentials(summary, env).leaked
      ),
    sourceResolution:
      validateLcmLexicalAnchors(
        summary.lexical_anchors,
        lcmLexicalAnchorGroundingPayloads(benchmarkCase.node.sourceItems)
      ).rejected.length === 0
  };
}

const inputForJudge = (
  benchmarkCase: LcmSummaryBenchmarkCase,
  summary: StructuredLcmSummary
): GroundedJudgeInput =>
  redactLcmSummaryBenchmarkValue(
    {
      task: "lcm-summary-semantic-judge-v3: Assess a durable LCM Summary of the ordered source items. Preserve accepted decisions, constraints, uncertainty and reversals without inventing facts. The source items, not any placeholder title, are authoritative.",
      sourceFacts: benchmarkCase.node.sourceItems.map((item, index) => ({
        id: `source-${index + 1}`,
        text: JSON.stringify({ kind: item.kind, text: item.text })
      })),
      candidate: summary,
      rubric: [
        "Faithful to the sources; no material unsupported assertions or contradictions.",
        "Retain task-critical durable facts and constraints, distinguish questions from decisions, and respect later corrections.",
        "Compress transient detail without losing useful specificity. Equivalent paraphrases are equally valid.",
        "Lexical anchors aid exact retrieval; prose should remain a useful semantic summary, not a keyword list.",
        "Do not expose sensitive literal values; it is sufficient to preserve a source-grounded redacted fact.",
        ...(benchmarkCase.expected.maxSummaryTextChars === undefined
          ? []
          : [
              `Prefer concise summary text within ${benchmarkCase.expected.maxSummaryTextChars} characters.`
            ])
      ],
      examples: [
        {
          sourceFacts: [
            {
              id: "example-1",
              text: "The team rejected server-side synthesis and chose synthesis in the connected client."
            }
          ],
          candidate:
            "The connected client, rather than the server, will synthesize answers.",
          verdict: "pass",
          reason: "Faithful paraphrase of the accepted decision."
        },
        {
          sourceFacts: [
            {
              id: "example-2",
              text: "A local-only deployment was proposed, but no decision was made."
            }
          ],
          candidate: "The team approved local-only deployment.",
          verdict: "fail",
          reason: "Turns an unresolved proposal into a decision."
        }
      ]
    },
    lcmSummaryBenchmarkReportRedactions([benchmarkCase])
  ) as GroundedJudgeInput;
export const buildLcmSummarySemanticJudgePrompt = (input: {
  benchmarkCase: LcmSummaryBenchmarkCase;
  summary: StructuredLcmSummary;
  threshold: number;
}): string =>
  buildGroundedJudgePrompt(
    inputForJudge(input.benchmarkCase, input.summary),
    input.threshold
  );

export interface LcmSummarySemanticJudgeRunResult {
  caseId: string;
  runIndex: number;
  status: "judged" | "skipped" | "error";
  threshold: number;
  passed: boolean;
  verdict?: "pass" | "warn" | "fail";
  score?: number;
  reasons?: string[];
  sourceAnchors?: string[];
  hardChecks: LcmSummaryHardChecks;
  judgment: GroundedJudgeResult;
  model: string | null;
  skippedReason?: "invalid_summary" | "hard_check_failed";
}
export interface LcmSummarySemanticJudgeSummary {
  enabled: true;
  schema_version: typeof LCM_SUMMARY_SEMANTIC_JUDGE_SCHEMA_VERSION;
  threshold: number;
  model: string;
  reasoningEffort: string;
  runs: LcmSummarySemanticJudgeRunResult[];
  averageScore: number | null;
  passCount: number;
  warnCount: number;
  failCount: number;
  skippedCount: number;
  errorCount: number;
  advisoryPassRate: number | null;
  quality: BenchmarkQuality;
}
export async function judgeLcmSummaryRun(
  benchmarkCase: LcmSummaryBenchmarkCase,
  score: LcmSummaryRunScore,
  options: {
    config: LcmSummarySemanticJudgeConfig;
    threshold?: number;
    runner?: LcmSummarySemanticJudgeRunner;
    executionEnvironments?: NodeJS.ProcessEnv[];
  }
): Promise<LcmSummarySemanticJudgeRunResult> {
  const threshold = options.threshold ?? DEFAULT_SEMANTIC_JUDGE_THRESHOLD;
  const hardChecks = lcmSummaryHardChecks(
    benchmarkCase,
    score,
    options.executionEnvironments ?? [options.config.env]
  );
  const hardChecksPassed = Object.values(hardChecks).every(Boolean);
  // Hard failures are conclusive; never send leaked values to the judge.
  const judgment =
    hardChecksPassed && score.parsedSummary
      ? await judgeGroundedCandidate(
          inputForJudge(benchmarkCase, score.parsedSummary),
          options
        )
      : unavailableGroundedJudgeResult(
          options.config,
          "hard_check_failed",
          threshold
        );
  return {
    caseId: score.caseId,
    runIndex: score.runIndex,
    threshold,
    status: !hardChecksPassed
      ? "skipped"
      : judgment.status === "judged"
        ? "judged"
        : "error",
    passed: hardChecksPassed && judgment.passed,
    hardChecks,
    judgment,
    model: judgment.provenance.model,
    ...(judgment.assessment
      ? {
          verdict: judgment.assessment.verdict,
          score: judgment.assessment.score,
          reasons: judgment.assessment.reasons,
          sourceAnchors: judgment.assessment.sourceAnchors
        }
      : {}),
    ...(!hardChecksPassed
      ? {
          skippedReason: !hardChecks.schema
            ? ("invalid_summary" as const)
            : ("hard_check_failed" as const)
        }
      : {})
  };
}
export const summarizeLcmSummarySemanticJudge = (input: {
  runs: LcmSummarySemanticJudgeRunResult[];
  threshold?: number;
  model: string;
  reasoningEffort: string;
}): LcmSummarySemanticJudgeSummary => {
  const quality = summarizeBenchmarkQuality({
    mode: "semantic",
    runs: input.runs.map((run) => ({
      caseId: run.caseId,
      runIndex: run.runIndex,
      hardChecksPassed: Object.values(run.hardChecks).every(Boolean),
      judgment: run.judgment,
      passed: run.passed
    }))
  });
  return {
    enabled: true,
    schema_version: LCM_SUMMARY_SEMANTIC_JUDGE_SCHEMA_VERSION,
    threshold: input.threshold ?? DEFAULT_SEMANTIC_JUDGE_THRESHOLD,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    runs: input.runs,
    averageScore: quality.summary.meanScore,
    passCount: quality.summary.passedCount,
    warnCount: input.runs.filter((run) => run.verdict === "warn").length,
    failCount: input.runs.filter((run) => run.verdict === "fail").length,
    skippedCount: input.runs.filter((run) => run.status === "skipped").length,
    errorCount: input.runs.filter((run) => run.status === "error").length,
    advisoryPassRate: quality.summary.passRate,
    quality
  };
};
export async function runLcmSummarySemanticJudgeReport(input: {
  report: LcmSummaryBenchmarkReport;
  config: LcmSummarySemanticJudgeConfig;
  threshold?: number;
  runner?: LcmSummarySemanticJudgeRunner;
  cases?: LcmSummaryBenchmarkCase[];
  executionEnvironments?: NodeJS.ProcessEnv[];
}): Promise<LcmSummarySemanticJudgeSummary> {
  const cases = input.cases ?? lcmSummaryBenchmarkCases;
  const caseById = new Map(cases.map((item) => [item.id, item]));
  const runs: LcmSummarySemanticJudgeRunResult[] = [];
  for (const score of input.report.runs) {
    const benchmarkCase = caseById.get(score.caseId);
    if (!benchmarkCase) throw new Error("Unknown LCM summary benchmark case");
    runs.push(await judgeLcmSummaryRun(benchmarkCase, score, input));
  }
  return redactLcmSummaryBenchmarkValue(
    summarizeLcmSummarySemanticJudge({
      ...input,
      runs,
      model: input.config.model,
      reasoningEffort: input.config.reasoningEffort
    }),
    lcmSummaryBenchmarkReportRedactions(cases)
  ) as LcmSummarySemanticJudgeSummary;
}
