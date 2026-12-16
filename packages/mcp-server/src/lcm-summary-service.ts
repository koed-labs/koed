import {
  type LocalMemoryAgentSettingRecord,
  localMemoryAgentSettingFor,
  type MemoryApiClient,
  workerOverridesFromLocalMemorySetting
} from "./index.js";
import { resolveLocalMemoryAgentConfig } from "./ai-client-assignment.js";
import {
  resolveLcmSummaryWorkerConfig,
  summarizePendingLcmNodes,
  type LcmSummaryWorkerConfig
} from "./lcm-summary-worker.js";
import { generatePendingSessionTitles } from "./session-title-worker.js";

export interface LcmSummaryServiceConfig {
  initialDelayMs: number;
  pushDelayMs: number;
  intervalMs: number;
  batchLimit: number;
  titleBatchLimit: number;
  titleMinUserEvents: number;
}

export interface LcmSummaryServiceHandle {
  stop(): void;
  trigger(
    reason?: string,
    options?: {
      limit?: number;
      workerConfig?: LcmSummaryWorkerConfig;
    }
  ): Promise<{
    ran: boolean;
    skippedReason?: "already_running" | "stopped";
    result?: unknown;
    error?: string;
  }>;
  nudge(
    reason?: string,
    options?: {
      limit?: number;
      workerConfig?: LcmSummaryWorkerConfig;
    }
  ): void;
  snapshot(): {
    running: boolean;
    stopped: boolean;
    lastRunAt: string | null;
    lastSuccessAt: string | null;
    lastResult: unknown;
    lastError: string | null;
  };
}

const envValue = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value ? value : undefined;
};

const positiveIntEnv = (
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number
): number => {
  const parsed = Number.parseInt(envValue(env, name) ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export type LcmSummaryWorkerConfigOverrides = Partial<
  Pick<
    LcmSummaryWorkerConfig,
    | "provider"
    | "aiClientInstanceId"
    | "model"
    | "reasoningEffort"
    | "timeoutMs"
    | "maxAttempts"
    | "retryDelayMs"
    | "concurrency"
    | "maxPromptTokens"
    | "executablePath"
    | "cwd"
  >
>;

const definedWorkerOverrides = (
  overrides: LcmSummaryWorkerConfigOverrides = {}
): LcmSummaryWorkerConfigOverrides =>
  Object.fromEntries(
    Object.entries(overrides).filter(([, value]) => value !== undefined)
  ) as LcmSummaryWorkerConfigOverrides;

export const resolveLcmSummaryWorkerConfigFromSettings = (
  env: NodeJS.ProcessEnv,
  settings: LocalMemoryAgentSettingRecord[],
  overrides: LcmSummaryWorkerConfigOverrides = {},
  flowKey: "lcm_summary" | "session_title" = "lcm_summary"
): LcmSummaryWorkerConfig => {
  const persistedWorkerOverrides = workerOverridesFromLocalMemorySetting(
    localMemoryAgentSettingFor(settings, flowKey)
  );
  return resolveLcmSummaryWorkerConfig(env, {
    ...(persistedWorkerOverrides ?? {}),
    ...definedWorkerOverrides(overrides)
  });
};

export const resolvePersistedLcmSummaryWorkerConfig = async (
  client: Pick<
    MemoryApiClient,
    "listLocalMemoryAgentSettings" | "listAiClientInstances"
  >,
  env: NodeJS.ProcessEnv = process.env,
  overrides: LcmSummaryWorkerConfigOverrides = {},
  fallbackConfig?: LcmSummaryWorkerConfig,
  flowKey: "lcm_summary" | "session_title" = "lcm_summary"
): Promise<LcmSummaryWorkerConfig> =>
  resolveLocalMemoryAgentConfig({
    client,
    flowKey,
    fallback: () =>
      fallbackConfig ?? resolveLcmSummaryWorkerConfig(env, overrides),
    fromSetting: (setting) =>
      resolveLcmSummaryWorkerConfig(env, {
        ...workerOverridesFromLocalMemorySetting(setting),
        ...definedWorkerOverrides(overrides)
      })
  });

export const resolveLcmSummaryServiceConfig = (
  env: NodeJS.ProcessEnv = process.env
): LcmSummaryServiceConfig => ({
  initialDelayMs: positiveIntEnv(
    env,
    "MEMORY_LCM_BACKGROUND_INITIAL_DELAY_MS",
    30_000
  ),
  pushDelayMs: positiveIntEnv(
    env,
    "MEMORY_LCM_BACKGROUND_PUSH_DELAY_MS",
    10_000
  ),
  intervalMs: positiveIntEnv(
    env,
    "MEMORY_LCM_BACKGROUND_INTERVAL_MS",
    1_800_000
  ),
  batchLimit: positiveIntEnv(env, "MEMORY_LCM_BACKGROUND_BATCH_LIMIT", 2),
  titleBatchLimit: positiveIntEnv(
    env,
    "MEMORY_SESSION_TITLE_BACKGROUND_BATCH_LIMIT",
    5
  ),
  titleMinUserEvents: positiveIntEnv(
    env,
    "MEMORY_SESSION_TITLE_MIN_USER_EVENTS",
    3
  )
});

export const startLcmSummaryService = (
  client: MemoryApiClient,
  options: {
    serviceConfig?: LcmSummaryServiceConfig;
    workerConfig?: LcmSummaryWorkerConfig;
    titleWorkerConfig?: LcmSummaryWorkerConfig;
  } = {}
): LcmSummaryServiceHandle | null => {
  const serviceConfig =
    options.serviceConfig ?? resolveLcmSummaryServiceConfig();
  const fallbackWorkerConfig = options.workerConfig;
  let timer: NodeJS.Timeout | undefined;
  let wakeScheduled = false;
  let running = false;
  let rerunRequested = false;
  let stopped = false;
  let lastRunAt: string | null = null;
  let lastSuccessAt: string | null = null;
  let lastResult: unknown = null;
  let lastError: string | null = null;

  const schedule = (delayMs: number) => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      void run("timer");
    }, delayMs);
  };

  const nudge = (
    reason = "nudge",
    runOptions: {
      limit?: number;
      workerConfig?: LcmSummaryWorkerConfig;
    } = {}
  ) => {
    if (stopped) {
      return;
    }
    if (running) {
      rerunRequested = true;
      return;
    }
    if (wakeScheduled) return;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    wakeScheduled = true;
    timer = setTimeout(() => {
      void run(reason, runOptions);
    }, serviceConfig.pushDelayMs);
  };

  const run = async (
    reason = "manual",
    runOptions: {
      limit?: number;
      workerConfig?: LcmSummaryWorkerConfig;
    } = {}
  ) => {
    if (stopped) {
      return { ran: false, skippedReason: "stopped" as const };
    }
    if (running) {
      return { ran: false, skippedReason: "already_running" as const };
    }
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    wakeScheduled = false;
    running = true;
    let batchWasFull = false;
    void reason;
    lastRunAt = new Date().toISOString();
    try {
      const currentWorkerConfig = await resolvePersistedLcmSummaryWorkerConfig(
        client,
        process.env,
        {},
        runOptions.workerConfig ?? fallbackWorkerConfig
      );
      const titleWorkerConfig = await resolvePersistedLcmSummaryWorkerConfig(
        client,
        process.env,
        {},
        options.titleWorkerConfig ?? fallbackWorkerConfig,
        "session_title"
      );
      const sessionTitles = await generatePendingSessionTitles(client, {
        limit: serviceConfig.titleBatchLimit,
        minUserEvents: serviceConfig.titleMinUserEvents,
        config: titleWorkerConfig
      });
      const lcmSummaries = await summarizePendingLcmNodes(client, {
        limit: runOptions.limit ?? serviceConfig.batchLimit,
        config: currentWorkerConfig
      });
      lastResult = {
        sessionTitles,
        lcmSummaries
      };
      batchWasFull =
        lcmSummaries.requestedLimit > 0 &&
        lcmSummaries.submittedCount === lcmSummaries.requestedLimit;
      lastError = null;
      lastSuccessAt = new Date().toISOString();
      return { ran: true, result: lastResult };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      return { ran: true, error: lastError };
    } finally {
      running = false;
      const shouldContinue = rerunRequested || batchWasFull;
      rerunRequested = false;
      schedule(
        shouldContinue ? serviceConfig.pushDelayMs : serviceConfig.intervalMs
      );
    }
  };

  schedule(serviceConfig.initialDelayMs);

  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
      }
    },
    trigger: run,
    nudge,
    snapshot() {
      return {
        running,
        stopped,
        lastRunAt,
        lastSuccessAt,
        lastResult,
        lastError
      };
    }
  };
};
