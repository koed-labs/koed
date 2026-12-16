import { expect, it } from "vitest";
import { reviewUsage, type ReviewAttempt } from "./review-usage.js";

const attempt: ReviewAttempt = {
  purpose: "review",
  promptTokens: 200,
  usage: { inputTokens: 500, outputTokens: 50, totalTokens: 550 }
};

it("separates calibration from review and counts cached input and reasoning only once", () => {
  const usage = {
    inputTokens: 605,
    outputTokens: 10,
    totalTokens: 615,
    cachedInputTokens: 300,
    reasoningOutputTokens: 5
  };
  expect(
    reviewUsage([attempt, { ...attempt, purpose: "diagnostic", usage }])
  ).toEqual({
    review: { calls: 1, measuredTokens: 550, unknown: 0 },
    diagnostic: { calls: 1, measuredTokens: 615, unknown: 0 },
    totalTokens: 1165,
    inputDifference: { min: 300, max: 405 }
  });
});

it("distinguishes an unchanged replay from unknown usage", () => {
  expect(reviewUsage([])).toMatchObject({
    totalTokens: 0,
    inputDifference: null
  });
  expect(reviewUsage([attempt, { ...attempt, usage: null }])).toMatchObject({
    review: { calls: 2, measuredTokens: 550, unknown: 1 },
    totalTokens: null
  });
});

it("rejects corrupt receipts and estimates", () => {
  for (const inputTokens of [
    -1,
    NaN,
    0,
    0.5,
    Number.MAX_SAFE_INTEGER + 1,
    499
  ]) {
    expect(() =>
      reviewUsage([{ ...attempt, usage: { ...attempt.usage!, inputTokens } }])
    ).toThrow();
  }
  expect(() => reviewUsage([{ ...attempt, promptTokens: -1 }])).toThrow();
});
