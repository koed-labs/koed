import {
  resolveApiDataEncryptionKeyFromEnv,
  resolveKoedQueueBackend,
  type KoedQueueBackend
} from "@koed-labs/shared";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  resolveDeploymentProfile,
  resolveRuntimeDependencyMode,
  type DeploymentProfile,
  type RuntimeDependencyMode
} from "./capabilities.js";
import type { RateLimitName, RateLimitPolicy } from "../infra/rate-limit.js";
import { parseCsv } from "./utils.js";
import { resolveTeamCollaborationEnabled } from "./team-collaboration-feature.js";
import {
  resolveWorkosAgentRegistrationConfig,
  type WorkosAgentRegistrationConfig
} from "../auth/workos-agent-config.js";

export interface ApiServerConfig {
  nodeEnv: string;
  production: boolean;
  test: boolean;
  logLevel: string;
  requestBodyLimitBytes: number;
  databaseUrl?: string;
  redisUrl?: string;
  queueBackend: KoedQueueBackend;
  deploymentProfile: DeploymentProfile;
  runtimeMode: "developer" | "local-personal" | "external";
  dependencyMode: RuntimeDependencyMode;
  apiPort?: string;
  koedHome: string;
  browserPublicUrl?: string;
  upstreamBackendsPath: string;
  upstreamEnrollmentsPath: string;
  dataEncryptionKeyConfigured: boolean;
  apiTokenPepperConfigured: boolean;
  apiTokenPepper: string;
  cookieSecure: boolean;
  publicRegistrationEnabled: boolean;
  teamCollaborationEnabled: boolean;
  developerTeamBackendEnabled: boolean;
  remoteMcp: { enabled: boolean; resourceUrl?: string };
  corsOrigins: Set<string>;
  rateLimit: {
    store: string;
    redisUrl?: string;
    policies: Record<RateLimitName, RateLimitPolicy>;
  };
  cache: {
    store: string;
    redisUrl?: string;
    graphCacheTtlSeconds: number;
  };
  graph: {
    updateDebounceMs: number;
    memoryEventUpdateDebounceMs: number;
  };
  managedTerminal: {
    detachedTtlMs: number;
  };
  collaborationRealtime: {
    cursorSecret?: string;
    localBrokerSecret?: string;
    streamMaxClients: number;
    streamMaxClientsPerPrincipal: number;
    webTransport: {
      enabled: boolean;
      endpoint?: string;
      listenHost: string;
      listenPort: number;
      tlsCertificatePath?: string;
      tlsKeyPath?: string;
      maxSessions: number;
      maxStreamsPerSession: number;
      maxDatagramBytes: number;
    };
  };
  crossIdentitySyncStaleAfterSeconds: number;
  embeddingModel?: string;

  workos: {
    authkitEnabled: boolean;
    apiBaseUrl: string;
    clientId?: string;
    clientSecret?: string;
    redirectUri?: string;
    providerEnvironment: string;
    agentRegistration?: WorkosAgentRegistrationConfig;
  };
  ops: {
    backupStatusPath?: string;
    backupMaxAgeSeconds: number;
    requestMetricsStatusPath?: string;
    requestMetricsMaxAgeSeconds: number;
    maxRssBytes: number;
    runbookBaseUrl?: string;
    operatorEmails: string[];
    alertWebhookUrl?: string;
    alertWebhookToken?: string;
    metricsToken?: string;
  };
}

const optionalEnv = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const explicitBooleanEnv = (
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback = false
): boolean => {
  const configured = environment[name];
  if (configured === undefined || configured === "") return fallback;
  if (configured === "true") return true;
  if (configured === "false") return false;
  throw new Error(`${name} must be exactly "true" or "false"`);
};

const positiveIntEnv = (
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: number
): number => {
  const parsed = Number.parseInt(environment[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const normalizeOrigin = (value: string): string => value.replace(/\/+$/, "");

const optionalPublicHttpUrl = (
  value: string | undefined,
  name: string
): string | undefined => {
  const configured = optionalEnv(value);
  if (!configured) return undefined;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new Error(`${name} must be an absolute HTTP or HTTPS URL`);
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `${name} must be an absolute HTTP or HTTPS URL without credentials, query, or fragment`
    );
  }
  return url.toString().replace(/\/$/, "");
};

const resolveRuntimeMode = (
  value: string | undefined
): ApiServerConfig["runtimeMode"] =>
  value === "local-personal" || value === "external" || value === "developer"
    ? value
    : "developer";

const resolveCorsOrigins = (
  environment: NodeJS.ProcessEnv,
  nodeEnv: string,
  browserPublicUrl?: string
): Set<string> => {
  const configured = parseCsv(environment.CORS_ORIGINS);
  const derived = [environment.PUBLIC_APP_URL, environment.API_BASE_URL].filter(
    (value): value is string => Boolean(optionalEnv(value))
  );
  const development =
    nodeEnv === "production"
      ? []
      : [
          "http://localhost:5174",
          "http://127.0.0.1:5174",
          "http://localhost:3300"
        ];

  const browserPublicOrigin = browserPublicUrl
    ? [new URL(browserPublicUrl).origin]
    : [];
  return new Set(
    [...configured, ...derived, ...browserPublicOrigin, ...development].map(
      normalizeOrigin
    )
  );
};

export const resolveApiServerConfig = (
  environment: NodeJS.ProcessEnv = process.env
): ApiServerConfig => {
  const nodeEnv = environment.NODE_ENV ?? "development";
  const databaseUrl = optionalEnv(environment.DATABASE_URL);
  const redisUrl = optionalEnv(environment.REDIS_URL);
  const koedHome = resolve(
    optionalEnv(environment.KOED_HOME) ?? `${homedir()}/.koed`
  );
  const runtimeMode = resolveRuntimeMode(environment.KOED_RUNTIME_MODE);
  const dependencyMode = resolveRuntimeDependencyMode(
    environment.KOED_DEPENDENCY_MODE
  );
  const browserPublicUrl = optionalPublicHttpUrl(
    environment.BROWSER_PUBLIC_URL,
    "BROWSER_PUBLIC_URL"
  );
  const memoryRateLimitWindowMs = positiveIntEnv(
    environment,
    "MEMORY_RATE_LIMIT_WINDOW_MS",
    60_000
  );
  const memoryRateLimitMax = positiveIntEnv(
    environment,
    "MEMORY_RATE_LIMIT_MAX",
    1000
  );
  const graphUpdateDebounceMs = positiveIntEnv(
    environment,
    "GRAPH_UPDATE_DEBOUNCE_MS",
    1_000
  );
  const remoteMcpEnabled = explicitBooleanEnv(
    environment,
    "KOED_REMOTE_MCP_ENABLED"
  );
  const remoteMcpPublicUrl = optionalEnv(
    environment.KOED_REMOTE_MCP_PUBLIC_URL
  );
  let remoteMcpResourceUrl: string | undefined;
  if (remoteMcpEnabled) {
    if (!remoteMcpPublicUrl)
      throw new Error(
        "KOED_REMOTE_MCP_PUBLIC_URL is required when remote MCP is enabled"
      );
    let url: URL;
    try {
      url = new URL(remoteMcpPublicUrl);
    } catch {
      throw new Error(
        "KOED_REMOTE_MCP_PUBLIC_URL must be a canonical HTTPS /mcp URL"
      );
    }
    const developmentLoopback =
      nodeEnv !== "production" &&
      url.protocol === "http:" &&
      ["127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !developmentLoopback) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/mcp"
    ) {
      throw new Error(
        "KOED_REMOTE_MCP_PUBLIC_URL must be a canonical HTTPS /mcp URL without credentials, query, or fragment; literal loopback HTTP is allowed only in development"
      );
    }
    remoteMcpResourceUrl = url.href;
  }

  return {
    nodeEnv,
    production: nodeEnv === "production",
    test: nodeEnv === "test",
    logLevel: environment.LOG_LEVEL ?? "info",
    requestBodyLimitBytes: positiveIntEnv(
      environment,
      "REQUEST_BODY_LIMIT_BYTES",
      4 * 1024 * 1024
    ),
    databaseUrl,
    redisUrl,
    queueBackend: resolveKoedQueueBackend(environment.WORK_QUEUE_BACKEND),
    deploymentProfile: resolveDeploymentProfile(
      environment.KOED_DEPLOYMENT_PROFILE,
      runtimeMode
    ),
    runtimeMode,
    dependencyMode,
    apiPort: optionalEnv(environment.API_PORT),
    koedHome,
    browserPublicUrl,
    upstreamBackendsPath: resolve(koedHome, "config", "upstream-backends.json"),
    upstreamEnrollmentsPath: resolve(
      koedHome,
      "run",
      "upstream-enrollments.json"
    ),
    dataEncryptionKeyConfigured: Boolean(
      resolveApiDataEncryptionKeyFromEnv(environment)
    ),
    apiTokenPepperConfigured: Boolean(
      optionalEnv(environment.API_TOKEN_PEPPER)
    ),
    apiTokenPepper: environment.API_TOKEN_PEPPER ?? "",
    cookieSecure: environment.COOKIE_SECURE === "false" ? false : true,
    publicRegistrationEnabled:
      environment.KOED_ALLOW_PUBLIC_REGISTRATION === "true",
    teamCollaborationEnabled: resolveTeamCollaborationEnabled(environment),
    developerTeamBackendEnabled: explicitBooleanEnv(
      environment,
      "KOED_DEVELOPER_TEAM_BACKEND_ENABLED"
    ),
    remoteMcp: { enabled: remoteMcpEnabled, resourceUrl: remoteMcpResourceUrl },
    corsOrigins: resolveCorsOrigins(environment, nodeEnv, browserPublicUrl),
    rateLimit: {
      store: optionalEnv(environment.RATE_LIMIT_STORE) ?? "memory",
      redisUrl: optionalEnv(environment.RATE_LIMIT_REDIS_URL) ?? redisUrl,
      policies: {
        auth: {
          windowMs: positiveIntEnv(
            environment,
            "AUTH_RATE_LIMIT_WINDOW_MS",
            60_000
          ),
          max: positiveIntEnv(environment, "AUTH_RATE_LIMIT_MAX", 20)
        },
        memoryRead: {
          windowMs: positiveIntEnv(
            environment,
            "MEMORY_READ_RATE_LIMIT_WINDOW_MS",
            memoryRateLimitWindowMs
          ),
          max: positiveIntEnv(
            environment,
            "MEMORY_READ_RATE_LIMIT_MAX",
            memoryRateLimitMax
          )
        },
        liveRecall: { windowMs: 60_000, max: 300 },
        memoryWrite: {
          windowMs: positiveIntEnv(
            environment,
            "MEMORY_WRITE_RATE_LIMIT_WINDOW_MS",
            memoryRateLimitWindowMs
          ),
          max: positiveIntEnv(
            environment,
            "MEMORY_WRITE_RATE_LIMIT_MAX",
            memoryRateLimitMax
          )
        },
        aiClientControl: { windowMs: 60_000, max: 120 },
        memoryRecall: {
          windowMs: positiveIntEnv(
            environment,
            "MEMORY_RECALL_RATE_LIMIT_WINDOW_MS",
            memoryRateLimitWindowMs
          ),
          max: positiveIntEnv(
            environment,
            "MEMORY_RECALL_RATE_LIMIT_MAX",
            memoryRateLimitMax
          )
        },
        managedConversationRead: {
          windowMs: positiveIntEnv(
            environment,
            "MANAGED_CONVERSATION_RATE_LIMIT_WINDOW_MS",
            memoryRateLimitWindowMs
          ),
          max: positiveIntEnv(
            environment,
            "MANAGED_CONVERSATION_READ_RATE_LIMIT_MAX",
            memoryRateLimitMax
          )
        },
        managedConversationWrite: {
          windowMs: positiveIntEnv(
            environment,
            "MANAGED_CONVERSATION_RATE_LIMIT_WINDOW_MS",
            memoryRateLimitWindowMs
          ),
          max: positiveIntEnv(
            environment,
            "MANAGED_CONVERSATION_WRITE_RATE_LIMIT_MAX",
            300
          )
        },
        sourceJournal: {
          windowMs: positiveIntEnv(
            environment,
            "SOURCE_JOURNAL_RATE_LIMIT_WINDOW_MS",
            memoryRateLimitWindowMs
          ),
          max: positiveIntEnv(
            environment,
            "SOURCE_JOURNAL_RATE_LIMIT_MAX",
            10_000
          )
        },
        projectionRebuild: {
          windowMs: positiveIntEnv(
            environment,
            "MEMORY_PROJECTION_REBUILD_RATE_LIMIT_WINDOW_MS",
            60_000
          ),
          max: positiveIntEnv(
            environment,
            "MEMORY_PROJECTION_REBUILD_RATE_LIMIT_MAX",
            2
          )
        }
      }
    },
    cache: {
      store: optionalEnv(environment.CACHE_STORE) ?? "memory",
      redisUrl: optionalEnv(environment.CACHE_REDIS_URL) ?? redisUrl,
      graphCacheTtlSeconds: positiveIntEnv(
        environment,
        "GRAPH_CACHE_TTL_SECONDS",
        5
      )
    },
    graph: {
      updateDebounceMs: graphUpdateDebounceMs,
      memoryEventUpdateDebounceMs: positiveIntEnv(
        environment,
        "MEMORY_EVENT_GRAPH_UPDATE_DEBOUNCE_MS",
        Math.min(graphUpdateDebounceMs, 100)
      )
    },
    managedTerminal: {
      detachedTtlMs: positiveIntEnv(
        environment,
        "MANAGED_TERMINAL_DETACHED_TTL_MS",
        30 * 60 * 1_000
      )
    },
    collaborationRealtime: {
      localBrokerSecret: optionalEnv(
        environment.COLLABORATION_LOCAL_BROKER_SECRET
      ),
      cursorSecret: optionalEnv(
        environment.COLLABORATION_REALTIME_CURSOR_SECRET
      ),
      streamMaxClients: positiveIntEnv(
        environment,
        "COLLABORATION_REALTIME_STREAM_MAX_CLIENTS",
        1_000
      ),
      streamMaxClientsPerPrincipal: positiveIntEnv(
        environment,
        "COLLABORATION_REALTIME_STREAM_MAX_CLIENTS_PER_PRINCIPAL",
        6
      ),
      webTransport: {
        enabled: explicitBooleanEnv(
          environment,
          "COLLABORATION_REALTIME_WEBTRANSPORT_ENABLED"
        ),
        endpoint: optionalEnv(
          environment.COLLABORATION_REALTIME_WEBTRANSPORT_ENDPOINT
        ),
        listenHost:
          optionalEnv(
            environment.COLLABORATION_REALTIME_WEBTRANSPORT_LISTEN_HOST
          ) ?? "0.0.0.0",
        listenPort: positiveIntEnv(
          environment,
          "COLLABORATION_REALTIME_WEBTRANSPORT_LISTEN_PORT",
          3443
        ),
        tlsCertificatePath: optionalEnv(
          environment.COLLABORATION_REALTIME_WEBTRANSPORT_TLS_CERTIFICATE_PATH
        ),
        tlsKeyPath: optionalEnv(
          environment.COLLABORATION_REALTIME_WEBTRANSPORT_TLS_KEY_PATH
        ),
        maxSessions: positiveIntEnv(
          environment,
          "COLLABORATION_REALTIME_WEBTRANSPORT_MAX_SESSIONS",
          200
        ),
        maxStreamsPerSession: positiveIntEnv(
          environment,
          "COLLABORATION_REALTIME_WEBTRANSPORT_MAX_STREAMS_PER_SESSION",
          16
        ),
        maxDatagramBytes: positiveIntEnv(
          environment,
          "COLLABORATION_REALTIME_WEBTRANSPORT_MAX_DATAGRAM_BYTES",
          1_200
        )
      }
    },
    crossIdentitySyncStaleAfterSeconds: positiveIntEnv(
      environment,
      "CROSS_IDENTITY_SYNC_STALE_AFTER_SECONDS",
      86_400
    ),
    embeddingModel: optionalEnv(environment.EMBEDDING_MODEL),

    workos: {
      authkitEnabled: environment.WORKOS_AUTHKIT_ENABLED === "true",
      apiBaseUrl:
        optionalEnv(environment.WORKOS_API_BASE_URL) ??
        "https://api.workos.com",
      clientId: optionalEnv(environment.WORKOS_CLIENT_ID),
      clientSecret: optionalEnv(environment.WORKOS_API_KEY),
      redirectUri: optionalEnv(environment.WORKOS_REDIRECT_URI),
      providerEnvironment:
        optionalEnv(environment.WORKOS_PROVIDER_ENVIRONMENT) ?? "default",
      agentRegistration: resolveWorkosAgentRegistrationConfig(environment, {
        remoteMcpEnabled,
        deploymentProfile: resolveDeploymentProfile(
          environment.KOED_DEPLOYMENT_PROFILE,
          runtimeMode
        )
      })
    },
    ops: {
      backupStatusPath: optionalEnv(environment.KOED_BACKUP_STATUS_PATH),
      backupMaxAgeSeconds: positiveIntEnv(
        environment,
        "KOED_BACKUP_MAX_AGE_SECONDS",
        24 * 60 * 60
      ),
      requestMetricsStatusPath: optionalEnv(
        environment.KOED_OPS_REQUEST_METRICS_STATUS_PATH
      ),
      requestMetricsMaxAgeSeconds: positiveIntEnv(
        environment,
        "KOED_OPS_REQUEST_METRICS_MAX_AGE_SECONDS",
        5 * 60
      ),
      maxRssBytes: positiveIntEnv(
        environment,
        "KOED_OPS_MAX_RSS_BYTES",
        1536 * 1024 * 1024
      ),
      runbookBaseUrl: optionalEnv(environment.KOED_RUNBOOK_BASE_URL),
      operatorEmails: parseCsv(environment.KOED_OPS_OPERATOR_EMAILS).map(
        (email) => email.toLowerCase()
      ),
      alertWebhookUrl: optionalEnv(environment.KOED_OPS_ALERT_WEBHOOK_URL),
      alertWebhookToken: optionalEnv(environment.KOED_OPS_ALERT_WEBHOOK_TOKEN),
      metricsToken: optionalEnv(environment.KOED_OPS_METRICS_TOKEN)
    }
  };
};
