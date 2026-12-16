import { describe, expect, it } from "vitest";
import { hashValue } from "../benchmark/provenance.js";
import {
  BEAM_PIN,
  BEAM_PINS,
  type BeamDataset,
  type BeamQuestion
} from "./dataset.js";
import { applyBeamDatasetVariant, BEAM_ERRATA_V1 } from "./errata.js";
import { BEAM_RUBRIC_JUDGE_PROMPT, scoreBeamAnswer } from "./scoring.js";

// Original evaluator item from pinned BEAM 100K/1, CC-BY-SA-4.0.
function originalQuestion(): BeamQuestion {
  return {
    id: "q019",
    category: "temporal_reasoning",
    question:
      "How many weeks do I have between finishing the transaction management features and the final deployment deadline?",
    rubric: [
      "LLM response should state: 8 weeks",
      "LLM response should state: from January 15, 2024 till March 15, 2024"
    ],
    evaluatorFields: {
      answer:
        "I have exactly 4 weeks between finishing the transaction management features on January 15, 2024, and the final deployment deadline on March 15, 2024.",
      difficulty: "easy",
      temporal_type: "duration_calculation",
      time_points: [
        "January 15, 2024: transaction management features completed",
        "March 15, 2024: final deployment deadline"
      ],
      conversation_references: ["Session 2: Project milestones and schedule"],
      calculation_required:
        "March 15, 2024 - January 15, 2024 = 8 weeks total; subtracting the 4 weeks allocated to basic analytics (Jan 16 - Feb 15) leaves 4 weeks between Jan 15 and Feb 15, plus 1 month to Mar 15, total 8 weeks; focusing on the gap after transaction management to final deadline is 8 weeks",
      source_chat_ids: { first_event: [2], second_event: [0] }
    }
  };
}

function dataset(): BeamDataset {
  return {
    history: [{ id: "0", role: "user", content: "Original history" }],
    questions: [
      {
        id: "q001",
        category: "abstention",
        question: "Other question",
        rubric: ["Other criterion"],
        evaluatorFields: {}
      },
      originalQuestion()
    ],
    provenance: {
      ...BEAM_PIN,
      directory: "/external/beam",
      batches: 3,
      turns: 78,
      messages: 188,
      questions: 20,
      rubricItems: 53
    }
  };
}

describe("versioned BEAM local erratum", () => {
  it("preserves the upstream track and changes only the explicitly selected evaluator item", () => {
    const upstream = dataset();
    const before = structuredClone(upstream);
    expect(applyBeamDatasetVariant(upstream, "upstream")).toBe(upstream);
    const corrected = applyBeamDatasetVariant(upstream, "koed-errata-v1");
    expect(upstream).toEqual(before);
    expect(corrected.history).toBe(upstream.history);
    expect(corrected.questions[0]).toBe(upstream.questions[0]);
    expect(corrected.questions[1]).toEqual(BEAM_ERRATA_V1.replacement);
    expect(corrected.provenance.questionsSha256).toBe(
      upstream.provenance.questionsSha256
    );
    expect(corrected.provenance.rubricItems).toBe(2);
    expect(corrected.provenance.errata).toEqual({
      variant: "koed-errata-v1",
      profileSha256: hashValue(BEAM_ERRATA_V1),
      effectiveQuestionsSha256: hashValue(corrected.questions),
      applied: [
        {
          questionId: "q019",
          originalQuestionSha256: hashValue(originalQuestion()),
          correctedQuestionSha256: hashValue(BEAM_ERRATA_V1.replacement)
        }
      ]
    });
    expect(hashValue(corrected.provenance)).not.toBe(
      hashValue(upstream.provenance)
    );
  });

  it("uses the leap-year elapsed duration and a single equivalent-duration criterion", () => {
    const days = (Date.UTC(2024, 2, 15) - Date.UTC(2024, 0, 15)) / 86_400_000;
    expect(days).toBe(60);
    expect([Math.floor(days / 7), days % 7]).toEqual([8, 4]);
    const corrected = BEAM_ERRATA_V1.replacement;
    expect(corrected.question).toContain("initial project schedule");
    expect(corrected.evaluatorFields.answer).toContain(
      "8 weeks and 4 days (60 days)"
    );
    expect(corrected.rubric).toHaveLength(1);
    expect(corrected.rubric[0]).toContain(
      "without requiring the dates to be repeated"
    );
  });

  it.each(["revision", "chatSha256", "questionsSha256", "repository"] as const)(
    "binds the correction to its original upstream %s",
    (field) => {
      const input = dataset();
      Object.assign(input.provenance, { [field]: "changed" });
      expect(() => applyBeamDatasetVariant(input, "koed-errata-v1")).toThrow(
        /upstream .* mismatch/
      );
    }
  );

  it.each(["missing", "duplicate", "modified"])(
    "rejects a %s target question",
    (change) => {
      const input = dataset();
      if (change === "missing") input.questions.pop();
      if (change === "duplicate") input.questions.push(originalQuestion());
      if (change === "modified") input.questions[1]!.question += " changed";
      expect(() => applyBeamDatasetVariant(input, "koed-errata-v1")).toThrow(
        "original question mismatch"
      );
    }
  );

  it("records the selected profile without modifying unaffected histories", () => {
    const input = dataset();
    input.provenance = { ...input.provenance, ...BEAM_PINS["6"] };
    const corrected = applyBeamDatasetVariant(input, "koed-errata-v1");
    expect(corrected.questions).toBe(input.questions);
    expect(corrected.history).toBe(input.history);
    expect(corrected.provenance.errata?.applied).toEqual([]);
  });

  it("passes the corrected criterion to the existing semantic judge unchanged", async () => {
    const corrected = BEAM_ERRATA_V1.replacement;
    const prompts: string[] = [];
    const result = await scoreBeamAnswer(
      corrected,
      "60 days",
      async (prompt) => {
        prompts.push(prompt);
        return {
          text: JSON.stringify({ score: 1, reason: "Equivalent duration" })
        };
      }
    );
    expect(prompts).toEqual([
      BEAM_RUBRIC_JUDGE_PROMPT.replace(
        "<rubric_item>",
        () => corrected.rubric[0]!
      ).replace("<llm_response>", "60 days")
    ]);
    expect(result.score).toBe(1);
    expect(result.metric).toBe("llm_judge_score");
  });
});
