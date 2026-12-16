import { z } from "zod";
import {
  nativeUsageSchema,
  nativeUsageTotals,
  priceNativeUsage
} from "./native-usage.js";

const attemptSchema = z
  .object({
    status: z.enum(["succeeded", "failed", "unknown"]),
    callOrdinal: z.number().int().positive().optional(),
    attemptIndex: z.number().int().positive().nullable(),
    durationMs: z.number().finite().nonnegative().nullable(),
    complete: z.boolean(),
    usage: nativeUsageSchema.nullable()
  })
  .strict();
export const helperUsageSchema = z
  .object({
    schemaVersion: z.literal("koed-memory-answer-helper-ledger-v1"),
    expectedCalls: z.number().int().nonnegative(),
    observedCalls: z.number().int().nonnegative(),
    attempts: z.array(attemptSchema).max(10000)
  })
  .strict();
export type HelperUsage = z.infer<typeof helperUsageSchema>;
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Project only whitelisted numeric usage from an already authorized question. */
export function projectHelperExecutions(
  value: unknown
): HelperUsage["attempts"] | null {
  if (!Array.isArray(value) || value.length > 10000) return null;
  return value.map((value) => {
    const execution = record(value);
    const ledger = record(execution.nativeUsage);
    const candidate = nativeUsageSchema.safeParse({
      schema_version: "koed-native-usage-v1",
      provider: ledger.provider,
      phase: "evaluation",
      role: "memory-answer-helper",
      scope: "local-runtime-request-ledger",
      requests: ledger.requests,
      reported_cost_estimate_usd: null
    });
    return {
      attemptIndex:
        typeof execution.attemptIndex === "number" &&
        Number.isSafeInteger(execution.attemptIndex) &&
        execution.attemptIndex > 0
          ? execution.attemptIndex
          : null,
      status:
        execution.status === "succeeded" || execution.status === "failed"
          ? execution.status
          : "unknown",
      durationMs:
        typeof execution.durationMs === "number" &&
        Number.isFinite(execution.durationMs) &&
        execution.durationMs >= 0
          ? execution.durationMs
          : null,
      complete:
        ledger.schema_version === "koed-memory-answer-native-usage-v1" &&
        ledger.complete === true &&
        candidate.success,
      usage: candidate.success ? candidate.data : null
    };
  });
}

export function summarizeHelperUsage(value: HelperUsage) {
  const ledger = helperUsageSchema.parse(value);
  const complete =
    ledger.observedCalls === ledger.expectedCalls &&
    (ledger.expectedCalls === 0 || ledger.attempts.length > 0) &&
    ledger.attempts.every(
      (attempt) => attempt.complete && attempt.usage !== null
    );
  const priced = ledger.attempts.map((attempt) =>
    attempt.usage ? priceNativeUsage(attempt.usage) : null
  );
  const sum = (values: (number | null)[]) =>
    values.every((value) => value !== null)
      ? values.reduce<number>((total, value) => total + value!, 0)
      : null;
  const totals = ledger.attempts.map((attempt) =>
    attempt.usage ? nativeUsageTotals(attempt.usage) : null
  );
  return {
    complete,
    durationMs:
      ledger.observedCalls === ledger.expectedCalls
        ? sum(ledger.attempts.map((attempt) => attempt.durationMs))
        : null,
    tokens: {
      uncachedInput: complete
        ? sum(totals.map((value) => value?.uncachedInput ?? null))
        : null,
      cachedInput: complete
        ? sum(totals.map((value) => value?.cachedInput ?? null))
        : null,
      output: complete
        ? sum(totals.map((value) => value?.output ?? null))
        : null,
      reasoning: complete
        ? sum(totals.map((value) => value?.reasoning ?? null))
        : null
    },
    apiEquivalentUsd: complete
      ? sum(priced.map((value) => value?.apiEquivalentUsd ?? null))
      : null,
    pricing: priced
  };
}
