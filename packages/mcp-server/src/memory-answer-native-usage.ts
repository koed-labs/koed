import type {
  CodexAppServerRawEvent,
  CodexThreadTokenUsage
} from "./codex-app-server-runner.js";

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

/** Numeric-only ledger; cumulative notifications are not additional requests. */
export function memoryAnswerNativeUsage(
  provider: string | undefined,
  model: string,
  events: CodexAppServerRawEvent[] | undefined,
  finalUsage: CodexThreadTokenUsage | undefined,
  identity?: { threadId?: string; turnId?: string }
) {
  const requests: {
    model: string | null;
    prompt_tokens: number | null;
    input_tokens: number | null;
    cache_read_input_tokens: number | null;
    cache_write_input_tokens: number;
    cache_write_5m_input_tokens: null;
    cache_write_1h_input_tokens: null;
    output_tokens: number | null;
    reasoning_output_tokens: number | null;
    observed_at: string | null;
  }[] = [];
  let previous: string | undefined;
  for (const event of provider === "codex" ? (events ?? []) : []) {
    if (event.method !== "thread/tokenUsage/updated") continue;
    const params = record(event.params);
    if (identity?.threadId && params.threadId !== identity.threadId) continue;
    if (identity?.turnId && params.turnId !== identity.turnId) continue;
    const usage = record(params.tokenUsage);
    const total = record(usage.total);
    const last = record(usage.last);
    const snapshot = JSON.stringify([
      total.inputTokens,
      total.cachedInputTokens,
      total.outputTokens,
      total.reasoningOutputTokens
    ]);
    if (snapshot === previous) continue;
    previous = snapshot;
    const prompt = count(last.inputTokens);
    const read = count(last.cachedInputTokens);
    requests.push({
      model: /^[A-Za-z0-9][A-Za-z0-9/._-]{0,199}$/.test(model) ? model : null,
      prompt_tokens: prompt,
      input_tokens:
        prompt !== null && read !== null && read <= prompt
          ? prompt - read
          : null,
      cache_read_input_tokens: read,
      // Codex/OpenAI reports input inclusive of cache reads, with no write class.
      cache_write_input_tokens: 0,
      cache_write_5m_input_tokens: null,
      cache_write_1h_input_tokens: null,
      output_tokens: count(last.outputTokens),
      reasoning_output_tokens: count(last.reasoningOutputTokens),
      observed_at:
        typeof event.observedAt === "string" &&
        Number.isFinite(Date.parse(event.observedAt))
          ? new Date(event.observedAt).toISOString()
          : null
    });
  }
  const complete =
    requests.length > 0 &&
    requests.length <= 10000 &&
    (
      [
        ["prompt_tokens", "inputTokens"],
        ["cache_read_input_tokens", "cachedInputTokens"],
        ["output_tokens", "outputTokens"]
      ] as const
    ).every(([key, totalKey]) => {
      const total = count(finalUsage?.total?.[totalKey]);
      const baseline = count(finalUsage?.totalBeforeTurn?.[totalKey]);
      return (
        total !== null &&
        baseline !== null &&
        requests.every((request) => request[key] !== null) &&
        requests.reduce((sum, request) => sum + request[key]!, 0) ===
          total - baseline
      );
    });
  return {
    schema_version: "koed-memory-answer-native-usage-v1" as const,
    provider: provider === "codex" ? ("openai" as const) : null,
    complete,
    requests: requests.slice(0, 10000)
  };
}
