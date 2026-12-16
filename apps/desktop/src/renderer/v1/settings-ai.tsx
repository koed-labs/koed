import { GrokBuildRow } from "./GrokBuildRow.js";
import { useRef, useState, type Ref } from "react";
import {
  Badge,
  useToast,
  Button,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuPopup,
  DropdownMenuItem,
  Dialog
} from "@koed-labs/ui";
import { CircleCheck, Ellipsis } from "lucide-react";
import {
  antigravityIntegrationStatus,
  clients,
  type ClientId
} from "./onboarding/model.js";
import {
  aiClientHealth,
  clientConnectionLabels,
  clientConnectionReasons,
  clientModelLimitation,
  clientSignedOut,
  savedMemoryModelProblems
} from "./client-health.js";
import { AntigravityProfileDialog } from "./onboarding/AntigravityProfileDialog.js";
import { SummarySettings } from "./project-page/SummarySettings.js";
import type { useSummaryRefresh } from "./project-page/use-summary-refresh.js";
import { useMemoryModel } from "./use-memory-model.js";
import { ClientIcon } from "./ClientIcon.js";
import {
  integrationConsentArgs,
  integrationConsentDescription
} from "../views/preferences/integration-consent.js";
import {
  ConfirmAction,
  ConnectionDetailsPopup,
  Group,
  SettingsErrorNotice,
  type SettingsError
} from "./settings-controls.js";
import {
  MemoryModelLink,
  MemoryModelSettings,
  type MemoryModelIssue
} from "./MemoryModelSettings.js";
import type { DesktopApi } from "../../types.js";
import type {
  DesktopStatusStore,
  StatusSnapshot
} from "../services/desktop-commands.js";

type Mutation = "Connect" | "Repair" | "Disconnect";
const mutationCommands = {
  Connect: "setup",
  Repair: "repair",
  Disconnect: "remove"
} as const;
const antigravityPreferences = {
  enable_antigravity_history: {
    title: "Allow Antigravity Historical Import?",
    label: "Allow import",
    description:
      "Koed can import eligible Antigravity CLI and App conversations into Personal Memory. The range in Settings → History applies. Live capture stays on."
  },
  disable_antigravity_history: {
    title: "Withdraw Antigravity Historical Import access?",
    label: "Withdraw access",
    description:
      "Koed will stop importing earlier Conversations. Live Capture and already retained Memory will stay in place."
  },
  disable_antigravity_memory_profile: {
    title: "Deselect the private Antigravity profile?",
    label: "Deselect profile",
    description:
      "Koed will stop using this private profile without deleting its native sign-in or Conversations."
  }
} as const;
type AntigravityPreference = keyof typeof antigravityPreferences;
type ActionResult = { ok?: boolean; message?: string; error?: string };
const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

export function SettingsModels({
  page,
  summaryRefresh,
  onOpenMemoryModel,
  api,
  statusStore,
  snapshot,
  focusClient,
  focusRef
}: {
  page: "ai" | "summaries" | "memory-model";
  summaryRefresh?: ReturnType<typeof useSummaryRefresh> | undefined;
  onOpenMemoryModel: () => void;
  api?: DesktopApi["localAiClients"];
  statusStore: DesktopStatusStore;
  snapshot: StatusSnapshot;
  focusClient: ClientId | null | undefined;
  focusRef: Ref<HTMLDivElement>;
}) {
  const [actionError, setActionError] = useState<
    (SettingsError & { page: string; role?: "status" }) | null
  >(null);
  const [notice, setPageNotice] = useState<{
    page: string;
    text: string;
  } | null>(null);
  const [pendingPreference, setPendingPreference] =
    useState<AntigravityPreference | null>(null);
  const [profileDialog, setProfileDialog] = useState<"open" | "closed" | null>(
    null
  );
  const [checkingConnection, setCheckingConnection] = useState<ClientId | null>(
    null
  );
  const [connectionDetails, setConnectionDetails] = useState<{
    label: string;
    diagnostic: string;
    action: string | null;
  } | null>(null);
  const [pending, setPending] = useState<{
    action: Mutation;
    id: Exclude<ClientId, "grok-build">;
    label: string;
    conflictingMcpName?: string | null;
  } | null>(null);
  const picker = useMemoryModel(api, { discover: page !== "summaries" });
  const portal = useRef<HTMLDivElement>(null);
  const { toast } = useToast();
  if (page === "summaries") {
    return (
      <SummarySettings
        refresh={summaryRefresh}
        read={picker.read}
        onOpenMemoryModel={onOpenMemoryModel}
      />
    );
  }
  const setNotice = (text: string | null) =>
    setPageNotice(text ? { page, text } : null);
  const showActionError = (message: string, detail?: string, role?: "status") =>
    setActionError({ page, message, detail, role });
  const showSaved = () => {
    toast({
      tone: "success",
      icon: <CircleCheck />,
      title: "Saved for all memory tasks."
    });
  };
  const status = snapshot.status;
  const rows = clients.map((client) => ({
    ...client,
    health: aiClientHealth(client.id, status)
  }));
  const problems = savedMemoryModelProblems(picker.confirmedRead, status);
  const issues =
    page === "memory-model"
      ? rows.flatMap<MemoryModelIssue>(({ id, health }) => {
          const saved = problems.filter(({ provider }) => provider === id);
          if (saved.length)
            return saved.map((issue) => ({
              ...issue,
              repairable:
                id !== "grok-build" &&
                health.configured &&
                issue.registration?.repairable === true
            }));
          if (!health.configured && !health.installed) return [];
          if (
            id === "grok-build" &&
            !status?.grokBuild?.installations.some(
              (e) => e.installation === "cli" && e.configured
            )
          )
            return [];
          if (id === "antigravity" && !status?.antigravity?.configured)
            return [];
          const signedOut = clientSignedOut(id, picker.confirmedRead, status);
          if (
            id === "antigravity" &&
            picker.offersAntigravityProfileSetup &&
            !signedOut
          )
            return [];
          const reason = clientModelLimitation(
            id,
            picker.confirmedRead,
            status
          );
          return reason
            ? [
                {
                  provider: id,
                  reason,
                  claudeSignIn: id === "claude" && signedOut
                }
              ]
            : [];
        })
      : [];
  const privateProfile = status?.antigravity?.details?.privateMemoryProfile;
  const canDeselectProfile =
    privateProfile === "selected" || privateProfile === "invalid";
  const busy = !!snapshot.busyCommand || checkingConnection !== null;
  const disabled = busy || !status;
  const runConnectionCheck = async (id: ClientId, label: string) => {
    setCheckingConnection(id);
    setActionError(null);
    setNotice(null);
    try {
      const checked = await statusStore.refresh({ fresh: true });
      if (checked) {
        const state = aiClientHealth(id, checked).state;
        setNotice(`${label} · ${clientConnectionLabels[state]}`);
      }
    } catch (cause) {
      showActionError(`Could not check ${label}.`, errorText(cause));
    } finally {
      setCheckingConnection(null);
    }
  };
  const runCheck = async (id: ClientId) => {
    setActionError(null);
    setNotice(null);
    try {
      const result = await statusStore.run<
        ActionResult & {
          capabilityRefresh?: { refreshed?: boolean; refreshError?: string };
        }
      >(id === "grok-build" ? "check_grok_build" : `check_${id}`);
      const discovery = result?.capabilityRefresh?.refreshed;
      if (
        discovery === false ||
        (discovery === undefined && result?.ok === false)
      ) {
        showActionError(
          "Couldn’t check model availability.",
          result?.capabilityRefresh?.refreshError ??
            result?.message ??
            result?.error,
          "status"
        );
      }
      if (id === "grok-build") picker.retry();
      else if (discovery !== false) picker.reread();
    } catch (cause) {
      showActionError("Couldn’t check model availability.", errorText(cause));
    }
  };
  const runMutation = async () => {
    if (!pending) return;
    const message = `Could not ${pending.action.toLowerCase()} ${pending.label}.`;
    setActionError(null);
    setNotice(null);
    try {
      const command =
        `${mutationCommands[pending.action]}_${pending.id}` as const;
      const result = await statusStore.run<ActionResult>(
        command,
        integrationConsentArgs(command, pending.conflictingMcpName)
      );
      if (result?.ok === false) {
        showActionError(message, result.message ?? result.error);
        return;
      }
      if (pending.id === "antigravity" && pending.action === "Disconnect")
        setProfileDialog(null);
      picker.reread();
    } catch (cause) {
      showActionError(message, errorText(cause));
    }
  };
  const runAntigravityPreference = async (command: AntigravityPreference) => {
    const message = "Could not update Antigravity settings.";
    setActionError(null);
    setNotice(null);
    try {
      const result = await statusStore.run<ActionResult>(command, {
        operatorConsented: true
      });
      if (result?.ok !== true) {
        showActionError(message, result?.message ?? result?.error);
        return;
      }
      if (command === "disable_antigravity_memory_profile") {
        setProfileDialog(null);
        picker.reread();
      }
    } catch (cause) {
      showActionError(message, errorText(cause));
    }
  };
  const copyLogin = async (command: string) => {
    setActionError(null);
    setNotice(null);
    try {
      const clipboard = window.koedDesktop?.clipboard;
      if (!clipboard) throw new Error("Clipboard is unavailable.");
      await clipboard.writeText(command);
      setNotice("Login command copied.");
    } catch (cause) {
      showActionError("Could not copy the sign-in command.", errorText(cause));
    }
  };
  const renderClients = () => (
    <>
      <Group title="AI Clients">
        {rows.map(({ id, label, health }) => {
          if (id === "grok-build")
            return status?.grokBuild ? (
              <GrokBuildRow
                key={id}
                report={status.grokBuild}
                health={health}
                ref={id === focusClient ? focusRef : undefined}
                disabled={disabled}
                portal={portal}
                statusStore={statusStore}
                refreshModels={picker.retry}
                onError={showActionError}
                onCheck={() => void runConnectionCheck(id, label)}
              />
            ) : null;
          const grants =
            id === "antigravity"
              ? antigravityIntegrationStatus(status)?.details
              : undefined;
          const historyAuthorized = grants?.historyAuthorized === true;
          const change = (action: Mutation) =>
            setPending({
              action,
              id,
              label,
              conflictingMcpName: health.conflictingMcpName
            });
          const primaryAction =
            health.state === "not_connected"
              ? "Connect"
              : health.repairable
                ? "Repair"
                : null;
          const check = () => void runConnectionCheck(id, label);
          const showCheck =
            health.state === "unavailable" ||
            (health.state === "needs_attention" &&
              !health.repairable &&
              !health.diagnosticAction);
          const canDisconnect = health.configured || grants?.captureAuthorized;
          const canChangeHistory =
            id === "antigravity" && (health.captureReady || historyAuthorized);
          const diagnostic = health.diagnostic;
          const showDetails = () => {
            if (diagnostic)
              setConnectionDetails({
                label,
                diagnostic,
                action: health.diagnosticAction
              });
          };
          const subline = [
            health.version,
            health.reason && clientConnectionReasons[health.reason]
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <div
              key={id}
              className="client-row"
              data-client={id}
              role="group"
              aria-label={label}
              tabIndex={-1}
              ref={id === focusClient ? focusRef : undefined}
            >
              <ClientIcon id={id} />
              <div className="row-copy">
                <strong>{label}</strong>
                {subline && <small>{subline}</small>}
              </div>
              <div className="client-actions">
                <Badge
                  variant={health.state === "connected" ? "outline" : "neutral"}
                >
                  {health.state === "connected" && <i className="status-dot" />}
                  {clientConnectionLabels[health.state]}
                </Badge>
                {primaryAction && (
                  <Button
                    className="client-action"
                    size="sm"
                    variant="outline"
                    aria-label={`${primaryAction} ${label}`}
                    disabled={disabled}
                    onClick={() => change(primaryAction)}
                  >
                    {primaryAction}
                  </Button>
                )}
                {showCheck && (
                  <Button
                    className="client-action"
                    size="sm"
                    variant="outline"
                    aria-label={`Check ${label} connection again`}
                    disabled={busy}
                    onClick={check}
                  >
                    {checkingConnection === id ? "Checking…" : "Check again"}
                  </Button>
                )}
                {health.diagnosticAction && (
                  <Button
                    className="client-action"
                    size="sm"
                    variant="outline"
                    aria-label={`View ${label} connection details`}
                    onClick={showDetails}
                  >
                    View details
                  </Button>
                )}
                {!showCheck ||
                diagnostic ||
                canChangeHistory ||
                canDisconnect ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          disabled={busy}
                          aria-label={label + " actions"}
                        />
                      }
                    >
                      <Ellipsis />
                    </DropdownMenuTrigger>
                    <DropdownMenuPopup align="end" portalContainer={portal}>
                      {!showCheck && (
                        <DropdownMenuItem onClick={check}>
                          Check again
                        </DropdownMenuItem>
                      )}
                      {diagnostic && !health.diagnosticAction && (
                        <DropdownMenuItem onClick={showDetails}>
                          View details
                        </DropdownMenuItem>
                      )}
                      {canChangeHistory && (
                        <DropdownMenuItem
                          disabled={disabled}
                          onClick={() =>
                            setPendingPreference(
                              historyAuthorized
                                ? "disable_antigravity_history"
                                : "enable_antigravity_history"
                            )
                          }
                        >
                          {historyAuthorized ? "Stop import" : "Allow import"}
                        </DropdownMenuItem>
                      )}
                      {canDisconnect && (
                        <DropdownMenuItem
                          disabled={disabled}
                          onClick={() => change("Disconnect")}
                        >
                          Disconnect
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuPopup>
                  </DropdownMenu>
                ) : (
                  <span aria-hidden="true" className="size-8 sm:size-7" />
                )}
              </div>
            </div>
          );
        })}
      </Group>

      <Group title="Model settings">
        <MemoryModelLink
          read={picker.read}
          assignment={picker.common}
          mixed={picker.mixed}
          needsAttention={problems.length > 0}
          onOpen={onOpenMemoryModel}
        />
      </Group>
    </>
  );
  return (
    <>
      {notice?.page === page && <p role="status">{notice.text}</p>}
      {snapshot.error && snapshot.error !== actionError?.detail && (
        <SettingsErrorNotice
          key={page}
          message="Could not refresh Koed status."
          detail={snapshot.error}
        />
      )}
      {actionError?.page === page && <SettingsErrorNotice {...actionError} />}
      {page === "memory-model" ? (
        <MemoryModelSettings
          picker={picker}
          onSaved={showSaved}
          writable={!!api?.setMemoryModel}
          issues={issues}
          busy={disabled || picker.refreshing}
          onCheck={(id) => void runCheck(id)}
          onCopyCommand={(command) => void copyLogin(command)}
          onRepair={(id, label) =>
            id === "grok-build"
              ? void runCheck(id)
              : setPending({ action: "Repair", id, label })
          }
          onPrivateProfileRequired={() => setProfileDialog("open")}
          profileOpen={profileDialog === "open"}
        >
          {canDeselectProfile && (
            <Group title="Private Antigravity profile">
              <div className="memory-model-row memory-model-actions">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() =>
                    setPendingPreference("disable_antigravity_memory_profile")
                  }
                >
                  Deselect profile
                </Button>
              </div>
            </Group>
          )}
        </MemoryModelSettings>
      ) : (
        renderClients()
      )}
      <div ref={portal} />
      {connectionDetails && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setConnectionDetails(null);
          }}
        >
          <ConnectionDetailsPopup {...connectionDetails} />
        </Dialog>
      )}
      {profileDialog && (
        <AntigravityProfileDialog
          open={profileDialog === "open"}
          statusStore={statusStore}
          error={picker.settingsError}
          finishSelection={picker.finishPrivateProfile}
          onClose={() => setProfileDialog("closed")}
          onComplete={() => {
            setProfileDialog(null);
            showSaved();
          }}
        />
      )}
      {pending && (
        <ConfirmAction
          title={`${pending.action} ${pending.label}?`}
          label={
            pending.action === "Repair" && pending.conflictingMcpName
              ? "Replace and repair"
              : pending.action
          }
          destructive={pending.action === "Disconnect"}
          description={integrationConsentDescription(
            `${mutationCommands[pending.action]}_${pending.id}`,
            pending.conflictingMcpName
          )}
          close={() => setPending(null)}
          confirm={() => void runMutation()}
        />
      )}
      {pendingPreference && (
        <ConfirmAction
          {...antigravityPreferences[pendingPreference]}
          close={() => setPendingPreference(null)}
          confirm={() => void runAntigravityPreference(pendingPreference)}
        />
      )}
    </>
  );
}
