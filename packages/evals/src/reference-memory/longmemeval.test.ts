import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  aggregateLongMemEvalJudgments,
  buildLongMemEvalReaderPrompt,
  buildOfficialLongMemEvalJudgePrompt,
  formatLongMemEvalHistory,
  longMemEvalIngestionRecords,
  longMemEvalTypes,
  loadFrozenLongMemEvalCohort,
  LONGMEMEVAL_LUNA_JUDGE_ADAPTATION,
  LONGMEMEVAL_PINS,
  parseLongMemEvalSource,
  parseOfficialLongMemEvalJudgment,
  projectFrozenLongMemEvalCohort,
  separateLongMemEvalRow
} from "./longmemeval.js";

const syntheticRow = () => ({
  question_id: "synthetic_abs",
  question_type: "temporal-reasoning",
  question: "Synthetic question?",
  question_date: "2020/01/01 (Wed) 01:00",
  answer: 18,
  answer_session_ids: ["duplicate"],
  haystack_dates: ["2021/01/01 (Fri) 01:00", "2019/01/01 (Tue) 01:00"],
  haystack_session_ids: ["duplicate", "duplicate"],
  haystack_sessions: [
    [
      { role: "user", content: " First ", has_answer: true },
      { role: "assistant", content: "Second", has_answer: false }
    ],
    [{ role: "user", content: "Third" }]
  ]
});

describe("LongMemEval frozen cohorts", () => {
  const fixture = () => {
    const corpus = Array.from({ length: 500 }, (_, index) => ({
      ...syntheticRow(),
      question_id: `question-${index}${index === 499 ? "_abs" : ""}`
    }));
    const manifest = {
      schema: "koed-longmemeval-frozen-cohort-v1",
      cohortId: "synthetic-frozen-cohort",
      datasetRevision: LONGMEMEVAL_PINS.revision,
      datasetSha256: LONGMEMEVAL_PINS.datasetSha256,
      count: 2,
      selectionMethod: {
        id: "predeclared-test-selection",
        salt: "test-salt",
        algorithm: "Explicit frozen question IDs, in manifest order"
      },
      items: [499, 0].map((index, position) => ({
        itemId: position === 0 ? "pilot-item-32" : "pilot-item-01",
        questionId: corpus[index]!.question_id,
        fixture: {
          relativePath: `source-fixtures/item-${position}.json`,
          sha256: "a".repeat(64)
        }
      })),
      heldOutQuestionIds: corpus.slice(1, 499).map((row) => row.question_id),
      labels: { relativePath: "labels.json", sha256: "b".repeat(64) }
    };
    return { corpus, manifest };
  };

  it("binds frozen order and source IDs to complete official rows and recomputed labels", () => {
    const { corpus, manifest } = fixture();
    const result = projectFrozenLongMemEvalCohort(manifest, corpus);
    expect(result.sources.map((source) => source.item_id)).toEqual([
      "pilot-item-32",
      "pilot-item-01"
    ]);
    expect(result.labels.map((label) => label.question_id)).toEqual([
      "question-499_abs",
      "question-0"
    ]);
    expect(result.labels.map((label) => label.abstention)).toEqual([
      true,
      false
    ]);
    expect(result.sources[0]).toEqual(
      separateLongMemEvalRow(corpus[499], "pilot-item-32").source
    );
    expect(result.labels[0]).toEqual(
      separateLongMemEvalRow(corpus[499], "pilot-item-32").labels
    );
  });

  it("rejects count, identity, official corpus and held-out partition mismatches", () => {
    const { corpus, manifest } = fixture();
    const project = (changes: Record<string, unknown>, rows = corpus) =>
      projectFrozenLongMemEvalCohort({ ...manifest, ...changes }, rows);
    expect(() => project({ count: 32 })).toThrow("count mismatch");
    expect(() => project({ datasetSha256: "c".repeat(64) })).toThrow();
    expect(() =>
      project({ items: [manifest.items[0], manifest.items[0]] })
    ).toThrow("Duplicate");
    expect(() =>
      project({
        items: manifest.items.map((item) => ({
          ...item,
          itemId: "pilot-item-01"
        }))
      })
    ).toThrow("Duplicate");
    expect(() =>
      project({
        items: manifest.items.map((item) => ({
          ...item,
          fixture: manifest.items[0]!.fixture
        }))
      })
    ).toThrow("Duplicate");
    expect(() =>
      project({
        items: [
          manifest.items[0],
          { ...manifest.items[1], questionId: "unknown" }
        ]
      })
    ).toThrow("Unknown");
    expect(() => project({ heldOutQuestionIds: [] })).toThrow("Incomplete");
    expect(() =>
      project({
        heldOutQuestionIds: [...manifest.heldOutQuestionIds, "question-0"]
      })
    ).toThrow("Invalid");
    expect(() =>
      project({
        heldOutQuestionIds: [
          ...manifest.heldOutQuestionIds,
          manifest.heldOutQuestionIds[0]
        ]
      })
    ).toThrow("Invalid");
    expect(() => project({}, corpus.slice(1))).toThrow();
    expect(() => project({}, [...corpus.slice(1), corpus[1]!])).toThrow(
      "Duplicate"
    );
  });

  it("requires the caller's external manifest digest before reading a corpus", async () => {
    const directory = await mkdtemp(join(tmpdir(), "koed-lme-cohort-"));
    try {
      await writeFile(join(directory, "cohort.evaluator-only.json"), "{}");
      await expect(
        loadFrozenLongMemEvalCohort(directory, "unused-corpus", "invalid")
      ).rejects.toThrow("manifest digest");
      await expect(
        loadFrozenLongMemEvalCohort(directory, "unused-corpus", "a".repeat(64))
      ).rejects.toThrow("integrity failure");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("LongMemEval source boundary", () => {
  it("projects only label-free fields and retains original positions, dates and roles", () => {
    const raw = syntheticRow();
    const { source, labels } = separateLongMemEvalRow(raw, "pilot-item-01");
    expect(source.haystack_dates).toEqual(raw.haystack_dates);
    expect(source.haystack_session_ids).toEqual(["duplicate", "duplicate"]);
    expect(source.haystack_sessions).toEqual([
      [
        { role: "user", content: " First " },
        { role: "assistant", content: "Second" }
      ],
      [{ role: "user", content: "Third" }]
    ]);
    expect(Object.keys(source)).toEqual([
      "schema",
      "item_id",
      "question",
      "question_date",
      "haystack_dates",
      "haystack_session_ids",
      "haystack_sessions"
    ]);
    expect(labels.answer).toBe(18);
    expect(labels.abstention).toBe(true);
    expect(labels.turn_annotations).toEqual([
      { sessionIndex: 0, turnIndex: 0, has_answer: true },
      { sessionIndex: 0, turnIndex: 1, has_answer: false }
    ]);
    const records = longMemEvalIngestionRecords(source);
    expect(records.map((r) => r.id)).toEqual([
      "pilot-item-01/session/0",
      "pilot-item-01/session/1"
    ]);
    expect(records[0]!.turns[0]).toEqual({
      id: "pilot-item-01/session/0/turn/0",
      turnIndex: 0,
      role: "user",
      content: " First "
    });
    expect(records.map((r) => r.dateLabel)).toEqual(raw.haystack_dates);
    expect(raw.haystack_sessions[0]![0]).toMatchObject({ has_answer: true });
  });

  it("rejects label-bearing subject inputs and misaligned session arrays", () => {
    const { source } = separateLongMemEvalRow(syntheticRow(), "pilot-item-01");
    expect(() =>
      parseLongMemEvalSource({ ...source, answer: "secret" })
    ).toThrow();
    expect(() =>
      parseLongMemEvalSource({ ...source, haystack_dates: [] })
    ).toThrow();
    expect(() =>
      parseLongMemEvalSource({
        ...source,
        haystack_sessions: [[{ role: "user", content: "x", has_answer: true }]]
      })
    ).toThrow();
  });

  it("formats complete history in published order using upstream nl formatting", () => {
    const { source } = separateLongMemEvalRow(syntheticRow(), "pilot-item-01");
    const history = formatLongMemEvalHistory(source);
    expect(history).toBe(
      "\n### Session 1:\nSession Date: 2021/01/01 (Fri) 01:00\nSession Content:\n\n\nuser: First\n\nassistant: Second\n\n### Session 2:\nSession Date: 2019/01/01 (Tue) 01:00\nSession Content:\n\n\nuser: Third\n"
    );
    expect(
      buildLongMemEvalReaderPrompt(
        source.question,
        source.question_date,
        history
      )
    ).toBe(
      `I will give you several history chats between you and a user. Please answer the question based on the relevant chat history.\n\n\nHistory Chats:\n\n${history}\n\nCurrent Date: ${source.question_date}\nQuestion: ${source.question}\nAnswer:`
    );
  });
});

describe("LongMemEval evaluation protocol", () => {
  it("matches pinned upstream Python prompt bytes for every rubric and gold type", () => {
    const prompts = longMemEvalTypes.flatMap((task) =>
      [false, true].flatMap((abstention) =>
        ["gold", 18].map((gold) =>
          buildOfficialLongMemEvalJudgePrompt(task, "Q", gold, "H", abstention)
        )
      )
    );
    // Digest generated independently by the pinned upstream get_anscheck_prompt.
    expect(createHash("sha256").update(prompts.join("\0")).digest("hex")).toBe(
      "0df7da2f23d780b7feea1470cc528b67d6c9707ca71a13054504c4da3fee830a"
    );
  });

  it("dispatches pinned rubrics and preserves numeric gold formatting", () => {
    const standard = buildOfficialLongMemEvalJudgePrompt(
      "multi-session",
      "Q",
      18,
      "H"
    );
    expect(standard).toContain(
      "answer no. \n\nQuestion: Q\n\nCorrect Answer: 18\n\nModel Response: H"
    );
    expect(
      buildOfficialLongMemEvalJudgePrompt("temporal-reasoning", "Q", 18, "H")
    ).toContain("predicting 19 days when the answer is 18");
    expect(
      buildOfficialLongMemEvalJudgePrompt("knowledge-update", "Q", "A", "H")
    ).toContain("updated answer is the required answer.\n\n");
    expect(
      buildOfficialLongMemEvalJudgePrompt(
        "single-session-preference",
        "Q",
        "A",
        "H"
      )
    ).toContain("Rubric: A");
    for (const task of longMemEvalTypes) {
      expect(
        buildOfficialLongMemEvalJudgePrompt(task, "Q", 18, "H", true)
      ).toBe(
        "I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: Q\n\nExplanation: 18\n\nModel Response: H\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only."
      );
    }
  });

  it("preserves the official permissive parser and marks native judge substitution", () => {
    expect(
      [" YES ", "yesterday", "no, yes"].map(parseOfficialLongMemEvalJudgment)
    ).toEqual([true, true, true]);
    expect(["", "no"].map(parseOfficialLongMemEvalJudgment)).toEqual([
      false,
      false
    ]);
    expect(LONGMEMEVAL_LUNA_JUDGE_ADAPTATION.officialScore).toBe(false);
    expect(LONGMEMEVAL_LUNA_JUDGE_ADAPTATION.nativeParametersEnforceable).toBe(
      false
    );
  });

  it("reports type means, overall and abstention with explicit missingness", () => {
    const base = separateLongMemEvalRow(syntheticRow(), "pilot-item-01").labels;
    const labels = longMemEvalTypes.map((type, i) => ({
      ...base,
      itemId: `item-${i}`,
      question_type: type,
      abstention: i === 0
    }));
    const judgments = labels.map((label, i) => ({
      itemId: label.itemId,
      correct: i === 0
    }));
    const result = aggregateLongMemEvalJudgments(labels, judgments);
    expect(result.overall).toBe(1 / 6);
    expect(result.taskAveraged).toBe(1 / 6);
    expect(result.abstention).toBe(1);
    expect(
      aggregateLongMemEvalJudgments(labels, judgments.slice(1))
    ).toMatchObject({ overall: null, missingItemIds: ["item-0"] });
    expect(() =>
      aggregateLongMemEvalJudgments(labels, [...judgments, judgments[0]!])
    ).toThrow();
  });
});
