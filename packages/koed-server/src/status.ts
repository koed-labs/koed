import { hasStalePiPackages } from "./pi-profile.js";
import { manageGrokBuild } from "./grok-build-product.js";
import { supportsGrokBuild } from "./grok-build-platform.js";
import type { KoedAppRuntime } from "./app-runtime.js";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  spawnSync as nodeSpawnSync,
  type SpawnSyncReturns
} from "node:child_process";
import {
  AI_CLIENT_CONNECTION_IDS,
  connectionForAiClient,
  readAiClientConnections,
  readAntigravityHistoricalImportConsent,
  revokeAiClientConnection,
  type AiClientConnectionId,
  type AiClientConnectionsRecord
} from "@koed-labs/shared/ai-client-connections";
import {
  inspectAntigravityIntegration,
  readAntigravityMemoryProfileHome
} from "./antigravity-integration.js";
import { resolveKoedServerConfig } from "./config.js";
import { resolveActiveIntegrationApiToken } from "./credentials.js";
import { loadRepoEnv, resolveApiUrl } from "./env-file.js";
import {
  resolveKoedAppRuntime,
  resolveKoedAppRuntimeExecution
} from "./app-runtime.js";
import { resolveVerifiedPackagedRuntime } from "./service-runtime-selection.js";
import type { DesktopRuntimeCapability } from "./desktop-runtime-capability.js";
import { stripUnmarkedCodexBlock } from "./codex-config-block.mjs";
import { parseCodexOwnershipBlock } from "./codex-ownership-marker.js";
import { bundledEmbeddingDiagnostics } from "./acceleration-health.js";
import { installedEmbeddingRuntime } from "./embedding-selection.js";
import { readLocalServiceSecrets } from "./local-service-secrets.js";
import { collectLocalEmbeddingRuntimeStatus } from "./local-embedding-runtime.js";
import {
  collectLocalPrivacyRuntimeHealthStatus,
  collectLocalPrivacyRuntimeStatus
} from "./local-privacy-runtime.js";
import { collectLocalPostgresRuntimeStatus } from "./local-postgres-runtime.js";
import {
  ensureKoedHome,
  resolveKoedServerPaths,
  type KoedServerPaths
} from "./paths.js";
import { applyPersistedLocalPorts } from "./ports.js";
import { isProcessRunning } from "./process-liveness.js";
import { inspectDeviceIdentityStatus } from "./device-identity.js";
import { collectUpstreamRegistryStatus } from "./upstream-registry.js";
import {
  isSupportedPiVersion,
  MINIMUM_PI_VERSION,
  piSetupInvocation,
  piPackageIsListed,
  piSetupEnvironment,
  resolvePiSetupExecutable
} from "./pi-setup.js";
import {
  CLAUDE_HOOK_EVENTS,
  claudeAuthenticationState,
  claudeMcpEntryIsKoedOwned,
  lookupClaudeMcp,
  claudeProcessEnvironment,
  hasClaudeKoedHook,
  isSupportedClaudeCodeVersion,
  MINIMUM_CLAUDE_CODE_VERSION,
  resolveClaudeExecutablePath,
  resolveClaudeSettingsPath
} from "./claude-setup.js";
import { aiClientReadinessUnknown } from "./types.js";
import {
  summarizeHistoricalIndexing,
  type HistoricalIngestionActivity,
  type HistoricalSourceReadiness
} from "@koed-labs/shared/historical-ingestion-progress";
import {
  codeDefaultAssignmentFor,
  documentDefault,
  environmentDefaultFor,
  localAiClientFlowKeys,
  nodeCliInvocation,
  nodeCliProcessEnvironment,
  resolveTeamCollaborationEnabled,
  summarizeHistoricalIngestionState,
  type AiClientCapabilityDescriptor,
  type EmbeddingStateSnapshot,
  type LocalAiClientDefault,
  type LocalAiClientFlowKey,
  type LocalAiClientRuntimeAssignment,
  type SupportedMemoryModelDriverId
} from "@koed-labs/shared";
import type {
  KoedServerComponentState,
  KoedServerComponentStatus,
  KoedServerDoctorCheck,
  KoedServerDoctorResult,
  KoedServerRuntimeState,
  KoedServerStartupStatus,
  KoedServerStatus,
  KoedAiClientFlowReadiness,
  KoedAiClientReadiness
} from "./types.js";
import {
  readExplicitAiClients,
  resolveCodexExecutablePath
} from "./ai-client-registry.js";
import {
  inspectManagedCodexGuidance,
  resolveCodexGlobalInstructionsPath,
  resolveCodexGuidancePath
} from "./codex-global-instructions.js";

type SpawnSyncLike = (
  command: string,
  args: string[],
  options?: Parameters<typeof nodeSpawnSync>[2]
) => SpawnSyncReturns<string>;

const resolveWorkQueueBackend = (
  value: string | undefined
): "bullmq" | "local" => (value?.trim() === "local" ? "local" : "bullmq");

const resolveEffectiveWorkQueueBackend = (
  dependencyMode: "bundled-local" | "external",
  environment: NodeJS.ProcessEnv,
  repoEnv: Record<string, string>
): "bullmq" | "local" => {
  if (environment.WORK_QUEUE_BACKEND) {
    return resolveWorkQueueBackend(environment.WORK_QUEUE_BACKEND);
  }
  if (dependencyMode === "bundled-local") {
    return "local";
  }
  return resolveWorkQueueBackend(repoEnv.WORK_QUEUE_BACKEND);
};

export interface KoedServerStatusDependencies {
  appRuntime?: KoedAppRuntime | null;
  desktopRuntimeCapability?: DesktopRuntimeCapability | null;
  fetch?: typeof fetch;
  spawnSync?: SpawnSyncLike;
  existsSync?: typeof existsSync;
  readFileSync?: typeof readFileSync;
  resolvePiExecutable?: typeof resolvePiSetupExecutable;
  resolveClaudeExecutable?: typeof resolveClaudeExecutablePath;
  resolveCodexExecutable?: typeof resolveCodexExecutablePath;
  checkPid?: (pid: number) => boolean;
  delay?: (milliseconds: number) => Promise<void>;
  now?: () => Date;
  /** Status only ever disconnects; connecting needs an explicit setup. */
  revokeAiClientConnection?: typeof revokeAiClientConnection;
}

const defaultDependencies = (): Required<KoedServerStatusDependencies> => ({
  appRuntime: null,
  desktopRuntimeCapability: null,
  fetch: globalThis.fetch.bind(globalThis),
  spawnSync: nodeSpawnSync as SpawnSyncLike,
  existsSync,
  readFileSync,
  resolvePiExecutable: resolvePiSetupExecutable,
  resolveClaudeExecutable: resolveClaudeExecutablePath,
  resolveCodexExecutable: resolveCodexExecutablePath,
  checkPid: isProcessRunning,
  delay: (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
  now: () => new Date(),
  revokeAiClientConnection
});

const captureConnectionNames: Record<AiClientConnectionId, string> = {
  codex: "Codex",
  claude: "Claude Code",
  pi: "Pi",
  antigravity: "Antigravity",
  "antigravity-app": "Antigravity"
};

// A configured integration is not consent: Koed reads the client's
// conversations only once setup or repair has connected it. A configured but
// unconnected client needs attention so the User can reconnect it.
const captureConnectionStatus = <
  Component extends { configured?: boolean; details?: unknown }
>(
  id: AiClientConnectionId,
  component: Component,
  connections: AiClientConnectionsRecord | null
): Component => {
  const connection = connectionForAiClient(connections, id);
  const captureConnected = connection?.connected === true;
  const details = {
    ...((component.details as Record<string, unknown> | undefined) ?? {}),
    captureConnected,
    ...(id === "antigravity" || id === "antigravity-app"
      ? {
          historyAuthorized:
            captureConnected && Boolean(connection?.historicalImport)
        }
      : {})
  };
  if (captureConnected || component.configured !== true)
    return { ...component, details };
  const state = (component as { state?: unknown }).state;
  if (state !== "healthy") return { ...component, details };
  const name = captureConnectionNames[id];
  return {
    ...component,
    state: "needs_attention",
    message: `${name} is set up, but Koed is not reading its conversations until you connect it.`,
    action: `Connect ${name} again in Koed Desktop, or run \`koed setup ${id}\`.`,
    details
  };
};

// The lifetime is exactly one collection. Rejected selections are shared too;
// a later poll creates a fresh scope and revalidates the disk.
const runtimeSelections = new WeakMap<
  object,
  { promise?: Promise<KoedAppRuntime> }
>();
const withDefaults = (
  dependencies: KoedServerStatusDependencies = {}
): Required<KoedServerStatusDependencies> => {
  const deps = { ...defaultDependencies(), ...dependencies };
  runtimeSelections.set(deps, {});
  return deps;
};

export const needsAttention = (
  message: string,
  action?: string,
  details?: Record<string, unknown>
): KoedServerComponentStatus => ({
  state: "needs_attention",
  message,
  ...(action ? { action } : {}),
  ...(details ? { details } : {})
});

export const healthy = (
  message?: string,
  details?: Record<string, unknown>
): KoedServerComponentStatus => ({
  state: "healthy",
  ...(message ? { message } : {}),
  ...(details ? { details } : {})
});

export const notConfigured = (
  message: string,
  action?: string,
  details?: Record<string, unknown>
): KoedServerComponentStatus => ({
  state: "not_configured",
  message,
  ...(action ? { action } : {}),
  ...(details ? { details } : {})
});

export const starting = (
  message: string,
  details?: Record<string, unknown>
): KoedServerComponentStatus => ({
  state: "starting",
  message,
  ...(details ? { details } : {})
});

const readJsonFile = <T>(
  path: string,
  reader: typeof readFileSync = readFileSync
): T | null => {
  try {
    return JSON.parse(reader(path, "utf8") as string) as T;
  } catch {
    return null;
  }
};

export const inspectPi = (
  environment: NodeJS.ProcessEnv,
  paths: KoedServerPaths,
  deps: Required<KoedServerStatusDependencies>,
  refreshed?: {
    snapshot: SelectedCapabilitySnapshot | null;
    refreshedSince?: string;
    now: string;
  }
): KoedServerStatus["pi"] => {
  const packagePath = resolve(paths.koedHome, "integrations/pi");
  const extensionPath = resolve(packagePath, "extensions/koed.mjs");
  const profilePath = resolve(
    environment.PI_CODING_AGENT_DIR?.trim() ||
      `${environment.HOME?.trim() || homedir()}/.pi/agent`
  );
  const detectedFromConfig = [
    "settings.json",
    "auth.json",
    "models-store.json"
  ].some((name) => deps.existsSync(resolve(profilePath, name)));
  let executable: string;
  try {
    executable = deps.resolvePiExecutable(environment);
  } catch (error) {
    return {
      ...notConfigured(
        error instanceof Error
          ? error.message
          : "Pi is not installed or could not be started.",
        detectedFromConfig
          ? "Check that Pi can be found from this environment."
          : `Install Pi ${MINIMUM_PI_VERSION} or newer, then set up Pi integration.`,
        // An environment that cannot resolve Pi has not inspected its profile.
        { inspectionState: "unknown" }
      ),
      configured: false,
      detected: detectedFromConfig
    };
  }
  const childEnvironment = piSetupEnvironment(environment, paths.koedHome);
  const runPi = (args: string[], timeout: number, maxBuffer?: number) => {
    const invocation = piSetupInvocation(executable, args);
    return deps.spawnSync(invocation.command, invocation.args, {
      encoding: "utf8",
      env: nodeCliProcessEnvironment(invocation, childEnvironment, environment),
      timeout,
      ...(maxBuffer ? { maxBuffer } : {})
    });
  };
  const version = runPi(["--version"], 5_000);
  const versionText = version.stdout?.trim() ?? "";
  if (version.error || version.status !== 0) {
    return {
      ...notConfigured(
        "Pi version check failed.",
        "Check that the Pi launcher and its dependencies, such as Node.js, are available to Koed, then check again.",
        { executable, inspectionState: "unknown" }
      ),
      configured: false,
      detected: detectedFromConfig
    };
  }
  if (!isSupportedPiVersion(versionText)) {
    return {
      ...needsAttention(
        `Pi ${versionText || "version"} is unsupported.`,
        `Install Pi ${MINIMUM_PI_VERSION} or newer, then repair Pi integration.`,
        { executable, version: versionText, repairBlocker: "update_required" }
      ),
      configured: false,
      detected: true
    };
  }
  if (!deps.existsSync(extensionPath)) {
    return {
      ...notConfigured(
        "Koed's Pi package is not installed.",
        "Set up Pi integration from Koed Desktop.",
        { executable, version: versionText, packagePath }
      ),
      configured: false,
      detected: true
    };
  }
  const listed = runPi(["list"], 5_000);
  if (listed.error || listed.status !== 0) {
    const errorCode =
      listed.error && "code" in listed.error ? String(listed.error.code) : null;
    return {
      ...needsAttention(
        errorCode === "ETIMEDOUT"
          ? "Pi profile inspection timed out after 5 seconds."
          : "Pi profile inspection failed; its configuration could not be verified.",
        "Check again. If this persists, run `pi list` in your terminal to diagnose the profile. An inspection failure does not establish that repair is needed.",
        {
          executable,
          version: versionText,
          packagePath,
          inspectionState: "unknown",
          inspectionErrorCode: errorCode,
          inspectionExitCode: listed.status
        }
      ),
      configured: false,
      detected: true
    };
  }
  if (!piPackageIsListed(listed.stdout, packagePath)) {
    return {
      ...notConfigured(
        "Koed's package is not registered in the active Pi profile.",
        "Set up Pi integration from Koed Desktop.",
        { executable, version: versionText, packagePath }
      ),
      configured: false,
      detected: true
    };
  }
  const snapshot = refreshed?.snapshot;
  const currentSnapshot =
    snapshot &&
    !snapshot.stale &&
    snapshot.instanceId === "pi.default" &&
    snapshot.clientVersion === versionText &&
    (!refreshed.refreshedSince ||
      Date.parse(snapshot.observedAt) >=
        Date.parse(refreshed.refreshedSince)) &&
    Date.parse(snapshot.observedAt) <= Date.parse(refreshed.now) &&
    Date.parse(snapshot.expiresAt) > Date.parse(refreshed.now);
  const models =
    currentSnapshot && snapshot.authenticationState === "authenticated"
      ? snapshot.models.flatMap((model) =>
          model !== null &&
          typeof model === "object" &&
          "id" in model &&
          typeof model.id === "string" &&
          model.id.trim()
            ? [model.id]
            : []
        )
      : [];
  if (
    !currentSnapshot ||
    snapshot.authenticationState === "unknown" ||
    (snapshot.authenticationState === "authenticated" &&
      (snapshot.healthState !== "healthy" || models.length === 0))
  ) {
    return {
      ...needsAttention(
        !snapshot
          ? "Koed is waiting for Pi's available models."
          : "Koed could not confirm Pi's available models.",
        "Click Check again to retry. If no models become available, open Pi and use /model to check its available models.",
        {
          executable,
          version: versionText,
          packagePath,
          packageRegistered: true,
          authenticationState: "unknown",
          modelCount: 0
        }
      ),
      ...(!snapshot ? { state: "starting" as const } : {}),
      configured: true,
      detected: true
    };
  }
  if (models.length === 0) {
    return {
      ...needsAttention(
        "Pi's Koed package is registered, but Pi has no authenticated models.",
        "Open Pi and run /login to connect a provider, then click Check again.",
        {
          executable,
          version: versionText,
          packagePath,
          packageRegistered: true,
          authenticated: false,
          authenticationState: "unauthenticated",
          modelCount: 0
        }
      ),
      configured: true,
      detected: true
    };
  }
  return {
    ...healthy("Pi is configured and authenticated for Koed.", {
      executable,
      version: versionText,
      packagePath,
      packageRegistered: true,
      authenticated: true,
      authenticationState: "authenticated",
      modelCount: models.length
    }),
    configured: true,
    detected: true
  };
};

const resolveStatusIntegrationRuntime = (
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv,
  deps: Pick<Required<KoedServerStatusDependencies>, "existsSync"> &
    Pick<
      KoedServerStatusDependencies,
      "appRuntime" | "desktopRuntimeCapability"
    >
): Promise<KoedAppRuntime> => {
  const scope = runtimeSelections.get(deps);
  const select = () =>
    deps.appRuntime
      ? Promise.resolve(deps.appRuntime)
      : resolveKoedAppRuntimeExecution() === "packaged"
        ? resolveVerifiedPackagedRuntime(
            paths,
            environment,
            {
              components: ["base"],
              processes: ["local-ai-runtime"],
              queue: "bullmq",
              native: [],
              models: []
            },
            deps.existsSync,
            deps.desktopRuntimeCapability ?? undefined
          )
        : Promise.resolve(
            resolveKoedAppRuntime(paths, environment, deps.existsSync)
          );
  if (!scope) return select();
  return (scope.promise ??= select());
};

const inspectSelectedPrivacy = async (
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv,
  deps: Required<KoedServerStatusDependencies>,
  fetcher: typeof fetch,
  startup: boolean
): Promise<KoedServerComponentStatus> => {
  try {
    const appRuntime = await resolveStatusIntegrationRuntime(
      paths,
      environment,
      deps
    );
    return await (
      startup
        ? collectLocalPrivacyRuntimeHealthStatus
        : collectLocalPrivacyRuntimeStatus
    )(paths, environment, {
      appRuntime,
      existsSync: deps.existsSync,
      fetch: fetcher
    });
  } catch (error) {
    return notConfigured(
      "No compatible authenticated Privacy runtime is available.",
      "Install and activate a compatible signed Privacy generation.",
      { selectionError: error instanceof Error ? error.message : String(error) }
    );
  }
};

const authenticatedRuntimeUnavailable = () => ({
  ...notConfigured(
    "No compatible authenticated Koed app-runtime generation is available.",
    "Install and activate a compatible signed Koed app-runtime generation; status never compares integrations against checkout or current-directory artifacts."
  ),
  configured: false,
  detected: false
});

export const inspectClaudeCode = async (
  environment: NodeJS.ProcessEnv,
  paths: KoedServerPaths,
  deps: Required<KoedServerStatusDependencies>
): Promise<KoedServerStatus["claudeCode"]> => {
  const settingsPath = resolveClaudeSettingsPath(environment);
  const detectedFromConfig = deps.existsSync(settingsPath);
  let executable: string;
  try {
    executable = deps.resolveClaudeExecutable(environment);
  } catch {
    return {
      ...notConfigured(
        "Claude Code is not installed or could not be started.",
        `Install Claude Code ${MINIMUM_CLAUDE_CODE_VERSION} or newer, then set up its integration.`
      ),
      configured: false,
      detected: detectedFromConfig
    };
  }
  const mcpName = environment.MEMORY_MCP_NAME?.trim() || "koed";
  let runtime;
  try {
    runtime = await resolveStatusIntegrationRuntime(paths, environment, deps);
  } catch {
    return {
      ...authenticatedRuntimeUnavailable(),
      detected: detectedFromConfig
    };
  }
  const childEnvironment = claudeProcessEnvironment(environment);
  const runClaude = (args: string[], timeout: number) => {
    const invocation = nodeCliInvocation(executable, args);
    return deps.spawnSync(invocation.command, invocation.args, {
      encoding: "utf8",
      env: nodeCliProcessEnvironment(invocation, childEnvironment, environment),
      timeout
    });
  };
  const version = runClaude(["--version"], 5_000);
  const versionText = version.stdout?.trim() ?? "";
  if (version.error || version.status !== 0) {
    return {
      ...notConfigured(
        "Claude Code is not installed or could not be started.",
        `Install Claude Code ${MINIMUM_CLAUDE_CODE_VERSION} or newer, then set up its integration.`,
        { inspectionState: "unknown" }
      ),
      configured: false,
      detected: detectedFromConfig
    };
  }
  if (!isSupportedClaudeCodeVersion(versionText)) {
    return {
      ...needsAttention(
        `Claude Code ${versionText || "version"} is unsupported.`,
        `Install Claude Code ${MINIMUM_CLAUDE_CODE_VERSION} or newer, then repair its integration.`,
        {
          executable,
          version: versionText,
          settingsPath,
          repairBlocker: "update_required"
        }
      ),
      configured: false,
      detected: true
    };
  }
  if (
    !deps.existsSync(runtime.mcpCli) ||
    !deps.existsSync(runtime.captureHook)
  ) {
    return {
      ...needsAttention(
        "Koed's Claude Code integration artifacts are missing.",
        "Repair Koed, then repair the Claude Code integration.",
        {
          executable,
          version: versionText,
          settingsPath,
          repairBlocker: "koed_repair_required"
        }
      ),
      configured: false,
      detected: true
    };
  }
  // User-scoped MCP entries can exist before Claude creates settings.json.
  let settings: { hooks?: Record<string, unknown> } = {};
  try {
    if (detectedFromConfig)
      settings = JSON.parse(
        String(deps.readFileSync(settingsPath, "utf8"))
      ) as typeof settings;
  } catch {
    return {
      ...needsAttention(
        "Claude Code settings are malformed or unreadable.",
        "Fix the settings file, then repair the Claude Code integration.",
        {
          executable,
          version: versionText,
          settingsPath,
          repairBlocker: "settings_unreadable"
        }
      ),
      configured: false,
      detected: true
    };
  }
  const missingHooks = CLAUDE_HOOK_EVENTS.filter(
    (eventName) =>
      !hasClaudeKoedHook(settings.hooks?.[eventName], runtime.captureHook)
  );
  const mcp = lookupClaudeMcp(
    deps.spawnSync,
    executable,
    mcpName,
    childEnvironment,
    environment
  );
  if (
    !mcp.error &&
    mcp.status === 0 &&
    !claudeMcpEntryIsKoedOwned(mcp.stdout ?? "", runtime.mcpCli, paths.koedHome)
  ) {
    return {
      ...needsAttention(
        `Claude Code has an unrelated user-scoped MCP server named ${mcpName}.`,
        `Repair the Claude Code integration to replace the user-scoped MCP entry named ${mcpName} with this Koed instance.`,
        {
          executable,
          version: versionText,
          settingsPath,
          mcpName,
          mcpEntryConflict: true
        }
      ),
      configured: false,
      detected: true
    };
  }
  const mcpConfigured = !mcp.error && mcp.status === 0;
  const captureConfigured = missingHooks.length === 0;
  const mcpAbsent =
    !mcp.error &&
    mcp.status !== 0 &&
    /(?:not found|does not exist|no .*mcp|unknown .*server|not configured)/i.test(
      `${mcp.stdout ?? ""}\n${mcp.stderr ?? ""}`
    );
  if (!mcpConfigured && !mcpAbsent && captureConfigured) {
    return {
      ...needsAttention(
        "Claude Code's MCP configuration could not be verified.",
        "Check again. If this persists, run `claude mcp get` in your terminal to diagnose the configuration.",
        {
          executable,
          version: versionText,
          settingsPath,
          mcpName,
          inspectionState: "unknown"
        }
      ),
      configured: false,
      detected: true
    };
  }
  if (!mcpConfigured || !captureConfigured) {
    return {
      ...notConfigured(
        "Claude Code's Koed MCP or Capture Hook configuration is incomplete.",
        "Set up Claude Code integration from Koed Desktop.",
        {
          executable,
          version: versionText,
          settingsPath,
          mcpConfigured,
          captureConfigured,
          missingHooks
        }
      ),
      configured: false,
      detected: true
    };
  }
  const auth = runClaude(["auth", "status", "--json"], 10_000);
  const authenticationState = claudeAuthenticationState(auth);
  if (authenticationState !== "authenticated") {
    return {
      ...needsAttention(
        authenticationState === "unauthenticated"
          ? "Claude Code is configured for Koed capture but is not signed in for execution."
          : "Claude Code is configured for Koed capture, but execution authentication could not be verified.",
        authenticationState === "unauthenticated"
          ? "Run `claude auth login`, then refresh capabilities. Claude Desktop sign-in does not authenticate Claude Code."
          : "Run `claude auth status`, resolve its error, then refresh capabilities.",
        {
          executable,
          version: versionText,
          settingsPath,
          profileConfigured: true,
          mcpConfigured: true,
          captureConfigured: true,
          authenticationState,
          ...(authenticationState === "unauthenticated"
            ? { authenticated: false }
            : {})
        }
      ),
      configured: true,
      detected: true
    };
  }
  return {
    ...healthy("Claude Code is configured for Koed capture and recall.", {
      executable,
      version: versionText,
      settingsPath,
      profileConfigured: true,
      mcpConfigured: true,
      captureConfigured: true,
      authenticated: true
    }),
    configured: true,
    detected: true
  };
};

const withFetchTimeout = (
  fetcher: typeof fetch,
  timeoutMs: number = 5000
): typeof fetch => {
  return async (url, init) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetcher(url, {
        ...init,
        signal: init?.signal
          ? AbortSignal.any([controller.signal, init.signal])
          : controller.signal
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error(
          `API request timeout after ${timeoutMs}ms. Is koed-server running?`,
          { cause: error }
        );
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  };
};

const fetchJson = async <T>(
  url: string,
  fetcher: typeof fetch,
  init?: RequestInit
): Promise<{ ok: boolean; status: number; body: T | null; error?: string }> => {
  try {
    const response = await fetcher(url, init);
    const text = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      body: text ? (JSON.parse(text) as T) : null
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      body: null,
      error: error instanceof Error ? error.message : String(error)
    };
  }
};

export const inspectPrivacyRuntimeConfiguration = (
  runtime: Pick<KoedServerRuntimeState, "services"> | null,
  running: boolean
): KoedServerComponentStatus | null =>
  running &&
  runtime &&
  Array.isArray(runtime.services) &&
  !runtime.services.includes("privacy-service-native")
    ? needsAttention(
        "Privacy Filter was not started by the running supervisor.",
        "Restart Koed with Team collaboration enabled to start Privacy Filter.",
        { reason: "runtime_configuration_changed" }
      )
    : null;

const inspectExternalPrivacyService = async (
  baseUrl: string,
  token: string,
  fetcher: typeof fetch
): Promise<KoedServerComponentStatus> => {
  let healthUrl: string;
  try {
    const url = new URL(baseUrl);
    if (
      url.username ||
      url.password ||
      !["http:", "https:"].includes(url.protocol)
    ) {
      throw new Error("invalid URL");
    }
    healthUrl = new URL("/health", url).toString();
  } catch {
    return needsAttention(
      "External Privacy Filter Service URL is invalid.",
      "Configure a credential-free HTTP(S) PRIVACY_SERVICE_URL."
    );
  }
  const response = await fetchJson<{
    status?: string;
    runtime?: Record<string, unknown>;
  }>(healthUrl, fetcher);
  let runtime = response.body?.runtime;
  if (response.ok && response.body?.status === "ok") {
    const diagnostics = await fetchJson<Record<string, unknown>>(
      new URL("/v1/runtime/status", healthUrl).toString(),
      fetcher,
      { headers: { "x-koed-privacy-token": token } }
    );
    if (diagnostics.ok && diagnostics.body) runtime = diagnostics.body;
  }
  return response.ok && response.body?.status === "ok"
    ? healthy("External Privacy Filter Service is ready.", {
        healthUrl,
        ...(runtime ? { privacyFilterRuntime: runtime } : {})
      })
    : needsAttention(
        "External Privacy Filter Service is not ready.",
        "Check the Operator-managed Privacy Filter Service and its pinned model assets.",
        { healthUrl, httpStatus: response.status }
      );
};

interface ApiReadyPayload {
  status?: string;
  checks?: Array<{
    service?: string;
    status?: string;
    details?: Record<string, unknown>;
  }>;
}

export const statusFromApiReady = async (
  apiUrl: string,
  fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
  options: {
    dependencyMode?: "bundled-local" | "external";
    apiHealthyWhenReachable?: boolean;
  } = {}
): Promise<{
  api: KoedServerComponentStatus;
  database: KoedServerComponentStatus;
  redis: KoedServerComponentStatus;
  workerQueues: KoedServerComponentStatus;
  embeddingService: KoedServerComponentStatus;
}> => {
  const readyUrl = new URL("/ready", apiUrl).toString();
  const response = await fetchJson<ApiReadyPayload>(readyUrl, fetcher);
  if (!response.body) {
    return {
      api: needsAttention(
        `API is not ready at ${readyUrl}${response.error ? ` (${response.error})` : response.status ? ` (HTTP ${response.status})` : ""}`,
        options.dependencyMode === "external"
          ? "Run koed start and check Operator-managed services are reachable."
          : "Run koed start and check local dependencies."
      ),
      database: starting(
        "Waiting for API readiness to confirm database state."
      ),
      redis: starting("Waiting for API readiness to confirm Redis state."),
      workerQueues: starting(
        "Waiting for API readiness to confirm work queue state."
      ),
      embeddingService: starting(
        "Waiting for API readiness to confirm Embedding Service state."
      )
    };
  }

  const checks = response.body.checks ?? [];
  const serviceCheck = (service: string) =>
    checks.find((check) => check.service === service);
  const actionFor = (service: string, fallback: string): string => {
    if (service === "migrations") {
      return "Run pnpm db:migrate:check or run koed restart so startup migrations run.";
    }
    if (service === "pgvector") {
      return "Install and enable pgvector in the Koed database.";
    }
    if (service === "postgres-version") {
      return "Upgrade Postgres to a Koed-compatible version.";
    }
    if (service === "embedding-model") {
      return "Fix the bundled-local Embedding Service model or configured embedding dimensions.";
    }
    if (service === "work-queue") {
      return "Set WORK_QUEUE_BACKEND=local or configure Redis for BullMQ queues.";
    }
    return fallback;
  };
  const component = (
    service: string,
    label: string
  ): KoedServerComponentStatus => {
    const check = serviceCheck(service);
    const value = check?.status;
    if (value === "ok") {
      return healthy(undefined, check?.details);
    }
    if (value === "degraded") {
      return needsAttention(
        `${label} is degraded.`,
        actionFor(service, "Run koed doctor --json for details."),
        check?.details
      );
    }
    if (value === "error") {
      return needsAttention(
        `${label} is unavailable or incompatible.`,
        actionFor(service, "Run koed start or inspect Koed logs."),
        check?.details
      );
    }
    return starting(`${label} status is not available yet.`);
  };
  const aggregateComponent = (
    services: Array<[string, string]>,
    healthyMessage: string
  ): KoedServerComponentStatus => {
    const components = services.map(([service, label]) =>
      component(service, label)
    );
    const state = aggregateState(components);
    if (state === "healthy") {
      return healthy(healthyMessage, {
        checks: services
          .map(([service]) => serviceCheck(service))
          .filter((check): check is NonNullable<typeof check> => Boolean(check))
      });
    }
    return components.find((entry) => entry.state === state) ?? components[0]!;
  };

  const apiCheck = component("api", "API");
  return {
    api:
      response.ok ||
      (options.apiHealthyWhenReachable && apiCheck.state === "healthy")
        ? healthy(undefined, { readyUrl })
        : starting("API is reachable but readiness checks have not passed.", {
            readyUrl,
            httpStatus: response.status
          }),
    database: aggregateComponent(
      [
        ["postgres", "Database"],
        ["postgres-version", "Postgres version"],
        ["migrations", "Database migrations"],
        ["pgvector", "pgvector"]
      ],
      "Database, migrations, Postgres version, and pgvector are ready."
    ),
    redis: component("redis", "Redis"),
    workerQueues: component("work-queue", "Work queue"),
    embeddingService: aggregateComponent(
      [
        ["embedding-service", "Embedding Service"],
        ["embedding-model", "Embedding model"]
      ],
      "Embedding Service model and dimensions are ready."
    )
  };
};

const statusWaitingForManagedRuntime = (
  staleRuntime: boolean
): Awaited<ReturnType<typeof statusFromApiReady>> => {
  const api = staleRuntime
    ? needsAttention(
        "Koed Desktop's managed supervisor is not running.",
        "Restart Koed Desktop or run koed start."
      )
    : starting("Waiting for Koed Desktop to start its managed API.");
  return {
    api,
    database: starting(
      "Waiting for the managed API to confirm database state."
    ),
    redis: starting("Waiting for the managed API to confirm Redis state."),
    workerQueues: starting(
      "Waiting for the managed API to confirm work queue state."
    ),
    embeddingService: starting(
      "Waiting for the managed API to confirm Embedding Service state."
    )
  };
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
  KOED_EXTERNAL_PRIVACY_SERVICE_URL:
    environment.KOED_EXTERNAL_PRIVACY_SERVICE_URL ??
    repoEnv.KOED_EXTERNAL_PRIVACY_SERVICE_URL,
  MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED:
    environment.MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED ??
    repoEnv.MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED,
  MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED:
    environment.MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED ??
    repoEnv.MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED,
  MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED:
    environment.MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED ??
    repoEnv.MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED,
  KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED:
    environment.KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED ??
    repoEnv.KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED
});

const LOCAL_RATE_LIMIT_RETRY_MAX_MS = 2_000;
// Access checks authenticate against the database and read local embedding
// status, so they can lag behind other local API checks on a fresh stack.
const API_TOKEN_CHECK_TIMEOUT_MS = 15_000;

const parseRetryAfterMilliseconds = (value: string | null): number | null => {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.ceil(seconds * 1_000)
    : null;
};

const inspectApiToken = async (
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv,
  repoEnv: Record<string, string>,
  apiUrl: string,
  fetch: typeof globalThis.fetch,
  delay: (milliseconds: number) => Promise<void>
): Promise<KoedServerStatus["apiToken"]> => {
  const token = resolveActiveIntegrationApiToken(paths, environment, repoEnv);
  if (!token) {
    return {
      ...notConfigured(
        "No local API Token is configured for Koed core services.",
        "Run koed setup core --json or create an API Token."
      ),
      configured: false
    };
  }
  try {
    const url = new URL("/v1/access/check", apiUrl);
    const checkAccess = () =>
      fetch(url, { headers: { authorization: `Bearer ${token.token}` } });
    let response = await checkAccess();
    const retryAfterMs = parseRetryAfterMilliseconds(
      response.headers.get("retry-after")
    );
    if (
      response.status === 429 &&
      response.headers.get("x-koed-rate-limit-source") === "local" &&
      retryAfterMs !== null &&
      retryAfterMs <= LOCAL_RATE_LIMIT_RETRY_MAX_MS
    ) {
      await delay(retryAfterMs);
      response = await checkAccess();
    }
    if (response.ok) {
      return {
        ...healthy("Local API Token authenticated successfully."),
        configured: true
      };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        ...needsAttention(
          "Local API Token is invalid or revoked.",
          "Run koed setup core --json to validate or rotate the local credential.",
          { httpStatus: response.status }
        ),
        configured: true
      };
    }
    return {
      ...needsAttention(
        `Koed API access validation returned HTTP ${response.status}.`,
        "Check Koed API health and rerun diagnostics.",
        {
          kind: "service_error",
          httpStatus: response.status,
          ...(response.status === 429 &&
          response.headers.get("x-koed-rate-limit-source")
            ? {
                rateLimitSource: response.headers.get(
                  "x-koed-rate-limit-source"
                )
              }
            : {}),
          ...(response.status === 429 && response.headers.get("retry-after")
            ? { retryAfter: response.headers.get("retry-after") }
            : {})
        }
      ),
      configured: true
    };
  } catch (error) {
    return {
      ...needsAttention(
        "Koed API could not validate local API Token.",
        "Check Koed API/network health and rerun diagnostics. Token was not rotated.",
        {
          kind: "service_error",
          error: error instanceof Error ? error.message : String(error)
        }
      ),
      configured: true
    };
  }
};

const fetchAiClientCapabilityReadModel = async (
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv,
  repoEnv: Record<string, string>,
  apiUrl: string,
  fetcher: typeof globalThis.fetch
): Promise<CapabilitySnapshotReadModel | null> => {
  const token = resolveActiveIntegrationApiToken(paths, environment, repoEnv);
  if (!token) return null;
  try {
    const response = await fetcher(
      new URL("/v1/memory/local-agent-settings", apiUrl),
      {
        headers: { authorization: `Bearer ${token.token}` }
      }
    );
    if (!response.ok) return null;
    const body = JSON.parse(
      await response.text()
    ) as Partial<CapabilitySnapshotReadModel>;
    if (
      !Array.isArray(body.instances) ||
      !Array.isArray(body.capabilitySnapshots)
    ) {
      return null;
    }
    return body as CapabilitySnapshotReadModel;
  } catch {
    return null;
  }
};

const fetchEmbeddingState = async (
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv,
  repoEnv: Record<string, string>,
  apiUrl: string,
  fetcher: typeof globalThis.fetch
): Promise<EmbeddingStateSnapshot | null | undefined> => {
  const token = resolveActiveIntegrationApiToken(paths, environment, repoEnv);
  if (!token) return null;
  try {
    const response = await fetcher(new URL("/v1/embedding-state", apiUrl), {
      headers: { authorization: `Bearer ${token.token}` }
    });
    // 404 and 403 mean this deployment does not offer embedding state.
    if (response.status === 404 || response.status === 403) return undefined;
    if (!response.ok) return null;
    const body = JSON.parse(
      await response.text()
    ) as Partial<EmbeddingStateSnapshot>;
    if (typeof body.activity !== "string" || !body.service || !body.queues) {
      return null;
    }
    return body as EmbeddingStateSnapshot;
  } catch {
    return null;
  }
};

const tomlStringValue = (content: string, key: string): string | null => {
  const match = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m").exec(content);
  return match?.[1] ?? null;
};

const tomlSection = (content: string, sectionName: string): string => {
  const lines = content.split(/\r?\n/);
  const header = `[${sectionName}]`;
  const sectionLines: string[] = [];
  let inSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === header) {
      inSection = true;
      continue;
    }
    if (inSection && trimmed.startsWith("[") && trimmed.endsWith("]")) {
      break;
    }
    if (inSection) {
      sectionLines.push(line);
    }
  }
  return sectionLines.join("\n");
};

// Inspecting an integration never changes connections, so callers that only
// inspect (tests, headless checks) need not supply the revoker.
type CodexStatusDependencies = Required<
  Omit<
    KoedServerStatusDependencies,
    "desktopRuntimeCapability" | "appRuntime" | "revokeAiClientConnection"
  >
> &
  Pick<
    KoedServerStatusDependencies,
    "desktopRuntimeCapability" | "appRuntime" | "revokeAiClientConnection"
  >;

const inspectCodexInstallation = (
  environment: NodeJS.ProcessEnv,
  deps: CodexStatusDependencies
): { executable: string; version: string | null } => {
  const executable = deps.resolveCodexExecutable(environment);
  const invocation = nodeCliInvocation(executable, ["--version"]);
  const result = deps.spawnSync(invocation.command, invocation.args, {
    encoding: "utf8",
    env: nodeCliProcessEnvironment(invocation, environment, environment),
    timeout: 5_000
  });
  const version =
    !result.error && result.status === 0 && result.stdout?.trim()
      ? result.stdout.trim()
      : null;
  return { executable, version };
};

export const inspectCodex = async (
  environment: NodeJS.ProcessEnv,
  paths: KoedServerPaths,
  deps: CodexStatusDependencies,
  memoryGuidanceEnabled: boolean
): Promise<KoedServerStatus["codex"]> => {
  const codexConfigPath = resolve(
    environment.CODEX_CONFIG_PATH ??
      `${environment.CODEX_HOME ?? `${environment.HOME ?? ""}/.codex`}/config.toml`
  );
  if (!deps.existsSync(codexConfigPath)) {
    try {
      const installation = inspectCodexInstallation(environment, deps);
      return {
        ...notConfigured(
          "Codex is installed but Koed is not configured in Codex.",
          "Select Codex in Desktop AI Client setup, or run koed setup codex --json.",
          { ...installation, codexConfigPath }
        ),
        configured: false,
        detected: true
      };
    } catch {
      return {
        ...notConfigured(
          "Codex is not installed or could not be started.",
          "Install Codex, then select it in Desktop AI Client setup."
        ),
        configured: false,
        detected: false
      };
    }
  }
  const content = deps.readFileSync(codexConfigPath, "utf8") as string;
  const mcpName = environment.MEMORY_MCP_NAME ?? "koed";
  const ownership = parseCodexOwnershipBlock(content);
  const ownedBlock = ownership.kind === "valid" ? ownership.block : "";
  const mcpBlock = tomlSection(ownedBlock, `mcp_servers.${mcpName}`);
  const mcpEnvBlock = tomlSection(ownedBlock, `mcp_servers.${mcpName}.env`);
  const configured = ownership.kind === "valid" && Boolean(mcpBlock);
  if (!configured) {
    let existingIntegration = false;
    try {
      existingIntegration =
        ownership.kind === "absent" &&
        /^[A-Za-z0-9_-]+$/.test(mcpName) &&
        stripUnmarkedCodexBlock(content, mcpName) !== content;
    } catch {
      // An unrelated server with this name is not a Koed installation.
    }
    try {
      const installation = inspectCodexInstallation(environment, deps);
      return {
        ...notConfigured(
          "Codex is installed but Koed is not configured in Codex.",
          "Run the Codex-specific setup action.",
          {
            ...installation,
            codexConfigPath,
            ...(existingIntegration ? { existingIntegration } : {})
          }
        ),
        configured: false,
        detected: true
      };
    } catch {
      return {
        ...notConfigured(
          "Codex is not installed or could not be started.",
          "Install Codex, then select it in Desktop AI Client setup."
        ),
        configured: false,
        detected: false
      };
    }
  }

  const configuredKoedHome = tomlStringValue(mcpEnvBlock, "KOED_HOME");
  let runtime;
  try {
    runtime = await resolveStatusIntegrationRuntime(paths, environment, deps);
  } catch {
    return authenticatedRuntimeUnavailable();
  }
  const assignments = (key: string) =>
    mcpBlock
      .split(/\r?\n/)
      .filter((line) => new RegExp(`^\\s*${key}\\s*=`).test(line));
  const matchesAssignment = (key: string, value: string) => {
    const lines = assignments(key);
    if (lines.length !== 1) return false;
    const assignment = lines[0]!.trim();
    const expected = `${key} = ${value}`;
    return (
      assignment.startsWith(expected) &&
      /^(?:\s*(?:#.*)?)$/.test(assignment.slice(expected.length))
    );
  };
  const hasExpectedAdapter =
    matchesAssignment(
      "command",
      JSON.stringify(environment.MEMORY_NODE_COMMAND ?? "node")
    ) && matchesAssignment("args", `[${JSON.stringify(runtime.mcpCli)}]`);
  const containsRetiredCredentials =
    tomlStringValue(mcpEnvBlock, "MEMORY_API_URL") !== null ||
    tomlStringValue(mcpEnvBlock, "MEMORY_API_TOKEN") !== null;
  if (configuredKoedHome !== paths.koedHome || !hasExpectedAdapter) {
    return {
      ...needsAttention(
        "Codex Koed integration points at a different Local AI Runtime.",
        "Run the Codex-specific repair action, then restart Codex and trust updated hooks if prompted.",
        {
          configuredKoedHome: configuredKoedHome ?? null,
          expectedKoedHome: paths.koedHome,
          expectedMcpAdapter: runtime.mcpCli,
          codexConfigPath,
          currentHomeAuthorized: false
        }
      ),
      configured: true
    };
  }
  if (containsRetiredCredentials) {
    return {
      ...needsAttention(
        "Codex Koed integration still contains retired API credentials.",
        "Run the Codex-specific repair action, then restart Codex and trust updated hooks if prompted.",
        { codexConfigPath }
      ),
      configured: true
    };
  }
  const codexInstructionsPath = resolveCodexGlobalInstructionsPath(environment);
  const guidancePath = resolveCodexGuidancePath(runtime.mcpCli);
  const instructions = deps.existsSync(codexInstructionsPath)
    ? String(deps.readFileSync(codexInstructionsPath, "utf8"))
    : "";
  if (!memoryGuidanceEnabled) {
    const guidanceState = inspectManagedCodexGuidance(instructions, "");
    if (guidanceState === "missing") {
      return {
        ...healthy(
          "Codex Koed integration is configured; global memory guidance is disabled.",
          {
            configuredKoedHome,
            mcpAdapter: runtime.mcpCli,
            codexConfigPath,
            codexInstructionsPath,
            guidanceState: "disabled"
          }
        ),
        configured: true
      };
    }
    return {
      ...needsAttention(
        guidanceState === "malformed"
          ? "Codex global AGENTS.md contains malformed Koed guidance markers."
          : "Codex global Koed memory guidance remains installed while disabled.",
        guidanceState === "malformed"
          ? "Repair or remove the malformed Koed marker block in Codex global AGENTS.md, then run Fix Codex integration."
          : "Run Fix Codex integration to remove the disabled guidance, then restart Codex.",
        { codexInstructionsPath, guidanceState }
      ),
      configured: true
    };
  }
  if (!deps.existsSync(guidancePath)) {
    return {
      ...needsAttention(
        "Packaged Codex memory guidance is missing.",
        "Rebuild Koed, then run Fix Codex integration.",
        { guidancePath, codexInstructionsPath }
      ),
      configured: true
    };
  }
  const guidance = String(deps.readFileSync(guidancePath, "utf8"));
  const guidanceState = inspectManagedCodexGuidance(instructions, guidance);
  if (guidanceState !== "current") {
    return {
      ...needsAttention(
        `Codex global Koed memory guidance is ${guidanceState}.`,
        guidanceState === "malformed"
          ? "Repair or remove the malformed Koed marker block in Codex global AGENTS.md, then run Fix Codex integration."
          : "Run Fix Codex integration, then restart Codex.",
        { codexInstructionsPath, guidancePath, guidanceState }
      ),
      configured: true
    };
  }
  return {
    ...healthy("Codex Koed integration is configured.", {
      configuredKoedHome,
      mcpAdapter: runtime.mcpCli,
      codexConfigPath,
      codexInstructionsPath,
      guidanceState
    }),
    configured: true
  };
};

const inspectCaptureHook = async (
  environment: NodeJS.ProcessEnv,
  paths: KoedServerPaths,
  deps: Required<KoedServerStatusDependencies>
): Promise<KoedServerStatus["captureHook"]> => {
  const codexConfigPath = resolve(
    environment.CODEX_CONFIG_PATH ??
      `${environment.CODEX_HOME ?? `${environment.HOME ?? ""}/.codex`}/config.toml`
  );
  if (!deps.existsSync(codexConfigPath)) {
    return notConfigured(
      "Codex configuration containing the Supported Capture Hook was not found.",
      "Run the Codex-specific setup action."
    );
  }
  const content = String(deps.readFileSync(codexConfigPath, "utf8"));
  let runtime;
  try {
    runtime = await resolveStatusIntegrationRuntime(paths, environment, deps);
  } catch {
    return authenticatedRuntimeUnavailable();
  }
  const requiredEvents = [
    "PreToolUse",
    "SessionStart",
    "UserPromptSubmit",
    "PostToolUse",
    "Stop",
    "SubagentStart",
    "SubagentStop"
  ];
  const missingEvents = requiredEvents.filter(
    (eventName) => !content.includes(`[[hooks.${eventName}]]`)
  );
  const ownership = parseCodexOwnershipBlock(content);
  const ownedBlock = ownership.kind === "valid" ? ownership.block : "";
  if (
    ownership.kind !== "valid" ||
    !ownedBlock.includes("capture-hook") ||
    missingEvents.length > 0
  ) {
    return needsAttention(
      "Supported Capture Hook signal entries are incomplete.",
      "Run the Codex-specific repair action, then restart Codex and trust updated hooks if prompted.",
      {
        codexConfigPath,
        captureHookPath: runtime.captureHook,
        missingEvents
      }
    );
  }
  return healthy("Supported Capture Hook is configured.", {
    codexConfigPath,
    captureHookPath: runtime.captureHook,
    mode: "transcript_watcher_signal"
  });
};

const inspectMcp = async (
  environment: NodeJS.ProcessEnv,
  paths: KoedServerPaths,
  deps: Required<KoedServerStatusDependencies>
) => {
  let appRuntime;
  try {
    appRuntime = await resolveStatusIntegrationRuntime(
      paths,
      environment,
      deps
    );
  } catch (error) {
    return notConfigured(
      "No compatible authenticated Koed app-runtime generation is available.",
      "Install and activate a compatible signed Koed app-runtime generation; status does not execute checkout or current-directory artifacts.",
      { selectionError: error instanceof Error ? error.message : String(error) }
    );
  }
  const cliPath = appRuntime.mcpCli;
  if (!deps.existsSync(cliPath)) {
    const authenticatedGenerationMissing = appRuntime.missing.some((entry) =>
      entry.startsWith("authenticated ")
    );
    return notConfigured(
      authenticatedGenerationMissing
        ? "No active authenticated Koed app-runtime generation is available."
        : appRuntime.kind === "packaged"
          ? "Packaged MCP Server artifact was not found."
          : "MCP Server build output was not found.",
      authenticatedGenerationMissing
        ? "Install and activate a compatible signed Koed app-runtime generation; status does not install or activate components."
        : appRuntime.kind === "packaged"
          ? "Install a compatible signed Koed app-runtime generation containing MCP Server and Supported Capture Hook artifacts."
          : "Run pnpm --filter @koed-labs/mcp-server build or koed setup core --json.",
      {
        artifactSource: appRuntime.artifactSource,
        runtimeRoot: appRuntime.root,
        missing: appRuntime.missing
      }
    );
  }
  const {
    MEMORY_API_TOKEN: _memoryApiToken,
    CODEX_MEMORY_API_TOKEN: _codexMemoryApiToken,
    MEMORY_API_URL: _memoryApiUrl,
    ...doctorEnvironment
  } = environment;
  void _memoryApiToken;
  void _codexMemoryApiToken;
  void _memoryApiUrl;
  const result = deps.spawnSync(
    process.execPath,
    [cliPath, "doctor", "--readiness"],
    {
      cwd: paths.repoRoot,
      env: {
        ...doctorEnvironment,
        KOED_HOME: paths.koedHome
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  if (result.status === 0) {
    return healthy("MCP Server doctor passed.", {
      artifactSource: appRuntime.artifactSource,
      runtimeRoot: appRuntime.root
    });
  }
  return needsAttention(
    "MCP Server doctor failed.",
    "Run koed doctor --json for details.",
    {
      stderr: result.stderr.trim(),
      stdout: result.stdout.trim(),
      artifactSource: appRuntime.artifactSource,
      runtimeRoot: appRuntime.root
    }
  );
};

const inspectLocalAiRuntime = (
  runtime: KoedServerRuntimeState | null,
  runtimeProcessRunning: boolean,
  runtimeMode: "local-personal" | "external" | "developer",
  deps: Required<KoedServerStatusDependencies>
): KoedServerComponentStatus => {
  if (runtimeMode === "external") {
    return healthy(
      "Local AI Runtime is not required in external runtime mode.",
      {
        required: false
      }
    );
  }
  const pid = runtime?.processes?.localAiRuntime;
  if (!runtimeProcessRunning) {
    return runtime
      ? needsAttention(
          "Local AI Runtime process is not running.",
          "Run koed start --daemon or inspect Koed logs."
        )
      : starting("Waiting for Koed server to start the Local AI Runtime.");
  }
  if (!pid) {
    return needsAttention(
      "Local AI Runtime process is not recorded in runtime state.",
      "Run koed restart and inspect Koed logs."
    );
  }
  return deps.checkPid(pid)
    ? healthy("Local AI Runtime process is running.", { pid })
    : needsAttention(
        "Local AI Runtime process is not running.",
        "Run koed restart --json or inspect Koed logs.",
        { pid }
      );
};

const inspectCodexTranscriptWatcher = (
  enabled: boolean,
  runtime: KoedServerRuntimeState | null,
  runtimeProcessRunning: boolean,
  deps: Required<KoedServerStatusDependencies>
): KoedServerComponentStatus => {
  const localAiRuntimePid = runtime?.processes?.localAiRuntime;
  const details = { enabled, localAiRuntimePid: localAiRuntimePid ?? null };
  if (!enabled) {
    return notConfigured(
      "Codex Transcript Watcher is disabled.",
      undefined,
      details
    );
  }
  if (!runtimeProcessRunning) {
    return starting(
      "Koed server supervisor is not currently running.",
      details
    );
  }
  if (!localAiRuntimePid) {
    return needsAttention(
      "Local AI Runtime process is not recorded in koed runtime state.",
      "Verify an API Token is configured, then run koed restart or inspect Koed logs.",
      details
    );
  }
  if (!deps.checkPid(localAiRuntimePid)) {
    return needsAttention(
      "Local AI Runtime process hosting the Codex Transcript Watcher is not running.",
      "Run koed restart --json or inspect Koed logs.",
      details
    );
  }
  return healthy(
    "Codex Transcript Watcher is running in the Local AI Runtime.",
    details
  );
};

const inspectClaudeTranscriptWatcher = (
  enabled: boolean,
  runtime: KoedServerRuntimeState | null,
  runtimeProcessRunning: boolean,
  deps: Required<KoedServerStatusDependencies>
): KoedServerComponentStatus => {
  const localAiRuntimePid = runtime?.processes?.localAiRuntime;
  const details = { enabled, localAiRuntimePid: localAiRuntimePid ?? null };
  if (!enabled) {
    return notConfigured(
      "Claude Transcript Watcher is disabled.",
      undefined,
      details
    );
  }
  if (!runtimeProcessRunning) {
    return starting(
      "Koed server supervisor is not currently running.",
      details
    );
  }
  if (!localAiRuntimePid) {
    return needsAttention(
      "Local AI Runtime process is not recorded in koed runtime state.",
      "Verify an API Token is configured, then run koed restart or inspect Koed logs.",
      details
    );
  }
  if (!deps.checkPid(localAiRuntimePid)) {
    return needsAttention(
      "Local AI Runtime process hosting the Claude Transcript Watcher is not running.",
      "Run koed restart --json or inspect Koed logs.",
      details
    );
  }
  return healthy(
    "Claude Transcript Watcher is running in the Local AI Runtime.",
    details
  );
};

const inspectPiTranscriptWatcher = (
  enabled: boolean,
  runtime: KoedServerRuntimeState | null,
  runtimeProcessRunning: boolean,
  deps: Required<KoedServerStatusDependencies>
): KoedServerComponentStatus => {
  const localAiRuntimePid = runtime?.processes?.localAiRuntime;
  const details = { enabled, localAiRuntimePid: localAiRuntimePid ?? null };
  if (!enabled) {
    return notConfigured(
      "Pi Transcript Watcher is disabled.",
      undefined,
      details
    );
  }
  if (!runtimeProcessRunning) {
    return starting(
      "Koed server supervisor is not currently running.",
      details
    );
  }
  if (!localAiRuntimePid) {
    return needsAttention(
      "Local AI Runtime process is not recorded in koed runtime state.",
      "Verify an API Token is configured, then run koed restart or inspect Koed logs.",
      details
    );
  }
  if (!deps.checkPid(localAiRuntimePid)) {
    return needsAttention(
      "Local AI Runtime process hosting the Pi Transcript Watcher is not running.",
      "Run koed restart --json or inspect Koed logs.",
      details
    );
  }
  return healthy(
    "Pi Transcript Watcher is running in the Local AI Runtime.",
    details
  );
};

const readinessForState = (
  state: KoedServerComponentStatus["state"]
): "ready" | "not_ready" | "unknown" =>
  state === "healthy"
    ? "ready"
    : state === "needs_attention"
      ? "not_ready"
      : "unknown";

type CapabilitySnapshotReadModel = {
  instances: Array<{
    instanceId: string;
    driverId: SupportedMemoryModelDriverId;
    displayName: string;
    configIdentityHash?: string | null;
    enabled?: boolean;
  }>;
  settings?: Array<{
    flowKey: LocalAiClientFlowKey;
    provider: SupportedMemoryModelDriverId;
    aiClientInstanceId: string;
    model: string;
    reasoningEffort: string;
    timeoutMs: number;
    maxAttempts: number;
  }>;
  defaults?: Partial<Record<LocalAiClientFlowKey, LocalAiClientDefault>>;
  capabilitySnapshots: Array<{
    instanceId: string;
    installationIdentityHash?: string;
    clientVersion: string | null;
    authenticationState: "authenticated" | "unauthenticated" | "unknown";
    healthState: "healthy" | "unavailable" | "incompatible" | "error";
    models: unknown[];
    capabilities: {
      descriptors?: Record<string, unknown>;
    };
    observedAt: string;
    expiresAt: string;
    stale?: boolean;
  }>;
};

type SelectedCapabilitySnapshot = NonNullable<
  CapabilitySnapshotReadModel["capabilitySnapshots"][number]
> & { stale: boolean };

const capabilityDescriptor = (
  id:
    | "automatic_capture"
    | "mcp_recall"
    | "local_synthesis"
    | "managed_conversation_start",
  support: "supported" | "unsupported",
  readiness: "ready" | "not_ready" | "unauthenticated" | "unknown",
  message: string
): AiClientCapabilityDescriptor => ({
  id,
  support,
  readiness: support === "unsupported" ? "unknown" : readiness,
  diagnostics: [
    {
      code: "profile_check",
      message,
      severity: readiness === "not_ready" ? "warning" : "info"
    }
  ],
  ...(readiness === "ready" && support === "supported"
    ? {
        recoveryAction: {
          id: "check" as const,
          label: "Check integration",
          available: true
        }
      }
    : {})
});

const descriptorFor = (
  snapshot: SelectedCapabilitySnapshot | null,
  id: AiClientCapabilityDescriptor["id"]
): AiClientCapabilityDescriptor | null => {
  const candidate = snapshot?.capabilities.descriptors?.[id];
  if (!candidate || typeof candidate !== "object") return null;
  const descriptor = candidate as Partial<AiClientCapabilityDescriptor>;
  if (
    descriptor.id !== id ||
    (descriptor.support !== "supported" &&
      descriptor.support !== "requires_bridge" &&
      descriptor.support !== "unsupported") ||
    ![
      "ready",
      "not_ready",
      "unauthenticated",
      "unavailable",
      "stale",
      "unknown"
    ].includes(descriptor.readiness ?? "") ||
    !Array.isArray(descriptor.diagnostics)
  ) {
    return null;
  }
  return descriptor as AiClientCapabilityDescriptor;
};

const snapshotFor = (
  readModel: CapabilitySnapshotReadModel | null,
  driverId: KoedAiClientReadiness["driverId"],
  now: string,
  preferredInstanceId?: string
): SelectedCapabilitySnapshot | null => {
  if (!readModel) return null;
  const preferredInstance = preferredInstanceId
    ? readModel.instances.find(
        (candidate) =>
          candidate.instanceId === preferredInstanceId &&
          candidate.driverId === driverId &&
          candidate.enabled !== false
      )
    : undefined;
  const instance = preferredInstanceId
    ? preferredInstance
    : (readModel.instances.find(
        (candidate) =>
          typeof candidate.instanceId === "string" &&
          typeof candidate.driverId === "string" &&
          candidate.driverId === driverId &&
          candidate.instanceId === `${driverId}.default` &&
          candidate.enabled !== false
      ) ??
      readModel.instances.find(
        (candidate) =>
          typeof candidate.instanceId === "string" &&
          typeof candidate.driverId === "string" &&
          candidate.driverId === driverId &&
          candidate.enabled !== false
      ));
  if (!instance) return null;
  const snapshot = readModel.capabilitySnapshots
    .filter(
      (candidate) =>
        candidate.instanceId === instance.instanceId &&
        typeof candidate.observedAt === "string" &&
        typeof candidate.expiresAt === "string" &&
        candidate.capabilities !== null &&
        typeof candidate.capabilities === "object" &&
        Array.isArray(candidate.models) &&
        Number.isFinite(Date.parse(candidate.observedAt)) &&
        Number.isFinite(Date.parse(candidate.expiresAt)) &&
        Date.parse(candidate.expiresAt) > Date.parse(candidate.observedAt)
    )
    .sort(
      (left, right) =>
        Date.parse(right.observedAt) - Date.parse(left.observedAt)
    )[0];
  if (!snapshot) return null;
  const expiresAt = Date.parse(snapshot.expiresAt);
  return {
    ...snapshot,
    stale: snapshot.stale === true || expiresAt <= Date.parse(now)
  };
};

const staleDescriptor = (
  descriptor: AiClientCapabilityDescriptor,
  stale: boolean
): AiClientCapabilityDescriptor =>
  stale && descriptor.support === "supported"
    ? {
        ...descriptor,
        readiness: "stale",
        diagnostics: [
          ...descriptor.diagnostics,
          {
            code: "capability_snapshot_stale",
            message:
              "Capability snapshot is stale and cannot be used to run this capability.",
            severity: "warning"
          }
        ]
      }
    : descriptor;

const unknownCapabilityDescriptor = (
  id: AiClientCapabilityDescriptor["id"],
  support: "supported" | "unsupported",
  message: string
): AiClientCapabilityDescriptor => ({
  id,
  support,
  readiness: "unknown",
  diagnostics: [
    { code: "capability_snapshot_unknown", message, severity: "warning" }
  ]
});

const localSynthesisReadiness = (
  snapshot: SelectedCapabilitySnapshot | null,
  descriptor: AiClientCapabilityDescriptor | null,
  profileAuthentication: "authenticated" | "unauthenticated" | "unknown"
): AiClientCapabilityDescriptor => {
  if (!snapshot || !descriptor) {
    const unknown = unknownCapabilityDescriptor(
      "local_synthesis",
      "supported",
      "Local Synthesis capability snapshot is unavailable."
    );
    return profileAuthentication === "unauthenticated"
      ? { ...unknown, readiness: "unauthenticated" }
      : unknown;
  }
  const current = staleDescriptor(descriptor, snapshot.stale);
  if (current.readiness === "stale") return current;
  if (profileAuthentication !== "authenticated") {
    return { ...current, readiness: profileAuthentication };
  }
  if (snapshot.authenticationState === "unauthenticated") {
    return { ...current, readiness: "unauthenticated" };
  }
  if (snapshot.authenticationState !== "authenticated") {
    return { ...current, readiness: "unknown" };
  }
  if (snapshot.healthState !== "healthy") {
    return { ...current, readiness: "unavailable" };
  }
  if (snapshot.models.length === 0) {
    return {
      ...current,
      readiness: "unavailable",
      diagnostics: [
        ...current.diagnostics,
        {
          code: "model_unavailable",
          message: "No runnable model was reported by AI Client snapshot.",
          severity: "warning"
        }
      ]
    };
  }
  return current;
};

const historicalIngestionClients = [
  "codex",
  "claude",
  "pi",
  "antigravity",
  "antigravity-app",
  "grok-build-cli",
  "grok-build-desktop"
] as const;

const matchesHistoryGrant = (
  home: string,
  client: (typeof historicalIngestionClients)[number],
  state: unknown
) => {
  if (client === "antigravity" || client === "antigravity-app")
    return matchesAntigravityHistoryGrant(home, client, state);
  if (client !== "grok-build-cli" && client !== "grok-build-desktop")
    return true;
  const id =
    readAiClientConnections(home)?.clients["grok-build"]?.[
      client === "grok-build-cli" ? "cli" : "desktop"
    ]?.historyId;
  return Boolean(
    id &&
    state &&
    typeof state === "object" &&
    "selectionScope" in state &&
    state.selectionScope === id
  );
};

const matchesAntigravityHistoryGrant = (
  koedHome: string,
  client: "antigravity" | "antigravity-app",
  state: unknown
) => {
  const grant = readAntigravityHistoricalImportConsent(koedHome, client);
  return Boolean(
    grant &&
    state &&
    typeof state === "object" &&
    "selectionScope" in state &&
    state.selectionScope === grant.id
  );
};

// Reads the coordinator's own state files; never starts or changes ingestion.
export const inspectHistoricalIngestion = (
  paths: { koedHome: string },
  deps: Pick<
    Required<KoedServerStatusDependencies>,
    "existsSync" | "readFileSync" | "now"
  >
): KoedServerStatus["historicalIngestion"] => {
  const now = deps.now().getTime();
  return Object.fromEntries(
    historicalIngestionClients.flatMap((client) => {
      const file = resolve(
        paths.koedHome,
        "state",
        `${client}-historical-ingestion.json`
      );
      let value: unknown;
      try {
        if (deps.existsSync(file))
          value = JSON.parse(String(deps.readFileSync(file, "utf8")));
      } catch {
        value = undefined;
      }
      if (!matchesHistoryGrant(paths.koedHome, client, value)) return [];
      return [[client, summarizeHistoricalIngestionState(value, now)]];
    })
  ) as KoedServerStatus["historicalIngestion"];
};

/** Aggregate only the frozen selection. If history exceeds the bounded query or
 * any request fails, omit detail instead of presenting an incomplete total. */
export async function fetchHistoricalActivity(input: {
  koedHome: string;
  apiUrl: string;
  token: string;
  fetcher: typeof globalThis.fetch;
  readFile: (path: string) => string;
}): Promise<Record<string, HistoricalIngestionActivity> | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookupHistoricalActivity(input, controller.signal),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, 2000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function lookupHistoricalActivity(
  input: Parameters<typeof fetchHistoricalActivity>[0],
  signal: AbortSignal
): ReturnType<typeof fetchHistoricalActivity> {
  try {
    const selected = new Map<string, Map<string, Record<string, unknown>>>();
    for (const client of historicalIngestionClients) {
      try {
        const state = JSON.parse(
          input.readFile(
            resolve(
              input.koedHome,
              "state",
              `${client}-historical-ingestion.json`
            )
          )
        ) as { selectionFrozen?: unknown; selections?: unknown };
        if (!matchesHistoryGrant(input.koedHome, client, state)) continue;
        if (state.selectionFrozen === true && Array.isArray(state.selections))
          selected.set(
            client,
            new Map(
              (state.selections as Record<string, unknown>[]).flatMap(
                (selection) =>
                  typeof selection?.candidateId === "string"
                    ? [[selection.candidateId, selection] as const]
                    : []
              )
            )
          );
      } catch {
        /* No selection for this client. */
      }
    }
    if (!selected.size) return null;
    const headers = { authorization: `Bearer ${input.token}` };
    const listUrl = new URL("/v1/historical-imports?limit=20", input.apiUrl);
    const list = await input.fetcher(listUrl, { headers, signal });
    if (signal.aborted || !list.ok) return null;
    const body = (await list.json()) as { runs?: { id?: unknown }[] };
    if (signal.aborted) return null;
    if (
      !Array.isArray(body.runs) ||
      body.runs.length >= 20 ||
      body.runs.some((run) => typeof run.id !== "string")
    )
      return null;
    const totals: Record<string, HistoricalIngestionActivity> = {};
    const phases = new Map<string, Map<string, HistoricalSourceReadiness>>();
    for (const client of selected.keys()) {
      totals[client] = { recordsRead: 0, embedded: 0, eligible: 0 };
      phases.set(client, new Map());
    }
    const seen = new Set<string>();
    for (const run of body.runs) {
      const result = await input.fetcher(
        new URL(
          `/v1/historical-imports/${encodeURIComponent(run.id as string)}?progress=recorded`,
          input.apiUrl
        ),
        { headers, signal }
      );
      if (signal.aborted || !result.ok) return null;
      const detail = (await result.json()) as {
        run?: { sources?: Record<string, unknown>[] };
      };
      if (signal.aborted || !Array.isArray(detail.run?.sources)) return null;
      for (const source of detail.run.sources) {
        const {
          aiClient,
          sourceSessionId,
          sourceComponentId,
          id,
          rawIngestedRecordCount,
          embeddedEventCount,
          embeddingEligibleEventCount
        } = source;
        if (
          typeof aiClient !== "string" ||
          typeof sourceSessionId !== "string" ||
          !selected.get(aiClient)?.has(sourceSessionId)
        )
          continue;
        if (typeof id !== "string" || seen.has(id)) continue;
        if (
          ![
            rawIngestedRecordCount,
            embeddedEventCount,
            embeddingEligibleEventCount
          ].every((n) => Number.isSafeInteger(n) && Number(n) >= 0)
        )
          return null;
        seen.add(id);
        totals[aiClient]!.recordsRead += Number(rawIngestedRecordCount);
        totals[aiClient]!.embedded += Number(embeddedEventCount);
        totals[aiClient]!.eligible += Number(embeddingEligibleEventCount);
        const selection = selected.get(aiClient)!.get(sourceSessionId)!;
        if (
          (typeof selection.artifactId !== "string" ||
            selection.artifactId === source.artifactId) &&
          typeof source.semanticReady === "boolean" &&
          typeof source.lcmComplete === "boolean"
        ) {
          const clientPhases = phases.get(aiClient)!;
          const previous = clientPhases.get(sourceSessionId);
          const componentIds = previous?.componentIds ?? new Set<string>();
          if (typeof sourceComponentId === "string")
            componentIds.add(sourceComponentId);
          clientPhases.set(sourceSessionId, {
            semanticReady:
              source.state !== "skipped" &&
              source.semanticReady &&
              (previous?.semanticReady ?? true),
            lcmComplete: source.lcmComplete && (previous?.lcmComplete ?? true),
            componentIds
          });
        }
      }
    }
    for (const [client, sources] of phases) {
      const indexing = summarizeHistoricalIndexing(
        [...selected.get(client)!.values()],
        sources
      );
      if (indexing) totals[client]!.indexing = indexing;
    }
    return totals;
  } catch {
    return null;
  }
}

const automaticCaptureReadiness = (
  name: string,
  profile: KoedServerComponentStatus,
  profileConfigured: boolean,
  watcher: KoedServerComponentStatus,
  hook?: KoedServerComponentStatus
): AiClientCapabilityDescriptor => {
  const descriptor = (
    readiness: "ready" | "not_ready" | "unauthenticated" | "unknown",
    message: string
  ) =>
    capabilityDescriptor("automatic_capture", "supported", readiness, message);
  if (profileConfigured && profile.details?.captureConnected === false)
    return descriptor(
      "not_ready",
      `${name} is set up, but Koed is not reading its conversations until you connect it.`
    );
  if (profileConfigured && hook && hook.state !== "healthy") {
    const confirmed =
      hook.state === "needs_attention" &&
      Array.isArray(hook.details?.missingEvents);
    return descriptor(
      confirmed ? "not_ready" : "unknown",
      hook.message ?? "Supported Capture Hook status could not be verified."
    );
  }
  if (profileConfigured || profile.details?.captureConfigured === true)
    return descriptor(
      readinessForState(watcher.state),
      watcher.message ?? "Automatic capture profile check completed."
    );
  return descriptor(
    readinessForState(profile.state) === "unknown" ? "unknown" : "not_ready",
    profile.message ?? "Automatic capture profile is not configured."
  );
};

export const inspectAiClientReadiness = (input: {
  codex: KoedServerStatus["codex"];
  claudeCode: KoedServerStatus["claudeCode"];
  pi: KoedServerStatus["pi"];
  antigravity?: KoedServerStatus["antigravity"];
  grokBuildCli?: KoedServerComponentStatus;
  captureHook?: KoedServerComponentStatus;
  codexTranscriptWatcher: KoedServerComponentStatus;
  claudeTranscriptWatcher: KoedServerComponentStatus;
  piTranscriptWatcher?: KoedServerComponentStatus;
  mcpServer: KoedServerComponentStatus;
  localAiRuntime: KoedServerComponentStatus;
  capabilityReadModel?: CapabilitySnapshotReadModel | null;
  /** Local registration consumed by capability discovery; backend records can outlive it. */
  localAiClientInstances?: readonly {
    instanceId: string;
    driverId: string;
    enabled?: boolean;
  }[];
  localAiClientRegistryError?: string;
  /** Select one instance for its driver's readiness view. */
  instanceId?: string;
  now: string;
}): Record<string, KoedAiClientReadiness> => {
  const clients = [
    {
      driverId: "codex" as const,
      displayName: "Codex",
      profile: input.codex,
      capture: input.codexTranscriptWatcher
    },
    {
      driverId: "claude" as const,
      displayName: "Claude Code",
      profile: input.claudeCode,
      capture: input.claudeTranscriptWatcher
    },
    {
      driverId: "pi" as const,
      displayName: "Pi",
      profile: input.pi,
      capture: input.piTranscriptWatcher ?? input.pi
    },
    ...(input.grokBuildCli
      ? [
          {
            driverId: "grok-build" as const,
            displayName: "Grok Build",
            profile: input.grokBuildCli,
            capture: input.grokBuildCli
          }
        ]
      : []),
    ...(input.antigravity
      ? [
          {
            driverId: "antigravity" as const,
            displayName: "Antigravity",
            profile: input.antigravity,
            capture: input.antigravity
          }
        ]
      : [])
  ];
  return Object.fromEntries(
    clients.map(({ driverId, displayName, profile, capture }) => {
      const details = profile.details ?? {};
      const snapshot = snapshotFor(
        input.capabilityReadModel ?? null,
        driverId,
        input.now,
        input.instanceId
      );
      const profileReady = readinessForState(profile.state);
      const profileConfigured =
        profile.state === "healthy" ||
        ("configured" in profile && profile.configured === true);
      const profileAuthentication =
        details.authenticated === true
          ? "authenticated"
          : details.authenticated === false
            ? "unauthenticated"
            : details.authenticationState === "unknown"
              ? "unknown"
              : (snapshot?.authenticationState ?? "unknown");
      const mcpFallback =
        profileAuthentication === "unauthenticated"
          ? "unauthenticated"
          : driverId === "claude" && profileAuthentication === "unknown"
            ? "unknown"
            : profileConfigured && input.mcpServer.state === "healthy"
              ? "ready"
              : profileReady === "unknown" ||
                  input.mcpServer.state === "starting"
                ? "unknown"
                : "not_ready";
      const overlayUnknownProfileReadiness = (
        descriptor: AiClientCapabilityDescriptor,
        fallback: "ready" | "not_ready" | "unauthenticated" | "unknown"
      ): AiClientCapabilityDescriptor =>
        descriptor.readiness === "unknown" && descriptor.support === "supported"
          ? {
              ...descriptor,
              readiness: fallback,
              diagnostics: [
                ...descriptor.diagnostics,
                {
                  code: "profile_readiness_overlay",
                  message:
                    "Snapshot was unknown; current integration profile readiness was used.",
                  severity: fallback === "not_ready" ? "warning" : "info"
                }
              ]
            }
          : descriptor;
      const captureDescriptor = automaticCaptureReadiness(
        displayName,
        profile,
        profileConfigured,
        capture,
        driverId === "codex" ? input.captureHook : undefined
      );
      const discoveredMcpDescriptor =
        descriptorFor(snapshot, "mcp_recall") ??
        capabilityDescriptor(
          "mcp_recall",
          "supported",
          mcpFallback,
          input.mcpServer.message ?? "MCP Recall profile check completed."
        );
      const mcpDescriptor =
        driverId === "antigravity" &&
        details.privateMemoryProfile === "selected"
          ? capabilityDescriptor(
              "mcp_recall",
              "supported",
              profileConfigured && input.mcpServer.state === "healthy"
                ? "unknown"
                : "not_ready",
              "The private Memory Model profile does not verify sign-in for the ordinary Antigravity profile."
            )
          : profileAuthentication === "unauthenticated"
            ? {
                ...discoveredMcpDescriptor,
                readiness: "unauthenticated" as const
              }
            : profileAuthentication === "unknown"
              ? {
                  ...discoveredMcpDescriptor,
                  readiness: "unknown" as const,
                  diagnostics: [
                    ...discoveredMcpDescriptor.diagnostics,
                    {
                      code: "authentication_state_unknown",
                      message: `${displayName} authentication is unknown; MCP Recall cannot be admitted.`,
                      severity: "warning" as const
                    }
                  ]
                }
              : overlayUnknownProfileReadiness(
                  discoveredMcpDescriptor,
                  mcpFallback
                );
      const synthesisDescriptor = localSynthesisReadiness(
        snapshot,
        descriptorFor(snapshot, "local_synthesis"),
        profileAuthentication
      );
      const instanceId =
        snapshot?.instanceId ?? input.instanceId ?? `${driverId}.default`;
      // These CLI integrations supply their own verified registrations.
      if (
        profileConfigured &&
        driverId !== "antigravity" &&
        driverId !== "grok-build"
      ) {
        applyLocalRegistrationReadiness(
          synthesisDescriptor,
          { driverId, instanceId, displayName },
          input
        );
      }
      const managedCapabilityIds = [
        "managed_conversation_start",
        "managed_conversation_resume",
        "managed_conversation_send",
        "managed_conversation_cancel",
        "approvals",
        "streaming",
        "session_identity",
        "handoff",
        "fork"
      ] as const;
      const managedDescriptors = managedCapabilityIds.map((id) => {
        const descriptor =
          driverId === "pi" ||
          driverId === "antigravity" ||
          driverId === "grok-build"
            ? unknownCapabilityDescriptor(
                id,
                "unsupported",
                `${displayName} does not support Managed Conversation.`
              )
            : (descriptorFor(snapshot, id) ??
              unknownCapabilityDescriptor(
                id,
                "supported",
                "Managed Conversation capability snapshot is unavailable."
              ));
        return staleDescriptor(
          driverId !== "pi" &&
            driverId !== "antigravity" &&
            driverId !== "grok-build" &&
            profileAuthentication !== "authenticated" &&
            snapshot?.stale !== true
            ? { ...descriptor, readiness: profileAuthentication }
            : descriptor,
          snapshot?.stale ?? false
        );
      });
      const capabilities = [
        captureDescriptor,
        staleDescriptor(mcpDescriptor, snapshot?.stale ?? false),
        synthesisDescriptor,
        ...managedDescriptors
      ];
      const profileVersion =
        typeof details.version === "string" ? details.version : null;
      // Antigravity probes the installed CLI during this status request.
      // A saved capability snapshot can predate a downgrade or removal.
      const version =
        driverId === "antigravity" &&
        instanceId === "antigravity.default" &&
        "version" in details
          ? profileVersion
          : (snapshot?.clientVersion ?? profileVersion);
      const authenticated = profileAuthentication;
      const installed =
        version || ("detected" in profile && profile.detected === true)
          ? healthy(
              version
                ? `${displayName} ${version} is installed.`
                : `${displayName} is installed.`,
              { version }
            )
          : profile.state === "not_configured"
            ? notConfigured(`${displayName} installation is unknown.`)
            : profile;
      return [
        driverId,
        {
          driverId,
          instanceId,
          displayName: snapshot
            ? (input.capabilityReadModel?.instances.find(
                (instance) => instance.instanceId === snapshot.instanceId
              )?.displayName ?? displayName)
            : displayName,
          installed,
          version,
          authentication: authenticated,
          profile,
          capabilities,
          observedAt: snapshot?.observedAt ?? input.now,
          snapshotState: snapshot
            ? snapshot.stale
              ? "stale"
              : "current"
            : input.capabilityReadModel === undefined
              ? "profile"
              : "unknown"
        }
      ];
    })
  );
};

function applyLocalRegistrationReadiness(
  descriptor: AiClientCapabilityDescriptor,
  target: Pick<
    KoedAiClientReadiness,
    "driverId" | "instanceId" | "displayName"
  >,
  input: Parameters<typeof inspectAiClientReadiness>[0]
): void {
  const { driverId, instanceId, displayName } = target;
  const {
    localAiClientInstances,
    capabilityReadModel,
    localAiClientRegistryError
  } = input;
  const instances = localAiClientInstances ?? capabilityReadModel?.instances;
  const registration = instances?.find(
    (instance) => instance.instanceId === instanceId
  );
  const diagnostic = localAiClientRegistryError
    ? { code: "local_registry_unreadable", message: localAiClientRegistryError }
    : registration && registration.driverId !== driverId
      ? {
          code: "local_registration_conflict",
          message: `${displayName}’s saved instance ID is registered to another AI Client.`
        }
      : registration?.enabled === false
        ? {
            code: "local_registration_disabled",
            message: `${displayName} is disabled in the AI Client registry.`
          }
        : instances && !registration
          ? {
              code: localAiClientInstances
                ? "local_registration_missing"
                : "instance_not_registered",
              message: `${displayName} is not registered with Koed.`
            }
          : null;
  if (!diagnostic) return;
  descriptor.readiness = "not_ready";
  descriptor.diagnostics = [
    ...descriptor.diagnostics,
    { ...diagnostic, severity: "warning" },
    // Older onboarding selectors use this signal to invoke default Repair.
    ...(diagnostic.code === "local_registration_missing" &&
    instanceId === `${driverId}.default`
      ? [
          {
            ...diagnostic,
            code: "instance_not_registered",
            severity: "warning" as const
          }
        ]
      : [])
  ];
}

/**
 * Build readiness keyed by persisted instance id. `inspectAiClientReadiness`
 * remains provider-keyed for older status consumers.
 */
export const inspectAiClientInstanceReadiness = (
  input: Parameters<typeof inspectAiClientReadiness>[0]
): Record<string, KoedAiClientReadiness> => {
  const instances = input.capabilityReadModel?.instances ?? [];
  return Object.fromEntries(
    instances.map((instance) => {
      const readiness = inspectAiClientReadiness({
        ...input,
        instanceId: instance.instanceId
      })[instance.driverId];
      return [
        instance.instanceId,
        readiness
          ? {
              ...readiness,
              instanceId: instance.instanceId,
              displayName: instance.displayName
            }
          : aiClientReadinessUnknown(
              instance.driverId,
              instance.displayName,
              input.now
            )
      ];
    })
  ) as Record<string, KoedAiClientReadiness>;
};

const assignmentFromSetting = (
  setting: NonNullable<CapabilitySnapshotReadModel["settings"]>[number]
): LocalAiClientRuntimeAssignment => ({
  provider: setting.provider,
  ai_client_instance_id: setting.aiClientInstanceId,
  model: setting.model,
  reasoning_effort: setting.reasoningEffort,
  timeout_ms: setting.timeoutMs,
  max_attempts: setting.maxAttempts
});

const modelIdentifier = (model: unknown): string | null => {
  if (!model || typeof model !== "object") return null;
  const value = model as Record<string, unknown>;
  for (const candidate of [value.fullId, value.id, value.model]) {
    if (typeof candidate === "string" && candidate.trim())
      return candidate.trim();
  }
  return null;
};

const modelEfforts = (model: unknown): string[] => {
  if (!model || typeof model !== "object") return [];
  const values = (model as Record<string, unknown>).supportedReasoningEfforts;
  return Array.isArray(values)
    ? values.flatMap((value) =>
        typeof value === "string"
          ? [value]
          : value &&
              typeof value === "object" &&
              typeof (value as Record<string, unknown>).reasoningEffort ===
                "string"
            ? [(value as Record<string, unknown>).reasoningEffort as string]
            : []
      )
    : [];
};

const flowAssignmentReadiness = (input: {
  flowKey: LocalAiClientFlowKey;
  environment: NodeJS.ProcessEnv;
  readModel: CapabilitySnapshotReadModel | null;
  now: string;
}): KoedAiClientFlowReadiness => {
  const documented =
    input.readModel?.defaults?.[input.flowKey] ??
    documentDefault(codeDefaultAssignmentFor(input.flowKey));
  const setting = input.readModel?.settings?.find(
    (candidate) => candidate.flowKey === input.flowKey
  );
  const resolved = setting
    ? {
        source: "setting" as const,
        available: true,
        assignment: assignmentFromSetting(setting),
        reason: null
      }
    : environmentDefaultFor(input.flowKey, documented, input.environment);
  const source = resolved.source;
  if (!resolved.assignment || !resolved.available) {
    return {
      flowKey: input.flowKey,
      source: "unavailable",
      assignment: resolved.assignment,
      state: "needs_attention",
      message:
        resolved.reason ?? "No effective AI Client assignment is available."
    };
  }
  const assignment = resolved.assignment;
  const instance = input.readModel?.instances.find(
    (candidate) => candidate.instanceId === assignment.ai_client_instance_id
  );
  if (!instance || instance.enabled === false) {
    return {
      flowKey: input.flowKey,
      source,
      assignment,
      state: "needs_attention",
      message: `AI Client instance "${assignment.ai_client_instance_id}" is unavailable for ${input.flowKey}.`
    };
  }
  if (instance.driverId !== assignment.provider) {
    return {
      flowKey: input.flowKey,
      source,
      assignment,
      state: "needs_attention",
      message: `AI Client instance "${instance.instanceId}" belongs to another AI Client driver.`
    };
  }
  const snapshot = snapshotFor(
    input.readModel,
    instance.driverId,
    input.now,
    instance.instanceId
  );
  const unavailable = (message: string): KoedAiClientFlowReadiness => ({
    flowKey: input.flowKey,
    source,
    assignment,
    state: "needs_attention",
    message
  });
  if (!snapshot || snapshot.stale) {
    return unavailable(
      `AI Client instance "${instance.instanceId}" has no current capability snapshot.`
    );
  }
  if (
    !instance.configIdentityHash ||
    !snapshot.installationIdentityHash ||
    snapshot.installationIdentityHash !== instance.configIdentityHash
  ) {
    return unavailable(
      `AI Client instance "${instance.instanceId}" capability identity is unavailable or changed.`
    );
  }
  if (snapshot.authenticationState !== "authenticated") {
    return {
      ...unavailable(
        `AI Client instance "${instance.instanceId}" is not authenticated.`
      ),
      ...(snapshot.authenticationState === "unauthenticated"
        ? { reason: "authentication_required" }
        : {})
    };
  }
  if (snapshot.healthState !== "healthy") {
    return unavailable(
      `AI Client instance "${instance.instanceId}" is not healthy.`
    );
  }
  const capability =
    input.flowKey === "conversations"
      ? "managed_conversation_start"
      : "local_synthesis";
  const synthesis = descriptorFor(snapshot, capability);
  if (
    !synthesis ||
    synthesis.support !== "supported" ||
    synthesis.readiness !== "ready"
  ) {
    return unavailable(
      `AI Client instance "${instance.instanceId}" ${input.flowKey === "conversations" ? "conversation start" : "local synthesis"} is unavailable.`
    );
  }
  const model = snapshot.models.find(
    (candidate) => modelIdentifier(candidate) === assignment.model
  );
  if (!model) {
    return unavailable(
      `Model "${assignment.model}" is unavailable on AI Client instance "${instance.instanceId}".`
    );
  }
  if (!modelEfforts(model).includes(assignment.reasoning_effort)) {
    return unavailable(
      `Reasoning effort "${assignment.reasoning_effort}" is unavailable for model "${assignment.model}".`
    );
  }
  return {
    flowKey: input.flowKey,
    source,
    assignment,
    state: "healthy",
    message: `AI Client instance "${instance.instanceId}" is ready for ${input.flowKey}.`
  };
};

export const inspectAiClientFlowReadiness = (input: {
  environment: NodeJS.ProcessEnv;
  capabilityReadModel?: CapabilitySnapshotReadModel | null;
  now: string;
}): Record<LocalAiClientFlowKey, KoedAiClientFlowReadiness> =>
  Object.fromEntries(
    localAiClientFlowKeys.map((flowKey) => [
      flowKey,
      flowAssignmentReadiness({
        flowKey,
        environment: input.environment,
        readModel: input.capabilityReadModel ?? null,
        now: input.now
      })
    ])
  ) as Record<LocalAiClientFlowKey, KoedAiClientFlowReadiness>;

export const evaluateAiClientReadiness = (
  readiness: KoedAiClientReadiness | null | undefined
): {
  ok: boolean;
  state: "healthy" | "needs_attention";
  message: string;
  action?: string;
} => {
  const required = [
    "automatic_capture",
    "mcp_recall",
    "local_synthesis"
  ] as const;
  const missing = required.filter(
    (id) =>
      !(readiness?.driverId === "antigravity" && id === "local_synthesis") &&
      !readiness?.capabilities.some(
        (capability) =>
          capability.id === id &&
          capability.support === "supported" &&
          capability.readiness === "ready"
      )
  );
  const profileReady = readiness?.profile.state === "healthy";
  const ok = Boolean(readiness && profileReady && missing.length === 0);
  if (ok && readiness) {
    return {
      ok: true,
      state: "healthy",
      message: `${readiness.displayName} profile and required capabilities are ready.`
    };
  }
  const message = !readiness
    ? "AI Client readiness snapshot is unavailable."
    : !profileReady
      ? (readiness.profile.message ??
        `${readiness.displayName} profile is not ready.`)
      : `Required AI Client capabilities are not ready: ${missing.join(", ")}.`;
  return {
    ok: false,
    state: "needs_attention",
    message,
    ...(readiness?.profile.action ? { action: readiness.profile.action } : {})
  };
};

const inspectLastVerification = (
  paths: KoedServerPaths,
  deps: Required<KoedServerStatusDependencies>
) => {
  const value = readJsonFile<{
    checkedAt?: string;
    ok?: boolean;
    message?: string;
  }>(paths.lastVerificationPath, deps.readFileSync);
  if (!value?.checkedAt) {
    return {
      ...notConfigured(
        "No setup verification has been recorded yet.",
        "Run koed setup core --json."
      ),
      checkedAt: null
    };
  }
  return {
    ...(value.ok === false
      ? needsAttention(
          value.message ?? "Last verification failed.",
          "Run koed setup core --json."
        )
      : healthy("Last setup verification passed.")),
    checkedAt: value.checkedAt
  };
};

const inspectDeviceIdentity = async (
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv
): Promise<KoedServerStatus["deviceIdentity"]> => {
  const identity = await inspectDeviceIdentityStatus(paths, { environment });
  const component = identity.remoteOperationsAllowed
    ? healthy(identity.message)
    : needsAttention(identity.message, identity.action);
  return {
    ...component,
    health: identity.health,
    deploymentId: identity.deploymentId,
    deviceInstanceId: identity.deviceInstanceId,
    remoteOperationsAllowed: identity.remoteOperationsAllowed,
    ...(identity.pendingRemoteRevocation
      ? { pendingRemoteRevocation: true as const }
      : {}),
    platformProtection: identity.platformProtection
  };
};

const inspectUpstreamBackends = (
  paths: KoedServerPaths,
  deps: Required<KoedServerStatusDependencies>
): KoedServerStatus["upstreamBackends"] => {
  const registry = collectUpstreamRegistryStatus(paths, {
    existsSync: deps.existsSync,
    readFileSync: deps.readFileSync,
    now: deps.now
  });
  const details = {
    backends: registry.backends.map((backend) => ({
      id: backend.id,
      displayName: backend.displayName,
      baseUrl: backend.baseUrl,
      profile: backend.profile,
      routePolicy: backend.routePolicy,
      credential: backend.credential,
      capabilities: backend.capabilities
    }))
  };
  if (registry.parseError) {
    return {
      ...needsAttention(
        "Upstream backend registry is malformed.",
        "Fix or remove KOED_HOME/config/upstream-backends.json, then re-register upstream backends.",
        { ...details, error: registry.parseError }
      ),
      registered: registry.registered,
      validated: registry.validated,
      stale: registry.stale,
      failed: registry.failed,
      notChecked: registry.notChecked
    };
  }
  if (registry.failed > 0) {
    return {
      ...needsAttention(
        "One or more upstream backend capability refreshes failed.",
        "Run koed upstream refresh --id <id> --json.",
        details
      ),
      registered: registry.registered,
      validated: registry.validated,
      stale: registry.stale,
      failed: registry.failed,
      notChecked: registry.notChecked
    };
  }
  if (registry.stale > 0 || registry.notChecked > 0) {
    return {
      ...needsAttention(
        "One or more upstream backends need capability validation.",
        "Run koed upstream refresh --id <id> --json.",
        details
      ),
      registered: registry.registered,
      validated: registry.validated,
      stale: registry.stale,
      failed: registry.failed,
      notChecked: registry.notChecked
    };
  }
  return {
    ...healthy(
      registry.registered
        ? "Registered upstream backend capabilities are validated."
        : "No upstream backends are registered.",
      details
    ),
    registered: registry.registered,
    validated: registry.validated,
    stale: registry.stale,
    failed: registry.failed,
    notChecked: registry.notChecked
  };
};

export const aggregateState = (
  components: KoedServerComponentStatus[]
): KoedServerComponentState => {
  if (components.some((component) => component.state === "needs_attention")) {
    return "needs_attention";
  }
  if (components.some((component) => component.state === "not_configured")) {
    return "not_configured";
  }
  if (components.some((component) => component.state === "starting")) {
    return "starting";
  }
  return "healthy";
};

export type KoedServerStartupBlockingComponentId =
  | "api"
  | "database"
  | "redis"
  | "workerQueues"
  | "embeddingService"
  | "privacyService"
  | "localAiRuntime"
  | "apiToken";

export const koedServerStartupBlockingComponentIds = (
  runtimeMode: KoedServerStartupStatus["runtimeMode"]
): readonly KoedServerStartupBlockingComponentId[] => [
  "api",
  "database",
  "redis",
  "workerQueues",
  "embeddingService",
  "privacyService",
  ...(runtimeMode === "external"
    ? []
    : (["localAiRuntime", "apiToken"] as const))
];

const inspectSafely = async <T>(
  label: string,
  inspect: () => T | Promise<T>,
  fallback: T
): Promise<T> => {
  try {
    return await inspect();
  } catch {
    return {
      ...needsAttention(
        `${label} status could not be inspected.`,
        `Repair ${label} integration, then refresh status.`,
        { kind: "inspection_error" }
      ),
      ...fallback
    } as T;
  }
};

export const collectKoedServerStartupStatus = async (
  environment: NodeJS.ProcessEnv = process.env,
  dependencies: KoedServerStatusDependencies = {}
): Promise<KoedServerStartupStatus> => {
  const deps = withDefaults(dependencies);
  const paths = resolveKoedServerPaths(environment);
  ensureKoedHome(paths);
  environment = applyPersistedLocalPorts(paths, environment);
  const repoEnv = loadRepoEnv(paths.repoRoot);
  const fetcher = withFetchTimeout(deps.fetch);
  const runtime = readJsonFile<KoedServerRuntimeState>(
    paths.runtimeStatePath,
    deps.readFileSync
  );
  const runtimeProcessRunning = runtime ? deps.checkPid(runtime.pid) : false;
  const runtimeEnvironment =
    runtime && runtimeProcessRunning
      ? {
          ...environment,
          KOED_RUNTIME_MODE: runtime.runtimeMode,
          KOED_DEPENDENCY_MODE: runtime.dependencyMode,
          ...(runtime.automaticPorts ? { KOED_AUTO_PORTS: "1" } : {})
        }
      : environment;
  const serverConfig = resolveKoedServerConfig(
    paths,
    koedServerConfigEnvironment(runtimeEnvironment, repoEnv),
    {
      existsSync: deps.existsSync,
      readFileSync: deps.readFileSync
    }
  );
  const apiUrl =
    runtimeProcessRunning && runtime?.apiUrl
      ? runtime.apiUrl
      : resolveApiUrl(runtimeEnvironment, repoEnv);
  const desktopOwnedRuntime =
    runtime?.automaticPorts === true ||
    runtimeEnvironment.KOED_AUTO_PORTS === "1";
  const apiReady =
    desktopOwnedRuntime && !runtimeProcessRunning
      ? statusWaitingForManagedRuntime(Boolean(runtime))
      : await statusFromApiReady(apiUrl, fetcher, {
          dependencyMode: serverConfig.dependencyMode,
          apiHealthyWhenReachable: true
        });
  const serviceEnvironment = { ...repoEnv, ...runtimeEnvironment };
  const useBundledLocalDependencies =
    serverConfig.dependencyMode === "bundled-local";
  const apiToken = await inspectApiToken(
    paths,
    runtimeEnvironment,
    repoEnv,
    apiUrl,
    withFetchTimeout(deps.fetch, API_TOKEN_CHECK_TIMEOUT_MS),
    deps.delay
  );
  const localAiRuntime = inspectLocalAiRuntime(
    runtime,
    runtimeProcessRunning,
    serverConfig.runtimeMode,
    deps
  );
  const queueBackend = resolveEffectiveWorkQueueBackend(
    serverConfig.dependencyMode,
    runtimeEnvironment,
    repoEnv
  );
  const localQueueRedisBypass = healthy(
    "Postgres-backed local queue does not require Redis.",
    { backend: queueBackend, required: false }
  );
  const redisStatus =
    queueBackend === "local" && apiReady.redis.state === "starting"
      ? localQueueRedisBypass
      : apiReady.redis;
  const externalRedisUrl =
    serverConfig.external?.redisUrl ??
    runtimeEnvironment.REDIS_URL ??
    repoEnv.REDIS_URL;
  const queueDependency =
    queueBackend === "local"
      ? apiReady.workerQueues.state === "healthy"
        ? healthy("Postgres-backed local queue is ready.", {
            backend: queueBackend,
            readiness: apiReady.workerQueues.details
          })
        : apiReady.workerQueues
      : externalRedisUrl
        ? apiReady.redis
        : needsAttention(
            `${serverConfig.dependencyMode === "external" ? "External dependency mode" : "Bundled-local mode with WORK_QUEUE_BACKEND=bullmq"} requires an Operator-managed Redis URL for BullMQ queues.`,
            "Set external.redisUrl in KOED_HOME/config/server.json or set REDIS_URL, or set WORK_QUEUE_BACKEND=local."
          );
  const workerPid = runtime?.processes?.worker;
  const workerRunning =
    runtimeProcessRunning && workerPid ? deps.checkPid(workerPid) : false;
  const workerQueues =
    queueDependency.state !== "healthy"
      ? queueDependency
      : workerRunning
        ? healthy("Queue dependency and Worker process are running.", {
            queue: queueDependency.details,
            workerPid
          })
        : starting("Worker process has not reported as running yet.", {
            queue: queueDependency.details,
            workerPid: workerPid ?? null
          });
  const teamCollaborationEnabled = resolveTeamCollaborationEnabled({
    ...repoEnv,
    ...runtimeEnvironment
  });
  const externalPrivacyServiceUrl =
    serverConfig.external?.privacyServiceUrl ??
    serviceEnvironment.PRIVACY_SERVICE_URL;
  const privacyControlToken =
    serviceEnvironment.PRIVACY_RUNTIME_CONTROL_TOKEN?.trim();
  const privacyService = !teamCollaborationEnabled
    ? healthy(
        "Team collaboration is disabled; Privacy Filter is not required.",
        {
          required: false
        }
      )
    : useBundledLocalDependencies
      ? (inspectPrivacyRuntimeConfiguration(runtime, runtimeProcessRunning) ??
        (await inspectSelectedPrivacy(
          paths,
          serviceEnvironment,
          deps,
          fetcher,
          true
        )))
      : !serviceEnvironment.PRIVACY_SERVICE_TOKEN?.trim() ||
          !privacyControlToken
        ? notConfigured(
            "Privacy Filter Service token is not configured.",
            "Set PRIVACY_SERVICE_TOKEN and PRIVACY_RUNTIME_CONTROL_TOKEN to the credentials configured on the Operator-managed service."
          )
        : externalPrivacyServiceUrl
          ? await inspectExternalPrivacyService(
              externalPrivacyServiceUrl,
              privacyControlToken,
              fetcher
            )
          : notConfigured(
              "External Privacy Filter Service URL is not configured.",
              "Set external.privacyServiceUrl in KOED_HOME/config/server.json or set PRIVACY_SERVICE_URL."
            );
  const components = {
    api: apiReady.api,
    database: apiReady.database,
    redis: redisStatus,
    workerQueues,
    embeddingService: apiReady.embeddingService,
    privacyService,
    localAiRuntime,
    apiToken
  };
  const state = aggregateState(
    koedServerStartupBlockingComponentIds(serverConfig.runtimeMode).map(
      (componentId) => components[componentId]
    )
  );
  return {
    ok: state === "healthy",
    state,
    koedHome: paths.koedHome,
    generatedAt: deps.now().toISOString(),
    runtimeMode: serverConfig.runtimeMode,
    dependencyMode: serverConfig.dependencyMode,
    api: { ...apiReady.api, url: apiUrl },
    database: apiReady.database,
    redis: redisStatus,
    workerQueues,
    embeddingService: apiReady.embeddingService,
    privacyService,
    localAiRuntime,
    apiToken
  };
};

export const collectKoedServerStatus = async (
  environment: NodeJS.ProcessEnv = process.env,
  dependencies: KoedServerStatusDependencies = {},
  options: { capabilitiesRefreshedSince?: string } = {}
): Promise<KoedServerStatus> => {
  const deps = withDefaults(dependencies);
  const paths = resolveKoedServerPaths(environment);
  ensureKoedHome(paths);
  environment = applyPersistedLocalPorts(paths, environment);
  const repoEnv = loadRepoEnv(paths.repoRoot);
  const fetcher = withFetchTimeout(deps.fetch);
  const runtime = readJsonFile<KoedServerRuntimeState>(
    paths.runtimeStatePath,
    deps.readFileSync
  );
  const runtimeProcessRunning = runtime ? deps.checkPid(runtime.pid) : false;
  const runtimeEnvironment =
    runtime && runtimeProcessRunning
      ? {
          ...environment,
          KOED_RUNTIME_MODE: runtime.runtimeMode,
          KOED_DEPENDENCY_MODE: runtime.dependencyMode,
          ...(runtime.automaticPorts ? { KOED_AUTO_PORTS: "1" } : {}),
          ...(runtime.codexTranscriptWatcherEnabled === undefined
            ? {}
            : {
                MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED: String(
                  runtime.codexTranscriptWatcherEnabled
                )
              }),
          ...(runtime.claudeTranscriptWatcherEnabled === undefined
            ? {}
            : {
                MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED: String(
                  runtime.claudeTranscriptWatcherEnabled
                )
              }),
          ...(runtime.piTranscriptWatcherEnabled === undefined
            ? {}
            : {
                MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED: String(
                  runtime.piTranscriptWatcherEnabled
                )
              })
        }
      : environment;
  const serverConfig = resolveKoedServerConfig(
    paths,
    koedServerConfigEnvironment(runtimeEnvironment, repoEnv),
    {
      existsSync: deps.existsSync,
      readFileSync: deps.readFileSync
    }
  );
  const apiUrl =
    runtimeProcessRunning && runtime?.apiUrl
      ? runtime.apiUrl
      : resolveApiUrl(runtimeEnvironment, repoEnv);
  // Automatic ports identify a Desktop-owned local control plane. Without a
  // live runtime for this KOED_HOME, a healthy service on the default port may
  // be an unrelated Koed backend and must not satisfy local readiness.
  const waitingForManagedRuntime =
    runtimeEnvironment.KOED_AUTO_PORTS === "1" && !runtimeProcessRunning;
  const apiReady = waitingForManagedRuntime
    ? statusWaitingForManagedRuntime(Boolean(runtime))
    : await statusFromApiReady(apiUrl, fetcher, {
        dependencyMode: serverConfig.dependencyMode
      });
  const serviceEnvironment = { ...repoEnv, ...runtimeEnvironment };
  const useBundledLocalDependencies =
    serverConfig.dependencyMode === "bundled-local";
  const apiToken = await inspectApiToken(
    paths,
    runtimeEnvironment,
    repoEnv,
    apiUrl,
    withFetchTimeout(deps.fetch, API_TOKEN_CHECK_TIMEOUT_MS),
    deps.delay
  );
  const capabilityReadModel = await fetchAiClientCapabilityReadModel(
    paths,
    runtimeEnvironment,
    repoEnv,
    apiUrl,
    fetcher
  );
  // Readiness can fail because the Embedding Service is degraded, which is
  // when these diagnostics matter most, so only the managed-runtime wait skips
  // the request.
  const embeddingState = !waitingForManagedRuntime
    ? await fetchEmbeddingState(
        paths,
        runtimeEnvironment,
        repoEnv,
        apiUrl,
        fetcher
      )
    : null;
  const localAiRuntime = inspectLocalAiRuntime(
    runtime,
    runtimeProcessRunning,
    serverConfig.runtimeMode,
    deps
  );
  // Connections observed before inspecting, so a disconnection below never
  // undoes a setup that finished while this check ran.
  const connectionsBefore = readAiClientConnections(paths.koedHome);
  const codex = await inspectSafely(
    "Codex",
    () =>
      inspectCodex(
        runtimeEnvironment,
        paths,
        deps,
        serverConfig.codexGlobalMemoryGuidanceEnabled
      ),
    { state: "needs_attention", configured: false }
  );
  const claudeCode = await inspectSafely(
    "Claude Code",
    () => inspectClaudeCode(runtimeEnvironment, paths, deps),
    { state: "needs_attention", configured: false, detected: false }
  );
  const pi = await inspectSafely(
    "Pi",
    () =>
      inspectPi(runtimeEnvironment, paths, deps, {
        snapshot: snapshotFor(
          capabilityReadModel,
          "pi",
          deps.now().toISOString(),
          "pi.default"
        ),
        refreshedSince: options.capabilitiesRefreshedSince,
        now: deps.now().toISOString()
      }),
    { state: "needs_attention", configured: false, detected: false }
  );
  const grokBuild = supportsGrokBuild("cli")
    ? await manageGrokBuild(
        "check",
        [],
        runtimeEnvironment,
        deps.desktopRuntimeCapability ?? undefined
      ).catch(() => undefined)
    : undefined;
  const antigravity = await inspectSafely<
    NonNullable<KoedServerStatus["antigravity"]>
  >(
    "Antigravity",
    () => {
      const { result, detected, version, registered, repairable } =
        inspectAntigravityIntegration(
          paths.koedHome,
          "cli",
          runtimeEnvironment
        );
      let privateMemoryProfile: "selected" | "not_selected" | "invalid";
      try {
        privateMemoryProfile = readAntigravityMemoryProfileHome(paths.koedHome)
          ? "selected"
          : "not_selected";
      } catch {
        privateMemoryProfile = "invalid";
      }
      return {
        state: result?.ok
          ? ("healthy" as const)
          : detected && (registered || repairable)
            ? ("needs_attention" as const)
            : ("not_configured" as const),
        configured: result?.ok === true,
        detected,
        message: result?.ok
          ? "Antigravity is configured."
          : result
            ? result.error
            : "The Antigravity terminal executable was not found.",
        action: detected
          ? undefined
          : "Install Antigravity, then refresh status.",
        details: { version, privateMemoryProfile }
      };
    },
    {
      state: "needs_attention",
      configured: false,
      message: "Antigravity could not be inspected."
    }
  );
  const antigravityApp = await inspectSafely<
    NonNullable<KoedServerStatus["antigravityApp"]>
  >(
    "Antigravity",
    () => {
      const { result, detected, version, registered, repairable } =
        inspectAntigravityIntegration(
          paths.koedHome,
          "app",
          runtimeEnvironment
        );
      return {
        state: result?.ok
          ? "healthy"
          : detected && (registered || repairable)
            ? "needs_attention"
            : "not_configured",
        configured: result?.ok === true,
        detected,
        message: result?.ok
          ? "Antigravity is configured."
          : result
            ? result.error
            : "Antigravity was not found.",
        details: { version }
      };
    },
    { state: "needs_attention", configured: false, detected: false }
  );
  // Status never connects an AI Client. When it positively sees that a
  // connected client's integration is gone or now serves another KOED_HOME,
  // it disconnects the client; an inspection that could not tell changes
  // nothing.
  const observedConnection = (inspected: {
    configured?: boolean;
    details?: unknown;
  }) => {
    const details = inspected.details as
      | {
          kind?: unknown;
          inspectionState?: unknown;
          currentHomeAuthorized?: unknown;
        }
      | undefined;
    if (details?.currentHomeAuthorized === false) return false;
    return details?.kind === "inspection_error" ||
      details?.inspectionState === "unknown"
      ? undefined
      : inspected.configured === true;
  };
  const inspectedClients = {
    codex,
    claude: claudeCode,
    pi,
    antigravity,
    "antigravity-app": antigravityApp
  };
  for (const id of AI_CLIENT_CONNECTION_IDS) {
    if (
      (id === "antigravity" || id === "antigravity-app") &&
      connectionsBefore?.clients.antigravity?.antigravityUnified
    )
      continue;
    const before = connectionsBefore?.clients[id];
    if (
      before?.connected === true &&
      observedConnection(inspectedClients[id]) === false
    ) {
      try {
        deps.revokeAiClientConnection(paths.koedHome, id, {
          ifRevision: before.revision,
          now: deps.now()
        });
      } catch {
        // The next status check retries; status still reports the client.
      }
    }
  }
  const connections = readAiClientConnections(paths.koedHome);
  const withCaptureConnection = <
    Component extends { configured?: boolean; details?: unknown }
  >(
    id: AiClientConnectionId,
    component: Component
  ) => captureConnectionStatus(id, component, connections);
  const codexStatus = withCaptureConnection("codex", codex);
  const claudeCodeStatus = withCaptureConnection("claude", claudeCode);
  const piStatus = withCaptureConnection("pi", pi);
  if (
    piStatus.detected &&
    hasStalePiPackages(
      runtimeEnvironment,
      resolve(paths.koedHome, "integrations/pi")
    )
  ) {
    piStatus.details = { ...piStatus.details, existingIntegration: true };
  }
  const antigravityStatus = withCaptureConnection("antigravity", antigravity);
  const antigravityAppStatus = withCaptureConnection(
    "antigravity-app",
    antigravityApp
  );
  const captureHook = await inspectSafely(
    "Supported Capture Hook",
    () => inspectCaptureHook(runtimeEnvironment, paths, deps),
    { state: "needs_attention" }
  );
  const codexTranscriptWatcher = inspectCodexTranscriptWatcher(
    serverConfig.codexTranscriptWatcherEnabled,
    runtime,
    runtimeProcessRunning,
    deps
  );
  const mcpServer = await inspectMcp(runtimeEnvironment, paths, deps).catch(
    () =>
      needsAttention(
        "MCP Server status could not be inspected.",
        "Repair MCP Server integration, then refresh status.",
        { kind: "inspection_error" }
      )
  );
  const claudeTranscriptWatcher = inspectClaudeTranscriptWatcher(
    serverConfig.claudeTranscriptWatcherEnabled,
    runtime,
    runtimeProcessRunning,
    deps
  );
  const piTranscriptWatcher = inspectPiTranscriptWatcher(
    serverConfig.piTranscriptWatcherEnabled,
    runtime,
    runtimeProcessRunning,
    deps
  );
  const externalRedisUrl =
    serverConfig.external?.redisUrl ??
    runtimeEnvironment.REDIS_URL ??
    repoEnv.REDIS_URL;
  const queueBackend = resolveEffectiveWorkQueueBackend(
    serverConfig.dependencyMode,
    runtimeEnvironment,
    repoEnv
  );
  const localQueueRedisBypass = healthy(
    "Postgres-backed local queue does not require Redis.",
    { backend: queueBackend, required: false }
  );
  const localQueueStatus =
    apiReady.workerQueues.state === "healthy"
      ? healthy("Postgres-backed local queue is ready.", {
          backend: queueBackend,
          readiness: apiReady.workerQueues.details
        })
      : apiReady.workerQueues;
  const redisStatus =
    queueBackend === "local"
      ? apiReady.redis.state === "starting"
        ? localQueueRedisBypass
        : apiReady.redis
      : apiReady.redis;
  const databaseStatus =
    useBundledLocalDependencies && apiReady.database.state === "starting"
      ? collectLocalPostgresRuntimeStatus(paths, serviceEnvironment, {
          existsSync: deps.existsSync,
          spawnSync: deps.spawnSync
        })
      : apiReady.database;
  let embeddingStatus: KoedServerComponentStatus =
    useBundledLocalDependencies &&
    apiReady.embeddingService.state === "starting"
      ? await collectLocalEmbeddingRuntimeStatus(paths, serviceEnvironment, {
          existsSync: deps.existsSync,
          fetch: fetcher
        })
      : apiReady.embeddingService;
  // API readiness deliberately hides the local inference backend. Supplement
  // it only for a running, managed service, without upgrading degraded API
  // checks or asking the idle model to wake.
  const embeddingPid = runtime?.processes?.embeddingService;
  if (
    useBundledLocalDependencies &&
    runtimeProcessRunning &&
    embeddingPid &&
    deps.checkPid(embeddingPid)
  ) {
    const secrets = readLocalServiceSecrets(paths, deps);
    const token =
      secrets.state === "valid"
        ? secrets.secrets.EMBEDDING_SERVICE_TOKEN
        : null;
    if (token) {
      try {
        const result = await bundledEmbeddingDiagnostics(
          serviceEnvironment,
          token,
          installedEmbeddingRuntime(paths),
          fetcher
        );
        if (result) {
          const { issue, ...details } = result;
          if (issue === "mismatch") {
            embeddingStatus = needsAttention(
              "The Embedding Service does not match the installed runtime or checkpoint.",
              "Stop Koed, verify the selected runtime and model, then restart.",
              details
            );
          } else if (issue === "unavailable") {
            embeddingStatus =
              result.runtimeKind === "swift-mlx"
                ? needsAttention(
                    "Swift MLX is unavailable on Metal.",
                    "Check Metal availability. Stop Koed and run koed runtime validate --json to check the installed checkpoint.",
                    details
                  )
                : needsAttention(
                    "llama-server is unavailable.",
                    "Check the installed GGUF model and requested acceleration.",
                    details
                  );
          } else {
            embeddingStatus = {
              ...embeddingStatus,
              details: { ...embeddingStatus.details, ...details }
            };
          }
        }
      } catch {
        embeddingStatus = needsAttention(
          "The native embedding selection cannot be verified.",
          "Inspect koed runtime status --provider release --json before restarting."
        );
      }
    }
  }
  const externalPrivacyServiceUrl =
    serverConfig.external?.privacyServiceUrl ??
    serviceEnvironment.PRIVACY_SERVICE_URL;
  const privacyControlToken =
    serviceEnvironment.PRIVACY_RUNTIME_CONTROL_TOKEN?.trim();
  const teamCollaborationEnabled = resolveTeamCollaborationEnabled({
    ...repoEnv,
    ...runtimeEnvironment
  });
  const privacyStatus = !teamCollaborationEnabled
    ? healthy(
        "Team collaboration is disabled; Privacy Filter is not required.",
        {
          required: false
        }
      )
    : useBundledLocalDependencies
      ? (inspectPrivacyRuntimeConfiguration(runtime, runtimeProcessRunning) ??
        (await inspectSelectedPrivacy(
          paths,
          serviceEnvironment,
          deps,
          fetcher,
          false
        )))
      : !serviceEnvironment.PRIVACY_SERVICE_TOKEN?.trim() ||
          !privacyControlToken
        ? notConfigured(
            "Privacy Filter Service token is not configured.",
            "Set PRIVACY_SERVICE_TOKEN and PRIVACY_RUNTIME_CONTROL_TOKEN to the credentials configured on the Operator-managed service."
          )
        : externalPrivacyServiceUrl
          ? await inspectExternalPrivacyService(
              externalPrivacyServiceUrl,
              privacyControlToken,
              fetcher
            )
          : notConfigured(
              "External Privacy Filter Service URL is not configured.",
              "Set external.privacyServiceUrl in KOED_HOME/config/server.json or set PRIVACY_SERVICE_URL."
            );
  const queueDependency =
    queueBackend === "local"
      ? localQueueStatus
      : externalRedisUrl
        ? apiReady.redis
        : needsAttention(
            `${serverConfig.dependencyMode === "external" ? "External dependency mode" : "Bundled-local mode with WORK_QUEUE_BACKEND=bullmq"} requires an Operator-managed Redis URL for BullMQ queues.`,
            "Set external.redisUrl in KOED_HOME/config/server.json or set REDIS_URL, or set WORK_QUEUE_BACKEND=local."
          );
  const workerPid = runtime?.processes?.worker;
  const workerRunning = workerPid ? deps.checkPid(workerPid) : false;
  const workerQueues =
    queueDependency.state !== "healthy"
      ? queueDependency
      : workerRunning
        ? healthy("Queue dependency and Worker process are running.", {
            queue: queueDependency.details,
            workerPid
          })
        : starting("Worker process has not reported as running yet.", {
            queue: queueDependency.details,
            workerPid: workerPid ?? null
          });
  const lcmSummaryService =
    localAiRuntime.state === "healthy"
      ? healthy(
          "LCM Summary Service process is available through the Local AI Runtime."
        )
      : needsAttention(
          "LCM Summary Service process is not healthy.",
          "Fix Local AI Runtime health first."
        );
  const componentStatuses = {
    api: apiReady.api,
    database: databaseStatus,
    redis: redisStatus,
    workerQueues,
    embeddingService: embeddingStatus,
    privacyService: privacyStatus,
    localAiRuntime,
    apiToken,
    mcpServer
  };
  const coreComponentIds = [
    ...koedServerStartupBlockingComponentIds(serverConfig.runtimeMode),
    "mcpServer" as const
  ];
  const coreComponents = Object.fromEntries(
    coreComponentIds.map((componentId) => [
      componentId,
      componentStatuses[componentId]
    ])
  );
  const coreState = aggregateState(Object.values(coreComponents));
  const lastVerification = inspectLastVerification(paths, deps);
  let localAiClientInstances:
    | ReturnType<typeof readExplicitAiClients>
    | undefined;
  let localAiClientRegistryError: string | undefined;
  try {
    localAiClientInstances = readExplicitAiClients(runtimeEnvironment);
  } catch (error) {
    // Client registry failures must not prevent core setup status from loading.
    localAiClientRegistryError =
      error instanceof Error ? error.message : String(error);
  }
  const grokCli = grokBuild?.installations.find(
    (entry) => entry.installation === "cli"
  );
  const readinessInput = {
    ...(grokCli?.configured
      ? {
          grokBuildCli: healthy("Grok Build CLI is connected.", {
            version: grokCli.version
          })
        }
      : {}),
    localAiClientInstances,
    localAiClientRegistryError,
    codex: codexStatus,
    claudeCode: claudeCodeStatus,
    pi: piStatus,
    antigravity: antigravityStatus,
    captureHook,
    codexTranscriptWatcher,
    claudeTranscriptWatcher,
    piTranscriptWatcher,
    mcpServer,
    localAiRuntime,
    capabilityReadModel,
    now: deps.now().toISOString()
  };
  const aiClients = inspectAiClientReadiness(readinessInput);
  const aiClientInstances = inspectAiClientInstanceReadiness(readinessInput);
  const aiClientFlowReadiness = inspectAiClientFlowReadiness({
    environment: serviceEnvironment,
    capabilityReadModel,
    now: readinessInput.now
  });
  const [deviceIdentity, upstreamBackends] = await Promise.all([
    inspectDeviceIdentity(paths, environment),
    Promise.resolve(inspectUpstreamBackends(paths, deps))
  ]);
  const historicalIngestion = inspectHistoricalIngestion(paths, deps);
  const historicalToken = resolveActiveIntegrationApiToken(
    paths,
    runtimeEnvironment,
    repoEnv
  );
  const activity =
    historicalToken && runtimeProcessRunning
      ? await fetchHistoricalActivity({
          koedHome: paths.koedHome,
          apiUrl,
          token: historicalToken.token,
          fetcher,
          readFile: (file) => String(deps.readFileSync(file, "utf8"))
        })
      : null;
  for (const client of historicalIngestionClients) {
    const progress = historicalIngestion[client];
    if (!progress) continue;
    const totals = activity?.[client];
    if (totals) progress.activity = totals;
    if (
      progress.phase === "processing" &&
      progress.waitReason === "lcm_summary" &&
      aiClientFlowReadiness.lcm_summary.reason === "authentication_required"
    )
      progress.waitReason = "lcm_summary_sign_in_required";
  }
  const statusWithoutState = {
    ok: false,
    state: "starting" as KoedServerComponentState,
    koedHome: paths.koedHome,
    generatedAt: deps.now().toISOString(),
    runtimeMode: serverConfig.runtimeMode,
    dependencyMode: serverConfig.dependencyMode,
    api: { ...apiReady.api, url: apiUrl },
    database: databaseStatus,
    redis: redisStatus,
    workerQueues,
    embeddingService: embeddingStatus,
    privacyService: privacyStatus,
    localAiRuntime,
    apiToken,
    mcpServer,
    captureHook,
    codexTranscriptWatcher,
    claudeTranscriptWatcher,
    piTranscriptWatcher,
    codex: codexStatus,
    claudeCode: claudeCodeStatus,
    pi: piStatus,
    antigravity: antigravityStatus,
    antigravityApp: antigravityAppStatus,
    ...(grokBuild ? { grokBuild } : {}),
    aiClients,
    aiClientInstances,
    aiClientFlowReadiness,
    lcmSummaryService,
    historicalIngestion,
    embeddingState,
    deviceIdentity,
    upstreamBackends,
    lastVerification,
    core: { state: coreState, components: coreComponents }
  } satisfies KoedServerStatus;

  return {
    ...statusWithoutState,
    state: coreState,
    ok: coreState === "healthy"
  };
};

export const collectKoedServerDoctor = async (
  environment: NodeJS.ProcessEnv = process.env,
  dependencies: KoedServerStatusDependencies = {}
): Promise<KoedServerDoctorResult> => {
  const status = await collectKoedServerStatus(environment, dependencies);
  const antigravity =
    [status.antigravity, status.antigravityApp].find(
      (surface) => surface?.configured
    ) ??
    (status.antigravityApp?.detected
      ? status.antigravityApp
      : status.antigravity);
  const checks: KoedServerDoctorCheck[] = [
    ["api", "API", status.api],
    ["database", "Database", status.database],
    ["redis", "Redis", status.redis],
    ["workerQueues", "Redis/queues", status.workerQueues],
    ["embeddingService", "Embedding Service", status.embeddingService],
    ["privacyService", "Privacy Filter Service", status.privacyService],
    ["localAiRuntime", "Local AI Runtime", status.localAiRuntime],
    ["apiToken", "Local credential/API Token", status.apiToken],
    ["mcpServer", "MCP Server", status.mcpServer],
    ["captureHook", "Supported Capture Hook", status.captureHook],
    [
      "codexTranscriptWatcher",
      "Codex Transcript Watcher",
      status.codexTranscriptWatcher
    ],
    [
      "claudeTranscriptWatcher",
      "Claude Transcript Watcher",
      status.claudeTranscriptWatcher
    ],
    ["codex", "Codex configuration", status.codex],
    ["claudeCode", "Claude Code configuration", status.claudeCode],
    ...(status.piTranscriptWatcher
      ? [
          [
            "piTranscriptWatcher",
            "Pi Transcript Watcher",
            status.piTranscriptWatcher
          ] as [string, string, KoedServerComponentStatus]
        ]
      : []),
    ["pi", "Pi configuration", status.pi],
    ...(antigravity
      ? [["antigravity", "Antigravity configuration", antigravity] as const]
      : []),
    ["lcmSummaryService", "LCM Summary Service", status.lcmSummaryService],
    ...localAiClientFlowKeys.map(
      (flowKey) =>
        [
          `aiClientFlow:${flowKey}`,
          `${flowKey} AI Client assignment`,
          status.aiClientFlowReadiness[flowKey]
        ] as const
    ),
    ["deviceIdentity", "Device identity", status.deviceIdentity],
    ["upstreamBackends", "Upstream Backends", status.upstreamBackends],
    ["lastVerification", "Last verification", status.lastVerification]
  ].map(([id, label, component]) => ({
    id: id as string,
    label: label as string,
    ...(component as KoedServerComponentStatus)
  }));
  const coreCheckIds = new Set(Object.keys(status.core.components));
  const blockingChecks = checks.filter((check) => coreCheckIds.has(check.id));
  const failed = blockingChecks.filter(
    (check) => check.state === "needs_attention"
  );
  const missing = blockingChecks.filter(
    (check) => check.state === "not_configured"
  );
  const startingChecks = blockingChecks.filter(
    (check) => check.state === "starting"
  );
  const summary =
    failed[0]?.message ??
    missing[0]?.message ??
    startingChecks[0]?.message ??
    "Koed local control plane is healthy.";
  return {
    ok: blockingChecks.every((check) => check.state === "healthy"),
    state: status.state,
    summary,
    koedHome: status.koedHome,
    generatedAt: status.generatedAt,
    runtimeMode: status.runtimeMode,
    dependencyMode: status.dependencyMode,
    checks
  };
};
