import { useState } from "react";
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

type Installation = GrokBuildReport["installations"][number]["installation"];
const actions = {
  setup: "Connect",
  repair: "Repair",
  remove: "Disconnect"
} as const;
type Mutation = keyof typeof actions;
const label = (id: Installation) => (id === "cli" ? "CLI" : "Desktop");

export function GrokBuildPreview() {
  if (!window.koedDesktop?.featureFlags?.grokBuildPreview) return null;
  return <Preview />;
}

function Preview() {
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<GrokBuildReport>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState<{
    operation: Mutation;
    installation: Installation;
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
        `${operation}_grok_build`,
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
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() => {
          setOpen(true);
          void run("check");
        }}
      >
        Grok Build · Preview
      </Button>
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
              transcript. Historical Import stays off.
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
                onClick={() => setPending({ operation, installation })}
              >
                {actions[operation]}
              </Button>
            );
            return (
              <Row
                key={installation}
                title={label(installation)}
                description={grokBuildHealth(entry)}
              >
                {installed &&
                  !configured &&
                  action(connected ? "repair" : "setup")}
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
                label(pending.installation) +
                "?"
              }
              description={
                pending.operation === "remove"
                  ? "Koed will revoke access and remove its entries for this installation. Previously saved Memory stays available."
                  : "Koed will register its MCP Server and Capture Hook for local Capture and Personal Project Recall. Historical Import stays off. " +
                    (pending.installation === "desktop"
                      ? "Desktop shares its .cursor profile with Cursor. Use a separate test account with no Cursor activity."
                      : "This changes only the selected CLI profile.")
              }
              label={actions[pending.operation]}
              destructive={pending.operation === "remove"}
              close={() => setPending(undefined)}
              confirm={() => void run(pending.operation, pending.installation)}
            />
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
}
