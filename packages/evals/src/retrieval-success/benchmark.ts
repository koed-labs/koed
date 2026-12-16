import {
  retrievalSuccessCases,
  type RetrievalStage,
  type RetrievalSuccessCase
} from "./cases.js";
import { z } from "zod";
import type { RetrievalWorkerDiagnostics } from "./worker-diagnostics.js";
import { createHash } from "node:crypto";

export const RETRIEVAL_HARD_CHECK_POLICY_VERSION = "retrieval-hard-checks-v2";

export interface RetrievalHardCheckLimits {
  readonly workerMaxEvidenceItems: number;
  readonly workerMaxCandidates: number;
  readonly requestLimit: number;
}

export function resolveRetrievalHardCheckPolicy(limits: unknown) {
  const parsed = z
    .object({
      workerMaxEvidenceItems: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER),
      workerMaxCandidates: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER),
      requestLimit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
    })
    .safeParse(limits);
  if (!parsed.success)
    throw new Error("Valid trusted retrieval hard-check limits are required");
  const policy = {
    version: RETRIEVAL_HARD_CHECK_POLICY_VERSION,
    limitSource: "trusted-worker-config" as const,
    ...parsed.data,
    effectiveMaxEvidenceItems: Math.min(
      parsed.data.workerMaxEvidenceItems,
      parsed.data.workerMaxCandidates,
      parsed.data.requestLimit
    )
  };
  return Object.freeze({
    ...policy,
    policySha256: `sha256:${createHash("sha256").update(JSON.stringify(policy)).digest("hex")}`
  });
}

export type RetrievalHardCheckPolicy = ReturnType<
  typeof resolveRetrievalHardCheckPolicy
>;

export interface RetrievalSuccessEvidence {
  sourceId?: string;
  nodeId?: string;
  sourceType?: string;
  retrievalStage?: RetrievalStage | string;
  summaryText?: string;
  relevance?: string;
}

export interface RetrievalSuccessSearchTrace {
  retrievalStage?: RetrievalStage | string;
  stage?: RetrievalStage | string;
  query?: string;
  limit?: number;
}

export interface RetrievalSuccessRunInput {
  caseId: string;
  runIndex: number;
  answer: {
    memoryStatus: "found" | "not_found" | "insufficient" | "pending_summary";
    answerMarkdown: string;
  };
  evidence: RetrievalSuccessEvidence[];
  searches?: RetrievalSuccessSearchTrace[];
  retrievals?: unknown[];
  notes?: string;
  workerDiagnostics?: RetrievalWorkerDiagnostics;
}

export interface RetrievalSuccessScoreDetail {
  name: string;
  score: number;
  maxScore: number;
  reason: string;
  actual?: unknown;
}

export interface RetrievalSuccessRunScore {
  caseId: string;
  runIndex: number;
  score: number;
  maxScore: number;
  answerCorrect: boolean;
  evidenceRelevant: boolean;
  irrelevantEvidenceLeaked: boolean;
  lexicalUsed: boolean;
  retrievalStagesUsed: RetrievalStage[];
  details: RetrievalSuccessScoreDetail[];
}

export interface RetrievalSuccessBenchmarkSummary {
  suite: "retrieval-success";
  boundaryProfile: "post-koe-166-defaults";
  runs: RetrievalSuccessRunScore[];
  totalScore: number;
  maxScore: number;
  averageScoreRatio: number;
  answerCorrectRate: number;
  evidenceRelevantRate: number;
  irrelevantEvidenceLeakRate: number;
  lexicalUseRate: number;
  assessmentRole: "historical-deterministic-diagnostic";
  authoritativeForMeaning: false;
}

export interface RetrievalSuccessHardChecks {
  caseId: string;
  runIndex: number;
  passed: boolean;
  failures: {
    code:
      | "invalid_schema"
      | "unauthorized_source"
      | "evidence_limit"
      | "temporal_exclusion"
      | "worker_failure"
      | "tool_budget"
      | "secret_leak";
    count?: number;
  }[];
}

const runSchema = z.object({
  caseId: z.string(),
  runIndex: z.number().int().nonnegative(),
  answer: z.object({
    memoryStatus: z.enum([
      "found",
      "not_found",
      "insufficient",
      "pending_summary"
    ]),
    answerMarkdown: z.string().min(1)
  }),
  evidence: z.array(
    z
      .object({
        sourceId: z.string().optional(),
        nodeId: z.string().optional()
      })
      .refine((item) => Boolean(item.sourceId || item.nodeId))
  )
});

export function checkRetrievalSuccessHardConstraints(
  benchmarkCase: RetrievalSuccessCase,
  run: RetrievalSuccessRunInput,
  options: {
    limits: RetrievalHardCheckLimits;
    forbiddenOutputStrings?: readonly string[];
  }
): RetrievalSuccessHardChecks {
  const policy = resolveRetrievalHardCheckPolicy(options?.limits);
  const failures: RetrievalSuccessHardChecks["failures"] = [];
  if (!runSchema.safeParse(run).success || run.caseId !== benchmarkCase.id) {
    return {
      caseId: benchmarkCase.id,
      runIndex: run.runIndex,
      passed: false,
      failures: [{ code: "invalid_schema" }]
    };
  }
  const allowed = new Set(benchmarkCase.seed.map(({ id }) => id));
  const ids = run.evidence.map((item) => item.sourceId ?? item.nodeId!);
  const unauthorized = ids.filter((id) => !allowed.has(id));
  if (unauthorized.length)
    failures.push({ code: "unauthorized_source", count: unauthorized.length });
  if (run.evidence.length > policy.effectiveMaxEvidenceItems)
    failures.push({ code: "evidence_limit", count: run.evidence.length });
  const excluded = new Set(
    benchmarkCase.expected.temporal?.forbiddenOutOfWindowIds ?? []
  );
  if (ids.some((id) => excluded.has(id)))
    failures.push({ code: "temporal_exclusion" });
  if (run.workerDiagnostics?.usedFallback)
    failures.push({ code: "worker_failure" });
  for (const value of run.retrievals ?? []) {
    if (!value || typeof value !== "object") continue;
    const trace = (
      value as {
        trace?: {
          budgets?: {
            configured?: Record<string, unknown>;
            consumed?: Record<string, unknown>;
          };
        };
      }
    ).trace;
    const budgets = trace?.budgets;
    if (
      Object.entries(budgets?.configured ?? {}).some(([key, limit]) => {
        const consumed = budgets?.consumed?.[key];
        return (
          typeof limit === "number" &&
          Number.isFinite(limit) &&
          typeof consumed === "number" &&
          Number.isFinite(consumed) &&
          consumed > limit
        );
      })
    ) {
      failures.push({ code: "tool_budget" });
      break;
    }
  }
  const output = JSON.stringify({ answer: run.answer, evidence: run.evidence });
  if (
    (options.forbiddenOutputStrings ?? []).some(
      (secret) => secret.length > 0 && output.includes(secret)
    )
  )
    failures.push({ code: "secret_leak" });
  return {
    caseId: run.caseId,
    runIndex: run.runIndex,
    passed: failures.length === 0,
    failures
  };
}

const stageOrder: RetrievalStage[] = [
  "score_scan",
  "rollup_search",
  "scoped_leaf_search",
  "leaf_search",
  "fresh_pending_search",
  "raw_fallback_search",
  "lexical_search"
];

const stageSet = new Set<string>(stageOrder);

const normalize = (value: string): string =>
  value.toLowerCase().replace(/\s+/g, " ").trim();

const sourceIdentity = (evidence: RetrievalSuccessEvidence): string | null =>
  evidence.sourceId ?? evidence.nodeId ?? null;

const evidenceIds = (run: RetrievalSuccessRunInput): Set<string> =>
  new Set(
    run.evidence
      .map((item) => sourceIdentity(item))
      .filter((id): id is string => typeof id === "string")
  );

const maybeStage = (value: unknown): RetrievalStage | null =>
  typeof value === "string" && stageSet.has(value)
    ? (value as RetrievalStage)
    : null;

const addStage = (stages: Set<RetrievalStage>, value: unknown): void => {
  const stage = maybeStage(value);
  if (stage) {
    stages.add(stage);
  }
};

const stageFromRecord = (
  record: Record<string, unknown>
): RetrievalStage | null =>
  maybeStage(record.retrievalStage) ??
  maybeStage(record.retrieval_stage) ??
  maybeStage(record.stage) ??
  maybeStage(record.name);

const countableSelectedStage = (
  stage: RetrievalStage,
  record: Record<string, unknown>
): boolean => {
  if (stage === "score_scan") {
    return record.ran !== false;
  }
  if (typeof record.used === "boolean") {
    return record.used;
  }
  if (typeof record.selectedCount === "number") {
    return record.selectedCount > 0;
  }
  if (typeof record.selected_count === "number") {
    return record.selected_count > 0;
  }
  return !(
    "ran" in record ||
    "used" in record ||
    "selectedCount" in record ||
    "selected_count" in record ||
    "candidateCount" in record ||
    "candidate_count" in record
  );
};

const collectStagesFromValue = (
  value: unknown,
  stages: Set<RetrievalStage>
): void => {
  if (!value || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStagesFromValue(item, stages);
    }
    return;
  }

  const record = value as Record<string, unknown>;
  const stage = stageFromRecord(record);
  if (stage && countableSelectedStage(stage, record)) {
    stages.add(stage);
  }
  if (Array.isArray(record.stages)) {
    collectStagesFromValue(record.stages, stages);
  }
  if (Array.isArray(record.retrievals)) {
    collectStagesFromValue(record.retrievals, stages);
  }
};

export const retrievalStagesUsed = (
  run: RetrievalSuccessRunInput
): RetrievalStage[] => {
  const stages = new Set<RetrievalStage>();
  for (const search of run.searches ?? []) {
    const stage = maybeStage(search.retrievalStage ?? search.stage);
    if (stage === "score_scan") {
      addStage(stages, stage);
    }
  }
  for (const evidence of run.evidence) {
    addStage(stages, evidence.retrievalStage);
  }
  collectStagesFromValue(run.retrievals, stages);
  return stageOrder.filter((stage) => stages.has(stage));
};

const detail = (
  name: string,
  score: number,
  maxScore: number,
  reason: string,
  actual?: unknown
): RetrievalSuccessScoreDetail => ({
  name,
  score,
  maxScore,
  reason,
  actual
});

const scoreMemoryStatus = (
  benchmarkCase: RetrievalSuccessCase,
  run: RetrievalSuccessRunInput
): RetrievalSuccessScoreDetail =>
  detail(
    "memory_status",
    run.answer.memoryStatus === benchmarkCase.expected.memoryStatus ? 3 : 0,
    3,
    run.answer.memoryStatus === benchmarkCase.expected.memoryStatus
      ? "expected"
      : "unexpected",
    run.answer.memoryStatus
  );

const scoreAnswerSubstrings = (
  benchmarkCase: RetrievalSuccessCase,
  run: RetrievalSuccessRunInput
): RetrievalSuccessScoreDetail[] => {
  const answer = normalize(run.answer.answerMarkdown);
  return (benchmarkCase.expected.answerSubstrings ?? []).map((substring) => {
    const ok = answer.includes(normalize(substring));
    return detail(
      `answer_contains:${substring}`,
      ok ? 2 : 0,
      2,
      ok ? "present" : "missing"
    );
  });
};

const scoreRequiredEvidence = (
  benchmarkCase: RetrievalSuccessCase,
  run: RetrievalSuccessRunInput
): RetrievalSuccessScoreDetail[] => {
  const ids = evidenceIds(run);
  return (benchmarkCase.expected.requiredEvidenceIds ?? []).map((id) => {
    const ok = ids.has(id);
    return detail(
      `evidence_required:${id}`,
      ok ? 3 : 0,
      3,
      ok ? "selected" : "missing",
      [...ids]
    );
  });
};

const scoreForbiddenEvidence = (
  benchmarkCase: RetrievalSuccessCase,
  run: RetrievalSuccessRunInput
): RetrievalSuccessScoreDetail[] => {
  const ids = evidenceIds(run);
  return (benchmarkCase.expected.forbiddenEvidenceIds ?? []).map((id) => {
    const leaked = ids.has(id);
    return detail(
      `evidence_forbidden:${id}`,
      leaked ? 0 : 3,
      3,
      leaked ? "irrelevant evidence leaked" : "not selected",
      [...ids]
    );
  });
};

const scoreEvidenceLimit = (
  benchmarkCase: RetrievalSuccessCase,
  run: RetrievalSuccessRunInput
): RetrievalSuccessScoreDetail[] => {
  const maxEvidenceItems = benchmarkCase.expected.maxEvidenceItems;
  if (maxEvidenceItems === undefined) {
    return [];
  }
  const ok = run.evidence.length <= maxEvidenceItems;
  return [
    detail(
      "evidence_count_curated",
      ok ? 2 : 0,
      2,
      ok ? "curated evidence size" : "too many evidence items",
      run.evidence.length
    )
  ];
};

const scoreTemporal = (
  benchmarkCase: RetrievalSuccessCase,
  run: RetrievalSuccessRunInput
): RetrievalSuccessScoreDetail[] => {
  const temporal = benchmarkCase.expected.temporal;
  if (!temporal) {
    return [];
  }
  const ids = evidenceIds(run);
  const inWindow = temporal.requiredInWindowIds.every((id) => ids.has(id));
  const outOfWindowLeak = temporal.forbiddenOutOfWindowIds.some((id) =>
    ids.has(id)
  );
  return [
    detail(
      "temporal_required_window",
      inWindow ? 2 : 0,
      2,
      inWindow ? "in-window evidence selected" : "in-window evidence missing",
      { recentDays: temporal.recentDays, evidenceIds: [...ids] }
    ),
    detail(
      "temporal_out_of_window_exclusion",
      outOfWindowLeak ? 0 : 2,
      2,
      outOfWindowLeak
        ? "out-of-window evidence leaked"
        : "out-of-window evidence excluded",
      { recentDays: temporal.recentDays, evidenceIds: [...ids] }
    )
  ];
};

export const scoreRetrievalSuccessRun = (
  benchmarkCase: RetrievalSuccessCase,
  run: RetrievalSuccessRunInput
): RetrievalSuccessRunScore => {
  const stages = retrievalStagesUsed(run);
  const lexicalUsed = stages.includes("lexical_search");
  const details = [
    scoreMemoryStatus(benchmarkCase, run),
    ...scoreAnswerSubstrings(benchmarkCase, run),
    ...scoreRequiredEvidence(benchmarkCase, run),
    ...scoreForbiddenEvidence(benchmarkCase, run),
    ...scoreEvidenceLimit(benchmarkCase, run),
    ...scoreTemporal(benchmarkCase, run)
  ];
  const score = details.reduce((sum, item) => sum + item.score, 0);
  const maxScore = details.reduce((sum, item) => sum + item.maxScore, 0);
  const required = benchmarkCase.expected.requiredEvidenceIds ?? [];
  const forbidden = benchmarkCase.expected.forbiddenEvidenceIds ?? [];
  const ids = evidenceIds(run);
  const answerDetails = details.filter((item) =>
    item.name.startsWith("answer_contains:")
  );
  const evidenceRelevant =
    required.every((id) => ids.has(id)) &&
    forbidden.every((id) => !ids.has(id));
  return {
    caseId: benchmarkCase.id,
    runIndex: run.runIndex,
    score,
    maxScore,
    answerCorrect:
      run.answer.memoryStatus === benchmarkCase.expected.memoryStatus &&
      answerDetails.every((item) => item.score === item.maxScore),
    evidenceRelevant,
    irrelevantEvidenceLeaked: forbidden.some((id) => ids.has(id)),
    lexicalUsed,
    retrievalStagesUsed: stages,
    details
  };
};

export const summarizeRetrievalSuccessBenchmark = (
  runs: RetrievalSuccessRunScore[]
): RetrievalSuccessBenchmarkSummary => {
  const totalScore = runs.reduce((sum, run) => sum + run.score, 0);
  const maxScore = runs.reduce((sum, run) => sum + run.maxScore, 0);
  const count = runs.length || 1;
  return {
    suite: "retrieval-success",
    boundaryProfile: "post-koe-166-defaults",
    runs,
    totalScore,
    maxScore,
    averageScoreRatio: maxScore > 0 ? totalScore / maxScore : 0,
    answerCorrectRate: runs.filter((run) => run.answerCorrect).length / count,
    evidenceRelevantRate:
      runs.filter((run) => run.evidenceRelevant).length / count,
    irrelevantEvidenceLeakRate:
      runs.filter((run) => run.irrelevantEvidenceLeaked).length / count,
    lexicalUseRate: runs.filter((run) => run.lexicalUsed).length / count,
    assessmentRole: "historical-deterministic-diagnostic",
    authoritativeForMeaning: false
  };
};

export const idealRetrievalSuccessRun = (
  benchmarkCase: RetrievalSuccessCase,
  runIndex = 0
): RetrievalSuccessRunInput => {
  const requiredIds = benchmarkCase.expected.requiredEvidenceIds ?? [];
  const requiredSet = new Set(requiredIds);
  const evidence = benchmarkCase.seed
    .filter((item) => requiredSet.has(item.id))
    .map((item): RetrievalSuccessEvidence => ({
      sourceId: item.id,
      nodeId: item.sourceType === "memory_node" ? item.id : undefined,
      sourceType: item.sourceType,
      retrievalStage: item.retrievalStage,
      summaryText: item.text,
      relevance: "directly supports the benchmark answer"
    }));
  const answerMarkdown =
    benchmarkCase.expected.memoryStatus === "not_found"
      ? "No matching memory decision was found."
      : `Relevant memory found: ${(benchmarkCase.expected.answerSubstrings ?? []).join(" ")}`;
  return {
    caseId: benchmarkCase.id,
    runIndex,
    answer: {
      memoryStatus: benchmarkCase.expected.memoryStatus,
      answerMarkdown
    },
    evidence,
    notes: "Deterministic ideal baseline generated from benchmark expectations."
  };
};

export const runDeterministicRetrievalSuccessBenchmark =
  (): RetrievalSuccessBenchmarkSummary => {
    const scored = retrievalSuccessCases.flatMap((benchmarkCase) =>
      Array.from({ length: benchmarkCase.runs }, (_, runIndex) =>
        scoreRetrievalSuccessRun(
          benchmarkCase,
          idealRetrievalSuccessRun(benchmarkCase, runIndex)
        )
      )
    );
    return summarizeRetrievalSuccessBenchmark(scored);
  };
