import { describe, expect, it } from "vitest";
import { redactPublicationReport } from "./report.js";
import {
  nativeUsageTotals,
  priceNativeUsage,
  summarizeNativeUsageCosts,
  type NativeUsage
} from "./native-usage.js";

const sample = (
  overrides: Partial<NativeUsage["requests"][number]> = {},
  provider: NativeUsage["provider"] = "openai"
): NativeUsage => ({
  schema_version: "koed-native-usage-v1",
  provider,
  phase: "evaluation",
  role: "coding-agent",
  scope: "frozen-atif-step-metrics",
  reported_cost_estimate_usd: 99,
  requests: [
    {
      model: provider === "openai" ? "gpt-6-luna" : "claude-haiku-5-5",
      prompt_tokens: 100,
      input_tokens: 60,
      cache_read_input_tokens: 30,
      cache_write_input_tokens: 10,
      cache_write_5m_input_tokens: null,
      cache_write_1h_input_tokens: null,
      output_tokens: 20,
      reasoning_output_tokens: 5,
      ...overrides
    }
  ]
});
describe("frozen native usage accounting", () => {
  it("prices disjoint OpenAI classes once, with reasoning already inside output", () => {
    expect(priceNativeUsage(sample()).apiEquivalentUsd).toBeCloseTo(
      (60 * 0.1 + 30 * 0.01 + 10 * 0.125 + 20 * 0.5) / 1e6,
      12
    );
    expect(nativeUsageTotals(sample())).toMatchObject({
      uncachedInput: 60,
      cachedInput: 30,
      cacheWriteInput: 10,
      output: 20,
      reasoning: 5
    });
    expect(priceNativeUsage(sample())).toMatchObject({
      providerBilledUsd: null,
      subscriptionUsd: null,
      reportedCostEstimateUsd: 99
    });
  });
  it("prices Claude uncached/read/write categories independently and requires write TTL", () => {
    expect(priceNativeUsage(sample({}, "anthropic"))).toMatchObject({
      apiEquivalentUsd: null,
      unavailableReason: "missing-cache-write-ttl"
    });
    expect(
      priceNativeUsage(
        sample(
          { cache_write_5m_input_tokens: 6, cache_write_1h_input_tokens: 4 },
          "anthropic"
        )
      ).apiEquivalentUsd
    ).toBeCloseTo(
      (60 * 0.1 + 30 * 0.01 + 6 * 0.125 + 4 * 0.2 + 20 * 0.5) / 1e6,
      12
    );
  });
  it("selects context tiers per request, not aggregate run tokens", () => {
    const usage = sample({ prompt_tokens: 272001, input_tokens: 271961 });
    expect(priceNativeUsage(usage).apiEquivalentUsd).toBeCloseTo(
      ((271961 * 0.1 + 30 * 0.01 + 10 * 0.125) * 2 + 20 * 0.5 * 1.5) / 1e6,
      12
    );
    const claude = sample(
      {
        prompt_tokens: 100001,
        input_tokens: 99961,
        cache_write_5m_input_tokens: 10,
        cache_write_1h_input_tokens: 0
      },
      "anthropic"
    );
    expect(priceNativeUsage(claude).apiEquivalentUsd).toBeCloseTo(
      ((99961 * 0.1 + 30 * 0.01 + 10 * 0.125 + 20 * 0.5) * 5) / 1e6,
      12
    );
  });
  it("keeps missing counts unknown, zero observable, and unknown model mappings unpriced", () => {
    expect(
      priceNativeUsage(
        sample(
          {
            input_tokens: 70,
            cache_write_input_tokens: 0,
            cache_write_5m_input_tokens: 10,
            cache_write_1h_input_tokens: 0
          },
          "anthropic"
        )
      )
    ).toMatchObject({
      apiEquivalentUsd: null,
      unavailableReason: "inconsistent-token-categories"
    });
    expect(
      priceNativeUsage(sample({ cache_write_input_tokens: null }))
    ).toMatchObject({
      apiEquivalentUsd: null,
      unavailableReason: "missing-token-category"
    });
    expect(
      priceNativeUsage(
        sample({ model: "anthropic/claude-haiku-5-5" }, "anthropic")
      )
    ).toMatchObject({
      apiEquivalentUsd: null,
      unavailableReason: "unknown-model"
    });
    expect(
      priceNativeUsage(
        sample({
          prompt_tokens: 0,
          input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0
        })
      ).apiEquivalentUsd
    ).toBe(0);
  });
  it("includes failed-attempt costs in per-success estimates and requires complete coverage", () => {
    const usage = sample(),
      price = priceNativeUsage(usage).apiEquivalentUsd!;
    expect(
      summarizeNativeUsageCosts([
        { codingUsage: usage, passed: false },
        { codingUsage: usage, passed: true }
      ]).apiEquivalentUsdPerSuccess
    ).toBeCloseTo(price * 2, 12);
    expect(
      summarizeNativeUsageCosts([{ codingUsage: usage, passed: false }])
        .apiEquivalentUsdPerSuccess
    ).toBeNull();
    expect(
      summarizeNativeUsageCosts([
        { codingUsage: usage, passed: true },
        { passed: false }
      ])
    ).toMatchObject({
      complete: false,
      apiEquivalentUsd: null,
      apiEquivalentUsdPerSuccess: null
    });
  });
  it("publishes versioned categories and pricing provenance without rewriting legacy counters", () => {
    const result = redactPublicationReport({
      attempts: [
        {
          codingUsage: sample(),
          tokenUsage: {
            uncachedInput: 1,
            cachedInput: 2,
            output: 3,
            reasoning: 4
          }
        }
      ]
    }) as {
      attempts: {
        codingUsage: NativeUsage;
        codingPricing: { rateCardSha256: string };
        tokenUsage: { uncachedInput: number };
      }[];
    };
    expect(
      result.attempts[0]!.codingUsage.requests[0]!.cache_write_input_tokens
    ).toBe(10);
    expect(result.attempts[0]!.codingPricing.rateCardSha256).toMatch(
      /^sha256:[a-f0-9]{64}$/
    );
    expect(result.attempts[0]!.tokenUsage.uncachedInput).toBe(1);
    expect(nativeUsageTotals(sample()).cacheReadFractionOfPrompt).toBe(0.3);
  });
});
