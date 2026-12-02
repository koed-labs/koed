import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  readHistoricalIngestionProgressRecord,
  type HistoricalIngestionProgressRecord
} from "@koed-labs/shared";

const STATE_VERSION = 1;

export interface HistoricalCandidateSelection {
  aiClient: string;
  candidateId: string;
  frontierOffset: number;
  frontierLine: number;
  latestActivityAt: string;
  artifactId?: string;
  adapterState?: Record<string, unknown>;
  terminalState?: "completed" | "skipped";
}

export interface HistoricalProviderBatchResult {
  state: "progress" | "source_exhausted" | "waiting" | "completed" | "skipped";
  selection: HistoricalCandidateSelection;
  runId?: string;
  // Reported without stopping the pass, so one conflicted source cannot block
  // later sources.
  diagnosticCode?: string;
}

export interface HistoricalProviderAdapter<Candidate> {
  readonly aiClient: string;
  discoverCandidates?(
    candidateIds?: readonly string[]
  ): Promise<readonly Candidate[]>;
  candidateId(candidate: Candidate): string;
  selectCandidates(
    candidates: readonly Candidate[],
    now: Date
  ): HistoricalCandidateSelection[];
  processNextBatch(input: {
    candidate?: Candidate;
    selection: HistoricalCandidateSelection;
    runId?: string;
  }): Promise<HistoricalProviderBatchResult>;
  completeRun?(runId: string): Promise<void>;
}

export interface HistoricalBatchScheduler {
  runExclusive<Result>(operation: () => Promise<Result>): Promise<Result>;
}

export const createHistoricalBatchScheduler = (): HistoricalBatchScheduler => {
  let tail = Promise.resolve();
  return {
    async runExclusive<Result>(operation: () => Promise<Result>) {
      const predecessor = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await predecessor;
      try {
        return await operation();
      } finally {
        release();
      }
    }
  };
};

export interface HistoricalIngestionCoordinatorState {
  version: number;
  selectionScope?: string;
  selectionFrozen: boolean;
  runCompleted: boolean;
  runId?: string;
  selections: HistoricalCandidateSelection[];
  // Read by Koed status for Desktop; never used to decide what to process.
  progress?: HistoricalIngestionProgressRecord;
}

export interface HistoricalIngestionCoordinatorHandle<Candidate> {
  offerCandidates(candidates: readonly Candidate[]): void;
  selectionFor(candidateId: string): HistoricalCandidateSelection | undefined;
  snapshot(): HistoricalIngestionCoordinatorState;
  stop(): Promise<void>;
}

const emptyState = (): HistoricalIngestionCoordinatorState => ({
  version: STATE_VERSION,
  selectionFrozen: false,
  runCompleted: false,
  selections: []
});

const validSelection = (
  value: unknown
): value is HistoricalCandidateSelection => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const selection = value as Record<string, unknown>;
  return (
    typeof selection.aiClient === "string" &&
    typeof selection.candidateId === "string" &&
    Number.isSafeInteger(selection.frontierOffset) &&
    Number(selection.frontierOffset) >= 0 &&
    Number.isSafeInteger(selection.frontierLine) &&
    Number(selection.frontierLine) >= -1 &&
    typeof selection.latestActivityAt === "string" &&
    Number.isFinite(Date.parse(selection.latestActivityAt)) &&
    (selection.artifactId === undefined ||
      typeof selection.artifactId === "string") &&
    (selection.adapterState === undefined ||
      (typeof selection.adapterState === "object" &&
        selection.adapterState !== null &&
        !Array.isArray(selection.adapterState))) &&
    (selection.terminalState === undefined ||
      selection.terminalState === "completed" ||
      selection.terminalState === "skipped")
  );
};

const loadState = (
  statePath: string,
  selectionScope?: string
): HistoricalIngestionCoordinatorState => {
  try {
    const value = JSON.parse(readFileSync(statePath, "utf8")) as Record<
      string,
      unknown
    >;
    if (
      value.version !== STATE_VERSION ||
      value.selectionScope !== selectionScope ||
      typeof value.selectionFrozen !== "boolean" ||
      (value.runCompleted !== undefined &&
        typeof value.runCompleted !== "boolean") ||
      !Array.isArray(value.selections) ||
      !value.selections.every(validSelection) ||
      (value.runId !== undefined && typeof value.runId !== "string")
    ) {
      return emptyState();
    }
    const progress = readHistoricalIngestionProgressRecord(value.progress);
    return {
      version: STATE_VERSION,
      ...(selectionScope === undefined ? {} : { selectionScope }),
      selectionFrozen: value.selectionFrozen,
      runCompleted: value.runCompleted === true,
      ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
      selections: value.selections,
      ...(progress ? { progress } : {})
    };
  } catch {
    return emptyState();
  }
};

const persistState = (
  statePath: string,
  state: HistoricalIngestionCoordinatorState
): void => {
  mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  const temporary = `${statePath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(temporary, statePath);
};

const safeCode = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9_.:-]+$/.test(value);

// The most specific safe code for a failed pass: the error's own code, or the
// Memory API's code for a rejected request, which would otherwise be lost
// behind its readable message.
export const historicalPassErrorCode = (error: unknown): string => {
  if (error instanceof Error && safeCode(error.message)) return error.message;
  const { payload, status } = (error ?? {}) as {
    payload?: unknown;
    status?: unknown;
  };
  if (
    typeof payload === "object" &&
    payload !== null &&
    "code" in payload &&
    safeCode(payload.code)
  )
    return payload.code;
  if (typeof status === "number") return `memory_api_http_${status}`;
  return "historical_ingestion_pass_failed";
};

export const startHistoricalIngestionCoordinator = <Candidate>(input: {
  adapter: HistoricalProviderAdapter<Candidate>;
  koedHome: string;
  retryMs: number;
  discoveryRetryMs?: number;
  batchScheduler?: HistoricalBatchScheduler;
  selectionScope?: string;
  now?: () => Date;
  onError?: (code: string) => void;
}): HistoricalIngestionCoordinatorHandle<Candidate> => {
  const statePath = path.join(
    input.koedHome,
    "state",
    `${input.adapter.aiClient}-historical-ingestion.json`
  );
  let state = loadState(statePath, input.selectionScope);
  const candidates = new Map<string, Candidate>();
  let running: Promise<void> | null = null;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let requested = false;
  let discovery: Promise<void> | null = null;
  let discoveryTimer: NodeJS.Timeout | undefined;
  let completionPending = false;

  const nowIso = () => (input.now?.() ?? new Date()).toISOString();
  const save = (): void => persistState(statePath, state);
  const record = (
    update: Omit<HistoricalIngestionProgressRecord, "updatedAt">
  ): void => {
    const next = { ...state.progress, ...update, updatedAt: nowIso() };
    // Any progress ends a run of failures.
    if (update.lastProgressAt) delete next.failingSince;
    state.progress = next;
  };
  const reportError = (code: string): void => {
    const at = nowIso();
    record({
      lastErrorCode: code,
      lastErrorAt: at,
      failingSince: state.progress?.failingSince ?? at
    });
    try {
      save();
    } catch (error) {
      if (input.onError) {
        input.onError("historical_ingestion_state_persist_failed");
      } else {
        console.error("historical_ingestion_state_persist_failed", error);
      }
    }
    input.onError?.(code);
  };
  const schedule = (delayMs = 0): void => {
    if (stopped) return;
    requested = true;
    if (running || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, delayMs);
    timer.unref();
  };
  const pass = async (): Promise<boolean> => {
    if (completionPending) {
      const completed = { ...state, runCompleted: true };
      persistState(statePath, completed);
      state = completed;
      completionPending = false;
      return false;
    }
    if (state.runCompleted || state.selections.length === 0) return false;
    let progressed = false;
    let allTerminal = true;
    for (const current of state.selections) {
      if (stopped) return false;
      if (current.terminalState) continue;
      const candidate = candidates.get(current.candidateId);
      const processNextBatch = () =>
        stopped
          ? Promise.resolve(undefined)
          : input.adapter.processNextBatch({
              ...(candidate ? { candidate } : {}),
              selection: current,
              ...(state.runId ? { runId: state.runId } : {})
            });
      const result = input.batchScheduler
        ? await input.batchScheduler.runExclusive(processNextBatch)
        : await processNextBatch();
      if (!result) return false;
      const index = state.selections.findIndex(
        (selection) => selection.candidateId === current.candidateId
      );
      if (index >= 0) {
        state.selections[index] =
          result.state === "completed" || result.state === "skipped"
            ? { ...result.selection, terminalState: result.state }
            : result.selection;
      }
      if (result.runId) state.runId = result.runId;
      record({
        lastBatchState: result.state,
        ...(result.state === "progress" ||
        result.state === "completed" ||
        result.state === "skipped"
          ? { lastProgressAt: nowIso() }
          : {})
      });
      if (result.diagnosticCode) input.onError?.(result.diagnosticCode);
      if (result.state === "progress") progressed = true;
      if (result.state !== "completed" && result.state !== "skipped") {
        allTerminal = false;
      }
      save();
      // Selection order is the adapter's order, newest Conversation first.
      // Exhaust (or explicitly skip) one raw range before admitting bytes from
      // the next one. Semantic finalization may finish later and remains a
      // downstream concern.
      if (result.state === "progress" || result.state === "waiting") break;
    }
    if (stopped) return false;
    if (allTerminal && state.runId && input.adapter.completeRun) {
      await input.adapter.completeRun(state.runId);
      completionPending = true;
      const completed = { ...state, runCompleted: true };
      persistState(statePath, completed);
      state = completed;
      completionPending = false;
    }
    return progressed;
  };
  const run = async (): Promise<void> => {
    if (running || stopped) return running ?? Promise.resolve();
    requested = false;
    running = (async () => {
      try {
        const progressed = await pass();
        if (progressed) requested = true;
        // A pass that ran cleanly ends a run of failures even when it had
        // nothing to import, such as while sources finish downstream.
        if (state.progress?.failingSince) {
          const progress = { ...state.progress };
          delete progress.failingSince;
          progress.recoveredAt = nowIso();
          state.progress = progress;
          save();
        }
      } catch (error) {
        // Stopping aborts work in flight; that isn't a failing pass.
        if (stopped) return;
        reportError(historicalPassErrorCode(error));
      }
    })().finally(() => {
      running = null;
      if (requested) schedule();
      else if (!stopped && !state.runCompleted && state.selections.length > 0) {
        schedule(input.retryMs);
      }
    });
    return running;
  };

  const offerCandidates = (offered: readonly Candidate[]): void => {
    if (stopped) return;
    const previousCandidates = !state.selectionFrozen
      ? new Map(candidates)
      : undefined;
    for (const candidate of offered) {
      candidates.set(input.adapter.candidateId(candidate), candidate);
    }
    if (!state.selectionFrozen) {
      const previousState = state;
      state = {
        version: STATE_VERSION,
        ...(input.selectionScope === undefined
          ? {}
          : { selectionScope: input.selectionScope }),
        selectionFrozen: true,
        runCompleted: false,
        selections: input.adapter.selectCandidates(
          [...candidates.values()],
          input.now?.() ?? new Date()
        )
      };
      record({});
      try {
        save();
      } catch (error) {
        state = previousState;
        candidates.clear();
        for (const [id, candidate] of previousCandidates ?? []) {
          candidates.set(id, candidate);
        }
        throw error;
      }
    }
    schedule();
  };

  const needsCandidateDiscovery = (): boolean =>
    !state.runCompleted &&
    (!state.selectionFrozen ||
      state.selections.some(
        (selection) =>
          !selection.terminalState && !candidates.has(selection.candidateId)
      ));
  const scheduleDiscovery = (delayMs: number): void => {
    if (stopped || discoveryTimer || !needsCandidateDiscovery()) return;
    discoveryTimer = setTimeout(() => {
      discoveryTimer = undefined;
      discover();
    }, delayMs);
    discoveryTimer.unref();
  };
  const discover = (): void => {
    if (
      stopped ||
      discovery ||
      !input.adapter.discoverCandidates ||
      !needsCandidateDiscovery()
    )
      return;
    const candidateIds = state.selectionFrozen
      ? state.selections
          .filter(
            (selection) =>
              !selection.terminalState && !candidates.has(selection.candidateId)
          )
          .map((selection) => selection.candidateId)
      : undefined;
    discovery = input.adapter
      .discoverCandidates(candidateIds)
      .then(offerCandidates)
      .catch((error) => {
        if (stopped) return;
        input.onError?.(
          error instanceof Error && /^[a-z0-9_.:-]+$/.test(error.message)
            ? error.message
            : "historical_candidate_discovery_failed"
        );
      })
      .finally(() => {
        discovery = null;
        scheduleDiscovery(input.discoveryRetryMs ?? input.retryMs);
      });
  };
  discover();
  if (state.selectionFrozen && !state.runCompleted && state.selections.length) {
    schedule();
  }

  return {
    offerCandidates,
    selectionFor(candidateId) {
      const selection = state.selections.find(
        (candidate) => candidate.candidateId === candidateId
      );
      return selection ? structuredClone(selection) : undefined;
    },
    snapshot: () => structuredClone(state),
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (discoveryTimer) clearTimeout(discoveryTimer);
      await running;
    }
  };
};
