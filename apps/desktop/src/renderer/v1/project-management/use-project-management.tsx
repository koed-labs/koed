import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@koed-labs/ui";
import { Check, X } from "lucide-react";
import type {
  PersonalGitContext,
  PersonalConversationOrganizationInput,
  PersonalConversationOrganizationResult
} from "@koed-labs/shared";
import type { PersonalDesktopApi } from "@koed-labs/shared/personal-desktop";
import {
  mergeProjectSources,
  type DesktopProject
} from "../../../project-memory-ui.js";
import type { PersonalMemoryStore } from "../../state/personal-memory.js";
import type { SidebarManagement } from "../ProjectSidebar.js";
import type {
  SidebarConversation,
  SidebarDrop
} from "../project-sidebar-model.js";
import {
  tourSteps,
  type HomeSidebarTourProject,
  type HomeSidebarTourState
} from "../home/HomeSidebarTour.js";
import {
  activeNamedProjects,
  excludedMembership,
  inverseOrganizationEdit,
  moveConversationEdit,
  requireSoleMembership,
  reviewConversationOrganization
} from "./conversation-organization.js";
import { CreateProjectDialog } from "./CreateProjectDialog.js";
import {
  ProjectSettingsDialog,
  type ProjectSettingsPage
} from "./ProjectSettingsDialog.js";
import { MoveConversationDialog } from "./MoveConversationDialog.js";
import { ConversationProjectsDialog } from "./ConversationProjectsDialog.js";
import { SourceContextDialog } from "./SourceContextDialog.js";
import { applySuggestions } from "./apply-suggestion.js";
import {
  saveLocalProjectKinItems,
  withLocalProjectKinItems
} from "./project-kin-preferences.js";
import {
  inferredGitAnchorKey,
  recordInferredGitAnchors
} from "./infer-git-anchor.js";
import { folderHintCache } from "./folder-hint-cache.js";
import { useFolderSuggestions } from "./use-folder-suggestions.js";
import { useSuggestionDismissals } from "./suggestion-dismissals.js";
import {
  projectErrorMessage,
  type ConversationManagementTarget
} from "./use-organization-review.js";

type Modal =
  | { kind: "create" }
  | {
      kind: "settings";
      projectId: string;
      page?: ProjectSettingsPage;
      anchorId?: string | null;
      opener?: HTMLElement | undefined;
    }
  | {
      kind: "move" | "membership" | "context";
      target: ConversationManagementTarget;
      destinationId?: string;
      droppedRow?: SidebarConversation;
      axis?: "git" | "folder";
    };
// How long a confirmation, and its Undo, stay up.
export const NOTICE_MS = 5_000;
type Notice = {
  message: string;
  undo?: PersonalConversationOrganizationResult;
  error?: string;
};

export function useProjectManagement({
  scopeKey,
  api,
  store,
  projects,
  onKinItemsSaved,
  homeTour,
  onTourProjectCreated,
  onConversationDropped,
  onOrganized
}: {
  scopeKey: string | null;
  api: PersonalDesktopApi | null;
  store: PersonalMemoryStore | null;
  projects: readonly DesktopProject[];
  onKinItemsSaved?: () => void;
  homeTour?: HomeSidebarTourState;
  onTourProjectCreated?: (project: HomeSidebarTourProject) => void;
  onConversationDropped?: (projectId: string, row: SidebarConversation) => void;
  onOrganized: (
    sessionId: string,
    projects: readonly DesktopProject[],
    preferredProjectId?: string
  ) => void;
}) {
  const operationScope = useMemo(
    () => ({ scopeKey, api, store }),
    [scopeKey, api, store]
  );
  const scope = useRef(operationScope);
  scope.current = operationScope;
  const [state, setState] = useState<{
    scope: typeof operationScope;
    modal: Modal | null;
    notice: Notice | null;
  }>({ scope: operationScope, modal: null, notice: null });
  const [busy, setBusy] = useState(false);
  const [dropPreviews, setDropPreviews] = useState<{
    scope: typeof operationScope;
    drops: SidebarDrop[];
  }>({ scope: operationScope, drops: [] });
  const alive = useRef(true);
  const locked = useRef(false);
  const lastLooseDrop = useRef<Promise<boolean> | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const sameScope = (value: typeof state) => value.scope === operationScope;
  const scopeIsCurrent = () =>
    alive.current && scope.current === operationScope;
  const clearSidebarDrop = (matches: (preview: SidebarDrop) => boolean) => {
    setDropPreviews((previous) =>
      previous.scope === operationScope
        ? {
            ...previous,
            drops: previous.drops.filter((drop) => !matches(drop))
          }
        : previous
    );
  };
  const current = sameScope(state) ? state : { modal: null, notice: null };
  const sidebarDrops =
    dropPreviews.scope === operationScope ? dropPreviews.drops : [];
  const open = (modal: Modal | null) =>
    setState((old) => ({
      scope: operationScope,
      modal,
      notice: sameScope(old) ? old.notice : null
    }));
  const notice = (value: Notice | null) =>
    setState((old) => ({
      scope: operationScope,
      notice: value,
      modal: sameScope(old) ? old.modal : null
    }));
  const available =
    !!scopeKey &&
    !!api?.manageProject &&
    !!api.manageSourceContext &&
    !!api.createProject &&
    !!store;
  // Suggestions are worked out in the background, a little after start-up and
  // a batch at a time, so the sidebar can show a count beside each Project.
  const forgetSuggestions = () => folderHintCache.clear(api, scopeKey);
  const worked = useFolderSuggestions(api ?? undefined, projects, available, {
    scopeKey,
    startDelayMs: 2500,
    pauseMs: 300
  });
  // Background writes require recording-device evidence or a scoped local import.
  // Unknown-device candidates stay in the User's Project review.
  const inferred = useRef({
    scope: operationScope,
    attempted: new Set<string>()
  });
  const [rescanScope, setRescanScope] = useState<typeof operationScope>();
  // Keep the current scan moving while inference records Anchors from completed batches.
  useEffect(() => {
    if (rescanScope !== operationScope || worked.loading) return;
    setRescanScope(undefined);
    folderHintCache.clear(api, scopeKey);
  }, [api, scopeKey, rescanScope, operationScope, worked.loading]);
  const namedAnchors = useMemo(() => {
    const targets = new Map<string, PersonalGitContext>();
    for (const project of activeNamedProjects(projects)) {
      for (const rule of project.inclusionRules ?? []) {
        if (!rule.removedAt && rule.target.kind === "repository") {
          const { repository } = rule.target;
          targets.set(repository.key, repository);
        }
      }
    }
    return targets;
  }, [projects]);
  useEffect(() => {
    if (!api || !store || !scopeKey || !available || worked.hints.size === 0)
      return;
    if (inferred.current.scope !== operationScope)
      inferred.current = { scope: operationScope, attempted: new Set() };
    const { attempted } = inferred.current;
    // The API requires a named Project rule. A raw Anchor group alone cannot
    // authorize inference, and a matching Project can appear after its hints.
    const fresh = new Map(
      [...worked.hints].filter(
        ([id, hints]) =>
          !attempted.has(id) &&
          hints.some((hint) => {
            const key = inferredGitAnchorKey(hint);
            return key !== undefined && namedAnchors.has(key);
          })
      )
    );
    if (fresh.size === 0) return;
    for (const id of fresh.keys()) attempted.add(id);
    const check = () => {
      if (!scopeIsCurrent())
        throw new Error("The active account or backend changed.");
    };
    void recordInferredGitAnchors(api, namedAnchors, fresh, scopeKey, check)
      .then(async ({ recorded }) => {
        if (recorded.length === 0) return;
        check();
        await store.loadProjects({ silent: true });
        check();
        setRescanScope(operationScope);
      })
      .catch(() => {});
  }, [operationScope, available, namedAnchors, worked.hints]);
  // Suggestions the User turned down stay out of the list and the counts.
  const { isDismissed, dismiss } = useSuggestionDismissals(scopeKey);
  // Nor is a Conversation suggested for a Project it is already in (added
  // directly, say): only the Projects it is not yet in stay on the row.
  const members = useMemo(() => {
    const byProject = new Map<string, Set<string>>();
    for (const project of projects) {
      byProject.set(
        project.id,
        new Set(
          project.threads.flatMap((t) => (t.sessionId ? [t.sessionId] : []))
        )
      );
    }
    return byProject;
  }, [projects]);
  const shown = useMemo(
    () =>
      worked.rows.flatMap((row) => {
        const open = row.proposal.projects.filter(
          ({ id }) =>
            !isDismissed(id, row) && !members.get(id)?.has(row.sessionId)
        );
        if (open.length === row.proposal.projects.length) return [row];
        return open.length > 0
          ? [{ ...row, proposal: { ...row.proposal, projects: open } }]
          : [];
      }),
    [worked.rows, isDismissed, members]
  );
  const suggestions = { ...worked, rows: shown };
  const run = async <T,>(work: (check: () => void) => Promise<T>) => {
    if (!available || locked.current)
      throw new Error("Project management is busy or unavailable.");
    const check = () => {
      if (!scopeIsCurrent())
        throw new Error("The active account or backend changed.");
    };
    check();
    locked.current = true;
    setBusy(true);
    try {
      return await work(check);
    } finally {
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  };
  const refresh = async (
    check: () => void,
    sessionId?: string,
    preferredProjectId?: string,
    membershipOnly = false
  ) => {
    check();
    const snapshot = await (membershipOnly
      ? store!.loadProjects({ silent: true, background: "memberships" })
      : store!.loadProjects({ silent: true }));
    check();
    if (snapshot.error)
      throw new Error(
        `Saved, but the sidebar could not refresh. ${snapshot.error}`
      );
    if (sessionId)
      onOrganized(
        sessionId,
        [...snapshot.projectsById.values()],
        preferredProjectId
      );
  };
  const readLatestProjectInventory = async (check: () => void) => {
    check();
    const { localCheckouts } = store!.current().inventory;
    // A concurrent store refresh can supersede ours and leave its published
    // snapshot behind. Review versions from a direct post-write inventory read.
    const [latest, local] = await Promise.all([
      api!.listProjects(),
      api!.listProjectMetadata?.().catch(() => localCheckouts) ?? localCheckouts
    ]);
    check();
    return withLocalProjectKinItems(
      mergeProjectSources(latest, local),
      scopeKey!
    );
  };
  const reviewMove = async (
    check: () => void,
    sessionId: string,
    move: { sourceId: string } | { destinationId: string }
  ) => {
    // A confirmed drop updates Home before the full inventory refresh completes.
    // Read current versions for each drop without waiting for source enumeration.
    const latest = api!.listNamedProjects
      ? mergeProjectSources(
          await api!.listNamedProjects({ catalogOnly: true }),
          []
        )
      : await readLatestProjectInventory(check);
    check();
    const review = await reviewConversationOrganization(
      api!,
      latest,
      sessionId,
      "destinationId" in move ? [move.destinationId] : undefined,
      scopeKey!
    );
    check();
    if ("sourceId" in move) requireSoleMembership(review, move.sourceId);
    return review;
  };
  const perform = async (
    check: () => void,
    target: ConversationManagementTarget,
    edit: PersonalConversationOrganizationInput,
    preferredProjectId?: string,
    message = `Updated ${target.title}`,
    droppedRow?: SidebarConversation
  ) => {
    check();
    const result = await api!.manageSourceContext!({
      action: "organize",
      sessionId: target.sessionId,
      expectedScopeKey: scopeKey!,
      edit
    });
    check();
    if (!result.organization)
      throw new Error(
        "The saved organization result is missing. Refresh before trying again."
      );
    open(null);
    forgetSuggestions();
    const saved = { message, undo: result.organization };
    notice(saved);
    const affected = result.organization.after.projects;
    const preview =
      droppedRow &&
      (droppedRow.sourceSessionIds?.length ?? 0) <= 1 &&
      preferredProjectId &&
      affected.some(
        ({ project, explanation }) =>
          project.projectId === preferredProjectId && explanation.included
      )
        ? {
            row: droppedRow,
            destinationId: preferredProjectId,
            removedProjectIds: affected
              .filter(({ explanation }) => !explanation.included)
              .map(({ project }) => project.projectId)
          }
        : undefined;
    if (preview) {
      setDropPreviews((previous) => ({
        scope: operationScope,
        drops: [
          ...(previous.scope === operationScope
            ? previous.drops.filter(
                (drop) => drop.row.sessionId !== target.sessionId
              )
            : []),
          preview
        ]
      }));
      onConversationDropped?.(preview.destinationId, preview.row);
    }
    const refreshing = refresh(
      check,
      target.sessionId,
      preferredProjectId,
      !!preview && !target.sourceProjectId && !edit.corrections.length
    )
      .catch((cause) => {
        if (!scopeIsCurrent()) return;
        setState((old) =>
          sameScope(old) && old.notice === saved
            ? {
                ...old,
                notice: { ...saved, error: projectErrorMessage(cause) }
              }
            : old
        );
      })
      .finally(() => {
        if (preview && scopeIsCurrent())
          clearSidebarDrop((drop) => drop === preview);
      });
    if (!preview) {
      await refreshing;
      check();
      if (droppedRow && preferredProjectId)
        onConversationDropped?.(preferredProjectId, droppedRow);
    }
  };
  const action = (
    row: SidebarConversation,
    kind: "move" | "membership" | "context"
  ) => {
    if (!row.sessionId || row.managementPending || locked.current) return;
    open({
      kind,
      target: {
        sessionId: row.sessionId,
        title: row.title,
        sourceProjectId: row.sourceProjectId
      }
    });
  };
  // Resolves true once the Conversation is in the Project; false when nothing
  // changed, a dialog took over, or it failed (the toast says why).
  const drop = (
    row: SidebarConversation,
    destinationId: string
  ): Promise<boolean> => {
    if (
      !row.sessionId ||
      row.managementPending ||
      row.sourceProjectId === destinationId ||
      locked.current
    )
      return Promise.resolve(false);
    const target = {
      sessionId: row.sessionId,
      title: row.title,
      sourceProjectId: row.sourceProjectId
    };
    let moved = false;
    return run(async (check) => {
      const review = await reviewMove(
        check,
        target.sessionId,
        target.sourceProjectId
          ? { sourceId: target.sourceProjectId }
          : { destinationId }
      );
      const destination = review.memberships.find(
        (m) => m.project.id === destinationId
      );
      if (destination && excludedMembership(destination.explanation)) {
        open({ kind: "move", target, destinationId, droppedRow: row });
        return;
      }
      const edit = moveConversationEdit(
        review,
        target.sourceProjectId,
        destinationId
      );
      if (edit) {
        const name = projects.find((p) => p.id === destinationId)?.name;
        await perform(
          check,
          target,
          edit,
          destinationId,
          name ? `Added ${target.title} to ${name}` : undefined,
          row
        );
        moved = true;
      }
    })
      .then(() => moved)
      .catch((cause) => {
        if (scopeIsCurrent())
          notice({
            message: "Could not move Conversation",
            error: projectErrorMessage(cause)
          });
        return false;
      });
  };
  // A loose coin can be released while the previous save is still waiting
  // for the server. Review it after that save, with the new Project version.
  // Stop the chain if a dialog or error needs attention or the account changed.
  const enqueueDrop = (row: SidebarConversation, destinationId: string) => {
    if (row.sourceProjectId) return drop(row, destinationId);
    const previous = lastLooseDrop.current;
    const pending = previous
      ? previous.then(
          (added) => added && scopeIsCurrent() && drop(row, destinationId)
        )
      : drop(row, destinationId);
    lastLooseDrop.current = pending;
    return pending.finally(() => {
      if (lastLooseDrop.current === pending) lastLooseDrop.current = null;
    });
  };
  const management: SidebarManagement | undefined = available
    ? {
        busy,
        onCreateProject: () => {
          open({ kind: "create" });
          if (homeTour?.step === 4) homeTour.onStep(5);
        },
        onProjectSettings: (id, opener) => {
          const projectId = id ?? activeNamedProjects(projects)[0]?.id;
          open(
            projectId
              ? { kind: "settings", projectId, opener }
              : { kind: "create" }
          );
        },
        onConversationAction: action,
        onDrop: enqueueDrop
      }
    : undefined;
  const modal = current.modal;
  const createTour = homeTour?.step === 5 ? homeTour : undefined;
  const settingsTour =
    modal?.kind === "settings" &&
    (homeTour?.step === 6 || homeTour?.step === 7) &&
    homeTour.project?.id === modal.projectId
      ? homeTour
      : undefined;
  const dialogProps =
    modal && "target" in modal && api
      ? {
          api,
          projects,
          target: modal.target,
          onClose: () => open(null),
          onApply: (
            edit: PersonalConversationOrganizationInput,
            preferredProjectId?: string
          ) =>
            run(async (check) => {
              if (modal.kind === "move" && modal.target.sourceProjectId)
                await reviewMove(check, modal.target.sessionId, {
                  sourceId: modal.target.sourceProjectId
                });
              await perform(
                check,
                modal.target,
                edit,
                preferredProjectId,
                undefined,
                modal.droppedRow
              );
            })
        }
      : null;
  const undo = async () => {
    const previous = current.notice?.undo;
    if (!previous) return;
    try {
      await run(async (check) => {
        const edit = inverseOrganizationEdit(previous);
        if (!edit) return;
        const sessionId = edit.expectedContext.sessionId;
        check();
        await api!.manageSourceContext!({
          action: "organize",
          sessionId,
          edit
        });
        check();
        clearSidebarDrop((drop) => drop.row.sessionId === sessionId);
        notice({ message: "Change undone" });
        try {
          await refresh(check, sessionId);
        } catch (cause) {
          check();
          notice({
            message: "Change undone",
            error: projectErrorMessage(cause)
          });
        }
      });
    } catch (cause) {
      if (scopeIsCurrent())
        notice({ ...current.notice!, error: projectErrorMessage(cause) });
    }
  };
  // A confirmation clears itself; an error stays until dismissed.
  const clearing = current.notice && !current.notice.error;
  useEffect(() => {
    if (!clearing || busy) return;
    const timer = window.setTimeout(() => notice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [current.notice, clearing, busy]);
  const overlays = available && (
    <>
      {modal?.kind === "create" && (
        <CreateProjectDialog
          key={scopeKey}
          homeTour={createTour}
          onClose={() => {
            open(null);
            createTour?.onStep(4);
          }}
          onCreate={(name, requestId) =>
            run(async (check) => {
              check();
              const result = await api!.createProject!({ name, requestId });
              check();
              const openCreatedSettings = () => {
                open({ kind: "settings", projectId: result.projectId });
                if (createTour)
                  onTourProjectCreated?.({
                    id: result.projectId,
                    name,
                    requestId
                  });
              };
              notice({ message: `Created ${name}` });
              if (result.project && !result.project.deletedAt) {
                store!.addCreatedProject(result.project);
                openCreatedSettings();
                return;
              }
              open(null);
              try {
                await refresh(check);
                openCreatedSettings();
              } catch (cause) {
                check();
                createTour?.onStep(4);
                notice({
                  message: `Created ${name}`,
                  error: projectErrorMessage(cause)
                });
              }
            })
          }
        />
      )}
      {modal?.kind === "settings" && (
        <ProjectSettingsDialog
          key={`${scopeKey}:${modal.projectId}`}
          api={api!}
          store={store!}
          projects={projects}
          inventoryPending={sidebarDrops.length > 0}
          projectId={modal.projectId}
          page={modal.page}
          anchorId={modal.anchorId}
          opener={modal.opener}
          suggestions={suggestions}
          homeTour={settingsTour}
          onTourBack={() => {
            if (!scopeIsCurrent()) return;
            open({ kind: "create" });
            settingsTour?.onStep(5);
          }}
          onClose={() => {
            if (!scopeIsCurrent()) return;
            open(null);
            settingsTour?.onStep(8);
          }}
          onRefresh={() => run(readLatestProjectInventory)}
          onSave={(project, changes, accepted, rejected, kinItems) =>
            run(async (check) => {
              check();
              const reviewedVersion = project.namedProject!.version;
              const saved =
                changes.length > 0
                  ? await api!.manageProject!({
                      action: "apply_sources",
                      projectId: project.id,
                      expectedVersion: reviewedVersion,
                      ...(rejected.length > 0
                        ? { expectedScopeKey: scopeKey! }
                        : {}),
                      changes
                    })
                  : undefined;
              check();
              if (saved && saved.project.projectId !== project.id)
                throw new Error("Save response belongs to another Project.");
              if (kinItems !== undefined) {
                try {
                  saveLocalProjectKinItems(scopeKey!, project.id, kinItems);
                } catch (cause) {
                  if (saved) await refresh(check).catch(() => {});
                  throw new Error(
                    saved
                      ? "Project changes saved, but accessories could not be saved on this device."
                      : "Accessories could not be saved on this device.",
                    { cause }
                  );
                }
                onKinItemsSaved?.();
              }
              if (kinItems !== undefined && !saved && accepted.length === 0) {
                notice({ message: "Project settings saved" });
                return withLocalProjectKinItems(projects, scopeKey!);
              }
              // Excluded now, so no longer suggested here or in the sidebar.
              if (rejected.length > 0) dismiss(project.id, rejected);
              const status: Notice = { message: "Project settings saved" };
              if (accepted.length > 0) {
                try {
                  const latest = mergeProjectSources(
                    await api!.listProjects(),
                    []
                  );
                  check();
                  // Only this Save may advance the reviewed destination version.
                  const destination = latest.find(
                    (entry) => entry.id === project.id
                  );
                  if (
                    destination?.namedProject?.version !==
                    (saved?.project.version ?? reviewedVersion)
                  )
                    throw new Error(
                      "The destination Project changed. Review the suggestions again."
                    );
                  const added = await applySuggestions(
                    api!,
                    latest,
                    accepted,
                    project.id,
                    scopeKey!,
                    check
                  );
                  check();
                  if (added.failed.length > 0) {
                    status.message += `. ${added.done} of ${accepted.length} suggested conversations added.`;
                    status.error = added.failed.join("\n");
                  } else {
                    status.message += `. Added ${added.done} ${added.done === 1 ? "conversation" : "conversations"}.`;
                  }
                } catch (cause) {
                  check();
                  status.message += ". No suggested conversations added.";
                  status.error = projectErrorMessage(cause);
                }
                forgetSuggestions();
              }
              notice(status);
              let saveError = status.error;
              const reportRefreshError = (cause: unknown) => {
                check();
                saveError = [saveError, projectErrorMessage(cause)]
                  .filter(Boolean)
                  .join("\n");
                notice({ ...status, error: saveError });
              };
              await refresh(check).catch(reportRefreshError);
              try {
                return await readLatestProjectInventory(check);
              } catch (cause) {
                reportRefreshError(cause);
                return null;
              }
            })
          }
          onDelete={(project) =>
            run(async (check) => {
              check();
              const result = await api!.manageProject!({
                action: "delete",
                projectId: project.id,
                expectedVersion: project.namedProject!.version
              });
              check();
              if (
                result.project.projectId !== project.id ||
                !result.project.deletedAt
              )
                throw new Error(
                  "Koed did not confirm that this Project was removed."
                );
              open(null);
              settingsTour?.onStep(8);
              const message = `Removed ${project.name}`;
              notice({ message });
              try {
                const snapshot = await store!.removeDeletedProject(project.id);
                check();
                if (snapshot.error)
                  throw new Error(
                    `Saved, but the sidebar could not refresh. ${snapshot.error}`
                  );
              } catch (cause) {
                check();
                notice({
                  message,
                  error: projectErrorMessage(cause)
                });
              }
            })
          }
        />
      )}
      {dialogProps && modal?.kind === "move" && (
        <MoveConversationDialog
          key={`${scopeKey}:${modal.target.sessionId}:move`}
          {...dialogProps}
          destinationId={modal.destinationId}
        />
      )}
      {dialogProps && modal?.kind === "membership" && (
        <ConversationProjectsDialog
          key={`${scopeKey}:${modal.target.sessionId}:membership`}
          {...dialogProps}
        />
      )}
      {dialogProps && modal?.kind === "context" && (
        <SourceContextDialog
          key={`${scopeKey}:${modal.target.sessionId}:context`}
          {...dialogProps}
          axis={modal.axis}
          scopeKey={scopeKey}
        />
      )}
      {current.notice && (
        <div
          className="v1-project-ui v1-pm-toast"
          data-tour-at-bottom={
            (homeTour && homeTour.step >= tourSteps.history) || undefined
          }
          role={current.notice.error ? "alert" : "status"}
        >
          <Check />
          <span>
            {current.notice.message}
            {current.notice.error && <small>{current.notice.error}</small>}
          </span>
          {current.notice.undo && (
            <Button
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={() => void undo()}
            >
              Undo
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Dismiss notification"
            onClick={() => notice(null)}
          >
            <X />
          </Button>
        </div>
      )}
    </>
  );
  return {
    management,
    sidebarDrops,
    overlays,
    busy,
    dialogOpen: Boolean(modal),
    openContext: (
      target: ConversationManagementTarget,
      axis: "git" | "folder"
    ) => open({ kind: "context", target, axis }),
    openMemberships: (target: ConversationManagementTarget) =>
      open({ kind: "membership", target }),
    openSettings: (
      projectId: string,
      page?: ProjectSettingsPage,
      opener?: HTMLElement
    ) => open({ kind: "settings", projectId, opener, page }),
    openAnchor: (
      projectId: string,
      anchorId: string | null,
      opener: HTMLElement
    ) =>
      open({
        kind: "settings",
        projectId,
        page: "conversations",
        anchorId,
        opener
      })
  };
}
