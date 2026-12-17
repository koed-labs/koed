import {
  isSupportedAiClientDriverId,
  isSupportedMemoryModelDriverId,
  type SupportedMemoryModelDriverId
} from "./ai-client-contract.js";

export const memoryModelFlowKeys = [
  "mcp_memory_answer",
  "lcm_summary",
  "session_title",
  "curated_memory_review"
] as const;
export type MemoryModelFlowKey = (typeof memoryModelFlowKeys)[number];
export const localAiClientFlowKeys = [
  "conversations",
  ...memoryModelFlowKeys
] as const;
export type LocalAiClientFlowKey = (typeof localAiClientFlowKeys)[number];

export interface LocalAiClientRuntimeAssignment {
  provider: SupportedMemoryModelDriverId;
  ai_client_instance_id: string;
  model: string;
  reasoning_effort: string;
  timeout_ms: number;
  max_attempts: number;
}

export interface LocalAiClientDefault {
  source: "environment" | "code";
  available: boolean;
  persistable?: boolean;
  assignment: LocalAiClientRuntimeAssignment | null;
  executionLimits?: Pick<
    LocalAiClientRuntimeAssignment,
    "timeout_ms" | "max_attempts"
  >;
  reason: string | null;
}

type FlowSpec = {
  prefix: string;
  timeoutMs: number;
  parseTimeout: (raw: string | undefined, fallback: number) => number;
  parseAttempts: (raw: string | undefined, fallback: number) => number;
};

const parsedInteger = (raw: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const minimumInteger = (raw: string | undefined, fallback: number): number =>
  Math.max(1, parsedInteger(raw, fallback));
const curatedTimeout = (raw: string | undefined, fallback: number): number =>
  Math.max(1_000, parsedInteger(raw, fallback));
const answerTimeout = (raw: string | undefined, fallback: number): number =>
  Math.min(1_800_000, Math.max(1_000, parsedInteger(raw, fallback)));
const answerAttempts = (raw: string | undefined, fallback: number): number =>
  Math.min(25, Math.max(1, parsedInteger(raw, fallback)));

export const localAiClientDefaultSpec: Record<LocalAiClientFlowKey, FlowSpec> =
  {
    conversations: {
      prefix: "KOED_CONVERSATIONS",
      timeoutMs: 120_000,
      parseTimeout: answerTimeout,
      parseAttempts: answerAttempts
    },
    mcp_memory_answer: {
      prefix: "MEMORY_ANSWER",
      timeoutMs: 1_800_000,
      parseTimeout: answerTimeout,
      parseAttempts: answerAttempts
    },
    lcm_summary: {
      prefix: "MEMORY_LCM_SUMMARY",
      timeoutMs: 120_000,
      parseTimeout: minimumInteger,
      parseAttempts: minimumInteger
    },
    session_title: {
      prefix: "MEMORY_LCM_SUMMARY",
      timeoutMs: 120_000,
      parseTimeout: minimumInteger,
      parseAttempts: minimumInteger
    },
    curated_memory_review: {
      prefix: "MEMORY_CURATED_REVIEW",
      timeoutMs: 90_000,
      parseTimeout: curatedTimeout,
      parseAttempts: minimumInteger
    }
  };

export const codeDefaultAssignmentFor = (
  flowKey: LocalAiClientFlowKey
): LocalAiClientRuntimeAssignment => ({
  provider: "codex",
  ai_client_instance_id: "codex.default",
  model: "gpt-5.6-luna",
  reasoning_effort: "low",
  timeout_ms: localAiClientDefaultSpec[flowKey].timeoutMs,
  max_attempts: 2
});

export const documentDefault = (
  assignment: LocalAiClientRuntimeAssignment
): LocalAiClientDefault => ({
  source: "code",
  available: true,
  persistable:
    assignment.timeout_ms <= 1_800_000 && assignment.max_attempts <= 25,
  assignment,
  reason:
    assignment.timeout_ms <= 1_800_000 && assignment.max_attempts <= 25
      ? null
      : "Effective runtime default exceeds persisted assignment limits; choose bounded values before saving."
});

const unavailable = (
  source: "environment" | "code",
  reason: string,
  executionLimits: NonNullable<LocalAiClientDefault["executionLimits"]>
): LocalAiClientDefault => ({
  source,
  available: false,
  persistable: false,
  assignment: null,
  executionLimits,
  reason
});

/** Resolve User-independent runtime default. User settings take precedence outside this resolver. */
export const environmentDefaultFor = (
  flowKey: LocalAiClientFlowKey,
  documented: LocalAiClientDefault | undefined,
  environment: NodeJS.ProcessEnv
): LocalAiClientDefault => {
  const spec = localAiClientDefaultSpec[flowKey];
  const base = documented?.assignment;
  const value = (suffix: string): string | undefined => {
    const raw = environment[`${spec.prefix}_${suffix}`]?.trim();
    return raw || undefined;
  };
  const timeoutSuffix =
    flowKey === "mcp_memory_answer" ? "HARD_TIMEOUT_MS" : "TIMEOUT_MS";
  const hasEnvironmentValue = [
    "PROVIDER",
    "AI_CLIENT_INSTANCE",
    "MODEL",
    "REASONING_EFFORT",
    timeoutSuffix,
    "MAX_ATTEMPTS"
  ].some((suffix) => value(suffix) !== undefined);
  // Timeouts and retries still apply when the provider or model cannot be resolved.
  const fallback = base ?? codeDefaultAssignmentFor(flowKey);
  const executionLimits = {
    timeout_ms: spec.parseTimeout(value(timeoutSuffix), fallback.timeout_ms),
    max_attempts: spec.parseAttempts(
      value("MAX_ATTEMPTS"),
      fallback.max_attempts
    )
  };
  if (!base) {
    return unavailable(
      hasEnvironmentValue ? "environment" : "code",
      "No documented default is available.",
      executionLimits
    );
  }
  const provider = value("PROVIDER")?.toLowerCase() ?? base.provider;
  if (
    !isSupportedMemoryModelDriverId(provider) ||
    (flowKey === "conversations" && !isSupportedAiClientDriverId(provider))
  ) {
    return unavailable(
      "environment",
      "Environment provider is unsupported.",
      executionLimits
    );
  }
  const model =
    value("MODEL") ??
    (provider === "pi" ||
    provider === "grok-build" ||
    provider === "antigravity"
      ? null
      : provider === "claude"
        ? "haiku"
        : base.model);
  if (!model) {
    return unavailable(
      "environment",
      "Selected provider requires explicit model.",
      executionLimits
    );
  }
  const assignment: LocalAiClientRuntimeAssignment = {
    ...base,
    provider,
    ai_client_instance_id: value("AI_CLIENT_INSTANCE") ?? `${provider}.default`,
    model,
    reasoning_effort:
      value("REASONING_EFFORT") ??
      (provider === "antigravity" ||
      provider === "grok-build" ||
      (provider === "claude" && model === "haiku")
        ? "none"
        : base.reasoning_effort),
    ...executionLimits
  };
  return {
    ...documentDefault(assignment),
    source: hasEnvironmentValue ? "environment" : "code"
  };
};
