import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cpus } from "node:os";
import {
  createSettingsContext,
  createSettingsRpc,
  type SettingsOptions
} from "./runtime-settings.js";
import {
  resolveKoedServerConfig,
  writePerformancePreference
} from "./config.js";
import { withStoppedRuntime } from "./generation-lifecycle.js";
import {
  PerformanceChoiceRejectedError,
  resourceProfileValues,
  type PerformanceSnapshot,
  type ResourceValues
} from "./performance-contract.js";
import { performanceChoiceSchema } from "./performance-schema.js";
import { resourceVariables } from "./resource-profile.js";

// Read each variable the way its component does. null means the component
// ignores the value and uses its own default, which matches Balanced.
const positiveInteger = (raw: string): number | null => {
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : null;
};
const readers: Record<keyof ResourceValues, (raw: string) => number | null> = {
  // process-priority.ts resolveBackgroundNice
  backgroundNice: (raw) =>
    /^\d+$/.test(raw) && Number(raw) <= 19 ? Number(raw) : null,
  // embedding-service env-config.ts intEnv
  embeddingThreads: positiveInteger,
  // codex-transcript-watcher.ts positiveInt
  transcriptPollMs: (raw) => {
    const value = positiveInteger(raw);
    return value === null ? null : Math.min(value, 60_000);
  }
};

export function createPerformanceManagement(
  options: SettingsOptions & { cpuCount?: number }
) {
  const { paths } = options;
  const { read, owner } = createSettingsContext(options, "performance");
  const inspect = async (): Promise<PerformanceSnapshot> => {
    const { environment, config, lifecycle, readOnlyReason } = await read();
    const cpuCount = Math.max(1, options.cpuCount ?? cpus().length);
    const overrides = config.resourceOverrides ?? {};
    const effective = {
      ...resourceProfileValues(config.resourceProfile, cpuCount),
      ...overrides
    };
    const managed: PerformanceSnapshot["managed"] = {};
    const invalid: PerformanceSnapshot["invalid"] = {};
    const explicit: Record<string, string> = {};
    const defaults = resourceProfileValues("balanced", cpuCount);
    for (const key of Object.keys(
      resourceVariables
    ) as (keyof ResourceValues)[]) {
      const name = resourceVariables[key].find((variable) =>
        environment[variable]?.trim()
      );
      if (!name) continue;
      const raw = environment[name]!.trim();
      const value = readers[key](raw);
      effective[key] = value ?? defaults[key];
      if (value === null)
        invalid[key] = `${name} is not valid, so ${defaults[key]} is used.`;
      managed[key] = "Managed by the environment";
      explicit[name] = environment[name]!;
    }
    if (config.dependencyMode === "external")
      managed.embeddingThreads = "Managed by the external Embedding Service";
    const profileManaged = !!environment.KOED_RESOURCE_PROFILE?.trim();
    const revision = createHash("sha256")
      .update(
        JSON.stringify([
          existsSync(paths.serverConfigPath)
            ? readFileSync(paths.serverConfigPath, "utf8")
            : null,
          explicit,
          environment.KOED_RESOURCE_PROFILE,
          config.runtimeMode,
          config.dependencyMode,
          owner,
          readOnlyReason,
          managed,
          cpuCount
        ])
      )
      .digest("hex");
    return {
      revision,
      runtimeEpoch: lifecycle.epoch,
      runtimeState: lifecycle.state,
      cpuCount,
      preference: { profile: config.resourceProfile, overrides },
      effective,
      profileManaged,
      managed,
      invalid,
      readOnlyReason
    };
  };
  return {
    inspect,
    async save(input: unknown) {
      const parsed = performanceChoiceSchema.safeParse(input);
      if (!parsed.success)
        throw new PerformanceChoiceRejectedError(
          "Performance settings are not valid."
        );
      const choice = parsed.data;
      const reject = (message: string): never => {
        throw new PerformanceChoiceRejectedError(message);
      };
      return withStoppedRuntime(paths, owner, async () => {
        const current = await inspect();
        if (current.readOnlyReason) reject(current.readOnlyReason);
        if (current.revision !== choice.expectedRevision)
          reject(
            "Performance settings changed. Discard your draft and try again."
          );
        if (
          current.profileManaged &&
          choice.profile !== current.preference.profile
        )
          reject("The environment controls the resource profile.");
        const saved = resolveKoedServerConfig(paths, {}, { strict: true });
        const overrides = { ...choice.overrides };
        for (const key of Object.keys(
          current.managed
        ) as (keyof ResourceValues)[]) {
          if (
            overrides[key] !== undefined &&
            overrides[key] !== saved.resourceOverrides?.[key]
          )
            reject(`${current.managed[key]}.`);
        }
        if (
          overrides.embeddingThreads !== undefined &&
          overrides.embeddingThreads > current.cpuCount
        )
          reject(
            "Choose no more embedding threads than the available logical CPUs."
          );
        writePerformancePreference(paths, {
          profile: current.profileManaged
            ? saved.resourceProfile
            : choice.profile,
          overrides
        });
        return inspect();
      });
    }
  };
}

export function createDesktopPerformanceRpcHandler(options: {
  manager: ReturnType<typeof createPerformanceManagement>;
  nonce: string;
  send: (value: Record<string, unknown>) => void;
}) {
  return createSettingsRpc("performance", performanceChoiceSchema, options);
}
