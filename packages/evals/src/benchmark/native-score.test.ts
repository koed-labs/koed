import { describe, expect, it } from "vitest";
import { readNativeScore } from "./native-score.js";

describe("saved native benchmark scores", () => {
  it("preserves BEAM ordering tau separately from rubric and combined diagnostics", () => {
    expect(
      readNativeScore("beam", {
        score: {
          metric: "tau_norm",
          score: 0.34,
          llm_judge_score: 0.5,
          eventOrdering: { final_score: 0.136 }
        }
      })
    ).toEqual({
      metric: "tau_norm",
      score: 0.34,
      kind: "beam-ordering",
      diagnostics: {
        llm_judge_score: 0.5,
        event_ordering_final_score: 0.136
      }
    });
  });

  it("preserves ordinary BEAM rubric scores", () => {
    expect(
      readNativeScore("beam", {
        score: {
          metric: "llm_judge_score",
          score: 0.75,
          llm_judge_score: 0.75
        }
      })
    ).toEqual({
      metric: "llm_judge_score",
      score: 0.75,
      kind: "beam-rubric",
      diagnostics: { llm_judge_score: 0.75 }
    });
  });

  it.each([
    ["longmemeval", "longmemeval-upstream-rubric-luna-adaptation", 1],
    ["memoryagentbench", "substring_exact_match", 0],
    ["memoryagentbench", "future_native_metric", -2.5]
  ])("preserves %s native grade %s exactly", (suite, metric, value) => {
    expect(
      readNativeScore(String(suite), { grade: { metric, value } })
    ).toEqual({
      metric,
      score: value,
      kind: "reference",
      diagnostics: {}
    });
  });

  it("keeps missing metrics unknown even when diagnostics or a score exist", () => {
    expect(
      readNativeScore("beam", {
        category: "event_ordering",
        score: { score: 0.34, llm_judge_score: 0.5 }
      })
    ).toEqual({
      metric: null,
      score: 0.34,
      kind: "unknown",
      diagnostics: { llm_judge_score: 0.5 }
    });
    expect(
      readNativeScore("memoryagentbench", { grade: { value: 1 } })
    ).toEqual({
      metric: null,
      score: 1,
      kind: "unknown",
      diagnostics: {}
    });
  });

  it("preserves absent and explicitly null native scores without replacement", () => {
    for (const suite of ["beam", "longmemeval", "memoryagentbench"])
      expect(readNativeScore(suite, {})).toEqual({
        metric: null,
        score: null,
        kind: "unknown",
        diagnostics: {}
      });
    expect(
      readNativeScore("beam", {
        score: {
          metric: "tau_norm",
          score: null,
          llm_judge_score: 1,
          eventOrdering: { final_score: null }
        }
      })
    ).toMatchObject({
      metric: "tau_norm",
      score: null,
      kind: "beam-ordering",
      diagnostics: { event_ordering_final_score: null }
    });
    expect(
      readNativeScore("longmemeval", {
        grade: { metric: "unavailable", value: null, status: "unavailable" }
      })
    ).toMatchObject({ metric: "unavailable", score: null });
  });

  it("preserves unrecognized native metric labels without classifying them as rubric", () => {
    expect(
      readNativeScore("beam", { score: { metric: "future_tau", score: 0.2 } })
    ).toMatchObject({ metric: "future_tau", score: 0.2, kind: "unknown" });
  });

  it.each([
    null,
    [],
    { score: 0.5 },
    { score: { metric: " " } },
    { score: { metric: 1 } },
    { score: { score: "0.34" } },
    { score: { score: NaN } },
    { score: { score: Infinity } },
    { score: { metric: "tau_norm", score: -0.01 } },
    { score: { metric: "llm_judge_score", score: 1.01 } },
    { score: { llm_judge_score: 2 } },
    { score: { eventOrdering: { final_score: -1 } } }
  ])("rejects malformed BEAM score input %j", (row) => {
    expect(() => readNativeScore("beam", row)).toThrow();
  });

  it("rejects invalid reference grades and unsupported suites", () => {
    for (const value of [NaN, Infinity, "1"])
      expect(() =>
        readNativeScore("longmemeval", { grade: { metric: "native", value } })
      ).toThrow();
    expect(() =>
      readNativeScore("memoryagentbench", {
        grade: { metric: "substring_exact_match", value: 2 }
      })
    ).toThrow();
    expect(() => readNativeScore("unknown", {})).toThrow(
      "Unsupported native-score suite: unknown"
    );
  });
});
