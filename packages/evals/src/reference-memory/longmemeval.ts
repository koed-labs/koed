import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { z } from "zod";

export const LONGMEMEVAL_PINS = {
  revision: "98d7416c24c778c2fee6e6f3006e7a073259d48f",
  upstreamCommit: "9e0b455f4ef0e2ab8f2e582289761153549043fc",
  datasetBytes: 277383467,
  datasetSha256:
    "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442",
  selectionSha256:
    "738da4f6f0577d6f2022b9ad03d8c7f9ceeb4c976de9882efc3a678a6faabb57",
  freezeSha256:
    "4cbf637a1b238d1845a95c2569d99d7b57d0beadbdb792165ab453bea01e1742"
} as const;

export const longMemEvalTypes = [
  "single-session-user",
  "single-session-preference",
  "single-session-assistant",
  "multi-session",
  "temporal-reasoning",
  "knowledge-update"
] as const;
export type LongMemEvalType = (typeof longMemEvalTypes)[number];
const turnSchema = z.object({ role: z.string(), content: z.string() }).strict();
const sourceSchema = z
  .object({
    schema: z.literal("koed-longmemeval-unlabelled-source-v1"),
    item_id: z.string().regex(/^pilot-item-\d{2}$/),
    question: z.string(),
    question_date: z.string(),
    haystack_dates: z.array(z.string()),
    haystack_session_ids: z.array(z.string()),
    haystack_sessions: z.array(z.array(turnSchema))
  })
  .strict();
export type LongMemEvalSource = z.infer<typeof sourceSchema>;
const rawTurnSchema = turnSchema
  .extend({ has_answer: z.boolean().optional() })
  .strict();
const rawSchema = z
  .object({
    question_id: z.string(),
    question_type: z.enum(longMemEvalTypes),
    question: z.string(),
    question_date: z.string(),
    answer: z.union([z.string(), z.number()]),
    answer_session_ids: z.array(z.string()),
    haystack_dates: z.array(z.string()),
    haystack_session_ids: z.array(z.string()),
    haystack_sessions: z.array(z.array(rawTurnSchema))
  })
  .strict();
export interface LongMemEvalLabels {
  itemId: string;
  question_id: string;
  question_type: LongMemEvalType;
  abstention: boolean;
  answer: string | number;
  answer_session_ids: string[];
  turn_annotations: {
    sessionIndex: number;
    turnIndex: number;
    has_answer: boolean;
  }[];
}

export function parseLongMemEvalSource(value: unknown): LongMemEvalSource {
  const source = sourceSchema.parse(value);
  if (
    source.haystack_dates.length !== source.haystack_sessions.length ||
    source.haystack_session_ids.length !== source.haystack_sessions.length
  ) {
    throw new Error("LongMemEval session arrays must have equal lengths");
  }
  return source;
}

/** Evaluator-side projection only. Never expose the raw input or labels to subjects. */
export function separateLongMemEvalRow(
  value: unknown,
  itemId: string
): {
  source: LongMemEvalSource;
  labels: LongMemEvalLabels;
} {
  const raw = rawSchema.parse(value);
  const source = parseLongMemEvalSource({
    schema: "koed-longmemeval-unlabelled-source-v1",
    item_id: itemId,
    question: raw.question,
    question_date: raw.question_date,
    haystack_dates: raw.haystack_dates,
    haystack_session_ids: raw.haystack_session_ids,
    haystack_sessions: raw.haystack_sessions.map((s) =>
      s.map(({ role, content }) => ({ role, content }))
    )
  });
  return {
    source,
    labels: {
      itemId,
      question_id: raw.question_id,
      question_type: raw.question_type,
      abstention: raw.question_id.includes("_abs"),
      answer: raw.answer,
      answer_session_ids: raw.answer_session_ids,
      turn_annotations: raw.haystack_sessions.flatMap((s, sessionIndex) =>
        s.flatMap((t, turnIndex) =>
          t.has_answer === undefined
            ? []
            : [{ sessionIndex, turnIndex, has_answer: t.has_answer }]
        )
      )
    }
  };
}

/** Position, not the published session ID, is the uniqueness boundary. Question is not ingested. */
export function longMemEvalIngestionRecords(input: LongMemEvalSource) {
  const source = parseLongMemEvalSource(input);
  return source.haystack_sessions.map((turns, sessionIndex) => ({
    id: `${source.item_id}/session/${sessionIndex}`,
    sessionIndex,
    originalSessionId: source.haystack_session_ids[sessionIndex]!,
    dateLabel: source.haystack_dates[sessionIndex]!,
    turns: turns.map((turn, turnIndex) => ({
      id: `${source.item_id}/session/${sessionIndex}/turn/${turnIndex}`,
      turnIndex,
      ...turn
    }))
  }));
}

const sha256 = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
async function verifiedFile(path: string, digest: string, bytes?: number) {
  const data = await readFile(path);
  if (
    sha256(data) !== digest ||
    (bytes !== undefined && data.length !== bytes)
  ) {
    throw new Error(`LongMemEval integrity failure: ${path}`);
  }
  return data;
}
function childPath(directory: string, relativePath: string) {
  const path = resolve(directory, relativePath);
  if (!path.startsWith(`${resolve(directory)}${sep}`))
    throw new Error("Invalid manifest path");
  return path;
}
const manifestFile = z.object({
  relativePath: z.string(),
  sha256: z.string(),
  bytes: z.number().optional()
});

const frozenCohortSchema = z
  .object({
    schema: z.literal("koed-longmemeval-frozen-cohort-v1"),
    cohortId: z.string().min(1),
    datasetRevision: z.literal(LONGMEMEVAL_PINS.revision),
    datasetSha256: z.literal(LONGMEMEVAL_PINS.datasetSha256),
    count: z.number().int().positive().max(500),
    selectionMethod: z.object({
      id: z.string().min(1),
      salt: z.string().min(1),
      algorithm: z.string().min(1)
    }),
    items: z.array(
      z.object({
        itemId: sourceSchema.shape.item_id,
        questionId: z.string().min(1),
        fixture: manifestFile
      })
    ),
    heldOutQuestionIds: z.array(z.string().min(1)),
    labels: manifestFile
  })
  .strict();

/** Evaluator-only binding. Labels and full source are independently rebuilt from official rows. */
export function projectFrozenLongMemEvalCohort(
  manifest: unknown,
  officialRows: unknown
) {
  const selection = frozenCohortSchema.parse(manifest);
  const corpus = z.array(rawSchema).length(500).parse(officialRows);
  const byId = new Map(corpus.map((row) => [row.question_id, row]));
  if (byId.size !== corpus.length)
    throw new Error("Duplicate LongMemEval question IDs");
  if (selection.items.length !== selection.count)
    throw new Error("LongMemEval cohort count mismatch");
  const itemIds = new Set<string>();
  const questionIds = new Set<string>();
  const paths = new Set<string>();
  const projected = selection.items.map((item) => {
    if (
      itemIds.has(item.itemId) ||
      questionIds.has(item.questionId) ||
      paths.has(item.fixture.relativePath)
    )
      throw new Error("Duplicate LongMemEval cohort identity or fixture");
    itemIds.add(item.itemId);
    questionIds.add(item.questionId);
    paths.add(item.fixture.relativePath);
    const row = byId.get(item.questionId);
    if (!row) throw new Error("Unknown LongMemEval cohort question");
    return separateLongMemEvalRow(row, item.itemId);
  });
  for (const questionId of selection.heldOutQuestionIds) {
    if (!byId.has(questionId) || questionIds.has(questionId))
      throw new Error("Invalid LongMemEval held-out reservation");
    questionIds.add(questionId);
  }
  if (questionIds.size !== corpus.length)
    throw new Error("Incomplete LongMemEval held-out reservation");
  return {
    selection,
    sources: projected.map((row) => row.source),
    labels: projected.map((row) => row.labels)
  };
}

/** Offline explicit cohort; callers must independently pin the private manifest digest. */
export async function loadFrozenLongMemEvalCohort(
  directory: string,
  datasetPath: string,
  manifestSha256: string
) {
  if (!/^[a-f0-9]{64}$/.test(manifestSha256))
    throw new Error("Invalid LongMemEval cohort manifest digest");
  const manifest: unknown = JSON.parse(
    (
      await verifiedFile(
        resolve(directory, "cohort.evaluator-only.json"),
        manifestSha256
      )
    ).toString("utf8")
  );
  const corpus: unknown = JSON.parse(
    (
      await verifiedFile(
        datasetPath,
        LONGMEMEVAL_PINS.datasetSha256,
        LONGMEMEVAL_PINS.datasetBytes
      )
    ).toString("utf8")
  );
  const { selection, sources, labels } = projectFrozenLongMemEvalCohort(
    manifest,
    corpus
  );
  for (const [index, item] of selection.items.entries()) {
    const source = parseLongMemEvalSource(
      JSON.parse(
        (
          await verifiedFile(
            childPath(directory, item.fixture.relativePath),
            item.fixture.sha256,
            item.fixture.bytes
          )
        ).toString("utf8")
      )
    );
    if (JSON.stringify(source) !== JSON.stringify(sources[index]))
      throw new Error("Source projection mismatch");
  }
  const frozenLabels = JSON.parse(
    (
      await verifiedFile(
        childPath(directory, selection.labels.relativePath),
        selection.labels.sha256,
        selection.labels.bytes
      )
    ).toString("utf8")
  ) as { rows: unknown };
  if (JSON.stringify(frozenLabels.rows) !== JSON.stringify(labels))
    throw new Error("Evaluator labels mismatch");
  return {
    sources,
    labels,
    pins: {
      revision: LONGMEMEVAL_PINS.revision,
      upstreamCommit: LONGMEMEVAL_PINS.upstreamCommit,
      datasetBytes: LONGMEMEVAL_PINS.datasetBytes,
      datasetSha256: LONGMEMEVAL_PINS.datasetSha256,
      cohortId: selection.cohortId,
      cohortSha256: manifestSha256,
      count: selection.count,
      selectionMethod: selection.selectionMethod
    }
  };
}

/** Offline evaluator-only loader. Uses the frozen selection verbatim; never ranks/reselects. */
export async function loadPinnedLongMemEvalPilot(
  directory: string,
  datasetPath: string
) {
  const freeze = z
    .object({ files: z.array(manifestFile) })
    .parse(
      JSON.parse(
        (
          await verifiedFile(
            resolve(directory, "pilot-source-freeze.json"),
            LONGMEMEVAL_PINS.freezeSha256
          )
        ).toString("utf8")
      )
    );
  const selection = z
    .object({
      datasetRevision: z.literal(LONGMEMEVAL_PINS.revision),
      datasetSha256: z.literal(LONGMEMEVAL_PINS.datasetSha256),
      items: z
        .array(
          z.object({
            itemId: z.string(),
            questionId: z.string(),
            fixture: manifestFile
          })
        )
        .length(8)
    })
    .parse(
      JSON.parse(
        (
          await verifiedFile(
            resolve(directory, "selection.evaluator-only.json"),
            LONGMEMEVAL_PINS.selectionSha256
          )
        ).toString("utf8")
      )
    );
  const corpus = z
    .array(rawSchema)
    .length(500)
    .parse(
      JSON.parse(
        (
          await verifiedFile(
            datasetPath,
            LONGMEMEVAL_PINS.datasetSha256,
            LONGMEMEVAL_PINS.datasetBytes
          )
        ).toString("utf8")
      )
    );
  const byId = new Map(corpus.map((row) => [row.question_id, row]));
  if (byId.size !== corpus.length)
    throw new Error("Duplicate LongMemEval question IDs");
  const sources: LongMemEvalSource[] = [];
  const labels: LongMemEvalLabels[] = [];
  for (const selected of selection.items) {
    const pin = freeze.files.find(
      (file) => file.relativePath === selected.fixture.relativePath
    );
    if (!pin || pin.sha256 !== selected.fixture.sha256)
      throw new Error("Fixture is not frozen");
    const source = parseLongMemEvalSource(
      JSON.parse(
        (
          await verifiedFile(
            childPath(directory, pin.relativePath),
            pin.sha256,
            pin.bytes
          )
        ).toString("utf8")
      )
    );
    const expected = separateLongMemEvalRow(
      byId.get(selected.questionId),
      selected.itemId
    );
    if (JSON.stringify(source) !== JSON.stringify(expected.source))
      throw new Error("Source projection mismatch");
    sources.push(source);
    labels.push(expected.labels);
  }
  const labelPin = freeze.files.find(
    (file) => file.relativePath === "evaluator-only/labels.json"
  );
  if (!labelPin) throw new Error("Missing evaluator label pin");
  const frozenLabels = JSON.parse(
    (
      await verifiedFile(
        childPath(directory, labelPin.relativePath),
        labelPin.sha256,
        labelPin.bytes
      )
    ).toString("utf8")
  ) as { rows: unknown };
  if (JSON.stringify(frozenLabels.rows) !== JSON.stringify(labels))
    throw new Error("Evaluator labels mismatch");
  return { sources, labels, pins: LONGMEMEVAL_PINS };
}

/* Prompt text adapted from LongMemEval, copyright (c) 2024 Di Wu, MIT:
 * https://github.com/xiaowu0162/LongMemEval/tree/9e0b455f4ef0e2ab8f2e582289761153549043fc
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
export const LONGMEMEVAL_READER_ADAPTATION =
  "longmemeval-original-order-nl-no-cot-no-truncation-v1";
export function buildLongMemEvalReaderPrompt(
  question: string,
  questionDate: string,
  history: string
) {
  return `I will give you several history chats between you and a user. Please answer the question based on the relevant chat history.\n\n\nHistory Chats:\n\n${history}\n\nCurrent Date: ${questionDate}\nQuestion: ${question}\nAnswer:`;
}
export function formatLongMemEvalHistory(source: LongMemEvalSource): string {
  return longMemEvalIngestionRecords(source)
    .map(
      (session, index) =>
        `\n### Session ${index + 1}:\nSession Date: ${session.dateLabel}\nSession Content:\n${session.turns.map((t) => `\n\n${t.role}: ${t.content.trim()}`).join("")}\n`
    )
    .join("");
}

const standardRubric =
  "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no.";
export function buildOfficialLongMemEvalJudgePrompt(
  task: LongMemEvalType,
  question: string,
  answer: string | number,
  response: string,
  abstention = false
): string {
  if (abstention)
    return `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: ${question}\n\nExplanation: ${answer}\n\nModel Response: ${response}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`;
  let rubric: string;
  let label = "Correct Answer";
  switch (task) {
    case "single-session-user":
    case "single-session-assistant":
    case "multi-session":
      rubric = `${standardRubric} `;
      break;
    case "temporal-reasoning":
      rubric = `${standardRubric} In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. `;
      break;
    case "knowledge-update":
      rubric =
        "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.";
      break;
    case "single-session-preference":
      rubric =
        "I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.";
      label = "Rubric";
      break;
    default:
      throw new Error("Unsupported LongMemEval question type");
  }
  return `${rubric}\n\nQuestion: ${question}\n\n${label}: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
}
/** Deliberately preserves upstream substring semantics, including "yesterday". */
export const parseOfficialLongMemEvalJudgment = (response: string): boolean =>
  response.trim().toLowerCase().includes("yes");
export const LONGMEMEVAL_LUNA_JUDGE_ADAPTATION = {
  id: "longmemeval-luna-subscription-rubric-parser-adaptation-v1",
  officialScore: false,
  rubricAndParser: "pinned-upstream-unchanged",
  officialParameters: { n: 1, temperature: 0, max_tokens: 10 },
  nativeParametersEnforceable: false,
  disclosure:
    "Luna native subscription judge, not the official GPT-4o judge. Native harness cannot force API temperature or token parameters."
} as const;

/** Upstream metric formulas over completed judgments, with explicit missingness. No score on missing cells. */
export function aggregateLongMemEvalJudgments(
  labels: readonly LongMemEvalLabels[],
  judgments: readonly { itemId: string; correct: boolean }[]
) {
  const expected = new Map(labels.map((label) => [label.itemId, label]));
  const seen = new Set<string>();
  const types = Object.fromEntries(
    longMemEvalTypes.map((type) => [type, [] as number[]])
  ) as Record<LongMemEvalType, number[]>;
  const abstention: number[] = [];
  for (const judgment of judgments) {
    const label = expected.get(judgment.itemId);
    if (!label || seen.has(judgment.itemId))
      throw new Error("Unknown or duplicate judgment item");
    seen.add(judgment.itemId);
    const value = judgment.correct ? 1 : 0;
    types[label.question_type].push(value);
    if (label.abstention) abstention.push(value);
  }
  const mean = (values: number[]) =>
    values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  const missingItemIds = labels
    .filter((label) => !seen.has(label.itemId))
    .map((label) => label.itemId);
  const byType = Object.fromEntries(
    longMemEvalTypes.map((type) => [
      type,
      { count: types[type].length, accuracy: mean(types[type]) }
    ])
  );
  return {
    officialScore: false,
    expected: labels.length,
    completed: judgments.length,
    missingItemIds,
    byType,
    overall: missingItemIds.length ? null : mean(Object.values(types).flat()),
    taskAveraged:
      missingItemIds.length || Object.values(types).some((v) => !v.length)
        ? null
        : mean(Object.values(types).map((v) => mean(v)!)),
    abstention: missingItemIds.length ? null : mean(abstention)
  };
}
