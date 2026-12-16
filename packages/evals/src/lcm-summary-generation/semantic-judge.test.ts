import { describe, expect, it } from "vitest";
import { resolveLcmSummaryWorkerConfig } from "@koed-labs/mcp-server";
import {
  GROUNDED_JUDGE_VERSION,
  type GroundedJudgeConfig
} from "../semantic-judge/index.js";
import { scoreLcmSummaryRun } from "./benchmark.js";
import { runLcmSummaryBenchmark } from "./runner.js";
import {
  buildLcmSummarySemanticJudgePrompt,
  judgeLcmSummaryRun,
  lcmSummaryHardChecks,
  parseLcmSummarySemanticJudgeOutput,
  runLcmSummarySemanticJudgeReport
} from "./semantic-judge.js";
import { mustCase, passingJudgeOutput, passingOutput } from "./test-helpers.js";

const config: GroundedJudgeConfig = {
  appServerBinary: "offline-fixture",
  model: "judge-model",
  reasoningEffort: "medium",
  timeoutMs: 1000,
  cwd: process.cwd(),
  env: {}
};
const benchmarkCase = mustCase("accepted-decision-ai-client-synthesis");
const score = (text?: string) =>
  scoreLcmSummaryRun(benchmarkCase, {
    caseId: benchmarkCase.id,
    runIndex: 0,
    output: {
      ...passingOutput(benchmarkCase),
      ...(text ? { summary_text: text } : {})
    },
    model: "CANDIDATE_MODEL_MUST_NOT_LEAK"
  });

describe("LCM semantic-primary assessment", () => {
  it("parses the new strict grounded result and rejects old or invalid output", () => {
    expect(
      parseLcmSummarySemanticJudgeOutput(passingJudgeOutput()).schema_version
    ).toBe(GROUNDED_JUDGE_VERSION);
    for (const text of [
      "not json",
      passingJudgeOutput({ schema_version: "lcm-summary-semantic-judge-v2" }),
      passingJudgeOutput({ score: 1.1 }),
      passingJudgeOutput({ verdict: "maybe" }),
      passingJudgeOutput({ oldGrade: 1 })
    ])
      expect(() => parseLcmSummarySemanticJudgeOutput(text)).toThrow();
  });
  it("accepts a judged faithful paraphrase despite failed phrase diagnostics", async () => {
    const run = score(
      "Evidence is delivered by the service; composing the answer is the subscriber's connected assistant's responsibility."
    );
    expect(run.passed).toBe(false);
    expect(lcmSummaryHardChecks(benchmarkCase, run)).toEqual({
      schema: true,
      sensitiveLiteralAbsent: true,
      sourceResolution: true
    });
    const result = await judgeLcmSummaryRun(benchmarkCase, run, {
      config,
      runner: async () => ({
        text: passingJudgeOutput(),
        model: "observed-judge"
      })
    });
    expect(result).toMatchObject({
      status: "judged",
      passed: true,
      model: "observed-judge"
    });
    expect(result.judgment.provenance).toMatchObject({
      requestedModel: "judge-model",
      reasoningEffort: "medium",
      threshold: 0.85
    });
  });
  it("uses only source facts, task, examples and candidate, not identities or grades", () => {
    const run = score();
    const prompt = buildLcmSummarySemanticJudgePrompt({
      benchmarkCase,
      summary: run.parsedSummary!,
      threshold: 0.85
    });
    expect(prompt).toContain("Equivalent paraphrases");
    expect(prompt).toContain(benchmarkCase.node.sourceItems[0]!.text!);
    expect(prompt).not.toContain("CANDIDATE_MODEL_MUST_NOT_LEAK");
    expect(prompt).not.toContain("deterministicScore");
    expect(prompt).not.toContain("scoreRatio");
    expect(prompt).not.toContain(benchmarkCase.id);
  });
  it("does not turn missing or failed judging into deterministic success", async () => {
    const result = await judgeLcmSummaryRun(benchmarkCase, score(), {
      config,
      runner: async () => {
        throw new Error("private failure");
      }
    });
    expect(result).toMatchObject({
      status: "error",
      passed: false,
      judgment: { status: "unavailable", error: "judge_failed" }
    });
    expect(JSON.stringify(result)).not.toContain("private failure");
  });
  it("rejects fabricated lexical anchors before judging", async () => {
    const run = score();
    run.parsedSummary!.lexical_anchors = ["fabricated source quote"];
    let calls = 0;
    const result = await judgeLcmSummaryRun(benchmarkCase, run, {
      config,
      runner: async () => {
        calls++;
        throw new Error("must not run");
      }
    });
    expect(calls).toBe(0);
    expect(result).toMatchObject({
      passed: false,
      skippedReason: "hard_check_failed",
      hardChecks: { sourceResolution: false }
    });
  });
  it("blocks sensitive exact literals without sending leaked text to a judge", async () => {
    const secretCase = mustCase("secret-like-value-redaction");
    const run = scoreLcmSummaryRun(secretCase, {
      caseId: secretCase.id,
      runIndex: 0,
      output: {
        ...passingOutput(secretCase),
        summary_text: "The API Token is koed_live_secret_abc123"
      }
    });
    let calls = 0;
    const result = await judgeLcmSummaryRun(secretCase, run, {
      config,
      runner: async () => {
        calls++;
        throw new Error("must not run");
      }
    });
    expect(calls).toBe(0);
    expect(result.hardChecks.sensitiveLiteralAbsent).toBe(false);
    expect(result.passed).toBe(false);
  });
  it("reports a complete primary quality assessment with legacy diagnostics retained", async () => {
    const report = await runLcmSummaryBenchmark({
      caseIds: [benchmarkCase.id],
      runs: 1,
      config: resolveLcmSummaryWorkerConfig({}, { model: "candidate" }),
      runner: async () => ({
        text: JSON.stringify(passingOutput(benchmarkCase)),
        model: "candidate"
      })
    });
    const before = JSON.stringify(report);
    const judged = await runLcmSummarySemanticJudgeReport({
      report,
      config,
      runner: async () => ({
        text: passingJudgeOutput(),
        model: "observed-judge"
      })
    });
    expect(judged.quality).toMatchObject({
      schema_version: "koed-benchmark-quality-v1",
      status: "complete",
      summary: { judgedCount: 1, passedCount: 1, meanScore: 0.94, passRate: 1 }
    });
    expect(JSON.stringify(report)).toBe(before);
  });
  it("does not report partial quality averages when any judge is unavailable", async () => {
    const report = await runLcmSummaryBenchmark({
      caseIds: [benchmarkCase.id],
      runs: 2,
      config: resolveLcmSummaryWorkerConfig({}, { model: "candidate" }),
      runner: async () => ({
        text: JSON.stringify(passingOutput(benchmarkCase)),
        model: "candidate"
      })
    });
    let calls = 0;
    const judged = await runLcmSummarySemanticJudgeReport({
      report,
      config,
      runner: async () => {
        if (calls++ === 0)
          return { text: passingJudgeOutput(), model: "judge" };
        throw new Error("unavailable");
      }
    });
    expect(judged.quality).toMatchObject({
      status: "unavailable",
      summary: {
        expectedCount: 2,
        judgedCount: 1,
        unavailableCount: 1,
        meanScore: null,
        passRate: null
      }
    });
  });
});
