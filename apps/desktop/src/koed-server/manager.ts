import { UpdateLifecycle } from "./update-lifecycle.js";
import { confirmPendingHistory } from "@koed-labs/shared/ai-client-connections";
import type { DesktopHistoryBridge } from "../ipc/history-channel.js";
import { createRuntimeSettingsController } from "./runtime-settings-controller.js";
import {
  createPerformanceManagement,
  createHistoryManagement,
  type HistoryChoice,
  type HistorySnapshot,
  type PerformanceChoice,
  type RuntimeSettingsSnapshot,
  type PerformanceSnapshot,
  type DesktopPerformanceApi
} from "@koed-labs/server";
import { modelProgressReader, type ModelProgress } from "./model-progress.js";
import { createAccelerationController } from "./acceleration-controller.js";
import { createOperationReceipt } from "./operation-receipt.js";
import {
  requireExclusiveMacExecutable,
  requireReleasedRuntime,
  stopOwnedSupervisorForUpdate,
  UpdatePreparationError
} from "./update-preparation.js";
import { selectDesktopRuntimeProvider } from "./runtime-provider.js";
import { desktopTeamCollaborationValue } from "../ipc/desktop-feature-flags.js";
import {
  accelerationChoiceSchema,
  accelerationInstallProgressSchema
} from "../ipc/acceleration-protocol.js";
import { prepareLocalExecutionFolder } from "./local-execution-folder.js";
import {
  readProjectFolderFilter,
  writeProjectFolderFilter
} from "../project-folder-filters.js";
import {
  projectFolderFilterGetSchema,
  projectFolderFilterSchema
} from "../ipc/project-folder-filter.js";
import { readAvailablePersonalFolders } from "@koed-labs/shared/personal-local-folders";
import {
  PersonalMemoryBoundaryError,
  type PersonalMemoryErrorCode
} from "./personal-memory-boundary.js";
import {
  loadPersonalInventory,
  loadNamedPersonalInventory,
  loadNamedPersonalProjectCatalog,
  personalProjectsData
} from "./personal-inventory.js";
import { v1OwnerScope } from "../v1-state.js";
import {
  createProjectCommands,
  type ProjectCommandsDeps
} from "./project-commands.js";
import { projectSelectionLookupResponseSchema } from "@koed-labs/shared/project-selection";
import { createPrivacyInstallBridge } from "./privacy-install.js";
import {
  cachedProcessIdentity,
  createLifecycleObserver,
  type LifecycleObserver
} from "./lifecycle-observer.js";
import {
  connectSupervisor,
  desktopSupervisorManagementTimeoutMs,
  desktopSupervisorStartupTimeoutMs,
  DesktopSupervisorRequestInterruptedError,
  DesktopSupervisorStartupError,
  requestSupervisor,
  type PrivateSupervisorSession
} from "./private-supervisor.js";
import { hostname } from "node:os";
import {
  readPersonalDeviceNames,
  writePersonalDeviceName
} from "../personal-device-names.js";
import {
  createAccelerationManagement,
  refreshProjectAssociations,
  deviceRequestCommand,
  exchangeDeviceRequest,
  getMacDesktopRuntimeUpdateGate,
  observeRuntimeLifecycle,
  parseDeviceRequestLink,
  readDesktopRunIntent,
  resolveProcessIdentity,
  saveDesktopRunIntent,
  withDesktopDaemonActivationLock,
  type DesktopRunIntent,
  type DesktopUpdateResume,
  type DesktopUpdateReservation,
  type AccelerationSnapshot,
  type AccelerationInstallProgress,
  type AccelerationInstallResult,
  type SwitchConsent,
  type SwitchPreview,
  type DesktopAccelerationApi,
  type RuntimeLifecycleObservation
} from "@koed-labs/server";
import { LocalApiRateLimitError } from "../local-api-errors.js";
import { localPathDescendant, normalizedLocalPath } from "../local-path.js";
import type { ChildProcess } from "node:child_process";
import type { PrivacyInstallBridge } from "../cli-install/protocol.js";
import { createHash, randomUUID, randomBytes } from "node:crypto";
import WebSocket from "ws";
import {
  approvalActivityClassificationSchema,
  approvalReviewTranscriptDisplayFromText,
  approvalReviewTranscriptDisplaySchema,
  collaborationRendererCommandSchema,
  conversationPresentationDecisionSchema,
  fetchBoundedJsonObject,
  RemoteRequestTimeoutError,
  isApprovalReviewTranscriptEnvelopeText,
  isLoopbackHostname,
  managedDevelopmentPreviewAccessSchema,
  managedTerminalClientFrameSchema,
  managedTerminalServerFrameSchema,
  PDS_PEER_ENDPOINT_RUNTIME_FILE,
  readDesktopLocalCredentialAuthorization,
  resolveTeamCollaborationEnabled,
  PERSONAL_DESKTOP_CONTRACT_VERSION,
  recallActivityPageSchema,
  recallActivityOverviewSchema,
  liveRecallSchema,
  recommendationResultSchema,
  recallActivityDetailSchema,
  MEMORY_ANSWER_HARD_TIMEOUT_MAX_MS,
  MEMORY_ANSWER_TRANSPORT_OVERHEAD_MS,
  personalDesktopChangeSchema,
  personalDesktopAskSubmitDataSchema,
  personalDesktopAskThreadDataSchema,
  personalDesktopAskThreadsDataSchema,
  personalDesktopConversationRecentsDataSchema,
  personalDesktopEventsDataSchema,
  personalDesktopNoteDataSchema,
  personalDesktopNoteRenameDataSchema,
  personalDesktopNotesDataSchema,
  personalDesktopProjectMetadataDataSchema,
  personalDesktopRequestSchema,
  personalDesktopResultSchema,
  personalDesktopSessionTitleDataSchema,
  personalDesktopSessionPresentationDataSchema,
  type CollaborationRendererEvent,
  type ManagedDevelopmentPreviewAccess,
  type PersonalDesktopChange,
  type PersonalDesktopRequest,
  type PersonalDesktopResult
} from "@koed-labs/shared";
import { personalDesktopConversationRecallDataSchema } from "@koed-labs/shared/personal-desktop";
import {
  discoverProjectMetadata,
  changeAntigravityPreference,
  type AntigravityPreferenceAction,
  listProjectMetadata,
  loadRepoEnv,
  resolveKoedHome,
  resolveKoedServerConfig,
  resolveKoedServerPaths,
  runPersonalSyncCommand
} from "@koed-labs/server";
import {
  constants as fsConstants,
  existsSync as nodeExistsSync,
  fstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  openSync,
  closeSync,
  statSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ComponentState,
  ComponentStatus,
  DesktopSetupSnapshot,
  DesktopSetupStageId,
  KoedServerStartupStatus,
  KoedServerStatus
} from "../types.js";
import type { DesktopCommandName } from "../ipc/protocol.js";
import {
  localAiClientCommandSchema,
  localAiClientResponseSchema,
  type LocalAiClientCommand,
  type LocalAiClientResponse
} from "../ipc/local-ai-client-protocol.js";
import {
  parseManagedConversationResult,
  type ManagedConversationRequest,
  type ManagedConversationResult
} from "../ipc/managed-conversation-protocol.js";
import { createCollaborationLocalTransport } from "../collaboration/local-transport.js";
import { safeExternalUrl } from "../window/external-url.js";
import {
  desktopOnboardingStatePath,
  readDesktopOnboardingComplete,
  writeDesktopOnboardingComplete
} from "../window/onboarding-state.js";
import type { NodeEntrypointInvocation } from "./runtime.js";
import {
  createDesktopSetupWorkflow,
  desktopSetupStageIds,
  type DesktopSetupActionResult,
  type DesktopSetupCheck
} from "./setup-workflow.js";
import { buildPersonalApprovalDisplay } from "./personal-approval-display.js";
import {
  resolvePersonalDevicePairingPort,
  startPersonalDevicePairingServer,
  type PersonalDevicePairingInvitation,
  type PersonalDevicePairingServer
} from "../personal-device-pairing-server.js";
import type { PdsDesktopSecretStore } from "../pds-secure-provider.js";
import {
  decryptPersonalDevicePairingMessage,
  encryptPersonalDevicePairingMessage,
  PERSONAL_DEVICE_PAIRING_MAX_PLAINTEXT_BYTES
} from "../personal-device-pairing-crypto.js";
import { parsePersonalDevicePairingLink } from "../personal-device-pairing-link.js";
import {
  cleanupLegacyProtectedFdFiles,
  withProtectedJsonFd
} from "../ipc/protected-json-fd.js";
import { readLocalAiClientReadModel } from "./local-ai-client-read-model.js";
import { refreshLocalAiRuntime } from "./local-ai-client-refresh.js";
import {
  PERSONAL_DEVICE_PAIRING_PROGRESS_VERSION,
  type PersonalDevicePairingProgress
} from "../ipc/personal-device-pairing-protocol.js";
import {
  managedProjectResultSchema,
  type ManagedProjectEvent,
  type ManagedProjectRequest,
  type ManagedProjectResult
} from "../ipc/managed-project-protocol.js";
import { buildPersonalToolDisplay } from "./personal-tool-display.js";

export interface DesktopCommandContext {
  ownerId: string;
  signal: AbortSignal;
  emitCollaborationEvent: (event: CollaborationRendererEvent) => void;
  emitPersonalDevicePairingProgress?: (
    progress: PersonalDevicePairingProgress
  ) => void;
  emitSetupProgress?: (snapshot: DesktopSetupSnapshot) => void;
  emitManagedProjectEvent?: (event: ManagedProjectEvent) => void;
  managedPreview?: {
    attach(input: {
      surfaceId: string;
      access: ManagedDevelopmentPreviewAccess;
      bounds: { x: number; y: number; width: number; height: number };
    }): Promise<void>;
    setBounds(input: {
      surfaceId: string;
      bounds: { x: number; y: number; width: number; height: number };
    }): void;
    reload(surfaceId: string): void;
    detach(surfaceId: string): Promise<void>;
  };
}

export type DesktopCommandHandler = (
  args?: Record<string, unknown>,
  context?: DesktopCommandContext
) => unknown;

export type PersonalMemoryDesktopHandler = (
  request: PersonalDesktopRequest
) => Promise<PersonalDesktopResult>;

export type LocalAiClientDesktopHandler = (
  request: LocalAiClientCommand
) => Promise<LocalAiClientResponse>;

export type ManagedConversationDesktopHandler = (
  request: ManagedConversationRequest
) => Promise<ManagedConversationResult>;

export type ManagedProjectDesktopHandler = (
  request: ManagedProjectRequest,
  context?: DesktopCommandContext
) => Promise<ManagedProjectResult>;

export interface KoedServerManagerOptions {
  repoRoot: string;
  cliPath: string;
  environment: NodeJS.ProcessEnv;
  createCliInvocation: (args: string[]) => NodeEntrypointInvocation;
  createSupervisorInvocation?: () => NodeEntrypointInvocation;
  packagedResourcesPath?: string;
  productVersion?: string;
  existsSync: (path: string) => boolean;
  /** Host platform used for runtime provider selection; defaults to process.platform. */
  platform?: NodeJS.Platform;
  execFile: (
    command: string,
    args: string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      timeout: number;
    },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ) => unknown;
  spawn: (
    command: string,
    args: string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      stdio: ["ignore", "ignore" | number, "ignore" | "pipe" | number, "ipc"];
      detached: boolean;
    }
  ) => ChildProcess;
  openExternal: (url: string) => Promise<unknown>;
  openPath?: (path: string) => Promise<string>;
  revealPath?: (path: string) => void;
  selectRecoveryKitPath?: () => Promise<string | null>;
  collaborationRandom?: () => number;
  collaborationNow?: () => number;
  collaborationSleep?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  personalMemoryFetch?: typeof fetch;
  localAiRuntimeClient?: {
    askDesktop(
      input: {
        namedProjectId?: string;
        folderSelection?: import("@koed-labs/shared").PersonalFolderReference;
        repositorySelection?: import("@koed-labs/shared").PersonalGitContext;
        askThreadId?: string;
        idempotencyKey: string;
        query: string;
      },
      caller: { cwd: string }
    ): Promise<Record<string, unknown>>;
  };
  startPairingServer?: typeof startPersonalDevicePairingServer;
  personalDevicePairingStore?: PdsDesktopSecretStore;
  managedConversationDraftStore?: {
    get(reference: string): Promise<string | null>;
    put(reference: string, value: string): Promise<void>;
    delete(reference: string): Promise<void>;
  };
  confirmSourceControlMutation?: (input: {
    operation: string;
  }) => Promise<boolean>;
  observeLifecycle?: () => RuntimeLifecycleObservation;
  /** Main-process only. Defaults to inspecting the macOS executable vnode. */
  verifyExclusiveUpdateExecutable?: (supervisorPid?: number) => Promise<void>;
  updateGate?: ReturnType<typeof getMacDesktopRuntimeUpdateGate>;
  verifyReplacementBundle?: (signingTeam: string) => Promise<boolean>;
  verifyNativeUpdateFinished?: (nativeStage: string) => Promise<boolean>;
  onPersonalMemoryStartupReady?: () => void;
}

export interface KoedServerManager {
  acceleration: DesktopAccelerationApi;
  performance: DesktopPerformanceApi;
  history: DesktopHistoryBridge;
  handlers: Record<DesktopCommandName, DesktopCommandHandler>;
  personalMemory: PersonalMemoryDesktopHandler;
  readLiveRecall: () => Promise<{
    scope: string;
    data: ReturnType<typeof liveRecallSchema.parse>;
  }>;
  localAiClients: LocalAiClientDesktopHandler;
  hardwareAcceleration: {
    get: () => Promise<HardwareAccelerationState>;
    set: (enabled: boolean) => Promise<HardwareAccelerationState>;
  };
  managedConversation: ManagedConversationDesktopHandler;
  v1StateIdentity: () => Promise<{ apiOrigin: string; ownerUserId: string }>;
  managedProject: ManagedProjectDesktopHandler;
  discoverProject: (cwd: string) => Promise<unknown>;
  subscribePersonalMemory: (
    listener: (change: PersonalDesktopChange) => void,
    signal: AbortSignal
  ) => Promise<void>;
  resume: () => Promise<unknown>;
  stop: () => Promise<unknown>;
  /** Desktop quit: stops only what this Desktop started; adopted instances keep running. */
  shutdown: () => Promise<unknown>;
  enableDaemon: () => Promise<{ ok: true; mode: "daemon"; pid: number }>;
  prepareForUpdate: (
    targetVersion: string,
    signingTeam: string
  ) => Promise<void>;
  verifyUpdatePreparation: () => Promise<void>;
  armUpdatePreparation: () => void;
  confirmUpdateHandoff: (nativeStage?: string) => void;
  releaseUpdatePreparation: () => Promise<void>;
  lifecycle: LifecycleObserver;
  privacyInstall: PrivacyInstallBridge;
}

export interface HardwareAccelerationState {
  enabled: boolean;
  managedByEnvironment: boolean;
}

type DiagnosticStatus = KoedServerStatus & {
  error: string;
  details: Record<string, unknown>;
};

type ServerPackageStatusPayload = {
  ok?: unknown;
  state?: unknown;
  message?: unknown;
  action?: unknown;
  currentVersion?: unknown;
  currentTarget?: unknown;
  errors?: unknown;
};

type ServerPackageInstallPlan =
  | {
      available: true;
      source: string;
      sourceKind: "configured" | "bundled";
      sha256?: string;
      sha256File?: string;
      provenanceFile?: string;
      signatureFile?: string;
      trustedPublicKeyFile?: string;
      trustPolicy?: string;
      requiresNetworkConsent: boolean;
    }
  | {
      available: false;
      sourceKind: "unavailable";
      useBundledFallback: boolean;
      message: string;
      action: string;
    };

const diagnosticComponent = (
  state: ComponentState,
  message: string,
  action?: string
): ComponentStatus => ({
  state,
  message,
  ...(action ? { action } : {})
});

const diagnosticStatus = ({
  state,
  message
}: {
  state: ComponentState;
  message: string;
}): DiagnosticStatus => {
  const component = (action?: string): ComponentStatus =>
    diagnosticComponent(state, message, action);
  return {
    ok: false,
    state,
    diagnostic: true,
    error: message,
    koedHome: "not available",
    generatedAt: new Date().toISOString(),
    runtimeMode: "developer",
    dependencyMode: "external",
    api: { ...component("Start Koed"), url: "" },
    database: component("Install runtime assets"),
    redis: component(),
    workerQueues: component("Start Koed"),
    embeddingService: component("Install runtime assets"),
    privacyService: component("Install runtime assets"),
    localAiRuntime: component("Start Koed"),
    apiToken: { ...component("Run setup"), configured: false },
    mcpServer: component("Run setup"),
    captureHook: component("Run setup"),
    codex: { ...component("Run setup"), configured: false },
    claudeCode: {
      ...component("Set up Claude Code integration"),
      configured: false
    },
    pi: { ...component("Set up Pi integration"), configured: false },
    aiClients: Object.fromEntries(
      (
        [
          ["codex", "Codex"],
          ["claude", "Claude Code"],
          ["pi", "Pi"]
        ] as const
      ).map(([driverId, displayName]) => [
        driverId,
        {
          driverId,
          instanceId: `${driverId}.default`,
          displayName,
          installed: component(`Install ${displayName}`),
          version: null,
          authentication: "unknown",
          profile: component(`Set up ${displayName} integration`),
          capabilities: [],
          observedAt: new Date().toISOString(),
          snapshotState: "unknown"
        }
      ])
    ),
    lcmSummaryService: component(),
    personalDeviceSync: personalDeviceSyncComponent(process.env),
    upstreamBackends: {
      ...component("Connect Team Backend"),
      registered: 0,
      validated: 0,
      stale: 0,
      failed: 0,
      notChecked: 0
    },
    lastVerification: { ...component("Run doctor"), checkedAt: null },
    details: {}
  } as DiagnosticStatus;
};

const missingCliPayload = () =>
  diagnosticStatus({
    state: "not_configured",
    message: "Koed's local service is unavailable."
  });

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const statusCommandTimeoutMs = 120_000;
const packageStatusMaxAgeMs = 60_000;

const waitForAbortOrDelay = (
  signal: AbortSignal,
  delayMs: number
): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, delayMs);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });

const resolveLocalAppCredentialPath = (
  environment: NodeJS.ProcessEnv
): string =>
  resolve(resolveKoedHome(environment), "config", "local-app-credential.json");

const writePersonalDevicePeerEndpoint = (
  environment: NodeJS.ProcessEnv,
  endpointUrl: string | null
): void => {
  const runDir = resolve(resolveKoedHome(environment), "run");
  const endpointPath = resolve(runDir, PDS_PEER_ENDPOINT_RUNTIME_FILE);
  if (!endpointUrl) {
    rmSync(endpointPath, { force: true });
    return;
  }
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const temporaryPath = `${endpointPath}.${process.pid}.${randomBytes(8).toString("hex")}`;
  try {
    writeFileSync(
      temporaryPath,
      `${JSON.stringify({ version: 1, endpointUrl })}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" }
    );
    renameSync(temporaryPath, endpointPath);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
};

const readLocalAppCredential = (
  environment: NodeJS.ProcessEnv
): { ok: true; apiToken: string } | { ok: false; error: string } => {
  const credentialPath = resolveLocalAppCredentialPath(environment);
  if (!nodeExistsSync(credentialPath)) {
    return { ok: false, error: "Local app credential is not provisioned." };
  }
  try {
    const parsed = JSON.parse(readFileSync(credentialPath, "utf8")) as {
      apiToken?: unknown;
    };
    return typeof parsed.apiToken === "string" && parsed.apiToken.trim()
      ? { ok: true, apiToken: parsed.apiToken.trim() }
      : { ok: false, error: "Local app credential is missing an API Token." };
  } catch {
    return { ok: false, error: "Local app credential could not be read." };
  }
};

const personalMemoryErrorMessage = (code: PersonalMemoryErrorCode): string => {
  if (code === "unsupported_operation")
    return "Project assignment is retired. Use Add to Project or the source-context correction controls.";
  if (code === "not_ready") return "Local Personal Memory is not ready.";
  if (code === "not_found") return "The Personal Memory item was not found.";
  if (code === "conflict") {
    return "Conversation navigation changed on another device. Try again.";
  }
  if (code === "invalid_response") {
    return "Local Personal Memory returned an invalid response.";
  }
  return "The Local Personal Memory request failed.";
};

const objectValue = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const componentStates = new Set<ComponentState>([
  "not_configured",
  "starting",
  "healthy",
  "needs_attention"
]);

const isComponentStatus = (value: unknown): boolean => {
  const component = objectValue(value);
  return componentStates.has(component?.state as ComponentState);
};

const isRenderableKoedServerStatus = (
  value: unknown
): value is KoedServerStatus => {
  const status = objectValue(value);
  if (
    !status ||
    typeof status.ok !== "boolean" ||
    !componentStates.has(status.state as ComponentState) ||
    typeof status.koedHome !== "string" ||
    typeof status.generatedAt !== "string" ||
    !["local-personal", "external", "developer"].includes(
      String(status.runtimeMode)
    ) ||
    !["bundled-local", "external"].includes(String(status.dependencyMode))
  ) {
    return false;
  }

  const requiredComponents = [
    status.api,
    status.database,
    status.redis,
    status.workerQueues,
    status.embeddingService,
    status.apiToken,
    status.mcpServer,
    status.captureHook,
    status.codex,
    status.lcmSummaryService,
    status.upstreamBackends,
    status.lastVerification
  ];
  if (!requiredComponents.every(isComponentStatus)) return false;

  const api = objectValue(status.api);
  const apiToken = objectValue(status.apiToken);
  const codex = objectValue(status.codex);
  const upstreamBackends = objectValue(status.upstreamBackends);
  const lastVerification = objectValue(status.lastVerification);
  return (
    typeof api?.url === "string" &&
    typeof apiToken?.configured === "boolean" &&
    typeof codex?.configured === "boolean" &&
    [
      upstreamBackends?.registered,
      upstreamBackends?.validated,
      upstreamBackends?.stale,
      upstreamBackends?.failed,
      upstreamBackends?.notChecked
    ].every((count) => typeof count === "number") &&
    (lastVerification?.checkedAt === null ||
      typeof lastVerification?.checkedAt === "string")
  );
};

const isRenderableKoedServerStartupStatus = (
  value: unknown
): value is KoedServerStartupStatus => {
  const status = objectValue(value);
  if (
    !status ||
    typeof status.ok !== "boolean" ||
    !componentStates.has(status.state as ComponentState) ||
    typeof status.koedHome !== "string" ||
    typeof status.generatedAt !== "string" ||
    !["local-personal", "external", "developer"].includes(
      String(status.runtimeMode)
    ) ||
    !["bundled-local", "external"].includes(String(status.dependencyMode))
  ) {
    return false;
  }
  if (
    ![
      status.api,
      status.database,
      status.redis,
      status.workerQueues,
      status.embeddingService,
      status.privacyService,
      status.localAiRuntime,
      status.apiToken
    ].every(isComponentStatus)
  ) {
    return false;
  }
  return (
    typeof objectValue(status.api)?.url === "string" &&
    typeof objectValue(status.apiToken)?.configured === "boolean"
  );
};

const diagnosticStartupStatus = (message: string): KoedServerStartupStatus => {
  const component = (action?: string): ComponentStatus =>
    diagnosticComponent("needs_attention", message, action);
  return {
    ok: false,
    state: "needs_attention",
    diagnostic: true,
    koedHome: "not available",
    generatedAt: new Date().toISOString(),
    runtimeMode: "developer",
    dependencyMode: "external",
    api: { ...component("Start Koed"), url: "" },
    database: component("Start Koed"),
    redis: component("Check queue dependencies"),
    workerQueues: component("Start Koed"),
    embeddingService: component("Install runtime assets"),
    privacyService: component("Install runtime assets"),
    localAiRuntime: component("Start Koed"),
    apiToken: { ...component("Run setup"), configured: false }
  };
};

const desktopAskErrorMessage = (question: Record<string, unknown>): unknown => {
  if (question.errorMessage !== "codex_failed") return question.errorMessage;
  const response = objectValue(question.response);
  return typeof response?.markdown === "string" && response.markdown.trim()
    ? response.markdown
    : "This Ask failed before the Codex worker recorded a detailed reason. Try again.";
};

const exactDesktopArgs = (
  value: Record<string, unknown> | undefined,
  allowedKeys: string[]
): Record<string, unknown> => {
  const args = value ?? {};
  const actual = Object.keys(args).sort();
  const expected = [...allowedKeys].sort();
  if (
    actual.length !== expected.length ||
    !actual.every((key, index) => key === expected[index])
  ) {
    throw new Error("Desktop command arguments are invalid.");
  }
  return args;
};

const optionalExactDesktopArgs = (
  value: Record<string, unknown> | undefined,
  allowedKey: string
): Record<string, unknown> => {
  const keys = Object.keys(value ?? {});
  if (keys.length > 1 || (keys.length === 1 && keys[0] !== allowedKey)) {
    throw new Error("Desktop command arguments are invalid.");
  }
  return value ?? {};
};

const MAX_PAIRING_RESPONSE_BYTES =
  PERSONAL_DEVICE_PAIRING_MAX_PLAINTEXT_BYTES * 2;

const readBoundedResponseText = async (
  response: Response,
  maximumBytes: number,
  errorMessage: string
): Promise<string> => {
  if (!response.body) {
    const declaredLength = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
      throw new Error(errorMessage);
    }
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maximumBytes) {
      throw new Error(errorMessage);
    }
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maximumBytes) {
        await reader.cancel();
        throw new Error(errorMessage);
      }
      chunks.push(decoder.decode(next.value, { stream: true }));
    }
    chunks.push(decoder.decode());
  } finally {
    reader.releaseLock();
  }
  return chunks.join("");
};

const readBoundedResponseJson = async (
  response: Response,
  maximumBytes: number
): Promise<unknown> =>
  JSON.parse(
    await readBoundedResponseText(
      response,
      maximumBytes,
      "Pairing response is too large."
    )
  );

const pairingIdArg = (args: Record<string, unknown> | undefined): string => {
  const value = exactDesktopArgs(args, ["id"]).id;
  if (typeof value !== "string" || !/^[0-9a-f-]{36}$/.test(value)) {
    throw new Error("Pairing invitation is unavailable.");
  }
  return value;
};

const localPersonalMemoryOrigin = (value: unknown): string | null => {
  const root = objectValue(value);
  const api = objectValue(root?.api);
  if (api?.state !== "healthy" || typeof api.url !== "string") return null;
  try {
    const parsed = new URL(api.url);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !isLoopbackHostname(parsed.hostname) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      (parsed.pathname !== "/" && parsed.pathname !== "")
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
};

const personalDesktopEventContentMaxLength = 1_048_576;

const localProjectMetadataData = (environment: NodeJS.ProcessEnv) => {
  const projects =
    listProjectMetadata(resolveKoedServerPaths(environment)).projects ?? [];
  return personalDesktopProjectMetadataDataSchema.parse({
    projects: projects.map((project) => ({
      schemaVersion: project.schemaVersion,
      discoveredAt: project.discoveredAt,
      lastSeenAt: project.lastSeenAt,
      localProjectId: project.localProjectId,
      displayName: project.displayName,
      ...(project.repository ? { repository: project.repository } : {}),
      contextKind:
        resolve(project.path.projectRoot ?? project.path.cwd) ===
        resolve(resolveKoedHome(environment), "projects", "Independent")
          ? "independent"
          : "project",
      path: {
        cwd: project.path.cwd,
        projectRoot: project.path.projectRoot
      },
      ...(project.git
        ? {
            git: {
              branch: project.git.branch,
              isWorktree: project.git.isWorktree,
              remotes: project.git.remotes.map(({ name, display }) => ({
                name,
                display
              }))
            }
          }
        : {})
    }))
  });
};

const personalEventsData = (payload: Record<string, unknown>) => {
  const events = Array.isArray(payload.events) ? payload.events : null;
  if (!events) {
    throw new PersonalMemoryBoundaryError("invalid_response", false);
  }
  return personalDesktopEventsDataSchema.parse({
    events: events.map((eventValue) => {
      const event = objectValue(eventValue) ?? {};
      const metadata = objectValue(event.metadata);
      const approvalActivity = approvalActivityClassificationSchema.safeParse(
        metadata?.approvalActivity
      ).data;
      const presentation = conversationPresentationDecisionSchema.safeParse(
        metadata?.presentation
      ).data;
      const toolDisplay = buildPersonalToolDisplay({
        actor: event.actor,
        content: event.content,
        contentPreview: event.contentPreview,
        metadata
      });
      const approvalDecisionDisplay =
        approvalActivity?.display?.kind === "approval_decision"
          ? approvalActivity.display.decision
          : buildPersonalApprovalDisplay({
              actor: event.actor,
              content: event.content,
              metadata
            });
      const transcriptDisplay =
        approvalActivity?.display?.kind === "approval_review"
          ? approvalActivity.display.transcript
          : (approvalReviewTranscriptDisplaySchema.safeParse(
              metadata?.approvalReviewTranscriptDisplay
            ).data ??
            (typeof event.content === "string"
              ? (approvalReviewTranscriptDisplayFromText(event.content) ??
                (isApprovalReviewTranscriptEnvelopeText(event.content)
                  ? {
                      kind: "approval_review" as const,
                      version: 1 as const,
                      truncated: true,
                      segments: [
                        {
                          kind: "message" as const,
                          sequence: 0,
                          actor: "agent" as const,
                          content:
                            "This approval-review history is incomplete and cannot be displayed safely."
                        }
                      ]
                    }
                  : undefined))
              : undefined));
      return {
        id: event.id,
        actor: event.actor,
        eventType: event.eventType,
        timestamp: event.timestamp,
        sourceEventTime: event.sourceEventTime,
        sourceSequence: event.sourceSequence,
        ...(typeof event.content === "string" &&
        event.content.length <= personalDesktopEventContentMaxLength
          ? { content: event.content }
          : {}),
        contentPreview: event.contentPreview,
        invalidatedAt: event.invalidatedAt,
        ...(presentation?.mode !== "hidden" ? { presentation } : {}),
        ...(approvalDecisionDisplay ? { approvalDecisionDisplay } : {}),
        ...(transcriptDisplay ? { transcriptDisplay } : {}),
        ...(toolDisplay ? { toolDisplay } : {}),
        ...(approvalActivity?.display
          ? { activityDisplay: approvalActivity.display }
          : {}),
        metadata: {
          ...(toolDisplay?.toolName ? { toolName: toolDisplay.toolName } : {}),
          ...(typeof metadata?.clientUserMessageId === "string"
            ? { clientUserMessageId: metadata.clientUserMessageId }
            : {}),
          ...(typeof metadata?.providerTurnId === "string"
            ? { providerTurnId: metadata.providerTurnId }
            : {}),
          ...(typeof metadata?.providerItemId === "string"
            ? { providerItemId: metadata.providerItemId }
            : {})
        }
      };
    })
  });
};

export const personalMemoryChangeFromSseFrame = (
  frame: string
): PersonalDesktopChange | null => {
  const lines = frame.split(/\r?\n/);
  const eventName =
    lines
      .find((line) => line.startsWith("event:"))
      ?.slice("event:".length)
      .trim() ?? "message";
  if (eventName !== "graph_update") return null;
  const data = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trimStart())
    .join("\n");
  if (!data || Buffer.byteLength(data, "utf8") > 256 * 1_024) return null;
  try {
    const payload = objectValue(JSON.parse(data));
    if (!payload) return null;
    const payloadEventRefs = Array.isArray(payload.eventRefs)
      ? payload.eventRefs
      : (payload.table === "memory_events" ||
            payload.table === "messages" ||
            payload.table === "tool_events") &&
          typeof payload.id === "string" &&
          typeof payload.projectId === "string" &&
          typeof payload.threadId === "string"
        ? [
            {
              id: payload.id,
              projectId: payload.projectId,
              sourceTable: payload.table,
              threadId: payload.threadId
            }
          ]
        : [];
    const questionIds = Array.isArray(payload.questionIds)
      ? payload.questionIds
      : payload.table === "memory_questions" && typeof payload.id === "string"
        ? [payload.id]
        : [];
    const noteIds = Array.isArray(payload.noteIds)
      ? payload.noteIds
      : payload.table === "personal_notes" && typeof payload.id === "string"
        ? [payload.id]
        : [];
    if (noteIds.length > 0) {
      const parsed = personalDesktopChangeSchema.safeParse({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        type: "notes_changed",
        noteIds: [...new Set(noteIds)]
      });
      return parsed.success ? parsed.data : null;
    }
    if (questionIds.length > 0) {
      const parsed = personalDesktopChangeSchema.safeParse({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        type: "ask_questions_changed",
        questionIds: [...new Set(questionIds)]
      });
      return parsed.success ? parsed.data : null;
    }
    const seen = new Set<string>();
    const eventRefs = payloadEventRefs.flatMap((value) => {
      const ref = objectValue(value);
      if (
        typeof ref?.id !== "string" ||
        typeof ref.projectId !== "string" ||
        (ref.sourceTable !== "messages" && ref.sourceTable !== "tool_events") ||
        typeof ref.threadId !== "string" ||
        seen.has(ref.id)
      ) {
        return [];
      }
      seen.add(ref.id);
      return [
        {
          id: ref.id,
          projectId: ref.projectId,
          sourceTable: ref.sourceTable,
          threadId: ref.threadId
        }
      ];
    });
    const parsed = personalDesktopChangeSchema.safeParse(
      payload.table === "conversation_presentation_states" &&
        typeof payload.id === "string"
        ? {
            contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
            type: "conversation_presentation_changed",
            sessionIds: [payload.id]
          }
        : {
            contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
            type: "conversation_events_changed",
            eventRefs
          }
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const packagedRuntimeManifestPath = (
  packagedResourcesPath: string | undefined
): string | null => {
  const resourcesPath = packagedResourcesPath?.trim();
  return resourcesPath
    ? resolve(resourcesPath, "koed-runtime", "runtime-asset-manifest.json")
    : null;
};

const firstFileWithSuffix = (root: string, suffix: string): string | null => {
  if (!nodeExistsSync(root)) {
    return null;
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = resolve(root, entry.name);
    if (entry.isFile() && entry.name.endsWith(suffix)) {
      return path;
    }
    if (entry.isDirectory()) {
      const nested = firstFileWithSuffix(path, suffix);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
};

const bundledProvenanceForArchive = (archive: string): string | null => {
  const archiveName = archive.split("/").at(-1) ?? "";
  const releaseName = archiveName
    .replace(/^koed-server-/, "koed-server-app-runtime-")
    .replace(/\.tar\.gz$/, ".provenance.json");
  for (const candidate of [
    `${archive}.provenance.json`,
    archive.replace(/\.tar\.gz$/, ".provenance.json"),
    resolve(archive, "..", releaseName)
  ]) {
    if (nodeExistsSync(candidate)) return candidate;
  }
  return null;
};

const bundledServerPackageRoot = (
  packagedResourcesPath: string | undefined
): string | null => {
  const resourcesPath = packagedResourcesPath?.trim();
  return resourcesPath ? resolve(resourcesPath, "koed-server-package") : null;
};

const resolveServerPackageInstallPlan = (
  environment: NodeJS.ProcessEnv,
  packagedResourcesPath: string | undefined
): ServerPackageInstallPlan => {
  const explicitSource = environment.KOED_SERVER_PACKAGE_SOURCE?.trim();
  const explicitSha256 = environment.KOED_SERVER_PACKAGE_SHA256?.trim();
  const explicitSha256File =
    environment.KOED_SERVER_PACKAGE_SHA256_FILE?.trim();
  const explicitProvenanceFile =
    environment.KOED_SERVER_PACKAGE_PROVENANCE_FILE?.trim();
  const explicitSignatureFile =
    environment.KOED_SERVER_PACKAGE_SIGNATURE_FILE?.trim();
  const explicitTrustedPublicKeyFile =
    environment.KOED_SERVER_PACKAGE_TRUSTED_PUBLIC_KEY_FILE?.trim();
  const explicitTrustPolicy =
    environment.KOED_SERVER_PACKAGE_TRUST_POLICY?.trim();
  if (explicitSource) {
    if (!explicitSha256 && !explicitSha256File) {
      return {
        available: false,
        sourceKind: "unavailable",
        useBundledFallback: false,
        message:
          "koed-server package source is configured, but SHA-256 metadata is missing.",
        action:
          "Set KOED_SERVER_PACKAGE_SHA256 or KOED_SERVER_PACKAGE_SHA256_FILE."
      };
    }
    return {
      available: true,
      source: explicitSource,
      sourceKind: "configured",
      ...(explicitSha256 ? { sha256: explicitSha256 } : {}),
      ...(explicitSha256File ? { sha256File: explicitSha256File } : {}),
      ...(explicitProvenanceFile
        ? { provenanceFile: explicitProvenanceFile }
        : {}),
      ...(explicitSignatureFile
        ? { signatureFile: explicitSignatureFile }
        : {}),
      ...(explicitTrustedPublicKeyFile
        ? { trustedPublicKeyFile: explicitTrustedPublicKeyFile }
        : {}),
      ...(explicitTrustPolicy ? { trustPolicy: explicitTrustPolicy } : {}),
      requiresNetworkConsent: /^https?:\/\//i.test(explicitSource)
    };
  }

  const bundledRoot = bundledServerPackageRoot(packagedResourcesPath);
  const bundledArchive = bundledRoot
    ? firstFileWithSuffix(bundledRoot, ".tar.gz")
    : null;
  if (bundledArchive) {
    const bundledSha256File = `${bundledArchive}.sha256`;
    const bundledProvenanceFile =
      bundledProvenanceForArchive(bundledArchive) ?? undefined;
    if (!nodeExistsSync(bundledSha256File)) {
      return {
        available: false,
        sourceKind: "unavailable",
        useBundledFallback: false,
        message:
          "Bundled koed-server package artifact is present, but its SHA-256 file is missing.",
        action:
          "Rebuild Koed Desktop packaging so the standalone package archive and .sha256 file are both included."
      };
    }
    return {
      available: true,
      source: bundledArchive,
      sourceKind: "bundled",
      sha256File: bundledSha256File,
      ...(bundledProvenanceFile
        ? { provenanceFile: bundledProvenanceFile }
        : {}),
      requiresNetworkConsent: false
    };
  }

  return {
    available: false,
    sourceKind: "unavailable",
    useBundledFallback: true,
    message:
      "No standalone koed-server package source is configured or bundled with this Desktop build.",
    action:
      "Continue with the bundled fallback runtime, or configure KOED_SERVER_PACKAGE_SOURCE with SHA-256 metadata."
  };
};

const packageComponent = (
  packageStatus: ServerPackageStatusPayload | null,
  installPlan: ServerPackageInstallPlan
): NonNullable<KoedServerStatus["serverPackage"]> => {
  const state = String(packageStatus?.state ?? "missing");
  const message =
    typeof packageStatus?.message === "string"
      ? packageStatus.message
      : installPlan.available
        ? "Standalone koed-server package can be installed."
        : installPlan.message;
  if (
    packageStatus?.ok === true &&
    (state === "installed" || state === "activated" || state === "cleaned")
  ) {
    const currentVersion =
      typeof packageStatus.currentVersion === "string"
        ? packageStatus.currentVersion
        : undefined;
    return {
      state: "healthy",
      message: "Standalone koed-server package is ready.",
      ...(currentVersion ? { currentVersion } : {}),
      source: "standalone",
      details: { sourceKind: installPlan.sourceKind }
    };
  }
  if (
    state === "missing" &&
    !installPlan.available &&
    installPlan.useBundledFallback
  ) {
    return {
      state: "healthy",
      message:
        "Using the bundled fallback koed runtime; a standalone package is optional for this Desktop build.",
      source: "bundled-fallback",
      details: { sourceKind: installPlan.sourceKind }
    };
  }
  if (state === "missing") {
    return {
      state: "not_configured",
      message: installPlan.available ? message : installPlan.message,
      action: installPlan.available
        ? "Install standalone koed-server package"
        : installPlan.action,
      source: "unavailable",
      details: { sourceKind: installPlan.sourceKind }
    };
  }
  return {
    state: "needs_attention",
    message: "Standalone koed-server package needs attention.",
    action: "Retry the local service check.",
    source: "unavailable",
    details: { sourceKind: installPlan.sourceKind }
  };
};

const backendIdFromResult = (value: unknown): string | null => {
  if (!value || typeof value !== "object") return null;
  const backend = (value as { backend?: unknown }).backend;
  if (!backend || typeof backend !== "object") return null;
  const id = (backend as { id?: unknown }).id;
  return typeof id === "string" && id.trim() ? id.trim() : null;
};

const activationUrlFromResult = (value: unknown): string | null => {
  if (!value || typeof value !== "object") return null;
  const enrollment = (value as { enrollment?: unknown }).enrollment;
  if (!enrollment || typeof enrollment !== "object") return null;
  const activationUrl = (enrollment as { activationUrl?: unknown })
    .activationUrl;
  return typeof activationUrl === "string" && activationUrl.trim()
    ? activationUrl.trim()
    : null;
};

const resultOk = (value: unknown): boolean =>
  Boolean(value && typeof value === "object" && (value as { ok?: unknown }).ok);

const resultState = (value: unknown): string | null =>
  value &&
  typeof value === "object" &&
  typeof (value as { state?: unknown }).state === "string"
    ? (value as { state: string }).state
    : null;

const resultMessage = (value: unknown, fallback: string): string => {
  const result = objectValue(value);
  return (
    [result?.error, result?.message, result?.action].find(
      (part): part is string =>
        typeof part === "string" && part.trim().length > 0
    ) ?? fallback
  );
};

const componentHealthy = (value: unknown): boolean =>
  objectValue(value)?.state === "healthy";

export const setupExternalModelServicesHealthy = (
  value: unknown,
  requirePrivacy: boolean
): boolean => {
  const status = objectValue(value);
  return (
    componentHealthy(status?.embeddingService) &&
    (!requirePrivacy || componentHealthy(status?.privacyService))
  );
};

const personalDeviceSyncComponent = (
  environment: NodeJS.ProcessEnv
): ComponentStatus => {
  if (
    environment.PDS_DESKTOP_SECRET_STORAGE === "application_managed" ||
    environment.PDS_DESKTOP_SECRET_STORAGE === "operator_managed"
  ) {
    return diagnosticComponent(
      "healthy",
      environment.PDS_DESKTOP_SECRET_STORAGE === "operator_managed"
        ? "Operator-managed local device storage is available."
        : "Application-managed local device storage is available."
    );
  }
  return diagnosticComponent(
    "needs_attention",
    "Personal Device Sync is unavailable because local device storage is not ready. Local Memory remains available."
  );
};

export const setupServicesHealthy = (value: unknown): boolean => {
  const status = objectValue(value);
  return [
    status?.api,
    status?.database,
    status?.redis,
    status?.workerQueues,
    status?.embeddingService,
    status?.privacyService,
    status?.localAiRuntime
  ].every(componentHealthy);
};

export const setupStartupReady = (value: unknown): boolean =>
  setupServicesHealthy(value) && hasHealthyDesktopCredential(value);

export const shouldRefreshLocalAiClientsAfterResume = (
  value: unknown
): boolean => setupStartupReady(value);

export const desktopCodexSetupCommand = (
  status: unknown
): ["repair", "codex"] | ["setup", "codex"] =>
  componentHealthy(objectValue(status)?.apiToken)
    ? ["repair", "codex"]
    : ["setup", "codex"];

type SetupAiClient = {
  component: "codex" | "claudeCode" | "pi";
  id: "codex" | "claude" | "pi";
  label: "Codex" | "Claude Code" | "Pi";
  setupArgs: ["setup", "codex" | "claude" | "pi"];
};

const formatAiClientList = (labels: readonly string[]): string =>
  labels.length < 2
    ? (labels[0] ?? "AI Clients")
    : labels.length === 2
      ? labels.join(" and ")
      : `${labels.slice(0, -1).join(", ")}, and ${labels.at(-1)}`;

export const detectedSetupAiClients = (
  statusValue: unknown
): SetupAiClient[] => {
  const status = objectValue(statusValue);
  const clients: SetupAiClient[] = [];
  if (objectValue(status?.codex)?.configured === true) {
    clients.push({
      component: "codex",
      id: "codex",
      label: "Codex",
      setupArgs: ["setup", "codex"]
    });
  }
  if (objectValue(status?.claudeCode)?.detected === true) {
    clients.push({
      component: "claudeCode",
      id: "claude",
      label: "Claude Code",
      setupArgs: ["setup", "claude"]
    });
  }
  if (objectValue(status?.pi)?.detected === true) {
    clients.push({
      component: "pi",
      id: "pi",
      label: "Pi",
      setupArgs: ["setup", "pi"]
    });
  }
  return clients;
};

export const setupIntegrationHealthy = (statusValue: unknown): boolean => {
  const status = objectValue(statusValue);
  return (
    [status?.apiToken, status?.mcpServer].every(componentHealthy) &&
    (status?.localAiRuntime === undefined ||
      componentHealthy(status.localAiRuntime))
  );
};

export const configureDetectedSetupAiClients = async (
  statusValue: unknown,
  run: (args: string[]) => Promise<unknown>,
  onProgress: (message: string) => void
): Promise<DesktopSetupActionResult> => {
  const status = objectValue(statusValue);
  const clients = detectedSetupAiClients(status);
  for (const client of clients) {
    if (componentHealthy(status?.[client.component])) continue;
    onProgress(`Configuring ${client.label} capture and recall…`);
    const args =
      client.id === "codex"
        ? desktopCodexSetupCommand(status)
        : client.setupArgs;
    const result = await run(args);
    if (!resultOk(result)) {
      return {
        ok: false,
        message: resultMessage(
          result,
          `${client.label} integration could not be configured.`
        )
      };
    }
  }
  return {
    ok: true,
    message: `${formatAiClientList(clients.map(({ label }) => label))} integration${clients.length === 1 ? " is" : "s are"} configured.`
  };
};

const browserActivationUrlFromResult = (value: unknown): string | null => {
  const activationUrl = activationUrlFromResult(value);
  if (!activationUrl) return null;
  try {
    const parsed = new URL(activationUrl);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname &&
      !parsed.username &&
      !parsed.password
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
};

const pendingEnrollmentBackendIds = (value: unknown): string[] => {
  if (!value || typeof value !== "object") return [];
  const upstreamBackends = (value as { upstreamBackends?: unknown })
    .upstreamBackends;
  if (!upstreamBackends || typeof upstreamBackends !== "object") return [];
  const details = (upstreamBackends as { details?: unknown }).details;
  if (!details || typeof details !== "object") return [];
  const backends = (details as { backends?: unknown }).backends;
  if (!Array.isArray(backends)) return [];
  return backends.flatMap((backend) => {
    if (!backend || typeof backend !== "object") return [];
    const id = (backend as { id?: unknown }).id;
    const credential = (backend as { credential?: unknown }).credential;
    const credentialStatus =
      credential && typeof credential === "object"
        ? (credential as { status?: unknown }).status
        : null;
    return typeof id === "string" && id.trim() && credentialStatus === "unknown"
      ? [id.trim()]
      : [];
  });
};

const validateTeamBackendUrl = (
  value: unknown
): { ok: true; url: string } | { ok: false; error: string } => {
  if (typeof value !== "string" || !value.trim()) {
    return { ok: false, error: "Team Backend URL is required." };
  }
  try {
    const url = new URL(value.trim());
    if (!/^https?:$/.test(url.protocol) || !url.hostname) {
      return {
        ok: false,
        error: "Team Backend URL must be an HTTP(S) origin."
      };
    }
    if (url.username || url.password || url.search || url.hash) {
      return {
        ok: false,
        error:
          "Team Backend URL cannot include credentials, a query string, or a fragment."
      };
    }
    return { ok: true, url: url.toString().replace(/\/$/, "") };
  } catch {
    return {
      ok: false,
      error: "Team Backend URL must be a valid HTTP(S) origin."
    };
  }
};

const hasHealthyApi = (value: unknown): boolean => {
  if (typeof value !== "object" || value === null || !("api" in value)) {
    return false;
  }
  const api = (value as { api?: unknown }).api;
  return (
    typeof api === "object" &&
    api !== null &&
    "state" in api &&
    (api as { state?: unknown }).state === "healthy"
  );
};

const hasHealthyDesktopCredential = (value: unknown): boolean => {
  if (typeof value !== "object" || value === null || !("apiToken" in value)) {
    return false;
  }
  const apiToken = (value as { apiToken?: unknown }).apiToken;
  return (
    typeof apiToken === "object" &&
    apiToken !== null &&
    "state" in apiToken &&
    (apiToken as { state?: unknown }).state === "healthy"
  );
};

export const createKoedEnvironment = (
  repoRoot: string,
  environment: NodeJS.ProcessEnv,
  options: {
    desktopManagedLocal?: boolean;
    packagedDesktop?: boolean;
  } = {}
): NodeJS.ProcessEnv => {
  const valueOr = (key: string, fallback: string): string =>
    environment[key]?.trim() || fallback;
  const dependencyMode = options.desktopManagedLocal
    ? valueOr("KOED_DEPENDENCY_MODE", "bundled-local")
    : environment.KOED_DEPENDENCY_MODE?.trim();
  const childEnvironment = { ...environment };
  if (options.packagedDesktop) {
    delete childEnvironment.KOED_PACKAGED_RESOURCES_PATH;
  }
  return {
    ...childEnvironment,
    ...(!options.packagedDesktop || environment.KOED_REPO_ROOT?.trim()
      ? { KOED_REPO_ROOT: valueOr("KOED_REPO_ROOT", repoRoot) }
      : {}),
    ...(dependencyMode === "bundled-local" &&
    !environment.KOED_AUTO_PORTS?.trim()
      ? { KOED_AUTO_PORTS: "1" }
      : {}),
    ...(options.desktopManagedLocal
      ? {
          KOED_RUNTIME_MODE: valueOr("KOED_RUNTIME_MODE", "local-personal"),
          KOED_DEPENDENCY_MODE: dependencyMode,
          KOED_TEAM_COLLABORATION_ENABLED:
            desktopTeamCollaborationValue(environment),
          WORK_QUEUE_BACKEND: valueOr("WORK_QUEUE_BACKEND", "local"),
          ...(options.packagedDesktop
            ? { KOED_PACKAGED_DESKTOP: valueOr("KOED_PACKAGED_DESKTOP", "1") }
            : {})
        }
      : {})
  };
};

export const createKoedServerManager = ({
  repoRoot,
  cliPath,
  environment,
  createCliInvocation,
  createSupervisorInvocation,
  packagedResourcesPath,
  productVersion,
  existsSync,
  platform = process.platform,
  execFile,
  spawn,
  openExternal,
  openPath,
  revealPath,
  personalMemoryFetch = globalThis.fetch,
  localAiRuntimeClient,
  startPairingServer = startPersonalDevicePairingServer,
  personalDevicePairingStore,
  managedConversationDraftStore,
  confirmSourceControlMutation,
  observeLifecycle,
  verifyExclusiveUpdateExecutable = (supervisorPid) =>
    requireExclusiveMacExecutable(
      undefined,
      undefined,
      undefined,
      supervisorPid
    ),
  updateGate,
  verifyReplacementBundle,
  verifyNativeUpdateFinished,
  onPersonalMemoryStartupReady
}: KoedServerManagerOptions): KoedServerManager => {
  const lifecyclePaths = resolveKoedServerPaths(environment);
  const daemonAvailable =
    platform === "darwin" &&
    !!createSupervisorInvocation &&
    !!packagedResourcesPath;
  const desktopInstallation = packagedResourcesPath
    ? resolve(packagedResourcesPath)
    : "";
  const runIntent = (): DesktopRunIntent =>
    daemonAvailable
      ? readDesktopRunIntent(lifecyclePaths, desktopInstallation)
      : { mode: "desktop", stopped: false };
  const saveRunIntent = (intent: DesktopRunIntent) => {
    if (daemonAvailable)
      saveDesktopRunIntent(lifecyclePaths, desktopInstallation, intent);
  };
  const updateInstallation =
    daemonAvailable && productVersion
      ? { resourcesPath: desktopInstallation, productVersion }
      : undefined;
  const persistentUpdateGate = updateInstallation
    ? (updateGate ?? getMacDesktopRuntimeUpdateGate())
    : undefined;
  const update = new UpdateLifecycle();
  const assertNotUpdating = () => {
    if (!update.open) throw new UpdatePreparationError("installing");
  };
  const cachedPid = cachedProcessIdentity({
    resolve: resolveProcessIdentity,
    isAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }
  });
  const lifecycle = createLifecycleObserver({
    observe:
      observeLifecycle ??
      (() =>
        observeRuntimeLifecycle(lifecyclePaths, {
          resolveProcessIdentity: cachedPid
        }))
  });
  // Bumped when this Desktop or an external CLI stops the instance, so an
  // older in-flight start or resume cannot revive it afterwards.
  let stopGeneration = 0;
  let explicitStopGeneration = 0;
  const startupFailureResults = new WeakSet<object>();
  const stoppedStartResult = () => ({
    ok: false as const,
    state: "stopped" as const,
    message: "Koed was stopped while this start was pending."
  });
  const supervisorStartupFailureResult = (error: string) => {
    const result = {
      ok: false as const,
      state: "needs_attention" as const,
      error
    };
    startupFailureResults.add(result);
    return result;
  };
  const isSupervisorStartupFailureResult = (
    result: unknown
  ): result is object =>
    typeof result === "object" &&
    result !== null &&
    startupFailureResults.has(result);
  lifecycle.subscribe((next) => {
    if (next.state === "stopped") stopGeneration += 1;
  });
  const captureStartGeneration = () => {
    lifecycle.refresh();
    return stopGeneration;
  };
  let serverProcess: ChildProcess | null = null;
  let desktopSupervisorProcess: ChildProcess | null = null;
  let desktopSupervisorNonce: string | null = null;
  let detachedSupervisor: ChildProcess | null = null;
  let enrollmentReconciliation: Promise<void> | null = null;
  let retainedPersonalApiOrigin: string | null = null;
  let personalMemoryStartup: { epoch: string; generation: number } | null =
    null;
  let personalMemoryOriginLookup: Promise<string> | null = null;
  let retainedPersonalApiToken: string | null = null;
  let personalApiTokenProvisioning: Promise<
    { ok: true; apiToken: string } | { ok: false; error: string }
  > | null = null;
  let personalDevicePairingServer: PersonalDevicePairingServer | null = null;
  let personalDevicePairingServerStart: Promise<PersonalDevicePairingServer> | null =
    null;
  const automaticPairingEnrollments = new Map<
    string,
    Promise<Record<string, unknown>>
  >();
  let personalDevicePairingServerError: string | null = null;
  if (environment.KOED_HOME?.trim()) {
    writePersonalDevicePeerEndpoint(environment, null);
  }
  cleanupLegacyProtectedFdFiles(resolve(resolveKoedHome(environment), "run"));
  const managedTerminalConnections = new Map<
    string,
    {
      executionId: string;
      terminalId: string;
      lifecycleGeneration: number;
      socket: WebSocket;
      intentionalClose: boolean;
    }
  >();
  void environment;

  const callLocalDesktopAsk = async (
    input: {
      namedProjectId?: string;
      folderSelection?: import("@koed-labs/shared").PersonalFolderReference;
      repositorySelection?: import("@koed-labs/shared").PersonalGitContext;
      askThreadId?: string;
      idempotencyKey: string;
      query: string;
    },
    caller: { cwd: string }
  ): Promise<Record<string, unknown>> => {
    return callLocalRuntime("/v1/desktop/ask", { input, caller });
  };

  const callLocalRuntime = async (
    path: "/v1/desktop/ask" | "/v1/desktop/recommendations",
    body: unknown
  ): Promise<Record<string, unknown>> => {
    const koedHome = resolveKoedHome(environment);
    const registrationPath = resolve(koedHome, "run", "local-ai-runtime.json");
    const stats = statSync(registrationPath);
    if (
      !stats.isFile() ||
      (process.platform !== "win32" && (stats.mode & 0o077) !== 0) ||
      (typeof process.getuid === "function" && stats.uid !== process.getuid())
    ) {
      throw new PersonalMemoryBoundaryError("not_ready", true);
    }
    const registration = JSON.parse(readFileSync(registrationPath, "utf8")) as {
      authorization?: unknown;
      protocolVersion?: unknown;
      url?: unknown;
    };
    if (
      registration.protocolVersion !== 1 ||
      typeof registration.authorization !== "string" ||
      !/^Bearer [A-Za-z0-9_-]{32,}$/u.test(registration.authorization) ||
      typeof registration.url !== "string"
    ) {
      throw new PersonalMemoryBoundaryError("not_ready", true);
    }
    const runtimeUrl = new URL(registration.url);
    if (
      runtimeUrl.protocol !== "http:" ||
      !isLoopbackHostname(runtimeUrl.hostname)
    ) {
      throw new PersonalMemoryBoundaryError("not_ready", true);
    }
    const remote = await fetchBoundedJsonObject(
      personalMemoryFetch,
      new URL(path, runtimeUrl),
      {
        method: "POST",
        redirect: "error",
        headers: {
          accept: "application/json",
          authorization: registration.authorization,
          "content-type": "application/json"
        },
        body: JSON.stringify(body)
      },
      {
        timeoutMs:
          MEMORY_ANSWER_HARD_TIMEOUT_MAX_MS +
          MEMORY_ANSWER_TRANSPORT_OVERHEAD_MS,
        maxBytes: 2 * 1_024 * 1_024
      }
    );
    if (!remote.response.ok) {
      throw new PersonalMemoryBoundaryError(
        remote.response.status === 404 ? "not_ready" : "request_failed",
        remote.response.status === 408 ||
          remote.response.status === 429 ||
          remote.response.status >= 500
      );
    }
    return remote.payload;
  };

  const desktopAskRuntime = localAiRuntimeClient ?? {
    askDesktop: callLocalDesktopAsk
  };

  const runJson = (
    args: string[],
    timeout = 30_000,
    onProgress?: (value: ModelProgress) => void,
    deferHistory = false,
    replaceMcpEntryNamed?: string
  ) =>
    new Promise<unknown>((resolvePromise) => {
      assertNotUpdating();
      if (!existsSync(cliPath)) {
        resolvePromise(missingCliPayload());
        return;
      }

      const invocation = createCliInvocation([...args, "--json"]);
      let settled = false;
      const child = execFile(
        invocation.command,
        invocation.args,
        {
          cwd: repoRoot,
          env: {
            ...invocation.env,
            ...(deferHistory ? { KOED_ONBOARDING_DEFER_HISTORY: "1" } : {}),
            ...(args[1] === "claude" &&
            (args[0] === "setup" || args[0] === "repair")
              ? { KOED_DESKTOP_CLAUDE_REPLACE_NAME: replaceMcpEntryNamed ?? "" }
              : {})
          },
          timeout
        },
        (error, stdout, stderr) => {
          settled = true;
          try {
            resolvePromise(JSON.parse(stdout));
          } catch {
            const detail =
              stderr
                ?.split("\n")
                .filter((line) => !line.startsWith("KOED_MODEL_PROGRESS "))
                .join("\n")
                .trim() ||
              error?.message ||
              "Koed operation returned invalid JSON.";
            resolvePromise(
              args[0] === "status"
                ? diagnosticStatus({
                    state: "needs_attention",
                    message: "Koed status could not be read."
                  })
                : {
                    ok: false,
                    state: "needs_attention",
                    error: detail,
                    action: `Retry ${args.join(" ")} after checking Koed logs.`
                  }
            );
          }
        }
      );
      if (onProgress && !settled) {
        const read = modelProgressReader((value) => {
          if (!settled) onProgress(value);
        });
        (child as { stderr?: NodeJS.ReadableStream } | undefined)?.stderr?.on(
          "data",
          read
        );
      }
    });

  const createCollaborationTransport = () =>
    createCollaborationLocalTransport({
      openExternal,
      spawnBroker: (sessionToken) => {
        assertNotUpdating();
        const invocation = createCliInvocation([
          "desktop",
          "collaboration-broker"
        ]);
        return spawn(invocation.command, invocation.args, {
          cwd: repoRoot,
          env: {
            ...invocation.env,
            KOED_DESKTOP_COLLABORATION_BROKER_SESSION_TOKEN: sessionToken
          },
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          detached: false
        }) as never;
      }
    });
  const collaborationTransport = createCollaborationTransport();
  const onboardingStatePath = desktopOnboardingStatePath(
    resolveKoedHome(environment)
  );

  const releaseRuntimeStatus = () =>
    withLifecycleOperation(async () =>
      sourceAcceleration
        ? sourceAcceleration.runtimeStatus()
        : requestSupervisor(
            await accelerationRpcSession(),
            "acceleration",
            "runtime-status"
          )
    );

  const selectedRuntimeInstallProvider = async () => {
    const options = {
      platform,
      koedHome: resolveKoedHome(environment),
      packagedManifest: packagedRuntimeManifestPath(packagedResourcesPath),
      exists: existsSync
    };
    const established = selectDesktopRuntimeProvider(options);
    if (
      platform !== "darwin" ||
      established === "release" ||
      existsSync(resolve(options.koedHome, "cache/runtime-homebrew.json")) ||
      existsSync(resolve(options.koedHome, "cache/runtime-packaged.json")) ||
      usesExternalModels()
    )
      return established;
    // The supervisor checks the release policy and local Metal capability.
    // Both choices on an eligible Mac use the same provider.
    const plan = objectValue(await releaseRuntimeStatus());
    return selectDesktopRuntimeProvider({
      ...options,
      plannedEmbeddingRuntime:
        plan?.state === "missing" && typeof plan.embeddingRuntime === "string"
          ? plan.embeddingRuntime
          : undefined,
      pairedMac: plan?.state === "missing" && plan.pairedMac === true
    });
  };

  const runRuntimeStatusJson = async () => {
    const provider = await selectedRuntimeInstallProvider();
    return provider === "release"
      ? releaseRuntimeStatus()
      : runJson(["runtime", "status", "--provider", provider], 60_000);
  };

  const runRuntimeInstallJson = async (
    args?: Record<string, unknown>,
    onProgress?: (progress: AccelerationInstallProgress) => void,
    signal = new AbortController().signal
  ) => {
    const provider = await selectedRuntimeInstallProvider();
    if (provider === "release")
      return withLifecycleOperation(async () => {
        try {
          const state = await accelerationRpc("inspect", { refresh: true });
          // Operator-managed acceleration still needs the core runtime.
          if (state.runtimeReadOnlyReason)
            return {
              ok: false,
              state: "unavailable",
              provider,
              message: state.runtimeReadOnlyReason
            };
          await installAccelerationRuntime(
            "core",
            state.revision,
            signal,
            onProgress ?? (() => {})
          );
        } catch (error) {
          // Match the Homebrew and packaged providers: report a result rather
          // than rejecting, so callers can show the recovery action.
          return {
            ok: false,
            state: "needs_attention",
            provider,
            error:
              error instanceof Error
                ? error.message
                : "Local runtime installation failed.",
            action: "Check service status, then retry runtime install."
          };
        }
        return {
          ok: true,
          state: "installed",
          provider,
          message: "The admitted native runtime is ready."
        };
      });
    if (provider === "homebrew" && args?.operatorConsented !== true) {
      return {
        ok: false,
        state: "needs_attention",
        provider,
        error:
          "Operator consent is required before Koed Desktop may mutate Homebrew package-manager state.",
        action:
          "Confirm the Homebrew runtime install prompt, then retry runtime install."
      };
    }
    return runJson(
      [
        "runtime",
        "install",
        "--provider",
        provider,
        "--dependency-mode",
        "bundled-local"
      ],
      600_000
    );
  };

  const requiredModelKinds = resolveTeamCollaborationEnabled(environment)
    ? (["embedding", "privacy"] as const)
    : (["embedding"] as const);

  const usesExternalModels = () =>
    resolveKoedServerConfig(resolveKoedServerPaths(environment), {
      ...loadRepoEnv(repoRoot, environment),
      ...environment
    }).dependencyMode === "external";

  const aggregateRequiredModels = (
    results: Array<{
      kind: (typeof requiredModelKinds)[number];
      value: unknown;
    }>
  ) => {
    const models = Object.fromEntries(
      results.map(({ kind, value }) => [kind, value])
    );
    const installed = results.every(({ value }) => {
      const result = objectValue(value);
      return (
        resultState(value) === "installed" &&
        (result?.ok === undefined || result.ok === true)
      );
    });
    return {
      ok: installed,
      state: installed ? "installed" : "missing",
      message: installed
        ? "Required local models are installed and verified."
        : "One or more required local models need to be installed.",
      models
    };
  };

  const runModelJson = async () =>
    aggregateRequiredModels(
      await Promise.all(
        requiredModelKinds.map(async (kind) => ({
          kind,
          value: await runJson(["models", "status", "--kind", kind], 60_000)
        }))
      )
    );

  const runModelInstallJson = async (
    onProgress?: (value: ModelProgress) => void
  ) => {
    const progress = new Map<string, ModelProgress>();
    return aggregateRequiredModels(
      await Promise.all(
        requiredModelKinds.map(async (kind) => ({
          kind,
          value: await runJson(
            [
              "models",
              "install",
              "--kind",
              kind,
              ...(onProgress ? ["--progress-json"] : [])
            ],
            600_000,
            onProgress
              ? (value) => {
                  progress.set(kind, value);
                  const rows = [...progress.values()];
                  const allKnown =
                    rows.length === requiredModelKinds.length &&
                    rows.every((row) => row.totalBytes !== null);
                  onProgress({
                    completedBytes: rows.reduce(
                      (sum, row) => sum + (row.completedBytes ?? 0),
                      0
                    ),
                    totalBytes: allKnown
                      ? rows.reduce(
                          (sum, row) => sum + (row.totalBytes ?? 0),
                          0
                        )
                      : null,
                    phase:
                      rows.length === requiredModelKinds.length &&
                      rows.every((row) => row.phase !== "downloading")
                        ? "verifying"
                        : "downloading"
                  });
                }
              : undefined
          )
        }))
      )
    );
  };

  // Every explicit read refreshes the cached result used by routine status.
  let packageStatusCache: {
    value: Promise<unknown>;
    at: number;
    epoch: unknown;
  } | null = null;
  const runPackageStatusJson = () => {
    const value = runJson(["package", "status"], 60_000);
    const entry = {
      value,
      at: Date.now(),
      epoch: lifecycle.current()?.epoch
    };
    packageStatusCache = entry;
    // Never reuse a failed read: the next status refresh retries it.
    void value.then((result) => {
      if (
        packageStatusCache === entry &&
        (result as { ok?: unknown } | null)?.ok === false
      )
        packageStatusCache = null;
    });
    return value;
  };
  // Routine status refreshes reuse a recent package status instead of starting
  // a CLI process each time. The package changes only on install or upgrade,
  // so a new supervisor epoch or the age limit starts a fresh read.
  const routinePackageStatusJson = () =>
    packageStatusCache &&
    Date.now() - packageStatusCache.at < packageStatusMaxAgeMs &&
    packageStatusCache.epoch === lifecycle.current()?.epoch
      ? packageStatusCache.value
      : runPackageStatusJson();

  const runPackageInstallJson = async (args?: Record<string, unknown>) => {
    const plan = resolveServerPackageInstallPlan(
      environment,
      packagedResourcesPath
    );
    if (!plan.available) {
      return {
        ok: false,
        state: "needs_attention",
        error: plan.message,
        action: plan.action,
        sourceKind: plan.sourceKind
      };
    }
    if (plan.requiresNetworkConsent && args?.operatorConsented !== true) {
      return {
        ok: false,
        state: "needs_attention",
        sourceKind: plan.sourceKind,
        error:
          "Operator consent is required before Koed Desktop may download a standalone koed-server package.",
        action:
          "Confirm the package download prompt, then retry package install."
      };
    }
    // Every install path, including setup, must drop the cached status: the
    // routine read would otherwise report the pre-install package.
    return runJson(
      [
        "package",
        "install",
        "--source",
        plan.source,
        ...(plan.sha256 ? ["--sha256", plan.sha256] : []),
        ...(plan.sha256File ? ["--sha256-file", plan.sha256File] : []),
        ...(plan.provenanceFile
          ? ["--provenance-file", plan.provenanceFile]
          : []),
        ...(plan.signatureFile ? ["--signature-file", plan.signatureFile] : []),
        ...(plan.trustedPublicKeyFile
          ? ["--trusted-public-key-file", plan.trustedPublicKeyFile]
          : []),
        ...(plan.trustPolicy ? ["--trust-policy", plan.trustPolicy] : []),
        "--activate"
      ],
      600_000
    ).finally(() => {
      packageStatusCache = null;
    });
  };

  const withPackageComponent = (
    value: unknown,
    packageStatus: ServerPackageStatusPayload | null
  ): unknown => {
    if (typeof value !== "object" || value === null) {
      return value;
    }
    const withPersonalDeviceSync = {
      ...value,
      personalDeviceSync: personalDeviceSyncComponent(environment)
    };
    if (!("api" in value)) return withPersonalDeviceSync;
    return {
      ...withPersonalDeviceSync,
      serverPackage: packageComponent(
        packageStatus,
        resolveServerPackageInstallPlan(environment, packagedResourcesPath)
      )
    };
  };

  const scheduleEnrollmentReconciliation = (current: unknown): void => {
    const backendIds = pendingEnrollmentBackendIds(current);
    if (backendIds.length === 0 || enrollmentReconciliation) {
      return;
    }
    const reconciliation = (async () => {
      for (const backendId of backendIds) {
        await runJson(
          ["upstream", "enroll", "status", "--id", backendId],
          15_000
        );
      }
    })();
    enrollmentReconciliation = reconciliation;
    void reconciliation
      .catch(() => undefined)
      .finally(() => {
        if (enrollmentReconciliation === reconciliation) {
          enrollmentReconciliation = null;
        }
      });
  };

  const runDesktopStatus = (startup = false): Promise<unknown> =>
    desktopSupervisorProcess && desktopSupervisorNonce
      ? requestDesktopStatusRpc("status", startup)
      : runJson(
          startup ? ["status", "--startup"] : ["status"],
          statusCommandTimeoutMs
        );

  const statusLifecycle = (observation: RuntimeLifecycleObservation) => ({
    ...(daemonAvailable
      ? { desktopDaemon: observation.desktopDaemon === true }
      : {}),
    state: observation.state,
    message: observation.message,
    epoch: observation.epoch,
    ...(observation.pid ? { pid: observation.pid } : {})
  });
  // A verified installation that is not running is explicitly Stopped. Fresh
  // installs keep the normal setup flow instead.
  const stoppedStatusIfVerified = (
    observation: RuntimeLifecycleObservation
  ): unknown | null =>
    observation.state === "stopped" &&
    existsSync(
      resolve(resolveKoedHome(environment), "run", "last-verification.json")
    )
      ? {
          ...diagnosticStatus({
            state: "needs_attention",
            message: observation.message
          }),
          lifecycle: statusLifecycle(observation)
        }
      : null;

  const collectStatusWithEnrollmentReconciliation =
    async (): Promise<unknown> => {
      for (let attempt = 0; ; attempt += 1) {
        // The replacement may still be verifying ownership or starting its
        // supervisor. Don't report Stop or run a diagnostic CLI under the fence.
        if (update.recoveringRuntime) {
          const message = "Koed is restoring local services after the update.";
          return {
            ...diagnosticStatus({ state: "starting", message }),
            updateRecoveryPending: true,
            lifecycle: { state: "starting", message }
          };
        }
        const before = lifecycle.refresh();
        const stoppedBefore = stoppedStatusIfVerified(before);
        if (stoppedBefore) return stoppedBefore;
        const [statusResult, packageStatus] = await Promise.all([
          runDesktopStatus(),
          routinePackageStatusJson() as Promise<ServerPackageStatusPayload | null>
        ]);
        const after = lifecycle.refresh();
        // A different supervisor epoch invalidates a response collected earlier.
        if (after.epoch !== before.epoch && attempt === 0) continue;
        const stoppedAfter = stoppedStatusIfVerified(after);
        if (stoppedAfter) return stoppedAfter;
        const current = isRenderableKoedServerStatus(statusResult)
          ? statusResult
          : diagnosticStatus({
              state: "needs_attention",
              message: "Koed status could not be read."
            });
        scheduleEnrollmentReconciliation(current);
        return {
          ...(withPackageComponent(current, packageStatus) as object),
          lifecycle: statusLifecycle(after)
        };
      }
    };

  // Share only concurrent reads; the next request always starts a fresh probe.
  // Setup inspection and the completion check ask for the same status together.
  let pendingStatus: Promise<unknown> | null = null;
  const statusWithEnrollmentReconciliation = (): Promise<unknown> => {
    if (pendingStatus) return pendingStatus;
    const request = collectStatusWithEnrollmentReconciliation().finally(() => {
      if (pendingStatus === request) pendingStatus = null;
    });
    pendingStatus = request;
    return request;
  };

  const pollUntilReady = async (
    attemptLimit = 90,
    expectedGeneration?: number
  ) => {
    const cancelled = () =>
      expectedGeneration !== undefined && expectedGeneration !== stopGeneration;
    let latest: unknown = null;
    for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
      if (cancelled()) return stoppedStartResult();
      const before = lifecycle.refresh();
      const result = await runDesktopStatus(true);
      if (cancelled()) return stoppedStartResult();
      latest = isRenderableKoedServerStartupStatus(result)
        ? result
        : diagnosticStartupStatus("Koed startup status could not be read.");
      if (setupStartupReady(latest)) {
        retainedPersonalApiOrigin = localPersonalMemoryOrigin(latest);
        const credential = await provisionLocalAppCredential();
        if (cancelled()) return stoppedStartResult();
        const current = lifecycle.refresh();
        if (
          credential.ok &&
          retainedPersonalApiOrigin &&
          current.state === "running" &&
          current.epoch === before.epoch
        ) {
          const previous = personalMemoryStartup;
          personalMemoryStartup = {
            epoch: current.epoch,
            generation: stopGeneration
          };
          if (
            previous?.epoch !== current.epoch ||
            previous.generation !== stopGeneration
          )
            onPersonalMemoryStartupReady?.();
        }
        return latest;
      }
      await sleep(1_000);
    }
    if (cancelled()) return stoppedStartResult();
    return (
      latest ?? {
        ok: false,
        state: "needs_attention",
        error: "Timed out waiting for koed status."
      }
    );
  };

  const provisionLocalAppCredentialOnce = async () =>
    readLocalAppCredential(environment);

  const provisionLocalAppCredential = async (force = false) => {
    if (force) retainedPersonalApiToken = null;
    if (retainedPersonalApiToken && !force) {
      return { ok: true as const, apiToken: retainedPersonalApiToken };
    }
    if (personalApiTokenProvisioning) {
      return personalApiTokenProvisioning;
    }
    const provisioning = provisionLocalAppCredentialOnce().then((result) => {
      if (result.ok) retainedPersonalApiToken = result.apiToken;
      return result;
    });
    personalApiTokenProvisioning = provisioning;
    try {
      return await provisioning;
    } finally {
      if (personalApiTokenProvisioning === provisioning) {
        personalApiTokenProvisioning = null;
      }
    }
  };

  const resolvePersonalMemoryOrigin = async () => {
    if (retainedPersonalApiOrigin) return retainedPersonalApiOrigin;
    if (!personalMemoryOriginLookup) {
      personalMemoryOriginLookup = runJson(
        ["status"],
        statusCommandTimeoutMs
      ).then((current) => {
        const origin =
          retainedPersonalApiOrigin ?? localPersonalMemoryOrigin(current);
        if (!origin) throw new PersonalMemoryBoundaryError("not_ready", true);
        retainedPersonalApiOrigin = origin;
        return origin;
      });
    }
    const lookup = personalMemoryOriginLookup;
    try {
      return await lookup;
    } finally {
      if (personalMemoryOriginLookup === lookup)
        personalMemoryOriginLookup = null;
    }
  };

  const personalMemoryAccess = async ({
    refreshOrigin = false,
    refreshToken = false
  }: {
    refreshOrigin?: boolean;
    refreshToken?: boolean;
  } = {}) => {
    if (refreshOrigin) retainedPersonalApiOrigin = null;
    const apiOrigin = await resolvePersonalMemoryOrigin();
    const credential = await provisionLocalAppCredential(refreshToken);
    if (!credential.ok) {
      throw new PersonalMemoryBoundaryError("not_ready", true);
    }
    return { apiOrigin, apiToken: credential.apiToken };
  };

  const personalSyncEnvironment = async (
    overrides: NodeJS.ProcessEnv = {}
  ): Promise<{
    environment: NodeJS.ProcessEnv;
    desktopAuthorization: string;
  }> => {
    const current = retainedPersonalApiOrigin
      ? null
      : await runJson(["status"], statusCommandTimeoutMs);
    const apiOrigin =
      retainedPersonalApiOrigin ??
      (current ? localPersonalMemoryOrigin(current) : null);
    if (!apiOrigin) {
      throw new PersonalMemoryBoundaryError("not_ready", true);
    }
    retainedPersonalApiOrigin = apiOrigin;
    const desktop = readDesktopLocalCredentialAuthorization(
      resolveKoedHome(environment)
    );
    if (!desktop) {
      throw new Error("Koed Desktop local credential is unavailable.");
    }
    return {
      environment: {
        ...environment,
        PDS_CONTROL_URL: apiOrigin,
        ...(environment.PDS_RUNTIME_SECRET_REF?.trim()
          ? { PDS_RUNTIME_SECRET_REF: environment.PDS_RUNTIME_SECRET_REF }
          : {}),
        ...overrides
      },
      desktopAuthorization: desktop.authorization
    };
  };

  const runPersonalSync = async (
    args: string[],
    options: {
      environment?: NodeJS.ProcessEnv;
      desktopAuthorization?: string;
      pairingToken?: string;
      fetch?: typeof globalThis.fetch;
    } = {}
  ) => {
    assertNotUpdating();
    const defaults =
      options.environment && options.desktopAuthorization === undefined
        ? null
        : await personalSyncEnvironment(options.environment);
    const commandEnvironment =
      options.environment ?? defaults?.environment ?? environment;
    assertNotUpdating();
    return await runPersonalSyncCommand(
      args,
      resolveKoedServerPaths(commandEnvironment),
      commandEnvironment,
      {
        fetch: options.fetch ?? personalMemoryFetch,
        ...((options.desktopAuthorization ?? defaults?.desktopAuthorization)
          ? {
              desktopAuthorization:
                options.desktopAuthorization ??
                defaults?.desktopAuthorization ??
                undefined
            }
          : {}),
        ...(options.pairingToken ? { pairingToken: options.pairingToken } : {})
      }
    );
  };

  const reconcilePersonalDeviceLocalGroup = async (
    payload: Record<string, unknown>
  ): Promise<string> => {
    const { apiOrigin } = await personalMemoryAccess();
    const desktop = readDesktopLocalCredentialAuthorization(
      resolveKoedHome(environment)
    );
    if (!desktop) {
      throw new Error("Koed Desktop local credential is unavailable.");
    }
    const { response, payload: result } = await fetchBoundedJsonObject(
      personalMemoryFetch,
      new URL("/v1/personal-device-sync/local-group-reconciliation", apiOrigin),
      {
        method: "POST",
        redirect: "error",
        headers: {
          accept: "application/json",
          authorization: desktop.authorization,
          "content-type": "application/json"
        },
        body: JSON.stringify(payload)
      },
      { timeoutMs: 30_000, maxBytes: 1_048_576, readErrorBody: true }
    );
    if (
      !response.ok ||
      !result.group ||
      typeof result.local_user_id !== "string"
    ) {
      const message =
        typeof result.error === "string"
          ? result.error
          : "Koed could not persist the local Personal Device Group.";
      throw new Error(message);
    }
    return result.local_user_id;
  };

  const wakePersonalDeviceSyncRuntime = async (): Promise<void> => {
    const { apiOrigin } = await personalMemoryAccess();
    const desktop = readDesktopLocalCredentialAuthorization(
      resolveKoedHome(environment)
    );
    if (!desktop) {
      throw new Error("Koed Desktop local credential is unavailable.");
    }
    const response = await personalMemoryFetch(
      new URL("/v1/personal-device-sync/local-runtime-wake", apiOrigin),
      {
        method: "POST",
        redirect: "error",
        headers: {
          accept: "application/json",
          authorization: desktop.authorization
        },
        signal: AbortSignal.timeout(10_000)
      }
    );
    if (!response.ok) {
      throw new Error(
        "Koed could not activate the encrypted Personal Device Sync runtime."
      );
    }
  };

  const withPersonalSyncJsonFd = async <T>(
    payload: Record<string, unknown>,
    operation: (fd: number) => Promise<T>
  ): Promise<T> =>
    await withProtectedJsonFd(
      resolveKoedServerPaths(environment).runDir,
      "pds-ipc",
      payload,
      operation
    );

  const ensurePersonalDevicePairingServer =
    async (): Promise<PersonalDevicePairingServer> => {
      assertNotUpdating();
      if (personalDevicePairingServer) {
        return personalDevicePairingServer;
      }
      if (personalDevicePairingServerStart)
        return await personalDevicePairingServerStart;
      personalDevicePairingServerStart = startPairingServer({
        port: resolvePersonalDevicePairingPort(environment.KOED_PDS_LAN_PORT),
        ...(environment.KOED_PDS_LAN_HOST?.trim()
          ? { host: environment.KOED_PDS_LAN_HOST.trim() }
          : {}),
        ...(personalDevicePairingStore
          ? { persistence: personalDevicePairingStore }
          : {}),
        forwardControl: async (input) => {
          const { apiOrigin } = await personalMemoryAccess();
          const desktop = readDesktopLocalCredentialAuthorization(
            resolveKoedHome(environment)
          );
          if (!desktop && input.mode === "pairing") {
            throw new Error("Koed Desktop local credential is unavailable.");
          }
          const response = await personalMemoryFetch(
            new URL(input.path, apiOrigin),
            {
              method: input.method,
              redirect: "error",
              headers: {
                accept: "application/json",
                ...input.headers,
                ...(input.mode === "pairing"
                  ? { authorization: desktop!.authorization }
                  : {})
              },
              ...(input.body === undefined ? {} : { body: input.body }),
              signal: AbortSignal.any([
                input.signal,
                AbortSignal.timeout(
                  input.mode === "relay" &&
                    input.path === "/v1/personal-device-sync/relay/wake"
                    ? 31 * 60_000
                    : 10_000
                )
              ])
            }
          );
          const body = await readBoundedResponseText(
            response,
            1_048_576,
            "PDS control response exceeds maximum size."
          );
          return {
            status: response.status,
            headers: {
              "content-type":
                response.headers.get("content-type") ??
                "application/json; charset=utf-8"
            },
            body
          };
        },
        validateCompletion: async ({ groupId, deviceId }) => {
          const status = await runPersonalSync(["status"]);
          const groups = Array.isArray(status.groups) ? status.groups : [];
          const group = groups.find(
            (candidate) => objectValue(candidate)?.group_id === groupId
          );
          const members = objectValue(group)?.members;
          return (
            objectValue(group)?.state === "active" &&
            objectValue(group)?.pending_epoch === null &&
            Array.isArray(members) &&
            members.some(
              (member) =>
                objectValue(member)?.device_id === deviceId &&
                objectValue(member)?.status === "active"
            )
          );
        }
      });
      try {
        const startedServer = await personalDevicePairingServerStart;
        personalDevicePairingServer = startedServer;
        writePersonalDevicePeerEndpoint(environment, startedServer.relayUrl);
        personalDevicePairingServerError = null;
        for (const id of startedServer.claimedInvitationIds?.() ?? []) {
          void automaticPairingEnrollment(id).catch((error: unknown) => {
            if (personalDevicePairingServer !== startedServer) return;
            personalDevicePairingServerError =
              error instanceof Error
                ? error.message
                : "Automatic Personal Device enrollment failed.";
          });
        }
        return startedServer;
      } finally {
        personalDevicePairingServerStart = null;
      }
    };

  const personalSyncStatusWithLanRelay = async () => {
    const status = await runPersonalSync(["status"]);
    const names = readPersonalDeviceNames(resolveKoedHome(environment));
    const localDeviceId = status.local_device_id;
    const groups = Array.isArray(status.groups)
      ? status.groups.map((entry) => {
          const group = objectValue(entry);
          if (!group || !Array.isArray(group.members)) return entry;
          return {
            ...group,
            members: group.members.map((entry) => {
              const member = objectValue(entry);
              if (!member || typeof member.device_id !== "string") return entry;
              return {
                ...member,
                label:
                  names[member.device_id] ??
                  (member.device_id === localDeviceId
                    ? hostname().slice(0, 80)
                    : null)
              };
            })
          };
        })
      : [];
    status.groups = groups;
    if (groups.length === 0) {
      personalDevicePairingServerError = null;
      return status;
    }
    try {
      await ensurePersonalDevicePairingServer();
      return status;
    } catch {
      personalDevicePairingServerError =
        "Same-network Personal Device transport could not be started.";
      return {
        ...status,
        ok: false,
        state: "needs_attention",
        error: personalDevicePairingServerError
      };
    }
  };

  const pairingExchange = async (
    invitationUrl: URL,
    invitationId: string,
    token: string,
    payload: Record<string, unknown>,
    timeoutMs = 10_000
  ): Promise<Record<string, unknown>> => {
    const encrypted = encryptPersonalDevicePairingMessage(payload, {
      invitationId,
      token,
      direction: "request"
    });
    const response = await personalMemoryFetch(
      new URL(`/v1/pair/${invitationId}/exchange`, invitationUrl.origin),
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json"
        },
        body: JSON.stringify(encrypted),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs)
      }
    );
    const responseBody = await readBoundedResponseJson(
      response,
      MAX_PAIRING_RESPONSE_BYTES
    );
    if (!response.ok) {
      throw new Error(
        responseBody &&
          typeof responseBody === "object" &&
          !Array.isArray(responseBody) &&
          typeof (responseBody as { error?: unknown }).error === "string"
          ? (responseBody as { error: string }).error
          : "Pairing exchange failed."
      );
    }
    const decrypted = decryptPersonalDevicePairingMessage(responseBody, {
      invitationId,
      token,
      direction: "response"
    });
    if (decrypted.messageId !== encrypted.message_id) {
      throw new Error("Pairing response binding is invalid.");
    }
    return decrypted.value;
  };

  const pairingControlFetch = (
    invitationUrl: URL,
    invitationId: string,
    token: string,
    controlUrl: URL
  ): typeof globalThis.fetch =>
    (async (input: URL | RequestInfo, init?: RequestInit) => {
      const requestedUrl = new URL(
        input instanceof URL
          ? input.toString()
          : typeof input === "string"
            ? input
            : input.url
      );
      const controlPrefix = controlUrl.toString().replace(/\/$/, "");
      if (
        requestedUrl.origin !== controlUrl.origin ||
        !requestedUrl.toString().startsWith(`${controlPrefix}/`)
      ) {
        throw new Error("Pairing control request escaped its invitation.");
      }
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method !== "GET" && method !== "POST") {
        throw new Error("Pairing control method is invalid.");
      }
      const rawBody =
        typeof init?.body === "string"
          ? init.body
          : init?.body === undefined
            ? undefined
            : (() => {
                throw new Error("Pairing control body is invalid.");
              })();
      const headers = new Headers(init?.headers);
      const result = await pairingExchange(invitationUrl, invitationId, token, {
        operation: "control",
        method,
        path: requestedUrl.toString().slice(controlPrefix.length),
        headers: Object.fromEntries(
          ["accept", "content-type"].flatMap((name) => {
            const value = headers.get(name);
            return value ? [[name, value]] : [];
          })
        ),
        ...(rawBody === undefined ? {} : { body: rawBody })
      });
      if (
        typeof result.status !== "number" ||
        typeof result.body !== "string"
      ) {
        throw new Error("Pairing control response is invalid.");
      }
      return new Response(result.body, {
        status: result.status,
        headers:
          result.headers &&
          typeof result.headers === "object" &&
          !Array.isArray(result.headers)
            ? (result.headers as Record<string, string>)
            : { "content-type": "application/json; charset=utf-8" }
      });
    }) as typeof globalThis.fetch;

  const redeemPersonalDevicePairing = async (
    value: unknown,
    deviceLabel: unknown,
    requestId: string,
    onProgress: (progress: PersonalDevicePairingProgress) => void
  ) => {
    const { invitationUrl, token, invitationId } =
      parsePersonalDevicePairingLink(value);
    const invitationPayload = await pairingExchange(
      invitationUrl,
      invitationId,
      token,
      { operation: "invitation" }
    );
    if (
      !invitationPayload ||
      typeof invitationPayload !== "object" ||
      Array.isArray(invitationPayload)
    ) {
      throw new Error("Pairing invitation could not be loaded.");
    }
    const invitation = (invitationPayload as { invitation?: unknown })
      .invitation;
    if (
      !invitation ||
      typeof invitation !== "object" ||
      Array.isArray(invitation)
    ) {
      throw new Error("Pairing invitation is invalid.");
    }
    const typedInvitation =
      invitation as unknown as PersonalDevicePairingInvitation;
    const controlUrl = new URL(typedInvitation.control_url);
    const relayUrl = new URL(typedInvitation.relay_url);
    if (
      typedInvitation.protocol !== "koed/pds-lan-pair/v1" ||
      controlUrl.origin !== invitationUrl.origin ||
      controlUrl.pathname !== `/v1/pair/${invitationId}/exchange` ||
      relayUrl.origin !== invitationUrl.origin ||
      relayUrl.pathname !== "/pds"
    ) {
      throw new Error("Pairing invitation endpoint binding is invalid.");
    }
    const join = await withPersonalSyncJsonFd(
      typedInvitation as unknown as Record<string, unknown>,
      async (fd) =>
        await runPersonalSync(
          [
            "join",
            "request",
            "--group-id",
            typedInvitation.group_id,
            "--invitation-fd",
            String(fd)
          ],
          {
            environment: {
              ...environment,
              PDS_CONTROL_URL: controlUrl.toString(),
              PDS_RUNTIME_SECRET_REF:
                environment.PDS_RUNTIME_SECRET_REF?.trim() || "pds-runtime"
            },
            pairingToken: token,
            fetch: pairingControlFetch(
              invitationUrl,
              invitationId,
              token,
              controlUrl
            )
          }
        )
    );
    const request = join.request;
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("Koed could not create the signed pairing request.");
    }
    onProgress({
      contractVersion: PERSONAL_DEVICE_PAIRING_PROGRESS_VERSION,
      requestId,
      state: "connecting"
    });
    const submitted = await pairingExchange(
      invitationUrl,
      invitationId,
      token,
      {
        operation: "request",
        request,
        device_label:
          typeof deviceLabel === "string" && deviceLabel.trim()
            ? deviceLabel.trim().slice(0, 80)
            : "New device"
      },
      10 * 60 * 1_000
    );
    if (submitted.approved !== true) {
      throw new Error("Pairing enrollment was not accepted.");
    }
    const completed = await runPersonalSync(
      [
        "join",
        "complete",
        "--group-id",
        typedInvitation.group_id,
        "--challenge-id",
        typedInvitation.challenge_id
      ],
      {
        environment: {
          ...environment,
          PDS_CONTROL_URL: controlUrl.toString(),
          PDS_RUNTIME_SECRET_REF:
            environment.PDS_RUNTIME_SECRET_REF?.trim() || "pds-runtime"
        },
        pairingToken: token,
        fetch: pairingControlFetch(
          invitationUrl,
          invitationId,
          token,
          controlUrl
        )
      }
    );
    const localGroupReconciliation = completed.localGroupReconciliation;
    if (
      !localGroupReconciliation ||
      typeof localGroupReconciliation !== "object" ||
      Array.isArray(localGroupReconciliation)
    ) {
      throw new Error(
        "Koed could not verify the joining device's local sync state."
      );
    }
    const localUserId = await reconcilePersonalDeviceLocalGroup(
      localGroupReconciliation as Record<string, unknown>
    );
    await runPersonalSync([
      "join",
      "bind-local-user",
      "--group-id",
      typedInvitation.group_id,
      "--user-id",
      localUserId,
      "--challenge-id",
      typedInvitation.challenge_id
    ]);
    await wakePersonalDeviceSyncRuntime();
    const completion = await pairingExchange(
      invitationUrl,
      invitationId,
      token,
      { operation: "complete" }
    );
    if (completion.completed !== true) {
      throw new Error("Pairing invitation was not closed after enrollment.");
    }
    onProgress({
      contractVersion: PERSONAL_DEVICE_PAIRING_PROGRESS_VERSION,
      requestId,
      state: "completed"
    });
    const publicResult = { ...completed };
    delete publicResult.localGroupReconciliation;
    return publicResult;
  };

  const finalizeAutomaticPairingEnrollment = async (
    server: PersonalDevicePairingServer,
    id: string,
    result: Record<string, unknown> = { ok: true }
  ): Promise<Record<string, unknown>> => {
    // Completion is durable before these local finalization steps. Repeat them
    // after restore so a crash between completion and refresh is recoverable.
    await runPersonalSync(["active-device", "refresh"]);
    await wakePersonalDeviceSyncRuntime();
    if (personalDevicePairingServer === server) {
      personalDevicePairingServerError = null;
    }
    return {
      ...result,
      state: "completed",
      pairing: server.inspect(id)[0]
    };
  };

  const automaticPairingEnrollment = (
    id: string
  ): Promise<Record<string, unknown>> => {
    const server = personalDevicePairingServer;
    if (!server)
      return Promise.reject(new Error("Pairing invitation is unavailable."));
    const existing = automaticPairingEnrollments.get(id);
    if (existing) return existing;
    const current = server.inspect(id)[0];
    if (current?.state === "completed") {
      return finalizeAutomaticPairingEnrollment(server, id);
    }
    if (current?.state === "failed") {
      return Promise.reject(new Error("Pairing enrollment failed."));
    }
    const enrollment = (async () => {
      const request = await server.waitForRequest(id);
      // Claim before network I/O. From this boundary onward cancellation must
      // not destroy the invitation while membership commit may be in flight.
      await server.claimApproval(id);
      const current = server.inspect(id)[0];
      if (current?.state === "completed") {
        return await finalizeAutomaticPairingEnrollment(server, id);
      }
      let result: Record<string, unknown> | undefined;
      let lastError: unknown;
      if (current?.phase !== "awaiting_joiner") {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            result = await withPersonalSyncJsonFd(
              { request },
              async (fd) =>
                await runPersonalSync([
                  "active-device",
                  "approve",
                  "--request-fd",
                  String(fd)
                ])
            );
            lastError = undefined;
            break;
          } catch (error) {
            lastError = error;
            if (attempt < 2) await sleep(250 * 2 ** attempt);
          }
        }
        if (lastError !== undefined) throw lastError;
        if (!result || !resultOk(result)) {
          throw new Error(
            resultMessage(result, "Pairing request could not be approved.")
          );
        }
        await server.approve(id);
      } else {
        result = { ok: true };
      }
      const label = server.inspect(id)[0]?.joiningDeviceLabel;
      if (label && typeof request.device_id === "string") {
        writePersonalDeviceName(
          resolveKoedHome(environment),
          request.device_id,
          label,
          true
        );
      }
      await server.waitForCompletion(id);
      return await finalizeAutomaticPairingEnrollment(server, id, result);
    })().catch((error) => {
      // Keep claimed invitations resumable. A lost response can hide a durable
      // commit; next wait retries against persisted group membership state.
      throw error;
    });
    automaticPairingEnrollments.set(id, enrollment);
    void enrollment.then(
      () => {
        if (automaticPairingEnrollments.get(id) === enrollment) {
          automaticPairingEnrollments.delete(id);
        }
      },
      () => {
        if (automaticPairingEnrollments.get(id) === enrollment) {
          automaticPairingEnrollments.delete(id);
        }
      }
    );
    return enrollment;
  };

  const cancellablePairingWait = async <T>(
    promise: Promise<T>,
    signal?: AbortSignal
  ): Promise<T> => {
    if (!signal) return await promise;
    if (signal.aborted) throw new Error("Pairing wait was cancelled.");
    return await new Promise<T>((resolve, reject) => {
      const aborted = () => {
        cleanup();
        reject(new Error("Pairing wait was cancelled."));
      };
      const cleanup = () => signal.removeEventListener("abort", aborted);
      signal.addEventListener("abort", aborted, { once: true });
      promise.then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          cleanup();
          reject(error);
        }
      );
    });
  };

  const personalIdentityPath = "/v1/managed-conversations/access";
  const fetchPersonalMemoryWithToken = (
    apiToken: string,
    url: URL,
    init: RequestInit,
    maxBytes: number,
    timeoutMs = 30_000
  ) =>
    fetchBoundedJsonObject(
      personalMemoryFetch,
      url,
      {
        ...init,
        redirect: "error",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${apiToken}`,
          ...init.headers
        }
      },
      { timeoutMs, maxBytes }
    );

  const requirePersonalScope = (
    expected: string,
    origin: string,
    owner: unknown
  ) => {
    if (
      typeof owner !== "string" ||
      !owner ||
      owner.length > 512 ||
      v1OwnerScope(origin, owner) !== expected
    )
      throw new PersonalMemoryBoundaryError("conflict", false);
  };

  const authenticatedPersonalMemoryRequest = async (
    request: (access: { apiOrigin: string; apiToken: string }) => {
      url: URL;
      init: RequestInit;
      pollTimeoutMs?: number;
    },
    maximumResponseBytes: number,
    expectedScopeKey?: string,
    requireResponseOwner: boolean | "response-only" = false,
    retry = true
  ): Promise<Record<string, unknown>> => {
    const perform = async (options?: {
      refreshOrigin?: boolean;
      refreshToken?: boolean;
    }) => {
      const access = await personalMemoryAccess(options);
      const exactRequest = request(access);
      try {
        if (expectedScopeKey && requireResponseOwner !== "response-only") {
          // Verify the same origin and token used for this attempt, including retries.
          const identity = await fetchPersonalMemoryWithToken(
            access.apiToken,
            new URL(personalIdentityPath, access.apiOrigin),
            { method: "GET" },
            64 * 1_024
          );
          if (!identity.response.ok) return identity;
          requirePersonalScope(
            expectedScopeKey,
            access.apiOrigin,
            objectValue(identity.payload.user)?.id
          );
        }
        const remote = await fetchPersonalMemoryWithToken(
          access.apiToken,
          exactRequest.url,
          exactRequest.init,
          maximumResponseBytes,
          exactRequest.pollTimeoutMs
        );
        // Evidence carries an owner; source-context responses do not. Writes only
        // use the preflight, so an ownerless receipt cannot fail after commit.
        if (expectedScopeKey && requireResponseOwner && remote.response.ok)
          requirePersonalScope(
            expectedScopeKey,
            access.apiOrigin,
            remote.payload.ownerUserId
          );
        return remote;
      } catch (cause) {
        if (cause instanceof PersonalMemoryBoundaryError) throw cause;
        // The next poll will retry. Avoid starting another slow request while
        // the renderer is already waiting to refresh its snapshot.
        if (
          exactRequest.pollTimeoutMs &&
          cause instanceof RemoteRequestTimeoutError
        )
          throw new PersonalMemoryBoundaryError("request_failed", true);
        if (retry && !options?.refreshOrigin) {
          return perform({ ...options, refreshOrigin: true });
        }
        throw new PersonalMemoryBoundaryError("request_failed", true);
      }
    };

    let remote = await perform();
    let response = remote.response;
    if (response.status === 401) {
      retainedPersonalApiToken = null;
      if (retry) {
        remote = await perform({ refreshOrigin: true, refreshToken: true });
        response = remote.response;
      }
    }
    if (!response.ok) {
      const status = response.status;
      if (status === 429) {
        const header = response.headers.get("retry-after") ?? "";
        const delay = /^\d+$/.test(header)
          ? Number(header)
          : Math.ceil((Date.parse(header) - Date.now()) / 1000);
        throw new LocalApiRateLimitError(
          Number.isFinite(delay) ? Math.max(1, Math.min(86400, delay)) : 60
        );
      }
      await response.body?.cancel().catch(() => undefined);
      throw new PersonalMemoryBoundaryError(
        status === 404
          ? "not_found"
          : status === 409
            ? "conflict"
            : status === 401
              ? "not_ready"
              : "request_failed",
        status === 401 || status === 408 || status === 429 || status >= 500
      );
    }
    return remote.payload;
  };

  const repositoryReviewJson = (
    path: string,
    init: RequestInit = { method: "GET" },
    expectedScopeKey?: string,
    options?: { retry?: boolean }
  ) =>
    authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({ url: new URL(path, apiOrigin), init }),
      2 * 1024 * 1024,
      expectedScopeKey,
      path === "/v1/personal/sessions/folder-hint-evidence",
      options?.retry
    );
  const projectSelectionRequest = async (
    path: string,
    init: RequestInit = { method: "GET" }
  ): Promise<Record<string, unknown>> => {
    const access = await personalSyncEnvironment();
    const origin = access.environment.PDS_CONTROL_URL;
    if (!origin) throw new Error("Local Personal API is unavailable");
    const { response, payload } = await fetchBoundedJsonObject(
      personalMemoryFetch,
      new URL(path, origin),
      {
        ...init,
        redirect: "error",
        headers: {
          ...Object.fromEntries(new Headers(init.headers)),
          authorization: access.desktopAuthorization
        }
      },
      { timeoutMs: 30_000, maxBytes: 2 * 1024 * 1024, readErrorBody: true }
    );
    if (!response.ok)
      throw new Error(
        response.status === 409
          ? "Project selection changed; inspect its current revisions again."
          : "Project association request failed."
      );
    return payload;
  };
  const projectCommandDeps: ProjectCommandsDeps = {
    paths: resolveKoedServerPaths(environment),
    personalRequest: repositoryReviewJson,
    governanceRequest: projectSelectionRequest,
    lookup: async (checkout) =>
      projectSelectionLookupResponseSchema.parse(
        await repositoryReviewJson(
          `/v1/memory/repository-selection?${new URLSearchParams(checkout)}`
        )
      ),
    status: personalSyncStatusWithLanRelay,
    listProjects: () => listPersonalProjects(),
    localProjects: () => localProjectMetadataData(environment).projects,
    requireAccess: () => personalMemoryAccess()
  };
  const projectCommands = createProjectCommands(projectCommandDeps);

  const requestPersonalInventory = (path: string) =>
    authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(path, apiOrigin),
        init: { method: "GET" }
      }),
      16 * 1024 * 1024
    );
  const listPersonalProjects = () =>
    loadPersonalInventory(
      requestPersonalInventory,
      readPersonalDeviceNames(resolveKoedHome(environment))
    );
  const listNamedPersonalProjects = () =>
    loadNamedPersonalInventory(
      requestPersonalInventory,
      readPersonalDeviceNames(resolveKoedHome(environment))
    );

  const listRecentPersonalConversations = async (input: {
    cursor?: string;
    limit: 50;
  }) => {
    let offset = Number(input.cursor ?? "0");
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new PersonalMemoryBoundaryError("invalid_response", false);
    }
    const metadataById = new Map(
      (
        listProjectMetadata(resolveKoedServerPaths(environment)).projects ?? []
      ).map((metadata) => [metadata.localProjectId, metadata])
    );
    const standaloneRuntimeRoot = resolve(
      resolveKoedHome(environment),
      "managed-conversations",
      "independent"
    );
    const recentProjectName = (project: {
      id: string;
      name: string;
      path: string | null;
    }) => {
      const metadata = metadataById.get(project.id);
      const path =
        metadata?.path.projectRoot ?? metadata?.path.cwd ?? project.path;
      const independentRoot = resolve(
        resolveKoedHome(environment),
        "projects",
        "Independent"
      );
      if (
        normalizedLocalPath(path) === normalizedLocalPath(independentRoot) ||
        localPathDescendant(standaloneRuntimeRoot, path) !== null
      )
        return "Chats";
      return metadata?.displayName || project.name;
    };
    const conversations: Array<{
      id: string;
      title: string;
      projectId: string;
      projectName: string;
      sessionId: string;
      latestAt: string;
    }> = [];
    let nextCursor: string | null = null;
    while (conversations.length < input.limit) {
      const remaining = input.limit - conversations.length;
      const payload = await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => {
          const url = new URL("/v1/memory/graph/threads", apiOrigin);
          url.search = new URLSearchParams({
            limit: String(remaining + 1),
            offset: String(offset),
            includeInvalidated: "false"
          }).toString();
          return { url, init: { method: "GET" } };
        },
        2 * 1_024 * 1_024
      );
      // Match the graph's ordering before consuming its raw page. The extra
      // row is a lookahead and remains available at the next raw offset.
      const rows = personalProjectsData(payload, true)
        .projects.flatMap((project) =>
          project.threads.map((thread) => ({ project, thread }))
        )
        .sort(
          (left, right) =>
            Date.parse(right.thread.latestAt) -
              Date.parse(left.thread.latestAt) ||
            right.thread.id.localeCompare(left.thread.id)
        );
      const consumed = rows.slice(0, remaining);
      for (const { project, thread } of consumed) {
        if (thread.threadKind === "subagent") continue;
        conversations.push({
          id: thread.sessionId ?? thread.id,
          title: thread.name || "Conversation",
          projectId: project.id,
          projectName: recentProjectName(project),
          sessionId: thread.sessionId ?? thread.id,
          latestAt: thread.latestAt
        });
      }
      offset += consumed.length;
      nextCursor = rows.length > remaining ? String(offset) : null;
      if (nextCursor === null) break;
    }
    return personalDesktopConversationRecentsDataSchema.parse({
      conversations,
      nextCursor
    });
  };

  const managedExecutionFrom = (
    value: unknown
  ): {
    id: string;
    projectId: string;
    provider: "codex" | "claude" | "pi";
    aiClientInstanceId: string;
    state: string;
    executionGeneration: number;
    sessionId: string | null;
    providerThreadId: string | null;
  } | null => {
    const execution = objectValue(value);
    if (
      typeof execution?.id !== "string" ||
      typeof execution.projectId !== "string" ||
      typeof execution.state !== "string" ||
      typeof execution.executionGeneration !== "number" ||
      (execution.provider !== "codex" &&
        execution.provider !== "claude" &&
        execution.provider !== "pi") ||
      typeof execution.aiClientInstanceId !== "string"
    ) {
      return null;
    }
    return {
      id: execution.id,
      projectId: execution.projectId,
      provider: execution.provider,
      aiClientInstanceId: execution.aiClientInstanceId,
      state: execution.state,
      executionGeneration: execution.executionGeneration,
      sessionId:
        typeof execution.sessionId === "string" ? execution.sessionId : null,
      providerThreadId:
        typeof execution.providerThreadId === "string"
          ? execution.providerThreadId
          : null
    };
  };

  const listManagedExecutions = async (projectId?: string) => {
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => {
        const url = new URL("/v1/managed-conversations", apiOrigin);
        if (projectId) url.searchParams.set("projectId", projectId);
        url.searchParams.set("limit", "500");
        return { url, init: { method: "GET" } };
      },
      2 * 1_024 * 1_024
    );
    if (!Array.isArray(payload.executions)) {
      throw new PersonalMemoryBoundaryError("invalid_response", false);
    }
    return payload.executions
      .map(managedExecutionFrom)
      .filter((value): value is NonNullable<typeof value> => value !== null);
  };

  const getManagedExecution = async (executionId: string) => {
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(
          `/v1/managed-conversations/${encodeURIComponent(executionId)}`,
          apiOrigin
        ),
        init: { method: "GET" }
      }),
      1 * 1_024 * 1_024
    );
    const execution = managedExecutionFrom(payload.execution);
    if (!execution || execution.id !== executionId) {
      throw new PersonalMemoryBoundaryError("invalid_response", false);
    }
    return execution;
  };

  const managedTransferFrom = (
    value: unknown,
    operation: "handoff" | "fork"
  ) => {
    if (value === null) return null;
    const transfer = objectValue(value);
    if (
      typeof transfer?.operationId !== "string" ||
      typeof transfer.state !== "string" ||
      typeof transfer.targetDeviceId !== "string" ||
      typeof transfer.updatedAt !== "string" ||
      (transfer.failureCode !== null &&
        typeof transfer.failureCode !== "string") ||
      (operation === "fork" &&
        transfer.childExecutionId !== null &&
        typeof transfer.childExecutionId !== "string")
    ) {
      throw new PersonalMemoryBoundaryError("invalid_response", false);
    }
    return {
      operation,
      operationId: transfer.operationId,
      state: transfer.state,
      targetDeviceId: transfer.targetDeviceId,
      childExecutionId:
        operation === "fork" && typeof transfer.childExecutionId === "string"
          ? transfer.childExecutionId
          : null,
      failureCode:
        typeof transfer.failureCode === "string" ? transfer.failureCode : null,
      updatedAt: transfer.updatedAt
    };
  };

  const managedConversation: ManagedConversationDesktopHandler = async (
    request
  ) => {
    if (request.operation === "launch_options") {
      const payload = await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => ({
          url: new URL("/v1/managed-conversations/launch-options", apiOrigin),
          init: { method: "GET" }
        }),
        2 * 1_024 * 1_024
      );
      return parseManagedConversationResult({
        operation: "launch_options",
        options: payload
      });
    }

    if (
      request.operation === "recovery_read" ||
      request.operation === "recovery_write" ||
      request.operation === "recovery_delete"
    ) {
      if (!managedConversationDraftStore) {
        throw new PersonalMemoryBoundaryError("not_ready", false);
      }
      const [access, identity] = await Promise.all([
        personalMemoryAccess(),
        authenticatedPersonalMemoryRequest(
          ({ apiOrigin }) => ({
            url: new URL("/v1/managed-conversations/access", apiOrigin),
            init: { method: "GET" }
          }),
          64 * 1_024
        )
      ]);
      const user = objectValue(identity.user);
      if (typeof user?.id !== "string") {
        throw new PersonalMemoryBoundaryError("invalid_response", false);
      }
      if (user.id !== request.ownerId) {
        throw new PersonalMemoryBoundaryError("not_found", false);
      }
      const reference = `managed-recovery-${createHash("sha256")
        .update(
          JSON.stringify({
            backend: access.apiOrigin,
            ownerUserId: user.id
          })
        )
        .digest("hex")}`;
      if (request.operation === "recovery_read") {
        return parseManagedConversationResult({
          operation: "recovery_read",
          value: (await managedConversationDraftStore.get(reference)) ?? ""
        });
      }
      if (request.operation === "recovery_write") {
        await managedConversationDraftStore.put(reference, request.value);
        return parseManagedConversationResult({
          operation: "recovery_write",
          ok: true
        });
      }
      await managedConversationDraftStore.delete(reference);
      return parseManagedConversationResult({
        operation: "recovery_delete",
        ok: true
      });
    }

    if (
      request.operation === "draft_read" ||
      request.operation === "draft_write" ||
      request.operation === "draft_delete"
    ) {
      if (!managedConversationDraftStore) {
        throw new PersonalMemoryBoundaryError("not_ready", false);
      }
      const [access, identity] = await Promise.all([
        personalMemoryAccess(),
        authenticatedPersonalMemoryRequest(
          ({ apiOrigin }) => ({
            url: new URL("/v1/managed-conversations/access", apiOrigin),
            init: { method: "GET" }
          }),
          64 * 1_024
        )
      ]);
      const user = objectValue(identity.user);
      if (typeof user?.id !== "string") {
        throw new PersonalMemoryBoundaryError("invalid_response", false);
      }
      const reference = `managed-draft-${createHash("sha256")
        .update(
          JSON.stringify({
            backend: access.apiOrigin,
            ownerUserId: user.id,
            projectId: request.projectId,
            capturedSessionId: request.capturedSessionId,
            threadId: request.threadId
          })
        )
        .digest("hex")}`;
      if (request.operation === "draft_read") {
        return parseManagedConversationResult({
          operation: "draft_read",
          value: (await managedConversationDraftStore.get(reference)) ?? ""
        });
      }
      if (request.operation === "draft_write") {
        await managedConversationDraftStore.put(reference, request.value ?? "");
        return parseManagedConversationResult({
          operation: "draft_write",
          ok: true
        });
      }
      await managedConversationDraftStore.delete(reference);
      return parseManagedConversationResult({
        operation: "draft_delete",
        ok: true
      });
    }

    if (request.operation === "start") {
      const payload = await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => ({
          url: new URL("/v1/managed-conversations", apiOrigin),
          init: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              projectId: request.projectId,
              contextKind: request.contextKind ?? "project",
              provider: request.aiClientDriverId,
              aiClientInstanceId: request.aiClientInstanceId,
              model: request.model,
              ...(request.chiefOfStaffName
                ? { chiefOfStaffName: request.chiefOfStaffName }
                : {}),
              reasoningEffort: request.reasoningEffort,
              permissionMode: request.permissionMode,
              runnerKind: request.runnerKind,
              idempotencyKey: request.idempotencyKey
            })
          }
        }),
        1 * 1_024 * 1_024
      );
      const execution = managedExecutionFrom(payload.execution);
      if (!execution) {
        throw new PersonalMemoryBoundaryError("invalid_response", false);
      }
      const ready =
        execution.state === "running" &&
        execution.sessionId &&
        execution.providerThreadId;
      return parseManagedConversationResult({
        operation: "start",
        status: ready ? "ready" : "starting",
        executionId: execution.id,
        ...(ready
          ? {
              conversation: {
                executionId: execution.id,
                projectId: execution.projectId,
                capturedSessionId: execution.sessionId,
                threadId: execution.providerThreadId,
                executionOwner: {
                  driverId: execution.provider,
                  instanceId: execution.aiClientInstanceId
                }
              }
            }
          : {})
      });
    }

    if (request.operation === "inspect") {
      const execution = await getManagedExecution(request.executionId);
      const ready =
        execution.state === "running" &&
        execution.sessionId &&
        execution.providerThreadId;
      const failed = ["failed", "fenced", "stopped"].includes(execution.state);
      return parseManagedConversationResult({
        operation: "inspect",
        status: ready
          ? "ready"
          : execution.state === "reconciling"
            ? "reconciling"
            : failed
              ? "failed"
              : "starting",
        executionId: execution.id,
        ...(ready
          ? {
              conversation: {
                executionId: execution.id,
                projectId: execution.projectId,
                capturedSessionId: execution.sessionId,
                threadId: execution.providerThreadId,
                executionOwner: {
                  driverId: execution.provider,
                  instanceId: execution.aiClientInstanceId
                }
              }
            }
          : {}),
        ...(failed
          ? {
              message:
                "AI Client could not start this Conversation. Start a new Conversation to try again."
            }
          : execution.state === "reconciling"
            ? {
                message:
                  "Koed is reconciling the provider runtime before allowing more prompts."
              }
            : {})
      });
    }

    if (request.operation === "targets") {
      const payload = await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => ({
          url: new URL("/v1/managed-conversations/target-devices", apiOrigin),
          init: { method: "GET" }
        }),
        1 * 1_024 * 1_024
      );
      if (!Array.isArray(payload.devices)) {
        throw new PersonalMemoryBoundaryError("invalid_response", false);
      }
      const names = readPersonalDeviceNames(resolveKoedHome(environment));
      return parseManagedConversationResult({
        operation: "targets",
        devices: payload.devices.map((entry) => {
          const device = objectValue(entry);
          if (!device || typeof device.deviceId !== "string") return entry;
          return {
            ...device,
            label: names[device.deviceId] ?? device.label
          };
        })
      });
    }

    if (request.operation === "usage") {
      const payload = await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => ({
          url: new URL(
            `/v1/managed-conversations/${encodeURIComponent(
              request.executionId
            )}/usage`,
            apiOrigin
          ),
          init: { method: "GET" }
        }),
        64 * 1_024
      );
      return parseManagedConversationResult({
        operation: "usage",
        executionId: request.executionId,
        provider: payload.provider,
        model: payload.model,
        reasoningEffort: payload.reasoningEffort,
        permissionMode: payload.permissionMode ?? null,
        usage: payload.usage
      });
    }

    if (request.operation === "runtime") {
      const payload = await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => ({
          url: new URL(
            `/v1/managed-conversations/${encodeURIComponent(
              request.executionId
            )}/runtime`,
            apiOrigin
          ),
          init: { method: "GET" }
        }),
        2 * 1_024 * 1_024
      );
      const execution = objectValue(payload.execution);
      const executionCheckout = objectValue(execution?.executionCheckout);
      const latestCommand =
        payload.latestCommand === null
          ? null
          : objectValue(payload.latestCommand);
      if (
        !execution ||
        typeof execution.id !== "string" ||
        typeof execution.executionGeneration !== "number" ||
        typeof execution.stateVersion !== "number" ||
        typeof execution.state !== "string" ||
        (execution.lastErrorCode !== null &&
          typeof execution.lastErrorCode !== "string") ||
        (execution.executionCheckout !== null &&
          (!executionCheckout ||
            (executionCheckout.vcsDriver !== null &&
              executionCheckout.vcsDriver !== "git"))) ||
        (latestCommand !== null &&
          (typeof latestCommand.id !== "string" ||
            typeof latestCommand.sequence !== "number" ||
            typeof latestCommand.executionGeneration !== "number" ||
            typeof latestCommand.commandKind !== "string" ||
            (latestCommand.clientUserMessageId !== null &&
              typeof latestCommand.clientUserMessageId !== "string") ||
            typeof latestCommand.state !== "string" ||
            (latestCommand.lastErrorCode !== null &&
              typeof latestCommand.lastErrorCode !== "string") ||
            typeof latestCommand.updatedAt !== "string")) ||
        !Array.isArray(payload.items)
      ) {
        throw new PersonalMemoryBoundaryError("invalid_response", false);
      }
      return parseManagedConversationResult({
        operation: "runtime",
        executionId: execution.id,
        executionGeneration: execution.executionGeneration,
        executionStateVersion: execution.stateVersion,
        executionState: execution.state,
        executionLastErrorCode: execution.lastErrorCode ?? null,
        vcsDriver: executionCheckout?.vcsDriver === "git" ? "git" : null,
        latestCommand,
        items: payload.items
      });
    }

    if (request.operation === "runtime_respond") {
      await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => ({
          url: new URL(
            `/v1/managed-conversations/${encodeURIComponent(
              request.executionId
            )}/runtime-items/${encodeURIComponent(request.itemId)}/respond`,
            apiOrigin
          ),
          init: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              kind: request.itemKind,
              executionGeneration: request.executionGeneration,
              ...(request.itemKind === "user_input"
                ? { answers: request.answers }
                : { decision: request.decision })
            })
          }
        }),
        64 * 1_024
      );
      return parseManagedConversationResult({
        operation: "runtime_respond",
        accepted: true,
        itemId: request.itemId
      });
    }

    if (request.operation === "interrupt" || request.operation === "stop") {
      const payload = await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => ({
          url: new URL(
            `/v1/managed-conversations/${encodeURIComponent(
              request.executionId
            )}/${request.operation}`,
            apiOrigin
          ),
          init: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              executionGeneration: request.executionGeneration,
              idempotencyKey: request.idempotencyKey
            })
          }
        }),
        64 * 1_024
      );
      const command = objectValue(payload.command);
      if (!command || typeof command.id !== "string") {
        throw new PersonalMemoryBoundaryError("invalid_response", false);
      }
      return parseManagedConversationResult({
        operation: request.operation,
        status: "queued",
        executionId: request.executionId,
        commandId: command.id
      });
    }

    if (request.operation === "transfer_status") {
      const payload = await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => ({
          url: new URL(
            `/v1/managed-conversations/${encodeURIComponent(
              request.executionId
            )}/transfers/latest`,
            apiOrigin
          ),
          init: { method: "GET" }
        }),
        1 * 1_024 * 1_024
      );
      return parseManagedConversationResult({
        operation: "transfer_status",
        executionId: request.executionId,
        handoff: managedTransferFrom(payload.handoff, "handoff"),
        fork: managedTransferFrom(payload.fork, "fork")
      });
    }

    if (request.operation === "handoff" || request.operation === "fork") {
      await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => ({
          url: new URL(
            `/v1/managed-conversations/${encodeURIComponent(
              request.executionId
            )}/${request.operation === "handoff" ? "handoffs" : "forks"}`,
            apiOrigin
          ),
          init: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              actionGrantId: request.actionGrantId,
              operationId: request.operationId,
              targetDeviceId: request.targetDeviceId,
              ...(request.operation === "fork"
                ? { reason: request.reason }
                : {})
            })
          }
        }),
        1 * 1_024 * 1_024
      );
      return parseManagedConversationResult({
        operation: request.operation,
        status: "queued",
        executionId: request.executionId,
        operationId: request.operationId,
        targetDeviceId: request.targetDeviceId
      });
    }

    if (request.operation === "command_discovery") {
      const payload = await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => ({
          url: new URL("/v1/managed-conversations/commands", apiOrigin),
          init: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              aiClientDriverId: request.aiClientDriverId,
              aiClientInstanceId: request.aiClientInstanceId,
              ...(request.projectId ? { projectId: request.projectId } : {}),
              ...(request.mode ? { mode: request.mode } : {})
            })
          }
        }),
        1 * 1_024 * 1_024
      );
      return parseManagedConversationResult({
        operation: "command_discovery",
        ...payload
      });
    }

    if (request.operation !== "resume" && request.operation !== "send") {
      throw new PersonalMemoryBoundaryError("invalid_response", false);
    }

    const execution =
      request.operation === "send"
        ? await getManagedExecution(request.executionId)
        : (await listManagedExecutions(request.projectId)).find(
            (candidate) =>
              candidate.sessionId === request.capturedSessionId &&
              candidate.providerThreadId === request.threadId
          );
    const conversation = {
      executionId: execution?.id ?? null,
      ...(execution
        ? {
            executionOwner: {
              driverId: execution.provider,
              instanceId: execution.aiClientInstanceId
            }
          }
        : {}),
      projectId:
        request.operation === "resume"
          ? request.projectId
          : (execution?.projectId ?? ""),
      capturedSessionId: request.capturedSessionId,
      threadId: request.threadId
    };
    if (request.operation === "resume") {
      const publishedResume = execution
        ? (await localAiClientReadModel()).capabilitySnapshots.find(
            (snapshot) => snapshot.instanceId === execution.aiClientInstanceId
          )?.managedConversationResume
        : undefined;
      const resumeReady =
        publishedResume?.support === "supported" &&
        publishedResume.readiness === "ready";
      return parseManagedConversationResult({
        operation: "resume",
        status: !resumeReady
          ? "read_only"
          : execution?.state === "running"
            ? "ready"
            : execution?.state === "reconciling"
              ? "reconciling"
              : "read_only",
        conversation,
        ...(!resumeReady
          ? {
              message:
                "Selected AI Client does not publish Conversation resume."
            }
          : execution?.state === "reconciling"
            ? {
                message:
                  "Koed is reconciling the last provider operation. Prompt submission remains disabled."
              }
            : execution?.state === "running"
              ? {}
              : {
                  message:
                    "This Captured Session is not owned by a writable local Koed runtime."
                })
      });
    }
    if (
      !execution ||
      (execution.state !== "starting" && execution.state !== "running")
    ) {
      return parseManagedConversationResult({
        operation: "send",
        status: "rejected",
        conversation,
        idempotencyKey: request.idempotencyKey,
        clientUserMessageId: request.clientUserMessageId,
        message:
          "The managed Conversation is not writable. Koed will not submit this prompt automatically."
      });
    }
    try {
      await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => ({
          url: new URL(
            `/v1/managed-conversations/${encodeURIComponent(execution.id)}/prompts`,
            apiOrigin
          ),
          init: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              executionGeneration: execution.executionGeneration,
              idempotencyKey: request.idempotencyKey,
              clientUserMessageId: request.clientUserMessageId,
              prompt: request.prompt,
              fileMentionCommandIds: request.fileMentionCommandIds,
              terminalContextReferences: request.terminalContextReferences,
              ...(request.settingsChange
                ? { settingsChange: request.settingsChange }
                : {})
            })
          }
        }),
        1 * 1_024 * 1_024
      );
    } catch (error) {
      if (
        !(error instanceof PersonalMemoryBoundaryError) ||
        error.retryable ||
        error.code === "invalid_response"
      )
        throw error;
      return parseManagedConversationResult({
        operation: "send",
        status: "rejected",
        conversation,
        idempotencyKey: request.idempotencyKey,
        clientUserMessageId: request.clientUserMessageId,
        message: request.settingsChange
          ? "The prompt was not sent. Conversation settings or AI Client availability changed. Review the current settings and try again."
          : "The prompt was not sent. The Conversation is unavailable or the request was rejected."
      });
    }
    return parseManagedConversationResult({
      operation: "send",
      status: "queued",
      conversation,
      idempotencyKey: request.idempotencyKey,
      clientUserMessageId: request.clientUserMessageId
    });
  };

  const managedProjectAccess = async () => {
    const current = retainedPersonalApiOrigin
      ? null
      : await runJson(["status"], statusCommandTimeoutMs);
    const apiOrigin =
      retainedPersonalApiOrigin ??
      (current ? localPersonalMemoryOrigin(current) : null);
    const credential = readDesktopLocalCredentialAuthorization(
      resolveKoedHome(environment)
    );
    if (!apiOrigin || !credential) {
      throw new PersonalMemoryBoundaryError("not_ready", true);
    }
    retainedPersonalApiOrigin = apiOrigin;
    return { apiOrigin, authorization: credential.authorization };
  };

  const managedProjectJson = async (
    path: string,
    init: RequestInit,
    maximumResponseBytes: number
  ): Promise<Record<string, unknown>> => {
    const access = await managedProjectAccess();
    const remote = await fetchBoundedJsonObject(
      personalMemoryFetch,
      new URL(path, access.apiOrigin),
      {
        ...init,
        redirect: "error",
        headers: {
          accept: "application/json",
          ...init.headers,
          authorization: access.authorization
        }
      },
      { timeoutMs: 30_000, maxBytes: maximumResponseBytes }
    );
    if (!remote.response.ok) {
      await remote.response.body?.cancel().catch(() => undefined);
      throw new PersonalMemoryBoundaryError(
        remote.response.status === 404 ? "not_found" : "request_failed",
        remote.response.status === 408 || remote.response.status >= 500
      );
    }
    return remote.payload;
  };

  const managedTerminalConnectionKey = (
    ownerId: string,
    connectionId: string
  ): string => `${ownerId}:${connectionId}`;

  const managedProject: ManagedProjectDesktopHandler = async (
    request,
    context
  ) => {
    const basePath = `/v1/managed-conversations/${encodeURIComponent(
      request.executionId
    )}`;
    type UncorrelatedResult = ManagedProjectResult extends infer Result
      ? Result extends { requestId: string }
        ? Omit<Result, "requestId">
        : never
      : never;
    const correlated = (value: UncorrelatedResult) =>
      managedProjectResultSchema.parse({
        ...value,
        requestId: request.requestId
      });

    if (request.operation === "diff_read") {
      const query = new URLSearchParams({ scope: request.scope });
      if (request.scope === "turn") query.set("commandId", request.commandId);
      const payload = await managedProjectJson(
        `${basePath}/diff?${query.toString()}`,
        { method: "GET" },
        18 * 1_024 * 1_024
      );
      return correlated({
        operation: "diff_read",
        executionId: request.executionId,
        value: payload as never
      });
    }

    if (request.operation === "checkpoint_restore") {
      const payload = await managedProjectJson(
        `${basePath}/checkpoints/${encodeURIComponent(request.checkpointId)}/restore`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            executionGeneration: request.executionGeneration,
            idempotencyKey: request.idempotencyKey
          })
        },
        1 * 1_024 * 1_024
      );
      return correlated({
        operation: "checkpoint_restore",
        executionId: request.executionId,
        command: payload.command as never
      });
    }

    if (request.operation === "file_start") {
      const payload = await managedProjectJson(
        `${basePath}/files`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            executionGeneration: request.executionGeneration,
            idempotencyKey: request.idempotencyKey,
            operation: request.fileOperation
          })
        },
        1 * 1_024 * 1_024
      );
      return correlated({
        operation: "file_start",
        executionId: request.executionId,
        command: payload.command as never
      });
    }

    if (request.operation === "file_result") {
      const payload = await managedProjectJson(
        `${basePath}/files/${encodeURIComponent(request.commandId)}`,
        { method: "GET" },
        8 * 1_024 * 1_024
      );
      return correlated({
        operation: "file_result",
        executionId: request.executionId,
        command: payload.command as never,
        result: (payload.result ?? null) as never
      });
    }

    if (request.operation === "terminal_profiles") {
      const payload = await managedProjectJson(
        `${basePath}/terminals/profiles`,
        { method: "GET" },
        64 * 1_024
      );
      return correlated({
        operation: "terminal_profiles",
        executionId: request.executionId,
        profiles: payload.profiles as never
      });
    }

    if (request.operation === "terminal_list") {
      const payload = await managedProjectJson(
        `${basePath}/terminals`,
        { method: "GET" },
        512 * 1_024
      );
      return correlated({
        operation: "terminal_list",
        executionId: request.executionId,
        terminals: payload.terminals as never
      });
    }

    if (request.operation === "terminal_create") {
      const payload = await managedProjectJson(
        `${basePath}/terminals`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request.input)
        },
        512 * 1_024
      );
      return correlated({
        operation: "terminal_create",
        executionId: request.executionId,
        terminal: payload.terminal as never
      });
    }

    if (request.operation === "terminal_stop") {
      const payload = await managedProjectJson(
        `${basePath}/terminals/${encodeURIComponent(request.terminalId)}/stop`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}"
        },
        512 * 1_024
      );
      return correlated({
        operation: "terminal_stop",
        executionId: request.executionId,
        terminal: payload.terminal as never
      });
    }

    if (request.operation === "preview_list") {
      const payload = await managedProjectJson(
        `${basePath}/previews`,
        { method: "GET" },
        256 * 1_024
      );
      return correlated({
        operation: "preview_list",
        executionId: request.executionId,
        previews: payload.previews as never
      });
    }

    if (request.operation === "preview_nominate") {
      const payload = await managedProjectJson(
        `${basePath}/previews`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request.candidate)
        },
        256 * 1_024
      );
      return correlated({
        operation: "preview_nominate",
        executionId: request.executionId,
        preview: payload.preview as never
      });
    }

    if (request.operation === "source_control") {
      const mutation = "idempotencyKey" in request.sourceControlOperation;
      if (
        mutation &&
        !(await confirmSourceControlMutation?.({
          operation: request.sourceControlOperation.kind
        }))
      ) {
        throw new PersonalMemoryBoundaryError("request_failed", false);
      }
      const payload = await managedProjectJson(
        `${basePath}/source-control`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(mutation
              ? { "x-koed-desktop-source-control-approval": "1" }
              : {})
          },
          body: JSON.stringify(request.sourceControlOperation)
        },
        8 * 1_024 * 1_024
      );
      return correlated({
        operation: "source_control",
        executionId: request.executionId,
        result: payload as never
      });
    }

    if (
      request.operation === "preview_attach" ||
      request.operation === "preview_bounds" ||
      request.operation === "preview_reload" ||
      request.operation === "preview_detach"
    ) {
      if (!context?.managedPreview) {
        throw new PersonalMemoryBoundaryError("not_ready", false);
      }
      if (request.operation === "preview_attach") {
        const query = new URLSearchParams({
          lifecycleGeneration: String(request.lifecycleGeneration)
        });
        const payload = managedDevelopmentPreviewAccessSchema.parse(
          await managedProjectJson(
            `${basePath}/previews/${encodeURIComponent(request.previewId)}/access?${query.toString()}`,
            { method: "GET" },
            256 * 1_024
          )
        );
        await context.managedPreview.attach({
          surfaceId: request.surfaceId,
          access: payload,
          bounds: request.bounds
        });
      } else if (request.operation === "preview_bounds") {
        context.managedPreview.setBounds({
          surfaceId: request.surfaceId,
          bounds: request.bounds
        });
      } else if (request.operation === "preview_reload") {
        context.managedPreview.reload(request.surfaceId);
      } else {
        await context.managedPreview.detach(request.surfaceId);
      }
      return correlated({
        operation: request.operation,
        executionId: request.executionId,
        surfaceId: request.surfaceId,
        accepted: true
      });
    }

    if (!context?.emitManagedProjectEvent) {
      throw new PersonalMemoryBoundaryError("not_ready", false);
    }
    const key = managedTerminalConnectionKey(
      context.ownerId,
      request.connectionId
    );
    if (request.operation === "terminal_attach") {
      const previous = managedTerminalConnections.get(key);
      if (previous) {
        previous.intentionalClose = true;
        previous.socket.close(1000, "Reattached");
        managedTerminalConnections.delete(key);
      }
      const access = await managedProjectAccess();
      const url = new URL(
        `${basePath}/terminals/${encodeURIComponent(
          request.terminalId
        )}/attach`,
        access.apiOrigin
      );
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set(
        "lifecycleGeneration",
        String(request.lifecycleGeneration)
      );
      url.searchParams.set(
        "afterOutputSequence",
        String(request.afterOutputSequence)
      );
      const socket = new WebSocket(url, {
        headers: { authorization: access.authorization },
        maxPayload: 64 * 1_024,
        perMessageDeflate: false
      });
      const connection = {
        executionId: request.executionId,
        terminalId: request.terminalId,
        lifecycleGeneration: request.lifecycleGeneration,
        socket,
        intentionalClose: false
      };
      managedTerminalConnections.set(key, connection);
      socket.on("message", (raw) => {
        try {
          const frame = managedTerminalServerFrameSchema.parse(
            JSON.parse(raw.toString())
          );
          if (
            frame.terminalId === connection.terminalId &&
            frame.lifecycleGeneration === connection.lifecycleGeneration
          ) {
            context.emitManagedProjectEvent?.({
              kind: "terminal",
              connectionId: request.connectionId,
              frame
            });
          }
        } catch {
          socket.close(1002, "Invalid terminal frame");
        }
      });
      socket.on("close", () => {
        if (managedTerminalConnections.get(key) === connection) {
          managedTerminalConnections.delete(key);
        }
        if (!connection.intentionalClose && !context.signal.aborted) {
          context.emitManagedProjectEvent?.({
            kind: "terminal",
            connectionId: request.connectionId,
            frame: managedTerminalServerFrameSchema.parse({
              protocolVersion: 1,
              terminalId: connection.terminalId,
              lifecycleGeneration: connection.lifecycleGeneration,
              type: "terminal.error",
              code: "transport_closed"
            })
          });
        }
      });
      context.signal.addEventListener(
        "abort",
        () => {
          connection.intentionalClose = true;
          socket.close(1000, "Renderer closed");
          managedTerminalConnections.delete(key);
        },
        { once: true }
      );
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const timeout = setTimeout(() => {
          socket.close(1000, "Attach timeout");
          rejectPromise(new Error("Managed terminal attach timed out."));
        }, 10_000);
        timeout.unref?.();
        socket.once("open", () => {
          clearTimeout(timeout);
          resolvePromise();
        });
        socket.once("error", () => {
          clearTimeout(timeout);
          rejectPromise(new Error("Managed terminal attach failed."));
        });
      });
      return correlated({
        operation: "terminal_attach",
        executionId: request.executionId,
        connectionId: request.connectionId,
        accepted: true
      });
    }

    const connection = managedTerminalConnections.get(key);
    if (!connection || connection.executionId !== request.executionId) {
      throw new PersonalMemoryBoundaryError("not_found", false);
    }
    if (request.operation === "terminal_send") {
      const frame = managedTerminalClientFrameSchema.parse(request.frame);
      if (
        frame.terminalId !== connection.terminalId ||
        frame.lifecycleGeneration !== connection.lifecycleGeneration ||
        connection.socket.readyState !== WebSocket.OPEN
      ) {
        throw new PersonalMemoryBoundaryError("conflict", false);
      }
      connection.socket.send(JSON.stringify(frame));
      return correlated({
        operation: "terminal_send",
        executionId: request.executionId,
        connectionId: request.connectionId,
        accepted: true
      });
    }

    connection.intentionalClose = true;
    connection.socket.close(1000, "Detached");
    managedTerminalConnections.delete(key);
    return correlated({
      operation: "terminal_detach",
      executionId: request.executionId,
      connectionId: request.connectionId,
      accepted: true
    });
  };

  const loadPersonalEventPage = async (
    input: Extract<
      PersonalDesktopRequest,
      { operation: "personal.events.load_page" }
    >["input"]
  ) => {
    if (input.eventIds) {
      const eventValues: Record<string, unknown>[] = [];
      for (let index = 0; index < input.eventIds.length; index += 8) {
        const batch = await Promise.all(
          input.eventIds.slice(index, index + 8).map(async (eventId) => {
            try {
              const payload = await authenticatedPersonalMemoryRequest(
                ({ apiOrigin }) => {
                  const url = new URL(
                    input.namedProjectId
                      ? `/v1/personal/projects/${encodeURIComponent(input.namedProjectId)}/events/${encodeURIComponent(eventId)}`
                      : `/v1/memory/graph/events/${encodeURIComponent(eventId)}`,
                    apiOrigin
                  );
                  if (input.sessionId)
                    url.searchParams.set("sessionId", input.sessionId);
                  url.searchParams.set("includeContent", "true");
                  if (input.folderSelection)
                    url.searchParams.set(
                      "personalSelection",
                      JSON.stringify({
                        version: 1,
                        ownerUserId: input.folderSelection.ownerUserId,
                        target: {
                          kind: "folder",
                          folder: input.folderSelection
                        },
                        callerRepositoryContext: null
                      })
                    );
                  url.searchParams.set("includeRaw", "false");
                  return { url, init: { method: "GET" } };
                },
                2 * 1_024 * 1_024
              );
              const event = objectValue(payload.event);
              if (
                !event ||
                (input.namedProjectId || input.folderSelection
                  ? event.sessionId !== input.sessionId
                  : event.projectId !== input.projectId) ||
                event.threadId !== input.threadId
              ) {
                throw new PersonalMemoryBoundaryError(
                  "invalid_response",
                  false
                );
              }
              return event;
            } catch (cause) {
              if (
                cause instanceof PersonalMemoryBoundaryError &&
                cause.code === "not_found"
              ) {
                return null;
              }
              throw cause;
            }
          })
        );
        eventValues.push(...batch.filter((event) => event !== null));
      }
      return personalEventsData({ events: eventValues });
    }

    return personalEventsData(
      await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => {
          const url = new URL(
            input.namedProjectId
              ? `/v1/personal/projects/${encodeURIComponent(input.namedProjectId)}/events`
              : "/v1/memory/graph/events",
            apiOrigin
          );
          if (!input.namedProjectId && !input.folderSelection)
            url.searchParams.set("projectId", input.projectId);
          if (input.folderSelection)
            url.searchParams.set(
              "personalSelection",
              JSON.stringify({
                version: 1,
                ownerUserId: input.folderSelection.ownerUserId,
                target: { kind: "folder", folder: input.folderSelection },
                callerRepositoryContext: null
              })
            );
          if (input.sessionId)
            url.searchParams.set("sessionId", input.sessionId);
          url.searchParams.set("threadId", input.threadId);
          url.searchParams.set("limit", String(input.limit));
          url.searchParams.set("includeContent", "true");
          url.searchParams.set("includeInvalidated", "false");
          if (input.cursor) {
            url.searchParams.set("cursorTimestamp", input.cursor.timestamp);
            url.searchParams.set("cursorId", input.cursor.id);
            if (input.cursor.sourceSequence !== null) {
              url.searchParams.set(
                "cursorSourceSequence",
                String(input.cursor.sourceSequence)
              );
            }
          }
          return { url, init: { method: "GET" } };
        },
        32 * 1_024 * 1_024
      )
    );
  };

  const updatePersonalSessionTitle = async (
    input: Extract<
      PersonalDesktopRequest,
      { operation: "personal.sessions.update_title" }
    >["input"]
  ) => {
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(
          `/v1/memory/graph/sessions/${encodeURIComponent(input.sessionId)}/title`,
          apiOrigin
        ),
        init: {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: input.title })
        }
      }),
      1 * 1_024 * 1_024
    );
    const session = objectValue(payload.session);
    const metadata = objectValue(session?.metadata);
    if (!metadata || typeof metadata.threadName !== "string") {
      throw new PersonalMemoryBoundaryError("invalid_response", false);
    }
    return personalDesktopSessionTitleDataSchema.parse({
      title: metadata.threadName
    });
  };

  const listRecallActivity = async (
    input: Extract<
      PersonalDesktopRequest,
      { operation: "personal.recall.list" }
    >["input"]
  ) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined) continue;
      query.set(
        key,
        key === "cursor"
          ? Buffer.from(JSON.stringify(value), "utf8").toString("base64url")
          : String(value)
      );
    }
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(
          `/v1/memory/recall-activity/questions?${query.toString()}`,
          apiOrigin
        ),
        init: { method: "GET" }
      }),
      8 * 1_024 * 1_024
    );
    return recallActivityPageSchema.parse(payload);
  };

  const listPersonalAskThreads = async (
    input: Extract<
      PersonalDesktopRequest,
      { operation: "personal.ask.threads.list" }
    >["input"]
  ) => {
    const query = new URLSearchParams({ limit: String(input.limit) });
    if (input.cursor) query.set("cursor", input.cursor);
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(`/v1/memory/ask/threads?${query.toString()}`, apiOrigin),
        init: { method: "GET" }
      }),
      1 * 1_024 * 1_024
    );
    return personalDesktopAskThreadsDataSchema.parse({
      threads: payload.threads,
      nextCursor: payload.next_cursor ?? null
    });
  };

  const loadPersonalAskThread = async (
    input: Extract<
      PersonalDesktopRequest,
      { operation: "personal.ask.thread.load" }
    >["input"]
  ) => {
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(
          `/v1/memory/ask/threads/${encodeURIComponent(input.askThreadId)}`,
          apiOrigin
        ),
        init: { method: "GET" }
      }),
      16 * 1_024 * 1_024
    );
    const questions = Array.isArray(payload.questions)
      ? payload.questions.map((value) => {
          const question = objectValue(value) ?? {};
          return {
            id: question.id,
            askThreadId: question.askThreadId,
            askTurnIndex: question.askTurnIndex,
            query: question.query,
            answerMarkdown: question.answerMarkdown,
            errorMessage: desktopAskErrorMessage(question),
            status: question.status,
            createdAt: question.createdAt,
            updatedAt: question.updatedAt,
            answeredAt: question.answeredAt
          };
        })
      : payload.questions;
    return personalDesktopAskThreadDataSchema.parse({
      turns: questions
    });
  };

  const submitPersonalAsk = async (
    input: Extract<
      PersonalDesktopRequest,
      { operation: "personal.ask.submit" }
    >["input"]
  ) =>
    personalDesktopAskSubmitDataSchema.parse(
      await desktopAskRuntime.askDesktop(input, { cwd: repoRoot })
    );

  const listPersonalNotes = async (
    input: Extract<
      PersonalDesktopRequest,
      { operation: "personal.notes.list" }
    >["input"]
  ) => {
    const query = new URLSearchParams({ limit: String(input.limit) });
    if (input.beforeSequence !== undefined) {
      query.set("beforeSequence", String(input.beforeSequence));
    }
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(
          `/v1/collaboration/personal/notes?${query.toString()}`,
          apiOrigin
        ),
        init: { method: "GET" }
      }),
      4 * 1_024 * 1_024
    );
    return personalDesktopNotesDataSchema.parse({
      notes: payload.notes,
      nextBeforeSequence: payload.nextBeforeSequence ?? null
    });
  };

  const loadPersonalNote = async (
    input: Extract<
      PersonalDesktopRequest,
      { operation: "personal.notes.load" }
    >["input"]
  ) => {
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(
          `/v1/collaboration/personal/notes/${encodeURIComponent(input.noteId)}`,
          apiOrigin
        ),
        init: { method: "GET" }
      }),
      4 * 1_024 * 1_024
    );
    const note = objectValue(payload.note);
    if (!note) {
      throw new PersonalMemoryBoundaryError("invalid_response", false);
    }
    const event = note.event === null ? null : objectValue(note.event);
    const mappedEvent = event
      ? personalEventsData({ events: [event] }).events[0]
      : null;
    if (
      (note.memoryEventId === null && note.event !== null) ||
      (note.memoryEventId !== null &&
        (!mappedEvent || mappedEvent.id !== note.memoryEventId))
    ) {
      throw new PersonalMemoryBoundaryError("invalid_response", false);
    }
    return personalDesktopNoteDataSchema.parse({
      note: { ...note, event: mappedEvent }
    });
  };

  const createPersonalNote = async (
    input: Extract<
      PersonalDesktopRequest,
      { operation: "personal.notes.create" }
    >["input"]
  ) => {
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL("/v1/collaboration/personal/notes", apiOrigin),
        init: {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": input.idempotencyKey
          },
          body: JSON.stringify({ bodyText: input.body })
        }
      }),
      4 * 1_024 * 1_024
    );
    const note = objectValue(payload.note);
    if (!note) {
      throw new PersonalMemoryBoundaryError("invalid_response", false);
    }
    const event = note.event === null ? null : objectValue(note.event);
    const mappedEvent = event
      ? personalEventsData({ events: [event] }).events[0]
      : null;
    if (
      (note.memoryEventId === null && note.event !== null) ||
      (note.memoryEventId !== null &&
        (!mappedEvent || mappedEvent.id !== note.memoryEventId))
    ) {
      throw new PersonalMemoryBoundaryError("invalid_response", false);
    }
    return personalDesktopNoteDataSchema.parse({
      note: { ...note, event: mappedEvent }
    });
  };

  const renamePersonalNote = async (
    input: Extract<
      PersonalDesktopRequest,
      { operation: "personal.notes.rename" }
    >["input"]
  ) => {
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(
          `/v1/collaboration/personal/notes/${encodeURIComponent(input.noteId)}/title`,
          apiOrigin
        ),
        init: {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedTitleVersion: input.expectedTitleVersion,
            title: input.title
          })
        }
      }),
      1 * 1_024 * 1_024
    );
    return personalDesktopNoteRenameDataSchema.parse({ note: payload.note });
  };

  const updatePersonalNote = async (
    input: Extract<
      PersonalDesktopRequest,
      { operation: "personal.notes.update" }
    >["input"]
  ) => {
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(
          `/v1/collaboration/personal/notes/${encodeURIComponent(input.noteId)}/body`,
          apiOrigin
        ),
        init: {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "idempotency-key": input.idempotencyKey
          },
          body: JSON.stringify({
            expectedRevision: input.expectedRevision,
            bodyText: input.body
          })
        }
      }),
      4 * 1_024 * 1_024
    );
    const note = objectValue(payload.note);
    if (!note) {
      throw new PersonalMemoryBoundaryError("invalid_response", false);
    }
    const event = note.event === null ? null : objectValue(note.event);
    const mappedEvent = event
      ? personalEventsData({ events: [event] }).events[0]
      : null;
    if (
      (note.memoryEventId === null && note.event !== null) ||
      (note.memoryEventId !== null &&
        (!mappedEvent || mappedEvent.id !== note.memoryEventId))
    ) {
      throw new PersonalMemoryBoundaryError("invalid_response", false);
    }
    return personalDesktopNoteDataSchema.parse({
      note: { ...note, event: mappedEvent }
    });
  };

  const localAiClientReadModel = async () => {
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL("/v1/memory/local-agent-settings", apiOrigin),
        init: { method: "GET" }
      }),
      8 * 1_024 * 1_024
    );
    return readLocalAiClientReadModel(payload, environment);
  };

  const localAiClients: LocalAiClientDesktopHandler = async (value) => {
    const request = localAiClientCommandSchema.parse(value);
    let refreshed = false;
    let refreshError: string | null = null;
    if (request.operation === "refresh") {
      try {
        ({ refreshed, refreshError } = await refreshLocalAiRuntime({
          fetch: personalMemoryFetch,
          koedHome: resolveKoedHome(environment)
        }));
      } catch {
        refreshError = "Koed couldn’t check which models are available.";
      }
    } else if (
      request.operation === "set" ||
      request.operation === "setMemoryModel"
    ) {
      await saveLocalAiClientSetting(request);
    } else if (request.operation === "reset") {
      await resetLocalAiClientSetting(request.flowKey);
    }
    return localAiClientResponseSchema.parse({
      operation: request.operation,
      readModel: await localAiClientReadModel(),
      ...(request.operation === "refresh" ? { refreshed, refreshError } : {})
    });
  };

  const saveLocalAiClientSetting = async (
    request: Extract<
      LocalAiClientCommand,
      { operation: "set" | "setMemoryModel" }
    >
  ) => {
    const key = request.operation === "set" ? request.flowKey : "memory-model";
    await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(
          `/v1/memory/local-agent-settings/${encodeURIComponent(key)}`,
          apiOrigin
        ),
        init: {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            request.operation === "set" ? request.assignment : request.input
          )
        }
      }),
      1 * 1_024 * 1_024
    );
  };

  const resetLocalAiClientSetting = async (
    flowKey: Extract<LocalAiClientCommand, { operation: "reset" }>["flowKey"]
  ) => {
    await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(
          `/v1/memory/local-agent-settings/${encodeURIComponent(flowKey)}`,
          apiOrigin
        ),
        init: { method: "DELETE" }
      }),
      256 * 1_024
    );
  };

  const updatePersonalSessionPresentation = async (
    input: Extract<
      PersonalDesktopRequest,
      { operation: "personal.sessions.update_presentation" }
    >["input"]
  ) => {
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => ({
        url: new URL(
          `/v1/memory/graph/sessions/${encodeURIComponent(input.sessionId)}/presentation`,
          apiOrigin
        ),
        init: {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedVersion: input.expectedVersion,
            ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
            ...(input.displayMode === undefined
              ? {}
              : { displayMode: input.displayMode }),
            ...(input.snoozedUntil === undefined
              ? {}
              : { snoozedUntil: input.snoozedUntil })
          })
        }
      }),
      1 * 1_024 * 1_024
    );
    return personalDesktopSessionPresentationDataSchema.parse({
      presentation: payload.presentation
    });
  };

  const readLiveRecall = async (expectedScopeKey?: string, taskId?: string) => {
    let origin = "";
    const payload = await authenticatedPersonalMemoryRequest(
      ({ apiOrigin }) => {
        origin = apiOrigin;
        const url = new URL("/v1/memory/recall-activity/live", apiOrigin);
        if (taskId) url.searchParams.set("taskId", taskId);
        return { url, init: { method: "GET" }, pollTimeoutMs: 8_000 };
      },
      512 * 1024,
      expectedScopeKey,
      "response-only"
    );
    const data = liveRecallSchema.parse(payload);
    return { scope: v1OwnerScope(origin, data.ownerUserId), data };
  };

  const confirmReview = async (
    action: Extract<
      import("@koed-labs/shared").RecommendationInput,
      { action: "review" }
    >,
    expectedScopeKey: string
  ) => {
    // Do not retry a confirmation. Recheck the exact owner and origin
    // before handing the opaque approval to the registered local runtime.
    const { apiOrigin, apiToken } = await personalMemoryAccess();
    if (!isLoopbackHostname(new URL(apiOrigin).hostname))
      throw new PersonalMemoryBoundaryError("not_ready", false);
    const identity = await fetchPersonalMemoryWithToken(
      apiToken,
      new URL(personalIdentityPath, apiOrigin),
      { method: "GET" },
      65536
    );
    if (!identity.response.ok)
      throw new PersonalMemoryBoundaryError("not_ready", false);
    requirePersonalScope(
      expectedScopeKey,
      apiOrigin,
      objectValue(identity.payload.user)?.id
    );
    const receipt = recommendationResultSchema.parse(
      await callLocalRuntime("/v1/desktop/recommendations", {
        input: action,
        apiOrigin: new URL(apiOrigin).origin
      })
    );
    requirePersonalScope(expectedScopeKey, apiOrigin, receipt.ownerUserId);
    if (receipt.state !== "receipt" || receipt.projectId !== action.projectId)
      throw new PersonalMemoryBoundaryError("conflict", false);
    return receipt;
  };
  const dispatchPersonalMemory = (request: PersonalDesktopRequest) => {
    switch (request.operation) {
      case "personal.folders.local.list":
        return {
          folders: readAvailablePersonalFolders(
            resolveKoedHome(environment),
            environment
          )
        };
      case "personal.folders.local.prepare":
        return prepareLocalExecutionFolder(
          resolveKoedServerPaths(environment),
          request.input.localProjectId,
          environment
        ).then((folder) => ({ folder }));
      case "personal.projects.status":
        return repositoryReviewJson("/v1/personal/projects/reconciliation");
      case "personal.projects.sync":
        return projectCommands.manageMembershipSync(request.input);
      case "personal.sources.manage":
        return projectCommands.manageSourceContext(request.input);
      case "personal.folders.hints":
      case "personal.folders.hints.confirm": {
        const { expectedScopeKey, ...input } = request.input;
        const scopedCommands = createProjectCommands({
          ...projectCommandDeps,
          personalRequest: (path, init, scopeKey) =>
            repositoryReviewJson(path, init, expectedScopeKey ?? scopeKey)
        });
        return request.operation === "personal.folders.hints"
          ? scopedCommands.folderHints(input)
          : scopedCommands.confirmFolderHint(input);
      }
      case "personal.projects.manage":
        return projectCommands.manage(request.input);
      case "personal.projects.create":
        return projectCommands.create(request.input);
      case "personal.recall.overview": {
        const query = new URLSearchParams();
        for (const [key, value] of Object.entries(request.input)) {
          if (value !== undefined) query.set(key, String(value));
        }
        return authenticatedPersonalMemoryRequest(
          ({ apiOrigin }) => ({
            url: new URL(
              `/v1/memory/recall-activity/overview?${query}`,
              apiOrigin
            ),
            init: { method: "GET" }
          }),
          1 * 1_024 * 1_024
        ).then((payload) => recallActivityOverviewSchema.parse(payload));
      }
      case "personal.recall.detail":
        return authenticatedPersonalMemoryRequest(
          ({ apiOrigin }) => ({
            url: new URL(
              `/v1/memory/recall-activity/questions/${encodeURIComponent(request.input.questionId)}`,
              apiOrigin
            ),
            init: { method: "GET" }
          }),
          8 * 1_024 * 1_024
        ).then((payload) => recallActivityDetailSchema.parse(payload));
      case "personal.recommendations": {
        if (environment.KOED_RECOMMENDATIONS_PREVIEW !== "1")
          throw new Error("Recommendations unavailable.");
        const { expectedScopeKey, request: action } = request.input;
        if (action.action === "review") {
          return confirmReview(action, expectedScopeKey);
        }
        return authenticatedPersonalMemoryRequest(
          ({ apiOrigin }) => ({
            url: new URL("/v1/personal/recommendations", apiOrigin),
            init: {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(action)
            }
          }),
          64 * 1024,
          expectedScopeKey,
          true
        ).then((payload) => {
          const result = recommendationResultSchema.parse(payload);
          if (
            result.projectId !== action.projectId ||
            (result.state === "evidence" &&
              (action.action !== "evidence" ||
                result.id !== action.id ||
                result.version !== action.version))
          )
            throw new Error("Invalid recommendation scope.");
          return result;
        });
      }
      case "personal.recall.live":
        return readLiveRecall(
          request.input.expectedScopeKey,
          request.input.taskId
        ).then(({ data }) => data);
      case "personal.recall.list":
        return listRecallActivity(request.input);
      case "personal.ask.threads.list":
        return listPersonalAskThreads(request.input);
      case "personal.ask.thread.load":
        return loadPersonalAskThread(request.input);
      case "personal.ask.submit":
        return submitPersonalAsk(request.input);
      case "personal.notes.list":
        return listPersonalNotes(request.input);
      case "personal.notes.load":
        return loadPersonalNote(request.input);
      case "personal.notes.create":
        return createPersonalNote(request.input);
      case "personal.notes.rename":
        return renamePersonalNote(request.input);
      case "personal.notes.update":
        return updatePersonalNote(request.input);
      case "personal.projects.named.list":
        return request.input.catalogOnly
          ? loadNamedPersonalProjectCatalog(requestPersonalInventory)
          : listNamedPersonalProjects();
      case "personal.projects.list":
        return listPersonalProjects();
      case "personal.conversations.recent.list":
        return listRecentPersonalConversations(request.input);
      case "personal.conversations.recall":
        return authenticatedPersonalMemoryRequest(
          ({ apiOrigin }) => ({
            url: new URL("/v1/personal/conversations/recall", apiOrigin),
            init: {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(request.input)
            }
          }),
          8 * 1_024 * 1_024
        ).then((payload) =>
          personalDesktopConversationRecallDataSchema.parse(payload)
        );
      case "personal.projects.metadata.list":
        return localProjectMetadataData(environment);
      case "personal.events.load_page":
        return loadPersonalEventPage(request.input);
      case "personal.sessions.update_presentation":
        return updatePersonalSessionPresentation(request.input);
      case "personal.sessions.update_title":
        return updatePersonalSessionTitle(request.input);
      default: {
        const unreachable: never = request;
        throw new Error(`Unknown Personal operation: ${unreachable}`);
      }
    }
  };

  const personalMemory: PersonalMemoryDesktopHandler = async (value) => {
    const request = personalDesktopRequestSchema.parse(value);
    try {
      const data = await dispatchPersonalMemory(request);
      return personalDesktopResultSchema.parse({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: request.operation,
        ok: true,
        data
      });
    } catch (cause) {
      const boundaryError =
        cause instanceof PersonalMemoryBoundaryError
          ? cause
          : new PersonalMemoryBoundaryError(
              cause instanceof LocalApiRateLimitError
                ? "request_failed"
                : "invalid_response",
              cause instanceof LocalApiRateLimitError
            );
      const inventoryConflict =
        boundaryError.code === "conflict" &&
        (request.operation === "personal.projects.list" ||
          request.operation === "personal.projects.named.list");
      return personalDesktopResultSchema.parse({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: request.operation,
        ok: false,
        error: {
          code: boundaryError.code,
          message:
            cause instanceof LocalApiRateLimitError
              ? cause.message
              : inventoryConflict
                ? "The conversation list changed while refreshing. Try again."
                : boundaryError.code === "conflict" &&
                    request.operation === "personal.projects.sync"
                  ? "Project membership or its source changed. Review the current revisions again."
                  : boundaryError.code === "conflict" &&
                      request.operation === "personal.sources.manage"
                    ? "Source context or Project membership changed. Preview the correction again."
                    : boundaryError.code === "conflict" &&
                        request.operation === "personal.projects.manage"
                      ? "The Project changed. Reload it and try again."
                      : personalMemoryErrorMessage(boundaryError.code),
          retryable: inventoryConflict || boundaryError.retryable,
          ...(cause instanceof LocalApiRateLimitError && {
            retryAfterMs: cause.retryAfterSeconds * 1000
          })
        }
      });
    }
  };

  const subscribePersonalMemory = async (
    listener: (change: PersonalDesktopChange) => void,
    signal: AbortSignal
  ): Promise<void> => {
    while (!signal.aborted) {
      try {
        let access = await personalMemoryAccess();
        const requestStream = (current: typeof access) =>
          personalMemoryFetch(
            new URL("/v1/memory/graph/stream", current.apiOrigin),
            {
              method: "GET",
              redirect: "error",
              signal,
              headers: {
                accept: "text/event-stream",
                authorization: `Bearer ${current.apiToken}`
              }
            }
          );
        let response = await requestStream(access);
        if (response.status === 401) {
          await response.body?.cancel().catch(() => undefined);
          retainedPersonalApiToken = null;
          access = await personalMemoryAccess({
            refreshOrigin: true,
            refreshToken: true
          });
          response = await requestStream(access);
        }
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => undefined);
          throw new PersonalMemoryBoundaryError("request_failed", true);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          if (Buffer.byteLength(buffer, "utf8") > 1_048_576) {
            await reader.cancel().catch(() => undefined);
            throw new PersonalMemoryBoundaryError("invalid_response", true);
          }
          let boundary = buffer.indexOf("\n\n");
          while (boundary >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const change = personalMemoryChangeFromSseFrame(frame);
            if (change) listener(change);
            boundary = buffer.indexOf("\n\n");
          }
        }
      } catch {
        if (signal.aborted) break;
      }
      await waitForAbortOrDelay(signal, 1_500);
    }
  };

  // The live RPC fast path bypasses the stopped-authority queue. Apart from
  // status, these commands change state (doctor writes a verification receipt).
  let liveSupervisorMutations = 0;
  const uncertainSupervisorMutations = new WeakSet<ChildProcess>();
  const requestDesktopStatusRpc = async (
    action:
      | "status"
      | "doctor"
      | "setup-core"
      | "setup-codex"
      | "repair-codex"
      | "setup-claude"
      | "repair-claude"
      | "setup-pi"
      | "repair-pi"
      | "setup-antigravity"
      | "repair-antigravity"
      | `${"setup" | "repair"}-grok-build-${"cli" | "desktop" | "both"}`
      | AntigravityPreferenceAction,
    startup = false,
    mutation: { deferHistory?: true; replaceMcpEntryNamed?: string } = {}
  ): Promise<unknown> => {
    assertNotUpdating();
    if (!desktopSupervisorProcess || !desktopSupervisorNonce)
      return Promise.reject(
        new Error("Private Desktop supervisor is unavailable.")
      );
    const child = desktopSupervisorProcess;
    const mutates = action !== "status";
    if (mutates) liveSupervisorMutations++;
    try {
      return await requestSupervisor(
        { child, nonce: desktopSupervisorNonce },
        "status",
        action,
        { startup, ...mutation },
        action.startsWith("setup-") || action.startsWith("repair-")
          ? 330_000
          : statusCommandTimeoutMs
      );
    } catch (error) {
      // A timed-out/disconnected caller cannot attest the mutation ended.
      if (mutates && error instanceof DesktopSupervisorRequestInterruptedError)
        uncertainSupervisorMutations.add(child);
      throw error;
    } finally {
      if (mutates) liveSupervisorMutations--;
    }
  };
  type ManagedLifecycle = RuntimeLifecycleObservation & { owned: boolean };
  // Ownership comes from the live pin checked by the verified management
  // session; a healthy API alone never proves a supervisor is ours.
  const inspectManagedLifecycle = (
    session: PrivateSupervisorSession
  ): Promise<ManagedLifecycle> =>
    requestSupervisor<ManagedLifecycle>(
      session,
      "status",
      "lifecycle",
      { startup: false },
      statusCommandTimeoutMs
    );
  // Temporary authority startup and runtime start share the generation lock.
  let lifecycleOperationQueue = Promise.resolve();
  let pendingLifecycleOperations = 0;
  const withLifecycleOperation = async <T>(
    operation: () => Promise<T>,
    restoring = false
  ): Promise<T> => {
    if (!restoring) assertNotUpdating();
    pendingLifecycleOperations++;
    const previous = lifecycleOperationQueue;
    let release!: () => void;
    lifecycleOperationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      pendingLifecycleOperations--;
      release();
    }
  };
  const requestDesktopStatusRpcWithStoppedAuthorityUnlocked = async (
    action: "doctor" | "setup-core",
    startup = false,
    timeoutMs = action === "setup-core" ? 330_000 : 45_000
  ): Promise<unknown> => {
    if (desktopSupervisorProcess && desktopSupervisorNonce)
      return requestDesktopStatusRpc(action, startup);
    if (!createSupervisorInvocation)
      return runJson(
        action === "setup-core" ? ["setup", "core"] : ["doctor"],
        timeoutMs
      );

    const session = await openStoppedManagementSession();
    try {
      const live = await inspectManagedLifecycle(session);
      if (live.state !== "stopped" && !live.owned)
        return {
          ok: false,
          state: "needs_attention",
          error:
            "A running Koed supervisor is not owned by this Desktop manager. Stop it before using this Desktop setup operation."
        };
      return await requestSupervisor(
        session,
        "status",
        action,
        { startup },
        timeoutMs
      );
    } finally {
      session.child.kill("SIGTERM");
    }
  };
  const requestDesktopStatusRpcWithStoppedAuthority = (
    action: "doctor" | "setup-core",
    startup = false,
    timeoutMs = action === "setup-core" ? 330_000 : 45_000
  ): Promise<unknown> => {
    if (desktopSupervisorProcess && desktopSupervisorNonce)
      return requestDesktopStatusRpc(action, startup);
    return withLifecycleOperation(() =>
      requestDesktopStatusRpcWithStoppedAuthorityUnlocked(
        action,
        startup,
        timeoutMs
      )
    );
  };
  const drainSupervisorStderr = async (child: ChildProcess) => {
    const stream = child.stderr;
    if (!stream || stream.readableEnded || stream.destroyed) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        stream.off("close", finish);
        resolve();
      };
      const timer = setTimeout(finish, 250);
      stream.once("close", finish);
    });
  };
  const openStoppedManagementSession = async (
    mode:
      | "privacy-management"
      | "acceleration-management" = "privacy-management",
    updateInspection = false
  ) => {
    if (!updateInspection) assertNotUpdating();
    if (!createSupervisorInvocation || !packagedResourcesPath)
      throw new Error(
        "Trusted Desktop supervisor is unavailable for asset management."
      );
    const invocation = createSupervisorInvocation();
    const child = spawn(invocation.command, invocation.args, {
      cwd: repoRoot,
      env: invocation.env,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      detached: false
    });
    let stderr = "";
    const captureStderr = (chunk: Buffer | string) => {
      stderr = `${stderr}${String(chunk)}`.slice(-4_000);
    };
    child.stderr?.on("data", captureStderr);
    try {
      return await connectSupervisor(
        child,
        packagedResourcesPath,
        mode,
        desktopSupervisorManagementTimeoutMs
      );
    } catch (error) {
      await drainSupervisorStderr(child);
      if (error instanceof Error && stderr.trim()) {
        error.message = `${error.message}\n${stderr.trim()}`;
      }
      throw error;
    } finally {
      child.stderr?.off("data", captureStderr);
    }
  };
  let stoppedPrivacyOperation: PrivateSupervisorSession | null = null;
  const requestPrivacyRpcUnlocked = async <T>(
    action: string,
    args: Record<string, unknown> = {},
    onProgress?: (value: Record<string, unknown>) => void
  ): Promise<T> => {
    assertNotUpdating();
    if (desktopSupervisorProcess && desktopSupervisorNonce)
      return requestSupervisor<T>(
        { child: desktopSupervisorProcess, nonce: desktopSupervisorNonce },
        "privacy",
        action,
        args,
        action === "install" ? 3_600_000 : 600_000,
        onProgress
      );
    if (action === "cancel") {
      if (!stoppedPrivacyOperation) return { cancelled: false } as T;
      return requestSupervisor<T>(
        stoppedPrivacyOperation,
        "privacy",
        action,
        args
      );
    }
    const session = await openStoppedManagementSession();
    if (action === "install") {
      if (stoppedPrivacyOperation) {
        session.child.kill("SIGTERM");
        throw new Error("A Privacy installation is already active.");
      }
      stoppedPrivacyOperation = session;
    }
    try {
      return await requestSupervisor<T>(
        session,
        "privacy",
        action,
        args,
        action === "install" ? 3_600_000 : 600_000,
        onProgress
      );
    } finally {
      if (stoppedPrivacyOperation === session) stoppedPrivacyOperation = null;
      session.child.kill("SIGTERM");
    }
  };
  const queuedPrivacyInstalls = new Map<string, { cancelled: boolean }>();
  const requestPrivacyRpc = <T>(
    action: string,
    args: Record<string, unknown> = {},
    onProgress?: (value: Record<string, unknown>) => void
  ): Promise<T> => {
    const requestId =
      typeof args.requestId === "string" ? args.requestId : null;
    if (action === "cancel" && requestId) {
      const pending = queuedPrivacyInstalls.get(requestId);
      if (pending) pending.cancelled = true;
    }
    if (
      action === "cancel" ||
      (desktopSupervisorProcess && desktopSupervisorNonce)
    )
      return requestPrivacyRpcUnlocked<T>(action, args, onProgress);
    const pending =
      action === "install" && requestId ? { cancelled: false } : null;
    if (pending && requestId) queuedPrivacyInstalls.set(requestId, pending);
    return withLifecycleOperation(async () => {
      try {
        if (pending?.cancelled)
          throw new Error("Privacy Filter installation cancelled.");
        return await requestPrivacyRpcUnlocked<T>(action, args, onProgress);
      } finally {
        if (pending && requestId) queuedPrivacyInstalls.delete(requestId);
      }
    });
  };

  const adoptLiveInstance = async (
    live: ManagedLifecycle,
    generation: number
  ) => {
    const current = await runDesktopStatus(true);
    if (generation !== stopGeneration) return stoppedStartResult();
    const origin = hasHealthyApi(current)
      ? localPersonalMemoryOrigin(current)
      : null;
    if (origin) {
      retainedPersonalApiOrigin = origin;
      await provisionLocalAppCredential();
      if (generation !== stopGeneration) return stoppedStartResult();
    }
    return {
      ok: true,
      state: "starting",
      message: "Koed server is already starting or running.",
      adoptedPid: live.pid
    };
  };
  // Returns the live Desktop-owned instance, a refusal, or null when stopped.
  const inspectLiveInstance = async (
    updateInspection = false
  ): Promise<
    | ManagedLifecycle
    | { ok: false; state: "needs_attention"; error: string }
    | null
  > => {
    const session = await openStoppedManagementSession(
      "privacy-management",
      updateInspection
    );
    let live: ManagedLifecycle;
    try {
      live = await inspectManagedLifecycle(session);
    } finally {
      session.child.kill("SIGTERM");
    }
    if (live.state === "stopped") return null;
    if (live.owned) return live;
    return {
      ok: false,
      state: "needs_attention",
      error:
        live.owner === null || live.owner === undefined
          ? "A Koed supervisor is still starting and its owner is not verified yet. Try again shortly."
          : "A running Koed supervisor is not owned by this Desktop installation. Stop it before starting Desktop."
    };
  };

  const startDetachedSupervisor = (
    invocation: ReturnType<NonNullable<typeof createSupervisorInvocation>>
  ) => {
    const logs = lifecyclePaths.logsDir;
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    const logPath = resolve(logs, "supervisor.log");
    const log = openSync(
      logPath,
      fsConstants.O_APPEND |
        fsConstants.O_CREAT |
        fsConstants.O_WRONLY |
        fsConstants.O_NOFOLLOW |
        fsConstants.O_NONBLOCK,
      0o600
    );
    try {
      const stat = fstatSync(log);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1)
        throw new Error(
          "The Koed supervisor log is not a locally owned regular file."
        );
      return spawn(invocation.command, invocation.args, {
        cwd: repoRoot,
        env: { ...invocation.env, KOED_SERVER_SUPERVISOR_LOG_PATH: logPath },
        stdio: ["ignore", log, log, "ipc"],
        detached: true
      });
    } finally {
      closeSync(log);
    }
  };

  const requestDaemonStartUnlocked = async (
    generation: number,
    explicitStopAtStart: number,
    mode = runIntent().mode,
    restore?: { replacementId?: string }
  ) => {
    if (!restore) assertNotUpdating();
    if (createSupervisorInvocation && !desktopSupervisorProcess) {
      let live: Awaited<ReturnType<typeof inspectLiveInstance>>;
      try {
        live = await inspectLiveInstance(!!restore);
      } catch (error) {
        if (error instanceof DesktopSupervisorStartupError) {
          return explicitStopAtStart === explicitStopGeneration
            ? supervisorStartupFailureResult(error.message)
            : stoppedStartResult();
        }
        throw error;
      }
      if (generation !== stopGeneration) return stoppedStartResult();
      if (live) {
        if ("ok" in live) return live;
        // The internal restore path verifies readiness via private IPC after
        // this dispatch. The ordinary CLI status path is fenced during restore.
        if (restore) return { ok: true, adoptedPid: live.pid };
        return adoptLiveInstance(live, generation);
      }
    } else {
      const current = await runDesktopStatus(true);
      if (generation !== stopGeneration) return stoppedStartResult();
      if (hasHealthyApi(current)) {
        retainedPersonalApiOrigin = localPersonalMemoryOrigin(current);
        await provisionLocalAppCredential();
        return {
          ok: true,
          state: "starting",
          message: "Koed server is already starting or running."
        };
      }
    }

    if (
      (desktopSupervisorProcess && !desktopSupervisorProcess.killed) ||
      (serverProcess && !serverProcess.killed)
    ) {
      return {
        ok: true,
        state: "starting",
        message: "Koed server daemon is already starting."
      };
    }
    if (createSupervisorInvocation) {
      if (!packagedResourcesPath) {
        return {
          ok: false,
          state: "needs_attention",
          error: "Trusted Desktop resources path is unavailable."
        };
      }
      const invocation = createSupervisorInvocation();
      if (generation !== stopGeneration) return stoppedStartResult();
      const child =
        mode === "daemon"
          ? startDetachedSupervisor(invocation)
          : spawn(invocation.command, invocation.args, {
              cwd: repoRoot,
              env: invocation.env,
              stdio: ["ignore", "ignore", "pipe", "ipc"],
              detached: false
            });
      desktopSupervisorProcess = child;
      let supervisorStderr = "";
      child.stderr?.on("data", (chunk: Buffer | string) => {
        supervisorStderr = `${supervisorStderr}${String(chunk)}`.slice(-4_000);
      });
      try {
        const session = await connectSupervisor(
          child,
          packagedResourcesPath,
          mode === "daemon" ? "daemon" : "runtime",
          desktopSupervisorStartupTimeoutMs,
          restore?.replacementId
        );
        if (generation !== stopGeneration) return stoppedStartResult();
        if (desktopSupervisorProcess !== child)
          throw new Error("Desktop supervisor exited during startup.");
        desktopSupervisorNonce = session.nonce;
        if (mode === "daemon") detachedSupervisor = child;
        child.once("exit", () => {
          if (detachedSupervisor === child) detachedSupervisor = null;
          if (desktopSupervisorProcess === child) {
            desktopSupervisorProcess = null;
            desktopSupervisorNonce = null;
          }
        });
        return {
          ok: true,
          state: "starting",
          message: "Koed Desktop supervisor started.",
          startedPid: child.pid
        };
      } catch (error) {
        child.kill("SIGTERM");
        const startupFailure = error instanceof DesktopSupervisorStartupError;
        if (
          generation !== stopGeneration &&
          (!startupFailure || explicitStopAtStart !== explicitStopGeneration)
        ) {
          return stoppedStartResult();
        }
        desktopSupervisorProcess = null;
        desktopSupervisorNonce = null;
        // Losing a simultaneous start to a Desktop-owned supervisor is not a
        // failure: reconnect to the single winner instead of reporting an error.
        const winner = await inspectLiveInstance().catch(() => null);
        if (explicitStopAtStart !== explicitStopGeneration) {
          return stoppedStartResult();
        }
        if (generation !== stopGeneration && !startupFailure) {
          return stoppedStartResult();
        }
        if (winner && !("ok" in winner))
          return adoptLiveInstance(winner, generation);
        const message = `${error instanceof Error ? error.message : String(error)}${supervisorStderr.trim() ? `\n${supervisorStderr.trim()}` : ""}`;
        if (startupFailure) return supervisorStartupFailureResult(message);
        return { ok: false, state: "needs_attention", error: message };
      }
    }
    if (!existsSync(cliPath)) {
      return missingCliPayload();
    }

    const result = await runJson(["start", "--daemon"], 45_000);
    return generation === stopGeneration ? result : stoppedStartResult();
  };
  const requestDaemonStart = (
    generation = captureStartGeneration(),
    explicitStopAtStart = explicitStopGeneration
  ) => {
    if (acceleration.isRunning() || settingsRunning())
      return Promise.resolve({
        ok: false,
        error: "Wait for the processing change to finish before starting Koed."
      });
    return withLifecycleOperation(() =>
      requestDaemonStartUnlocked(generation, explicitStopAtStart)
    );
  };

  const start = async () => {
    const explicitStopAtStart = explicitStopGeneration;
    const generation = captureStartGeneration();
    const result = await requestDaemonStart(generation, explicitStopAtStart);
    if (generation !== stopGeneration) {
      return isSupervisorStartupFailureResult(result) &&
        explicitStopAtStart === explicitStopGeneration
        ? result
        : stoppedStartResult();
    }
    if (
      typeof result === "object" &&
      result !== null &&
      (result as { ok?: unknown }).ok === false
    ) {
      return result;
    }
    const ready = await pollUntilReady(90, generation);
    if (generation !== stopGeneration) return stoppedStartResult();
    if (resultOk(ready)) saveRunIntent({ ...runIntent(), stopped: false });
    await personalSyncStatusWithLanRelay().catch(() => undefined);
    return generation === stopGeneration ? ready : stoppedStartResult();
  };

  const resume = async () => {
    if (!update.open)
      return {
        ok: false,
        message: new UpdatePreparationError("installing").publicMessage
      };
    const replacement =
      persistentUpdateGate && updateInstallation
        ? persistentUpdateGate.replacement(lifecyclePaths, updateInstallation)
        : undefined;
    if (replacement) return resumeAfterReplacement(replacement);
    const adoptOnly = runIntent().stopped;
    if (adoptOnly && observeForUpdate().state !== "running")
      return stoppedStartResult();
    const verificationPath = resolve(
      resolveKoedHome(environment),
      "run",
      "last-verification.json"
    );
    if (!existsSync(verificationPath)) {
      return {
        ok: true,
        state: "not_configured",
        skipped: true,
        message: "Fresh Desktop setup has not been verified yet."
      };
    }
    const explicitStopAtStart = explicitStopGeneration;
    const generation = captureStartGeneration();
    try {
      // A later CLI start supersedes Stop only for this live, verified instance.
      // Never fall through to spawning if it exits during inspection.
      const result = adoptOnly
        ? await withLifecycleOperation(async () => {
            const live = await inspectLiveInstance();
            if (
              !live ||
              "ok" in live ||
              live.state !== "running" ||
              generation !== stopGeneration ||
              observeForUpdate().epoch !== live.epoch
            )
              return stoppedStartResult();
            return adoptLiveInstance(live, generation);
          })
        : await requestDaemonStart(generation, explicitStopAtStart);
      if (generation !== stopGeneration) {
        return isSupervisorStartupFailureResult(result) &&
          explicitStopAtStart === explicitStopGeneration
          ? result
          : stoppedStartResult();
      }
      if (
        typeof result === "object" &&
        result !== null &&
        (result as { ok?: unknown }).ok === false
      ) {
        return result;
      }
      const ready = await pollUntilReady(30, generation);
      if (generation !== stopGeneration) return stoppedStartResult();
      await personalSyncStatusWithLanRelay().catch(() => undefined);
      return generation === stopGeneration ? ready : stoppedStartResult();
    } catch (error) {
      return {
        ok: false,
        state: "needs_attention",
        message:
          error instanceof Error
            ? error.message
            : "Koed local services could not be resumed."
      };
    }
  };

  const connectTeamBackend = async (
    args?: Record<string, unknown>,
    options: { openBrowser?: boolean } = { openBrowser: true }
  ) => {
    const parsedUrl = validateTeamBackendUrl(args?.url);
    if (!parsedUrl.ok) {
      return { ok: false, error: parsedUrl.error };
    }
    const registerResult = await runJson(
      [
        "upstream",
        "register",
        "--url",
        parsedUrl.url,
        "--name",
        "Team Backend",
        "--profile",
        "team_self_hosted"
      ],
      45_000
    );
    if (!resultOk(registerResult)) {
      return registerResult;
    }
    const backendId = backendIdFromResult(registerResult);
    if (!backendId) {
      return {
        ok: false,
        error: "Upstream registration did not return a backend id."
      };
    }
    const refreshResult = await runJson(
      ["upstream", "refresh", "--id", backendId],
      45_000
    );
    if (!resultOk(refreshResult)) {
      return refreshResult;
    }
    const policyResult = await runJson(
      [
        "upstream",
        "policy",
        "--id",
        backendId,
        "--personal-collaboration",
        "enabled",
        "--team-workspace-read",
        "enabled",
        "--share-grant-management",
        "enabled",
        "--sync",
        "enabled",
        "--managed-execution",
        "enabled",
        "--admin",
        "enabled"
      ],
      45_000
    );
    if (!resultOk(policyResult)) {
      return policyResult;
    }
    const enrollResult = await runJson(
      ["upstream", "enroll", "start", "--id", backendId],
      60_000
    );
    if (!resultOk(enrollResult)) {
      return enrollResult;
    }
    if (resultState(enrollResult) === "exchanged") {
      return {
        ok: true,
        state: "exchanged",
        backendId,
        register: registerResult,
        refresh: refreshResult,
        policy: policyResult,
        enrollment: enrollResult,
        message: "Team Backend enrollment is connected."
      };
    }
    const activationUrl = browserActivationUrlFromResult(enrollResult);
    if (resultState(enrollResult) !== "pending" || !activationUrl) {
      return {
        ok: false,
        backendId,
        error:
          "Team Backend enrollment did not return a new pending browser approval challenge."
      };
    }
    if (options.openBrowser !== false) {
      try {
        void openExternal(activationUrl).catch(() => undefined);
      } catch {
        // The approval URL remains available when the platform cannot launch it.
      }
    }
    return {
      ok: true,
      backendId,
      activationUrl,
      browserOpenRequested: true,
      register: registerResult,
      refresh: refreshResult,
      policy: policyResult,
      enrollment: enrollResult,
      message:
        "Team Backend enrollment started. Complete approval in the browser."
    };
  };

  let setupCudaIntent: {
    configurationRevision: string;
    complete: boolean;
  } | null = null;
  let setupAbort: AbortController | null = null;
  let setupInspection: Promise<
    Record<DesktopSetupStageId, DesktopSetupCheck>
  > | null = null;
  const inspectSetupStages = () => {
    if (setupInspection) return setupInspection;
    setupInspection = Promise.all([
      runPackageStatusJson(),
      runRuntimeStatusJson(),
      runModelJson(),
      statusWithEnrollmentReconciliation()
    ])
      .then(
        ([packageStatus, runtimeStatus, modelStatus, statusValue]): Record<
          DesktopSetupStageId,
          DesktopSetupCheck
        > => {
          const status = objectValue(statusValue);
          const packageStatusComponent = packageComponent(
            objectValue(packageStatus),
            resolveServerPackageInstallPlan(environment, packagedResourcesPath)
          );
          const servicesComplete = setupServicesHealthy(status);
          const detectedAiClients = detectedSetupAiClients(status);
          const integrationComplete = setupIntegrationHealthy(status);
          const externalModels = usesExternalModels();
          const modelsComplete = externalModels
            ? setupExternalModelServicesHealthy(
                status,
                requiredModelKinds.some((kind) => kind === "privacy")
              )
            : resultState(modelStatus) === "installed";
          const verificationComplete = componentHealthy(
            status?.lastVerification
          );
          return {
            package: {
              complete: packageStatusComponent.state === "healthy",
              message:
                packageStatusComponent.state === "healthy"
                  ? "Koed package is ready."
                  : (packageStatusComponent.message ??
                    "Koed package needs attention.")
            },
            runtime: {
              complete:
                resultOk(runtimeStatus) &&
                ["installed", "outdated"].includes(
                  resultState(runtimeStatus) ?? ""
                ),
              message: ["installed", "outdated"].includes(
                resultState(runtimeStatus) ?? ""
              )
                ? "Local runtime is ready."
                : resultMessage(
                    runtimeStatus,
                    "Local runtime needs to be installed."
                  )
            },
            model: {
              complete: modelsComplete,
              message: externalModels
                ? modelsComplete
                  ? "Configured model services are ready."
                  : "Configured model services need attention."
                : modelsComplete
                  ? "Embedding and Privacy Filter models are verified."
                  : resultMessage(
                      modelStatus,
                      "Required local models need to be downloaded."
                    )
            },
            acceleration: {
              complete: !setupCudaIntent || setupCudaIntent.complete,
              message: setupCudaIntent?.complete
                ? "CUDA inference verification passed."
                : "CUDA requires installation and model inference verification."
            },
            services: {
              complete: servicesComplete,
              message: servicesComplete
                ? "Local services are running."
                : "Local services need to be started."
            },
            integration: {
              complete: integrationComplete,
              detectedAiClients: detectedAiClients.map(({ label }) => label),
              message: integrationComplete
                ? "Koed core runtime and MCP artifacts are ready."
                : "Koed core runtime and MCP artifacts need attention."
            },
            verification: {
              complete: verificationComplete,
              message: verificationComplete
                ? "Setup verification passed."
                : "Setup needs a final verification."
            }
          };
        }
      )
      .finally(() => {
        setupInspection = null;
      });
    return setupInspection;
  };

  const inspectSetupStage = async (
    stage: DesktopSetupStageId
  ): Promise<DesktopSetupCheck> => (await inspectSetupStages())[stage];

  const setupActionResult = (
    value: unknown,
    fallback: string
  ): DesktopSetupActionResult => ({
    ok: resultOk(value),
    message: resultMessage(value, fallback)
  });

  const runSetupStage = async (
    stage: DesktopSetupStageId,
    onProgress: (progress: {
      progressPhase?: ModelProgress["phase"];
      completedBytes: number | null;
      message: string;
      totalBytes: number | null;
    }) => void
  ): Promise<DesktopSetupActionResult> => {
    switch (stage) {
      case "package": {
        onProgress({
          completedBytes: null,
          message: "Preparing the Koed package…",
          totalBytes: null
        });
        return setupActionResult(
          await runPackageInstallJson({ operatorConsented: true }),
          "Koed package installation failed."
        );
      }
      case "runtime": {
        onProgress({
          completedBytes: null,
          message: "Installing local runtime dependencies…",
          totalBytes: null
        });
        return setupActionResult(
          await runRuntimeInstallJson(
            { operatorConsented: true },
            (progress) =>
              onProgress({
                ...progress,
                progressPhase:
                  progress.phase === "downloading" ? "downloading" : "verifying"
              }),
            setupAbort?.signal
          ),
          "Local runtime installation failed."
        );
      }
      case "model": {
        if (usesExternalModels()) {
          // External embedding readiness is reported by the local API.
          // Start that API before asking it to validate Operator-managed models.
          const ready = setupExternalModelServicesHealthy(
            await start(),
            requiredModelKinds.some((kind) => kind === "privacy")
          );
          return {
            ok: ready,
            message: ready
              ? "Configured model services are ready."
              : "Configure the required external model services before continuing."
          };
        }
        onProgress({
          completedBytes: null,
          message: "Installing required local models…",
          totalBytes: null
        });
        return setupActionResult(
          await runModelInstallJson((progress) =>
            onProgress({
              completedBytes: progress.completedBytes,
              totalBytes: progress.totalBytes,
              progressPhase: progress.phase,
              message:
                progress.phase === "downloading"
                  ? "Downloading memory models…"
                  : "Checking the download…"
            })
          ),
          "Required local model installation failed."
        );
      }
      case "acceleration": {
        const intent = setupCudaIntent;
        if (!intent)
          return { ok: true, message: "No CUDA installation requested." };
        const fresh = await acceleration.inspect(true);
        if (
          !fresh.snapshot ||
          fresh.snapshot.configurationRevision !== intent.configurationRevision
        )
          return {
            ok: false,
            message:
              "Processing configuration changed during setup. Review your device choice before retrying."
          };
        const unsubscribe = acceleration.subscribe(({ operation }) => {
          if (operation)
            onProgress({
              message: operation.message,
              completedBytes: operation.completedBytes,
              totalBytes: operation.totalBytes,
              progressPhase:
                operation.phase === "downloading" ? "downloading" : "verifying"
            });
        });
        try {
          await acceleration.applyForSetup({
            preference: "auto",
            installCuda: true,
            expectedRevision: fresh.snapshot.revision
          });
          const result = await acceleration.wait();
          if (result.operation?.state !== "complete")
            return {
              ok: false,
              message:
                result.operation?.message ?? "CUDA setup did not complete."
            };
          intent.complete = true;
          return {
            ok: true,
            message: "CUDA runtime and model inference verified."
          };
        } finally {
          unsubscribe();
        }
      }
      case "services": {
        onProgress({
          completedBytes: null,
          message: "Starting local services…",
          totalBytes: null
        });
        const result = await start();
        return {
          ok: setupServicesHealthy(result),
          message: setupServicesHealthy(result)
            ? "Local services are running."
            : resultMessage(result, "Local services could not be started.")
        };
      }
      case "integration": {
        onProgress({
          completedBytes: null,
          message: "Preparing Koed core integration artifacts…",
          totalBytes: null
        });
        return setupActionResult(
          await requestDesktopStatusRpcWithStoppedAuthority("setup-core"),
          "Koed core setup failed."
        );
      }
      case "verification": {
        onProgress({
          completedBytes: null,
          message: "Running final verification…",
          totalBytes: null
        });
        return setupActionResult(
          await requestDesktopStatusRpcWithStoppedAuthority(
            "doctor",
            false,
            90_000
          ),
          "Setup verification failed."
        );
      }
    }
  };

  const setupWorkflow = createDesktopSetupWorkflow({
    receipt: createOperationReceipt(
      resolve(
        resolveKoedHome(environment),
        "cache",
        "desktop-setup-operation.json"
      )
    ),
    stageIds: () =>
      setupCudaIntent
        ? [
            ...desktopSetupStageIds.slice(0, 3),
            "acceleration",
            ...desktopSetupStageIds.slice(3)
          ]
        : desktopSetupStageIds,
    inspectStage: inspectSetupStage,
    runStage: runSetupStage
  });

  const closeDesktopServices = async () => {
    for (const connection of managedTerminalConnections.values()) {
      connection.intentionalClose = true;
      connection.socket.close(1001, "Koed stopping");
    }
    managedTerminalConnections.clear();
    await collaborationTransport.stop();
    if (personalDevicePairingServer) {
      await personalDevicePairingServer.close();
      personalDevicePairingServer = null;
      writePersonalDevicePeerEndpoint(environment, null);
    } else if (environment.KOED_HOME?.trim()) {
      writePersonalDevicePeerEndpoint(environment, null);
    }
  };

  const stopRuntime = async (explicit: boolean) => {
    stopGeneration += 1;
    if (explicit) {
      explicitStopGeneration += 1;
      acceleration.supersede();
      setupAbort?.abort();
    }
    await closeDesktopServices();
    if (desktopSupervisorProcess && !desktopSupervisorProcess.killed) {
      const child = desktopSupervisorProcess;
      if (child.connected) child.send({ type: "koed.desktop.supervisor.stop" });
      else child.kill("SIGTERM");
      let exited = false;
      await new Promise<void>((resolveExit) => {
        const timeout = setTimeout(() => {
          child.kill("SIGTERM");
          resolveExit();
        }, 30_000);
        child.once("exit", () => {
          exited = true;
          clearTimeout(timeout);
          resolveExit();
        });
      });
      if (desktopSupervisorProcess === child) {
        desktopSupervisorProcess = null;
        desktopSupervisorNonce = null;
      }
      if (!exited)
        return {
          ok: false,
          state: "needs_attention",
          error:
            "Koed Desktop supervisor did not exit after stop was requested."
        };
      return {
        ok: true,
        state: "stopped",
        message: "Koed Desktop supervisor stopped."
      };
    }
    // Include the supervisor's graceful shutdown window before CLI fallback.
    const result = await runJson(["stop"], 90_000);
    if (serverProcess && !serverProcess.killed) serverProcess.kill("SIGTERM");
    serverProcess = null;
    return result;
  };

  let pendingStops = 0;
  const stop = async () => {
    const action = update.stopAction;
    if (action !== "ordinary") {
      // Join the update's linked stop, or cancel an in-flight source restore.
      saveRunIntent({ ...runIntent(), stopped: true });
      if (action === "join") return { ok: true, state: "stopping" };
      stopGeneration++;
      explicitStopGeneration++;
      return withLifecycleOperation(async () => {
        if (!desktopSupervisorProcess && observeForUpdate().state === "stopped")
          return { ok: true, state: "stopped" };
        return stopRuntime(true);
      }, true);
    }
    assertNotUpdating();
    pendingStops++;
    try {
      const result = await stopRuntime(true);
      if (resultOk(result)) saveRunIntent({ ...runIntent(), stopped: true });
      return result;
    } finally {
      pendingStops--;
    }
  };

  // Packaged Desktop only owns the supervisor it spawned. An instance it
  // adopted (for example one started by the installed CLI) outlives Desktop.
  const shutdown = async () => {
    if (update.quitDuringRecovery()) {
      lifecycle.stop();
      return { ok: true, state: "stopping" };
    }
    assertNotUpdating();
    stopGeneration += 1;
    explicitStopGeneration += 1;
    lifecycle.stop();
    accelerationSession?.child.kill("SIGTERM");
    accelerationSession = null;
    if (
      createSupervisorInvocation &&
      (!desktopSupervisorProcess ||
        desktopSupervisorProcess === detachedSupervisor)
    ) {
      await closeDesktopServices();
      const daemon = detachedSupervisor;
      if (daemon?.connected) daemon.disconnect();
      daemon?.unref();
      return {
        ok: true,
        state: "detached",
        message:
          "Koed Desktop closed; the running Koed instance was left running."
      };
    }
    return stopRuntime(false);
  };

  const hardwareAccelerationEnvironment = (): NodeJS.ProcessEnv => ({
    ...loadRepoEnv(repoRoot, environment),
    ...environment
  });

  const hardwareAccelerationManagedByEnvironment = (): boolean => {
    const effectiveEnvironment = hardwareAccelerationEnvironment();
    return Boolean(
      effectiveEnvironment.KOED_HARDWARE_ACCELERATION?.trim() ||
      effectiveEnvironment.KOED_EMBEDDING_ACCELERATION?.trim() ||
      effectiveEnvironment.PRIVACY_RUNTIME_PROVIDER?.trim()
    );
  };

  const hardwareAccelerationState =
    async (): Promise<HardwareAccelerationState> => {
      const effectiveEnvironment = hardwareAccelerationEnvironment();
      const config = resolveKoedServerConfig(
        resolveKoedServerPaths(environment),
        effectiveEnvironment
      );
      const explicitEmbeddingPolicy =
        effectiveEnvironment.KOED_EMBEDDING_ACCELERATION?.trim() || undefined;
      const explicitPrivacyPolicy =
        effectiveEnvironment.PRIVACY_RUNTIME_PROVIDER?.trim() || undefined;
      const embeddingPolicy =
        explicitEmbeddingPolicy ?? config.hardwareAcceleration;
      const privacyPolicy =
        explicitPrivacyPolicy ?? config.hardwareAcceleration;
      return {
        enabled: embeddingPolicy !== "cpu" || privacyPolicy !== "cpu",
        managedByEnvironment: hardwareAccelerationManagedByEnvironment()
      };
    };

  // Keep stopped authority alive so inspection does not rehash native payloads
  // and reverify the entire Desktop bundle on every Settings poll. All requests
  // here run under the same manager lifecycle queue as start and mutations.
  let accelerationSession: PrivateSupervisorSession | null = null;
  let accelerationSessionPending: Promise<PrivateSupervisorSession> | null =
    null;
  const sourceAcceleration = createSupervisorInvocation
    ? null
    : createAccelerationManagement({
        paths: { ...resolveKoedServerPaths(environment), repoRoot },
        environment: () => environment
      });
  const accelerationRpcSession =
    async (): Promise<PrivateSupervisorSession> => {
      if (desktopSupervisorProcess?.connected && desktopSupervisorNonce)
        return {
          child: desktopSupervisorProcess,
          nonce: desktopSupervisorNonce
        };
      if (accelerationSession?.child.connected) return accelerationSession;
      accelerationSessionPending ??= openStoppedManagementSession(
        "acceleration-management"
      )
        .then((session) => {
          accelerationSession = session;
          return session;
        })
        .finally(() => {
          accelerationSessionPending = null;
        });
      return accelerationSessionPending;
    };
  const accelerationRpc = async (
    action: "inspect" | "save",
    args: Record<string, unknown>
  ): Promise<AccelerationSnapshot> => {
    if (sourceAcceleration)
      return action === "inspect"
        ? sourceAcceleration.inspect(args.refresh === true)
        : sourceAcceleration.save(args);
    return requestSupervisor<AccelerationSnapshot>(
      await accelerationRpcSession(),
      "acceleration",
      action,
      args,
      120_000
    );
  };
  const installAccelerationRuntime = async (
    mode: "core" | "cuda" | "switch-cpu" | "switch-mlx" | "switch-embedding",
    expectedRevision: string,
    signal: AbortSignal,
    onProgress: (progress: AccelerationInstallProgress) => void,
    confirmMlxSwitch?: string,
    confirmEmbeddingSwitch?: SwitchConsent
  ): Promise<AccelerationInstallResult> => {
    const request = {
      mode,
      expectedRevision,
      ...(confirmEmbeddingSwitch ? { confirmEmbeddingSwitch } : {}),
      ...(confirmMlxSwitch ? { confirmMlxSwitch } : {})
    };
    if (sourceAcceleration)
      return sourceAcceleration.install(request, signal, onProgress);
    const session = await accelerationRpcSession();
    signal.throwIfAborted();
    const requestId = randomUUID();
    const cancel = () => {
      void requestSupervisor(session, "acceleration", "cancel", {
        targetRequestId: requestId
      }).catch(() => undefined);
    };
    const task = requestSupervisor<AccelerationInstallResult>(
      session,
      "acceleration",
      "install",
      { ...request, requestId },
      null,
      (event) => {
        const progress = accelerationInstallProgressSchema.safeParse(
          event.progress
        );
        if (progress.success) onProgress(progress.data);
      }
    );
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      return await task;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  };
  let nativeMutationActive = false;
  let setupPreparing = false;
  const beginNativeMutation = () => {
    assertNotUpdating();
    if (
      nativeMutationActive ||
      setupPreparing ||
      acceleration.isRunning() ||
      settingsRunning() ||
      setupWorkflow.isRunning()
    )
      throw new Error(
        "Another setup or processing operation is running. Wait for it to finish before changing native assets."
      );
    nativeMutationActive = true;
    return () => {
      nativeMutationActive = false;
    };
  };
  const withNativeMutation = async <T>(run: () => Promise<T>): Promise<T> => {
    const release = beginNativeMutation();
    try {
      return await run();
    } finally {
      release();
    }
  };
  const acceleration = createAccelerationController({
    receipt: createOperationReceipt(
      resolve(
        resolveKoedHome(environment),
        "cache",
        "desktop-acceleration-operation.json"
      )
    ),
    inspect: (refresh) => accelerationRpc("inspect", { refresh }),
    save: (choice) => accelerationRpc("save", choice),
    previewSwitch: async (target) =>
      sourceAcceleration
        ? sourceAcceleration.previewSwitch(target)
        : requestSupervisor<SwitchPreview>(
            await accelerationRpcSession(),
            "acceleration",
            "preview-switch",
            { target },
            120_000
          ),
    switchEmbedding: (consent, revision, signal, progress) =>
      installAccelerationRuntime(
        "switch-embedding",
        revision,
        signal,
        progress,
        undefined,
        consent
      ),
    switchMlx: (plan, revision, signal, progress) =>
      installAccelerationRuntime(
        "switch-mlx",
        revision,
        signal,
        progress,
        plan
      ),
    switchCpu: (revision, signal, progress) =>
      installAccelerationRuntime("switch-cpu", revision, signal, progress),
    install: (revision, signal, progress) =>
      installAccelerationRuntime("cuda", revision, signal, progress),
    exclusive: withLifecycleOperation,
    observe: () => observeRuntimeLifecycle(resolveKoedServerPaths(environment)),
    explicitStopGeneration: () => explicitStopGeneration,
    assertAvailable: (origin) => {
      assertNotUpdating();
      if (
        settingsRunning() ||
        nativeMutationActive ||
        (setupPreparing && origin !== "setup") ||
        (setupWorkflow.isRunning() && origin !== "setup") ||
        stoppedPrivacyOperation ||
        queuedPrivacyInstalls.size
      )
        throw new Error(
          "Wait for the current setup or Privacy installation to finish before changing processing."
        );
    },
    stop: async () => {
      const result = await stopRuntime(false);
      if (!resultOk(result))
        throw new Error(
          resultMessage(
            result,
            "Koed did not stop. Processing was not changed."
          )
        );
    },
    start: async () => {
      const generation = captureStartGeneration();
      const result = await requestDaemonStartUnlocked(
        generation,
        explicitStopGeneration
      );
      if (!resultOk(result))
        throw new Error(
          resultMessage(
            result,
            "Koed could not restart. Check service status or choose CPU recovery."
          )
        );
      const ready = await pollUntilReady(60, generation);
      if (!resultOk(ready))
        throw new Error(
          resultMessage(
            ready,
            "Koed did not become ready. Check service status or choose CPU recovery."
          )
        );
    }
  });
  const settingsRunning = (): boolean =>
    performance.isRunning() || history.isRunning();
  function runtimeSettings<
    S extends RuntimeSettingsSnapshot,
    C extends { expectedRevision: string; expectedRuntimeEpoch?: string }
  >(
    section: "Performance" | "History",
    create: (options: Parameters<typeof createHistoryManagement>[0]) => {
      inspect: () => Promise<S>;
      save: (choice: unknown) => Promise<S>;
    },
    otherRunning: () => boolean
  ) {
    const channel = section === "History" ? "history" : "performance";
    const source = createSupervisorInvocation
      ? null
      : create({
          paths: { ...resolveKoedServerPaths(environment), repoRoot },
          environment: () => environment
        });
    const rpc = async (
      action: "inspect" | "save",
      args: Record<string, unknown> = {}
    ): Promise<S> => {
      if (source)
        return action === "inspect" ? source.inspect() : source.save(args);
      return requestSupervisor<S>(
        await accelerationRpcSession(),
        channel,
        action,
        args
      );
    };
    return createRuntimeSettingsController<S, C>(section, {
      receipt: createOperationReceipt(
        resolve(
          resolveKoedHome(environment),
          "cache",
          `desktop-${channel}-operation.json`
        )
      ),
      inspect: () => rpc("inspect"),
      save: ({ expectedRuntimeEpoch: _epoch, ...choice }) =>
        rpc("save", choice),
      exclusive: withLifecycleOperation,
      observe: () =>
        observeRuntimeLifecycle(resolveKoedServerPaths(environment)),
      explicitStopGeneration: () => explicitStopGeneration,
      assertAvailable: () => {
        assertNotUpdating();
        if (
          otherRunning() ||
          acceleration.isRunning() ||
          nativeMutationActive ||
          setupPreparing ||
          setupWorkflow.isRunning() ||
          stoppedPrivacyOperation ||
          queuedPrivacyInstalls.size
        )
          throw new Error(
            `Wait for the current setup or service operation to finish before changing ${channel}.`
          );
      },
      stop: async () => {
        const result = await stopRuntime(false);
        if (!resultOk(result))
          throw new Error(
            resultMessage(
              result,
              `Local services did not stop. ${section} settings were not saved.`
            )
          );
      },
      start: async () => {
        const generation = captureStartGeneration();
        const result = await requestDaemonStartUnlocked(
          generation,
          explicitStopGeneration
        );
        if (!resultOk(result))
          throw new Error(
            resultMessage(
              result,
              "Local services could not restart. Check service status."
            )
          );
        const ready = await pollUntilReady(60, generation);
        if (!resultOk(ready))
          throw new Error(
            resultMessage(
              ready,
              "Local services are not ready. Check service status."
            )
          );
      }
    });
  }
  const performance = runtimeSettings<PerformanceSnapshot, PerformanceChoice>(
    "Performance",
    createPerformanceManagement,
    (): boolean => history.isRunning()
  );
  const history = runtimeSettings<HistorySnapshot, HistoryChoice>(
    "History",
    createHistoryManagement,
    (): boolean => performance.isRunning()
  );
  const setHardwareAcceleration = async (
    enabled: boolean
  ): Promise<HardwareAccelerationState> => {
    if (hardwareAccelerationManagedByEnvironment())
      throw new Error(
        "Hardware acceleration is managed by the Operator environment."
      );
    const current = await acceleration.inspect(true);
    if (!current.snapshot)
      throw new Error("Acceleration status is unavailable.");
    await acceleration.apply({
      preference: enabled ? "auto" : "cpu",
      installCuda: false,
      expectedRevision: current.snapshot.revision
    });
    const result = await acceleration.wait();
    if (result.operation?.state !== "complete")
      throw new Error(
        result.operation?.message ?? "Processing preference could not be saved."
      );
    return hardwareAccelerationState();
  };

  const runPrivateAiClientAction = (
    action: Parameters<typeof requestDesktopStatusRpc>[0],
    mutation: Parameters<typeof requestDesktopStatusRpc>[2] = {}
  ): Promise<unknown> =>
    desktopSupervisorNonce
      ? requestDesktopStatusRpc(action, false, mutation)
      : withLifecycleOperation(async () => {
          if (desktopSupervisorNonce)
            return requestDesktopStatusRpc(action, false, mutation);
          const session = await openStoppedManagementSession();
          try {
            return await requestSupervisor(
              session,
              "status",
              action,
              {
                startup: false,
                ...mutation
              },
              330_000
            );
          } finally {
            session.child.kill("SIGTERM");
          }
        });

  // Keep profile paths, hook commands and CLI arguments out of the renderer.
  const runGrokBuild = (
    operation: "enable" | "disable" | "check" | "setup" | "repair" | "remove",
    args?: Record<string, unknown>
  ) => {
    if (operation === "check") return runJson(["check", "grok-build"], 90_000);
    const installation = args?.installation;
    if (
      args?.operatorConsented !== true ||
      (installation !== "cli" &&
        installation !== "desktop" &&
        installation !== "both")
    )
      throw new Error("Choose a Grok Build installation and confirm access.");
    if (
      createSupervisorInvocation &&
      (operation === "setup" || operation === "repair")
    )
      return runPrivateAiClientAction(
        `${operation}-grok-build-${installation}`,
        args.deferHistory === true ? { deferHistory: true } : {}
      );
    const flags =
      installation === "both" ? ["--cli", "--desktop"] : ["--" + installation];
    if (operation === "enable" || operation === "disable")
      return runJson(
        [
          "setup",
          "grok-build",
          ...flags,
          operation === "enable" ? "--import-history" : "--without-history"
        ],
        120_000
      );
    return runJson(
      [operation, "grok-build", ...flags],
      120_000,
      undefined,
      args.deferHistory === true
    );
  };

  const runAntigravityPreference = async (
    action: AntigravityPreferenceAction
  ) => {
    const result = createSupervisorInvocation
      ? await runPrivateAiClientAction(action)
      : changeAntigravityPreference(
          resolveKoedHome(environment),
          action,
          environment
        );
    if (!resultOk(result))
      throw new Error(
        resultMessage(result, "The Antigravity setting could not be updated.")
      );
    pendingStatus = null;
    if (action.endsWith("memory-profile"))
      await refreshLocalAiRuntime({
        fetch: personalMemoryFetch,
        koedHome: resolveKoedHome(environment),
        driverId: "antigravity"
      }).catch(() => undefined);
    pendingStatus = null;
    return result;
  };

  const runMutatingAiClient = async (
    client: "Codex" | "Claude Code" | "Pi" | "Antigravity",
    args: [
      "setup" | "repair" | "remove",
      "codex" | "claude" | "pi" | "antigravity"
    ],
    deferHistory = false,
    replaceMcpEntryNamed?: string
  ) => {
    let result: unknown;
    if (createSupervisorInvocation && args[0] !== "remove") {
      const action = `${args[0]}-${args[1]}` as
        | "setup-codex"
        | "repair-codex"
        | "setup-claude"
        | "repair-claude"
        | "setup-pi"
        | "repair-pi"
        | "setup-antigravity"
        | "repair-antigravity";
      result = await runPrivateAiClientAction(action, {
        ...(deferHistory ? { deferHistory: true } : {}),
        ...(replaceMcpEntryNamed ? { replaceMcpEntryNamed } : {})
      });
    } else
      result = await runJson(
        args,
        120_000,
        undefined,
        deferHistory,
        replaceMcpEntryNamed
      );
    if (!resultOk(result)) {
      throw new Error(
        resultMessage(result, `${client} integration operation failed.`)
      );
    }
    pendingStatus = null;
    if (args[0] === "remove" && args[1] !== "antigravity") return result;
    try {
      const capabilityRefresh = await refreshLocalAiRuntime({
        fetch: personalMemoryFetch,
        koedHome: resolveKoedHome(environment),
        driverId: args[1]
      });
      return { ...(objectValue(result) ?? {}), capabilityRefresh };
    } catch {
      return {
        ...(objectValue(result) ?? {}),
        capabilityRefresh: {
          refreshed: false,
          refreshError:
            "Capability refresh could not be completed; refresh after AI Client authentication."
        }
      };
    } finally {
      // Do not reuse a read collected while capability publication was pending.
      pendingStatus = null;
    }
  };

  const runAiClientCheck = async (
    client: "Codex" | "Claude Code" | "Pi" | "Antigravity",
    args: ["check", "codex" | "claude" | "pi" | "antigravity"]
  ) => {
    const refreshStartedAt = new Date().toISOString();
    let capabilitiesRefreshed = false;
    let refreshError: string | null;
    try {
      const refreshResult = await refreshLocalAiRuntime({
        fetch: personalMemoryFetch,
        koedHome: resolveKoedHome(environment),
        driverId: args[1]
      });
      capabilitiesRefreshed = refreshResult.refreshed;
      refreshError = refreshResult.refreshError;
    } catch (error) {
      if (error instanceof RemoteRequestTimeoutError) {
        refreshError =
          "Capability refresh timed out. Discovery may still be running; try again shortly.";
      } else {
        refreshError =
          "Koed could not refresh AI Client capabilities. Check that the local runtime is running, then try again.";
      }
    }
    if (!capabilitiesRefreshed && !refreshError) {
      refreshError =
        "Koed could not confirm that AI Client capability discovery completed. Try again shortly.";
    }
    if (refreshError && args[1] !== "antigravity") {
      return {
        ok: false,
        client: args[1],
        state: "needs_attention",
        message: refreshError,
        capabilityRefresh: { refreshed: false, refreshError }
      };
    }
    const result = await runJson(
      [
        ...args,
        "--include-status",
        ...(capabilitiesRefreshed
          ? ["--capabilities-refreshed-since", refreshStartedAt]
          : [])
      ],
      90_000
    );
    const check = objectValue(result);
    const readiness = objectValue(check?.readiness);
    const profile = objectValue(readiness?.profile);
    const configuredAuthenticationRequired =
      check?.state === "needs_attention" &&
      readiness?.driverId === args[1] &&
      profile?.configured === true &&
      profile?.state === "needs_attention" &&
      (readiness?.authentication === "unauthenticated" ||
        readiness?.authentication === "unknown");
    const hasCollectedCheckStatus =
      check?.client === args[1] &&
      readiness?.driverId === args[1] &&
      isRenderableKoedServerStatus(check?.status);
    if (
      !resultOk(result) &&
      !configuredAuthenticationRequired &&
      !hasCollectedCheckStatus
    ) {
      throw new Error(
        resultMessage(result, `${client} integration check failed.`)
      );
    }
    if (isRenderableKoedServerStatus(check?.status)) {
      scheduleEnrollmentReconciliation(check.status);
      return {
        ...check,
        status: withPackageComponent(
          check.status,
          (await runPackageStatusJson()) as ServerPackageStatusPayload | null
        )
      };
    }
    return result;
  };

  const createDesktopPairingInvitation = async (
    args?: Record<string, unknown>
  ) => {
    const pairingArgs = optionalExactDesktopArgs(args, "groupId");
    const requestedGroupId =
      typeof pairingArgs.groupId === "string" ? pairingArgs.groupId.trim() : "";
    if (requestedGroupId && !/^[\x21-\x7e]{1,240}$/.test(requestedGroupId)) {
      throw new Error("Personal Device Group is invalid.");
    }
    const current = requestedGroupId ? null : await runPersonalSync(["status"]);
    const groups =
      current && Array.isArray(current.groups) ? current.groups : [];
    const groupId =
      requestedGroupId ||
      (groups.length === 1 &&
      groups[0] &&
      typeof groups[0] === "object" &&
      !Array.isArray(groups[0]) &&
      typeof (groups[0] as { group_id?: unknown }).group_id === "string"
        ? ((groups[0] as { group_id: string }).group_id ?? "")
        : "");
    if (!groupId) {
      return {
        ok: false,
        state: "not_configured",
        error:
          "Set up Personal Device Sync on this device before pairing another device."
      };
    }
    const status = current ?? (await runPersonalSync(["status"]));
    const invitationGroupIds = Array.isArray(
      status.pairing_invitation_group_ids
    )
      ? status.pairing_invitation_group_ids.filter(
          (candidate): candidate is string => typeof candidate === "string"
        )
      : [];
    if (!invitationGroupIds.includes(groupId)) {
      return {
        ok: false,
        state: "authority_host_required",
        error:
          "Create the pairing link on the device that originally set up this Personal Device Group."
      };
    }
    const created = await runPersonalSync([
      "invite",
      "create",
      "--group-id",
      groupId
    ]);
    if (
      !created.invitation ||
      typeof created.invitation !== "object" ||
      Array.isArray(created.invitation)
    ) {
      throw new Error("Koed could not create a pairing invitation.");
    }
    const invitation = created.invitation as Record<string, unknown>;
    const authority = invitation.authority;
    if (
      !authority ||
      typeof authority !== "object" ||
      Array.isArray(authority)
    ) {
      throw new Error("Koed created an invalid pairing invitation.");
    }
    const server = await ensurePersonalDevicePairingServer();
    const view = server.createInvitation({
      group_id: String(invitation.group_id ?? ""),
      challenge_id: String(invitation.challenge_id ?? ""),
      challenge: String(invitation.challenge ?? ""),
      expires_at: String(invitation.expires_at ?? ""),
      browser_subject_id: String(invitation.browser_subject_id ?? ""),
      browser_deployment_id: String(invitation.browser_deployment_id ?? ""),
      authority: {
        key_id: String((authority as Record<string, unknown>).key_id ?? ""),
        public_key: String(
          (authority as Record<string, unknown>).public_key ?? ""
        )
      }
    });
    return { ok: true, state: view.state, pairing: view };
  };
  const deviceReviews = new Map<
    string,
    { link: string; label: string; expiresAt: string }
  >();

  const privacyInstall = createPrivacyInstallBridge({
    beginMutation: beginNativeMutation,
    productVersion,
    ...(!createSupervisorInvocation
      ? {
          unavailableStatus: {
            available: false,
            state: "unavailable" as const,
            reason: "packaged_app_required" as const,
            message:
              "Install Privacy Filter from a packaged Koed app. Installation is not available when running Koed from source."
          }
        }
      : {}),
    requestPrivacyRpc,
    stop,
    requestDaemonStart,
    pollUntilReady,
    canStartServices: async () => {
      const [runtime, embedding] = await Promise.all([
        runRuntimeStatusJson(),
        runJson(["models", "status", "--kind", "embedding"], 60_000)
      ]);
      return (
        resultOk(runtime) &&
        ["installed", "outdated"].includes(resultState(runtime) ?? "") &&
        resultState(embedding) === "installed"
      );
    },
    activatePrivacyGeneration: (id, expected) =>
      activatePrivacyGeneration(id, expected)
  });

  const activatePrivacyGeneration = async (
    generationId: string,
    expectedCurrentGeneration: string | null
  ): Promise<void> =>
    withLifecycleOperation(async () => {
      const session = await openStoppedManagementSession();
      try {
        await requestSupervisor(
          session,
          "privacy",
          "activate",
          { generationId, expectedCurrentGeneration },
          30_000
        );
      } finally {
        session.child.kill("SIGTERM");
      }
    });

  let managedRequests = 0;
  const withManagedRequest = async <T>(run: () => Promise<T>) => {
    assertNotUpdating();
    managedRequests++;
    try {
      return await run();
    } finally {
      managedRequests--;
    }
  };
  const observeForUpdate = () =>
    observeLifecycle?.() ?? observeRuntimeLifecycle(lifecyclePaths);
  const verifyStoppedForUpdate = async () => {
    await verifyExclusiveUpdateExecutable();
    if (observeForUpdate().state !== "stopped")
      throw new UpdatePreparationError("unknown");
    requireReleasedRuntime(lifecyclePaths);
  };
  const identifyUpdateRuntime = async (
    before: RuntimeLifecycleObservation,
    child: ChildProcess | null
  ): Promise<DesktopUpdateResume> => {
    if (before.state === "unavailable")
      throw new UpdatePreparationError("unknown");
    if (child) {
      const live = await verifyTrackedSupervisor(before, child);
      if (
        child === detachedSupervisor &&
        (!live.desktopDaemon || !before.desktopDaemon)
      )
        throw new UpdatePreparationError("unknown");
      return child === detachedSupervisor ? "daemon" : "desktop";
    }
    if (before.state === "stopped") {
      requireReleasedRuntime(lifecyclePaths);
      return "stopped";
    }
    if (!before.desktopDaemon) throw new UpdatePreparationError("external");
    const live = await inspectLiveInstance(true);
    if (
      !live ||
      "ok" in live ||
      !live.desktopDaemon ||
      live.state !== "running" ||
      !live.pid ||
      live.pid !== before.pid ||
      live.epoch !== before.epoch
    )
      throw new UpdatePreparationError("external");
    return "daemon";
  };

  const verifyBeforeRuntimeStop = async (
    before: RuntimeLifecycleObservation
  ) => {
    const supervisorPid = before.state === "running" ? before.pid : undefined;
    // Retry while the read-only management process exits; never exempt it.
    for (let attempt = 0; ; attempt++) {
      if (observeForUpdate().epoch !== before.epoch)
        throw new UpdatePreparationError("unknown");
      try {
        await verifyExclusiveUpdateExecutable(supervisorPid);
      } catch (error) {
        if (attempt >= 5) throw error;
        await sleep(200);
        continue;
      }
      if (observeForUpdate().epoch !== before.epoch)
        throw new UpdatePreparationError("unknown");
      return;
    }
  };

  const stopDesktopDaemonForUpdate = async (
    before: RuntimeLifecycleObservation
  ) => {
    if (
      !update.reservation ||
      !persistentUpdateGate ||
      !updateInstallation ||
      !before.pid ||
      !before.processIdentity ||
      observeForUpdate().epoch !== before.epoch
    )
      throw new UpdatePreparationError("unknown");
    const { id } = update.reservation;
    persistentUpdateGate.requestStop(
      lifecyclePaths,
      updateInstallation,
      id,
      before.epoch
    );
    const deadline = globalThis.performance.now() + 60_000;
    while (globalThis.performance.now() < deadline) {
      if (resolveProcessIdentity(before.pid) !== before.processIdentity) {
        if (!persistentUpdateGate.hasCleanExit(lifecyclePaths, id))
          throw new UpdatePreparationError("stop");
        requireReleasedRuntime(lifecyclePaths);
        return;
      }
      const observed = observeForUpdate();
      if (observed.state !== "stopped" && observed.epoch !== before.epoch)
        throw new UpdatePreparationError("unknown");
      await sleep(200);
    }
    throw new UpdatePreparationError("stop");
  };

  const stopLinkedRuntimeForUpdate = async (
    child: ChildProcess,
    epoch: string
  ) => {
    const pending = update.reservation;
    if (!pending || !persistentUpdateGate || !updateInstallation)
      throw new UpdatePreparationError("unknown");
    persistentUpdateGate.requestStop(
      lifecyclePaths,
      updateInstallation,
      pending.id,
      epoch
    );
    const shouldRetryRelease = update.trackLinkedExit(pending);
    // The install deadline doesn't cancel the IPC request. Track this child
    // until it actually exits, even after the bounded wait has rejected.
    child.once("exit", () => {
      if (shouldRetryRelease())
        void releaseUpdatePreparation().catch((error) => {
          console.warn(
            "Could not restore local services after update shutdown.",
            error
          );
        });
    });
    await stopOwnedSupervisorForUpdate(child);
  };

  const releaseUpdatePreparation = async () => {
    if (!update.canRelease) return;
    const previous = update.reservation;
    if (previous && persistentUpdateGate && updateInstallation) {
      try {
        const stopped = persistentUpdateGate.finish(
          lifecyclePaths,
          updateInstallation,
          previous.id,
          "cancel",
          (epoch) => {
            if (!previous.linkedExit) requireUpdateSupervisorReleased(epoch);
            else {
              if (
                previous.linkedExit !== "exited" ||
                observeForUpdate().state !== "stopped"
              )
                throw new UpdatePreparationError("stop");
              requireReleasedRuntime(lifecyclePaths);
            }
            persistSourceRestoreIntent(previous.resume);
          }
        );
        previous.released ||= stopped;
      } catch (error) {
        update.deferRelease(previous);
        throw new UpdatePreparationError("stop", { cause: error });
      }
    }
    const mode = previous?.resume;
    if (
      !previous?.released ||
      !mode ||
      mode === "stopped" ||
      runIntent().stopped
    ) {
      update.finish();
      if (mode && mode !== "stopped") await restoreLanRelay();
      return;
    }
    update.restore(true);
    try {
      await withLifecycleOperation(async () => {
        if (runIntent().stopped) return;
        const ready = await restoreUpdateRuntime(mode);
        if (runIntent().stopped) return;
        if (!resultOk(ready))
          throw new Error(
            resultMessage(
              ready,
              "Koed could not restore local services after canceling the update."
            )
          );
      }, true);
    } catch (cause) {
      throw new UpdatePreparationError("restore", { cause });
    } finally {
      update.finish();
    }
    await restoreLanRelay();
  };

  const persistSourceRestoreIntent = (mode: DesktopUpdateResume) => {
    const intent = runIntent();
    saveRunIntent(
      mode === "stopped" ? { ...intent, stopped: true } : { ...intent, mode }
    );
  };

  const requireUpdateSupervisorReleased = (epoch: string) => {
    const match = /^([1-9]\d{0,9}):(.+)$/.exec(epoch);
    if (!match || observeForUpdate().state !== "stopped")
      throw new UpdatePreparationError("stop");
    const pid = Number(match[1]);
    if (pid > 0x7fffffff) throw new UpdatePreparationError("stop");
    const identity = resolveProcessIdentity(pid);
    if (identity === match[2]) throw new UpdatePreparationError("stop");
    if (identity === null) {
      try {
        process.kill(pid, 0);
        throw new UpdatePreparationError("stop");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH")
          throw new UpdatePreparationError("stop", { cause: error });
      }
    }
    requireReleasedRuntime(lifecyclePaths);
  };

  const waitForLinkedRelease = async (epoch: string, signal: AbortSignal) => {
    // A reopened Desktop doesn't own the linked child and must not signal it.
    // Wait without a staging deadline: this can only cancel the source fence.
    for (;;) {
      signal.throwIfAborted();
      const before = observeForUpdate();
      if (before.state !== "stopped" && before.epoch !== epoch)
        throw new UpdatePreparationError("unknown");
      if (before.state === "stopped") {
        try {
          requireUpdateSupervisorReleased(epoch);
          return;
        } catch (error) {
          if (!(error instanceof UpdatePreparationError)) throw error;
        }
      }
      await delay(500, undefined, { signal, ref: false });
    }
  };

  const resumeAfterReplacement = async (
    replacement: DesktopUpdateReservation
  ) => {
    update.restore(false);
    const recovery =
      !replacement.handoff &&
      (replacement.source !== updateInstallation?.productVersion ||
        (replacement.resume === "desktop" && replacement.stopEpoch))
        ? update.recover(replacement.resume === "desktop")
        : undefined;
    let ready: unknown;
    try {
      ready = await withLifecycleOperation(
        () => restoreReservedRuntime(replacement, recovery),
        true
      );
    } catch (error) {
      if (recovery?.aborted) return { ok: false, state: "stopping" };
      throw error;
    } finally {
      update.finish();
    }
    if (resultOk(ready) && replacement.resume !== "stopped")
      await restoreLanRelay();
    return ready;
  };

  const authorizeReservedRuntime = async (
    replacement: DesktopUpdateReservation
  ) => {
    if (
      !persistentUpdateGate ||
      !updateInstallation ||
      !verifyReplacementBundle ||
      !(await verifyReplacementBundle(replacement.signingTeam))
    )
      throw new UpdatePreparationError("unknown");
    if (replacement.handoff) {
      const nativeFinished =
        replacement.replacementVersion !== updateInstallation.productVersion &&
        replacement.nativeStage &&
        replacement.target === updateInstallation.productVersion &&
        (await verifyNativeUpdateFinished?.(replacement.nativeStage));
      persistentUpdateGate.authorizeReplacement(
        lifecyclePaths,
        updateInstallation,
        replacement.id,
        nativeFinished === true
      );
    } else if (replacement.source !== updateInstallation.productVersion) {
      if (
        replacement.replacementVersion === updateInstallation.productVersion &&
        replacement.resume === "daemon"
      ) {
        const before = observeForUpdate();
        if (before.state === "running" && before.desktopDaemon) {
          // Release was proven before authorization. Restore verifies the survivor via IPC.
          await verifyBeforeRuntimeStop(before);
          return replacement.id;
        }
      }
      await verifyStoppedForUpdate();
      persistentUpdateGate.authorizeManualReplacement(
        lifecyclePaths,
        updateInstallation,
        replacement.id,
        (epoch) => {
          if (epoch) return requireUpdateSupervisorReleased(epoch);
          if (observeForUpdate().state !== "stopped")
            throw new UpdatePreparationError("external");
          requireReleasedRuntime(lifecyclePaths);
        }
      );
    } else return undefined;
    return replacement.id;
  };

  const restoreReservedRuntime = async (
    replacement: DesktopUpdateReservation,
    linkedStopSignal?: AbortSignal
  ) => {
    if (!persistentUpdateGate || !updateInstallation)
      throw new UpdatePreparationError("unknown");
    const replacementId = await authorizeReservedRuntime(replacement);
    if (linkedStopSignal) {
      if (!replacementId && replacement.stopEpoch)
        await waitForLinkedRelease(replacement.stopEpoch, linkedStopSignal);
      linkedStopSignal.throwIfAborted();
      update.restore(false);
    }
    const restored = runIntent().stopped ? "stopped" : replacement.resume;
    const before = observeForUpdate();
    if (before.state === "stopped") requireReleasedRuntime(lifecyclePaths);
    if (!replacementId) {
      persistentUpdateGate.finish(
        lifecyclePaths,
        updateInstallation,
        replacement.id,
        "cancel",
        (epoch) => {
          requireUpdateSupervisorReleased(epoch);
          persistSourceRestoreIntent(replacement.resume);
        }
      );
      update.restore(true);
    }
    let ready: unknown = { ok: true, state: "stopped" };
    if (restored === "stopped") {
      if (before.state !== "stopped")
        throw new UpdatePreparationError("external");
      saveRunIntent({ ...runIntent(), stopped: true });
    } else {
      ready = await restoreUpdateRuntime(restored, replacementId);
      if (!resultOk(ready)) return ready;
    }
    if (replacementId)
      persistentUpdateGate.finish(
        lifecyclePaths,
        updateInstallation,
        replacement.id,
        "complete"
      );
    return ready;
  };

  const restoreUpdateRuntime = async (
    mode: "daemon" | "desktop",
    id?: string
  ) => {
    const explicitStop = explicitStopGeneration;
    const generation = captureStartGeneration();
    const started = await requestDaemonStartUnlocked(
      generation,
      explicitStop,
      mode,
      { replacementId: id }
    );
    if (!resultOk(started)) return started;
    const { status, epoch } = await verifyReplacementRuntime(mode);
    if (
      generation !== stopGeneration ||
      explicitStop !== explicitStopGeneration
    )
      throw new UpdatePreparationError("unknown");
    saveRunIntent({ mode, stopped: false });
    if (
      retainedPersonalApiToken &&
      retainedPersonalApiOrigin &&
      setupStartupReady(status)
    ) {
      personalMemoryStartup = { epoch, generation };
      onPersonalMemoryStartupReady?.();
    }
    return status;
  };

  const verifyReplacementRuntime = async (mode: "daemon" | "desktop") => {
    const before = observeForUpdate();
    const child = desktopSupervisorProcess;
    const session =
      child && desktopSupervisorNonce
        ? { child, nonce: desktopSupervisorNonce }
        : await openStoppedManagementSession("privacy-management", true);
    try {
      const live = await inspectManagedLifecycle(session);
      if (
        live.state !== "running" ||
        !live.owned ||
        !live.pid ||
        live.pid !== before.pid ||
        live.epoch !== before.epoch ||
        (mode === "daemon"
          ? !live.desktopDaemon
          : !child || !!live.desktopDaemon)
      )
        throw new UpdatePreparationError("unknown");
      const status = await requestSupervisor(
        session,
        "status",
        "status",
        { startup: true },
        statusCommandTimeoutMs
      );
      retainedPersonalApiOrigin = localPersonalMemoryOrigin(status);
      await provisionLocalAppCredential();
      if (
        !resultOk(status) ||
        !hasHealthyApi(status) ||
        observeForUpdate().epoch !== live.epoch
      )
        throw new UpdatePreparationError("unknown");
      return { status, epoch: live.epoch };
    } finally {
      if (!child) session.child.kill("SIGTERM");
    }
  };

  const prepareForUpdate = async (
    targetVersion: string,
    signingTeam: string
  ) => {
    if (update.releasePending) await releaseUpdatePreparation();
    assertNotUpdating();
    if (
      platform !== "darwin" ||
      !createSupervisorInvocation ||
      !packagedResourcesPath
    )
      throw new UpdatePreparationError("unknown");
    if (runtimeMaintenanceBusy()) throw new UpdatePreparationError("busy");
    update.prepare();
    try {
      const before = observeForUpdate();
      const child = desktopSupervisorProcess;
      const mode = await identifyUpdateRuntime(before, child);
      if (!persistentUpdateGate || !updateInstallation)
        throw new UpdatePreparationError("unknown");
      const reservation = persistentUpdateGate.reserve(
        lifecyclePaths,
        updateInstallation,
        targetVersion,
        mode,
        signingTeam
      );
      const pending = { id: reservation.id, resume: mode, released: false };
      update.prepare(pending);
      // Also refuse another Koed home using this install, before asking ours to stop.
      accelerationSession?.child.kill("SIGTERM");
      accelerationSession = null;
      // The broker uses the app executable but belongs to Desktop, not the supervisor.
      await collaborationTransport.stop();
      await verifyBeforeRuntimeStop(before);

      stopGeneration++;
      await closeDesktopServices();
      if (observeForUpdate().epoch !== before.epoch)
        throw new UpdatePreparationError("unknown");
      if (mode === "daemon") await stopDesktopDaemonForUpdate(before);
      else if (child) await stopLinkedRuntimeForUpdate(child, before.epoch);
      requireReleasedRuntime(lifecyclePaths);
      pending.released = true;
      await verifyStoppedForUpdate();
      update.markPrepared(pending);
    } catch (error) {
      // The coordinator releases or retains the reservation according to the
      // native outcome; preparation itself has not yet handed anything off.
      await releaseUpdatePreparation();
      throw error instanceof UpdatePreparationError
        ? error
        : new UpdatePreparationError("unknown", { cause: error });
    }
  };

  const runtimeMaintenanceBusy = () =>
    Boolean(
      pendingLifecycleOperations ||
      liveSupervisorMutations ||
      pendingStops ||
      nativeMutationActive ||
      setupPreparing ||
      setupWorkflow.isRunning() ||
      acceleration.isRunning() ||
      settingsRunning() ||
      stoppedPrivacyOperation ||
      queuedPrivacyInstalls.size ||
      personalDevicePairingServerStart ||
      automaticPairingEnrollments.size ||
      managedRequests ||
      managedTerminalConnections.size
    );

  const verifyTrackedSupervisor = async (
    before: RuntimeLifecycleObservation,
    child: ChildProcess
  ) => {
    if (
      before.state !== "running" ||
      before.pid !== child.pid ||
      !desktopSupervisorNonce
    )
      throw new UpdatePreparationError("busy");
    if (uncertainSupervisorMutations.has(child))
      throw new UpdatePreparationError("unsettled");
    const live = await inspectManagedLifecycle({
      child,
      nonce: desktopSupervisorNonce
    });
    if (
      live.state !== "running" ||
      !live.owned ||
      live.pid !== child.pid ||
      live.epoch !== before.epoch
    )
      throw new UpdatePreparationError("unknown");
    return live;
  };

  // Personal Sync commands cannot run until the update fence has reopened.
  const restoreLanRelay = async () => {
    if (
      retainedPersonalApiOrigin &&
      !runIntent().stopped &&
      observeForUpdate().state === "running"
    )
      await personalSyncStatusWithLanRelay().catch(() => undefined);
  };

  const enableDaemon = () => {
    assertNotUpdating();
    if (!daemonAvailable)
      throw new Error(
        "Daemon mode requires an installed Koed Desktop on macOS."
      );
    if (runtimeMaintenanceBusy()) throw new UpdatePreparationError("busy");
    return withLifecycleOperation(() =>
      withDesktopDaemonActivationLock(lifecyclePaths, activateDaemonUnlocked)
    );
  };

  const activateDaemonUnlocked = async () => {
    const before = observeForUpdate();
    const stopIntent = explicitStopGeneration;
    const current = desktopSupervisorProcess;
    if (before.state !== "stopped") {
      const live = current
        ? await verifyTrackedSupervisor(before, current)
        : await inspectLiveInstance();
      if (
        live &&
        !("ok" in live) &&
        live.desktopDaemon &&
        live.epoch === before.epoch &&
        live.pid
      ) {
        const health = await runDesktopStatus(true);
        if (
          hasHealthyApi(health) &&
          observeForUpdate().epoch === live.epoch &&
          stopIntent === explicitStopGeneration
        ) {
          saveRunIntent({ mode: "daemon", stopped: false });
          return {
            ok: true as const,
            mode: "daemon" as const,
            pid: live.pid
          };
        }
        throw new Error("Koed could not verify a healthy daemon connection.");
      }
      if (!current)
        throw new Error(
          "Local services are separately managed. Stop them from the app or CLI that started them first."
        );
      if (stopIntent !== explicitStopGeneration)
        throw new Error(stoppedStartResult().message);
      await closeDesktopServices();
      await stopOwnedSupervisorForUpdate(current);
    }
    requireReleasedRuntime(lifecyclePaths);
    if (stopIntent !== explicitStopGeneration)
      throw new Error(stoppedStartResult().message);
    const generation = captureStartGeneration();
    const result = await requestDaemonStartUnlocked(
      generation,
      stopIntent,
      "daemon"
    );
    const child = detachedSupervisor;
    if (!resultOk(result) || !child?.pid)
      throw new Error(
        resultMessage(result, "Koed could not start its detached daemon.")
      );
    const live = await verifyTrackedSupervisor(observeForUpdate(), child);
    const health = await runDesktopStatus(true);
    if (
      !live.desktopDaemon ||
      !hasHealthyApi(health) ||
      observeForUpdate().epoch !== live.epoch ||
      stopIntent !== explicitStopGeneration
    )
      throw new Error("Koed could not verify a healthy daemon connection.");
    retainedPersonalApiOrigin = localPersonalMemoryOrigin(health);
    await provisionLocalAppCredential();
    if (
      observeForUpdate().epoch !== live.epoch ||
      stopIntent !== explicitStopGeneration
    )
      throw new Error("Koed daemon changed before Desktop reconnected.");
    saveRunIntent({ mode: "daemon", stopped: false });
    await restoreLanRelay();
    onPersonalMemoryStartupReady?.();
    return { ok: true as const, mode: "daemon" as const, pid: child.pid };
  };

  return {
    personalMemory,
    localAiClients,
    acceleration,
    performance,
    history: {
      ...history,
      async confirm(choice) {
        // A saved range is not an acknowledgement. Release holds only after
        // rechecking the running generation, including environment overrides.
        const { snapshot, operation } = await history.inspect();
        if (
          !snapshot ||
          operation?.state === "running" ||
          history.isRunning() ||
          snapshot.runtimeState !== "running" ||
          snapshot.runtimeEpoch !== choice.expectedRuntimeEpoch ||
          snapshot.revision !== choice.expectedRevision ||
          (snapshot.readOnlyReason && !snapshot.managedBy)
        )
          throw new Error(
            "History settings changed. Review your choice and try again."
          );
        if (snapshot.runtimePolicyMatches !== true)
          throw new Error(
            "The running service could not verify these History settings. Restart local services and try again."
          );
        confirmPendingHistory(
          resolveKoedHome(environment),
          snapshot.lookbackDays !== "none"
        );
      }
    },
    hardwareAcceleration: {
      get: hardwareAccelerationState,
      set: setHardwareAcceleration
    },
    managedConversation: (request) =>
      withManagedRequest(() => managedConversation(request)),
    readLiveRecall,
    v1StateIdentity: async () => {
      let origin = "";
      const identity = await authenticatedPersonalMemoryRequest(
        ({ apiOrigin }) => {
          origin = apiOrigin;
          return {
            url: new URL(personalIdentityPath, apiOrigin),
            init: { method: "GET" }
          };
        },
        64 * 1_024
      );
      const user = objectValue(identity.user);
      if (typeof user?.id !== "string" || !user.id) {
        throw new PersonalMemoryBoundaryError("invalid_response", false);
      }
      return { apiOrigin: origin, ownerUserId: user.id };
    },
    managedProject: (request, context) =>
      withManagedRequest(() => managedProject(request, context)),
    discoverProject: (cwd) =>
      runJson(["project", "discover", "--cwd", cwd], 30_000),
    subscribePersonalMemory,
    resume,
    shutdown,
    enableDaemon,
    prepareForUpdate,
    verifyUpdatePreparation: async () => {
      if (!update.prepared) throw new UpdatePreparationError("unknown");
      try {
        await verifyStoppedForUpdate();
        if (!update.prepared) throw new UpdatePreparationError("unknown");
      } catch (error) {
        throw error instanceof UpdatePreparationError
          ? error
          : new UpdatePreparationError("unknown");
      }
    },
    armUpdatePreparation: () => {
      if (
        !update.prepared ||
        !update.reservation?.released ||
        !persistentUpdateGate ||
        !updateInstallation
      )
        throw new UpdatePreparationError("unknown");
      persistentUpdateGate.arm(
        lifecyclePaths,
        updateInstallation,
        update.reservation.id
      );
    },
    confirmUpdateHandoff: (nativeStage) => {
      if (
        !update.prepared ||
        !update.reservation ||
        !persistentUpdateGate ||
        !updateInstallation
      )
        throw new UpdatePreparationError("unknown");
      persistentUpdateGate.confirmHandoff(
        lifecyclePaths,
        updateInstallation,
        update.reservation.id,
        nativeStage
      );
    },
    releaseUpdatePreparation,
    lifecycle,
    privacyInstall,
    handlers: {
      personal_sync_request_create: async () => {
        await personalMemoryAccess();
        return await deviceRequestCommand(
          resolveKoedServerPaths(environment),
          "create"
        );
      },
      personal_sync_request_status: async () =>
        deviceRequestCommand(resolveKoedServerPaths(environment), "status"),
      personal_sync_request_cancel: async () =>
        deviceRequestCommand(resolveKoedServerPaths(environment), "cancel"),
      personal_sync_request_review: async (args) => {
        const input = exactDesktopArgs(args, ["url"]);
        if (typeof input.url !== "string")
          throw new Error("Paste a device request link.");
        parseDeviceRequestLink(input.url);
        const request = await exchangeDeviceRequest(input.url, "inspect");
        if (
          request.state !== "waiting" ||
          typeof request.label !== "string" ||
          request.label.length > 80 ||
          typeof request.expiresAt !== "string" ||
          Date.parse(request.expiresAt) <= Date.now()
        )
          throw new Error("Create a fresh request on the joining device.");
        for (const [id, review] of deviceReviews)
          if (Date.parse(review.expiresAt) <= Date.now())
            deviceReviews.delete(id);
        if (deviceReviews.size >= 8)
          throw new Error(
            "Too many pending requests. Wait for them to expire."
          );
        const id = randomUUID();
        deviceReviews.set(id, {
          link: input.url,
          label: request.label,
          expiresAt: request.expiresAt
        });
        return { id, label: request.label, expiresAt: request.expiresAt };
      },
      personal_sync_request_accept: async (args) => {
        const input = exactDesktopArgs(args, ["id"]);
        const review = deviceReviews.get(String(input.id));
        if (!review || Date.parse(review.expiresAt) <= Date.now())
          throw new Error("Review the device request again.");
        deviceReviews.delete(String(input.id));
        const created = await createDesktopPairingInvitation();
        if (!created.ok || !created.pairing)
          throw new Error(
            "Use the Electron device that created this Personal Device Group to add another device."
          );
        const pairing = created.pairing;
        const enrollment = automaticPairingEnrollment(pairing.id);
        void enrollment.catch(() => undefined);
        try {
          await exchangeDeviceRequest(review.link, "accept", pairing.url);
          const result = await enrollment;
          if (objectValue(result.pairing)?.state !== "completed")
            throw new Error("The joining device has not completed enrollment.");
          return { ok: true, state: "connected" };
        } catch (error) {
          personalDevicePairingServer?.cancel(pairing.id);
          throw error;
        }
      },
      status: statusWithEnrollmentReconciliation,
      personal_memory_startup_ready: () => {
        const current = lifecycle.refresh();
        return (
          current.state === "running" &&
          personalMemoryStartup?.epoch === current.epoch &&
          personalMemoryStartup.generation === stopGeneration
        );
      },
      doctor: () =>
        requestDesktopStatusRpcWithStoppedAuthority("doctor", false, 45_000),
      stop,
      setup_core: async () => {
        const result =
          await requestDesktopStatusRpcWithStoppedAuthority("setup-core");
        if (!resultOk(result)) {
          throw new Error(resultMessage(result, "Koed core setup failed."));
        }
        return result;
      },
      setup_codex: (args) =>
        runMutatingAiClient(
          "Codex",
          ["setup", "codex"],
          args?.deferHistory === true
        ),
      check_codex: () => runAiClientCheck("Codex", ["check", "codex"]),
      repair_codex: (args) =>
        runMutatingAiClient(
          "Codex",
          ["repair", "codex"],
          args?.deferHistory === true
        ),
      remove_codex: () => runMutatingAiClient("Codex", ["remove", "codex"]),
      setup_pi: (args) =>
        runMutatingAiClient("Pi", ["setup", "pi"], args?.deferHistory === true),
      check_pi: () => runAiClientCheck("Pi", ["check", "pi"]),
      repair_pi: (args) =>
        runMutatingAiClient(
          "Pi",
          ["repair", "pi"],
          args?.deferHistory === true
        ),
      remove_pi: () => runMutatingAiClient("Pi", ["remove", "pi"]),
      enable_grok_build_history: (args) => runGrokBuild("enable", args),
      disable_grok_build_history: (args) => runGrokBuild("disable", args),
      check_grok_build: () => runGrokBuild("check"),
      setup_grok_build: (args) => runGrokBuild("setup", args),
      repair_grok_build: (args) => runGrokBuild("repair", args),
      remove_grok_build: (args) => runGrokBuild("remove", args),
      setup_antigravity: (args) =>
        runMutatingAiClient(
          "Antigravity",
          ["setup", "antigravity"],
          args?.deferHistory === true
        ),
      check_antigravity: () =>
        runAiClientCheck("Antigravity", ["check", "antigravity"]),
      repair_antigravity: (args) =>
        runMutatingAiClient(
          "Antigravity",
          ["repair", "antigravity"],
          args?.deferHistory === true
        ),
      remove_antigravity: () =>
        runMutatingAiClient("Antigravity", ["remove", "antigravity"]),
      enable_antigravity_history: () =>
        runAntigravityPreference("enable-antigravity-history"),
      disable_antigravity_history: () =>
        runAntigravityPreference("disable-antigravity-history"),
      enable_antigravity_memory_profile: () =>
        runAntigravityPreference("enable-antigravity-memory-profile"),
      disable_antigravity_memory_profile: () =>
        runAntigravityPreference("disable-antigravity-memory-profile"),
      setup_claude: (args) =>
        runMutatingAiClient(
          "Claude Code",
          ["setup", "claude"],
          args?.deferHistory === true
        ),
      check_claude: () => runAiClientCheck("Claude Code", ["check", "claude"]),
      repair_claude: (args) =>
        runMutatingAiClient(
          "Claude Code",
          ["repair", "claude"],
          args?.deferHistory === true,
          args?.operatorConsented === true &&
            typeof args.replaceMcpEntryNamed === "string"
            ? args.replaceMcpEntryNamed
            : undefined
        ),
      remove_claude: () =>
        runMutatingAiClient("Claude Code", ["remove", "claude"]),
      runtime_status: () => runRuntimeStatusJson(),
      runtime_install: (args) =>
        withNativeMutation(() => runRuntimeInstallJson(args)),
      models_status: () => runModelJson(),
      models_install: () => withNativeMutation(() => runModelInstallJson()),
      package_status: () => runPackageStatusJson(),
      package_install: (args) =>
        withNativeMutation(() => runPackageInstallJson(args)),
      repository_review: (args) => projectCommands.review(args),
      project_folder_filter_get: async (args) =>
        readProjectFolderFilter(
          resolveKoedHome(environment),
          projectFolderFilterGetSchema.parse(args).projectId
        ),
      project_folder_filter_set: async (args) =>
        writeProjectFolderFilter(
          resolveKoedHome(environment),
          projectFolderFilterSchema.parse(args)
        ),
      project_list: async () => {
        await refreshProjectAssociations(resolveKoedServerPaths(environment), {
          lookupAssociatedSelection: projectCommands.lookupAssociatedSelection
        });
        return runJson(["project", "list"], 10_000);
      },
      project_association: projectCommands.selection,
      project_anchor_set: projectCommands.setAnchor,

      ensure_independent_project: async () => {
        const independentRoot = resolve(
          resolveKoedHome(environment),
          "projects",
          "Independent"
        );
        mkdirSync(independentRoot, { mode: 0o700, recursive: true });
        return discoverProjectMetadata(resolveKoedServerPaths(environment), {
          cwd: independentRoot
        });
      },
      select_project_directory: () => {
        throw new Error("Project directory selection requires Desktop.");
      },
      personal_sync_device_rename: async (args) => {
        const input = exactDesktopArgs(args, ["deviceId", "name"]);
        const status = await runPersonalSync(["status"]);
        const member =
          Array.isArray(status.groups) &&
          status.groups.some((entry) => {
            const group = objectValue(entry);
            return (
              Array.isArray(group?.members) &&
              group.members.some((entry) => {
                const device = objectValue(entry);
                return (
                  device?.device_id === input.deviceId &&
                  device?.status === "active"
                );
              })
            );
          });
        if (!member || typeof input.deviceId !== "string")
          throw new Error(
            "This device is no longer in your Personal Device Group."
          );
        writePersonalDeviceName(
          resolveKoedHome(environment),
          input.deviceId,
          input.name
        );
        return { ok: true };
      },
      personal_sync_status: async () => {
        const status = await personalSyncStatusWithLanRelay();
        return personalDevicePairingServerError
          ? {
              ...status,
              ok: false,
              state: "needs_attention",
              error: personalDevicePairingServerError
            }
          : status;
      },
      personal_sync_group_bootstrap: async () => {
        const health = await runJson(
          ["status", "--startup"],
          statusCommandTimeoutMs
        );
        if (!setupStartupReady(health)) {
          const ready = await start();
          if (!setupServicesHealthy(ready))
            throw new Error(
              "Koed’s local services could not start. Check local health and available disk space."
            );
        }
        let created;
        try {
          created = await runPersonalSync(["group", "bootstrap"]);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !error.message.includes(
              "Personal Device Sync authority is unavailable"
            )
          )
            throw error;
          // A headless-started API may predate Desktop's Authority configuration.
          // The challenge failed before genesis, so restarting and retrying is safe.
          await stop();
          const ready = await start();
          if (!setupServicesHealthy(ready))
            throw new Error("Restart Koed to prepare device setup.", {
              cause: error
            });
          created = await runPersonalSync(["group", "bootstrap"]);
        }
        if (!created.ok) return created;
        await wakePersonalDeviceSyncRuntime();
        return created;
      },
      personal_sync_group_activate: async () => {
        await wakePersonalDeviceSyncRuntime();
        return { ok: true, state: "active" };
      },
      personal_sync_pause: (args) =>
        runJson(
          [
            "personal-sync",
            "policy",
            "pause",
            "--group-id",
            String(args?.groupId ?? "")
          ],
          20_000
        ),
      personal_sync_resume: (args) =>
        runJson(
          [
            "personal-sync",
            "policy",
            "resume",
            "--group-id",
            String(args?.groupId ?? "")
          ],
          20_000
        ),
      personal_sync_retry: (args) =>
        runJson(
          ["personal-sync", "retry", "--group-id", String(args?.groupId ?? "")],
          20_000
        ),
      personal_sync_join_request: (args) =>
        runJson(
          [
            "personal-sync",
            "join",
            "request",
            "--group-id",
            String(args?.groupId ?? "")
          ],
          20_000
        ),
      personal_sync_pairing_create: createDesktopPairingInvitation,
      personal_sync_pairing_wait: async (args, context) => {
        const id = pairingIdArg(args);
        if (!personalDevicePairingServer) {
          throw new Error("Pairing invitation is unavailable.");
        }
        if (context?.signal.aborted) {
          throw new Error("Pairing wait was cancelled.");
        }
        // Shared enrollment promise prevents concurrent waits from approving twice.
        return await cancellablePairingWait(
          automaticPairingEnrollment(id),
          context?.signal
        );
      },
      personal_sync_pairing_status: (args) => {
        const id = pairingIdArg(args);
        const pairing = personalDevicePairingServer?.inspect(id)[0];
        if (!pairing) {
          throw new Error("Pairing invitation is unavailable.");
        }
        return { ok: true, state: pairing.state, pairing };
      },
      personal_sync_pairing_cancel: (args) => {
        const id = pairingIdArg(args);
        if (!personalDevicePairingServer) {
          throw new Error("Pairing invitation is unavailable.");
        }
        personalDevicePairingServer.cancel(id);
        const pairing = personalDevicePairingServer.inspect(id)[0];
        if (!pairing) {
          throw new Error("Pairing invitation is unavailable.");
        }
        return {
          ok: true,
          state: pairing.state,
          pairing
        };
      },
      personal_sync_pairing_redeem: async (args, context) => {
        const pairingArgs = exactDesktopArgs(args, [
          "url",
          "deviceLabel",
          "requestId"
        ]);
        if (
          typeof pairingArgs.url !== "string" ||
          typeof pairingArgs.deviceLabel !== "string" ||
          typeof pairingArgs.requestId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            pairingArgs.requestId
          ) ||
          pairingArgs.deviceLabel.length < 1 ||
          pairingArgs.deviceLabel.length > 80 ||
          /[\r\n\0]/.test(pairingArgs.deviceLabel)
        ) {
          throw new Error("Pairing request is invalid.");
        }
        return await redeemPersonalDevicePairing(
          pairingArgs.url,
          pairingArgs.deviceLabel,
          pairingArgs.requestId,
          (progress) => {
            context?.emitPersonalDevicePairingProgress?.(progress);
          }
        );
      },
      personal_sync_recovery_guidance: () =>
        runJson(["personal-sync", "recovery", "guidance"], 10_000),
      personal_sync_revoke: (args) => {
        const deviceId =
          typeof args?.deviceId === "string" ? args.deviceId : "";
        if (!deviceId) return { ok: false, error: "deviceId is required." };
        const groupId = typeof args?.groupId === "string" ? args.groupId : "";
        if (!groupId) return { ok: false, error: "groupId is required." };
        return runJson(
          [
            "personal-sync",
            "device",
            "revoke",
            "--group-id",
            groupId,
            "--device-id",
            deviceId
          ],
          20_000
        );
      },
      upstream_connect: (args) => connectTeamBackend(args),
      collaboration: async (args, context) => {
        assertNotUpdating();
        const command = collaborationRendererCommandSchema.parse(args);
        if (!context) {
          throw new Error("Collaboration IPC context is required.");
        }
        return await collaborationTransport.request(command, context);
      },
      start,
      start_daemon: () => requestDaemonStart(),
      enable_daemon: enableDaemon,
      open_external: async (args) => {
        const url =
          typeof args?.url === "string" ? safeExternalUrl(args.url) : null;
        if (!url) {
          return { ok: false, error: "A supported external URL is required." };
        }
        await openExternal(url);
        return { ok: true };
      },
      reveal_local_project: async (args) => {
        const localProjectId = exactDesktopArgs(args, [
          "localProjectId"
        ]).localProjectId;
        if (
          typeof localProjectId !== "string" ||
          !/^lp_[0-9a-f]{32}$/.test(localProjectId)
        ) {
          throw new Error("Local Project identity is invalid.");
        }
        const revealTrustedPath = revealPath;
        if (!revealTrustedPath) {
          return {
            ok: false,
            error: "Local Project reveal is unavailable."
          };
        }
        try {
          const project = (
            listProjectMetadata(resolveKoedServerPaths(environment)).projects ??
            []
          ).find((candidate) => candidate.localProjectId === localProjectId);
          const trustedPath = project?.path.projectRoot ?? project?.path.cwd;
          if (
            typeof trustedPath !== "string" ||
            !trustedPath.trim() ||
            resolve(trustedPath) !== trustedPath ||
            !existsSync(trustedPath)
          ) {
            return {
              ok: false,
              error: "Local Project path is unavailable."
            };
          }
          revealTrustedPath(trustedPath);
          return { ok: true };
        } catch {
          return {
            ok: false,
            error: "Local Project path is unavailable."
          };
        }
      },
      open_logs: async () => {
        const logsDir = resolve(resolveKoedHome(environment), "logs");
        if (openPath) {
          const error = await openPath(logsDir);
          return error ? { ok: false, error } : { ok: true, path: logsDir };
        }
        await openExternal(`file://${logsDir}`);
        return { ok: true, path: logsDir };
      },
      onboarding_status: () => ({
        complete: readDesktopOnboardingComplete(onboardingStatePath)
      }),
      onboarding_complete: () => {
        writeDesktopOnboardingComplete(onboardingStatePath);
        return { complete: true };
      },
      setup_inspect: () => setupWorkflow.inspect(),
      setup_run: async (args, context) => {
        assertNotUpdating();
        if (
          acceleration.isRunning() ||
          settingsRunning() ||
          nativeMutationActive ||
          setupPreparing
        )
          throw new Error(
            "Wait for the current native operation to finish before starting setup."
          );
        if (args?.operatorConsented !== true) {
          throw new Error("Setup requires explicit operator consent.");
        }
        if (!context?.emitSetupProgress) {
          throw new Error("Desktop setup context is required.");
        }
        // Reserve the whole transition before awaiting the preference operation.
        // Drafts are display state; only this explicit run carries consent.
        const choice =
          args.acceleration === undefined
            ? undefined
            : accelerationChoiceSchema.parse(args.acceleration);
        if (choice && setupWorkflow.isRunning())
          throw new Error("Setup is already running.");
        // A CUDA choice is never persisted. After an unsuccessful CUDA setup,
        // continuing without a fresh choice would silently skip CUDA. When the
        // Operator now manages processing, the User acknowledges that instead.
        const needsProcessingReview =
          !choice &&
          !setupWorkflow.isRunning() &&
          setupWorkflow.requiresProcessingChoice();
        const acknowledgedOperatorProcessing =
          args.acknowledgeOperatorProcessing === true;
        const reviewMessage =
          "Setup did not finish your processing choice. Review your processing choice before continuing.";
        if (needsProcessingReview && !acknowledgedOperatorProcessing)
          throw new Error(reviewMessage);
        setupPreparing = true;
        try {
          setupAbort = new AbortController();
          if (needsProcessingReview) {
            const current = (await acceleration.inspect(true)).snapshot;
            if (
              !current?.readOnlyReason ||
              (current.source !== "environment" &&
                current.source !== "external")
            )
              throw new Error(reviewMessage);
            setupCudaIntent = null;
          }
          if (choice?.installCuda) {
            const fresh = await acceleration.inspect(true);
            const snapshot = fresh.snapshot;
            if (!snapshot || snapshot.revision !== choice.expectedRevision)
              throw new Error(
                "Processing configuration changed. Review your device choice before continuing."
              );
            if (snapshot.readOnlyReason)
              throw new Error(snapshot.readOnlyReason);
            if (
              snapshot.hardware.backend !== "cuda" ||
              snapshot.hardware.state !== "available" ||
              !snapshot.cuda.canInstall
            )
              throw new Error(
                "CUDA is not available for installation. Check again or choose CPU."
              );
            setupCudaIntent = {
              configurationRevision: snapshot.configurationRevision,
              complete: false
            };
          } else if (choice) {
            await acceleration.applyForSetup(choice);
            const result = await acceleration.wait();
            if (result.operation?.state !== "complete")
              throw new Error(
                result.operation?.message ??
                  "The processing choice could not be saved."
              );
            setupCudaIntent = null;
          } else if (setupCudaIntent) {
            const current = await acceleration.inspect(true);
            if (current.snapshot?.readOnlyReason) setupCudaIntent = null;
          }
          return await setupWorkflow.run(
            context.emitSetupProgress,
            setupAbort.signal
          );
        } finally {
          setupPreparing = false;
          setupAbort = null;
        }
      }
    },
    stop
  };
};
