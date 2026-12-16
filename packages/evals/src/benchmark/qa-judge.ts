/** Default internal QA track; distinct from the upstream GPT-4o evaluator. */
export const defaultQaJudge = {
  model: "gpt-6-luna",
  reasoning: "high"
} as const;

export const qaJudgePolicy = (selected: {
  model: string;
  reasoning: string;
}) => ({
  version: "luna6-high-qa-v1",
  default: defaultQaJudge,
  selected,
  matchesDefault:
    selected.model === defaultQaJudge.model &&
    selected.reasoning === defaultQaJudge.reasoning,
  limitation:
    "Internal Luna judging is an adaptation, not the upstream GPT-4o reference judge. Explicit overrides create a different method."
});
