import { useState } from "react";
import type {
  AccelerationChoice,
  AccelerationSnapshot,
  SwitchTarget,
  SwitchPreview
} from "@koed-labs/server";
import type { useAcceleration } from "./use-acceleration.js";

export const targetName = {
  "mlx-metal": "MLX on Metal",
  "gguf-metal": "GGUF on Metal",
  "gguf-cpu": "GGUF on CPU"
};

export function macProcessingChoices(
  snapshot: AccelerationSnapshot,
  targets: SwitchTarget[]
) {
  const mlx = snapshot.model.runtimeKind === "swift-mlx";
  const current: SwitchTarget = mlx
    ? "mlx-metal"
    : snapshot.preference === "cpu"
      ? "gguf-cpu"
      : "gguf-metal";
  const options = [current, ...targets];
  if (!mlx && current === "gguf-metal") options.push("gguf-cpu");
  else if (
    !mlx &&
    snapshot.hardware.state === "available" &&
    snapshot.hardware.backend === "metal"
  )
    options.push("gguf-metal");
  return { current, options };
}

const size = (bytes: number) =>
  Math.ceil(bytes / 1_000_000).toLocaleString() + " MB";

type Review = {
  target: SwitchTarget;
  revision: string;
  result?: SwitchPreview;
};

// A review belongs to the open screen. Never persist consent in the setup draft.
export function useSwitchReview(status: ReturnType<typeof useAcceleration>) {
  const [review, setReview] = useState<Review>();
  const { snapshot, previewSwitch } = status;
  const targets =
    snapshot && !snapshot.readOnlyReason && previewSwitch
      ? (snapshot.switchTargets ?? [])
      : [];
  async function check(target: SwitchTarget) {
    if (!snapshot || !previewSwitch || !targets.includes(target) || review)
      return;
    const request = { target, revision: snapshot.revision };
    setReview(request);
    let result: SwitchPreview;
    try {
      result = await previewSwitch(
        target,
        snapshot.revision,
        snapshot.runtimeEpoch
      );
    } catch {
      result = {
        allowed: false,
        destination: target,
        reason:
          "Koed couldn’t check this setup. Check service status and try again."
      };
    }
    // A review can restart a running instance. Refresh its epoch before a retry.
    await status.inspect(true);
    setReview((active) =>
      active === request ? { ...request, result } : active
    );
  }
  const cancel = () => setReview(undefined);
  const notice =
    snapshot?.runtimeEpoch === "stopped"
      ? "Review checks your stored memories and available space."
      : "Review briefly pauses local services, then restarts them.";
  if (!review) return { targets, notice, check, cancel };
  const { result, target, revision } = review;
  const current =
    snapshot?.model.runtimeKind === "swift-mlx" ? "swift-mlx" : "llama-server";
  const changed =
    !snapshot ||
    status.error ||
    revision !== snapshot.revision ||
    !targets.includes(target) ||
    result?.destination !== target ||
    (result.allowed && result.current !== current);
  const error = !result
    ? undefined
    : changed
      ? "Your setup changed. Go back and review your choice again."
      : result.allowed
        ? undefined
        : result.reason;
  const coverage = !changed && result?.coverage;
  const counts = coverage
    ? [
        coverage.team && coverage.team + " Team items",
        coverage.claims && coverage.claims + " active claims"
      ]
        .filter(Boolean)
        .join(" · ")
    : undefined;
  const plan = result?.allowed && !error ? result : undefined;
  const choice: AccelerationChoice | undefined = plan
    ? {
        preference: target === "gguf-cpu" ? "cpu" : "auto",
        installCuda: false,
        expectedRevision: revision,
        confirmEmbeddingSwitch: { target, planId: plan.planId }
      }
    : undefined;
  const costs =
    plan &&
    [
      plan.modelCached ? "Model cached" : "Model download",
      plan.runtimeCached ? "Runtime cached" : "Runtime download",
      plan.downloadBytes
        ? size(plan.downloadBytes) + " to download"
        : "No extra download",
      size(plan.requiredFreeBytes) + " free space required"
    ].join(" · ");
  const detail =
    error ??
    (!result
      ? "Checking this Mac and your stored memories…"
      : "You’ll keep all your stored memories. " +
        (target === "mlx-metal"
          ? "MLX can process new memories faster. Indexing pauses when Metal is unavailable."
          : target === "gguf-cpu"
            ? "Koed will use the CPU and leave your GPU free."
            : "Koed will use your GPU when available, with CPU fallback."));
  return {
    targets,
    notice,
    check,
    cancel,
    review: {
      target,
      checking: !result,
      error,
      detail,
      counts,
      costs,
      choice,
      plan
    }
  };
}
