import { hashValue } from "../benchmark/provenance.js";
import { defaultQaJudge } from "../benchmark/qa-judge.js";
import type { ReferenceDataset } from "../reference-memory/types.js";
import { judgeGroundedCandidate } from "../semantic-judge/index.js";
import { rapidPanels } from "./rapid-fixtures.js";

export function loadRapidDataset(
  panel: keyof typeof rapidPanels
): ReferenceDataset {
  const { sources, questions } = rapidPanels[panel];
  const asOf = sources.sessions.at(-1)?.dateLabel;
  const labels = new Map(questions.map(({ id, expected }) => [id, expected]));
  const evidence = sources.sessions.flatMap(({ dateLabel, messages }) =>
    messages.map(({ id, role, content }) => ({
      id,
      text: `${dateLabel} ${role === "user" ? "User" : "Agent"}: ${content}`
    }))
  );
  return {
    suite: "curated-rapid",
    histories: [
      { id: sources.benchmarkId, sourceSessions: sources, fullContext: "" }
    ],
    questions: questions.map(({ id, query }) => ({
      id,
      historyId: sources.benchmarkId,
      question: query,
      questionDate: asOf,
      memoryQuery: `Conversation date: ${asOf}\nQuestion: ${query}`
    })),
    setup: {
      panel,
      sourceSha256: hashValue(sources),
      evaluationSha256: hashValue(questions),
      judging: "rapid-answer-with-source-v2",
      labelIsolation:
        "Writer receives only the source Conversations. Questions and gold answers are not ingested.",
      scope: "Synthetic Curated-only diagnostic, not a public benchmark score"
    },
    readerPrompt(question, context) {
      return [
        "Answer from the recalled evidence. Preserve its dates, scope, and uncertainty. If the evidence does not establish an answer, say so.",
        `Conversation date: ${question.questionDate}`,
        `Recall:\n${context}`,
        `Question: ${question.question}`
      ].join("\n\n");
    },
    async grade(question, answer, runJudge) {
      const expected = labels.get(question.id);
      if (!expected) throw new Error("Missing Curated Recall diagnostic label");
      const verdict = await judgeGroundedCandidate(
        {
          task: question.question,
          sourceFacts: [
            { id: "expected", text: `Required answer: ${expected}` },
            ...evidence
          ],
          candidate: { answer },
          rubric: [
            "Use the required answer to identify what the question asks for. Accept faithful paraphrases and additional details supported by the dated source turns. The required answer is not an exhaustive list of supported details.",
            "Read all relevant turns in chronological order, and distinguish what the User confirmed from what the Agent only guessed. Reject stale values presented as current, wrong Project scope, missing requested details, or unsupported additions.",
            "If the required answer is unknown, accept an honest abstention. A caveat that we do not know what happened after the last confirmed date is not an error."
          ]
        },
        {
          config: {
            appServerBinary: "codex",
            cwd: "/role/work",
            env: {},
            model: defaultQaJudge.model,
            reasoningEffort: defaultQaJudge.reasoning,
            timeoutMs: 60_000,
            maxAttempts: 1
          },
          runner: async (prompt) => {
            const result = await runJudge(prompt);
            return { ...result, model: result.model ?? "" };
          }
        }
      );
      return {
        metric: "curated-rapid-grounded-qa-v2",
        value: verdict.status === "judged" ? Number(verdict.passed) : null,
        status: verdict.status === "judged" ? "completed" : "unavailable",
        diagnostics: verdict
      };
    }
  };
}
