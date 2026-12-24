import { runRecommendationReview } from "./recommendation-review.js";
import {
  newConversationsOnly,
  readHistoricalWindowConfig
} from "./historical-ingestion-windows.js";
import { historicalImportEnabledByEnvironment } from "@koed-labs/shared/historical-ingestion-progress";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  discoverConnectedAntigravityInstallations,
  readAntigravityCaptureRegistration,
  readAntigravityMemoryProfileHome
} from "@koed-labs/server";
import { resolveCaptureFolderObservation } from "./capture-repository-context.js";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  conversationSummaryRequestSchema,
  floatingKinPreviewRequestSchema,
  floatingKinSummaryRequestSchema,
  floatingKinSummaryTargetSchema,
  type FloatingKinSummaryLatest,
  isLoopbackHostname,
  personalDesktopAskSubmitInputSchema,
  pageSummaryBatchRequestSchema,
  projectPageSummaryRequestSchema,
  resolveTeamCollaborationEnabled,
  watchKoedLocalWork
} from "@koed-labs/shared";
import { z } from "zod";
import {
  resolveCodexTranscriptWatcherConfig,
  startCodexTranscriptWatcher
} from "./codex-transcript-watcher.js";
import {
  createCodexHistoricalProviderAdapter,
  resolveCodexHistoricalIngestionConfig
} from "./codex-historical-ingestion.js";
import {
  createHistoricalBatchScheduler,
  historicalPassErrorCode,
  startHistoricalIngestionCoordinator,
  type HistoricalProviderAdapter
} from "./historical-ingestion-coordinator.js";
import { createClaudeHistoricalProviderAdapter } from "./claude-historical-import.js";
import { startClaudeTranscriptWatcher } from "./claude-transcript-watcher.js";
import { createPiHistoricalProviderAdapter } from "./pi-historical-import.js";
import {
  piHistoryLookup,
  startPiTranscriptWatcher
} from "./pi-transcript-watcher.js";
import { createGrokBuildHistoricalProvider } from "./grok-build-historical-import.js";
import { startGrokBuildWatcher } from "./grok-build-watcher.js";
import { startAntigravityTranscriptWatcher } from "./antigravity-transcript-watcher.js";
import { createAntigravityHistoricalProviderAdapter } from "./antigravity-historical-import.js";
import { settleExcludedHistoricalSources } from "./automatic-historical-provider.js";
import { LocalRecallMemoryApiClient } from "./local-recall-client.js";
import { PiKinLiveness, piKinSignalSchema } from "./pi-kin-liveness.js";
import {
  startAiClientCapabilityPublisher,
  type AiClientCapabilityPublisherHandle
} from "./ai-client-capability-publisher.js";
import { startCuratedMemoryReviewService } from "./curated-memory-review-service.js";
import { resolveCuratedMemoryReviewConfig } from "./curated-memory-review-worker.js";
import {
  MemoryApiClient,
  MemoryApiError,
  defaultConfig,
  type McpServerConfig
} from "./index.js";
import {
  resolveLcmSummaryServiceConfig,
  startLcmSummaryService
} from "./lcm-summary-service.js";
import {
  resolveLcmSummaryWorkerConfig,
  type LcmSummaryWorkerConfig
} from "./lcm-summary-worker.js";
import {
  LOCAL_AI_RUNTIME_PROTOCOL_VERSION,
  localRuntimeConversationBindingSchema,
  localRuntimeRegistrationPath,
  localRuntimeToolNames,
  resolveKoedHome,
  type LocalRuntimeRegistration,
  type LocalRuntimeToolName
} from "./local-runtime-protocol.js";
import {
  AI_CLIENT_CONNECTION_IDS,
  isAiClientConnected,
  connectionForAiClient,
  readAiClientConnections,
  setGrokBuildHistory,
  readAntigravityHistoricalImportConsent,
  readAntigravityLiveCaptureConsent,
  type AiClientConnectionId
} from "@koed-labs/shared/ai-client-connections";
import { logger } from "./logger.js";

// How often the runtime rechecks which AI Clients are connected.
const AI_CLIENT_CONNECTION_POLL_MS = 10_000;
import {
  rateLimitSourceFrom,
  type RateLimitSource
} from "./rate-limit-metadata.js";
import {
  AnswerExecutionCapacity,
  BlockingAnswerAdmission
} from "./answer-admission.js";
import { MemoryToolExecutor } from "./memory-tool-executor.js";
import {
  readPageSummaries,
  readPageSummary,
  summarizeFloatingKin
} from "./floating-kin.js";
import { FloatingKinHistory } from "./floating-kin-history.js";
import {
  MemoryAnswerTaskScheduler,
  type MemoryAnswerTaskExecutionContext
} from "./memory-answer-task-scheduler.js";
import { createMemoryAnswerTaskCoordinator } from "./memory-answer-task-coordinator.js";
import {
  MemoryAnswerBlockingError,
  MemoryAnswerTaskRuntime
} from "./memory-answer-task-runtime.js";

const httpErrorStatus = (value: unknown): number | undefined =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 400 &&
  value <= 599
    ? value
    : undefined;

const boundedRetryAfterMs = (value: unknown): number | undefined =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value > 0 &&
  value <= 300_000
    ? value
    : undefined;

const runtimeStatusMessages = new Map<number, string>([
  [400, "Invalid local AI runtime request"],
  [401, "Local AI runtime access denied"],
  [403, "Local AI runtime operation forbidden"],
  [404, "Memory Answer task not found"],
  [410, "Memory Answer task expired"],
  [413, "Local AI runtime request body is too large"],
  [429, "Koed Memory Answer queue is full"]
]);

interface RuntimeFailure {
  statusCode: number;
  message: string;
  errorCode?: string;
  retryAfterMs?: number;
  rateLimitSource?: RateLimitSource;
}

// Error bodies use static text only: exception messages can carry memory,
// provider or credential content. Runtime-owned errors set `statusCode`.
// Memory API errors carry `.status`; task routes pass it through so delivery
// adapters can stop on denial or expiry, and other routes report an upstream
// API failure instead of runtime or task wording.
const runtimeFailure = (error: unknown, taskRoute: boolean): RuntimeFailure => {
  const record =
    error && typeof error === "object"
      ? (error as { statusCode?: unknown; retryAfterMs?: unknown })
      : {};
  const retryAfterMs = boundedRetryAfterMs(record.retryAfterMs);
  const withRetry = (failure: RuntimeFailure): RuntimeFailure =>
    failure.statusCode === 429 && retryAfterMs !== undefined
      ? { ...failure, retryAfterMs }
      : failure;
  if (error instanceof MemoryAnswerBlockingError) {
    return { statusCode: error.statusCode, message: error.message };
  }
  const ownedStatus = httpErrorStatus(record.statusCode);
  if (ownedStatus !== undefined) {
    return withRetry({
      statusCode: ownedStatus,
      message:
        runtimeStatusMessages.get(ownedStatus) ??
        "Local AI runtime request failed"
    });
  }
  if (error instanceof MemoryApiError) {
    const upstreamStatus = httpErrorStatus(error.status);
    if (upstreamStatus === 429) {
      const source = rateLimitSourceFrom(error.rateLimitSource);
      return withRetry({
        statusCode: 429,
        message:
          source === "local"
            ? "Local Koed API request limit reached. Retry later."
            : source === "remote"
              ? "Remote Team Backend request limit reached. Retry later."
              : "Koed memory API is busy. Retry later.",
        ...(source ? { rateLimitSource: source } : {})
      });
    }
    if (taskRoute && upstreamStatus !== undefined) {
      return withRetry({
        statusCode: upstreamStatus,
        message:
          runtimeStatusMessages.get(upstreamStatus) ??
          "Local AI runtime request failed"
      });
    }
    if (upstreamStatus === undefined) {
      return {
        statusCode: 503,
        message:
          "Koed memory API is unavailable or did not respond. Check that Koed is running."
      };
    }
    return {
      statusCode: 502,
      message:
        upstreamStatus === 401
          ? "Koed memory API rejected the configured API Token."
          : upstreamStatus === 403
            ? "Koed memory API denied this memory operation."
            : "Koed memory API request failed."
    };
  }
  if (error instanceof z.ZodError || error instanceof SyntaxError) {
    return { statusCode: 400, message: "Invalid local AI runtime request" };
  }
  return { statusCode: 500, message: "Local AI runtime request failed" };
};

export const LOCAL_AI_RUNTIME_MAX_BODY_BYTES = 256 * 1024;
export const LOCAL_AI_RUNTIME_DEFAULT_MAX_ACTIVE_ANSWERS = 2;
export const LOCAL_AI_RUNTIME_DEFAULT_MAX_QUEUED_ANSWERS = 16;

const callerSchema = z
  .object({
    cwd: z
      .string()
      .min(1)
      .max(4096)
      .refine(path.isAbsolute, "cwd must be absolute"),
    protocolVersion: z.string().max(64).optional(),
    conversation: localRuntimeConversationBindingSchema.optional(),
    clientInfo: z.record(z.string(), z.unknown()).optional(),
    clientCapabilities: z.record(z.string(), z.unknown()).optional()
  })
  .strict();

const toolRequestSchema = z
  .object({
    input: z.record(z.string(), z.unknown()),
    caller: callerSchema,
    invocationKey: z.string().trim().min(1).max(500).optional()
  })
  .strict();

const desktopAskRequestSchema = z
  .object({
    input: personalDesktopAskSubmitInputSchema,
    caller: callerSchema
  })
  .strict();

const positiveInteger = (
  value: string | undefined,
  fallback: number
): number => {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const readJsonBody = async (
  request: http.IncomingMessage
): Promise<unknown> => {
  const declaredLength = Number.parseInt(
    request.headers["content-length"] ?? "",
    10
  );
  if (
    Number.isFinite(declaredLength) &&
    declaredLength > LOCAL_AI_RUNTIME_MAX_BODY_BYTES
  ) {
    request.resume();
    throw Object.assign(new Error("Request body is too large"), {
      statusCode: 413
    });
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > LOCAL_AI_RUNTIME_MAX_BODY_BYTES) {
      request.resume();
      throw Object.assign(new Error("Request body is too large"), {
        statusCode: 413
      });
    }
    chunks.push(new Uint8Array(buffer));
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

const json = (
  response: http.ServerResponse,
  statusCode: number,
  body: Record<string, unknown> | null
): void => {
  const encoded = Buffer.from(JSON.stringify(body));
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(encoded.length),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  response.end(encoded);
};

const authorized = (header: string | undefined, expected: string): boolean => {
  if (!header) return false;
  const actualBuffer = Buffer.from(header);
  const expectedBuffer = Buffer.from(expected);
  return (
    actualBuffer.length === expectedBuffer.length &&
    timingSafeEqual(actualBuffer, expectedBuffer)
  );
};

const writeRegistration = (
  registrationPath: string,
  registration: LocalRuntimeRegistration
): void => {
  const registrationDirectory = path.dirname(registrationPath);
  mkdirSync(registrationDirectory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(registrationDirectory, 0o700);
  const temporary = `${registrationPath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(registration, null, 2)}\n`, {
    mode: 0o600
  });
  renameSync(temporary, registrationPath);
  if (process.platform !== "win32") chmodSync(registrationPath, 0o600);
};

const removeOwnedRegistration = (registrationPath: string): void => {
  try {
    const current = JSON.parse(readFileSync(registrationPath, "utf8")) as {
      pid?: unknown;
    };
    if (current.pid === process.pid) rmSync(registrationPath, { force: true });
  } catch {
    // Another runtime may already have replaced or removed this registration.
  }
};

export interface LocalAiRuntimeHandle {
  url: string;
  close(): Promise<void>;
}

export interface StartLocalAiRuntimeOptions {
  environment?: NodeJS.ProcessEnv;
  config?: McpServerConfig;
  host?: "127.0.0.1";
  port?: number;
  serviceFactory?: LocalAiRuntimeServiceFactory;
  sessionTitleWorkerConfig?: LcmSummaryWorkerConfig;
  allowTeamRuntime?: boolean;
}

export interface LocalAiRuntimeToolExecutor {
  capabilities(): Promise<{ curatedMemoryIntakeAvailable: boolean }>;
  execute(
    name: LocalRuntimeToolName,
    input: Record<string, unknown>,
    caller: z.infer<typeof callerSchema>,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>>;
  executeDesktopAsk?(
    input: z.infer<typeof desktopAskRequestSchema>["input"],
    caller: z.infer<typeof callerSchema>,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>>;
  executeMemoryAnswerTask?(
    input: Record<string, unknown>,
    caller: z.infer<typeof callerSchema>,
    taskId: string,
    signal?: AbortSignal,
    onProgress?: (status: string) => void,
    context?: MemoryAnswerTaskExecutionContext
  ): Promise<{
    finalQuestion: Record<string, unknown>;
    result: Record<string, unknown>;
  }>;
}

export interface LocalAiRuntimeServices {
  executor: LocalAiRuntimeToolExecutor;
  capabilityPublisher?: AiClientCapabilityPublisherHandle;
  close(): Promise<void>;
}

export type LocalAiRuntimeServiceFactory = (options: {
  apiClient: MemoryApiClient;
  environment: NodeJS.ProcessEnv;
  koedHome: string;
  teamRecallAvailable?: boolean;
  sessionTitleWorkerConfig?: LcmSummaryWorkerConfig;
}) => Promise<LocalAiRuntimeServices>;

export interface LocalAiRuntimeServiceDependencies {
  startLcmSummaryService: typeof startLcmSummaryService;
  watchKoedLocalWork: typeof watchKoedLocalWork;
  startCuratedMemoryReviewService: typeof startCuratedMemoryReviewService;
  startCodexTranscriptWatcher: typeof startCodexTranscriptWatcher;
  startClaudeTranscriptWatcher: typeof startClaudeTranscriptWatcher;
  startPiTranscriptWatcher?: typeof startPiTranscriptWatcher;
  startGrokBuildWatcher?: typeof startGrokBuildWatcher;
  startAntigravityTranscriptWatcher?: typeof startAntigravityTranscriptWatcher;
  discoverConnectedAntigravityInstallations?: typeof discoverConnectedAntigravityInstallations;
  createClaudeHistoricalProviderAdapter?: typeof createClaudeHistoricalProviderAdapter;
  createPiHistoricalProviderAdapter?: typeof createPiHistoricalProviderAdapter;
  createAntigravityHistoricalProviderAdapter?: typeof createAntigravityHistoricalProviderAdapter;
  startAiClientCapabilityPublisher?: typeof startAiClientCapabilityPublisher;
  recoverPendingDesktopAsks?: (
    apiClient: MemoryApiClient
  ) => Promise<{ recovered: number }>;
  createExecutor(
    apiClient: MemoryApiClient,
    environment: NodeJS.ProcessEnv,
    services: {
      teamRecallAvailable?: boolean;
      lcmSummaryService: ReturnType<typeof startLcmSummaryService>;
      curatedMemoryReviewService: ReturnType<
        typeof startCuratedMemoryReviewService
      >;
    }
  ): LocalAiRuntimeToolExecutor;
}

const defaultServiceDependencies: LocalAiRuntimeServiceDependencies = {
  startLcmSummaryService,
  watchKoedLocalWork,
  startCuratedMemoryReviewService,
  startCodexTranscriptWatcher,
  startClaudeTranscriptWatcher,
  startPiTranscriptWatcher,
  startGrokBuildWatcher,
  startAntigravityTranscriptWatcher,
  discoverConnectedAntigravityInstallations,
  createClaudeHistoricalProviderAdapter,
  createPiHistoricalProviderAdapter,
  createAntigravityHistoricalProviderAdapter,
  startAiClientCapabilityPublisher,
  recoverPendingDesktopAsks: (apiClient) =>
    apiClient.recoverPendingDesktopAsks(),
  createExecutor: (apiClient, environment, services) =>
    new MemoryToolExecutor(apiClient, environment, services)
};

export const startDefaultLocalAiRuntimeServices = async (
  {
    apiClient,
    environment,
    koedHome,
    teamRecallAvailable,
    sessionTitleWorkerConfig
  }: Parameters<LocalAiRuntimeServiceFactory>[0],
  dependencies: LocalAiRuntimeServiceDependencies = defaultServiceDependencies
): Promise<LocalAiRuntimeServices> => {
  if (environment.KOED_HEADLESS_FUTURE_CAPTURE_ONLY !== "1") {
    await dependencies.recoverPendingDesktopAsks?.(apiClient);
  }
  const backgroundClient = new MemoryApiClient({
    ...apiClient.config,
    requestClass: "background",
    localBackgroundQueue: true
  });
  const lcmSummaryService = dependencies.startLcmSummaryService(
    backgroundClient,
    {
      serviceConfig: resolveLcmSummaryServiceConfig(environment),
      workerConfig: resolveLcmSummaryWorkerConfig(environment),
      ...(sessionTitleWorkerConfig
        ? { titleWorkerConfig: sessionTitleWorkerConfig }
        : {})
    }
  );
  let lcmWorkWatcher: Awaited<ReturnType<typeof watchKoedLocalWork>> | null =
    null;
  let curatedMemoryReviewService: ReturnType<
    typeof startCuratedMemoryReviewService
  > | null = null;
  // Each connected AI Client's Transcript Watcher and automatic history.
  type CaptureHandle = {
    stop(): Promise<void>;
    refreshHistory?(): Promise<void>;
  };
  const captures = new Map<
    AiClientConnectionId,
    CaptureHandle & { historyPending: boolean }
  >();
  const grokWatchers = new Map<
    "cli" | "desktop",
    CaptureHandle & { revision: number }
  >();
  const grokHistory = new Map<
    "cli" | "desktop",
    CaptureHandle & { id: string }
  >();
  let connectionTimer: NodeJS.Timeout | undefined;
  let reconciling: Promise<void> = Promise.resolve();
  const stopCaptures = async () => {
    clearInterval(connectionTimer);
    await reconciling;
    const running = [
      ...captures.values(),
      ...grokWatchers.values(),
      ...grokHistory.values()
    ];
    grokHistory.clear();
    grokWatchers.clear();
    captures.clear();
    await Promise.all(running.map((capture) => capture.stop()));
  };
  let capabilityPublisher: AiClientCapabilityPublisherHandle | null = null;
  try {
    lcmWorkWatcher = lcmSummaryService
      ? await dependencies.watchKoedLocalWork(
          koedHome,
          "lcm-summary",
          () => lcmSummaryService.nudge("local_summary_work_ready"),
          (error) => logger.warn({ err: error }, "local LCM work signal failed")
        )
      : null;
    curatedMemoryReviewService = dependencies.startCuratedMemoryReviewService(
      backgroundClient,
      {
        workerConfig: resolveCuratedMemoryReviewConfig(environment)
      }
    );
    const historicalEnabled =
      !newConversationsOnly(environment) &&
      historicalImportEnabledByEnvironment(environment);
    const codexWatcherEnabled =
      environment.MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED?.trim().toLowerCase() !==
      "false";
    const claudeWatcherEnabled =
      environment.MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED?.trim().toLowerCase() !==
      "false";
    const piWatcherEnabled =
      environment.MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED?.trim().toLowerCase() !==
        "false" && Boolean(dependencies.startPiTranscriptWatcher);
    // Admission is advisory rather than a reservation. Keep the complete
    // policy/admission/production operation under one provider-neutral lease
    // so independently resumed AI Clients cannot produce historical batches
    // concurrently.
    const historicalBatchScheduler = createHistoricalBatchScheduler();
    const historyConfig = historicalEnabled
      ? readHistoricalWindowConfig(environment)
      : undefined;
    const startHistory = <Candidate>(
      aiClient: string,
      adapter: HistoricalProviderAdapter<Candidate>,
      options?: { selectionScope: string; discoveryRetryMs: number }
    ) => {
      try {
        return startHistoricalIngestionCoordinator({
          adapter,
          koedHome,
          retryMs: 1_000,
          config: historyConfig,
          settleExcluded: (candidateIds) =>
            settleExcludedHistoricalSources(
              backgroundClient,
              aiClient,
              candidateIds
            ),
          ...options,
          batchScheduler: historicalBatchScheduler,
          onError: (code) =>
            logger.warn(
              { aiClient, code },
              // A failed pass or a skipped Conversation.
              "automatic historical ingestion reported a problem"
            )
        });
      } catch (error) {
        logger.warn(
          { aiClient, code: historicalPassErrorCode(error) },
          "historical ingestion could not resume"
        );
        return null;
      }
    };
    const watcherEnabled: Record<AiClientConnectionId, boolean> = {
      codex: codexWatcherEnabled,
      claude: claudeWatcherEnabled,
      pi: piWatcherEnabled,
      antigravity:
        (environment.KOED_HEADLESS_FUTURE_CAPTURE_ONLY !== "1" ||
          environment.MEMORY_ANTIGRAVITY_TRANSCRIPT_WATCHER_ENABLED ===
            "true") &&
        Boolean(dependencies.startAntigravityTranscriptWatcher),
      "antigravity-app":
        (environment.KOED_HEADLESS_FUTURE_CAPTURE_ONLY !== "1" ||
          environment.MEMORY_ANTIGRAVITY_APP_TRANSCRIPT_WATCHER_ENABLED ===
            "true") &&
        Boolean(dependencies.startAntigravityTranscriptWatcher)
    };
    const startCapture = async (
      aiClient: AiClientConnectionId,
      historyPending: boolean
    ): Promise<CaptureHandle | null> => {
      const importHistory = historicalEnabled && !historyPending;
      // While waiting, use the live-only journal boundary for Claude and Pi.
      const liveEnvironment = historyPending
        ? { ...environment, MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS: "none" }
        : environment;
      if (aiClient === "antigravity" || aiClient === "antigravity-app") {
        const surface = aiClient === "antigravity-app" ? "app" : "cli";
        let history:
          | {
              consentId: string;
              stop: () => Promise<void>;
            }
          | undefined;
        const stopHistory = async () => {
          const previous = history;
          history = undefined;
          await previous?.stop();
        };
        const readConsentId = () =>
          readAntigravityHistoricalImportConsent(koedHome, aiClient)?.id;
        const readLiveConsent = () =>
          readAntigravityLiveCaptureConsent(koedHome, aiClient);
        try {
          const registration = readAntigravityCaptureRegistration(
            koedHome,
            surface
          );
          if (!registration) return null;
          const createAdapter = importHistory
            ? dependencies.createAntigravityHistoricalProviderAdapter
            : undefined;
          const refreshHistory = async () => {
            if (!createAdapter) return;
            const consentId = readConsentId();
            if (history && history.consentId !== consentId) await stopHistory();
            const live = readLiveConsent();
            if (!consentId || !live || history) return;
            const controller = new AbortController();
            const handle = startHistory(
              aiClient,
              createAdapter({
                client: backgroundClient,
                home: registration.home,
                koedHome,
                executablePath: registration.executablePath,
                surface,
                env: environment,
                liveAfterMs: Date.parse(live.updatedAt),
                consentId,
                readConsentId,
                signal: controller.signal
              }),
              { selectionScope: consentId, discoveryRetryMs: 20_000 }
            );
            if (!handle) {
              controller.abort();
              return;
            }
            history = {
              consentId,
              stop: async () => {
                controller.abort();
                await handle.stop();
              }
            };
          };
          await refreshHistory();
          const watcher = await dependencies.startAntigravityTranscriptWatcher!(
            {
              client: backgroundClient,
              executablePath: registration.executablePath,
              home: registration.home,
              surface,
              koedHome,
              env: environment,
              readConsent: readLiveConsent,
              onError: (code) =>
                logger.warn(
                  { aiClient, code },
                  "Antigravity capture unavailable"
                )
            }
          );
          return {
            refreshHistory,
            stop: async () => {
              await Promise.all([watcher.stop(), stopHistory()]);
            }
          };
        } catch {
          await stopHistory();
          logger.warn({ aiClient }, "Antigravity capture could not start");
          return null;
        }
      }
      if (aiClient === "codex") {
        const history = importHistory
          ? startHistory(
              "codex",
              createCodexHistoricalProviderAdapter({
                client: backgroundClient,
                config: resolveCodexHistoricalIngestionConfig(environment)
              })
            )
          : null;
        try {
          const watcher = dependencies.startCodexTranscriptWatcher(
            backgroundClient,
            resolveCodexTranscriptWatcherConfig(environment),
            history ?? undefined
          );
          return {
            stop: async () => {
              await Promise.all([watcher.stop(), history?.stop()]);
            }
          };
        } catch (error) {
          await history?.stop().catch((cleanupError) => {
            logger.warn(
              { err: cleanupError, aiClient },
              "historical capture cleanup failed"
            );
          });
          throw error;
        }
      }
      const createAdapter =
        aiClient === "claude"
          ? dependencies.createClaudeHistoricalProviderAdapter
          : dependencies.createPiHistoricalProviderAdapter;
      const history =
        importHistory && createAdapter
          ? startHistory(
              aiClient,
              createAdapter({ client: backgroundClient, env: environment })
            )
          : null;
      try {
        const watcher =
          aiClient === "claude"
            ? dependencies.startClaudeTranscriptWatcher(
                backgroundClient,
                liveEnvironment
              )
            : dependencies.startPiTranscriptWatcher!(
                backgroundClient,
                liveEnvironment,
                history ? piHistoryLookup(history) : undefined
              );
        return {
          stop: async () => {
            await Promise.all([watcher.stop(), history?.stop()]);
          }
        };
      } catch (error) {
        await history?.stop().catch((cleanupError) => {
          logger.warn(
            { err: cleanupError, aiClient },
            "historical capture cleanup failed"
          );
        });
        throw error;
      }
    };
    // Koed reads an AI Client only while the User has connected it. Koed
    // Server records explicit connections after setup; follow that
    // record so connecting or disconnecting takes effect without a restart.
    let grokCliRevision: number | undefined;
    let antigravityConnectionRevision: number | undefined;
    let antigravityProfileState: "default" | "isolated" | "invalid" = "default";
    let antigravityDiscoveryAfter = 0;
    const reconcileCaptures = async () => {
      let connections = readAiClientConnections(koedHome);
      const grokRevision = connections?.clients["grok-build"]?.cli?.revision;
      if (grokRevision !== grokCliRevision) {
        grokCliRevision = grokRevision;
        void capabilityPublisher
          ?.refresh("grok-build")
          .catch((error) =>
            logger.warn({ err: error }, "Grok Build capability refresh failed")
          );
      }
      const startGrok = dependencies.startGrokBuildWatcher;
      if (startGrok && environment.KOED_HEADLESS_FUTURE_CAPTURE_ONLY !== "1") {
        const installations = ["cli", "desktop"] as const;
        const grok = connections?.clients["grok-build"];
        if (grok && historicalEnabled) {
          const waiting = installations.filter(
            (id) => grok[id]?.historyAwaitingRange
          );
          if (waiting.length) {
            // Promote only the confirmed range choice. An explicit Stop import
            // or Disconnect changes the revision and wins over this read.
            setGrokBuildHistory(koedHome, waiting, grok.revision, true);
            connections = readAiClientConnections(koedHome);
          }
        }
        for (const installation of installations) {
          const grant = connections?.clients["grok-build"]?.[installation];
          const id = historicalEnabled ? grant?.historyId : undefined;
          const previous = grokHistory.get(installation);
          if (previous?.id !== id) {
            await previous?.stop();
            grokHistory.delete(installation);
            if (id) {
              const controller = new AbortController();
              const adapter = createGrokBuildHistoricalProvider(
                backgroundClient,
                koedHome,
                installation,
                id,
                controller.signal
              );
              const history = startHistory(adapter.aiClient, adapter, {
                selectionScope: id,
                discoveryRetryMs: 30_000
              });
              if (history)
                grokHistory.set(installation, {
                  id,
                  async stop() {
                    controller.abort();
                    await history.stop();
                  }
                });
            }
          }
          const running = grokWatchers.get(installation);
          if (running?.revision === grant?.revision) continue;
          await running?.stop();
          grokWatchers.delete(installation);
          if (grant) {
            const onError = () =>
              logger.warn({ installation }, "Grok Build Capture unavailable");
            try {
              const watcher = await startGrok(
                backgroundClient,
                koedHome,
                installation,
                onError
              );
              grokWatchers.set(installation, {
                ...watcher,
                revision: grant.revision
              });
            } catch {
              onError();
            }
          }
        }
      }
      const antigravity = connections?.clients.antigravity;
      let discovered = false;
      if (
        antigravity?.connected &&
        antigravity.antigravityUnified &&
        watcherEnabled["antigravity-app"] &&
        (antigravity.revision !== antigravityConnectionRevision ||
          antigravityDiscoveryAfter <= Date.now())
      ) {
        antigravityDiscoveryAfter = Date.now() + 20_000;
        discovered =
          (await dependencies.discoverConnectedAntigravityInstallations?.(
            { ...environment, KOED_HOME: koedHome },
            () =>
              logger.warn(
                "Could not verify a newly detected Antigravity installation"
              )
          )) ?? false;
        connections = readAiClientConnections(koedHome);
      }
      const revision = connections?.clients.antigravity?.revision;
      let profile: typeof antigravityProfileState;
      try {
        profile = readAntigravityMemoryProfileHome(koedHome)
          ? "isolated"
          : "default";
      } catch {
        profile = "invalid";
      }
      if (
        discovered ||
        revision !== antigravityConnectionRevision ||
        profile !== antigravityProfileState
      ) {
        antigravityConnectionRevision = revision;
        antigravityProfileState = profile;
        void capabilityPublisher?.refresh("antigravity").catch((error) => {
          logger.warn({ err: error }, "Antigravity capability refresh failed");
        });
      }
      for (const aiClient of AI_CLIENT_CONNECTION_IDS) {
        const wanted =
          watcherEnabled[aiClient] &&
          isAiClientConnected(connections, aiClient);
        // With a live-only range, confirmation changes no watcher behaviour.
        const historyPending =
          !newConversationsOnly(environment) &&
          connectionForAiClient(connections, aiClient)?.historyPending === true;
        let running = captures.get(aiClient);
        // A confirmation can leave the range unchanged and the runtime running.
        // Reattach only the affected watchers with their history coordinators.
        if (wanted && running && running.historyPending !== historyPending) {
          await running.stop();
          captures.delete(aiClient);
          running = undefined;
        }
        if (wanted && !running) {
          const capture = await startCapture(aiClient, historyPending);
          if (capture) {
            captures.set(aiClient, { ...capture, historyPending });
            logger.info({ aiClient }, "AI Client capture started");
          }
        } else if (!wanted && running) {
          captures.delete(aiClient);
          await running.stop();
          logger.info({ aiClient }, "AI Client capture stopped");
        } else if (wanted) {
          await running?.refreshHistory?.();
        }
      }
    };
    await reconcileCaptures();
    connectionTimer = setInterval(() => {
      reconciling = reconciling.then(reconcileCaptures).catch((error) => {
        logger.warn({ err: error }, "AI Client capture update failed");
      });
    }, AI_CLIENT_CONNECTION_POLL_MS);
    connectionTimer.unref();
    if (dependencies.startAiClientCapabilityPublisher) {
      capabilityPublisher = dependencies.startAiClientCapabilityPublisher(
        apiClient,
        environment
      );
      void capabilityPublisher.refresh().catch((error) => {
        logger.warn(
          { err: error },
          "local AI Client capability publication failed"
        );
      });
    }
    const executor = dependencies.createExecutor(apiClient, environment, {
      teamRecallAvailable,
      lcmSummaryService,
      curatedMemoryReviewService
    });
    return {
      executor,
      capabilityPublisher: capabilityPublisher ?? undefined,
      async close() {
        backgroundClient.closeBackgroundRequests();
        capabilityPublisher?.stop();
        lcmWorkWatcher?.stop();
        lcmSummaryService?.stop();
        curatedMemoryReviewService?.stop();
        await stopCaptures();
      }
    };
  } catch (error) {
    backgroundClient.closeBackgroundRequests();
    lcmWorkWatcher?.stop();
    lcmSummaryService?.stop();
    curatedMemoryReviewService?.stop();
    capabilityPublisher?.stop();
    await stopCaptures();
    throw error;
  }
};

const piKinArtifact = z.object({
  artifact: z.object({ sessionId: z.string().uuid() })
});
const piKinPolicy = z.object({
  policy: z.object({
    captureState: z.literal("enabled"),
    visibility: z.literal("personal"),
    paused: z.literal(false)
  })
});

const createPiKinLiveness = (
  apiClient: MemoryApiClient,
  environment: NodeJS.ProcessEnv,
  koedHome: string,
  runtimeAuthorization: string
) => {
  const url = URL.canParse(apiClient.config.apiUrl)
    ? new URL(apiClient.config.apiUrl)
    : null;
  const enabled = Boolean(
    url &&
    isLoopbackHostname(url.hostname) &&
    ["http:", "https:"].includes(url.protocol) &&
    apiClient.config.apiToken &&
    !apiClient.config.authorizationProvider &&
    environment.MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED?.trim().toLowerCase() !==
      "false"
  );
  return new PiKinLiveness({
    connectionRevision: () => {
      if (!enabled) return undefined;
      const pi = readAiClientConnections(koedHome)?.clients.pi;
      return pi?.connected ? pi.revision : undefined;
    },
    resolveSession: async (externalSessionId, signal) => {
      const match = piKinArtifact.safeParse(
        await apiClient.lookupConversationSourceArtifact(
          { sourceKind: "pi", externalSessionId },
          { signal, runtimeAuthorization }
        )
      );
      return match.data?.artifact.sessionId;
    },
    allowsPersonalStatus: async (sessionId, signal) =>
      piKinPolicy.safeParse(
        await apiClient.getEffectiveCapturePolicy(
          { sessionId },
          { signal, runtimeAuthorization }
        )
      ).success
  });
};

export const startLocalAiRuntime = async ({
  environment = process.env,
  config = defaultConfig(environment),
  host = "127.0.0.1",
  port = 0,
  serviceFactory = startDefaultLocalAiRuntimeServices,
  sessionTitleWorkerConfig,
  allowTeamRuntime = false
}: StartLocalAiRuntimeOptions = {}): Promise<LocalAiRuntimeHandle> => {
  const koedHome = resolveKoedHome(environment);
  const teamRecallAvailable =
    environment.KOED_HEADLESS_FUTURE_CAPTURE_ONLY === "1"
      ? allowTeamRuntime
      : resolveTeamCollaborationEnabled(environment);
  const registrationPath = localRuntimeRegistrationPath(koedHome);
  const apiClient = new LocalRecallMemoryApiClient(
    config,
    koedHome,
    environment
  );
  const services = await serviceFactory({
    apiClient,
    environment,
    koedHome,
    teamRecallAvailable,
    ...(sessionTitleWorkerConfig ? { sessionTitleWorkerConfig } : {})
  });
  const executor = services.executor;
  const maxActiveAnswers = positiveInteger(
    environment.KOED_LOCAL_AI_RUNTIME_MAX_ACTIVE_ANSWERS,
    LOCAL_AI_RUNTIME_DEFAULT_MAX_ACTIVE_ANSWERS
  );
  const maxQueuedAnswers = positiveInteger(
    environment.KOED_LOCAL_AI_RUNTIME_MAX_QUEUED_ANSWERS,
    LOCAL_AI_RUNTIME_DEFAULT_MAX_QUEUED_ANSWERS
  );
  const answerCapacity = new AnswerExecutionCapacity(maxActiveAnswers);
  const answerAdmission = new BlockingAnswerAdmission(
    answerCapacity,
    maxQueuedAnswers
  );
  const taskCoordinator = executor.executeMemoryAnswerTask
    ? createMemoryAnswerTaskCoordinator(
        apiClient,
        environment,
        allowTeamRuntime
      )
    : null;
  const taskScheduler = executor.executeMemoryAnswerTask
    ? new MemoryAnswerTaskScheduler(
        taskCoordinator!,
        {
          executeMemoryAnswerTask: (
            input,
            caller,
            taskId,
            signal,
            onProgress,
            context
          ) =>
            executor.executeMemoryAnswerTask!(
              input,
              caller,
              taskId,
              signal,
              onProgress,
              context
            )
        },
        {
          executionCapacity: answerCapacity,
          executionContextForTask: taskCoordinator!.executionContextForTask,
          maxQueued: maxQueuedAnswers,
          noProgressTimeoutMs: positiveInteger(
            environment.MEMORY_ANSWER_NO_PROGRESS_TIMEOUT_MS,
            5 * 60_000
          ),
          hardTimeoutMs: positiveInteger(
            environment.MEMORY_ANSWER_HARD_TIMEOUT_MS,
            30 * 60_000
          )
        }
      )
    : null;
  const taskRuntime = taskScheduler
    ? new MemoryAnswerTaskRuntime(taskScheduler)
    : null;
  const authorization = `Bearer ${randomBytes(32).toString("base64url")}`;
  const activeRequests = new Set<AbortController>();
  const piKin = createPiKinLiveness(
    apiClient,
    environment,
    koedHome,
    authorization
  );
  const floatingKinHistory = new FloatingKinHistory(
    apiClient,
    answerAdmission,
    authorization
  );
  const conversationSummaryHistory = new FloatingKinHistory(
    apiClient,
    answerAdmission,
    authorization,
    24 * 60 * 60_000
  );
  const projectSummaryHistory = new FloatingKinHistory(
    apiClient,
    answerAdmission,
    authorization,
    24 * 60 * 60_000
  );
  const pendingPageSummaries = new Set<string>();

  const server = http.createServer((request, response) => {
    void (async () => {
      if (!authorized(request.headers.authorization, authorization)) {
        json(response, 401, { error: "Local AI runtime authorization failed" });
        return;
      }
      const requestAbort = new AbortController();
      activeRequests.add(requestAbort);
      request.once("aborted", () => requestAbort.abort());
      response.once("close", () => {
        if (!response.writableEnded) requestAbort.abort();
      });
      try {
        const requestUrl = new URL(request.url ?? "/", `http://${host}`);
        if (
          request.method === "POST" &&
          requestUrl.pathname === "/v1/capture/folder-context"
        ) {
          const input = z
            .object({
              sourceKind: z.literal("pi"),
              externalSessionId: z.string().min(1).max(1024),
              cwd: z.string().min(1).max(8192),
              newConversation: z.boolean()
            })
            .strict()
            .parse(await readJsonBody(request));
          await resolveCaptureFolderObservation({ ...input, env: environment });
          json(response, 200, { ok: true });
          return;
        }
        if (
          request.method === "POST" &&
          requestUrl.pathname === "/v1/capture/pi-liveness"
        ) {
          const input = piKinSignalSchema.parse(await readJsonBody(request));
          const signal = AbortSignal.any([
            requestAbort.signal,
            AbortSignal.timeout(2_000)
          ]);
          await piKin.update(input, signal);
          if (!requestAbort.signal.aborted) json(response, 200, { ok: true });
          return;
        }
        if (request.method === "GET" && requestUrl.pathname === "/ready") {
          json(response, 200, {
            ok: true,
            protocolVersion: LOCAL_AI_RUNTIME_PROTOCOL_VERSION,
            memoryAnswers:
              taskScheduler?.diagnostics ?? answerAdmission.diagnostics
          });
          return;
        }
        if (
          request.method === "GET" &&
          requestUrl.pathname === "/v1/capabilities"
        ) {
          const capabilities = await executor.capabilities();
          json(response, 200, {
            protocolVersion: LOCAL_AI_RUNTIME_PROTOCOL_VERSION,
            curatedMemoryIntakeAvailable:
              capabilities.curatedMemoryIntakeAvailable,
            supportedTools: teamRecallAvailable
              ? localRuntimeToolNames
              : localRuntimeToolNames.filter(
                  (name) => name !== "memory_workspaces"
                ),
            memoryAnswerTeamBackendAvailable: teamRecallAvailable
          });
          return;
        }
        if (
          request.method === "POST" &&
          requestUrl.pathname === "/v1/capabilities/refresh"
        ) {
          if (!services.capabilityPublisher) {
            json(response, 503, {
              error: "Local AI Client capability publisher is unavailable"
            });
            return;
          }
          const driver = z
            .enum(["codex", "claude", "pi", "antigravity", "grok-build"])
            .optional()
            .parse(requestUrl.searchParams.get("driver") ?? undefined);
          const publications =
            await services.capabilityPublisher.refresh(driver);
          const failed = publications.filter(
            (publication) => !publication.published
          );
          json(response, failed.length > 0 ? 503 : 200, {
            protocolVersion: LOCAL_AI_RUNTIME_PROTOCOL_VERSION,
            publications,
            ...(failed.length > 0
              ? {
                  error: `Capability refresh failed for ${failed.length} AI Client instance${failed.length === 1 ? "" : "s"}`
                }
              : {})
          });
          return;
        }
        if (
          request.method === "POST" &&
          (requestUrl.pathname === "/v1/desktop/floating-kin/summary/latest" ||
            requestUrl.pathname === "/v1/desktop/floating-kin/summary/open")
        ) {
          const target = floatingKinSummaryTargetSchema.parse(
            await readJsonBody(request)
          );
          const opened = await floatingKinHistory.open(
            target,
            requestAbort.signal
          );
          const metadata: FloatingKinSummaryLatest = {
            action: opened?.action ?? null
          };
          if (!requestAbort.signal.aborted) {
            json(
              response,
              200,
              requestUrl.pathname.endsWith("/latest") ? metadata : opened
            );
          }
          return;
        }
        if (
          request.method === "POST" &&
          requestUrl.pathname === "/v1/desktop/floating-kin/summary"
        ) {
          const input = floatingKinSummaryRequestSchema.parse(
            await readJsonBody(request)
          );
          const summary = await summarizeFloatingKin(
            apiClient,
            answerAdmission,
            environment,
            input,
            authorization,
            requestAbort.signal,
            floatingKinHistory
          );
          if (!requestAbort.signal.aborted) json(response, 200, summary);
          return;
        }
        if (
          request.method === "POST" &&
          requestUrl.pathname === "/v1/desktop/floating-kin/summary/read-batch"
        ) {
          const { targets } = pageSummaryBatchRequestSchema.parse(
            await readJsonBody(request)
          );
          const result = await readPageSummaries(
            apiClient,
            environment,
            targets,
            authorization,
            requestAbort.signal,
            (target) =>
              target.action === "project"
                ? projectSummaryHistory
                : conversationSummaryHistory
          );
          if (!requestAbort.signal.aborted) json(response, 200, result);
          return;
        }
        const pageSummaryPath =
          /^\/v1\/desktop\/floating-kin\/summary\/(conversation|project)\/(read|refresh)$/u.exec(
            requestUrl.pathname
          );
        if (request.method === "POST" && pageSummaryPath) {
          const body = await readJsonBody(request);
          const input =
            pageSummaryPath[1] === "project"
              ? {
                  action: "project" as const,
                  ...projectPageSummaryRequestSchema.parse(body)
                }
              : {
                  action: "conversation" as const,
                  ...conversationSummaryRequestSchema.parse(body)
                };
          const history =
            input.action === "project"
              ? projectSummaryHistory
              : conversationSummaryHistory;
          if (pageSummaryPath[2] === "read") {
            const state = await readPageSummary(
              apiClient,
              environment,
              input,
              authorization,
              requestAbort.signal,
              history
            );
            if (!requestAbort.signal.aborted) json(response, 200, state);
            return;
          }
          const key =
            input.action === "project"
              ? `project:${input.projectId}`
              : `conversation:${input.sessionId}`;
          if (pendingPageSummaries.has(key)) {
            json(response, 200, { status: "busy" });
            return;
          }
          pendingPageSummaries.add(key);
          try {
            const summary = await summarizeFloatingKin(
              apiClient,
              answerAdmission,
              environment,
              input,
              authorization,
              requestAbort.signal,
              history,
              { page: true }
            );
            if (!requestAbort.signal.aborted) json(response, 200, summary);
          } finally {
            pendingPageSummaries.delete(key);
          }
          return;
        }
        if (
          request.method === "POST" &&
          requestUrl.pathname === "/v1/desktop/floating-kin/preview"
        ) {
          const input = floatingKinPreviewRequestSchema.parse(
            await readJsonBody(request)
          );
          const signal = AbortSignal.any([
            requestAbort.signal,
            AbortSignal.timeout(5_000)
          ]);
          try {
            const preview = await apiClient.readFloatingKinPreview(
              input,
              authorization,
              signal
            );
            signal.throwIfAborted();
            json(response, 200, preview);
          } catch {
            if (!requestAbort.signal.aborted) {
              json(response, 503, {
                error: "Floating Kin preview is unavailable"
              });
            }
          }
          return;
        }
        if (
          request.method === "GET" &&
          requestUrl.pathname === "/v1/desktop/floating-kin/activity"
        ) {
          const signal = AbortSignal.any([
            requestAbort.signal,
            AbortSignal.timeout(5_000)
          ]);
          try {
            const activity = await apiClient.readFloatingKinActivity(
              authorization,
              signal
            );
            signal.throwIfAborted();
            const decorated = await piKin.decorate(
              activity,
              AbortSignal.any([signal, AbortSignal.timeout(1_000)])
            );
            if (!requestAbort.signal.aborted) json(response, 200, decorated);
          } catch {
            if (!requestAbort.signal.aborted) {
              json(response, 503, {
                error: "Floating Kin activity is unavailable"
              });
            }
          }
          return;
        }
        if (
          request.method === "POST" &&
          requestUrl.pathname === "/v1/desktop/recommendations"
        ) {
          const release = answerCapacity.tryAcquire();
          if (!release) {
            json(response, 429, { error: "Runtime busy" });
            return;
          }
          try {
            const result = await runRecommendationReview(
              await readJsonBody(request),
              apiClient,
              authorization,
              koedHome,
              environment,
              requestAbort.signal
            );
            if (!requestAbort.signal.aborted) json(response, 200, result);
          } catch {
            if (!requestAbort.signal.aborted)
              json(response, 503, { error: "Review unavailable" });
          } finally {
            release();
          }
          return;
        }
        if (
          request.method === "POST" &&
          requestUrl.pathname === "/v1/desktop/ask"
        ) {
          if (!executor.executeDesktopAsk) {
            json(response, 503, { error: "Desktop Ask is unavailable" });
            return;
          }
          const parsed = desktopAskRequestSchema.parse(
            await readJsonBody(request)
          );
          const release = await answerAdmission.acquire(requestAbort.signal);
          try {
            const result = await executor.executeDesktopAsk(
              parsed.input,
              parsed.caller,
              requestAbort.signal
            );
            if (!requestAbort.signal.aborted) json(response, 200, result);
          } finally {
            release();
          }
          return;
        }
        if (
          request.method === "POST" &&
          requestUrl.pathname === "/v1/tasks/memory-answer"
        ) {
          if (!taskRuntime) {
            json(response, 503, {
              error: "Durable Memory Answer is unavailable"
            });
            return;
          }
          const parsed = toolRequestSchema.parse(await readJsonBody(request));
          const task = await taskRuntime.start(parsed);
          json(response, 202, { task });
          return;
        }
        if (
          taskRuntime &&
          (await taskRuntime.handleResourceRoute(
            request,
            response,
            requestUrl,
            json
          ))
        ) {
          return;
        }
        const toolPrefix = "/v1/tools/";
        if (
          request.method !== "POST" ||
          !requestUrl.pathname.startsWith(toolPrefix)
        ) {
          json(response, 404, { error: "Local AI runtime route not found" });
          return;
        }
        const toolName = decodeURIComponent(
          requestUrl.pathname.slice(toolPrefix.length)
        );
        if (!localRuntimeToolNames.includes(toolName as LocalRuntimeToolName)) {
          json(response, 404, { error: "Unknown Koed memory tool" });
          return;
        }
        if (toolName === "memory_workspaces" && !teamRecallAvailable) {
          json(response, 403, {
            error: "Team Workspace access is not granted"
          });
          return;
        }
        const parsed = toolRequestSchema.parse(await readJsonBody(request));
        if (toolName === "memory_answer" && taskRuntime) {
          const result = await taskRuntime.executeBlocking(
            parsed,
            requestAbort.signal
          );
          if (!requestAbort.signal.aborted) json(response, 200, result);
          return;
        }
        const release =
          toolName === "memory_answer"
            ? await answerAdmission.acquire(requestAbort.signal)
            : () => undefined;
        try {
          const result = await executor.execute(
            toolName as LocalRuntimeToolName,
            parsed.input,
            parsed.caller,
            requestAbort.signal
          );
          if (!requestAbort.signal.aborted) json(response, 200, result);
        } finally {
          release();
        }
      } catch (error) {
        if (requestAbort.signal.aborted) return;
        const failure = runtimeFailure(
          error,
          (request.url ?? "").startsWith("/v1/tasks/")
        );
        logger.warn(
          { err: error, statusCode: failure.statusCode },
          "local AI runtime request failed"
        );
        if (response.headersSent) {
          response.end();
          return;
        }
        json(response, failure.statusCode, {
          ...(failure.errorCode ? { errorCode: failure.errorCode } : {}),
          ...(failure.retryAfterMs !== undefined
            ? { retryAfterMs: failure.retryAfterMs }
            : {}),
          ...(failure.rateLimitSource
            ? { rateLimitSource: failure.rateLimitSource }
            : {}),
          error: failure.message
        });
      } finally {
        activeRequests.delete(requestAbort);
      }
    })();
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Local AI runtime did not bind a TCP port");
    }
    const url = `http://${host}:${address.port}`;
    writeRegistration(registrationPath, {
      protocolVersion: LOCAL_AI_RUNTIME_PROTOCOL_VERSION,
      url,
      authorization,
      pid: process.pid,
      startedAt: new Date().toISOString()
    });
    logger.info({ url }, "Koed local AI runtime started");

    let closed = false;
    return {
      url,
      async close() {
        if (closed) return;
        closed = true;
        removeOwnedRegistration(registrationPath);
        floatingKinHistory.close();
        conversationSummaryHistory.close();
        projectSummaryHistory.close();
        for (const controller of activeRequests) {
          controller.abort(new Error("Koed local AI runtime is shutting down"));
        }
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
        await taskScheduler?.close();
        answerAdmission.close();
        await services.close();
      }
    };
  } catch (error) {
    floatingKinHistory.close();
    conversationSummaryHistory.close();
    projectSummaryHistory.close();
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await taskScheduler?.close();
    answerAdmission.close();
    await services.close();
    throw error;
  }
};
