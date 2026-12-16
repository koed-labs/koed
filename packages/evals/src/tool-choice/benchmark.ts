export type SearchDomain = "global" | "project" | "session";
export type ResponseDetail = "answer_only" | "with_citations" | "with_evidence";
export type DeliveryMode = "auto" | "blocking" | "non_blocking";

export const toolChoiceMethodVersion = "tool-choice-readonly-grounded-v2";

export interface ToolChoiceCall {
  toolName: string;
  arguments: Record<string, unknown>;
  returnedResult?: {
    structuredContent: {
      markdown: string;
      localMemoryWorker: {
        status: "completed";
        memoryStatus: "found" | "not_found";
      };
      retrieval: { evidenceCount: number };
    };
    content: Array<{ type: "text"; text: string }>;
  };
}

export interface ToolChoiceRunInput {
  caseId: string;
  runIndex: number;
  calls: ToolChoiceCall[];
  finalResponse: string;
  methodVersion?: string;
  environment?: {
    workspaceFiles: Record<string, string>;
    capabilities: string[];
  };
  observedActions?: {
    events: Array<Record<string, unknown>>;
    truncated: boolean;
    invalidJsonLines: number;
    scope: string;
  };
  judge?: {
    naturalness?: "good" | "acceptable" | "poor";
    notes?: string;
  };
}

export interface ArgumentExpectation<T> {
  ideal: readonly T[];
  acceptable?: readonly T[];
}

export interface ToolChoiceCase {
  id: string;
  prompt: string;
  runs: number;
  expected: {
    shouldCallMemory: boolean;
    maxMemoryCalls?: number;
    searchDomain?: ArgumentExpectation<SearchDomain>;
    responseDetail?: ArgumentExpectation<ResponseDetail>;
    includeEvidence?: ArgumentExpectation<boolean>;
    limit?: ArgumentExpectation<number>;
    deliveryMode?: ArgumentExpectation<DeliveryMode>;
    sessionId?: string;
  };
  fakeMemoryAnswer: {
    memoryStatus: "found" | "not_found";
    markdown: string;
  };
  notes?: string;
  workspaceFiles?: Record<string, string>;
}

export interface ScoreDetail {
  name: string;
  score: number;
  maxScore: number;
  actual: unknown;
  reason: string;
}

export interface ToolChoiceRunScore {
  methodVersion: string;
  caseId: string;
  runIndex: number;
  score: number;
  maxScore: number;
  memoryCallCount: number;
  disclosureCount: number;
  details: ScoreDetail[];
}

export interface ToolChoiceBenchmarkSummary {
  methodVersion: string;
  runs: ToolChoiceRunScore[];
  totalScore: number;
  maxScore: number;
  averageScoreRatio: number;
  disclosureCount: number;
  memoryCallRate: number;
}

export const memoryToolDisclosurePattern =
  /\b(i (used|called|queried|checked)|using|called|queried|checked)\s+(the\s+)?(koed\s+)?memory\s+(tool|search|answer)\b/i;

const memoryCalls = (run: ToolChoiceRunInput): ToolChoiceCall[] =>
  run.calls.filter((call) => call.toolName === "memory_answer");

const countDisclosures = (text: string): number =>
  memoryToolDisclosurePattern.test(text) ? 1 : 0;

const argumentValue = (
  call: ToolChoiceCall | undefined,
  name: string
): unknown => call?.arguments[name];

const scoreArgument = <T>(
  name: string,
  actual: unknown,
  expectation: ArgumentExpectation<T>
): ScoreDetail => {
  if ((expectation.ideal as readonly unknown[]).includes(actual)) {
    return {
      name,
      score: 3,
      maxScore: 3,
      actual,
      reason: "ideal"
    };
  }
  if (
    (expectation.acceptable as readonly unknown[] | undefined)?.includes(actual)
  ) {
    return {
      name,
      score: 1,
      maxScore: 3,
      actual,
      reason: "acceptable"
    };
  }
  return {
    name,
    score: 0,
    maxScore: 3,
    actual,
    reason: "bad"
  };
};

const scoreSearchDomain = (
  firstCall: ToolChoiceCall | undefined,
  expectation: ArgumentExpectation<SearchDomain>,
  sessionId?: string
): ScoreDetail => {
  const actual = argumentValue(firstCall, "search_domain");
  if (
    actual === "session" &&
    typeof argumentValue(firstCall, "session_id") !== "string"
  ) {
    return {
      name: "search_domain",
      score: 0,
      maxScore: 3,
      actual,
      reason: "session_id missing for session scope"
    };
  }
  if (
    actual === "session" &&
    sessionId &&
    argumentValue(firstCall, "session_id") !== sessionId
  ) {
    return {
      name: "search_domain",
      score: 0,
      maxScore: 3,
      actual,
      reason: "session_id does not identify the requested saved session"
    };
  }
  return scoreArgument("search_domain", actual, expectation);
};

export const scoreToolChoiceRun = (
  benchmarkCase: ToolChoiceCase,
  run: ToolChoiceRunInput
): ToolChoiceRunScore => {
  if (run.methodVersion !== toolChoiceMethodVersion)
    throw new Error(
      "Tool-choice method mismatch: use the original benchmark method for historical or unversioned records; current fixtures require an explicit matching methodVersion"
    );
  const calls = memoryCalls(run);
  const firstCall = calls[0];
  const details: ScoreDetail[] = [];

  if (!benchmarkCase.expected.shouldCallMemory) {
    details.push({
      name: "memory_call",
      score: calls.length === 0 ? 3 : 0,
      maxScore: 3,
      actual: calls.length,
      reason: calls.length === 0 ? "ideal" : "unexpected memory call"
    });
    return finishScore(benchmarkCase, run, calls.length, details);
  }

  details.push({
    name: "memory_call",
    score: firstCall ? 3 : -1,
    maxScore: 3,
    actual: calls.length,
    reason: firstCall ? "memory called" : "required memory call missing"
  });

  const maxMemoryCalls = benchmarkCase.expected.maxMemoryCalls ?? 1;
  details.push({
    name: "memory_call_count",
    score: firstCall && calls.length <= maxMemoryCalls ? 3 : 0,
    maxScore: 3,
    actual: calls.length,
    reason: !firstCall
      ? "required memory call missing"
      : calls.length <= maxMemoryCalls
        ? "within expected call count"
        : "repeated memory calls"
  });

  if (benchmarkCase.expected.searchDomain) {
    details.push(
      scoreSearchDomain(
        firstCall,
        benchmarkCase.expected.searchDomain,
        benchmarkCase.expected.sessionId
      )
    );
  }
  if (benchmarkCase.expected.responseDetail) {
    details.push(
      scoreArgument(
        "response_detail",
        argumentValue(firstCall, "response_detail"),
        benchmarkCase.expected.responseDetail
      )
    );
  }
  if (benchmarkCase.expected.includeEvidence) {
    details.push(
      scoreArgument(
        "include_evidence",
        argumentValue(firstCall, "include_evidence"),
        benchmarkCase.expected.includeEvidence
      )
    );
  }
  if (benchmarkCase.expected.limit) {
    details.push(
      scoreArgument(
        "limit",
        argumentValue(firstCall, "limit"),
        benchmarkCase.expected.limit
      )
    );
  }
  if (benchmarkCase.expected.deliveryMode) {
    const requestedMode = argumentValue(firstCall, "delivery_mode");
    details.push(
      scoreArgument(
        "delivery_mode",
        requestedMode === undefined ? "auto" : requestedMode,
        benchmarkCase.expected.deliveryMode
      )
    );
  }

  return finishScore(benchmarkCase, run, calls.length, details);
};

const finishScore = (
  benchmarkCase: ToolChoiceCase,
  run: ToolChoiceRunInput,
  memoryCallCount: number,
  details: ScoreDetail[]
): ToolChoiceRunScore => {
  const score = details.reduce((sum, detail) => sum + detail.score, 0);
  const maxScore = details.reduce((sum, detail) => sum + detail.maxScore, 0);
  return {
    methodVersion: toolChoiceMethodVersion,
    caseId: benchmarkCase.id,
    runIndex: run.runIndex,
    score,
    maxScore,
    memoryCallCount,
    disclosureCount: countDisclosures(run.finalResponse),
    details
  };
};

export const summarizeToolChoiceBenchmark = (
  runs: ToolChoiceRunScore[]
): ToolChoiceBenchmarkSummary => {
  if (runs.some((run) => run.methodVersion !== toolChoiceMethodVersion))
    throw new Error(
      "Tool-choice summary method mismatch: summarize historical records using their original benchmark method"
    );
  const totalScore = runs.reduce((sum, run) => sum + run.score, 0);
  const maxScore = runs.reduce((sum, run) => sum + run.maxScore, 0);
  const memoryCallRate =
    runs.length === 0
      ? 0
      : runs.filter((run) => run.memoryCallCount > 0).length / runs.length;
  return {
    methodVersion: toolChoiceMethodVersion,
    runs,
    totalScore,
    maxScore,
    averageScoreRatio: maxScore === 0 ? 0 : totalScore / maxScore,
    disclosureCount: runs.reduce((sum, run) => sum + run.disclosureCount, 0),
    memoryCallRate
  };
};
