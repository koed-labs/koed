import type {
  SwitchTarget,
  SwitchConsent,
  SwitchPreview
} from "./embedding-switch.js";

// Renderer-safe observations. Package presence, host capability and live execution
// are intentionally independent: none of them implies the other two.
export type AccelerationPreference = "auto" | "cpu";
export type EmbeddingBackend = "cpu" | "cuda" | "metal";

export interface AccelerationHardware {
  state: "available" | "unavailable" | "unsupported" | "unknown";
  backend: "cuda" | "metal" | null;
  name: string;
  memoryBytes: number | null;
  reason: string;
  verification: "host" | "none";
}

export interface AccelerationCudaPackage {
  validation: "unknown" | "device-only" | "inference";
  state:
    | "not-applicable"
    | "missing"
    | "installed"
    | "outdated"
    | "incompatible"
    | "unavailable";
  selectionId: string | null;
  canInstall: boolean;
  downloadBytes: number | null;
  requiredFreeBytes: number | null;
  availableFreeBytes: number | null;
  reason: string;
}

export type MlxTransition =
  // A qualified pair with insufficient space can still show the download
  // and a recovery message in Desktop. Only an allowed plan carries consent.
  | { allowed: false; reason: string; downloadBytes?: number }
  | {
      allowed: true;
      planId: string;
      downloadBytes: number;
      requiredFreeBytes: number;
    };

export interface AccelerationSnapshot {
  observedAt: string;
  // Changes when configuration, authority or selected assets change. A restored
  // renderer draft is never sufficient authority to overwrite a newer revision.
  revision: string;
  configurationRevision: string;
  runtimeEpoch: string;
  preference: AccelerationPreference;
  recommendedPreference: AccelerationPreference;
  effectivePolicy: string;
  source: "default" | "saved" | "environment" | "external";
  readOnlyReason: string | null;
  // Blocks native runtime changes: another owner, unverified ownership or an
  // external Embedding Service. Operator acceleration settings alone do not,
  // so setup can still install the core runtime they need.
  runtimeReadOnlyReason: string | null;
  hardware: AccelerationHardware;
  cuda: AccelerationCudaPackage;
  // Present only when both choices are admitted for a new Mac installation.
  // These are full runtime and model download sizes, not installed assets.
  freshMacSetup?: {
    mlxDownloadBytes: number;
    cpuDownloadBytes: number;
  };
  switchTargets?: SwitchTarget[];
  mlxTransition?: MlxTransition;
  cpuTransition?: {
    allowed: boolean;
    downloadBytes: number;
    requiredFreeBytes: number;
    reason: string;
  };
  model: {
    runtimeKind?: "llama-server" | "swift-mlx";
    key: string;
    label: string;
    filename: string;
    present: boolean;
  };
  embedding: {
    runtimeKind?: "llama-server" | "swift-mlx";
    state: "stopped" | "starting" | "ready" | "unavailable";
    backend: EmbeddingBackend | null;
    fallbackReason: string | null;
  };
  privacy: {
    state: "absent" | "stopped" | "ready" | "unavailable";
    provider: string | null;
    fallbackReason: string | null;
  };
}

export interface AccelerationChoice {
  preference: AccelerationPreference;
  installCuda: boolean;
  confirmCpuSwitch?: boolean;
  confirmMlxSwitch?: string;
  confirmEmbeddingSwitch?: SwitchConsent;
  expectedRevision: string;
}

export interface AccelerationOperation {
  id: string;
  sequence: number;
  state: "running" | "complete" | "failed" | "cancelled" | "interrupted";
  phase:
    | "checking"
    | "stopping"
    | "downloading"
    | "verifying"
    | "inference"
    | "activating"
    | "saving"
    | "starting"
    | "ready";
  cancellable: boolean;
  completedBytes: number | null;
  totalBytes: number | null;
  message: string;
}

export interface DesktopAccelerationState {
  snapshot: AccelerationSnapshot | null;
  operation: AccelerationOperation | null;
}

export interface DesktopAccelerationApi {
  inspect: (refresh?: boolean) => Promise<DesktopAccelerationState>;
  previewSwitch?: (
    target: SwitchTarget,
    expectedRevision: string,
    runtimeEpoch: string
  ) => Promise<SwitchPreview>;
  apply: (choice: AccelerationChoice) => Promise<DesktopAccelerationState>;
  cancel: (operationId: string) => Promise<DesktopAccelerationState>;
}

export interface AccelerationInstallProgress {
  phase: "checking" | "downloading" | "verifying" | "inference" | "activating";
  completedBytes: number | null;
  totalBytes: number | null;
  message: string;
}
export interface AccelerationInstallResult {
  snapshot: AccelerationSnapshot;
  validation: "unknown" | "device-only" | "inference";
  changed: boolean;
}
