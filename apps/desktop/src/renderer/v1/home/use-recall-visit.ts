import { useEffect, useMemo, useState } from "react";
import { kinReactionTiming, kinSpinDurationMs } from "@koed-labs/kin-engine";
import type { RecallCue } from "../pixelkin/stage.js";

export const useReducedMotion = () => {
  const query = useMemo(
    () => window.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null,
    []
  );
  const [reduced, setReduced] = useState(query?.matches ?? false);
  useEffect(() => {
    if (!query) return;
    const update = () => setReduced(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [query]);
  return reduced;
};

const returnMs = 700;
type Phase = "enter" | "recall" | "leave" | "done";
type Visit = { key: RecallCue["key"]; phase: Phase; started: number };

// A result can arrive during the entrance. Finish the spin first, then give
// the result its entire playback time. Keep the completed key until the feed
// drops it so the same result cannot bring the visitor back.
export function useRecallVisit(cue: RecallCue | undefined, spin: boolean) {
  const [visit, setVisit] = useState<Visit | null>(null);
  if (visit?.key !== cue?.key) {
    setVisit(
      cue
        ? {
            key: cue.key,
            phase: spin ? "enter" : "recall",
            started: performance.now()
          }
        : null
    );
  }
  const outcome = cue?.outcome;
  const fromMs = cue?.fromMs ?? 0;
  useEffect(() => {
    if (!visit || visit.phase === "done") return;
    const advance = (phase: Phase, delay: number) => {
      const timer = window.setTimeout(
        () =>
          setVisit((current) =>
            current === visit
              ? { ...visit, phase, started: performance.now() }
              : current
          ),
        Math.max(0, delay)
      );
      return () => window.clearTimeout(timer);
    };
    const elapsed = performance.now() - visit.started;
    if (visit.phase === "enter")
      return advance("recall", spin ? kinSpinDurationMs - elapsed : 0);
    if (visit.phase === "leave")
      return advance("done", spin ? returnMs - elapsed : 0);
    if (outcome)
      return advance(
        spin ? "leave" : "done",
        kinReactionTiming.durationMs - fromMs
      );
  }, [visit, outcome, fromMs, spin]);

  if (!cue || !visit || visit.key !== cue.key || visit.phase === "done")
    return null;
  if (visit.phase === "recall") return { reaction: cue, transition: null };
  return {
    reaction: null,
    transition: {
      direction: visit.phase,
      started: visit.started,
      durationMs: visit.phase === "enter" ? kinSpinDurationMs : returnMs
    }
  };
}
