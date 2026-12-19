import {
  isHistoryPreference,
  type HistoryPreference
} from "@koed-labs/shared/historical-ingestion-progress";
import { resourceOverridesSchema } from "./performance-schema.js";
import type {
  PerformancePreference,
  ResourceOverrides
} from "./performance-contract.js";
import {
  existsSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import type { KoedServerPaths } from "./paths.js";
import {
  DEFAULT_RESOURCE_PROFILE,
  isResourceProfile,
  type ResourceProfile
} from "./resource-profile.js";

export type KoedServerRuntimeMode = "local-personal" | "external" | "developer";
export type KoedDependencyMode = "bundled-local" | "external";
export type HardwareAccelerationPreference = "auto" | "cpu";

export interface KoedServerConfig {
  runtimeMode: KoedServerRuntimeMode;
  dependencyMode: KoedDependencyMode;
  codexTranscriptWatcherEnabled: boolean;
  claudeTranscriptWatcherEnabled: boolean;
  piTranscriptWatcherEnabled: boolean;
  codexGlobalMemoryGuidanceEnabled: boolean;
  hardwareAcceleration: HardwareAccelerationPreference;
  resourceProfile: ResourceProfile;
  resourceOverrides?: ResourceOverrides;
  historicalImportLookbackDays?: HistoryPreference;
  external?: {
    databaseUrl?: string;
    redisUrl?: string;
    embeddingServiceUrl?: string;
    privacyServiceUrl?: string;
  };
}

export const defaultKoedServerConfig: KoedServerConfig = {
  runtimeMode: "local-personal",
  dependencyMode: "bundled-local",
  codexTranscriptWatcherEnabled: true,
  claudeTranscriptWatcherEnabled: true,
  piTranscriptWatcherEnabled: true,
  codexGlobalMemoryGuidanceEnabled: true,
  hardwareAcceleration: "auto",
  resourceProfile: DEFAULT_RESOURCE_PROFILE
};

export interface KoedServerConfigDeps {
  existsSync?: typeof existsSync;
  readFileSync?: typeof readFileSync;
  writeFileSync?: typeof writeFileSync;
  renameSync?: typeof renameSync;
  rmSync?: typeof rmSync;
  strict?: boolean;
}

const trim = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const runtimeMode = (
  value: string | undefined
): KoedServerRuntimeMode | undefined =>
  value === "local-personal" || value === "external" || value === "developer"
    ? value
    : undefined;

const dependencyMode = (
  value: string | undefined
): KoedDependencyMode | undefined =>
  value === "external" || value === "bundled-local" ? value : undefined;

const codexTranscriptWatcherSetting = (
  value: string | boolean | undefined
): boolean | undefined => {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return undefined;
};

const claudeTranscriptWatcherSetting = codexTranscriptWatcherSetting;
const piTranscriptWatcherSetting = codexTranscriptWatcherSetting;
const booleanSetting = codexTranscriptWatcherSetting;

const hardwareAccelerationPreference = (
  value: unknown,
  source: string
): HardwareAccelerationPreference | undefined =>
  value === undefined
    ? undefined
    : value === "auto" || value === "cpu"
      ? value
      : (() => {
          throw new Error(`${source} must be auto or cpu`);
        })();

const resourceProfilePreference = (
  value: unknown,
  source: string
): ResourceProfile | undefined =>
  value === undefined || value === ""
    ? undefined
    : isResourceProfile(value)
      ? value
      : (() => {
          throw new Error(`${source} must be low, balanced, or full`);
        })();

// Non-strict callers (service start, status) must tolerate a bad server.json,
// so keep each valid override and ignore the rest, as for other settings.
const lenientResourceOverrides = (value: unknown): ResourceOverrides => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const overrides: ResourceOverrides = {};
  for (const key of Object.keys(
    resourceOverridesSchema.shape
  ) as (keyof ResourceOverrides)[]) {
    const parsed = resourceOverridesSchema.shape[key].safeParse(
      (value as Record<string, unknown>)[key]
    );
    if (parsed.success && parsed.data !== undefined)
      overrides[key] = parsed.data;
  }
  return overrides;
};

const readConfig = (
  paths: KoedServerPaths,
  deps: Required<Pick<KoedServerConfigDeps, "existsSync" | "readFileSync">> &
    Pick<KoedServerConfigDeps, "strict">
): Partial<KoedServerConfig> => {
  if (!deps.existsSync(paths.serverConfigPath)) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(
      deps.readFileSync(paths.serverConfigPath, "utf8") as string
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected a JSON object");
    }
    const record = parsed as Record<string, unknown>;
    // The atomic native pointer change commits both the new runtime and
    // its requested acceleration preference, even if the installer dies immediately.
    if (record.pendingAutoSelection !== undefined) {
      if (
        record.pendingCpuSelection !== undefined ||
        typeof record.pendingAutoSelection !== "string" ||
        !/^[a-f0-9]{64}$/.test(record.pendingAutoSelection)
      )
        throw new Error("Invalid pending automatic selection.");
      if (
        readlinkSync(resolve(paths.koedHome, "runtime/native/current")) ===
        "selections/" + record.pendingAutoSelection
      )
        record.hardwareAcceleration = "auto";
    }
    if (record.pendingCpuSelection !== undefined) {
      if (
        typeof record.pendingCpuSelection !== "string" ||
        !/^[a-f0-9]{64}$/.test(record.pendingCpuSelection)
      )
        throw new Error("Invalid pending CPU selection.");
      if (
        readlinkSync(resolve(paths.koedHome, "runtime/native/current")) ===
        "selections/" + record.pendingCpuSelection
      )
        record.hardwareAcceleration = "cpu";
    }
    if (!deps.strict) return record as Partial<KoedServerConfig>;
    const stringFields = ["runtimeMode", "dependencyMode"];
    const booleanFields = [
      "codexTranscriptWatcherEnabled",
      "claudeTranscriptWatcherEnabled",
      "piTranscriptWatcherEnabled",
      "codexGlobalMemoryGuidanceEnabled"
    ];
    for (const field of stringFields) {
      if (record[field] !== undefined && typeof record[field] !== "string") {
        throw new Error(`${field} must be a string`);
      }
    }
    if (
      record.runtimeMode !== undefined &&
      !runtimeMode(record.runtimeMode as string)
    ) {
      throw new Error(
        "runtimeMode must be local-personal, external, or developer"
      );
    }
    if (
      record.dependencyMode !== undefined &&
      !dependencyMode(record.dependencyMode as string)
    ) {
      throw new Error("dependencyMode must be bundled-local or external");
    }
    for (const field of booleanFields) {
      if (record[field] !== undefined && typeof record[field] !== "boolean") {
        throw new Error(`${field} must be a boolean`);
      }
    }
    if (record.hardwareAcceleration !== undefined) {
      hardwareAccelerationPreference(
        record.hardwareAcceleration,
        "server.json hardwareAcceleration"
      );
    }
    if (
      record.historicalImportLookbackDays !== undefined &&
      !isHistoryPreference(record.historicalImportLookbackDays)
    )
      throw new Error(
        "historicalImportLookbackDays must be none, all or a positive whole number of days"
      );
    resourceOverridesSchema.parse(record.resourceOverrides ?? {});
    resourceProfilePreference(
      record.resourceProfile,
      "server.json resourceProfile"
    );
    if (
      record.external !== undefined &&
      (!record.external ||
        typeof record.external !== "object" ||
        Array.isArray(record.external))
    ) {
      throw new Error("external must be an object");
    }
    if (record.external && typeof record.external === "object") {
      const external = record.external as Record<string, unknown>;
      const supportedExternalFields = [
        "databaseUrl",
        "redisUrl",
        "embeddingServiceUrl",
        "privacyServiceUrl"
      ];
      for (const [field, value] of Object.entries(external)) {
        if (!supportedExternalFields.includes(field)) {
          throw new Error(`external.${field} is not supported`);
        }
        if (value !== undefined && typeof value !== "string") {
          throw new Error(`external.${field} must be a string`);
        }
      }
    }
    return record as Partial<KoedServerConfig>;
  } catch (error) {
    if (!deps.strict) return {};
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read ${paths.serverConfigPath}: ${message}`, {
      cause: error
    });
  }
};

export const resolveKoedServerConfig = (
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv = process.env,
  deps: KoedServerConfigDeps = {}
): KoedServerConfig => {
  const file = readConfig(paths, {
    existsSync: deps.existsSync ?? existsSync,
    readFileSync: deps.readFileSync ?? readFileSync,
    strict: deps.strict
  });
  if (deps.strict) {
    if (
      environment.KOED_RUNTIME_MODE !== undefined &&
      !runtimeMode(environment.KOED_RUNTIME_MODE)
    ) {
      throw new Error(
        "KOED_RUNTIME_MODE must be local-personal, external, or developer"
      );
    }
    if (
      environment.KOED_DEPENDENCY_MODE !== undefined &&
      !dependencyMode(environment.KOED_DEPENDENCY_MODE)
    ) {
      throw new Error("KOED_DEPENDENCY_MODE must be bundled-local or external");
    }
  }
  const resolvedRuntimeMode =
    runtimeMode(environment.KOED_RUNTIME_MODE) ??
    runtimeMode(file.runtimeMode) ??
    defaultKoedServerConfig.runtimeMode;
  const resolvedTranscriptWatcherSetting =
    codexTranscriptWatcherSetting(
      environment.MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED
    ) ?? codexTranscriptWatcherSetting(file.codexTranscriptWatcherEnabled);
  const resolvedClaudeTranscriptWatcherSetting =
    claudeTranscriptWatcherSetting(
      environment.MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED
    ) ?? claudeTranscriptWatcherSetting(file.claudeTranscriptWatcherEnabled);
  const resolvedPiTranscriptWatcherSetting =
    piTranscriptWatcherSetting(
      environment.MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED
    ) ?? piTranscriptWatcherSetting(file.piTranscriptWatcherEnabled);
  if (
    resolvedRuntimeMode === "external" &&
    (resolvedTranscriptWatcherSetting === true ||
      resolvedClaudeTranscriptWatcherSetting === true ||
      resolvedPiTranscriptWatcherSetting === true)
  ) {
    throw new Error(
      "Transcript Watchers cannot run in external runtime mode; run capture through a local-personal koed-server."
    );
  }
  return {
    runtimeMode: resolvedRuntimeMode,
    dependencyMode:
      dependencyMode(environment.KOED_DEPENDENCY_MODE) ??
      dependencyMode(file.dependencyMode) ??
      (resolvedRuntimeMode === "local-personal" ? "bundled-local" : "external"),
    codexTranscriptWatcherEnabled:
      resolvedTranscriptWatcherSetting ?? resolvedRuntimeMode !== "external",
    claudeTranscriptWatcherEnabled:
      resolvedClaudeTranscriptWatcherSetting ??
      resolvedRuntimeMode !== "external",
    piTranscriptWatcherEnabled:
      resolvedPiTranscriptWatcherSetting ?? resolvedRuntimeMode !== "external",
    codexGlobalMemoryGuidanceEnabled:
      booleanSetting(environment.KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED) ??
      booleanSetting(file.codexGlobalMemoryGuidanceEnabled) ??
      defaultKoedServerConfig.codexGlobalMemoryGuidanceEnabled,
    hardwareAcceleration:
      hardwareAccelerationPreference(
        environment.KOED_HARDWARE_ACCELERATION,
        "KOED_HARDWARE_ACCELERATION"
      ) ??
      hardwareAccelerationPreference(
        file.hardwareAcceleration,
        "server.json hardwareAcceleration"
      ) ??
      defaultKoedServerConfig.hardwareAcceleration,
    ...(isHistoryPreference(file.historicalImportLookbackDays)
      ? { historicalImportLookbackDays: file.historicalImportLookbackDays }
      : {}),
    resourceOverrides: deps.strict
      ? resourceOverridesSchema.parse(file.resourceOverrides ?? {})
      : lenientResourceOverrides(file.resourceOverrides),
    resourceProfile:
      resourceProfilePreference(
        trim(environment.KOED_RESOURCE_PROFILE),
        "KOED_RESOURCE_PROFILE"
      ) ??
      (deps.strict
        ? resourceProfilePreference(
            file.resourceProfile,
            "server.json resourceProfile"
          )
        : isResourceProfile(file.resourceProfile)
          ? file.resourceProfile
          : undefined) ??
      defaultKoedServerConfig.resourceProfile,
    external: {
      databaseUrl:
        trim(environment.KOED_EXTERNAL_DATABASE_URL) ??
        trim(environment.DATABASE_URL) ??
        trim(file.external?.databaseUrl),
      redisUrl:
        trim(environment.KOED_EXTERNAL_REDIS_URL) ??
        trim(environment.REDIS_URL) ??
        trim(file.external?.redisUrl),
      embeddingServiceUrl:
        trim(environment.KOED_EXTERNAL_EMBEDDING_SERVICE_URL) ??
        trim(environment.EMBEDDING_SERVICE_URL) ??
        trim(file.external?.embeddingServiceUrl),
      privacyServiceUrl:
        trim(environment.KOED_EXTERNAL_PRIVACY_SERVICE_URL) ??
        trim(environment.PRIVACY_SERVICE_URL) ??
        trim(file.external?.privacyServiceUrl)
    }
  };
};

const writeServerConfigAtomically = (
  paths: KoedServerPaths,
  config: unknown,
  deps: Pick<
    KoedServerConfigDeps,
    "writeFileSync" | "renameSync" | "rmSync"
  > = {}
): void => {
  mkdirSync(dirname(paths.serverConfigPath), { recursive: true, mode: 0o700 });
  const temporary = `${paths.serverConfigPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    (deps.writeFileSync ?? writeFileSync)(
      temporary,
      `${JSON.stringify(config, null, 2)}\n`,
      { mode: 0o600 }
    );
    (deps.renameSync ?? renameSync)(temporary, paths.serverConfigPath);
  } catch (error) {
    (deps.rmSync ?? rmSync)(temporary, { force: true });
    throw error;
  }
};

export const writeKoedServerConfig = (
  paths: KoedServerPaths,
  config: KoedServerConfig,
  deps: Pick<
    KoedServerConfigDeps,
    "writeFileSync" | "renameSync" | "rmSync"
  > = {}
): void => {
  writeServerConfigAtomically(paths, config, deps);
};

export const writeCodexGlobalMemoryGuidancePreference = (
  paths: KoedServerPaths,
  enabled: boolean,
  deps: KoedServerConfigDeps = {}
): void => {
  const fileExists = deps.existsSync ?? existsSync;
  const read = deps.readFileSync ?? readFileSync;
  let existing: Record<string, unknown> = {};
  if (fileExists(paths.serverConfigPath)) {
    try {
      const parsed: unknown = JSON.parse(
        read(paths.serverConfigPath, "utf8") as string
      );
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("expected a JSON object");
      }
      existing = parsed as Record<string, unknown>;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Cannot update Codex memory guidance preference because ${paths.serverConfigPath} is malformed: ${message}.`,
        { cause: error }
      );
    }
  }
  writeServerConfigAtomically(
    paths,
    { ...existing, codexGlobalMemoryGuidanceEnabled: enabled },
    deps
  );
};

// Preserve unrelated Operator data. Settings holds stopped-runtime authority.
// The history upgrade holds the supervisor lock before services start.
export function writePerformancePreference(
  paths: KoedServerPaths,
  preference: PerformancePreference
): void {
  patchPreferences(paths, {
    resourceProfile: preference.profile,
    resourceOverrides: resourceOverridesSchema.parse(preference.overrides)
  });
}
export function writeHistoryPreference(
  paths: KoedServerPaths,
  lookbackDays: HistoryPreference
) {
  if (!isHistoryPreference(lookbackDays))
    throw new Error("Invalid history lookback.");
  patchPreferences(paths, { historicalImportLookbackDays: lookbackDays });
}
// Only the stopped installer stages and finalizes this field. Preserve all
// unrelated Operator configuration, including fields from newer launchers.
export function stageCpuPreference(
  paths: KoedServerPaths,
  selectionId: string
) {
  if (!/^[a-f0-9]{64}$/.test(selectionId))
    throw new Error("Invalid CPU selection.");
  patchPreferences(paths, { pendingCpuSelection: selectionId });
}

export function stageAutoPreference(
  paths: KoedServerPaths,
  selectionId: string
) {
  if (!/^[a-f0-9]{64}$/.test(selectionId))
    throw new Error("Invalid automatic selection.");
  patchPreferences(paths, { pendingAutoSelection: selectionId });
}

export function settleCpuPreference(paths: KoedServerPaths) {
  if (!existsSync(paths.serverConfigPath)) return;
  const config = resolveKoedServerConfig(paths, {}, { strict: true });
  const raw = JSON.parse(
    readFileSync(paths.serverConfigPath, "utf8")
  ) as Record<string, unknown>;
  if (
    raw.pendingCpuSelection === undefined &&
    raw.pendingAutoSelection === undefined
  )
    return;
  delete raw.pendingAutoSelection;
  delete raw.pendingCpuSelection;
  writeServerConfigAtomically(paths, {
    ...raw,
    hardwareAcceleration: config.hardwareAcceleration
  });
}

function patchPreferences(
  paths: KoedServerPaths,
  patch: Partial<KoedServerConfig> & {
    pendingCpuSelection?: string;
    pendingAutoSelection?: string;
  }
) {
  resolveKoedServerConfig(paths, {}, { strict: true });
  const existing = existsSync(paths.serverConfigPath)
    ? (JSON.parse(readFileSync(paths.serverConfigPath, "utf8")) as Record<
        string,
        unknown
      >)
    : {};
  writeServerConfigAtomically(paths, {
    ...existing,
    ...patch
  });
}
