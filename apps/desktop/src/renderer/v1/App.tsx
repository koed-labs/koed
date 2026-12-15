import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from "react";
import type { PersonalDesktopApi } from "@koed-labs/shared/personal-desktop";
import type { ManagedConversationDesktopApi } from "../../ipc/managed-conversation-protocol.js";
import type {
  V1ConversationIntent,
  V1Profile,
  V1Provenance
} from "../../ipc/v1-state-protocol.js";
import type { DesktopProject } from "../../project-memory-ui.js";
import {
  projectForLocalProject,
  sessionSelectionId
} from "../../project-memory-ui.js";
import { projectExecutionFolders } from "../../project-source-navigation.js";
import {
  appendManagedConversationUpdate,
  managedConversationUpdatesSince,
  type ManagedConversationUpdateEnvelope
} from "../state/managed-conversation-runtime.js";
import {
  V1Settings,
  type V1SettingsProps,
  type V1SettingsTab
} from "./settings.js";
import { ConversationSummaryCard } from "./conversation/ConversationSummaryCard.js";
import { useConversationSummaryCards } from "./conversation/use-conversation-summary.js";
import { useSummaryRefresh } from "./project-page/use-summary-refresh.js";
import { savedMemoryModelProblems } from "./client-health.js";
import { useMemoryModelRead } from "./use-memory-model.js";
import { Home, HomeOnboarding } from "./home/Home.js";
import {
  tourSteps,
  type HomeSidebarTourProject,
  type HomeSidebarTourState,
  type HomeSidebarTourStep
} from "./home/HomeSidebarTour.js";
import {
  useHomeOnboardingHandoff,
  useHomeOnboardingPhase,
  useHomeStartup
} from "./home/use-home-startup.js";
import { homeProjectEntries } from "./home/home-model.js";
import { useHomeClients } from "./home/use-home-clients.js";
import "./app-layout.css";
import "./app.css";
import { ConversationPresentationContext } from "../conversation-presentation.js";
import { DesktopStarting } from "../desktop-starting.js";
import { createCollaborationRendererClient } from "../../collaboration/renderer-client.js";
import { DesktopStatusStore } from "../services/desktop-commands.js";
import { createRendererPlatform } from "../services/platform.js";
import { PersonalMemoryStore } from "../state/personal-memory.js";
import { useManagedConversationLifecycle } from "../state/use-managed-conversation-lifecycle.js";
import { ThemeStore } from "../state/theme.js";
import { useDesktopStatus } from "../state/use-status.js";
import { StoreConversation } from "../views/personal/PersonalMemoryViews.js";
import { NavigationShell } from "./NavigationShell.js";
import { RecallActivityPage } from "./RecallActivityPage.js";
import {
  RecallActivityDetail,
  type RecallTaskLink
} from "./RecallActivityDetail.js";
import { ProjectPage } from "./project-page/ProjectPage.js";
import { useProjectManagement } from "./project-management/use-project-management.js";
import { withLocalProjectKinItems } from "./project-management/project-kin-preferences.js";
import { ConversationTags } from "./project-management/ConversationTags.js";
import { ConversationActions } from "./project-management/ConversationActions.js";
import {
  buildProjectSidebar,
  hasCapturedSidebarConversation,
  matchesSidebarConversation,
  namedMemberships,
  NO_ANCHOR_ID,
  NO_PROJECT_ID,
  openSidebarConversation,
  showSidebarDrops,
  resolveConversationByKey,
  sidebarGroups,
  type SidebarConversation,
  type SidebarProjectReveal
} from "./project-sidebar-model.js";
import { useNavigationHistory } from "./use-navigation-history.js";
import { openKinConversation as openKinConversationRow } from "./kin-conversation-open.js";
import {
  acknowledgeLateV1Capture,
  confirmV1ProjectMembership,
  lateV1CaptureSessionId,
  useV1ProjectMembershipReconciler
} from "./project-flow.js";
import {
  V1Onboarding,
  type OnboardingAgent,
  type OnboardingDraft
} from "./onboarding.js";
import {
  V1AgentContext,
  V1ConversationSurface,
  V1ManagedInput
} from "./runtime.js";
import {
  readV1Identity,
  readV1Profile,
  saveV1Profile,
  v1State
} from "./state.js";
import {
  chiefOfStaffAppearance,
  chiefOfStaffBrand,
  DEFAULT_AGENT_LOOK,
  parseAgentLook,
  sameAgentLook,
  serializeAgentLook
} from "./pixelkin/agent-kin.js";
import { useDesktopUpdate } from "../update/use-desktop-update.js";
import { useDesktopKin } from "../floating-kin/DesktopKin.js";

const defaultStatusStore = new DesktopStatusStore();
const defaultThemeStore = new ThemeStore();
const emptyProvenance: V1Provenance = {
  schemaVersion: 1,
  conversations: {},
  projects: {}
};
const emptyProfile: V1Profile = {
  onboarding: { selections: {}, completed: false }
};
const fallbackAgent = { name: "Koed", ...chiefOfStaffBrand };
export const shouldShowV1Onboarding = (
  profile: V1Profile,
  backendComplete: boolean
): boolean => !profile.onboarding.completed || !backendComplete;

export const createV1ProfileWriter = (
  read: () => V1Profile,
  persist: (profile: V1Profile) => Promise<V1Profile>,
  publish: (profile: V1Profile) => void
) => {
  let tail = Promise.resolve();
  return (update: (profile: V1Profile) => V1Profile): Promise<V1Profile> => {
    const work = tail.then(async () => {
      const current = read();
      const next = update(current);
      if (next === current) return current;
      const saved = await persist(next);
      publish(saved);
      return saved;
    });
    tail = work.then(
      () => undefined,
      () => undefined
    );
    return work;
  };
};

export function V1App({
  completeOnboarding,
  onboardingComplete = true,
  personalMemoryApi = window.koedDesktop?.personalMemory ?? null,
  managedConversations = window.koedDesktop?.managedConversations ?? null,
  statusStore = defaultStatusStore,
  themeStore = defaultThemeStore
}: {
  completeOnboarding?: () => Promise<void>;
  onboardingComplete?: boolean;
  personalMemoryApi?: PersonalDesktopApi | null;
  managedConversations?: ManagedConversationDesktopApi | null;
  statusStore?: DesktopStatusStore;
  themeStore?: ThemeStore;
}) {
  const update = useDesktopUpdate(window.koedDesktop?.updates);
  const [profile, setProfile] = useState<V1Profile | null>(null);
  const [profileReadError, setProfileReadError] = useState<string | null>(null);
  const [profileReadRevision, setProfileReadRevision] = useState(0);
  const [reconcileRevision, setReconcileRevision] = useState(0);
  const [pendingIntentError, setPendingIntentError] = useState<string | null>(
    null
  );
  const profileRef = useRef<V1Profile>(emptyProfile);
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const [scopeKey, setScopeKey] = useState<string | null>(null);
  const [verifiedInventory, setVerifiedInventory] = useState<{
    store: PersonalMemoryStore;
    phase: "preview" | "full";
  } | null>(null);
  const scopeKeyRef = useRef<string | null>(null);
  const inventoryScopeEpoch = useRef(0);
  const startupScopeEpoch = useRef(0);
  const [provenance, setProvenance] = useState<V1Provenance>(emptyProvenance);
  const [provenanceScope, setProvenanceScope] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const navigation = useNavigationHistory(scopeKey);
  const { route, navigate: setRoute } = navigation;
  const [recallRefresh, setRecallRefresh] = useState(0);
  const [recallTask, setRecallTask] = useState<RecallTaskLink | null>(null);
  const [question, setQuestion] = useState<{
    scopeKey: string;
    projectId: string | null;
    id: string;
    opener: HTMLElement;
  } | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    null
  );
  const [realtime, setRealtime] =
    useState<ManagedConversationUpdateEnvelope | null>(null);
  const [recoveryRevision, setRecoveryRevision] = useState(0);
  const [independentProject, setIndependentProject] =
    useState<DesktopProject | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [homeTourChoice, setHomeTourChoice] = useState<"start" | "skip">();
  const [homeTourSkipError, setHomeTourSkipError] = useState(false);
  const [homeTourStep, setHomeTourStep] = useState<HomeSidebarTourStep>(1);
  const [homeTourProject, setHomeTourProject] =
    useState<HomeSidebarTourProject>();
  const previewSidebarTour = window.koedDesktop?.previewSidebarTour === true;
  const [previewTourDismissed, setPreviewTourDismissed] = useState(false);
  const savedHomeTour = profile?.onboarding.homeTour;
  const homeTourPending = previewSidebarTour
    ? !previewTourDismissed
    : savedHomeTour === "pending" || savedHomeTour === "pending-replay";
  const [settingsTab, setSettingsTab] = useState<V1SettingsTab>("general");
  const [settingsRevision, setSettingsRevision] = useState(0);
  const [historyTarget, setHistoryTarget] =
    useState<V1SettingsProps["historyTarget"]>(null);
  const summarySettingsOpener = useRef<HTMLButtonElement>(null);
  const [clientTarget, setClientTarget] =
    useState<V1SettingsProps["clientTarget"]>(null);
  const openSummarySettings = useCallback((opener?: HTMLButtonElement) => {
    summarySettingsOpener.current = opener ?? null;
    setClientTarget(null);
    setHistoryTarget(null);
    setSettingsTab("summaries");
    setSettingsRevision((revision) => revision + 1);
    setSettingsOpen(true);
  }, []);
  const openAiModels = useCallback(
    (target: V1SettingsProps["clientTarget"]) => {
      setHistoryTarget(null);
      setClientTarget(target);
      setSettingsTab("ai");
      setSettingsRevision((revision) => revision + 1);
      setSettingsOpen(true);
    },
    []
  );
  const openKinAiModels = useCallback(() => openAiModels(null), [openAiModels]);
  const [revision, setRevision] = useState(0);
  const attemptedReconcile = useRef(new Set<string>());
  const attemptedCaptures = useRef(new Set<string>());
  const selectedProjectIdRef = useRef<string | null>(null);
  selectedProjectIdRef.current = selectedProjectId;
  const platform = useMemo(() => createRendererPlatform(), []);
  const {
    status,
    busyCommand,
    error: statusError,
    revision: statusRevision
  } = useDesktopStatus(statusStore);
  const [startupReady, setStartupReady] = useState(false);
  const startupReadyRef = useRef(false);
  const [hasHealthyStatus, setHasHealthyStatus] = useState(false);
  const apiHealthy = status?.api.state === "healthy";
  const healthyStatus = apiHealthy && status?.database?.state === "healthy";
  const earlyInventory = startupReady && !hasHealthyStatus;
  const canReadInventory = apiHealthy || earlyInventory;
  const onboardingFinished = Boolean(
    onboardingComplete && profile?.onboarding.completed
  );
  const modelRead = useMemoryModelRead(
    route.kind === "home" && onboardingFinished && apiHealthy
      ? window.koedDesktop?.localAiClients
      : undefined,
    statusRevision,
    scopeKey,
    settingsOpen
  );
  const homeClientList = useHomeClients(
    status,
    savedMemoryModelProblems(modelRead, status)
  );
  useEffect(() => {
    if (healthyStatus) setHasHealthyStatus(true);
  }, [healthyStatus]);
  useEffect(() => {
    const desktop = window.koedDesktop;
    if (
      !desktop?.invoke ||
      !onboardingFinished ||
      healthyStatus ||
      hasHealthyStatus ||
      !personalMemoryApi
    )
      return;
    let generation = 0;
    const read = async () => {
      const request = ++generation;
      const ready = await desktop
        .invoke<boolean>("personal_memory_startup_ready")
        .catch(() => false);
      if (request !== generation) return;
      if (startupReadyRef.current && ready !== true) {
        startupScopeEpoch.current++;
        inventoryScopeEpoch.current++;
        scopeKeyRef.current = null;
        setScopeKey(null);
        setOwnerId(null);
        setVerifiedInventory(null);
        setProvenanceScope(null);
      }
      startupReadyRef.current = ready === true;
      setStartupReady(ready === true);
    };
    const unsubscribe = desktop.status?.subscribe(() => void read());
    void read();
    return () => {
      generation++;
      unsubscribe?.();
    };
  }, [hasHealthyStatus, healthyStatus, onboardingFinished, personalMemoryApi]);
  const store = useMemo(
    () =>
      personalMemoryApi && scopeKey
        ? new PersonalMemoryStore(personalMemoryApi, undefined, {
            subscribeToChanges: false
          })
        : null,
    [personalMemoryApi, scopeKey]
  );
  useEffect(() => store?.subscribeToChanges(), [store]);
  const verifiedPhase =
    verifiedInventory?.store === store ? verifiedInventory.phase : null;
  const inventoryScope = verifiedPhase ? scopeKey : null;
  useEffect(() => {
    if (
      recallTask &&
      (route.kind !== "recall" || recallTask.scope !== inventoryScope)
    )
      setRecallTask(null);
  }, [recallTask, route.kind, inventoryScope]);
  const openRecallTask = useCallback(
    (id: string, scope: string) => {
      if (scopeKeyRef.current !== scope) return;
      setRecallTask({ id, scope });
      setRoute({ kind: "recall" });
    },
    [setRoute]
  );
  const inventoryReady = Boolean(inventoryScope);
  const summaryRefresh = useSummaryRefresh(scopeKey);
  const summaryCards = useConversationSummaryCards(
    window.koedDesktop?.kin?.conversationSummary,
    inventoryScope,
    summaryRefresh.value.conversation,
    openSummarySettings,
    settingsOpen,
    window.koedDesktop?.kin?.projectSummary,
    window.koedDesktop?.kin?.readPageSummaryBatch
  );
  const snapshot = useSyncExternalStore(
    store?.subscribe ?? (() => () => undefined),
    store?.current ?? (() => null),
    store?.current ?? (() => null)
  );
  const inventoryLoading =
    snapshot?.loading ||
    Boolean(
      store && canReadInventory && !inventoryReady && !snapshot?.error && !error
    );
  const lifecycle = useManagedConversationLifecycle({
    api: null,
    store,
    ownerId,
    revision,
    update: realtime
  });
  const agent = useMemo(
    () =>
      profile
        ? {
            name: profile.agentName ?? fallbackAgent.name,
            ...chiefOfStaffAppearance(profile.agentLook)
          }
        : fallbackAgent,
    [profile]
  );
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const refreshProvenance = useCallback(async () => {
    const identity = await readV1Identity();
    const value = await v1State().readProvenance();
    const verified = await readV1Identity();
    if (
      identity.scopeKey === verified.scopeKey &&
      identity.scopeKey === scopeKeyRef.current
    )
      setProvenance(value);
    return value;
  }, []);
  const saveProfile = useMemo(
    () =>
      createV1ProfileWriter(
        () => profileRef.current,
        saveV1Profile,
        (saved) => {
          profileRef.current = saved;
          setProfile(saved);
        }
      ),
    []
  );

  useEffect(() => {
    let active = true;
    void readV1Profile()
      .then((value) => {
        if (active) {
          profileRef.current = value;
          setProfileReadError(null);
          setProfile(value);
        }
      })
      .catch((cause) => {
        if (active)
          setProfileReadError(
            cause instanceof Error ? cause.message : String(cause)
          );
      });
    return () => {
      active = false;
    };
  }, [profileReadRevision]);
  const inventoryPhase = snapshot?.inventoryPhase;
  // Verify published snapshots, reusing a pending check across same-phase revisions.
  useEffect(() => {
    if (
      !store ||
      !scopeKey ||
      !inventoryPhase ||
      inventoryPhase === "empty" ||
      inventoryPhase === verifiedPhase
    )
      return;
    const epoch = inventoryScopeEpoch.current;
    let active = true;
    let checking = false;
    let attemptedRevision: number | undefined;
    const current = () =>
      active &&
      inventoryScopeEpoch.current === epoch &&
      scopeKeyRef.current === scopeKey &&
      store.current().inventoryPhase === inventoryPhase;
    const verify = async () => {
      const { revision } = store.current();
      if (checking || revision === attemptedRevision || !current()) return;
      checking = true;
      attemptedRevision = revision;
      let failure: string | null = null;
      try {
        const identity = await readV1Identity();
        if (!current()) return;
        if (identity.scopeKey === scopeKey) {
          setVerifiedInventory({ store, phase: inventoryPhase });
          return;
        }
      } catch (cause) {
        if (!current()) return;
        failure = String(cause);
      }
      checking = false;
      // A publication during the failed check may be the last one for this phase.
      if (store.current().revision !== revision) void verify();
      else if (inventoryPhase === "full" && failure !== null) setError(failure);
    };
    const unsubscribe = store.subscribe(() => void verify());
    void verify();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [store, scopeKey, inventoryPhase, verifiedPhase]);
  const loadInventory = useCallback(
    async (options?: Parameters<PersonalMemoryStore["loadProjects"]>[0]) => {
      if (!store || scopeKeyRef.current !== scopeKey) return;
      try {
        await store.loadProjects({ ...options, background: "full" });
      } catch (cause) {
        if (scopeKeyRef.current === scopeKey) setError(String(cause));
      }
    },
    [store, scopeKey]
  );
  useEffect(() => {
    if (onboardingFinished && canReadInventory) void loadInventory();
  }, [loadInventory, onboardingFinished, canReadInventory]);
  // Projects appear while history is processed, so refresh them with status.
  useEffect(() => {
    if (!onboardingFinished || status?.api.state !== "healthy") return;
    const active = Object.values(status.historicalIngestion ?? {}).some(
      (item) =>
        item.lifecycle === "running" ||
        item.lifecycle === "waiting" ||
        item.lifecycle === "failed"
    );
    // A newer read supersedes the current one. Polling faster than a full
    // inventory can load would leave the sidebar on its preview indefinitely.
    if (active && !store?.current().reading)
      void loadInventory({ silent: true });
  }, [loadInventory, onboardingFinished, status, statusRevision, store]);
  const claudeHistoryCompletedAt =
    status?.historicalIngestion?.claude?.lifecycle === "completed"
      ? status.historicalIngestion.claude.lastProgressAt
      : null;
  useEffect(() => {
    if (onboardingFinished && apiHealthy && claudeHistoryCompletedAt)
      void loadInventory({ silent: true });
  }, [loadInventory, onboardingFinished, apiHealthy, claudeHistoryCompletedAt]);
  useEffect(() => {
    if (status?.api.state === "healthy") setError(null);
  }, [status?.api.state]);
  useEffect(() => {
    void statusStore.refresh();
    void themeStore.load();
  }, [statusStore, themeStore]);
  useEffect(
    () => window.koedDesktop?.status?.subscribe(() => statusStore.invalidate()),
    [statusStore]
  );
  // Keep the sidebar current on every route. Lifecycle events still invalidate
  // immediately, and services becoming ready need the faster startup check.
  useEffect(() => {
    if (apiHealthy && !onboardingFinished) return;
    const refresh = () => {
      if (!apiHealthy || (!document.hidden && !busyCommand))
        void statusStore.refresh();
    };
    const interval = window.setInterval(
      refresh,
      !apiHealthy ? 5000 : settingsOpen ? 10000 : 15000
    );
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [statusStore, apiHealthy, onboardingFinished, settingsOpen, busyCommand]);
  useEffect(() => {
    if (!personalMemoryApi || !onboardingFinished || !canReadInventory) return;
    let active = true;
    let generation = 0;
    const load = async () => {
      const currentGeneration = ++generation;
      const epoch = startupScopeEpoch.current;
      const current = () =>
        active &&
        currentGeneration === generation &&
        epoch === startupScopeEpoch.current;
      try {
        const identity = await readV1Identity();
        if (!current()) return;
        if (scopeKeyRef.current !== identity.scopeKey) {
          attemptedReconcile.current.clear();
          attemptedCaptures.current.clear();
          inventoryScopeEpoch.current++;
          scopeKeyRef.current = identity.scopeKey;
          setOwnerId(identity.ownerId);
          setScopeKey(identity.scopeKey);
          setVerifiedInventory(null);
          setProvenance(emptyProvenance);
          setProvenanceScope(null);
          setRealtime(null);
          setIndependentProject(null);
          setSelectedProjectId(null);
          setHomeTourStep(1);
          setHomeTourProject(undefined);
          setRoute({ kind: "home" });
        }
        const value = await v1State().readProvenance();
        const verified = await readV1Identity();
        if (!current() || verified.scopeKey !== identity.scopeKey) return;
        setProvenance(value);
        setProvenanceScope(identity.scopeKey);
      } catch (cause) {
        if (current())
          setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    const unsubscribe = window.koedDesktop?.status?.subscribe(
      () => void load()
    );
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [
    personalMemoryApi,
    managedConversations,
    scopeKey,
    refreshProvenance,
    onboardingFinished,
    canReadInventory
  ]);
  useEffect(() => {
    if (!store || !scopeKey || !ownerId || status?.api.state !== "healthy")
      return;
    let active = true;
    const current = () => active && scopeKeyRef.current === scopeKey;
    const resolve = async () => {
      try {
        const metadata = await platform.ensureIndependentProject();
        if (!current()) return;
        const refreshed = await store.loadProjects({
          silent: true,
          background: "full"
        });
        if (!current()) return;
        setIndependentProject(
          projectForLocalProject(
            refreshed.projectsById.values(),
            metadata.localProjectId
          )
        );
      } catch (cause) {
        if (current()) {
          setIndependentProject(null);
          setError(
            `Chat Folder is unavailable: ${cause instanceof Error ? cause.message : String(cause)}`
          );
        }
      }
    };
    void resolve();
    return () => {
      active = false;
    };
  }, [store, scopeKey, ownerId, platform, status?.api.state]);

  useEffect(() => {
    if (!profile?.onboarding.completed || status?.api.state !== "healthy")
      return;
    let active = true;
    const collaborationClient = createCollaborationRendererClient(
      window.koedDesktop?.collaboration ?? {
        command: async () => {
          throw new Error("Collaboration bridge unavailable.");
        },
        subscribe: () => () => undefined
      }
    );
    const unsubscribe = collaborationClient.subscribe((_snapshot, update) => {
      if (update.authoritativeRecovery)
        setRecoveryRevision((value) => value + 1);
      if (update.kind !== "realtime") return;
      if (update.realtimeUpdate?.type === "managed_conversation_upserted") {
        const realtimeUpdate = update.realtimeUpdate;
        setRevision((value) => value + 1);
        setRealtime((current) =>
          appendManagedConversationUpdate(current, realtimeUpdate)
        );
      } else if (update.realtimeUpdate?.type === "personal_memory_upserted") {
        if (scopeKeyRef.current === scopeKey) store?.refreshFromDurableEvent();
      }
    });
    // This connection supplies background updates, not an action the User
    // needs to retry. Authority can change during startup; keep those failures
    // diagnostic rather than inserting a conflict alert above Home. Its success
    // must not clear an unrelated inventory or action error either.
    void collaborationClient.load().catch((cause) => {
      if (!active || scopeKeyRef.current !== scopeKey) return;
      console.warn("Could not connect background updates.", cause);
    });
    return () => {
      active = false;
      unsubscribe();
      collaborationClient.dispose();
    };
  }, [store, profile?.onboarding.completed, status?.api.state, scopeKey]);

  const projects = useMemo(
    () =>
      scopeKey && inventoryScope === scopeKey
        ? withLocalProjectKinItems(
            [...(snapshot?.projectsById.values() ?? [])],
            scopeKey
          )
        : [],
    [snapshot, scopeKey, inventoryScope, revision]
  );
  const projectForIntent = useCallback(
    (intent: V1ConversationIntent) => {
      const executionFolderProject = snapshot?.inventory
        ? [
            projects.find(
              (project) => project.id === intent.presentationProjectId
            ),
            ...projects
          ]
            .filter((project): project is DesktopProject => Boolean(project))
            .find((project) =>
              projectExecutionFolders(project, snapshot.inventory).some(
                (folder) => folder.id === intent.projectId
              )
            )
        : null;
      return (
        executionFolderProject ??
        projectForLocalProject(projects, intent.projectId) ??
        (independentProject &&
        [independentProject.id, independentProject.localProjectId].includes(
          intent.projectId
        )
          ? independentProject
          : null)
      );
    },
    [projects, snapshot?.inventory, independentProject]
  );
  const confirmProjectMembership = useCallback(
    async (
      intent: V1ConversationIntent,
      executionId: string,
      sessionId?: string
    ) => {
      if (
        !intent.presentationProjectId ||
        intent.projectMembershipConfirmed ||
        !sessionId ||
        !store ||
        !personalMemoryApi?.manageProject
      )
        return;
      await confirmV1ProjectMembership({
        intent,
        executionId,
        sessionId,
        scope: scopeKeyRef.current,
        currentScope: () => scopeKeyRef.current,
        loadProject: async (id) =>
          (await store.loadProjects({ silent: true })).projectsById.get(id),
        manageProject: personalMemoryApi.manageProject,
        ack: (input) => v1State().ackConversation(input),
        refresh: async () => {
          await refreshProvenance();
          await store.loadProjects({ silent: true });
        }
      });
    },
    [store, personalMemoryApi, refreshProvenance]
  );
  // Recover Project organization without replaying Conversation execution intents.
  useEffect(() => {
    if (
      !scopeKey ||
      inventoryScope !== scopeKey ||
      status?.api.state !== "healthy" ||
      !profile?.onboarding.completed ||
      !store ||
      !snapshot ||
      snapshot.loading
    )
      return;
    let active = true;
    const claimed = new Set<string>();
    const reconcile = async () => {
      setPendingIntentError(null);
      // Older versions saved Project creation requests here. Finish any pending
      // request before retiring its recovery path, even though the current
      // Project settings flow no longer writes these intents.
      for (const intent of Object.values(provenance.projects)) {
        if (intent.projectId && (!intent.folder || intent.folderAttached))
          continue;
        const attemptKey = `project:${reconcileRevision}:${intent.requestId}`;
        if (attemptedReconcile.current.has(attemptKey)) continue;
        attemptedReconcile.current.add(attemptKey);
        claimed.add(attemptKey);
        try {
          let projectId = intent.projectId;
          if (!projectId) {
            if (!personalMemoryApi?.createProject)
              throw new Error("Project creation is unavailable.");
            const created = await personalMemoryApi.createProject({
              name: intent.name,
              requestId: intent.requestId
            });
            if (!active) return;
            projectId = created.projectId;
            await v1State().ackProject({
              requestId: intent.requestId,
              projectId
            });
            await refreshProvenance();
          }
          if (intent.folder && personalMemoryApi?.manageProject) {
            const fresh = await store.loadProjects({ silent: true });
            const project = [...fresh.projectsById.values()].find(
              (candidate) => candidate.namedProject?.projectId === projectId
            );
            if (!project?.namedProject)
              throw new Error("Project is still loading.");
            const attached = project.inclusionRules?.some(
              (rule) =>
                rule.target.kind === "folder" &&
                JSON.stringify(rule.target.folder) ===
                  JSON.stringify(intent.folder) &&
                !rule.removedAt
            );
            if (!attached) {
              await personalMemoryApi.manageProject({
                action: "add_folder",
                projectId,
                expectedVersion: project.namedProject.version,
                folder: intent.folder
              });
              await store.loadProjects({ silent: true });
            }
            await v1State().ackProjectFolder(intent.requestId);
            await refreshProvenance();
          }
        } catch (cause) {
          if (active)
            setPendingIntentError(
              `Project ${intent.name} is pending: ${cause instanceof Error ? cause.message : String(cause)}`
            );
        } finally {
          claimed.delete(attemptKey);
        }
      }
    };
    void reconcile();
    return () => {
      active = false;
      for (const key of claimed) attemptedReconcile.current.delete(key);
    };
  }, [
    scopeKey,
    inventoryScope,
    personalMemoryApi,
    store,
    snapshot?.loading,
    provenance,
    refreshProvenance,
    reconcileRevision,
    status?.api.state,
    profile?.onboarding.completed
  ]);

  // Membership is keyed to durable capture identity. Keep it independent of
  // the launch inspection pass, whose cleanup can be triggered by store loads.
  useV1ProjectMembershipReconciler({
    enabled:
      status?.api.state === "healthy" &&
      Boolean(
        profile?.onboarding.completed &&
        store &&
        personalMemoryApi?.manageProject
      ),
    scopeKey,
    intents: Object.values(provenance.conversations),
    retryRevision: reconcileRevision,
    currentScope: () => scopeKeyRef.current,
    confirm: (intent) =>
      confirmProjectMembership(
        intent,
        intent.executionId!,
        intent.capturedSessionId
      ),
    onError: (cause) =>
      setPendingIntentError(
        `Project membership is pending: ${cause instanceof Error ? cause.message : String(cause)}`
      )
  });

  // The captured session may arrive after start/inspect returned. Recording its
  // runtime ID prompts the normal intent pass to confirm Project membership.
  useEffect(() => {
    if (!scopeKey) return;
    const latestByExecution = new Map<string, string>();
    for (const entry of realtime
      ? managedConversationUpdatesSince(realtime, 0).updates
      : []) {
      const execution = entry.update.execution;
      if (execution.sessionId)
        latestByExecution.set(execution.id, execution.sessionId);
    }
    for (const intent of Object.values(provenance.conversations)) {
      if (!intent.executionId) continue;
      const sessionId = lateV1CaptureSessionId(
        intent,
        latestByExecution.get(intent.executionId),
        lifecycle.drafts.get(intent.executionId)?.conversation.capturedSessionId
      );
      if (!sessionId) continue;
      const key = `${scopeKey}:${intent.executionId}:${sessionId}`;
      if (attemptedCaptures.current.has(key)) continue;
      attemptedCaptures.current.add(key);
      void acknowledgeLateV1Capture({
        intent,
        sessionId,
        scope: scopeKey,
        currentScope: () => scopeKeyRef.current,
        ack: (input) => v1State().ackConversation(input),
        refresh: refreshProvenance
      }).catch((cause) => {
        attemptedCaptures.current.delete(key);
        if (scopeKeyRef.current === scopeKey)
          setPendingIntentError(
            `Conversation capture is pending: ${cause instanceof Error ? cause.message : String(cause)}`
          );
      });
    }
  }, [scopeKey, realtime, provenance, lifecycle.drafts, refreshProvenance]);

  const visibleProjects = projects;
  const sidebarProjects = useMemo(
    () =>
      scopeKey && inventoryScope === scopeKey
        ? buildProjectSidebar(
            projects,
            Object.values(provenance.conversations),
            lifecycle.drafts
          )
        : [],
    [projects, provenance, lifecycle.drafts, revision, scopeKey, inventoryScope]
  );
  const conversationMemberships = useMemo(
    () => namedMemberships(sidebarProjects),
    [sidebarProjects]
  );
  const homeEntries = useMemo(
    () => homeProjectEntries(visibleProjects),
    [visibleProjects]
  );
  // Keep the widget independent of Home and its visibility-throttled renderer.
  // Send only the appearance fields it needs, including local accessories.
  useEffect(() => {
    const publish = window.koedDesktop?.kin?.setRecallCatalog;
    if (!publish) return;
    publish(
      inventoryScope
        ? {
            scope: inventoryScope,
            projects: visibleProjects
              .filter((project) => project.namedProject)
              .map((project) => ({
                id: project.id,
                kin: project.namedProject?.kin,
                kinItems: project.kinItems
              }))
          }
        : null
    );
  }, [inventoryScope, visibleProjects]);
  const hasCapturedConversation =
    verifiedPhase === "full" && hasCapturedSidebarConversation(sidebarProjects);
  const homeEntriesLoaded = Boolean(
    snapshot &&
    ((inventoryReady && (!snapshot.loading || homeEntries.length)) ||
      snapshot.error)
  );
  const [revealProject, setRevealProject] =
    useState<SidebarProjectReveal | null>(null);
  const revealSidebarProject = (
    projectId: string,
    conversation?: SidebarProjectReveal["conversation"]
  ) =>
    setRevealProject((previous) => ({
      projectId,
      conversation,
      key: (previous?.key ?? 0) + 1
    }));
  const startingKoed =
    busyCommand === "start" || busyCommand === "start_daemon";
  const { view: homeView, startupPending } = useHomeStartup(
    status,
    homeEntriesLoaded ? homeEntries : null,
    {
      enabled: onboardingFinished,
      starting: startingKoed,
      earlyInventory,
      showHomeWhileImporting:
        hasCapturedConversation ||
        savedHomeTour !== undefined ||
        previewSidebarTour
    }
  );
  const serviceError =
    startupPending || startingKoed || earlyInventory
      ? null
      : statusError && status?.api.state !== "healthy"
        ? "Service status is unavailable. Try again."
        : status?.lifecycle?.state === "stopped"
          ? "Services are stopped. Start them in Settings."
          : status?.lifecycle?.state === "unavailable"
            ? "Services are unavailable. Check Settings."
            : null;
  const servicesStarting = !serviceError && !canReadInventory;
  const homeConversations = useMemo(() => {
    const conversations = new Map<
      string,
      {
        key: string;
        aliases: string[];
        client: SidebarConversation["client"];
        latestAt: string;
        title: string;
        projectIds: string[];
      }
    >();
    for (const project of sidebarProjects) {
      for (const row of project.conversations) {
        const conversation = conversations.get(row.key) ?? {
          key: row.key,
          aliases: [],
          client: row.client,
          latestAt: row.latestAt,
          title: row.title,
          projectIds: []
        };
        // The same Conversation can also appear under another Project or Anchor.
        if (
          row.latestAt !== conversation.latestAt &&
          Date.parse(row.latestAt) > (Date.parse(conversation.latestAt) || 0)
        ) {
          conversation.latestAt = row.latestAt;
          conversation.title = row.title;
        }
        conversation.aliases.push(...row.aliases);
        if (project.id !== NO_PROJECT_ID)
          conversation.projectIds.push(project.id);
        conversations.set(row.key, conversation);
      }
    }
    return [...conversations.values()];
  }, [sidebarProjects]);
  // Conversations in no Project lie on Home's floor as coins.
  const looseConversations = sidebarProjects.find(
    (project) => project.id === NO_PROJECT_ID
  )?.conversations;
  const openLooseConversation = (key: string) => {
    const conversation = looseConversations?.find((item) => item.key === key);
    if (!conversation) return;
    setRoute(openSidebarConversation(conversation, NO_ANCHOR_ID));
    revealSidebarProject(NO_ANCHOR_ID);
  };
  // A floor coin let go over a Project's Kin adds its conversation there.
  const dropLooseConversation = (key: string, projectId: string) => {
    const row = looseConversations?.find((item) => item.key === key);
    return row && projectManagement.management
      ? projectManagement.management.onDrop(row, projectId).then(Boolean)
      : Promise.resolve(false);
  };
  // The Chief of Staff opens a captured Conversation by its session id.
  // A Conversation the Kin knows about may be newer than the cached rows
  // (captured while Desktop was in the background). See
  // openKinConversation for when a miss refreshes the inventory.
  const openKinConversation = useCallback(
    (sessionId: string, options?: { refresh?: boolean }) =>
      openKinConversationRow({
        sessionId,
        groups: sidebarProjects,
        open: (row) => setRoute({ ...openSidebarConversation(row), sessionId }),
        refresh: () => void loadInventory({ silent: true }),
        options
      }),
    [sidebarProjects, loadInventory, setRoute]
  );
  const openProject = (projectId: string) => {
    setRoute({ kind: "project", projectId });
    revealSidebarProject(projectId);
  };
  const projectPageId =
    route.kind === "project"
      ? route.projectId
      : route.kind === "conversation" && route.fromProjectPage
        ? route.originGroupId
        : undefined;
  const pageProject = projectPageId
    ? projects.find(
        (project) => project.id === projectPageId && project.namedProject
      )
    : undefined;
  const pageGroup = projectPageId
    ? sidebarProjects.find((project) => project.id === projectPageId)
    : undefined;
  const openProjectConversation = (row: SidebarConversation) => {
    setRoute({
      ...openSidebarConversation(row, projectPageId),
      fromProjectPage: true
    });
  };
  const selectedExecution =
    route.kind === "conversation" ? route.executionId : undefined;
  const selectedIntent = Object.values(provenance.conversations).find(
    (intent) => intent.executionId === selectedExecution
  );
  const selectedDraft = selectedExecution
    ? (lifecycle.drafts.get(selectedExecution) ?? null)
    : null;
  const canonicalConversation =
    route.kind === "conversation" && route.conversationKey
      ? resolveConversationByKey(projects, route.conversationKey)
      : undefined;
  const routeProject =
    route.kind === "conversation" && !route.conversationKey && route.projectId
      ? projects.find((project) => project.id === route.projectId)
      : undefined;
  const targetSessionId =
    route.kind === "conversation"
      ? (route.sessionId ?? selectedIntent?.capturedSessionId)
      : undefined;
  const matchesConversation = (thread: DesktopProject["threads"][number]) =>
    Boolean(
      targetSessionId &&
      thread.threadKind !== "subagent" &&
      (thread.sessionId === targetSessionId ||
        thread.sourceReferences?.some(
          (ref) => ref.sessionId === targetSessionId
        ))
    );
  const legacyThread =
    !targetSessionId && route.kind === "conversation" && routeProject
      ? routeProject.threads.find((thread) => thread.id === route.threadId)
      : undefined;
  const capturedProject =
    canonicalConversation?.project ??
    (legacyThread || routeProject?.threads.some(matchesConversation)
      ? routeProject
      : [...projects]
          .sort(
            (a, b) =>
              Number(!!b.namedProject) - Number(!!a.namedProject) ||
              a.id.localeCompare(b.id)
          )
          .find((p) => p.threads.some(matchesConversation)));
  const conversationProject =
    capturedProject ??
    (selectedIntent ? projectForIntent(selectedIntent) : null);
  const conversationThread =
    canonicalConversation?.thread ??
    legacyThread ??
    conversationProject?.threads.find(matchesConversation) ??
    selectedDraft?.thread ??
    null;
  // Change events can be missed while the window is in the background.
  useEffect(() => {
    if (status?.api.state !== "healthy") return;
    const refresh = () => {
      void statusStore.refresh();
      void loadInventory({
        silent: true,
        revalidateThread: conversationThread
      });
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [conversationThread, loadInventory, statusStore, status?.api.state]);
  const originId =
    route.kind === "conversation"
      ? (route.originGroupId ?? route.projectId)
      : undefined;
  const conversationOrigin =
    route.kind === "conversation" && originId
      ? (originId === NO_ANCHOR_ID
          ? sidebarGroups(sidebarProjects, verifiedPhase === "full")
          : sidebarProjects
        ).find(
          (group) =>
            group.id === originId &&
            group.conversations.some((row) =>
              matchesSidebarConversation(route, row)
            )
        )
      : undefined;
  const conversationRouteId =
    selectedExecution ??
    (conversationThread ? sessionSelectionId(conversationThread) : "");
  const conversationRow =
    route.kind === "conversation"
      ? (conversationOrigin?.conversations.find((row) =>
          matchesSidebarConversation(route, row)
        ) ??
        sidebarProjects
          .flatMap((group) => group.conversations)
          .find((row) => matchesSidebarConversation(route, row)))
      : undefined;
  const currentRoute = useRef(route);
  currentRoute.current = route;
  const currentSession = useRef(conversationThread?.sessionId);
  currentSession.current = conversationThread?.sessionId;
  const recallSessionId =
    route.kind === "conversation" && capturedProject
      ? (conversationThread?.sessionId ?? null)
      : null;
  const loadRecall = personalMemoryApi?.loadConversationRecall;
  const dataRevision = snapshot?.revision ?? 0;
  const readsRecall =
    !!loadRecall && (route.kind === "project" || Boolean(recallSessionId));
  useEffect(() => {
    if (!readsRecall) return;
    const refresh = () => {
      if (!document.hidden) setRecallRefresh((value) => value + 1);
    };
    const interval = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    const unsubscribe = personalMemoryApi?.subscribe((change) => {
      if (change.type === "ask_questions_changed") refresh();
    });
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
      unsubscribe?.();
    };
  }, [readsRecall, personalMemoryApi]);
  const loadTranscriptRecall = useMemo(() => {
    if (!loadRecall || !scopeKey || !recallSessionId) return undefined;
    const input = { sessionIds: [recallSessionId] };
    return async (transcriptIds: string[]) => {
      if (!transcriptIds.length) return loadRecall(input);
      try {
        return await loadRecall({ ...input, transcriptIds });
      } catch {
        // An older backend can still supply the Conversation's totals.
        return loadRecall(input);
      }
    };
  }, [loadRecall, scopeKey, recallSessionId]);
  const selectedQuestion =
    question &&
    question.scopeKey === scopeKey &&
    (route.kind === "project"
      ? question.projectId === route.projectId
      : route.kind === "home" && question.projectId === null)
      ? question
      : null;
  useEffect(() => {
    if (question && !selectedQuestion) setQuestion(null);
  }, [question, selectedQuestion]);
  const dismissHomeTour = async () => {
    if (previewSidebarTour) {
      setPreviewTourDismissed(true);
      return;
    }
    await saveProfile((current) =>
      current.onboarding.homeTour !== "pending" &&
      current.onboarding.homeTour !== "pending-replay"
        ? current
        : {
            ...current,
            onboarding: { ...current.onboarding, homeTour: "dismissed" }
          }
    );
  };
  const skipHomeOnboardingTour = async () => {
    setHomeTourSkipError(false);
    setHomeTourChoice("skip");
    try {
      await dismissHomeTour();
    } catch {
      setHomeTourSkipError(true);
      setHomeTourChoice(undefined);
    }
  };
  const canOfferHomeTour =
    homeTourPending && onboardingFinished && !settingsOpen;
  const tourStep =
    route.kind === "home"
      ? homeTourStep > tourSteps.recall
        ? tourSteps.recall
        : homeTourStep
      : route.kind === "recall" && homeTourStep >= tourSteps.recall
        ? homeTourStep === tourSteps.recall
          ? tourSteps.recallRequests
          : homeTourStep
        : undefined;
  const homeTour: HomeSidebarTourState | undefined =
    canOfferHomeTour && homeTourChoice === "start" && tourStep !== undefined
      ? {
          step: tourStep,
          project: homeTourProject,
          onStep: setHomeTourStep,
          onDismiss: dismissHomeTour,
          onFinish: async () => {
            await dismissHomeTour();
            setSelectedProjectId(null);
            setRoute({ kind: "home" });
          }
        }
      : undefined;
  const projectManagement = useProjectManagement({
    scopeKey,
    api: personalMemoryApi,
    store,
    onKinItemsSaved: () => setRevision((value) => value + 1),
    projects,
    homeTour,
    onTourProjectCreated: (project) => {
      setHomeTourProject(project);
      setHomeTourStep(6);
    },
    onConversationDropped: (projectId, row) =>
      revealSidebarProject(projectId, openSidebarConversation(row)),
    onOrganized: (sessionId, nextProjects, preferredProjectId) => {
      const selectedRoute = currentRoute.current;
      if (
        selectedRoute.kind !== "conversation" ||
        selectedRoute.conversationKey ||
        currentSession.current !== sessionId
      )
        return;
      const candidates = nextProjects.filter((p) =>
        p.threads.some(
          (t) =>
            t.sessionId === sessionId ||
            t.sourceReferences?.some((ref) => ref.sessionId === sessionId)
        )
      );
      const project =
        candidates.find((p) => p.id === preferredProjectId) ??
        candidates.find((p) => p.id === selectedRoute.projectId) ??
        candidates.find((p) => p.namedProject) ??
        candidates[0];
      const thread = project?.threads.find(
        (t) =>
          t.sessionId === sessionId ||
          t.sourceReferences?.some((ref) => ref.sessionId === sessionId)
      );
      if (project && thread)
        setRoute({
          ...selectedRoute,
          projectId: project.id,
          threadId: thread.id,
          sessionId
        });
    }
  });
  const onSaveAgent = async (next: OnboardingAgent) => {
    await saveProfile((current) => ({
      ...current,
      agentName: next.name,
      agentLook:
        current.agentLook ??
        (sameAgentLook(next.look, DEFAULT_AGENT_LOOK)
          ? undefined
          : serializeAgentLook(next.look, next.name))
    }));
  };
  const onSaveDraft = async (draft: OnboardingDraft) => {
    await saveProfile((current) =>
      onboardingComplete && current.onboarding.completed
        ? current
        : {
            ...current,
            onboarding: {
              ...current.onboarding,
              step: draft.step,
              draft: draft as unknown as Record<string, unknown>
            }
          }
    );
  };
  const onComplete = async () => {
    await saveProfile((current) => ({
      ...current,
      onboarding: {
        ...current.onboarding,
        completed: true,
        draft: undefined,
        homeTour: onboardingComplete ? "pending-replay" : "pending"
      }
    }));
    if (!onboardingComplete) await completeOnboarding?.();
    setSelectedProjectId(null);
    setRoute({ kind: "home" });
  };
  const homeReady =
    verifiedPhase === "full" &&
    !snapshot?.error &&
    !error &&
    homeView.kind !== "loading" &&
    homeView.kind !== "attention";
  const showHomeTour =
    homeTour &&
    (homeTour.step === 1 ||
      homeTour.step >= tourSteps.history ||
      (homeReady && (homeTour.step <= 4 || homeTour.step === 8))) &&
    !projectManagement.dialogOpen;
  const ingestion = "ingestion" in homeView ? homeView.ingestion : undefined;
  const discoveringHistory = homeClientList.some(
    ({ id, state }) =>
      state === "connected" &&
      status?.historicalIngestion?.[id]?.lifecycle === "unknown"
  );
  const replayTour = previewSidebarTour || savedHomeTour === "pending-replay";
  const startupPhase = useHomeOnboardingPhase({
    pending: homeTourPending && onboardingFinished && !homeTourChoice,
    replay: replayTour,
    homeReady,
    importing:
      !hasCapturedConversation &&
      (discoveringHistory ||
        Boolean(
          ingestion?.active &&
          (ingestion.selected === null ||
            ingestion.finished < ingestion.selected)
        ))
  });
  const waitingForTour =
    canOfferHomeTour &&
    route.kind === "home" &&
    !homeTourChoice &&
    (replayTour ||
      (!error &&
        !snapshot?.error &&
        !serviceError &&
        homeView.kind !== "attention"));
  const quietStart = waitingForTour ? startupPhase : null;
  const handoff = useHomeOnboardingHandoff(
    quietStart,
    Boolean(homeTourChoice && route.kind === "home" && !settingsOpen)
  );
  const onboardingPhase = quietStart ?? handoff.phase;
  const showOnboarding =
    profile && shouldShowV1Onboarding(profile, onboardingComplete);
  const kin = useDesktopKin(
    window.koedDesktop?.kin,
    inventoryScope,
    Boolean(profile && !showOnboarding),
    openKinAiModels,
    openKinConversation,
    {
      route,
      openRecall: openRecallTask,
      openSummarySettings,
      summarySettingsOpen: settingsOpen,
      // Rows count as loaded only once the latest read, including silent
      // background refreshes, has finished.
      rowsLoaded:
        !snapshot?.reading &&
        Boolean(
          snapshot && ((inventoryReady && !snapshot.loading) || snapshot.error)
        )
    }
  );
  const renderConversationActions = (row: SidebarConversation) => (
    <ConversationActions
      row={row}
      memberships={conversationMemberships}
      placement="page"
      busy={projectManagement.busy}
      onAction={projectManagement.management?.onConversationAction}
      preview={kin.live?.preview?.(row) ?? undefined}
    />
  );
  if (!profile)
    return profileReadError ? (
      <main role="alert">
        Koed could not read your saved profile: {profileReadError}{" "}
        <button
          type="button"
          onClick={() => {
            setProfileReadError(null);
            setProfileReadRevision((value) => value + 1);
          }}
        >
          Retry
        </button>
      </main>
    ) : (
      <DesktopStarting />
    );
  if (showOnboarding)
    return (
      <V1Onboarding
        savedAgent={{
          name: profile.agentName ?? "",
          look: parseAgentLook(profile.agentLook)
        }}
        savedDraft={profile.onboarding.draft}
        onSaveDraft={onSaveDraft}
        onSaveAgent={onSaveAgent}
        onComplete={onComplete}
        statusStore={statusStore}
      />
    );
  return (
    <V1AgentContext.Provider value={agent}>
      <ConversationPresentationContext.Provider
        value={{
          Input: V1ManagedInput,
          Surface: V1ConversationSurface,
          compact: true
        }}
      >
        <NavigationShell
          history={{
            status,
            onOpen: (id, opener) => {
              setClientTarget(null);
              setHistoryTarget({ id, opener });
              setSettingsTab("history");
              setSettingsRevision((revision) => revision + 1);
              setSettingsOpen(true);
            }
          }}
          projects={showSidebarDrops(
            sidebarProjects,
            projectManagement.sidebarDrops
          )}
          homeTour={
            showHomeTour && !handoff.phase
              ? {
                  ...homeTour,
                  waitingForInventory: homeTour.step === 1 && !homeReady,
                  onStep: (step) => {
                    if (step === 7) {
                      const id = homeTour.project?.id;
                      if (
                        !id ||
                        !projects.some((project) => project.id === id)
                      ) {
                        setHomeTourProject(undefined);
                        setHomeTourStep(4);
                        return;
                      }
                      projectManagement.openSettings(id, "conversations");
                    }
                    if (step === tourSteps.recall && route.kind === "recall")
                      setRoute({ kind: "home" });
                    setHomeTourStep(step);
                  }
                }
              : undefined
          }
          update={update}
          revealProject={revealProject}
          route={route}
          scopeKey={scopeKey}
          onSelect={setRoute}
          onHome={() => {
            setSelectedProjectId(null);
            setRoute({ kind: "home" });
          }}
          onSettings={() => {
            setClientTarget(null);
            setHistoryTarget(null);
            setSettingsTab("general");
            setSettingsOpen(true);
          }}
          onBack={navigation.back}
          onForward={navigation.forward}
          canGoBack={navigation.canGoBack}
          canGoForward={navigation.canGoForward}
          loading={
            inventoryLoading ||
            quietStart === "preparing" ||
            quietStart === "importing"
          }
          servicesStarting={servicesStarting}
          inventoryReady={inventoryReady}
          anchorInventoryReady={verifiedPhase === "full"}
          error={serviceError ?? snapshot?.error}
          onRetry={() => {
            if (serviceError || status?.api.state !== "healthy")
              void statusStore.refresh();
            else void loadInventory();
          }}
          management={projectManagement.management}
          kinAvatar={kin.avatar}
          kinChips={kin.chips}
          kinLive={kin.live}
          kinPanel={kin.panel}
        >
          {pendingIntentError && (
            <p role="alert">
              {pendingIntentError}{" "}
              <button
                type="button"
                onClick={() => setReconcileRevision((value) => value + 1)}
              >
                Retry pending action
              </button>
            </p>
          )}
          {error && (
            <p role="alert">
              {error}{" "}
              <button type="button" onClick={() => setError(null)}>
                Dismiss
              </button>
            </p>
          )}
          {pageProject && pageGroup && (
            <div className="v1-project-route" hidden={route.kind !== "project"}>
              <ProjectPage
                key={`${scopeKey}:${pageProject.id}`}
                project={pageProject}
                group={pageGroup}
                api={personalMemoryApi}
                active={route.kind === "project"}
                revision={`${dataRevision}:${recallRefresh}`}
                summaryCards={summaryCards}
                onOpenAnchor={
                  projectManagement.management
                    ? (anchorId, opener) =>
                        projectManagement.openAnchor(
                          pageProject.id,
                          anchorId,
                          opener
                        )
                    : undefined
                }
                onOpenConversation={openProjectConversation}
                onOpenConversationSettings={
                  projectManagement.management
                    ? (opener) =>
                        projectManagement.openSettings(
                          pageProject.id,
                          "conversations",
                          opener
                        )
                    : undefined
                }
                renderConversationActions={renderConversationActions}
                onOpenQuestion={(id, opener) => {
                  if (scopeKey)
                    setQuestion({
                      scopeKey,
                      projectId: pageProject.id,
                      id,
                      opener
                    });
                }}
                onProjectSettings={
                  projectManagement.management
                    ? (opener) =>
                        projectManagement.openSettings(
                          pageProject.id,
                          undefined,
                          opener
                        )
                    : undefined
                }
                settingsBusy={projectManagement.busy}
              />
            </div>
          )}
          {route.kind === "conversation" &&
          conversationProject &&
          conversationThread &&
          store ? (
            <div className="v1-detail-page v1-conversation-page">
              <div className="v1-conversation-intro">
                <ConversationTags
                  key={`${scopeKey}:${conversationThread.sessionId}`}
                  api={personalMemoryApi}
                  projects={projects}
                  thread={conversationThread}
                  sourceProjectId={
                    conversationOrigin?.managed
                      ? conversationOrigin.id
                      : undefined
                  }
                  revision={snapshot?.revision ?? 0}
                  busy={
                    projectManagement.busy ||
                    Boolean(
                      selectedIntent?.presentationProjectId &&
                      !selectedIntent.projectMembershipConfirmed
                    )
                  }
                  onProject={openProject}
                  onContext={projectManagement.openContext}
                  actions={
                    conversationRow &&
                    renderConversationActions(conversationRow)
                  }
                />
                {summaryCards?.resources.conversation &&
                  capturedProject &&
                  conversationThread.sessionId && (
                    <ConversationSummaryCard
                      cards={summaryCards}
                      sessionId={conversationThread.sessionId}
                    />
                  )}
              </div>
              <StoreConversation
                key={conversationRouteId}
                managedConversationRevision={revision}
                managedConversationRecoveryRevision={recoveryRevision}
                managedConversationUpdate={realtime}
                managedConversations={null}
                pendingCanonicalConversation={false}
                managedDraft={null}
                onRetryManagedConversation={null}
                project={conversationProject}
                routeSessionId={conversationRouteId}
                store={store}
                thread={conversationThread}
                newestFirst={Boolean(recallSessionId)}
                loadTranscriptRecall={loadTranscriptRecall}
                transcriptRecallRevision={`${dataRevision}:${recallRefresh}`}
                recall={loadTranscriptRecall ? undefined : null}
              />
            </div>
          ) : route.kind === "recall" ? (
            <RecallActivityPage
              key={scopeKey}
              api={personalMemoryApi ?? null}
              liveTask={
                recallTask?.scope === inventoryScope ? recallTask : undefined
              }
              onCloseLiveTask={() => setRecallTask(null)}
              agent={agent}
              projects={projects}
              adapters={{
                openExternal: platform.openExternal,
                writeClipboard: platform.copyText
              }}
            />
          ) : route.kind === "conversation" ? (
            <p role="status">
              {servicesStarting
                ? "Services starting…"
                : inventoryLoading
                  ? "Loading Conversation…"
                  : "This conversation is no longer available. Choose another conversation from the sidebar."}
            </p>
          ) : route.kind === "project" ? (
            !pageProject || !pageGroup ? (
              <p role="status" className="v1-route-status">
                {inventoryLoading
                  ? "Loading Project…"
                  : "This Project is unavailable."}
              </p>
            ) : null
          ) : (
            <div className="v1-home-scenes">
              <div
                className="v1-home-scene"
                hidden={Boolean(quietStart)}
                data-entering={Boolean(handoff.phase) || undefined}
                onAnimationEnd={(event) => {
                  if (event.target === event.currentTarget) handoff.finish();
                }}
              >
                <Home
                  view={homeView}
                  recall={
                    inventoryScope && personalMemoryApi?.liveRecall
                      ? {
                          scope: inventoryScope,
                          read: personalMemoryApi.liveRecall
                        }
                      : undefined
                  }
                  showStageHost={!window.koedDesktop?.kin}
                  statusError={statusError}
                  clients={homeClientList}
                  onOpenAiClient={(id, opener) => openAiModels({ id, opener })}
                  entries={homeEntries}
                  agent={agent}
                  statusStore={statusStore}
                  onOpenProject={openProject}
                  onOpenRecall={
                    inventoryScope
                      ? (id) => openRecallTask(id, inventoryScope)
                      : undefined
                  }
                  key={scopeKey}
                  looseConversations={looseConversations ?? []}
                  preview={{
                    load: loadRecall,
                    revision: `${dataRevision}:${recallRefresh}`,
                    summaryCards,
                    actions: (key) => {
                      const row = looseConversations?.find(
                        (item) => item.key === key
                      );
                      return row && renderConversationActions(row);
                    },
                    onOpenQuestion: (id, opener) => {
                      if (scopeKey)
                        setQuestion({ scopeKey, projectId: null, id, opener });
                    }
                  }}
                  conversations={homeConversations}
                  activityReady={verifiedPhase === "full"}
                  conversationScope={
                    inventoryReady &&
                    verifiedPhase === "full" &&
                    provenanceScope === scopeKey
                      ? scopeKey
                      : null
                  }
                  onOpenConversation={openLooseConversation}
                  {...(projectManagement.management
                    ? { onDropConversation: dropLooseConversation }
                    : {})}
                />
              </div>
              {onboardingPhase && (
                <HomeOnboarding
                  agent={agent}
                  phase={onboardingPhase}
                  outgoing={Boolean(handoff.phase)}
                  warnings={"warnings" in homeView ? homeView.warnings : []}
                  statusStore={statusStore}
                  onStartTour={() => setHomeTourChoice("start")}
                  onSkipTour={skipHomeOnboardingTour}
                  skipError={homeTourSkipError}
                />
              )}
            </div>
          )}
          {selectedQuestion && personalMemoryApi && (
            <RecallActivityDetail
              api={personalMemoryApi}
              projects={projects}
              adapters={{
                openExternal: platform.openExternal,
                writeClipboard: platform.copyText
              }}
              questionId={selectedQuestion.id}
              revision=""
              onClose={() => {
                setQuestion(null);
                selectedQuestion.opener.focus();
              }}
            />
          )}
          {projectManagement.overlays}
          {settingsOpen && (
            <V1Settings
              key={settingsRevision}
              statusStore={statusStore}
              themeStore={themeStore}
              onClose={() => setSettingsOpen(false)}
              initialTab={settingsTab}
              historyTarget={historyTarget}
              clientTarget={clientTarget}
              returnFocus={
                settingsTab === "summaries"
                  ? summarySettingsOpener.current
                  : null
              }
              summaryRefresh={summaryRefresh}
              update={update}
              version={__KOED_DESKTOP_VERSION__}
              onRestartOnboarding={async () => {
                await saveProfile((current) => ({
                  ...current,
                  onboarding: {
                    ...current.onboarding,
                    completed: false,
                    draft: undefined,
                    homeTour: undefined
                  }
                }));
                setHomeTourStep(1);
                setHomeTourChoice(undefined);
                setHomeTourSkipError(false);
                setHomeTourProject(undefined);
                setPreviewTourDismissed(false);
                setSettingsOpen(false);
              }}
            />
          )}
        </NavigationShell>
      </ConversationPresentationContext.Provider>
    </V1AgentContext.Provider>
  );
}
