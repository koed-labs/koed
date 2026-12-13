import { expect, it } from "vitest";
import { reviewTemplate, scoreReviews, type ReviewLabel } from "./review.js";

const shared = ["1", "2", "3", "4", "5", "6", "7"];
const prompts = [...shared.map((id) => `b${id}`), "b8", "b9", "b10", "b11"];
const leaves = ["c11", "c12", "c13"];
const combined = [...shared.map((id) => `d${id}`), "d11", "d12", "d13"];
const ranking = { A: [], B: prompts, C: leaves, D: combined };
const labels = reviewTemplate(ranking).map(({ candidateId }): ReviewLabel => ({
  candidateId,
  commonOpportunityId: `opportunity-${candidateId.slice(1)}`,
  coherentClaim: candidateId !== "b10",
  sourceSupport: candidateId !== "b10",
  useful: candidateId !== "b10"
}));

it("counts three useful additions and two displacements as a net gain of one at ten", () => {
  const result = scoreReviews(ranking, labels, 10);
  expect(result.comparison).toEqual({
    usefulAdditions: 3,
    usefulDisplacements: 2,
    netGain: 1,
    newDiscoveriesInC: 2,
    promptReviewDepth: 11
  });
  expect(result.runs.B.firstSlots).toMatchObject({
    usefulOpportunities: 9,
    evidencePrecision: 0.9,
    emptySlots: 0
  });
  expect(result.runs.D.firstSlots).toMatchObject({
    usefulOpportunities: 10,
    evidencePrecision: 1,
    emptySlots: 0
  });
});

it("keeps missing review comparisons unknown and scores precision only over reviewed evidence", () => {
  const result = scoreReviews(
    ranking,
    labels.filter(({ candidateId }) => candidateId === "b10"),
    10
  );
  expect(result.comparison).toMatchObject({
    usefulAdditions: null,
    newDiscoveriesInC: null,
    netGain: null
  });
  expect(result.runs.B.firstSlots).toMatchObject({
    evidenceReviewed: 1,
    evidencePrecision: 0,
    usefulOpportunities: null
  });
  expect(result.runs.D.firstSlots).toMatchObject({
    evidenceReviewed: 0,
    evidencePrecision: null,
    usefulOpportunities: null,
    duplicateRate: null
  });
});

it("counts a useful opportunity once and leaves duplicate cards in the denominator", () => {
  const result = scoreReviews(
    { A: [], B: ["b1", "d1"], C: [], D: ["d1"] },
    labels,
    10
  );
  expect(result.runs.B.firstSlots).toMatchObject({
    displayed: 2,
    usefulOpportunities: 1,
    duplicateRate: 0.5,
    emptySlots: 8
  });
  expect(result.comparison.netGain).toBe(0);
});
