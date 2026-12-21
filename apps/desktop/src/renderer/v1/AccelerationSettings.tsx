import { useEffect, useId, useRef, useState } from "react";
import { Download, HardDrive, ShieldCheck } from "lucide-react";
import {
  Button,
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue
} from "@koed-labs/ui";
import type {
  AccelerationPreference,
  AccelerationSnapshot,
  SwitchTarget,
  DesktopAccelerationApi
} from "@koed-labs/server";
import { Group, Row } from "./settings-controls.js";
import {
  useSwitchReview,
  targetName,
  macProcessingChoices
} from "./use-switch-review.js";
import { useAcceleration } from "./use-acceleration.js";
import {
  accelerationDiskRequirement,
  accelerationErrorMessage,
  accelerationSize
} from "./acceleration-copy.js";
import "./acceleration-settings.css";

type ProcessingChoice = AccelerationPreference | SwitchTarget;

const fallbackMessage =
  "Your GPU is unavailable. CPU keeps your memories searchable.";
const backendLabel = (backend: string) =>
  backend === "metal" ? "Metal" : backend.toUpperCase();
const providerLabel = (provider: string | null) =>
  provider === "coreml"
    ? "Core ML"
    : (provider?.toUpperCase() ?? "Unavailable");

function targetModel(
  snapshot: AccelerationSnapshot,
  choice: AccelerationPreference,
  target?: SwitchTarget
) {
  const { model, hardware, freshMacSetup } = snapshot;
  const gpu = choice === "auto" ? hardware.backend : null;
  // Existing GGUF installations can also run on Metal.
  if (target || model.runtimeKind === "swift-mlx" || freshMacSetup) {
    const mlx = target ? target === "mlx-metal" : choice === "auto";
    return `Qwen3 Embedding · 0.6B · ${mlx ? "MLX 8-bit" : "GGUF Q8_0"}`;
  }
  const label =
    model.runtimeKind === "llama-server" && model.key === "qwen3-0.6b"
      ? `${model.label} · GGUF Q8_0`
      : model.label;
  return gpu === "cuda" ? `${label} · CUDA` : label;
}

function targetDownload(
  snapshot: AccelerationSnapshot,
  choice: AccelerationPreference,
  installCuda: boolean,
  needsGguf: boolean
) {
  const { cuda, cpuTransition, freshMacSetup, model } = snapshot;
  if (installCuda) {
    const bytes = cuda.downloadBytes;
    return {
      label:
        bytes === null
          ? "Download size unavailable"
          : bytes === 0
            ? "Ready for verification"
            : `Download · ${accelerationSize(bytes)}`,
      detail: accelerationDiskRequirement(cuda)
    };
  }
  if (needsGguf && cpuTransition) {
    if (!cpuTransition.downloadBytes) return null;
    return {
      label: `Download · up to ${accelerationSize(cpuTransition.downloadBytes)}`,
      detail: accelerationDiskRequirement(cpuTransition)
    };
  }
  if (freshMacSetup) {
    const bytes =
      choice === "cpu"
        ? freshMacSetup.cpuDownloadBytes
        : freshMacSetup.mlxDownloadBytes;
    if (bytes)
      return {
        label: `Download · ${accelerationSize(bytes)}`
      };
  }
  return model.runtimeKind && !model.present
    ? { label: "Model download required" }
    : null;
}

export function AccelerationSettings({
  installingUpdate = false,
  api,
  teamCollaborationEnabled
}: {
  installingUpdate?: boolean;
  api?: DesktopAccelerationApi;
  teamCollaborationEnabled: boolean;
}) {
  const portal = useRef<HTMLDivElement>(null);
  const footerId = useId();
  const acceleration = useAcceleration(api);
  const { snapshot, operation, busy } = acceleration;
  const switching = useSwitchReview(acceleration);
  const { review, targets } = switching;
  const mac =
    snapshot && targets.length ? macProcessingChoices(snapshot, targets) : null;
  const [selection, setSelection] = useState<ProcessingChoice>();
  useEffect(() => {
    setSelection(undefined);
  }, [snapshot?.revision]);
  const selectedTarget =
    mac?.options.find((target) => target === selection) ?? mac?.current;
  const switchTarget =
    selectedTarget && targets.includes(selectedTarget)
      ? selectedTarget
      : undefined;
  const choice: AccelerationPreference = selectedTarget
    ? selectedTarget === "gguf-cpu"
      ? "cpu"
      : "auto"
    : selection === "cpu" || selection === "auto"
      ? selection
      : (snapshot?.preference ?? "cpu");
  const gpu = snapshot?.hardware.backend;
  const cudaInstalled =
    snapshot && ["installed", "outdated"].includes(snapshot.cuda.state);
  const needsCuda = gpu === "cuda" && !cudaInstalled;
  const canUseGpu =
    snapshot?.hardware.state === "available" &&
    !!gpu &&
    (!needsCuda || snapshot.cuda.canInstall);
  const installCuda = choice === "auto" && needsCuda;
  const changed =
    !!switchTarget || (!!snapshot && choice !== snapshot.preference);
  const readOnly =
    installingUpdate ||
    !snapshot ||
    !!snapshot.readOnlyReason ||
    busy ||
    !!review;
  const fallback =
    !busy &&
    snapshot?.embedding.state === "ready" &&
    snapshot.embedding.backend === "cpu" &&
    !!snapshot.embedding.fallbackReason;
  const mlx = snapshot?.model.runtimeKind === "swift-mlx";
  const switchCpu =
    !mac && mlx && choice === "cpu" && snapshot?.cpuTransition?.allowed;
  const download = review?.plan?.downloadBytes
    ? {
        label: `Download · ${accelerationSize(review.plan.downloadBytes)}`,
        detail: accelerationDiskRequirement(review.plan)
      }
    : snapshot && !busy && !review
      ? targetDownload(
          snapshot,
          choice,
          installCuda,
          !!switchCpu || (!!switchTarget && mlx)
        )
      : null;
  const canApply =
    !readOnly &&
    (changed || installCuda) &&
    (switchTarget
      ? !acceleration.error
      : choice === "cpu"
        ? !mlx || !!switchCpu
        : canUseGpu);
  function modelStatus() {
    if (review?.checking) return "Checking…";
    if (review?.error) return "Switch unavailable";
    if (review?.plan) return "Ready to switch";
    if (busy) return "Applying change…";
    if (switchTarget) return "Ready to check";
    if (changed) return "Ready to apply";
    const embedding = snapshot?.embedding;
    if (embedding?.state === "ready" && embedding.backend) {
      const engine =
        embedding.runtimeKind === "swift-mlx" ? "Swift MLX · " : "";
      return `Using ${engine}${backendLabel(embedding.backend)}${fallback ? " · fallback" : ""}`;
    }
    if (embedding?.state === "stopped") return "Services stopped";
    if (embedding?.state === "starting") return "Services starting";
    return "Active backend unavailable";
  }
  const privacy = snapshot?.privacy;
  const privacyText =
    privacy?.state === "absent"
      ? "Not installed"
      : busy
        ? "Updating…"
        : privacy?.state === "ready"
          ? `${providerLabel(privacy.provider)}${privacy.fallbackReason ? " · fallback" : ""}`
          : privacy?.state === "stopped"
            ? "Services stopped"
            : "Unavailable";
  const failed =
    operation?.state === "failed" || operation?.state === "interrupted";
  const error = accelerationErrorMessage(
    acceleration.error ?? (failed ? operation?.message : null)
  );
  function footerMessage() {
    if (error) return error;
    if (busy) return operation?.message ?? "Applying this change…";
    if (operation?.state === "cancelled") return operation.message;
    if (switchTarget) {
      return snapshot?.runtimeEpoch === "stopped"
        ? "Check compatibility before you confirm the switch."
        : "Checking compatibility briefly pauses local services.";
    }
    const timing =
      snapshot?.embedding.state === "stopped"
        ? "Applies when services next start."
        : "Local services will restart.";
    if (switchCpu) {
      const action = download
        ? "Installs GGUF and switches to CPU."
        : "Switches to CPU using GGUF.";
      return `${action} ${timing}`;
    }
    if (installCuda && canUseGpu)
      return `Installs CUDA for GPU processing. ${timing}`;
    if (changed) return timing;
    if (fallback) return fallbackMessage;
    if (snapshot?.embedding.state === "unavailable")
      return "The active backend could not be checked. Check service status.";
    return "";
  }
  const footer = footerMessage();

  function processingDescription() {
    if (snapshot?.readOnlyReason) return snapshot.readOnlyReason;
    if (selectedTarget === "gguf-cpu")
      return "Keep your GPU free for other apps.";
    if (
      selectedTarget === "mlx-metal" ||
      (mlx && !mac && snapshot?.cpuTransition?.allowed && choice === "auto")
    )
      return "MLX is the recommended way to process memories on your Mac.";
    if (mlx && !mac)
      return (
        snapshot?.cpuTransition?.reason ??
        "MLX requires Metal. CPU processing is unavailable."
      );
    if (!fallback && snapshot?.hardware.state !== "available")
      return snapshot?.hardware.reason;
    if (needsCuda && !canUseGpu) return snapshot?.cuda.reason;
    return "Use your GPU when available, with CPU fallback.";
  }
  const processingOptions = mac
    ? mac.options.map((value) => ({
        value,
        label: targetName[value],
        disabled: false
      }))
    : [
        {
          value: "cpu" as const,
          label: "CPU",
          disabled: mlx && !snapshot?.cpuTransition?.allowed
        },
        ...(gpu || snapshot?.preference === "auto"
          ? [
              {
                value: "auto" as const,
                label: gpu ? `GPU · ${backendLabel(gpu)}` : "Automatic",
                disabled: !canUseGpu
              }
            ]
          : [])
      ];
  return (
    <div className="acceleration-settings" ref={portal}>
      <Group title="Hardware Acceleration">
        {!acceleration.available ? (
          <Row
            title="Processing controls unavailable"
            description="Open this page in Koed Desktop to manage local processing."
          />
        ) : !snapshot ? (
          <Row
            title={
              acceleration.error
                ? "Could not inspect processing"
                : "Checking this device…"
            }
          />
        ) : (
          <>
            <Row title="Processing" description={processingDescription()}>
              <Select
                items={processingOptions}
                value={selectedTarget ?? choice}
                disabled={readOnly}
                onValueChange={(value) => {
                  if (value !== null) setSelection(value);
                }}
              >
                <SelectTrigger
                  aria-label="Local AI processing"
                  className="acceleration-select"
                  data-engines={mac ? true : undefined}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup
                  portalContainer={portal}
                  align="end"
                  alignItemWithTrigger={false}
                >
                  {processingOptions.map((option) => (
                    <SelectItem
                      key={option.value}
                      value={option.value}
                      disabled={option.disabled}
                    >
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Row>
            <div className="acceleration-model">
              <span>
                {download ? (
                  <Download size={15} aria-hidden="true" />
                ) : (
                  <HardDrive size={15} aria-hidden="true" />
                )}
                {targetModel(snapshot, choice, selectedTarget)}
              </span>
              {download ? (
                <span className="acceleration-download" role="status">
                  {download.label}
                  {download.detail && <small>{download.detail}</small>}
                </span>
              ) : (
                <span
                  className="acceleration-status"
                  data-state={
                    busy || changed
                      ? "pending"
                      : fallback
                        ? "fallback"
                        : snapshot.embedding.state
                  }
                  role="status"
                  title={
                    !busy && !changed
                      ? snapshot.embedding.fallbackReason?.replaceAll("_", " ")
                      : undefined
                  }
                >
                  <i aria-hidden="true" />
                  {modelStatus()}
                </span>
              )}
            </div>
            {(teamCollaborationEnabled ||
              snapshot.privacy.state !== "absent") && (
              <div
                className="acceleration-privacy"
                title="This preference also applies to an installed Privacy Filter. Its provider is checked separately; changing processing does not install Privacy Filter."
              >
                <ShieldCheck size={15} aria-hidden="true" />
                <span>Privacy Filter</span>
                <small>{privacyText}</small>
              </div>
            )}
          </>
        )}
        {review ? (
          <div className="acceleration-switch">
            {review.choice && (
              <strong>Switch to {targetName[review.target]}?</strong>
            )}
            <span role={review.error ? "alert" : "status"}>
              {review.detail}
            </span>
            {review.counts && <span>{review.counts}</span>}
            {!review.checking && (
              <div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    switching.cancel();
                    setSelection(undefined);
                  }}
                >
                  {review.error ? "Go back" : "Cancel"}
                </Button>
                {review.choice && (
                  <Button
                    size="sm"
                    disabled={busy || installingUpdate}
                    onClick={() => {
                      if (!review.choice) return;
                      switching.cancel();
                      void acceleration.apply(review.choice);
                    }}
                  >
                    Switch to {review.target === "mlx-metal" ? "MLX" : "GGUF"}
                  </Button>
                )}
              </div>
            )}
          </div>
        ) : (
          (snapshot || acceleration.error) && (
            <div className="acceleration-footer">
              <span
                className="acceleration-footer-copy"
                data-warning={footer === fallbackMessage || undefined}
              >
                <span
                  className="acceleration-footer-reserve"
                  aria-hidden="true"
                >
                  {fallbackMessage}
                </span>
                <span
                  id={footerId}
                  className="acceleration-footer-message"
                  role={error ? "alert" : "status"}
                >
                  {footer}
                </span>
              </span>
              {(!switchTarget || acceleration.error) &&
                (error || snapshot?.embedding.state === "unavailable") && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || !acceleration.available}
                    onClick={() => void acceleration.inspect(true)}
                  >
                    {switchTarget ? "Refresh status" : "Check again"}
                  </Button>
                )}
              {operation?.state === "running" && operation.cancellable ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void acceleration.cancel()}
                >
                  Cancel
                </Button>
              ) : snapshot && !(switchTarget && acceleration.error) ? (
                <Button
                  size="sm"
                  disabled={!canApply}
                  aria-describedby={footer ? footerId : undefined}
                  onClick={() => {
                    if (!canApply) return;
                    if (switchTarget) {
                      void switching.check(switchTarget);
                      return;
                    }
                    void acceleration.apply({
                      preference: choice,
                      installCuda,
                      ...(switchCpu ? { confirmCpuSwitch: true } : {}),
                      expectedRevision: snapshot.revision
                    });
                  }}
                >
                  {switchTarget ? "Check" : "Apply"}
                </Button>
              ) : null}
            </div>
          )
        )}
      </Group>
    </div>
  );
}
