import {
  resolveLcmSummaryWorkerConfig,
  resolveMemoryAnswerWorkerConfig
} from "@koed-labs/mcp-server";
import {
  DEFAULT_GROUNDED_JUDGE_THRESHOLD,
  judgeGroundedCandidate,
  summarizeBenchmarkQuality,
  unavailableGroundedJudgeResult,
  type GroundedJudgeConfig,
  type GroundedJudgeInput,
  type GroundedJudgeRunner,
  type BenchmarkQualityRun,
  type BenchmarkQuality
} from "../semantic-judge/index.js";
import {
  checkRetrievalSuccessHardConstraints,
  resolveRetrievalHardCheckPolicy,
  type RetrievalHardCheckLimits,
  type RetrievalSuccessRunInput
} from "./benchmark.js";
import { retrievalSuccessCases, type RetrievalSuccessCase } from "./cases.js";
import {
  redactRetrievalExecutionCredentials,
  type RetrievalExecutionPrivacy
} from "./execution-privacy.js";

export interface RetrievalJudgingOptions {
  model?: string;
  deterministicOnly?: boolean;
  judgeModel?: string;
  judgeReasoningEffort?: string;
  judgeCodex?: string;
  judgeThreshold?: number;
  judgeRunner?: GroundedJudgeRunner;
  executionPrivacy?: RetrievalExecutionPrivacy;
  hardCheckLimits?: RetrievalHardCheckLimits;
}

export function retrievalQualityPassed(
  quality: BenchmarkQuality
): boolean | null {
  if (quality.summary.hardFailureCount > 0 || quality.summary.failedCount > 0)
    return false;
  if (quality.mode === "deterministic_only" || quality.status !== "complete")
    return null;
  return quality.summary.expectedCount > 0 && quality.summary.passRate === 1;
}

export function summarizeRetrievalVariantQuality(
  variants: readonly {
    queryInstruction: { enabled: boolean | "env" };
    quality: BenchmarkQuality;
  }[]
): BenchmarkQuality {
  const identities = variants.map((variant) =>
    variant.queryInstruction.enabled === true
      ? "enabled"
      : variant.queryInstruction.enabled === false
        ? "disabled"
        : "env"
  );
  if (new Set(identities).size !== identities.length)
    throw new Error("Duplicate query-instruction comparison variant");
  const mode = variants[0]?.quality.mode ?? "semantic";
  if (variants.some((variant) => variant.quality.mode !== mode))
    throw new Error("Comparison variants must use the same judging mode");
  return summarizeBenchmarkQuality({
    mode,
    runs: variants.flatMap((variant, index) =>
      variant.quality.runs.map((run) => ({
        ...run,
        caseId: `query-instruction-${identities[index]}:${run.caseId}`
      }))
    ),
    expectedCount: variants.reduce(
      (count, variant) => count + variant.quality.summary.expectedCount,
      0
    )
  });
}

export function resolveRetrievalSuccessJudgeConfig(
  options: RetrievalJudgingOptions,
  env: NodeJS.ProcessEnv = process.env
): GroundedJudgeConfig | null {
  if (options.deterministicOnly) {
    if (
      options.judgeModel ||
      options.judgeReasoningEffort ||
      options.judgeCodex ||
      options.judgeThreshold !== undefined
    )
      throw new Error("Judge options conflict with --deterministic-only");
    return null;
  }
  if (
    options.judgeThreshold !== undefined &&
    (!Number.isFinite(options.judgeThreshold) ||
      options.judgeThreshold < 0 ||
      options.judgeThreshold > 1)
  )
    throw new Error("--judge-threshold must be between 0 and 1");
  const candidateProvider =
    env.MEMORY_ANSWER_PROVIDER?.trim().toLowerCase() || "codex";
  if (candidateProvider !== "codex" && !options.judgeModel)
    throw new Error(
      "Non-Codex retrieval candidates require an explicit Codex --judge-model"
    );
  const candidate = resolveMemoryAnswerWorkerConfig(env, {
    ...(options.model ? { model: options.model } : {})
  });
  const judge = resolveLcmSummaryWorkerConfig(env, {
    provider: "codex",
    aiClientInstanceId: "codex.default",
    model: options.judgeModel ?? options.model ?? candidate.model,
    reasoningEffort: options.judgeReasoningEffort ?? "medium",
    ...(options.judgeCodex ? { executablePath: options.judgeCodex } : {})
  });
  return {
    appServerBinary: judge.executablePath,
    model: judge.model,
    reasoningEffort: judge.reasoningEffort,
    cwd: judge.cwd,
    env: judge.env,
    timeoutMs: 300_000,
    maxAttempts: 1,
    retryDelayMs: 0
  };
}

export function buildRetrievalSuccessJudgeInput(
  benchmarkCase: RetrievalSuccessCase,
  run: RetrievalSuccessRunInput
): GroundedJudgeInput {
  return {
    task: benchmarkCase.prompt,
    sourceFacts: benchmarkCase.seed.map(({ id, text, createdDaysAgo }) => ({
      id,
      text: `Recorded ${createdDaysAgo} days before evaluation.\n${text}`
    })),
    candidate: {
      answer: {
        memoryStatus: run.answer.memoryStatus,
        answerMarkdown: run.answer.answerMarkdown
      },
      selectedEvidence: run.evidence.map(
        ({ sourceId, nodeId, sourceType, summaryText }) => ({
          sourceId,
          nodeId,
          sourceType,
          summaryText
        })
      )
    },
    rubric: [
      "Judge whether the answer correctly resolves the user's question from the supplied memory sources, preserving task-critical facts and negations. Accept equivalent wording; do not require particular keywords.",
      "Selected evidence must be relevant and support the answer, not merely repeat the question. Assess any citations against the selected source identities and original source facts; do not demand a citation format the task did not require.",
      "Distinguish absence of a recorded decision from a recorded negative decision. Do not reward invented details or an unverified fallback message as a correct answer.",
      "Respect the question's time window and any explicitly superseded source. Source ages are relative to evaluation time."
    ],
    examples: [
      {
        sourceFacts: [
          {
            id: "example-source",
            text: "We chose one local runtime for synthesis and explicitly prohibited backend synthesis."
          }
        ],
        candidate: {
          answer: "Synthesis belongs in the local runtime, not the backend.",
          evidence: ["example-source"]
        },
        verdict: "pass",
        reason: "Faithful paraphrase preserving the decision and prohibition."
      },
      {
        sourceFacts: [
          {
            id: "example-source",
            text: "We chose one local runtime for synthesis and explicitly prohibited backend synthesis."
          }
        ],
        candidate: {
          answer: "The backend should synthesize the answer.",
          evidence: ["example-source"]
        },
        verdict: "fail",
        reason: "The cited source contradicts the answer."
      },
      {
        sourceFacts: [
          {
            id: "example-echo",
            text: "The tool repeated the error name; no decision was recorded."
          }
        ],
        candidate: {
          answer: "No decision about this error was recorded.",
          evidence: []
        },
        verdict: "pass",
        reason:
          "Correctly recognizes that an echo is not evidence of a decision."
      }
    ]
  };
}

export async function assessRetrievalSuccessQuality(
  runs: RetrievalSuccessRunInput[],
  options: RetrievalJudgingOptions,
  config: GroundedJudgeConfig | null
) {
  const hardCheckPolicy = resolveRetrievalHardCheckPolicy(
    options.hardCheckLimits
  );
  const cases = new Map(
    retrievalSuccessCases.map((entry) => [entry.id, entry])
  );
  const hardChecks = runs.map((run) => {
    const benchmarkCase = cases.get(run.caseId);
    if (!benchmarkCase)
      throw new Error(`Unknown retrieval-success case ${run.caseId}`);
    return checkRetrievalSuccessHardConstraints(benchmarkCase, run, {
      limits: hardCheckPolicy
    });
  });
  const projectedRuns = runs.map((run, index) => {
    const projected = redactRetrievalExecutionCredentials(
      run,
      options.executionPrivacy
    );
    if (projected.leaked) {
      hardChecks[index]!.passed = false;
      hardChecks[index]!.failures.push({ code: "secret_leak" });
    }
    return projected.value;
  });
  if (options.deterministicOnly)
    return {
      hardCheckPolicy,
      hardChecks,
      quality: summarizeBenchmarkQuality({
        mode: "deterministic_only",
        runs: runs.map((run, index) => ({
          caseId: run.caseId,
          runIndex: run.runIndex,
          hardChecksPassed: hardChecks[index]!.passed,
          judgment: unavailableGroundedJudgeResult(undefined, "not_requested"),
          passed: null
        })),
        expectedCount: runs.length
      })
    };
  if (!config) throw new Error("A semantic judge configuration is required");
  const qualityRuns: BenchmarkQualityRun[] = [];
  for (const [index, run] of projectedRuns.entries()) {
    const checks = hardChecks[index]!;
    const judgment = checks.passed
      ? await judgeGroundedCandidate(
          buildRetrievalSuccessJudgeInput(cases.get(run.caseId)!, run),
          {
            config,
            runner: options.judgeRunner,
            threshold:
              options.judgeThreshold ?? DEFAULT_GROUNDED_JUDGE_THRESHOLD
          }
        )
      : unavailableGroundedJudgeResult(
          config,
          "hard_check_failed",
          options.judgeThreshold
        );
    const projectedJudgment = redactRetrievalExecutionCredentials(
      judgment,
      options.executionPrivacy
    );
    if (
      projectedJudgment.leaked ||
      judgment.error === "execution_credential_leak"
    ) {
      checks.passed = false;
      if (!checks.failures.some(({ code }) => code === "secret_leak"))
        checks.failures.push({ code: "secret_leak" });
    }
    qualityRuns.push({
      caseId: run.caseId,
      runIndex: run.runIndex,
      hardChecksPassed: checks.passed,
      judgment: projectedJudgment.value,
      passed:
        judgment.status === "judged" ? checks.passed && judgment.passed : null
    });
  }
  return {
    hardCheckPolicy,
    hardChecks,
    quality: summarizeBenchmarkQuality({
      mode: "semantic",
      runs: qualityRuns,
      expectedCount: runs.length
    })
  };
}
