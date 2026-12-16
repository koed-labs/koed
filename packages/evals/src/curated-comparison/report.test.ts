import { describe, expect, it } from "vitest";
import { summarizeCuratedComparison } from "./report.js";

const spec = {
  suite: "curated-comparison",
  version: 1,
  assertionPassages: "authorized-hydration-v1"
};
const questions = [{ id: "q1" }];
const koed = {
  product: "koed-curated-only",
  id: "q1",
  grade: { passed: true }
};
const mempalace = { product: "mempalace", id: "q1", grade: { passed: false } };

describe("Curated Memory comparison reports", () => {
  it("counts two results for one paired question", () => {
    const result = summarizeCuratedComparison({
      spec,
      questions,
      results: [koed, mempalace]
    });
    expect(result.summary).toEqual({
      expected: 2,
      questions: 1,
      products: [
        { product: "koed-curated-only", passed: 1, attempted: 1 },
        { product: "mempalace", passed: 0, attempted: 1 }
      ]
    });
  });

  it("rejects incomplete or duplicate pairs", () => {
    expect(() =>
      summarizeCuratedComparison({ spec, questions, results: [koed] })
    ).toThrow("Incomplete");
    expect(() =>
      summarizeCuratedComparison({ spec, questions, results: [koed, koed] })
    ).toThrow("Duplicate");
  });
});
