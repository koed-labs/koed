import { useCallback, useState } from "react";
import {
  Badge,
  Button,
  Progress,
  ProgressLabel,
  ProgressValue,
  SidebarMenuButton,
  SidebarMenuItem
} from "@koed-labs/ui";
import { Group, Row } from "../v1/settings-controls.js";
import {
  ArrowDown,
  Check,
  Download,
  RefreshCw,
  RotateCw,
  X
} from "lucide-react";
import type { DesktopUpdateController } from "./use-desktop-update.js";
import "./desktop-update.css";

const dismissedVersionKey = "koed.desktop.update.dismissedVersion";

const readDismissedVersion = (): string | null => {
  try {
    return window.localStorage.getItem(dismissedVersionKey);
  } catch {
    return null;
  }
};

/** The available version, or null when no update is available. */
export const availableUpdateVersion = (
  update: DesktopUpdateController | undefined
): string | null =>
  update?.state?.status === "available"
    ? (update.state.release?.version ?? null)
    : null;

// The three surfaces share one action. The renderer never supplies a version,
// artifact, or destination to the privileged update commands.
function describeUpdate(update: DesktopUpdateController | undefined) {
  const version = availableUpdateVersion(update);
  if (!update || !version) return null;
  const release = `Koed ${version}`;
  const inApp = update.state?.release?.inApp === true;
  const transfer = inApp ? update.state?.transfer : undefined;
  const phase = transfer?.phase ?? "available";
  const error =
    update.error ??
    (phase === "blocked" || phase === "failed" ? transfer?.message : undefined);
  const message =
    error ??
    transfer?.message ??
    (phase === "restart_required"
      ? "The update is staged. Quit Koed, then open it again from Applications."
      : undefined);
  const note =
    message ??
    (phase === "ready"
      ? "Restarting pauses local services managed by this Desktop, including its daemon, then restores them."
      : undefined);
  const percent = transfer?.percent ?? 0;
  const base = { version, inApp, phase, percent, error, message, note };
  switch (phase) {
    case "downloading":
      return {
        ...base,
        Icon: ArrowDown,
        title: "Downloading update",
        status: `Downloading ${release} · ${percent}%`,
        label: `Downloading… ${percent}%`,
        action: null
      };
    case "ready":
    case "blocked":
      return {
        ...base,
        Icon: RotateCw,
        title: phase === "ready" ? "Update ready" : "Restart postponed",
        status: `${release} is ready to install`,
        label: "Restart to update",
        action: update.install
      };
    case "installing":
      return {
        ...base,
        Icon: RotateCw,
        title: "Installing update",
        status: `Restarting to install ${release}`,
        label: "Restarting…",
        action: null
      };
    case "restart_required":
      return {
        ...base,
        Icon: RotateCw,
        title: "Restart required",
        status: `Restart required for ${release}`,
        label: "Restart required",
        action: null
      };
    case "failed":
      return {
        ...base,
        Icon: RefreshCw,
        title: "Update failed",
        status: `Update to ${release} failed`,
        label: "Retry download",
        action: update.download
      };
    default:
      return {
        ...base,
        Icon: Download,
        title: "Update available",
        status: `${release} is available`,
        label: "Download",
        action: inApp ? update.download : update.open
      };
  }
}

/** Direct update action in the fixed rail, independent of the notice. */
export function DesktopUpdateRail({
  update
}: {
  update?: DesktopUpdateController;
}) {
  const view = describeUpdate(update);
  if (!update || !view?.inApp) return null;
  const { phase, Icon, action } = view;
  const label =
    phase === "failed"
      ? `Retry download of Koed ${view.version}`
      : action
        ? `${view.label} Koed ${view.version}`
        : view.status;
  const disabled = !action || update.busy;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        type="button"
        className="v1-nav-rail-button desktop-update-rail"
        data-update-phase={phase}
        aria-label={label}
        aria-description={view.note}
        title={[label, view.note].filter(Boolean).join(" — ")}
        aria-disabled={disabled}
        onClick={() => {
          if (!disabled) void action?.();
        }}
      >
        <Icon aria-hidden="true" />
        {phase === "downloading" && (
          <svg
            className="desktop-update-ring"
            viewBox="0 0 32 32"
            aria-hidden="true"
          >
            <circle
              className="desktop-update-ring-track"
              cx="16"
              cy="16"
              r="13"
            />
            <circle
              cx="16"
              cy="16"
              r="13"
              pathLength="100"
              strokeDasharray="100"
              strokeDashoffset={100 - view.percent}
            />
          </svg>
        )}
      </SidebarMenuButton>
      <span className="sr-only" role="status">
        {phase === "downloading"
          ? `Downloading Koed ${view.version}`
          : view.status}
        {view.note && `. ${view.note}`}
      </span>
    </SidebarMenuItem>
  );
}

/**
 * A small dot marking a control that leads to the update. It stays visible
 * after the sidebar notice is dismissed so the update remains discoverable.
 */
export function DesktopUpdateDot({
  update
}: {
  update: DesktopUpdateController | undefined;
}) {
  if (!availableUpdateVersion(update)) return null;
  return <span className="desktop-update-dot" aria-hidden="true" />;
}

/**
 * The sidebar notice: shown throughout the app while an update is available,
 * dismissible per version.
 */
export function DesktopUpdateNotice({
  update
}: {
  update: DesktopUpdateController;
}) {
  const view = describeUpdate(update);
  const version = view?.version;
  const [dismissed, setDismissed] = useState(readDismissedVersion);
  const dismiss = useCallback(() => {
    if (!version) return;
    try {
      window.localStorage.setItem(dismissedVersionKey, version);
    } catch {
      // Dismissal then lasts only for this session.
    }
    setDismissed(version);
  }, [version]);
  if (!view || dismissed === version) return null;
  const downloading = view.phase === "downloading";
  return (
    <section
      className="desktop-update-notice"
      aria-labelledby="desktop-update-notice-title"
    >
      <header>
        <view.Icon aria-hidden="true" />
        <b id="desktop-update-notice-title">{view.title}</b>
        <button
          type="button"
          className="desktop-update-notice-close"
          aria-label={`Dismiss Koed ${version} update notice`}
          onClick={dismiss}
        >
          <X aria-hidden="true" />
        </button>
      </header>
      {downloading ? (
        <Progress value={view.percent}>
          <ProgressLabel>Koed {version}</ProgressLabel>
          <ProgressValue />
        </Progress>
      ) : (
        <p>
          {view.phase === "available"
            ? `Koed ${version} is ready to download. You have ${update.state?.installedVersion}.`
            : view.status}
        </p>
      )}
      {view.message ? (
        <p role={view.error ? "alert" : "status"}>{view.message}</p>
      ) : null}
      {!downloading && (
        <div className="desktop-update-actions">
          <button
            type="button"
            className="desktop-update-button desktop-update-button-primary"
            disabled={!view.action || update.busy}
            onClick={() => void view.action?.()}
          >
            <view.Icon aria-hidden="true" /> {view.label}
          </button>
        </div>
      )}
    </section>
  );
}

export function DesktopUpdatePanel({
  update,
  installedVersion
}: {
  update?: DesktopUpdateController;
  installedVersion?: string;
}) {
  const state = update?.state;
  const view = describeUpdate(update);
  const error =
    view?.error ??
    update?.error ??
    (state?.status === "error" ? "Update status could not be checked." : null);
  const note = error ?? view?.note;
  const installed = state?.installedVersion ?? installedVersion ?? "Loading…";
  const checking = state?.status === "checking" || update?.busy;
  const status = view
    ? view.status
    : checking
      ? "Checking…"
      : state?.status === "current"
        ? "Up to date"
        : state?.status === "error"
          ? "Check failed"
          : state?.status === "disabled" || !update
            ? "Unavailable"
            : "Not checked";
  return (
    <Group title="Updates">
      <Row title={"Installed version " + installed}>
        <Badge variant="outline" role="status">
          {state?.status === "current" && <Check />}
          {status}
        </Badge>
      </Row>
      {update && state?.status !== "disabled" && (
        <div className="actions pad">
          {view && (
            <Button
              size="sm"
              disabled={!view.action || update.busy}
              onClick={() => void view.action?.()}
            >
              <view.Icon />
              {view.phase === "available"
                ? `Download ${view.version}`
                : view.label}
            </Button>
          )}
          {view?.inApp &&
            (view.phase === "available" ||
              view.phase === "failed" ||
              view.phase === "blocked") && (
              <Button
                size="sm"
                variant="outline"
                disabled={update.busy}
                onClick={() => void update.open()}
              >
                Download installer manually
              </Button>
            )}
          <Button
            size="sm"
            variant="outline"
            disabled={
              checking ||
              Boolean(state?.transfer && state.transfer.phase !== "failed")
            }
            onClick={() => void update.check()}
          >
            <RefreshCw />
            {view ? "Check again" : "Check for updates"}
          </Button>
        </div>
      )}
      {note && (
        <p className="pad" role={error ? "alert" : "status"}>
          {note}
        </p>
      )}
    </Group>
  );
}
