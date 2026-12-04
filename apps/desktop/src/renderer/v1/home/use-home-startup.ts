import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KoedServerStatus } from "../../../types.js";
import {
  selectHomeView,
  type HomeProblem,
  type HomeProjectEntry,
  type HomeView
} from "./home-model.js";

export const HOME_STARTUP_GRACE_MS = 30_000;
const HOME_ONBOARDING_IMPORT_WAIT_MS = 30_000;

export type HomeOnboardingPhase = "preparing" | "importing" | "ready";

export function useHomeOnboardingPhase({
  pending,
  replay,
  homeReady,
  importing
}: {
  pending: boolean;
  replay: boolean;
  homeReady: boolean;
  importing: boolean;
}): HomeOnboardingPhase | null {
  const [canStart, setCanStart] = useState(false);
  useEffect(() => {
    if (!pending) {
      setCanStart(false);
      return;
    }
    if (replay || !homeReady || canStart) return;
    if (!importing) {
      setCanStart(true);
      return;
    }
    // Offer the tour even if import keeps waiting or retrying.
    const timer = window.setTimeout(
      () => setCanStart(true),
      HOME_ONBOARDING_IMPORT_WAIT_MS
    );
    return () => window.clearTimeout(timer);
  }, [pending, replay, homeReady, importing, canStart]);

  if (!pending) return null;
  if (replay) return "ready";
  if (!homeReady) return "preparing";
  return importing && !canStart ? "importing" : "ready";
}

export function useHomeOnboardingHandoff(
  waiting: HomeOnboardingPhase | null,
  canLeave: boolean
) {
  const previousPhase = useRef<HomeOnboardingPhase | null>(null);
  const [outgoing, setOutgoing] = useState<HomeOnboardingPhase | null>(null);
  useLayoutEffect(() => {
    const previous = previousPhase.current;
    previousPhase.current = waiting;
    if (waiting || !canLeave) setOutgoing(null);
    else if (
      previous &&
      !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    )
      setOutgoing(previous);
  }, [waiting, canLeave]);

  const phase = canLeave && !waiting ? outgoing : null;
  useEffect(() => {
    if (!phase) return;
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const finish = () => {
      if (motion?.matches) setOutgoing(null);
    };
    finish();
    motion?.addEventListener("change", finish);
    return () => motion?.removeEventListener("change", finish);
  }, [phase]);

  return { phase, finish: () => setOutgoing(null) };
}

// Lives with the app, so returning to Home never restarts the launch grace.
export function useHomeStartup(
  status: KoedServerStatus | null,
  projects: readonly HomeProjectEntry[] | null,
  {
    enabled,
    starting = false,
    earlyInventory = false,
    showHomeWhileImporting = false
  }: {
    enabled: boolean;
    starting?: boolean;
    earlyInventory?: boolean;
    showHomeWhileImporting?: boolean;
  }
): { view: HomeView; startupPending: boolean } {
  const [expired, setExpired] = useState(false);
  const [hasBeenReady, setHasBeenReady] = useState(false);
  const ready = Boolean(
    status?.api.state === "healthy" &&
    status.database?.state === "healthy" &&
    status.lifecycle?.state !== "stopped" &&
    status.lifecycle?.state !== "unavailable"
  );
  useEffect(() => {
    if (enabled && ready) setHasBeenReady(true);
  }, [enabled, ready]);
  useEffect(() => {
    if (!enabled || ready || hasBeenReady || expired) return;
    const timer = window.setTimeout(
      () => setExpired(true),
      HOME_STARTUP_GRACE_MS
    );
    return () => window.clearTimeout(timer);
  }, [enabled, ready, hasBeenReady, expired]);

  const startupPending = enabled && !ready && !hasBeenReady && !expired;
  if (startupPending && earlyInventory && projects?.length)
    return {
      view: { kind: "projects", warnings: [] },
      startupPending
    };
  if (startupPending || starting)
    return { view: { kind: "loading" }, startupPending };
  const selected = selectHomeView(status, projects, showHomeWhileImporting);
  if (
    enabled &&
    !ready &&
    (expired || hasBeenReady) &&
    selected.kind !== "attention"
  ) {
    const problem: HomeProblem = {
      id: "services",
      title: "Koed services",
      message:
        "Koed’s local services aren’t responding. Starting Koed again usually fixes this.",
      action: { command: "start", label: "Start Koed", requiresConsent: false }
    };
    return {
      view: { kind: "attention", problems: [problem], primary: problem },
      startupPending
    };
  }
  return { view: selected, startupPending };
}
