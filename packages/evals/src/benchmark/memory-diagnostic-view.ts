type RecordValue = Record<string, unknown>;
const isRecord = (value: unknown): value is RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const record = (value: unknown): RecordValue => (isRecord(value) ? value : {});
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
const flag = (value: unknown): boolean | null =>
  typeof value === "boolean" ? value : null;
const allowed = <T extends string>(value: unknown, values: readonly T[]) =>
  typeof value === "string" && values.includes(value as T)
    ? (value as T)
    : null;
const statuses = [
  "found",
  "not_found",
  "insufficient",
  "pending_summary"
] as const;
const budgetKeys = [
  "wallTimeMs",
  "searches",
  "expansions",
  "candidates",
  "evidenceItems",
  "evidenceTokens",
  "promptTokens",
  "attempts"
] as const;
const budgetKinds = [
  "wall_time",
  "searches",
  "expansions",
  "attempts",
  "candidates",
  "evidence_items",
  "evidence_tokens",
  "prompt_tokens"
] as const;
const budgetCounts = (value: unknown) => {
  const source = record(value);
  return Object.fromEntries(
    budgetKeys.map((key) => [key, count(source[key])])
  ) as Record<(typeof budgetKeys)[number], number | null>;
};

export interface MemoryDiagnosticCoverage {
  /** Explicit save/export metadata supplied by the caller, not inferred from prose. */
  snapshotTruncated?: boolean;
  searchesTruncated?: boolean;
  evidenceTruncated?: boolean;
}

/** Report-only projection of saved diagnostics. No Memory text or source IDs survive. */
export function memoryDiagnosticView(
  input: unknown,
  coverage: MemoryDiagnosticCoverage = {}
) {
  const row = record(input);
  const memory = Object.hasOwn(row, "memory") ? record(row.memory) : row;
  const diagnostics = Object.hasOwn(memory, "diagnostics")
    ? record(memory.diagnostics)
    : memory;
  const worker = record(diagnostics.localMemoryWorker);
  const bundle = record(diagnostics.evidenceBundle);
  const retrieval = record(bundle.retrieval);
  const trace = record(retrieval.trace);
  const snapshotTruncated =
    coverage.snapshotTruncated === true ||
    row.truncated === true ||
    memory.truncated === true ||
    diagnostics.truncated === true;
  const searchesTruncated =
    coverage.searchesTruncated === true ||
    retrieval.searchesTruncated === true ||
    (Array.isArray(retrieval.searches) && retrieval.searches.length > 50);
  const evidenceTruncated =
    coverage.evidenceTruncated === true || bundle.evidenceTruncated === true;
  const searches = Array.isArray(retrieval.searches)
    ? retrieval.searches
    : null;
  const hitCounts =
    searches?.slice(0, 50).map((search) => count(record(search).hitCount)) ??
    null;
  const knownHitCounts = hitCounts?.filter((value) => value !== null) ?? [];
  const observedSum = knownHitCounts.reduce((sum, value) => sum + value, 0);
  const expectedSearchCount = count(worker.searchCount);
  const searchesIncomplete =
    snapshotTruncated ||
    searchesTruncated ||
    retrieval.truncated === true ||
    trace.truncated === true ||
    (searches !== null &&
      expectedSearchCount !== null &&
      searches.length !== expectedSearchCount) ||
    (hitCounts !== null && hitCounts.some((value) => value === null));
  const completeness: "complete" | "incomplete" | "unknown" = searchesIncomplete
    ? "incomplete"
    : searches !== null && expectedSearchCount !== null
      ? "complete"
      : "unknown";
  const evidence = Array.isArray(bundle.evidence) ? bundle.evidence : null;
  const evidenceHasTruncationMarker = evidence?.some(
    (item) => record(item).truncated === true
  );
  const evidenceHasMalformedEntry = evidence?.some((item) => !isRecord(item));
  const budgets = record(trace.budgets);
  const expansions = Array.isArray(retrieval.expansions)
    ? retrieval.expansions
    : null;
  const expansionRecords =
    expansions?.slice(0, 50).map((value, index) => ({
      ordinal: index + 1,
      deliveredSourceCount: count(record(value).sourceItemCount),
      omittedSourceCount: count(record(value).omittedSourceCount)
    })) ?? null;
  const expectedExpansionCount = count(worker.expandCount);
  const expansionsIncomplete =
    snapshotTruncated ||
    trace.truncated === true ||
    retrieval.truncated === true ||
    (expansions?.length ?? 0) > 50 ||
    (expansions !== null &&
      expectedExpansionCount !== null &&
      expansions.length !== expectedExpansionCount) ||
    expansionRecords?.some(
      (entry) =>
        entry.deliveredSourceCount === null || entry.omittedSourceCount === null
    );
  const budgetGroups = [
    budgets.configured,
    budgets.consumed,
    budgets.remaining
  ].map(budgetCounts);
  const budgetKindsValid =
    Array.isArray(budgets.exhausted) &&
    budgets.exhausted.length <= budgetKinds.length &&
    budgets.exhausted.every((value) => allowed(value, budgetKinds) !== null);
  const structured = record(
    memory.structuredAnswer ?? diagnostics.structuredAnswer
  );
  return {
    searches: {
      observedSearchCount: searches?.length ?? null,
      expectedSearchCount,
      returnedHitCounts: hitCounts,
      // Occurrences may repeat across searches and do not imply relevance or retention.
      observedReturnedHitOccurrences:
        hitCounts !== null &&
        (hitCounts.length === 0 || knownHitCounts.length > 0) &&
        Number.isSafeInteger(observedSum)
          ? observedSum
          : null,
      completeness
    },
    retainedCandidateCount: count(worker.candidateCount),
    observedFinalEvidenceCount:
      evidence?.filter((item) => isRecord(item) && item.truncated !== true)
        .length ?? null,
    selectedFinalEvidenceCount:
      evidence !== null &&
      !snapshotTruncated &&
      !evidenceTruncated &&
      bundle.truncated !== true &&
      !evidenceHasTruncationMarker &&
      !evidenceHasMalformedEntry
        ? evidence.length
        : null,
    memoryStatus: allowed(worker.memoryStatus, statuses),
    structuredMemoryStatus: allowed(structured.memory_status, statuses),
    failureKind: allowed(worker.failureKind, [
      "validation",
      "resource_limit",
      "retrieval",
      "worker"
    ] as const),
    usedFallback: flag(worker.usedFallback),
    traceTruncated: flag(trace.truncated),
    snapshotTruncated,
    expansions: {
      observedExpansionCount: expansions?.length ?? null,
      expectedExpansionCount,
      records: expansionRecords,
      recordsTruncated: expansions !== null && expansions.length > 50,
      completeness: expansionsIncomplete
        ? "incomplete"
        : expansions !== null && expectedExpansionCount !== null
          ? "complete"
          : "unknown"
    },
    budgetCompleteness: !Object.hasOwn(trace, "budgets")
      ? "unknown"
      : snapshotTruncated ||
          trace.truncated === true ||
          !budgetKindsValid ||
          budgetGroups.some((group) =>
            Object.values(group).some((value) => value === null)
          )
        ? "incomplete"
        : "complete",
    // Existing ledger fields retain their source meaning; exhausted is not a stop cause.
    budgets: Object.hasOwn(trace, "budgets")
      ? {
          configured: budgetCounts(budgets.configured),
          consumed: budgetCounts(budgets.consumed),
          remaining: budgetCounts(budgets.remaining),
          exhausted: Array.isArray(budgets.exhausted)
            ? budgets.exhausted
                .slice(0, budgetKinds.length)
                .flatMap((value) => {
                  const kind = allowed(value, budgetKinds);
                  return kind === null ? [] : [kind];
                })
            : null
        }
      : null
  };
}

export type MemoryDiagnosticView = ReturnType<typeof memoryDiagnosticView>;
