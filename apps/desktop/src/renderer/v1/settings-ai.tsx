import { useRef, useState, type Ref } from "react";
import {
  Badge,
  useToast,
  Button,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuPopup,
  DropdownMenuItem
} from "@koed-labs/ui";
import { CircleCheck, Ellipsis } from "lucide-react";
import {
  antigravityIntegrationStatus,
  clients,
  type ClientId
} from "./onboarding/model.js";
import {
  aiClientHealth,
  clientModelLimitation,
  clientSignedOut,
  savedMemoryModelProblems
} from "./client-health.js";
import { AntigravityProfileDialog } from "./onboarding/AntigravityProfileDialog.js";
import { SummarySettings } from "./project-page/SummarySettings.js";
import type { useSummaryRefresh } from "./project-page/use-summary-refresh.js";
import { useMemoryModel } from "./use-memory-model.js";
import { AiClientLogo } from "../views/personal/AiClientLogo.js";
import { integrationConsentCopy } from "../views/preferences/integration-consent.js";
import { ConfirmAction, Group } from "./settings-controls.js";
import { MemoryModelLink, MemoryModelSettings } from "./MemoryModelSettings.js";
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
const loginCommand = "claude auth login";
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
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingPreference, setPendingPreference] =
    useState<AntigravityPreference | null>(null);
  const [profileDialog, setProfileDialog] = useState<{
    source: "menu" | "model";
    open: boolean;
  } | null>(null);
  const [pending, setPending] = useState<{
    action: Mutation;
    id: ClientId;
    label: string;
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
  const showSaved = () => {
    toast({
      tone: "success",
      icon: <CircleCheck />,
      title: "Saved for all memory tasks."
    });
  };
  const savingModel = profileDialog?.source === "model";
  const closeProfile = () => {
    if (savingModel) setProfileDialog({ source: "model", open: false });
    else {
      setProfileDialog(null);
      picker.reread();
    }
  };
  const problems = savedMemoryModelProblems(
    picker.confirmedRead,
    snapshot.status
  );
  const disabled = !!snapshot.busyCommand || !snapshot.status;
  const runCheck = async (id: ClientId) => {
    setActionError(null);
    setNotice(null);
    try {
      const result = await statusStore.run<{
        ok?: boolean;
        message?: string;
        error?: string;
        capabilityRefresh?: { refreshed?: boolean };
      }>(`check_${id}`);
      const discoveryFailed = result?.capabilityRefresh?.refreshed === false;
      if (result?.ok === false || discoveryFailed) {
        setNotice(
          result?.message ??
            result?.error ??
            "Couldn’t check AI Client capabilities. Try again."
        );
      }
      if (!discoveryFailed) picker.reread();
    } catch (cause) {
      setActionError(errorText(cause));
    }
  };
  const runMutation = async () => {
    if (!pending) return;
    setActionError(null);
    try {
      const result = await statusStore.run<{ ok?: boolean; message?: string }>(
        `${mutationCommands[pending.action]}_${pending.id}`,
        { operatorConsented: true }
      );
      if (result?.ok === false)
        throw new Error(
          result.message ??
            "AI Client integration did not complete successfully."
        );
      if (pending.id === "antigravity" && pending.action === "Disconnect")
        setProfileDialog(null);
      picker.reread();
    } catch (cause) {
      setActionError(errorText(cause));
    }
  };
  const runAntigravityPreference = async (command: AntigravityPreference) => {
    setActionError(null);
    setNotice(null);
    try {
      const result = await statusStore.run<{ ok?: boolean }>(command, {
        operatorConsented: true
      });
      if (result?.ok !== true)
        throw new Error("The Antigravity setting could not be updated.");
      if (command === "disable_antigravity_memory_profile") {
        setProfileDialog(null);
        picker.reread();
      }
    } catch (cause) {
      setActionError(errorText(cause));
    }
  };
  const copyLogin = async (command: string) => {
    setActionError(null);
    try {
      const clipboard = window.koedDesktop?.clipboard;
      if (!clipboard) throw new Error("Clipboard is unavailable.");
      await clipboard.writeText(command);
      setNotice("Login command copied.");
    } catch (cause) {
      setActionError(errorText(cause));
    }
  };
  const renderClients = () => (
    <>
      <Group title="AI Clients">
        {clients.map(({ id, label }) => {
          const health = aiClientHealth(id, snapshot.status);
          const registration = problems.find(
            (problem) => problem.provider === id && problem.registration
          )?.registration;
          const showModelLimitation =
            id !== "antigravity" ||
            (picker.confirmedRead &&
              !picker.offersAntigravityProfileSetup &&
              (health.connected || health.needsAttention));
          const limitation =
            registration?.reason ??
            (showModelLimitation
              ? (clientModelLimitation(
                  id,
                  picker.confirmedRead,
                  snapshot.status
                ) ?? problems.find(({ provider }) => provider === id)?.reason)
              : undefined);
          const repairable =
            health.repairable ||
            (health.configured &&
              problems.some(
                (problem) =>
                  problem.provider === id && problem.registration?.repairable
              ));
          const showConnect = !health.configured && !health.repairable;
          const checkIntegration = health.needsAttention && !repairable;
          const login =
            !registration &&
            id === "claude" &&
            clientSignedOut(id, picker.confirmedRead, snapshot.status);
          const antigravityDetails =
            id === "antigravity"
              ? snapshot.status?.antigravity?.details
              : undefined;
          const grants =
            id === "antigravity"
              ? antigravityIntegrationStatus(snapshot.status)?.details
              : undefined;
          const showRepair =
            id === "antigravity" &&
            !health.configured &&
            health.repairable &&
            !grants?.captureAuthorized;
          const primaryAction = showRepair ? "Repair" : "Connect";
          const historyAuthorized = grants?.historyAuthorized === true;
          const privateMemoryProfile = antigravityDetails?.privateMemoryProfile;
          const privateProfileSelected = privateMemoryProfile === "selected";
          const change = (action: Mutation) =>
            setPending({ action, id, label });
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
              <span className={"client-icon " + id}>
                <AiClientLogo id={id} />
              </span>
              <div className="row-copy">
                <strong>{label}</strong>
                <small>
                  {health.needsAttention
                    ? health.description
                    : health.captureReady && health.mcpInstalled
                      ? "Capture ready · MCP installed"
                      : health.installed || health.configured
                        ? "Local AI Client"
                        : "Client unavailable on this device"}
                  {health.version && " · " + health.version}
                </small>
              </div>
              <div className="client-actions">
                <Badge variant={health.connected ? "outline" : "neutral"}>
                  {health.connected && <i className="status-dot" />}
                  {health.connected
                    ? "Connected"
                    : health.needsAttention
                      ? "Needs attention"
                      : health.unknown
                        ? "Status unsure"
                        : health.installed
                          ? "Disconnected"
                          : "Not installed"}
                </Badge>
                {(showConnect || showRepair) && (
                  <Button
                    size="sm"
                    variant="outline"
                    aria-label={`${primaryAction} ${label}`}
                    disabled={disabled || !health.installed || health.unknown}
                    onClick={() => change(primaryAction)}
                  >
                    {primaryAction}
                  </Button>
                )}
                {!showConnect && (checkIntegration || limitation) && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => void runCheck(id)}
                  >
                    {checkIntegration && !limitation
                      ? "Check integration again"
                      : "Check again"}
                  </Button>
                )}
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        disabled={disabled}
                        aria-label={label + " actions"}
                      />
                    }
                  >
                    <Ellipsis />
                  </DropdownMenuTrigger>
                  <DropdownMenuPopup align="end" portalContainer={portal}>
                    <DropdownMenuItem onClick={() => void runCheck(id)}>
                      Check again
                    </DropdownMenuItem>
                    {id === "antigravity" &&
                      (health.captureReady || historyAuthorized) && (
                        <DropdownMenuItem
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
                    {id === "antigravity" &&
                      health.captureReady &&
                      snapshot.status?.antigravity?.configured && (
                        <DropdownMenuItem
                          onClick={() =>
                            setProfileDialog({ source: "menu", open: true })
                          }
                        >
                          Sign in
                        </DropdownMenuItem>
                      )}
                    {id === "antigravity" &&
                      (privateProfileSelected ||
                        privateMemoryProfile === "invalid") && (
                        <DropdownMenuItem
                          onClick={() =>
                            setPendingPreference(
                              "disable_antigravity_memory_profile"
                            )
                          }
                        >
                          Deselect profile
                        </DropdownMenuItem>
                      )}
                    {repairable && !showRepair && (
                      <DropdownMenuItem onClick={() => change("Repair")}>
                        Repair integration
                      </DropdownMenuItem>
                    )}
                    {(health.configured || grants?.captureAuthorized) && (
                      <DropdownMenuItem onClick={() => change("Disconnect")}>
                        Disconnect
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuPopup>
                </DropdownMenu>
              </div>
              {limitation && (
                <div className="client-model-note">
                  <small>
                    Memory Model:{" "}
                    {login
                      ? "Sign in to Claude Code in your terminal, then check again."
                      : limitation}
                  </small>
                  {login && (
                    <small>
                      Recall through Claude Code is unavailable until you sign
                      in to its CLI. Claude Desktop sign-in doesn’t sign in the
                      CLI.
                    </small>
                  )}
                  {login && (
                    <div>
                      <code>{loginCommand}</code>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void copyLogin(loginCommand)}
                      >
                        Copy command
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </Group>
      <Group title="Model settings">
        <MemoryModelLink
          read={picker.read}
          assignment={picker.common}
          mixed={picker.mixed}
          onOpen={onOpenMemoryModel}
        />
      </Group>
    </>
  );
  return (
    <>
      {notice && <p role="status">{notice}</p>}
      {snapshot.error && snapshot.error !== actionError && (
        <p role="alert">{snapshot.error}</p>
      )}
      {actionError && <p role="alert">{actionError}</p>}
      {page === "memory-model" ? (
        <MemoryModelSettings
          picker={picker}
          onSaved={showSaved}
          writable={!!api?.setMemoryModel}
          problems={problems}
          busy={disabled || picker.refreshing}
          onCheck={(id) => void runCheck(id)}
          onPrivateProfileRequired={() =>
            setProfileDialog({ source: "model", open: true })
          }
          profileOpen={savingModel && profileDialog.open}
        />
      ) : (
        renderClients()
      )}
      <div ref={portal} />
      {profileDialog && (
        <AntigravityProfileDialog
          key={profileDialog.source}
          open={profileDialog.open}
          statusStore={statusStore}
          error={savingModel ? picker.settingsError : undefined}
          finishSelection={
            savingModel ? picker.finishPrivateProfile : undefined
          }
          onClose={closeProfile}
          onComplete={
            savingModel
              ? () => {
                  setProfileDialog(null);
                  showSaved();
                }
              : closeProfile
          }
        />
      )}
      {pending && (
        <ConfirmAction
          title={`${pending.action} ${pending.label}?`}
          label={pending.action}
          destructive={pending.action === "Disconnect"}
          description={
            pending.id === "antigravity"
              ? integrationConsentCopy[
                  `${mutationCommands[pending.action]}_${pending.id}`
                ].description
              : pending.action === "Disconnect"
                ? "Remove the Koed integration from this AI Client’s local profile."
                : "Configure the Koed integration in this AI Client’s local profile."
          }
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
