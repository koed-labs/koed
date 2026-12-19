import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  Check,
  Cpu,
  Download,
  HardDrive,
  Layers,
  Monitor,
  RotateCcw,
  Zap
} from "lucide-react";
import type {
  SwitchTarget,
  AccelerationChoice,
  AccelerationSnapshot
} from "@koed-labs/server";
import { useSwitchReview, targetName } from "../use-switch-review.js";
import { useAcceleration } from "../use-acceleration.js";
import { accelerationDiskRequirement } from "../acceleration-copy.js";
import { Arrow } from "./ClientSetup.js";
import { downloadSize, macProcessing } from "./mac-processing.js";
import "./hardware-step.css";

export function ProcessingReadiness({ onReview }: { onReview?: () => void }) {
  const { snapshot, error, available } = useAcceleration();
  const embedding = snapshot?.embedding;
  if (available && !error && (!snapshot || embedding?.state === "starting"))
    return null;
  const detail =
    !available || error
      ? "The active backend could not be checked. Check Hardware Acceleration in Settings."
      : embedding?.state === "ready"
        ? `Using ${embedding.backend?.toUpperCase()}${embedding.fallbackReason ? " · CPU fallback" : ""}.`
        : embedding?.state === "stopped"
          ? "Embedding services are stopped."
          : "The active embedding backend is unavailable. Check Hardware Acceleration in Settings.";
  return (
    <p className="lp-live-detail" role="status">
      {snapshot && <>{snapshot.model.label} · </>}
      {detail}
      {(snapshot?.mlxTransition?.downloadBytes != null ||
        !!snapshot?.switchTargets?.length) &&
        onReview && (
          <button type="button" className="lp-text-button" onClick={onReview}>
            Review processing choice
          </button>
        )}
    </p>
  );
}

export function SetupAccelerationActions({
  migrating = false,
  failed,
  onCpu
}: {
  migrating?: boolean;
  failed: boolean;
  onCpu: (choice: AccelerationChoice) => void;
}) {
  const status = useAcceleration();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (migrating) {
    const op = status.operation;
    if (failed || op?.state !== "running") return null;
    return (
      <>
        <p className="lp-live-detail" role="status">
          {op.message}{" "}
          {op.totalBytes &&
            op.completedBytes != null &&
            `${downloadSize(op.completedBytes)} of ${downloadSize(op.totalBytes)}`}
        </p>
        {op.cancellable && (
          <button
            type="button"
            className="lp-text-button"
            onClick={() => void status.cancel()}
          >
            Cancel switch
          </button>
        )}
      </>
    );
  }
  // Installed MLX requires a reviewed transition, never the one-click retry.
  if (failed && status.snapshot?.model.runtimeKind === "swift-mlx") return null;
  const recover = async () => {
    setChecking(true);
    setError(null);
    try {
      const current = await status.inspect(true);
      if (!current?.snapshot)
        throw new Error(
          "Check the current processing configuration before continuing."
        );
      if (current.snapshot.readOnlyReason)
        throw new Error(current.snapshot.readOnlyReason);
      if (current.snapshot.model.runtimeKind === "swift-mlx")
        throw new Error(
          "Review the CPU requirements in your processing choices first."
        );
      onCpu({
        preference: "cpu",
        installCuda: false,
        expectedRevision: current.snapshot.revision
      });
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "CPU recovery could not start."
      );
    } finally {
      setChecking(false);
    }
  };
  return (
    <>
      {failed ? (
        <button
          type="button"
          className="lp-primary-button lp-next-button"
          disabled={
            checking || status.busy || !status.available || !status.snapshot
          }
          onClick={() => void recover()}
        >
          Continue with CPU <Arrow />
        </button>
      ) : (
        status.operation?.cancellable && (
          <button
            type="button"
            className="lp-text-button"
            onClick={() => void status.cancel()}
          >
            Cancel CUDA setup
          </button>
        )
      )}
      {(error || status.error) && (
        <p className="lp-error" role="alert">
          {error ?? status.error}
        </p>
      )}
    </>
  );
}

export function HardwareStep({
  draft,
  onChoice,
  onContinue,
  onBack
}: {
  draft?: AccelerationChoice;
  onChoice: (choice: AccelerationChoice) => void;
  onContinue: (choice?: AccelerationChoice) => void;
  onBack: () => void;
}) {
  const status = useAcceleration();
  const switching = useSwitchReview(status);
  const { snapshot } = status;
  const hardware = snapshot?.hardware;
  const gpu = hardware?.backend;
  const gpuLabel =
    gpu === "cuda" ? "CUDA acceleration" : "Automatic processing";
  const installed =
    snapshot && ["installed", "outdated"].includes(snapshot.cuda.state);
  const gpuAvailable =
    hardware?.state === "available" &&
    (gpu === "metal" ||
      installed ||
      (gpu === "cuda" && snapshot?.cuda.canInstall));
  const readOnly = !!snapshot?.readOnlyReason;
  const managed =
    snapshot?.source === "environment" || snapshot?.source === "external";
  const installedMlx = snapshot?.model.runtimeKind === "swift-mlx";
  const cpuBlocked = installedMlx && !snapshot?.cpuTransition?.allowed;
  const metal = gpu === "metal" || installedMlx;
  const [review, setReview] = useState<
    "checking" | "failed" | { revision: string; planId: string }
  >();
  const [checkedRevision, setCheckedRevision] = useState<string>();
  function processingChoice(): AccelerationChoice | undefined {
    if (!snapshot) return;
    const { revision, source, recommendedPreference } = snapshot;
    if (
      !readOnly &&
      draft?.expectedRevision === revision &&
      !(cpuBlocked && draft.preference === "cpu") &&
      (!metal || !draft.installCuda)
    )
      return {
        preference: draft.preference,
        installCuda: draft.installCuda,
        expectedRevision: revision
      };

    let preference: AccelerationChoice["preference"] = "cpu";
    if (cpuBlocked) preference = "auto";
    else if (managed && metal)
      preference = snapshot.effectivePolicy === "cpu" ? "cpu" : "auto";
    else if (source === "saved") preference = snapshot.preference;
    else if (
      recommendedPreference === "auto" &&
      gpuAvailable &&
      (source !== "default" || gpu !== "cuda" || installed)
    )
      preference = "auto";

    return {
      preference,
      installCuda:
        source === "saved" &&
        preference === "auto" &&
        gpu === "cuda" &&
        !installed &&
        snapshot.cuda.canInstall,
      expectedRevision: revision
    };
  }
  const choice = processingChoice();
  const busy = status.busy;
  const bytes = snapshot?.cuda.downloadBytes;
  const download =
    bytes === null || bytes === undefined
      ? "Download size unavailable"
      : `${Math.ceil(bytes / 1_048_576).toLocaleString()} MB`;
  const disabled = busy || readOnly || !snapshot || !!status.error;
  const mac =
    metal && snapshot && choice
      ? macProcessing(snapshot, choice.preference)
      : null;
  function recheck() {
    setCheckedRevision(undefined);
    void status
      .inspect(true)
      .then((result) => setCheckedRevision(result?.snapshot?.revision));
  }
  const plan = snapshot?.mlxTransition;
  const canReview =
    snapshot &&
    !readOnly &&
    snapshot.model.runtimeKind === "llama-server" &&
    snapshot.model.present &&
    gpu === "metal" &&
    gpuAvailable;
  async function checkSwitch() {
    setReview("checking");
    const fresh = (await status.inspect(true))?.snapshot;
    const checked = fresh?.mlxTransition;
    if (
      !fresh ||
      !checked?.allowed ||
      fresh.revision !== snapshot?.revision ||
      (plan?.allowed && checked.planId !== plan.planId)
    ) {
      setReview("failed");
      return;
    }
    setReview({ revision: fresh.revision, planId: checked.planId });
  }
  // Keep the review mounted even if the refresh removes the offer.
  if (review) {
    const back = () => {
      setReview(undefined);
      if (status.error) recheck();
    };
    if (review === "checking")
      return (
        <div className="lp-client-panel lp-hardware-panel lp-metal">
          <h1>Switch to MLX?</h1>
          <p className="lp-client-intro" role="status">
            Checking this Mac and your stored memories…
          </p>
        </div>
      );
    if (
      review === "failed" ||
      status.error ||
      !canReview ||
      !plan?.allowed ||
      plan.planId !== review.planId ||
      snapshot.revision !== review.revision
    )
      return (
        <MlxReviewError
          onBack={back}
          message={
            status.error
              ? "Koed couldn’t check this Mac. Go back and try again."
              : (snapshot?.readOnlyReason ??
                (plan && !plan.allowed
                  ? plan.reason
                  : hardware?.state !== "available"
                    ? "Koed couldn’t verify Metal on this Mac."
                    : "Your setup changed. Go back and review your processing choice again."))
          }
        />
      );
    return (
      <div className="lp-client-panel lp-hardware-panel lp-metal">
        <h1 tabIndex={-1} ref={focusHeading}>
          Switch to MLX?
        </h1>
        <p className="lp-client-intro">
          You’ll keep all your stored memories. MLX can process new memories
          faster. You won’t be able to switch back to GGUF from Settings.
        </p>
        <HardwareModel
          label={snapshot.model.label}
          detail={`MLX 8-bit · ${plan.downloadBytes ? downloadSize(plan.downloadBytes) + " download" : "No extra download"}`}
        />
        <div className="lp-client-actions">
          <button type="button" className="lp-text-button" onClick={back}>
            Cancel
          </button>
          <button
            type="button"
            className="lp-primary-button"
            disabled={disabled}
            onClick={() =>
              onContinue({
                preference: "auto",
                installCuda: false,
                expectedRevision: review.revision,
                confirmMlxSwitch: review.planId
              })
            }
          >
            Switch to MLX <Arrow />
          </button>
        </div>
      </div>
    );
  }
  if (switching.review) {
    const {
      target,
      checking,
      error,
      choice: confirmed,
      detail,
      costs,
      counts
    } = switching.review;
    return (
      <div className="lp-client-panel lp-hardware-panel lp-metal">
        <h1 tabIndex={-1} ref={focusHeading}>
          Switch to {targetName[target]}?
        </h1>
        <p className="lp-client-intro" role={error ? "alert" : "status"}>
          {detail}
        </p>
        {costs && (
          <HardwareModel label="Qwen3 Embedding · 0.6B" detail={costs} />
        )}
        {counts && <p className="lp-hardware-note">{counts}</p>}
        {!checking && (
          <div className="lp-client-actions">
            <button
              type="button"
              className="lp-text-button"
              onClick={switching.cancel}
            >
              {error ? "Go back" : "Cancel"}
            </button>
            {confirmed && (
              <button
                type="button"
                className="lp-primary-button"
                disabled={disabled}
                onClick={() => onContinue(confirmed)}
              >
                Switch to {target === "mlx-metal" ? "MLX" : "GGUF"} <Arrow />
              </button>
            )}
          </div>
        )}
      </div>
    );
  }
  if (snapshot && switching.targets.length)
    return (
      <ExistingMac
        key={snapshot.revision}
        snapshot={snapshot}
        switching={switching}
        busy={busy}
        disabled={disabled}
        error={status.error}
        onBack={onBack}
        onRecheck={recheck}
        onContinue={onContinue}
      />
    );
  if (canReview && plan?.downloadBytes != null) {
    return (
      <GgufMigration
        key={snapshot.revision + (plan.allowed ? plan.planId : plan.reason)}
        downloadBytes={plan.downloadBytes}
        snapshot={snapshot}
        busy={busy}
        disabled={disabled}
        error={status.error}
        checked={checkedRevision === snapshot.revision}
        onRecheck={recheck}
        onBack={onBack}
        onReview={() => void checkSwitch()}
        onContinue={onContinue}
      />
    );
  }
  return (
    <div
      className={`lp-client-panel lp-hardware-panel${mac ? " lp-metal" : ""}`}
    >
      <HardwareHeader
        eyebrow={mac ? undefined : "Make yourself at home"}
        detail={mac?.intro}
      />
      {mac ? (
        <div className="lp-hardware-summary">
          <HardwareDevice label="Device" hardware={hardware} />
          <HardwareModel label={mac.model} detail={mac.format} />
        </div>
      ) : (
        <HardwareDevice hardware={hardware} />
      )}
      <fieldset
        className="lp-client-list lp-hardware-options"
        disabled={disabled}
      >
        <legend className="lp-sr-only">Embedding processing</legend>
        {mac && choice ? (
          mac.options.map((option) => (
            <HardwareOption
              key={option.value}
              icon={option.value === "auto" ? Zap : Cpu}
              title={
                <>
                  {option.title}
                  {option.recommended && (
                    <span className="lp-hardware-recommended">Recommended</span>
                  )}
                </>
              }
              description={option.description}
              value={option.value}
              checked={choice.preference === option.value}
              disabled={option.value === "auto" ? !gpuAvailable : cpuBlocked}
              onChange={() =>
                onChoice({
                  preference: option.value,
                  installCuda: false,
                  expectedRevision: choice.expectedRevision
                })
              }
            >
              <small>
                {option.bytes ? (
                  <>
                    <Download aria-hidden="true" /> Download ·{" "}
                    {downloadSize(option.bytes)}
                  </>
                ) : (
                  option.detail
                )}
              </small>
            </HardwareOption>
          ))
        ) : (
          <>
            <HardwareOption
              icon={Cpu}
              title="CPU processing"
              description="A dependable start on any supported device."
              value="cpu"
              checked={choice?.preference === "cpu"}
              onChange={() =>
                choice &&
                onChoice({ ...choice, preference: "cpu", installCuda: false })
              }
            >
              <small>Included · no extra download</small>
            </HardwareOption>
            {(gpu || choice?.preference === "auto") && (
              <HardwareOption
                icon={Zap}
                title={gpuLabel}
                description={
                  gpu === "cuda"
                    ? "Use your NVIDIA GPU for local embeddings."
                    : "Use an available GPU, with CPU fallback."
                }
                value="auto"
                disabled={!gpuAvailable}
                checked={choice?.preference === "auto"}
                onChange={() =>
                  choice &&
                  onChoice({
                    ...choice,
                    preference: "auto",
                    installCuda: gpu === "cuda" && !installed
                  })
                }
              >
                <small>
                  {!gpu ? (
                    "Your saved processing preference"
                  ) : installed ? (
                    snapshot.cuda.state === "outdated" ? (
                      "Compatible CUDA runtime installed · update available"
                    ) : (
                      "CUDA runtime installed"
                    )
                  ) : (
                    <>
                      <Download aria-hidden="true" /> Additional download ·{" "}
                      {download}
                    </>
                  )}
                </small>
                {gpu === "cuda" && !installed && snapshot && (
                  <small>{accelerationDiskRequirement(snapshot.cuda)}</small>
                )}
              </HardwareOption>
            )}
          </>
        )}
      </fieldset>
      {!mac && (
        <HardwareModel
          label={snapshot?.model.label}
          detail="Turns your memories into searchable connections."
        />
      )}
      {snapshot?.embedding.state === "ready" && (
        <p className="lp-hardware-note" role="status">
          Currently using {snapshot.embedding.backend?.toUpperCase()}
          {snapshot.embedding.fallbackReason ? " · CPU fallback" : ""}.
        </p>
      )}
      <p className="lp-hardware-note" role="status">
        {snapshot &&
          checkedRevision === snapshot.revision &&
          "Device checked. "}
        {snapshot?.readOnlyReason ??
          (hardware && hardware.state !== "available"
            ? hardware.reason
            : mac
              ? mac.note
              : gpu === "cuda" && !gpuAvailable
                ? snapshot?.cuda.reason
                : "Koed will use CPU if GPU acceleration becomes unavailable. You can change this in Settings.")}
      </p>
      {managed && (
        <p className="lp-hardware-note">
          Effective setting: {snapshot.effectivePolicy.toUpperCase()}. Continue
          keeps the Operator’s configuration.
        </p>
      )}
      {draft && snapshot && draft.expectedRevision !== snapshot.revision && (
        <p className="lp-hardware-note" role="status">
          Your device or configuration changed. Review the current choice before
          continuing.
        </p>
      )}
      {status.operation?.state === "interrupted" && (
        <p className="lp-hardware-note" role="status">
          {status.operation.message}
        </p>
      )}
      {(!status.available || status.error) && (
        <p className="lp-error" role="alert">
          {status.error ??
            "Device detection is unavailable. Reopen Koed and try again."}
        </p>
      )}
      <HardwareActions
        busy={busy}
        onBack={onBack}
        onRecheck={status.available ? recheck : undefined}
        disabled={
          !snapshot ||
          !!status.error ||
          busy ||
          (readOnly && !managed) ||
          (choice?.preference === "auto" &&
            !gpuAvailable &&
            !managed &&
            snapshot.preference !== "auto")
        }
        action={mac?.switchCpu ? "Switch to CPU" : "Continue"}
        onContinue={() =>
          onContinue(
            readOnly
              ? undefined
              : mac?.switchCpu && choice
                ? { ...choice, confirmCpuSwitch: true }
                : choice
          )
        }
      />
    </div>
  );
}

function HardwareHeader({
  eyebrow,
  detail = "The model stays the same, whichever you choose."
}: {
  eyebrow?: string;
  detail?: string;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <>
      {eyebrow && <p className="lp-hardware-eyebrow">{eyebrow}</p>}
      <h1 ref={heading} tabIndex={-1}>
        A little help from
        <br />
        your hardware.
      </h1>
      <p className="lp-client-intro">
        Choose how Koed processes memories on this device.
        <br />
        {detail}
      </p>
    </>
  );
}

function HardwareDevice({
  hardware,
  label
}: {
  hardware?: AccelerationSnapshot["hardware"];
  label?: string;
}) {
  return (
    <div className="lp-hardware-device" role="status">
      <Monitor aria-hidden="true" />
      <div>
        {label && <small>{label}</small>}
        <strong>{hardware?.name ?? "Checking your device…"}</strong>
        <small>
          {hardware?.memoryBytes
            ? `${Math.round(hardware.memoryBytes / 1_073_741_824)} GB graphics memory`
            : (hardware?.reason ?? "Detecting available processing options.")}
        </small>
      </div>
      {!label && hardware?.state === "available" && (
        <Check className="lp-hardware-detected" aria-label="Detected" />
      )}
    </div>
  );
}

function HardwareOption({
  icon: Icon,
  title,
  description,
  children,
  value,
  disabled,
  checked,
  onChange
}: {
  icon: typeof Cpu;
  title: ReactNode;
  description: string;
  children: ReactNode;
  value: string;
  disabled?: boolean;
  checked: boolean;
  onChange: () => void;
}) {
  return (
    <label
      className={`lp-client-card lp-hardware-option ${checked ? "is-selected" : ""} ${disabled ? "is-locked" : ""}`}
    >
      <Icon aria-hidden="true" />
      <span>
        <strong>{title}</strong>
        <span>{description}</span>
        {children}
      </span>
      <input
        type="radio"
        name="embedding-processing"
        value={value}
        disabled={disabled}
        checked={checked}
        onChange={onChange}
      />
    </label>
  );
}

function HardwareModel({ label, detail }: { label?: string; detail?: string }) {
  return (
    <div className="lp-hardware-model">
      <HardDrive aria-hidden="true" />
      <div>
        <small>Embedding model</small>
        <strong>{label ?? "Checking the embedding model…"}</strong>
        {detail && <small>{detail}</small>}
      </div>
    </div>
  );
}

function HardwareActions({
  busy,
  disabled,
  onBack,
  onRecheck,
  onContinue,
  action = "Continue"
}: {
  busy: boolean;
  disabled: boolean;
  onBack: () => void;
  onRecheck?: () => void;
  onContinue: () => void;
  action?: string;
}) {
  return (
    <div className="lp-client-actions">
      <button
        type="button"
        className="lp-text-button"
        disabled={busy}
        onClick={onBack}
      >
        Back
      </button>
      <button
        type="button"
        className="lp-text-button lp-hardware-recheck"
        disabled={busy || !onRecheck}
        onClick={onRecheck}
      >
        <RotateCcw aria-hidden="true" /> Check again
      </button>
      <button
        type="button"
        className="lp-primary-button"
        disabled={disabled}
        onClick={onContinue}
      >
        {action} <Arrow />
      </button>
    </div>
  );
}

function focusHeading(node: HTMLHeadingElement | null) {
  node?.focus({ preventScroll: true });
}

export function MlxReviewError({
  target = "MLX",
  message,
  onBack
}: {
  target?: "MLX" | "GGUF";
  message: string;
  onBack: () => void;
}) {
  return (
    <div className="lp-client-panel lp-hardware-panel lp-metal">
      <h1 tabIndex={-1} ref={focusHeading}>
        Switch to {target}?
      </h1>
      <p className="lp-client-intro" role="alert">
        {message}
      </p>
      <div className="lp-client-actions">
        <button type="button" className="lp-primary-button" onClick={onBack}>
          Go back
        </button>
      </div>
    </div>
  );
}

function GgufMigration({
  snapshot,
  downloadBytes,
  onReview,
  busy,
  disabled,
  checked,
  error,
  onRecheck,
  onBack,
  onContinue
}: {
  snapshot: AccelerationSnapshot;
  downloadBytes: number;
  onReview: () => void;
  busy: boolean;
  disabled: boolean;
  checked: boolean;
  error: string | null;
  onRecheck: () => void;
  onBack: () => void;
  onContinue: (choice: AccelerationChoice) => void;
}) {
  // Intent is local to this exact reviewed plan. A draft must never opt in.
  const [step, setStep] = useState<"keep" | "switch">("keep");
  const choice: AccelerationChoice = {
    preference: "auto",
    installCuda: false,
    expectedRevision: snapshot.revision
  };
  const size = downloadSize(downloadBytes);
  return (
    <div className="lp-client-panel lp-hardware-panel lp-metal">
      <HardwareHeader detail="Both options keep your existing memories searchable." />
      <div className="lp-hardware-summary">
        <HardwareDevice label="Device" hardware={snapshot.hardware} />
        <HardwareModel
          label={snapshot.model.label}
          detail={step === "switch" ? "MLX 8-bit" : "GGUF Q8_0"}
        />
      </div>
      <fieldset
        className="lp-client-list lp-hardware-options"
        disabled={disabled}
      >
        <legend className="lp-sr-only">Embedding processing</legend>
        <HardwareOption
          icon={Layers}
          value="gguf"
          title="Keep GGUF"
          description="Keep using your current model on the Apple GPU."
          checked={step === "keep"}
          onChange={() => setStep("keep")}
        >
          <small>Installed · no extra download</small>
        </HardwareOption>
        <HardwareOption
          icon={Zap}
          value="mlx"
          title="Switch to MLX"
          description="Make new memories searchable sooner."
          checked={step === "switch"}
          onChange={() => setStep("switch")}
        >
          <small>
            {downloadBytes ? (
              <>
                <Download aria-hidden="true" /> Download · {size}
              </>
            ) : (
              "Installed · no extra download"
            )}
          </small>
        </HardwareOption>
      </fieldset>
      <p className="lp-hardware-note" role="status">
        {checked && "Device checked. "}No stored memories will be lost if you
        switch.
      </p>
      <HardwareActions
        busy={busy}
        disabled={disabled}
        onBack={onBack}
        onRecheck={onRecheck}
        action={step === "switch" ? "Review" : "Continue"}
        onContinue={() => (step === "switch" ? onReview() : onContinue(choice))}
      />
      {error && (
        <p className="lp-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function ExistingMac({
  snapshot,
  switching,
  busy,
  disabled,
  error,
  onBack,
  onRecheck,
  onContinue
}: {
  snapshot: AccelerationSnapshot;
  switching: ReturnType<typeof useSwitchReview>;
  busy: boolean;
  disabled: boolean;
  error: string | null;
  onBack: () => void;
  onRecheck: () => void;
  onContinue: (choice: AccelerationChoice) => void;
}) {
  const mlx = snapshot.model.runtimeKind === "swift-mlx";
  const current: SwitchTarget = mlx
    ? "mlx-metal"
    : snapshot.preference === "cpu"
      ? "gguf-cpu"
      : "gguf-metal";
  const [selected, setSelected] = useState<SwitchTarget>(current);
  const options = [current, ...switching.targets];
  if (!mlx && current === "gguf-metal") options.push("gguf-cpu");
  else if (
    !mlx &&
    snapshot.hardware.state === "available" &&
    snapshot.hardware.backend === "metal"
  )
    options.push("gguf-metal");
  const target = options.includes(selected) ? selected : current;
  const review = switching.targets.includes(target);
  return (
    <div className="lp-client-panel lp-hardware-panel lp-metal">
      <HardwareHeader detail="Keep your current setup or review a change." />
      <div className="lp-hardware-summary">
        <HardwareDevice label="Device" hardware={snapshot.hardware} />
        <HardwareModel
          label="Qwen3 Embedding · 0.6B"
          detail={target === "mlx-metal" ? "MLX 8-bit" : "GGUF Q8_0"}
        />
      </div>
      <fieldset
        className="lp-client-list lp-hardware-options"
        disabled={disabled}
      >
        <legend className="lp-sr-only">Embedding processing</legend>
        {options.map((value) => (
          <HardwareOption
            key={value}
            icon={
              value === "gguf-cpu" ? Cpu : value === "mlx-metal" ? Zap : Layers
            }
            value={value}
            checked={value === target}
            onChange={() => setSelected(value)}
            title={targetName[value]}
            description={
              value === "mlx-metal"
                ? "Make new memories searchable sooner."
                : value === "gguf-cpu"
                  ? "Keep your GPU free for other apps."
                  : "Use the Apple GPU with CPU fallback."
            }
          >
            <small>
              {value === current
                ? "Current setup"
                : switching.targets.includes(value)
                  ? "Review download and disk space"
                  : "No extra download"}
            </small>
          </HardwareOption>
        ))}
      </fieldset>
      <p className="lp-hardware-note" role="status">
        {review
          ? switching.notice
          : snapshot.embedding.state === "ready" && snapshot.embedding.backend
            ? "Currently using " +
              snapshot.embedding.backend.toUpperCase() +
              "."
            : "You can change this in Settings."}
      </p>
      {error && (
        <p className="lp-error" role="alert">
          {error}
        </p>
      )}
      <HardwareActions
        busy={busy}
        disabled={disabled}
        onBack={onBack}
        onRecheck={onRecheck}
        action={review ? "Review" : "Continue"}
        onContinue={() =>
          review
            ? void switching.check(target)
            : onContinue({
                preference: target === "gguf-cpu" ? "cpu" : "auto",
                installCuda: false,
                expectedRevision: snapshot.revision
              })
        }
      />
    </div>
  );
}
