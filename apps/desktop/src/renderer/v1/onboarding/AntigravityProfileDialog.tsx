import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import {
  Button,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle
} from "@koed-labs/ui";
import type { DesktopStatusStore } from "../../services/desktop-commands.js";
import { antigravityProfileReady } from "../client-health.js";
import {
  SettingsErrorNotice,
  type SettingsError
} from "../settings-controls.js";

const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

export function AntigravityProfileDialog({
  open,
  statusStore,
  error,
  finishSelection,
  onClose,
  onComplete = onClose
}: {
  open: boolean;
  statusStore: DesktopStatusStore;
  error?: SettingsError | null;
  finishSelection?: () => Promise<boolean | null>;
  onClose: () => void;
  onComplete?: () => void;
}) {
  const [command, setCommand] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [failure, setFailure] = useState<SettingsError>();
  const close = () => {
    if (busy) return;
    setFailure(undefined);
    setCopied(false);
    onClose();
  };
  const submit = async () => {
    const message = command
      ? "Could not check Antigravity sign-in."
      : "Could not set up the private Antigravity profile.";
    setBusy(true);
    setFailure(undefined);
    try {
      if (!command) {
        const result = await statusStore.run<{
          ok: boolean;
          loginCommand?: string;
          message?: string;
          error?: string;
        }>("enable_antigravity_memory_profile", { operatorConsented: true });
        if (!result.ok || !result.loginCommand) {
          setFailure({ message, detail: result.error ?? result.message });
          return;
        }
        setCommand(result.loginCommand);
        return;
      }
      const { result, status } = await statusStore.runWithStatus<{
        capabilityRefresh?: { refreshed?: boolean; refreshError?: string };
      }>("check_antigravity");
      if (result?.capabilityRefresh?.refreshed === false) {
        setFailure({ message, detail: result.capabilityRefresh.refreshError });
        return;
      }
      const ready = finishSelection
        ? await finishSelection()
        : antigravityProfileReady(status) || null;
      if (ready === null)
        setFailure({
          message:
            "Sign in from your terminal. Then select Check Antigravity again."
        });
      else if (ready) onComplete();
    } catch (cause) {
      setFailure({ message, detail: errorText(cause) });
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    if (!command) return;
    try {
      const clipboard = window.koedDesktop?.clipboard;
      if (!clipboard) {
        setFailure({ message: "Select the command to copy it." });
        return;
      }
      await clipboard.writeText(command);
      setCopied(true);
      setFailure(undefined);
    } catch (cause) {
      setFailure({
        message:
          "Could not copy the sign-in command. Select the command to copy it.",
        detail: errorText(cause)
      });
    }
  };
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (open && command) title.current?.focus();
  }, [open, command]);
  const issue = failure ?? error;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      disablePointerDismissal={busy}
    >
      <DialogPopup
        showCloseButton={false}
        className="lp-profile-dialog rounded-2xl"
      >
        <DialogHeader className="pr-0">
          <DialogTitle ref={title} tabIndex={-1} className="outline-none">
            {command
              ? "Sign in to Antigravity"
              : finishSelection
                ? "Sign in to use your Antigravity model"
                : "Use Antigravity for memory tasks"}
          </DialogTitle>
          <DialogDescription>
            {command
              ? `Run the command in ${navigator.platform.startsWith("Win") ? "PowerShell" : "your terminal"}. Paste the sign-in code from the browser into the terminal. Then select Check Antigravity.`
              : finishSelection
                ? "Koed uses a separate Antigravity profile for memory tasks. You can sign in with the same Google account."
                : "Koed uses a separate profile for memory tasks. You can sign in with the same Google account now or later in Settings. Your current Memory Model stays the same."}
          </DialogDescription>
        </DialogHeader>
        {command && (
          <div className="flex min-w-0 items-start gap-2 rounded-lg border bg-muted p-2 pl-3">
            <pre className="m-0 max-h-32 min-w-0 flex-1 overflow-auto py-1 text-xs whitespace-pre-wrap [overflow-wrap:anywhere] select-text">
              <code>{command}</code>
            </pre>
            <Button
              className="lp-profile-copy"
              variant="ghost"
              size="icon-sm"
              aria-label="Copy sign-in command"
              title={copied ? "Copied" : "Copy sign-in command"}
              onClick={() => void copy()}
            >
              {copied ? (
                <Check aria-hidden="true" />
              ) : (
                <Copy aria-hidden="true" />
              )}
            </Button>
            <span className="sr-only" role="status">
              {copied ? "Sign-in command copied." : ""}
            </span>
          </div>
        )}
        {issue && (
          <div className="mt-3 text-sm text-destructive">
            <SettingsErrorNotice {...issue} />
          </div>
        )}
        <DialogFooter className="flex-wrap items-center gap-5">
          <Button
            variant="ghost"
            className="lp-text-button"
            disabled={busy}
            onClick={close}
          >
            Cancel
          </Button>
          <Button
            className="lp-primary-button"
            disabled={busy}
            onClick={() => void submit()}
          >
            {command
              ? busy
                ? "Checking…"
                : "Check Antigravity"
              : busy
                ? "Setting up…"
                : "Set up private profile"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
