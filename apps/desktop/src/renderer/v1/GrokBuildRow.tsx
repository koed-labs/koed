import { useState, type RefObject, type Ref } from "react";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuPopup,
  DropdownMenuTrigger
} from "@koed-labs/ui";
import { Ellipsis } from "lucide-react";
import type { GrokBuildReport } from "@koed-labs/server";
import type { DesktopStatusStore } from "../services/desktop-commands.js";
import {
  clientConnectionLabels,
  type AiClientHealth
} from "./client-health.js";
import { ConfirmAction } from "./settings-controls.js";
import { ClientIcon } from "./ClientIcon.js";

type Entry = GrokBuildReport["installations"][number];
type Installation = Entry["installation"];
const actions = {
  enable: "Import history",
  disable: "Stop import",
  setup: "Connect",
  repair: "Repair",
  remove: "Disconnect"
} as const;
type Mutation = keyof typeof actions;
const label = (id: Installation) => (id === "cli" ? "CLI" : "Desktop");

function confirmation(operation: Mutation, entry: Entry) {
  const desktop = entry.installation === "desktop";
  switch (operation) {
    case "enable": {
      const range =
        typeof entry.historyLookbackDays === "number"
          ? "in the last " + entry.historyLookbackDays + " days"
          : "across all dates";
      const before = entry.historyBefore
        ? new Date(entry.historyBefore).toLocaleString()
        : "the connection date";
      return (
        "Your history setting covers Conversations " +
        range +
        ". Koed will import complete local transcripts with one recorded Folder last active before " +
        before +
        ". " +
        (desktop
          ? "This includes compatible Cursor Conversations as Grok Build Desktop history. "
          : "") +
        "Changing your history range later can include more Conversations."
      );
    }
    case "disable":
      return "Koed will stop importing earlier Conversations. Live Capture will continue and saved Memory will stay available.";
    case "remove":
      return "Koed will revoke access and remove its entries for this installation. Previously saved Memory stays available.";
    default:
      return (
        "Koed will register its MCP Server and Capture Hook for local Capture and Personal Project Recall. " +
        (operation === "repair"
          ? "Repair keeps your history choice. "
          : entry.historyAllowed
            ? "Koed imports earlier conversations within your history range. "
            : "Historical Import is off. ") +
        (desktop
          ? "Desktop shares settings with Cursor. History includes compatible Cursor conversations. Use editor chat for Capture. The Agents Window has no local transcript."
          : "This changes only the selected CLI profile.")
      );
  }
}

export function GrokBuildRow({
  report,
  health,
  ref,
  disabled,
  portal,
  statusStore,
  refreshModels,
  onError,
  onCheck
}: {
  report: GrokBuildReport;
  health: AiClientHealth;
  ref?: Ref<HTMLDivElement>;
  disabled: boolean;
  portal: RefObject<HTMLDivElement | null>;
  statusStore: DesktopStatusStore;
  refreshModels: () => void;
  onError: (message: string, detail?: string) => void;
  onCheck: () => void;
}) {
  const [pending, setPending] = useState<{
    entry: Entry;
    operation: Mutation;
  } | null>(null);
  async function run() {
    if (!pending) return;
    const { entry, operation } = pending;
    try {
      const result = await statusStore.run<GrokBuildReport>(
        operation === "enable" || operation === "disable"
          ? `${operation}_grok_build_history`
          : `${operation}_grok_build`,
        { installation: entry.installation, operatorConsented: true }
      );
      if (!result?.ok)
        throw new Error(
          result?.error ?? "Check the selected installation and try again."
        );
      refreshModels();
    } catch (cause) {
      onError(
        "Could not update Grok Build.",
        cause instanceof Error ? cause.message : undefined
      );
    }
  }
  const entries = report.installations.filter(
    (e) => e.installed || e.connected
  );
  const candidates = entries.filter((e) => e.installed && !e.configured);
  const primary = candidates.length === 1 ? candidates[0] : undefined;
  const primaryOperation = primary?.connected ? "repair" : "setup";
  return (
    <div
      className="client-row"
      data-client="grok-build"
      role="group"
      aria-label="Grok Build"
      tabIndex={-1}
      ref={ref}
    >
      <ClientIcon id="grok-build" />
      <div className="row-copy">
        <strong>Grok Build</strong>
        {entries.map((e) => (
          <small key={e.installation}>
            {[label(e.installation), e.version].filter(Boolean).join(" ")}
            {e.connected && !e.configured
              ? " · Needs attention"
              : entries.length > 1 && !e.connected
                ? " · Not connected"
                : ""}
          </small>
        ))}
      </div>
      <div className="client-actions">
        <Badge variant={health.state === "connected" ? "outline" : "neutral"}>
          {health.state === "connected" && <i className="status-dot" />}
          {clientConnectionLabels[health.state]}
        </Badge>
        {primary && (
          <Button
            className="client-action"
            size="sm"
            variant="outline"
            disabled={disabled}
            aria-label={
              actions[primaryOperation] +
              " Grok Build " +
              label(primary.installation)
            }
            onClick={() =>
              setPending({ operation: primaryOperation, entry: primary })
            }
          >
            {actions[primaryOperation]}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={disabled}
                aria-label="Grok Build actions"
              />
            }
          >
            <Ellipsis />
          </DropdownMenuTrigger>
          <DropdownMenuPopup align="end" portalContainer={portal}>
            <DropdownMenuItem onClick={onCheck}>Check again</DropdownMenuItem>
            {entries.map((entry) => {
              const ops: Mutation[] = [];
              if (entry.installed && !entry.configured)
                ops.push(entry.connected ? "repair" : "setup");
              if (entry.connected) {
                if (entry.historyEnabled) ops.push("disable");
                else if (entry.historyAllowed && entry.configured)
                  ops.push("enable");
                ops.push("remove");
              }
              return ops.map((operation) => (
                <DropdownMenuItem
                  key={entry.installation + operation}
                  onClick={() => setPending({ operation, entry })}
                >
                  {actions[operation]}
                  {operation === "enable" || operation === "disable"
                    ? " · "
                    : " "}
                  {label(entry.installation)}
                </DropdownMenuItem>
              ));
            })}
          </DropdownMenuPopup>
        </DropdownMenu>
      </div>
      {pending && (
        <ConfirmAction
          title={
            actions[pending.operation] +
            " · Grok Build " +
            label(pending.entry.installation) +
            "?"
          }
          label={actions[pending.operation]}
          destructive={pending.operation === "remove"}
          description={confirmation(pending.operation, pending.entry)}
          close={() => setPending(null)}
          confirm={() => void run()}
        />
      )}
    </div>
  );
}
