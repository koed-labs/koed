import { useEffect, useRef } from "react";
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

export function AntigravityProfileDialog({
  open,
  command,
  busy,
  copied,
  error,
  onClose,
  onSetup,
  onCopy,
  onCheck
}: {
  open: boolean;
  command: string | undefined;
  busy: boolean;
  copied: boolean;
  error: string | undefined;
  onClose: () => void;
  onSetup: () => void;
  onCopy: () => void;
  onCheck: () => void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (open && command) title.current?.focus();
  }, [open, command]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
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
              : "Sign in to use your Antigravity model"}
          </DialogTitle>
          <DialogDescription>
            {command
              ? "Run the command in your terminal. Paste the sign-in code from the browser into the terminal. Then select Check Antigravity."
              : "Koed uses a separate Antigravity profile for memory tasks. You can sign in with the same Google account."}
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
              onClick={onCopy}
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
        {error && (
          <p className="mt-3 text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <DialogFooter className="flex-wrap items-center gap-5">
          <Button
            variant="ghost"
            className="lp-text-button"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            className="lp-primary-button"
            disabled={busy}
            onClick={command ? onCheck : onSetup}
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
