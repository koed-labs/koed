import { useEffect, useState } from "react";
import type {
  FloatingRecall,
  RecallProject
} from "../../../ipc/floating-kin-protocol.js";
import { kinReactionTiming, kinReactions } from "@koed-labs/kin-engine";
import type { RecallCue } from "../pixelkin/stage.js";
import { retryAfterMillis } from "../../../local-api-errors.js";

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
// Bound each IPC read, including any credential or origin refresh. A healthy
// feed can keep confirming the same running task indefinitely.
const readDeadlineMs = 10_000;
const activePollMs = 1000;
const idlePollMs = 3000;

// Leave Reading out of live recall while the book artwork is under review.
const recallGestures = kinReactions.filter((kind) => kind !== "reading");

// Each task gets a random UUID at acceptance. Its final byte gives every
// targeted Kin the same random choice, even after leaving and reopening Home.
function gesture(id: string) {
  return recallGestures[parseInt(id.slice(-2), 16) % recallGestures.length]!;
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
    // The server orders active work first, newest first. An older result
    // cannot interrupt a running recall or replay once that recall ends.
    for (const { id, projectIds, outcome, widgetProject } of tasks) {
      for (const project of widget ? [null] : (projectIds ?? [null])) {
        if (next.has(project)) continue;
        const previous = playing.get(project);
        if (previous?.key === id && previous.outcome === outcome) {
          next.set(project, previous);
        } else if (outcome === null || (seen && !seen.has(id))) {
          // A fast recall can arrive already finished. Play it once in full.
          // On the initial read, ignore results that predate opening Home.
          next.set(project, {
            key: id,
            kind: gesture(id),
            outcome,
            ...(widgetProject && { widgetProject })
          });
        } else if (previous?.key === id) {
          next.set(project, {
            ...previous,
            outcome,
            fromMs: kinReactionTiming.outcomeMs
          });
        }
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
  useEffect(() => {
    if (!read || !scope) return;
    let timer: number | undefined;
    let generation = 0;
    const restart = () => {
      ++generation;
      window.clearTimeout(timer);
      setCurrent(null);
      if (document.hidden) return;
      let play = createRecallPlayer(widget);
      let owner: string | undefined;
      let delay = activePollMs;
      const poll = async () => {
        const attempt = ++generation;
        const disconnected = (retryAfterMs = 0) => {
          if (attempt !== generation) return;
          ++generation; // Ignore either settlement of a timed-out IPC call.
          window.clearTimeout(timer);
          play(null);
          setCurrent(null);
          delay = Math.min(delay * 2, 30000);
          timer = window.setTimeout(
            () => void poll(),
            Math.max(delay, retryAfterMs)
          );
        };
        timer = window.setTimeout(disconnected, readDeadlineMs);
        try {
          const snapshot = await read(scope);
          if (attempt !== generation) return;
          if (snapshot && "retryAfterMs" in snapshot) {
            disconnected(retryAfterMillis(snapshot));
            return;
          }
          window.clearTimeout(timer);
          if (owner !== snapshot?.ownerUserId) {
            owner = snapshot?.ownerUserId;
            play = createRecallPlayer(widget);
          }
          const cues = snapshot ? play(snapshot.tasks) : idle;
          setCurrent((old) =>
            old?.scope === scope && old.cues === cues ? old : { scope, cues }
          );
          delay = activePollMs;
          timer = window.setTimeout(
            () => void poll(),
            snapshot?.tasks.some(({ outcome }) => outcome === null)
              ? activePollMs
              : idlePollMs
          );
        } catch {
          // Losing the connection is not a recall failure.
          disconnected();
        }
      };
      void poll();
    };
    restart();
    document.addEventListener("visibilitychange", restart);
    return () => {
      ++generation;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", restart);
    };
  }, [read, scope, widget]);
  return read && current?.scope === scope ? (current?.cues ?? idle) : idle;
}
