import {
  PERSONAL_DESKTOP_CONTRACT_VERSION,
  type PersonalDesktopResult
} from "@koed-labs/shared";
import { createProjectSourceFixture } from "../project-source-fixture.js";
import { describe, expect, it, vi } from "vitest";

import { createPersonalMemoryPreloadApi } from "./personal-memory-preload.js";
import {
  personalMemoryCommandChannel,
  personalMemoryEventChannel
} from "./protocol.js";

const success = (
  operation: PersonalDesktopResult["operation"],
  data: Record<string, unknown>
) => ({
  contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
  operation,
  ok: true,
  data
});

describe("Personal Memory preload bridge", () => {
  const events = () => ({
    on: vi.fn(),
    removeListener: vi.fn()
  });

  it("keeps recommendations opt-in and rejects source text or scope overrides", async () => {
    const projectId = "00000000-0000-4000-8000-000000000081",
      scope = "a".repeat(64);
    const data = {
      projectId,
      ownerUserId: projectId,
      state: "ready",
      cards: []
    };
    const invoke = vi.fn(async (): Promise<unknown> =>
      success("personal.recommendations", data)
    );
    expect(
      createPersonalMemoryPreloadApi(invoke, events()).recommendations
    ).toBeUndefined();
    const load = createPersonalMemoryPreloadApi(
      invoke,
      events(),
      true
    ).recommendations!;
    const action = { action: "feed", projectId } as const;
    await expect(load("bad", action)).rejects.toThrow();
    const forged = { ...action, ownerUserId: projectId };
    await expect(load(scope, forged)).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    await expect(load(scope, action)).resolves.toEqual(data);
    invoke.mockResolvedValueOnce(
      success("personal.recommendations", { ...data, text: "private" })
    );
    await expect(load(scope, action)).rejects.toThrow();
  });

  it("bounds live recall to a verified scope and rejects unexpected content", async () => {
    const data = {
      ownerUserId: "00000000-0000-4000-8000-000000000081",
      tasks: []
    };
    const invoke = vi.fn(async (): Promise<unknown> =>
      success("personal.recall.live", data)
    );
    const bridge = createPersonalMemoryPreloadApi(invoke, events());
    await expect(bridge.liveRecall!("invalid")).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    await expect(bridge.liveRecall!("a".repeat(64))).resolves.toEqual(data);
    invoke.mockResolvedValueOnce({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.recall.live",
      ok: false,
      error: {
        code: "request_failed",
        message: "Rate limited",
        retryable: true,
        retryAfterMs: 17_000
      }
    });
    await expect(bridge.liveRecall!("a".repeat(64))).resolves.toEqual({
      retryAfterMs: 17_000
    });
    invoke.mockResolvedValueOnce(
      success("personal.recall.live", { ...data, query: "private" })
    );
    await expect(bridge.liveRecall!("a".repeat(64))).rejects.toThrow();
  });

  it("prepares only a validated opaque native identity and rejects renderer paths", async () => {
    const folder = createProjectSourceFixture().localFolders[0]!;
    const invoke = vi.fn(async () =>
      success("personal.folders.local.prepare", { folder })
    );
    const bridge = createPersonalMemoryPreloadApi(invoke, events());
    await expect(
      bridge.prepareLocalFolder!({ localProjectId: "lp_fixture_local" })
    ).resolves.toEqual(folder);
    expect(invoke).toHaveBeenCalledWith(personalMemoryCommandChannel, {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.folders.local.prepare",
      input: { localProjectId: "lp_fixture_local" }
    });
    invoke.mockClear();
    await expect(
      bridge.prepareLocalFolder!({
        localProjectId: "lp_fixture_local",
        path: "/arbitrary"
      } as never)
    ).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("requires the expected Folder hint scope before IPC and sends no path", async () => {
    const session = "00000000-0000-4000-8000-000000000081";
    const expectedScopeKey = "a".repeat(64);
    const invoke = vi.fn(async () =>
      success("personal.folders.hints", { hints: [] })
    );
    const bridge = createPersonalMemoryPreloadApi(invoke, events());
    await expect(
      bridge.folderHints!({ sessionIds: [session], expectedScopeKey })
    ).resolves.toEqual([]);
    expect(invoke).toHaveBeenCalledWith(personalMemoryCommandChannel, {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.folders.hints",
      input: { sessionIds: [session], expectedScopeKey }
    });
    invoke.mockClear();
    for (const bad of [
      { sessionIds: [], expectedScopeKey },
      { sessionIds: [session] },
      { sessionIds: [session], expectedScopeKey: "bad" },
      { sessionIds: [session], expectedScopeKey, path: "/arbitrary" }
    ])
      await expect(bridge.folderHints!(bad as never)).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([{}, { expectedScopeKey: "a".repeat(64) }])(
    "forwards exact Folder hint confirmations to main with scope options %j",
    async (scope) => {
      const session = "00000000-0000-4000-8000-000000000081";
      const folder = {
        ownerUserId: "00000000-0000-4000-8000-000000000001",
        folderId: "folder-1",
        originatingDeploymentId: "deployment",
        originatingDeviceId: "device",
        originatingProfileId: "profile",
        directoryIncarnationId: "incarnation"
      };
      const input = {
        sessionId: session,
        kind: "worktree-parent",
        folder,
        ...scope
      } as const;
      const invoke = vi.fn(async () =>
        success("personal.folders.hints.confirm", { folder })
      );
      const bridge = createPersonalMemoryPreloadApi(invoke, events());
      await expect(bridge.confirmFolderHint!(input)).resolves.toEqual({
        folder
      });
      expect(invoke).toHaveBeenCalledWith(personalMemoryCommandChannel, {
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.folders.hints.confirm",
        input
      });
      invoke.mockClear();
      for (const bad of [
        { sessionId: session },
        { ...input, kind: "create" },
        { ...input, path: "/arbitrary" },
        { ...input, expectedScopeKey: "bad" }
      ])
        await expect(bridge.confirmFolderHint!(bad as never)).rejects.toThrow();
      expect(invoke).not.toHaveBeenCalled();
    }
  );

  it("validates Project sync reviews before IPC and rejects caller-supplied apply changes", async () => {
    const projectId = "00000000-0000-4000-8000-000000000081";
    const state = {
      project: {
        projectId,
        name: "Planning",
        version: 1,
        headRevisionId: "00000000-0000-4000-8000-000000000082",
        deletedAt: null,
        createdAt: "2026-10-19T12:00:00.000Z",
        updatedAt: "2026-10-19T12:00:00.000Z"
      },
      projectIdentity: projectId,
      catalog: null,
      memberships: [],
      nextEntityId: null
    };
    const invoke = vi
      .fn()
      .mockResolvedValue(success("personal.projects.sync", { state }));
    const api = createPersonalMemoryPreloadApi(invoke, events());
    await expect(
      api.manageMembershipSync!({ action: "list", projectId })
    ).resolves.toEqual({ state });
    expect(invoke).toHaveBeenLastCalledWith(personalMemoryCommandChannel, {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.projects.sync",
      input: { action: "list", projectId }
    });
    for (const input of [
      {
        action: "apply",
        projectId,
        reviewId: projectId,
        expectedVersion: 1,
        change: { kind: "delete_project" }
      },
      {
        action: "preview",
        projectId,
        review: {
          entityId: projectId,
          expectedVersion: 1,
          expectedHeads: ["same", "same"],
          change: { kind: "delete_project" }
        }
      },
      { action: "list", projectId, url: "https://untrusted.test" }
    ])
      await expect(api.manageMembershipSync!(input as never)).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it("validates separate source-context commands before IPC", async () => {
    const sessionId = "00000000-0000-4000-8000-000000000073";
    const context = {
      sessionId,
      logicalSessionId: sessionId,
      git: {
        revision: 1,
        original: { state: "unresolved", reason: "historical_unresolved" },
        correction: { state: "original" }
      },
      folder: {
        revision: 1,
        original: { state: "unresolved", reason: "historical_unresolved" },
        correction: { state: "original" }
      }
    };
    const invoke = vi
      .fn()
      .mockResolvedValue(success("personal.sources.manage", { context }));
    const api = createPersonalMemoryPreloadApi(invoke, events());
    expect(
      await api.manageSourceContext!({ action: "get", sessionId })
    ).toEqual({ context });
    expect(invoke.mock.calls[0]![1]).toEqual({
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.sources.manage",
      input: { action: "get", sessionId }
    });
    for (const input of [
      {
        action: "preview",
        sessionId,
        correction: {
          axis: "git",
          action: "set",
          projectId: sessionId,
          expectedVersion: 1
        }
      },
      {
        action: "apply",
        sessionId,
        reviewId: sessionId,
        expectedVersion: 1,
        patch: {}
      },
      { action: "get", sessionId, url: "https://untrusted.test" }
    ])
      await expect(api.manageSourceContext!(input as never)).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it("validates named creation before IPC", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValue(
        success("personal.projects.create", { projectId: "project_new" })
      );
    const api = createPersonalMemoryPreloadApi(invoke, events());
    await expect(api.createProject!({ name: "  Planning  " })).resolves.toEqual(
      { projectId: "project_new" }
    );
    expect(invoke.mock.calls[0]?.[1]).toMatchObject({
      operation: "personal.projects.create",
      input: { name: "Planning" }
    });
    const requestId = "5a439f0d-8f85-4cb8-ae6c-b27fcf54476b";
    await api.createProject!({ name: "Planning", requestId });
    expect(invoke.mock.calls[1]?.[1]).toMatchObject({
      operation: "personal.projects.create",
      input: { name: "Planning", requestId }
    });
    await expect(
      api.createProject!({ name: "Planning", requestId: "bad" })
    ).rejects.toThrow();
    await expect(api.createProject!({ name: "" })).rejects.toThrow();
    await expect(
      api.createProject!({ name: "Planning", path: "/unexpected" } as never)
    ).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("exposes exact methods and constructs the IPC request internally", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValue(success("personal.projects.list", { projects: [] }));
    const api = createPersonalMemoryPreloadApi(invoke, events());

    await expect(api.listProjects()).resolves.toEqual([]);
    expect(Object.keys(api).sort()).toEqual([
      "confirmFolderHint",
      "createNote",
      "createProject",
      "folderHints",
      "listAskThreads",
      "listLocalFolders",
      "listNamedProjects",
      "listNotes",
      "listProjectMetadata",
      "listProjects",
      "listRecallActivity",
      "listRecentConversations",
      "liveRecall",
      "loadAskThread",
      "loadConversationRecall",
      "loadEventPage",
      "loadNote",
      "loadRecallActivity",
      "manageMembershipSync",
      "manageProject",
      "manageSourceContext",
      "prepareLocalFolder",
      "projectStatus",
      "recallActivityOverview",
      "renameNote",
      "submitAsk",
      "subscribe",
      "updateNote",
      "updateSessionPresentation",
      "updateSessionTitle"
    ]);
    expect(invoke).toHaveBeenCalledWith(personalMemoryCommandChannel, {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.projects.list",
      input: {}
    });
  });

  it("requests the initial named Project inventory without enumerating source history", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValue(
        success("personal.projects.named.list", { projects: [] })
      );
    const api = createPersonalMemoryPreloadApi(invoke, events());
    await expect(api.listNamedProjects!()).resolves.toEqual([]);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      personalMemoryCommandChannel,
      {
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.projects.named.list",
        input: {}
      }
    );
  });

  it("requests bounded recent Conversations without renderer transport authority", async () => {
    const conversation = {
      id: "session-1",
      title: "Release planning",
      projectId: "project-1",
      projectName: "Koed",
      sessionId: "session-1",
      latestAt: "2026-08-20T12:00:00.000Z"
    };
    const invoke = vi.fn().mockResolvedValue(
      success("personal.conversations.recent.list", {
        conversations: [conversation],
        nextCursor: "50"
      })
    );
    const api = createPersonalMemoryPreloadApi(invoke, events());

    await expect(api.listRecentConversations?.({ limit: 50 })).resolves.toEqual(
      { conversations: [conversation], nextCursor: "50" }
    );
    expect(invoke).toHaveBeenCalledWith(personalMemoryCommandChannel, {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.conversations.recent.list",
      input: { limit: 50 }
    });
  });

  it("creates a Personal Note through the protected IPC operation", async () => {
    const note = {
      noteId: "11111111-1111-4111-8111-111111111111",
      logicalMemoryId: "33333333-3333-4333-8333-333333333333",
      title: "Local note",
      titleVersion: 1,
      body: "Local note",
      revisionId: "44444444-4444-4444-8444-444444444444",
      revision: 1,
      contentHash: "a".repeat(64),
      memoryEventId: "22222222-2222-4222-8222-222222222222",
      projectionState: "available",
      projectionFailureCode: null,
      createdAt: "2026-08-20T12:00:00.000Z",
      updatedAt: "2026-08-20T12:00:00.000Z",
      sourceSequence: 1,
      event: {
        id: "22222222-2222-4222-8222-222222222222",
        actor: "user",
        eventType: "personal_note_revision",
        timestamp: "2026-08-20T12:00:00.000Z",
        sourceEventTime: "2026-08-20T12:00:00.000Z",
        sourceSequence: 1,
        content: "Local note",
        contentPreview: "Local note",
        invalidatedAt: null,
        metadata: {}
      }
    };
    const invoke = vi
      .fn()
      .mockResolvedValue(success("personal.notes.create", { note }));
    const api = createPersonalMemoryPreloadApi(invoke, events());
    const input = {
      body: "Local note",
      idempotencyKey: "11111111-1111-4111-8111-111111111111"
    };

    await expect(api.createNote?.(input)).resolves.toEqual(note);
    expect(invoke).toHaveBeenCalledWith(personalMemoryCommandChannel, {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.notes.create",
      input
    });
  });

  it("exposes local Project metadata without allowing arbitrary IPC input", async () => {
    const invoke = vi.fn().mockResolvedValue(
      success("personal.projects.metadata.list", {
        projects: []
      })
    );
    const api = createPersonalMemoryPreloadApi(invoke, events());

    await expect(api.listProjectMetadata?.()).resolves.toEqual([]);
    expect(invoke).toHaveBeenCalledWith(personalMemoryCommandChannel, {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.projects.metadata.list",
      input: {}
    });
  });

  it("constructs a bounded Captured Session title request", async () => {
    const invoke = vi.fn().mockResolvedValue(
      success("personal.sessions.update_title", {
        title: "Release planning"
      })
    );
    const api = createPersonalMemoryPreloadApi(invoke, events());
    const input = {
      sessionId: "11111111-1111-4111-8111-111111111111",
      title: "Release planning"
    };

    await expect(api.updateSessionTitle(input)).resolves.toEqual({
      title: "Release planning"
    });
    expect(invoke).toHaveBeenCalledWith(personalMemoryCommandChannel, {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.sessions.update_title",
      input
    });
  });

  it.each([
    { apiToken: "raw-token" },
    { authorization: "Bearer raw-token" },
    { headers: { authorization: "Bearer raw-token" } },
    { url: "http://127.0.0.1:3000" },
    { path: "/v1/memory/graph/events" },
    { remoteAuthority: "team.example.test" }
  ])("rejects transport authority before IPC: %j", async (extra) => {
    const invoke = vi.fn();
    const api = createPersonalMemoryPreloadApi(invoke, events());
    await expect(
      api.loadEventPage({
        projectId: "project-1",
        threadId: "thread-1",
        limit: 50,
        ...extra
      })
    ).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("validates IPC results before returning them to the renderer", async () => {
    const api = createPersonalMemoryPreloadApi(
      vi.fn().mockResolvedValue(
        success("personal.projects.list", {
          projects: [],
          apiToken: "raw-token"
        })
      ),
      events()
    );
    await expect(api.listProjects()).rejects.toThrow();
  });

  it("constructs and validates Conversation presentation requests", async () => {
    const sessionId = "00000000-0000-4000-8000-000000000009";
    const presentation = {
      pinnedAt: "2026-08-18T10:00:00.000Z",
      displayMode: "active" as const,
      snoozedAt: null,
      snoozedUntil: null,
      version: 3,
      updatedAt: "2026-08-18T10:00:00.000Z"
    };
    const invoke = vi
      .fn()
      .mockResolvedValue(
        success("personal.sessions.update_presentation", { presentation })
      );
    const api = createPersonalMemoryPreloadApi(invoke, events());

    await expect(
      api.updateSessionPresentation({
        sessionId,
        expectedVersion: 2,
        pinned: true
      })
    ).resolves.toEqual({ presentation });
    expect(invoke).toHaveBeenCalledWith(personalMemoryCommandChannel, {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.sessions.update_presentation",
      input: { sessionId, expectedVersion: 2, pinned: true }
    });
  });

  it("validates live changes and removes the exact listener", () => {
    const eventBridge = events();
    const api = createPersonalMemoryPreloadApi(vi.fn(), eventBridge);
    const listener = vi.fn();
    const unsubscribe = api.subscribe(listener);
    expect(eventBridge.on).toHaveBeenCalledWith(
      personalMemoryEventChannel,
      expect.any(Function)
    );
    const wrapped = eventBridge.on.mock.calls[0]?.[1];

    wrapped?.(
      {},
      {
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        type: "conversation_events_changed",
        eventRefs: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            projectId: "project-1",
            sourceTable: "messages",
            threadId: "thread-1"
          }
        ]
      }
    );
    wrapped?.({}, { apiToken: "not-a-change" });
    wrapped?.(
      {},
      {
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        type: "conversation_presentation_changed",
        sessionIds: ["00000000-0000-4000-8000-000000000009"]
      }
    );
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    expect(eventBridge.removeListener).toHaveBeenCalledWith(
      personalMemoryEventChannel,
      wrapped
    );
    wrapped?.(
      {},
      {
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        type: "conversation_events_changed",
        eventRefs: [
          {
            id: "00000000-0000-4000-8000-000000000002",
            projectId: "project-1",
            sourceTable: "messages",
            threadId: "thread-1"
          }
        ]
      }
    );
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
