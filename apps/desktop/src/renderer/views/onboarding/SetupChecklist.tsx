import {
  Button,
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
  Spinner
} from "@koed-labs/ui";
import { AlertTriangle, Check, Circle, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  DesktopSetupSnapshot,
  DesktopSetupStage,
  DesktopSetupStageId,
  KoedServerStatus
} from "../../../types.js";
import type { DesktopStatusStore } from "../../services/desktop-commands.js";
import { useDesktopStatus } from "../../state/use-status.js";
import {
  antigravityIntegrationStatus,
  clientCommand as onboardingClientCommand,
  hasKoedInstallation,
  replacementNotice
} from "../../v1/onboarding/model.js";
import {
  clientVersionLabel,
  summarizeCapabilities
} from "../ai-client-card.js";
import { compactHealthSummary } from "./setup-model.js";
import {
  conflictingMcpEntryName,
  integrationConsentArgs
} from "../preferences/integration-consent.js";
import { CliInstallSettingsSection } from "../preferences/CliInstallSettingsSection.js";
import { TrustBoundaryGuide } from "./TrustBoundaryGuide.js";
import "../ai-client-card.css";
import "./onboarding.css";

const stageCopy: Record<
  DesktopSetupStageId,
  { description: string; title: string }
> = {
  package: {
    title: "Koed package",
    description: "Prepare the local Koed service."
  },
  runtime: {
    title: "Local runtime",
    description: "Prepare storage and embedding dependencies."
  },
  model: {
    title: "Memory models",
    description: "Verify the models used to protect, index, and recall Memory."
  },
  acceleration: {
    title: "CUDA acceleration",
    description: "Verify GPU offload with the installed embedding model."
  },
  services: {
    title: "Local services",
    description: "Start Personal Memory and background processing."
  },
  integration: {
    title: "Koed core integration",
    description: "Prepare local credential and MCP artifacts."
  },
  verification: {
    title: "Verification",
    description: "Confirm the complete local setup."
  }
};

const formatBytes = (value: number): string => {
  const units = ["B", "KB", "MB", "GB"];
  let amount = value;
  let index = 0;
  while (amount >= 1_024 && index < units.length - 1) {
    amount /= 1_024;
    index += 1;
  }
  return `${amount.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
};

const stageProgress = (stage: DesktopSetupStage): number | null =>
  stage.completedBytes !== null &&
  stage.totalBytes !== null &&
  stage.totalBytes > 0
    ? Math.min(1, stage.completedBytes / stage.totalBytes)
    : null;

const overallProgress = (snapshot: DesktopSetupSnapshot): number => {
  const completed = snapshot.stages.filter(
    ({ state }) => state === "complete"
  ).length;
  const active = snapshot.stages.find(({ state }) => state === "running");
  return (
    (completed + (active ? (stageProgress(active) ?? 0) : 0)) /
    snapshot.stages.length
  );
};

const normalizeSetupStages = (
  stages: DesktopSetupStage[]
): DesktopSetupStage[] => {
  const prerequisitesComplete = stages.every(
    ({ id, state }) => id === "verification" || state === "complete"
  );
  if (prerequisitesComplete) return stages;

  return stages.map((stage) =>
    stage.id === "verification" && stage.state === "complete"
      ? {
          ...stage,
          message:
            "Complete the preceding setup steps before final verification.",
          state: "pending"
        }
      : stage
  );
};

function SetupStageRow({ stage }: { stage: DesktopSetupStage }) {
  const copy = stageCopy[stage.id];
  const progress = stageProgress(stage);
  return (
    <li className="koed-setup-step" data-state={stage.state}>
      <span className="koed-setup-state">
        {stage.state === "complete" ? (
          <Check aria-label="Complete" />
        ) : stage.state === "running" ? (
          <Spinner aria-label="In progress" />
        ) : stage.state === "failed" ? (
          <AlertTriangle aria-label="Failed" />
        ) : (
          <Circle aria-label="Pending" />
        )}
      </span>
      <span className="koed-setup-step-copy">
        <strong>{copy.title}</strong>
        <span>
          {stage.state === "running" ||
          stage.state === "failed" ||
          (stage.id === "verification" && stage.state === "pending")
            ? stage.message
            : copy.description}
        </span>
        {stage.state === "running" &&
        stage.completedBytes !== null &&
        stage.totalBytes !== null ? (
          <span className="koed-setup-download">
            {formatBytes(stage.completedBytes)} of{" "}
            {formatBytes(stage.totalBytes)}
          </span>
        ) : null}
      </span>
      {stage.state === "complete" ? (
        <span className="koed-setup-complete">Complete</span>
      ) : progress !== null ? (
        <span className="koed-setup-percent">
          {Math.round(progress * 100)}%
        </span>
      ) : null}
    </li>
  );
}

export type SetupChecklistProps = {
  onComplete: () => Promise<void> | void;
  showTrustGuide?: boolean;
  statusStore: DesktopStatusStore;
  teamCollaborationEnabled?: boolean;
};

export function SetupChecklist({
  onComplete,
  // Temporarily skip the memory welcome guide; retain it for re-enabling later.
  showTrustGuide = false,
  statusStore,
  teamCollaborationEnabled = false
}: SetupChecklistProps) {
  const setupApi = window.koedDesktop?.setup;
  const [snapshot, setSnapshot] = useState<DesktopSetupSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [showAiClients, setShowAiClients] = useState(false);
  const [showTrust, setShowTrust] = useState(false);

  const inspect = async () => {
    if (!setupApi) {
      setError("Desktop setup is unavailable.");
      return;
    }
    setError(null);
    try {
      const next = await setupApi.inspect();
      setSnapshot(next);
      if (next.state === "complete") {
        await statusStore.refresh();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  useEffect(() => {
    if (!setupApi) {
      setError("Desktop setup is unavailable.");
      return;
    }
    const unsubscribe = setupApi.subscribe(setSnapshot);
    void inspect();
    return unsubscribe;
  }, [setupApi]);

  const completeOnboarding = useCallback(async () => {
    setError(null);
    try {
      await onComplete();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [onComplete]);

  const continueAfterCore = useCallback(() => {
    setShowAiClients(true);
  }, [completeOnboarding, showTrustGuide, statusStore]);

  const finishAiClientSetup = useCallback(() => {
    setShowAiClients(false);
    if (showTrustGuide) setShowTrust(true);
    else void completeOnboarding();
  }, [completeOnboarding, showTrustGuide]);

  const run = async () => {
    if (!setupApi) return;
    setConfirmOpen(false);
    setError(null);
    try {
      const result = await setupApi.run();
      setSnapshot(result);
      if (result.state === "complete") {
        await statusStore.refresh();
        continueAfterCore();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const stages = useMemo(
    () => (snapshot ? normalizeSetupStages(snapshot.stages) : []),
    [snapshot]
  );
  const progress = useMemo(
    () => (snapshot ? overallProgress({ ...snapshot, stages }) : 0),
    [snapshot, stages]
  );
  const running = snapshot?.state === "running";
  const complete =
    snapshot?.state === "complete" &&
    stages.every(({ state }) => state === "complete");
  const failed = snapshot?.state === "failed";

  if (showTrust) {
    return <TrustBoundaryGuide onComplete={onComplete} />;
  }

  if (showAiClients) {
    return (
      <AiClientSetup
        onComplete={finishAiClientSetup}
        statusStore={statusStore}
      />
    );
  }

  return (
    <main className="koed-onboarding">
      <section
        aria-busy={running}
        aria-labelledby="koed-setup-title"
        className="koed-setup-card"
      >
        <header className="koed-setup-header">
          <div>
            <h1 id="koed-setup-title">Set up Koed</h1>
            <p>Koed will prepare Personal Memory and local core services.</p>
          </div>
          {!running ? (
            <Button
              aria-label="Check setup again"
              onClick={() => void inspect()}
              size="icon"
              variant="ghost"
            >
              <RefreshCw aria-hidden="true" />
            </Button>
          ) : null}
        </header>

        {error || snapshot?.error ? (
          <p className="koed-setup-error" role="alert">
            {error ?? snapshot?.error}
          </p>
        ) : null}

        {teamCollaborationEnabled ? (
          <>
            <p>
              Local Team services require Privacy Filter. Install it before
              starting or retrying setup. Installation needs separate consent
              and does not complete setup.
            </p>
            <CliInstallSettingsSection
              api={window.koedDesktop?.cliInstall}
              tools={["privacy"]}
              heading="Team setup"
            />
          </>
        ) : null}

        {!snapshot ? (
          <div className="koed-setup-loading" role="status">
            <Spinner aria-hidden="true" /> Checking local setup…
          </div>
        ) : (
          <>
            <div
              aria-label={`${Math.round(progress * 100)}% complete`}
              aria-valuemax={100}
              aria-valuemin={0}
              aria-valuenow={Math.round(progress * 100)}
              className="koed-setup-progress"
              role="progressbar"
            >
              <span style={{ inlineSize: `${progress * 100}%` }} />
            </div>
            <ol className="koed-setup-list">
              {stages.map((stage) => (
                <SetupStageRow key={stage.id} stage={stage} />
              ))}
            </ol>
            <footer className="koed-setup-footer">
              {complete ? (
                <Button
                  onClick={() => {
                    continueAfterCore();
                  }}
                >
                  Continue
                </Button>
              ) : (
                <Button disabled={running} onClick={() => setConfirmOpen(true)}>
                  {failed ? "Retry setup" : "Set up Koed"}
                </Button>
              )}
            </footer>
          </>
        )}
      </section>

      <Dialog onOpenChange={setConfirmOpen} open={confirmOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Set up Koed on this computer?</DialogTitle>
            <DialogDescription>
              Koed will prepare its runtime, start services, and set up core
              integration. Bundled-local setup installs and verifies local
              models. External-service setup checks the configured model
              services. AI Client setup is optional. Completed steps will be
              left alone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <Button onClick={() => void run()}>Set up Koed</Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </main>
  );
}

type OnboardingClientId = "codex" | "claude" | "pi" | "antigravity";
type AiClientSetupResultState =
  | "configured_sign_in_required"
  | "configured_auth_unknown"
  | "ready"
  | "skipped"
  | "failed";
type AiClientSetupResult = {
  state: AiClientSetupResultState;
  error?: string;
};

const onboardingClients: readonly {
  id: OnboardingClientId;
  label: string;
}[] = [
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude Code" },
  { id: "pi", label: "Pi" },
  { id: "antigravity", label: "Antigravity" }
];

const clientCommand = (
  id: OnboardingClientId,
  status: KoedServerStatus | null
): `${"check" | "setup" | "repair"}_${OnboardingClientId}` => {
  if (id === "antigravity") {
    return onboardingClientCommand(id, status);
  }
  const readiness = status?.aiClients?.[id];
  const missingRegistration = readiness?.capabilities.some((capability) =>
    capability.diagnostics.some(
      (diagnostic) => diagnostic.code === "instance_not_registered"
    )
  );
  if (readiness?.profile.state === "healthy" && !missingRegistration) {
    return `check_${id}`;
  }
  const configured =
    readiness?.profile.state === "needs_attention" || missingRegistration;
  return `${configured ? "repair" : "setup"}_${id}`;
};

const resultIsOk = (value: unknown): boolean =>
  value !== null &&
  typeof value === "object" &&
  (value as { ok?: unknown }).ok === true;

const setupAuthentication = (
  value: unknown
): "authenticated" | "unauthenticated" | "unknown" | null => {
  if (
    value === null ||
    typeof value !== "object" ||
    (value as { profileConfigured?: unknown }).profileConfigured !== true
  ) {
    return null;
  }
  const authenticationState = (value as { authenticationState?: unknown })
    .authenticationState;
  return authenticationState === "authenticated" ||
    authenticationState === "unauthenticated" ||
    authenticationState === "unknown"
    ? authenticationState
    : null;
};

const clientProfileIsConfigured = (
  id: OnboardingClientId,
  status: KoedServerStatus | null
): boolean =>
  id === "codex"
    ? status?.codex?.configured === true
    : id === "claude"
      ? status?.claudeCode?.configured === true
      : id === "antigravity"
        ? antigravityIntegrationStatus(status)?.configured === true
        : status?.[id]?.configured === true;

const resultError = (value: unknown, fallback: string): string => {
  if (!value || typeof value !== "object") return fallback;
  const details = value as {
    action?: unknown;
    error?: unknown;
    message?: unknown;
  };
  return (
    [details.message, details.error, details.action].find(
      (item): item is string => typeof item === "string" && item.length > 0
    ) ?? fallback
  );
};

function AiClientSetup({
  onComplete,
  statusStore
}: {
  onComplete: () => void;
  statusStore: DesktopStatusStore;
}) {
  const { status, busyCommand } = useDesktopStatus(statusStore);
  const [selected, setSelected] = useState<Set<OnboardingClientId>>(
    () => new Set()
  );
  const [queue, setQueue] = useState<OnboardingClientId[]>([]);
  const [activeClient, setActiveClient] = useState<OnboardingClientId | null>(
    null
  );
  const [results, setResults] = useState<
    Partial<Record<OnboardingClientId, AiClientSetupResult>>
  >({});
  const resultSummaryRef = useRef<HTMLUListElement>(null);
  const confirming = useRef(false);
  const claudeConflict = conflictingMcpEntryName(status?.claudeCode?.details);
  const selectedConflict = useRef<string | null>(null);

  const toggle = useCallback((id: OnboardingClientId) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const finish = useCallback(() => {
    if (busyCommand || activeClient !== null || queue.length > 0) return;
    onComplete();
  }, [activeClient, busyCommand, onComplete, queue.length]);

  useEffect(() => {
    if (
      activeClient === null &&
      queue.length === 0 &&
      Object.keys(results).length > 0
    ) {
      resultSummaryRef.current?.focus();
    }
  }, [activeClient, queue.length, results]);

  const begin = useCallback(() => {
    if (busyCommand || activeClient) return;
    const next = onboardingClients
      .map(({ id }) => id)
      .filter((id) => selected.has(id));
    if (next.length === 0) {
      finish();
      return;
    }
    selectedConflict.current = claudeConflict;
    setQueue(next);
    setActiveClient(next[0] ?? null);
  }, [activeClient, busyCommand, claudeConflict, finish, selected]);

  const completeCurrent = useCallback(
    (id: OnboardingClientId, result: AiClientSetupResult) => {
      setResults((current) => ({ ...current, [id]: result }));
      const remaining = queue.slice(1);
      setQueue(remaining);
      setActiveClient(remaining[0] ?? null);
    },
    [queue]
  );

  const confirm = useCallback(async () => {
    if (!activeClient || confirming.current) return;
    confirming.current = true;
    const id = activeClient;
    const command =
      id === "claude" && selectedConflict.current
        ? "repair_claude"
        : clientCommand(id, status);
    try {
      const operationResult = await statusStore.run<unknown>(
        command,
        command.startsWith("check_")
          ? undefined
          : integrationConsentArgs(command, selectedConflict.current)
      );
      if (!resultIsOk(operationResult)) {
        throw new Error(
          resultError(
            operationResult,
            command.startsWith("check_")
              ? "AI Client check did not report healthy readiness."
              : "AI Client integration operation did not complete successfully."
          )
        );
      }
      if (command.startsWith("check_")) {
        completeCurrent(id, { state: "ready" });
      } else {
        const refreshedStatus = await statusStore.refresh();
        const authentication =
          setupAuthentication(operationResult) ??
          (id === "antigravity" &&
          clientProfileIsConfigured(id, refreshedStatus)
            ? (refreshedStatus?.aiClients?.[id]?.authentication ?? "unknown")
            : null);
        const partialSetup =
          authentication !== null && authentication !== "authenticated";
        const profileConfirmed =
          (id === "antigravity" &&
            antigravityIntegrationStatus(refreshedStatus)?.details
              .captureConnected === true) ||
          refreshedStatus?.aiClients?.[id]?.profile.state === "healthy" ||
          (partialSetup && clientProfileIsConfigured(id, refreshedStatus));
        if (!profileConfirmed) {
          throw new Error(
            `${onboardingClients.find((client) => client.id === id)?.label ?? "AI Client"} integration was configured, but its profile was not confirmed healthy. Refresh status and retry.`
          );
        }
        completeCurrent(id, {
          state:
            authentication === "unauthenticated"
              ? "configured_sign_in_required"
              : authentication === "unknown"
                ? "configured_auth_unknown"
                : "ready"
        });
      }
    } catch (cause) {
      completeCurrent(id, {
        state: "failed",
        error: cause instanceof Error ? cause.message : String(cause)
      });
    } finally {
      confirming.current = false;
    }
  }, [activeClient, completeCurrent, status, statusStore]);

  useEffect(() => {
    if (activeClient) void confirm();
  }, [activeClient]);

  return (
    <main className="koed-onboarding">
      <section
        aria-labelledby="koed-client-setup-title"
        className="koed-setup-card"
      >
        <header className="koed-setup-header">
          <div>
            <h1 id="koed-client-setup-title">Connect AI Clients</h1>
            <p>Core setup is complete. Choose which AI clients to connect.</p>
          </div>
        </header>
        <fieldset
          aria-describedby="koed-client-setup-description"
          className="koed-client-fieldset"
          disabled={busyCommand !== null || activeClient !== null}
        >
          <legend className="koed-sr-only" id="koed-client-setup-description">
            Select AI Clients to set up or verify
          </legend>
          <div aria-label="AI Client choices" className="koed-client-grid">
            {onboardingClients.map(({ id, label }) => {
              const readiness = status?.aiClients?.[id];
              const detected =
                id === "antigravity"
                  ? antigravityIntegrationStatus(status)?.detected === true
                  : readiness?.installed.state === "healthy";
              const capabilitySummaries = summarizeCapabilities(
                readiness?.capabilities
              );
              const showCapabilityReadiness =
                readiness?.profile.state === "healthy" ||
                (readiness?.profile.state === "needs_attention" &&
                  clientProfileIsConfigured(id, status));
              const metaLine = detected
                ? clientVersionLabel(readiness?.version)
                : "Not installed";
              const result = results[id];
              const isActive = activeClient === id;
              const isQueued = !isActive && queue.includes(id);
              const cardState = result
                ? result.state === "failed"
                  ? "done-failed"
                  : "done"
                : isActive
                  ? "active"
                  : isQueued
                    ? "queued"
                    : undefined;
              const pillClass = result
                ? result.state === "failed"
                  ? "is-failed"
                  : result.state === "configured_sign_in_required" ||
                      result.state === "configured_auth_unknown"
                    ? "is-warning"
                    : "is-success"
                : isActive
                  ? "is-active"
                  : isQueued
                    ? "is-queued"
                    : detected
                      ? "is-on"
                      : "is-off";
              const pillText = result
                ? result.state === "failed"
                  ? "Failed"
                  : result.state === "configured_sign_in_required"
                    ? id === "pi"
                      ? "Configured — model authentication required"
                      : "Configured — sign in required"
                    : result.state === "configured_auth_unknown"
                      ? "Configured — check sign-in"
                      : result.state === "ready"
                        ? "Ready"
                        : "Skipped"
                : isActive
                  ? "Setting up…"
                  : isQueued
                    ? "Queued"
                    : detected
                      ? "Detected"
                      : "Not found";
              return (
                <label
                  className="koed-client-card"
                  data-selected={selected.has(id)}
                  data-state={cardState}
                  key={id}
                >
                  <span className="koed-client-head">
                    <input
                      checked={selected.has(id)}
                      onChange={() => toggle(id)}
                      type="checkbox"
                    />
                    <strong>{label}</strong>
                    <span className={`koed-client-pill ${pillClass}`}>
                      {isActive ? (
                        <Spinner
                          aria-hidden="true"
                          className="koed-client-spin"
                        />
                      ) : null}
                      {pillText}
                    </span>
                  </span>
                  <span className="koed-client-meta">{metaLine}</span>
                  {id === "antigravity" && detected && !result && (
                    <span className="koed-client-meta">
                      Capture from both local installations, including one
                      installed later.
                    </span>
                  )}
                  {result?.error ? (
                    <span className="koed-client-error">{result.error}</span>
                  ) : result?.state === "configured_sign_in_required" ? (
                    <span className="koed-client-warning">
                      {id === "pi" ? (
                        <>
                          Authenticate at least one model through Pi, then
                          refresh capabilities. Automatic capture remains
                          available.
                        </>
                      ) : (
                        <>
                          Run `claude auth login`, then refresh capabilities.
                          Claude Desktop sign-in does not authenticate Claude
                          Code.
                        </>
                      )}
                    </span>
                  ) : result?.state === "configured_auth_unknown" ? (
                    <span className="koed-client-warning">
                      {id === "pi"
                        ? "Fix Pi model discovery, then refresh capabilities. Pi-executed work remains unavailable."
                        : "Run `claude auth status`, resolve its error, then refresh capabilities. Claude-executed work remains unavailable."}
                    </span>
                  ) : null}
                  <span className="koed-client-caps">
                    {capabilitySummaries.map((capability) => (
                      <span
                        aria-label={`${capability.label}: ${showCapabilityReadiness ? capability.statusLabel : "Unknown"}`}
                        className="koed-client-cap"
                        key={capability.id}
                        title={`${capability.label}: ${showCapabilityReadiness ? capability.statusLabel : "Unknown"}`}
                      >
                        <span
                          aria-hidden="true"
                          className={`koed-client-cap-dot ${showCapabilityReadiness ? capability.dotClass : "is-unknown"}`}
                        />
                        {capability.label}
                      </span>
                    ))}
                  </span>
                </label>
              );
            })}
          </div>
          <div
            aria-label="Capability status legend"
            className="koed-client-cap-legend"
          >
            <span>
              <span
                aria-hidden="true"
                className="koed-client-cap-dot is-ready"
              />
              Ready
            </span>
            <span>
              <span
                aria-hidden="true"
                className="koed-client-cap-dot is-attention"
              />
              Needs attention
            </span>
            <span>
              <span
                aria-hidden="true"
                className="koed-client-cap-dot is-unknown"
              />
              Unknown
            </span>
            <span>
              <span
                aria-hidden="true"
                className="koed-client-cap-dot is-unsupported"
              />
              Unsupported
            </span>
          </div>
        </fieldset>
        {Object.keys(results).length > 0 ? (
          <ul
            aria-atomic="true"
            aria-label="AI Client setup results"
            aria-live="polite"
            className="koed-sr-only"
            ref={resultSummaryRef}
            tabIndex={-1}
          >
            {Object.entries(results).map(([id, result]) => (
              <li key={id}>
                {onboardingClients.find((client) => client.id === id)?.label}:{" "}
                {result?.state === "configured_sign_in_required"
                  ? id === "pi"
                    ? "configured — model authentication required"
                    : "configured — sign in required"
                  : result?.state === "configured_auth_unknown"
                    ? "configured — check sign-in"
                    : result?.state}
                {result?.error ? ` — ${result.error}` : ""}
              </li>
            ))}
          </ul>
        ) : null}
        {activeClient ? (
          <p className="koed-sr-only" role="status">
            Setting up{" "}
            {
              onboardingClients.find((client) => client.id === activeClient)
                ?.label
            }
            …
          </p>
        ) : null}
        {!activeClient &&
          Object.keys(results).length === 0 &&
          hasKoedInstallation(status) && (
            <p className="koed-client-consent">{replacementNotice}</p>
          )}
        <footer className="koed-setup-footer">
          <Button
            disabled={
              busyCommand !== null || activeClient !== null || queue.length > 0
            }
            onClick={finish}
            variant="outline"
          >
            Set up later
          </Button>
          {Object.keys(results).length > 0 && !activeClient ? (
            <Button disabled={busyCommand !== null} onClick={finish}>
              Finish
            </Button>
          ) : (
            <Button
              aria-label={
                activeClient !== null ? "Setting up AI Client" : undefined
              }
              className="koed-client-primary-action"
              disabled={
                busyCommand !== null ||
                activeClient !== null ||
                selected.size === 0
              }
              onClick={begin}
            >
              {activeClient !== null ? (
                <Spinner aria-hidden="true" />
              ) : (
                "Continue"
              )}
            </Button>
          )}
        </footer>
      </section>
    </main>
  );
}

export type CompactHealthAffordanceProps = {
  onOpenSetup: () => void;
  statusStore: DesktopStatusStore;
};

export function CompactHealthAffordance({
  onOpenSetup,
  statusStore
}: CompactHealthAffordanceProps) {
  const snapshot = useDesktopStatus(statusStore);
  const summary = compactHealthSummary(snapshot.status);

  if (summary.state === "healthy") return null;
  const stopped = summary.state === "stopped";
  return (
    <button
      className="koed-health-affordance"
      data-state={summary.state}
      disabled={stopped && snapshot.busyCommand !== null}
      onClick={() => {
        if (stopped) void statusStore.run("start").catch(() => undefined);
        else onOpenSetup();
      }}
      type="button"
    >
      {summary.state === "checking" ||
      summary.state === "starting" ||
      (stopped && snapshot.busyCommand === "start") ? (
        <Spinner aria-hidden="true" />
      ) : (
        <AlertTriangle aria-hidden="true" />
      )}
      <span>{stopped ? `${summary.label} — Start Koed` : summary.label}</span>
    </button>
  );
}
