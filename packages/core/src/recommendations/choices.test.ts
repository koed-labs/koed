import { expect, it } from "vitest";
import { activitySignal, activityRecommendations } from "./choices.js";
const digest = (...args: string[]) => JSON.stringify(args);
const example = (text: string, i: number, projectIds = ["p"]) =>
  activitySignal(
    {
      text,
      logicalIdentity: "message" + i,
      logicalSessionId: "session" + i,
      projectIds,
      occurredAt: new Date(Date.UTC(2026, 4, i + 1))
    },
    digest
  );
const examples = [
  "Draft a report",
  "Write our report",
  "Prepare the report",
  "Produce my report"
].map((s, i) =>
  example(
    s + " using the exact template. Use plain English and bullet points.",
    i,
    ["p", "q"]
  )!
);
const rank = (rows = examples) =>
  activityRecommendations(rows, digest("project", "p"), digest);
it("requires independently repeated bundles and returns only fixed vocabulary", () => {
  const [result] = rank();
  expect(result?.card).toMatchObject({
    title: "Reports",
    proposal:
      "Follow the template exactly. Write in plain English. Use bullet points.",
    conversations: 4,
    requests: 4
  });
  expect(rank([...examples].reverse())).toEqual(rank());
  expect(rank([...examples, examples[0]!])).toEqual(rank());
  expect(rank(examples.slice(1))).toEqual([]);
  expect(
    rank([
      ...examples.slice(1),
      example("Write my report in plain English", 5)!
    ])
  ).toEqual([]);
  expect(rank(examples.map((x) => ({ ...x, wording: "copy" })))).toEqual([]);
  expect(rank(examples.map((x) => ({ ...x, at: examples[0]!.at })))).toEqual(
    []
  );
  expect(rank(examples.map((x) => ({ ...x, conversation: "copy" })))).toEqual(
    []
  );
  expect(rank([...examples, { ...examples[0]!, wording: "other" }])).toEqual(
    []
  );
  expect(
    activityRecommendations(examples, digest("project", "other"), digest)
  ).toEqual([]);
});
it("withdraws disputed choices in the affected Project and can recover", () => {
  const opposed = example("Do not follow the template for reports.", 6)!;
  expect(rank([...examples, opposed])).toEqual([]);
  expect(
    rank([...examples, { ...opposed, scopes: [digest("project", "q")] }])
  ).toEqual(rank());
  expect(
    example("Write a report in plain English unless it is internal.", 9)
  ).toBeUndefined();
  expect(example("Please continue", 7)).toBeUndefined();
  expect(example("Done", 8)).toBeUndefined();
  expect(
    example("Review the email I wrote in plain English.", 7)
  ).toBeUndefined();
  expect(example("Write a brief email about this report.", 7)).toBeUndefined();
});
it("requires a specific reason for removing interface text", () => {
  expect(example("Remove the settings page caption.", 1)).toBeUndefined();
  expect(
    example("Remove the duplicate button label from the dialog.", 2)?.choices
  ).toEqual(["redundant"]);
  expect(example("Keep the duplicate label on this screen.", 3)?.opposed).toBe(
    true
  );
});

it("requires a directed comparison with the same reference type", () => {
  const samples = [
    "Compare our code with the wireframe.",
    "Validate the implementation against the approved wireframe.",
    "Implement the settings screen, then check it against the wireframe.",
    "Verify the build against the wireframe."
  ].map((text, i) => example(text, i)!);
  expect(rank(samples)[0]?.card.proposal).toBe(
    "Compare the implementation with the wireframe."
  );
  const different = example("Verify the build against the specification.", 4)!;
  expect(rank([...samples.slice(1), different])).toEqual([]);
  const opposed = example(
    "Do not compare this implementation with the wireframe.",
    6
  )!;
  expect(rank([...samples, opposed])).toEqual([]);
  for (const text of [
    "Review the wireframe before implementation.",
    "Compare the prototype against the code.",
    "Prepare tickets to verify the implementation against later. Keep the prototype.",
    "If there is time, check the implementation against the prototype.",
    "Did you verify the code against the prototype?",
    "Compare the code with either the specification or the prototype."
  ])
    expect(example(text, 8), text).toBeUndefined();
});

it("requires independent wording beyond the opening and excludes generated wrappers", () => {
  const leadIns = ["Okay,", "Great,", "So,", "Yes,"].map((prefix, i) =>
    example(prefix + " please write a short email.", i)!
  );
  expect(rank(leadIns)).toEqual([]);
  expect(example("system: Please write a short email.", 2)).toBeUndefined();
  expect(example("Write a short email about a password.", 2)).toBeUndefined();
});
