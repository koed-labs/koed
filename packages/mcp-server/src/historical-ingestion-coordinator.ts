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
  conversationActivityAt?: string;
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
    candidateIds?: readonly string[],
    onDiagnostic?: (code: string) => void
  ): Promise<readonly Candidate[]>;
  candidateId(candidate: Candidate): string;
  selectCandidates(
    candidates: readonly Candidate[],
    now: Date
  ): HistoricalCandidateSelection[];
  restoreSelections?(
    selections: HistoricalCandidateSelection[]
  ): HistoricalCandidateSelection[];
  rediscoverSkippedSelection?(
    selections: readonly HistoricalCandidateSelection[]
  ): boolean;
  processNextBatch(input: {
    candidate?: Candidate;
    selection: HistoricalCandidateSelection;
    runId?: string;
  }): Promise<HistoricalProviderBatchResult>;
  completeRun?(runId: string): Promise<void>;
}

export interface HistoricalBatchScheduler {
  waitForDiscovery?(): () => void;
  runExclusive<Result>(
    operation: () => Promise<Result>,
    options?: { activityAt: string; signal: AbortSignal }
  ): Promise<Result>;
}

export const createHistoricalBatchScheduler = (
  discoveryWaitMs = 1_000
): HistoricalBatchScheduler => {
  const queue: Array<{ activity: number; run: () => Promise<void> }> = [];
  let discovering = 0;
  let discoveryWindowClosed = false;
  let discoveryTimer: NodeJS.Timeout | undefined;
  let scheduled = false;
  let active = false;

  const schedule = (): void => {
    if (active || scheduled || queue.length === 0) return;
    if (!discoveryWindowClosed && discovering > 0) {
      discoveryTimer ??= setTimeout(() => {
        discoveryTimer = undefined;
        discoveryWindowClosed = true;
        schedule();
      }, discoveryWaitMs);
      return;
    }
    if (discoveryTimer) {
      clearTimeout(discoveryTimer);
      discoveryTimer = undefined;
    }
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (!discoveryWindowClosed && discovering > 0) {
        schedule();
        return;
      }
      // Give the provider that just yielded time to submit its next batch.
      queue.sort((left, right) => right.activity - left.activity);
      const next = queue.shift();
      if (!next) return;
      discoveryWindowClosed = true;
      active = true;
      void next.run().finally(() => {
        active = false;
        schedule();
      });
    });
  };

  return {
    waitForDiscovery() {
      discovering += 1;
      let ready = false;
      return () => {
        if (ready) return;
        ready = true;
        discovering -= 1;
        schedule();
      };
    },
    runExclusive<Result>(
      operation: () => Promise<Result>,
      options?: { activityAt: string; signal: AbortSignal }
    ) {
      const signal = options?.signal;
      return new Promise<Result>((resolve, reject) => {
        const cancel = () => {
          const index = queue.indexOf(batch);
          if (index >= 0) queue.splice(index, 1);
          reject(new Error("historical_batch_cancelled"));
        };
        const batch = {
          activity: Date.parse(options?.activityAt ?? "") || 0,
          run() {
            signal?.removeEventListener("abort", cancel);
            return Promise.resolve().then(operation).then(resolve, reject);
          }
        };
        if (signal?.aborted) {
          cancel();
          return;
        }
        queue.push(batch);
        signal?.addEventListener("abort", cancel, { once: true });
        schedule();
      });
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
    (selection.conversationActivityAt === undefined ||
      (typeof selection.conversationActivityAt === "string" &&
        Number.isFinite(Date.parse(selection.conversationActivityAt)))) &&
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
  if (
    state.selectionFrozen &&
    !state.runCompleted &&
    !state.runId &&
    state.selections.every(
      (selection) => selection.terminalState === "skipped"
    ) &&
    input.adapter.rediscoverSkippedSelection?.(state.selections)
  ) {
    state = emptyState();
  }
  if (input.adapter.restoreSelections) {
    state.selections = input.adapter.restoreSelections(state.selections);
  }
  const candidates = new Map<string, Candidate>();
  let running: Promise<void> | null = null;
  let timer: NodeJS.Timeout | undefined;
  let scheduledRetry = false;
  let stopped = false;
  let requested = false;
  let discovery: Promise<void> | null = null;
  let discoverySettled = false;
  let waitingForBatch = false;
  let discoveryTimer: NodeJS.Timeout | undefined;
  let completionPending = false;
  const batchAbort = new AbortController();
  const releaseDiscoveryWait =
    !state.runCompleted &&
    (!state.selectionFrozen ||
      state.selections.some((item) => !item.terminalState))
      ? input.batchScheduler?.waitForDiscovery?.()
      : undefined;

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
    if (stopped || state.runCompleted) return;
    requested = true;
    if (running) return;
    if (timer) {
      if (!scheduledRetry || delayMs > 0) return;
      clearTimeout(timer);
    }
    scheduledRetry = delayMs > 0;
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, delayMs);
    timer.unref();
  };
  const finish = () => {
    const completed = { ...state, runCompleted: true };
    persistState(statePath, completed);
    state = completed;
    completionPending = false;
    if (discoveryTimer) clearTimeout(discoveryTimer);
  };
  const pass = async (): Promise<boolean> => {
    if (completionPending) {
      finish();
      return false;
    }
    if (state.runCompleted || !state.selectionFrozen) return false;
    let progressed = false;
    let allTerminal = true;
    for (let position = 0; position < state.selections.length;) {
      if (stopped) return false;
      const current = state.selections[position]!;
      if (current.terminalState) {
        position += 1;
        continue;
      }
      const processNextBatch = () => {
        waitingForBatch = false;
        if (stopped) return Promise.resolve(undefined);
        const candidate = candidates.get(current.candidateId);
        return input.adapter.processNextBatch({
          ...(candidate ? { candidate } : {}),
          selection: current,
          ...(state.runId ? { runId: state.runId } : {})
        });
      };
      if (discoverySettled || candidates.has(current.candidateId)) {
        releaseDiscoveryWait?.();
      }
      waitingForBatch = !!input.batchScheduler;
      const result = input.batchScheduler
        ? await input.batchScheduler.runExclusive(processNextBatch, {
            activityAt:
              current.conversationActivityAt ?? current.latestActivityAt,
            signal: batchAbort.signal
          })
        : await processNextBatch();
      if (!result) return false;
      const batchState = result.state;
      const terminal = batchState === "completed" || batchState === "skipped";
      state.selections[position] = terminal
        ? { ...result.selection, terminalState: batchState }
        : result.selection;
      if (result.runId) state.runId = result.runId;
      record({
        lastBatchState: result.state,
        ...(result.state === "progress" || terminal
          ? { lastProgressAt: nowIso() }
          : {})
      });
      if (result.diagnosticCode) input.onError?.(result.diagnosticCode);
      if (result.state === "progress") progressed = true;
      save();
      if (result.state === "progress" && input.batchScheduler) continue;
      allTerminal &&= terminal;
      // Selection order is the adapter's order, newest Conversation first.
      // Exhaust (or explicitly skip) one raw range before admitting bytes from
      // the next one. Semantic finalization may finish later and remains a
      // downstream concern.
      if (result.state === "progress" || result.state === "waiting") break;
      position += 1;
    }
    if (stopped) return false;
    if (allTerminal) {
      if (state.runId && input.adapter.completeRun)
        await input.adapter.completeRun(state.runId);
      completionPending = true;
      finish();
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
      else if (!stopped && !state.runCompleted && state.selectionFrozen) {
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
    discoverySettled = true;
    if (
      waitingForBatch ||
      !state.selections.some((selection) => !selection.terminalState)
    ) {
      releaseDiscoveryWait?.();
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
      .discoverCandidates(candidateIds, input.onError)
      .then(offerCandidates)
      .catch((error) => {
        if (stopped) return;
        if (state.selectionFrozen) {
          discoverySettled = true;
          if (waitingForBatch) releaseDiscoveryWait?.();
        }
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
  if (state.selectionFrozen && !state.runCompleted) {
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
      releaseDiscoveryWait?.();
      batchAbort.abort();
      if (timer) clearTimeout(timer);
      if (discoveryTimer) clearTimeout(discoveryTimer);
      await running;
    }
  };
};
