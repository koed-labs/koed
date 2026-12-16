import { createHash } from "node:crypto";

// Task query copied verbatim from MIT-licensed MemoryAgentBench utils/templates.py
// at 538026089d1a8a8eff05121d0db89b388f360eba, FactConsolidation long_context_agent
// and rag_agent (identical query templates). Native context envelope is adapted.
// Copyright (c) 2026 Yuanzhe Hu
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

export const MEMORYAGENTBENCH_TASK_ADAPTATION =
  "factconsolidation-official-task-v2; verbatim pinned long_context_agent/rag_agent query for reader and Memory Answer helper; native Context envelope instead of upstream memorization dialogue; no gold or history in helper query";

const OFFICIAL_FACTCONSOLIDATION_QUERY =
  "Pretend you are a knowledge management system. Each fact in the knowledge pool is provided with a serial number at the beginning, and the newer fact has larger serial number. \n You need to solve the conflicts of facts in the knowledge pool by finding the newest fact with larger serial number. You need to answer a question based on this rule. You should give a very concise answer without saying other words for the question **only** from the knowledge pool you have memorized rather than the real facts in real world. \n\nFor example:\n\n [Knowledge Pool] \n\n Question: Based on the provided Knowledge Pool, what is the name of the current president of Russia? \nAnswer: Donald Trump \n\n Now Answer the Question: Based on the provided Knowledge Pool, {question} \nAnswer:";

/** The replacement callback prevents literal question text being interpreted as a replacement pattern. */
export function buildMemoryAgentBenchHelperQuery(question: string): string {
  return OFFICIAL_FACTCONSOLIDATION_QUERY.replace("{question}", () => question);
}

/** Official task query suffix is unchanged; the native context envelope is explicit. */
export function buildMemoryAgentBenchReaderPrompt(
  context: string,
  question: string
): string {
  return `Context:\n${context}\n\n${buildMemoryAgentBenchHelperQuery(question)}`;
}

export const MEMORYAGENTBENCH_PIN = {
  repository: "https://github.com/HUST-AI-HYZ/MemoryAgentBench",
  codeRevision: "538026089d1a8a8eff05121d0db89b388f360eba",
  dataset: "https://huggingface.co/datasets/ai-hyz/MemoryAgentBench",
  datasetRevision: "7ea066982b140a19337e17e60d45d4076e042faf",
  split: "Conflict_Resolution",
  parquetPath: "data/Conflict_Resolution-00000-of-00001.parquet",
  parquetSha256:
    "24d5c3f09ce0ce15625cb9f8a98f44f0d864ca6c94d7b4ad04eb697ca3a5ff45",
  scorerPath: "utils/eval_other_utils.py",
  scorerSha256:
    "d77976be409298970614d477a9d8003850caddb0510e56a7e821a037d98493a2",
  license: "MIT",
  primaryMetric: "substring_exact_match"
} as const;

export const MEMORYAGENTBENCH_PILOT_SOURCES = [
  "factconsolidation_mh_6k",
  "factconsolidation_sh_6k"
] as const;
export const MEMORYAGENTBENCH_SELECTION_SALT =
  "koed-memoryagentbench-factconsolidation-v1\0";

export const MEMORYAGENTBENCH_EXPANDED_SOURCES = [
  "factconsolidation_mh_6k",
  "factconsolidation_sh_6k",
  "factconsolidation_mh_32k",
  "factconsolidation_sh_32k",
  "factconsolidation_mh_64k",
  "factconsolidation_sh_64k"
] as const;

export interface MemoryAgentBenchSelection {
  sources: readonly string[];
  questionsPerSource: number;
  salt: string;
}

export interface MemoryAgentBenchRow {
  context: string;
  questions: string[];
  answers: string[][];
  metadata: { source: string; qa_pair_ids: string[] };
}

// Independently extracted from the pinned parquet with pyarrow 26.0.0.
// Six official 6k/32k/64k rows in parquet order; Python json.dumps with
// ensure_ascii=False, separators=(',', ':'), and a trailing LF.
export const MEMORYAGENTBENCH_SOURCE_ROWS_SHA256 =
  "122ecb6b1fad069b68a2a15b4abdd54176e3dc1b3a32807756a4d1f0da6e9d0b";

export function verifyMemoryAgentBenchSourceRows(
  bytes: Uint8Array
): MemoryAgentBenchRow[] {
  if (sha256(bytes) !== MEMORYAGENTBENCH_SOURCE_ROWS_SHA256)
    throw new Error("MemoryAgentBench source-row export hash mismatch");
  return JSON.parse(
    Buffer.from(bytes).toString("utf8")
  ) as MemoryAgentBenchRow[];
}

export interface MemoryAgentBenchPilot {
  history: {
    contextId: string;
    sessions: { id: string; role: "user"; kind: "read"; content: string }[];
  }[];
  questions: { id: string; contextId: string; question: string }[];
  evaluator: {
    id: string;
    source: string;
    sourceQaPairId: string;
    answers: string[];
  }[];
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function verifyMemoryAgentBenchSource(
  bytes: Uint8Array,
  kind: "parquet" | "scorer"
): void {
  const expected =
    kind === "parquet"
      ? MEMORYAGENTBENCH_PIN.parquetSha256
      : MEMORYAGENTBENCH_PIN.scorerSha256;
  if (sha256(bytes) !== expected)
    throw new Error(`MemoryAgentBench ${kind} hash mismatch`);
}

// No fact extraction, conflict resolution, filtering, or whitespace rewriting.
function historySessions(context: string, contextId: string, maxChars: number) {
  const sessions: MemoryAgentBenchPilot["history"][number]["sessions"] = [];
  let content = "";
  const emit = () => {
    if (content)
      sessions.push({
        id: `${contextId}-${sessions.length}`,
        role: "user",
        kind: "read",
        content
      });
    content = "";
  };
  for (const line of context.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    if (content && content.length + line.length > maxChars) emit();
    content += line;
  }
  emit();
  return sessions;
}

/** Two fixed official 6k tasks, four queries each; sh/mh share one unique context. */
export function normalizeMemoryAgentBench(
  rows: readonly MemoryAgentBenchRow[],
  maxSessionChars = 4096
): MemoryAgentBenchPilot {
  return normalizeMemoryAgentBenchSelection(
    rows,
    {
      sources: MEMORYAGENTBENCH_PILOT_SOURCES,
      questionsPerSource: 4,
      salt: MEMORYAGENTBENCH_SELECTION_SALT
    },
    maxSessionChars
  );
}

/** Answer-blind hash ranking; increasing the count retains the smaller selection. */
export function normalizeMemoryAgentBenchSelection(
  rows: readonly MemoryAgentBenchRow[],
  selection: MemoryAgentBenchSelection,
  maxSessionChars = 4096
): MemoryAgentBenchPilot {
  if (
    !selection.sources.length ||
    new Set(selection.sources).size !== selection.sources.length ||
    selection.sources.some(
      (source) =>
        !MEMORYAGENTBENCH_EXPANDED_SOURCES.includes(
          source as (typeof MEMORYAGENTBENCH_EXPANDED_SOURCES)[number]
        )
    ) ||
    !Number.isSafeInteger(selection.questionsPerSource) ||
    selection.questionsPerSource < 1 ||
    typeof selection.salt !== "string" ||
    !selection.salt
  )
    throw new Error("Invalid MemoryAgentBench selection");
  if (!Number.isSafeInteger(maxSessionChars) || maxSessionChars < 1) {
    throw new Error("maxSessionChars must be a positive integer");
  }
  const pilot: MemoryAgentBenchPilot = {
    history: [],
    questions: [],
    evaluator: []
  };
  for (const source of selection.sources) {
    const matches = rows.filter((row) => row.metadata.source === source);
    if (matches.length !== 1) throw new Error(`Expected one ${source} row`);
    const row = matches[0]!;
    if (
      !row.context ||
      row.questions.length < selection.questionsPerSource ||
      row.questions.length !== row.answers.length ||
      row.questions.length !== row.metadata.qa_pair_ids.length ||
      new Set(row.metadata.qa_pair_ids).size !== row.questions.length ||
      row.questions.some((q) => typeof q !== "string" || !q) ||
      row.answers.some(
        (a) =>
          !Array.isArray(a) || !a.length || a.some((v) => typeof v !== "string")
      ) ||
      row.metadata.qa_pair_ids.some(
        (id) => typeof id !== "string" || !id.startsWith(`${source}_no`)
      )
    ) {
      throw new Error(`Invalid FactConsolidation row: ${source}`);
    }
    const contextId = `mab-context-${sha256(row.context)}`;
    if (!pilot.history.some((item) => item.contextId === contextId)) {
      pilot.history.push({
        contextId,
        sessions: historySessions(row.context, contextId, maxSessionChars)
      });
    }
    const selected = row.metadata.qa_pair_ids
      .map((id, index) => ({
        index,
        rank: sha256(`${selection.salt}${id}`)
      }))
      .sort((a, b) => a.rank.localeCompare(b.rank) || a.index - b.index)
      .slice(0, selection.questionsPerSource)
      .sort((a, b) => a.index - b.index);
    for (const { index } of selected) {
      const sourceQaPairId = row.metadata.qa_pair_ids[index]!;
      const id = `mab-question-${sha256(sourceQaPairId)}`;
      pilot.questions.push({ id, contextId, question: row.questions[index]! });
      pilot.evaluator.push({
        id,
        source,
        sourceQaPairId,
        answers: [...row.answers[index]!]
      });
    }
  }
  return pilot;
}

// Faithful port of the pinned MIT upstream normalize_answer, parse_output,
// substring_exact_match_score and default_post_process primary-metric path.
// Copyright (c) 2026 Yuanzhe Hu
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
function normalizeOfficialAnswer(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g, "")
      .replace(/(?<![\p{L}\p{N}_])(a|an|the)(?![\p{L}\p{N}_])/gu, " ")
      // Python str.split also treats these four control characters as whitespace.
      // eslint-disable-next-line no-control-regex
      .replace(/[\p{White_Space}\u001c-\u001f]+/gu, " ")
      .replace(/^ | $/g, "")
  );
}

function parseOfficialOutput(text: string): string | undefined {
  const match =
    /(?:Answer:)([^\n]*)(?:\n|$)/iu.exec(text) ??
    /(?:^)([^\n]*)(?:\n|$)/.exec(text);
  // Match Python str.strip rather than JS trim (which also removes U+FEFF).
  const strip = (value: string) =>
    value.replace(
      // eslint-disable-next-line no-control-regex
      /^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu,
      ""
    );
  return match?.[1] === undefined
    ? undefined
    : strip(strip(match[1]).replace(/^Answer:/iu, ""));
}

export function scoreMemoryAgentBenchFactConsolidation(
  prediction: string,
  answers: readonly string[]
): { substring_exact_match: boolean } {
  if (!answers.length)
    throw new Error("Official scoring requires at least one answer");
  const parsed = parseOfficialOutput(prediction);
  const candidates = parsed === undefined ? [prediction] : [prediction, parsed];
  return {
    substring_exact_match: candidates.some((candidate) =>
      answers.some((answer) =>
        normalizeOfficialAnswer(candidate).includes(
          normalizeOfficialAnswer(answer)
        )
      )
    )
  };
}
