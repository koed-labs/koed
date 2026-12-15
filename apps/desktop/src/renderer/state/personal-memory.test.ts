import { createProjectSourceFixture } from "../../project-source-fixture.js";
import { repositoryScopeId, type RepositoryIdentity } from "@koed-labs/shared";
import type {
  PersonalDesktopApi,
  PersonalDesktopChange,
  PersonalDesktopConversationEvent,
  PersonalDesktopProject,
  PersonalDesktopProjectMetadata,
  PersonalDesktopProjectThread
} from "@koed-labs/shared/personal-desktop";
import {
  PERSONAL_DESKTOP_CONTRACT_VERSION,
  personalDesktopEventPageInputSchema
} from "@koed-labs/shared/personal-desktop";
import { describe, expect, it, vi } from "vitest";
import {
  PersonalMemoryStore,
  personalMemoryCacheLimit,
  personalMemoryPrewarmConcurrency,
  personalMemoryPrewarmLimit,
  personalMemoryThreadKey
} from "./personal-memory.js";

const thread = (
  index: number,
  projectId = "project"
): PersonalDesktopProjectThread => ({
  id: `thread-${index}`,
  name: `Thread ${index}`,
  sessionId: null,
  sourceAiClient: "codex",
  projectId,
  projectName: "Project",
  projectPath: "/tmp/project",
  projectAssignmentSource: "detected",
  eventCount: 100,
  invalidatedCount: 0,
  latestAt: "2026-07-23T00:00:00.000Z",
  sample: `Sample ${index}`,
  presentation: null
});

const event = (index: number): PersonalDesktopConversationEvent => ({
  id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  actor: index % 2 ? "assistant" : "user",
  eventType: "message",
  timestamp: new Date(Date.UTC(2026, 6, 23, 0, 0, index)).toISOString(),
  sourceEventTime: null,
  sourceSequence: index,
  content: `Event ${index}`,
  contentPreview: `Event ${index}`,
  invalidatedAt: null,
  metadata: {}
});

const project = (
  threads: PersonalDesktopProjectThread[]
): PersonalDesktopProject => ({
  id: "project",
  name: "Project",
  path: "/tmp/project",
  eventCount: threads.reduce((total, item) => total + item.eventCount, 0),
  threads
});

const api = (overrides: Partial<PersonalDesktopApi> = {}) =>
  ({
    listProjects: vi.fn(async () => []),
    loadEventPage: vi.fn(async () => []),
    updateSessionTitle: vi.fn(async ({ title }) => ({ title })),
    updateSessionPresentation: vi.fn(async () => {
      throw new Error("not used");
    }),
    subscribe: vi.fn(() => () => undefined),
    ...overrides
  }) satisfies PersonalDesktopApi;

describe("PersonalMemoryStore", () => {
  it("combines pending membership and full refreshes behind an active read", async () => {
    const fixture = createProjectSourceFixture();
    const listProjects = vi.fn(async () => fixture.groups);
    const listNamedProjects = vi.fn(async () =>
      fixture.groups.filter((group) => group.namedProject)
    );
    const store = new PersonalMemoryStore(
      api({ listProjects, listNamedProjects })
    );
    await Promise.all([
      store.loadProjects({ background: "full" }),
      store.loadProjects({ background: "full" })
    ]);
    expect(listProjects).toHaveBeenCalledOnce();
    listNamedProjects.mockClear();
    listProjects.mockClear();
    let finish!: () => void;
    listProjects.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return fixture.groups;
    });
    const active = store.loadProjects({ silent: true });
    const membership = store.loadProjects({ background: "memberships" });
    const focus = store.loadProjects({ background: "full" });
    const laterDrop = store.loadProjects({ background: "memberships" });
    await Promise.resolve();
    expect(listProjects).toHaveBeenCalledOnce();
    expect(listNamedProjects).not.toHaveBeenCalled();
    finish();
    await Promise.all([active, membership, focus, laterDrop]);
    expect(listProjects).toHaveBeenCalledTimes(2);
    expect(listNamedProjects).not.toHaveBeenCalled();
    expect(store.current().reading).toBe(false);
  });

  it("confirms queued drops after publication even while checkout preparation is pending", async () => {
    const fixture = createProjectSourceFixture();
    let finish!: (folder: (typeof fixture.localFolders)[number]) => void;
    const pending = new Promise<(typeof fixture.localFolders)[number]>(
      (resolve) => {
        finish = resolve;
      }
    );
    const named = vi.fn(async () => [fixture.project]);
    const store = new PersonalMemoryStore(
      api({
        listProjects: async () => fixture.groups,
        listNamedProjects: named,
        listProjectMetadata: vi
          .fn(async () => fixture.metadata)
          .mockResolvedValueOnce([]),
        prepareLocalFolder: () => pending
      })
    );
    await store.loadProjects();
    named.mockClear();
    const reading = store.loadProjects();
    const confirmed = vi.fn();
    const membership = store
      .loadProjects({ background: "memberships" })
      .then(confirmed);
    try {
      await vi.waitFor(() => expect(confirmed).toHaveBeenCalledOnce());
      expect(named).toHaveBeenCalledOnce();
    } finally {
      finish(fixture.localFolders[0]!);
      await Promise.all([reading, membership]);
    }
  });

  it("clears a previous error and shows loading during an explicit retry after publication", async () => {
    const listProjects = vi.fn<PersonalDesktopApi["listProjects"]>(
      async () => []
    );
    const store = new PersonalMemoryStore(api({ listProjects }));
    await store.loadProjects();
    listProjects.mockRejectedValueOnce(new Error("Unavailable"));
    await store.loadProjects({ background: "full" });
    expect(store.current().error).toBe("Unavailable");
    const retry = store.loadProjects();
    expect(store.current()).toMatchObject({ loading: true, error: null });
    await retry;
    expect(store.current().loading).toBe(false);
  });

  it("publishes an empty named Project before first-launch preparation and enriches its native Folder afterwards", async () => {
    const fixture = createProjectSourceFixture();
    const empty = { ...fixture.project, threads: [], eventCount: 0 };
    let folders: typeof fixture.localFolders = [];
    let finish!: (folder: (typeof fixture.localFolders)[number]) => void;
    const pending = new Promise<(typeof fixture.localFolders)[number]>(
      (resolve) => {
        finish = resolve;
      }
    );
    const prepareLocalFolder = vi.fn(async () => {
      const folder = await pending;
      folders = [folder];
      return folder;
    });
    const store = new PersonalMemoryStore(
      api({
        listProjects: async () => [empty],
        listProjectMetadata: async () => fixture.metadata,
        listLocalFolders: async () => folders,
        prepareLocalFolder
      })
    );
    const loading = store.loadProjects();
    await vi.waitFor(() =>
      expect(prepareLocalFolder).toHaveBeenCalledWith({
        localProjectId: "lp_fixture_local"
      })
    );
    expect(store.current().inventory.projects[0]?.id).toBe(empty.id);
    expect(store.current().loading).toBe(false);
    expect(store.current().inventory.localFolders).toEqual([]);
    finish(fixture.localFolders[0]!);
    await loading;
    expect(store.current().inventory.localFolders).toEqual([
      fixture.localFolders[0]
    ]);
    expect(store.current().error).toBeNull();
  });

  it("reports reading until the latest inventory read finishes, silent reads included", async () => {
    const fixture = createProjectSourceFixture();
    const reads: Array<(groups: typeof fixture.groups) => void> = [];
    const store = new PersonalMemoryStore(
      api({
        listProjects: () =>
          new Promise<typeof fixture.groups>((resolve) => {
            reads.push(resolve);
          })
      })
    );
    expect(store.current().reading ?? false).toBe(false);
    const first = store.loadProjects({ silent: true });
    expect(store.current().reading).toBe(true);
    // A newer background read supersedes the first one.
    const second = store.loadProjects({ silent: true });
    reads[0]!(fixture.groups);
    await first;
    expect(store.current().reading).toBe(true);
    reads[1]!(fixture.groups);
    await second;
    expect(store.current().reading).toBe(false);
  });

  it("retains the Project catalog when native first-launch preparation is rejected", async () => {
    const fixture = createProjectSourceFixture();
    const store = new PersonalMemoryStore(
      api({
        listProjects: async () => fixture.groups,
        listProjectMetadata: async () => fixture.metadata,
        listLocalFolders: async () => [],
        prepareLocalFolder: vi.fn(async () => {
          throw new Error("Folder replaced");
        })
      })
    );
    await store.loadProjects();
    expect(
      store.current().inventory.projects.map((project) => project.id)
    ).toContain(fixture.projectId);
    expect(store.current().inventory.localFolders).toEqual([]);
    expect(store.current().error).toBeNull();
  });

  it("publishes a created Project immediately and supersedes older inventory reads", async () => {
    const fixture = createProjectSourceFixture();
    const reads: Array<(groups: typeof fixture.groups) => void> = [];
    const store = new PersonalMemoryStore(
      api({
        listProjects: () =>
          new Promise<typeof fixture.groups>((resolve) => reads.push(resolve))
      })
    );
    const staleRead = store.loadProjects({ silent: true });
    store.addCreatedProject(fixture.project.namedProject!);
    expect(store.current().inventory.projects[0]?.id).toBe(fixture.projectId);
    expect(
      store.current().projectsById.get(fixture.projectId)?.threads
    ).toEqual([]);
    reads[0]!([]);
    await staleRead;
    expect(store.current().projectOrder).toContain(fixture.projectId);
    reads[1]!(fixture.groups);
    await vi.waitFor(() => {
      expect(store.current().reading).toBe(false);
      expect(
        store.current().projectsById.get(fixture.projectId)?.threads
      ).toHaveLength(fixture.project.threads.length);
    });
  });

  it("removes a deleted Project immediately and ignores an older inventory read", async () => {
    const fixture = createProjectSourceFixture();
    const reads: Array<(groups: typeof fixture.groups) => void> = [];
    const listProjects = vi
      .fn<PersonalDesktopApi["listProjects"]>()
      .mockResolvedValueOnce(fixture.groups)
      .mockImplementation(() => new Promise((resolve) => reads.push(resolve)));
    const store = new PersonalMemoryStore(api({ listProjects }));
    const before = await store.loadProjects();
    const staleRead = store.loadProjects({ silent: true });
    const refresh = store.removeDeletedProject(fixture.projectId);

    expect(store.current().projectsById.has(fixture.projectId)).toBe(false);
    expect(store.current().projectOrder).not.toContain(fixture.projectId);
    expect(store.current().inventory.projects).toEqual([]);
    expect(store.current().inventory.gitSources).toBe(
      before.inventory.gitSources
    );
    expect(store.current().inventory.folders).toBe(before.inventory.folders);
    const memberKey = personalMemoryThreadKey(fixture.project.threads[0]!);
    expect(before.threadsByKey.has(memberKey)).toBe(true);
    expect(store.current().threadsByKey.has(memberKey)).toBe(false);

    reads[0]!(fixture.groups);
    await staleRead;
    expect(store.current().projectOrder).not.toContain(fixture.projectId);
    expect(store.current().reading).toBe(true);
    reads[1]!(fixture.groups.filter(({ id }) => id !== fixture.projectId));
    await refresh;
    expect(store.current().projectOrder).not.toContain(fixture.projectId);
    expect(store.current().reading).toBe(false);
  });

  it("prepares eligible native Folders beside an unresolved checkout", async () => {
    const fixture = createProjectSourceFixture();
    const prepareLocalFolder = vi.fn(async () => fixture.localFolders[0]!);
    const unresolved: PersonalDesktopProjectMetadata = {
      ...fixture.metadata[0]!,
      localProjectId: `lp_${"1".repeat(32)}`,
      path: { cwd: "/checkout", projectRoot: "/checkout" },
      repository: {
        kind: "unresolved",
        key: null,
        root: "/checkout",
        branch: "main",
        reason: "selection_missing",
        checkoutId: "checkout_unresolved",
        originatingDeviceId: "device_one",
        selectedRemote: "missing",
        anchorDisplay: null
      }
    };
    const store = new PersonalMemoryStore(
      api({
        listProjects: async () => fixture.groups,
        listProjectMetadata: async () => [unresolved, ...fixture.metadata],
        listLocalFolders: async () => [],
        prepareLocalFolder
      })
    );
    await store.loadProjects();
    expect(prepareLocalFolder).toHaveBeenCalledTimes(1);
    expect(prepareLocalFolder).toHaveBeenCalledWith({
      localProjectId: "lp_fixture_local"
    });
    expect(store.current().error).toBeNull();
  });

  it("publishes named Projects while source enumeration and native enrichment remain pending", async () => {
    const fixture = createProjectSourceFixture();
    let finishInventory!: (projects: PersonalDesktopProject[]) => void;
    let finishMetadata!: (metadata: PersonalDesktopProjectMetadata[]) => void;
    let finishStatus!: (status: { reconciliationPending: boolean }) => void;
    const full = new Promise<PersonalDesktopProject[]>((resolve) => {
      finishInventory = resolve;
    });
    const metadata = new Promise<PersonalDesktopProjectMetadata[]>(
      (resolve) => {
        finishMetadata = resolve;
      }
    );
    const status = new Promise<{ reconciliationPending: boolean }>(
      (resolve) => {
        finishStatus = resolve;
      }
    );
    const initial = fixture.groups.filter((group) => group.namedProject);
    const initialRead = vi.fn(async () => initial);
    const metadataRead = vi.fn(() => metadata);
    const store = new PersonalMemoryStore(
      api({
        listProjects: () => full,
        listNamedProjects: initialRead,
        listProjectMetadata: metadataRead,
        listLocalFolders: async () => fixture.localFolders,
        projectStatus: () => status
      })
    );
    const read = store.loadProjects();
    await vi.waitFor(() =>
      expect(store.current().inventory.projects.map((p) => p.id)).toEqual([
        fixture.projectId
      ])
    );
    expect(store.current().loading).toBe(true);
    expect(store.current().inventory.gitSources).toHaveLength(0);
    expect(metadataRead).toHaveBeenCalledOnce();
    finishMetadata(fixture.metadata);
    finishStatus({ reconciliationPending: false });
    await vi.waitFor(() =>
      expect(store.current().inventory.localFolders).toEqual(
        fixture.localFolders
      )
    );
    expect(store.current().inventory.projects).toHaveLength(1);
    finishInventory(fixture.groups);
    const complete = await read;
    expect(complete.loading).toBe(false);
    expect(complete.inventory.gitSources).toHaveLength(2);
    expect(complete.inventory.folders).toHaveLength(3);
    expect(complete.inventory.projects[0]?.threads).toHaveLength(4);
    await store.loadProjects();
    expect(initialRead).toHaveBeenCalledOnce();
  });

  it("does not let a late initial Project response overwrite a complete inventory", async () => {
    const fixture = createProjectSourceFixture();
    let finishInitial!: (projects: PersonalDesktopProject[]) => void;
    const initial = new Promise<PersonalDesktopProject[]>((resolve) => {
      finishInitial = resolve;
    });
    const store = new PersonalMemoryStore(
      api({
        listProjects: async () => fixture.groups,
        listNamedProjects: () => initial
      })
    );
    await store.loadProjects();
    const complete = store.current();
    finishInitial([]);
    await initial;
    await Promise.resolve();
    expect(store.current()).toBe(complete);
    expect(complete.inventory.gitSources).toHaveLength(2);
  });

  it("retains the named inventory when source browsing fails, and falls back to the complete read if the initial read fails", async () => {
    const fixture = createProjectSourceFixture();
    const initial = fixture.groups.filter((group) => group.namedProject);
    const store = new PersonalMemoryStore(
      api({
        listProjects: async () => {
          throw new Error("Source enumeration failed");
        },
        listNamedProjects: async () => initial
      })
    );
    const failed = await store.loadProjects();
    expect(failed.inventory.projects[0]?.id).toBe(fixture.projectId);
    expect(failed.loading).toBe(false);
    expect(failed.error).toBe("Source enumeration failed");
    const fallback = new PersonalMemoryStore(
      api({
        listProjects: async () => fixture.groups,
        listNamedProjects: async () => {
          throw new Error("Initial read failed");
        }
      })
    );
    expect((await fallback.loadProjects()).inventory.projects[0]?.id).toBe(
      fixture.projectId
    );
    expect(fallback.current().error).toBeNull();
  });

  it("ignores startup responses superseded by a newer inventory load", async () => {
    const fixture = createProjectSourceFixture();
    let finishOld!: (projects: PersonalDesktopProject[]) => void;
    let finishOldInitial!: (projects: PersonalDesktopProject[]) => void;
    const old = new Promise<PersonalDesktopProject[]>((resolve) => {
      finishOld = resolve;
    });
    const oldInitial = new Promise<PersonalDesktopProject[]>((resolve) => {
      finishOldInitial = resolve;
    });
    const store = new PersonalMemoryStore(
      api({
        listProjects: vi
          .fn()
          .mockReturnValueOnce(old)
          .mockResolvedValueOnce(fixture.groups),
        listNamedProjects: vi
          .fn()
          .mockReturnValueOnce(oldInitial)
          .mockResolvedValueOnce(
            fixture.groups.filter((group) => group.namedProject)
          )
      })
    );
    const pending = store.loadProjects();
    await store.loadProjects();
    const current = store.current();
    finishOldInitial([]);
    finishOld([]);
    await pending;
    expect(store.current()).toBe(current);
  });

  it("merges local Project metadata into the rendered Project index", async () => {
    // Only a shared repository identity links local metadata to a graph Project.
    const repository: RepositoryIdentity = {
      kind: "portable_repository",
      key: "gr_koed",
      root: "/tmp/project",
      branch: "main",
      reason: "origin",
      checkoutId: "checkout_koed",
      originatingDeviceId: "fixture_device",
      selectedRemote: "origin",
      anchorDisplay: "github.com/koed-labs/koed"
    };
    const source = { ...project([thread(1)]), repository };
    const metadata: PersonalDesktopProjectMetadata = {
      schemaVersion: 1,
      discoveredAt: "2026-07-22T00:00:00.000Z",
      lastSeenAt: "2026-07-23T00:00:00.000Z",
      localProjectId: "local-project",
      displayName: "Koed",
      repository,
      path: { cwd: "/tmp/project", projectRoot: "/tmp/project" },
      git: {
        branch: "main",
        isWorktree: false,
        remotes: [{ display: "github.com/koed-labs/koed" }]
      }
    };
    const store = new PersonalMemoryStore(
      api({
        listProjects: vi.fn(async () => {
          await Promise.resolve();
          return [source];
        }),
        listProjectMetadata: vi.fn(async () => {
          return [metadata];
        })
      })
    );

    const snapshot = await store.loadProjects();

    expect(
      snapshot.projectsById.get(repositoryScopeId(repository))
    ).toMatchObject({
      name: "Koed",
      remoteDisplay: "github.com/koed-labs/koed",
      branch: "main"
    });
  });

  it("renders graph Projects when optional local metadata is unavailable", async () => {
    const source = project([thread(1)]);
    const store = new PersonalMemoryStore(
      api({
        listProjects: vi.fn(async () => [source]),
        listProjectMetadata: vi.fn(async () => {
          throw new Error("projects.json is unreadable");
        })
      })
    );

    const snapshot = await store.loadProjects();

    expect(snapshot.error).toBeNull();
    expect(snapshot.projectsById.get(source.id)).toMatchObject(source);
  });

  it("normalizes project shells and preserves unchanged project references", async () => {
    const threads = [thread(1), thread(2)];
    const source = project(threads);
    const bridge = api({ listProjects: vi.fn(async () => [source]) });
    const store = new PersonalMemoryStore(bridge);
    const first = await store.loadProjects();
    const firstProject = first.projectsById.get(source.id);
    const second = await store.loadProjects();

    expect(second.projectsById.get(source.id)).toBe(firstProject);
    expect(second.threadsByKey.size).toBe(2);
  });

  it("keeps a newly established managed Conversation in project navigation", async () => {
    const original = thread(1);
    const store = new PersonalMemoryStore(
      api({ listProjects: vi.fn(async () => [project([original])]) })
    );
    await store.loadProjects();
    const managed = {
      ...thread(2),
      sessionId: "00000000-0000-4000-8000-000000000002",
      latestAt: "2026-07-23T00:01:00.000Z"
    };

    store.upsertThread(managed);

    expect(store.current().projectsById.get("project")?.threads).toEqual([
      managed,
      original
    ]);
    expect(
      store.current().threadsByKey.get(personalMemoryThreadKey(managed))
    ).toBe(managed);
  });

  it("loads a warm head once and pages older events without duplicates", async () => {
    const selected = thread(1);
    const loadEventPage = vi
      .fn<PersonalDesktopApi["loadEventPage"]>()
      .mockResolvedValueOnce([event(50), event(51)])
      .mockResolvedValueOnce([event(49), event(50)]);
    const store = new PersonalMemoryStore(api({ loadEventPage }));

    const first = await store.loadInitial(selected);
    const warm = await store.loadInitial(selected);
    expect(warm).toBe(first);
    expect(loadEventPage).toHaveBeenCalledTimes(1);

    const paged = await store.loadOlder(selected);
    expect(paged.events.map(({ sourceSequence }) => sourceSequence)).toEqual([
      49, 50, 51
    ]);
    expect(paged.hasOlder).toBe(false);
  });

  it("shows the cached Conversation immediately and refreshes it when selected again", async () => {
    const first = { ...thread(1), eventCount: 1 };
    const other = { ...thread(2), eventCount: 1 };
    let inventory = [first, other];
    let finishUpdate!: (events: PersonalDesktopConversationEvent[]) => void;
    const update = new Promise<PersonalDesktopConversationEvent[]>(
      (resolve) => {
        finishUpdate = resolve;
      }
    );
    const loadEventPage = vi
      .fn<PersonalDesktopApi["loadEventPage"]>(() => update)
      .mockResolvedValueOnce([event(1)])
      .mockResolvedValueOnce([event(10)]);
    const store = new PersonalMemoryStore(
      api({
        loadEventPage,
        listProjects: async () => [project(inventory)]
      })
    );

    await store.loadProjects();
    await store.loadInitial(first);
    await store.loadInitial(other);
    const updated = { ...first, eventCount: 2, latestAt: event(2).timestamp };
    inventory = [updated, other];
    await store.loadProjects({ silent: true, revalidateThread: other });
    expect(loadEventPage).toHaveBeenCalledTimes(2);

    store.revalidateSelected(updated);
    await store.loadInitial(updated);
    expect(store.detail(updated)?.events).toEqual([event(1)]);
    await vi.waitFor(() => expect(loadEventPage).toHaveBeenCalledTimes(3));
    finishUpdate([event(1), event(2)]);
    await vi.waitFor(() =>
      expect(store.detail(updated)?.events).toEqual([event(1), event(2)])
    );

    store.revalidateSelected(updated);
    await store.loadInitial(updated);
    expect(loadEventPage).toHaveBeenCalledTimes(3);
  });

  it("revalidates a selected Conversation after in-flight pagination finishes", async () => {
    const selected = { ...thread(1), eventCount: 3 };
    const updated = {
      ...selected,
      eventCount: 4,
      latestAt: event(4).timestamp
    };
    let finishOlder!: (events: PersonalDesktopConversationEvent[]) => void;
    const older = new Promise<PersonalDesktopConversationEvent[]>((resolve) => {
      finishOlder = resolve;
    });
    const loadEventPage = vi.fn<PersonalDesktopApi["loadEventPage"]>(
      (input) => {
        personalDesktopEventPageInputSchema.parse(input);
        if (input.cursor) return older;
        return Promise.resolve([event(4), event(3), event(2), event(1)]);
      }
    );
    loadEventPage.mockResolvedValueOnce([event(3)]);
    const store = new PersonalMemoryStore(
      api({
        loadEventPage,
        listProjects: vi.fn(async () => [project([updated])])
      })
    );
    await store.loadInitial(selected);
    const page = store.loadOlder(selected);
    await store.loadProjects({ silent: true, revalidateThread: selected });
    expect(loadEventPage).toHaveBeenCalledTimes(2);
    expect(store.detail(selected)?.events).toEqual([event(3)]);

    finishOlder([event(1), event(2)]);
    await page;
    await vi.waitFor(() =>
      expect(store.detail(selected)?.events).toEqual([
        event(1),
        event(2),
        event(3),
        event(4)
      ])
    );
    expect(loadEventPage).toHaveBeenCalledTimes(3);
    expect(store.detail(selected)?.hasOlder).toBe(false);
  });

  it.each(["invalidate", "backfill"])(
    "discards unverified older pages after a missed %s and reloads them from the fresh cursor",
    async (change) => {
      const initial = Array.from({ length: 600 }, (_, index) =>
        event(index + 1)
      );
      const backfill = {
        ...event(1_000),
        timestamp: initial[49]!.timestamp.replace(".000Z", ".500Z")
      };
      let visible = initial;
      const currentThread = () => ({
        ...thread(1),
        eventCount: visible.length,
        // The inventory excludes invalidated rows before counting them.
        latestAt: visible.at(-1)!.timestamp
      });
      const loadEventPage = vi.fn<PersonalDesktopApi["loadEventPage"]>(
        async ({ cursor, limit }) =>
          visible
            .filter(({ timestamp }) => !cursor || timestamp < cursor.timestamp)
            .slice(-limit)
      );
      const store = new PersonalMemoryStore(
        api({
          loadEventPage,
          listProjects: async () => [project([currentThread()])]
        })
      );

      await store.loadProjects();
      await store.loadInitial(currentThread());
      await store.loadOlder(currentThread());
      await store.loadOlder(currentThread());
      expect(store.detail(currentThread())?.events).toHaveLength(600);

      visible =
        change === "invalidate"
          ? [
              ...initial.filter(({ id }) => id !== initial[49]!.id),
              event(601),
              event(602)
            ]
          : [...initial.slice(0, 50), backfill, ...initial.slice(50)];
      await store.loadProjects({
        silent: true,
        revalidateThread: currentThread()
      });
      await vi.waitFor(() =>
        expect(store.detail(currentThread())?.events).toEqual(
          visible.slice(-500)
        )
      );
      expect(store.detail(currentThread())?.hasOlder).toBe(true);

      await store.loadOlder(currentThread());
      expect(loadEventPage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          cursor: expect.objectContaining({ id: visible.at(-500)!.id })
        })
      );
      expect(store.detail(currentThread())?.events).toEqual(visible);
      expect(store.detail(currentThread())?.hasOlder).toBe(false);
    }
  );

  it("bounds and concurrency-limits prewarming", async () => {
    const resolvers: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    const loadEventPage = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => resolvers.push(resolve));
      active -= 1;
      return [];
    });
    const store = new PersonalMemoryStore(api({ loadEventPage }));
    store.prewarm(
      Array.from({ length: personalMemoryPrewarmLimit + 5 }, (_, index) =>
        thread(index)
      )
    );
    await vi.waitFor(() =>
      expect(loadEventPage).toHaveBeenCalledTimes(
        personalMemoryPrewarmConcurrency
      )
    );
    while (loadEventPage.mock.calls.length < personalMemoryPrewarmLimit) {
      while (resolvers.length > 0) resolvers.shift()!();
      const expected = Math.min(
        personalMemoryPrewarmLimit,
        loadEventPage.mock.calls.length + personalMemoryPrewarmConcurrency
      );
      await vi.waitFor(() =>
        expect(loadEventPage.mock.calls.length).toBeGreaterThanOrEqual(expected)
      );
    }
    while (resolvers.length > 0) resolvers.shift()!();
    await vi.waitFor(() => expect(active).toBe(0));
    expect(maxActive).toBe(personalMemoryPrewarmConcurrency);
  });

  it("purges protected detail and keeps the cache bounded", async () => {
    const loadEventPage = vi.fn(async () => []);
    const store = new PersonalMemoryStore(api({ loadEventPage }));
    for (let index = 0; index < personalMemoryCacheLimit + 8; index += 1) {
      await store.loadInitial(thread(index));
    }
    const retained = Array.from(
      { length: personalMemoryCacheLimit + 8 },
      (_, index) => store.detail(thread(index))
    ).filter(Boolean);
    expect(retained.length).toBeLessThanOrEqual(personalMemoryCacheLimit);

    store.purge(({ thread: cached }) => cached.projectId === "project");
    expect(store.detail(thread(personalMemoryCacheLimit + 7))).toBeNull();
  });

  it("refreshes an open Conversation grouped under a Git Anchor when its capture folder changes", async () => {
    let onChange: ((change: PersonalDesktopChange) => void) | undefined;
    const repository = "repository:anchor";
    // Inventory groups the capture by Git Anchor, but change notices still
    // name the capture folder and the AI Client's own thread ID.
    const grouped: PersonalDesktopProjectThread = {
      ...thread(1, repository),
      id: "inventory-thread",
      sourceThreadId: "client-thread",
      sourceProject: { id: repository, name: "koed", path: null },
      projectPath: null,
      capturedCwd: "/work/koed"
    };
    const loadEventPage = vi
      .fn<PersonalDesktopApi["loadEventPage"]>()
      .mockResolvedValueOnce([event(1)])
      .mockResolvedValue([event(2)]);
    const store = new PersonalMemoryStore(
      api({
        listProjects: vi.fn(async () => [
          { ...project([grouped]), id: repository }
        ]),
        loadEventPage,
        subscribe: vi.fn((listener) => {
          onChange = listener;
          return () => undefined;
        })
      })
    );
    await store.loadProjects();
    await store.loadInitial(grouped);

    onChange?.({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "conversation_events_changed",
      eventRefs: [
        {
          id: "00000000-0000-4000-8000-000000000100",
          projectId: "/work/koed",
          sourceTable: "messages",
          threadId: "client-thread"
        }
      ]
    });

    await vi.waitFor(() => expect(loadEventPage).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(store.detail(grouped)?.events.map(({ id }) => id)).toContain(
        event(2).id
      )
    );
  });

  it("refreshes the affected conversation and its navigation summary", async () => {
    let onChange: ((change: PersonalDesktopChange) => void) | undefined;
    const initialThread = thread(1);
    const updatedThread = {
      ...initialThread,
      eventCount: 101,
      latestAt: "2026-07-23T00:01:00.000Z"
    };
    const listProjects = vi
      .fn<PersonalDesktopApi["listProjects"]>()
      .mockResolvedValueOnce([project([initialThread])])
      .mockResolvedValue([project([updatedThread])]);
    const loadEventPage = vi
      .fn<PersonalDesktopApi["loadEventPage"]>()
      .mockResolvedValueOnce([event(1)])
      .mockResolvedValue([event(2)]);
    const bridge = api({
      listProjects,
      loadEventPage,
      subscribe: vi.fn((listener) => {
        onChange = listener;
        return () => undefined;
      })
    });
    const store = new PersonalMemoryStore(bridge);
    await store.loadProjects();
    await store.loadInitial(initialThread);
    expect(store.detail(initialThread)).not.toBeNull();

    const change: PersonalDesktopChange = {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "conversation_events_changed",
      eventRefs: [
        {
          id: "00000000-0000-4000-8000-000000000100",
          projectId: initialThread.projectId,
          sourceTable: "messages",
          threadId: initialThread.id
        }
      ]
    };
    onChange?.(change);
    onChange?.({
      ...change,
      eventRefs: [
        {
          id: "00000000-0000-4000-8000-000000000101",
          projectId: initialThread.projectId,
          sourceTable: "messages",
          threadId: initialThread.id
        }
      ]
    });

    await vi.waitFor(() => expect(listProjects).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(loadEventPage).toHaveBeenCalledTimes(2));
    expect(
      store.current().threadsByKey.get(personalMemoryThreadKey(initialThread))
    ).toMatchObject({
      eventCount: updatedThread.eventCount,
      latestAt: updatedThread.latestAt
    });
    expect(
      store
        .detail(updatedThread)
        ?.events.map(({ sourceSequence }) => sourceSequence)
    ).toEqual([1, 2]);
  });

  it("removes a changed cached event omitted from the authoritative refresh", async () => {
    let onChange: ((change: PersonalDesktopChange) => void) | undefined;
    const selected = thread(1);
    const updated = {
      ...selected,
      eventCount: 2,
      invalidatedCount: 1
    };
    const loadEventPage = vi
      .fn<PersonalDesktopApi["loadEventPage"]>()
      .mockResolvedValueOnce([event(1), event(2)])
      .mockResolvedValueOnce([event(2), event(3)])
      .mockResolvedValueOnce([]);
    const bridge = api({
      listProjects: vi
        .fn<PersonalDesktopApi["listProjects"]>()
        .mockResolvedValueOnce([project([selected])])
        .mockResolvedValue([project([updated])]),
      loadEventPage,
      subscribe: vi.fn((listener) => {
        onChange = listener;
        return () => undefined;
      })
    });
    const store = new PersonalMemoryStore(bridge);
    await store.loadProjects();
    await store.loadInitial(selected);

    onChange?.({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "conversation_events_changed",
      eventRefs: [
        {
          id: event(1).id,
          projectId: selected.projectId,
          sourceTable: "messages",
          threadId: selected.id
        }
      ]
    });

    await vi.waitFor(() =>
      expect(
        store
          .detail(updated)
          ?.events.map(({ sourceSequence }) => sourceSequence)
      ).toEqual([2, 3])
    );
    expect(loadEventPage).toHaveBeenLastCalledWith({
      projectId: selected.projectId,
      threadId: selected.id,
      limit: 500,
      eventIds: [event(1).id]
    });
  });

  it("reconciles a valid changed event outside the refreshed head", async () => {
    let onChange: ((change: PersonalDesktopChange) => void) | undefined;
    const selected = thread(1);
    const changedOlder = {
      ...event(1),
      content: "Updated older event",
      contentPreview: "Updated older event"
    };
    const loadEventPage = vi
      .fn<PersonalDesktopApi["loadEventPage"]>()
      .mockResolvedValueOnce([event(50), event(51)])
      .mockResolvedValueOnce([event(1), event(2)])
      .mockResolvedValueOnce([changedOlder]);
    const bridge = api({
      listProjects: vi.fn(async () => [project([selected])]),
      loadEventPage,
      subscribe: vi.fn((listener) => {
        onChange = listener;
        return () => undefined;
      })
    });
    const store = new PersonalMemoryStore(bridge);
    await store.loadProjects();
    await store.loadInitial(selected);
    await store.loadOlder(selected);

    onChange?.({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "conversation_events_changed",
      eventRefs: [
        {
          id: changedOlder.id,
          projectId: selected.projectId,
          sourceTable: "messages",
          threadId: selected.id
        }
      ]
    });

    await vi.waitFor(() =>
      expect(
        store.detail(selected)?.events.find(({ id }) => id === changedOlder.id)
      ).toMatchObject({ content: "Updated older event" })
    );
    expect(loadEventPage).toHaveBeenLastCalledWith({
      projectId: selected.projectId,
      threadId: selected.id,
      limit: 500,
      eventIds: [changedOlder.id]
    });
  });

  it("keeps visible events mounted while refreshing the live head", async () => {
    let onChange: ((change: PersonalDesktopChange) => void) | undefined;
    let resolveRefresh:
      | ((events: PersonalDesktopConversationEvent[]) => void)
      | undefined;
    const selected = thread(1);
    const updated = { ...selected, eventCount: 101 };
    const loadEventPage = vi
      .fn<PersonalDesktopApi["loadEventPage"]>()
      .mockResolvedValueOnce([event(1)])
      .mockImplementationOnce(
        () =>
          new Promise<PersonalDesktopConversationEvent[]>((resolve) => {
            resolveRefresh = resolve;
          })
      );
    const bridge = api({
      listProjects: vi
        .fn<PersonalDesktopApi["listProjects"]>()
        .mockResolvedValueOnce([project([selected])])
        .mockResolvedValue([project([updated])]),
      loadEventPage,
      subscribe: vi.fn((listener) => {
        onChange = listener;
        return () => undefined;
      })
    });
    const store = new PersonalMemoryStore(bridge);
    await store.loadProjects();
    await store.loadInitial(selected);
    const observedEventCounts: number[] = [];
    const unsubscribe = store.subscribe(() => {
      observedEventCounts.push(store.detail(updated)?.events.length ?? 0);
    });

    onChange?.({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "conversation_events_changed",
      eventRefs: [
        {
          id: "00000000-0000-4000-8000-000000000100",
          projectId: selected.projectId,
          sourceTable: "messages",
          threadId: selected.id
        }
      ]
    });

    await vi.waitFor(() => expect(loadEventPage).toHaveBeenCalledTimes(2));
    expect(store.detail(updated)).toMatchObject({
      status: "ready",
      events: [expect.objectContaining({ sourceSequence: 1 })]
    });
    expect(observedEventCounts.every((count) => count > 0)).toBe(true);

    resolveRefresh?.([event(2)]);
    await vi.waitFor(() =>
      expect(
        store
          .detail(updated)
          ?.events.map(({ sourceSequence }) => sourceSequence)
      ).toEqual([1, 2])
    );
    expect(observedEventCounts.every((count) => count > 0)).toBe(true);
    unsubscribe();
  });

  it("preserves paged history when an older-page request wins a live-refresh race", async () => {
    let onChange: ((change: PersonalDesktopChange) => void) | undefined;
    let resolveRefresh:
      | ((events: PersonalDesktopConversationEvent[]) => void)
      | undefined;
    const selected = thread(1);
    const updated = { ...selected, eventCount: 102 };
    const loadEventPage = vi
      .fn<PersonalDesktopApi["loadEventPage"]>()
      .mockResolvedValueOnce([event(50), event(51)])
      .mockImplementationOnce(
        () =>
          new Promise<PersonalDesktopConversationEvent[]>((resolve) => {
            resolveRefresh = resolve;
          })
      )
      .mockResolvedValueOnce([event(49), event(50)]);
    const bridge = api({
      listProjects: vi
        .fn<PersonalDesktopApi["listProjects"]>()
        .mockResolvedValueOnce([project([selected])])
        .mockResolvedValue([project([updated])]),
      loadEventPage,
      subscribe: vi.fn((listener) => {
        onChange = listener;
        return () => undefined;
      })
    });
    const store = new PersonalMemoryStore(bridge);
    await store.loadProjects();
    await store.loadInitial(selected);

    onChange?.({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "conversation_events_changed",
      eventRefs: [
        {
          id: "00000000-0000-4000-8000-000000000052",
          projectId: selected.projectId,
          sourceTable: "messages",
          threadId: selected.id
        }
      ]
    });
    await vi.waitFor(() => expect(loadEventPage).toHaveBeenCalledTimes(2));

    const older = store.loadOlder(updated);
    await older;
    expect(store.detail(updated)).toMatchObject({ status: "ready" });
    expect(
      store.detail(updated)?.events.map(({ sourceSequence }) => sourceSequence)
    ).toEqual([49, 50, 51]);

    resolveRefresh?.([event(51), event(52)]);
    await vi.waitFor(() =>
      expect(
        store
          .detail(updated)
          ?.events.map(({ sourceSequence }) => sourceSequence)
      ).toEqual([49, 50, 51, 52])
    );
  });

  it("keeps pagination loading until it wins a live-refresh race", async () => {
    let onChange: ((change: PersonalDesktopChange) => void) | undefined;
    let resolveRefresh:
      | ((events: PersonalDesktopConversationEvent[]) => void)
      | undefined;
    let resolveOlder:
      | ((events: PersonalDesktopConversationEvent[]) => void)
      | undefined;
    const selected = thread(1);
    const updated = { ...selected, eventCount: 102 };
    const loadEventPage = vi
      .fn<PersonalDesktopApi["loadEventPage"]>()
      .mockResolvedValueOnce([event(50), event(51)])
      .mockImplementationOnce(
        () =>
          new Promise<PersonalDesktopConversationEvent[]>((resolve) => {
            resolveRefresh = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<PersonalDesktopConversationEvent[]>((resolve) => {
            resolveOlder = resolve;
          })
      );
    const bridge = api({
      listProjects: vi
        .fn<PersonalDesktopApi["listProjects"]>()
        .mockResolvedValueOnce([project([selected])])
        .mockResolvedValue([project([updated])]),
      loadEventPage,
      subscribe: vi.fn((listener) => {
        onChange = listener;
        return () => undefined;
      })
    });
    const store = new PersonalMemoryStore(bridge);
    await store.loadProjects();
    await store.loadInitial(selected);

    onChange?.({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "conversation_events_changed",
      eventRefs: [
        {
          id: "00000000-0000-4000-8000-000000000052",
          projectId: selected.projectId,
          sourceTable: "messages",
          threadId: selected.id
        }
      ]
    });
    await vi.waitFor(() => expect(loadEventPage).toHaveBeenCalledTimes(2));
    const older = store.loadOlder(updated);
    await vi.waitFor(() => expect(loadEventPage).toHaveBeenCalledTimes(3));

    resolveRefresh?.([event(51), event(52)]);
    await vi.waitFor(() =>
      expect(store.detail(updated)).toMatchObject({
        status: "loading",
        events: [
          expect.objectContaining({ sourceSequence: 50 }),
          expect.objectContaining({ sourceSequence: 51 }),
          expect.objectContaining({ sourceSequence: 52 })
        ]
      })
    );

    resolveOlder?.([event(49), event(50)]);
    await older;
    expect(store.detail(updated)).toMatchObject({ status: "ready" });
    expect(
      store.detail(updated)?.events.map(({ sourceSequence }) => sourceSequence)
    ).toEqual([49, 50, 51, 52]);
  });

  it("retains and retries a failed live-detail refresh", async () => {
    let onChange: ((change: PersonalDesktopChange) => void) | undefined;
    const selected = thread(1);
    const updated = { ...selected, eventCount: 101 };
    const loadEventPage = vi
      .fn<PersonalDesktopApi["loadEventPage"]>()
      .mockResolvedValueOnce([event(1)])
      .mockRejectedValueOnce(new Error("temporary refresh failure"))
      .mockResolvedValueOnce([event(2)]);
    const bridge = api({
      listProjects: vi
        .fn<PersonalDesktopApi["listProjects"]>()
        .mockResolvedValueOnce([project([selected])])
        .mockResolvedValue([project([updated])]),
      loadEventPage,
      subscribe: vi.fn((listener) => {
        onChange = listener;
        return () => undefined;
      })
    });
    const store = new PersonalMemoryStore(bridge, 0);
    await store.loadProjects();
    await store.loadInitial(selected);

    onChange?.({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "conversation_events_changed",
      eventRefs: [
        {
          id: "00000000-0000-4000-8000-000000000100",
          projectId: selected.projectId,
          sourceTable: "messages",
          threadId: selected.id
        }
      ]
    });

    await vi.waitFor(() => expect(loadEventPage).toHaveBeenCalledTimes(3));
    await vi.waitFor(() =>
      expect(store.detail(updated)).toMatchObject({
        status: "ready",
        error: null,
        events: [
          expect.objectContaining({ sourceSequence: 1 }),
          expect.objectContaining({ sourceSequence: 2 })
        ]
      })
    );
  });

  it("does not retry live detail requests after unsubscribing", async () => {
    let onChange!: (change: PersonalDesktopChange) => void;
    let failRefresh!: (error: Error) => void;
    const selected = thread(1);
    const loadEventPage = vi
      .fn<PersonalDesktopApi["loadEventPage"]>()
      .mockResolvedValueOnce([event(1)])
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            failRefresh = reject;
          })
      )
      .mockResolvedValue([event(2)]);
    const bridge = api({
      listProjects: async () => [project([selected])],
      loadEventPage,
      subscribe: (listener) => {
        onChange = listener;
        return () => undefined;
      }
    });
    const store = new PersonalMemoryStore(bridge, 0, {
      subscribeToChanges: false
    });
    const unsubscribe = store.subscribeToChanges();
    await store.loadProjects();
    await store.loadInitial(selected);
    onChange({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "conversation_events_changed",
      eventRefs: [
        {
          id: "00000000-0000-4000-8000-000000000100",
          projectId: selected.projectId,
          sourceTable: "messages",
          threadId: selected.id
        }
      ]
    });
    await vi.waitFor(() => expect(loadEventPage).toHaveBeenCalledTimes(2));
    vi.useFakeTimers();
    try {
      unsubscribe();
      failRefresh(new Error("temporary refresh failure"));
      await vi.runAllTimersAsync();
      expect(loadEventPage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes again when a live change arrives during a detail request", async () => {
    let onChange: ((change: PersonalDesktopChange) => void) | undefined;
    const deferred: {
      resolve?: (events: PersonalDesktopConversationEvent[]) => void;
    } = {};
    const selected = thread(1);
    const updated = { ...selected, eventCount: 101 };
    const loadEventPage = vi
      .fn<PersonalDesktopApi["loadEventPage"]>()
      .mockImplementationOnce(
        () =>
          new Promise<PersonalDesktopConversationEvent[]>((resolve) => {
            deferred.resolve = resolve;
          })
      )
      .mockResolvedValueOnce([event(2)]);
    const bridge = api({
      listProjects: vi
        .fn<PersonalDesktopApi["listProjects"]>()
        .mockResolvedValueOnce([project([selected])])
        .mockResolvedValue([project([updated])]),
      loadEventPage,
      subscribe: vi.fn((listener) => {
        onChange = listener;
        return () => undefined;
      })
    });
    const store = new PersonalMemoryStore(bridge);
    await store.loadProjects();
    const initialLoad = store.loadInitial(selected);
    await vi.waitFor(() => expect(loadEventPage).toHaveBeenCalledTimes(1));

    onChange?.({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      type: "conversation_events_changed",
      eventRefs: [
        {
          id: "00000000-0000-4000-8000-000000000100",
          projectId: selected.projectId,
          sourceTable: "messages",
          threadId: selected.id
        }
      ]
    });
    deferred.resolve?.([event(1)]);
    await initialLoad;

    await vi.waitFor(() => expect(loadEventPage).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(
        store
          .detail(updated)
          ?.events.map(({ sourceSequence }) => sourceSequence)
      ).toEqual([1, 2])
    );
  });
});
