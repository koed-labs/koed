import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AUTOMATIC_HISTORICAL_WINDOW_DAYS,
  historicalConversationFamilies,
  inheritedHistoryLookback,
  HISTORICAL_INVENTORY_DISCOVERY,
  readHistoricalIngestionProgressRecord,
  type HistoricalIngestionProgressRecord
} from "@koed-labs/shared";

import {
  historicalWindowStateSchema,
  readHistoricalWindowConfig,
  scheduleHistoricalPages,
  type HistoricalWindowConfig,
  type HistoricalWindowState
} from "./historical-ingestion-windows.js";

const STATE_VERSION = 2;

export interface HistoricalCandidateSelection {
  aiClient: string;
  candidateId: string;
  frontierOffset: number;
  frontierLine: number;
  latestActivityAt: string;
  conversationActivityAt?: string;
  artifactId?: string;
  adapterState?: Record<string, unknown>;
  rawExhausted?: boolean;
  terminalReason?: string;
  legacySkipped?: true;
  terminalPartial?: boolean;
  terminalState?: "completed" | "skipped";
  historicalPrefixChecked?: true;
}

export interface HistoricalProviderBatchResult {
  state: "progress" | "source_exhausted" | "waiting" | "completed" | "skipped";
  selection: HistoricalCandidateSelection;
  runId?: string;
  // Reported without stopping the pass, so one conflicted source cannot block
  // later sources.
  diagnosticCode?: string;
  partial?: boolean;
  waitReason?: string;
}

export interface HistoricalProviderAdapter<Candidate> {
  readonly aiClient: string;
  legacyActivationAt?(koedHome: string): string | undefined;
  discoverCandidates?(
    candidateIds?: readonly string[],
    onDiagnostic?: (code: string) => void,
    anchorAt?: string
  ): Promise<readonly Candidate[]>;
  candidateId(candidate: Candidate): string;
  matchesFrozenSource?(
    candidate: Candidate,
    selection: HistoricalCandidateSelection
  ): boolean;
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
  retryLegacyHistoricalPrefix?(
    selection: HistoricalCandidateSelection
  ): boolean;
  // Can this adapter recover a completed receipt from the previous checkpoint
  // even if the local transcript has disappeared?
  canReplayCompletion?(
    previous: HistoricalCandidateSelection,
    completed: HistoricalCandidateSelection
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
  fullInventory?: true;
  historicalPrefixesChecked?: true;
  history?: HistoricalWindowState;
  selectionFrozen: boolean;
  runCompleted: boolean;
  runId?: string;
  selections: HistoricalCandidateSelection[];
  unresolvedCandidateIds?: string[];
  // Read by Koed status for Desktop; never used to decide what to process.
  progress?: HistoricalIngestionProgressRecord;
}

export interface HistoricalIngestionCoordinatorHandle<Candidate> {
  offerCandidates(
    candidates: readonly Candidate[],
    inventoryComplete?: boolean,
    unresolvedCandidateIds?: readonly string[]
  ): void;
  selectionFor(candidateId: string): HistoricalCandidateSelection | undefined;
  snapshot(): HistoricalIngestionCoordinatorState;
  stop(): Promise<void>;
}

const emptyState = (
  selectionScope?: string
): HistoricalIngestionCoordinatorState => ({
  version: STATE_VERSION,
  ...(selectionScope === undefined ? {} : { selectionScope }),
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
  selectionScope?: string,
  restoring = false
): HistoricalIngestionCoordinatorState => {
  try {
    const value = JSON.parse(readFileSync(statePath, "utf8")) as Record<
      string,
      unknown
    >;
    if (value.selectionScope !== selectionScope) {
      // Only ordinary startup can treat a new consent grant as a fresh import.
      if (restoring) throw new Error("historical_ingestion_scope_mismatch");
      return emptyState(selectionScope);
    }
    if (
      (value.version !== 1 && value.version !== STATE_VERSION) ||
      typeof value.selectionFrozen !== "boolean" ||
      (value.runCompleted !== undefined &&
        typeof value.runCompleted !== "boolean") ||
      !Array.isArray(value.selections) ||
      !value.selections.every(validSelection) ||
      (value.unresolvedCandidateIds !== undefined &&
        (!Array.isArray(value.unresolvedCandidateIds) ||
          !value.unresolvedCandidateIds.every(
            (id) => typeof id === "string"
          ))) ||
      (value.runId !== undefined && typeof value.runId !== "string")
    ) {
      throw new Error("historical_ingestion_state_invalid");
    }
    const history =
      value.version === STATE_VERSION && value.selectionFrozen
        ? historicalWindowStateSchema.parse(value.history)
        : undefined;
    if (
      history &&
      (history.pageIndex >= Math.max(1, history.pages.length) ||
        history.pages.some(
          (page, index) =>
            page.end <= page.start ||
            page.end > (value.selections as unknown[]).length ||
            (index > 0 && history.pages[index - 1]!.end !== page.start)
        ))
    )
      throw new Error("historical_ingestion_state_invalid");
    const progress = readHistoricalIngestionProgressRecord(value.progress);
    return {
      version: value.version,
      ...(selectionScope === undefined ? {} : { selectionScope }),
      ...(value.fullInventory === true ? { fullInventory: true as const } : {}),
      ...(value.historicalPrefixesChecked === true
        ? { historicalPrefixesChecked: true as const }
        : {}),
      ...(history ? { history } : {}),
      selectionFrozen: value.selectionFrozen,
      runCompleted: value.runCompleted === true,
      ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
      ...(Array.isArray(value.unresolvedCandidateIds) &&
      value.unresolvedCandidateIds.length
        ? { unresolvedCandidateIds: value.unresolvedCandidateIds }
        : {}),
      selections:
        value.version === 1
          ? value.selections.map((selection: HistoricalCandidateSelection) =>
              selection.terminalState === "skipped" && !selection.terminalReason
                ? { ...selection, legacySkipped: true as const }
                : selection
            )
          : value.selections,
      ...(progress ? { progress } : {})
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!restoring && (code === "ENOENT" || code === "ENOTDIR"))
      return emptyState(selectionScope);
    throw new Error("historical_ingestion_state_unreadable", { cause: error });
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

interface CoordinatorOptions<Candidate> {
  adapter: HistoricalProviderAdapter<Candidate>;
  koedHome: string;
  retryMs: number;
  discoveryRetryMs?: number;
  config?: HistoricalWindowConfig;
  batchScheduler?: HistoricalBatchScheduler;
  selectionScope?: string;
  now?: () => Date;
  onError?: (code: string) => void;
  settleExcluded?(candidateIds: ReadonlySet<string>): Promise<void>;
}

export const startHistoricalIngestionCoordinator = <Candidate>(
  input: CoordinatorOptions<Candidate>
): HistoricalIngestionCoordinatorHandle<Candidate> => {
  let awaitingActivation = false;
  try {
    return openCoordinator(input, false);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      ![
        "historical_ingestion_state_unreadable",
        "codex_activation_checkpoint_unreadable"
      ].includes(error.message)
    )
      throw error;
    awaitingActivation =
      error.message === "codex_activation_checkpoint_unreadable";
    input.onError?.(error.message);
  }

  // A transient read error must not become a new selection. Keep only the
  // latest inventory while waiting; do not hold the shared discovery lease.
  type Handle = HistoricalIngestionCoordinatorHandle<Candidate>;
  let resumed: Handle | undefined;
  let pending: Parameters<Handle["offerCandidates"]> | undefined;
  let stopped = false;
  const retry = setInterval(
    () => {
      let opened: Handle;
      try {
        opened = openCoordinator(input, true, awaitingActivation);
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "codex_activation_checkpoint_unreadable"
        )
          awaitingActivation = true;
        return;
      }
      if (pending) {
        try {
          opened.offerCandidates(...pending);
        } catch (error) {
          // The checkpoint may be readable before a plan can be saved.
          // Release this attempt's discovery wait and keep the latest offer.
          void opened.stop();
          input.onError?.(historicalPassErrorCode(error));
          return;
        }
      }
      resumed = opened;
      pending = undefined;
      clearInterval(retry);
    },
    Math.max(30_000, input.retryMs)
  );
  retry.unref();
  return {
    offerCandidates(...args) {
      if (stopped) return;
      if (resumed) resumed.offerCandidates(...args);
      else pending = args;
    },
    selectionFor: (id) => resumed?.selectionFor(id),
    snapshot: () => resumed?.snapshot() ?? emptyState(input.selectionScope),
    async stop() {
      stopped = true;
      clearInterval(retry);
      pending = undefined;
      await resumed?.stop();
    }
  };
};

const openCoordinator = <Candidate>(
  input: CoordinatorOptions<Candidate>,
  restoring: boolean,
  awaitingActivation = false
): HistoricalIngestionCoordinatorHandle<Candidate> => {
  const statePath = path.join(
    input.koedHome,
    "state",
    `${input.adapter.aiClient}-historical-ingestion.json`
  );
  let state = loadState(statePath, input.selectionScope, restoring);
  if (
    state.selectionFrozen &&
    !state.fullInventory &&
    !state.runCompleted &&
    !state.runId &&
    state.selections.every(
      (selection) => selection.terminalState === "skipped"
    ) &&
    input.adapter.rediscoverSkippedSelection?.(state.selections)
  ) {
    state = emptyState(input.selectionScope);
  }
  if (input.adapter.restoreSelections) {
    state.selections = input.adapter.restoreSelections(state.selections);
  }
  const config = input.config ?? readHistoricalWindowConfig(process.env);
  const legacyAnchor =
    input.selectionScope === undefined &&
    state.selectionFrozen &&
    !state.history
      ? input.adapter.legacyActivationAt?.(input.koedHome)
      : undefined;
  // A checkpoint can briefly disappear while being repaired. A previously
  // unreadable activation date must not turn into an unanchored legacy run.
  if (
    awaitingActivation &&
    state.selectionFrozen &&
    !state.history &&
    !legacyAnchor
  )
    throw new Error("codex_activation_checkpoint_unreadable");
  const depth =
    config.lookbackDays ??
    inheritedHistoryLookback(
      state.history?.lookbackDays,
      state.selectionFrozen
    );
  // Consent-scoped Antigravity inventories used to stop after 50 recent
  // conversations, even when the checkpoint recorded an unlimited range.
  // Replan once, preserving completed work and the original scan boundary.
  const cappedInventory =
    input.selectionScope !== undefined && !state.fullInventory;
  let needsPlan =
    cappedInventory ||
    (!!input.adapter.retryLegacyHistoricalPrefix &&
      !state.historicalPrefixesChecked) ||
    !state.selectionFrozen ||
    Boolean(legacyAnchor) ||
    Boolean(
      state.history &&
      (state.history.lookbackDays !== depth ||
        state.history.windowDays !== config.windowDays)
    );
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
  const batchAbort = new AbortController();
  const releaseDiscoveryWait =
    needsPlan ||
    (!state.runCompleted &&
      state.selections.some((item) => !item.terminalState))
      ? input.batchScheduler?.waitForDiscovery?.()
      : undefined;
  let completionPending: HistoricalIngestionCoordinatorState | undefined;
  let rangePlan: (() => Promise<void>) | undefined;
  let selectionById = new Map(state.selections.map((s) => [s.candidateId, s]));
  let unresolved = new Set(state.unresolvedCandidateIds);
  let pendingUnresolved: string[] | undefined;
  const isUnresolvedLegacySkip = (selection: HistoricalCandidateSelection) =>
    selection.terminalState === "skipped" &&
    !selection.historicalPrefixChecked &&
    (selection.legacySkipped === true ||
      input.adapter.retryLegacyHistoricalPrefix?.(selection));

  const nowIso = () => (input.now?.() ?? new Date()).toISOString();
  let pendingCompletions = 0;
  let lastCheckpoint = performance.now();
  const save = (): void => {
    persistState(statePath, state);
    pendingCompletions = 0;
    lastCheckpoint = performance.now();
  };
  const record = (
    update: Omit<HistoricalIngestionProgressRecord, "updatedAt">
  ): void => {
    const next = { ...state.progress, ...update, updatedAt: nowIso() };
    // Any progress ends a run of failures.
    if (update.lastProgressAt && next.failingSince) {
      next.recoveredAt = update.lastProgressAt;
      delete next.failingSince;
    }
    state.progress = next;
  };
  const saveBestEffort = (): void => {
    try {
      save();
    } catch (error) {
      if (input.onError) {
        input.onError("historical_ingestion_state_persist_failed");
      } else {
        console.error("historical_ingestion_state_persist_failed", error);
      }
    }
  };
  const reportError = (code: string): void => {
    const at = nowIso();
    record({
      lastErrorCode: code,
      lastErrorAt: at,
      failingSince: state.progress?.failingSince ?? at
    });
    saveBestEffort();
    input.onError?.(code);
  };
  const schedule = (delayMs = 0): void => {
    if (stopped || (state.runCompleted && !needsPlan && !pendingUnresolved))
      return;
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
  const processSelection = async (index: number) => {
    const current = state.selections[index]!;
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
    if (!result) return undefined;
    const next = { ...result.selection };
    if (result.state === "source_exhausted") next.rawExhausted = true;
    if (result.state === "completed" || result.state === "skipped") {
      next.terminalState = result.state;
      if (input.adapter.retryLegacyHistoricalPrefix)
        next.historicalPrefixChecked = true;
      if (result.diagnosticCode) next.terminalReason = result.diagnosticCode;
      if (result.partial) next.terminalPartial = true;
    }
    state.selections[index] = next;
    selectionById.set(next.candidateId, next);
    const sameRun = state.runId && state.runId === result.runId;
    if (result.runId) state.runId = result.runId;
    const progressed =
      result.state === "progress" ||
      Boolean(next.terminalState) ||
      (next.rawExhausted && !current.rawExhausted);
    record({
      lastBatchState: result.state,
      waitReason:
        result.state === "source_exhausted"
          ? (result.waitReason ??
            result.diagnosticCode ??
            "downstream_completion")
          : result.state === "waiting"
            ? (result.waitReason ??
              (candidates.has(current.candidateId)
                ? "source_waiting"
                : "source_discovery"))
            : undefined,
      ...(progressed ? { lastProgressAt: nowIso() } : {})
    });
    if (result.diagnosticCode) input.onError?.(result.diagnosticCode);
    // Only coalesce successful receipts already durable in this API run.
    // A crash may revisit at most 15 of them using the same frozen selection.
    if (
      result.state !== "completed" ||
      !sameRun ||
      result.diagnosticCode ||
      result.partial ||
      state.history?.rawFinished ||
      !input.adapter.canReplayCompletion?.(current, next) ||
      ++pendingCompletions >= 16 ||
      performance.now() - lastCheckpoint >= 1000
    )
      save();
    return result.state;
  };
  let settlementCursor = 0;
  let nextSettlement = 0;
  // A source can be recallable while its LCM Summary is pending. Revisit
  // those sources round-robin without delaying admission of older raw pages.
  const settleOne = async () => {
    for (let n = 0; n < state.selections.length; n++) {
      const index = settlementCursor++ % state.selections.length;
      const current = state.selections[index]!;
      if (current.rawExhausted && !current.terminalState) {
        const result = await processSelection(index);
        return result === "completed" || result === "skipped";
      }
    }
    return false;
  };

  // Add newly readable families after the frozen pages, between import passes.
  // The existing selections own their cursors and may be mid-batch when the
  // watcher reports a recovery.
  const resolveDeferredCandidates = (unresolvedIds: string[]) => {
    const history = state.history!;
    const remaining = new Set(unresolvedIds);
    const recovered = new Set(
      [...unresolved].filter((id) => !remaining.has(id) && candidates.has(id))
    );
    const next = {
      ...state,
      unresolvedCandidateIds: unresolvedIds.length ? unresolvedIds : undefined
    };
    if (recovered.size) {
      const ordered = input.adapter.selectCandidates(
        [...candidates.values()],
        new Date(history.anchorAt)
      );
      const families = historicalConversationFamilies(ordered).filter(
        (family) => family.some(({ candidateId }) => recovered.has(candidateId))
      );
      const added = scheduleHistoricalPages(
        families.flat(),
        history.anchorAt,
        history.lookbackDays,
        history.windowDays,
        state.selections
      );
      // A saved selection can itself have been unreadable after restarting.
      // Revisit its page if raw import had progressed past it.
      const resumeIndex = state.selections.findIndex(
        (selection) =>
          recovered.has(selection.candidateId) &&
          !selection.terminalState &&
          !selection.rawExhausted
      );
      const resumePage = history.pages.findIndex(
        ({ start, end }) => start <= resumeIndex && resumeIndex < end
      );
      if (added.history.pages.length || resumePage >= 0) {
        const nextPage =
          history.rawFinished || state.runCompleted || !history.pages.length
            ? history.pages.length
            : history.pageIndex;
        next.selections = added.selections;
        next.history = {
          ...history,
          pages: [...history.pages, ...added.history.pages],
          pageIndex: resumePage < 0 ? nextPage : Math.min(resumePage, nextPage),
          rawFinished: undefined
        };
        if (state.runCompleted) delete next.runId;
        next.runCompleted = false;
      }
    }
    next.progress = { ...state.progress, updatedAt: nowIso() };
    persistState(statePath, next);
    state = next;
    selectionById = new Map(state.selections.map((s) => [s.candidateId, s]));
    unresolved = remaining;
  };

  const pass = async (): Promise<boolean> => {
    if (rangePlan) {
      await rangePlan();
      rangePlan = undefined;
      return !state.runCompleted && !needsPlan;
    }
    if (completionPending) {
      persistState(statePath, completionPending);
      state = completionPending;
      completionPending = undefined;
      return !state.runCompleted;
    }
    if (pendingUnresolved) {
      resolveDeferredCandidates(pendingUnresolved);
      pendingUnresolved = undefined;
    }
    if (needsPlan || state.runCompleted || state.selections.length === 0)
      return false;
    const history = state.history;
    const page = history?.pages[history.pageIndex];
    if (history?.rawFinished) {
      const progressed = await settleOne();
      if (stopped || state.selections.some((s) => !s.terminalState))
        return progressed;
    } else {
      if (Date.now() >= nextSettlement) {
        nextSettlement = Date.now() + Math.max(10_000, input.retryMs);
        await settleOne();
      }
      for (
        let index = page?.start ?? 0;
        index < (page?.end ?? state.selections.length);
        index++
      ) {
        if (stopped) return false;
        const current = state.selections[index]!;
        if (
          current.terminalState ||
          current.rawExhausted ||
          (unresolved.has(current.candidateId) &&
            !candidates.has(current.candidateId))
        )
          continue;
        const result = await processSelection(index);
        if (result === "progress") {
          // A ready provider queues its next batch before the shared scheduler
          // compares activity with other providers.
          if (input.batchScheduler) {
            index--;
            continue;
          }
          return true;
        }
        if (!result || result === "waiting") return false;
      }
      if (stopped) return false;
      if (history && history.pageIndex + 1 < history.pages.length) {
        history.pageIndex++;
        save();
        return true;
      }
      if (state.selections.some((s) => !s.terminalState)) {
        if (history) history.rawFinished = true;
        else await settleOne();
        save();
        return false;
      }
    }
    if (pendingCompletions) save();
    if (state.runId && input.adapter.completeRun)
      await input.adapter.completeRun(state.runId);
    completionPending = { ...state, runCompleted: true };
    persistState(statePath, completionPending);
    state = completionPending;
    completionPending = undefined;
    return false;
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
      else if (
        !stopped &&
        (pendingUnresolved || (!state.runCompleted && state.selectionFrozen))
      ) {
        schedule(input.retryMs);
      }
    });
    return running;
  };

  const offerCandidates = (
    offered: readonly Candidate[],
    inventoryComplete = true,
    unresolvedCandidateIds?: readonly string[]
  ): void => {
    if (stopped) return;
    // A provider can rehydrate a frozen selection from a partial scan. Only
    // a complete inventory can establish or extend its historical window.
    if (needsPlan && (!inventoryComplete || rangePlan)) return;
    const previousCandidates = needsPlan ? new Map(candidates) : undefined;
    // Multiple paths can share a provider ID. Prefer the frozen source
    // within this inventory regardless of directory enumeration order.
    const matched = new Set<string>();
    for (const candidate of offered) {
      const id = input.adapter.candidateId(candidate);
      if (input.adapter.matchesFrozenSource) {
        if (matched.has(id)) continue;
        const selected = selectionById.get(id);
        if (selected && input.adapter.matchesFrozenSource(candidate, selected))
          matched.add(id);
      }
      candidates.set(id, candidate);
    }
    const unresolvedIds =
      unresolvedCandidateIds && inventoryComplete
        ? [...new Set(unresolvedCandidateIds)].filter((id) => {
            const selection = selectionById.get(id);
            return (
              !selection?.terminalState ||
              (needsPlan && isUnresolvedLegacySkip(selection))
            );
          })
        : undefined;
    if (needsPlan) {
      const previousState = state;
      const anchorAt = state.history?.anchorAt ?? legacyAnchor ?? nowIso();
      const ordered = input.adapter.selectCandidates(
        [...candidates.values()],
        new Date(anchorAt)
      );
      // Previously selected ranges own their frontiers. Never replace them
      // with later file lengths when continuing or widening catch-up.
      // A legacy Antigravity selection may include unfinished work outside
      // the newly chosen range. Let the planner filter those entries too.
      const resumeLegacy = !state.history && !cappedInventory;
      const discovered = new Set(ordered.map((s) => s.candidateId));
      const savedById = new Map(
        state.selections.map((s) => [s.candidateId, s])
      );
      const unresolvedLegacySkips = new Set(
        unresolvedIds?.filter((id) => {
          const selection = savedById.get(id);
          return (
            selection &&
            !discovered.has(id) &&
            isUnresolvedLegacySkip(selection)
          );
        })
      );
      const legacySkipsInRange =
        input.adapter.retryLegacyHistoricalPrefix &&
        (unresolvedLegacySkips.size ||
          state.selections.some(
            (selection) => selection.legacySkipped === true
          ))
          ? new Set(
              scheduleHistoricalPages(
                [
                  ...ordered.map((s) => savedById.get(s.candidateId) ?? s),
                  ...[...unresolvedLegacySkips].map((id) => savedById.get(id)!)
                ],
                anchorAt,
                depth,
                config.windowDays
              ).selections.map((s) => s.candidateId)
            )
          : undefined;
      const previousSelections = state.selections.map((selection) => {
        const { candidateId } = selection;
        const retryUnreadable =
          unresolvedLegacySkips.has(candidateId) &&
          legacySkipsInRange?.has(candidateId);
        const retryDiscovered =
          discovered.has(candidateId) &&
          (input.adapter.retryLegacyHistoricalPrefix?.(selection) ||
            (selection.legacySkipped === true &&
              legacySkipsInRange?.has(candidateId)));
        if (
          selection.historicalPrefixChecked ||
          !(retryUnreadable || retryDiscovered)
        )
          return selection;
        const {
          artifactId: _artifactId,
          terminalReason: _reason,
          terminalState: _terminal,
          terminalPartial: _partial,
          rawExhausted: _rawExhausted,
          legacySkipped: _legacySkipped,
          ...pending
        } = selection;
        return { ...pending, historicalPrefixChecked: true as const };
      });
      const retained = previousSelections.filter(
        (s) => s.terminalState || resumeLegacy
      );
      const previous = new Map(
        previousSelections.map((s) => [s.candidateId, s])
      );
      const inventory = ordered.map((s) => previous.get(s.candidateId) ?? s);
      for (const s of previousSelections)
        if (!discovered.has(s.candidateId)) inventory.push(s);
      const planned = scheduleHistoricalPages(
        inventory,
        anchorAt,
        depth,
        config.windowDays,
        retained
      );
      const incompleteLegacy =
        resumeLegacy && retained.some((s) => !s.terminalState);
      if (incompleteLegacy) {
        planned.history.pages.unshift({
          start: 0,
          end: retained.length,
          from: new Date(
            Date.parse(anchorAt) - AUTOMATIC_HISTORICAL_WINDOW_DAYS * 86400000
          ).toISOString(),
          through: anchorAt
        });
      }
      const nextState: HistoricalIngestionCoordinatorState = {
        ...planned,
        version: STATE_VERSION,
        ...(input.adapter.retryLegacyHistoricalPrefix
          ? { historicalPrefixesChecked: true }
          : {}),
        ...(input.selectionScope === undefined
          ? {}
          : { selectionScope: input.selectionScope, fullInventory: true }),
        selectionFrozen: true,
        ...(unresolvedIds?.length
          ? { unresolvedCandidateIds: unresolvedIds }
          : {}),
        runCompleted: planned.history.pages.length === 0,
        ...(!previousState.runCompleted &&
        previousState.runId &&
        planned.history.pages.length
          ? { runId: previousState.runId }
          : {}),
        ...(previousState.progress ? { progress: previousState.progress } : {})
      };
      const commitPlan = () => {
        state = nextState;
        record({ lastBatchState: undefined, waitReason: undefined });
        try {
          save();
          needsPlan = false;
          selectionById = new Map(
            state.selections.map((s) => [s.candidateId, s])
          );
          unresolved = new Set(state.unresolvedCandidateIds);
        } catch (error) {
          state = previousState;
          candidates.clear();
          for (const [id, candidate] of previousCandidates ?? []) {
            candidates.set(id, candidate);
          }
          throw error;
        }
      };
      const { settleExcluded } = input;
      const previousRun = previousState.runCompleted
        ? undefined
        : previousState.runId;
      if (settleExcluded && previousState.history?.lookbackDays !== depth) {
        const plannedIds = new Set(
          planned.selections.map((item) => item.candidateId)
        );
        const excludedIds = new Set(
          previousState.selections.flatMap((item) =>
            !item.terminalState && !plannedIds.has(item.candidateId)
              ? [item.candidateId]
              : []
          )
        );
        if (excludedIds.size || (previousRun && nextState.runCompleted)) {
          // Keep the old checkpoint until the API settles the excluded sources.
          // If the runtime stops first, retry the same plan from that checkpoint.
          rangePlan = async () => {
            if (excludedIds.size) await settleExcluded(excludedIds);
            if (previousRun && nextState.runCompleted)
              await input.adapter.completeRun?.(previousRun);
            if (!stopped) commitPlan();
          };
          releaseDiscoveryWait?.();
          schedule();
          return;
        }
      }
      commitPlan();
    } else if (unresolvedIds && state.history) {
      pendingUnresolved =
        unresolvedIds.length !== unresolved.size ||
        unresolvedIds.some((id) => !unresolved.has(id))
          ? unresolvedIds
          : undefined;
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
    !rangePlan &&
    (needsPlan ||
      (!state.runCompleted &&
        (!state.selectionFrozen ||
          state.selections.some(
            (selection) =>
              !selection.terminalState && !candidates.has(selection.candidateId)
          ))));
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
    const candidateIds =
      !needsPlan && state.selectionFrozen
        ? state.selections
            .filter(
              (selection) =>
                !selection.terminalState &&
                !candidates.has(selection.candidateId)
            )
            .map((selection) => selection.candidateId)
        : undefined;
    const anchorAt = needsPlan
      ? (state.history?.anchorAt ?? legacyAnchor)
      : undefined;
    const discoveredCandidates = anchorAt
      ? input.adapter.discoverCandidates(candidateIds, input.onError, anchorAt)
      : input.adapter.discoverCandidates(candidateIds, input.onError);
    discovery = discoveredCandidates
      .then(offerCandidates)
      .catch((error) => {
        if (stopped) return;
        if (state.selectionFrozen) {
          discoverySettled = true;
          if (waitingForBatch) releaseDiscoveryWait?.();
        }
        const code =
          error instanceof Error && safeCode(error.message)
            ? error.message
            : "historical_candidate_discovery_failed";
        if (needsPlan) reportError(code);
        else input.onError?.(code);
      })
      .finally(() => {
        discovery = null;
        scheduleDiscovery(input.discoveryRetryMs ?? input.retryMs);
      });
  };
  if (
    needsPlan ||
    state.progress?.waitReason === HISTORICAL_INVENTORY_DISCOVERY
  ) {
    record(
      needsPlan
        ? {
            lastBatchState: "waiting",
            waitReason: HISTORICAL_INVENTORY_DISCOVERY
          }
        : { lastBatchState: undefined, waitReason: undefined }
    );
    try {
      save();
    } catch (error) {
      reportError(historicalPassErrorCode(error));
    }
  }
  discover();
  if (state.selectionFrozen && !state.runCompleted) {
    schedule();
  }

  return {
    offerCandidates,
    selectionFor(candidateId) {
      const selection = selectionById.get(candidateId);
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
      if (pendingCompletions) saveBestEffort();
    }
  };
};
