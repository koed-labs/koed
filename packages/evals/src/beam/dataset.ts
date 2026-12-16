import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  applyBeamDatasetVariant,
  type BeamDatasetVariant,
  type BeamErrataProvenance
} from "./errata.js";

/** External BEAM data: Mohammad Tavakoli et al., CC-BY-SA-4.0.
 * https://huggingface.co/datasets/Mohammadta/BEAM
 * Dataset bytes are supplied externally, never bundled with this package.
 */
export const BEAM_PIN = {
  repository: "https://github.com/mohammadtavakoli78/BEAM",
  revision: "b2da22eac88bb0874c64665f13457eb99835774a",
  dataset: "100K/1",
  license: "CC-BY-SA-4.0",
  chatSha256:
    "ea71efd5dcc13f7366d3737b45d532eadb3d1497f3d6f23d1fa1c4004d5ffdf2",
  questionsSha256:
    "047398ff1497674b11585e7b4829c3d64d2d5e63f7f3572c826b73ca1faaf898"
} as const;

export const BEAM_PINS = {
  "1": BEAM_PIN,
  "2": {
    ...BEAM_PIN,
    dataset: "100K/2",
    chatSha256:
      "3a3bd796f4aa24e8f34e718dc2823ae942663349eb89054f03885051e2daf1c4",
    questionsSha256:
      "d188e929644c9ef9fcd4520e7b5a3daf2c2e069b1247a324bd13d5aadd1ed96e"
  },
  "3": {
    ...BEAM_PIN,
    dataset: "100K/3",
    chatSha256:
      "432d3ae5493c04a17a5b6b0ef7c012a70e70ac5cfcaef13059fca6bedb903009",
    questionsSha256:
      "f53030f3753b0e0a93b330bc62d597cb66375c0c794094d7e69b7646df46e324"
  },
  "6": {
    ...BEAM_PIN,
    dataset: "100K/6",
    chatSha256:
      "5365cdc41da212fb7143cf9f191ff7862eed8e9ca175b3728fe593adedc87871",
    questionsSha256:
      "7a6f88dfdeb3f1b582209a745e7c980158dbb2829a9ceae6cdb08bb868a00035"
  },
  "9": {
    ...BEAM_PIN,
    dataset: "100K/9",
    chatSha256:
      "446777f3eed114c27d62030ad86cfb8ad6610fda0fc83dfe98403b8d68b74bd4",
    questionsSha256:
      "b7ab1c7022c0b7ac6928f4c2efadd08e2a438dc91e1288209df066cdcd5e9573"
  },
  "10": {
    ...BEAM_PIN,
    dataset: "100K/10",
    chatSha256:
      "de18b7b0ad73491f338296b64ae30f16b94d77404420d971d3f6b513d190ad1c",
    questionsSha256:
      "e9bf9bb545b350425a770ef65b501434ba9983c7535b4524dd6ae4d5743b5a95"
  },
  "11": {
    ...BEAM_PIN,
    dataset: "100K/11",
    chatSha256:
      "45cb4fab51042278e6a57f524fca4cd4b8941cbbd091f9ec8fb92dad4de31b12",
    questionsSha256:
      "3aa98a74a03be59472834422dd14004d3b432a0c800bbef8f316865834449c08"
  },
  "13": {
    ...BEAM_PIN,
    dataset: "100K/13",
    chatSha256:
      "aea586c143dab53cb5a021b3fab23380d5d9628fea1c4b718f91411019166dc6",
    questionsSha256:
      "02dee0ba1d5576aed8ac535328a23fe4f882f6dcff3b96e039162e10d547236b"
  },
  "14": {
    ...BEAM_PIN,
    dataset: "100K/14",
    chatSha256:
      "43fbffd9ca235a980203faf4c5d6f636e97af4f31f6d91d9cbe42035ab4f0b0d",
    questionsSha256:
      "f30350303b4ccd52a36deaf57750a2bf6924fa5885da92d8230797a82dcfbe5f"
  },
  "16": {
    ...BEAM_PIN,
    dataset: "100K/16",
    chatSha256:
      "414f11e16156d490cfb8449db62bddae88308e5b37fa79df54b147637f059afd",
    questionsSha256:
      "abf20d16a37322112af0fe48f5c43be0d824d54ae2bb2c5e3e069c6e84c54033"
  }
} as const;
export type BeamConversation = keyof typeof BEAM_PINS;

/** Frozen answer-blind expansion: retain the original three, then rank IDs by
 * SHA-256("koed-beam-100k-expanded-untuned-20261106:" + id), ascending.
 * File bytes were verified against Git blob hashes from the pinned official tree.
 */
export const BEAM_COHORT = {
  tier: "100K",
  conversations: ["1", "6", "13", "11", "2", "16", "10", "3", "9", "14"],
  heldout: ["4", "5", "7", "8", "12", "15", "17", "18", "19", "20"],
  selectionSalt: "koed-beam-100k-expanded-untuned-20261106:",
  sourceIndexSha256:
    "20ee2d712c5b4024ad97de3a962151de9b0701573f8915b7e35e5b6d467665e6"
} as const;

const expectedShapes = {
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
  "13": {
    batches: 5,
    turnsPerBatch: 23,
    turns: 115,
    messages: 310,
    rubricItems: 54
  }
} as const;

function selectedPin(conversation: BeamConversation) {
  if (!Object.hasOwn(BEAM_PINS, conversation))
    throw new Error("Unsupported BEAM conversation");
  return BEAM_PINS[conversation];
}

export interface BeamMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
}

export interface BeamQuestion {
  id: string;
  category: string;
  question: string;
  rubric: string[];
  evaluatorFields: Record<string, unknown>;
}

export interface BeamDataset {
  history: BeamMessage[];
  questions: BeamQuestion[];
  provenance: (typeof BEAM_PINS)[BeamConversation] & {
    directory: string;
    batches: number;
    turns: number;
    messages: number;
    questions: number;
    rubricItems: number;
    errata?: BeamErrataProvenance;
  };
}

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
] as const;

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid BEAM object");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0)
    throw new Error("Invalid BEAM text");
  return value;
}

async function readPinned(path: string, expected: string): Promise<unknown> {
  const bytes = await readFile(path);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected)
    throw new Error(`BEAM SHA-256 mismatch for ${path}: ${actual}`);
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

/** Accept the upstream root, its chats directory, or the selected history directory. */
export async function loadBeamDataset(
  directory: string,
  conversation: BeamConversation = "1",
  variant: BeamDatasetVariant = "upstream"
): Promise<BeamDataset> {
  const pin = selectedPin(conversation);
  let selected: string | undefined;
  let chat: unknown;
  for (const candidate of [
    directory,
    join(directory, "100K", conversation),
    join(directory, "chats", "100K", conversation)
  ]) {
    try {
      chat = await readPinned(join(candidate, "chat.json"), pin.chatSha256);
      selected = candidate;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (!selected)
    throw new Error(
      `Pinned BEAM dataset ${pin.dataset} not found under ${directory}`
    );
  const rawQuestions = await readPinned(
    join(selected, "probing_questions", "probing_questions.json"),
    pin.questionsSha256
  );
  const { history, questions, counts } = validateBeamDataset(
    chat,
    rawQuestions,
    conversation
  );
  return applyBeamDatasetVariant(
    {
      history,
      questions,
      provenance: { ...pin, directory: selected, ...counts }
    },
    variant
  );
}

/** Structural validation only; use loadBeamDataset for cryptographic provenance. */
export function validateBeamDataset(
  chat: unknown,
  questionsJson: unknown,
  conversation: BeamConversation = "1"
): {
  history: BeamMessage[];
  questions: BeamQuestion[];
  counts: {
    batches: number;
    turns: number;
    messages: number;
    questions: number;
    rubricItems: number;
  };
} {
  selectedPin(conversation);
  const expected = expectedShapes[conversation];
  const rawQuestions = record(questionsJson);
  if (!Array.isArray(chat) || chat.length !== expected.batches)
    throw new Error(`Expected ${expected.batches} BEAM batches`);
  const history: BeamMessage[] = [];
  let turns = 0;
  for (const [batchIndex, batch] of chat.entries()) {
    const data = record(batch);
    if (
      data.batch_number !== batchIndex + 1 ||
      !Array.isArray(data.turns) ||
      data.turns.length !== expected.turnsPerBatch
    ) {
      throw new Error("Invalid BEAM batch/turn structure");
    }
    for (const turn of data.turns) {
      if (!Array.isArray(turn)) throw new Error("Invalid BEAM turn");
      turns++;
      for (const message of turn) {
        const item = record(message);
        if (
          item.id !== history.length ||
          (item.role !== "user" && item.role !== "assistant")
        ) {
          throw new Error("Invalid BEAM message ID or role");
        }
        // Deliberate allowlist: labels and other annotation fields never enter history.
        history.push({
          id: String(item.id),
          role: item.role,
          content: text(item.content)
        });
      }
    }
  }
  if (turns !== expected.turns || history.length !== expected.messages)
    throw new Error("Invalid BEAM history counts");
  if (Object.keys(rawQuestions).length !== categories.length)
    throw new Error("Invalid BEAM ability count");
  const questions: BeamQuestion[] = [];
  for (const category of categories) {
    const items = rawQuestions[category];
    if (!Array.isArray(items) || items.length !== 2)
      throw new Error(`Invalid BEAM questions: ${category}`);
    for (const item of items) {
      const { question, rubric, ...evaluatorFields } = record(item);
      if (!Array.isArray(rubric) || rubric.length === 0)
        throw new Error("Invalid BEAM rubric");
      questions.push({
        id: `q${String(questions.length + 1).padStart(3, "0")}`,
        category,
        question: text(question),
        rubric: rubric.map(text),
        evaluatorFields
      });
    }
  }
  const rubricItems = questions.reduce(
    (sum, question) => sum + question.rubric.length,
    0
  );
  if (questions.length !== 20 || rubricItems !== expected.rubricItems)
    throw new Error("Invalid BEAM question/rubric counts");
  return {
    history,
    questions,
    counts: {
      batches: chat.length,
      turns,
      messages: history.length,
      questions: questions.length,
      rubricItems
    }
  };
}
