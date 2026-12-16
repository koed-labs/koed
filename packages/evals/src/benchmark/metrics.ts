import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import type { BenchmarkJob } from "./types.js";
import { parseBenchmarkQuality } from "../semantic-judge/index.js";

export interface MetricProvenance {
  source_file: string;
  json_paths: string[];
  normalization: string;
}

export interface ExtractedMetrics {
  metrics: Record<string, number | null>;
  metric_provenance?: Record<string, MetricProvenance>;
  reason?: string;
}

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a native report object");
  return value as JsonObject;
};
const rows = (value: unknown): JsonObject[] => {
  if (!Array.isArray(value))
    throw new Error("Missing native observation array");
  return value.map(object);
};

const optionalObject = (value: unknown): JsonObject | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
const tokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Terminal totals only: stream snapshots and nested iteration usage are overlapping. */
function normalizeTerminalUsage(
  suite: "tool-choice" | "async-recall",
  report: JsonObject,
  sourceFile: string
): ExtractedMetrics {
  const runs = rows(report.runs);
  const path =
    suite === "tool-choice"
      ? "$.nativeTraces[*].trace.terminalUsage"
      : "$.runs[*].nativeTrace.terminalUsage";
  const rawTraces =
    suite === "tool-choice" && Array.isArray(report.nativeTraces)
      ? report.nativeTraces
      : [];
  const identity = (run: JsonObject) =>
    JSON.stringify([run.caseId, run.runIndex]);
  const runKeys = runs.map(identity);
  const traceKeys = rawTraces.map((raw) => identity(optionalObject(raw) ?? {}));
  const traceIdentitiesValid =
    suite !== "tool-choice" ||
    (new Set(runKeys).size === runs.length &&
      new Set(traceKeys).size === rawTraces.length &&
      runs.length === rawTraces.length &&
      traceKeys.every((key) => runKeys.includes(key)));
  const terminals =
    suite === "tool-choice"
      ? rawTraces.map(
          (raw) => optionalObject(optionalObject(raw)?.trace)?.terminalUsage
        )
      : runs.map((run) => optionalObject(run.nativeTrace)?.terminalUsage);
  const metrics: Record<string, number | null> = {};
  const provenance: Record<string, MetricProvenance> = {};
  const record = (
    name: string,
    value: number | null,
    normalization: string,
    paths = [path]
  ) => {
    metrics[name] = value;
    provenance[name] = {
      source_file: sourceFile,
      json_paths: paths,
      normalization
    };
  };
  const terminalCount = terminals.filter((value) =>
    optionalObject(value)
  ).length;
  record(
    "native_terminal_usage_expected_count",
    runs.length,
    "Number of native case/run observations requiring one terminal usage record"
  );
  record(
    "native_terminal_usage_observed_count",
    terminalCount,
    "Count of retained terminal usage objects; does not establish complete or valid token counters"
  );
  const complete =
    runs.length > 0 &&
    traceIdentitiesValid &&
    terminals.length === runs.length &&
    terminalCount === runs.length;
  const unavailable = !runs.length
    ? "Unavailable: no native observations"
    : !traceIdentitiesValid
      ? "Unavailable: terminal traces do not uniquely match every scored case/run"
      : "Unavailable: terminal usage absent for one or more native observations; no partial sum or zero imputation";
  const parsed = terminals.map((raw) => {
    const usage = optionalObject(optionalObject(raw)?.usage);
    if (
      !usage ||
      !tokenCount(usage.input_tokens) ||
      !tokenCount(usage.output_tokens)
    )
      return undefined;
    const input = usage.input_tokens;
    const output = usage.output_tokens;
    if (
      "cache_creation_input_tokens" in usage ||
      "cache_read_input_tokens" in usage
    ) {
      if (
        !tokenCount(usage.cache_creation_input_tokens) ||
        !tokenCount(usage.cache_read_input_tokens) ||
        "cached_input_tokens" in usage
      )
        return undefined;
      const total =
        input +
        usage.cache_creation_input_tokens +
        usage.cache_read_input_tokens;
      if (!Number.isSafeInteger(total)) return undefined;
      return {
        provider: "claude",
        input_tokens_raw: input,
        output_tokens: output,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
        total_input_tokens: total
      };
    }
    if (
      !tokenCount(usage.cached_input_tokens) ||
      usage.cached_input_tokens > input
    )
      return undefined;
    return {
      provider: "codex",
      input_tokens_raw: input,
      output_tokens: output,
      cached_input_tokens: usage.cached_input_tokens,
      uncached_input_tokens: input - usage.cached_input_tokens
    };
  });
  record(
    "native_terminal_usage_invalid_count",
    terminals.filter((raw, index) => optionalObject(raw) && !parsed[index])
      .length,
    "Retained terminal objects with missing, invalid or ambiguous token counters; optional telemetry errors do not invalidate suite scores"
  );
  for (const [provider, fields, semantics] of [
    [
      "claude",
      [
        "input_tokens_raw",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
        "total_input_tokens",
        "output_tokens"
      ],
      "Claude raw input excludes cache creation and cache read; total input = raw + cache creation + cache read; output counted once. Provider-specific counters, not directly comparable across providers."
    ],
    [
      "codex",
      [
        "input_tokens_raw",
        "cached_input_tokens",
        "uncached_input_tokens",
        "output_tokens"
      ],
      "Codex raw input includes cached input; uncached input = raw - cached; cached input is not added again. Provider-specific counters, not directly comparable across providers."
    ]
  ] as const) {
    const valid =
      complete && parsed.every((item) => item?.provider === provider);
    for (const field of fields) {
      const total = valid
        ? parsed.reduce(
            (sum, item) =>
              sum + (item as unknown as Record<string, number>)[field]!,
            0
          )
        : null;
      record(
        `native_${provider}_${field}`,
        total !== null && Number.isSafeInteger(total) ? total : null,
        valid && total !== null && !Number.isSafeInteger(total)
          ? `Unavailable: terminal token sum exceeds the safe integer range. ${semantics}`
          : valid
            ? `${semantics} Sum of exactly one terminal total per native observation; ignores stream/iteration usage.`
            : complete
              ? `Unavailable: terminal counters are malformed, mixed-provider or not ${provider} counters. ${semantics}`
              : `${unavailable}. ${semantics}`,
        [`${path}.usage`]
      );
    }
  }
  const costs = terminals.map((raw) => {
    const modelUsage = optionalObject(optionalObject(raw)?.modelUsage);
    if (!modelUsage || !Object.keys(modelUsage).length) return undefined;
    const entries = Object.values(modelUsage).map(optionalObject);
    if (
      entries.some(
        (item) =>
          !item ||
          item.costBasis !== "list" ||
          typeof item.costUSD !== "number" ||
          !Number.isFinite(item.costUSD) ||
          item.costUSD < 0
      )
    )
      return undefined;
    const total = entries.reduce(
      (sum, item) => sum + (item!.costUSD as number),
      0
    );
    return Number.isFinite(total) ? total : undefined;
  });
  const costComplete = complete && costs.every((value) => value !== undefined);
  const costTotal = costComplete
    ? costs.reduce<number>((sum, value) => sum + value!, 0)
    : null;
  record(
    "native_cli_list_cost_usd",
    costTotal !== null && Number.isFinite(costTotal) ? costTotal : null,
    costComplete && costTotal !== null && !Number.isFinite(costTotal)
      ? "Unavailable: terminal list-price sum is not finite. Not actual billing or subscription charges."
      : costComplete
        ? "Sum of terminal modelUsage costUSD entries explicitly marked costBasis=list, once per native observation. Native CLI list-price estimate only; not actual billing, subscription charges or a cash-spend measurement."
        : `${complete ? "Unavailable: at least one terminal lacks complete finite nonnegative modelUsage costUSD with costBasis=list; no partial sum" : unavailable}. Not actual billing or subscription charges.`,
    [`${path}.modelUsage`]
  );
  return { metrics, metric_provenance: provenance };
}

/** Normalize only documented native fields; a successful subprocess is not a score. */
export function normalizeNativeMetrics(
  suite: string,
  input: unknown,
  sourceFile: string
): ExtractedMetrics {
  const report = object(input);
  if (
    report.quality !== undefined &&
    ([
      "tool-choice",
      "async-recall",
      "retrieval-success",
      "lcm-summary-generation"
    ].includes(suite) ||
      optionalObject(report.quality)?.schema_version ===
        "koed-benchmark-quality-v1")
  ) {
    const quality = parseBenchmarkQuality(report.quality);
    const legacy = { ...report };
    delete legacy.quality;
    const result = normalizeNativeMetrics(suite, legacy, sourceFile);
    const metricProvenance = { ...result.metric_provenance };
    const metrics = { ...result.metrics };
    const addQuality = (
      name: string,
      value: number | null,
      path: string,
      normalization: string
    ) => {
      metrics[name] = value;
      metricProvenance[name] = {
        source_file: sourceFile,
        json_paths: [path],
        normalization
      };
    };
    addQuality(
      "quality_semantic_enabled",
      quality.mode === "semantic" ? 1 : 0,
      "$.quality.mode",
      "1 means LLM semantic assessment was requested; deterministic-only is not a semantic pass"
    );
    addQuality(
      "quality_complete",
      quality.status === "complete" ? 1 : 0,
      "$.quality.status",
      "Complete requires every expected assessment; missing or skipped judges do not imply success"
    );
    for (const [name, field] of [
      ["quality_expected_count", "expectedCount"],
      ["quality_judged_count", "judgedCount"],
      ["quality_unavailable_count", "unavailableCount"],
      ["quality_hard_failure_count", "hardFailureCount"],
      ["quality_passed_count", "passedCount"],
      ["quality_failed_count", "failedCount"],
      ["quality_score", "meanScore"],
      ["quality_pass_rate", "passRate"]
    ] as const)
      addQuality(
        name,
        quality.summary[field],
        `$.quality.summary.${field}`,
        name === "quality_score" || name === "quality_pass_rate"
          ? "Versioned LLM semantic assessment with exact hard gates; aggregate unavailable if any expected judgment is missing; not a cross-suite score"
          : "Count of quality observations, not independent task samples or model transport requests"
      );
    return { ...result, metrics, metric_provenance: metricProvenance };
  }
  if (suite === "retrieval-success" && Array.isArray(report.variants)) {
    const result: ExtractedMetrics = { metrics: {}, metric_provenance: {} };
    const seen = new Set<string>();
    for (const [index, variant] of rows(report.variants).entries()) {
      const enabled = object(variant.queryInstruction).enabled;
      if (enabled !== true && enabled !== false && enabled !== "env")
        throw new Error("Missing retrieval comparison variant identity");
      const label =
        enabled === true ? "enabled" : enabled === false ? "disabled" : "env";
      if (seen.has(label))
        throw new Error("Duplicate retrieval comparison variant");
      seen.add(label);
      const nested = normalizeNativeMetrics(suite, variant, sourceFile);
      for (const [name, value] of Object.entries(nested.metrics))
        result.metrics[`query_instruction.${label}.${name}`] = value;
      for (const [name, entry] of Object.entries(
        nested.metric_provenance ?? {}
      ))
        result.metric_provenance![`query_instruction.${label}.${name}`] = {
          ...entry,
          json_paths: entry.json_paths.map((path) =>
            path.replace(/^\$/, `$.variants[${index}]`)
          )
        };
    }
    return result;
  }
  if (
    (suite === "retrieval-success" || suite === "curated-memory-intake") &&
    report.summary
  ) {
    const nested = normalizeNativeMetrics(suite, report.summary, sourceFile);
    for (const provenance of Object.values(nested.metric_provenance ?? {}))
      provenance.json_paths = provenance.json_paths.map((path) =>
        path.replace(/^\$/, "$.summary")
      );
    return nested;
  }
  if (suite === "memory-recall") {
    const result: ExtractedMetrics = { metrics: {}, metric_provenance: {} };
    for (const [key, childSuite] of [
      ["toolChoice", "tool-choice"],
      ["retrievalSuccess", "retrieval-success"]
    ]) {
      if (!report[key!]) continue;
      const nested = normalizeNativeMetrics(
        childSuite!,
        report[key!],
        sourceFile
      );
      for (const [name, value] of Object.entries(nested.metrics))
        result.metrics[`${childSuite}.${name}`] = value;
      for (const [name, provenance] of Object.entries(
        nested.metric_provenance ?? {}
      ))
        result.metric_provenance![`${childSuite}.${name}`] = {
          ...provenance,
          json_paths: provenance.json_paths.map((path) =>
            path.replace(/^\$/, `$.${key}`)
          )
        };
    }
    return result;
  }
  const metrics: Record<string, number | null> = {};
  const provenance: Record<string, MetricProvenance> = {};
  const add = (
    name: string,
    value: unknown,
    paths: string[],
    kind: "count" | "ratio" | "nonnegative" | "signed" = "nonnegative",
    normalization = "Native reported measurement; no cross-suite pooling"
  ) => {
    if (
      value !== null &&
      (typeof value !== "number" ||
        !Number.isFinite(value) ||
        (value < 0 && kind !== "signed") ||
        (kind === "ratio" && value > 1) ||
        (kind === "count" && !Number.isInteger(value)))
    )
      throw new Error(`Invalid native metric ${name}`);
    metrics[name] = value as number | null;
    provenance[name] = {
      source_file: sourceFile,
      json_paths: paths,
      normalization
    };
  };
  const field = (
    name: string,
    key: string,
    kind: "count" | "ratio" | "nonnegative" = "ratio"
  ) => {
    if (key in report) add(name, report[key], [`$.${key}`], kind);
  };
  const passCounts = (runs: JsonObject[], path: string) => {
    if (runs.some((run) => typeof run.passed !== "boolean"))
      throw new Error("Missing boolean pass result");
    const passed = runs.filter((run) => run.passed).length;
    add(
      "sample_count",
      runs.length,
      [path],
      "count",
      "Number of native observations, including failures; not independent sample count"
    );
    add("passed_count", passed, [`${path}[*].passed`], "count");
    add("failed_count", runs.length - passed, [`${path}[*].passed`], "count");
    add(
      "pass_rate",
      runs.length ? passed / runs.length : null,
      [`${path}[*].passed`],
      "ratio",
      "Passed observations / all observations; empty denominator is unavailable"
    );
  };

  if (suite === "general-memory") {
    passCounts(rows(report.results), "$.results");
    const totals = object(report.totals);
    add("total_latency_ms", totals.latencyMs, ["$.totals.latencyMs"]);
    // costUsd is a fixed placeholder in this deterministic runner, not a measurement.
  } else if (
    [
      "tool-choice",
      "retrieval-success",
      "worker-json",
      "curated-memory-intake",
      "lcm-summary-generation"
    ].includes(suite)
  ) {
    const runs = rows(report.runs);
    add(
      "sample_count",
      runs.length,
      ["$.runs"],
      "count",
      "Number of native observations, including failures; not independent sample count"
    );
    add("total_score", report.totalScore, ["$.totalScore"], "signed");
    add("max_score", report.maxScore, ["$.maxScore"]);
    if ((report.totalScore as number) > (report.maxScore as number))
      throw new Error("Native score exceeds maximum");
    add(
      "score_ratio",
      runs.length && (report.maxScore as number) > 0
        ? (report.totalScore as number) / (report.maxScore as number)
        : null,
      ["$.totalScore", "$.maxScore", "$.runs"],
      "signed",
      "Native weighted total score / maximum score; empty denominator is unavailable"
    );
    const fields: Record<string, string> = {
      memory_call_rate: "memoryCallRate",
      answer_correct_rate: "answerCorrectRate",
      evidence_relevant_rate: "evidenceRelevantRate",
      irrelevant_evidence_leak_rate: "irrelevantEvidenceLeakRate",
      lexical_use_rate: "lexicalUseRate",
      valid_json_rate: "validJsonRate",
      proposal_decision_accuracy: "proposalDecisionAccuracy",
      proposal_call_rate: "proposalCallRate"
    };
    for (const [name, key] of Object.entries(fields))
      if (key in report)
        add(
          name,
          runs.length ? report[key] : null,
          [`$.${key}`, "$.runs"],
          "ratio"
        );
    field("disclosure_count", "disclosureCount", "count");
    field("critical_failure_count", "criticalFailureCount", "count");
    if (suite === "lcm-summary-generation") passCounts(runs, "$.runs");
  } else if (suite === "memory-delivery") {
    passCounts(rows(report.runs), "$.runs");
  } else if (suite === "async-recall") {
    const runs = rows(report.runs);
    passCounts(runs, "$.runs");
    const advisory = runs.map((run) => object(run.advisory));
    for (const item of advisory)
      if (
        typeof item.score !== "number" ||
        typeof item.maxScore !== "number" ||
        !Number.isFinite(item.score) ||
        !Number.isFinite(item.maxScore) ||
        item.score < 0 ||
        item.maxScore <= 0 ||
        item.score > item.maxScore
      )
        throw new Error("Invalid native advisory score");
    const total = advisory.reduce(
      (sum, item) => sum + (item.score as number),
      0
    );
    const maximum = advisory.reduce(
      (sum, item) => sum + (item.maxScore as number),
      0
    );
    add(
      "advisory_score_ratio",
      maximum ? total / maximum : null,
      ["$.runs[*].advisory.score", "$.runs[*].advisory.maxScore"],
      "ratio",
      "Advisory score / advisory maximum; separate from required protocol pass rate"
    );
  } else if (suite === "retrieval-arena") {
    const boards = object(report.leaderboards);
    for (const [layer, entries] of Object.entries(boards)) {
      for (const [index, entry] of rows(entries).entries()) {
        if (typeof entry.armId !== "string")
          throw new Error("Missing Arena arm identity");
        const prefix = `arena.${encodeURIComponent(layer)}.${encodeURIComponent(entry.armId)}`;
        const path = `$.leaderboards.${layer}[${index}]`;
        for (const key of [
          "completedRuns",
          "failedRuns",
          "skippedRuns",
          "repeatedRunCaseCount",
          "repeatedRunSampleCount"
        ])
          add(`${prefix}.${key}`, entry[key], [`${path}.${key}`], "count");
        for (const key of [
          "meanNdcg",
          "meanEvidenceGroupRecall",
          "meanSemanticScore",
          "meanCorrectness"
        ])
          add(`${prefix}.${key}`, entry[key], [`${path}.${key}`], "ratio");
        for (const key of [
          "meanCostUsd",
          "meanWallTimeMs",
          "standardDeviationNdcg"
        ])
          add(`${prefix}.${key}`, entry[key], [`${path}.${key}`]);
      }
    }
  } else if (suite === "experience-replay") {
    const attempts = rows(report.attempts);
    const conditions = new Set(attempts.map((attempt) => attempt.condition));
    for (const condition of conditions) {
      if (typeof condition !== "string")
        throw new Error("Missing replay condition identity");
      const group = attempts.filter(
        (attempt) => attempt.condition === condition
      );
      const prefix = `replay.${encodeURIComponent(condition)}`;
      const paths = [`$.attempts[condition=${JSON.stringify(condition)}]`];
      const known = group.filter((attempt) => attempt.reward !== null);
      add(`${prefix}.attempt_count`, group.length, paths, "count");
      add(
        `${prefix}.missing_reward_count`,
        group.length - known.length,
        paths,
        "count"
      );
      add(
        `${prefix}.failure_count`,
        group.filter(
          (attempt) =>
            attempt.reward === null || attempt.failureCategory != null
        ).length,
        paths,
        "count"
      );
      for (const attempt of known)
        if (
          typeof attempt.reward !== "number" ||
          !Number.isFinite(attempt.reward) ||
          attempt.reward < 0 ||
          attempt.reward > 1
        )
          throw new Error("Invalid replay reward");
      add(
        `${prefix}.observed_mean_reward`,
        known.length
          ? known.reduce((sum, item) => sum + (item.reward as number), 0) /
              known.length
          : null,
        paths,
        "ratio",
        "Mean of observed rewards within one native condition; missing rewards remain separately counted, no imputation or causal claim"
      );
    }
  } else {
    return {
      metrics: {},
      reason: `No metric adapter for ${suite}; native artifacts retained`
    };
  }
  if (suite === "tool-choice" || suite === "async-recall") {
    const usage = normalizeTerminalUsage(suite, report, sourceFile);
    Object.assign(metrics, usage.metrics);
    Object.assign(provenance, usage.metric_provenance);
  }
  return {
    metrics,
    metric_provenance: provenance,
    ...(Object.keys(metrics).length
      ? {}
      : { reason: "Native report has no measurable observations" })
  };
}

const option = (args: string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0
    ? args[index + 1]
    : args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
};

export async function extractJobMetrics(
  job: BenchmarkJob,
  runDirectory: string
): Promise<ExtractedMetrics> {
  const args = job.command.args;
  let file = option(args, "--out") ?? option(args, "--output");
  if (job.suite === "experience-replay") {
    const run = option(args, "--run");
    file = run ? join(run, "report", "summary.json") : undefined;
    const config = option(args, "--config");
    if (!file && config && args.includes("run")) {
      try {
        const parsed = object(
          JSON.parse(await readFile(resolve(job.command.cwd, config), "utf8"))
        );
        if (typeof parsed.output_dir === "string")
          file = join(parsed.output_dir, "report", "summary.json");
      } catch (error) {
        return {
          metrics: {},
          reason: `Cannot locate replay report from configuration: ${error instanceof Error ? error.message : String(error)}`
        };
      }
    }
  }
  if (!file)
    return {
      metrics: {},
      reason:
        "No explicit native metric report path; exit status is not a score"
    };
  const source = resolve(job.command.cwd || runDirectory, file);
  try {
    return normalizeNativeMetrics(
      job.suite,
      JSON.parse(await readFile(source, "utf8")),
      source
    );
  } catch (error) {
    return {
      metrics: {},
      reason: `Native metrics unavailable (${source}): ${error instanceof Error ? error.message : String(error)}`
    };
  }
}
