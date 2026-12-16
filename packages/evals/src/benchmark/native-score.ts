import { z } from "zod";

export interface NativeScore {
  metric: string | null;
  score: number | null;
  kind: "beam-ordering" | "beam-rubric" | "reference" | "unknown";
  diagnostics: {
    llm_judge_score?: number | null;
    event_ordering_final_score?: number | null;
  };
}

const metric = z
  .string()
  .refine((value) => value.trim().length > 0, "Metric must be nonempty")
  .nullish();
const finiteScore = z.number().finite().nullish();
const unitScore = z.number().finite().min(0).max(1).nullish();
const beamRow = z.object({
  score: z
    .object({
      metric,
      score: finiteScore,
      llm_judge_score: unitScore,
      eventOrdering: z.object({ final_score: unitScore }).nullish()
    })
    .nullish()
});
const referenceRow = z.object({
  grade: z.object({ metric, value: finiteScore }).nullish()
});

/**
 * Read saved native values only; diagnostics never substitute for a primary score.
 * Callers must gate completed outcomes by row status before aggregating quality.
 */
export function readNativeScore(suite: string, row: unknown): NativeScore {
  if (suite === "beam") {
    const saved = beamRow.parse(row).score;
    const name = saved?.metric ?? null;
    const value = saved?.score ?? null;
    const kind =
      name === "tau_norm"
        ? "beam-ordering"
        : name === "llm_judge_score"
          ? "beam-rubric"
          : "unknown";
    if (kind !== "unknown") unitScore.parse(value);
    const diagnostics: NativeScore["diagnostics"] = {};
    if (saved?.llm_judge_score !== undefined)
      diagnostics.llm_judge_score = saved.llm_judge_score;
    if (saved?.eventOrdering?.final_score !== undefined)
      diagnostics.event_ordering_final_score = saved.eventOrdering.final_score;
    return { metric: name, score: value, kind, diagnostics };
  }
  if (suite === "longmemeval" || suite === "memoryagentbench") {
    const grade = referenceRow.parse(row).grade;
    const name = grade?.metric ?? null;
    const value = grade?.value ?? null;
    if (
      name === "longmemeval-upstream-rubric-luna-adaptation" ||
      name === "substring_exact_match"
    )
      unitScore.parse(value);
    return {
      metric: name,
      score: value,
      kind: name === null ? "unknown" : "reference",
      diagnostics: {}
    };
  }
  throw new Error(`Unsupported native-score suite: ${suite}`);
}
