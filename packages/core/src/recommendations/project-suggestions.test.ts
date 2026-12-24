import { describe, expect, it, vi } from "vitest";
import {
  itemMatcher,
  type ComparableConversation,
  type ComparisonItem
} from "./nearest.js";
import {
  defaultProjectSuggestionSettings as settings,
  hasEnoughToCompare,
  rankProjects,
  spreadItems,
  suggestProject,
  type AssignedConversation
} from "./project-suggestions.js";

const dimensions = 256;
/** Invented vectors from a fixed seed. They test mechanics, not accuracy. */
function history(seed: number) {
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
  const unit = (values: number[]) => {
    const length = Math.hypot(...values);
    return values.map((value) => value / length);
  };
  const topic = () =>
    unit(Array.from({ length: dimensions }, () => random() - 0.5));
  const near = (centre: readonly number[], noise = 1) => {
    const offset = topic();
    return unit(centre.map((value, i) => value + offset[i]! * noise));
  };
  const shared = topic();
  const items = (centre: readonly number[], count = 4): ComparisonItem[] => [
    ...Array.from({ length: count }, () => ({
      kind: "request" as const,
      vector: near(centre)
    })),
    { kind: "request", vector: near(shared, 0.2) }
  ];
  const assigned = (
    projectIds: string[],
    centre: readonly number[],
    count: number,
    label = projectIds.join("-")
  ): AssignedConversation[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `${label}-${String(i).padStart(3, "0")}`,
      projectIds,
      items: items(centre)
    }));
  return { topic, near, shared, items, assigned };
}

function suggest(
  conversation: ComparableConversation,
  pool: AssignedConversation[],
  excluded: string[] = []
) {
  const match = itemMatcher([...pool, conversation], () => undefined);
  return suggestProject(
    rankProjects(conversation, pool, match),
    excluded,
    settings
  );
}

describe("Project suggestions", () => {
  const make = (seed = 1) => {
    const h = history(seed);
    const topics = { a: h.topic(), b: h.topic(), c: h.topic() };
    // The first Project sorts first and is much larger than the others.
    const pool = [
      ...h.assigned(["a"], topics.a, 90),
      ...h.assigned(["b"], topics.b, 14),
      ...h.assigned(["c"], topics.c, 6)
    ];
    return { ...h, topics, pool };
  };

  it("finds the matching Project whatever its size, with Conversations to show", () => {
    const { topics, pool, items } = make();
    for (const id of ["a", "b", "c"] as const) {
      const result = suggest({ id: "new", items: items(topics[id]) }, pool);
      expect(result).toMatchObject({
        kind: "suggest",
        project: { projectId: id }
      });
      if (result.kind !== "suggest") throw new Error("Expected a suggestion");
      expect(result.project.supports.length).toBeGreaterThanOrEqual(3);
      expect(
        result.project.supports.every((support) => support.startsWith(id))
      ).toBe(true);
    }
  });

  it("stays silent for unrelated work and for requests common to every Project", () => {
    for (let seed = 1; seed <= 12; seed++) {
      const { topic, near, shared, pool, items } = make(seed);
      expect(suggest({ id: "new", items: items(topic()) }, pool).kind).toBe(
        "none"
      );
      const common = Array.from({ length: 4 }, () => ({
        kind: "request" as const,
        vector: near(shared, 0.2)
      }));
      expect(suggest({ id: "new", items: common }, pool).kind).toBe("none");
    }
  });

  it("does not match a Project that has no common theme", () => {
    const h = history(5);
    const theme = h.topic();
    const pool = [
      ...h.assigned(["themed"], theme, 20),
      ...h.assigned(["other"], h.topic(), 20),
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `mixed-${i}`,
        projectIds: ["mixed"],
        items: h.items(h.topic())
      }))
    ];
    expect(suggest({ id: "new", items: h.items(h.topic()) }, pool).kind).toBe(
      "none"
    );
    expect(suggest({ id: "new", items: h.items(theme) }, pool)).toMatchObject({
      kind: "suggest",
      project: { projectId: "themed" }
    });
  });

  it("shows both Projects when the same work belongs to two", () => {
    const { topics, pool, items, assigned } = make();
    const both = [
      ...pool.filter(({ projectIds }) => !projectIds.includes("b")),
      ...assigned(["b", "d"], topics.b, 14)
    ];
    const result = suggest({ id: "new", items: items(topics.b) }, both);
    if (result.kind !== "tie") throw new Error("Expected a tie");
    expect(result.projects.map(({ projectId }) => projectId).sort()).toEqual([
      "b",
      "d"
    ]);
  });

  it("never offers an excluded Project or the runner-up in its place", () => {
    const { topics, pool, items } = make();
    expect(suggest({ id: "new", items: items(topics.b) }, pool, ["b"])).toEqual(
      {
        kind: "none",
        reason: "project_excluded"
      }
    );
  });

  it("needs three Conversations, however long one of them is", () => {
    const { topics, pool, items, assigned } = make();
    const few = [
      ...pool.filter(({ projectIds }) => !projectIds.includes("c")),
      ...assigned(["c"], topics.c, 1).map((conversation) => ({
        ...conversation,
        items: items(topics.c, 60)
      }))
    ];
    expect(suggest({ id: "new", items: items(topics.c) }, few).kind).toBe(
      "none"
    );
  });

  it("gives the same answer in any input order and ignores the Conversation itself", () => {
    const { topics, pool, items } = make();
    const conversation = { id: "new", items: items(topics.b) };
    const expected = suggest(conversation, pool);
    expect(suggest(conversation, [...pool].reverse())).toEqual(expected);
    expect(
      suggest(conversation, [...pool, { ...conversation, projectIds: ["c"] }])
    ).toEqual(expected);
  });

  it("cannot suggest without a second Project to compare with", () => {
    const { topics, pool, items } = make();
    const only = pool.filter(({ projectIds }) => projectIds.includes("a"));
    expect(suggest({ id: "new", items: items(topics.a) }, only)).toEqual({
      kind: "none",
      reason: "too_little_to_compare"
    });
    expect(suggest({ id: "new", items: items(topics.a) }, []).kind).toBe(
      "none"
    );
  });

  it("asks for two requests or one Leaf", () => {
    const vector = [1];
    const request = { kind: "request" as const, vector };
    const leaf = { kind: "leaf" as const, vector };
    const enough = (items: ComparisonItem[]) =>
      hasEnoughToCompare({ id: "x", items });
    expect(enough([])).toBe(false);
    expect(enough([request])).toBe(false);
    expect(enough([request, request])).toBe(true);
    expect(enough([leaf])).toBe(true);
  });
});

describe("Item comparison", () => {
  it("compares each pair once and never mixes requests with Leaves", () => {
    const request = { kind: "request" as const, vector: [1, 0] };
    const other = { kind: "request" as const, vector: [0.6, 0.8] };
    const leaf = { kind: "leaf" as const, vector: [1, 0] };
    const left = { id: "left", items: [request] };
    const right = { id: "right", items: [other, leaf] };
    const summary = { id: "summary", items: [{ ...leaf }] };
    const charge = vi.fn();
    const match = itemMatcher([left, right, summary], charge);
    expect(match(request, right)).toBeCloseTo(0.6);
    expect(match(request, right)).toBeCloseTo(0.6);
    expect(match(other, left)).toBeCloseTo(0.6);
    expect(charge).toHaveBeenCalledTimes(1);
    expect(match(request, summary)).toBeUndefined();
    expect(() => match({ ...request }, right)).toThrow(/prepared set/);
    expect(() =>
      itemMatcher(
        [left, { id: "z", items: [{ kind: "request", vector: [1] }] }],
        charge
      )
    ).toThrow(/one contract/);
  });

  it("keeps the first and last items when it has to choose", () => {
    const items = Array.from({ length: 11 }, (_, i) => i);
    expect(spreadItems(items, 3)).toEqual([0, 5, 10]);
    expect(spreadItems(items, 1)).toEqual([0]);
    expect(spreadItems(items, 0)).toEqual([]);
    expect(spreadItems(items, 20)).toEqual(items);
  });
});
