// Offline accounting. Count each submitted attempt, including diagnostics
// and rejected answers. A missing receipt is not evidence of zero usage.
export interface ReviewAttempt {
  purpose: "review" | "diagnostic";
  promptTokens: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  } | null;
}

function count(n: number) {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new Error("Invalid review token count");
  return n;
}

// Compare receipts from the same model, client configuration and local
// tokenizer. A difference includes tokenization error and protocol input.
// It is an observation, never a safe upper bound for automatic dispatch.
export function reviewUsage(attempts: readonly ReviewAttempt[]) {
  const totals = {
    review: { calls: 0, measuredTokens: 0, unknown: 0 },
    diagnostic: { calls: 0, measuredTokens: 0, unknown: 0 }
  };
  let min = Infinity;
  let max = -Infinity;
  for (const { purpose, promptTokens, usage } of attempts) {
    count(promptTokens);
    const bucket = totals[purpose];
    bucket.calls++;
    if (!usage) {
      bucket.unknown++;
      continue;
    }
    const { inputTokens, outputTokens, totalTokens } = usage;
    if (
      count(inputTokens) + count(outputTokens) !== count(totalTokens) ||
      inputTokens === 0
    )
      throw new Error("Inconsistent review receipt");
    bucket.measuredTokens = count(bucket.measuredTokens + totalTokens);
    const difference = inputTokens - promptTokens;
    min = Math.min(min, difference);
    max = Math.max(max, difference);
  }
  const { review, diagnostic } = totals;
  return {
    ...totals,
    totalTokens:
      review.unknown || diagnostic.unknown
        ? null
        : count(review.measuredTokens + diagnostic.measuredTokens),
    inputDifference: Number.isFinite(min) ? { min, max } : null
  };
}
