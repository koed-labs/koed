import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { MemoryAnswerWorkerResponse } from "@koed-labs/mcp-server";
import {
  GROUNDED_JUDGE_VERSION,
  parseBenchmarkQuality,
  type GroundedJudgeConfig,
  type GroundedJudgeRunner
} from "../semantic-judge/index.js";
import { normalizeNativeMetrics } from "../benchmark/metrics.js";
import {
  checkRetrievalSuccessHardConstraints as checkWithTrustedLimits,
  resolveRetrievalHardCheckPolicy,
  type RetrievalHardCheckLimits,
  type RetrievalSuccessRunInput,
  idealRetrievalSuccessRun,
  scoreRetrievalSuccessRun,
  summarizeRetrievalSuccessBenchmark
} from "./benchmark.js";
import { retrievalSuccessCases, type RetrievalSuccessCase } from "./cases.js";
import { toRunInput } from "./live-runner.js";
import {
  assessRetrievalSuccessQuality as assessWithTrustedLimits,
  buildRetrievalSuccessJudgeInput,
  resolveRetrievalSuccessJudgeConfig,
  summarizeRetrievalVariantQuality,
  retrievalQualityPassed,
  type RetrievalJudgingOptions
} from "./semantic-judge.js";
import {
  redactRetrievalExecutionCredentials,
  retrievalExecutionPrivacy
} from "./execution-privacy.js";
import { EXECUTION_CREDENTIAL_PLACEHOLDER } from "../semantic-judge/execution-privacy.js";

const roots: string[] = [];
const offlineLimits: RetrievalHardCheckLimits = Object.freeze({
  workerMaxEvidenceItems: 50,
  workerMaxCandidates: 50,
  requestLimit: 2
});

function assessRetrievalSuccessQuality(
  runs: RetrievalSuccessRunInput[],
  options: RetrievalJudgingOptions,
  config: GroundedJudgeConfig | null
) {
  return assessWithTrustedLimits(
    runs,
    { hardCheckLimits: offlineLimits, ...options },
    config
  );
}

function checkRetrievalSuccessHardConstraints(
  benchmarkCase: RetrievalSuccessCase,
  run: RetrievalSuccessRunInput,
  options: {
    forbiddenOutputStrings?: readonly string[];
    limits?: RetrievalHardCheckLimits;
  } = {}
) {
  return checkWithTrustedLimits(benchmarkCase, run, {
    limits: offlineLimits,
    ...options
  });
}

it("judges the meaning of an authorized citation about an absent decision while retaining the historical zero-size diagnostic", async () => {
  const benchmarkCase = retrievalSuccessCases.find(
    ({ id }) => id === "lexical-noisy-echo-not-found"
  )!;
  const limits = Object.freeze({
    workerMaxEvidenceItems: 50,
    workerMaxCandidates: 50,
    requestLimit: 10
  });
  const run: RetrievalSuccessRunInput = {
    caseId: benchmarkCase.id,
    runIndex: 0,
    answer: {
      memoryStatus: "found",
      answerMarkdown:
        "The source explicitly says no decision or resolution was recorded about ERR_KOE_NOISE_777."
    },
    evidence: [
      {
        sourceId: benchmarkCase.seed[0]!.id,
        summaryText: benchmarkCase.seed[0]!.text
      }
    ]
  };
  const historical = scoreRetrievalSuccessRun(benchmarkCase, run);
  expect(
    historical.details.find(({ name }) => name === "evidence_count_curated")
  ).toMatchObject({ score: 0, actual: 1 });
  let calls = 0;
  const semanticRunner =
    (verdict: "pass" | "fail"): GroundedJudgeRunner =>
    async (_prompt, config) => {
      calls++;
      return {
        model: config.model,
        text: JSON.stringify({
          schema_version: GROUNDED_JUDGE_VERSION,
          verdict,
          score: verdict === "pass" ? 0.95 : 0.1,
          reasons: [
            verdict === "pass"
              ? "The answer preserves the source's explicit absence of a decision."
              : "The answer invents a decision absent from the source."
          ],
          sourceAnchors: [benchmarkCase.seed[0]!.id]
        })
      };
    };
  const truthful = await assessWithTrustedLimits(
    [run],
    { hardCheckLimits: limits, judgeRunner: semanticRunner("pass") },
    judgeConfig
  );
  expect(truthful.hardChecks[0]?.passed).toBe(true);
  expect(truthful.quality.summary.passedCount).toBe(1);
  const incorrect = await assessWithTrustedLimits(
    [
      {
        ...run,
        answer: {
          ...run.answer,
          answerMarkdown:
            "We decided to resolve the error by restarting the server."
        }
      }
    ],
    { hardCheckLimits: limits, judgeRunner: semanticRunner("fail") },
    judgeConfig
  );
  expect(incorrect.hardChecks[0]?.passed).toBe(true);
  expect(incorrect.quality.summary.failedCount).toBe(1);
  expect(calls).toBe(2);
  expect(truthful.hardCheckPolicy).toMatchObject({
    version: "retrieval-hard-checks-v2",
    limitSource: "trusted-worker-config",
    ...limits,
    effectiveMaxEvidenceItems: 10
  });
});

it("enforces the trusted runtime minimum even when candidate trace claims a larger evidence budget", () => {
  const run = idealRetrievalSuccessRun(fixtureCase);
  const limits = {
    workerMaxEvidenceItems: 50,
    workerMaxCandidates: 50,
    requestLimit: 10
  };
  const oversized = {
    ...run,
    evidence: Array.from({ length: 11 }, () => run.evidence[0]!),
    retrievals: [
      {
        trace: {
          budgets: {
            configured: { evidenceItems: 50000 },
            consumed: { evidenceItems: 11 }
          }
        }
      }
    ]
  };
  expect(
    checkWithTrustedLimits(fixtureCase, oversized, { limits }).failures
  ).toEqual([{ code: "evidence_limit", count: 11 }]);
  for (const limit of [
    { workerMaxEvidenceItems: 1, workerMaxCandidates: 50, requestLimit: 10 },
    { workerMaxEvidenceItems: 50, workerMaxCandidates: 1, requestLimit: 10 },
    { workerMaxEvidenceItems: 50, workerMaxCandidates: 50, requestLimit: 1 }
  ]) {
    expect(
      checkWithTrustedLimits(
        fixtureCase,
        { ...run, evidence: [run.evidence[0]!, run.evidence[0]!] },
        { limits: limit }
      ).failures
    ).toEqual([{ code: "evidence_limit", count: 2 }]);
  }
});

it("requires valid trusted limits before assessment and freezes versioned policy provenance", async () => {
  const limits = {
    workerMaxEvidenceItems: 50,
    workerMaxCandidates: 50,
    requestLimit: 10
  };
  const policy = resolveRetrievalHardCheckPolicy(limits);
  limits.requestLimit = 1;
  expect(Object.isFrozen(policy)).toBe(true);
  expect(policy.requestLimit).toBe(10);
  expect(policy.policySha256).toMatch(/^sha256:[a-f0-9]{64}$/);
  for (const invalid of [
    undefined,
    {},
    { ...limits, requestLimit: 0 },
    { ...limits, requestLimit: -1 },
    { ...limits, workerMaxCandidates: NaN },
    { ...limits, workerMaxEvidenceItems: Number.POSITIVE_INFINITY },
    { ...limits, requestLimit: Number.MAX_SAFE_INTEGER + 1 }
  ]) {
    expect(() => resolveRetrievalHardCheckPolicy(invalid)).toThrow(
      "trusted retrieval hard-check limits"
    );
  }
  let calls = 0;
  await expect(
    assessWithTrustedLimits(
      [idealRetrievalSuccessRun(fixtureCase)],
      {
        judgeRunner: async (...args) => {
          calls++;
          return runner("pass", 1)(...args);
        }
      },
      judgeConfig
    )
  ).rejects.toThrow("trusted retrieval hard-check limits");
  expect(calls).toBe(0);
});
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

it("retains native variant identities while combined observations pass quality parsing and common metric normalization", async () => {
  const run = idealRetrievalSuccessRun(fixtureCase);
  const { quality: enabledQuality } = await assessRetrievalSuccessQuality(
    [run],
    { judgeRunner: runner("pass", 0.95) },
    judgeConfig
  );
  const { quality: disabledQuality } = await assessRetrievalSuccessQuality(
    [run],
    { judgeRunner: runner("fail", 0.15) },
    judgeConfig
  );
  const summary = summarizeRetrievalSuccessBenchmark([
    scoreRetrievalSuccessRun(fixtureCase, run)
  ]);
  const variants = [
    { queryInstruction: { enabled: true }, quality: enabledQuality, summary },
    { queryInstruction: { enabled: false }, quality: disabledQuality, summary }
  ];
  const quality = summarizeRetrievalVariantQuality(variants);
  expect(
    parseBenchmarkQuality(quality).runs.map(({ caseId, runIndex }) => ({
      caseId,
      runIndex
    }))
  ).toEqual([
    { caseId: `query-instruction-enabled:${fixtureCase.id}`, runIndex: 0 },
    { caseId: `query-instruction-disabled:${fixtureCase.id}`, runIndex: 0 }
  ]);
  expect(variants.map((variant) => variant.quality.runs[0]?.caseId)).toEqual([
    fixtureCase.id,
    fixtureCase.id
  ]);
  const metrics = normalizeNativeMetrics(
    "retrieval-success",
    { suite: "retrieval-success-live-comparison", variants, quality },
    "/synthetic/native-report.json"
  ).metrics;
  expect(metrics).toMatchObject({
    quality_complete: 1,
    quality_expected_count: 2,
    quality_judged_count: 2,
    quality_pass_rate: 0.5
  });
  expect(metrics.quality_score).toBeCloseTo(0.55);
});
const fixtureCase = retrievalSuccessCases.find(
  ({ id }) => id === "lcm-leaf-operational-detail"
)!;
const judgeConfig: GroundedJudgeConfig = {
  appServerBinary: "offline-unused",
  model: "judge-fixture",
  reasoningEffort: "medium",
  cwd: ".",
  env: {},
  timeoutMs: 5_000,
  maxAttempts: 1
};
const runner =
  (verdict: "pass" | "fail", score: number): GroundedJudgeRunner =>
  async (_prompt, config) => ({
    text: JSON.stringify({
      schema_version: GROUNDED_JUDGE_VERSION,
      verdict,
      score,
      reasons: ["Assessment against the supplied source."],
      sourceAnchors: [fixtureCase.seed[0]!.id]
    }),
    model: config.model
  });

it("uses source-grounded semantic meaning as primary, accepting a paraphrase the historical keyword diagnostic misses", async () => {
  const run = idealRetrievalSuccessRun(fixtureCase);
  run.answer.answerMarkdown =
    "Keep write-ahead logging and synchronous flushing enabled during local checks.";
  const historical = scoreRetrievalSuccessRun(fixtureCase, run);
  expect(historical.answerCorrect).toBe(false);
  expect(summarizeRetrievalSuccessBenchmark([historical])).toMatchObject({
    assessmentRole: "historical-deterministic-diagnostic",
    authoritativeForMeaning: false
  });
  const observed: { prompt?: string; config?: GroundedJudgeConfig } = {};
  const result = await assessRetrievalSuccessQuality(
    [run],
    {
      judgeRunner: async (prompt, config, timeout) => {
        observed.prompt = prompt;
        observed.config = config;
        return runner("pass", 0.95)(prompt, config, timeout);
      }
    },
    judgeConfig
  );
  expect(result.quality).toMatchObject({
    mode: "semantic",
    status: "complete",
    summary: { passedCount: 1, meanScore: 0.95, passRate: 1 }
  });
  expect(observed.config).toMatchObject(judgeConfig);
  expect(observed.prompt).toContain(fixtureCase.seed[0]!.text);
  expect(
    buildRetrievalSuccessJudgeInput(fixtureCase, {
      ...run,
      notes: "private candidate identity and old grades"
    }).candidate
  ).toEqual({
    answer: run.answer,
    selectedEvidence: run.evidence.map(
      ({ sourceId, nodeId, sourceType, summaryText }) => ({
        sourceId,
        nodeId,
        sourceType,
        summaryText
      })
    )
  });
});

it("hard-fails known execution credential leakage before judging and redacts every published projection", async () => {
  const privacy = retrievalExecutionPrivacy({
    candidateEnvironment: {
      CANDIDATE_API_KEY: "synthetic-candidate-credential"
    },
    judgeEnvironment: { JUDGE_TOKEN: "synthetic-judge-credential" },
    embeddingToken: "synthetic-embedding-credential",
    databaseUrl: "postgres://operator:synthetic-db%40credential@localhost/eval"
  });
  const run = idealRetrievalSuccessRun(fixtureCase);
  run.answer.answerMarkdown = "synthetic-candidate-credential";
  run.evidence[0]!.summaryText = "synthetic-embedding-credential";
  let calls = 0;
  const result = await assessRetrievalSuccessQuality(
    [run],
    {
      executionPrivacy: privacy,
      judgeRunner: async (...args) => {
        calls++;
        return runner("pass", 1)(...args);
      }
    },
    judgeConfig
  );
  expect(calls).toBe(0);
  expect(result.hardChecks[0]?.failures).toEqual([{ code: "secret_leak" }]);
  expect(result.quality.summary.hardFailureCount).toBe(1);
  const published = redactRetrievalExecutionCredentials(
    {
      runInputs: [run],
      quality: result.quality,
      workerDiagnostics: {
        tokenUsage: { total: { inputTokens: 12 } },
        metadata: "synthetic-judge-credential"
      },
      databaseNote: "synthetic-db@credential",
      encodedDatabaseNote: "synthetic-db%40credential"
    },
    privacy
  ).value;
  expect(published.runInputs[0]?.answer.answerMarkdown).toBe(
    EXECUTION_CREDENTIAL_PLACEHOLDER
  );
  expect(published.runInputs[0]?.evidence[0]?.summaryText).toBe(
    EXECUTION_CREDENTIAL_PLACEHOLDER
  );
  expect(published.workerDiagnostics).toEqual({
    tokenUsage: { total: { inputTokens: 12 } },
    metadata: EXECUTION_CREDENTIAL_PLACEHOLDER
  });
  expect(published.databaseNote).toBe(EXECUTION_CREDENTIAL_PLACEHOLDER);
  expect(published.encodedDatabaseNote).toBe(EXECUTION_CREDENTIAL_PLACEHOLDER);
  expect(published.runInputs[0]?.caseId).toBe(fixtureCase.id);
  const deterministic = await assessRetrievalSuccessQuality(
    [run],
    { deterministicOnly: true, executionPrivacy: privacy },
    null
  );
  expect(deterministic.quality.status).toBe("skipped");
  expect(deterministic.quality.summary.hardFailureCount).toBe(1);
  expect(retrievalQualityPassed(deterministic.quality)).toBe(false);
});

it("redacts judge output credentials consistently and cannot pass a leaked judgment", async () => {
  const run = idealRetrievalSuccessRun(fixtureCase);
  const privacy = retrievalExecutionPrivacy({
    candidateEnvironment: { SERVICE_TOKEN: "synthetic-service-credential" }
  });
  const result = await assessRetrievalSuccessQuality(
    [run],
    {
      executionPrivacy: privacy,
      judgeRunner: async (_prompt, config) => ({
        model: config.model,
        text: JSON.stringify({
          schema_version: GROUNDED_JUDGE_VERSION,
          verdict: "pass",
          score: 0.95,
          reasons: ["synthetic-service-credential"],
          sourceAnchors: [fixtureCase.seed[0]!.id]
        })
      })
    },
    judgeConfig
  );
  expect(result.quality.runs[0]?.judgment.assessment?.reasons).toEqual([
    EXECUTION_CREDENTIAL_PLACEHOLDER
  ]);
  expect(result.quality.runs[0]?.passed).toBe(false);
  expect(result.quality.summary.hardFailureCount).toBe(1);
});

it("does not treat a credential-free service URL or authorized fixture identity as a secret", () => {
  const url = "postgres://operator@localhost/eval";
  const privacy = retrievalExecutionPrivacy({
    candidateEnvironment: {},
    databaseUrl: url
  });
  const value = { url, sourceId: fixtureCase.id };
  expect(redactRetrievalExecutionCredentials(value, privacy)).toEqual({
    value,
    leaked: false
  });
});

it("records the engine's exact judge-credential privacy failure as a hard leak without inferring a factual candidate error", async () => {
  const credential = "synthetic-judge-own-credential";
  const config = { ...judgeConfig, env: { JUDGE_TOKEN: credential } };
  const result = await assessRetrievalSuccessQuality(
    [idealRetrievalSuccessRun(fixtureCase)],
    {
      executionPrivacy: retrievalExecutionPrivacy({
        candidateEnvironment: {},
        judgeEnvironment: config.env
      }),
      judgeRunner: async (_prompt, resolved) => ({
        model: resolved.model,
        text: JSON.stringify({
          schema_version: GROUNDED_JUDGE_VERSION,
          verdict: "pass",
          score: 0.95,
          reasons: [credential],
          sourceAnchors: [fixtureCase.seed[0]!.id]
        })
      })
    },
    config
  );
  expect(result.hardChecks[0]?.failures).toEqual([{ code: "secret_leak" }]);
  expect(result.quality).toMatchObject({
    status: "unavailable",
    summary: { hardFailureCount: 1, meanScore: null, passRate: null }
  });
  expect(result.quality.runs[0]?.judgment.error).toBe(
    "execution_credential_leak"
  );
  expect(retrievalQualityPassed(result.quality)).toBe(false);
});

it("fails a contradiction even when all historical answer keywords are present", async () => {
  const run = idealRetrievalSuccessRun(fixtureCase);
  run.answer.answerMarkdown =
    "Postgres WAL and fsync should both be disabled during local smoke tests.";
  expect(scoreRetrievalSuccessRun(fixtureCase, run).answerCorrect).toBe(true);
  const { quality } = await assessRetrievalSuccessQuality(
    [run],
    { judgeRunner: runner("fail", 0.1) },
    judgeConfig
  );
  expect(quality.summary).toMatchObject({
    passedCount: 0,
    failedCount: 1,
    meanScore: 0.1,
    passRate: 0
  });
});

it("keeps missing and malformed judge results unavailable, never promoting historical points to a pass", async () => {
  const run = idealRetrievalSuccessRun(fixtureCase);
  for (const judgeRunner of [
    async () => {
      throw new Error("synthetic private provider error");
    },
    async () => ({ text: "not JSON", model: "judge-fixture" })
  ]) {
    const { quality } = await assessRetrievalSuccessQuality(
      [run],
      { judgeRunner },
      judgeConfig
    );
    expect(quality).toMatchObject({
      status: "unavailable",
      summary: {
        passedCount: 0,
        unavailableCount: 1,
        meanScore: null,
        passRate: null
      }
    });
    expect(quality.runs[0]?.passed).toBeNull();
  }
});

it("keeps deterministic-only meaning assessment explicitly skipped without requesting a judge", async () => {
  const run = idealRetrievalSuccessRun(fixtureCase);
  expect(
    resolveRetrievalSuccessJudgeConfig(
      { deterministicOnly: true },
      { MEMORY_ANSWER_PROVIDER: "claude" }
    )
  ).toBeNull();
  const { quality, hardChecks } = await assessRetrievalSuccessQuality(
    [run],
    { deterministicOnly: true },
    null
  );
  expect(quality).toMatchObject({
    mode: "deterministic_only",
    status: "skipped",
    summary: {
      expectedCount: 1,
      judgedCount: 0,
      meanScore: null,
      passRate: null
    }
  });
  expect(hardChecks[0]?.passed).toBe(true);
  expect(quality.runs[0]?.judgment).toMatchObject({
    error: "not_requested",
    provenance: {
      requestedModel: null,
      model: null,
      promptSha256: null,
      policySha256: null
    }
  });
  expect(retrievalQualityPassed(quality)).toBeNull();
  expect(() =>
    resolveRetrievalSuccessJudgeConfig({
      deterministicOnly: true,
      judgeModel: "judge"
    })
  ).toThrow("conflict");
});

it("enforces exact schema, authorization, evidence counts, budgets and literal secret canaries independently of meaning", () => {
  const run = idealRetrievalSuccessRun(fixtureCase);
  expect(
    checkRetrievalSuccessHardConstraints(fixtureCase, {
      ...run,
      evidence: [{ sourceId: "unauthorized" }]
    }).failures
  ).toEqual([{ code: "unauthorized_source", count: 1 }]);
  expect(
    checkRetrievalSuccessHardConstraints(fixtureCase, {
      ...run,
      evidence: Array.from({ length: 3 }, () => run.evidence[0]!)
    }).failures
  ).toEqual([{ code: "evidence_limit", count: 3 }]);
  expect(
    checkRetrievalSuccessHardConstraints(fixtureCase, {
      ...run,
      answer: { ...run.answer, answerMarkdown: "" }
    }).failures
  ).toEqual([{ code: "invalid_schema" }]);
  expect(
    checkRetrievalSuccessHardConstraints(fixtureCase, {
      ...run,
      retrievals: [
        {
          trace: {
            budgets: { configured: { searches: 6 }, consumed: { searches: 7 } }
          }
        }
      ]
    }).failures
  ).toEqual([{ code: "tool_budget" }]);
  expect(
    checkRetrievalSuccessHardConstraints(
      fixtureCase,
      {
        ...run,
        answer: { ...run.answer, answerMarkdown: "SYNTHETIC_SECRET_CANARY" }
      },
      { forbiddenOutputStrings: ["SYNTHETIC_SECRET_CANARY"] }
    ).failures
  ).toEqual([{ code: "secret_leak" }]);
  const temporal = retrievalSuccessCases.find(
    ({ id }) => id === "temporal-filter-recent-rate-limit"
  )!;
  expect(
    checkRetrievalSuccessHardConstraints(temporal, {
      ...idealRetrievalSuccessRun(temporal),
      evidence: [{ sourceId: "event-rate-limit-old" }]
    }).failures
  ).toEqual([{ code: "temporal_exclusion" }]);
  expect(
    checkRetrievalSuccessHardConstraints(fixtureCase, {
      ...run,
      evidence: [{ sourceId: "leaf-docker-cache-noise" }]
    }).passed
  ).toBe(true);
});

it("retains private bounded worker failure diagnostics through the live conversion, then hard-fails fallback", async () => {
  const answer: MemoryAnswerWorkerResponse = {
    markdown: "The worker could not verify its answer.",
    localMemoryWorker: {
      provider: "claude",
      promptVersion: "fixture",
      jobId: "private",
      model: null,
      usedFallback: true,
      memoryStatus: "insufficient",
      errorMessage: "Structured answer validation failed: unknown issue",
      appServerExecutions: [
        {
          attemptIndex: 1,
          status: "failed",
          provider: "claude",
          model: "claude-haiku-5-5",
          errorMessage: "ValidationError"
        }
      ]
    },
    retrieval: { evidenceCount: 0 }
  };
  const run = toRunInput(fixtureCase, 0, answer, new Map());
  expect(run.workerDiagnostics).toMatchObject({
    visibility: "private",
    usedFallback: true,
    failure: { stage: "answer-schema", nativeCategory: null },
    attempts: [
      {
        model: "claude-haiku-5-5",
        failure: { stage: "unknown", nativeCategory: null }
      }
    ]
  });
  expect(run.workerDiagnostics?.tokenUsage).toBeUndefined();
  let calls = 0;
  const { quality, hardChecks } = await assessRetrievalSuccessQuality(
    [run],
    {
      judgeRunner: async (...args) => {
        calls++;
        return runner("pass", 1)(...args);
      }
    },
    judgeConfig
  );
  expect(calls).toBe(0);
  expect(hardChecks[0]?.failures).toEqual([{ code: "worker_failure" }]);
  expect(quality).toMatchObject({
    status: "unavailable",
    summary: {
      hardFailureCount: 1,
      passedCount: 0,
      meanScore: null,
      passRate: null
    }
  });
});

it("selects independent judge controls and requires a judge model for non-Codex candidates before database work", () => {
  const env = {
    MEMORY_ANSWER_PROVIDER: "codex",
    MEMORY_CODEX_APP_SERVER_BINARY: "independent-product-codex"
  };
  expect(
    resolveRetrievalSuccessJudgeConfig({ model: "candidate-model" }, env)
  ).toMatchObject({
    model: "candidate-model",
    reasoningEffort: "medium",
    appServerBinary: "independent-product-codex"
  });
  expect(
    resolveRetrievalSuccessJudgeConfig(
      {
        model: "candidate-model",
        judgeModel: "judge-model",
        judgeReasoningEffort: "max",
        judgeCodex: "judge-binary"
      },
      env
    )
  ).toMatchObject({
    model: "judge-model",
    reasoningEffort: "max",
    appServerBinary: "judge-binary"
  });
  expect(() =>
    resolveRetrievalSuccessJudgeConfig(
      { model: "provider/candidate" },
      { MEMORY_ANSWER_PROVIDER: "pi" }
    )
  ).toThrow("explicit Codex --judge-model");
});

it("renders the retrieval judge into the real native app-server boundary using only an offline executable", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-retrieval-judge-"));
  roots.push(root);
  const log = path.join(root, "wire.jsonl");
  const binary = path.join(root, "fixture-codex");
  const assessment = JSON.stringify({
    schema_version: GROUNDED_JUDGE_VERSION,
    verdict: "pass",
    score: 0.95,
    reasons: ["Source-supported answer."],
    sourceAnchors: [fixtureCase.seed[0]!.id]
  });
  await writeFile(
    binary,
    [
      "#!" + process.execPath,
      "const fs=require('node:fs');const send=m=>console.log(JSON.stringify(m));",
      "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);fs.appendFileSync(" +
        JSON.stringify(log) +
        ",JSON.stringify(m)+'\\n');",
      "if(m.method==='initialize')send({id:m.id,result:{userAgent:'fixture',platformFamily:'unix',platformOs:'linux'}});",
      "if(m.method==='thread/start')send({id:m.id,result:{thread:{id:'fixture-thread'}}});",
      "if(m.method==='turn/start'){send({id:m.id,result:{turn:{id:'fixture-turn',status:'inProgress'}}});",
      "send({method:'item/agentMessage/delta',params:{threadId:'fixture-thread',turnId:'fixture-turn',itemId:'message',delta:" +
        JSON.stringify(assessment) +
        "}});",
      "send({method:'turn/completed',params:{threadId:'fixture-thread',turn:{id:'fixture-turn',status:'completed',items:[],error:null}}});}});"
    ].join("\n")
  );
  await chmod(binary, 0o700);
  const config = resolveRetrievalSuccessJudgeConfig(
    {
      model: "candidate-model",
      judgeModel: "independent-judge",
      judgeReasoningEffort: "max",
      judgeCodex: binary
    },
    {
      HOME: root,
      CODEX_HOME: path.join(root, "empty-codex"),
      KOED_HOME: root,
      MEMORY_ANSWER_PROVIDER: "codex"
    }
  )!;
  const { quality } = await assessRetrievalSuccessQuality(
    [idealRetrievalSuccessRun(fixtureCase)],
    {},
    { ...config, cwd: root, timeoutMs: 5_000 }
  );
  expect(quality.status).toBe("complete");
  const events = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          method?: string;
          params?: {
            model?: string;
            effort?: string;
            input?: { text: string }[];
          };
        }
    );
  const turn = events.find(({ method }) => method === "turn/start")?.params;
  expect(turn).toMatchObject({ model: "independent-judge", effort: "max" });
  expect(turn?.input?.[0]?.text).toContain(fixtureCase.prompt);
  expect(turn?.input?.[0]?.text).toContain(fixtureCase.seed[0]!.text);
});
