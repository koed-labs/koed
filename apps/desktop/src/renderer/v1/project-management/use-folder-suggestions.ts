import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from "react";
import type { PersonalFolderHint } from "@koed-labs/shared";
import type { SupportedMemoryModelDriverId } from "@koed-labs/shared/ai-client-contract";
import {
  PERSONAL_FOLDER_HINT_BATCH_SIZE,
  type PersonalDesktopApi,
  type PersonalDesktopProjectThread
} from "@koed-labs/shared/personal-desktop";
import type { DesktopProject } from "../../../project-memory-ui.js";
import { conversationClient } from "../conversation/presentation.js";
import {
  folderHintCache,
  folderHintEvidenceChanged,
  loadFolderHints,
  type FolderHintCache,
  type FolderHintEvidenceVersion
} from "./folder-hint-cache.js";
import {
  folderProposal,
  type FolderProposal
} from "./folder-hint-suggestion.js";
import { proposalResolvers } from "./proposal-resolvers.js";

type Candidate = FolderHintEvidenceVersion & {
  sessionId: string;
  title: string;
  /** The AI Client that recorded the Conversation, for its logo. */
  client?: SupportedMemoryModelDriverId;
  /** Latest activity, for the age shown beside the title. */
  latestAt?: string;
};

export type SuggestionRow = Omit<Candidate, keyof FolderHintEvidenceVersion> & {
  proposal: FolderProposal;
};

export const clientOf = (
  source: PersonalDesktopProjectThread["sourceAiClient"] | undefined
): SupportedMemoryModelDriverId | undefined =>
  conversationClient(source).id ?? undefined;

const emptyHints: ReadonlyMap<string, PersonalFolderHint[]> = new Map();
const noSubscription = () => () => {};
const initialRevision = () => 0;

type HintScan = {
  api: PersonalDesktopApi;
  cache: FolderHintCache;
  revision: number;
  scopeKey: string;
  startDelayMs: number;
  pauseMs: number;
};

function startHintQueue(
  scan: HintScan,
  report: (
    ids: string[],
    batch: ReadonlyMap<string, PersonalFolderHint[]>
  ) => void
) {
  const pending = new Set<string>();
  const attempted = new Map<
    string,
    {
      evidence: FolderHintEvidenceVersion;
      hints: readonly PersonalFolderHint[] | undefined | null;
    }
  >();
  let evidenceBySession: ReadonlyMap<string, FolderHintEvidenceVersion> =
    new Map();
  let cancelled = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextAt = Date.now() + scan.startDelayMs;
  const isCancelled = () =>
    cancelled || scan.revision !== scan.cache.revision();
  const schedule = () => {
    if (timer !== undefined || running || !pending.size || isCancelled())
      return;
    timer = setTimeout(() => void run(), Math.max(0, nextAt - Date.now()));
  };
  const enqueueIfNeeded = (id: string, evidence: FolderHintEvidenceVersion) => {
    const previous = attempted.get(id);
    if (!previous) pending.add(id);
    else if (
      previous.hints !== null &&
      folderHintEvidenceChanged(previous.evidence, evidence, previous.hints)
    ) {
      pending.add(id);
    }
  };
  const run = async () => {
    timer = undefined;
    if (isCancelled() || !pending.size) return;
    running = true;
    const ids: string[] = [];
    for (const id of pending) {
      ids.push(id);
      pending.delete(id);
      attempted.set(id, { evidence: evidenceBySession.get(id)!, hints: null });
      if (ids.length === PERSONAL_FOLDER_HINT_BATCH_SIZE) break;
    }
    const batch = await loadFolderHints(scan.api, ids, {
      cache: scan.cache,
      expectedScopeKey: scan.scopeKey,
      evidenceBySession,
      isCancelled
    });
    if (isCancelled()) return;
    for (const id of ids) {
      attempted.get(id)!.hints = batch.get(id);
      const evidence = evidenceBySession.get(id);
      if (evidence) enqueueIfNeeded(id, evidence);
    }
    report(ids, batch);
    running = false;
    nextAt = Date.now() + scan.pauseMs;
    schedule();
  };
  const reconcile = (
    nextEvidence: ReadonlyMap<string, FolderHintEvidenceVersion>
  ) => {
    evidenceBySession = nextEvidence;
    for (const id of pending)
      if (!evidenceBySession.has(id)) pending.delete(id);
    for (const [id, evidence] of evidenceBySession)
      enqueueIfNeeded(id, evidence);
    schedule();
  };
  return {
    reconcile,
    cancel() {
      cancelled = true;
      clearTimeout(timer);
    }
  };
}

function useHintScan(
  scan: HintScan | null,
  evidenceBySession: ReadonlyMap<string, FolderHintEvidenceVersion>
) {
  const queue = useRef<ReturnType<typeof startHintQueue>>(null);
  const [progress, setProgress] = useState<{
    scan: HintScan;
    settled: ReadonlyMap<string, PersonalFolderHint[] | undefined>;
  }>();
  // Retire the previous scan at commit, before a late response can cache hints.
  useLayoutEffect(() => {
    if (!scan) return;
    const current = startHintQueue(scan, (batchIds, batch) => {
      setProgress((previous) => {
        const settled = new Map(
          previous?.scan === scan ? previous.settled : undefined
        );
        for (const id of batchIds) settled.set(id, batch.get(id));
        return { scan, settled };
      });
    });
    queue.current = current;
    return () => {
      current.cancel();
      queue.current = null;
    };
  }, [scan]);
  useLayoutEffect(() => {
    queue.current?.reconcile(evidenceBySession);
  }, [scan, evidenceBySession]);
  return useMemo(() => {
    const settled = progress?.scan === scan ? progress.settled : undefined;
    const hints = new Map<string, PersonalFolderHint[]>();
    let checked = 0;
    let loading = false;
    if (scan)
      for (const id of evidenceBySession.keys()) {
        if (!settled?.has(id)) loading = true;
        const batch = settled?.get(id);
        if (!batch) continue;
        checked++;
        if (batch.length) hints.set(id, batch);
      }
    return { hints: hints.size ? hints : emptyHints, checked, loading };
  }, [scan, evidenceBySession, progress]);
}

/** Wait for the first projected event before caching a Conversation's hints.
 * A historical Session can appear in inventory before its evidence commits. */
export function suggestionCandidates(
  projects: readonly DesktopProject[]
): Candidate[] {
  const seen = new Map<string, Candidate>();
  for (const project of projects)
    for (const thread of project.threads)
      if (thread.sessionId && thread.eventCount > 0) {
        const historicalRevision = thread.historicalEvidenceRevision ?? 0;
        const previous = seen.get(thread.sessionId);
        if (previous) {
          previous.eventCount = Math.max(
            previous.eventCount,
            thread.eventCount
          );
          previous.historicalRevision = Math.max(
            previous.historicalRevision,
            historicalRevision
          );
          continue;
        }
        const client = clientOf(thread.sourceAiClient);
        seen.set(thread.sessionId, {
          sessionId: thread.sessionId,
          eventCount: thread.eventCount,
          historicalRevision,
          title: thread.name,
          ...(client ? { client } : {}),
          ...(thread.latestAt ? { latestAt: thread.latestAt } : {})
        });
      }
  return [...seen.values()];
}

/** Suggestions for the Conversations that have one, filled in as batches of
 * hints arrive. Advisory only: it reads, and assigns nothing. */
export function useFolderSuggestions(
  api: PersonalDesktopApi | undefined,
  projects: readonly DesktopProject[],
  enabled: boolean,
  options: {
    scopeKey: string | null;
    /** Wait before the first batch, so start-up is not slowed. */
    startDelayMs?: number;
    pauseMs?: number;
  }
): {
  rows: SuggestionRow[];
  /** Every hint loaded so far, by Conversation. */
  hints: ReadonlyMap<string, PersonalFolderHint[]>;
  loading: boolean;
  total: number;
  checked: number;
} {
  const { scopeKey, startDelayMs = 0, pauseMs = 0 } = options;
  const candidates = useMemo(() => suggestionCandidates(projects), [projects]);
  const evidenceBySession = useMemo(
    () =>
      new Map(
        candidates.map(({ sessionId, eventCount, historicalRevision }) => [
          sessionId,
          { eventCount, historicalRevision }
        ])
      ),
    [candidates]
  );
  const cache =
    enabled && api?.folderHints && scopeKey
      ? folderHintCache.forScope(api, scopeKey)
      : undefined;
  const revision = useSyncExternalStore(
    cache?.subscribe ?? noSubscription,
    cache?.revision ?? initialRevision
  );
  const scan = useMemo<HintScan | null>(
    () =>
      api && cache && scopeKey
        ? { api, cache, revision, scopeKey, startDelayMs, pauseMs }
        : null,
    [api, cache, revision, scopeKey, startDelayMs, pauseMs]
  );
  const { hints, checked, loading } = useHintScan(scan, evidenceBySession);
  const resolvers = useMemo(() => proposalResolvers(projects), [projects]);
  const rows = useMemo(() => {
    if (hints.size === 0) return [];
    return candidates.flatMap(
      ({
        eventCount: _eventCount,
        historicalRevision: _historicalRevision,
        ...row
      }): SuggestionRow[] => {
        const evidence = hints.get(row.sessionId);
        if (!evidence) return [];
        const proposal = folderProposal(
          evidence.filter(
            (hint) => hint.kind === "repository" || api?.confirmFolderHint
          ),
          { ...resolvers, reviewBatch: true }
        );
        return proposal ? [{ ...row, proposal }] : [];
      }
    );
  }, [api, candidates, hints, resolvers]);
  return {
    rows,
    hints,
    loading,
    total: candidates.length,
    checked
  };
}
