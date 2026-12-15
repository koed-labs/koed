import { Button, Spinner } from "@koed-labs/ui";
import "./cli-install-settings.css";
import type { LauncherStatus } from "../../../cli-install/launcher.js";
import {
  Check,
  CircleAlert,
  CircleCheck,
  ShieldCheck,
  Terminal
} from "lucide-react";
export type InstallStage = "idle" | "progress" | "failed" | "ready";
export type InstallState = {
  stage: InstallStage;
  step: number;
  percent: number | null;
  running: boolean;
};
export type InstallTool = "privacy" | "cli";

export const installationSteps = {
  privacy: [
    "Download runtime and model",
    "Verify files and filtering",
    "Start Koed services"
  ],
  cli: ["Install launcher", "Add to PATH"]
};
export const windowsCommandSteps = [
  "Verify bundled command",
  "Add to user PATH"
];
export const windowsPrivacySteps = [
  "Import runtime and install model",
  ...installationSteps.privacy.slice(1)
];
export const windowsPrivacyDescription =
  "Choose the Privacy runtime archive and matching manifest. Koed downloads the pinned model if needed and may restart local services.";
export const windowsCommandDescription = (
  path: NonNullable<LauncherStatus["windowsPath"]>
) =>
  path === "external"
    ? "The command is already on PATH. Koed does not manage this entry."
    : path === "managed"
      ? "Koed is on your Windows user PATH. Sign out and back in if a new terminal cannot find it."
      : "Add the bundled koed command to your Windows user PATH. Other users are not affected.";

export type InstallSetupContentProps = {
  tool: InstallTool;
  job: InstallState;
  onInstall: () => void;
  privacyFromFiles?: boolean;
  onCancel: () => void;
  onRemove: () => void;
  onCancelPending?: () => void;
  message?: string;
  heading?: string;
  disabled?: boolean;
  cancelDisabled?: boolean;
  retryStatus?: boolean;
  removing?: boolean;
  statusOnly?: boolean;
  nested?: boolean;
  windowsPath?: LauncherStatus["windowsPath"];
};

export function InstallSetupContent({
  tool,
  job,
  onInstall,
  privacyFromFiles,
  onCancel,
  onRemove,
  onCancelPending,
  message,
  heading,
  disabled = false,
  cancelDisabled = false,
  retryStatus = false,
  removing = false,
  statusOnly = false,
  nested = false,
  windowsPath
}: InstallSetupContentProps) {
  const privacy = tool === "privacy";
  const busy = !retryStatus && job.stage === "progress";
  const failed = job.stage === "failed";
  const ready = !retryStatus && job.stage === "ready";
  const canCancel = privacy && busy && job.step < 2;
  const steps = windowsPath
    ? windowsCommandSteps
    : privacyFromFiles
      ? windowsPrivacySteps
      : installationSteps[tool];
  const Icon = failed
    ? CircleAlert
    : ready
      ? CircleCheck
      : privacy
        ? ShieldCheck
        : Terminal;
  const title = busy
    ? privacy
      ? [
          privacyFromFiles
            ? "Installing Privacy Filter"
            : "Downloading Privacy Filter",
          "Verifying downloaded files",
          "Finishing installation"
        ][job.step]
      : ["Installing command line", "Adding Koed to PATH"][job.step]
    : failed
      ? privacy
        ? privacyFromFiles
          ? "Installation interrupted"
          : "Download interrupted"
        : "Couldn’t update PATH"
      : ready
        ? privacy
          ? "Privacy Filter is ready"
          : "Command line is ready"
        : privacy
          ? "Ready to install"
          : "Command line not installed";
  const description =
    windowsPath && !privacy
      ? busy
        ? windowsCommandSteps[job.step]
        : failed
          ? "Check your Windows user PATH and retry."
          : windowsCommandDescription(windowsPath)
      : busy
        ? privacy
          ? [
              "Downloading the components needed on this device.",
              "Checking the files before they are installed.",
              "Restarting local Koed services to activate Privacy Filter."
            ][job.step]
          : [
              "Creating the Koed launcher on this device.",
              "Updating your shell startup file so you can run koed from any folder."
            ][job.step]
        : failed
          ? privacy
            ? "The connection was interrupted. Check your internet connection, then try again."
            : "The launcher was installed, but your shell startup file couldn’t be updated. Check that you have permission to edit it, then retry."
          : ready
            ? privacy
              ? "Installed and available for Team sharing."
              : "Open a new terminal and run koed status to get started."
            : privacy
              ? nested
                ? "Downloads the Privacy runtime and pinned model. Koed services may restart to finish installation."
                : privacyFromFiles
                  ? windowsPrivacyDescription
                  : "Downloads the Privacy runtime and pinned model. The total download size is not yet known. Koed services may restart to finish installation."
              : "Installs the Koed launcher and adds it to PATH by updating your shell startup file.";

  return (
    <div className="koed-setup-dialog-body">
      <div
        className="koed-setup-install-state"
        data-stage={job.stage}
        role={failed ? "alert" : "status"}
        aria-live={failed ? "assertive" : "polite"}
      >
        <div className="koed-setup-install-state-heading">
          <span className="koed-setup-install-state-icon">
            {busy ? (
              <Spinner aria-label="Installation in progress" />
            ) : (
              <Icon size={19} />
            )}
          </span>
          <div>
            <strong>{heading ?? title}</strong>
            <p>{message ?? description}</p>
          </div>
        </div>
        {privacy && busy && job.step === 0 && (
          <div className="koed-setup-download-progress">
            <div>
              <span>{privacyFromFiles ? "Installing" : "Downloading"}</span>
              <span>{job.percent === null ? "" : `${job.percent}%`}</span>
            </div>
            <progress
              aria-label="Privacy Filter download"
              value={job.percent ?? undefined}
              max={100}
            />
          </div>
        )}
      </div>

      {nested && ready && !privacy && (
        <div className="v1-tool-command">
          <span>Try it in a new terminal</span>
          <code>
            <span>$</span> koed status
          </code>
        </div>
      )}
      {nested && !ready && !removing && (
        <h4 className="v1-tool-plan-heading">
          {busy ? "Installation progress" : "What setup does"}
        </h4>
      )}
      {!removing && (busy || (failed && !privacy) || (nested && !ready)) && (
        <ol
          className="koed-setup-install-steps"
          aria-label="Installation steps"
        >
          {steps.map((step, index) => {
            const state =
              (busy || failed) && index < job.step
                ? "complete"
                : (busy || failed) && index === job.step
                  ? failed
                    ? "failed"
                    : "active"
                  : "pending";
            return (
              <li
                key={step}
                data-step={state}
                aria-current={
                  state === "active" || state === "failed" ? "step" : undefined
                }
              >
                <span className="koed-setup-step-icon">
                  {state === "complete" ? (
                    <Check size={13} />
                  ) : state === "failed" ? (
                    <CircleAlert size={13} />
                  ) : (
                    <span>{index + 1}</span>
                  )}
                </span>
                <span>{step}</span>
                <small>
                  {state === "complete"
                    ? "Complete"
                    : state === "failed"
                      ? "Needs attention"
                      : state === "active"
                        ? "In progress"
                        : "Waiting"}
                </small>
              </li>
            );
          })}
        </ol>
      )}

      {busy && !nested && (
        <p className="koed-setup-install-background">
          You can close this window. Setup will continue in the background.
        </p>
      )}
      {ready && !privacy && !nested && !windowsPath && (
        <p className="koed-setup-removal-note">
          Removing the command line also removes its Koed-managed PATH entry.
        </p>
      )}
      {!statusOnly &&
        windowsPath !== "external" &&
        ((!busy && !ready) || (ready && !privacy) || canCancel) && (
          <div className="koed-setup-dialog-actions">
            {!busy && !ready && !privacy && onCancelPending && (
              <Button
                disabled={disabled || job.running}
                variant="outline"
                onClick={onCancelPending}
              >
                Cancel pending setup
              </Button>
            )}
            {canCancel ? (
              <Button
                className={nested ? "v1-settings-secondary" : undefined}
                disabled={cancelDisabled}
                variant="outline"
                onClick={onCancel}
              >
                {job.step === 0 && !privacyFromFiles
                  ? "Cancel download"
                  : "Cancel installation"}
              </Button>
            ) : ready ? (
              <Button
                className={nested ? "v1-settings-secondary" : undefined}
                disabled={disabled}
                variant="outline"
                onClick={onRemove}
              >
                {windowsPath ? "Remove from PATH" : "Remove command line"}
              </Button>
            ) : (
              <Button
                className={nested ? "v1-settings-primary" : undefined}
                disabled={disabled}
                onClick={onInstall}
              >
                {retryStatus
                  ? "Retry status"
                  : privacyFromFiles
                    ? "Install from files"
                    : failed
                      ? removing
                        ? "Retry removal"
                        : privacy
                          ? job.step === 0
                            ? "Retry download"
                            : "Retry installation"
                          : "Retry setup"
                      : privacy
                        ? "Download and install"
                        : windowsPath
                          ? "Add to PATH"
                          : "Install command line"}
              </Button>
            )}
          </div>
        )}
      {nested && (
        <p className="v1-tool-footnote">
          {busy
            ? "You can go back. Setup will continue in the background."
            : ready
              ? privacy
                ? "Available for Team sharing on this device."
                : "Removing the command line also removes its Koed-managed PATH entry."
              : privacy
                ? "Optional download. The total download size is not yet known."
                : "Applies to this device. Open a new terminal after installation."}
        </p>
      )}
    </div>
  );
}
