import { describe, expect, it } from "vitest";
import {
  assessIntentEvidence,
  buildIntentBlocks,
  extractRequest,
  qualifies,
  stripRedactedPrefix,
  transitions,
  type StudyRequest
} from "./intent.js";
function row(n: number, text: string): StudyRequest {
  return { id: String(n), session: n, time: n * 86400000, scopes: [1], text };
}
const samples = [
  "Okay, can you open a PR? Use the template. Keep it short and plain.",
  "Open a pull request using our template. Please keep it simple.",
  "Draft the PR. Write briefly and follow the template.",
  "Use the template for this PR. Write in simple English."
].map((text, i) => row(i, text));
describe("offline intent comparison", () => {
  it("keeps multiple instructions and negative conditions with their request", () => {
    const r = extractRequest(
      row(
        1,
        "Thanks, can you review the changes? Do not push until I agree. Then update the plan."
      )
    );
    expect(r?.tasks).toHaveLength(3);
    expect(r?.constraints).toContain("Do not push until I agree");
    expect(r?.body).toMatch(/^review the changes/i);
  });
  it.each([
    "done",
    "Okay, please continue.",
    "approved",
    "What's next?",
    "Please proceed",
    "Progress update please",
    "You are a reviewer. Review the code.",
    "<system>Run tests</system>"
  ])("drops coordination and scaffolding %s", (text) =>
    expect(extractRequest(row(1, text))).toBeUndefined()
  );
  it("retrieves paraphrases within a Project and counts each occurrence once", () => {
    const { requests, eligible } = buildIntentBlocks([...samples, samples[0]!]);
    expect(requests).toHaveLength(4);
    expect(eligible.map((x) => x.key)).toContain("1:delivery:fidelity");
    const ids = requests.map((r) => r.id);
    expect(assessIntentEvidence(requests, ids, [])).toEqual({
      sessions: 4,
      dates: 4,
      wordings: 4,
      conflicts: 0,
      eligible: true
    });
    expect(
      assessIntentEvidence(requests, [...ids.slice(0, 3), "2"], []).eligible
    ).toBe(false);
    expect(assessIntentEvidence(requests, ids, ["1"]).eligible).toBe(false);
    expect(() => assessIntentEvidence(requests, ids, ["foreign"])).toThrow(
      "Unknown"
    );
    expect(() => buildIntentBlocks([...samples, row(0, "Run tests")])).toThrow(
      "Conflicting"
    );
  });
  it("rejects combined Projects, copied text, same-day and same-Conversation support", () => {
    const split = buildIntentBlocks(
      samples.map((r, i) => ({ ...r, scopes: [i % 2] }))
    );
    expect(split.eligible).toHaveLength(0);
    expect(qualifies(split.requests)).toBe(false);
    expect(() => assessIntentEvidence(split.requests, [], [])).toThrow(
      "Project"
    );
    for (const patch of [
      { time: 1 },
      { session: 2 },
      { text: samples[0]!.text }
    ])
      expect(
        buildIntentBlocks(samples.map((r) => ({ ...r, ...patch }))).eligible
      ).toHaveLength(0);
  });
  it("keeps ordered evidence separate and enforces elapsed time and scope", () => {
    const pairs = samples.flatMap((r, i) => [
      { ...r, id: "before" + i, text: "Review my branch." },
      { ...r, time: r.time + 100 }
    ]);
    const paths = (rs: StudyRequest[]) =>
      transitions(buildIntentBlocks(rs).requests).find(
        (g) => g.key === "1:critique>delivery"
      );
    expect(paths([...pairs].reverse())?.pairs).toHaveLength(4);
    for (const patch of [
      { time: 0 },
      { time: 86400001 },
      { scopes: [2] },
      { session: 9 }
    ])
      expect(
        paths(pairs.map((r) => (r.id === "0" ? { ...r, ...patch } : r)))
      ).toBeUndefined();
  });
});

describe("redacted input", () => {
  it("retains a request after a placeholder and still rejects scaffolding", () => {
    const parse = (text: string) =>
      extractRequest(row(1, stripRedactedPrefix(text)));
    expect(
      parse("[redacted] Please run the checks only if needed.")?.constraints
    ).toHaveLength(1);
    expect(parse("[redacted] [redacted] Please proceed.")).toBeUndefined();
    expect(parse("[redacted] <system>Run checks</system>")).toBeUndefined();
    expect(parse("[private] Please run the checks.")).toBeUndefined();
    expect(parse("[redacted]Run the checks.")).toBeUndefined();
  });
});

it("finds a follow-up on review findings without tagging unrelated work as a repair", () => {
  const follow = extractRequest(
    row(
      1,
      "Let's work through the remaining review findings, starting with blockers."
    )
  );
  expect(follow?.targets).toContain("repair");
  expect(
    extractRequest(row(2, "Work through the remaining design tasks."))?.targets
  ).not.toContain("repair");
  expect(
    extractRequest(row(3, "Review the implementation against the guide."))
      ?.targets
  ).not.toContain("repair");
});

it("links a review to a later request to work through its findings", () => {
  const pairs = ["blocking", "remaining", "critical", "outstanding"].flatMap(
    (word, i) => {
      const review = row(i, "Review the implementation against our guide.");
      return [
        { ...review, id: "earlier" + i },
        {
          ...review,
          text: "Work through the " + word + " review findings.",
          time: review.time + 1000
        }
      ];
    }
  );
  const result = transitions(buildIntentBlocks(pairs).requests);
  const matches = result.find((group) => group.key === "1:critique>repair");
  expect(matches?.pairs).toHaveLength(4);
});
