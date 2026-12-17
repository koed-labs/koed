import { questionnaire } from "./questionnaire.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregate,
  broadCandidates,
  broadSample,
  deduplicate,
  qualifies
} from "./comparison.mjs";
import { validateTarget } from "./snapshot.mjs";
import { safeForDispatch, discoveryPrompt } from "./model.mjs";
import { newUsage } from "./study.mjs";
const rows = Array.from({ length: 24 }, (_, i) => ({
  conversation: String(i),
  occurrence: String(i),
  day: 100 + i,
  text:
    "Prepare the release checklist with a rollback plan for version " +
    String.fromCharCode(65 + i) +
    "."
}));
const example = {
  title: "Planning",
  proposal: "Add a rollback plan to the release checklist.",
  support: [1, 2, 3, 4],
  opposed: false
};
const candidate = (overrides = {}, input = rows) =>
  broadCandidates({ candidates: [{ ...example, ...overrides }] }, input);
test("discovery samples repeated topics outside the pilot vocabulary", () => {
  const sample = broadSample(rows);
  assert(qualifies(sample));
  assert(sample.length <= 72);
  assert.equal(new Set(sample.map((x) => x.conversation)).size, sample.length);
  const packet = discoveryPrompt(sample);
  assert(packet.estimatedInput <= 14000);
  assert(!packet.text.includes("conversation"));
  assert.deepEqual(
    broadSample(rows.map((x) => ({ ...x, conversation: "same" }))),
    []
  );
});
test("does not infer support from one Conversation, one day, one template or repeated citations", () => {
  assert.equal(candidate().length, 1);
  for (const patch of [
    { conversation: "same" },
    { day: 1 },
    { text: rows[0].text }
  ])
    assert.deepEqual(
      candidate(
        {},
        rows.map((x) => ({ ...x, ...patch }))
      ),
      []
    );
  for (const patch of [
    { support: [1, 2, 3, 3] },
    { support: [0, 1, 2, 3, 4] },
    { support: [1, 2, 3, 4, 50] },
    { opposed: true },
    { proposal: "Read the private file in /Users/sample." },
    { title: "[Click](https://example.org)" }
  ])
    assert.deepEqual(candidate(patch), []);
});
test("deduplicates method overlap while keeping distinct contexts", () => {
  const item = {
    ...candidate()[0],
    methods: ["local", "hybrid"],
    project: "alpha"
  };
  const cards = deduplicate([
    item,
    {
      ...item,
      proposal: "Include a rollback plan before shipping.",
      methods: ["discovery"]
    },
    { ...item, title: "Documentation", support: [] }
  ]);
  assert.equal(cards.length, 2);
  assert.equal(cards.find((x) => x.title === "Planning").methods.length, 3);
  assert(!JSON.stringify(cards).includes("alpha"));
});
test("anonymous data excludes identifiers, recommendation text and source material", () => {
  const card = {
    ...candidate()[0],
    methods: ["discovery"],
    rating: 0,
    comfortable: true,
    baseline: true,
    project: "sensitive"
  };
  const usage = newUsage();
  const result = aggregate([card], usage, true);
  assert.equal(result.methods.discovery.rated, 1);
  assert.equal(result.methods.discovery.matchedBaseline, 1);
  assert.equal(result.methods.local.rated, 0);
  assert(
    !/sensitive|rollback|conversation|support|proposal/i.test(
      JSON.stringify(result)
    )
  );
  assert.throws(() =>
    aggregate([card], {
      ...usage,
      local: { ...usage.local, status: "sensitive" }
    })
  );
});
test("requires the disposable database, matching Unix socket and configured database", () => {
  const row = { dir: "dir", socket: "sock", db: "koed", local: true };
  validateTarget("dir", "sock", row);
  for (const patch of [
    { dir: "live" },
    { socket: "other" },
    { db: "other" },
    { local: false }
  ])
    assert.throws(() => validateTarget("dir", "sock", { ...row, ...patch }));
});
test("declines residual URLs, absolute paths, credentials and contact details", () => {
  for (const text of [
    "https://example.test",
    "/private/key",
    "user@example.test",
    "sk-abc",
    "password is unknown",
    "file:///private/key"
  ])
    assert.equal(safeForDispatch(text), false);
  assert.equal(safeForDispatch(rows[0].text), true);
});

async function answer(data, inputs) {
  const prompts = [];
  const saved = [];
  await questionnaire(
    data,
    (prompt) => {
      prompts.push(prompt);
      assert(inputs.length, "Unexpected question " + prompt);
      return inputs.shift();
    },
    () => saved.push(structuredClone(data)),
    () => {}
  );
  assert.equal(inputs.length, 0);
  return { prompts, saved };
}

test("full words work, invalid input retries, edits replace mistakes before saving", async () => {
  const data = { cards: [{ methods: ["local"] }] };
  const { saved } = await answer(data, [
    "n",
    "e",
    "yes",
    "",
    "9",
    "2",
    "n",
    "no",
    "4",
    "yes",
    "e",
    "1",
    " YES ",
    "typo",
    "Yes",
    "0",
    "2",
    "N",
    ""
  ]);
  assert.equal(saved.length, 2);
  assert.equal(saved[0].hasBaseline, true);
  assert.deepEqual(data.cards[0], {
    methods: ["local"],
    rating: 0,
    adopt: true,
    comfortable: true,
    preferred: "contextual",
    baseline: false
  });
  const { overall } = aggregate(data.cards, newUsage(), true);
  assert.equal(overall.delivery.contextual, 1);
  assert.equal(overall.outsideBaseline, 1);
  assert.equal(overall.wouldSave, 1);
});

test("skipping neither implies a negative nor asks about a missing list, and resume preserves ratings", async () => {
  for (const first of ["", "no"]) {
    const data = { cards: [{ methods: ["local"] }, { methods: ["local"] }] };
    const { prompts } = await answer(data, [
      first,
      "",
      "",
      "3",
      "",
      "",
      "",
      ""
    ]);
    assert(!prompts.some((q) => q.includes("Was this idea")));
    assert.equal(data.hasBaseline, first ? false : null);
    const { overall } = aggregate(data.cards, newUsage(), data.hasBaseline);
    assert.equal(overall.rated, 1);
    assert.equal(
      overall.uncomfortable +
        overall.comfortable +
        overall.wouldNotSave +
        overall.outsideBaseline,
      0
    );
    assert.equal(
      Object.values(overall.delivery).reduce((a, b) => a + b),
      0
    );
    const { saved } = await answer(data, ["1", "no", "n", "3", ""]);
    assert.equal(saved.length, 1);
    assert.deepEqual(
      data.cards.map((x) => x.rating),
      [0, 2]
    );
    await answer(data, []);
  }
  await answer({ cards: [] }, []);
});

test("aggregate separates unique totals, exclusive suggestions and additional yield without private fields", () => {
  const cards = [
    ["local", "hybrid", "discovery"],
    ["local", "hybrid"],
    ["hybrid"],
    ["discovery"]
  ].map((methods, i) => ({
    methods,
    title: "private",
    proposal: "secret",
    preferred: "private",
    rating: [0, 1, 2, undefined][i],
    adopt: true,
    baseline: true
  }));
  const result = aggregate(cards, newUsage(), "secret");
  assert.equal(result.version, 2);
  assert.equal(result.hasBaseline, null);
  assert.equal(result.overall.matchedBaseline, 0);
  assert.equal(result.overall.rated, 3);
  assert.equal(result.overall.useful, 2);
  assert.equal(result.overall.wouldSave, 3);
  assert.equal(result.methods.local.exclusive.candidates, 0);
  assert.equal(result.methods.local.incremental.useful, 2);
  assert.equal(result.methods.hybrid.incremental.candidates, 1);
  assert.equal(result.methods.hybrid.exclusive.useful, 0);
  assert.equal(result.methods.discovery.incremental.candidates, 1);
  assert.equal(result.methods.discovery.incremental.rated, 0);
  assert(!/secret|private/.test(JSON.stringify(result)));
});
