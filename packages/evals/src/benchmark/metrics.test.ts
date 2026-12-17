import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extractJobMetrics, normalizeNativeMetrics } from "./metrics.js";
import type { BenchmarkJob } from "./types.js";
import {
  summarizeBenchmarkQuality,
  type GroundedJudgeResult
} from "../semantic-judge/index.js";

const source = "/results/native-report.json";
const score = {
  runs: [
    { score: 2, maxScore: 4 },
    { score: 0, maxScore: 4 }
  ],
  totalScore: 2,
  maxScore: 8,
  averageScoreRatio: 0.25
};

const usageReport = (terminalUsage: unknown) => ({
  runs: [{ caseId: "usage-case", runIndex: 0, score: 1, maxScore: 1 }],
  totalScore: 1,
  maxScore: 1,
  nativeTraces: [
    {
      caseId: "usage-case",
      runIndex: 0,
      trace: {
        terminalUsage,
        usage: [{ input_tokens: 999999, output_tokens: 999999 }],
        events: [{ usage: { input_tokens: 888888, output_tokens: 888888 } }]
      }
    }
  ]
});
const claudeTerminal = {
  usage: {
    input_tokens: 8,
    cache_creation_input_tokens: 4420,
    cache_read_input_tokens: 31313,
    output_tokens: 654,
    iterations: [{ input_tokens: 200, output_tokens: 100 }]
  },
  modelUsage: { "claude-fixture": { costUSD: 0.00152493, costBasis: "list" } }
};

describe("native benchmark metric normalization", () => {
  const judgment: GroundedJudgeResult = {
    status: "judged",
    passed: true,
    latencyMs: 1,
    assessment: {
      schema_version: "source-grounded-judge-v1",
      verdict: "pass",
      score: 0.98,
      reasons: ["The source decision is preserved."],
      sourceAnchors: ["source-1"]
    },
    provenance: {
      version: "source-grounded-judge-v1",
      requestedModel: "test-judge",
      model: "test-judge",
      reasoningEffort: "medium",
      promptSha256: `sha256:${"a".repeat(64)}`,
      policySha256: `sha256:${"b".repeat(64)}`,
      threshold: 0.85
    }
  };
  const quality = (hardChecksPassed = true, available = true) =>
    summarizeBenchmarkQuality({
      mode: "semantic",
      runs: [
        {
          caseId: "case-1",
          runIndex: 0,
          hardChecksPassed,
          judgment: available
            ? judgment
            : {
                ...judgment,
                status: "unavailable",
                passed: false,
                assessment: undefined,
                error: "hard_check_failed",
                provenance: {
                  ...judgment.provenance,
                  model: null,
                  promptSha256: null,
                  policySha256: null
                }
              },
          passed: null
        }
      ]
    });

  it("keeps primary semantic assessment separate from legacy retrieval points and preserves its root provenance", () => {
    const result = normalizeNativeMetrics(
      "retrieval-success",
      { summary: score, quality: quality() },
      source
    );
    expect(result.metrics).toMatchObject({
      total_score: 2,
      max_score: 8,
      quality_score: 0.98,
      quality_pass_rate: 1,
      quality_expected_count: 1,
      quality_judged_count: 1,
      quality_hard_failure_count: 0
    });
    expect(result.metric_provenance?.quality_score?.json_paths).toEqual([
      "$.quality.summary.meanScore"
    ]);
    expect(result.metric_provenance?.total_score?.json_paths).toEqual([
      "$.summary.totalScore"
    ]);
  });

  it("retains a known hard failure without inventing missing semantic scores", () => {
    const result = normalizeNativeMetrics(
      "retrieval-success",
      { summary: score, quality: quality(false, false) },
      source
    );
    expect(result.metrics).toMatchObject({
      quality_score: null,
      quality_pass_rate: null,
      quality_complete: 0,
      quality_hard_failure_count: 1,
      quality_failed_count: 1,
      quality_unavailable_count: 1
    });
    const skipped = summarizeBenchmarkQuality({
      mode: "deterministic_only",
      runs: [],
      expectedCount: 1
    });
    expect(
      normalizeNativeMetrics(
        "retrieval-success",
        { summary: score, quality: skipped },
        source
      ).metrics
    ).toMatchObject({
      quality_semantic_enabled: 0,
      quality_score: null,
      quality_pass_rate: null
    });
  });

  it("rejects forged semantic summary counts instead of trusting a native claimed pass", () => {
    const forged = quality();
    forged.summary.judgedCount = 2;
    expect(() =>
      normalizeNativeMetrics(
        "retrieval-success",
        { summary: score, quality: forged },
        source
      )
    ).toThrow();
  });

  it("keeps retrieval comparison variants and their semantic provenance separate", () => {
    const variants = [false, true].map((enabled) => ({
      queryInstruction: { enabled },
      summary: score,
      quality: quality()
    }));
    const aggregate = summarizeBenchmarkQuality({
      mode: "semantic",
      runs: variants.flatMap((variant) =>
        variant.quality.runs.map((run) => ({
          ...run,
          caseId: `${variant.queryInstruction.enabled ? "enabled" : "disabled"}:${run.caseId}`
        }))
      )
    });
    const result = normalizeNativeMetrics(
      "retrieval-success",
      { variants, quality: aggregate },
      source
    );
    expect(result.metrics).toMatchObject({
      quality_expected_count: 2,
      quality_score: 0.98,
      "query_instruction.enabled.quality_score": 0.98,
      "query_instruction.disabled.score_ratio": 0.25
    });
    expect(
      result.metric_provenance?.["query_instruction.enabled.quality_score"]
        ?.json_paths
    ).toEqual(["$.variants[1].quality.summary.meanScore"]);
    expect(() =>
      normalizeNativeMetrics(
        "retrieval-success",
        { variants: [variants[0], variants[0]] },
        source
      )
    ).toThrow("Duplicate retrieval comparison");
  });

  it("uses Claude terminal totals once and preserves exclusive cache accounting", () => {
    const result = normalizeNativeMetrics(
      "tool-choice",
      usageReport(claudeTerminal),
      source
    );
    expect(result.metrics).toMatchObject({
      score_ratio: 1,
      native_terminal_usage_expected_count: 1,
      native_terminal_usage_observed_count: 1,
      native_claude_input_tokens_raw: 8,
      native_claude_cache_creation_input_tokens: 4420,
      native_claude_cache_read_input_tokens: 31313,
      native_claude_total_input_tokens: 35741,
      native_claude_output_tokens: 654,
      native_codex_input_tokens_raw: null,
      native_cli_list_cost_usd: 0.00152493
    });
    expect(
      result.metric_provenance?.native_cli_list_cost_usd?.normalization
    ).toContain("not actual billing");
    expect(
      result.metric_provenance?.native_claude_total_input_tokens?.json_paths
    ).toEqual(["$.nativeTraces[*].trace.terminalUsage.usage"]);
  });

  it("keeps Codex cached tokens inside raw input instead of adding them again", () => {
    const result = normalizeNativeMetrics(
      "tool-choice",
      usageReport({
        usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 }
      }),
      source
    );
    expect(result.metrics).toMatchObject({
      native_codex_input_tokens_raw: 100,
      native_codex_cached_input_tokens: 40,
      native_codex_uncached_input_tokens: 60,
      native_codex_output_tokens: 7,
      native_claude_total_input_tokens: null,
      native_cli_list_cost_usd: null
    });
    expect(
      result.metric_provenance?.native_codex_input_tokens_raw?.normalization
    ).toContain("not directly comparable");
  });

  it("reads async nativeTrace terminal usage without counting overlapping stream snapshots", () => {
    const result = normalizeNativeMetrics(
      "async-recall",
      {
        runs: [
          {
            passed: true,
            advisory: { score: 3, maxScore: 3 },
            nativeTrace: {
              terminalUsage: claudeTerminal,
              usage: [claudeTerminal.usage, claudeTerminal.usage]
            }
          }
        ]
      },
      source
    );
    expect(result.metrics).toMatchObject({
      pass_rate: 1,
      native_claude_output_tokens: 654,
      native_cli_list_cost_usd: 0.00152493
    });
    expect(
      result.metric_provenance?.native_claude_output_tokens?.json_paths
    ).toEqual(["$.runs[*].nativeTrace.terminalUsage.usage"]);
  });

  it("does not sum partially missing observations or use historical stream-only usage", () => {
    const report = usageReport(claudeTerminal);
    const missing = { caseId: "missing", runIndex: 0, score: 0, maxScore: 1 };
    const result = normalizeNativeMetrics(
      "tool-choice",
      {
        ...report,
        runs: [...report.runs, missing],
        totalScore: 1,
        maxScore: 2,
        nativeTraces: [
          ...report.nativeTraces,
          {
            caseId: "missing",
            runIndex: 0,
            trace: { usage: [claudeTerminal.usage] }
          }
        ]
      },
      source
    );
    expect(result.metrics).toMatchObject({
      score_ratio: 0.5,
      native_terminal_usage_expected_count: 2,
      native_terminal_usage_observed_count: 1,
      native_claude_input_tokens_raw: null,
      native_cli_list_cost_usd: null
    });
    expect(
      result.metric_provenance?.native_cli_list_cost_usd?.normalization
    ).toContain("no partial sum");
    expect(
      normalizeNativeMetrics("tool-choice", usageReport(undefined), source)
        .metrics.native_codex_input_tokens_raw
    ).toBeNull();
  });

  it.each([
    { usage: { input_tokens: -1, cached_input_tokens: 0, output_tokens: 2 } },
    { usage: { input_tokens: 4, cached_input_tokens: 5, output_tokens: 2 } },
    { usage: { input_tokens: "4", output_tokens: 2 } },
    {
      usage: {
        input_tokens: 4,
        cached_input_tokens: 0,
        cache_read_input_tokens: 1,
        cache_creation_input_tokens: 1,
        output_tokens: 2
      }
    },
    { usage: { input_tokens: 4, output_tokens: Infinity } }
  ])(
    "preserves valid scores when optional terminal usage is malformed",
    (terminal) => {
      const result = normalizeNativeMetrics(
        "tool-choice",
        usageReport(terminal),
        source
      );
      expect(result.metrics).toMatchObject({
        score_ratio: 1,
        native_terminal_usage_invalid_count: 1,
        native_codex_input_tokens_raw: null,
        native_claude_total_input_tokens: null
      });
    }
  );

  it("requires explicit list-price basis and complete model cost coverage", () => {
    const result = normalizeNativeMetrics(
      "tool-choice",
      usageReport({
        ...claudeTerminal,
        modelUsage: {
          first: { costUSD: 0.1, costBasis: "list" },
          second: { costUSD: 0.2, costBasis: "list" }
        }
      }),
      source
    );
    expect(result.metrics.native_cli_list_cost_usd).toBeCloseTo(0.3);
    for (const modelUsage of [
      { first: { costUSD: 0.1 } },
      { first: { costUSD: 0.1, costBasis: "list" }, second: {} },
      { first: { costUSD: -1, costBasis: "list" } }
    ])
      expect(
        normalizeNativeMetrics(
          "tool-choice",
          usageReport({ ...claudeTerminal, modelUsage }),
          source
        ).metrics.native_cli_list_cost_usd
      ).toBeNull();
  });

  it("rejects duplicate case/run traces without discarding suite scores", () => {
    const report = usageReport(claudeTerminal);
    const result = normalizeNativeMetrics(
      "tool-choice",
      {
        ...report,
        nativeTraces: [...report.nativeTraces, ...report.nativeTraces]
      },
      source
    );
    expect(result.metrics.score_ratio).toBe(1);
    expect(result.metrics.native_cli_list_cost_usd).toBeNull();
    expect(
      result.metric_provenance?.native_cli_list_cost_usd?.normalization
    ).toContain("do not uniquely match");
  });
  it("preserves native penalty scores instead of dropping unsuccessful model trials", () => {
    expect(
      normalizeNativeMetrics(
        "tool-choice",
        { runs: [{ score: -1, maxScore: 15 }], totalScore: -1, maxScore: 15 },
        source
      ).metrics
    ).toMatchObject({
      sample_count: 1,
      total_score: -1,
      max_score: 15,
      score_ratio: -1 / 15
    });
  });
  it("counts failed deterministic checks and omits placeholder cost", () => {
    const result = normalizeNativeMetrics(
      "general-memory",
      {
        results: [{ passed: true }, { passed: false }],
        totals: { passed: 1, failed: 1, latencyMs: 42, costUsd: 0 }
      },
      source
    );
    expect(result.metrics).toEqual({
      sample_count: 2,
      passed_count: 1,
      failed_count: 1,
      pass_rate: 0.5,
      total_latency_ms: 42
    });
    expect(result.metric_provenance?.pass_rate).toMatchObject({
      source_file: source,
      json_paths: ["$.results[*].passed"]
    });
  });

  it.each([
    "tool-choice",
    "retrieval-success",
    "worker-json",
    "curated-memory-intake",
    "lcm-summary-generation"
  ])("retains weighted scores and observation counts for %s", (suite) => {
    const runs = score.runs.map((run, index) => ({
      ...run,
      passed: index === 0
    }));
    expect(
      normalizeNativeMetrics(
        suite,
        { ...score, runs, validJsonRate: 0.5 },
        source
      ).metrics
    ).toMatchObject({
      sample_count: 2,
      total_score: 2,
      max_score: 8,
      score_ratio: 0.25,
      valid_json_rate: 0.5
    });
  });

  it("uses null for empty denominators, not perfect or zero quality", () => {
    expect(
      normalizeNativeMetrics(
        "worker-json",
        { runs: [], totalScore: 0, maxScore: 0, validJsonRate: 0 },
        source
      ).metrics
    ).toMatchObject({
      sample_count: 0,
      score_ratio: null,
      valid_json_rate: null
    });
  });

  it("handles live retrieval and workflow summary envelopes with correct source paths", () => {
    const result = normalizeNativeMetrics(
      "retrieval-success",
      { summary: { ...score, answerCorrectRate: 0.5 } },
      source
    );
    expect(result.metrics.answer_correct_rate).toBe(0.5);
    expect(result.metric_provenance?.score_ratio?.json_paths).toContain(
      "$.summary.totalScore"
    );
    expect(
      normalizeNativeMetrics(
        "curated-memory-intake",
        { summary: score },
        source
      ).metrics.score_ratio
    ).toBe(0.25);
  });

  it("keeps combined recall components separate", () => {
    const result = normalizeNativeMetrics(
      "memory-recall",
      {
        toolChoice: score,
        retrievalSuccess: { summary: score },
        combined: { averageScoreRatio: 1 }
      },
      source
    );
    expect(result.metrics).toMatchObject({
      "tool-choice.score_ratio": 0.25,
      "retrieval-success.score_ratio": 0.25
    });
    expect(
      Object.keys(result.metrics).every(
        (key) =>
          key.startsWith("tool-choice.") || key.startsWith("retrieval-success.")
      )
    ).toBe(true);
  });

  it("separates required async protocol passes from advisory scoring", () => {
    const result = normalizeNativeMetrics(
      "async-recall",
      {
        provenance: "scripted_reference_not_model_behavior",
        runs: [
          { passed: true, advisory: { score: 1, maxScore: 4 } },
          { passed: false, advisory: { score: 3, maxScore: 3 } }
        ]
      },
      source
    );
    expect(result.metrics).toMatchObject({
      failed_count: 1,
      pass_rate: 0.5,
      advisory_score_ratio: 4 / 7
    });
  });

  it("keeps Arena layer/arm metrics and native repeated sample counts separate", () => {
    const entry = {
      armId: "bm25",
      completedRuns: 2,
      failedRuns: 1,
      skippedRuns: 0,
      repeatedRunCaseCount: 1,
      repeatedRunSampleCount: 2,
      meanNdcg: 0.7,
      meanEvidenceGroupRecall: 0.5,
      meanSemanticScore: null,
      meanCorrectness: null,
      meanCostUsd: null,
      meanWallTimeMs: 10,
      standardDeviationNdcg: 0.1
    };
    const result = normalizeNativeMetrics(
      "retrieval-arena",
      {
        leaderboards: {
          retrieval_only: [entry],
          product: [{ ...entry, armId: "koed-production", meanNdcg: 0.9 }]
        }
      },
      source
    );
    expect(result.metrics["arena.retrieval_only.bm25.failedRuns"]).toBe(1);
    expect(result.metrics["arena.product.koed-production.meanNdcg"]).toBe(0.9);
    expect(
      result.metrics["arena.retrieval_only.bm25.repeatedRunSampleCount"]
    ).toBe(2);
  });

  it("preserves replay missing outcomes and conditions without pooling", () => {
    const result = normalizeNativeMetrics(
      "experience-replay",
      {
        attempts: [
          { condition: "no_memory", reward: 0 },
          { condition: "relevant_full", reward: 1 },
          {
            condition: "relevant_full",
            reward: null,
            failureCategory: "infrastructure"
          }
        ]
      },
      source
    );
    expect(result.metrics).toMatchObject({
      "replay.no_memory.observed_mean_reward": 0,
      "replay.relevant_full.attempt_count": 2,
      "replay.relevant_full.missing_reward_count": 1,
      "replay.relevant_full.failure_count": 1,
      "replay.relevant_full.observed_mean_reward": 1
    });
  });

  it.each([NaN, Infinity, -1, 1.1, "1"])(
    "rejects invalid ratio %s",
    (value) => {
      expect(() =>
        normalizeNativeMetrics(
          "tool-choice",
          { ...score, memoryCallRate: value },
          source
        )
      ).toThrow("Invalid native metric");
    }
  );

  it("reads explicit report files independently of process output or success", async () => {
    const directory = await mkdtemp(join(tmpdir(), "koed-metrics-"));
    try {
      await writeFile(join(directory, "report.json"), JSON.stringify(score));
      const job = {
        suite: "tool-choice",
        command: { args: ["--out=report.json"], cwd: directory }
      } as BenchmarkJob;
      expect(
        (await extractJobMetrics(job, directory)).metrics.score_ratio
      ).toBe(0.25);
      const unavailable = await extractJobMetrics(
        { ...job, command: { ...job.command, args: [] } },
        directory
      );
      expect(unavailable.metrics).toEqual({});
      expect(unavailable.reason).toContain("exit status is not a score");
      await writeFile(join(directory, "report.json"), "partial json");
      const malformed = await extractJobMetrics(job, directory);
      expect(malformed.metrics).toEqual({});
      expect(malformed.reason).toContain("Native metrics unavailable");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
