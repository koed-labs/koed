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
  const result = aggregate([card], usage);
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
