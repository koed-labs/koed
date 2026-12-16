import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

type RecordValue = Record<string, unknown>;
export interface BeamPricing {
  label: string;
  source: string;
  date: string;
  models: Record<
    string,
    {
      uncached_input_usd_per_million: number;
      cached_input_usd_per_million: number;
      output_usd_per_million: number;
    }
  >;
}
interface Attempt {
  source: string;
  role: string;
  model: string | null;
  status: string;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
  latencyMs: number | null;
  processMetrics: unknown;
  usageScope: string;
  attemptCoverageComplete: boolean;
  modelPricingAvailable: boolean;
  apiEquivalentUsd: number | null;
  issues: string[];
}
const record = (value: unknown): RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
const duration = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
const name = (value: unknown) =>
  typeof value === "string" && value.length ? value : null;
const sum = (values: Array<number | null>) =>
  values.every((value) => value !== null)
    ? values.reduce<number>((total, value) => total + value!, 0)
    : null;

async function optionalJson(file: string): Promise<RecordValue | null> {
  try {
    return record(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function attempt(
  input: {
    source: string;
    role: string;
    model: unknown;
    status?: unknown;
    usage?: unknown;
    direct?: RecordValue;
    latencyMs?: unknown;
    processMetrics?: unknown;
    complete?: boolean;
    scope?: string;
  },
  pricing?: BeamPricing
): Attempt {
  const usage = record(input.usage);
  const selected =
    input.direct ??
    (Object.keys(record(usage.total)).length
      ? record(usage.total)
      : record(usage.last));
  const scope =
    input.scope ??
    (input.direct
      ? "native-prompt"
      : Object.keys(record(usage.total)).length
        ? "cumulative-total"
        : Object.keys(record(usage.last)).length
          ? "last-only"
          : "unavailable");
  const values = {
    inputTokens: count(selected.inputTokens),
    cachedInputTokens: count(selected.cachedInputTokens),
    outputTokens: count(selected.outputTokens),
    reasoningOutputTokens: count(selected.reasoningOutputTokens)
  };
  const issues: string[] = [];
  const baseline = record(usage.totalBeforeTurn);
  if (
    !input.direct &&
    Object.keys(record(usage.total)).length &&
    Object.keys(baseline).length
  ) {
    for (const key of [
      "inputTokens",
      "cachedInputTokens",
      "outputTokens",
      "reasoningOutputTokens"
    ] as const) {
      const before = count(baseline[key]);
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
  ) {
    issues.push("cached-input-exceeds-total-input");
    values.cachedInputTokens = null;
  }
  for (const key of [
    "inputTokens",
    "cachedInputTokens",
    "outputTokens"
  ] as const)
    if (values[key] === null) issues.push(`missing-or-invalid-${key}`);
  const model = name(input.model);
  const rates = model ? pricing?.models[model] : undefined;
  const validRates =
    rates &&
    Object.values(rates).every((value) => Number.isFinite(value) && value >= 0);
  const uncachedInputTokens =
    values.inputTokens !== null && values.cachedInputTokens !== null
      ? values.inputTokens - values.cachedInputTokens
      : null;
  const apiEquivalentUsd =
    validRates && uncachedInputTokens !== null && values.outputTokens !== null
      ? (uncachedInputTokens * rates.uncached_input_usd_per_million +
          values.cachedInputTokens! * rates.cached_input_usd_per_million +
          values.outputTokens * rates.output_usd_per_million) /
        1_000_000
      : null;
  return {
    source: input.source,
    role: input.role,
    model,
    status: name(input.status) ?? "unknown",
    ...values,
    uncachedInputTokens,
    latencyMs: duration(input.latencyMs),
    processMetrics: input.processMetrics ?? null,
    usageScope: scope,
    attemptCoverageComplete: input.complete ?? true,
    modelPricingAvailable: Boolean(validRates),
    apiEquivalentUsd,
    issues
  };
}

function aggregate(attempts: Attempt[]) {
  const attemptCoverageComplete = attempts.every(
    (item) => item.attemptCoverageComplete
  );
  const fields = [
    "inputTokens",
    "cachedInputTokens",
    "uncachedInputTokens",
    "outputTokens",
    "reasoningOutputTokens"
  ] as const;
  const tokens = Object.fromEntries(
    fields.map((key) => [
      key,
      attemptCoverageComplete ? sum(attempts.map((item) => item[key])) : null
    ])
  );
  const knownTokenSubtotals = Object.fromEntries(
    fields.map((key) => [
      key,
      attempts.reduce((total, item) => total + (item[key] ?? 0), 0)
    ])
  );
  const costCoverageComplete =
    attemptCoverageComplete &&
    attempts.every((item) => item.apiEquivalentUsd !== null);
  return {
    attemptCount: attempts.length,
    completeUsageAttemptCount: attempts.filter(
      (item) =>
        item.inputTokens !== null &&
        item.cachedInputTokens !== null &&
        item.outputTokens !== null
    ).length,
    attemptCoverageComplete,
    usageCoverageComplete:
      attemptCoverageComplete &&
      attempts.every(
        (item) =>
          item.inputTokens !== null &&
          item.cachedInputTokens !== null &&
          item.outputTokens !== null
      ),
    tokens,
    knownTokenSubtotals,
    wallTimeMs: sum(attempts.map((item) => item.latencyMs)),
    costCoverageComplete,
    apiEquivalentUsd: costCoverageComplete
      ? sum(attempts.map((item) => item.apiEquivalentUsd))
      : null,
    knownApiEquivalentUsdSubtotal: attempts.reduce(
      (total, item) => total + (item.apiEquivalentUsd ?? 0),
      0
    ),
    unpricedModels: [
      ...new Set(
        attempts
          .filter((item) => !item.modelPricingAvailable)
          .map((item) => item.model ?? "unknown")
      )
    ].sort()
  };
}

/** Reconciles immutable call artifacts, including failures, on every invocation. */
export async function buildBeamUsageReport(
  directory: string,
  pricing?: BeamPricing
) {
  const attempts: Attempt[] = [];
  let files: string[];
  try {
    files = await readdir(path.join(directory, "calls"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    files = [];
  }
  for (const file of files.filter((file) => file.endsWith(".json")).sort()) {
    const call = await optionalJson(path.join(directory, "calls", file));
    if (!call) continue;
    const source = `calls/${file}`;
    const worker = record(record(call.diagnostics).localMemoryWorker);
    if (file.endsWith("-memory.json")) {
      const executions = Array.isArray(worker.appServerExecutions)
        ? worker.appServerExecutions
        : [];
      if (!executions.length) {
        attempts.push(
          attempt(
            {
              source,
              role: "helper",
              model: worker.model,
              status: worker.failureKind ? "failed" : "unknown",
              usage: call.tokenUsage ?? worker.tokenUsage,
              complete: false
            },
            pricing
          )
        );
        continue;
      }
      executions.forEach((value, index) => {
        const execution = record(value);
        const native = record(execution.nativeUsage);
        const requests = Array.isArray(native.requests)
          ? native.requests.map(record)
          : [];
        const nativeComplete = native.complete === true && requests.length > 0;
        const direct = nativeComplete
          ? {
              inputTokens: sum(
                requests.map((item) => count(item.prompt_tokens))
              ),
              cachedInputTokens: sum(
                requests.map((item) => count(item.cache_read_input_tokens))
              ),
              outputTokens: sum(
                requests.map((item) => count(item.output_tokens))
              ),
              reasoningOutputTokens: sum(
                requests.map((item) => count(item.reasoning_output_tokens))
              )
            }
          : undefined;
        attempts.push(
          attempt(
            {
              source: `${source}#execution-${index}`,
              role: "helper",
              model: execution.model ?? worker.model,
              status: execution.status,
              usage: execution.tokenUsage,
              direct,
              scope: nativeComplete ? "reconciled-native-requests" : undefined,
              latencyMs: execution.durationMs,
              processMetrics: execution.processMetrics
            },
            pricing
          )
        );
      });
    } else if (call.status === "completed" || call.status === "failed") {
      const result = record(call.result);
      attempts.push(
        attempt(
          {
            source,
            role: name(call.role) ?? "unknown",
            model: result.model ?? record(call.profile).model,
            status: call.status,
            usage:
              call.status === "completed" ? result.tokenUsage : call.tokenUsage,
            latencyMs: call.latencyMs,
            processMetrics: result.processMetrics ?? call.processMetrics
          },
          pricing
        )
      );
    }
  }
  const preparation = await optionalJson(
    path.join(directory, "preparation.json")
  );
  const lcm = record(preparation?.lcm);
  const prompts = Array.isArray(lcm.nativePromptUsage)
    ? lcm.nativePromptUsage
    : [];
  const declaredAttempts = count(lcm.nativePromptAttemptCount);
  const lcmComplete =
    lcm.nativePromptUsageComplete === true &&
    declaredAttempts === prompts.length;
  prompts.forEach((value, index) =>
    attempts.push(
      attempt(
        {
          source: `preparation.json#lcm-${index}`,
          role: "lcm",
          model: lcm.model,
          status: "recorded",
          direct: record(value),
          complete: lcmComplete,
          scope: name(record(value).scope) ?? "native-prompt"
        },
        pricing
      )
    )
  );
  const missingLcmAttempts = Math.max(
    0,
    (declaredAttempts ?? 0) - prompts.length
  );
  for (let index = 0; index < missingLcmAttempts; index++)
    attempts.push(
      attempt(
        {
          source: `preparation.json#lcm-unmeasured-${index}`,
          role: "lcm",
          model: lcm.model,
          complete: false
        },
        pricing
      )
    );
  if (
    Object.keys(lcm).length &&
    !prompts.length &&
    declaredAttempts !== 0 &&
    !missingLcmAttempts
  )
    attempts.push(
      attempt(
        {
          source: "preparation.json#lcm-unavailable",
          role: "lcm",
          model: lcm.model,
          complete: false
        },
        pricing
      )
    );
  const keys = [
    ...new Set(attempts.map((item) => JSON.stringify([item.role, item.model])))
  ].sort();
  return {
    schemaVersion: 1,
    billing: "API-equivalent estimate only; not a subscription bill",
    pricing: pricing ?? null,
    preparationWallTimeMs: duration(preparation?.wallTimeMs),
    preparationAvailable: preparation !== null,
    attempts,
    groups: keys.map((key) => {
      const [role, model] = JSON.parse(key) as [string, string | null];
      return {
        role,
        model,
        ...aggregate(
          attempts.filter((item) => item.role === role && item.model === model)
        )
      };
    }),
    totals: aggregate(attempts)
  };
}
