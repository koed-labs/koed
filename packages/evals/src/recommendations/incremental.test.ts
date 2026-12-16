import { describe, expect, it } from "vitest";
import {
  updateConversationIndex,
  conversationKey,
  applyReview,
  planReview,
  type ReviewExample
} from "./incremental.js";
import { buildIntentBlocks } from "./intent.js";
const context = {
  owner: "owner",
  scope: 1,
  rule: "example",
  contract: "v1",
  generation: "selected"
};
const rows: ReviewExample[] = buildIntentBlocks(
  Array.from({ length: 18 }, (_, i) => ({
    id: String(i),
    session: i,
    scopes: [1],
    time: 86400000 * i,
    text:
      "Review the " +
      String.fromCharCode(97 + i) +
      " component before publication."
  }))
).requests.map((r) => ({
  ...r,
  priority: 0,
  potentialConflict: false,
  revision: "1"
}));
const sample = rows.slice(0, 6);
const start = planReview(context, sample);
function accept(
  p: typeof start,
  decision: "support" | "oppose" | "abstain" = "support"
) {
  return applyReview(
    p,
    p.fence,
    new Map(p.packet.map((r) => [r.id, decision]))
  );
}
describe("incremental review replay", () => {
  it("persists decisions without text and reuses them across ordering changes and new counts", () => {
    const saved = structuredClone(accept(start));
    expect(JSON.stringify(saved)).not.toContain("component");
    expect(planReview(context, [...sample].reverse(), saved).eligible).toBe(
      true
    );
    const next = planReview(context, rows, saved);
    expect(next.packet).toHaveLength(0);
    expect(next.positives).toHaveLength(6);
  });
  it("requires three new Conversations for an inconclusive recheck and never resends decided examples", () => {
    const cache = accept(start, "abstain");
    const two = planReview(context, rows.slice(0, 8), cache);
    expect(two.packet).toHaveLength(0);
    const next = planReview(context, rows.slice(0, 9), two.cache);
    expect(next.packet).toHaveLength(3);
    expect(next.packet.every((r) => r.session >= 6)).toBe(true);
    expect(planReview(context, rows.slice(0, 9), accept(next)).eligible).toBe(
      false
    );
  });
  it("handles overflow once and records rechecked examples that were previously unsampled", () => {
    const p = planReview(context, rows.slice(0, 13));
    expect(p.packet).toHaveLength(10);
    const cache = accept(p, "abstain");
    expect(planReview(context, rows.slice(0, 13), cache).packet).toHaveLength(
      0
    );
    const next = planReview(context, rows, cache);
    expect(next.packet).toHaveLength(8);
    expect(planReview(context, rows, accept(next)).positives).toHaveLength(8);
  });
  it("withdraws on conflict and releases only after removing the contrary source", () => {
    const changed = [...sample, { ...rows[6]!, potentialConflict: true }];
    const hold = planReview(context, changed, accept(start));
    expect(hold.eligible).toBe(false);
    expect(hold.packet).toHaveLength(1);
    const veto = accept(hold, "oppose");
    const blocked = planReview(context, changed, veto);
    expect(blocked.opposed).toBe(true);
    expect(blocked.packet).toHaveLength(0);
    expect(planReview(context, sample, veto).eligible).toBe(true);
  });
  it("forgets retracted, expired or revised evidence and rejects stale replies", () => {
    const kept = sample.slice(0, 4);
    const stale = planReview(context, kept);
    const changed = kept.map((r, i) => (i ? r : { ...r, revision: "2" }));
    const current = planReview(context, changed);
    expect(() =>
      applyReview(
        current,
        stale.fence,
        new Map(stale.packet.map((r) => [r.id, "support"]))
      )
    ).toThrow("Stale");
    const replay = planReview(context, changed, accept(stale));
    expect(replay.eligible).toBe(false);
    expect(replay.positives).toHaveLength(3);
    expect(planReview(context, [], accept(stale)).cache.observed).toHaveLength(
      0
    );
  });
  it.each(["owner", "rule", "contract", "generation"])("isolates %s", (k) => {
    const copy = planReview(
      { ...context, [k]: "other" },
      sample,
      accept(start)
    );
    expect(copy.positives).toHaveLength(0);
    expect(copy.packet).toHaveLength(6);
  });
  it("fails closed on foreign scope, repeated IDs or invented decisions", () => {
    expect(() => planReview({ ...context, scope: 2 }, sample)).toThrow();
    expect(() => planReview(context, [...sample, ...sample])).toThrow();
    expect(() =>
      applyReview(start, start.fence, new Map([["unknown", "support"]]))
    ).toThrow();
  });
});

it("rechecks mixed support once after three new Conversations and holds on contrary evidence", () => {
  const initial = planReview(context, rows.slice(0, 8));
  const mixed = applyReview(
    initial,
    initial.fence,
    new Map(initial.packet.map((r, i) => [r.id, i < 6 ? "support" : "abstain"]))
  );
  const updated = planReview(context, rows, mixed, true);
  expect(updated.eligible).toBe(true);
  expect(planReview(context, rows, mixed).packet).toHaveLength(0);
  expect(
    planReview(context, rows.slice(0, 10), mixed, true).packet
  ).toHaveLength(0);
  expect(updated.packet).toHaveLength(6);
  expect(updated.packet.every((r) => r.session >= 8)).toBe(true);
  const checked = accept(updated, "oppose");
  expect(planReview(context, rows, checked, true).eligible).toBe(false);
  expect(planReview(context, rows, checked, true).packet).toHaveLength(0);
  expect(planReview(context, rows, accept(updated), true).packet).toHaveLength(
    0
  );
});

it("rebuilds only changed Conversations and retracts missing rows", () => {
  const [a, b] = rows;
  const first = conversationKey(a!),
    second = conversationKey(b!);
  const prev = new Map([
    [first, [a!.id]],
    [second, [b!.id]]
  ]);
  const changed = new Map([
    [first, []],
    [second, [{ ...b!, id: "new" }]]
  ]);
  let calls = 0;
  const result = updateConversationIndex(prev, changed, (rs) => {
    calls++;
    return rs.map((r) => r.id);
  });
  expect(calls).toBe(1);
  expect(result.has(first)).toBe(false);
  expect(result.get(second)).toEqual(["new"]);
  expect(prev.size).toBe(2);
  expect(() =>
    updateConversationIndex(prev, new Map([[first, [b!]]]), () => [])
  ).toThrow("Mismatched");
});
