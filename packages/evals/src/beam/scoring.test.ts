import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { BeamQuestion } from "./dataset.js";
import {
  BEAM_RUBRIC_JUDGE_PROMPT,
  kendallTauB,
  scoreBeamAnswer
} from "./scoring.js";

function question(
  category = "information_extraction",
  rubric = ["a", "b", "c"]
): BeamQuestion {
  return {
    id: "q001",
    category,
    question: "Question?",
    rubric,
    evaluatorFields: {}
  };
}

describe("BEAM protocol scoring", () => {
  it("uses the exact pinned judge prompt and the unthresholded rubric mean", async () => {
    const scores = [0, 0.5, 1];
    const prompts: string[] = [];
    const result = await scoreBeamAnswer(
      question(),
      "answer $&",
      async (prompt) => {
        prompts.push(prompt);
        return {
          text: JSON.stringify({
            score: scores.shift(),
            reason: "criterion evaluation"
          }),
          tokenUsage: { outputTokens: 5 }
        };
      }
    );
    expect(result.metric).toBe("llm_judge_score");
    expect(result.score).toBe(0.5);
    expect(result.llm_judge_responses.map((item) => item.score)).toEqual([
      0, 0.5, 1
    ]);
    expect(prompts[0]).toBe(
      BEAM_RUBRIC_JUDGE_PROMPT.replace("<rubric_item>", "a").replace(
        "<llm_response>",
        () => "answer $&"
      )
    );
    expect(result.judgeCalls[0]?.response.tokenUsage).toEqual({
      outputTokens: 5
    });
    expect(
      createHash("sha256").update(BEAM_RUBRIC_JUDGE_PROMPT).digest("hex")
    ).toBe("593373c642a288a7b590577d8a8fc92c3f9a2b70e2f64ad6e59a040a6c56b7f5");
  });

  it("accepts fenced judge JSON but rejects scores outside the protocol scale", async () => {
    const result = await scoreBeamAnswer(
      question("abstention", ["a"]),
      "answer",
      async () => ({
        text: '```json\n{"score":0.5,"reason":"partial"}\n```'
      })
    );
    expect(result.score).toBe(0.5);
    await expect(
      scoreBeamAnswer(question(), "answer", async () => ({
        text: '{"score":0.7,"reason":"bad scale"}'
      }))
    ).rejects.toThrow("score 0, 0.5 or 1");
  });

  it("greedily aligns each newline item, preserves blanks, and reports tau rather than F1-weighted score", async () => {
    const pairs: string[] = [];
    const result = await scoreBeamAnswer(
      question("event_ordering"),
      "C\nA\n",
      async (prompt) => {
        if (prompt.includes("You are a binary classifier.")) {
          const first = prompt.match(/First snippet: (.*?) \n/)![1];
          const second = prompt.match(/Second snippet: ([\s\S]*?)\n {20}$/)![1];
          pairs.push(`${first}:${second}`);
          return { text: first?.toUpperCase() === second ? "YES" : "NO" };
        }
        return { text: '{"score":1,"reason":"rubric diagnostic"}' };
      }
    );
    expect(pairs).toEqual(["a:C", "b:C", "c:C", "a:A", "b:"]);
    expect(result.eventOrdering?.system).toEqual(["C", "A", ""]);
    expect(result.eventOrdering?.aligned).toEqual(["c", "a", ""]);
    expect(result.eventOrdering?.referenceRanks).toEqual([1, 2, 3, 5]);
    expect(result.eventOrdering?.systemRanks).toEqual([2, 5, 1, 3]);
    expect(result.metric).toBe("tau_norm");
    expect(result.score).toBe(result.tau_norm);
    expect(result.score).not.toBe(result.final_score);
    expect(result.llm_judge_score).toBe(1);
    expect(result.precision).toBe(2 / 3);
    expect(result.recall).toBe(2 / 3);
  });

  it("computes tau-b with missing-item ties, reversals and undefined rankings", () => {
    expect(kendallTauB([1, 2, 3], [1, 2, 3])).toBe(1);
    expect(kendallTauB([1, 2, 3], [3, 2, 1])).toBe(-1);
    expect(kendallTauB([1, 2, 3, 5, 5], [2, 5, 5, 1, 3])).toBeCloseTo(-2 / 9);
    expect(kendallTauB([1], [1])).toBeNull();
    expect(kendallTauB([1, 2], [3, 3])).toBeNull();
  });

  it("assigns the same missing rank to multiple omitted reference events", async () => {
    const result = await scoreBeamAnswer(
      question("event_ordering"),
      "a",
      async (prompt) => ({
        text: prompt.includes("binary classifier")
          ? "NO"
          : '{"score":0,"reason":"diagnostic"}'
      })
    );
    expect(result.eventOrdering?.referenceRanks).toEqual([1, 2, 3]);
    expect(result.eventOrdering?.systemRanks).toEqual([1, 4, 4]);
    expect(result.eventOrdering?.tau_b).toBeCloseTo(2 / Math.sqrt(6));
    expect(result.score).toBeCloseTo((1 + 2 / Math.sqrt(6)) / 2);
    expect(result.f1).toBe(0.5);
    expect(result.llm_judge_score).toBe(0);
  });

  it("retains duplicate items and uses the last duplicate rank as upstream does", async () => {
    const result = await scoreBeamAnswer(
      question("event_ordering", ["a", "b"]),
      "a\na\nb",
      async (prompt) => ({
        text: prompt.includes("binary classifier")
          ? "NO"
          : '{"score":1,"reason":"ok"}'
      })
    );
    expect(result.eventOrdering?.systemRanks).toEqual([2, 3]);
    expect(result.eventOrdering?.aligned).toEqual(["a", "a", "b"]);
    expect(result.score).toBe(1);
  });
});
