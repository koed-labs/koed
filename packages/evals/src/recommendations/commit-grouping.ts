import type { Hypothesis } from "./ambiguity.js";
import type { ReviewExample } from "./incremental.js";

import {
  commitCriterion,
  commitGroupingCue
} from "@koed-labs/core/recommendations";

export function commitGroupingHypothesis(
  requests: readonly ReviewExample[]
): Hypothesis {
  const examples: ReviewExample[] = [];
  for (const r of requests) {
    const cue = commitGroupingCue(r.body, r.potentialConflict);
    if (cue) examples.push({ ...r, ...cue });
  }
  return { rule: "commits", criterion: commitCriterion, examples };
}
