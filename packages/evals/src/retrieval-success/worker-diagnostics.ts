import { createHash } from "node:crypto";
import type { MemoryAnswerWorkerResponse } from "@koed-labs/mcp-server";

const MAX_ATTEMPTS = 16;
const MAX_MESSAGE_CHARACTERS = 32_768;
const MAX_ISSUES = 12;

export interface RetrievalWorkerFailureDiagnostic {
  stage:
    | "sdk-tool-boundary"
    | "json-parse"
    | "answer-schema"
    | "schema-validation"
    | "evidence-validation"
    | "budget"
    | "timeout"
    | "cancelled"
    | "provider"
    | "unknown";
  code: string;
  classificationSource: "message-inference" | "unknown";
  /** The response preserves messages, not native exception categories or causes. */
  nativeCategory: null;
  messageSha256: string;
  messageTruncated: boolean;
  fieldPaths: string[];
  validationIssueCodes: string[];
}

export interface RetrievalWorkerTokenUsage {
  total?: Partial<
    Record<
      | "totalTokens"
      | "inputTokens"
      | "cachedInputTokens"
      | "outputTokens"
      | "reasoningOutputTokens",
      number
    >
  >;
  last?: RetrievalWorkerTokenUsage["total"];
  modelContextWindow?: number;
}

export interface RetrievalWorkerAttemptDiagnostic {
  attemptIndex?: number;
  status?: "succeeded" | "failed";
  provider?: "codex" | "claude" | "pi" | "grok-build";
  transport?:
    | "app_server"
    | "agent_sdk"
    | "pi_rpc"
    | "antigravity_cli"
    | "grok_build_cli";
  model?: string;
  modelSha256?: string;
  tokenUsage?: RetrievalWorkerTokenUsage;
  failure?: RetrievalWorkerFailureDiagnostic;
}

export interface RetrievalWorkerDiagnostics {
  schemaVersion: "koed-retrieval-worker-diagnostics-v1";
  visibility: "private";
  usedFallback: boolean;
  failure?: RetrievalWorkerFailureDiagnostic;
  attemptCount: number;
  omittedAttemptCount: number;
  attempts: RetrievalWorkerAttemptDiagnostic[];
  tokenUsage?: RetrievalWorkerTokenUsage;
}

const hash = (value: string): string =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const usage = (value: unknown): RetrievalWorkerTokenUsage | undefined => {
  const source = record(value);
  if (!source) return undefined;
  const result: RetrievalWorkerTokenUsage = {};
  for (const period of ["total", "last"] as const) {
    const values = record(source[period]);
    if (!values) continue;
    const selected: NonNullable<RetrievalWorkerTokenUsage["total"]> = {};
    for (const key of [
      "totalTokens",
      "inputTokens",
      "cachedInputTokens",
      "outputTokens",
      "reasoningOutputTokens"
    ] as const) {
      if (count(values[key])) selected[key] = values[key];
    }
    if (Object.keys(selected).length > 0) result[period] = selected;
  }
  if (count(source.modelContextWindow))
    result.modelContextWindow = source.modelContextWindow;
  return Object.keys(result).length > 0 ? result : undefined;
};

const FIELD_NAMES = new Set([
  "schema_version",
  "memory_status",
  "relevant_memory_found",
  "answer_markdown",
  "relevance_explanation",
  "evidence",
  "evidence_index",
  "source_type",
  "source_id",
  "source_chunk_index",
  "node_id",
  "visibility",
  "relevance",
  "support",
  "missing",
  "missing_evidence",
  "query",
  "queries",
  "limit",
  "searchDomain",
  "projectId",
  "recentDays",
  "sourceAfter",
  "sourceBefore",
  "lexical",
  "exact",
  "semantic",
  "entities"
]);
const ISSUE_CODES = new Set([
  "custom",
  "invalid_type",
  "invalid_literal",
  "invalid_value",
  "invalid_enum_value",
  "invalid_union",
  "invalid_union_discriminator",
  "invalid_string",
  "invalid_format",
  "invalid_date",
  "invalid_intersection_types",
  "invalid_arguments",
  "invalid_return_type",
  "unrecognized_keys",
  "too_small",
  "too_big",
  "not_multiple_of",
  "not_finite"
]);

// Parse only bounded structured issues; never retain issue messages or input values.
const validationIssues = (
  message: string
): { fieldPaths: string[]; validationIssueCodes: string[] } => {
  const fieldPaths = new Set<string>();
  const codes = new Set<string>();
  const start = message.indexOf("[");
  if (start >= 0) {
    try {
      const parsed: unknown = JSON.parse(message.slice(start));
      if (Array.isArray(parsed)) {
        for (const issue of parsed.slice(0, MAX_ISSUES)) {
          const item = record(issue);
          if (
            !item ||
            typeof item.code !== "string" ||
            !ISSUE_CODES.has(item.code)
          )
            continue;
          codes.add(item.code);
          if (
            Array.isArray(item.path) &&
            item.path.length <= 6 &&
            item.path.every((part) =>
              typeof part === "string"
                ? FIELD_NAMES.has(part)
                : count(part) && part <= 10_000
            )
          ) {
            fieldPaths.add(item.path.length ? item.path.join(".") : "$root");
          }
        }
      }
    } catch {
      // A non-JSON message does not provide trustworthy structured field paths.
    }
  }
  return { fieldPaths: [...fieldPaths], validationIssueCodes: [...codes] };
};

const failure = (
  value: unknown
): RetrievalWorkerFailureDiagnostic | undefined => {
  if (typeof value !== "string" || !value) return undefined;
  const message = value.slice(0, MAX_MESSAGE_CHARACTERS);
  const issues = validationIssues(message);
  let stage: RetrievalWorkerFailureDiagnostic["stage"] = "unknown";
  let code = "UNKNOWN_WORKER_FAILURE";
  const classify = (
    next: RetrievalWorkerFailureDiagnostic["stage"],
    nextCode: string
  ) => {
    stage = next;
    code = nextCode;
  };
  if (
    /MCP error[: ]+-32602|tool (?:input |argument )?validation (?:failed|error)|invalid (?:tool arguments|tool input)/i.test(
      message
    )
  ) {
    classify("sdk-tool-boundary", "TOOL_INPUT_VALIDATION_FAILED");
  } else if (
    /Unexpected (?:token|end).*JSON|(?:not valid|invalid) JSON|Expected (?:property name|double-quoted property name|',' or '}').*JSON/i.test(
      message
    )
  ) {
    classify("json-parse", "ANSWER_JSON_PARSE_FAILED");
  } else if (
    /resolvable supporting evidence|unsupported evidence|found requires relevant_memory_found|not_found requires relevant_memory_found|Evidence selection requires evidence_index|Insufficient answers must identify missing evidence|without inspecting evidence|without using Koed RAG tools|not_found after retrieval failures|not_found before inspecting scan-positive stages/.test(
      message
    )
  ) {
    classify("evidence-validation", "ANSWER_EVIDENCE_VALIDATION_FAILED");
  } else if (
    issues.validationIssueCodes.length > 0 ||
    /\bZodError\b/.test(message)
  ) {
    classify(
      message.includes("Structured answer validation failed:")
        ? "answer-schema"
        : "schema-validation",
      "SCHEMA_VALIDATION_FAILED"
    );
  } else if (/Structured answer validation failed:/.test(message)) {
    classify("answer-schema", "STRUCTURED_ANSWER_VALIDATION_FAILED");
  } else if (
    /Claude Agent SDK timed out after \d+ms|Memory answer wall-time budget exhausted/.test(
      message
    )
  ) {
    classify("timeout", "WORKER_TIMEOUT");
  } else if (
    /Memory answer .*budget exhausted|Memory answer validation feedback exceeds prompt-token budget/.test(
      message
    )
  ) {
    classify("budget", "WORKER_BUDGET_EXHAUSTED");
  } else if (/Memory answer request was cancelled/.test(message)) {
    classify("cancelled", "WORKER_CANCELLED");
  } else if (/Claude Agent SDK memory answer failed/.test(message)) {
    classify("provider", "SDK_EXECUTION_FAILED");
  }
  return {
    stage,
    code,
    classificationSource: stage === "unknown" ? "unknown" : "message-inference",
    nativeCategory: null,
    messageSha256: hash(message),
    messageTruncated: value.length > MAX_MESSAGE_CHARACTERS,
    ...issues
  };
};

const modelMetadata = (
  value: unknown
): Pick<RetrievalWorkerAttemptDiagnostic, "model" | "modelSha256"> => {
  if (typeof value !== "string" || !value) return {};
  const bounded = value.slice(0, 256);
  // Model metadata is not a free-text channel for credentials or local paths.
  return /^(?:claude-(?:haiku|sonnet|opus)-(?:[0-9]+(?:-[0-9]+)?)(?:-[0-9]{8})?|claude-[0-9]+-[0-9]+-(?:haiku|sonnet|opus)(?:-[0-9]{8})?|gpt-[0-9]+(?:\.[0-9]+)?(?:-(?:mini|nano|codex|pro))*|o[134](?:-mini)?)$/.test(
    bounded
  ) && value.length <= 128
    ? { model: value }
    : { modelSha256: hash(bounded) };
};

export const collectRetrievalWorkerDiagnostics = (
  answer: MemoryAnswerWorkerResponse
): RetrievalWorkerDiagnostics | undefined => {
  const worker = answer.localMemoryWorker;
  const executions = Array.isArray(worker.appServerExecutions)
    ? worker.appServerExecutions
    : [];
  const workerFailure = failure(worker.errorMessage);
  const tokenUsage = usage(worker.tokenUsage);
  if (
    !worker.usedFallback &&
    !workerFailure &&
    !executions.length &&
    !tokenUsage
  )
    return undefined;
  const attempts = executions
    .slice(0, MAX_ATTEMPTS)
    .map((execution): RetrievalWorkerAttemptDiagnostic => ({
      ...(count(execution.attemptIndex)
        ? { attemptIndex: execution.attemptIndex }
        : {}),
      ...(["succeeded", "failed"].includes(execution.status ?? "")
        ? { status: execution.status }
        : {}),
      ...(["codex", "claude", "pi", "grok-build"].includes(
        execution.provider ?? ""
      )
        ? {
            provider:
              execution.provider as RetrievalWorkerAttemptDiagnostic["provider"]
          }
        : {}),
      ...([
        "app_server",
        "agent_sdk",
        "pi_rpc",
        "antigravity_cli",
        "grok_build_cli"
      ].includes(execution.transport ?? "")
        ? { transport: execution.transport }
        : {}),
      ...modelMetadata(execution.model),
      ...(usage(execution.tokenUsage)
        ? { tokenUsage: usage(execution.tokenUsage) }
        : {}),
      ...(failure(execution.errorMessage)
        ? { failure: failure(execution.errorMessage) }
        : {})
    }));
  return {
    schemaVersion: "koed-retrieval-worker-diagnostics-v1",
    visibility: "private",
    usedFallback: worker.usedFallback,
    ...(workerFailure ? { failure: workerFailure } : {}),
    attemptCount: executions.length,
    omittedAttemptCount: Math.max(0, executions.length - MAX_ATTEMPTS),
    attempts,
    ...(tokenUsage ? { tokenUsage } : {})
  };
};
