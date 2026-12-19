// Validation entry only. These devices and bytes never enter the app bundle.
import type {
  AccelerationChoice,
  DesktopAccelerationApi,
  DesktopAccelerationState
} from "@koed-labs/server";
import { accelerationSnapshot } from "./renderer/v1/acceleration.fixture.js";

export function createAccelerationValidation(
  query: URLSearchParams,
  onCancel: () => void
) {
  const device = query.get("device") ?? "cpu";
  const snapshot = accelerationSnapshot();
  snapshot.hardware.name = "NVIDIA GeForce RTX 3070";
  function selectEngine(mlx: boolean) {
    snapshot.model.present = true;
    snapshot.model.runtimeKind = mlx ? "swift-mlx" : "llama-server";
    snapshot.model.label =
      "Qwen3 Embedding · 0.6B" + (mlx ? " · MLX 8-bit" : "");
    snapshot.model.key = mlx ? "qwen3-0.6b-mlx-8bit" : "qwen3-0.6b";
    snapshot.switchTargets = mlx ? ["gguf-metal", "gguf-cpu"] : ["mlx-metal"];
  }
  if (device === "metal" || device === "mlx") {
    snapshot.hardware = {
      state: "available",
      backend: "metal",
      name: "Apple Silicon",
      memoryBytes: null,
      reason: "Metal is available on this Mac.",
      verification: "host"
    };
    snapshot.model.runtimeKind = "llama-server";
    snapshot.recommendedPreference = "auto";
    snapshot.cuda.state = "not-applicable";
    if (device === "mlx") {
      if (["from-gguf", "from-mlx"].includes(query.get("scenario") ?? "")) {
        selectEngine(query.get("scenario") === "from-mlx");
      } else if (
        ["existing", "unverified"].includes(query.get("scenario") ?? "")
      ) {
        snapshot.model.present = true;
        snapshot.mlxTransition =
          query.get("scenario") === "existing"
            ? {
                allowed: true,
                planId: "c".repeat(64),
                downloadBytes: 754_771_935,
                requiredFreeBytes: 1_245_000_000
              }
            : {
                allowed: false,
                reason:
                  "Koed couldn’t verify all stored memories for this switch. Keep using GGUF."
              };
      } else {
        snapshot.freshMacSetup = {
          mlxDownloadBytes: 110_195_332 + 644_576_603,
          cpuDownloadBytes: 34_170_392 + 639_150_592
        };
      }
      if (query.get("scenario") === "managed") {
        snapshot.source = "environment";
        snapshot.effectivePolicy = "cpu";
        snapshot.preference = "cpu";
        snapshot.readOnlyReason = "Your Operator manages local processing.";
      }
    }
  } else if (["cpu", "unknown", "driver"].includes(device)) {
    snapshot.hardware = {
      state:
        device === "unknown"
          ? "unknown"
          : device === "driver"
            ? "unavailable"
            : "unsupported",
      backend: null,
      name: "CPU processing",
      memoryBytes: null,
      reason:
        device === "unknown"
          ? "Hardware detection could not finish. Check again, or continue with CPU."
          : device === "driver"
            ? "The NVIDIA driver needs an update before CUDA can be enabled."
            : "CPU processing is ready to use.",
      verification: "none"
    };
  } else if (device === "cuda-installed") {
    snapshot.cuda.state = "installed";
    snapshot.cuda.downloadBytes = 0;
    snapshot.source = "saved";
    snapshot.recommendedPreference = "auto";
  } else if (device === "managed" || device === "external") {
    snapshot.source = device === "managed" ? "environment" : "external";
    snapshot.readOnlyReason =
      device === "managed"
        ? "The Operator environment controls local acceleration."
        : "The Operator manages the external Embedding Service.";
    if (device === "external")
      snapshot.runtimeReadOnlyReason = snapshot.readOnlyReason;
    if (device === "external")
      snapshot.model.label = "Operator-managed embedding model";
  }
  const state: DesktopAccelerationState = { snapshot, operation: null };
  const calls: AccelerationChoice[] = [];
  let sequence = 0;
  let choice: AccelerationChoice | undefined;
  let checking = device === "checking";
  const pending: Array<() => void> = [];
  const clone = () => structuredClone(state);
  const api: DesktopAccelerationApi = {
    previewSwitch: async (destination) => {
      const coverage = {
        verified: 2,
        historical: 0,
        unsupported: 0,
        invalid: 0,
        incomplete: 0,
        team: 0,
        claims: 0
      };
      if (query.get("check") === "history")
        return {
          allowed: false,
          destination,
          coverage: { ...coverage, historical: 1 },
          reason:
            "Koed couldn’t verify how 1 source was processed. Keep your current setup."
        };
      const cached = destination !== "mlx-metal";
      return {
        allowed: true,
        destination,
        current: snapshot.model.runtimeKind!,
        currentPolicy: snapshot.preference,
        availableFreeBytes: 8 * 1024 ** 3,
        planId: (sequence + 1).toString(16).padStart(64, "0"),
        coverage,
        modelCached: cached,
        runtimeCached: cached,
        downloadBytes: cached ? 0 : 754771935,
        requiredFreeBytes: cached ? 134217728 : 1245000000
      };
    },
    inspect: async (refresh) => {
      if (
        refresh &&
        snapshot.mlxTransition?.allowed &&
        query.get("check") === "space"
      ) {
        const next = clone();
        next.snapshot!.mlxTransition = {
          allowed: false,
          downloadBytes: snapshot.mlxTransition.downloadBytes,
          reason:
            "There isn’t enough space for MLX. Free up 480 MB on this Mac and try again."
        };
        return next;
      }
      if (checking) await new Promise<void>((resolve) => pending.push(resolve));
      return clone();
    },
    apply: async (input) => {
      calls.push(input);
      if (input.confirmEmbeddingSwitch)
        selectEngine(input.confirmEmbeddingSwitch.target === "mlx-metal");
      snapshot.preference = input.preference;
      snapshot.effectivePolicy = input.preference;
      snapshot.source = "saved";
      snapshot.revision = (++sequence).toString(16).padStart(64, "0");
      return clone();
    },
    cancel: async (id) => {
      if (state.operation?.id === id && state.operation.cancellable) {
        state.operation = {
          ...state.operation,
          sequence: state.operation.sequence + 1,
          state: "cancelled",
          cancellable: false,
          message: "CUDA setup cancelled."
        };
        onCancel();
      }
      return clone();
    }
  };
  return {
    api,
    calls,
    run(input?: AccelerationChoice) {
      choice = input;
    },
    state: clone,
    finishDetection() {
      checking = false;
      for (const resolve of pending.splice(0)) resolve();
    },
    progress(phase: "downloading" | "inference" | "activating", fraction = 0) {
      state.operation = {
        id: "d6abf730-0f02-4adc-a7e6-4ddf98f30905",
        sequence: (state.operation?.sequence ?? 0) + 1,
        state: "running",
        phase,
        cancellable: phase !== "activating",
        completedBytes:
          phase === "downloading" ? fraction * 300 * 1_048_576 : null,
        totalBytes: phase === "downloading" ? 300 * 1_048_576 : null,
        message:
          phase === "downloading"
            ? "Downloading the reviewed CUDA runtime…"
            : phase === "inference"
              ? "Checking GPU offload and CPU/GPU embedding agreement…"
              : "Activating the verified runtime…"
      };
    },
    fail() {
      if (state.operation?.state === "running")
        state.operation = {
          ...state.operation,
          sequence: state.operation.sequence + 1,
          state: "failed",
          cancellable: false,
          message: "CUDA inference verification failed."
        };
    },
    complete() {
      if (choice) {
        snapshot.preference = choice.preference;
        snapshot.effectivePolicy = choice.preference;
      }
      if (choice?.confirmEmbeddingSwitch) {
        selectEngine(choice.confirmEmbeddingSwitch.target === "mlx-metal");
        snapshot.revision = (++sequence).toString(16).padStart(64, "0");
      }
      if (choice?.installCuda) {
        snapshot.cuda.state = "installed";
        snapshot.cuda.validation = "inference";
      }
      if (snapshot.freshMacSetup || choice?.confirmMlxSwitch) {
        delete snapshot.mlxTransition;
        if (snapshot.preference === "auto") {
          snapshot.model.runtimeKind = "swift-mlx";
          snapshot.model.label = "Qwen3 Embedding · 0.6B · MLX 8-bit";
          snapshot.model.key = "qwen3-0.6b-mlx-8bit";
        }
        delete snapshot.freshMacSetup;
      }
      snapshot.model.present = true;
      snapshot.embedding = {
        runtimeKind: snapshot.model.runtimeKind,
        state: "ready",
        backend:
          snapshot.preference === "cpu" || query.get("backend") === "cpu"
            ? "cpu"
            : (snapshot.hardware.backend ?? "cpu"),
        fallbackReason:
          query.get("backend") === "cpu" ? "gpu_unavailable" : null
      };
      if (state.operation)
        state.operation = {
          ...state.operation,
          sequence: state.operation.sequence + 1,
          state: "complete",
          phase: "ready",
          cancellable: false,
          message: "Runtime verified."
        };
    }
  };
}
