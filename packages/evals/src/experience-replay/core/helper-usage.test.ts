import { describe, expect, it } from "vitest";
import {
  projectHelperExecutions,
  summarizeHelperUsage
} from "./helper-usage.js";
import { priceNativeUsage } from "./native-usage.js";

const execution = (status = "succeeded", model = "gpt-6-luna") => ({
  status,
  durationMs: 25,
  prompt: "private-prompt",
  errorMessage: "private-error",
  nativeUsage: {
    schema_version: "koed-memory-answer-native-usage-v1",
    provider: "openai",
    complete: true,
    requests: [
      {
        model,
        prompt_tokens: 300000,
        input_tokens: 200000,
        cache_read_input_tokens: 100000,
        cache_write_input_tokens: 0,
        cache_write_5m_input_tokens: null,
        cache_write_1h_input_tokens: null,
        output_tokens: 20,
        reasoning_output_tokens: 5
      }
    ]
  }
});

describe("durable helper usage accounting", () => {
  it("keeps failed retries and prices each request at its own long-context tier", () => {
    const attempts = projectHelperExecutions([
      execution("failed"),
      execution()
    ])!;
    const summary = summarizeHelperUsage({
      schemaVersion: "koed-memory-answer-helper-ledger-v1",
      expectedCalls: 1,
      observedCalls: 1,
      attempts
    });
    expect(attempts.map((attempt) => attempt.status)).toEqual([
      "failed",
      "succeeded"
    ]);
    expect(summary).toMatchObject({
      complete: true,
      durationMs: 50,
      tokens: {
        uncachedInput: 400000,
        cachedInput: 200000,
        output: 40,
        reasoning: 10
      }
    });
    expect(summary.apiEquivalentUsd).toBeCloseTo(
      2 * priceNativeUsage(attempts[0]!.usage!).apiEquivalentUsd!,
      12
    );
    expect(JSON.stringify(attempts)).not.toContain("private-");
  });

  it("distinguishes observed inactivity, incomplete collection and unknown-model pricing", () => {
    const empty = {
      schemaVersion: "koed-memory-answer-helper-ledger-v1" as const,
      expectedCalls: 0,
      observedCalls: 0,
      attempts: []
    };
    expect(summarizeHelperUsage(empty)).toMatchObject({
      complete: true,
      apiEquivalentUsd: 0
    });
    expect(summarizeHelperUsage({ ...empty, expectedCalls: 1 })).toMatchObject({
      complete: false,
      apiEquivalentUsd: null,
      durationMs: null
    });
    expect(
      summarizeHelperUsage({
        ...empty,
        expectedCalls: 1,
        observedCalls: 1,
        attempts: projectHelperExecutions([
          execution("failed", "unknown-model")
        ])!
      })
    ).toMatchObject({
      complete: true,
      apiEquivalentUsd: null,
      pricing: [{ unavailableReason: "unknown-model" }]
    });
  });
});
