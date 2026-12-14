import type { HistorySnapshot } from "@koed-labs/server";
import { useCallback, useEffect, useRef, useState } from "react";
import type { HistoryPreference } from "@koed-labs/shared/historical-ingestion-progress";
import { useRuntimeSettings } from "../use-runtime-settings.js";

// A saved range alone cannot release the hold. Only an explicit confirmation
// against the running settings can start historical imports.
export function useHistoryConfirmation(
  choice: HistoryPreference | null,
  disabled: boolean,
  onContinue: () => void
) {
  const api = window.koedDesktop?.history;
  const { snapshot, operation, busy, error, inspect, apply } =
    useRuntimeSettings(api);
  const [issue, setIssue] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [pending, setPending] = useState<{
    id: string;
    value: HistoryPreference;
  } | null>(null);
  const locked = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const managed = snapshot?.managedBy;
  const value =
    managed === "external"
      ? null
      : managed
        ? snapshot.enabled
          ? snapshot.lookbackDays
          : "none"
        : choice;
  const working = (busy && !error) || checking || !!pending;
  const unavailable = !api
    ? "History settings are unavailable. Reopen Koed and try again."
    : (error ??
      (managed ? null : snapshot?.readOnlyReason) ??
      (snapshot && snapshot.runtimeState !== "running" && !working
        ? "Koed is not ready. Reopen the app and try again."
        : null));
  const blocked = disabled || working || !snapshot || !!unavailable;

  const release = useCallback(
    async (current: HistorySnapshot) => {
      if (!api) return;
      setChecking(true);
      try {
        await api.confirm({
          expectedRevision: current.revision,
          expectedRuntimeEpoch: current.runtimeEpoch
        });
        if (mounted.current) onContinue();
      } catch (cause) {
        locked.current = false;
        if (mounted.current)
          setIssue(
            cause instanceof Error
              ? cause.message
              : "Koed could not confirm your choice. Try again."
          );
      } finally {
        if (mounted.current) setChecking(false);
      }
    },
    [api, onContinue]
  );
  useEffect(() => {
    if (!pending || (!error && (busy || disabled))) return;
    // A reload, failure or a different operation requires another confirmation.
    setPending(null);
    if (
      !error &&
      operation?.id === pending.id &&
      operation.state === "complete" &&
      snapshot?.runtimeState === "running" &&
      snapshot.lookbackDays === pending.value &&
      !snapshot.readOnlyReason
    ) {
      void release(snapshot);
      return;
    }
    locked.current = false;
    setIssue(
      error ??
        (operation?.id === pending.id && operation.state !== "complete"
          ? operation.message
          : "History settings changed. Review your choice and try again.")
    );
  }, [pending, busy, disabled, error, operation, snapshot, release]);

  async function confirm() {
    if (
      blocked ||
      locked.current ||
      !snapshot ||
      (value === null && managed !== "external")
    )
      return;
    locked.current = true;
    setIssue(null);
    setChecking(true);
    try {
      if (managed || snapshot.lookbackDays === value) {
        await release(snapshot);
        return;
      } else if (value !== null) {
        const next = await apply({
          lookbackDays: value,
          expectedRevision: snapshot.revision,
          expectedRuntimeEpoch: snapshot.runtimeEpoch
        });
        if (!mounted.current) return;
        if (next?.operation) {
          setPending({ id: next.operation.id, value });
          return;
        }
        if (next)
          setIssue("Koed could not confirm the history setting. Try again.");
      }
      locked.current = false;
    } finally {
      if (mounted.current) setChecking(false);
    }
  }

  return {
    managed,
    value,
    blocked,
    working,
    loading: !snapshot && !unavailable,
    confirm,
    problem: unavailable ?? issue,
    clearIssue: () => setIssue(null),
    refresh: api
      ? () => {
          setIssue(null);
          void inspect();
        }
      : undefined
  };
}
