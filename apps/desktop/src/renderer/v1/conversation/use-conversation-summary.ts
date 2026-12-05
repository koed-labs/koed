import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore
} from "react";
import type {
  ConversationSummaryState,
  FloatingKinSummary
} from "@koed-labs/shared";
import type { PageSummaryBridge } from "../../../ipc/floating-kin-protocol.js";

type SummaryProblem = Exclude<FloatingKinSummary["status"], "answered">;
type SummaryView = {
  data?: ConversationSummaryState | null;
  pending?: boolean;
  problem?: SummaryProblem;
};

const initial: SummaryView = {};
const checkInterval = 15_000;
const maximumCached = 128;

function createSummaries(
  bridge: PageSummaryBridge,
  gate: { pending: boolean }
) {
  const views = new Map<string, SummaryView>();
  const listeners = new Map<string, Set<() => void>>();
  const reads = new Map<string, Promise<void>>();
  const lastChecks = new Map<string, number>();
  const lastAttempts = new Map<string, number>();
  let refreshing: string | null = null;

  const get = (id: string) => views.get(id) ?? initial;
  const set = (id: string, next: SummaryView) => {
    views.delete(id);
    views.set(id, next);
    listeners.get(id)?.forEach((notify) => notify());
    if (views.size <= maximumCached) return;
    for (const key of views.keys()) {
      if (key === refreshing || listeners.has(key) || reads.has(key)) continue;
      views.delete(key);
      lastChecks.delete(key);
      lastAttempts.delete(key);
      if (views.size <= maximumCached) break;
    }
  };

  const read = (id: string, force: boolean) => {
    const current = reads.get(id);
    if (current) return current;
    if (
      refreshing === id ||
      (!force && Date.now() - (lastChecks.get(id) ?? -Infinity) < checkInterval)
    )
      return;
    lastChecks.set(id, Date.now());
    const task = Promise.resolve()
      .then(() => bridge.read(id))
      .then(
        (data) => {
          const view = get(id);
          set(id, { ...view, data });
        },
        () => set(id, { data: null })
      )
      .finally(() => reads.delete(id));
    reads.set(id, task);
    return task;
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
    gate.pending = true;
    lastAttempts.set(id, Date.now());
    set(id, { data: view.data, pending: true });
    try {
      const result = await bridge.refresh(id);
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
        set(id, { data: get(id).data ?? null, problem: result.status });
      }
    } catch {
      set(id, { data: get(id).data ?? null, problem: "unavailable" });
    } finally {
      refreshing = null;
      gate.pending = false;
      lastChecks.set(id, Date.now());
    }
  };

  return {
    get,
    read,
    refresh,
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
  projectBridge?: PageSummaryBridge
) {
  const resources = useMemo(() => {
    if (!scope || (!bridge && !projectBridge)) return null;
    const gate = { pending: false };
    return {
      conversation: bridge ? createSummaries(bridge, gate) : null,
      project: projectBridge ? createSummaries(projectBridge, gate) : null
    };
  }, [bridge, projectBridge, scope]);
  return useMemo(
    () =>
      resources ? { resources, cadence, onOpenSettings, settingsOpen } : null,
    [resources, cadence, onOpenSettings, settingsOpen]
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
  const wasSettingsOpen = useRef(settingsOpen);
  useEffect(() => {
    const settingsClosed = wasSettingsOpen.current && !settingsOpen;
    wasSettingsOpen.current = settingsOpen;
    if (!resource || !id || !visible || settingsOpen) return;
    let active = true;
    const check = async (force = false) => {
      if (document.hidden) return;
      await resource.read(id, force);
      if (active && !document.hidden && autoRefresh)
        void resource.refresh(id, cadence);
    };
    void check(settingsClosed);
    const recheck = () => void check();
    const timer = window.setInterval(recheck, checkInterval);
    document.addEventListener("visibilitychange", recheck);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", recheck);
    };
  }, [resource, id, cadence, visible, autoRefresh, settingsOpen]);
  return {
    ...view,
    data: resource ? view.data : null,
    refresh: () => resource?.refresh(id)
  };
}
