import { useEffect, useId, useState } from "react";
import { Button, Tooltip, TooltipPopup, TooltipTrigger } from "@koed-labs/ui";
import { Info } from "lucide-react";
import type { DesktopHistoryApi } from "@koed-labs/server";
import type { HistoryLookback } from "@koed-labs/shared/historical-ingestion-progress";
import type {
  DesktopStatusStore,
  StatusSnapshot
} from "../services/desktop-commands.js";
import { useRuntimeSettings } from "./use-runtime-settings.js";
import { HistoryLookbackControl } from "./HistoryLookbackControl.js";
import { historyClients } from "./history-clients.js";
import { HistoryInspector } from "./HistoryInspector.js";
import "./history-settings.css";

export function HistorySettings({
  statusStore,
  status,
  disabled,
  initialClient,
  api = window.koedDesktop?.history
}: {
  statusStore: DesktopStatusStore;
  status: StatusSnapshot;
  disabled: boolean;
  initialClient?: string;
  api?: DesktopHistoryApi;
}) {
  const { snapshot, operation, error, busy, inspect, apply } =
    useRuntimeSettings(api);
  const [draft, setDraft] = useState<{
    value: HistoryLookback;
    revision: string;
  } | null>(null);
  const [dismissed, setDismissed] = useState<string>();
  const [selected, setSelected] = useState(initialClient);
  const countHelpId = useId();
  const clients = historyClients(
    status.status,
    snapshot?.stoppedProgress ?? status.status?.historicalIngestion
  );
  const client = clients.find((item) => item.id === selected) ?? clients[0];
  // An unset preference inherits the range saved by each automatic import.
  // Antigravity uses a separate consent-scoped import.
  const depths = new Set(
    clients
      .filter(
        (item) =>
          item.logo !== "antigravity" &&
          (item.configured || item.progress?.lookbackDays !== undefined)
      )
      .map((item) => item.progress?.lookbackDays ?? "all")
  );
  const mixed = snapshot?.lookbackDays === null && depths.size > 1;
  const saved =
    snapshot?.lookbackDays ??
    (mixed ? null : (depths.values().next().value ?? "all"));
  const changed = draft !== null && draft.value !== saved;
  const stale = changed && draft.revision !== snapshot?.revision;
  const locked =
    disabled ||
    busy ||
    !snapshot ||
    !!snapshot.readOnlyReason ||
    !!error ||
    ((!!status.error || !status.status) &&
      snapshot.runtimeState !== "stopped") ||
    !["running", "stopped"].includes(snapshot.runtimeState);
  const running = snapshot?.runtimeState === "running";
  const failure =
    operation?.id !== dismissed &&
    (operation?.state === "failed" || operation?.state === "interrupted")
      ? operation.message
      : null;
  useEffect(() => {
    void statusStore.refresh();
  }, [statusStore]);
  useEffect(() => {
    if (!operation || operation.state === "running") return;
    if (operation.state === "complete") setDraft(null);
    statusStore.invalidate();
  }, [operation?.id, operation?.state, statusStore]);
  const issue =
    error ??
    failure ??
    (snapshot?.runtimeState === "stopped" ? null : status.error);
  function notice() {
    if (!api) return "History settings are unavailable.";
    if (!snapshot) return "Loading history settings…";
    if (snapshot.readOnlyReason) return snapshot.readOnlyReason;
    if (!status.status && snapshot.runtimeState !== "stopped")
      return "Loading import status…";
    if (!["running", "stopped"].includes(snapshot.runtimeState))
      return "Wait for local services to settle before changing history.";
    if (mixed)
      return "Clients have different saved ranges. Choose a range to use for all automatic imports.";
    if (operation?.state === "complete" && operation.id !== dismissed)
      return operation.message;
    return "Koed keeps previously imported conversations if you shorten the range.";
  }
  return (
    <div className="history-settings">
      <HistoryLookbackControl
        value={draft?.value ?? saved}
        disabled={locked}
        onChange={(value) => {
          setDismissed(operation?.id);
          if (snapshot)
            setDraft(
              value === null || value === saved
                ? null
                : { value, revision: draft?.revision ?? snapshot.revision }
            );
        }}
      >
        {busy ? (
          <p className="range-note" role="status">
            {operation?.state === "running"
              ? operation.message
              : "Applying history settings…"}
          </p>
        ) : changed ? (
          <div className="apply-row">
            <small role={issue || stale ? "alert" : undefined}>
              {stale
                ? "History settings changed. Cancel this edit and review the current range."
                : (issue ??
                  snapshot?.readOnlyReason ??
                  (running
                    ? "Restart Koed to apply this range. Imported conversations stay in Memory."
                    : "This range will apply when local services start. Imported conversations stay in Memory."))}
            </small>
            <div>
              <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
                Cancel
              </Button>
              <Button
                size="sm"
                disabled={locked || stale}
                onClick={() =>
                  snapshot &&
                  void apply({
                    expectedRuntimeEpoch: snapshot.runtimeEpoch,
                    lookbackDays: draft.value,
                    expectedRevision: draft.revision
                  })
                }
              >
                {running ? "Apply and restart" : "Save"}
              </Button>
            </div>
          </div>
        ) : issue ? (
          <div className="apply-row">
            <small role="alert">{issue}</small>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setDismissed(operation?.id);
                void inspect();
                void statusStore.refresh();
              }}
            >
              Refresh
            </Button>
          </div>
        ) : (
          <p className="range-note" role="status">
            {notice()}
          </p>
        )}
      </HistoryLookbackControl>
      <div className="inspector-title">
        <h3>
          Import status
          <Tooltip>
            <TooltipTrigger
              aria-label="How Koed counts conversations"
              aria-describedby={countHelpId}
            >
              <Info size={15} aria-hidden="true" />
            </TooltipTrigger>
            <TooltipPopup
              id={countHelpId}
              role="tooltip"
              className="max-w-72"
              align="start"
            >
              The total includes conversations from every date range that Koed
              searches. It can grow as Koed finds older conversations. The
              sidebar counts skipped and partially imported conversations as
              finished.
            </TooltipPopup>
          </Tooltip>
        </h3>
        {snapshot?.stoppedProgress ? (
          <span>Saved progress</span>
        ) : (
          status.status?.generatedAt && (
            <span title={status.status.generatedAt}>
              {status.error ? "Last known" : "Updated"}{" "}
              {new Date(status.status.generatedAt).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit"
              })}
            </span>
          )
        )}
      </div>
      <HistoryInspector
        clients={clients}
        selected={client}
        select={setSelected}
        unavailable={
          !snapshot?.stoppedProgress && (!!status.error || !status.status)
        }
        stopped={snapshot?.runtimeState === "stopped"}
        enabled={snapshot?.enabled !== false}
      />
    </div>
  );
}
