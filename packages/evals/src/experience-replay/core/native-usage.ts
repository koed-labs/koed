import { createHash } from "node:crypto";
import { z } from "zod";

const count = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER)
  .nullable();
const request = z
  .object({
    model: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9/._-]{0,199}$/)
      .nullable(),
    prompt_tokens: count,
    input_tokens: count,
    cache_read_input_tokens: count,
    cache_write_input_tokens: count,
    cache_write_5m_input_tokens: count,
    cache_write_1h_input_tokens: count,
    output_tokens: count,
    reasoning_output_tokens: count,
    observed_at: z.iso.datetime().nullable().optional()
  })
  .strict();
export const nativeUsageSchema = z
  .object({
    schema_version: z.literal("koed-native-usage-v1"),
    provider: z.enum(["openai", "anthropic"]),
    phase: z.enum(["source", "evaluation"]),
    role: z.enum(["coding-agent", "memory-answer-helper"]),
    scope: z.enum(["frozen-atif-step-metrics", "local-runtime-request-ledger"]),
    requests: z.array(request).max(100000),
    reported_cost_estimate_usd: z.number().finite().nonnegative().nullable()
  })
  .strict();
export type NativeUsage = z.infer<typeof nativeUsageSchema>;
export const parseNativeUsage = (value: unknown): NativeUsage =>
  nativeUsageSchema.parse(value);

// Official standard/global text-token rates retrieved 2026-10-20. Exact IDs only.
export const NATIVE_RATE_CARD = {
  version: "official-standard-global-text-2026-10-20-v1",
  retrievedAt: "2026-10-20",
  currency: "USD",
  basis: "API-equivalent estimate, not subscription or provider billing",
  models: {
    "gpt-6-luna": {
      provider: "openai",
      source: "https://developers.openai.com/api/docs/models/gpt-6-luna",
      threshold: 272000,
      input: 0.1,
      read: 0.01,
      write: 0.125,
      output: 0.5,
      longInputMultiplier: 2,
      longOutputMultiplier: 1.5
    },
    "claude-haiku-5-5": {
      provider: "anthropic",
      source: "https://platform.claude.com/docs/en/models/haiku-5-5/overview",
      threshold: 100000,
      input: 0.1,
      read: 0.01,
      write5m: 0.125,
      write1h: 0.2,
      output: 0.5,
      longInputMultiplier: 5,
      longOutputMultiplier: 5
    }
  }
} as const;
Object.values(NATIVE_RATE_CARD.models).forEach(Object.freeze);
Object.freeze(NATIVE_RATE_CARD.models);
Object.freeze(NATIVE_RATE_CARD);
export const NATIVE_RATE_CARD_SHA256 = `sha256:${createHash("sha256").update(JSON.stringify(NATIVE_RATE_CARD)).digest("hex")}`;
export type NativePricingReason =
  | "missing-request-usage"
  | "unknown-model"
  | "missing-token-category"
  | "inconsistent-token-categories"
  | "missing-cache-write-ttl";

export function priceNativeUsage(value: NativeUsage) {
  const usage = parseNativeUsage(value);
  let total = 0;
  let reason: NativePricingReason | null = null;
  for (const item of usage.requests) {
    const model = item.model;
    const rate =
      model === "gpt-6-luna" || model === "claude-haiku-5-5"
        ? NATIVE_RATE_CARD.models[model]
        : null;
    if (!rate || rate.provider !== usage.provider) {
      reason = "unknown-model";
      break;
    }
    const {
      prompt_tokens: prompt,
      input_tokens: input,
      cache_read_input_tokens: read,
      cache_write_input_tokens: write,
      output_tokens: output
    } = item;
    if ([prompt, input, read, write, output].some((v) => v === null)) {
      reason = "missing-token-category";
      break;
    }
    if (prompt !== input! + read! + write!) {
      reason = "inconsistent-token-categories";
      break;
    }
    const inputMultiplier =
      prompt! > rate.threshold ? rate.longInputMultiplier : 1;
    const outputMultiplier =
      prompt! > rate.threshold ? rate.longOutputMultiplier : 1;
    let writes: number;
    if (rate.provider === "anthropic") {
      const five = item.cache_write_5m_input_tokens,
        hour = item.cache_write_1h_input_tokens;
      if (
        write === 0 &&
        ((five !== null && five !== 0) || (hour !== null && hour !== 0))
      ) {
        reason = "inconsistent-token-categories";
        break;
      }
      if (write === 0) writes = 0;
      else if (five === null || hour === null) {
        reason = "missing-cache-write-ttl";
        break;
      } else if (five + hour !== write) {
        reason = "inconsistent-token-categories";
        break;
      } else writes = five * rate.write5m + hour * rate.write1h;
    } else writes = write! * rate.write;
    total +=
      ((input! * rate.input + read! * rate.read + writes) * inputMultiplier +
        output! * rate.output * outputMultiplier) /
      1_000_000;
  }
  if (!usage.requests.length) reason = "missing-request-usage";
  return {
    apiEquivalentUsd: reason ? null : total,
    unavailableReason: reason,
    rateCardSha256: NATIVE_RATE_CARD_SHA256,
    rateCardVersion: NATIVE_RATE_CARD.version,
    providerBilledUsd: null,
    subscriptionUsd: null,
    reportedCostEstimateUsd: usage.reported_cost_estimate_usd
  };
}

export function nativeUsageTotals(value: NativeUsage) {
  const usage = parseNativeUsage(value);
  const sum = (
    key: keyof Omit<NativeUsage["requests"][number], "model" | "observed_at">
  ) =>
    !usage.requests.length || usage.requests.some((item) => item[key] === null)
      ? null
      : (() => {
          const total = usage.requests.reduce((n, item) => n + item[key]!, 0);
          return Number.isSafeInteger(total) ? total : null;
        })();
  const prompt = sum("prompt_tokens"),
    read = sum("cache_read_input_tokens");
  return {
    promptInput: prompt,
    cacheReadFractionOfPrompt:
      prompt !== null && prompt > 0 && read !== null && read <= prompt
        ? read / prompt
        : null,
    uncachedInput: sum("input_tokens"),
    cachedInput: sum("cache_read_input_tokens"),
    cacheWriteInput: sum("cache_write_input_tokens"),
    cacheWrite5mInput: sum("cache_write_5m_input_tokens"),
    cacheWrite1hInput: sum("cache_write_1h_input_tokens"),
    output: sum("output_tokens"),
    reasoning: sum("reasoning_output_tokens")
  };
}

export function summarizeNativeUsageCosts(
  attempts: readonly { codingUsage?: NativeUsage; passed?: boolean | null }[]
) {
  const priced = attempts.map((attempt) =>
    attempt.codingUsage ? priceNativeUsage(attempt.codingUsage) : null
  );
  const complete =
    attempts.length > 0 &&
    priced.every(
      (value) =>
        value?.apiEquivalentUsd !== null &&
        value?.apiEquivalentUsd !== undefined
    );
  const observedTotal = priced.reduce(
    (total, value) => total + (value?.apiEquivalentUsd ?? 0),
    0
  );
  const successes = attempts.filter(
    (attempt) => attempt.passed === true
  ).length;
  return {
    scope:
      "coding-agent-only; helper/preparation/judge roles remain separate" as const,
    attempts: attempts.length,
    usageAvailable: attempts.filter(
      (attempt) => attempt.codingUsage !== undefined
    ).length,
    pricedAttempts: priced.filter(
      (value) =>
        value?.apiEquivalentUsd !== null &&
        value?.apiEquivalentUsd !== undefined
    ).length,
    complete,
    apiEquivalentUsd: complete ? observedTotal : null,
    observedPricedSubtotalUsd: observedTotal,
    successes,
    apiEquivalentUsdPerSuccess:
      complete && successes > 0 ? observedTotal / successes : null,
    rateCardSha256: NATIVE_RATE_CARD_SHA256,
    rateCardVersion: NATIVE_RATE_CARD.version,
    actualSubscriptionBillingKnown: false
  };
}
