import { z } from "zod";

export interface AvailableSessionRetrieval {
  status: "available";
  rankedSessionIds: readonly string[];
  /** Full candidate count, never inferred from a top-N export. */
  candidateCount: number | null;
  truncation: { limit: number | null; truncated: boolean | null };
}
export type SessionRetrievalObservation =
  | AvailableSessionRetrieval
  | { status: "failed" | "unavailable"; reason: string };

export interface ExternalSessionRetrieval {
  questionId: string;
  observation: SessionRetrievalObservation;
}

const externalRow = z.object({
  question_id: z.string().min(1),
  retrieval_results: z
    .object({
      ranked_items: z.array(z.object({ corpus_id: z.string().min(1) }))
    })
    .optional()
});

/** Projection only: reported metrics, answers and gold never leave this parser.
 * Caller must separately record artifact hashes, dataset pins and provenance.
 * No implicit turn-to-session conversion is permitted.
 * Pinned upstream run_retrieval.py exports every rank; MemPalace exports the
 * first 50 only. Transformed/expanded corpus IDs still need caller validation
 * against the original session corpus before scoring.
 */
export function parseExternalRetrievalJsonl(
  text: string,
  options: { source: "upstream" | "mempalace"; granularity: "session" }
): ExternalSessionRetrieval[] {
  if (options.source !== "upstream" && options.source !== "mempalace")
    throw new Error("Unknown external retrieval source");
  if (options.granularity !== "session")
    throw new Error("External retrieval requires explicit session granularity");
  const seen = new Set<string>();
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      const row = externalRow.parse(JSON.parse(line));
      if (seen.has(row.question_id))
        throw new Error("Duplicate external retrieval question ID");
      seen.add(row.question_id);
      if (!row.retrieval_results)
        return {
          questionId: row.question_id,
          observation: {
            status: "unavailable" as const,
            reason: "Missing retrieval_results"
          }
        };
      const rankedSessionIds = row.retrieval_results.ranked_items.map(
        (item) => item.corpus_id
      );
      if (options.source === "mempalace" && rankedSessionIds.length > 50)
        throw new Error("Pinned MemPalace export contains at most 50 ranks");
      return {
        questionId: row.question_id,
        observation: {
          status: "available" as const,
          rankedSessionIds,
          candidateCount:
            options.source === "upstream" ? rankedSessionIds.length : null,
          truncation:
            options.source === "upstream"
              ? { limit: null, truncated: false }
              : {
                  limit: 50,
                  truncated: rankedSessionIds.length < 50 ? false : null
                }
        }
      };
    });
}

export interface SessionRetrievalMetrics {
  k: number;
  recallAny: number;
  recallAll: number;
  ndcgAny: number;
}
export type LongMemEvalRetrievalScore = { questionId: string } & (
  | { status: "scored"; metrics: SessionRetrievalMetrics[] }
  | { status: "excluded"; reason: "abstention" }
  | { status: "failed" | "unavailable"; reason: string }
);

function cutoffs(ks: readonly number[]) {
  if (
    !ks.length ||
    ks.some((k) => !Number.isSafeInteger(k) || k < 1) ||
    new Set(ks).size !== ks.length
  )
    throw new Error("Retrieval cutoffs must be unique positive integers");
}

// LongMemEval revision 9e0b455f4ef0e2ab8f2e582289761153549043fc,
// src/retrieval/eval_utils.py: ranks one AND two have unit gain.
function dcg(relevances: readonly number[], k: number): number {
  return relevances
    .slice(0, k)
    .reduce(
      (sum, relevance, index) =>
        sum + relevance / (index === 0 ? 1 : Math.log2(index + 1)),
      0
    );
}

/** Parity with pinned evaluate_retrieval on valid session-level permutations.
 * Duplicate original IDs represent distinct corpus positions, not deduplicated
 * candidates. A ranking may consume each position at most once.
 */
export function scoreLongMemEvalRetrieval(
  input: {
    questionId: string;
    corpusSessionIds: readonly string[];
    requiredSessionIds: readonly string[];
    observation: SessionRetrievalObservation;
  },
  ks: readonly number[] = [5, 10]
): LongMemEvalRetrievalScore {
  cutoffs(ks);
  const { questionId, observation, corpusSessionIds, requiredSessionIds } =
    input;
  if (questionId.includes("_abs"))
    return { questionId, status: "excluded", reason: "abstention" };
  if (!requiredSessionIds.length)
    throw new Error("Answerable retrieval item requires evidence session IDs");
  const counts = new Map<string, number>();
  for (const id of corpusSessionIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  if (requiredSessionIds.some((id) => !counts.has(id)))
    throw new Error("Required evidence session ID is absent from corpus");
  if (observation.status !== "available") return { questionId, ...observation };
  const { rankedSessionIds, candidateCount, truncation } = observation;
  if (
    candidateCount !== null &&
    (!Number.isSafeInteger(candidateCount) ||
      candidateCount < rankedSessionIds.length ||
      candidateCount > corpusSessionIds.length)
  )
    throw new Error("Invalid full candidate count");
  if (
    truncation.limit !== null &&
    (!Number.isSafeInteger(truncation.limit) ||
      truncation.limit < 1 ||
      rankedSessionIds.length > truncation.limit)
  )
    throw new Error("Invalid ranking export limit");
  for (const id of rankedSessionIds) {
    const remaining = counts.get(id);
    if (remaining === undefined) throw new Error("Unknown ranked session ID");
    if (!remaining) throw new Error("Ranking repeats a corpus position");
    counts.set(id, remaining - 1);
  }
  if (
    truncation.limit !== null &&
    truncation.truncated !== false &&
    ks.some((k) => k > truncation.limit!)
  )
    return {
      questionId,
      status: "unavailable",
      reason: "Requested cutoff exceeds potentially truncated ranking export"
    };
  const relevant = new Set(requiredSessionIds);
  const relevance = rankedSessionIds.map((id) => Number(relevant.has(id)));
  const ideal = corpusSessionIds
    .map((id) => Number(relevant.has(id)))
    .sort((a, b) => b - a);
  return {
    questionId,
    status: "scored",
    metrics: ks.map((k) => {
      const recalled = new Set(rankedSessionIds.slice(0, k));
      return {
        k,
        recallAny: Number(requiredSessionIds.some((id) => recalled.has(id))),
        recallAll: Number(requiredSessionIds.every((id) => recalled.has(id))),
        ndcgAny: dcg(relevance, k) / dcg(ideal, k)
      };
    })
  };
}

/** Incomplete runs have no overall score; completed-only means remain labelled. */
export function aggregateLongMemEvalRetrieval(
  scores: readonly LongMemEvalRetrievalScore[],
  ks: readonly number[] = [5, 10]
) {
  cutoffs(ks);
  if (new Set(scores.map((score) => score.questionId)).size !== scores.length)
    throw new Error("Duplicate retrieval score question ID");
  const completed = scores.filter((score) => score.status === "scored");
  for (const score of completed)
    if (
      score.metrics.length !== ks.length ||
      ks.some(
        (k) => score.metrics.filter((metric) => metric.k === k).length !== 1
      )
    )
      throw new Error("Retrieval metric cutoffs do not match aggregation");
  const excluded = scores.filter((score) => score.status === "excluded").length;
  const incompleteQuestionIds = scores
    .filter(
      (score) => score.status === "failed" || score.status === "unavailable"
    )
    .map((score) => score.questionId);
  const completedOnly = completed.length
    ? ks.map((k) => {
        const rows = completed.map((score) =>
          score.metrics.find((m) => m.k === k)!
        );
        const mean = (key: "recallAny" | "recallAll" | "ndcgAny") =>
          rows.reduce((sum, row) => sum + row[key], 0) / rows.length;
        return {
          k,
          recallAny: mean("recallAny"),
          recallAll: mean("recallAll"),
          ndcgAny: mean("ndcgAny")
        };
      })
    : null;
  return {
    expected: scores.length - excluded,
    completed: completed.length,
    excludedAbstentions: excluded,
    incompleteQuestionIds,
    completedOnly,
    overall: incompleteQuestionIds.length ? null : completedOnly
  };
}
