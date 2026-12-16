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
import { grokConnectionAction, grokTarget } from "./onboarding/model.js";
import { ClientIcon } from "./ClientIcon.js";

type Entry = GrokBuildReport["installations"][number];
type Installation = Entry["installation"] | "both";
const actions = {
  enable: "Import history",
  disable: "Stop import",
  setup: "Connect",
  repair: "Repair",
  remove: "Disconnect"
} as const;
type Mutation = keyof typeof actions;
type Pending = {
  operation: Mutation;
  installation: Installation;
  description: string;
};

function confirmation(operation: Mutation, entries: Entry[]) {
  const desktop = entries.some((e) => e.installation === "desktop");
  const scope =
    entries.length > 1
      ? "the CLI and Desktop"
      : desktop
        ? "Desktop"
        : "the CLI";
  switch (operation) {
    case "enable": {
      const days = entries[0]?.historyLookbackDays;
      const range =
        typeof days === "number"
          ? "in the last " + days + " days"
          : "across all dates";
      return (
        "Koed will import eligible Conversations from " +
        scope +
        " " +
        range +
        " that were last active before you connected each installation. " +
        (desktop ? "This includes compatible Cursor Conversations. " : "") +
        "Changing your history range later can include more Conversations."
      );
    }
    case "disable":
      return "Koed will stop importing earlier Conversations. Live Capture will continue and saved Memory will stay available.";
    case "remove":
      return (
        "Koed will revoke access and remove its entries for " +
        scope +
        ". Previously saved Memory stays available."
      );
    default:
      return (
        "Koed will register its MCP Server and Capture Hook in " +
        scope +
        " for local Capture and Personal Project Recall. " +
        (operation === "repair"
          ? "Repair keeps your history choice. "
          : entries.some((e) => e.historyAllowed)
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
  const [pending, setPending] = useState<Pending | null>(null);
  const entries = report.installations;
  const connected = entries.filter((e) => e.connected);
  const primary = grokConnectionAction(entries);
  const operations: Mutation[] = [];
  if (connected.length) {
    if (connected.some((e) => e.historyEnabled)) operations.push("disable");
    if (
      connected.some((e) => !e.historyEnabled) &&
      connected.every(
        (e) => e.historyAllowed && e.configured && !e.historyPending
      )
    )
      operations.push("enable");
    operations.push("remove");
  }
  function choose(operation: Mutation, targets = connected) {
    const installation = grokTarget(targets);
    if (installation)
      setPending({
        operation,
        installation,
        description: confirmation(operation, targets)
      });
  }
  async function run() {
    if (!pending) return;
    const { installation, operation } = pending;
    try {
      const result = await statusStore.run<GrokBuildReport>(
        operation === "enable" || operation === "disable"
          ? `${operation}_grok_build_history`
          : `${operation}_grok_build`,
        { installation, operatorConsented: true }
      );
      if (!result?.ok)
        throw new Error(result?.error ?? "Check Grok Build and try again.");
      refreshModels();
    } catch (cause) {
      onError(
        "Could not update Grok Build.",
        cause instanceof Error ? cause.message : undefined
      );
    }
  }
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
        {health.version && <small>{health.version}</small>}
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
            aria-label={actions[primary.operation] + " Grok Build"}
            onClick={() => choose(primary.operation, primary.targets)}
          >
            {actions[primary.operation]}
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
            {operations.map((operation) => (
              <DropdownMenuItem
                key={operation}
                onClick={() => choose(operation)}
              >
                {actions[operation]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuPopup>
        </DropdownMenu>
      </div>
      {pending && (
        <ConfirmAction
          title={actions[pending.operation] + " · Grok Build?"}
          label={actions[pending.operation]}
          destructive={pending.operation === "remove"}
          description={pending.description}
          close={() => setPending(null)}
          confirm={() => void run()}
        />
      )}
    </div>
  );
}
