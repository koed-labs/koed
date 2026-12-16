import type { RunJournalEntry } from "./journal.js";

export interface ReplayProgress {
  phase: string;
  completed: number;
  total: number;
}

/** Journal-derived counts are attempt completion, never a prediction of elapsed time. */
export function replayProgress(
  entries: readonly RunJournalEntry[],
  totals: Readonly<Record<string, number>>
): ReplayProgress | undefined {
  const latest = entries.at(-1);
  if (!latest) return undefined;
  const phase =
    latest.type === "phase"
      ? latest.phase
      : latest.attemptId.startsWith("source:")
        ? "source_attempts"
        : "replay_execution";
  const prefix =
    phase === "source_attempts"
      ? "source:"
      : phase === "replay_execution"
        ? "replay:"
        : null;
  const settled = new Set<string>();
  const started = new Set<string>();
  if (prefix)
    for (const entry of entries) {
      if (entry.type === "phase" || !entry.attemptId.startsWith(prefix))
        continue;
      if (entry.type === "attempt_state") {
        if (entry.state === "admitted") {
          settled.delete(entry.attemptId);
          started.delete(entry.attemptId);
        }
        if (entry.state === "agent_started") started.add(entry.attemptId);
      } else if (
        started.has(entry.attemptId) ||
        !["setup_failed", "setup_timeout"].includes(entry.failureCategory ?? "")
      )
        settled.add(entry.attemptId);
    }
  const total = totals[phase] ?? 0;
  return { phase, total, completed: Math.min(total, settled.size) };
}
