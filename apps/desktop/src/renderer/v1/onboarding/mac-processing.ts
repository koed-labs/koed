import type {
  AccelerationChoice,
  AccelerationSnapshot
} from "@koed-labs/server";

export const downloadSize = (bytes: number) =>
  Math.round(bytes / 1_000_000).toLocaleString() + " MB";

type MacOption = {
  value: AccelerationChoice["preference"];
  title: string;
  description: string;
  recommended?: boolean;
  bytes?: number;
  detail: string;
};

// Only an admitted setup plan or an installed MLX receipt identifies MLX.
// A Metal device alone can also be running the original GGUF model.
export function macProcessing(
  snapshot: AccelerationSnapshot,
  preference: AccelerationChoice["preference"]
) {
  const { model, freshMacSetup, cpuTransition, readOnlyReason } = snapshot;
  const installedMlx = model.runtimeKind === "swift-mlx";
  const mlx = installedMlx || !!freshMacSetup;
  const bundledGguf =
    model.runtimeKind === "llama-server" && model.key === "qwen3-0.6b";
  const existingGguf = !mlx && bundledGguf && model.present;
  const cpuBlocked = installedMlx && !cpuTransition?.allowed;
  const switchCpu =
    installedMlx && !cpuBlocked && preference === "cpu" && !readOnlyReason;
  const cpuBytes = cpuTransition?.allowed
    ? cpuTransition.downloadBytes
    : freshMacSetup?.cpuDownloadBytes;
  const usesMlx = mlx && preference === "auto";
  const options: MacOption[] = [
    {
      value: "auto",
      title: mlx
        ? "Metal acceleration with MLX"
        : existingGguf
          ? "Keep GGUF"
          : "Metal acceleration",
      description: existingGguf
        ? "Keep using your current model on the Apple GPU."
        : "Use your Apple GPU to index new memories faster.",
      recommended: !!freshMacSetup && !readOnlyReason,
      bytes: freshMacSetup?.mlxDownloadBytes,
      detail: installedMlx
        ? model.present
          ? "Installed · no extra download"
          : "Model download required"
        : "Included · no extra download"
    },
    {
      value: "cpu",
      title: "CPU processing",
      description: "Keep your GPU free for other apps.",
      bytes: cpuBytes,
      detail: cpuBlocked
        ? "Unavailable for this setup"
        : "Included · no extra download"
    }
  ];

  function processingNote() {
    if (switchCpu && cpuTransition)
      return `CPU needs ${downloadSize(cpuTransition.requiredFreeBytes)} free. Switching replaces MLX with GGUF. Enabling Metal later keeps GGUF.`;
    if (cpuBlocked)
      return (
        cpuTransition?.reason ?? "This installation requires MLX on Metal."
      );
    if (usesMlx) return "Indexing pauses when Metal is unavailable.";
    if (
      existingGguf &&
      snapshot.mlxTransition &&
      !snapshot.mlxTransition.allowed
    )
      return snapshot.mlxTransition.reason;
    if (existingGguf) return "Koed will keep using GGUF with either option.";
    return preference === "auto"
      ? "Koed will use the CPU if Metal becomes unavailable."
      : "You can change this in Settings.";
  }

  return {
    options,
    note: processingNote(),
    switchCpu,
    intro: readOnlyReason
      ? "Your current processing settings are shown below."
      : existingGguf
        ? "Both options keep your existing memories searchable."
        : undefined,
    model: mlx ? "Qwen3 Embedding · 0.6B" : model.label,
    format: usesMlx ? "MLX 8-bit" : mlx || bundledGguf ? "GGUF Q8_0" : undefined
  };
}
