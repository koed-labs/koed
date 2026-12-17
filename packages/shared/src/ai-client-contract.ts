export const aiClientIdentifierPattern =
  /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+){0,7}$/;

export type AiClientDriverId = string;
export type AiClientInstanceId = string;
export type SupportedAiClientDriverId = "codex" | "claude" | "pi";
export const aiClientPermissionModes = [
  "supervised",
  "auto_edit",
  "auto",
  "full_access"
] as const;
export type AiClientPermissionMode = (typeof aiClientPermissionModes)[number];

/** Settings selected for one managed Conversation turn; ownership never changes here. */
export type ManagedConversationSettings = {
  model: string;
  reasoningEffort: string | null;
  permissionMode: AiClientPermissionMode;
};

export type ManagedConversationSettingsChange = {
  expected: ManagedConversationSettings;
  next: ManagedConversationSettings;
};

export const managedConversationSettingsKey = (
  settings: ManagedConversationSettings
): string =>
  JSON.stringify([
    settings.model,
    settings.reasoningEffort,
    settings.permissionMode
  ]);

export const parseManagedConversationSettings = (
  value: unknown
): ManagedConversationSettings => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Conversation settings must be an object.");
  }
  const settings = value as Record<string, unknown>;
  const bounded = (text: unknown, maximum: number): text is string =>
    typeof text === "string" &&
    text.length > 0 &&
    text.trim() === text &&
    text.length <= maximum;
  if (
    Object.keys(settings).length !== 3 ||
    !bounded(settings.model, 512) ||
    !(
      settings.reasoningEffort === null || bounded(settings.reasoningEffort, 64)
    ) ||
    !aiClientPermissionModes.includes(
      settings.permissionMode as AiClientPermissionMode
    )
  ) {
    throw new TypeError("Conversation settings are invalid.");
  }
  return {
    model: settings.model,
    reasoningEffort: settings.reasoningEffort,
    permissionMode: settings.permissionMode as AiClientPermissionMode
  };
};
export type AiClientPermissionModeSupport =
  | "supported"
  | "requires_bridge"
  | "unsupported";
export interface AiClientPermissionContract {
  defaultPermissionMode: AiClientPermissionMode;
  permissionModes: Array<{
    mode: AiClientPermissionMode;
    support: AiClientPermissionModeSupport;
  }>;
}

export const supportedAiClientDriverIds = ["codex", "claude", "pi"] as const;
export const supportedMemoryModelDriverIds = [
  ...supportedAiClientDriverIds,
  "antigravity",
  "grok-build"
] as const;
export type SupportedMemoryModelDriverId =
  (typeof supportedMemoryModelDriverIds)[number];
export const aiClientDriverIdMaxLength = 96;
export const aiClientInstanceIdMaxLength = 128;
export const aiClientDiagnosticCodeMaxLength = 160;
export const aiClientDiagnosticMessageMaxLength = 2000;

export const aiClientCapabilityIds = {
  setup: "setup",
  check: "check",
  repair: "repair",
  remove: "remove",
  automaticCapture: "automatic_capture",
  mcpRecall: "mcp_recall",
  localSynthesis: "local_synthesis",
  managedConversationStart: "managed_conversation_start",
  managedConversationResume: "managed_conversation_resume",
  managedConversationSend: "managed_conversation_send",
  managedConversationCancel: "managed_conversation_cancel",
  approvals: "approvals",
  streaming: "streaming",
  durableMemoryAnswer: "durable_memory_answer",
  hostTaskNotifications: "host_task_notifications",
  modelContinuationDuringTool: "model_continuation_during_tool",
  sessionIdentity: "session_identity",
  handoff: "handoff",
  fork: "fork",
  slashCommandDiscovery: "slash_command_discovery"
} as const;

export type AiClientCapabilityId =
  (typeof aiClientCapabilityIds)[keyof typeof aiClientCapabilityIds];

export type AiClientCapabilitySupport =
  | "supported"
  | "requires_bridge"
  | "unsupported";
export type AiClientCapabilityReadiness =
  | "ready"
  | "not_ready"
  | "unauthenticated"
  | "unavailable"
  | "stale"
  | "unknown";
export type AiClientDiagnosticSeverity = "info" | "warning" | "error";
export type AiClientRecoveryActionId = "setup" | "check" | "repair" | "remove";

export interface AiClientDiagnostic {
  code: string;
  message: string;
  severity: AiClientDiagnosticSeverity;
  details?: Record<string, unknown>;
}

export interface AiClientRecoveryAction {
  id: AiClientRecoveryActionId;
  label: string;
  available: boolean;
}

export interface AiClientCapabilityDescriptor {
  id: AiClientCapabilityId;
  support: AiClientCapabilitySupport;
  readiness: AiClientCapabilityReadiness;
  diagnostics: AiClientDiagnostic[];
  recoveryAction?: AiClientRecoveryAction;
}

export interface AiClientModelIdentity {
  provider: string;
  model: string;
  fullId?: string;
}

export interface AiClientExecutionTarget {
  driverId: AiClientDriverId;
  instanceId: AiClientInstanceId;
  model: AiClientModelIdentity;
  reasoningEffort?: string;
}

export interface AiClientCapabilitySnapshot {
  driverId: AiClientDriverId;
  instanceId: AiClientInstanceId;
  displayName: string;
  clientVersion: string | null;
  authenticationState: "authenticated" | "unauthenticated" | "unknown";
  healthState: "healthy" | "unavailable" | "incompatible" | "error";
  capabilities: AiClientCapabilityDescriptor[];
  models: AiClientModelCapability[];
  diagnostics: AiClientDiagnostic[];
  observedAt: string;
  expiresAt: string;
}

export const assertAiClientDriverId = (value: string): AiClientDriverId => {
  if (!aiClientIdentifierPattern.test(value) || value.length > 96) {
    throw new Error("Invalid AI Client driver identifier");
  }
  return value;
};

export const assertAiClientInstanceId = (value: string): AiClientInstanceId => {
  if (!aiClientIdentifierPattern.test(value) || value.length > 128) {
    throw new Error("Invalid AI Client instance identifier");
  }
  return value;
};

export const isSupportedAiClientDriverId = (
  value: string
): value is SupportedAiClientDriverId =>
  supportedAiClientDriverIds.some((candidate) => candidate === value);

export const isSupportedMemoryModelDriverId = (
  value: string
): value is SupportedMemoryModelDriverId =>
  supportedMemoryModelDriverIds.some((candidate) => candidate === value);

export const defaultAiClientInstanceId = (
  driverId: SupportedAiClientDriverId
): AiClientInstanceId => `${driverId}.default`;

const supportedPermissionModes: Readonly<
  Record<SupportedAiClientDriverId, ReadonlySet<AiClientPermissionMode>>
> = Object.freeze({
  codex: new Set<AiClientPermissionMode>(aiClientPermissionModes),
  claude: new Set<AiClientPermissionMode>(aiClientPermissionModes),
  pi: new Set<AiClientPermissionMode>(aiClientPermissionModes)
});

export const aiClientPermissionContractFor = (
  driverId: SupportedAiClientDriverId
): AiClientPermissionContract => ({
  defaultPermissionMode: "full_access",
  permissionModes: aiClientPermissionModes.map((mode) => ({
    mode,
    support: supportedPermissionModes[driverId].has(mode)
      ? "supported"
      : "unsupported"
  }))
});

export type AiClientModelProvenance =
  | "reported"
  | "configured"
  | "known-compatible"
  | "last-known-good";

export interface AiClientModelCapability {
  id: string;
  displayName?: string;
  provider?: string;
  model?: string;
  fullId?: string;
  provenance: AiClientModelProvenance;
  supportedReasoningEfforts?: string[];
  options?: Record<string, unknown>;
}

const aiClientDiagnosticMessages: Record<string, string> = {
  antigravity_private_profile_required:
    "Set up a private Antigravity Memory Model profile first.",
  antigravity_private_profile_sign_in_required:
    "Sign in to the private Antigravity Memory Model profile.",
  antigravity_profile_customized:
    "Antigravity synthesis requires a clean signed-in CLI profile.",
  discovery_failed: "AI Client discovery failed.",
  profile_check: "AI Client profile check completed.",
  capability_snapshot_stale: "Capability snapshot is stale.",
  capability_snapshot_unknown: "Capability snapshot is unavailable.",
  model_unavailable: "Configured model is unavailable.",
  model_discovery_partial: "AI Client model discovery was incomplete.",
  profile_readiness_overlay: "Current AI Client profile readiness was used.",
  codex_version_unavailable: "Codex version could not be determined."
};

const sanitizeDiagnosticCode = (value: unknown): string => {
  if (
    typeof value === "string" &&
    Object.hasOwn(aiClientDiagnosticMessages, value)
  ) {
    return value;
  }
  return "diagnostic";
};

export const aiClientModelLabel = (model: {
  id: string;
  displayName?: string | null;
  provider?: string | null;
  model?: string | null;
  fullId?: string | null;
}): string => {
  const fullId =
    model.fullId?.trim() ||
    [model.provider?.trim(), model.model?.trim()].filter(Boolean).join("/") ||
    model.id.trim();
  const displayName = model.displayName?.trim();
  return displayName && displayName !== fullId
    ? `${displayName} (${fullId})`
    : fullId;
};

export const sanitizeAiClientDiagnostics = (
  diagnostics: unknown
): AiClientDiagnostic[] => {
  if (!Array.isArray(diagnostics)) return [];
  return diagnostics
    .flatMap((candidate) => {
      if (
        !candidate ||
        typeof candidate !== "object" ||
        Array.isArray(candidate)
      ) {
        return [];
      }
      const item = candidate as Record<string, unknown>;
      const severity =
        item.severity === "info" ||
        item.severity === "warning" ||
        item.severity === "error"
          ? item.severity
          : "warning";
      const code = sanitizeDiagnosticCode(item.code);
      const result: AiClientDiagnostic = {
        code,
        message:
          aiClientDiagnosticMessages[code] ??
          "AI Client diagnostic unavailable.",
        severity
      };
      return [result];
    })
    .slice(0, 100);
};
