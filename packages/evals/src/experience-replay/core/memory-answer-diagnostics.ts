import { z } from "zod";

export const MAX_MEMORY_ANSWER_DIAGNOSTICS = 256;
export const MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS = 16;

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const errorClasses = [
  "Error",
  "TimeoutError",
  "BudgetExhaustedError",
  "ValidationError",
  "CodexAppServerError",
  "AbortError",
  "ZodError",
  "LocalAiRuntimeError"
] as const;
const errorClass = z.enum(errorClasses).nullable();
const evidenceValidationSchema = z.strictObject({
  selectionOrdinal: count,
  selectionMode: z.enum(["index", "full_identity"]),
  reason: z.enum([
    "no_match",
    "ambiguous",
    "index_out_of_range",
    "previously_observed_displaced"
  ]),
  candidateCount: count,
  distinctMatchCount: count,
  mismatchCounts: z.strictObject({
    source_type: count,
    source_id: count,
    source_chunk_index: count,
    node_id: count,
    visibility: count
  }),
  previouslyObserved: z.boolean(),
  indexIdentityChanged: z.boolean()
});
const callSchema = z
  .strictObject({
    questionStatus: z.enum(["pending", "answered", "error"]).nullable(),
    diagnosticRead: z.enum([
      "authorized",
      "legacy_plaintext",
      "not_configured",
      "denied",
      "failed"
    ]),
    diagnosticReadStatusCode: z.number().int().min(100).max(599).nullable(),
    usedFallback: z.boolean().nullable(),
    outcome: z.enum([
      "fallback",
      "found",
      "not_found",
      "insufficient",
      "pending_summary",
      "unknown"
    ]),
    failureKind: z
      .enum(["validation", "resource_limit", "retrieval", "worker"])
      .nullable(),
    searchCount: count.nullable(),
    expansionCount: count.nullable(),
    candidateCount: count.nullable(),
    attemptErrors: z
      .array(errorClass)
      .max(MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS)
      .nullable(),
    orderedErrors: z
      .array(
        z.strictObject({
          operation: z.enum(["search", "expand"]).nullable(),
          phase: z.enum(["first_pass", "worker"]).nullable(),
          errorClass
        })
      )
      .max(MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS)
      .nullable(),
    attemptErrorCount: count.nullable(),
    orderedErrorCount: count.nullable(),
    traceTruncated: z.boolean().nullable(),
    budgetReceipt: z.enum(["captured", "incomplete", "unavailable"]).optional(),
    evidenceValidationDiagnostic: evidenceValidationSchema.optional()
  })
  .superRefine((value, context) => {
    if (
      (value.outcome === "fallback") !== (value.usedFallback === true) ||
      (!["fallback", "unknown"].includes(value.outcome) &&
        (value.questionStatus !== "answered" || value.usedFallback !== false))
    )
      context.addIssue({
        code: "custom",
        message: "Invalid diagnostic outcome"
      });
  });
const diagnosticsSchema = z
  .strictObject({
    collectionState: z.enum(["complete", "incomplete", "truncated"]),
    observedCalls: count,
    persistedCalls: count,
    calls: z.array(callSchema).max(MAX_MEMORY_ANSWER_DIAGNOSTICS)
  })
  .superRefine((value, context) => {
    if (
      value.persistedCalls > value.observedCalls ||
      value.calls.length > value.persistedCalls ||
      (value.collectionState === "complete" &&
        (value.calls.length !== value.observedCalls ||
          value.calls.some(
            (call) =>
              ["not_configured", "denied", "failed"].includes(
                call.diagnosticRead
              ) ||
              call.budgetReceipt === "incomplete" ||
              call.budgetReceipt === "unavailable"
          )))
    )
      context.addIssue({
        code: "custom",
        message: "Invalid diagnostic coverage"
      });
  });

export type MemoryAnswerDiagnostics = z.infer<typeof diagnosticsSchema>;
export const parseMemoryAnswerDiagnostics = (value: unknown) =>
  diagnosticsSchema.parse(value);

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const allowed = <T extends string>(value: unknown, values: readonly T[]) =>
  typeof value === "string" && values.includes(value as T)
    ? (value as T)
    : null;
const safeCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

/** Retain only allowlisted classifications and counts, never Memory text. */
export function collectMemoryAnswerDiagnostics(
  rows: readonly unknown[],
  persistedCalls: number,
  bridgeCalls: number
): MemoryAnswerDiagnostics {
  count.parse(persistedCalls);
  count.parse(bridgeCalls);
  const observedCalls = Math.max(persistedCalls, bridgeCalls);
  const calls = rows.slice(0, MAX_MEMORY_ANSWER_DIAGNOSTICS).map((value) => {
    const row = record(value);
    if (Object.hasOwn(row, "outcome")) return callSchema.parse(row);
    const questionStatus = allowed(row.question_status, [
      "pending",
      "answered",
      "error"
    ] as const);
    const usedFallback =
      typeof row.used_fallback === "boolean" ? row.used_fallback : null;
    const memoryStatus = allowed(row.memory_status, [
      "found",
      "not_found",
      "insufficient",
      "pending_summary"
    ] as const);
    const attemptErrorCount = safeCount(row.attempt_error_count);
    const orderedErrorCount = safeCount(row.ordered_error_count);
    const attemptErrors = Array.isArray(row.attempt_errors)
      ? row.attempt_errors
          .slice(0, MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS)
          .map((value) => allowed(value, errorClasses))
      : null;
    const orderedErrors = Array.isArray(row.ordered_errors)
      ? row.ordered_errors
          .slice(0, MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS)
          .map((value) => {
            const error = record(value);
            return {
              operation: allowed(error.operation, [
                "search",
                "expand"
              ] as const),
              phase: allowed(error.phase, ["first_pass", "worker"] as const),
              errorClass: allowed(error.errorClass, errorClasses)
            };
          })
      : null;
    const evidenceValidation = evidenceValidationSchema.safeParse(
      row.evidence_validation_diagnostic
    );
    return {
      ...(evidenceValidation.success
        ? { evidenceValidationDiagnostic: evidenceValidation.data }
        : {}),
      questionStatus,
      diagnosticRead:
        allowed(row.diagnostic_read, [
          "authorized",
          "legacy_plaintext",
          "not_configured",
          "denied",
          "failed"
        ] as const) ?? "legacy_plaintext",
      diagnosticReadStatusCode:
        typeof row.diagnostic_read_status_code === "number" &&
        Number.isInteger(row.diagnostic_read_status_code) &&
        row.diagnostic_read_status_code >= 100 &&
        row.diagnostic_read_status_code <= 599
          ? row.diagnostic_read_status_code
          : null,
      usedFallback,
      outcome:
        usedFallback === true
          ? ("fallback" as const)
          : questionStatus === "answered" && usedFallback === false
            ? (memoryStatus ?? "unknown")
            : ("unknown" as const),
      failureKind: allowed(row.failure_kind, [
        "validation",
        "resource_limit",
        "retrieval",
        "worker"
      ] as const),
      searchCount: safeCount(row.search_count),
      expansionCount: safeCount(row.expansion_count),
      candidateCount: safeCount(row.candidate_count),
      attemptErrors,
      orderedErrors,
      attemptErrorCount,
      orderedErrorCount,
      ...(Object.hasOwn(row, "budget_receipt")
        ? {
            budgetReceipt:
              allowed(row.budget_receipt, [
                "captured",
                "incomplete",
                "unavailable"
              ] as const) ?? ("unavailable" as const)
          }
        : {}),
      traceTruncated:
        row.trace_truncated === true ||
        (attemptErrorCount !== null &&
          attemptErrorCount > MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS) ||
        (orderedErrorCount !== null &&
          orderedErrorCount > MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS)
          ? true
          : row.trace_truncated === false
            ? false
            : null
    };
  });
  return parseMemoryAnswerDiagnostics({
    collectionState:
      persistedCalls > MAX_MEMORY_ANSWER_DIAGNOSTICS
        ? "truncated"
        : calls.length !== observedCalls ||
            calls.some(
              (call) =>
                ["not_configured", "denied", "failed"].includes(
                  call.diagnosticRead
                ) ||
                call.budgetReceipt === "incomplete" ||
                call.budgetReceipt === "unavailable"
            )
          ? "incomplete"
          : "complete",
    observedCalls,
    persistedCalls,
    calls
  });
}

/** Hydrated payloads are projected immediately; neither Memory text nor IDs survive. */
export function projectAuthorizedMemoryAnswerQuestion(
  response: unknown,
  expected: { questionId: string; ownerUserId: string }
): MemoryAnswerDiagnostics["calls"][number] {
  const question = record(record(response).question);
  if (
    question.id !== expected.questionId ||
    question.ownerUserId !== expected.ownerUserId ||
    question.origin !== "mcp_memory_answer"
  )
    throw new Error("Authorized Memory Question diagnostic identity mismatch");
  const worker = record(question.localMemoryWorker),
    retrieval = record(question.retrieval);
  if (worker.contentEncrypted === true || retrieval.contentEncrypted === true)
    throw new Error(
      "Authorized Memory Question diagnostic payload was not hydrated"
    );
  const trace = record(retrieval.trace);
  const attempts = Array.isArray(trace.attempts)
    ? trace.attempts
        .map(record)
        .filter((attempt) => Object.hasOwn(attempt, "errorClass"))
    : null;
  const errors = Array.isArray(trace.orderedErrors)
    ? trace.orderedErrors
    : null;
  return collectMemoryAnswerDiagnostics(
    [
      {
        question_status: question.status,
        diagnostic_read: "authorized",
        used_fallback: worker.usedFallback,
        memory_status: worker.memoryStatus,
        failure_kind: worker.failureKind,
        evidence_validation_diagnostic: worker.evidenceValidationDiagnostic,
        search_count: worker.searchCount,
        expansion_count: worker.expandCount,
        candidate_count: worker.candidateCount,
        trace_truncated: trace.truncated,
        attempt_error_count: attempts?.length,
        attempt_errors: attempts
          ?.slice(0, MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS)
          .map((attempt) => attempt.errorClass),
        ordered_error_count: errors?.length,
        ordered_errors: errors?.slice(0, MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS)
      }
    ],
    1,
    1
  ).calls[0]!;
}
