import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { hashValue } from "../benchmark/provenance.js";
import type { ReferenceProfile } from "./types.js";

export type ReferenceJson = Record<string, unknown>;
export async function readReferenceJson(
  file: string
): Promise<ReferenceJson | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as ReferenceJson;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
export async function saveReferenceJson(file: string, value: unknown) {
  const temporary = `${file}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", {
    mode: 0o600
  });
  await rename(temporary, file);
}

/** Never persist native prompt echoes, credentials or unbounded process output. */
export function referenceError(
  error: unknown,
  privateTexts: readonly string[] = [],
  depth = 0
): {
  errorClass: string;
  message: string;
  sha256: string;
  cause: string | null;
} {
  const raw = error instanceof Error ? error.message : String(error);
  let message = raw;
  for (const text of privateTexts)
    if (text) message = message.split(text).join("[private text]");
  message = message
    .replace(
      /(?:Bearer\s+|cmt_|sk-|access_token[=: ]+|refresh_token[=: ]+)[^\s"',;]+/giu,
      "[credential]"
    )
    .replace(/(postgres(?:ql)?:\/\/)[^\s/]+/giu, "$1[credentials]")
    .replace(
      /(?:token|secret|password|authorization|api[_-]?key)\s*[=:]\s*[^\s,;]+/giu,
      "[credential]"
    )
    .slice(0, 2048);
  return {
    errorClass: error instanceof Error ? error.name.slice(0, 128) : "unknown",
    message,
    sha256: hashValue(raw),
    cause:
      depth < 3 && error instanceof Error && error.cause !== undefined
        ? referenceError(error.cause, privateTexts, depth + 1).message
        : null
  };
}

export function referenceUsage(value: unknown) {
  const object = (v: unknown): ReferenceJson =>
    v && typeof v === "object" ? (v as ReferenceJson) : {};
  const raw = object(value);
  const selected = object(raw.total ?? raw.last ?? raw);
  const measured = (v: unknown) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
  const values = {
    scope: raw.total ? "cumulative-total" : raw.last ? "last-only" : "unknown",
    inputTokens: measured(selected.inputTokens),
    cachedInputTokens: measured(selected.cachedInputTokens),
    cacheWriteInputTokens: measured(selected.cacheWriteInputTokens),
    outputTokens: measured(selected.outputTokens),
    reasoningOutputTokens: measured(selected.reasoningOutputTokens)
  };
  const baseline = object(raw.totalBeforeTurn);
  if (raw.total && Object.keys(baseline).length) {
    values.scope = "turn-delta";
    for (const key of [
      "inputTokens",
      "cachedInputTokens",
      "cacheWriteInputTokens",
      "outputTokens",
      "reasoningOutputTokens"
    ] as const) {
      const before = measured(baseline[key]);
      const after = values[key];
      values[key] =
        before !== null && after !== null && after >= before
          ? after - before
          : null;
    }
  }
  if (
    values.inputTokens !== null &&
    values.cachedInputTokens !== null &&
    values.cachedInputTokens > values.inputTokens
  )
    values.cachedInputTokens = null;
  if (
    values.outputTokens !== null &&
    values.reasoningOutputTokens !== null &&
    values.reasoningOutputTokens > values.outputTokens
  )
    values.reasoningOutputTokens = null;
  return values;
}

/** Count only explicit app-server protocol signals, never message-text guesses. */
export function referenceCompactionTelemetry(
  rawEvents: unknown,
  tokenUsage: unknown
) {
  const object = (value: unknown): ReferenceJson =>
    value && typeof value === "object" ? (value as ReferenceJson) : {};
  const events = Array.isArray(rawEvents) ? rawEvents : undefined;
  const window = object(tokenUsage).modelContextWindow;
  return {
    rawEventsCoverage: events ? "available" : "unavailable",
    observedCompactionEventCount: events
      ? events.filter((value: unknown) => {
          const event = object(value);
          return (
            event.method === "thread/compacted" ||
            object(object(event.params).item).type === "contextCompaction"
          );
        }).length
      : null,
    modelContextWindow:
      typeof window === "number" && Number.isSafeInteger(window) && window > 0
        ? window
        : null,
    scope:
      "observed-protocol-events-only; absence does not prove no native compaction"
  };
}

export class ReferencePendingCallError extends Error {
  constructor(
    readonly callId: string,
    readonly recordedStatus: unknown
  ) {
    super(
      `Native call ${callId} is ${String(recordedStatus)}; explicit reconciliation is required, not an automatic retry`
    );
    this.name = "ReferencePendingCallError";
  }
}

/** Each invocation has one durable admission record before any native side effect. */
export function createReferenceNativeRecorder(options: {
  directory: string;
  setupHash: string;
  checkInterrupted: () => void;
  progress?: (stage: string, data: ReferenceJson) => void;
}) {
  return async function record<T>(input: {
    role:
      | "reader"
      | "judge"
      | "helper"
      | "lcm"
      | "curated-proposer"
      | "curated-reviewer";
    prompt: string;
    profile: ReferenceProfile;
    context: string;
    cache?: boolean;
    run: () => Promise<T>;
  }): Promise<T> {
    const fingerprint = hashValue({
      role: input.role,
      prompt: input.prompt,
      profile: input.profile,
      context: input.context,
      setupHash: options.setupHash
    });
    const id =
      input.cache === false
        ? `${fingerprint}-${randomBytes(8).toString("hex")}`
        : fingerprint;
    const directory = path.join(options.directory, "calls");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, `${id}.json`);
    const previous = await readReferenceJson(file);
    if (previous) {
      if (previous.status === "completed") return previous.result as T;
      throw new ReferencePendingCallError(id, previous.status);
    }
    options.checkInterrupted();
    const started = performance.now();
    const record = {
      id,
      role: input.role,
      context: input.context,
      profile: input.profile,
      promptSha256: hashValue(input.prompt),
      setupHash: options.setupHash,
      startedAt: new Date().toISOString()
    };
    await saveReferenceJson(file, {
      ...record,
      status: "pending",
      usage: referenceUsage(undefined),
      cost: null
    });
    options.progress?.("model-starting", {
      role: input.role,
      context: input.context,
      callId: id
    });
    try {
      const result = await input.run();
      const native = (result ?? {}) as ReferenceJson;
      const diagnostics = native.diagnostics as ReferenceJson | undefined;
      const worker = diagnostics?.localMemoryWorker as
        | ReferenceJson
        | undefined;
      const executions = Array.isArray(worker?.appServerExecutions)
        ? (worker.appServerExecutions as ReferenceJson[]).map((execution) => ({
            attemptIndex: execution.attemptIndex ?? null,
            status: execution.status ?? "unknown",
            model: execution.model ?? null,
            durationMs: execution.durationMs ?? null,
            tokenUsage: execution.tokenUsage ?? null,
            usage: referenceUsage(execution.tokenUsage),
            processMetrics: execution.processMetrics ?? null,
            compaction: referenceCompactionTelemetry(
              execution.rawEvents,
              execution.tokenUsage
            ),
            diagnostics:
              typeof execution.errorMessage === "string"
                ? referenceError(new Error(execution.errorMessage), [
                    input.prompt
                  ])
                : null
          }))
        : null;
      await saveReferenceJson(file, {
        ...record,
        status: "completed",
        result,
        model: native.model ?? worker?.model ?? null,
        usage: referenceUsage(native.tokenUsage),
        processMetrics: native.processMetrics ?? null,
        nativeExecutions: executions,
        compaction: referenceCompactionTelemetry(
          native.rawEvents ?? worker?.appServerEvents,
          native.tokenUsage ?? worker?.tokenUsage
        ),
        nativeAttemptCoverage:
          input.role === "helper"
            ? "worker-reported-only; discarded attempts remain unknown"
            : "single-native-call",
        latencyMs: performance.now() - started,
        cost: null
      });
      return result;
    } catch (error) {
      const native =
        error && typeof error === "object" ? (error as ReferenceJson) : {};
      await saveReferenceJson(file, {
        ...record,
        status: "failed",
        diagnostics: referenceError(error, [input.prompt]),
        usage: referenceUsage(native.tokenUsage),
        processMetrics: native.processMetrics ?? null,
        compaction: referenceCompactionTelemetry(
          native.rawEvents,
          native.tokenUsage
        ),
        latencyMs: performance.now() - started,
        cost: null
      });
      throw error;
    }
  };
}
