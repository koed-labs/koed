import { describe, expect, it } from "vitest";
import { memoryAnswerNativeUsage } from "../src/memory-answer-native-usage.js";

const breakdown = (inputTokens: number, outputTokens: number) => ({
  inputTokens,
  outputTokens,
  cachedInputTokens: 10,
  reasoningOutputTokens: 2
});
const event = (sequence: number, total = breakdown(100, 20)) => ({
  sequence,
  observedAt: "2026-10-20T00:00:00.000Z",
  method: "thread/tokenUsage/updated",
  params: {
    tokenUsage: { total, last: breakdown(100, 20) },
    prompt: "private-prompt"
  }
});

describe("Memory Answer native request ledger", () => {
  it("deduplicates cumulative notifications and accounts only for the current turn", () => {
    const usage = memoryAnswerNativeUsage(
      "codex",
      "gpt-6-luna",
      [event(1, breakdown(200, 40)), event(2, breakdown(200, 40))],
      {
        totalBeforeTurn: breakdown(100, 20),
        total: { ...breakdown(200, 40), cachedInputTokens: 20 }
      }
    );
    // A repeated notification has the same cumulative counters, not another call.
    expect(usage.requests).toHaveLength(1);
    expect(usage.complete).toBe(true);
    expect(usage.requests[0]).toMatchObject({
      model: "gpt-6-luna",
      prompt_tokens: 100,
      input_tokens: 90,
      cache_read_input_tokens: 10,
      output_tokens: 20,
      observed_at: "2026-10-20T00:00:00.000Z"
    });
    expect(JSON.stringify(usage)).not.toContain("private-prompt");
  });

  it("keeps missing, truncated and unsupported native usage unavailable", () => {
    expect(
      memoryAnswerNativeUsage("codex", "gpt-6-luna", [event(1)], {
        total: breakdown(100, 20)
      }).complete
    ).toBe(false);
    expect(
      memoryAnswerNativeUsage("codex", "gpt-6-luna", [event(1)], {
        totalBeforeTurn: {
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0
        },
        total: breakdown(200, 40)
      }).complete
    ).toBe(false);
    expect(
      memoryAnswerNativeUsage("claude", "claude-haiku-5-5", [], undefined)
    ).toMatchObject({
      provider: null,
      complete: false,
      requests: []
    });
  });
});
