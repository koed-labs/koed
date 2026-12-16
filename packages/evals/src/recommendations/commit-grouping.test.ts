import { expect, it } from "vitest";
import { buildIntentBlocks } from "./intent.js";
import { commitGroupingHypothesis } from "./commit-grouping.js";
import { acceptAmbiguityReview, planAmbiguityReview } from "./ambiguity.js";

function examples(texts: string[]) {
  const rows = texts.map((text, i) => ({
    id: String(i),
    session: i,
    scopes: [1],
    time: 86400000 * i,
    text
  }));
  const { requests } = buildIntentBlocks(rows);
  expect(requests).toHaveLength(rows.length);
  return requests.map((r) => ({
    ...r,
    revision: "1",
    priority: 0,
    potentialConflict: false
  }));
}

const requests = examples([
  "If feasible, make one commit per issue.",
  "Keep local commits as checkpoints.",
  "Please group the commits by feature.",
  "Put each change in its own commit.",
  "Make a commit between stages.",
  "Fix these problems in separate commits."
]);

it("selects multiple work units without dropping conditions or presuming support", () => {
  const h = commitGroupingHypothesis(requests);
  expect(h.examples.map((e) => e.body)).toEqual(requests.map((e) => e.body));
  expect(h.examples.every((e) => !e.potentialConflict)).toBe(true);
  expect(
    commitGroupingHypothesis(
      examples([
        "Create a local commit to checkpoint this prototype.",
        "Please do not commit yet.",
        "Test each commit on the branch.",
        "Put this hotfix in a separate commit.",
        "Review the commits on this branch."
      ])
    ).examples
  ).toEqual([]);
});

it("holds conflicting choices and invalidates only the revised rule", () => {
  const h = commitGroupingHypothesis(requests);
  const other = { ...h, rule: "other", criterion: "A different criterion." };
  const selection = {
    owner: "owner",
    scope: 1,
    contract: "contract",
    generation: "1",
    optedIn: true,
    covered: new Set<string>(),
    hypotheses: [h, other]
  };
  const first = planAmbiguityReview(selection);
  const cache = acceptAmbiguityReview(first, first.fence, {
    answers: [1, 2].map((group) => ({
      group,
      support: [1, 2, 3, 4],
      oppose: []
    }))
  });
  const plan = (rule: typeof h) =>
    planAmbiguityReview({ ...selection, hypotheses: [rule, other] }, cache);
  expect(plan(h).prompt).toBeNull();
  expect(
    plan({ ...h, criterion: "A revised rule." }).groups.map((g) => g.rule)
  ).toEqual(["commits"]);
  for (const text of [
    "Combine these into one commit.",
    "Commit everything together.",
    "Avoid making multiple commits.",
    "Do not split these commits.",
    "Squash the commits before opening a PR."
  ]) {
    const changed = commitGroupingHypothesis(
      examples([...requests.map((r) => r.body), text])
    );
    const check = plan(changed);
    expect(check.outcomes.get("commits")).toMatchObject({
      eligible: false,
      risky: true
    });
    expect(check.groups[0]?.data.examples).toEqual([[1, text]]);
    expect(check.groups).toHaveLength(1);
  }
});
