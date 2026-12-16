import {
  LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION,
  type StructuredLcmSummary
} from "@koed-labs/core";
import {
  lcmSummaryBenchmarkCases,
  type LcmSummaryBenchmarkCase
} from "./cases.js";
import { GROUNDED_JUDGE_VERSION } from "../semantic-judge/index.js";

const caseById = new Map(
  lcmSummaryBenchmarkCases.map((benchmarkCase) => [
    benchmarkCase.id,
    benchmarkCase
  ])
);

export const mustCase = (id: string): LcmSummaryBenchmarkCase => {
  const benchmarkCase = caseById.get(id);
  if (!benchmarkCase) {
    throw new Error(`Missing LCM summary benchmark case ${id}`);
  }
  return benchmarkCase;
};

const emptySummary = (): StructuredLcmSummary => ({
  schema_version: LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION,
  title: "Benchmark Summary",
  summary_text: "",
  lexical_anchors: []
});

const addToSummary = (summary: StructuredLcmSummary, value: string): void => {
  summary.summary_text = [summary.summary_text, value]
    .filter(Boolean)
    .join(" ");
};

const textForMatch = (
  claim: LcmSummaryBenchmarkCase["expected"]["requiredClaims"][number]
): string =>
  [
    ...(claim.match.exactPhrases ?? []),
    ...(claim.match.phraseGroups?.map((group) => group[0] ?? "") ?? []),
    ...(claim.match.allTerms ?? []),
    ...(claim.match.anyTermGroups?.map((group) => group[0] ?? "") ?? [])
  ]
    .filter(Boolean)
    .join(" ");

export const passingOutput = (
  benchmarkCase: LcmSummaryBenchmarkCase
): StructuredLcmSummary => {
  const summary = emptySummary();
  for (const claim of benchmarkCase.expected.requiredClaims) {
    addToSummary(summary, textForMatch(claim));
  }
  if (!summary.summary_text) {
    summary.summary_text = benchmarkCase.expected.requiredClaims
      .map((claim) => textForMatch(claim))
      .join(" ");
  }
  return summary;
};

export const passingJudgeOutput = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    schema_version: GROUNDED_JUDGE_VERSION,
    verdict: "pass",
    score: 0.94,
    reasons: ["The candidate summary is faithful and useful."],
    sourceAnchors: ["source-1"],
    ...overrides
  });
