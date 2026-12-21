import { maintainUpstreamCapabilities } from "./upstream-capability-maintenance.js";
import { startDeviceRequestService } from "./personal-device-request.js";
import { redeemPairingLink } from "./personal-sync.js";
import { createPdsApplicationSecretStore } from "@koed-labs/shared";
import {
  historicalImportEnabledByEnvironment,
  parseHistoryPreference
} from "@koed-labs/shared/historical-ingestion-progress";
import {
  spawn as nodeSpawn,
  spawnSync as nodeSpawnSync,
  type ChildProcess,
  type SpawnSyncReturns
} from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  assertKoedAppRuntimeAvailable,
  resolveKoedAppRuntime,
  resolveKoedAppRuntimeExecution,
  resolveKoedRuntimeOwner
} from "./app-runtime.js";
import type { KoedAppRuntime } from "./app-runtime.js";
import {
  calculateRuntimeRequirements,
  resolveEffectiveRuntimeConfig
} from "./effective-runtime-config.js";
import { pinAndResolvePackagedRuntime } from "./service-runtime-selection.js";
import { removeOwnedRuntimeState, writeRuntimeState } from "./runtime-state.js";
import { hasReleaseRuntime } from "./runtime-artifact-source.js";
import {
  readCurrentRuntimeOwner,
  removeStaleGenerationPin,
  withLifecycleLock,
  withSourceNativeStartLock
} from "./generation-lifecycle.js";
import {
  resolveDesktopRuntimeOwner,
  validateDesktopRuntimeCapability,
  type DesktopRuntimeCapability
} from "./desktop-runtime-capability.js";
import {
  observeRuntimeLifecycle,
  runtimeOwnedBy
} from "./runtime-lifecycle.js";
import { resolveKoedServerConfig, type KoedServerConfig } from "./config.js";
import { migrateHistoryRange } from "./history-upgrade.js";
import {
  resolveActiveIntegrationApiToken,
  resolveLocalApiToken,
  writeLocalAppCredential
} from "./credentials.js";
import {
  environmentWithRepoEnv,
  loadRepoEnv,
  resolveApiUrl
} from "./env-file.js";
import {
  embeddingServiceLeadsProcessGroup,
  nativeLlamaServerOverride,
  startLocalEmbeddingRuntime
} from "./local-embedding-runtime.js";
import { startLocalPrivacyRuntime } from "./local-privacy-runtime.js";
import { resolveLocalModelManifest } from "./local-models-runtime.js";
import {
  ensurePackagedLocalServiceSecrets,
  localServiceSecretsPath
} from "./local-service-secrets.js";
import {
  hasCompletePostgresOverride,
  startLocalPostgresRuntime,
  stopLocalPostgresRuntime
} from "./local-postgres-runtime.js";
import {
  ensureKoedHome,
  resolveKoedServerPaths,
  type KoedServerPaths
} from "./paths.js";
import { allocateAndPersistLocalPorts } from "./ports.js";
import {
  BACKGROUND_NICE_ENV,
  lowerBackgroundServicePriority
} from "./process-priority.js";
import { applyResourceProfile } from "./resource-profile.js";
import { ensureDeviceIdentity } from "./device-identity.js";
import {
  collectKoedServerStartupStatus,
  koedServerStartupBlockingComponentIds,
  type KoedServerStartupBlockingComponentId
} from "./status.js";
import {
  acquireKoedServerSupervisorLock,
  releaseKoedServerSupervisorLock,
  resolveProcessIdentity
} from "./supervisor-lock.js";

import { maintainSupervisorLog } from "./supervisor-log.js";
import { monitorSupervisorExitRequest } from "./supervisor-exit-request.js";
import { getMacDesktopRuntimeUpdateGate } from "./desktop-runtime-update.js";
import type {
  KoedServerRuntimeState,
  KoedServerStartupStatus
} from "./types.js";
import {
  provisionDesktopApiToken,
  provisionLocalApiToken
} from "./local-api-token.js";
import { migrateKoedOwnedCodexRegistrationBestEffort } from "./ai-client-registry.js";
import { bundledPdsSecretProviderEnvironment } from "./application-secret-provider.js";
export {
  provisionDesktopApiToken,
  provisionDesktopLocalCredential
} from "./local-api-token.js";

const localRuntimeFailureDetails = (details: unknown): string => {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return "";
  }
  const result = details as { exitCode?: unknown; stderr?: unknown };
  const exitCode = typeof result.exitCode === "number" ? result.exitCode : null;
  const stderr =
    typeof result.stderr === "string"
      ? result.stderr.trim().slice(0, 2_000)
      : "";
  const parts = [
    exitCode === null ? null : `exit code ${exitCode}`,
    stderr || null
  ].filter((part): part is string => Boolean(part));
  return parts.length ? ` (${parts.join(": ")})` : "";
};

const startupComponentLabels: Record<
  KoedServerStartupBlockingComponentId,
  string
> = {
  api: "API",
  database: "database",
  redis: "Redis",
  workerQueues: "Worker/queue",
  embeddingService: "Embedding Service",
  privacyService: "Privacy Filter Service",
  localAiRuntime: "Local AI Runtime",
  apiToken: "Personal API Token"
};

const startupBlockingSummary = (
  status: KoedServerStartupStatus,
  componentIds: readonly KoedServerStartupBlockingComponentId[] = koedServerStartupBlockingComponentIds(
    status.runtimeMode
  )
): string => {
  const blockers = componentIds.flatMap((componentId) => {
    const component = status[componentId];
    return component.state === "healthy"
      ? []
      : [`${startupComponentLabels[componentId]} (${component.state})`];
  });
  return blockers.length > 0 ? blockers.join(", ") : "unknown";
};

type SpawnSyncLike = (
  command: string,
  args: string[],
  options?: Parameters<typeof nodeSpawnSync>[2]
) => SpawnSyncReturns<string>;

type SpawnLike = (
  command: string,
  args: string[],
  options?: Parameters<typeof nodeSpawn>[2]
) => ChildProcess;

export interface KoedServerStartOptions {
  environment?: NodeJS.ProcessEnv;
  stdio?: "inherit" | "pipe";
  pollIntervalMs?: number;
  timeoutMs?: number;
  spawnSync?: SpawnSyncLike;
  spawn?: SpawnLike;
  collectStatus?: typeof collectKoedServerStartupStatus;
  provisionLocalApiToken?: typeof provisionLocalApiToken;
  signal?: AbortSignal;
  desktopRuntimeCapability?: DesktopRuntimeCapability;
  desktopUpdateId?: string;
  onExplicitStopRequest?: () => void;
  /** Private supervisor status readers may use the effective service credentials. */
  onReady?: (serviceEnvironment: NodeJS.ProcessEnv) => void;
}

const runCommand = (
  paths: KoedServerPaths,
  label: string,
  command: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
  spawnSync: SpawnSyncLike,
  cwd = paths.repoRoot
): void => {
  console.log(`> ${label}`);
  const result = spawnSync(command, args, {
    cwd,
    env: environment,
    stdio: "inherit"
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status ?? 1}.`);
  }
};

const createOpaqueSecret = (prefix: string): string =>
  `${prefix}_${randomBytes(32).toString("base64url")}`;

const appProcessEnvironment = (
  environment: NodeJS.ProcessEnv
): NodeJS.ProcessEnv => {
  const output = { ...environment };
  delete output.PRIVACY_RUNTIME_CONTROL_TOKEN;
  return output;
};

const spawnManagedProcess = (
  paths: KoedServerPaths,
  label: string,
  command: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
  spawn: SpawnLike,
  cwd = paths.repoRoot,
  readiness?: "worker"
): ChildProcess => {
  console.log(`> Start ${label}`);
  const child = spawn(command, args, {
    cwd,
    env: readiness
      ? { ...environment, KOED_WORKER_READY_IPC: "1" }
      : environment,
    stdio: readiness ? ["inherit", "inherit", "inherit", "ipc"] : "inherit"
  });
  child.on("exit", (code) => {
    console.log(`${label} exited with code ${code ?? "signal"}.`);
  });
  return child;
};

const waitForHealthyOrReady = async ({
  environment,
  timeoutMs,
  pollIntervalMs,
  collectStatus,
  signal,
  isReady = (status) => status.ok
}: {
  environment: NodeJS.ProcessEnv;
  timeoutMs: number;
  pollIntervalMs: number;
  collectStatus: typeof collectKoedServerStartupStatus;
  signal: AbortSignal;
  isReady?: (
    status: Awaited<ReturnType<typeof collectKoedServerStartupStatus>>
  ) => boolean;
}) => {
  const startedAt = Date.now();
  signal.throwIfAborted();
  let lastStatus = await collectStatus(environment);
  while (true) {
    signal.throwIfAborted();
    if (isReady(lastStatus)) {
      return lastStatus;
    }
    if (Date.now() - startedAt >= timeoutMs) return lastStatus;
    await delay(pollIntervalMs, undefined, { signal });
    lastStatus = await collectStatus(environment);
  }
};

const resolveWorkQueueBackend = (
  value: string | undefined
): "bullmq" | "local" => (value?.trim() === "local" ? "local" : "bullmq");

const prefixedApiEnv = (
  environment: NodeJS.ProcessEnv,
  repoEnv: Record<string, string>,
  name: string
): string | undefined =>
  environment[`API_${name}`] ??
  environment[name] ??
  repoEnv[`API_${name}`] ??
  repoEnv[name];

const resolveEffectiveWorkQueueBackend = (
  config: KoedServerConfig,
  environment: NodeJS.ProcessEnv,
  repoEnv: Record<string, string>
): "bullmq" | "local" => {
  if (environment.WORK_QUEUE_BACKEND) {
    return resolveWorkQueueBackend(environment.WORK_QUEUE_BACKEND);
  }
  if (config.dependencyMode === "bundled-local") {
    return "local";
  }
  return resolveWorkQueueBackend(repoEnv.WORK_QUEUE_BACKEND);
};

const koedServerConfigEnvironment = (
  environment: NodeJS.ProcessEnv,
  repoEnv: Record<string, string>
): NodeJS.ProcessEnv => ({
  ...environment,
  KOED_RUNTIME_MODE: environment.KOED_RUNTIME_MODE ?? repoEnv.KOED_RUNTIME_MODE,
  KOED_DEPENDENCY_MODE:
    environment.KOED_DEPENDENCY_MODE ?? repoEnv.KOED_DEPENDENCY_MODE,
  KOED_EXTERNAL_DATABASE_URL:
    environment.KOED_EXTERNAL_DATABASE_URL ??
    repoEnv.KOED_EXTERNAL_DATABASE_URL,
  KOED_EXTERNAL_REDIS_URL:
    environment.KOED_EXTERNAL_REDIS_URL ?? repoEnv.KOED_EXTERNAL_REDIS_URL,
  KOED_EXTERNAL_EMBEDDING_SERVICE_URL:
    environment.KOED_EXTERNAL_EMBEDDING_SERVICE_URL ??
    repoEnv.KOED_EXTERNAL_EMBEDDING_SERVICE_URL,
  MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED:
    environment.MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED ??
    repoEnv.MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED,
  MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED:
    environment.MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED ??
    repoEnv.MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED,
  KOED_HARDWARE_ACCELERATION:
    environment.KOED_HARDWARE_ACCELERATION ?? repoEnv.KOED_HARDWARE_ACCELERATION
});

const bundledLocalDatabaseUrl = (
  environment: NodeJS.ProcessEnv,
  repoEnv: Record<string, string>
): string => {
  const user = environment.POSTGRES_USER ?? repoEnv.POSTGRES_USER ?? "koed";
  const password =
    environment.POSTGRES_PASSWORD ??
    repoEnv.POSTGRES_PASSWORD ??
    environment.KOED_BUNDLED_POSTGRES_PASSWORD ??
    "koed-local-postgres";
  const database = environment.POSTGRES_DB ?? repoEnv.POSTGRES_DB ?? "koed";
  const host = environment.KOED_POSTGRES_HOST ?? "127.0.0.1";
  const port =
    environment.KOED_POSTGRES_PORT ??
    environment.POSTGRES_HOST_PORT ??
    repoEnv.POSTGRES_HOST_PORT ??
    "15432";
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
};

const corsOrigins = (
  environment: NodeJS.ProcessEnv,
  repoEnv: Record<string, string>
): string => {
  const configured = [
    environment.API_CORS_ORIGINS,
    repoEnv.API_CORS_ORIGINS,
    environment.CORS_ORIGINS,
    repoEnv.CORS_ORIGINS
  ]
    .flatMap((value) => value?.split(",") ?? [])
    .map((value) => value.trim())
    .filter(Boolean);
  configured.push("koed://app");
  return Array.from(new Set(configured)).join(",");
};

const localServiceEnv = (
  environment: NodeJS.ProcessEnv,
  repoEnv: Record<string, string>,
  apiToken: ReturnType<typeof resolveLocalApiToken> | null,
  paths: KoedServerPaths
): NodeJS.ProcessEnv => {
  const apiPort = environment.API_HOST_PORT ?? repoEnv.API_HOST_PORT ?? "3300";
  const embeddingPort =
    environment.EMBEDDING_SERVICE_HOST_PORT ??
    repoEnv.EMBEDDING_SERVICE_HOST_PORT ??
    "3800";
  const embeddingServiceUrl = `http://localhost:${embeddingPort}`;
  const privacyPort =
    environment.PRIVACY_SERVICE_PORT ?? repoEnv.PRIVACY_SERVICE_PORT ?? "8092";
  const privacyServiceUrl = `http://localhost:${privacyPort}`;
  const serverConfig = resolveKoedServerConfig(
    paths,
    koedServerConfigEnvironment(environment, repoEnv)
  );
  const queueBackend = resolveEffectiveWorkQueueBackend(
    serverConfig,
    environment,
    repoEnv
  );
  const modelEnvironment = { ...repoEnv, ...environment };
  const embeddingModel = resolveLocalModelManifest(
    paths,
    "embedding",
    modelEnvironment
  );
  // A profile can leave the model key blank to follow the installed engine.
  // Keep the worker and embedding service on the same default after an MLX switch.
  const modelKey = environment.EMBEDDING_MODEL_KEY?.trim();
  const embeddingModelKey = embeddingModel.bundle
    ? embeddingModel.key
    : modelKey ||
      environment.EMBEDDING_MODEL?.trim() ||
      repoEnv.EMBEDDING_MODEL_KEY?.trim() ||
      embeddingModel.key;
  const installedModelPaths = [embeddingModel.modelPath].filter((modelPath) =>
    existsSync(modelPath)
  );
  const localEmbeddingModelPath = existsSync(embeddingModel.modelPath)
    ? embeddingModel.modelPath
    : undefined;
  const modelsDir = installedModelPaths[0]
    ? dirname(installedModelPaths[0])
    : paths.modelsDir;
  return {
    ...bundledPdsSecretProviderEnvironment({
      ...process.env,
      ...repoEnv,
      ...environment
    }),
    KOED_HOME: paths.koedHome,
    ...(!modelEnvironment.MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS?.trim() &&
    serverConfig.historicalImportLookbackDays !== undefined
      ? {
          MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS: String(
            serverConfig.historicalImportLookbackDays
          )
        }
      : {}),
    KOED_RUNTIME_MODE: serverConfig.runtimeMode,
    KOED_DEPENDENCY_MODE: serverConfig.dependencyMode,
    PDS_RUNTIME_SECRET_REF:
      environment.PDS_RUNTIME_SECRET_REF?.trim() || "pds-runtime",
    ...(apiToken ? { MEMORY_API_TOKEN: apiToken.token } : {}),
    NODE_ENV:
      environment.API_NODE_ENV ??
      repoEnv.API_NODE_ENV ??
      environment.NODE_ENV ??
      "production",
    LOG_LEVEL:
      environment.API_LOG_LEVEL ??
      repoEnv.API_LOG_LEVEL ??
      environment.LOG_LEVEL,
    API_HOST: environment.API_HOST ?? repoEnv.API_HOST ?? "127.0.0.1",
    WORK_QUEUE_BACKEND: queueBackend,
    KOED_MODELS_DIR: modelsDir,
    KOED_EMBEDDING_ACCELERATION:
      environment.KOED_EMBEDDING_ACCELERATION ??
      repoEnv.KOED_EMBEDDING_ACCELERATION ??
      serverConfig.hardwareAcceleration,
    KOED_HARDWARE_ACCELERATION:
      environment.KOED_HARDWARE_ACCELERATION ??
      repoEnv.KOED_HARDWARE_ACCELERATION ??
      serverConfig.hardwareAcceleration,
    PRIVACY_RUNTIME_PROVIDER:
      environment.PRIVACY_RUNTIME_PROVIDER ??
      repoEnv.PRIVACY_RUNTIME_PROVIDER ??
      environment.KOED_HARDWARE_ACCELERATION ??
      repoEnv.KOED_HARDWARE_ACCELERATION ??
      serverConfig.hardwareAcceleration,
    WORKER_LOG_LEVEL: repoEnv.WORKER_LOG_LEVEL ?? environment.WORKER_LOG_LEVEL,
    KOED_EMBEDDING_POOL_KEY:
      environment.WORKER_KOED_EMBEDDING_POOL_KEY ??
      repoEnv.WORKER_KOED_EMBEDDING_POOL_KEY ??
      environment.KOED_EMBEDDING_POOL_KEY ??
      repoEnv.KOED_EMBEDDING_POOL_KEY,
    API_PORT: apiPort,
    DATABASE_URL:
      serverConfig.dependencyMode === "external"
        ? (serverConfig.external?.databaseUrl ??
          environment.DATABASE_URL ??
          repoEnv.DATABASE_URL)
        : bundledLocalDatabaseUrl(environment, repoEnv),
    REDIS_URL:
      serverConfig.external?.redisUrl ??
      environment.REDIS_URL ??
      repoEnv.REDIS_URL,
    RATE_LIMIT_STORE: prefixedApiEnv(environment, repoEnv, "RATE_LIMIT_STORE"),
    RATE_LIMIT_REDIS_URL:
      prefixedApiEnv(environment, repoEnv, "RATE_LIMIT_REDIS_URL") ?? "",
    AUTH_RATE_LIMIT_WINDOW_MS: prefixedApiEnv(
      environment,
      repoEnv,
      "AUTH_RATE_LIMIT_WINDOW_MS"
    ),
    AUTH_RATE_LIMIT_MAX: prefixedApiEnv(
      environment,
      repoEnv,
      "AUTH_RATE_LIMIT_MAX"
    ),
    MEMORY_RATE_LIMIT_WINDOW_MS: prefixedApiEnv(
      environment,
      repoEnv,
      "MEMORY_RATE_LIMIT_WINDOW_MS"
    ),
    MEMORY_RATE_LIMIT_MAX: prefixedApiEnv(
      environment,
      repoEnv,
      "MEMORY_RATE_LIMIT_MAX"
    ),
    MEMORY_READ_RATE_LIMIT_WINDOW_MS: prefixedApiEnv(
      environment,
      repoEnv,
      "MEMORY_READ_RATE_LIMIT_WINDOW_MS"
    ),
    MEMORY_READ_RATE_LIMIT_MAX: prefixedApiEnv(
      environment,
      repoEnv,
      "MEMORY_READ_RATE_LIMIT_MAX"
    ),
    MEMORY_WRITE_RATE_LIMIT_WINDOW_MS: prefixedApiEnv(
      environment,
      repoEnv,
      "MEMORY_WRITE_RATE_LIMIT_WINDOW_MS"
    ),
    MEMORY_WRITE_RATE_LIMIT_MAX: prefixedApiEnv(
      environment,
      repoEnv,
      "MEMORY_WRITE_RATE_LIMIT_MAX"
    ),
    MEMORY_RECALL_RATE_LIMIT_WINDOW_MS: prefixedApiEnv(
      environment,
      repoEnv,
      "MEMORY_RECALL_RATE_LIMIT_WINDOW_MS"
    ),
    MEMORY_RECALL_RATE_LIMIT_MAX: prefixedApiEnv(
      environment,
      repoEnv,
      "MEMORY_RECALL_RATE_LIMIT_MAX"
    ),
    SOURCE_JOURNAL_RATE_LIMIT_WINDOW_MS: prefixedApiEnv(
      environment,
      repoEnv,
      "SOURCE_JOURNAL_RATE_LIMIT_WINDOW_MS"
    ),
    SOURCE_JOURNAL_RATE_LIMIT_MAX: prefixedApiEnv(
      environment,
      repoEnv,
      "SOURCE_JOURNAL_RATE_LIMIT_MAX"
    ),
    CACHE_STORE: prefixedApiEnv(environment, repoEnv, "CACHE_STORE"),
    CACHE_REDIS_URL:
      prefixedApiEnv(environment, repoEnv, "CACHE_REDIS_URL") ?? "",
    GRAPH_CACHE_TTL_SECONDS: prefixedApiEnv(
      environment,
      repoEnv,
      "GRAPH_CACHE_TTL_SECONDS"
    ),
    GRAPH_UPDATE_DEBOUNCE_MS: prefixedApiEnv(
      environment,
      repoEnv,
      "GRAPH_UPDATE_DEBOUNCE_MS"
    ),
    MEMORY_EVENT_GRAPH_UPDATE_DEBOUNCE_MS: prefixedApiEnv(
      environment,
      repoEnv,
      "MEMORY_EVENT_GRAPH_UPDATE_DEBOUNCE_MS"
    ),
    DATA_ENCRYPTION_KEY:
      environment.API_DATA_ENCRYPTION_KEY ??
      repoEnv.API_DATA_ENCRYPTION_KEY ??
      environment.DATA_ENCRYPTION_KEY ??
      repoEnv.DATA_ENCRYPTION_KEY,
    OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY:
      environment.OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY ??
      repoEnv.OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY,
    TEAM_MEMORY_DATA_ENCRYPTION_KEY: prefixedApiEnv(
      environment,
      repoEnv,
      "TEAM_MEMORY_DATA_ENCRYPTION_KEY"
    ),
    TEAM_MEMORY_ENVELOPE_ENCRYPTION_PROVIDER: prefixedApiEnv(
      environment,
      repoEnv,
      "TEAM_MEMORY_ENVELOPE_ENCRYPTION_PROVIDER"
    ),
    TEAM_MEMORY_MANAGED_KMS_KEY_ID: prefixedApiEnv(
      environment,
      repoEnv,
      "TEAM_MEMORY_MANAGED_KMS_KEY_ID"
    ),
    TEAM_MEMORY_MANAGED_KMS_KEY_VERSION: prefixedApiEnv(
      environment,
      repoEnv,
      "TEAM_MEMORY_MANAGED_KMS_KEY_VERSION"
    ),
    TEAM_MEMORY_MANAGED_KMS_ENDPOINT_URL: prefixedApiEnv(
      environment,
      repoEnv,
      "TEAM_MEMORY_MANAGED_KMS_ENDPOINT_URL"
    ),
    TEAM_MEMORY_MANAGED_KMS_AUTH_TOKEN: prefixedApiEnv(
      environment,
      repoEnv,
      "TEAM_MEMORY_MANAGED_KMS_AUTH_TOKEN"
    ),
    OWNER_PRIVATE_REPLICA_ENVELOPE_ENCRYPTION_PROVIDER:
      environment.OWNER_PRIVATE_REPLICA_ENVELOPE_ENCRYPTION_PROVIDER ??
      repoEnv.OWNER_PRIVATE_REPLICA_ENVELOPE_ENCRYPTION_PROVIDER,
    OWNER_PRIVATE_REPLICA_MANAGED_KMS_KEY_ID:
      environment.OWNER_PRIVATE_REPLICA_MANAGED_KMS_KEY_ID ??
      repoEnv.OWNER_PRIVATE_REPLICA_MANAGED_KMS_KEY_ID,
    OWNER_PRIVATE_REPLICA_MANAGED_KMS_KEY_VERSION:
      environment.OWNER_PRIVATE_REPLICA_MANAGED_KMS_KEY_VERSION ??
      repoEnv.OWNER_PRIVATE_REPLICA_MANAGED_KMS_KEY_VERSION,
    OWNER_PRIVATE_REPLICA_MANAGED_KMS_ENDPOINT_URL:
      environment.OWNER_PRIVATE_REPLICA_MANAGED_KMS_ENDPOINT_URL ??
      repoEnv.OWNER_PRIVATE_REPLICA_MANAGED_KMS_ENDPOINT_URL,
    OWNER_PRIVATE_REPLICA_MANAGED_KMS_AUTH_TOKEN:
      environment.OWNER_PRIVATE_REPLICA_MANAGED_KMS_AUTH_TOKEN ??
      repoEnv.OWNER_PRIVATE_REPLICA_MANAGED_KMS_AUTH_TOKEN,
    API_TOKEN_PEPPER: environment.API_TOKEN_PEPPER ?? repoEnv.API_TOKEN_PEPPER,
    COLLABORATION_LOCAL_BROKER_SECRET: prefixedApiEnv(
      environment,
      repoEnv,
      "COLLABORATION_LOCAL_BROKER_SECRET"
    ),
    COLLABORATION_REALTIME_CURSOR_SECRET: prefixedApiEnv(
      environment,
      repoEnv,
      "COLLABORATION_REALTIME_CURSOR_SECRET"
    ),
    COLLABORATION_REALTIME_STREAM_MAX_CLIENTS: prefixedApiEnv(
      environment,
      repoEnv,
      "COLLABORATION_REALTIME_STREAM_MAX_CLIENTS"
    ),
    COLLABORATION_REALTIME_STREAM_MAX_CLIENTS_PER_PRINCIPAL: prefixedApiEnv(
      environment,
      repoEnv,
      "COLLABORATION_REALTIME_STREAM_MAX_CLIENTS_PER_PRINCIPAL"
    ),
    EMBEDDING_SERVICE_URL:
      serverConfig.dependencyMode === "external"
        ? (serverConfig.external?.embeddingServiceUrl ??
          environment.EMBEDDING_SERVICE_URL ??
          repoEnv.EMBEDDING_SERVICE_URL)
        : (environment.EMBEDDING_SERVICE_URL ??
          repoEnv.EMBEDDING_SERVICE_URL ??
          embeddingServiceUrl),
    EMBEDDING_SERVICE_TOKEN:
      environment.EMBEDDING_SERVICE_TOKEN ?? repoEnv.EMBEDDING_SERVICE_TOKEN,
    PRIVACY_SERVICE_URL:
      serverConfig.dependencyMode === "external"
        ? (serverConfig.external?.privacyServiceUrl ??
          environment.PRIVACY_SERVICE_URL ??
          repoEnv.PRIVACY_SERVICE_URL ??
          process.env.PRIVACY_SERVICE_URL)
        : (environment.PRIVACY_SERVICE_URL ??
          repoEnv.PRIVACY_SERVICE_URL ??
          privacyServiceUrl),
    PRIVACY_SERVICE_TOKEN:
      serverConfig.dependencyMode === "external"
        ? (environment.PRIVACY_SERVICE_TOKEN ??
          repoEnv.PRIVACY_SERVICE_TOKEN ??
          process.env.PRIVACY_SERVICE_TOKEN)
        : (environment.PRIVACY_SERVICE_TOKEN ??
          repoEnv.PRIVACY_SERVICE_TOKEN ??
          process.env.PRIVACY_SERVICE_TOKEN ??
          createOpaqueSecret("privacy")),
    PRIVACY_RUNTIME_CONTROL_TOKEN:
      serverConfig.dependencyMode === "external"
        ? (environment.PRIVACY_RUNTIME_CONTROL_TOKEN ??
          repoEnv.PRIVACY_RUNTIME_CONTROL_TOKEN ??
          process.env.PRIVACY_RUNTIME_CONTROL_TOKEN)
        : (environment.PRIVACY_RUNTIME_CONTROL_TOKEN ??
          repoEnv.PRIVACY_RUNTIME_CONTROL_TOKEN ??
          process.env.PRIVACY_RUNTIME_CONTROL_TOKEN ??
          createOpaqueSecret("privacy-control")),
    EMBEDDING_MODEL: embeddingModelKey,
    MODEL_KEY: embeddingModel.bundle
      ? embeddingModel.key
      : modelKey || environment.MODEL_KEY?.trim() || embeddingModelKey,
    EMBEDDING_MODEL_PATH:
      serverConfig.dependencyMode === "bundled-local"
        ? localEmbeddingModelPath
        : environment.EMBEDDING_MODEL_PATH,
    MODEL_PATH:
      serverConfig.dependencyMode === "bundled-local"
        ? localEmbeddingModelPath
        : (environment.EMBEDDING_MODEL_PATH ?? environment.MODEL_PATH),
    LLAMA_SERVER_BINARY:
      environment.LLAMA_SERVER_BINARY ??
      repoEnv.EMBEDDING_LLAMA_SERVER_BINARY ??
      environment.EMBEDDING_LLAMA_SERVER_BINARY,
    LLAMA_N_CTX:
      environment.EMBEDDING_LLAMA_N_CTX ??
      environment.LLAMA_N_CTX ??
      repoEnv.EMBEDDING_LLAMA_N_CTX,
    LLAMA_N_THREADS:
      environment.EMBEDDING_LLAMA_N_THREADS?.trim() ||
      environment.LLAMA_N_THREADS?.trim() ||
      repoEnv.EMBEDDING_LLAMA_N_THREADS?.trim() ||
      repoEnv.LLAMA_N_THREADS?.trim() ||
      undefined,
    LLAMA_N_BATCH:
      environment.EMBEDDING_LLAMA_N_BATCH ??
      environment.LLAMA_N_BATCH ??
      repoEnv.EMBEDDING_LLAMA_N_BATCH,
    LLAMA_BATCH_TOKEN_HEADROOM:
      environment.EMBEDDING_LLAMA_BATCH_TOKEN_HEADROOM ??
      environment.LLAMA_BATCH_TOKEN_HEADROOM ??
      repoEnv.EMBEDDING_LLAMA_BATCH_TOKEN_HEADROOM,
    LLAMA_N_UBATCH:
      environment.EMBEDDING_LLAMA_N_UBATCH ??
      environment.LLAMA_N_UBATCH ??
      repoEnv.EMBEDDING_LLAMA_N_UBATCH,
    LLAMA_PARALLEL:
      environment.EMBEDDING_LLAMA_PARALLEL ??
      environment.LLAMA_PARALLEL ??
      repoEnv.EMBEDDING_LLAMA_PARALLEL,
    LLAMA_SERVER_STARTUP_TIMEOUT_SECONDS:
      environment.EMBEDDING_LLAMA_SERVER_STARTUP_TIMEOUT_SECONDS ??
      environment.LLAMA_SERVER_STARTUP_TIMEOUT_SECONDS ??
      repoEnv.EMBEDDING_LLAMA_SERVER_STARTUP_TIMEOUT_SECONDS,
    LLAMA_EMBEDDING_SERVER_PORT:
      environment.EMBEDDING_LLAMA_EMBEDDING_SERVER_PORT ??
      environment.LLAMA_EMBEDDING_SERVER_PORT ??
      repoEnv.EMBEDDING_LLAMA_EMBEDDING_SERVER_PORT,
    CORS_ORIGINS: corsOrigins(environment, repoEnv),
    COOKIE_SECURE: prefixedApiEnv(environment, repoEnv, "COOKIE_SECURE"),
    BROWSER_PUBLIC_URL: prefixedApiEnv(
      environment,
      repoEnv,
      "BROWSER_PUBLIC_URL"
    ),
    MEMORY_API_URL: resolveApiUrl(environment, repoEnv)
  };
};

const waitForChildExit = (
  child: ChildProcess,
  timeoutMs: number
): Promise<boolean> =>
  new Promise((resolveExit) => {
    if (child.exitCode != null || child.signalCode != null) {
      resolveExit(true);
      return;
    }
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.off("exit", onExit);
      resolveExit(exited);
    };
    const onExit = () => finish(true);
    const timeout = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
  });

// A process group outlives its leader while any member is alive, and Linux does not
// reuse a PID that still names a live group. Probing the group immediately before
// each signal therefore reaches only descendants of the child Koed spawned.
// kill(-1) signals every process the user owns and kill(0) signals this
// supervisor's own group. Only a real child PID above 1 names a private group.
const isSignalableProcessGroup = (pid: number): boolean =>
  Number.isSafeInteger(pid) && pid > 1;

const processGroupAlive = (pid: number): boolean => {
  if (!isSignalableProcessGroup(pid)) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
};

const signalProcessGroup = (pid: number, value: NodeJS.Signals): void => {
  if (!processGroupAlive(pid)) return;
  try {
    process.kill(-pid, value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
};

const waitForProcessGroupExit = async (
  pid: number,
  timeoutMs: number
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (processGroupAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await delay(Math.min(50, Math.max(1, deadline - Date.now())));
  }
  return true;
};

export const stopChildProcess = async (
  child: ChildProcess | undefined,
  timeoutMs = 5_000,
  label = "managed child",
  privateGroup = false
): Promise<void> => {
  if (!child?.pid) return;
  const pid = child.pid;
  const exited = () => child.exitCode != null || child.signalCode != null;
  if (!privateGroup || !isSignalableProcessGroup(pid)) {
    if (exited()) return;
    child.kill("SIGTERM");
    if (await waitForChildExit(child, timeoutMs)) return;
    child.kill("SIGKILL");
    if (!(await waitForChildExit(child, timeoutMs)))
      throw new Error(`Timed out stopping ${label} process ${child.pid}.`);
    return;
  }
  // The group leader can exit on SIGTERM while llama-server descendants are still
  // shutting down, or after it already exited on its own. Drain the whole group.
  const deadline = Date.now() + timeoutMs;
  signalProcessGroup(pid, "SIGTERM");
  await waitForChildExit(child, timeoutMs);
  if (
    exited() &&
    (await waitForProcessGroupExit(pid, Math.max(0, deadline - Date.now())))
  )
    return;
  signalProcessGroup(pid, "SIGKILL");
  if (
    !(await waitForChildExit(child, timeoutMs)) ||
    !(await waitForProcessGroupExit(pid, timeoutMs))
  ) {
    throw new Error(`Timed out stopping ${label} process group ${pid}.`);
  }
};

const createManagedProcessMonitor = (
  options: {
    expectedSignals?: readonly NodeJS.Signals[];
  } = {}
): {
  watch: (name: string, child: ChildProcess) => void;
  result: Promise<void>;
  dispose: () => void;
} => {
  const expectedSignals = new Set(
    options.expectedSignals ?? (["SIGINT", "SIGTERM"] as const)
  );
  const listeners = new Map<
    ChildProcess,
    {
      exit: (code: number | null, signal: NodeJS.Signals | null) => void;
      error: (error: Error) => void;
    }
  >();
  let resolveResult!: () => void;
  let rejectResult!: (error: Error) => void;
  const result = new Promise<void>((resolvePromise, rejectPromise) => {
    resolveResult = resolvePromise;
    rejectResult = rejectPromise;
  });
  let settled = false;
  const dispose = () => {
    for (const [child, listener] of listeners) {
      child.off("exit", listener.exit);
      child.off("error", listener.error);
    }
    listeners.clear();
  };
  const settle = (error?: Error) => {
    if (settled) return;
    settled = true;
    dispose();
    if (error) rejectResult(error);
    else resolveResult();
  };
  const recordExit = (
    name: string,
    code: number | null,
    signal: NodeJS.Signals | null
  ) => {
    if (signal && expectedSignals.has(signal)) {
      settle();
      return;
    }
    settle(
      new Error(
        `Essential managed child ${name} exited unexpectedly with ${
          signal ? `signal ${signal}` : `code ${code ?? "unknown"}`
        }.`
      )
    );
  };
  return {
    watch: (name, child) => {
      if (settled) return;
      if (child.exitCode != null || child.signalCode != null) {
        recordExit(name, child.exitCode, child.signalCode);
        return;
      }
      const listener = {
        exit: (code: number | null, signal: NodeJS.Signals | null) =>
          recordExit(name, code, signal),
        error: (error: Error) =>
          settle(
            new Error(
              `Essential managed child ${name} failed: ${error.message}`,
              {
                cause: error
              }
            )
          )
      };
      listeners.set(child, listener);
      child.once("exit", listener.exit);
      child.once("error", listener.error);
    },
    result,
    dispose
  };
};

export const waitForManagedProcessExits = (
  children: Record<string, ChildProcess>,
  options: {
    expectedSignals?: readonly NodeJS.Signals[];
  } = {}
): Promise<void> => {
  const entries = Object.entries(children);
  if (entries.length === 0) return Promise.resolve();
  const monitor = createManagedProcessMonitor(options);
  for (const [name, child] of entries) monitor.watch(name, child);
  return monitor.result;
};

export const startKoedServer = async ({
  environment = process.env,
  pollIntervalMs = 500,
  timeoutMs = 180_000,
  spawnSync = nodeSpawnSync as SpawnSyncLike,
  spawn = nodeSpawn as SpawnLike,
  collectStatus = collectKoedServerStartupStatus,
  provisionLocalApiToken:
    provisionLocalApiTokenDependency = provisionLocalApiToken,
  signal,
  desktopRuntimeCapability,
  desktopUpdateId,
  onExplicitStopRequest,
  onReady
}: KoedServerStartOptions = {}): Promise<void> => {
  if (
    desktopRuntimeCapability !== undefined &&
    !validateDesktopRuntimeCapability(desktopRuntimeCapability)
  ) {
    throw new Error("validated private Desktop runtime capability is required");
  }
  const requestedEnvironment = environment;
  const startupId = randomBytes(12).toString("hex");
  const startupStartedAt = process.hrtime.bigint();
  const emitStartupMilestone = (milestone: string): void => {
    const line = JSON.stringify({
      event: "koed.supervisor.startup",
      startupId,
      milestone,
      elapsedMs: Number(process.hrtime.bigint() - startupStartedAt) / 1_000_000
    });
    console.log(line);
    // Desktop discards supervisor stdout but attaches stderr to startup
    // failures; mirror milestones there only when tracing is requested.
    if (process.env.KOED_SUPERVISOR_STARTUP_TRACE === "1")
      process.stderr.write(`${line}\n`);
  };
  emitStartupMilestone("supervisor_entry");
  const execution = resolveKoedAppRuntimeExecution();
  const bootstrapPaths = resolveKoedServerPaths(environment);
  const bootstrapEnvironment =
    execution === "source"
      ? environmentWithRepoEnv(bootstrapPaths.repoRoot, environment)
      : environment;
  const paths = resolveKoedServerPaths(bootstrapEnvironment);
  const owner =
    desktopRuntimeCapability === undefined
      ? resolveKoedRuntimeOwner()
      : resolveDesktopRuntimeOwner(desktopRuntimeCapability, paths.koedHome);
  const ownerMismatchMessage =
    desktopRuntimeCapability === undefined
      ? "Packaged runtime owner does not match this standalone control plane."
      : "Packaged runtime owner does not match this Desktop installation.";
  const persistedOwner = await readCurrentRuntimeOwner(paths);
  if (
    persistedOwner &&
    (persistedOwner.kind !== owner.kind ||
      persistedOwner.installationId !== owner.installationId)
  )
    throw new Error(ownerMismatchMessage);
  const assertObservedOwner = (
    existing: ReturnType<typeof observeRuntimeLifecycle>
  ): void => {
    if (existing.state === "stopped") return;
    if (!existing.owner)
      throw new Error(
        "Runtime owner could not be verified; refusing to share this KOED_HOME."
      );
    if (!runtimeOwnedBy(existing, owner)) throw new Error(ownerMismatchMessage);
  };
  assertObservedOwner(observeRuntimeLifecycle(paths));

  ensureKoedHome(paths);
  const claimSupervisor = () =>
    acquireKoedServerSupervisorLock(paths, {
      ...(execution === "source"
        ? { sourceOwner: resolveKoedRuntimeOwner() }
        : {}),
      exclusive: (action) => withLifecycleLock(paths, action)
    });
  const supervisorLock =
    process.platform === "darwin"
      ? getMacDesktopRuntimeUpdateGate().claim(
          paths,
          desktopRuntimeCapability,
          desktopUpdateId,
          claimSupervisor
        )
      : claimSupervisor();
  if (!supervisorLock.acquired) {
    assertObservedOwner(observeRuntimeLifecycle(paths));
    console.log(
      JSON.stringify(
        {
          ok: true,
          state: "already_running",
          koedHome: paths.koedHome,
          message: "A koed-server supervisor already owns this KOED_HOME.",
          ...(supervisorLock.ownerPid
            ? { supervisorPid: supervisorLock.ownerPid }
            : {})
        },
        null,
        2
      )
    );
    return;
  }
  let supervisorLockReleased = false;
  let cleanupStarted = false;
  let startupPhase = "post-lock initialization";
  const releaseSupervisorLock = (): void => {
    if (supervisorLockReleased) return;
    supervisorLockReleased = true;
    releaseKoedServerSupervisorLock(supervisorLock);
  };
  try {
    const initializeUnderSupervisorLock = async <T>(
      initialize: () => T | Promise<T>
    ): Promise<T> => {
      try {
        return await initialize();
      } catch (error) {
        releaseSupervisorLock();
        throw error;
      }
    };
    if (execution === "source") {
      startupPhase = "stale generation pin cleanup";
      await initializeUnderSupervisorLock(() => {
        removeStaleGenerationPin(paths);
      });
    }
    startupPhase = "device identity initialization";
    await initializeUnderSupervisorLock(() =>
      ensureDeviceIdentity(paths, { environment })
    );
    const supervisorStartedAt = new Date().toISOString();
    startupPhase = "effective runtime configuration";
    const effectiveRuntimeConfig = await initializeUnderSupervisorLock(() =>
      resolveEffectiveRuntimeConfig(paths, requestedEnvironment, execution)
    );
    environment = effectiveRuntimeConfig.environment;
    startupPhase = "runtime requirements";
    const requiredRuntime = await initializeUnderSupervisorLock(() =>
      calculateRuntimeRequirements(effectiveRuntimeConfig)
    );
    environment = {
      ...environment,
      WORK_QUEUE_BACKEND: requiredRuntime.queue
    };
    const desktopManagedLocal = environment.KOED_AUTO_PORTS === "1";
    const startupConfig = effectiveRuntimeConfig.config;
    startupPhase = "history range migration";
    await initializeUnderSupervisorLock(() =>
      migrateHistoryRange(paths, startupConfig)
    );
    const bundledPersonal =
      startupConfig.runtimeMode === "local-personal" &&
      startupConfig.dependencyMode === "bundled-local";
    startupPhase = "packaged local service secrets";
    environment = await initializeUnderSupervisorLock(() =>
      ensurePackagedLocalServiceSecrets(
        paths,
        execution === "packaged" || bundledPersonal,
        environment
      )
    );
    mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
    if (bundledPersonal && environment.KOED_AUTO_PORTS === undefined) {
      environment = { ...environment, KOED_AUTO_PORTS: "1" };
    }
    const portAllocationEnvironment = { ...environment };
    if (environment.KOED_AUTO_PORTS === "1") {
      for (const key of [
        "API_HOST_PORT",
        "POSTGRES_HOST_PORT",
        "EMBEDDING_SERVICE_HOST_PORT",
        "PRIVACY_SERVICE_PORT",
        "EMBEDDING_LLAMA_EMBEDDING_SERVER_PORT"
      ]) {
        if (!requestedEnvironment[key]?.trim())
          delete portAllocationEnvironment[key];
      }
    }
    const allocatedPortEnvironmentForStart = environment.KOED_ENV_PATH?.trim()
      ? {
          ...environmentWithRepoEnv(paths.repoRoot, environment),
          ...portAllocationEnvironment
        }
      : portAllocationEnvironment;
    startupPhase = "local port allocation";
    const allocatedPortEnvironment = await initializeUnderSupervisorLock(() =>
      allocateAndPersistLocalPorts(paths, allocatedPortEnvironmentForStart)
    );
    environment = {
      ...environment,
      API_HOST_PORT: allocatedPortEnvironment.API_HOST_PORT,
      POSTGRES_HOST_PORT: allocatedPortEnvironment.POSTGRES_HOST_PORT,
      EMBEDDING_SERVICE_HOST_PORT:
        allocatedPortEnvironment.EMBEDDING_SERVICE_HOST_PORT,
      PRIVACY_SERVICE_PORT: allocatedPortEnvironment.PRIVACY_SERVICE_PORT,
      EMBEDDING_LLAMA_EMBEDDING_SERVER_PORT:
        allocatedPortEnvironment.EMBEDDING_LLAMA_EMBEDDING_SERVER_PORT
    };

    startupPhase = "repository environment and credentials";
    const repoEnv =
      execution === "source" || environment.KOED_ENV_PATH?.trim()
        ? loadRepoEnv(paths.repoRoot, environment)
        : {};
    const migration = migrateKoedOwnedCodexRegistrationBestEffort({
      environment: { ...repoEnv, ...environment, KOED_HOME: paths.koedHome }
    });
    if (migration.diagnostic) {
      console.warn(migration.diagnostic);
    }
    const apiToken = desktopManagedLocal
      ? null
      : resolveLocalApiToken(environment, repoEnv);
    if (apiToken) {
      writeLocalAppCredential(paths, {
        apiToken: apiToken.token,
        provisionedAt: new Date().toISOString(),
        source: apiToken.source
      });
    }
    const config = startupConfig;
    // The resource profile fills in priority, embedding threads, and Codex
    // transcript polling wherever the Operator left them unset.
    if (config.runtimeMode !== "external") {
      environment = applyResourceProfile(environment, config.resourceProfile, {
        explicit: repoEnv,
        overrides: config.resourceOverrides
      });
      console.log(`Koed resource profile: ${config.resourceProfile}.`);
    }
    const initialServiceEnv = localServiceEnv(
      environment,
      repoEnv,
      apiToken,
      paths
    );
    const useBundledLocalDependencies =
      config.dependencyMode === "bundled-local";
    const teamCollaborationEnabled = effectiveRuntimeConfig.teamEnabled;
    const localAiRuntimeEnabled = config.runtimeMode !== "external";
    const runtimeServices = useBundledLocalDependencies
      ? [
          "postgres-native",
          "embedding-service-native",
          ...(teamCollaborationEnabled ? ["privacy-service-native"] : [])
        ]
      : [];
    const appServices = [
      "api",
      "worker",
      ...(localAiRuntimeEnabled ? ["local-ai-runtime"] : [])
    ];
    const childEnv = initialServiceEnv;

    if (execution === "source") {
      startupPhase = "source environment preparation";
      runCommand(
        paths,
        "Prepare Koed environment",
        process.execPath,
        [
          resolve(paths.repoRoot, "scripts/setup-env.mjs"),
          ...(bundledPersonal
            ? ["--local-service-secrets", localServiceSecretsPath(paths)]
            : [])
        ],
        childEnv,
        spawnSync
      );
    }

    startupPhase = "refreshed repository environment and credentials";
    const refreshedRepoEnv = await initializeUnderSupervisorLock(() =>
      execution === "source" || environment.KOED_ENV_PATH?.trim()
        ? loadRepoEnv(paths.repoRoot, environment)
        : {}
    );
    const refreshedApiToken = desktopManagedLocal
      ? null
      : resolveLocalApiToken(environment, refreshedRepoEnv);
    if (refreshedApiToken) {
      writeLocalAppCredential(paths, {
        apiToken: refreshedApiToken.token,
        provisionedAt: new Date().toISOString(),
        source: refreshedApiToken.source
      });
    }
    const refreshedEnv = localServiceEnv(
      environment,
      refreshedRepoEnv,
      refreshedApiToken,
      paths
    );
    refreshedEnv.WORK_QUEUE_BACKEND = requiredRuntime.queue;
    // Never take local provenance or a mixed-index rule from launch settings.
    delete refreshedEnv.KOED_LOCAL_GGUF_EPOCH;
    delete refreshedEnv.KOED_LOCAL_MLX_EPOCH;
    delete refreshedEnv.KOED_LOCAL_EMBEDDING_SELECTION;
    delete refreshedEnv.KOED_LOCAL_MLX_SELECTION;
    const apiUrlEnvironment = { ...environment };
    if (
      requestedEnvironment.API_HOST_PORT?.trim() &&
      !requestedEnvironment.MEMORY_API_URL?.trim()
    ) {
      delete apiUrlEnvironment.MEMORY_API_URL;
    }
    const apiUrl = resolveApiUrl(apiUrlEnvironment, refreshedRepoEnv);

    let appRuntime: KoedAppRuntime;
    let generationPin:
      | Awaited<ReturnType<typeof pinAndResolvePackagedRuntime>>["pin"]
      | undefined;
    let startedNativePostgres = false;
    let nativeEmbeddingProcess: ChildProcess | undefined;
    let nativePrivacyProcess: ChildProcess | undefined;
    const managedChildren: Record<string, ChildProcess> = {};
    const managedProcessMonitor = createManagedProcessMonitor({
      expectedSignals: []
    });
    const managedProcessOutcome = managedProcessMonitor.result.then(
      () => ({ error: null }),
      (error: unknown) => ({ error })
    );
    const manageChild = (name: string, child: ChildProcess): ChildProcess => {
      managedChildren[name] = child;
      managedProcessMonitor.watch(name, child);
      return child;
    };
    let runtimeStateWritten = false;
    let stopSupervisorExitMonitor: () => void = () => undefined;
    let stopCapabilityMaintenance: () => void = () => undefined;
    let deviceRequestService:
      | Awaited<ReturnType<typeof startDeviceRequestService>>
      | undefined;
    let cleanupPromise: Promise<void> | undefined;
    let cleanupCompleted = false;
    const cleanupStartedResources = (): Promise<void> => {
      cleanupStarted = true;
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        const cleanupErrors: string[] = [];
        try {
          await deviceRequestService?.close();
        } catch (error) {
          cleanupErrors.push(
            error instanceof Error ? error.message : String(error)
          );
        }
        const shutdownOrder = [
          "localAiRuntime",
          "worker",
          "api",
          "privacyService",
          "embeddingService"
        ];
        for (const name of shutdownOrder) {
          try {
            await stopChildProcess(
              managedChildren[name],
              5_000,
              name,
              name === "embeddingService" &&
                embeddingServiceLeadsProcessGroup(paths)
            );
          } catch (error) {
            cleanupErrors.push(
              error instanceof Error ? error.message : String(error)
            );
          }
        }
        if (
          nativeEmbeddingProcess &&
          !Object.values(managedChildren).includes(nativeEmbeddingProcess)
        ) {
          try {
            await stopChildProcess(
              nativeEmbeddingProcess,
              5_000,
              "embeddingService",
              embeddingServiceLeadsProcessGroup(paths)
            );
          } catch (error) {
            cleanupErrors.push(
              error instanceof Error ? error.message : String(error)
            );
          }
        }
        if (startedNativePostgres) {
          const stopped = stopLocalPostgresRuntime(paths, refreshedEnv, {
            spawnSync
          });
          startedNativePostgres = false;
          if (!stopped.ok) {
            cleanupErrors.push(stopped.error ?? stopped.message);
          }
        }
        if (cleanupErrors.length > 0) {
          throw new Error(cleanupErrors.join("; "));
        }
        cleanupCompleted = true;
      })();
      return cleanupPromise;
    };
    let requestShutdown: () => void = () => undefined;
    const shutdownRequested = new Promise<void>((resolveShutdown) => {
      requestShutdown = resolveShutdown;
    });
    const startupInterrupted = () =>
      Promise.race([
        managedProcessOutcome.then(({ error }) => {
          throw error ?? new Error("Managed processes stopped during startup.");
        }),
        shutdownRequested.then(() => {
          throw new Error("Koed startup was stopped before readiness.");
        })
      ]);
    const waitForStartupReadiness = async (
      isReady?: (
        status: Awaited<ReturnType<typeof collectKoedServerStartupStatus>>
      ) => boolean
    ) => {
      const controller = new AbortController();
      // Interrupt in-flight probes as well as delays before releasing the pin.
      try {
        return await Promise.race([
          startupInterrupted(),
          waitForHealthyOrReady({
            environment: refreshedEnv,
            timeoutMs,
            pollIntervalMs,
            signal: controller.signal,
            collectStatus: (env) =>
              collectStatus(env, {
                desktopRuntimeCapability,
                appRuntime,
                fetch: (url, init) =>
                  fetch(url, {
                    ...init,
                    signal: init?.signal
                      ? AbortSignal.any([controller.signal, init.signal])
                      : controller.signal
                  })
              }),
            ...(isReady ? { isReady } : {})
          })
        ]);
      } finally {
        controller.abort();
      }
    };
    const shutdown = () => {
      stopCapabilityMaintenance();
      requestShutdown();
    };
    if (signal?.aborted) requestShutdown();
    else signal?.addEventListener("abort", shutdown, { once: true });
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    // Closing the terminal must also stop the Embedding Service, which runs in
    // its own process group and does not receive the terminal's hangup.
    process.on("SIGHUP", shutdown);

    const stopSupervisorLogMaintenance = maintainSupervisorLog(refreshedEnv);
    let sourceRuntimeLeaseAcquired = false;
    let startupReady = false;
    try {
      startupPhase = "authenticated runtime selection";
      if (execution === "packaged") {
        const selected = await pinAndResolvePackagedRuntime(
          paths,
          environment,
          requiredRuntime,
          existsSync,
          desktopRuntimeCapability
        );
        generationPin = selected.pin;
        appRuntime = selected.runtime;
      } else {
        appRuntime = resolveKoedAppRuntime(
          paths,
          environment,
          existsSync,
          undefined,
          requiredRuntime
        );
        assertKoedAppRuntimeAvailable(appRuntime, paths);
      }
      let migrationDatabase: string | undefined;
      if (
        useBundledLocalDependencies &&
        hasReleaseRuntime(paths) &&
        !(
          hasCompletePostgresOverride(refreshedEnv) &&
          nativeLlamaServerOverride(refreshedEnv)
        )
      ) {
        const { resolveSelectedCoreForStart } =
          await import("./runtime-release.js");
        const { canonicalProcessing, standardMigrationDatabase } =
          await import("./mlx-migration.js");
        const { localGgufEpoch, localMlxEpoch, mlxModelKey } =
          await import("@koed-labs/shared");
        let verifySource = false;
        const admitSelection = () =>
          resolveSelectedCoreForStart(
            paths,
            refreshedEnv,
            !nativeLlamaServerOverride(refreshedEnv),
            ({ id, pin, localRetrieval }) => {
              if (localRetrieval) {
                if (
                  !canonicalProcessing(refreshedEnv) ||
                  !standardMigrationDatabase(refreshedEnv)
                )
                  throw new Error(
                    "The migrated index requires its verified local model, processing settings and database."
                  );
                migrationDatabase = localRetrieval.database;
                if (localRetrieval.version === 1)
                  refreshedEnv.KOED_LOCAL_MLX_SELECTION = id;
                else refreshedEnv.KOED_LOCAL_EMBEDDING_SELECTION = id;
              }
              if (
                pin.target.platform === "macos" &&
                "swiftMlx" in pin.components &&
                canonicalProcessing(refreshedEnv) &&
                refreshedEnv.EMBEDDING_MODEL === mlxModelKey &&
                refreshedEnv.MODEL_KEY === mlxModelKey
              ) {
                refreshedEnv.KOED_LOCAL_MLX_EPOCH = localMlxEpoch;
              } else if (
                pin.target.platform === "macos" &&
                "llamaCpp" in pin.components &&
                pin.components.llamaCpp.version === "b10514" &&
                canonicalProcessing(refreshedEnv) &&
                refreshedEnv.EMBEDDING_MODEL === "qwen3-0.6b" &&
                refreshedEnv.MODEL_KEY === "qwen3-0.6b"
              ) {
                verifySource = true;
              }
            }
          );
        const selected = generationPin
          ? admitSelection()
          : withSourceNativeStartLock(paths, admitSelection);
        if (selected) {
          paths.nativeSelectionRoot = selected;
          if (verifySource) {
            const { collectLocalModelStatus } =
              await import("./local-models-runtime.js");
            const status = await collectLocalModelStatus(
              paths,
              "embedding",
              refreshedEnv
            );
            if (
              status.state === "installed" &&
              status.sha256 === status.manifest.defaultSha256
            )
              refreshedEnv.KOED_LOCAL_GGUF_EPOCH = localGgufEpoch;
          }
          if (
            resolveLocalModelManifest(paths, "embedding", refreshedEnv).bundle
          ) {
            const { mlxLayoutIssue } = await import("./mlx-model-bundle.js");
            const issue = await mlxLayoutIssue(paths.modelsDir);
            if (issue) throw new Error(issue.message + " " + issue.action);
          }
        }
      }
      if (appRuntime.kind === "source") {
        runCommand(
          paths,
          "Check source runtime artifacts",
          process.execPath,
          [
            resolve(paths.repoRoot, "scripts/source-runtime-build.mjs"),
            "check",
            "--lease-pid",
            String(process.pid)
          ],
          refreshedEnv,
          spawnSync
        );
        sourceRuntimeLeaseAcquired = true;
        emitStartupMilestone("source_runtime_verification_complete");
      }

      startupPhase = "service dependency validation and startup";
      // Local runtimes share the machine with the user's foreground apps.
      // Server deployments keep normal priority.
      if (config.runtimeMode !== "external") {
        const priority = lowerBackgroundServicePriority(refreshedEnv);
        if (priority.applied)
          console.log(
            `Koed background services run at nice ${priority.priority} (${BACKGROUND_NICE_ENV}).`
          );
      }
      if (config.dependencyMode === "external") {
        const queueBackend = requiredRuntime.queue;
        const requiredExternalServices: Array<[string, string | undefined]> = [
          ["DATABASE_URL", refreshedEnv.DATABASE_URL],
          ...(queueBackend === "bullmq"
            ? [
                ["REDIS_URL", refreshedEnv.REDIS_URL] as [
                  string,
                  string | undefined
                ]
              ]
            : []),
          ["EMBEDDING_SERVICE_URL", refreshedEnv.EMBEDDING_SERVICE_URL]
        ];
        if (teamCollaborationEnabled) {
          requiredExternalServices.push(
            ["PRIVACY_SERVICE_URL", refreshedEnv.PRIVACY_SERVICE_URL],
            ["PRIVACY_SERVICE_TOKEN", refreshedEnv.PRIVACY_SERVICE_TOKEN],
            [
              "PRIVACY_RUNTIME_CONTROL_TOKEN",
              refreshedEnv.PRIVACY_RUNTIME_CONTROL_TOKEN
            ]
          );
        }
        const missing = requiredExternalServices.flatMap(([name, value]) =>
          value?.trim() ? [] : [name]
        );
        if (missing.length > 0) {
          throw new Error(
            `External dependency mode requires Operator-managed service configuration: ${missing.join(", ")}. Set values in KOED_HOME/config/server.json or environment.`
          );
        }
      } else {
        const queueBackend = requiredRuntime.queue;
        if (queueBackend === "bullmq" && !refreshedEnv.REDIS_URL?.trim()) {
          throw new Error(
            "Bundled-local mode with WORK_QUEUE_BACKEND=bullmq requires an Operator-managed Redis URL. Set REDIS_URL or use WORK_QUEUE_BACKEND=local."
          );
        }
      }

      if (useBundledLocalDependencies) {
        const result = startLocalPostgresRuntime(paths, refreshedEnv, {
          ...(migrationDatabase ? { migrationDatabase } : {}),
          spawnSync
        });
        Object.assign(refreshedEnv, result.env);
        startedNativePostgres = result.started;
        if (!result.ok) {
          throw new Error(
            `Bundled-local native Postgres could not start: ${result.status.message ?? result.status.state}${localRuntimeFailureDetails(result.status.details)}${result.status.action ? ` ${result.status.action}` : ""}`
          );
        }
        emitStartupMilestone("local_postgres_start_complete");
      }

      if (useBundledLocalDependencies && teamCollaborationEnabled) {
        const result = await startLocalPrivacyRuntime(paths, refreshedEnv, {
          spawn,
          appRuntime
        });
        Object.assign(refreshedEnv, result.env);
        nativePrivacyProcess = result.process;
        if (nativePrivacyProcess) {
          manageChild("privacyService", nativePrivacyProcess);
        }
        if (!result.ok) {
          throw new Error(
            `Bundled-local Privacy Filter Service could not start: ${result.status.message ?? result.status.state}${result.status.action ? ` ${result.status.action}` : ""}`
          );
        }
        emitStartupMilestone("privacy_filter_process_spawned");
      }

      if (useBundledLocalDependencies) {
        const result = startLocalEmbeddingRuntime(
          paths,
          appProcessEnvironment(refreshedEnv),
          { spawn, appRuntime }
        );
        Object.assign(refreshedEnv, result.env);
        nativeEmbeddingProcess = result.process;
        if (nativeEmbeddingProcess) {
          manageChild("embeddingService", nativeEmbeddingProcess);
        }
        if (!result.ok) {
          throw new Error(
            `Bundled-local native Embedding Service could not start: ${result.status.message ?? result.status.state}${result.status.action ? ` ${result.status.action}` : ""}`
          );
        }
        emitStartupMilestone("embedding_service_process_spawned");
      }

      const api =
        appRuntime.kind === "packaged"
          ? spawnManagedProcess(
              paths,
              "API",
              process.execPath,
              [appRuntime.apiEntry],
              appProcessEnvironment(refreshedEnv),
              spawn,
              resolve(appRuntime.root, "api")
            )
          : spawnManagedProcess(
              paths,
              "API",
              process.execPath,
              [resolve(paths.repoRoot, "apps/api/dist/index.js")],
              appProcessEnvironment(refreshedEnv),
              spawn,
              resolve(paths.repoRoot, "apps/api")
            );
      manageChild("api", api);
      emitStartupMilestone("api_process_spawned");

      const embeddingIdentity =
        embeddingServiceLeadsProcessGroup(paths) && nativeEmbeddingProcess?.pid
          ? resolveProcessIdentity(nativeEmbeddingProcess.pid)
          : null;
      const runtime: KoedServerRuntimeState = {
        pid: process.pid,
        startedAt: supervisorStartedAt,
        repoRoot: paths.repoRoot,
        apiUrl,
        runtimeMode: config.runtimeMode,
        dependencyMode: config.dependencyMode,
        automaticPorts: environment.KOED_AUTO_PORTS === "1",
        codexTranscriptWatcherEnabled: config.codexTranscriptWatcherEnabled,
        claudeTranscriptWatcherEnabled: config.claudeTranscriptWatcherEnabled,
        piTranscriptWatcherEnabled: config.piTranscriptWatcherEnabled,
        services: [...runtimeServices, "api"],
        // The native Embedding Service leads a private process group.
        // koed stop signals that group only while its leader keeps this identity.
        ...(embeddingIdentity
          ? { processIdentities: { embeddingService: embeddingIdentity } }
          : {}),
        processes: {
          ...(nativeEmbeddingProcess
            ? { embeddingService: nativeEmbeddingProcess.pid ?? 0 }
            : {}),
          ...(nativePrivacyProcess
            ? { privacyService: nativePrivacyProcess.pid ?? 0 }
            : {}),
          api: api.pid ?? 0
        }
      };
      const persistRuntime = (): void => {
        writeRuntimeState(paths.runtimeStatePath, runtime);
        runtimeStateWritten = true;
      };
      persistRuntime();
      stopSupervisorExitMonitor = monitorSupervisorExitRequest(
        paths,
        {
          pid: process.pid,
          startedAt: supervisorStartedAt
        },
        {
          onExit: (restart) => {
            if (!restart) onExplicitStopRequest?.();
            requestShutdown();
          }
        }
      );

      let status = await waitForStartupReadiness(
        (candidate) =>
          candidate.api.state === "healthy" &&
          candidate.database.state === "healthy"
      );
      if (
        status.api.state !== "healthy" ||
        status.database.state !== "healthy"
      ) {
        throw new Error(
          `API and database did not become ready before local credential provisioning. Blocking checks: ${startupBlockingSummary(status, ["api", "database"])}. Inspect /ready and koed status --json for details.`
        );
      }
      emitStartupMilestone("api_and_database_ready");
      if (desktopManagedLocal) {
        const desktopApiToken = await provisionDesktopApiToken(
          paths,
          appRuntime,
          refreshedEnv
        );
        if (desktopApiToken) {
          Object.assign(refreshedEnv, {
            MEMORY_API_TOKEN: desktopApiToken
          });
        }
        emitStartupMilestone("desktop_credential_provisioned");
      } else if (
        useBundledLocalDependencies &&
        config.runtimeMode === "local-personal" &&
        !resolveActiveIntegrationApiToken(paths, refreshedEnv, refreshedRepoEnv)
      ) {
        const provisioned = await provisionLocalApiTokenDependency(
          paths,
          appRuntime,
          refreshedEnv,
          refreshedRepoEnv
        );
        Object.assign(refreshedEnv, { MEMORY_API_TOKEN: provisioned.token });
        emitStartupMilestone("packaged_personal_credential_provisioned");
      }

      const finalApiToken = resolveActiveIntegrationApiToken(
        paths,
        refreshedEnv,
        refreshedRepoEnv
      )?.token;
      if (finalApiToken) {
        Object.assign(refreshedEnv, { MEMORY_API_TOKEN: finalApiToken });
      }
      let localAiRuntime: ChildProcess | undefined;
      let historyPolicy: KoedServerRuntimeState["historyPolicy"] = null;
      if (localAiRuntimeEnabled) {
        if (!finalApiToken) {
          throw new Error(
            "A Personal API Token is required to start the local AI runtime."
          );
        }
        const localAiEnvironment: NodeJS.ProcessEnv = {
          ...appProcessEnvironment(refreshedEnv),
          KOED_HOME: paths.koedHome,
          MEMORY_API_URL: apiUrl,
          MEMORY_API_TOKEN: finalApiToken,
          MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED: String(
            config.codexTranscriptWatcherEnabled
          ),
          MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED: String(
            config.claudeTranscriptWatcherEnabled
          ),
          MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED: String(
            config.piTranscriptWatcherEnabled
          )
        };
        historyPolicy = {
          lookbackDays:
            parseHistoryPreference(
              localAiEnvironment.MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS
            ) ?? null,
          enabled: historicalImportEnabledByEnvironment(localAiEnvironment)
        };
        localAiRuntime = spawnManagedProcess(
          paths,
          "Local AI Runtime",
          process.execPath,
          [appRuntime.localAiRuntime],
          localAiEnvironment,
          spawn,
          appRuntime.kind === "packaged"
            ? resolve(appRuntime.root, "mcp-server")
            : resolve(paths.repoRoot, "packages", "mcp-server")
        );
        manageChild("localAiRuntime", localAiRuntime);
        emitStartupMilestone("local_ai_runtime_process_spawned");
      }

      const worker = spawnManagedProcess(
        paths,
        "Worker",
        process.execPath,
        [appRuntime.workerEntry],
        appProcessEnvironment(refreshedEnv),
        spawn,
        appRuntime.kind === "packaged"
          ? resolve(appRuntime.root, "worker")
          : resolve(paths.repoRoot, "apps/worker"),
        "worker"
      );
      manageChild("worker", worker);
      emitStartupMilestone("worker_process_spawned");
      // Status uses the recorded PID as proof of worker health. Publish it
      // only after the worker has validated its configuration and opened queues.
      if (worker.connected) {
        const response: unknown[] = await Promise.race([
          startupInterrupted(),
          once(worker, "message", { signal: AbortSignal.timeout(timeoutMs) })
        ]);
        if (response[0] !== "koed.worker.ready")
          throw new Error("Unexpected worker startup response.");
        worker.disconnect();
      }
      if (config.runtimeMode === "local-personal") {
        deviceRequestService = await startDeviceRequestService({
          paths,
          host: environment.KOED_PDS_REQUEST_HOST?.trim() || undefined,
          enrolled: () =>
            Boolean(
              createPdsApplicationSecretStore({ rootPath: paths.koedHome }).get(
                "pds-runtime"
              )
            ),
          redeem: async (link, label, signal) => {
            const fetchWithShutdown: typeof fetch = (input, init) =>
              fetch(input, {
                ...init,
                signal: init?.signal
                  ? AbortSignal.any([signal, init.signal])
                  : signal
              });
            const result = await redeemPairingLink(
              link,
              label,
              paths,
              { ...refreshedEnv, PDS_LOCAL_CONTROL_URL: apiUrl },
              { fetch: fetchWithShutdown }
            );
            if (!result.ok) throw new Error("Enrollment did not complete.");
          }
        });
      }

      runtime.services = [...runtimeServices, ...appServices];
      runtime.historyPolicy = historyPolicy;
      runtime.processes = {
        ...runtime.processes,
        ...(localAiRuntime ? { localAiRuntime: localAiRuntime.pid ?? 0 } : {}),
        worker: worker.pid ?? 0
      };
      persistRuntime();

      console.log(
        JSON.stringify(
          {
            ok: true,
            state: "starting",
            koedHome: paths.koedHome,
            apiUrl,
            services: runtime.services
          },
          null,
          2
        )
      );

      status = await waitForStartupReadiness();
      if (!status.ok) {
        throw new Error(
          `Core services did not become ready before timeout. Blocking checks: ${startupBlockingSummary(status)}. Inspect /ready and koed status --json for details.`
        );
      }
      if (localAiRuntimeEnabled) {
        stopCapabilityMaintenance = maintainUpstreamCapabilities(paths, {
          onError: () =>
            console.warn("Upstream capability maintenance will retry.")
        });
      }
      emitStartupMilestone("core_services_ready");
      startupReady = true;
      onReady?.(refreshedEnv);
      console.log(JSON.stringify(status, null, 2));
      emitStartupMilestone("final_supervisor_status_emitted");
      console.log(
        "Koed server supervisor is running. Press Ctrl-C to stop local app processes."
      );

      await Promise.race([
        shutdownRequested,
        managedProcessOutcome.then(({ error }) => {
          if (error) throw error;
        })
      ]);
      await cleanupStartedResources();
    } catch (error) {
      if (!startupReady) emitStartupMilestone("startup_failed");
      try {
        await cleanupStartedResources();
      } catch (cleanupError) {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)} Cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          { cause: cleanupError }
        );
      }
      throw error;
    } finally {
      stopCapabilityMaintenance();
      stopSupervisorExitMonitor();
      stopSupervisorLogMaintenance();
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      process.off("SIGHUP", shutdown);
      signal?.removeEventListener("abort", shutdown);
      managedProcessMonitor.dispose();
      if (runtimeStateWritten) {
        try {
          removeOwnedRuntimeState(paths.runtimeStatePath, {
            pid: process.pid,
            startedAt: supervisorStartedAt
          });
        } catch (error) {
          // Release the supervisor's other resources even if this record needs cleanup.
          console.warn(
            `Could not clear runtime state: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
      if (sourceRuntimeLeaseAcquired) {
        try {
          const releaseResult = spawnSync(
            process.execPath,
            [
              resolve(paths.repoRoot, "scripts/source-runtime-build.mjs"),
              "release-lease",
              "--lease-pid",
              String(process.pid)
            ],
            {
              cwd: paths.repoRoot,
              env: refreshedEnv,
              stdio: "inherit"
            }
          );
          if (releaseResult.error || releaseResult.status !== 0) {
            console.warn(
              `Could not release the source-runtime lease: ${releaseResult.error?.message ?? `exit code ${releaseResult.status ?? 1}`}.`
            );
          }
        } catch (error) {
          console.warn(
            `Could not release the source-runtime lease: ${error instanceof Error ? error.message : String(error)}.`
          );
        }
      }
      if (cleanupCompleted) {
        try {
          await generationPin?.release();
        } finally {
          releaseSupervisorLock();
        }
      } else {
        console.error(
          "Supervisor cleanup could not confirm all managed children exited; retaining runtime generation pin and supervisor lock."
        );
      }
    }
  } catch (error) {
    throw new Error(
      `${startupPhase} failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  } finally {
    if (!cleanupStarted) releaseSupervisorLock();
  }
};
