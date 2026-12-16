import { describe, expect, it } from "vitest";
import {
  aggregateLongMemEvalRetrieval,
  parseExternalRetrievalJsonl,
  scoreLongMemEvalRetrieval,
  type AvailableSessionRetrieval
} from "./retrieval-metrics.js";

const observation = (
  rankedSessionIds: string[]
): AvailableSessionRetrieval => ({
  status: "available",
  rankedSessionIds,
  candidateCount: null,
  truncation: { limit: null, truncated: false }
});
const input = (ranking: string[], requiredSessionIds = ["a", "b"]) => ({
  questionId: "synthetic",
  corpusSessionIds: ["a", "b", "c", "d"],
  requiredSessionIds,
  observation: observation(ranking)
});
function metrics(ranking: string[], gold = ["a", "b"], ks = [1, 2, 3, 5, 10]) {
  const result = scoreLongMemEvalRetrieval(input(ranking, gold), ks);
  if (result.status !== "scored")
    throw new Error("Expected scored observation");
  return result.metrics;
}

describe("pinned LongMemEval session retrieval math", () => {
  it("distinguishes any from all evidence and defaults to session cutoffs 5/10", () => {
    expect(metrics(["a", "c", "b"])).toEqual([
      { k: 1, recallAny: 1, recallAll: 0, ndcgAny: 1 },
      { k: 2, recallAny: 1, recallAll: 0, ndcgAny: 0.5 },
      { k: 3, recallAny: 1, recallAll: 1, ndcgAny: (1 + 1 / Math.log2(3)) / 2 },
      { k: 5, recallAny: 1, recallAll: 1, ndcgAny: (1 + 1 / Math.log2(3)) / 2 },
      { k: 10, recallAny: 1, recallAll: 1, ndcgAny: (1 + 1 / Math.log2(3)) / 2 }
    ]);
    const result = scoreLongMemEvalRetrieval(input(["a"]));
    expect(
      result.status === "scored" && result.metrics.map((m) => m.k)
    ).toEqual([5, 10]);
  });

  it("matches official nonstandard DCG at ranks one, two and three", () => {
    expect(metrics(["a"], ["a"])[2]!.ndcgAny).toBe(1);
    expect(metrics(["c", "a"], ["a"])[2]!.ndcgAny).toBe(1);
    expect(metrics(["c", "d", "a"], ["a"])[2]!.ndcgAny).toBe(1 / Math.log2(3));
  });

  it("counts duplicate original IDs at distinct corpus positions in ideal DCG", () => {
    const result = scoreLongMemEvalRetrieval({
      ...input(["a"]),
      corpusSessionIds: ["a", "a", "b"],
      requiredSessionIds: ["a"]
    });
    expect(result).toMatchObject({
      status: "scored",
      metrics: [
        { k: 5, recallAny: 1, recallAll: 1, ndcgAny: 0.5 },
        { k: 10, recallAny: 1, recallAll: 1, ndcgAny: 0.5 }
      ]
    });
    expect(
      scoreLongMemEvalRetrieval({
        ...input(["a", "a"]),
        corpusSessionIds: ["a", "a", "b"],
        requiredSessionIds: ["a"]
      })
    ).toMatchObject({ metrics: [{ ndcgAny: 1 }, { ndcgAny: 1 }] });
  });

  it("validates IDs, multiplicity, evidence and cutoffs without deduplicating ranks", () => {
    expect(() => metrics(["a", "a"])).toThrow("repeats");
    expect(() => metrics(["unknown"])).toThrow("Unknown");
    expect(() => metrics([], [])).toThrow("requires evidence");
    expect(() => metrics([], ["unknown"])).toThrow("absent from corpus");
    for (const ks of [[], [0], [1.2], [5, 5]])
      expect(() => scoreLongMemEvalRetrieval(input([]), ks)).toThrow("cutoffs");
    expect(() =>
      scoreLongMemEvalRetrieval({
        ...input([]),
        observation: { ...observation([]), candidateCount: -1 }
      })
    ).toThrow("candidate count");
  });

  it("scores valid empty retrieval as zero but preserves failure and unavailable status", () => {
    expect(
      metrics([]).every(
        (m) => m.recallAny === 0 && m.recallAll === 0 && m.ndcgAny === 0
      )
    ).toBe(true);
    for (const status of ["failed", "unavailable"] as const)
      expect(
        scoreLongMemEvalRetrieval({
          ...input([]),
          observation: { status, reason: "Synthetic failure" }
        })
      ).toEqual({
        questionId: "synthetic",
        status,
        reason: "Synthetic failure"
      });
    expect(
      scoreLongMemEvalRetrieval({
        ...input([], []),
        questionId: "synthetic_abs"
      })
    ).toEqual({
      questionId: "synthetic_abs",
      status: "excluded",
      reason: "abstention"
    });
  });
});

describe("external rank observation boundary", () => {
  const options = { source: "upstream", granularity: "session" } as const;
  const row = (question_id: string, ids: string[]) =>
    JSON.stringify({
      question_id,
      answer: "synthetic ignored answer",
      answer_session_ids: ["ignored"],
      retrieval_results: {
        metrics: { session: { "recall_all@5": 1 } },
        ranked_items: ids.map((corpus_id) => ({ corpus_id, text: "ignored" }))
      }
    });

  it("projects only original session IDs, preserving order and explicit suffixes", () => {
    const parsed = parseExternalRetrievalJsonl(
      row("synthetic", ["session_turn_1", "a", "a"]),
      options
    );
    expect(parsed).toEqual([
      {
        questionId: "synthetic",
        observation: {
          status: "available",
          rankedSessionIds: ["session_turn_1", "a", "a"],
          candidateCount: 3,
          truncation: { limit: null, truncated: false }
        }
      }
    ]);
  });

  it("rejects malformed/duplicate observations while retaining valid empty and unavailable ones", () => {
    expect(() =>
      parseExternalRetrievalJsonl(`${row("q", [])}\n${row("q", [])}`, options)
    ).toThrow("Duplicate");
    expect(() =>
      parseExternalRetrievalJsonl(
        '{"question_id":"q","retrieval_results":{}}',
        options
      )
    ).toThrow();
    expect(
      parseExternalRetrievalJsonl('{"question_id":"missing"}', options)[0]!
        .observation.status
    ).toBe("unavailable");
    expect(
      parseExternalRetrievalJsonl(row("empty", []), options)[0]!.observation
    ).toMatchObject({ status: "available", rankedSessionIds: [] });
  });

  it("marks MemPalace recorded top-50 prefixes without inventing candidate counts", () => {
    const ids = Array.from({ length: 50 }, (_, index) => `s${index}`);
    const parsed = parseExternalRetrievalJsonl(row("q", ids), {
      ...options,
      source: "mempalace"
    })[0]!;
    expect(parsed.observation).toMatchObject({
      candidateCount: null,
      truncation: { limit: 50, truncated: null }
    });
    expect(
      scoreLongMemEvalRetrieval(
        {
          questionId: "q",
          corpusSessionIds: [...ids, "extra"],
          requiredSessionIds: ["extra"],
          observation: parsed.observation
        },
        [51]
      )
    ).toMatchObject({ status: "unavailable" });
    expect(() =>
      parseExternalRetrievalJsonl(row("q", [...ids, "extra"]), {
        ...options,
        source: "mempalace"
      })
    ).toThrow("at most 50");
  });

  it("retains the official export's full ranking and candidate count beyond rank 50", () => {
    // Pinned run_retrieval.py serializes `for rid in rankings`, without slicing.
    const ids = Array.from({ length: 60 }, (_, index) => `s${index}`);
    const parsed = parseExternalRetrievalJsonl(row("q", ids), options)[0]!;
    expect(parsed.observation).toEqual({
      status: "available",
      rankedSessionIds: ids,
      candidateCount: 60,
      truncation: { limit: null, truncated: false }
    });
    expect(
      scoreLongMemEvalRetrieval(
        {
          questionId: "q",
          corpusSessionIds: ids,
          requiredSessionIds: ["s59"],
          observation: parsed.observation
        },
        [60]
      )
    ).toMatchObject({
      status: "scored",
      metrics: [{ k: 60, recallAny: 1, recallAll: 1 }]
    });
  });
});

describe("retrieval aggregation", () => {
  it("excludes abstentions and withholds overall on failures without assigning zeros", () => {
    const scored = scoreLongMemEvalRetrieval(input(["a", "b"]));
    const excluded = scoreLongMemEvalRetrieval({
      ...input([], []),
      questionId: "q_abs"
    });
    const complete = aggregateLongMemEvalRetrieval([scored, excluded]);
    expect(complete).toMatchObject({
      expected: 1,
      completed: 1,
      excludedAbstentions: 1,
      incompleteQuestionIds: []
    });
    expect(complete.overall?.[0]?.recallAll).toBe(1);
    const incomplete = aggregateLongMemEvalRetrieval([
      scored,
      excluded,
      { questionId: "missing", status: "failed", reason: "Synthetic failure" }
    ]);
    expect(incomplete).toMatchObject({
      expected: 2,
      completed: 1,
      overall: null,
      incompleteQuestionIds: ["missing"]
    });
    expect(incomplete.completedOnly?.[0]?.recallAll).toBe(1);
    expect(aggregateLongMemEvalRetrieval([excluded]).overall).toBeNull();
    expect(() => aggregateLongMemEvalRetrieval([scored, scored])).toThrow(
      "Duplicate"
    );
    expect(() => aggregateLongMemEvalRetrieval([scored], [1])).toThrow(
      "cutoffs"
    );
  });
});
