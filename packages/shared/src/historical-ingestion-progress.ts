import { historicalPrefixComponentId } from "./ai-client-source-adapters.js";

// Original automatic cohort limits, used when upgrading an existing profile.
export const AUTOMATIC_HISTORICAL_WINDOW_DAYS = 30;
export const AUTOMATIC_HISTORICAL_CONVERSATION_CAP = 50;

// After this long without a coordinator write, an unfinished run is reported
// as idle rather than running: the process may have stopped.
export const HISTORICAL_INGESTION_STALE_MS = 15 * 60 * 1_000;
export const HISTORICAL_INVENTORY_DISCOVERY = "inventory_discovery";

/**
 * Written by the coordinator next to its selections. It records what happened,
 * not a forecast, so readers never infer that an interrupted run resumed.
 */
export interface HistoricalIngestionProgressRecord {
  updatedAt: string;
  waitReason?: string;
  lastBatchState?:
    | "progress"
    | "source_exhausted"
    | "waiting"
    | "completed"
    | "skipped";
  lastProgressAt?: string;
  lastErrorCode?: string;
  lastErrorAt?: string;
  /** First failure since the last progress; cleared when progress resumes. */
  failingSince?: string;
  /** When a pass last ran without failing after a failure. */
  recoveredAt?: string;
}

export type HistoricalIngestionLifecycle =
  | "unknown"
  | "idle"
  | "waiting"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type HistoricalIngestionPhase =
  | "discovering"
  | "reading"
  | "processing"
  | "finished";

export interface HistoricalIngestionOutcomes {
  fullyProcessed: number;
  partiallyImported: number;
  skipped: number;
  /** A Conversation can contribute once to each applicable reason. */
  skipReasons: Record<string, number>;
}

export type HistoryLookback = number | "all";
export const HISTORICAL_RANGE_EXCLUDED = "historical_range_excluded";
// "none" controls automatic capture. It is never a date range in a saved import.
export type HistoryPreference = HistoryLookback | "none";
export function historicalImportEnabledByEnvironment(env: NodeJS.ProcessEnv) {
  return (
    env.KOED_HEADLESS_FUTURE_CAPTURE_ONLY !== "1" &&
    env.MEMORY_HISTORICAL_IMPORT_ENABLED?.trim().toLowerCase() !== "false"
  );
}

export function isHistoryPreference(
  value: unknown
): value is HistoryPreference {
  return value === "none" || isHistoryLookback(value);
}
export function parseHistoryPreference(
  raw: string | undefined
): HistoryPreference | undefined {
  return raw?.trim() === "none" ? "none" : parseHistoryLookback(raw);
}
export const MAX_HISTORY_DAYS = Math.floor(
  Number.MAX_SAFE_INTEGER / 86_400_000
);
export function isHistoryLookback(value: unknown): value is HistoryLookback {
  return (
    value === "all" ||
    (typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= MAX_HISTORY_DAYS)
  );
}
export function parseHistoryLookback(
  raw: string | undefined
): HistoryLookback | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (value === "all") return value;
  const days = Number(value);
  if (!/^\d+$/.test(value) || !isHistoryLookback(days))
    throw new Error(
      "MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS must be all or a positive whole number of days"
    );
  return days;
}
// Frozen cohorts from before windowed imports used a fixed 30-day range.
export function inheritedHistoryLookback(
  recorded: unknown,
  frozen: boolean
): HistoryLookback {
  return isHistoryLookback(recorded)
    ? recorded
    : frozen
      ? AUTOMATIC_HISTORICAL_WINDOW_DAYS
      : "all";
}

export interface HistoricalIngestionIndexing {
  /** Whole Conversations, including all selected subagents, ready for semantic Recall. */
  indexed: number;
  /** Indexed Conversations with at least one unfinished LCM Summary. */
  pendingSummaries: number;
}

export interface HistoricalIngestionActivity {
  recordsRead: number;
  embedded: number;
  eligible: number;
  indexing?: HistoricalIngestionIndexing;
}

export interface HistoricalIngestionProgress {
  /** Range recorded by this import, before any pending configuration change. */
  lookbackDays?: HistoryLookback;
  lifecycle: HistoricalIngestionLifecycle;
  phase?: HistoricalIngestionPhase;
  /** Selected Conversations; null until the selection is known. */
  selected: number | null;
  /** Conversations whose processing reached the completed outcome. */
  completed: number;
  /** Aggregate records and memory items for selected sources, when available. */
  activity?: HistoricalIngestionActivity;
  /** Conversations explicitly skipped; reported apart from completions. */
  skipped: number;
  /** Threads waiting for source metadata before Koed can check their eligibility. */
  unresolved?: number;
  outcomes?: HistoricalIngestionOutcomes;
  updatedAt: string | null;
  lastProgressAt?: string | null;
  window?: { from: string; through: string; page: number; pages: number };
  waitReason?: string;
  lastErrorCode: string | null;
  /** Set while failing: when the current run of failures began. */
  failingSince: string | null;
}

const unknownProgress: HistoricalIngestionProgress = {
  lifecycle: "unknown",
  selected: null,
  completed: 0,
  skipped: 0,
  updatedAt: null,
  lastErrorCode: null,
  failingSince: null
};

const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const timestamp = (value: unknown): number | null => {
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

export const readHistoricalIngestionProgressRecord = (
  value: unknown
): HistoricalIngestionProgressRecord | undefined => {
  if (!record(value) || timestamp(value.updatedAt) === null) return undefined;
  const text = (key: string) =>
    typeof value[key] === "string" ? { [key]: value[key] } : {};
  return {
    updatedAt: value.updatedAt as string,
    ...text("lastBatchState"),
    ...text("waitReason"),
    ...text("lastProgressAt"),
    ...text("lastErrorCode"),
    ...text("lastErrorAt"),
    ...text("failingSince"),
    ...text("recoveredAt")
  } as HistoricalIngestionProgressRecord;
};

type FamilyMember = { candidateId?: unknown; adapterState?: unknown };

/** Groups a root and its subagents in source order. */
export function historicalConversationFamilies<T extends FamilyMember>(
  selections: T[]
): T[][] {
  const byId = new Map(
    selections.map((selection) => [selection.candidateId, selection])
  );
  const roots = new Map<T, T>();
  const families = new Map<T, T[]>();
  for (const selection of selections) {
    let current = selection;
    const visited = new Set<T>();
    while (!roots.has(current) && !visited.has(current)) {
      visited.add(current);
      const parent = record(current.adapterState)
        ? byId.get(current.adapterState.parentThreadId)
        : undefined;
      if (!parent) break;
      current = parent;
    }
    const root = roots.get(current) ?? current;
    for (const member of visited) roots.set(member, root);
    const members = families.get(root) ?? [root];
    if (selection !== root) members.push(selection);
    families.set(root, members);
  }
  return [...families.values()];
}

function historicalOutcomes(
  conversations: Record<string, unknown>[][]
): HistoricalIngestionOutcomes {
  const skipReasons = new Map<string, number>();
  let fullyProcessed = 0;
  let partiallyImported = 0;
  let skipped = 0;
  for (const members of conversations) {
    if (!members.every((member) => member.terminalState)) continue;
    const reasons = new Set<string>();
    let imported = false;
    for (const member of members) {
      imported ||=
        member.terminalState === "completed" || member.terminalPartial === true;
      if (member.terminalState !== "skipped" && member.terminalPartial !== true)
        continue;
      const reason = member.terminalReason;
      reasons.add(
        typeof reason === "string" && /^[a-z0-9_.:-]{1,128}$/.test(reason)
          ? reason
          : "unknown"
      );
    }
    if (!reasons.size) fullyProcessed++;
    else if (imported) partiallyImported++;
    else skipped++;
    for (const reason of reasons)
      skipReasons.set(reason, (skipReasons.get(reason) ?? 0) + 1);
  }
  return {
    fullyProcessed,
    partiallyImported,
    skipped,
    skipReasons: Object.fromEntries(skipReasons)
  };
}

function activeWindow(history: Record<string, unknown> | null) {
  const pages: unknown[] = Array.isArray(history?.pages) ? history.pages : [];
  const index = Number(history?.pageIndex);
  const page = pages[index];
  if (
    !record(page) ||
    typeof page.from !== "string" ||
    typeof page.through !== "string"
  )
    return undefined;
  const { from, through } = page;
  const sameWindow = (candidate: unknown) =>
    record(candidate) &&
    candidate.from === from &&
    candidate.through === through;
  let first = index;
  let last = index;
  while (first > 0 && sameWindow(pages[first - 1])) first--;
  while (last + 1 < pages.length && sameWindow(pages[last + 1])) last++;
  return { from, through, page: index - first + 1, pages: last - first + 1 };
}

function historicalPhase(
  discovering: boolean,
  runCompleted: boolean,
  rawFinished: boolean,
  selections: Record<string, unknown>[]
): HistoricalIngestionPhase {
  if (discovering) return "discovering";
  if (runCompleted || selections.length === 0) return "finished";
  if (
    rawFinished ||
    selections.every(
      (selection) => selection.rawExhausted === true || selection.terminalState
    )
  )
    return "processing";
  return "reading";
}

export function summarizeHistoricalIndexing(
  selections: Record<string, unknown>[],
  sources: ReadonlyMap<string, HistoricalSourceReadiness>
): HistoricalIngestionIndexing | undefined {
  if (!sources.size) return undefined;
  let indexed = 0;
  let pendingSummaries = 0;
  for (const members of historicalConversationFamilies(selections)) {
    // A skipped subagent makes the whole Conversation partial, even when all
    // retained sources are searchable. Keep indexing disjoint from gaps.
    if (
      members.some(
        (member) =>
          member.terminalState === "skipped" || member.terminalPartial === true
      )
    )
      continue;
    const phases = members.map((member) =>
      sources.get(String(member.candidateId))
    );
    if (
      !phases.every((phase, index) => {
        if (!phase?.semanticReady) return false;
        const adapterState = members[index]!.adapterState;
        const components =
          record(adapterState) && adapterState.componentFrontiers;
        return (
          !Array.isArray(components) ||
          components.every((component) => {
            if (!record(component) || typeof component.componentId !== "string")
              return false;
            return (
              phase.componentIds.has(component.componentId) ||
              phase.componentIds.has(
                historicalPrefixComponentId(component.componentId)
              )
            );
          })
        );
      })
    )
      continue;
    indexed += 1;
    if (phases.some((phase) => phase?.lcmComplete === false))
      pendingSummaries += 1;
  }
  return { indexed, pendingSummaries };
}

export interface HistoricalSourceReadiness {
  semanticReady: boolean;
  lcmComplete: boolean;
  componentIds: Set<string>;
}

/** Summarises one AI Client's coordinator state file for presentation. */
export function summarizeHistoricalIngestionState(
  value: unknown,
  now: number
): HistoricalIngestionProgress {
  if (
    !record(value) ||
    (value.version !== 1 && value.version !== 2) ||
    typeof value.selectionFrozen !== "boolean" ||
    !Array.isArray(value.selections)
  )
    return unknownProgress;
  const progress = readHistoricalIngestionProgressRecord(value.progress);
  const findingInventory =
    progress?.waitReason === HISTORICAL_INVENTORY_DISCOVERY;
  if (!value.selectionFrozen && !findingInventory) return unknownProgress;
  const selections = value.selectionFrozen
    ? value.selections.filter(record)
    : [];
  const conversations = historicalConversationFamilies(selections);
  const completed = conversations.filter(
    (members) =>
      members[0]!.terminalState === "completed" &&
      members.every(({ terminalState }) => terminalState)
  ).length;
  const skipped = conversations.filter(
    (members) => members[0]!.terminalState === "skipped"
  ).length;
  const history = record(value.history) ? value.history : null;
  const unresolved = new Set<string>(
    Array.isArray(value.unresolvedCandidateIds)
      ? value.unresolvedCandidateIds.filter(
          (id): id is string => typeof id === "string"
        )
      : []
  );
  const waitingForSources =
    unresolved.size > 0 &&
    selections.every(
      (selection) =>
        selection.terminalState ||
        (!selection.rawExhausted &&
          typeof selection.candidateId === "string" &&
          unresolved.has(selection.candidateId))
    );
  const phase = historicalPhase(
    findingInventory || waitingForSources,
    value.runCompleted === true,
    history?.rawFinished === true,
    selections
  );
  const window = phase === "reading" ? activeWindow(history) : undefined;
  const waitReason = waitingForSources
    ? "source_discovery"
    : ((progress?.lastBatchState === "waiting" ||
        (phase === "processing" &&
          progress?.lastBatchState === "source_exhausted")) &&
        progress?.waitReason) ||
      (phase === "processing" &&
      selections.some((selection) => !selection.terminalState)
        ? "downstream_completion"
        : undefined);
  const base = {
    lookbackDays: inheritedHistoryLookback(
      history?.lookbackDays,
      value.selectionFrozen
    ),
    phase,
    ...(window ? { window } : {}),
    ...(phase !== "finished" && waitReason ? { waitReason } : {}),
    selected: value.selectionFrozen ? conversations.length : null,
    completed,
    skipped,
    ...(unresolved.size ? { unresolved: unresolved.size } : {}),
    ...(value.selectionFrozen
      ? { outcomes: historicalOutcomes(conversations) }
      : {}),
    updatedAt: progress?.updatedAt ?? null,
    lastProgressAt: progress?.lastProgressAt ?? null,
    lastErrorCode: progress?.lastErrorCode ?? null,
    failingSince: null
  };
  if (phase === "finished") return { ...base, lifecycle: "completed" };
  // State written before progress records existed cannot say what is running.
  if (!progress) return { ...base, lifecycle: "unknown" };
  const updatedAt = timestamp(progress.updatedAt)!;
  if (now - updatedAt > HISTORICAL_INGESTION_STALE_MS)
    return { ...base, lifecycle: "idle" };
  const errorAt = timestamp(progress.lastErrorAt);
  // A later clean pass ends a failure even when it made no progress, such as
  // while selected sources finish downstream.
  const settledAt = Math.max(
    timestamp(progress.lastProgressAt) ?? Number.NEGATIVE_INFINITY,
    timestamp(progress.recoveredAt) ?? Number.NEGATIVE_INFINITY
  );
  if (errorAt !== null && errorAt > settledAt)
    return {
      ...base,
      lifecycle: "failed",
      failingSince: progress.failingSince ?? progress.lastErrorAt ?? null
    };
  if (
    waitingForSources ||
    progress.lastBatchState === "waiting" ||
    (phase === "processing" && waitReason)
  )
    return { ...base, lifecycle: "waiting" };
  return { ...base, lifecycle: "running" };
}
