import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveTeamCollaborationEnabled } from "@koed-labs/shared";
import { resolveKoedServerConfig, type KoedServerConfig } from "./config.js";
import type { RuntimeRequirements } from "./component-contract.js";
import { parseEnvFile } from "./env-file.js";
import type { KoedServerPaths } from "./paths.js";

export interface EffectiveRuntimeConfig {
  config: KoedServerConfig;
  environment: NodeJS.ProcessEnv;
  teamEnabled: boolean;
  explicitWorkQueueBackend?: string | null;
}

// Resolve both spellings within each layer before combining the layers.
export const configuredPostgresPassword = (
  environment: NodeJS.ProcessEnv,
  file: NodeJS.ProcessEnv
): string | undefined =>
  environment.POSTGRES_PASSWORD?.trim() ||
  environment.KOED_BUNDLED_POSTGRES_PASSWORD?.trim() ||
  file.POSTGRES_PASSWORD?.trim() ||
  file.KOED_BUNDLED_POSTGRES_PASSWORD?.trim() ||
  undefined;

export function loadRuntimeEnvFile(
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv,
  execution: "source" | "packaged"
) {
  const selectedPath = environment.KOED_ENV_PATH?.trim();
  const explicitEnvPath = selectedPath ? resolve(selectedPath) : undefined;
  const envPath =
    explicitEnvPath ??
    (execution === "source" ? resolve(paths.repoRoot, ".env") : undefined);
  let fileEnvironment: Record<string, string> = {};
  if (envPath) {
    if (!existsSync(envPath)) {
      if (explicitEnvPath) {
        throw new Error(`Explicit environment file does not exist: ${envPath}`);
      }
    } else {
      fileEnvironment = parseEnvFile(readFileSync(envPath, "utf8"), {
        strict: Boolean(explicitEnvPath),
        source: envPath
      });
    }
  }
  return { fileEnvironment, explicitEnvPath };
}

export function resolveEffectiveRuntimeConfig(
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv,
  execution: "source" | "packaged"
): EffectiveRuntimeConfig {
  const { fileEnvironment, explicitEnvPath } = loadRuntimeEnvFile(
    paths,
    environment,
    execution
  );
  const effectiveEnvironment: NodeJS.ProcessEnv = {
    ...fileEnvironment,
    ...environment,
    ...(explicitEnvPath ? { KOED_ENV_PATH: explicitEnvPath } : {})
  };
  const config = resolveKoedServerConfig(paths, effectiveEnvironment, {
    strict: execution === "packaged" || Boolean(explicitEnvPath)
  });
  if (config.dependencyMode === "bundled-local") {
    const password = configuredPostgresPassword(environment, fileEnvironment);
    if (password) effectiveEnvironment.POSTGRES_PASSWORD = password;
  }
  return {
    config,
    environment: effectiveEnvironment,
    teamEnabled: resolveTeamCollaborationEnabled(effectiveEnvironment),
    explicitWorkQueueBackend: environment.WORK_QUEUE_BACKEND?.trim() || null
  };
}

export function calculateRuntimeRequirements(
  effective: EffectiveRuntimeConfig
): RuntimeRequirements {
  const localPrivacy =
    effective.config.dependencyMode === "bundled-local" &&
    effective.teamEnabled;
  const components: RuntimeRequirements["components"][number][] = localPrivacy
    ? ["base", "privacy"]
    : ["base"];
  const processes: RuntimeRequirements["processes"][number][] = [
    "api",
    "worker"
  ];
  if (effective.config.runtimeMode !== "external")
    processes.push("local-ai-runtime");
  if (effective.config.dependencyMode === "bundled-local") {
    processes.push("postgres", "embedding-service");
    if (localPrivacy) processes.push("privacy-service");
  }
  const bundled = effective.config.dependencyMode === "bundled-local";
  const queueValue =
    effective.explicitWorkQueueBackend === null
      ? bundled
        ? undefined
        : effective.environment.WORK_QUEUE_BACKEND?.trim()
      : (effective.explicitWorkQueueBackend ??
        effective.environment.WORK_QUEUE_BACKEND?.trim());
  if (queueValue && queueValue !== "local" && queueValue !== "bullmq") {
    throw new Error('WORK_QUEUE_BACKEND must be "local" or "bullmq"');
  }
  const queue: RuntimeRequirements["queue"] =
    queueValue === "local" || queueValue === "bullmq"
      ? queueValue
      : effective.config.dependencyMode === "bundled-local"
        ? "local"
        : "bullmq";
  return {
    components,
    processes,
    queue,
    native: bundled ? ["postgres", "llama-server"] : [],
    models: bundled
      ? localPrivacy
        ? ["embedding", "privacy"]
        : ["embedding"]
      : []
  };
}
