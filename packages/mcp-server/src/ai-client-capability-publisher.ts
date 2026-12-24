import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { resolveKoedServerPaths } from "@koed-labs/server";
import { readAiClientConnections } from "@koed-labs/shared/ai-client-connections";

import {
  sanitizeAiClientDiagnostics,
  type AiClientCapabilityDescriptor,
  type SupportedMemoryModelDriverId
} from "@koed-labs/shared";
import {
  aiClientDiscoveryError,
  aiClientDriverFor,
  resolveClaudeCodeExecutable,
  resolvePiExecutable,
  type AiClientDriverDiscovery
} from "./ai-client-runner.js";
import {
  environmentForLocalAiClientInstance,
  localAiClientInstancesFor,
  localAiClientInstanceConfigIdentity,
  type LocalAiClientInstanceConfiguration
} from "./ai-client-instance-registry.js";
import { resolveCodexHome } from "./codex-app-server-runner.js";
import type { MemoryApiClient } from "./index.js";

const positiveInteger = (
  value: string | undefined,
  fallback: number
): number => {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const DEFAULT_REFRESH_MS = 5 * 60_000;
const DEFAULT_SNAPSHOT_TTL_MS = 10 * 60_000;

export interface AiClientCapabilityPublication {
  instanceId: string;
  driverId: string;
  published: boolean;
  error: string | null;
}

export interface AiClientCapabilityPublisherHandle {
  refresh(
    driverId?: SupportedMemoryModelDriverId
  ): Promise<AiClientCapabilityPublication[]>;
  stop(): void;
}

const instancesFor = (
  environment: NodeJS.ProcessEnv
): LocalAiClientInstanceConfiguration[] =>
  localAiClientInstancesFor(environment);

const capabilitiesRecord = (
  capabilities: AiClientCapabilityDescriptor[]
): Record<string, unknown> =>
  Object.fromEntries(
    capabilities.map((descriptor) => [descriptor.id, descriptor])
  );

export const localConfigIdentityDiagnosticCode = "local_config_identity";

export const localAiClientLaunchBinding = (
  instance: LocalAiClientInstanceConfiguration,
  environment: NodeJS.ProcessEnv
) => {
  const env = environmentForLocalAiClientInstance({
    instance,
    driverId: instance.driverId,
    env: environment
  });
  if (
    instance.driverId === "antigravity" ||
    instance.driverId === "grok-build"
  ) {
    return {
      executablePath: instance.executablePath,
      env,
      localConfigIdentityHash: localAiClientInstanceConfigIdentity(instance)
    };
  }
  if (instance.driverId === "codex") {
    const profile = resolveCodexHome(env);
    const configHome = existsSync(profile) ? realpathSync(profile) : profile;
    return {
      executablePath: instance.executablePath,
      env: { ...env, CODEX_HOME: configHome },
      localConfigIdentityHash: localAiClientInstanceConfigIdentity({
        ...instance,
        configHome
      })
    };
  }
  const home = env.HOME || env.USERPROFILE || homedir();
  const claude = instance.driverId === "claude";
  const executablePath = claude
    ? resolveClaudeCodeExecutable(env)
    : resolvePiExecutable(env);
  env[claude ? "KOED_CLAUDE_CODE_EXECUTABLE" : "KOED_PI_EXECUTABLE"] =
    executablePath;
  const configKey = claude ? "CLAUDE_CONFIG_DIR" : "PI_CODING_AGENT_DIR";
  const configuredHome = path.resolve(
    env[configKey] ||
      path.join(home, ...(claude ? [".claude"] : [".pi", "agent"]))
  );
  const configHome = existsSync(configuredHome)
    ? realpathSync(configuredHome)
    : configuredHome;
  if (claude) {
    // An implicit default profile can use a different Keychain namespace than an explicit path.
    env.CLAUDE_SECURESTORAGE_CONFIG_DIR ??= env.CLAUDE_CONFIG_DIR ?? "";
  }
  if (!claude || env[configKey]) env[configKey] = configHome;
  const identity = localAiClientInstanceConfigIdentity({
    ...instance,
    executablePath,
    configHome
  });
  const namespace = claude ? env.CLAUDE_SECURESTORAGE_CONFIG_DIR : undefined;
  return {
    executablePath,
    env,
    localConfigIdentityHash:
      namespace !== undefined && namespace !== configHome
        ? createHash("sha256")
            .update(JSON.stringify([identity, namespace]))
            .digest("hex")
        : identity
  };
};

const sameRegistryIdentity = (
  left: LocalAiClientInstanceConfiguration,
  right: LocalAiClientInstanceConfiguration,
  originalConfigIdentity: string | null
): boolean => {
  if (left.configurationError || right.configurationError) {
    return (
      left.configurationError === right.configurationError &&
      left.instanceId === right.instanceId &&
      left.driverId === right.driverId &&
      left.executablePath === right.executablePath &&
      left.configHome === right.configHome
    );
  }
  return originalConfigIdentity === localAiClientInstanceConfigIdentity(right);
};

const combinedIdentityHash = (input: {
  installationIdentityHash: string;
  configIdentityHash: string | null;
}): string =>
  createHash("sha256")
    .update(
      JSON.stringify({
        installationIdentityHash: input.installationIdentityHash,
        configIdentityHash: input.configIdentityHash
      })
    )
    .digest("hex");

const publishDiscovery = async (
  apiClient: MemoryApiClient,
  instance: LocalAiClientInstanceConfiguration,
  discovery: AiClientDriverDiscovery,
  configIdentityHash: string | null,
  localConfigIdentityHash: string | undefined,
  now: Date,
  ttlMs: number
): Promise<void> => {
  const sanitizedDiagnostics = sanitizeAiClientDiagnostics(
    discovery.diagnostics
  );
  const sanitizedCapabilities = discovery.capabilities.map((descriptor) => ({
    ...descriptor,
    diagnostics: sanitizeAiClientDiagnostics(descriptor.diagnostics)
  }));
  if (localConfigIdentityHash) {
    // The capability wire schema is strict; diagnostics support bounded details.
    sanitizedDiagnostics.unshift({
      code: localConfigIdentityDiagnosticCode,
      message: "Validated local AI Client configuration identity.",
      severity: "info",
      details: { localConfigIdentityHash }
    });
  }
  const identityHash = combinedIdentityHash({
    installationIdentityHash: discovery.installationIdentityHash,
    configIdentityHash
  });
  await apiClient.upsertAiClientInstance(instance.instanceId, {
    driver_id: instance.driverId,
    display_name: instance.displayName,
    config_identity_hash: identityHash,
    ...(instance.driverId === "antigravity" ||
    instance.driverId === "grok-build"
      ? { enabled: true }
      : {})
  });
  await apiClient.recordAiClientCapabilitySnapshot(instance.instanceId, {
    installation_identity_hash: identityHash,
    client_version: discovery.clientVersion,
    authentication_state: discovery.authenticationState,
    health_state: discovery.healthState,
    models: discovery.models,
    capabilities: {
      descriptors: capabilitiesRecord(sanitizedCapabilities),
      diagnostics: sanitizedDiagnostics.slice(0, 100)
    },
    observed_at: now.toISOString(),
    expires_at: new Date(now.getTime() + ttlMs).toISOString()
  });
};

const discoverInstance = async (
  instance: LocalAiClientInstanceConfiguration,
  environment: NodeJS.ProcessEnv
): Promise<{
  discovery: AiClientDriverDiscovery;
  binding?: ReturnType<typeof localAiClientLaunchBinding>;
}> => {
  const driver = aiClientDriverFor(instance.driverId);
  const instanceEnvironment = environmentForLocalAiClientInstance({
    instance: instance.configurationError ? null : instance,
    driverId: instance.driverId,
    env: environment
  });
  const input = {
    instanceId: instance.instanceId,
    environment: instanceEnvironment,
    executablePath: instance.executablePath || instance.instanceId
  };
  try {
    if (instance.configurationError)
      throw new Error(instance.configurationError);
    const binding = localAiClientLaunchBinding(instance, environment);
    const discovery = await driver.discover(
      instance.driverId !== "codex"
        ? {
            ...input,
            environment: binding.env,
            executablePath: binding.executablePath
          }
        : input
    );
    return { discovery, binding };
  } catch (error) {
    return { discovery: aiClientDiscoveryError(input, driver.id, error) };
  }
};

export const publishAiClientCapabilities = async (
  apiClient: MemoryApiClient,
  environment: NodeJS.ProcessEnv = process.env,
  options: {
    driverId?: SupportedMemoryModelDriverId;
    now?: () => Date;
    snapshotTtlMs?: number;
    isActive?: () => boolean;
  } = {}
): Promise<AiClientCapabilityPublication[]> => {
  const now = (options.now ?? (() => new Date()))();
  const ttlMs = options.snapshotTtlMs ?? DEFAULT_SNAPSHOT_TTL_MS;
  const publishInstance = async (
    instance: LocalAiClientInstanceConfiguration
  ): Promise<AiClientCapabilityPublication | null> => {
    if (options.isActive && !options.isActive()) return null;
    try {
      const configIdentityHash = instance.configurationError
        ? null
        : localAiClientInstanceConfigIdentity(instance);
      const { discovery, binding } = await discoverInstance(
        instance,
        environment
      );
      if (options.isActive && !options.isActive()) return null;
      const current = instancesFor(environment).find(
        (candidate) => candidate.instanceId === instance.instanceId
      );
      if (
        !current ||
        !sameRegistryIdentity(instance, current, configIdentityHash) ||
        (binding &&
          localAiClientLaunchBinding(current, environment)
            .localConfigIdentityHash !== binding.localConfigIdentityHash)
      ) {
        throw new Error(
          `AI Client instance "${instance.instanceId}" changed during capability discovery`
        );
      }
      await publishDiscovery(
        apiClient,
        instance,
        discovery,
        configIdentityHash,
        binding?.localConfigIdentityHash,
        now,
        ttlMs
      );
      return {
        instanceId: instance.instanceId,
        driverId: instance.driverId,
        published: true,
        error: instance.configurationError ?? null
      };
    } catch (error) {
      return {
        instanceId: instance.instanceId,
        driverId: instance.driverId,
        published: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  };
  const results: AiClientCapabilityPublication[] = [];
  const instances = instancesFor(environment).filter(
    (instance) => !options.driverId || instance.driverId === options.driverId
  );
  for (const driver of ["antigravity", "grok-build"] as const) {
    const instanceId = driver + ".default";
    const displayName = driver === "grok-build" ? "Grok Build" : "Antigravity";
    if (
      (options.driverId && options.driverId !== driver) ||
      instances.some((i) => i.instanceId === instanceId)
    )
      continue;
    const { koedHome } = resolveKoedServerPaths(environment);
    const disconnected = () => {
      const clients = readAiClientConnections(koedHome)?.clients;
      return driver === "grok-build"
        ? Boolean(clients?.["grok-build"] && !clients["grok-build"].cli)
        : clients?.antigravity?.connected === false;
    };
    if (disconnected() && (!options.isActive || options.isActive())) {
      try {
        const { instances: saved } = await apiClient.listAiClientInstances();
        const previous = saved.find(
          ({ instanceId: id, driverId, enabled }) =>
            id === instanceId && driverId === driver && enabled
        );
        if (
          previous &&
          disconnected() &&
          (!options.isActive || options.isActive())
        ) {
          await apiClient.upsertAiClientInstance(previous.instanceId, {
            driver_id: previous.driverId,
            display_name: displayName + " CLI",
            config_identity_hash: previous.configIdentityHash,
            enabled: false
          });
        }
      } catch {
        results.push({
          instanceId,
          driverId: driver,
          published: false,
          error:
            "Could not refresh disconnected " + displayName + " capabilities."
        });
      }
    }
  }
  // Limit concurrent CLI discovery while keeping independent clients off each other's critical path.
  for (let offset = 0; offset < instances.length; offset += 3) {
    if (options.isActive && !options.isActive()) break;
    const batch = await Promise.all(
      instances.slice(offset, offset + 3).map(publishInstance)
    );
    for (const publication of batch) if (publication) results.push(publication);
  }
  return results;
};

export const startAiClientCapabilityPublisher = (
  apiClient: MemoryApiClient,
  environment: NodeJS.ProcessEnv = process.env
): AiClientCapabilityPublisherHandle => {
  const refreshMs = positiveInteger(
    environment.KOED_AI_CLIENT_CAPABILITY_REFRESH_MS,
    DEFAULT_REFRESH_MS
  );
  let stopped = false;
  let refreshing: Promise<AiClientCapabilityPublication[]> | undefined;
  let refreshingDriver: SupportedMemoryModelDriverId | undefined;
  const refresh = (
    driverId?: SupportedMemoryModelDriverId
  ): Promise<AiClientCapabilityPublication[]> => {
    if (stopped) return Promise.resolve([]);
    // A manual, targeted refresh must observe the configuration just written,
    // rather than reuse discovery that began before that mutation.
    // A full refresh must also follow a targeted one to cover other drivers.
    if (refreshing) {
      return driverId || refreshingDriver
        ? refreshing.catch(() => []).then(() => refresh(driverId))
        : refreshing;
    }
    refreshingDriver = driverId;
    refreshing = publishAiClientCapabilities(apiClient, environment, {
      driverId,
      isActive: () => !stopped
    }).finally(() => {
      refreshing = undefined;
      refreshingDriver = undefined;
    });
    return refreshing;
  };
  const timer = setInterval(() => {
    void refresh().catch((error) => {
      if (stopped) return;
      process.emitWarning(
        error instanceof Error ? error.message : String(error),
        "KoedAiClientCapabilityRefresh"
      );
    });
  }, refreshMs);
  timer.unref?.();
  return {
    refresh,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    }
  };
};
