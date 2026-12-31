import { createHash } from "node:crypto";

type RecordFields = Record<string, unknown>;
export type TranscriptOutcome =
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";

// A tool error can be recovered from. It never ends the enclosing turn.
export function toolResultMetadata(
  error: unknown,
  exit: unknown = undefined,
  cancelled: unknown = undefined
) {
  const exitCode =
    typeof exit === "number" && Number.isSafeInteger(exit) ? exit : undefined;
  const status =
    cancelled === true
      ? "cancelled"
      : error === true || (exitCode !== undefined && exitCode !== 0)
        ? "failed"
        : error === false || exitCode === 0
          ? "completed"
          : undefined;
  return {
    ...(status ? { status } : {}),
    ...(exitCode !== undefined ? { exitCode } : {})
  };
}

export function piTurnOutcome(reason: unknown): TranscriptOutcome | undefined {
  switch (reason) {
    case "stop":
      return "completed";
    case "error":
      return "failed";
    case "aborted":
      return "cancelled";
    case "length":
      return "unknown";
    default:
      return undefined;
  }
}

// The SDK's SessionMessage omits envelope-level API errors and tool
// results. Index just the bounded fields needed to interpret its blocks.
export function claudeEnvelope(entry: RecordFields) {
  const result = entry.toolUseResult;
  const fields =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as RecordFields)
      : {};
  const exitCode =
    typeof fields.exitCode === "number" && Number.isSafeInteger(fields.exitCode)
      ? fields.exitCode
      : undefined;
  return {
    apiError: entry.isApiErrorMessage === true,
    interrupted: fields.interrupted === true,
    exitCode
  };
}
export type ClaudeEnvelope = ReturnType<typeof claudeEnvelope>;

export function claudeTurnOutcome(
  message: RecordFields,
  apiError: boolean
): TranscriptOutcome | undefined {
  if (apiError) return "failed";
  switch (message.stop_reason) {
    case "end_turn":
    case "stop_sequence":
      return "completed";
    case "error":
      return "failed";
    case "aborted":
    case "canceled":
    case "cancelled":
      return "cancelled";
    case "max_tokens":
    case "model_context_window_exceeded":
    case "refusal":
      return "unknown";
    default:
      return undefined; // includes tool_use, pause_turn and streaming records
  }
}

export function claudeAssistantMetadata(
  message: RecordFields,
  uuid: string,
  component: string,
  main: boolean,
  apiError: boolean
) {
  const turnOutcome = main ? claudeTurnOutcome(message, apiError) : undefined;
  const usage = assistantUsage("claude-code", message, uuid, component);
  return {
    ...(turnOutcome ? { turnOutcome } : {}),
    ...(!main && usage.transcriptUsage ? { threadKind: "subagent" } : {}),
    ...usage
  };
}

const count = (n: unknown) =>
  typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 2147483647
    ? n
    : null;

// Attach one bounded observation per assistant response. Multiple Claude
// records may share an API message ID. Keep only its fingerprint for replay.
export function assistantUsage(
  provider: "claude-code" | "pi",
  message: RecordFields,
  entryId: string,
  component = "main"
) {
  if (
    !message.usage ||
    typeof message.usage !== "object" ||
    Array.isArray(message.usage) ||
    // A streaming snapshot must not claim the response ID before its final usage.
    (provider === "claude-code"
      ? message.stop_reason === null
      : message.stopReason === "pending")
  )
    return {};
  const usage = message.usage as RecordFields;
  const pi = provider === "pi";
  const input = count(pi ? usage.input : usage.input_tokens);
  const read = pi ? usage.cacheRead : usage.cache_read_input_tokens;
  const write = pi ? usage.cacheWrite : usage.cache_creation_input_tokens;
  const cachedInputTokens = count(read);
  const cacheRead = !pi && read === undefined ? 0 : cachedInputTokens;
  const cacheWrite = !pi && write === undefined ? 0 : count(write);
  const inputTokens =
    input !== null && cacheRead !== null && cacheWrite !== null
      ? count(input + cacheRead + cacheWrite)
      : null;
  const outputTokens = count(pi ? usage.output : usage.output_tokens);
  const reasoningOutputTokens = pi ? count(usage.reasoning) : null;
  const totalTokens =
    (pi ? count(usage.totalTokens) : null) ??
    (inputTokens !== null && outputTokens !== null
      ? count(inputTokens + outputTokens)
      : null);
  if (
    [
      inputTokens,
      cachedInputTokens,
      outputTokens,
      reasoningOutputTokens,
      totalTokens
    ].every((n) => n === null)
  )
    return {};
  const id = pi ? message.responseId : message.id;
  const identity =
    typeof id === "string" && id ? ["response", id] : ["entry", entryId];
  return {
    transcriptUsage: {
      occurrence: createHash("sha256")
        .update(JSON.stringify([provider, component, ...identity]))
        .digest("hex"),
      ...(typeof message.model === "string" && message.model.length <= 512
        ? { model: message.model }
        : {}),
      inputTokens,
      cachedInputTokens,
      outputTokens,
      reasoningOutputTokens,
      totalTokens
    }
  };
}
