import type { KoedServerStatus } from "../../types.js";
import type { LocalAiClientReadModel } from "../../ipc/local-ai-client-protocol.js";
import { memoryModelFlowKeys } from "@koed-labs/shared/ai-client-flow-defaults";
import { conflictingMcpEntryName } from "../views/preferences/integration-consent.js";
import {
  modelMatches,
  snapshotFor
} from "../views/preferences/local-ai-client-settings-helpers.js";
import {
  grokIntegrationStatus,
  antigravityInstalledVersion,
  antigravityIntegrationStatus,
  clients,
  type ClientId
} from "./onboarding/model.js";

export const clientConnectionLabels = {
  connected: "Connected",
  not_connected: "Not connected",
  needs_attention: "Needs attention",
  unavailable: "Status unavailable",
  not_installed: "Not installed"
} as const;

export const clientConnectionReasons = {
  capture_permission: "Capture permission needed",
  mcp_conflict: "MCP name in use",
  hook_fault: "Capture Hook issue",
  integration_fault: "Integration issue",
  update_required: "Update required",
  settings_unreadable: "Settings unreadable",
  koed_repair_required: "Koed needs repair",
  capture_fault: "Capture unavailable"
} as const;

// Settings and Home share the connection state. Memory Model readiness comes
// from the selected instance's capabilities and authentication.
export type ClientConnectionAction = "Connect" | "Repair";

export function clientConnectionAction(
  health: AiClientHealth
): ClientConnectionAction | null {
  return health.state === "not_connected"
    ? "Connect"
    : health.repairable
      ? "Repair"
      : null;
}

export type AiClientHealth = {
  state: keyof typeof clientConnectionLabels;
  installed: boolean;
  configured: boolean;
  repairable: boolean;
  captureReady: boolean;
  reason: keyof typeof clientConnectionReasons | null;
  diagnostic: string | null;
  diagnosticAction: string | null;
  conflictingMcpName: string | null;
  version: string | null;
};

export const clientIntegrationStatus = (
  id: ClientId,
  status: KoedServerStatus | null
) =>
  id === "grok-build"
    ? grokIntegrationStatus(status)
    : id === "codex"
      ? status?.codex
      : id === "claude"
        ? status?.claudeCode
        : id === "antigravity"
          ? antigravityIntegrationStatus(status)
          : status?.[id];

export function antigravityProfileReady(status: KoedServerStatus | null) {
  return (
    status?.antigravity?.details?.privateMemoryProfile === "selected" &&
    status.aiClients?.antigravity?.capabilities.some(
      (capability) =>
        capability.id === "local_synthesis" && capability.readiness === "ready"
    ) === true
  );
}

const captureCapability = (id: ClientId, status: KoedServerStatus | null) => {
  if (
    id === "antigravity" &&
    status?.antigravityApp?.configured &&
    status.antigravityApp.details?.captureConnected
  )
    return undefined;
  return status?.aiClients?.[id]?.capabilities?.find(
    ({ id: capability }) => capability === "automatic_capture"
  );
};

export function aiClientHealth(
  id: ClientId,
  status: KoedServerStatus | null
): AiClientHealth {
  const integration = clientIntegrationStatus(id, status);
  const readiness = status?.aiClients?.[id];
  const configured = integration?.configured === true;
  const installed =
    readiness?.installed?.state === "healthy" || integration?.detected === true;
  const details = integration?.details;
  const hook = id === "codex" ? status?.captureHook : undefined;
  const hookFault =
    configured &&
    hook?.state === "needs_attention" &&
    Array.isArray(hook.details?.missingEvents);
  const missingConsent = configured && details?.captureConnected === false;
  const capture =
    id === "grok-build" ? undefined : captureCapability(id, status);
  const captureFault =
    configured &&
    capture?.support !== "unsupported" &&
    (capture?.readiness === "not_ready" ||
      capture?.readiness === "unavailable");
  const captureUnverified =
    capture?.support !== "unsupported" &&
    (capture?.readiness === "unknown" || capture?.readiness === "stale");
  const profileReady =
    integration?.state === "healthy" ||
    (details?.captureConfigured === true && details?.mcpConfigured === true) ||
    (id === "pi" && details?.packageRegistered === true);
  const unknown =
    !status ||
    // Desktop's stand-in status reports every client as needing attention
    // while Koed is stopped or restarting. A repair cannot fix that.
    status.diagnostic === true ||
    status.lifecycle?.state === "unavailable" ||
    status.lifecycle?.state === "stopped" ||
    details?.inspectionState === "unknown" ||
    details?.kind === "inspection_error" ||
    (!profileReady && integration?.state === "starting") ||
    (!installed &&
      (!integration ||
        readiness?.snapshotState === "stale" ||
        (readiness?.snapshotState === "unknown" &&
          integration.detected !== false)));
  const partialProfile =
    id === "claude" &&
    ((details?.mcpConfigured === true &&
      details?.captureConfigured === false) ||
      (details?.mcpConfigured === false &&
        details?.captureConfigured === true));
  const conflictingMcpName = conflictingMcpEntryName(details);
  const integrationFault =
    details?.needsRepair === true ||
    (!profileReady &&
      !missingConsent &&
      (integration?.state === "needs_attention" ||
        (integration?.state === "not_configured" &&
          (configured || partialProfile))));
  const repairBlocker = details?.repairBlocker;
  const requiresManualRepair =
    repairBlocker === "update_required" ||
    repairBlocker === "settings_unreadable" ||
    repairBlocker === "koed_repair_required";
  const repairable =
    !unknown && (hookFault || (integrationFault && !requiresManualRepair));
  let state: AiClientHealth["state"];
  let reason: AiClientHealth["reason"] = null;
  let diagnostic: string | null = null;
  if (unknown) {
    state = "unavailable";
    diagnostic =
      status?.lifecycle?.state === "unavailable"
        ? (status.lifecycle.message ?? null)
        : (integration?.message ?? null);
  } else if (repairable || integrationFault) {
    state = "needs_attention";
    reason =
      details?.mcpEntryConflict === true
        ? "mcp_conflict"
        : hookFault
          ? "hook_fault"
          : requiresManualRepair
            ? repairBlocker
            : "integration_fault";
    diagnostic = (hookFault ? hook?.message : integration?.message) ?? null;
  } else if (missingConsent) {
    state = "not_connected";
    reason = "capture_permission";
  } else if (captureFault) {
    state = "needs_attention";
    reason = "capture_fault";
    diagnostic =
      capture.diagnostics.find(({ severity }) => severity !== "info")
        ?.message ??
      capture.diagnostics[0]?.message ??
      null;
  } else if (configured) {
    state =
      profileReady && (!hook || hook.state === "healthy") && !captureUnverified
        ? "connected"
        : "unavailable";
    if (state === "unavailable")
      diagnostic = hook?.message ?? integration?.message ?? null;
  } else {
    state = installed ? "not_connected" : "not_installed";
  }
  const version =
    id === "grok-build"
      ? typeof details?.version === "string"
        ? details.version
        : null
      : id === "antigravity"
        ? antigravityInstalledVersion(status)
        : (readiness?.version ??
          (typeof details?.version === "string" ? details.version : null));
  return {
    state,
    installed,
    configured,
    repairable,
    captureReady:
      state === "connected" ||
      (!unknown &&
        !missingConsent &&
        !captureFault &&
        !captureUnverified &&
        details?.captureConfigured === true &&
        (!hook || hook.state === "healthy")),
    reason,
    diagnostic,
    diagnosticAction:
      state === "needs_attention" &&
      !repairable &&
      requiresManualRepair &&
      diagnostic
        ? (integration?.action ?? null)
        : null,
    conflictingMcpName,
    version: version?.replace(/\s*\(.*\)$/, "") ?? null
  };
}

const freshCapability = (read: LocalAiClientReadModel, instanceId: string) => {
  const snapshot = snapshotFor(read, instanceId);
  return snapshot &&
    !snapshot.stale &&
    Date.parse(snapshot.expiresAt) > Date.now()
    ? snapshot
    : undefined;
};

const signedOutReason = (provider: ClientId, label: string) =>
  provider === "claude"
    ? "Sign in with `claude auth login`, then check again."
    : `Sign in to ${label}, then check again.`;

export function clientSignedOut(
  provider: ClientId,
  read: LocalAiClientReadModel | null,
  status: KoedServerStatus | null,
  instanceId?: string
) {
  const profile = status?.aiClients?.[provider];
  const integration = clientIntegrationStatus(provider, status);
  const sameProfile = !instanceId || instanceId === profile?.instanceId;
  if (
    sameProfile &&
    (integration?.details?.authenticated === false ||
      integration?.details?.authenticationState === "unauthenticated" ||
      (profile?.snapshotState !== "stale" &&
        profile?.authentication === "unauthenticated"))
  )
    return true;
  if (
    sameProfile &&
    (integration?.details?.authenticated === true ||
      integration?.details?.authenticationState === "unknown")
  )
    return false;
  const target =
    instanceId ??
    profile?.instanceId ??
    read?.instances.find((item) => item.driverId === provider)?.instanceId;
  return !!(
    read &&
    target &&
    read.instances.some(
      (item) => item.instanceId === target && item.driverId === provider
    ) &&
    freshCapability(read, target)?.authenticationState === "unauthenticated"
  );
}

export function clientModelLimitation(
  provider: ClientId,
  read: LocalAiClientReadModel | null,
  status: KoedServerStatus | null,
  instanceId?: string
): string | null {
  const label = clients.find((client) => client.id === provider)!.label;
  const profile = status?.aiClients?.[provider];
  if (clientSignedOut(provider, read, status, instanceId))
    return provider === "antigravity" &&
      status?.antigravity?.details?.privateMemoryProfile === "selected"
      ? "The private Antigravity Memory Model profile is signed out."
      : signedOutReason(provider, label);
  const target =
    instanceId ??
    profile?.instanceId ??
    read?.instances.find((instance) => instance.driverId === provider)
      ?.instanceId;
  if (!read || !target) return null;
  const instance = read.instances.find(
    (item) => item.instanceId === target && item.driverId === provider
  );
  if (!instance) return null;
  if (!instance.enabled)
    return `${label} is disabled. Choose another AI Client.`;
  const snapshot = freshCapability(read, target);
  if (!snapshot) return null;
  if (
    snapshot.localSynthesis?.support === "unsupported" ||
    snapshot.healthState === "incompatible"
  )
    return `${label} doesn’t support this Memory Model setup. Choose another AI Client.`;
  if (snapshot.localSynthesis?.readiness === "not_ready")
    return provider === "antigravity" &&
      snapshot.requiresAntigravityPrivateProfile
      ? "Set up a private Antigravity profile to use it as a Memory Model. Capture and Recall through another Memory Model are still available."
      : `Local Synthesis isn’t ready in ${label}. Check again or choose another AI Client.`;
  return null;
}

function localRegistrationProblem(
  status: KoedServerStatus | null,
  provider: ClientId,
  instanceId: string,
  disabled: boolean
) {
  const matches = (row: { driverId: string; instanceId: string } | undefined) =>
    row?.driverId === provider && row.instanceId === instanceId;
  const instance = status?.aiClientInstances?.[instanceId];
  const profile = status?.aiClients?.[provider];
  const readiness = matches(instance)
    ? instance
    : matches(profile)
      ? profile
      : undefined;
  const diagnostics = readiness?.capabilities.find(
    ({ id }) => id === "local_synthesis"
  )?.diagnostics;
  const has = (code: string) =>
    diagnostics?.some((diagnostic) => diagnostic.code === code);
  if (has("local_registration_conflict"))
    return {
      reason:
        "The saved instance ID is registered to another AI Client. Choose another AI Client.",
      repairable: false
    };
  if (has("local_registry_unreadable"))
    return {
      reason: "Koed couldn’t read the local AI Client registry. Check again.",
      repairable: false
    };
  if (
    has("local_registration_disabled") ||
    (disabled && has("local_registration_missing"))
  )
    return {
      reason: "The saved AI Client is disabled. Choose another AI Client.",
      repairable: false
    };
  if (has("local_registration_missing")) {
    const repairable = instanceId === `${provider}.default`;
    return {
      reason: repairable
        ? "The saved AI Client is no longer registered on this device. Repair the integration or choose another AI Client."
        : "The saved AI Client instance is no longer registered on this device. Choose another AI Client.",
      repairable
    };
  }
  if (has("instance_not_registered"))
    return {
      reason:
        "The saved AI Client registration is unavailable. Check again or choose another AI Client.",
      repairable: false
    };
  return null;
}

export function savedMemoryModelProblems(
  read: LocalAiClientReadModel | null,
  status: KoedServerStatus | null
) {
  if (!read) return [];
  return read.settings.flatMap((setting) => {
    if (!memoryModelFlowKeys.some((key) => key === setting.flowKey)) return [];
    const { provider, aiClientInstanceId, model, reasoningEffort } = setting;
    const limitation = clientModelLimitation(
      provider,
      read,
      status,
      aiClientInstanceId
    );
    const snapshot = freshCapability(read, aiClientInstanceId);
    const instance = read.instances.find(
      (item) =>
        item.instanceId === aiClientInstanceId && item.driverId === provider
    );
    const catalogReady =
      instance &&
      snapshot?.healthState === "healthy" &&
      !snapshot.modelCatalogPartial &&
      snapshot.authenticationState === "authenticated" &&
      snapshot.localSynthesis?.support === "supported" &&
      snapshot.localSynthesis.readiness === "ready";
    const registration = localRegistrationProblem(
      status,
      provider,
      aiClientInstanceId,
      instance?.enabled === false
    );
    const reason =
      registration?.reason ??
      limitation ??
      (!instance
        ? "The saved AI Client is no longer available. Choose another AI Client."
        : catalogReady &&
            !snapshot.models.some(
              (item) =>
                modelMatches(item, model) &&
                (item.reasoningEfforts.length
                  ? item.reasoningEfforts.includes(reasoningEffort)
                  : reasoningEffort === "none")
            )
          ? "The saved model or reasoning level is no longer offered. Choose a different model or reasoning level."
          : null);
    return reason
      ? [
          {
            provider,
            model,
            reasoningEffort,
            reason,
            registration,
            claudeSignIn:
              provider === "claude" &&
              !registration &&
              clientSignedOut(provider, read, status, aiClientInstanceId)
          }
        ]
      : [];
  });
}
