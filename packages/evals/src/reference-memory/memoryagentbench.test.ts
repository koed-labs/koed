import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MEMORYAGENTBENCH_PIN,
  MEMORYAGENTBENCH_TASK_ADAPTATION,
  buildMemoryAgentBenchHelperQuery,
  buildMemoryAgentBenchReaderPrompt,
  MEMORYAGENTBENCH_PILOT_SOURCES,
  MEMORYAGENTBENCH_EXPANDED_SOURCES,
  MEMORYAGENTBENCH_SELECTION_SALT,
  normalizeMemoryAgentBench,
  normalizeMemoryAgentBenchSelection,
  scoreMemoryAgentBenchFactConsolidation,
  verifyMemoryAgentBenchSource,
  verifyMemoryAgentBenchSourceRows,
  type MemoryAgentBenchRow
} from "./memoryagentbench.js";

function fixture(): MemoryAgentBenchRow[] {
  return MEMORYAGENTBENCH_PILOT_SOURCES.map((source) => ({
    context:
      "Here is a list of facts:\n0. Pat lives in Paris.\n1. Pat now lives in Rome.\n2. Delete Pat's address.\n",
    questions: Array.from({ length: 10 }, (_, i) => `Question ${i}?`),
    answers: Array.from({ length: 10 }, () => ["evaluator secret"]),
    metadata: {
      source,
      qa_pair_ids: Array.from({ length: 10 }, (_, i) => `${source}_no${i}`)
    }
  }));
}

describe("MemoryAgentBench FactConsolidation pilot", () => {
  it("exposes only passive ordered context to history and separates evaluator labels", () => {
    const rows = fixture();
    const pilot = normalizeMemoryAgentBench(rows, 35);
    expect(pilot.history).toHaveLength(1);
    expect(pilot.history[0]!.sessions.map((s) => s.content).join("")).toBe(
      rows[0]!.context
    );
    expect(
      pilot.history[0]!.sessions.every(
        (s) => s.role === "user" && s.kind === "read"
      )
    ).toBe(true);
    expect(pilot.questions).toHaveLength(8);
    expect(pilot.evaluator).toHaveLength(8);
    expect(JSON.stringify(pilot.history)).not.toContain("evaluator secret");
    expect(JSON.stringify(pilot.questions)).not.toContain("evaluator secret");
    expect(
      pilot.questions.every((q) => /^mab-question-[a-f0-9]{64}$/.test(q.id))
    ).toBe(true);
  });

  it("fixes selections independently of labels and input row order, retaining query order", () => {
    const rows = fixture();
    const first = normalizeMemoryAgentBench(rows);
    const changed = [...rows]
      .reverse()
      .map((row) => ({ ...row, answers: row.answers.map(() => ["changed"]) }));
    expect(normalizeMemoryAgentBench(changed).questions).toEqual(
      first.questions
    );
    for (const source of MEMORYAGENTBENCH_PILOT_SOURCES) {
      const indices = first.evaluator
        .filter((e) => e.source === source)
        .map((e) => Number(e.sourceQaPairId.split("_no")[1]));
      expect(indices).toHaveLength(4);
      expect(indices).toEqual([...indices].sort((a, b) => a - b));
    }
  });

  it("rejects missing tasks, mismatched labels and ambiguous identities", () => {
    expect(() => normalizeMemoryAgentBench([])).toThrow("Expected one");
    const rows = fixture();
    rows[0]!.answers.pop();
    expect(() => normalizeMemoryAgentBench(rows)).toThrow(
      "Invalid FactConsolidation"
    );
    expect(() =>
      normalizeMemoryAgentBench([...fixture(), fixture()[0]!])
    ).toThrow("Expected one");
    expect(() => normalizeMemoryAgentBench(fixture(), 0)).toThrow(
      "positive integer"
    );
  });

  it("pins source bytes and rejects wrong artifacts", () => {
    expect(MEMORYAGENTBENCH_PIN.parquetSha256).toMatch(/^[a-f0-9]{64}$/);
    for (const kind of ["parquet", "scorer"] as const) {
      expect(() =>
        verifyMemoryAgentBenchSource(
          new TextEncoder().encode("wrong artifact"),
          kind
        )
      ).toThrow("hash mismatch");
    }
  });
});

describe("explicit MemoryAgentBench cohort selection", () => {
  const expandedRows = () =>
    MEMORYAGENTBENCH_EXPANDED_SOURCES.map((source) => ({
      context: `0. Shared ${source.split("_").at(-1)} context.\n\n1. Newer fact.\n`,
      questions: Array.from({ length: 30 }, (_, i) => `${source} query ${i}?`),
      answers: Array.from({ length: 30 }, (_, i) => [`${source} gold ${i}`]),
      metadata: {
        source,
        qa_pair_ids: Array.from({ length: 30 }, (_, i) => `${source}_no${i}`)
      }
    }));
  const selection = {
    sources: MEMORYAGENTBENCH_EXPANDED_SOURCES,
    questionsPerSource: 10,
    salt: MEMORYAGENTBENCH_SELECTION_SALT
  };

  it("selects ten per source over three exact histories and retains the legacy four", () => {
    const rows = expandedRows();
    const cohort = normalizeMemoryAgentBenchSelection(rows, selection, 10);
    expect(cohort.history).toHaveLength(3);
    expect(cohort.questions).toHaveLength(60);
    const ids = new Set(cohort.evaluator.map((label) => label.id));
    for (const prior of normalizeMemoryAgentBench(rows).questions)
      expect(ids.has(prior.id)).toBe(true);
    for (const row of rows) {
      const labels = cohort.evaluator.filter(
        (e) => e.source === row.metadata.source
      );
      expect(labels).toHaveLength(10);
      for (const label of labels) {
        const index = row.metadata.qa_pair_ids.indexOf(label.sourceQaPairId);
        expect(label.answers).toEqual(row.answers[index]);
        const question = cohort.questions.find((q) => q.id === label.id)!;
        expect(question.question).toBe(row.questions[index]);
        const history = cohort.history.find(
          (h) => h.contextId === question.contextId
        )!;
        expect(history.sessions.map((s) => s.content).join("")).toBe(
          row.context
        );
      }
    }
  });

  it("uses only salted IDs for selection, independent of answer content and row order", () => {
    const rows = expandedRows();
    const first = normalizeMemoryAgentBenchSelection(rows, selection);
    const changed = rows.reverse().map((row) => ({
      ...row,
      answers: row.answers.map(() => ["different"])
    }));
    expect(
      normalizeMemoryAgentBenchSelection(changed, selection).questions
    ).toEqual(first.questions);
    expect(
      normalizeMemoryAgentBenchSelection(rows, {
        ...selection,
        salt: "other-salt"
      }).questions
    ).not.toEqual(first.questions);
  });

  it("rejects duplicate or unavailable task identities, invalid counts and unpinned source rows", () => {
    const rows = expandedRows();
    for (const invalid of [
      { ...selection, sources: [selection.sources[0], selection.sources[0]] },
      { ...selection, sources: ["unknown"] },
      { ...selection, questionsPerSource: 0 },
      { ...selection, questionsPerSource: 31 },
      { ...selection, salt: "" }
    ])
      expect(() => normalizeMemoryAgentBenchSelection(rows, invalid)).toThrow();
    expect(() =>
      verifyMemoryAgentBenchSourceRows(
        new TextEncoder().encode(JSON.stringify(rows))
      )
    ).toThrow("source-row export hash mismatch");
  });
});

describe("official FactConsolidation substring accuracy", () => {
  it.each([
    ["Answer: THE Rome!", ["Rome"], true],
    ["Romeo", ["Rome"], true],
    ["not Rome", ["Rome"], true],
    ["Paris", ["Rome", "Paris"], true],
    ["Answer: Answer: the Rome", ["Rome"], true],
    ["Paris", ["Rome"], false],
    ["a", ["the"], true],
    ["café", ["caf"], true],
    ["café", ["a"], true],
    ["aé", ["é"], true]
  ])("scores %j against %j as %j", (prediction, answers, expected) => {
    expect(scoreMemoryAgentBenchFactConsolidation(prediction, answers)).toEqual(
      { substring_exact_match: expected }
    );
  });
  it("requires the upstream nonempty ground-truth list", () => {
    expect(() => scoreMemoryAgentBenchFactConsolidation("Rome", [])).toThrow(
      "at least one answer"
    );
  });
});

describe("official FactConsolidation task inputs", () => {
  // Generated independently from the pinned Python AST query literal,
  // str.format and hashlib; fixtures contain only synthetic placeholders.
  it.each([
    {
      context:
        "Here is a list of facts:\n0. Example A is in old town.\n1. Example A is in new town.\n",
      question: "Where is Example A?",
      helperSha256:
        "efa4d44e63f2952516a75aa0905161909b4b9565ae5eee93027f57479fb704e9",
      readerSha256:
        "0ab693d02977ad7558fecc1f4b75284fd81e00ad416338ebf715609c53b6145b"
    },
    {
      context: "",
      question: "Literal {question}, $& and $` text?\nSecond line.",
      helperSha256:
        "d6a4bb69ab3468ee82e340786fdf65796bb9afde2c02ebb3183ff2fb6edf4dde",
      readerSha256:
        "7c734088849ef1f653e384c64471eb4a6cf158096820492fbf1ba4613e3ce254"
    },
    {
      context: "0. Example B is not available.\n",
      question: "What is Example B?",
      helperSha256:
        "28dff4ead3e9f766d37f6952a52c1d0d94b0dd03fd7f4635465fca25f9ab2da4",
      readerSha256:
        "ddd08101ebc9c65c8813d1dd6a8b9ab433193bee345d1a499ab99e108d646114"
    }
  ])(
    "matches independent official template goldens for $question",
    (sample) => {
      const hash = (value: string) =>
        createHash("sha256").update(value).digest("hex");
      expect(hash(buildMemoryAgentBenchHelperQuery(sample.question))).toBe(
        sample.helperSha256
      );
      expect(
        hash(buildMemoryAgentBenchReaderPrompt(sample.context, sample.question))
      ).toBe(sample.readerSha256);
    }
  );

  it("shares the official task input across context arms without rewriting context", () => {
    const question = "Synthetic question?";
    const helper = buildMemoryAgentBenchHelperQuery(question);
    for (const context of [
      "",
      "0. Synthetic full history.\n",
      "Retrieved synthetic evidence."
    ]) {
      expect(buildMemoryAgentBenchReaderPrompt(context, question)).toBe(
        `Context:\n${context}\n\n${helper}`
      );
    }
    expect(helper).toContain("newer fact has larger serial number");
    expect(helper).toContain(
      "finding the newest fact with larger serial number"
    );
    expect(helper).toContain("rather than the real facts in real world");
    expect(helper).toContain(
      "a very concise answer without saying other words"
    );
    expect(MEMORYAGENTBENCH_TASK_ADAPTATION).toContain(
      "factconsolidation-official-task-v2"
    );
  });
});
