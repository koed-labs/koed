import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type {
  ConversationSummaryState,
  FloatingKinSummary,
  PageSummaryRequest
} from "@koed-labs/shared";
import type {
  PageSummaryBridge,
  ReadPageSummaryBatch
} from "../../../ipc/floating-kin-protocol.js";
import { summaryAutoRefreshEnabled } from "../summary-features.js";
import { createSummaryChecks } from "./summary-checks.js";

type SummaryProblem = Exclude<FloatingKinSummary["status"], "answered">;
type SummaryView = {
  data?: ConversationSummaryState | null;
  pending?: boolean;
  problem?: SummaryProblem;
};

const initial: SummaryView = {};
const maximumCached = 128;

function createSummaries(
  bridge: PageSummaryBridge,
  gate: { pending: boolean }
) {
  const views = new Map<string, SummaryView>();
  const listeners = new Map<string, Set<() => void>>();
  const reads = new Map<string, Promise<void>>();
  const lastAttempts = new Map<string, number>();
  let refreshing: string | null = null;
  let discardRefresh = false;

  const get = (id: string) => views.get(id) ?? initial;
  const set = (id: string, next: SummaryView) => {
    views.delete(id);
    views.set(id, next);
    listeners.get(id)?.forEach((notify) => notify());
    if (views.size <= maximumCached) return;
    for (const key of views.keys()) {
      if (key === refreshing || listeners.has(key) || reads.has(key)) continue;
      views.delete(key);
      lastAttempts.delete(key);
      if (views.size <= maximumCached) break;
    }
  };

  const read = (
    id: string,
    load: () => Promise<ConversationSummaryState | null>
  ) => {
    if (refreshing === id) return;
    const current = reads.get(id);
    if (current) return current;
    const task = Promise.resolve()
      .then(load)
      .catch(() => null)
      .then((data) => {
        if (reads.get(id) !== task) return;
        reads.delete(id);
        set(id, { data, ...(data === null && { problem: get(id).problem }) });
      });
    reads.set(id, task);
    return task;
  };

  const fail = (id: string, problem: SummaryProblem) => {
    const data = get(id).data;
    set(id, { data: data ? { ...data, summary: null } : null, problem });
  };

  const refresh = async (id: string, cadence?: number) => {
    await reads.get(id);
    const view = get(id);
    const eligible =
      view.data?.hasNewEvidence ||
      (cadence === undefined && view.data?.hasModelChanged);
    if (!view.data || !eligible || refreshing === id) return;
    if (gate.pending) {
      if (cadence === undefined) set(id, { ...view, problem: "busy" });
      return;
    }
    if (
      cadence !== undefined &&
      (cadence <= 0 ||
        Date.now() - (lastAttempts.get(id) ?? -Infinity) < cadence * 60_000)
    )
      return;
    refreshing = id;
    discardRefresh = false;
    gate.pending = true;
    lastAttempts.set(id, Date.now());
    set(id, { data: view.data, pending: true });
    try {
      const result = await bridge.refresh(id);
      if (discardRefresh) return;
      if (result.status === "answered") {
        set(id, {
          data: {
            summary: result,
            hasNewEvidence: false,
            newEvidenceCount: 0,
            hasModelChanged: false
          }
        });
      } else if (result.status === "no_evidence") {
        set(id, {
          data: {
            summary: null,
            hasNewEvidence: false,
            newEvidenceCount: 0,
            hasModelChanged: false
          }
        });
      } else {
        fail(id, result.status);
      }
    } catch {
      if (!discardRefresh) fail(id, "unavailable");
    } finally {
      refreshing = null;
      gate.pending = false;
    }
  };

  return {
    get,
    load: bridge.read,
    read,
    refresh,
    deactivate(id: string) {
      reads.delete(id);
      if (refreshing === id) discardRefresh = true;
      set(id, initial);
    },
    subscribe(id: string, notify: () => void) {
      const subscribers = listeners.get(id) ?? new Set();
      subscribers.add(notify);
      listeners.set(id, subscribers);
      return () => {
        subscribers.delete(notify);
        if (!subscribers.size) listeners.delete(id);
      };
    }
  };
}

export function useConversationSummaryCards(
  bridge: PageSummaryBridge | undefined,
  scope: string | null,
  cadence: number,
  onOpenSettings: (opener: HTMLButtonElement) => void,
  settingsOpen = false,
  projectBridge?: PageSummaryBridge,
  batch?: ReadPageSummaryBatch
) {
  const resources = useMemo(() => {
    if (!scope || (!bridge && !projectBridge)) return null;
    const gate = { pending: false };
    return {
      conversation: bridge ? createSummaries(bridge, gate) : null,
      project: projectBridge ? createSummaries(projectBridge, gate) : null,
      checks: createSummaryChecks(batch)
    };
  }, [batch, bridge, projectBridge, scope]);
  return useMemo(
    () =>
      resources
        ? {
            resources,
            cadence,
            onOpenSettings,
            settingsOpen,
            observeRows: Boolean(batch)
          }
        : null,
    [resources, cadence, onOpenSettings, settingsOpen, batch]
  );
}

export type ConversationSummaryCards = NonNullable<
  ReturnType<typeof useConversationSummaryCards>
>;

export function useConversationSummary(
  { resources, cadence, settingsOpen }: ConversationSummaryCards,
  kind: "conversation" | "project",
  id: string,
  visible: boolean,
  autoRefresh: boolean
) {
  const resource = resources[kind];
  const subscribe = useCallback(
    (notify: () => void) =>
      resource?.subscribe(id, notify) ?? (() => undefined),
    [resource, id]
  );
  const getSnapshot = useCallback(
    () => resource?.get(id) ?? initial,
    [resource, id]
  );
  const view: SummaryView = useSyncExternalStore(subscribe, getSnapshot);
  useEffect(() => {
    if (!resource || !id || !visible || settingsOpen) return;
    const target: PageSummaryRequest =
      kind === "project"
        ? { action: kind, projectId: id }
        : { action: kind, sessionId: id };
    return resources.checks.watch(
      `${kind}:${id}`,
      {
        target,
        load: () => resource.load(id),
        read: (load) => resource.read(id, load),
        afterRead: () => {
          if (summaryAutoRefreshEnabled && !document.hidden && autoRefresh)
            void resource.refresh(id, cadence);
        }
      },
      () => resource.deactivate(id)
    );
  }, [
    resource,
    resources,
    kind,
    id,
    cadence,
    visible,
    autoRefresh,
    settingsOpen
  ]);
  return {
    ...view,
    data: resource ? view.data : null,
    refresh: () => resource?.refresh(id)
  };
}
