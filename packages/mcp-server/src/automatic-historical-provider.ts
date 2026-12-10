import type { HistoricalAdmissionDecision } from "@koed-labs/shared";
import { HISTORICAL_RANGE_EXCLUDED } from "@koed-labs/shared/historical-ingestion-progress";
import type {
  HistoricalCandidateSelection,
  HistoricalProviderBatchResult
} from "./historical-ingestion-coordinator.js";
import { MemoryApiClient, MemoryApiError } from "./index.js";

export const resolveAutomaticHistoricalJournalBatchBytes = (
  env: NodeJS.ProcessEnv = process.env
): number => {
  const raw = env.MEMORY_HISTORICAL_IMPORT_JOURNAL_BATCH_BYTES?.trim();
  if (!raw) return 1_048_576;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1_024 || value > 4_194_304) {
    throw new Error(
      "MEMORY_HISTORICAL_IMPORT_JOURNAL_BATCH_BYTES must be an integer from 1024 to 4194304"
    );
  }
  return value;
};

export interface AutomaticHistoricalCandidate {
  sourceSessionId: string;
  latestActivityAt: string;
  frontierOffset: number;
  frontierLine?: number;
}

export const selectHistoricalCandidates = <
  Candidate extends AutomaticHistoricalCandidate
>(input: {
  aiClient: string;
  candidates: readonly Candidate[];
  now: Date;
  adapterState(candidate: Candidate): Record<string, unknown>;
}): HistoricalCandidateSelection[] => {
  const byConversation = new Map<string, Candidate>();
  for (const candidate of input.candidates) {
    const activity = Date.parse(candidate.latestActivityAt);
    if (!Number.isFinite(activity) || activity > input.now.getTime()) {
      continue;
    }
    const existing = byConversation.get(candidate.sourceSessionId);
    if (!existing || candidate.latestActivityAt > existing.latestActivityAt) {
      byConversation.set(candidate.sourceSessionId, candidate);
    }
  }
  // Newest first: recent Conversations become recallable soonest.
  return [...byConversation.values()]
    .sort(
      (left, right) =>
        right.latestActivityAt.localeCompare(left.latestActivityAt) ||
        left.sourceSessionId.localeCompare(right.sourceSessionId)
    )
    .map((candidate) => ({
      aiClient: input.aiClient,
      candidateId: candidate.sourceSessionId,
      frontierOffset: candidate.frontierOffset,
      frontierLine: candidate.frontierLine ?? -1,
      latestActivityAt: candidate.latestActivityAt,
      adapterState: input.adapterState(candidate)
    }));
};

const objectValue = <T>(
  response: Record<string, unknown>,
  key: string,
  errorCode: string
): T => {
  const value = response[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(errorCode);
  }
  return value as T;
};

export const historicalObjectValue = objectValue;
export const HISTORICAL_CAPTURE_POLICY_EXCLUDED =
  "historical_capture_policy_excluded";

export const automaticHistoricalPolicyAdmits = async (
  client: MemoryApiClient,
  selection: HistoricalCandidateSelection,
  sessionId?: string,
  requireUniformProjectCapture = false
): Promise<boolean> => {
  const response = await client.effectiveCapturePolicy({
    ...(sessionId
      ? { sessionId }
      : typeof selection.adapterState?.projectId === "string"
        ? { projectId: selection.adapterState.projectId }
        : {}),
    threadId: selection.candidateId,
    ...(requireUniformProjectCapture
      ? { requireUniformProjectCapture: "1" }
      : {})
  });
  const policy = objectValue<Record<string, unknown>>(
    response,
    "policy",
    "historical_policy_response_missing"
  );
  return (
    policy.visibility === "personal" &&
    policy.captureState === "enabled" &&
    policy.paused !== true
  );
};

export const historicalBatchGate = async (
  client: MemoryApiClient,
  selection: HistoricalCandidateSelection,
  runId?: string,
  sessionId?: string
): Promise<HistoricalProviderBatchResult | undefined> => {
  const response = await client.effectiveCapturePolicy({
    ...(sessionId
      ? { sessionId }
      : typeof selection.adapterState?.projectId === "string"
        ? { projectId: selection.adapterState.projectId }
        : {}),
    threadId: selection.candidateId
  });
  const policy = objectValue<Record<string, unknown>>(
    response,
    "policy",
    "historical_policy_response_missing"
  );
  if (policy.captureState === "disabled" || policy.captureState === "ask") {
    return {
      state: "skipped",
      selection,
      runId,
      diagnosticCode: HISTORICAL_CAPTURE_POLICY_EXCLUDED
    };
  }
  if (
    policy.visibility !== "personal" ||
    policy.captureState !== "enabled" ||
    policy.paused === true
  ) {
    return { state: "waiting", selection, runId, waitReason: "capture_policy" };
  }
  const admission = await automaticHistoricalAdmission(client);
  if (!admission.admitted) {
    return { state: "waiting", selection, runId, waitReason: admission.reason };
  }
};

export const automaticHistoricalAdmission = async (
  client: MemoryApiClient
): Promise<HistoricalAdmissionDecision> => {
  const response = await client.historicalImportAdmission();
  if (response.admitted === true) return { admitted: true };
  const reasons = new Set([
    "no_historical_backlog",
    "api_degraded",
    "queue_degraded",
    "embedding_service_degraded",
    "capacity_profile_unavailable",
    "live_projection_pressure",
    "concurrency_cap"
  ]);
  if (
    response.admitted === false &&
    typeof response.reason === "string" &&
    reasons.has(response.reason)
  ) {
    return response as HistoricalAdmissionDecision;
  }
  throw new Error("historical_admission_response_invalid");
};

export const createAutomaticHistoricalRun = async (
  client: MemoryApiClient
): Promise<string> => {
  const run = objectValue<{ id: string }>(
    await client.createHistoricalImportRun(),
    "run",
    "historical_run_response_missing"
  );
  for (const [expectedState, state] of [
    ["discovered", "eligible"],
    ["eligible", "queued"],
    ["queued", "importing"]
  ] as const) {
    await client.transitionHistoricalImportRun(run.id, {
      expectedState,
      state
    });
  }
  return run.id;
};

export const transitionAutomaticHistoricalSource = async <
  Source extends { id: string; state: string }
>(
  client: MemoryApiClient,
  source: Source
): Promise<Source> => {
  const state =
    source.state === "discovered"
      ? "eligible"
      : source.state === "eligible"
        ? "queued"
        : source.state === "queued"
          ? "importing"
          : null;
  if (!state) return source;
  return objectValue<Source>(
    await client.transitionHistoricalImportSource(source.id, {
      expectedState: source.state,
      state
    }),
    "source",
    "historical_source_transition_response_missing"
  );
};

const errorCode = (error: unknown): string | undefined => {
  if (!(error instanceof MemoryApiError)) return undefined;
  const payload = error.payload;
  return typeof payload === "object" &&
    payload !== null &&
    "code" in payload &&
    typeof payload.code === "string"
    ? payload.code
    : undefined;
};

// The API refuses new sources once a run is closed, and completion
// reconciliation closes a run whose existing sources have all finished even
// when the coordinator still has Conversations to add. Start a new run then.
export const isHistoricalRunClosed = (error: unknown): boolean =>
  error instanceof MemoryApiError &&
  error.status === 409 &&
  errorCode(error) === "historical_import_run_not_found";

export const isHistoricalSourceFrontierConflict = (error: unknown): boolean =>
  error instanceof MemoryApiError &&
  error.status === 409 &&
  errorCode(error) === "historical_import_frontier_conflict";

export const createHistoricalSourceInOpenRun = async (
  client: MemoryApiClient,
  runId: string | undefined,
  source: Record<string, unknown>
): Promise<{ runId: string; response: Record<string, unknown> }> => {
  const attempt = async (id: string) => ({
    runId: id,
    response: await client.createHistoricalImportSource({
      ...source,
      runId: id
    })
  });
  if (!runId) return attempt(await createAutomaticHistoricalRun(client));
  try {
    return await attempt(runId);
  } catch (error) {
    if (!isHistoricalRunClosed(error)) throw error;
    return attempt(await createAutomaticHistoricalRun(client));
  }
};

export type HistoricalCompletionResult =
  | { completed: true }
  | { completed: false; diagnosticCode?: string; waitReason?: "lcm_summary" };

type HistoricalCompletionProgress = {
  semanticReady?: boolean;
  lcmComplete?: boolean;
};

// Classifies a rejected completion transition, or returns null for any other
// error. A 409 without a code comes from an API that predates the codes and
// keeps the earlier pending-completion behavior.
export const historicalCompletionOutcome = (
  error: unknown,
  progress?: HistoricalCompletionProgress
): HistoricalCompletionResult | null => {
  if (!(error instanceof MemoryApiError) || error.status !== 409) return null;
  const payload = error.payload;
  const code =
    typeof payload === "object" &&
    payload !== null &&
    "code" in payload &&
    typeof payload.code === "string"
      ? payload.code
      : undefined;
  if (code === "historical_import_transition_already_applied")
    return { completed: true };
  if (code === undefined || code === "historical_import_completion_pending")
    return {
      completed: false,
      ...(progress?.semanticReady === true && progress.lcmComplete === false
        ? { waitReason: "lcm_summary" }
        : {})
    };
  return { completed: false, diagnosticCode: code };
};

export const completeAutomaticHistoricalSource = async (
  client: MemoryApiClient,
  source: HistoricalCompletionProgress & { id: string }
): Promise<HistoricalCompletionResult> => {
  try {
    await client.transitionHistoricalImportSource(source.id, {
      expectedState: "importing",
      state: "completed"
    });
    return { completed: true };
  } catch (error) {
    const outcome = historicalCompletionOutcome(error, source);
    if (!outcome) throw error;
    return outcome;
  }
};

// The transitions commit separately. Retry from the stored source state after
// an interruption or conflict.
export const skipAutomaticHistoricalSource = async (
  client: MemoryApiClient,
  source: { id: string; state: string },
  failureReason: string
): Promise<void> => {
  if (source.state === "completed" || source.state === "skipped") return;
  if (source.state === "importing") {
    await client.transitionHistoricalImportSource(source.id, {
      expectedState: "importing",
      state: "failed",
      failureReason
    });
  }
  await client.transitionHistoricalImportSource(source.id, {
    expectedState: source.state === "importing" ? "failed" : source.state,
    state: "skipped",
    failureReason
  });
};

export const settleExcludedHistoricalSources = async (
  client: MemoryApiClient,
  runId: string,
  candidateIds: ReadonlySet<string>
): Promise<void> => {
  const run = objectValue<{ sources: unknown }>(
    await client.getHistoricalImportRecordedProgress(runId),
    "run",
    "historical_run_response_missing"
  );
  if (!Array.isArray(run.sources))
    throw new Error("historical_sources_response_missing");
  for (const value of run.sources as unknown[]) {
    if (!value || typeof value !== "object")
      throw new Error("historical_source_response_missing");
    const { id, sourceSessionId, state } = value as Record<string, unknown>;
    if (
      typeof id !== "string" ||
      typeof sourceSessionId !== "string" ||
      typeof state !== "string"
    )
      throw new Error("historical_source_response_missing");
    if (candidateIds.has(sourceSessionId))
      await skipAutomaticHistoricalSource(
        client,
        { id, state },
        HISTORICAL_RANGE_EXCLUDED
      );
  }
};

export const historicalSourceExcludedByRange = (source: {
  state: string;
  failureReason?: string | null;
}): boolean =>
  source.state === "skipped" &&
  source.failureReason === HISTORICAL_RANGE_EXCLUDED;

export const resumeHistoricalSourceExcludedByRange = async <
  Source extends { id: string; state: string; failureReason?: string | null }
>(
  client: MemoryApiClient,
  source: Source
): Promise<Source> => {
  if (!historicalSourceExcludedByRange(source)) return source;
  return objectValue<Source>(
    await client.transitionHistoricalImportSource(source.id, {
      expectedState: "skipped",
      state: "eligible"
    }),
    "source",
    "historical_source_transition_response_missing"
  );
};

export const skippedHistoricalSourceResult = (
  source: {
    runId: string;
    failureReason?: string | null;
    rawIngestedRecordCount?: number;
  },
  selection: HistoricalCandidateSelection,
  diagnosticCode = source.failureReason ?? undefined
): HistoricalProviderBatchResult => ({
  state: "skipped",
  selection,
  runId: source.runId,
  ...(diagnosticCode ? { diagnosticCode } : {}),
  ...((source.rawIngestedRecordCount ?? 0) > 0 ? { partial: true } : {})
});

export const completeAutomaticHistoricalRun = async (
  client: MemoryApiClient,
  runId: string
): Promise<void> => {
  try {
    await client.transitionHistoricalImportRun(runId, {
      expectedState: "importing",
      state: "completed"
    });
  } catch (error) {
    // Every selected source was observed as completed or skipped, so a pending
    // or applied completion is safe after a Local AI Runtime restart.
    const outcome = historicalCompletionOutcome(error);
    if (!outcome) throw error;
    if (!outcome.completed && outcome.diagnosticCode)
      throw new Error(outcome.diagnosticCode, { cause: error });
  }
};
