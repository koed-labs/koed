import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BEAM_COHORT,
  BEAM_PIN,
  BEAM_PINS,
  loadBeamDataset,
  validateBeamDataset,
  type BeamConversation
} from "./dataset.js";

const shapes = {
  "2": {
    batches: 3,
    turnsPerBatch: 26,
    turns: 78,
    messages: 200,
    rubricItems: 50
  },
  "3": {
    batches: 3,
    turnsPerBatch: 26,
    turns: 78,
    messages: 194,
    rubricItems: 48
  },
  "9": {
    batches: 5,
    turnsPerBatch: 23,
    turns: 115,
    messages: 270,
    rubricItems: 55
  },
  "10": {
    batches: 5,
    turnsPerBatch: 23,
    turns: 115,
    messages: 344,
    rubricItems: 54
  },
  "11": {
    batches: 5,
    turnsPerBatch: 23,
    turns: 115,
    messages: 388,
    rubricItems: 58
  },
  "14": {
    batches: 5,
    turnsPerBatch: 23,
    turns: 115,
    messages: 268,
    rubricItems: 49
  },
  "16": {
    batches: 5,
    turnsPerBatch: 23,
    turns: 115,
    messages: 322,
    rubricItems: 49
  },
  "1": {
    batches: 3,
    turnsPerBatch: 26,
    turns: 78,
    messages: 188,
    rubricItems: 53
  },
  "6": {
    batches: 5,
    turnsPerBatch: 23,
    turns: 115,
    messages: 258,
    rubricItems: 62
  },
  "13": {
    batches: 5,
    turnsPerBatch: 23,
    turns: 115,
    messages: 310,
    rubricItems: 54
  }
} as const;

function fixture(conversation: BeamConversation = "1") {
  const shape = shapes[conversation];
  let id = 0;
  const chat = Array.from({ length: shape.batches }, (_, batch) => ({
    batch_number: batch + 1,
    turns: Array.from({ length: shape.turnsPerBatch }, (_, turn) =>
      Array.from(
        {
          length:
            batch * shape.turnsPerBatch + turn <
            (shape.messages - shape.turns * 2) / 2
              ? 4
              : 2
        },
        (_, index) => ({
          id: id++,
          role: index % 2 ? "assistant" : "user",
          content: "transcript only",
          label: "evaluator annotation",
          source_chat_ids: [999],
          ideal_answer: "secret answer"
        })
      )
    )
  }));
  const categories = [
    "abstention",
    "contradiction_resolution",
    "event_ordering",
    "information_extraction",
    "instruction_following",
    "knowledge_update",
    "multi_session_reasoning",
    "preference_following",
    "summarization",
    "temporal_reasoning"
  ];
  let questionIndex = 0;
  const questions = Object.fromEntries(
    categories.map((category) => [
      category,
      Array.from({ length: 2 }, () => ({
        question: "Question?",
        rubric: Array.from(
          {
            length:
              Math.floor(shape.rubricItems / 20) +
              (questionIndex++ < shape.rubricItems % 20 ? 1 : 0)
          },
          () => "criterion"
        ),
        ideal_answer: "held-out answer",
        source_chat_ids: [12]
      }))
    ])
  );
  return { chat, questions };
}

describe("BEAM external dataset validation", () => {
  it("freezes a nested answer-blind cohort and a disjoint held-out partition", () => {
    const available = Array.from({ length: 20 }, (_, i) => String(i + 1));
    const original = ["1", "6", "13"];
    const rank = (id: string) =>
      createHash("sha256")
        .update(BEAM_COHORT.selectionSalt + id)
        .digest("hex");
    const extras = available
      .filter((id) => !original.includes(id))
      .sort((a, b) => rank(a).localeCompare(rank(b)))
      .slice(0, 7);
    expect(BEAM_COHORT.conversations).toEqual([...original, ...extras]);
    expect(BEAM_COHORT.heldout).toEqual(
      available.filter(
        (id) => !(BEAM_COHORT.conversations as readonly string[]).includes(id)
      )
    );
    expect(Object.keys(BEAM_PINS).sort()).toEqual(
      [...BEAM_COHORT.conversations].sort()
    );
    expect(BEAM_COHORT.sourceIndexSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it.each(BEAM_COHORT.conversations)(
    "accepts the exact pinned structural counts for conversation %s",
    (conversation) => {
      const { chat, questions } = fixture(conversation);
      const expected = shapes[conversation];
      expect(validateBeamDataset(chat, questions, conversation).counts).toEqual(
        {
          batches: expected.batches,
          turns: expected.turns,
          messages: expected.messages,
          rubricItems: expected.rubricItems,
          questions: 20
        }
      );
      chat[0]!.turns[0]!.pop();
      expect(() =>
        validateBeamDataset(chat, questions, conversation)
      ).toThrow();
    }
  );

  it.each(BEAM_COHORT.conversations)(
    "rejects incorrect batch, turn and rubric counts for conversation %s",
    (conversation) => {
      const shortBatch = fixture(conversation);
      shortBatch.chat.pop();
      expect(() =>
        validateBeamDataset(shortBatch.chat, shortBatch.questions, conversation)
      ).toThrow("batches");
      const shortTurn = fixture(conversation);
      shortTurn.chat[0]!.turns.pop();
      expect(() =>
        validateBeamDataset(shortTurn.chat, shortTurn.questions, conversation)
      ).toThrow("batch/turn");
      const wrongRubric = fixture(conversation);
      wrongRubric.questions.summarization![0]!.rubric.push("extra criterion");
      expect(() =>
        validateBeamDataset(
          wrongRubric.chat,
          wrongRubric.questions,
          conversation
        )
      ).toThrow("question/rubric");
    }
  );

  it("maps only transcript fields and keeps all evaluator fields separately", () => {
    const { chat, questions } = fixture();
    const result = validateBeamDataset(chat, questions);
    expect(result.counts).toEqual({
      batches: 3,
      turns: 78,
      messages: 188,
      questions: 20,
      rubricItems: 53
    });
    expect(result.history[0]).toEqual({
      id: "0",
      role: "user",
      content: "transcript only"
    });
    expect(result.history.at(-1)?.id).toBe("187");
    expect(
      result.history.every(
        (item) => Object.keys(item).sort().join(",") === "content,id,role"
      )
    ).toBe(true);
    expect(result.questions[0]?.evaluatorFields).toEqual({
      ideal_answer: "held-out answer",
      source_chat_ids: [12]
    });
    expect(new Set(result.questions.map((item) => item.id)).size).toBe(20);
    expect(result.questions.every((item) => /^q\d{3}$/.test(item.id))).toBe(
      true
    );
  });

  it("rejects invalid message ordering and incomplete abilities", () => {
    const { chat, questions } = fixture();
    chat[0]!.turns[0]![0]!.id = 5;
    expect(() => validateBeamDataset(chat, questions)).toThrow("message ID");
    expect(() => validateBeamDataset(fixture().chat, {})).toThrow(
      "ability count"
    );
  });

  it.each(BEAM_COHORT.conversations)(
    "rejects unpinned bytes for conversation %s",
    async (conversation) => {
      const directory = await mkdtemp(join(tmpdir(), "koed-beam-hash-"));
      try {
        await writeFile(
          join(directory, "chat.json"),
          JSON.stringify(fixture(conversation).chat)
        );
        await expect(loadBeamDataset(directory, conversation)).rejects.toThrow(
          "SHA-256 mismatch"
        );
        await expect(
          loadBeamDataset(directory, conversation, "koed-errata-v1")
        ).rejects.toThrow("SHA-256 mismatch");
        expect(BEAM_PIN.chatSha256).toHaveLength(64);
        expect(BEAM_PIN.questionsSha256).toHaveLength(64);
        expect(BEAM_PINS[conversation].dataset).toBe(`100K/${conversation}`);
        expect(BEAM_PINS[conversation].revision).toBe(BEAM_PIN.revision);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it("fails clearly when the external dataset is absent", async () => {
    const directory = await mkdtemp(join(tmpdir(), "koed-beam-missing-"));
    try {
      await expect(loadBeamDataset(directory)).rejects.toThrow("not found");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
import { createHash } from "node:crypto";
