import { useState } from "react";
import { AiClientLogo } from "../views/personal/AiClientLogo.js";
import {
  Button,
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogHeader,
  DialogFooter
} from "@koed-labs/ui";
import type { GrokBuildReport } from "@koed-labs/server";
import { invokeDesktop } from "../services/desktop-commands.js";
import { grokBuildHealth } from "./client-health.js";
import { ConfirmAction, Row } from "./settings-controls.js";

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

function historyStatus(entry: Entry) {
  if (!entry.connected) return "";
  if (!entry.historyAllowed)
    return entry.historyEnabled
      ? "Historical Import is paused in settings."
      : "Historical Import is off in settings.";
  if (!entry.historyEnabled) return "";
  const progress = entry.historyProgress;
  if (progress?.lastErrorCode) return "Historical Import needs attention.";
  if (progress?.selected == null) return "Waiting for Historical Import.";
  if (progress.selected === 0)
    return "No eligible Conversations in this range.";
  return `History · ${progress.completed} of ${progress.selected} complete, ${progress.skipped} skipped.`;
}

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
        "Koed will register its MCP Server and Capture Hook for local Capture and Personal Project Recall. This leaves your Historical Import permission unchanged. " +
        (desktop
          ? "Desktop shares its .cursor profile with Cursor."
          : "This changes only the selected CLI profile.")
      );
  }
}

export function GrokBuildPreview({ home = false }: { home?: boolean }) {
  if (!window.koedDesktop?.featureFlags?.grokBuildPreview) return null;
  return <Preview home={home} />;
}

function Preview({ home }: { home: boolean }) {
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<GrokBuildReport>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState<{
    operation: Mutation;
    entry: Entry;
  }>();
  async function run(
    operation: "check" | Mutation,
    installation?: Installation
  ) {
    setBusy(true);
    setError(undefined);
    setReport(undefined);
    try {
      const result = await invokeDesktop<GrokBuildReport>(
        operation === "enable" || operation === "disable"
          ? `${operation}_grok_build_history`
          : `${operation}_grok_build`,
        installation ? { installation, operatorConsented: true } : undefined
      );
      if (
        result?.client !== "grok-build" ||
        !Array.isArray(result.installations)
      )
        throw new Error("Missing registration status");
      setReport(result);
      setError(result.error);
    } catch {
      setError(
        "Koed could not verify Grok Build settings. Check again before making changes."
      );
    } finally {
      setBusy(false);
    }
  }
  const show = () => {
    setOpen(true);
    void run("check");
  };
  return (
    <>
      {home ? (
        <li>
          <button
            type="button"
            className="v1-home-keycap"
            data-client="grok-build"
            title="Grok Build · Preview"
            aria-label="Manage Grok Build preview"
            aria-haspopup="dialog"
            disabled={busy}
            onClick={show}
          >
            <AiClientLogo id="grok-build" />
          </button>
          <span className="v1-home-pill">Grok Build · Preview</span>
        </li>
      ) : (
        <Button variant="outline" size="sm" disabled={busy} onClick={show}>
          Grok Build · Preview
        </Button>
      )}
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!busy) {
            setOpen(value);
            setPending(undefined);
          }
        }}
      >
        <DialogPopup
          className="v1-settings-confirm v1-app v1-project-ui"
          showCloseButton={false}
        >
          <DialogHeader>
            <DialogTitle>Grok Build</DialogTitle>
            <DialogDescription>
              Developer preview. Use disposable profiles and keep your existing
              Memory Model. Koed captures new turns in the CLI and the Desktop
              editor chat. The Agents Window does not provide the required
              transcript. Historical Import stays off until you choose Import
              history.
            </DialogDescription>
          </DialogHeader>
          {busy && <p role="status">Checking Grok Build settings…</p>}
          {error && <p role="alert">{error}</p>}
          {report?.installations.map((entry) => {
            const { installation, connected, installed, configured } = entry;
            const action = (operation: Mutation) => (
              <Button
                size="sm"
                variant="outline"
                aria-label={
                  actions[operation] + " Grok Build " + label(installation)
                }
                onClick={() => setPending({ operation, entry })}
              >
                {actions[operation]}
              </Button>
            );
            const profile =
              entry.profileKind === "shared-cursor"
                ? "Shared Cursor profile"
                : entry.profileKind === "custom"
                  ? "Custom GROK_HOME"
                  : entry.profileKind === "default"
                    ? "Default profile"
                    : "";
            const description = [
              profile && profile + ".",
              grokBuildHealth(entry),
              historyStatus(entry)
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <Row
                key={installation}
                title={[label(installation), entry.version]
                  .filter(Boolean)
                  .join(" ")}
                description={description}
              >
                {installed &&
                  !configured &&
                  action(connected ? "repair" : "setup")}
                {connected && entry.historyEnabled && action("disable")}
                {connected &&
                  configured &&
                  entry.historyAllowed &&
                  !entry.historyEnabled &&
                  action("enable")}
                {connected && action("remove")}
              </Row>
            );
          })}
          {report?.nextStep && <p role="status">{report.nextStep}</p>}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void run("check")}
            >
              Check again
            </Button>
            <Button disabled={busy} onClick={() => setOpen(false)}>
              Done
            </Button>
          </DialogFooter>
          {pending && (
            <ConfirmAction
              title={
                actions[pending.operation] +
                " Grok Build " +
                label(pending.entry.installation) +
                "?"
              }
              description={confirmation(pending.operation, pending.entry)}
              label={actions[pending.operation]}
              destructive={pending.operation === "remove"}
              close={() => setPending(undefined)}
              confirm={() =>
                void run(pending.operation, pending.entry.installation)
              }
            />
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
}
