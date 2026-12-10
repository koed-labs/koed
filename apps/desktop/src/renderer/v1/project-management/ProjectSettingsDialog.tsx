import { useEffect, useId, useMemo, useState } from "react";
import { Badge, Button, DialogFooter, Input } from "@koed-labs/ui";
import {
  Check,
  ChevronRight,
  CircleAlert,
  Laptop,
  MessageCircle,
  RefreshCw,
  Smile,
  Settings2
} from "lucide-react";
import type { PersonalProjectBatchInput } from "@koed-labs/shared";
import type { PersonalDesktopApi } from "@koed-labs/shared/personal-desktop";
import type { DesktopProject } from "../../../project-memory-ui.js";
import type { PersonalMemoryStore } from "../../state/personal-memory.js";
import {
  HomeSidebarTour,
  type HomeSidebarTourState
} from "../home/HomeSidebarTour.js";
import { projectKinEquipped, projectKinLook } from "../pixelkin/agent-kin.js";
import { ProjectSyncDetails } from "../../views/personal/ProjectSyncDetails.js";
import { ProjectChoice, ProjectError, ProjectPopup } from "./controls.js";
import {
  activeNamedProjects,
  excludedMembership
} from "./conversation-organization.js";
import {
  loadProjectSettings,
  settingsChanges,
  settingsMembership,
  selectSettingsSource,
  type ProjectSettingsDraft
} from "./project-settings-model.js";
import { projectErrorMessage } from "./use-organization-review.js";

import { isItemUnlocked } from "@koed-labs/kin-engine";
import {
  accountUnlockMask,
  checkNewUnlocks,
  gatedAdditions
} from "../pixelkin/account-equipment.js";
import { useAccountState } from "../use-account-state.js";
import { ProjectKinEditor } from "./ProjectKinEditor.js";
import { SuggestionCoin } from "./ProjectCoins.js";
import {
  ConversationsPanel,
  membershipSummary,
  projectRules,
  suggestionsForSelectedRules
} from "./ConversationsPanel.js";
import {
  proposalRevision,
  suggestionApprovalKey
} from "./folder-hint-suggestion.js";
import { recordingOriginWarning } from "./proposal-text.js";
import { clientOf, type SuggestionRow } from "./use-folder-suggestions.js";
import type { SupportedMemoryModelDriverId } from "@koed-labs/shared/ai-client-contract";

const pages = [
  { id: "general", name: "General", Icon: Settings2 },
  { id: "kin", name: "Kin", Icon: Smile },
  { id: "conversations", name: "Conversations", Icon: MessageCircle },
  { id: "sync", name: "Sync", Icon: RefreshCw }
] as const;
export type ProjectSettingsPage = (typeof pages)[number]["id"];

// Personal Device Sync is opt-in; while it is off there is nothing to review.
const deviceSyncEnabled = () =>
  typeof window !== "undefined" &&
  window.koedDesktop?.featureFlags?.personalDeviceSyncEnabled === true;

function stagedApprovalKey(projectId: string, row: SuggestionRow): string {
  return JSON.stringify([
    suggestionApprovalKey(projectId, row),
    proposalRevision(row.proposal)
  ]);
}

export function ProjectSettingsDialog({
  api,
  store,
  projects,
  inventoryPending = false,
  projectId,
  page = "general",
  anchorId,
  opener,
  suggestions,
  homeTour,
  onTourBack,
  onClose,
  onSave,
  onRefresh,
  onDelete,
  deviceSync = deviceSyncEnabled()
}: {
  api: PersonalDesktopApi;
  store: PersonalMemoryStore;
  projects: readonly DesktopProject[];
  inventoryPending?: boolean;
  projectId: string;
  page?: ProjectSettingsPage;
  anchorId?: string | null;
  opener?: HTMLElement | undefined;
  /** Conversations suggested in the background, for every Project. */
  suggestions?: { rows: readonly SuggestionRow[]; loading: boolean };
  homeTour?: HomeSidebarTourState;
  onTourBack?: () => void;
  onClose: () => void;
  /** Saves changes and suggestions, returning refreshed Projects, or null if
   * the save completed but the inventory could not be refreshed. */
  onSave: (
    project: DesktopProject,
    changes: PersonalProjectBatchInput["changes"],
    accepted: SuggestionRow[],
    rejected: SuggestionRow[],
    kinItems?: string[]
  ) => Promise<readonly DesktopProject[] | null>;
  onRefresh: () => Promise<readonly DesktopProject[]>;
  onDelete: (project: DesktopProject) => Promise<void>;
  /** Shows the Sync page; defaults to the Personal Device Sync switch. */
  deviceSync?: boolean;
}) {
  const account = window.koedDesktop?.account;
  const { state } = useAccountState(account, false);
  const unlockMask = accountUnlockMask(state);
  const visiblePages = deviceSync
    ? pages
    : pages.filter(({ id }) => id !== "sync");
  const [reviewedProjects, setReviewedProjects] = useState<
    readonly DesktopProject[] | null | undefined
  >(inventoryPending ? undefined : projects);
  if (reviewedProjects === undefined && !inventoryPending)
    setReviewedProjects(projects);
  const [active, setActive] = useState(projectId);
  const [panel, setPanel] = useState<ProjectSettingsPage>(
    page === "sync" && !deviceSync ? "general" : page
  );
  const showPanel = (next: ProjectSettingsPage) => {
    setPanel(next);
    if (homeTour?.step === 6 && next === "conversations") homeTour.onStep(7);
    if (homeTour?.step === 7 && next !== "conversations") homeTour.onStep(6);
  };
  const [draft, setDraft] = useState<ProjectSettingsDraft>();
  const [refreshAfterSave, setRefreshAfterSave] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  // Approvals bind the reviewed candidate and source revision to this Project.
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(new Set());
  // Suggested Conversations turned down; saving excludes them.
  const [rejected, setRejected] = useState<ReadonlySet<string>>(new Set());
  const [confirmation, setConfirmation] = useState<
    "delete" | "discard" | "tour-back" | null
  >(null);
  const [nextProject, setNextProject] = useState<string>();
  const [syncOpen, setSyncOpen] = useState(false);
  const named = activeNamedProjects(reviewedProjects ?? projects);
  useEffect(() => {
    let current = true;
    setDraft(undefined);
    if (reviewedProjects === undefined) return;
    if (reviewedProjects === null) {
      setError("Changes were saved, but Project settings could not refresh.");
      return;
    }
    setError("");
    const project = reviewedProjects.find((p) => p.id === active);
    if (!project) {
      setError("This Project is no longer available.");
      return;
    }
    void loadProjectSettings(api, project, reviewedProjects)
      .then((value) => {
        if (!current) return;
        setDraft(value);
        if (!value.inspectionError) setRefreshAfterSave(false);
      })
      .catch((cause) => {
        if (current) setError(projectErrorMessage(cause));
      });
    return () => {
      current = false;
    };
  }, [active, api, reviewedProjects]);
  // A Conversation already in this Project, or excluded from it, is not suggested.
  const suggested = useMemo(() => {
    if (!draft || draft.project.id !== active) return [];
    const unavailable = new Set(
      draft.conversations
        .filter(
          (c) =>
            c.explanation.included ||
            excludedMembership(c.explanation) ||
            settingsMembership(draft, c).included
        )
        .map((c) => c.sessionId)
    );
    return suggestionsForSelectedRules(
      draft,
      (suggestions?.rows ?? []).filter(
        (row) =>
          row.proposal.projects.some(({ id }) => id === active) &&
          !unavailable.has(row.sessionId) &&
          proposalRevision(row.proposal) !== undefined
      )
    );
  }, [suggestions?.rows, active, draft]);
  const validKeys = new Set(
    suggested.map((row) => suggestionApprovalKey(active, row))
  );
  const stillValid = (keys: ReadonlySet<string>) =>
    new Set([...keys].filter((key) => validKeys.has(key)));
  const acceptedRows = suggested.filter((row) =>
    accepted.has(stagedApprovalKey(active, row))
  );
  const validAccepted = new Set(
    acceptedRows.map((row) => stagedApprovalKey(active, row))
  );
  const saveWarning = recordingOriginWarning(acceptedRows);
  const saveWarningId = useId();
  const validRejected = stillValid(rejected);
  // Drop stale decisions so changed evidence or removed rules need fresh review.
  if (validAccepted.size !== accepted.size) setAccepted(validAccepted);
  if (validRejected.size !== rejected.size) setRejected(validRejected);
  const rejectedRows = suggested.filter((row) =>
    validRejected.has(suggestionApprovalKey(active, row))
  );
  const changes = draft ? settingsChanges(draft) : [];
  const equipped = draft && projectKinEquipped(draft.look);
  const initialItems =
    draft &&
    projectKinEquipped(
      projectKinLook(
        draft.project.id,
        draft.project.namedProject?.kin,
        draft.project.kinItems
      )
    );
  const kinItems =
    equipped && JSON.stringify(equipped) !== JSON.stringify(initialItems)
      ? equipped
      : undefined;
  const added = gatedAdditions(kinItems ?? [], initialItems ?? []);
  const unavailableItem = added.some(
    (item) => !isItemUnlocked(item, unlockMask)
  );
  const dirty =
    kinItems !== undefined ||
    changes.length > 0 ||
    acceptedRows.length > 0 ||
    rejectedRows.length > 0;
  // "1 to add · 1 to remove", plus any other edits on the other pages.
  const footerSummary = (() => {
    if (!draft) return "";
    const { add, remove } = membershipSummary(draft, acceptedRows.length);
    const membershipActions = new Set([
      "add_session",
      "remove_inclusion",
      "exclude_session",
      "add_back"
    ]);
    const parts = [
      ...(add > 0 ? [`${add} to add`] : []),
      ...(remove > 0 ? [`${remove} to remove`] : []),
      ...(rejectedRows.length > 0 ? [`${rejectedRows.length} to exclude`] : []),
      ...(kinItems !== undefined ||
      changes.some((c) => !membershipActions.has(c.action)) ||
      (add === 0 && remove === 0 && rejectedRows.length === 0)
        ? ["Unsaved changes"]
        : [])
    ];
    return parts.join(" · ");
  })();
  const editError =
    draft?.inspectionError ??
    (draft?.sync?.catalog && draft.sync.catalog.state !== "available"
      ? "Review Project sync before making changes."
      : undefined);
  const canSave = draft && !editError && dirty && draft.name.trim() && !busy;
  const close = () => {
    setNextProject(undefined);
    if (dirty) setConfirmation("discard");
    else onClose();
  };
  const settingsTour =
    homeTour && !confirmation && !syncOpen
      ? {
          ...homeTour,
          saveAndContinue:
            homeTour.step === 7 && dirty
              ? {
                  disabled: !canSave,
                  describedBy: saveWarning ? saveWarningId : undefined,
                  onSave: () => draft && void run(() => save(draft, true))
                }
              : undefined,
          onStep: (step: HomeSidebarTourState["step"]) => {
            if (step === 5) {
              if (dirty) setConfirmation("tour-back");
              else onTourBack?.();
            } else if (step === 6) showPanel("general");
            else if (step === 8) close();
          }
        }
      : undefined;
  const switchProject = (id: string) => {
    if (dirty) {
      setNextProject(id);
      setConfirmation("discard");
    } else {
      setActive(id);
      showPanel("general");
      setQuery("");
      setAccepted(new Set());
      setRejected(new Set());
    }
  };
  const mutate = (
    update: (draft: ProjectSettingsDraft) => ProjectSettingsDraft
  ) => setDraft((old) => (old ? update(old) : old));
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(projectErrorMessage(cause));
      setConfirmation(null);
    } finally {
      setBusy(false);
    }
  };
  const save = async (current: ProjectSettingsDraft, continueTour = false) => {
    if (added.length) await checkNewUnlocks(added, account);
    const accessoryChange: [] | [string[]] =
      kinItems === undefined ? [] : [kinItems];
    const refreshed = await onSave(
      current.project,
      [
        ...changes,
        ...rejectedRows.map((row) => ({
          action: "exclude_session" as const,
          sessionId: row.sessionId
        }))
      ],
      acceptedRows,
      rejectedRows,
      ...accessoryChange
    );
    if (continueTour) {
      onClose();
      return;
    }
    setAccepted(new Set());
    setRejected(new Set());
    setRefreshAfterSave(true);
    setDraft(undefined);
    setReviewedProjects(refreshed && [...refreshed]);
  };
  const retryRefresh = async () => {
    const refreshed = await onRefresh();
    setDraft(undefined);
    setReviewedProjects(refreshed);
  };
  const canRetryRefresh =
    refreshAfterSave &&
    (!reviewedProjects || (!draft && !!error) || !!draft?.inspectionError);
  const [now] = useState(Date.now);
  // Client and latest activity per Conversation, for the row's mark and age.
  const facts = useMemo(() => {
    const map = new Map<
      string,
      { client?: SupportedMemoryModelDriverId; latestAt?: string }
    >();
    for (const project of projects)
      for (const thread of project.threads)
        if (thread.sessionId && !map.has(thread.sessionId)) {
          const client = clientOf(thread.sourceAiClient);
          map.set(thread.sessionId, {
            ...(client ? { client } : {}),
            ...(thread.latestAt ? { latestAt: thread.latestAt } : {})
          });
        }
    return map;
  }, [projects]);
  const syncEntities = draft?.sync
    ? [
        ...(draft.sync.catalog ? [draft.sync.catalog] : []),
        ...draft.sync.memberships
      ]
    : [];
  const conflict = syncEntities.some((e) => e.state === "conflict");
  const pending = syncEntities.some(
    (e) => e.state === "pending" || (e.source && !e.source.ready)
  );
  const devices = [
    ...new Set(
      syncEntities.flatMap((e) => e.heads.map((h) => h.authorDeviceId))
    )
  ];
  return (
    <ProjectPopup
      title="Project settings"
      settings
      busy={busy}
      opener={opener}
      onClose={close}
      withTour={!!settingsTour}
    >
      <nav
        className="v1-pm-settings-nav"
        aria-label="Project settings sections"
      >
        <span className="v1-pm-nav-title">Project settings</span>
        <ProjectChoice
          label="Select Project"
          value={active}
          options={named.map((p) => ({
            value: p.id,
            label: p.id === active ? draft?.name || p.name : p.name,
            look:
              p.id === active && draft
                ? draft.look
                : projectKinLook(p.id, p.namedProject?.kin, p.kinItems)
          }))}
          onChange={switchProject}
          disabled={busy || !reviewedProjects}
        />
        <div className="v1-pm-settings-links">
          {visiblePages.map(({ id, name, Icon }) => (
            <Button
              key={id}
              variant="ghost"
              className="v1-pm-nav-link"
              aria-current={panel === id ? "page" : undefined}
              data-home-tour-highlight={
                settingsTour?.step === 6 && id === "conversations"
                  ? true
                  : undefined
              }
              onClick={() => {
                showPanel(id);
                setQuery("");
              }}
            >
              <Icon />
              {name}
              {id === "conversations" && suggested.length > 0 && (
                <span className="v1-pm-nav-coin">
                  <SuggestionCoin count={suggested.length} />
                </span>
              )}
              {id === "sync" && (conflict || pending) && (
                <span className="v1-pm-review-dot" />
              )}
            </Button>
          ))}
        </div>
      </nav>
      <div className="v1-pm-settings-detail">
        <header className="v1-pm-page-heading">
          <h2>{pages.find((p) => p.id === panel)?.name}</h2>
        </header>
        <div className="v1-pm-settings-body">
          {settingsTour &&
            (settingsTour.step === 6 || !draft || !!editError) && (
              <HomeSidebarTour
                tour={settingsTour}
                inDialog
                busy={busy}
                canAddAnchor={false}
              />
            )}
          {!draft && !error && <p role="status">Loading…</p>}
          <ProjectError error={error} />
          {panel !== "sync" && <ProjectError error={editError} />}
          {canRetryRefresh && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void run(retryRefresh)}
            >
              Retry refresh
            </Button>
          )}
          {draft && !editError && panel === "kin" && (
            <ProjectKinEditor
              unlockMask={unlockMask}
              look={draft.look}
              disabled={busy}
              onChange={(look) => mutate((old) => ({ ...old, look }))}
            />
          )}
          {draft && !editError && panel === "general" && (
            <>
              <div className="v1-pm-field">
                <label htmlFor="v1-pm-project-name">Project name</label>
                <Input
                  id="v1-pm-project-name"
                  value={draft.name}
                  maxLength={160}
                  disabled={busy}
                  onChange={(e) =>
                    mutate((old) => ({ ...old, name: e.target.value }))
                  }
                />
              </div>
              <div className="v1-pm-facts">
                <Badge>
                  {
                    draft.conversations.filter(
                      (c) => settingsMembership(draft, c).included
                    ).length
                  }{" "}
                  Conversations
                </Badge>
                <Badge>
                  {projectRules(draft).length} Anchor
                  {projectRules(draft).length === 1 ? "" : "s"}
                </Badge>
              </div>
              <div className="v1-pm-setting-row">
                <span>Anchors</span>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => showPanel("conversations")}
                >
                  Manage
                  <ChevronRight />
                </Button>
              </div>
              <div className="v1-pm-setting-row">
                <span>Remove Project</span>
                <Button
                  variant="destructive-outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => setConfirmation("delete")}
                >
                  Remove
                </Button>
              </div>
            </>
          )}
          {draft && !editError && panel === "conversations" && (
            <ConversationsPanel
              homeTour={settingsTour?.step === 7 ? settingsTour : undefined}
              draft={draft}
              anchorId={draft.project.id === projectId ? anchorId : undefined}
              busy={busy}
              query={query}
              onQuery={setQuery}
              suggested={suggested}
              suggestionsLoading={suggestions?.loading ?? false}
              accepted={
                new Set(
                  acceptedRows.map((row) => suggestionApprovalKey(active, row))
                )
              }
              onAccepted={(keys) =>
                setAccepted(
                  new Set(
                    suggested
                      .filter((row) =>
                        keys.has(suggestionApprovalKey(active, row))
                      )
                      .map((row) => stagedApprovalKey(active, row))
                  )
                )
              }
              rejected={rejected}
              onRejected={setRejected}
              facts={facts}
              now={now}
              onRule={(sourceId, selected) =>
                void run(async () =>
                  setDraft(
                    await selectSettingsSource(api, draft, sourceId, selected)
                  )
                )
              }
              onMembership={(sessionId, next) =>
                mutate((old) => {
                  const memberships = { ...old.memberships };
                  if (next) memberships[sessionId] = next;
                  else delete memberships[sessionId];
                  return { ...old, memberships };
                })
              }
            />
          )}
          {draft && panel === "sync" && (
            <>
              <div className="v1-pm-sync-status">
                <span className="v1-pm-status">
                  {conflict || pending ? (
                    <CircleAlert className="v1-pm-status-warning" />
                  ) : draft.sync ? (
                    <Check className="v1-pm-status-success" />
                  ) : (
                    <RefreshCw />
                  )}
                  {conflict
                    ? "Conflicting changes"
                    : pending
                      ? "Waiting for history"
                      : draft.sync
                        ? "No conflicts"
                        : "Sync status unavailable"}
                </span>
              </div>
              {devices.map((device) => (
                <div className="v1-pm-device-row" key={device}>
                  <Laptop />
                  <span>
                    {projects
                      .flatMap((p) => p.threads)
                      .find((t) => t.originDevice?.id === device)?.originDevice
                      ?.name ?? device}
                  </span>
                </div>
              ))}
              {api.manageMembershipSync && (
                <section className="v1-pm-section">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || dirty}
                    onClick={() => setSyncOpen(true)}
                  >
                    {conflict || pending ? "Review sync" : "Sync details"}
                  </Button>
                </section>
              )}
            </>
          )}
        </div>
        <DialogFooter className="v1-pm-settings-footer">
          <span>
            {unavailableItem
              ? "Remove unavailable accessories before saving."
              : dirty
                ? footerSummary
                : ""}
            <span
              id={saveWarningId}
              className="v1-pm-recording-warning"
              role="status"
            >
              {saveWarning}
            </span>
          </span>
          <Button variant="outline" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button
            aria-describedby={saveWarning ? saveWarningId : undefined}
            disabled={
              !draft ||
              !!editError ||
              !dirty ||
              !draft.name.trim() ||
              busy ||
              unavailableItem ||
              !canSave
            }
            onClick={() => draft && void run(() => save(draft))}
          >
            {busy ? "Saving…" : "Save changes"}
          </Button>
        </DialogFooter>
      </div>
      {confirmation && draft && (
        <ProjectPopup
          title={
            confirmation === "delete"
              ? `Remove ${draft.project.name}?`
              : "Discard changes?"
          }
          description={
            confirmation === "delete"
              ? "Conversations and Memory will be kept."
              : undefined
          }
          busy={busy}
          onClose={() => setConfirmation(null)}
        >
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setConfirmation(null)}
            >
              Keep editing
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (confirmation === "delete")
                  void run(() => onDelete(draft.project));
                else if (confirmation === "tour-back") onTourBack?.();
                else if (nextProject) {
                  setActive(nextProject);
                  showPanel("general");
                  setQuery("");
                  setAccepted(new Set());
                  setRejected(new Set());
                  setNextProject(undefined);
                  setConfirmation(null);
                } else onClose();
              }}
            >
              {confirmation === "delete" ? "Remove Project" : "Discard changes"}
            </Button>
          </DialogFooter>
        </ProjectPopup>
      )}
      {syncOpen && draft && api.manageMembershipSync && (
        <ProjectSyncDetails
          popupClassName="v1-app v1-project-ui v1-pm-dialog v1-pm-action"
          project={draft.project}
          projects={projects}
          manage={api.manageMembershipSync}
          store={store}
          open
          onOpenChange={(open) => {
            setSyncOpen(open);
            if (!open) onClose();
          }}
          onDeleted={onClose}
        />
      )}
    </ProjectPopup>
  );
}
