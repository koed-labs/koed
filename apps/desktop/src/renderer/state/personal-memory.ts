import {
  PERSONAL_DESKTOP_INITIAL_EVENT_LIMIT,
  PERSONAL_DESKTOP_OLDER_EVENT_LIMIT,
  type PersonalDesktopApi,
  type PersonalDesktopProject,
  type PersonalDesktopConversationEvent,
  type PersonalDesktopProjectThread
} from "@koed-labs/shared/personal-desktop";

import { mergeConversationEvents } from "../../desktop-conversation.js";
import {
  partitionPersonalInventory,
  classifyPersonalInventory,
  repositoryScopeId
} from "@koed-labs/shared/personal-desktop";
import type {
  PersonalFolderObservation,
  PersonalNamedProject
} from "@koed-labs/shared";
import {
  mergeProjectSources,
  type DesktopProject,
  type DesktopProjectMetadata
} from "../../project-memory-ui.js";

export const personalMemoryCacheLimit = 32;
export const personalMemoryCacheRetentionMs = 15 * 60 * 1000;
export const personalMemoryPrewarmLimit = 10;
export const personalMemoryPrewarmConcurrency = 2;
export const personalMemoryRefreshRetryBaseMs = 1_000;
export const personalMemoryRefreshRetryMaxMs = 30_000;

export type PersonalMemoryDetail = {
  events: PersonalDesktopConversationEvent[];
  error: string | null;
  hasOlder: boolean;
  lastAccessedAt: number;
  loadedAt: number;
  status: "idle" | "loading" | "ready" | "error";
  thread: PersonalDesktopProjectThread;
};

type CachedPersonalMemoryDetail = PersonalMemoryDetail & {
  loadedThread?: PersonalDesktopProjectThread;
};

type LoadProjectsOptions = {
  background?: "memberships" | "full";
  silent?: boolean;
  revalidateThread?: Pick<
    PersonalDesktopProjectThread,
    "id" | "projectId"
  > | null;
};

export type PersonalMemorySnapshot = {
  inventory: ReturnType<typeof partitionPersonalInventory<DesktopProject>> & {
    localCheckouts: DesktopProjectMetadata[];
    localFolders: PersonalFolderObservation[];
    reconciliationPending: boolean | null;
    classification: ReturnType<typeof classifyPersonalInventory>;
  };
  error: string | null;
  inventoryPhase: "empty" | "preview" | "full";
  loading: boolean;
  // True while the latest inventory read, silent or not, hasn't finished.
  reading?: boolean;
  projectOrder: string[];
  projectsById: ReadonlyMap<string, DesktopProject>;
  revision: number;
  threadsByKey: ReadonlyMap<string, PersonalDesktopProjectThread>;
};

export type PersonalMemoryListener = () => void;

export const personalMemoryThreadKey = (
  thread: Pick<PersonalDesktopProjectThread, "projectId" | "id">
): string => `${thread.projectId}:${thread.id}`;

/**
 * Change notices name a Conversation by its captured source: the capture
 * project (often the working folder) and the AI Client's thread ID. Inventory
 * may group that Conversation under a Git Anchor, Folder, or named Project, so
 * match the source thread against every place the capture project can appear.
 */
const changeNamesThread = (
  thread: PersonalDesktopProjectThread,
  projectId: string,
  threadId: string
): boolean =>
  Boolean(thread.sourceThreadId) &&
  thread.sourceThreadId === threadId &&
  [
    thread.sourceProject?.id,
    thread.sourceProject?.path,
    thread.projectPath,
    thread.capturedCwd
  ].includes(projectId);

const emptySnapshot = (): PersonalMemorySnapshot => ({
  inventory: {
    ...partitionPersonalInventory<DesktopProject>([]),
    localCheckouts: [],
    localFolders: [],
    reconciliationPending: null,
    classification: classifyPersonalInventory([])
  },
  error: null,
  inventoryPhase: "empty",
  loading: false,
  projectOrder: [],
  projectsById: new Map(),
  revision: 0,
  threadsByKey: new Map()
});

const eventCursor = (event: PersonalDesktopConversationEvent) => ({
  id: event.id,
  sourceSequence: event.sourceSequence,
  timestamp: event.timestamp
});

export class PersonalMemoryStore {
  readonly #api: PersonalDesktopApi;
  readonly #cache = new Map<string, CachedPersonalMemoryDetail>();
  readonly #detailPageLoadKeys = new Set<string>();
  readonly #detailRevalidationKeys = new Set<string>();
  readonly #detailRefreshEventIds = new Map<string, Set<string>>();
  readonly #detailRefreshRetryAttempts = new Map<string, number>();
  readonly #detailRefreshRetryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  readonly #listeners = new Set<PersonalMemoryListener>();
  readonly #prewarmQueued = new Set<string>();
  readonly #retryBaseMs: number;
  #snapshot = emptySnapshot();
  #projectRequest = 0;
  #sourceGroups?: PersonalDesktopProject[];
  #activeRead?: Promise<PersonalMemorySnapshot>;
  #queuedRefresh?: {
    membershipsOnly: boolean;
    result: Promise<PersonalMemorySnapshot>;
  };
  #subscriptionGeneration = 0;
  #prewarmActive = 0;
  #prewarmQueue: PersonalDesktopProjectThread[] = [];
  #liveRefreshAgain = false;
  #liveRefreshQueued = false;
  #liveRefreshRunning = false;
  #projectRefreshPending = false;

  constructor(
    api: PersonalDesktopApi,
    retryBaseMs = personalMemoryRefreshRetryBaseMs,
    { subscribeToChanges = true } = {}
  ) {
    this.#api = api;
    this.#retryBaseMs = Math.max(0, retryBaseMs);
    if (subscribeToChanges) this.subscribeToChanges();
  }

  subscribeToChanges = (): (() => void) => {
    const generation = ++this.#subscriptionGeneration;
    const unsubscribe = this.#api.subscribe((change) => {
      if (generation !== this.#subscriptionGeneration) return;
      if (change.type === "conversation_events_changed") {
        this.#projectRefreshPending = true;
        for (const { id, projectId, threadId } of change.eventRefs) {
          const key = `${projectId}:${threadId}`;
          const eventIds = this.#detailRefreshEventIds.get(key) ?? new Set();
          eventIds.add(id);
          this.#detailRefreshEventIds.set(key, eventIds);
          for (const thread of this.#snapshot.threadsByKey.values()) {
            if (changeNamesThread(thread, projectId, threadId)) {
              const namedKey = personalMemoryThreadKey(thread);
              const pending =
                this.#detailRefreshEventIds.get(namedKey) ?? new Set<string>();
              pending.add(id);
              this.#detailRefreshEventIds.set(namedKey, pending);
            }
          }
        }
      } else if (change.type === "conversation_presentation_changed") {
        this.#projectRefreshPending = true;
      } else {
        return;
      }
      this.#scheduleLiveRefresh();
    });
    return () => {
      unsubscribe();
      if (generation !== this.#subscriptionGeneration) return;
      this.#subscriptionGeneration++;
      this.#projectRequest++;
      this.#activeRead = undefined;
      this.#queuedRefresh = undefined;
      this.#projectRefreshPending = false;
      this.#detailRevalidationKeys.clear();
      this.#detailRefreshEventIds.clear();
      for (const timer of this.#detailRefreshRetryTimers.values())
        clearTimeout(timer);
      this.#detailRefreshRetryTimers.clear();
      this.#detailRefreshRetryAttempts.clear();
    };
  };

  current = (): PersonalMemorySnapshot => this.#snapshot;

  subscribe = (listener: PersonalMemoryListener): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  refreshFromDurableEvent = (): void => {
    this.#projectRefreshPending = true;
    this.#scheduleLiveRefresh();
  };

  addCreatedProject = (namedProject: PersonalNamedProject): void => {
    const snapshot = this.#snapshot;
    if (!snapshot.projectsById.has(namedProject.projectId)) {
      const project = mergeProjectSources(
        [
          {
            id: namedProject.projectId,
            name: namedProject.name,
            namedProject,
            path: null,
            threads: [],
            eventCount: 0
          }
        ],
        []
      )[0]!;
      const projectsById = new Map(snapshot.projectsById);
      projectsById.set(project.id, project);
      this.#replace({
        ...snapshot,
        inventory: {
          ...snapshot.inventory,
          projects: [...snapshot.inventory.projects, project]
        },
        projectsById,
        projectOrder: [...snapshot.projectOrder, project.id],
        revision: snapshot.revision + 1
      });
    }
    // A read started before creation can omit this Project. Supersede it
    // without making Project settings wait for the replacement inventory.
    void this.loadProjects({ silent: true });
  };

  removeDeletedProject = (
    projectId: string
  ): Promise<PersonalMemorySnapshot> => {
    const snapshot = this.#snapshot;
    if (snapshot.projectsById.get(projectId)?.namedProject) {
      const projectsById = new Map(snapshot.projectsById);
      projectsById.delete(projectId);
      const threadsByKey = new Map(snapshot.threadsByKey);
      for (const [key, thread] of threadsByKey) {
        if (thread.projectId !== projectId) continue;
        threadsByKey.delete(key);
        this.#cache.delete(key);
      }
      this.#replace({
        ...snapshot,
        inventory: {
          ...snapshot.inventory,
          projects: snapshot.inventory.projects.filter(
            ({ id }) => id !== projectId
          )
        },
        projectsById,
        projectOrder: snapshot.projectOrder.filter((id) => id !== projectId),
        threadsByKey,
        revision: snapshot.revision + 1
      });
    }
    // Supersede inventory reads that may still include the deleted Project.
    return this.loadProjects({ silent: true });
  };

  upsertThread = (thread: PersonalDesktopProjectThread): void => {
    const project = this.#snapshot.projectsById.get(thread.projectId);
    if (!project) return;
    const threads = [
      thread,
      ...project.threads.filter(
        (candidate) =>
          candidate.id !== thread.id &&
          (!thread.sessionId || candidate.sessionId !== thread.sessionId)
      )
    ].sort(
      (left, right) => Date.parse(right.latestAt) - Date.parse(left.latestAt)
    );
    const projectsById = new Map(this.#snapshot.projectsById);
    projectsById.set(thread.projectId, { ...project, threads });
    const threadsByKey = new Map(this.#snapshot.threadsByKey);
    for (const [key, candidate] of threadsByKey) {
      if (
        candidate.projectId === thread.projectId &&
        (candidate.id === thread.id ||
          (thread.sessionId && candidate.sessionId === thread.sessionId))
      ) {
        threadsByKey.delete(key);
      }
    }
    threadsByKey.set(personalMemoryThreadKey(thread), thread);
    this.#replace({
      ...this.#snapshot,
      projectsById,
      revision: this.#snapshot.revision + 1,
      threadsByKey
    });
  };

  detail(
    thread: Pick<PersonalDesktopProjectThread, "projectId" | "id">
  ): PersonalMemoryDetail | null {
    const entry = this.#cache.get(personalMemoryThreadKey(thread)) ?? null;
    if (entry) entry.lastAccessedAt = Date.now();
    return entry;
  }

  loadProjects({
    silent = false,
    background,
    revalidateThread
  }: LoadProjectsOptions = {}): Promise<PersonalMemorySnapshot> {
    if (revalidateThread)
      this.#detailRevalidationKeys.add(
        personalMemoryThreadKey(revalidateThread)
      );
    if (!background) return this.#startRead(silent, false, true);
    // Startup and service recovery can request the initial inventory from
    // several effects together. Share it until there is a complete snapshot.
    if (this.#snapshot.inventoryPhase !== "full")
      return this.#activeRead ?? this.#startRead(silent, false);

    // Focus, live updates and confirmed drops can arrive during an inventory
    // read. Batch them into one follow-up. A full read covers memberships too,
    // but a read started before a write cannot confirm that drop.
    if (this.#queuedRefresh) {
      if (background === "full") this.#queuedRefresh.membershipsOnly = false;
      return this.#queuedRefresh.result;
    }
    const generation = this.#subscriptionGeneration;
    const result = Promise.resolve().then(async () => {
      try {
        while (generation === this.#subscriptionGeneration && this.#activeRead)
          await this.#activeRead;
      } finally {
        if (this.#queuedRefresh === queued) this.#queuedRefresh = undefined;
      }
      if (generation !== this.#subscriptionGeneration) return this.#snapshot;
      const snapshot = await this.#startRead(true, queued.membershipsOnly);
      // An explicit reload may have superseded this refresh.
      return this.#activeRead ?? snapshot;
    });
    const queued = { membershipsOnly: background === "memberships", result };
    this.#queuedRefresh = queued;
    return result;
  }

  #startRead(
    silent: boolean,
    membershipsOnly: boolean,
    waitForFolders = false
  ): Promise<PersonalMemorySnapshot> {
    // The refresh queue waits for publication, not optional checkout probes.
    // Explicit callers can still await the enriched inventory. A newer read
    // invalidates late enrichment via the existing project request number.
    let published!: (snapshot: PersonalMemorySnapshot) => void;
    const catalog = new Promise<PersonalMemorySnapshot>((resolve) => {
      published = resolve;
    });
    const read = this.#readProjects(silent, membershipsOnly, published);
    const active = Promise.race([catalog, read]).finally(() => {
      if (this.#activeRead === active) this.#activeRead = undefined;
    });
    this.#activeRead = active;
    return waitForFolders ? read : active;
  }

  async #readProjects(
    silent: boolean,
    membershipsOnly: boolean,
    published: (snapshot: PersonalMemorySnapshot) => void
  ): Promise<PersonalMemorySnapshot> {
    const request = ++this.#projectRequest;
    this.#replace({
      ...this.#snapshot,
      reading: true,
      ...(silent ? {} : { loading: true, error: null })
    });
    let complete = false;
    let preview: PersonalDesktopProject[] | undefined;
    let details: {
      metadataProjects: DesktopProjectMetadata[];
      localFolders: PersonalFolderObservation[];
      status: { reconciliationPending: boolean } | null;
    } = { metadataProjects: [], localFolders: [], status: null };
    const publish = (
      graphProjects: PersonalDesktopProject[],
      phase: "preview" | "full"
    ) => {
      if (request !== this.#projectRequest) return;
      const { metadataProjects, localFolders, status } = details;
      const projects = mergeProjectSources(graphProjects, metadataProjects);
      if (request !== this.#projectRequest) return;
      if (phase === "full")
        this.#sourceGroups = graphProjects.filter(
          (group) => !group.namedProject
        );
      const projectsById = new Map<string, DesktopProject>();
      const threadsByKey = new Map<string, PersonalDesktopProjectThread>();
      for (const project of projects) {
        const previous = this.#snapshot.projectsById.get(project.id);
        const stableProject =
          previous && JSON.stringify(previous) === JSON.stringify(project)
            ? previous
            : project;
        projectsById.set(project.id, stableProject);
        for (const thread of stableProject.threads) {
          threadsByKey.set(personalMemoryThreadKey(thread), thread);
        }
      }
      for (const [key, detail] of this.#cache)
        if (detail.thread.sourceThreadId && !threadsByKey.has(key))
          this.#cache.delete(key);
      this.#replace({
        inventory: {
          ...partitionPersonalInventory(
            projects.filter(
              (project) =>
                project.threads.length > 0 ||
                project.namedProject ||
                project.folder
            )
          ),
          localCheckouts: metadataProjects,
          localFolders,
          reconciliationPending: status?.reconciliationPending ?? null,
          classification: classifyPersonalInventory(graphProjects)
        },
        error: null,
        inventoryPhase:
          phase === "preview" && !graphProjects.length ? "empty" : phase,
        loading: phase === "preview",
        reading: phase === "preview",
        projectOrder: projects.map(({ id }) => id),
        projectsById,
        revision: this.#snapshot.revision + 1,
        threadsByKey
      });
      this.#prune();
      if (phase === "full" && this.#detailRevalidationKeys.size) {
        this.#scheduleLiveRefresh();
      }
    };
    let firstProjects: Promise<void> | undefined;
    try {
      if (
        membershipsOnly &&
        this.#sourceGroups &&
        this.#api.listNamedProjects &&
        !this.#snapshot.error
      ) {
        const { localCheckouts, localFolders, reconciliationPending } =
          this.#snapshot.inventory;
        details = {
          metadataProjects: localCheckouts,
          localFolders,
          status:
            reconciliationPending === null ? null : { reconciliationPending }
        };
        const named = await this.#api.listNamedProjects();
        publish([...this.#sourceGroups, ...named], "full");
        return this.#snapshot;
      }
      const graphProjects = this.#api.listProjects();
      // The initial named inventory must not wait for complete source enumeration.
      // Refreshes retain their existing, complete inventory until replacement.
      if (
        this.#snapshot.inventoryPhase !== "full" &&
        !this.#snapshot.projectOrder.length
      ) {
        firstProjects = this.#api
          .listNamedProjects?.()
          .then((projects) => {
            if (complete || request !== this.#projectRequest) return;
            preview = projects;
            publish(projects, "preview");
          })
          .catch(() => undefined);
      }
      const enrichment = Promise.all([
        (
          this.#api.listProjectMetadata?.() ??
          Promise.resolve<DesktopProjectMetadata[]>([])
        ).catch(() => []),
        (
          this.#api.listLocalFolders?.() ??
          Promise.resolve<PersonalFolderObservation[]>([])
        ).catch(() => []),
        (this.#api.projectStatus?.() ?? Promise.resolve(null)).catch(() => null)
      ]).then(([metadataProjects, localFolders, status]) => {
        details = { metadataProjects, localFolders, status };
        if (preview && !complete) publish(preview, "preview");
        return details;
      });
      const [projects] = await Promise.all([graphProjects, enrichment]);
      complete = true;
      publish(projects, "full");
      published(this.#snapshot);
      // Publish the catalog before optional first-launch preparation. Only
      // registered native checkouts selected by a current Git rule qualify.
      if (this.#api.prepareLocalFolder && request === this.#projectRequest) {
        const repositories = new Set(
          projects.flatMap((project) =>
            (project.inclusionRules ?? []).flatMap((rule) =>
              !rule.removedAt && rule.target.kind === "repository"
                ? [repositoryScopeId(rule.target.repository)]
                : []
            )
          )
        );
        // Unresolved checkouts have no repository scope and match no Git rule.
        const candidates = details.metadataProjects.filter(
          (metadata) =>
            metadata.repository &&
            metadata.repository.kind !== "unresolved" &&
            repositories.has(repositoryScopeId(metadata.repository)) &&
            !details.localFolders.some(
              (folder) =>
                folder.normalizedPath ===
                (metadata.path.projectRoot ?? metadata.path.cwd)
            )
        );
        const prepared = await Promise.allSettled(
          candidates.map((metadata) =>
            this.#api.prepareLocalFolder!({
              localProjectId: metadata.localProjectId
            })
          )
        );
        if (
          request === this.#projectRequest &&
          prepared.some((result) => result.status === "fulfilled")
        ) {
          const [metadataProjects, localFolders] = await Promise.all([
            (
              this.#api.listProjectMetadata?.() ??
              Promise.resolve(details.metadataProjects)
            ).catch(() => details.metadataProjects),
            (
              this.#api.listLocalFolders?.() ??
              Promise.resolve(details.localFolders)
            ).catch(() => details.localFolders)
          ]);
          details = { ...details, metadataProjects, localFolders };
          publish(projects, "full");
        }
      }
      return this.#snapshot;
    } catch (cause) {
      await firstProjects;
      complete = true;
      if (request !== this.#projectRequest) return this.#snapshot;
      this.#replace({
        ...this.#snapshot,
        loading: false,
        reading: false,
        error: cause instanceof Error ? cause.message : String(cause)
      });
      return this.#snapshot;
    }
  }

  async updateSessionTitle(input: {
    sessionId: string;
    title: string;
  }): Promise<{ title: string }> {
    const result = await this.#api.updateSessionTitle(input);
    await this.loadProjects({ silent: true });
    return result;
  }

  #scheduleLiveRefresh(): void {
    if (this.#liveRefreshRunning) {
      this.#liveRefreshAgain = true;
      return;
    }
    if (this.#liveRefreshQueued) return;
    this.#liveRefreshQueued = true;
    queueMicrotask(() => {
      this.#liveRefreshQueued = false;
      void this.#runLiveRefresh();
    });
  }

  async #runLiveRefresh(): Promise<void> {
    if (this.#liveRefreshRunning) {
      this.#liveRefreshAgain = true;
      return;
    }
    this.#liveRefreshRunning = true;
    try {
      do {
        this.#liveRefreshAgain = false;
        if (this.#projectRefreshPending) {
          this.#projectRefreshPending = false;
          // A durable change must supersede an initial read begun before it.
          if (this.#snapshot.inventoryPhase === "full")
            await this.loadProjects({ silent: true, background: "full" });
          else await this.loadProjects({ silent: true });
        }
        await this.#revalidateCachedDetails();
        await this.#refreshChangedDetails();
      } while (this.#liveRefreshAgain);
    } finally {
      this.#liveRefreshRunning = false;
    }
  }

  #clearDetailRefreshRetry(key: string): void {
    const timer = this.#detailRefreshRetryTimers.get(key);
    if (timer) clearTimeout(timer);
    this.#detailRefreshRetryTimers.delete(key);
  }

  #scheduleDetailRefreshRetry(key: string): void {
    if (this.#detailRefreshRetryTimers.has(key)) return;
    const attempts = (this.#detailRefreshRetryAttempts.get(key) ?? 0) + 1;
    this.#detailRefreshRetryAttempts.set(key, attempts);
    const delay = Math.min(
      this.#retryBaseMs * 2 ** Math.min(attempts - 1, 10),
      personalMemoryRefreshRetryMaxMs
    );
    const timer = setTimeout(() => {
      this.#detailRefreshRetryTimers.delete(key);
      this.#scheduleLiveRefresh();
    }, delay);
    this.#detailRefreshRetryTimers.set(key, timer);
  }

  #restoreDetailRefreshEventIds(key: string, eventIds: Set<string>): void {
    const pending = this.#detailRefreshEventIds.get(key) ?? new Set<string>();
    for (const eventId of eventIds) pending.add(eventId);
    this.#detailRefreshEventIds.set(key, pending);
  }

  revalidateSelected(thread: PersonalDesktopProjectThread): void {
    const key = personalMemoryThreadKey(thread);
    if (this.#cache.has(key)) {
      this.#detailRevalidationKeys.add(key);
      this.#scheduleLiveRefresh();
    }
  }

  async loadInitial(
    thread: PersonalDesktopProjectThread,
    { refresh = false, revalidate = false } = {}
  ): Promise<PersonalMemoryDetail> {
    const key = personalMemoryThreadKey(thread);
    const existing = this.#cache.get(key);
    const now = Date.now();
    if (existing) existing.thread = thread;
    if (
      !refresh &&
      !revalidate &&
      existing?.status === "ready" &&
      now - existing.loadedAt < personalMemoryCacheRetentionMs
    ) {
      existing.lastAccessedAt = now;
      return existing;
    }
    if (existing?.status === "loading") return existing;

    const entry: CachedPersonalMemoryDetail = existing ?? {
      events: [],
      error: null,
      hasOlder: false,
      lastAccessedAt: now,
      loadedAt: 0,
      status: "idle",
      thread
    };
    entry.thread = thread;
    entry.status = "loading";
    entry.error = null;
    entry.lastAccessedAt = now;
    this.#cache.set(key, entry);
    this.#emit();
    const previous = entry.loadedThread;
    const expectedVisibleCount =
      entry.events.length +
      Math.max(0, thread.eventCount - (previous?.eventCount ?? 0));
    try {
      const events = await this.#api.loadEventPage({
        projectId: thread.projectId,
        threadId: thread.sourceThreadId ?? thread.id,
        ...(thread.sourceThreadId && thread.sessionId
          ? { sessionId: thread.sessionId }
          : {}),
        ...(thread.folderSelection
          ? {
              folderSelection: thread.folderSelection,
              sessionId: thread.sessionId ?? undefined
            }
          : {}),
        ...(thread.namedProjectId
          ? {
              namedProjectId: thread.namedProjectId,
              sessionId: thread.sessionId!
            }
          : {}),
        limit:
          revalidate &&
          previous &&
          expectedVisibleCount > PERSONAL_DESKTOP_INITIAL_EVENT_LIMIT
            ? PERSONAL_DESKTOP_OLDER_EVENT_LIMIT
            : PERSONAL_DESKTOP_INITIAL_EVENT_LIMIT
      });
      if (this.#cache.get(key) !== entry) return entry;
      // An inventory refresh cannot tell us which older events changed.
      // Resume pagination from the new page instead of keeping unverified rows.
      entry.events = mergeConversationEvents(
        refresh ? entry.events : [],
        events
      );
      entry.hasOlder = entry.events.length < thread.eventCount;
      entry.loadedAt = Date.now();
      entry.loadedThread = thread;
      entry.status = "ready";
      entry.error = null;
    } catch (cause) {
      if (this.#cache.get(key) !== entry) return entry;
      if (revalidate && previous) entry.status = "ready";
      else {
        entry.status = "error";
        entry.error = cause instanceof Error ? cause.message : String(cause);
      }
    }
    this.#prune(new Set([key]));
    this.#emit();
    if (
      this.#detailRevalidationKeys.has(key) ||
      this.#detailRefreshEventIds.has(key)
    )
      this.#scheduleLiveRefresh();
    return entry;
  }

  async #revalidateCachedDetails(): Promise<void> {
    for (const key of [...this.#detailRevalidationKeys]) {
      if (this.#snapshot.reading || this.#snapshot.inventoryPhase !== "full")
        return;
      const entry = this.#cache.get(key);
      if (entry?.status === "loading") continue;
      this.#detailRevalidationKeys.delete(key);
      const thread = this.#snapshot.threadsByKey.get(key);
      if (!entry || !thread) continue;
      const previous = entry.loadedThread;
      if (
        previous?.eventCount === thread.eventCount &&
        previous.latestAt === thread.latestAt &&
        previous.invalidatedCount === thread.invalidatedCount &&
        previous.historicalEvidenceRevision ===
          thread.historicalEvidenceRevision
      )
        continue;
      await this.loadInitial(thread, { revalidate: true });
    }
  }

  async #refreshChangedDetails(): Promise<void> {
    const generation = this.#subscriptionGeneration;
    for (const [key, changedEventIds] of [...this.#detailRefreshEventIds]) {
      const entry = this.#cache.get(key);
      if (!entry) {
        this.#detailRefreshEventIds.delete(key);
        this.#clearDetailRefreshRetry(key);
        this.#detailRefreshRetryAttempts.delete(key);
        continue;
      }
      if (entry.status === "loading") continue;
      const thread = this.#snapshot.threadsByKey.get(key);
      this.#detailRefreshEventIds.delete(key);
      this.#clearDetailRefreshRetry(key);
      if (!thread) {
        this.#cache.delete(key);
        this.#detailRefreshRetryAttempts.delete(key);
        this.#emit();
        continue;
      }
      entry.thread = thread;
      try {
        const events = await this.#api.loadEventPage({
          projectId: thread.projectId,
          threadId: thread.sourceThreadId ?? thread.id,
          ...(thread.sourceThreadId && thread.sessionId
            ? { sessionId: thread.sessionId }
            : {}),
          ...(thread.folderSelection
            ? {
                folderSelection: thread.folderSelection,
                sessionId: thread.sessionId ?? undefined
              }
            : {}),
          ...(thread.namedProjectId
            ? {
                namedProjectId: thread.namedProjectId,
                sessionId: thread.sessionId!
              }
            : {}),
          limit: PERSONAL_DESKTOP_OLDER_EVENT_LIMIT,
          eventIds: [...changedEventIds]
        });
        if (generation !== this.#subscriptionGeneration) return;
        if (this.#cache.get(key) !== entry) continue;
        entry.events = mergeConversationEvents(
          entry.events.filter(({ id }) => !changedEventIds.has(id)),
          events
        );
        entry.hasOlder = entry.events.length < thread.eventCount;
        entry.loadedAt = Date.now();
        if (!this.#detailPageLoadKeys.has(key)) entry.status = "ready";
        entry.error = null;
        this.#detailRefreshRetryAttempts.delete(key);
      } catch (cause) {
        if (generation !== this.#subscriptionGeneration) return;
        if (this.#cache.get(key) !== entry) continue;
        this.#restoreDetailRefreshEventIds(key, changedEventIds);
        this.#scheduleDetailRefreshRetry(key);
        if (entry.events.length > 0) {
          if (!this.#detailPageLoadKeys.has(key)) entry.status = "ready";
          entry.error = null;
        } else {
          entry.status = "error";
          entry.error = cause instanceof Error ? cause.message : String(cause);
        }
      }
      this.#prune(new Set([key]));
      this.#emit();
    }
  }

  async loadOlder(
    thread: PersonalDesktopProjectThread
  ): Promise<PersonalMemoryDetail> {
    const key = personalMemoryThreadKey(thread);
    const entry = this.#cache.get(key) ?? (await this.loadInitial(thread));
    const cursor = entry.events[0];
    if (
      entry.status === "loading" ||
      this.#detailPageLoadKeys.has(key) ||
      !entry.hasOlder ||
      !cursor ||
      this.#cache.get(key) !== entry
    ) {
      return entry;
    }
    this.#detailPageLoadKeys.add(key);
    entry.status = "loading";
    entry.error = null;
    this.#emit();
    try {
      const older = await this.#api.loadEventPage({
        projectId: thread.projectId,
        threadId: thread.sourceThreadId ?? thread.id,
        ...(thread.sourceThreadId && thread.sessionId
          ? { sessionId: thread.sessionId }
          : {}),
        ...(thread.folderSelection
          ? {
              folderSelection: thread.folderSelection,
              sessionId: thread.sessionId ?? undefined
            }
          : {}),
        ...(thread.namedProjectId
          ? {
              namedProjectId: thread.namedProjectId,
              sessionId: thread.sessionId!
            }
          : {}),
        limit: PERSONAL_DESKTOP_OLDER_EVENT_LIMIT,
        cursor: eventCursor(cursor)
      });
      if (this.#cache.get(key) !== entry) return entry;
      const previousCount = entry.events.length;
      const repeatedCursor = older.some(({ id }) => id === cursor.id);
      entry.events = mergeConversationEvents(entry.events, older);
      entry.hasOlder =
        !repeatedCursor &&
        entry.events.length > previousCount &&
        entry.events.length < thread.eventCount;
      entry.loadedAt = Date.now();
      entry.status = "ready";
    } catch (cause) {
      if (this.#cache.get(key) !== entry) return entry;
      entry.status = "error";
      entry.error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      this.#detailPageLoadKeys.delete(key);
    }
    this.#emit();
    if (
      this.#detailRevalidationKeys.has(key) ||
      this.#detailRefreshEventIds.has(key)
    )
      this.#scheduleLiveRefresh();
    return entry;
  }

  prewarm(
    threads: PersonalDesktopProjectThread[],
    protectedThread?: PersonalDesktopProjectThread
  ): void {
    const protectedKey = protectedThread
      ? personalMemoryThreadKey(protectedThread)
      : null;
    for (const thread of threads.slice(0, personalMemoryPrewarmLimit)) {
      const key = personalMemoryThreadKey(thread);
      if (
        key === protectedKey ||
        this.#prewarmQueued.has(key) ||
        this.#cache.get(key)?.status === "ready"
      ) {
        continue;
      }
      this.#prewarmQueued.add(key);
      this.#prewarmQueue.push(thread);
    }
    this.#drainPrewarm();
  }

  purge(predicate: (detail: PersonalMemoryDetail) => boolean): void {
    for (const [key, detail] of this.#cache) {
      if (predicate(detail)) this.#cache.delete(key);
    }
    this.#emit();
  }

  #drainPrewarm(): void {
    while (
      this.#prewarmActive < personalMemoryPrewarmConcurrency &&
      this.#prewarmQueue.length > 0
    ) {
      const thread = this.#prewarmQueue.shift()!;
      const key = personalMemoryThreadKey(thread);
      this.#prewarmActive += 1;
      void this.loadInitial(thread).finally(() => {
        this.#prewarmQueued.delete(key);
        this.#prewarmActive -= 1;
        this.#drainPrewarm();
      });
    }
  }

  #prune(protectedKeys = new Set<string>()): void {
    const now = Date.now();
    for (const [key, entry] of this.#cache) {
      if (
        !protectedKeys.has(key) &&
        entry.status !== "loading" &&
        now - entry.lastAccessedAt > personalMemoryCacheRetentionMs
      ) {
        this.#cache.delete(key);
      }
    }
    if (this.#cache.size <= personalMemoryCacheLimit) return;
    const removable = [...this.#cache.entries()]
      .filter(
        ([key, entry]) => !protectedKeys.has(key) && entry.status !== "loading"
      )
      .sort(
        ([, left], [, right]) => left.lastAccessedAt - right.lastAccessedAt
      );
    for (const [key] of removable) {
      if (this.#cache.size <= personalMemoryCacheLimit) break;
      this.#cache.delete(key);
    }
  }

  #replace(snapshot: PersonalMemorySnapshot): void {
    this.#snapshot = snapshot;
    this.#emit();
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}
