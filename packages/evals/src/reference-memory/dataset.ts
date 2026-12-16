import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  buildLongMemEvalReaderPrompt,
  buildOfficialLongMemEvalJudgePrompt,
  formatLongMemEvalHistory,
  loadPinnedLongMemEvalPilot,
  loadFrozenLongMemEvalCohort,
  longMemEvalIngestionRecords,
  LONGMEMEVAL_LUNA_JUDGE_ADAPTATION,
  LONGMEMEVAL_READER_ADAPTATION,
  parseOfficialLongMemEvalJudgment
} from "./longmemeval.js";
import {
  MEMORYAGENTBENCH_PIN,
  MEMORYAGENTBENCH_TASK_ADAPTATION,
  buildMemoryAgentBenchHelperQuery,
  buildMemoryAgentBenchReaderPrompt,
  normalizeMemoryAgentBenchSelection,
  scoreMemoryAgentBenchFactConsolidation,
  verifyMemoryAgentBenchSource,
  verifyMemoryAgentBenchSourceRows
} from "./memoryagentbench.js";
import type { ReferenceDataset, ReferenceSuite } from "./types.js";

const hash = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const role = (value: string): "user" | "assistant" => {
  if (value !== "user" && value !== "assistant")
    throw new Error("Unsupported reference source role");
  return value;
};

export async function loadReferenceDataset(
  suite: ReferenceSuite,
  directory: string,
  options: { cohortManifestSha256?: string } = {}
): Promise<ReferenceDataset> {
  if (suite === "longmemeval") {
    const datasetFile = path.join(
      directory,
      "dataset/longmemeval_s_cleaned.json"
    );
    const loaded = options.cohortManifestSha256
      ? await loadFrozenLongMemEvalCohort(
          directory,
          datasetFile,
          options.cohortManifestSha256
        )
      : await loadPinnedLongMemEvalPilot(directory, datasetFile);
    const labels = new Map(loaded.labels.map((label) => [label.itemId, label]));
    return {
      suite,
      histories: loaded.sources.map((source) => ({
        id: source.item_id,
        fullContext: formatLongMemEvalHistory(source),
        sourceSessions: {
          benchmarkId: suite,
          transformation:
            "longmemeval-ordered-sessions-verbatim-date-labels-v1",
          sessions: longMemEvalIngestionRecords(source).map((session) => ({
            id: session.originalSessionId,
            dateLabel: session.dateLabel,
            messages: session.turns.map((turn) => ({
              id: turn.id,
              role: role(turn.role),
              content: turn.content
            }))
          }))
        }
      })),
      questions: loaded.sources.map((source) => ({
        id: source.item_id,
        historyId: source.item_id,
        question: source.question,
        questionDate: source.question_date,
        memoryQuery: `Current Date: ${source.question_date}\nQuestion: ${source.question}`
      })),
      setup: {
        pins: loaded.pins,
        histories: loaded.sources.length,
        questions: loaded.sources.length,
        reader: LONGMEMEVAL_READER_ADAPTATION,
        judge: LONGMEMEVAL_LUNA_JUDGE_ADAPTATION,
        sourceTransformation:
          "Original session/turn order and complete contents; duplicate source IDs disambiguated by position; dates retained verbatim without timezone inference. Koed capture timestamps are explicitly synthetic.",
        temporalLimitation:
          "Published histories include non-monotonic dates and sessions dated after questions. No filtering, reordering, truncation or answer-based reselection.",
        labelIsolation:
          "Only historical sessions enter Memory. Gold answers, evidence locations, categories and abstention-revealing IDs remain evaluator-only."
      },
      readerPrompt: (question, context) =>
        buildLongMemEvalReaderPrompt(
          question.question,
          question.questionDate ?? "",
          context
        ),
      async grade(question, answer, judge) {
        const label = labels.get(question.id);
        if (!label) throw new Error("Missing LongMemEval evaluator label");
        const result = await judge(
          buildOfficialLongMemEvalJudgePrompt(
            label.question_type,
            question.question,
            label.answer,
            answer,
            label.abstention
          )
        );
        return {
          metric: "longmemeval-upstream-rubric-luna-adaptation",
          value: Number(parseOfficialLongMemEvalJudgment(result.text)),
          status: "completed",
          diagnostics: {
            category: label.question_type,
            abstention: label.abstention,
            response: result.text,
            tokenUsage: result.tokenUsage
          }
        };
      }
    };
  }
  if (suite !== "memoryagentbench")
    throw new Error("Unsupported reference benchmark");
  const manifestBytes = await readFile(path.join(directory, "manifest.json"));
  if (
    options.cohortManifestSha256 !== undefined &&
    hash(manifestBytes) !== options.cohortManifestSha256
  )
    throw new Error("MemoryAgentBench cohort manifest hash mismatch");
  const manifest = z
    .object({
      pins: z.record(z.string(), z.unknown()),
      hashes: z.object({
        history: z.string(),
        questions: z.string(),
        evaluator: z.string()
      }),
      adaptation: z.string(),
      selection: z
        .object({
          sources: z.array(z.string()).min(1),
          questionsPerSource: z.number().int().positive(),
          salt: z.string().min(1)
        })
        .strict()
        .optional()
    })
    .parse(JSON.parse(manifestBytes.toString("utf8")));
  if (manifest.selection && !options.cohortManifestSha256)
    throw new Error(
      "Expanded MemoryAgentBench selection requires a frozen manifest hash"
    );
  for (const [key, value] of Object.entries(MEMORYAGENTBENCH_PIN))
    if (manifest.pins[key] !== value)
      throw new Error("MemoryAgentBench source pin mismatch");
  verifyMemoryAgentBenchSource(
    await readFile(path.join(directory, "Conflict_Resolution.parquet")),
    "parquet"
  );
  verifyMemoryAgentBenchSource(
    await readFile(path.join(directory, "eval_other_utils.py")),
    "scorer"
  );
  const verified = async (name: "history" | "questions" | "evaluator") => {
    const bytes = await readFile(path.join(directory, `${name}.json`));
    if (hash(bytes) !== manifest.hashes[name])
      throw new Error("MemoryAgentBench prepared fixture changed");
    return JSON.parse(bytes.toString("utf8")) as unknown;
  };
  const histories = z
    .array(
      z
        .object({
          contextId: z.string(),
          sessions: z
            .array(
              z
                .object({
                  id: z.string(),
                  role: z.literal("user"),
                  kind: z.literal("read"),
                  content: z.string()
                })
                .strict()
            )
            .min(1)
        })
        .strict()
    )
    .min(1)
    .parse(await verified("history"));
  const questions = z
    .array(
      z
        .object({ id: z.string(), contextId: z.string(), question: z.string() })
        .strict()
    )
    .min(1)
    .parse(await verified("questions"));
  const evaluator = z
    .array(
      z
        .object({
          id: z.string(),
          source: z.string(),
          sourceQaPairId: z.string(),
          answers: z.array(z.string()).min(1)
        })
        .strict()
    )
    .min(1)
    .parse(await verified("evaluator"));
  if (manifest.selection) {
    const sourceRows = verifyMemoryAgentBenchSourceRows(
      await readFile(path.join(directory, "source-rows.json"))
    );
    const expected = normalizeMemoryAgentBenchSelection(
      sourceRows,
      manifest.selection
    );
    if (
      !isDeepStrictEqual(histories, expected.history) ||
      !isDeepStrictEqual(questions, expected.questions) ||
      !isDeepStrictEqual(evaluator, expected.evaluator)
    )
      throw new Error(
        "MemoryAgentBench prepared selection differs from pinned source rows"
      );
  } else if (
    histories.length !== 1 ||
    questions.length !== 8 ||
    evaluator.length !== 8
  ) {
    throw new Error(
      "MemoryAgentBench legacy pilot requires one history and eight questions"
    );
  }
  const labels = new Map(evaluator.map((label) => [label.id, label]));
  if (
    labels.size !== questions.length ||
    new Set(questions.map((item) => item.id)).size !== questions.length ||
    questions.some(
      (item) =>
        !labels.has(item.id) ||
        !histories.some((history) => history.contextId === item.contextId)
    )
  )
    throw new Error("MemoryAgentBench pilot identity mismatch");
  for (const history of histories)
    if (
      history.contextId !==
      `mab-context-${hash(history.sessions.map((session) => session.content).join(""))}`
    )
      throw new Error(
        "MemoryAgentBench source context changed during chunking"
      );
  return {
    suite,
    histories: histories.map((history) => ({
      id: history.contextId,
      fullContext: history.sessions.map((session) => session.content).join(""),
      sourceSessions: {
        benchmarkId: suite,
        transformation: "memoryagentbench-verbatim-line-chunks-4096-chars-v1",
        sessions: history.sessions.map((session) => ({
          id: session.id,
          messages: [
            { id: session.id, role: session.role, content: session.content }
          ]
        }))
      }
    })),
    questions: questions.map((question) => ({
      id: question.id,
      historyId: question.contextId,
      question: question.question,
      memoryQuery: buildMemoryAgentBenchHelperQuery(question.question)
    })),
    setup: {
      pins: MEMORYAGENTBENCH_PIN,
      preparedHashes: manifest.hashes,
      ...(manifest.selection
        ? {
            selection: manifest.selection,
            cohortManifestSha256: hash(manifestBytes)
          }
        : {}),
      histories: histories.length,
      questions: questions.length,
      adaptation: `${MEMORYAGENTBENCH_TASK_ADAPTATION}; source import: ${manifest.adaptation}`,
      reader: MEMORYAGENTBENCH_TASK_ADAPTATION,
      independence: manifest.selection
        ? `${manifest.selection.sources.length} official task rows share ${histories.length} unique contexts; ${questions.length} questions are not independent histories.`
        : "Two official 6k task rows share one context; eight selected questions are not eight independent histories.",
      primaryMetric: MEMORYAGENTBENCH_PIN.primaryMetric,
      labelIsolation:
        "Only source context chunks enter Memory; queries and expected answers remain separate."
    },
    readerPrompt: (question, context) =>
      buildMemoryAgentBenchReaderPrompt(context, question.question),
    grade(question, answer) {
      const label = labels.get(question.id);
      if (!label) throw new Error("Missing MemoryAgentBench evaluator label");
      const score = scoreMemoryAgentBenchFactConsolidation(
        answer,
        label.answers
      );
      return Promise.resolve({
        metric: "substring_exact_match",
        value: Number(score.substring_exact_match),
        status: "completed",
        diagnostics: { source: label.source }
      });
    }
  };
}
