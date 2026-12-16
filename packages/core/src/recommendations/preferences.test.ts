import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  preferencePosting,
  rankPreferences,
  type PreferencePosting
} from "./preferences.js";

const digest = (...values: string[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");
const phrases = [
  [
    "Open a PR",
    "Create the pull request",
    "Submit my PR",
    "Open the pull request"
  ],
  [
    "Draft a bulletin",
    "Prepare the bulletin",
    "Put together a bulletin",
    "Prepare our bulletin"
  ]
];
const examples = [
  [
    "Open",
    "pull request",
    "using the project form with a short plain-language summary"
  ],
  ["Keep", "backlog", "in one local file"],
  ["Compare", "implementation", "with the reference mockup"],
  ["Create", "commits", "by independent change"],
  ["Run", "checks", "when handling a defect"],
  ["Write", "guide", "in plain language"],
  ["Remove", "caption", "when the heading repeats it"],
  ["List", "fixes", "after triaging the review"],
  ["Inspect", "branch", "before opening a change request"],
  ["Update", "issue", "after each milestone"]
];
const date = (i: number) => new Date(Date.UTC(2026, 10, 1 + i));
function post(text: string, i: number, projectIds = ["a", "b"]) {
  return preferencePosting(
    {
      text,
      logicalSessionId: "session" + i,
      logicalIdentity: "source" + i,
      projectIds,
      occurredAt: date(i)
    },
    digest
  );
}
const match = (rows: PreferencePosting[]) => rankPreferences(rows, digest);
describe("deterministic Project preferences", () => {
  it.each(examples)(
    "recognizes an independently phrased %s %s routine",
    (verb, target, rule) => {
      const rows = ["a", "the", "my", "our"].map((article, i) =>
        post([verb, article, target, rule].join(" "), i)!
      );
      expect(match(rows).ranked).toMatchObject([
        { conversations: 4, requests: 4, dates: 4, wordings: 4 }
      ]);
    }
  );
  it("abstains on acknowledgements, plain tasks and scaffolding", () => {
    for (const text of [
      "done",
      "Approved",
      "Please continue",
      "what's next?",
      "Open a PR",
      "Open a PR, thanks",
      "<environment_context>",
      "Check the file."
    ])
      expect(post(text, 1)).toBeUndefined();
  });
  it("does not pool Projects, copied prompts, dates, sessions or opposite instructions", () => {
    const rows = phrases[0]!.map((t, i) => post(t + " using the handbook", i)!);
    expect(match(rows).ranked).toHaveLength(1);
    expect(
      match([...rows, post("Open the PR without the handbook", 6)!]).ranked
    ).toEqual([]);
    expect(
      post("Review the branch for macOS with tracing", 1)?.behavior
    ).not.toBe(post("Review the branch for Linux with tracing", 1)?.behavior);
    expect(match([...rows, ...rows]).ranked).toEqual(match(rows).ranked);
    expect(
      match(rows.map((r, i) => ({ ...r, scopes: [String(i % 2)] }))).ranked
    ).toEqual([]);
    for (const field of ["wording", "at", "conversation"] as const)
      expect(
        match(rows.map((r) => ({ ...r, [field]: rows[0]![field] }))).ranked
      ).toEqual([]);
    expect(
      match([...rows, post("Never open a PR using the handbook", 5)!]).ranked
    ).toEqual([]);
    expect(
      match([...rows, post("Open a PR using a different handbook", 0)!])
        .conflicts
    ).toBe(1);
    expect(
      match([...rows, post("Open a PR using a different handbook", 0)!]).ranked
    ).toEqual([]);
    expect(post("Inspect the work before delivery", 1)?.behavior).not.toBe(
      post("Inspect the work after delivery", 1)?.behavior
    );
  });
  it("matches full recomputation after reordered, duplicated, replaced and withdrawn observations", () => {
    const input = phrases.flatMap((tasks, j) =>
      tasks.map((t, i) => [i + 4 * j, t + " using the handbook"] as const)
    );
    const authoritative = new Map<number, string>();
    const cache = new Map<number, PreferencePosting>();
    const replay = (ids: number[]) => {
      for (let cursor = 0; cursor < ids.length; cursor += 2) {
        for (const id of ids.slice(cursor, cursor + 2)) {
          const row = post(authoritative.get(id) ?? "", id);
          if (row) cache.set(id, row);
          else cache.delete(id);
        }
      }
      expect(match([...cache.values()])).toEqual(
        match([...authoritative].flatMap(([id, text]) => post(text, id) ?? []))
      );
    };
    for (const [id, text] of input.slice(1)) authoritative.set(id, text);
    replay([5, 3, 3, 2, 1, 7, 6, 4, 1]);
    authoritative.set(...input[0]!);
    replay([0, 2, 0]);
    expect(match([...cache.values()]).ranked).toHaveLength(2);
    authoritative.set(0, "Done");
    authoritative.delete(6);
    replay([6, 0, 6]);
    expect(match([...cache.values()]).ranked).toEqual([]);
  });
  it("bounds output and interleaves different tasks before repeated activities", () => {
    const rows = Array.from({ length: 13 }, (_, j) =>
      phrases[j === 12 ? 1 : 0]!.map((t, i) =>
        post(t + " using guide " + j, j * 4 + i)!
      )
    ).flat();
    const result = match(rows).ranked;
    expect(result).toHaveLength(10);
    expect(result[0]!.task).not.toBe(result[1]!.task);
    expect(match(rows.reverse()).ranked).toEqual(result);
  });
});
