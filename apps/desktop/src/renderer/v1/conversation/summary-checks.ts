import {
  pageSummaryBatchLimit,
  type ConversationSummaryState,
  type PageSummaryRequest
} from "@koed-labs/shared/floating-kin";
import type { ReadPageSummaryBatch } from "../../../ipc/floating-kin-protocol.js";

const checkInterval = 15_000;
// Even mounting and scrolling at once must leave room for other control calls.
const batchSpacing = 3_000;
type State = ConversationSummaryState | null;
type Check = {
  target: PageSummaryRequest;
  load: () => Promise<State>;
  read: (load: () => Promise<State>) => Promise<void> | undefined;
  afterRead: () => void;
};
type Entry = { due: number; checks: Set<Check> };

export function createSummaryChecks(batch?: ReadPageSummaryBatch) {
  const entries = new Map<string, Entry>();
  let timer: number | undefined;
  let queued = false;
  let running = false;
  let nextBatch = 0;
  let batchLimit = pageSummaryBatchLimit;

  const cancelTimer = () => window.clearTimeout(timer);
  const wake = () => {
    cancelTimer();
    if (running || queued || !entries.size || document.hidden) return;
    let due = Infinity;
    for (const entry of entries.values()) due = Math.min(due, entry.due);
    const delay = Math.max(nextBatch, due) - Date.now();
    if (delay > 0) timer = window.setTimeout(wake, delay);
    else {
      queued = true;
      void Promise.resolve().then(run);
    }
  };

  const run = async () => {
    queued = false;
    if (running || document.hidden || Date.now() < nextBatch) return wake();
    const now = Date.now();
    const due = [...entries.values()]
      .filter((entry) => entry.due <= now)
      .sort((a, b) => a.due - b.due)
      .slice(0, batch ? batchLimit : undefined);
    if (!due.length) return wake();
    const checks = due.flatMap((entry) => [...entry.checks].slice(0, 1));
    for (const entry of due) entry.due = now + checkInterval;
    running = true;
    let retries: Entry[] = [];
    const result =
      batch &&
      Promise.resolve().then(async () => {
        const response = await batch(checks.map((check) => check.target));
        if (
          response.status === "busy" ||
          (response.status === "ready" && response.retryAfterMs)
        ) {
          nextBatch = Math.max(
            nextBatch,
            Date.now() + (response.retryAfterMs ?? 60_000)
          );
          retries =
            response.status === "busy"
              ? due
              : due.filter((_, index) => !response.states[index]);
          if (retries.length)
            batchLimit = Math.min(
              batchLimit,
              Math.max(1, Math.floor(checks.length / 2))
            );
        }
        return response.status === "ready" &&
          response.states.length === checks.length
          ? response.states
          : [];
      });
    if (batch) nextBatch = now + batchSpacing;
    try {
      await Promise.all(
        checks.map(async (check, index) =>
          check.read(
            result ? async () => (await result)[index] ?? null : check.load
          )
        )
      );
      // The batch can still be running if all selected cards were refreshing.
      await result;
      due.forEach((entry) =>
        entry.checks.forEach((check) => check.afterRead())
      );
    } catch {
      // Individual reads report unavailable; the scheduler remains live.
    } finally {
      for (const entry of retries) entry.due = Date.now();
      running = false;
      wake();
    }
  };

  const onVisibility = () => {
    if (!document.hidden)
      for (const entry of entries.values()) entry.due = Date.now();
    wake();
  };
  return {
    watch(key: string, check: Check, onInactive: () => void) {
      if (!entries.size)
        document.addEventListener("visibilitychange", onVisibility);
      const entry = entries.get(key) ?? {
        due: Date.now(),
        checks: new Set<Check>()
      };
      entry.checks.add(check);
      entries.set(key, entry);
      wake();
      return () => {
        entry.checks.delete(check);
        if (!entry.checks.size) {
          entries.delete(key);
          onInactive();
        }
        if (!entries.size)
          document.removeEventListener("visibilitychange", onVisibility);
        wake();
      };
    }
  };
}
