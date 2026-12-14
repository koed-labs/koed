import { useEffect, useRef, useState } from "react";
import type {
  FloatingRecall,
  RecallProject
} from "../../../ipc/floating-kin-protocol.js";
import { kinReactionTiming, kinReactions } from "@koed-labs/kin-engine";
import type { RecallCue } from "../pixelkin/stage.js";
import { retryAfterMillis } from "../../../local-api-errors.js";
import { readLiveRecallWithDeadline } from "../live-recall-read.js";

export type HomeRecall = {
  scope: string;
  read: (
    scope: string
  ) => Promise<FloatingRecall | { retryAfterMs: number } | null>;
  widget?: boolean;
};

export type LiveCue = RecallCue & {
  key: string;
  widgetProject?: RecallProject;
};
// null is the Chief on Home, or the single available spot in the widget.
type Cues = ReadonlyMap<string | null, LiveCue>;
const idle: Cues = new Map();
const activePollMs = 1000;
const idlePollMs = 3000;

// Each task gets a random UUID at acceptance. Its final byte gives every
// targeted Kin the same random choice, even after leaving and reopening Home.
function gesture(id: string) {
  return kinReactions[parseInt(id.slice(-2), 16) % kinReactions.length]!;
}

export function createRecallPlayer(widget = false) {
  let seen: Set<string> | undefined;
  let playing = idle;
  return (tasks: FloatingRecall["tasks"] | null): Cues => {
    if (tasks === null) {
      // Hide everything during a gap. Remember unfinished tasks so their real
      // outcomes can still play on recovery, without replaying old endings.
      playing = new Map([...playing].filter(([, cue]) => cue.outcome === null));
      return idle;
    }
    const next = new Map<string | null, LiveCue>();
    const now = performance.now();
    // The server orders active work first, newest first. An older result
    // cannot interrupt a running recall or replay once that recall ends.
    for (const { id, projectIds, outcome, widgetProject } of tasks) {
      for (const project of widget ? [null] : (projectIds ?? [null])) {
        if (next.has(project)) continue;
        const previous = playing.get(project);
        if (previous?.key === id && previous.outcome === outcome) {
          next.set(project, previous);
          continue;
        }
        let cue: LiveCue | undefined;
        if (outcome === null || (seen && !seen.has(id))) {
          // A fast recall can arrive already finished. Play it once in full.
          // On the initial read, ignore results that predate opening Home.
          cue = {
            key: id,
            kind: gesture(id),
            outcome,
            ...(widgetProject && { widgetProject })
          };
        } else if (previous?.key === id) {
          cue = {
            ...previous,
            outcome,
            fromMs: kinReactionTiming.outcomeMs
          };
        }
        if (!cue) continue;
        // Project endings follow the feed's clock even when a Kin leaves the
        // stage. The Chief and widget have their own timing for entrance spins.
        if (project !== null && outcome !== null)
          cue.startedAt = now - (cue.fromMs ?? 0);
        next.set(project, cue);
      }
    }
    seen = new Set(tasks.map(({ id }) => id));
    if (
      playing.size !== next.size ||
      [...next].some(([id, cue]) => playing.get(id) !== cue)
    )
      playing = next.size ? next : idle;
    return playing;
  };
}

export function useLiveRecall(source?: HomeRecall): Cues {
  const { read, scope, widget } = source ?? {};
  const [current, setCurrent] = useState<{ scope: string; cues: Cues } | null>(
    null
  );
  const rateLimit = useRef<{ scope: string; retryAt: number } | null>(null);
  useEffect(() => {
    if (rateLimit.current?.scope !== scope) rateLimit.current = null;
    if (!read || !scope) return;
    let timer: number | undefined;
    let playbackTimer: number | undefined;
    let generation = 0;
    const publish = (cues: Cues) => {
      window.clearTimeout(playbackTimer);
      const now = performance.now();
      let nextEnding = Infinity;
      const visible = new Map<string | null, LiveCue>();
      for (const [project, cue] of cues) {
        if (cue.startedAt !== undefined) {
          const end = cue.startedAt + kinReactionTiming.durationMs;
          if (end <= now) continue;
          nextEnding = Math.min(nextEnding, end);
        }
        visible.set(project, cue);
      }
      setCurrent((old) =>
        old?.scope === scope &&
        old.cues.size === visible.size &&
        [...visible].every(([project, cue]) => old.cues.get(project) === cue)
          ? old
          : { scope, cues: visible.size ? visible : idle }
      );
      if (Number.isFinite(nextEnding))
        playbackTimer = window.setTimeout(
          () => publish(cues),
          Math.ceil(nextEnding - now)
        );
    };
    const restart = () => {
      const currentGeneration = ++generation;
      window.clearTimeout(timer);
      window.clearTimeout(playbackTimer);
      setCurrent(null);
      if (document.hidden) return;
      let play = createRecallPlayer(widget);
      let owner: string | undefined;
      let delay = activePollMs;
      const poll = async () => {
        try {
          const snapshot = await readLiveRecallWithDeadline(() => read(scope));
          if (currentGeneration !== generation) return;
          if (snapshot && "retryAfterMs" in snapshot) throw snapshot;
          if (owner !== snapshot?.ownerUserId) {
            owner = snapshot?.ownerUserId;
            play = createRecallPlayer(widget);
          }
          publish(snapshot ? play(snapshot.tasks) : idle);
          delay = activePollMs;
          timer = window.setTimeout(
            () => void poll(),
            snapshot?.tasks.some(({ outcome }) => outcome === null)
              ? activePollMs
              : idlePollMs
          );
        } catch (cause) {
          if (currentGeneration !== generation) return;
          // Losing the connection is not a recall failure.
          publish(play(null));
          delay = Math.min(delay * 2, 30_000);
          const retryAfterMs = retryAfterMillis(cause);
          if (retryAfterMs > 0)
            rateLimit.current = { scope, retryAt: Date.now() + retryAfterMs };
          timer = window.setTimeout(
            () => void poll(),
            Math.max(delay, retryAfterMs)
          );
        }
      };
      const remaining = (rateLimit.current?.retryAt ?? 0) - Date.now();
      if (remaining > 0)
        timer = window.setTimeout(() => void poll(), remaining);
      else void poll();
    };
    restart();
    document.addEventListener("visibilitychange", restart);
    return () => {
      ++generation;
      window.clearTimeout(timer);
      window.clearTimeout(playbackTimer);
      document.removeEventListener("visibilitychange", restart);
    };
  }, [read, scope, widget]);
  return read && current?.scope === scope ? (current?.cues ?? idle) : idle;
}
