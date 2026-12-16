import { describe, expect, it } from "vitest";
import {
  acceptAmbiguityReview,
  planAmbiguityReview,
  type ReviewSelection
} from "./ambiguity.js";
import { buildIntentBlocks } from "./intent.js";

const examples = buildIntentBlocks(
  Array.from({ length: 12 }, (_, i) => ({
    id: "private-source-" + i,
    session: i,
    time: (i + 1) * 86400000,
    scopes: [1],
    text:
      "Prepare a bulletin for team " +
      String.fromCharCode(97 + i) +
      " using the short format."
  }))
).requests.map((r) => ({
  ...r,
  revision: "v1",
  priority: 0,
  potentialConflict: false
}));
const selection: ReviewSelection = {
  owner: "private-owner",
  scope: 1,
  contract: "test",
  generation: "first",
  optedIn: true,
  covered: new Set(["headline"]),
  hypotheses: [
    { rule: "headline", criterion: "Private covered criterion", examples },
    {
      rule: "length",
      criterion: "Explicitly request a compact briefing",
      examples
    },
    {
      rule: "order",
      criterion: "Require the summary before the figures",
      examples: examples.slice(0, 3)
    }
  ]
};
const yes = { answers: [{ group: 1, support: [1, 2, 3, 4], oppose: [] }] };
describe("opt-in ambiguity review", () => {
  it("excludes covered and under-supported groups, source labels and owner details", () => {
    expect(
      planAmbiguityReview({ ...selection, optedIn: false }).prompt
    ).toBeNull();
    const p = planAmbiguityReview(selection);
    expect(p.groups.map((g) => g.rule)).toEqual(["length"]);
    expect(p.groups[0]?.data.examples).toHaveLength(10);
    expect(p.prompt).not.toMatch(/private|source-|headline|figures/i);
    const cache = acceptAmbiguityReview(p, p.fence, yes);
    expect(JSON.stringify([...cache])).not.toContain("bulletin");
    const next = planAmbiguityReview(selection, cache);
    expect(next.prompt).toBeNull();
    expect(next.outcomes.get("length")?.eligible).toBe(true);
    const dropped = planAmbiguityReview(
      { ...selection, hypotheses: [] },
      cache
    );
    expect(dropped.retained.size).toBe(0);
  });
  it("invalidates stale authority, changed evidence and changed criteria", () => {
    const original = planAmbiguityReview(selection);
    for (const change of [
      { owner: "different" },
      { generation: "next" },
      { contract: "v2" },
      { optedIn: false },
      { covered: new Set(["length", "headline"]) },
      {
        hypotheses: [
          { ...selection.hypotheses[1]!, criterion: "A different choice" }
        ]
      },
      {
        hypotheses: [
          { ...selection.hypotheses[1]!, examples: examples.slice(1) }
        ]
      }
    ]) {
      expect(() =>
        acceptAmbiguityReview(
          planAmbiguityReview({ ...selection, ...change }),
          original.fence,
          yes
        )
      ).toThrow();
    }
  });
  it("rejects unknown, duplicate, conflicting or incomplete labels and withholds opposition", () => {
    const p = planAmbiguityReview(selection);
    for (const answers of [
      [],
      [{ group: 2, support: [], oppose: [] }],
      [{ group: 1, support: [11], oppose: [] }],
      [{ group: 1, support: [1, 1], oppose: [] }],
      [{ group: 1, support: [1], oppose: [1] }],
      [{ group: 1, support: [], oppose: [], comment: "extra" }]
    ]) {
      expect(() => acceptAmbiguityReview(p, p.fence, { answers })).toThrow();
    }
    const cache = acceptAmbiguityReview(p, p.fence, {
      answers: [{ group: 1, support: [1, 2, 3, 4], oppose: [5] }]
    });
    const next = planAmbiguityReview(selection, cache);
    expect(next.outcomes.get("length")).toMatchObject({
      eligible: false,
      opposed: true
    });
    expect(next.prompt).toBeNull();
  });
  it("requires ordered evidence from the same Conversation and binds both revisions", () => {
    const paired = examples.map((x) => ({
      ...x,
      earlier: {
        ...x,
        id: "first" + x.id,
        time: x.time - 1,
        body: "Review my draft."
      }
    }));
    const pairs = (rows: typeof paired) =>
      planAmbiguityReview({
        ...selection,
        hypotheses: [{ ...selection.hypotheses[1]!, examples: rows }]
      });
    const p = pairs(paired);
    expect(p.groups[0]!.data.examples[0]![1]).toBe("Review my draft.");
    for (const invalid of [
      { session: 99 },
      { scope: 2 },
      { time: Infinity },
      { body: "x".repeat(781) }
    ]) {
      expect(() =>
        pairs(
          paired.map((r) => ({ ...r, earlier: { ...r.earlier, ...invalid } }))
        )
      ).toThrow();
    }
    const changed = pairs(
      paired.map((r) => ({ ...r, earlier: { ...r.earlier, revision: "v2" } }))
    );
    expect(() => acceptAmbiguityReview(changed, p.fence, yes)).toThrow();
  });
});

it("keeps a single bounded batch atomic across rules and replays", () => {
  const candidate = selection.hypotheses[1]!;
  const hypotheses = [
    candidate,
    { ...candidate, rule: "style", criterion: "Ask for a formal tone." }
  ];
  const current = { ...selection, hypotheses };
  const p = planAmbiguityReview(current);
  const first = yes.answers[0]!;
  const second = { group: 2, support: [1, 3], oppose: [] };
  for (const answers of [
    [first],
    [second, first],
    [first, first],
    [first, { ...second, support: [21] }]
  ]) {
    expect(() => acceptAmbiguityReview(p, p.fence, { answers })).toThrow();
    expect(p.retained.get("length")?.observed).toEqual([]);
  }
  const next = acceptAmbiguityReview(p, p.fence, { answers: [first, second] });
  const replay = planAmbiguityReview(
    { ...current, hypotheses: [...hypotheses].reverse() },
    next
  );
  expect(replay.prompt).toBeNull();
  expect(replay.outcomes.get("length")?.eligible).toBe(true);
  expect(replay.outcomes.get("style")?.eligible).toBe(false);
  expect(() =>
    planAmbiguityReview({ ...selection, hypotheses: [candidate, candidate] })
  ).toThrow();
  expect(() =>
    planAmbiguityReview({
      ...selection,
      hypotheses: Array.from({ length: 11 }, (_, i) => ({
        ...candidate,
        rule: String(i)
      }))
    })
  ).toThrow();
});
