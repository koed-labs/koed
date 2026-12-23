// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopUpdateApi,
  DesktopUpdateState
} from "@koed-labs/shared/desktop-update-contract";
import { homeStatus } from "./home/home-status.fixture.js";
import { memoryModelFixture } from "./onboarding/memory-model.fixture.js";
import {
  PERSONAL_DESKTOP_CONTRACT_VERSION,
  personalInventoryConversationKey,
  type PersonalDesktopApi,
  type PersonalDesktopChange,
  type PersonalDesktopConversationEvent,
  type PersonalDesktopProject,
  type PersonalDesktopProjectThread
} from "@koed-labs/shared/personal-desktop";
import type { DesktopProject } from "../../project-memory-ui.js";
import { createProjectSourceFixture } from "../../project-source-fixture.js";
import type { KoedServerStatus } from "../../types.js";
import { DesktopStatusStore } from "../services/desktop-commands.js";
import type {
  V1ConversationIntent,
  V1Profile,
  V1Provenance
} from "../../ipc/v1-state-protocol.js";
import type {
  ManagedConversationDesktopApi,
  ManagedConversationLaunchOptions
} from "../../ipc/managed-conversation-protocol.js";
import type { PersonalMemoryStore } from "../state/personal-memory.js";
import { usePersonalMemoryDetail } from "../views/personal/use-personal-memory-detail.js";

function CapturedConversation({
  store,
  thread
}: {
  store: PersonalMemoryStore;
  thread: PersonalDesktopProjectThread;
}) {
  const { detail } = usePersonalMemoryDetail(store, thread);
  return <div>{detail?.events.map(({ content }) => content).join(" | ")}</div>;
}

const inventoryLoad = vi.hoisted(() => ({
  pending: null as Promise<unknown> | null,
  realApi: null as PersonalDesktopApi | null,
  calls: 0,
  load: null as null | ((options?: { silent?: boolean }) => unknown),
  durableRefresh: vi.fn(),
  backgroundLoad: null as null | (() => Promise<unknown>),
  conversationProps: null as null | Record<string, unknown>,
  collaborationListener: null as
    | null
    | ((snapshot: unknown, update: Record<string, unknown>) => void)
}));
const desktopStatus = vi.hoisted(() => ({
  status: {
    state: "healthy",
    api: { state: "healthy" }
  } as KoedServerStatus | null,
  error: null as string | null
}));
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const localProject = {
  id: "chats",
  name: "Chats",
  localProjectId: "lp_00000000000000000000000000000001",
  path: null,
  eventCount: 0,
  threads: []
} as unknown as DesktopProject;
const externalProject = {
  id: uuid(99),
  name: "External captured Project",
  namedProject: { projectId: uuid(99) },
  threads: [
    {
      id: uuid(98),
      sessionId: uuid(98),
      name: "External captured Conversation"
    }
  ]
} as unknown as DesktopProject;
const snapshot = {
  projectsById: new Map([
    [localProject.id, localProject],
    [externalProject.id, externalProject]
  ]),
  loading: false,
  inventoryPhase: "full",
  projectOrder: [localProject.id, externalProject.id],
  revision: 1,
  inventory: {
    localFolders: [],
    folders: [],
    localCheckouts: [],
    projects: [],
    gitSources: [],
    unresolved: []
  }
};
vi.mock("../state/personal-memory.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../state/personal-memory.js")>();
  class InventoryStub {
    #snapshot: unknown = { ...snapshot, inventoryPhase: "empty" };
    #listeners = new Set<() => void>();
    current = () => this.#snapshot;
    subscribe = (listener: () => void) => {
      this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    };
    subscribeToChanges = () => () => undefined;
    loadProjects = async (options?: { silent?: boolean }) => {
      inventoryLoad.calls++;
      this.#snapshot = await Promise.resolve(
        inventoryLoad.load?.(options) ?? inventoryLoad.pending ?? snapshot
      );
      for (const listener of this.#listeners) listener();
      return this.#snapshot;
    };
    refreshFromDurableEvent = () => {
      inventoryLoad.durableRefresh();
      void this.loadProjects({ silent: true });
    };
    upsertThread = () => undefined;
  }
  return {
    ...actual,
    PersonalMemoryStore: function (
      ...args: ConstructorParameters<typeof actual.PersonalMemoryStore>
    ) {
      return args[0] === inventoryLoad.realApi
        ? new actual.PersonalMemoryStore(...args)
        : new InventoryStub();
    }
  };
});
vi.mock("../services/platform.js", () => ({
  createRendererPlatform: () => ({
    ensureIndependentProject: async () => ({
      localProjectId: "lp_00000000000000000000000000000001"
    })
  })
}));
vi.mock("../../collaboration/renderer-client.js", () => ({
  createCollaborationRendererClient: () => ({
    subscribe: (
      listener: (snapshot: unknown, update: Record<string, unknown>) => void
    ) => {
      inventoryLoad.collaborationListener = listener;
      return () => undefined;
    },
    load: async () => inventoryLoad.backgroundLoad?.() ?? {},
    dispose: () => undefined
  })
}));
vi.mock("../state/use-status.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../state/use-status.js")>();
  const { homeStatus: fullStatus } =
    await import("./home/home-status.fixture.js");
  // Each test sets only the fields it cares about; Home reads the rest, so
  // they are filled from the Home fixture (one snapshot per status object).
  let source: unknown;
  let snapshot: typeof desktopStatus | null = null;
  const fixtureStore = {
    current: () => {
      if (
        !snapshot ||
        source !== desktopStatus.status ||
        snapshot.error !== desktopStatus.error
      ) {
        source = desktopStatus.status;
        snapshot = {
          ...desktopStatus,
          status: desktopStatus.status && fullStatus(desktopStatus.status)
        };
      }
      return snapshot;
    },
    subscribe: () => () => undefined
  } as unknown as DesktopStatusStore;
  return {
    useDesktopStatus: (store: DesktopStatusStore) =>
      actual.useDesktopStatus(
        typeof store.current === "function" ? store : fixtureStore
      )
  };
});
vi.mock("../views/personal/PersonalMemoryViews.js", () => ({
  StoreConversation: (props: Record<string, unknown>) => {
    inventoryLoad.conversationProps = props;
    if (inventoryLoad.realApi) {
      return (
        <CapturedConversation
          store={props.store as PersonalMemoryStore}
          thread={props.thread as PersonalDesktopProjectThread}
        />
      );
    }
    return <div>Conversation opened</div>;
  }
}));
vi.mock("../views/personal/use-slash-command-discovery.js", () => ({
  useSlashCommandDiscovery: () => ({
    commands: [],
    loading: false,
    error: null
  })
}));
import { V1App } from "./App.js";

const options: ManagedConversationLaunchOptions = {
  runners: [
    {
      kind: "local_device",
      deploymentId: uuid(1),
      deviceId: uuid(2),
      displayName: "This device"
    }
  ],
  instances: [
    {
      instanceId: "client-1",
      driverId: "codex",
      displayName: "Codex",
      ready: true,
      readiness: "ready",
      models: [
        {
          id: "model-1",
          displayName: "Model 1",
          supportedReasoningEfforts: ["medium"],
          defaultReasoningEffort: "medium",
          isDefault: true
        }
      ],
      capabilities: {
        defaultPermissionMode: "supervised",
        permissionModes: [{ mode: "supervised", support: "supported" }]
      }
    }
  ]
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("V1App launch integration", () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    container?.remove();
    inventoryLoad.pending = null;
    inventoryLoad.realApi = null;
    inventoryLoad.calls = 0;
    desktopStatus.status = {
      state: "healthy",
      api: { state: "healthy" }
    } as KoedServerStatus;
    desktopStatus.error = null;
    inventoryLoad.load = null;
    inventoryLoad.collaborationListener = null;
    inventoryLoad.conversationProps = null;
    inventoryLoad.durableRefresh.mockClear();
    inventoryLoad.backgroundLoad = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps the styled startup screen visible until the local profile loads", async () => {
    const profile = deferred<V1Profile>();
    Object.defineProperty(window, "koedDesktop", {
      configurable: true,
      value: {
        v1State: {
          readProfile: () => profile.promise,
          writeProfile: async (value: V1Profile) => value
        },
        setup: {
          inspect: async () => ({
            state: "ready",
            runId: null,
            sequence: 1,
            activeStage: null,
            error: null,
            stages: []
          }),
          subscribe: () => () => undefined
        }
      }
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<V1App onboardingComplete={false} />));

    expect(
      container.querySelector('.desktop-starting [role="status"]')?.textContent
    ).toBe("Opening Koed…");

    await act(async () => {
      profile.resolve({ onboarding: { selections: {}, completed: false } });
    });
    expect(container.querySelector(".desktop-starting")).toBeNull();
    expect(container.textContent).toContain("Get Started");
  });

  it("opens the Project summary and a Conversation, and resolves the row's exact Memory Question", async () => {
    const scopeKey = "a".repeat(64);
    const now = new Date().toISOString();
    const sessionId = uuid(98);
    const summaryId = uuid(80);
    const questionId = uuid(81);
    const cadenceKey = `koed:summary-refresh:${scopeKey}`;
    localStorage.setItem(cadenceKey, JSON.stringify({ conversation: 1 }));
    const generatedSummary = {
      status: "answered" as const,
      captured: "Keep both Anchor membership reasons.",
      inferred: null,
      asOf: now,
      truncated: false,
      sources: [
        {
          id: uuid(79),
          sessionId,
          kind: "conversation_item" as const,
          occurredAt: now
        }
      ],
      client: "codex",
      model: "test-model",
      effort: "low"
    };
    let savedSummary: typeof generatedSummary | null = null;
    const readSummary = vi.fn(async () => ({
      summary: savedSummary,
      hasNewEvidence: savedSummary === null,
      newEvidenceCount: savedSummary === null ? 1 : 0,
      hasModelChanged: false
    }));
    const refreshSummary = vi.fn(async () => {
      savedSummary = generatedSummary;
      return generatedSummary;
    });
    const projectEvidence = {
      id: uuid(79),
      sessionId,
      kind: "memory_event" as const,
      occurredAt: now
    };
    const refreshProjectSummary = vi.fn();
    const readProjectSummary = vi.fn(async () => ({
      summary: {
        ...generatedSummary,
        captured: "Validate navigation for Projects.",
        sources: [projectEvidence],
        overview: {
          text: "Bring captured AI Client work together.",
          sources: [projectEvidence]
        }
      },
      hasNewEvidence: true,
      newEvidenceCount: 3,
      hasModelChanged: false
    }));
    const project = {
      ...externalProject,
      threads: [
        {
          ...externalProject.threads[0]!,
          membershipReasons: [
            {
              kind: "session" as const,
              inclusionId: uuid(66),
              revisionId: uuid(67)
            }
          ],
          latestAt: now,
          sourceAiClient: "pi" as const,
          eventCount: 150
        }
      ]
    };
    inventoryLoad.load = () => ({
      ...snapshot,
      projectsById: new Map(snapshot.projectsById).set(project.id, project)
    });
    Object.defineProperty(window, "koedDesktop", {
      configurable: true,
      value: {
        kin: {
          conversationSummary: { read: readSummary, refresh: refreshSummary },
          projectSummary: {
            read: readProjectSummary,
            refresh: refreshProjectSummary
          },
          onPresentation: () => () => undefined,
          onOpenAiModels: () => () => undefined,
          onOpenConversation: () => () => undefined,
          setShellVisible: () => undefined
        },
        v1State: {
          readProfile: async () => ({
            agentName: "Ada",
            onboarding: { selections: {}, completed: true }
          }),
          readIdentity: async () => ({ ownerId: uuid(3), scopeKey }),
          readProvenance: async () => ({
            schemaVersion: 1,
            projects: {},
            conversations: {}
          })
        }
      }
    });
    const loadConversationRecall = vi.fn<
      NonNullable<PersonalDesktopApi["loadConversationRecall"]>
    >(async () => ({
      indexAvailable: true,
      conversations: [
        {
          sessionId,
          latestCapture: {
            id: uuid(79),
            timestamp: now,
            text: "Check Project membership"
          },
          latestSearchableAt: now,
          captureCount: 1,
          searchableCaptureCount: 1,
          lcmCaptureCount: 1,
          memoryEvents: [],
          lcmSummaries: [
            {
              id: summaryId,
              timestamp: now,
              text: "Keep both Anchor reasons.",
              searchable: true,
              transcriptIds: [uuid(79)],
              memoryEventIds: [],
              depth: 0,
              startAt: now
            }
          ],
          memoryQuestions: [
            { id: questionId, text: "Which Anchors match?", createdAt: now }
          ]
        }
      ]
    }));
    const loadRecallActivity = vi.fn(async () => {
      throw new Error("No detail in this fixture");
    });
    const changes = new Set<(change: PersonalDesktopChange) => void>();
    const api = {
      loadConversationRecall,
      loadRecallActivity,
      manageProject: vi.fn(),
      manageSourceContext: vi.fn(async () => {
        throw new Error("No source context in this fixture");
      }),
      createProject: vi.fn(),
      subscribe: (listener: (change: PersonalDesktopChange) => void) => {
        changes.add(listener);
        return () => changes.delete(listener);
      }
    } as unknown as PersonalDesktopApi;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <V1App
          personalMemoryApi={api}
          statusStore={{ refresh: async () => undefined } as never}
          themeStore={{ load: async () => undefined } as never}
        />
      )
    );
    const projectLink = container.querySelector<HTMLButtonElement>(
      ".v1-nav-project-link"
    )!;
    await act(async () => projectLink.click());
    expect(projectLink.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector("h1")?.textContent).toBe(project.name);
    const actionsLabel = `[aria-label="Actions for Project ${project.name}"]`;
    const projectMenu = container.querySelector<HTMLButtonElement>(
      `.v1-project-page-hero ${actionsLabel}`
    )!;
    const menuItem = (label: string) =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent?.trim() === label
      );
    const conversationSettings = container.querySelector<HTMLButtonElement>(
      '.v1-project-anchors button[title="1 Conversation added directly"]'
    )!;
    await act(async () => conversationSettings.click());
    expect(document.querySelector(".v1-pm-page-heading h2")?.textContent).toBe(
      "Conversations"
    );
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Close Project settings"]'
        )!
        .click()
    );
    await act(async () => projectMenu.click());
    expect(menuItem("Project settings")).toBeDefined();
    await act(async () => menuItem("Pin Project")!.click());
    expect(projectLink.querySelector('[aria-label="Pinned"]')).not.toBeNull();
    const sidebarMenu = container.querySelector<HTMLButtonElement>(
      `.v1-navigation-sidebar ${actionsLabel}`
    )!;
    await act(async () => sidebarMenu.click());
    await act(async () => menuItem("Unpin Project")!.click());
    expect(projectLink.querySelector('[aria-label="Pinned"]')).toBeNull();
    localStorage.removeItem(`koed:sidebar-pins:${scopeKey}`);
    expect(loadConversationRecall).toHaveBeenCalledWith({
      sessionIds: [sessionId]
    });
    const question = container.querySelector<HTMLButtonElement>(
      ".v1-project-question-trigger"
    )!;
    await act(async () => question.click());
    expect(loadRecallActivity).toHaveBeenCalledWith({ questionId });
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          '[role="dialog"] [aria-label="Close"]'
        )!
        .click()
    );
    expect(refreshProjectSummary).not.toHaveBeenCalled();
    const projectSummary = container.querySelector<HTMLElement>(
      ".v1-conversation-summary.is-project"
    )!;
    expect(readProjectSummary).toHaveBeenCalledWith(project.id);
    const projectSummaryTitle = projectSummary.querySelector("h2");
    expect(projectSummaryTitle?.textContent).toBe("Summary");
    expect(
      projectSummaryTitle?.nextElementSibling?.getAttribute("aria-label")
    ).toBe("Refresh summary");
    expect(projectSummary.textContent).toContain(
      "Bring captured AI Client work together."
    );
    expect(projectSummary.textContent).toContain("Recent priorities");
    expect(
      projectSummary.querySelector(".v1-summary-title + .v1-summary-status")
        ?.textContent
    ).toBe("3 items since summary");
    expect(container.textContent).not.toMatch(
      /Latest capture|Latest searchable/u
    );
    const conversationLink = container.querySelector<HTMLButtonElement>(
      ".v1-project-conversation-head h3 button"
    )!;
    const conversationActions =
      '[aria-label="Actions for External captured Conversation"]';
    const rowMenu = container.querySelector<HTMLButtonElement>(
      `.v1-project-conversation-head ${conversationActions}`
    )!;
    expect(
      conversationLink.parentElement?.nextElementSibling?.contains(rowMenu)
    ).toBe(true);
    await act(async () => rowMenu.click());
    expect(menuItem("Project memberships")).toBeDefined();
    expect(menuItem("Move to Project")).toBeDefined();
    expect(menuItem("Correct source context")).toBeDefined();
    await act(async () => menuItem("Pin")!.click());
    loadConversationRecall.mockClear();
    await act(async () => conversationLink.click());
    const readTranscriptRecall = inventoryLoad.conversationProps
      ?.loadTranscriptRecall as (transcriptIds: string[]) => Promise<unknown>;
    const transcriptIds = [uuid(79)];
    loadConversationRecall.mockRejectedValueOnce(
      new Error("This backend does not accept transcript IDs")
    );
    await readTranscriptRecall(transcriptIds);
    expect(loadConversationRecall.mock.calls).toEqual([
      [{ sessionIds: [sessionId], transcriptIds }],
      [{ sessionIds: [sessionId] }]
    ]);
    const heading = container.querySelector(".v1-conversation-heading");
    expect(heading?.querySelector("h1")?.textContent).toBe(
      "External captured Conversation"
    );
    expect(
      heading?.querySelector('[role="img"][aria-label="Pi"] svg')
    ).not.toBeNull();
    const contextStrip = heading?.nextElementSibling;
    expect(contextStrip?.classList.contains("v1-detail-context")).toBe(true);
    expect(
      contextStrip?.querySelector('[aria-label="Conversation tags"]')
        ?.textContent
    ).toContain(project.name);
    const conversationMenu =
      heading?.querySelector<HTMLButtonElement>(conversationActions);
    expect(conversationMenu).toBeTruthy();
    await act(async () => conversationMenu?.click());
    expect(menuItem("Project memberships")).toBeDefined();
    expect(menuItem("Move to Project")).toBeDefined();
    expect(menuItem("Correct source context")).toBeDefined();
    await act(async () => menuItem("Unpin")!.click());
    const conversationSummary = container.querySelector(
      ".v1-conversation-summary.is-conversation"
    )!;
    expect(conversationSummary.querySelector("h2")?.textContent).toBe(
      "Summary"
    );
    expect(refreshSummary).not.toHaveBeenCalled();
    const settingsButton = conversationSummary.querySelector<HTMLButtonElement>(
      '[aria-label="Summary settings"]'
    )!;
    await act(async () => settingsButton.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Conversation summaries"
    );
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          '[role="dialog"] [aria-label="Close settings"]'
        )!
        .click()
    );
    const generationButton =
      conversationSummary.querySelector<HTMLButtonElement>(
        '[aria-label="Generate summary"]'
      )!;
    expect(generationButton.disabled).toBe(false);
    await act(async () => generationButton.click());
    expect(refreshSummary).toHaveBeenCalledWith(sessionId);
    expect(conversationSummary.textContent).toContain(
      "Keep both Anchor membership reasons."
    );
    expect(
      conversationSummary.querySelector<HTMLButtonElement>(
        '.v1-summary-title [aria-label="Refresh summary"]'
      )?.disabled
    ).toBe(true);
    expect(
      conversationSummary.querySelector(
        ".v1-summary-title + .v1-summary-status"
      )?.textContent
    ).toBe("Up to date");
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Go back"]')!
        .click()
    );
    expect(projectLink.getAttribute("aria-current")).toBe("page");
    expect(
      container.querySelector(".v1-project-route")?.hasAttribute("hidden")
    ).toBe(false);
    expect(
      container.querySelector(".v1-conversation-summary.is-row")?.textContent
    ).toContain("Keep both Anchor membership reasons.");
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Koed, home"]')!
        .click()
    );
    loadConversationRecall.mockResolvedValue({
      indexAvailable: true,
      conversations: []
    });
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>(".v1-home-project-coin")!
        .click()
    );
    const previewTitle = container.querySelector<HTMLButtonElement>(
      ".v1-home-inspector h3 button"
    )!;
    loadConversationRecall.mockClear();
    await act(async () => {
      for (const listener of changes)
        listener({
          type: "ask_questions_changed",
          questionIds: [questionId],
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION
        });
    });
    expect(loadConversationRecall).toHaveBeenCalledWith({
      sessionIds: [sessionId]
    });
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Full summary"]')!
        .click()
    );
    const opener = document.querySelector<HTMLButtonElement>(
      '.v1-quick-read-popup [aria-label="Summary settings"]'
    )!;
    await act(async () => opener.click());
    expect(opener.isConnected).toBe(false);
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!
        .click()
    );
    await vi.waitFor(() => expect(document.activeElement).toBe(previewTitle));
    localStorage.removeItem(cadenceKey);
  });

  it.each([
    "signed out",
    "signed out with saved model",
    "missing registration"
  ])(
    "previews Claude, opens AI models and restores focus (%s)",
    async (scenario) => {
      const saved = scenario !== "signed out";
      const missingRegistration = scenario === "missing registration";
      const fixture = memoryModelFixture(() => ["claude"]);
      const initial = (await fixture.list()).readModel;
      const readModel = {
        ...initial,
        settings: saved
          ? [
              {
                flowKey: "mcp_memory_answer" as const,
                provider: "claude" as const,
                aiClientInstanceId: "claude.default",
                model: "haiku",
                reasoningEffort: "medium",
                timeoutMs: 120000,
                maxAttempts: 2,
                createdAt: "",
                updatedAt: ""
              }
            ]
          : []
      };
      const localAiClients = {
        list: vi.fn(async () => ({ readModel })),
        refresh: vi.fn(async () => ({ readModel }))
      };
      desktopStatus.status = {
        ...desktopStatus.status,
        claudeCode: {
          configured: true,
          detected: true,
          state: missingRegistration ? "healthy" : "needs_attention",
          details: { captureConfigured: true, mcpConfigured: true }
        },
        aiClients: {
          claude: {
            driverId: "claude",
            instanceId: "claude.default",
            installed: { state: "healthy" },
            authentication: missingRegistration
              ? "authenticated"
              : "unauthenticated",
            capabilities: missingRegistration
              ? [
                  {
                    id: "local_synthesis",
                    diagnostics: [{ code: "local_registration_missing" }]
                  }
                ]
              : [],
            snapshotState: "current"
          }
        }
      } as unknown as KoedServerStatus;
      Object.defineProperty(window, "koedDesktop", {
        configurable: true,
        value: {
          localAiClients,
          v1State: {
            readProfile: async () => ({
              agentName: "Ada",
              onboarding: { selections: {}, completed: true }
            }),
            readIdentity: async () => ({
              ownerId: uuid(3),
              scopeKey: "a".repeat(64)
            }),
            readProvenance: async () => ({
              schemaVersion: 1,
              projects: {},
              conversations: {}
            })
          }
        }
      });
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
      await act(async () =>
        root!.render(
          <V1App
            personalMemoryApi={{} as never}
            managedConversations={null}
            statusStore={{ refresh: async () => undefined } as never}
            themeStore={{ load: async () => undefined } as never}
          />
        )
      );
      const square = container.querySelector<HTMLButtonElement>(
        'button.v1-home-keycap[data-client="claude"]'
      )!;
      expect(square).not.toBeNull();
      expect(square.closest("li")?.textContent).toBe(
        saved ? "Memory Model unavailable" : ""
      );
      expect(localAiClients.refresh).not.toHaveBeenCalled();
      await act(async () => {
        square.focus();
        square.click();
      });
      expect(square.getAttribute("aria-pressed")).toBe("true");
      expect(document.querySelector(".v1-settings-popup")).toBeNull();
      const settings = container.querySelector<HTMLButtonElement>(
        ".v1-home-overview button"
      )!;
      expect(settings.textContent).toBe(saved ? "Client settings" : "");
      expect(settings.getAttribute("aria-label")).toBe("Claude Code settings");
      expect(settings.querySelector("svg")).not.toBeNull();
      await act(async () => {
        settings.focus();
        settings.click();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(
        document.querySelector('[role="tab"][aria-selected="true"]')
          ?.textContent
      ).toBe("AI models");
      expect(document.activeElement).toBe(
        document.querySelector('.client-row[data-client="claude"]')
      );
      await act(async () =>
        document
          .querySelector<HTMLButtonElement>(
            '[data-settings-page="memory-model"]'
          )!
          .click()
      );
      const model = document.querySelector('[aria-label="Memory Model"]')!;
      if (saved) {
        expect(model.textContent).toContain(
          "Claude Code · Haiku 5.5 · Medium reasoning"
        );
        expect(model.querySelector('[role="alert"]')?.textContent).toContain(
          missingRegistration
            ? "no longer registered"
            : "sign in to Claude Code"
        );
      } else expect(model.querySelector('[role="alert"]')).toBeNull();
      if (!missingRegistration) {
        expect(model.querySelector("code")?.textContent).toBe(
          "claude auth login"
        );
        expect(model.textContent).toContain("Copy command");
      }
      await act(async () =>
        document
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Close settings"]'
          )!
          .click()
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(document.activeElement).toBe(settings);
    }
  );

  const previewCases = [
    "success",
    "failure before enrichment",
    "failure after enrichment",
    "phase change"
  ] as const;
  it.each(previewCases)(
    "verifies the named preview with %s",
    checkNamedPreview
  );

  async function checkNamedPreview(outcome: (typeof previewCases)[number]) {
    vi.useFakeTimers({ now: Date.parse("2026-07-24T12:00:00Z") });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    let ready = false;
    const listeners = new Set<() => void>();
    const diagnostics = new Promise(() => {});
    let finishFirst!: (projects: PersonalDesktopProject[]) => void;
    let finishBackground!: (projects: PersonalDesktopProject[]) => void;
    const first = new Promise<PersonalDesktopProject[]>((resolve) => {
      finishFirst = resolve;
    });
    const background = new Promise<PersonalDesktopProject[]>((resolve) => {
      finishBackground = resolve;
    });
    const loose: PersonalDesktopProject = {
      id: "unassigned",
      name: "Unresolved history",
      path: null,
      eventCount: 1,
      threads: [
        {
          id: uuid(98),
          sessionId: uuid(98),
          name: "Older loose Conversation",
          sourceAiClient: "codex",
          projectId: "unassigned",
          projectName: "Unresolved history",
          projectPath: null,
          projectAssignmentSource: null,
          eventCount: 1,
          invalidatedCount: 0,
          latestAt: "2026-07-23T00:00:00.000Z",
          sample: "Earlier message",
          presentation: null
        }
      ]
    };
    const named: PersonalDesktopProject = {
      id: uuid(99),
      name: "External captured Project",
      namedProject: {
        projectId: uuid(99),
        name: "External captured Project",
        version: 1,
        headRevisionId: uuid(95),
        deletedAt: null,
        createdAt: "2026-07-23T00:00:00.000Z",
        updatedAt: "2026-07-23T00:00:00.000Z"
      },
      path: null,
      eventCount: 1,
      threads: [
        {
          ...loose.threads[0]!,
          id: uuid(96),
          sessionId: uuid(96),
          name: "Project Conversation",
          projectId: uuid(99),
          projectName: "External captured Project"
        }
      ]
    };
    const initialScope = "a".repeat(64);
    let scopeKey = initialScope;
    let changed!: (change: PersonalDesktopChange) => void;
    const unsubscribeMemory = vi.fn();
    const namedPreview = deferred<PersonalDesktopProject[]>();
    const metadata = deferred<[]>();
    const listProjects = vi
      .fn(() => Promise.resolve([named, loose]))
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(background);
    const api: PersonalDesktopApi = {
      listProjects,
      listNamedProjects: () =>
        scopeKey === initialScope ? namedPreview.promise : Promise.resolve([]),
      listProjectMetadata: () => metadata.promise,
      loadEventPage: async () => [],
      updateSessionTitle: async ({ title }) => ({ title }),
      updateSessionPresentation: async () => {
        throw new Error("not used");
      },
      subscribe: (listener) => {
        changed = listener;
        return unsubscribeMemory;
      }
    };
    inventoryLoad.realApi = api;
    const readIdentity = vi.fn(async () => ({ ownerId: uuid(3), scopeKey }));
    Object.defineProperty(window, "koedDesktop", {
      configurable: true,
      value: {
        invoke: (command: string) =>
          command === "personal_memory_startup_ready"
            ? Promise.resolve(ready)
            : diagnostics,
        status: {
          subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          }
        },
        v1State: {
          readProfile: async () => ({
            onboarding: { selections: {}, completed: true }
          }),
          readIdentity,
          readProvenance: async () => ({
            schemaVersion: 1,
            projects: {},
            conversations: {}
          })
        }
      }
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <V1App
          personalMemoryApi={api}
          managedConversations={null}
          statusStore={new DesktopStatusStore()}
        />
      )
    );
    expect(listProjects).not.toHaveBeenCalled();
    expect(container.querySelector(".v1-home")?.getAttribute("data-mood")).toBe(
      "loading"
    );

    ready = true;
    await act(async () => {
      for (const listener of listeners) listener();
    });
    expect(listProjects).toHaveBeenCalledTimes(1);
    const identity = { ownerId: uuid(3), scopeKey };
    const firstCheck = deferred<typeof identity>();
    const nextCheck = deferred<typeof identity>();
    readIdentity.mockClear().mockReturnValueOnce(firstCheck.promise);
    readIdentity.mockReturnValue(nextCheck.promise);
    const sidebarText = () =>
      container!.querySelector(".v1-navigation-sidebar")!.textContent;
    await act(async () => namedPreview.resolve([named]));
    expect(readIdentity).toHaveBeenCalledTimes(1);
    expect(sidebarText()).not.toContain("External captured Project");
    const rejectFirst = () =>
      act(async () => firstCheck.reject(new Error("Identity unavailable")));
    if (outcome === "failure before enrichment") {
      await rejectFirst();
      expect(readIdentity).toHaveBeenCalledTimes(1);
    }
    await act(async () => metadata.resolve([]));

    if (outcome === "phase change") {
      await act(async () => finishFirst([named, loose]));
      expect(readIdentity).toHaveBeenCalledTimes(2);
      await act(async () => firstCheck.resolve(identity));
      expect(sidebarText()).not.toContain("External captured Project");
      await act(async () => nextCheck.resolve(identity));
      expect(sidebarText()).toContain("External captured Project");
      return;
    }
    if (outcome === "success") {
      await act(async () => firstCheck.resolve(identity));
      expect(sidebarText()).toContain("External captured Project");
      expect(readIdentity).toHaveBeenCalledTimes(1);
    } else {
      if (outcome === "failure after enrichment") {
        expect(readIdentity).toHaveBeenCalledTimes(1);
        await rejectFirst();
      }
      expect(readIdentity).toHaveBeenCalledTimes(2);
      expect(sidebarText()).not.toContain("External captured Project");
      await act(async () => nextCheck.resolve(identity));
    }
    readIdentity.mockImplementation(async () => ({
      ownerId: uuid(3),
      scopeKey
    }));
    expect(container.querySelector(".v1-home")?.getAttribute("data-mood")).toBe(
      "projects"
    );
    expect(container.textContent).toContain("External captured Project");

    const change = {
      type: "conversation_events_changed",
      eventRefs: [],
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION
    } satisfies PersonalDesktopChange;
    await act(async () => changed(change));
    expect(listProjects).toHaveBeenCalledTimes(2);
    await act(async () => finishFirst([]));
    expect(
      container.querySelector(".v1-home-floor [data-coin-conversation]")
    ).toBeNull();
    await act(async () => finishBackground([named, loose]));
    const coin = () =>
      container!.querySelector<HTMLElement>(
        ".v1-home-floor [data-coin-conversation]"
      );
    expect(coin()?.dataset.motion).toBe("rest");
    const assigned = container.querySelector<HTMLButtonElement>(
      ".v1-home-project-coin"
    )!;
    await act(async () => assigned.click());
    expect(
      container.querySelector(".v1-home-inspector h3")?.textContent
    ).toContain("Project Conversation");
    await act(async () => assigned.click());
    expect(container.querySelector(".v1-home-today")?.textContent).toContain(
      "1 recent conversation loose"
    );
    const projectKin = container.querySelector<HTMLButtonElement>(
      ".v1-home-kin[data-coin-project]"
    )!;
    await act(async () => projectKin.click());
    expect(container.querySelector(".v1-home-overview")?.textContent).toContain(
      "Latest · Project Conversation"
    );
    await act(async () => projectKin.click());

    const newer = {
      ...loose,
      eventCount: 2,
      threads: [
        ...loose.threads,
        {
          ...loose.threads[0]!,
          id: uuid(97),
          sessionId: uuid(97),
          name: "New loose Conversation",
          latestAt: "2026-07-24T00:00:00.000Z"
        }
      ]
    };
    listProjects.mockResolvedValueOnce([named, newer]);
    await act(async () => changed(change));
    expect(
      container.querySelectorAll(
        '[data-coin-conversation][data-motion="flying"]'
      )
    ).toHaveLength(1);

    // A late full publication from the old scope cannot open the new gate.
    let finishPrevious!: (projects: PersonalDesktopProject[]) => void;
    listProjects.mockReturnValueOnce(
      new Promise((resolve) => {
        finishPrevious = resolve;
      })
    );
    await act(async () => changed(change));
    scopeKey = "b".repeat(64);
    let finishCurrent!: (projects: PersonalDesktopProject[]) => void;
    listProjects.mockReturnValueOnce(
      new Promise((resolve) => {
        finishCurrent = resolve;
      })
    );
    await act(async () => {
      for (const listener of listeners) listener();
    });
    expect(listProjects).toHaveBeenCalledTimes(5);
    await act(async () => finishPrevious([named, newer]));
    expect(container.textContent).not.toContain("External captured Project");
    expect(coin()).toBeNull();
    await act(async () => finishCurrent([named]));
    expect(container.textContent).toContain("External captured Project");

    let finishIdentity!: (identity: {
      ownerId: string;
      scopeKey: string;
    }) => void;
    readIdentity.mockReturnValueOnce(
      new Promise((resolve) => {
        finishIdentity = resolve;
      })
    );
    ready = false;
    await act(async () => {
      for (const listener of listeners) listener();
      await Promise.resolve();
      finishIdentity({ ownerId: uuid(3), scopeKey });
    });
    expect(unsubscribeMemory).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".v1-home")?.getAttribute("data-mood")).toBe(
      "loading"
    );
    expect(container.textContent).not.toContain("External captured Project");
  }

  it("follows cold-start lifecycle events and service readiness without showing an empty inventory", async () => {
    vi.useFakeTimers();
    let status = {
      state: "needs_attention",
      api: { state: "needs_attention" },
      lifecycle: { state: "stopped", message: "Stopped" }
    } as KoedServerStatus;
    const listeners = new Set<() => void>();
    // Home reads the fields this test leaves out from the Home fixture.
    const invoke = vi.fn(async () => homeStatus(structuredClone(status)));
    Object.defineProperty(window, "koedDesktop", {
      configurable: true,
      value: {
        invoke,
        status: {
          subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          }
        },
        v1State: {
          readProfile: async () => ({
            agentName: "Ada",
            onboarding: { selections: {}, completed: true }
          }),
          readIdentity: async () => ({
            ownerId: uuid(3),
            scopeKey: "a".repeat(64)
          }),
          readProvenance: async () => ({
            schemaVersion: 1,
            projects: {},
            conversations: {}
          })
        }
      }
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const statusStore = new DesktopStatusStore();
    await act(async () =>
      root!.render(
        <V1App
          personalMemoryApi={{} as never}
          managedConversations={null}
          statusStore={statusStore}
          themeStore={{ load: async () => undefined } as never}
        />
      )
    );
    expect(container.textContent).not.toContain("Services are stopped");
    expect(container.textContent).toContain("Making room for your Projects");
    expect(container.textContent).not.toContain("needs a hand");
    expect(container.textContent).not.toContain("No projects yet");
    expect(container.querySelector(".v1-nav-projects")).not.toBeNull();
    expect(inventoryLoad.calls).toBe(0);

    // The window opens before runtime startup. Its first lifecycle event must
    // refresh the status store even though the API is not ready yet.
    status = {
      ...status,
      lifecycle: { state: "starting", message: "Starting" }
    };
    await act(async () => {
      for (const listener of listeners) listener();
    });
    expect(
      container.querySelector(".v1-nav-scroll")!.textContent
    ).not.toContain("Services starting…");
    expect(container.textContent).not.toContain("No projects yet");
    expect(container.querySelector(".v1-nav-projects")).not.toBeNull();
    expect(inventoryLoad.calls).toBe(0);

    // A running supervisor is not yet a ready API. Readiness may change
    // without another lifecycle epoch, so the regular probe must pick it up.
    status = { ...status, lifecycle: { state: "running", message: "Running" } };
    await act(async () => {
      for (const listener of listeners) listener();
    });
    expect(
      container.querySelector(".v1-nav-scroll")!.textContent
    ).not.toContain("Services starting…");
    status = {
      ...status,
      state: "healthy",
      api: { ...status.api, state: "healthy" }
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(
      container.querySelector(".v1-nav-scroll")!.textContent
    ).not.toContain("Services starting…");
    expect(container.textContent).toContain("External captured Conversation");
    expect(inventoryLoad.calls).toBeGreaterThan(0);
    const readyProbes = invoke.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(invoke).toHaveBeenCalledTimes(readyProbes);

    status = {
      ...status,
      api: { ...status.api, state: "needs_attention" },
      lifecycle: { state: "unavailable", message: "Unavailable" }
    };
    await act(async () => {
      for (const listener of listeners) listener();
    });
    expect(
      container.querySelector(".v1-nav-scroll")!.textContent
    ).not.toContain("Services starting…");
    expect(
      container.querySelector(".v1-nav-scroll")!.textContent
    ).not.toContain("Services are unavailable");
    expect(container.textContent).toContain("External captured Conversation");
    await act(async () => root!.unmount());
    root = undefined;
    expect(listeners.size).toBe(0);
  });
  const renderOwner = async (
    profile: V1Profile = {
      agentName: "Ada",
      onboarding: { selections: {}, completed: true }
    },
    previewSidebarTour = false,
    writeProfile?: (profile: V1Profile) => Promise<V1Profile>,
    refresh = async () => undefined,
    updates?: DesktopUpdateApi
  ) => {
    Object.defineProperty(window, "koedDesktop", {
      configurable: true,
      value: {
        updates,
        previewSidebarTour,
        status: { subscribe: () => () => {} },
        v1State: {
          readProfile: async () => profile,
          writeProfile,
          readIdentity: async () => ({
            ownerId: uuid(3),
            scopeKey: "a".repeat(64)
          }),
          readProvenance: async () => ({
            schemaVersion: 1,
            projects: {},
            conversations: {}
          })
        }
      }
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const personalMemoryApi =
      inventoryLoad.realApi ??
      ({ subscribe: () => () => {} } as unknown as PersonalDesktopApi);
    const statusStore = { refresh } as unknown as DesktopStatusStore;
    const themeStore = { load: async () => undefined } as never;
    const render = () =>
      act(async () =>
        root!.render(
          <V1App
            personalMemoryApi={personalMemoryApi}
            managedConversations={null}
            statusStore={statusStore}
            themeStore={themeStore}
          />
        )
      );
    await render();
    return render;
  };

  it("lets slow inventory finish while history status keeps refreshing", async () => {
    const { groups, threads } = createProjectSourceFixture();
    const key = personalInventoryConversationKey(threads.unresolved);
    const coin = () =>
      container!.querySelector(`[data-coin-conversation="${key}"]`);
    const slow = deferred<PersonalDesktopProject[]>();
    const listProjects = vi.fn(() => slow.promise);
    inventoryLoad.realApi = {
      listProjects,
      listNamedProjects: async () =>
        groups.filter((group) => group.namedProject),
      loadEventPage: async () => [],
      updateSessionTitle: async ({ title }) => ({ title }),
      updateSessionPresentation: async () => {
        throw new Error("not used");
      },
      subscribe: () => () => undefined
    };
    const history = (completed: number) =>
      homeStatus({
        historicalIngestion: {
          codex: {
            lifecycle: "running",
            selected: 10,
            completed,
            skipped: 0,
            updatedAt: null,
            lastErrorCode: null,
            failingSince: null
          }
        }
      });
    desktopStatus.status = history(0);
    const render = await renderOwner();
    expect(
      container!.querySelector(".v1-nav-scroll")!.textContent
    ).not.toContain("Loading conversations…");
    expect(coin()).toBeNull();
    // A replacement read would still be pending when the initial one resolves.
    const next = deferred<PersonalDesktopProject[]>();
    listProjects.mockReturnValue(next.promise);
    listProjects.mockClear();
    for (const completed of [1, 2, 3]) {
      desktopStatus.status = history(completed);
      await render();
    }
    await act(async () => slow.resolve(groups));
    expect(coin()).not.toBeNull();
    expect(
      container!.querySelector(".v1-nav-scroll")!.textContent
    ).not.toContain("Loading conversations…");
    expect(listProjects).not.toHaveBeenCalled();
    desktopStatus.status = history(4);
    await render();
    expect(listProjects).toHaveBeenCalledOnce();
    await act(async () => next.resolve(groups));
  });

  it("opens History settings on a visible client via Show more and restores sidebar focus", async () => {
    const progress = {
      lifecycle: "running" as const,
      selected: 10,
      completed: 3,
      skipped: 0,
      updatedAt: null,
      lastErrorCode: null,
      failingSince: null
    };
    desktopStatus.status = homeStatus({
      claudeCode: { state: "healthy", configured: true },
      historicalIngestion: {
        codex: progress,
        claude: { ...progress, lifecycle: "failed" }
      }
    });
    await renderOwner();
    const click = (selector: string) =>
      act(async () =>
        document.querySelector<HTMLButtonElement>(selector)!.click()
      );
    const trigger = container!.querySelector(".history-trigger");
    await click(".history-trigger");
    expect(
      document.querySelector(".sidebar-history-popup")?.textContent
    ).not.toContain("Claude Code");
    await click(".sidebar-history-popup .history-more");
    expect(
      document.querySelector(".inspection")?.getAttribute("aria-label")
    ).toBe("Codex import status");
    expect(document.querySelector(".sidebar-history-popup")).toBeNull();
    const claude = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '.history-card [role="group"] button'
      )
    ].find((button) => button.textContent?.includes("Claude Code"));
    expect(claude?.textContent).toContain("Import failed");
    await click('button[aria-label="Close settings"]');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(document.activeElement).toBe(trigger);
  });
  it("refreshes sidebar status off Home, pauses while hidden and cleans up on unmount", async () => {
    vi.useFakeTimers();
    let hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const refresh = vi.fn(async () => undefined);
    await renderOwner(undefined, false, undefined, refresh);
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Recall activity"]')!
        .click()
    );
    expect(container!.querySelector(".v1-home")).toBeNull();
    expect(container!.querySelector(".history-trigger")).not.toBeNull();
    // happy-dom lacks the Web Animations API used by the Recall scroll area.
    for (const viewport of container!.querySelectorAll<HTMLElement>(
      '[data-slot="scroll-area-viewport"]'
    ))
      viewport.getAnimations = () => [];
    refresh.mockClear();
    await act(async () => vi.advanceTimersByTime(15000));
    expect(refresh).toHaveBeenCalledTimes(1);
    hidden = true;
    await act(async () => vi.advanceTimersByTime(30000));
    expect(refresh).toHaveBeenCalledTimes(1);
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(refresh).toHaveBeenCalledTimes(2);
    await act(async () => root!.unmount());
    root = undefined;
    await vi.advanceTimersByTimeAsync(15000);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it.each(["dismissed", "pending"] as const)(
    "closes the development tour preview on Skip without changing a %s tour",
    async (homeTour) => {
      const writeProfile = vi.fn(async (profile: V1Profile) => profile);
      const render = await renderOwner(
        {
          onboarding: { selections: {}, completed: true, homeTour }
        },
        true,
        writeProfile
      );
      const tour = () => document.querySelector("[data-home-tour]");
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>(
            ".v1-home-onboarding-actions button"
          )!
          .click();
      });
      const click = async (label: string) => {
        const button = [...tour()!.querySelectorAll("button")].find(
          (control) => control.textContent === label
        );
        expect(button).toBeDefined();
        await act(async () => button!.click());
      };
      await act(async () => {
        container!
          .querySelector(".v1-home-scene[data-entering]")!
          .dispatchEvent(new Event("animationend", { bubbles: true }));
      });
      expect(tour()?.getAttribute("data-home-tour")).toBe("1");
      await click("Skip tour");
      await render();
      expect(tour()).toBeNull();
      expect(writeProfile).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["a named Project", "Start tour"],
    ["No anchor", "Start tour"],
    ["No anchor", "skip tour"]
  ])(
    "offers the tour when a captured Conversation appears in %s and fades on %s",
    async (group, choice) => {
      const initialInventory = deferred<unknown>();
      inventoryLoad.pending = initialInventory.promise;
      const progress = (completed: number) => ({
        lifecycle: "running" as const,
        selected: 2,
        completed,
        skipped: 0,
        updatedAt: null,
        lastErrorCode: null,
        failingSince: null
      });
      desktopStatus.status = homeStatus({
        historicalIngestion: { codex: progress(0) }
      });
      const savedProfile = deferred<V1Profile>();
      const writeProfile = vi.fn((_profile: V1Profile) => savedProfile.promise);
      const render = await renderOwner(
        {
          onboarding: { selections: {}, completed: true, homeTour: "pending" }
        },
        false,
        writeProfile
      );
      const tour = () => document.querySelector("[data-home-tour]");
      const quietStart = () => container!.querySelector(".v1-home-onboarding");
      expect(tour()).toBeNull();
      expect(quietStart()?.getAttribute("data-phase")).toBe("preparing");
      await act(async () =>
        initialInventory.resolve({
          ...snapshot,
          projectsById: new Map([
            [localProject.id, localProject],
            [externalProject.id, { ...externalProject, threads: [] }]
          ])
        })
      );
      expect(quietStart()?.getAttribute("data-phase")).toBe("importing");
      expect(quietStart()?.textContent).toContain(
        "Making conversations searchable"
      );
      expect(
        container!.querySelector(".v1-nav-scroll")!.textContent
      ).not.toContain("Loading conversations…");
      expect(tour()).toBeNull();

      const importedProject =
        group === "a named Project"
          ? externalProject
          : { ...externalProject, namedProject: undefined };
      inventoryLoad.load = () => ({
        ...snapshot,
        projectsById: new Map([
          [localProject.id, localProject],
          [importedProject.id, importedProject]
        ])
      });
      desktopStatus.status = homeStatus({
        historicalIngestion: { codex: progress(1) }
      });
      await render();
      expect(tour()).toBeNull();
      expect(quietStart()?.getAttribute("data-phase")).toBe("ready");
      expect(quietStart()?.hasAttribute("inert")).toBe(false);
      expect(
        container!.querySelector('[data-home-tour-target="anchors"]')
          ?.textContent
      ).toBe("Anchors");
      const choices = [
        ...quietStart()!.querySelectorAll<HTMLButtonElement>(
          ".v1-home-onboarding-actions button"
        )
      ];
      expect(choices.map((button) => button.textContent)).toEqual([
        "Start tour",
        "skip tour"
      ]);
      await act(async () =>
        choices.find((button) => button.textContent === choice)!.click()
      );
      expect(tour()).toBeNull();
      expect(quietStart()?.hasAttribute("inert")).toBe(true);
      const home = container!.querySelector(".v1-home-scene[data-entering]");
      expect(home).not.toBeNull();
      await act(async () => {
        home!.dispatchEvent(new Event("animationend", { bubbles: true }));
      });
      expect(quietStart()).toBeNull();
      expect(
        container!.querySelector(".history-trigger")?.textContent
      ).toContain("Importing history");
      if (choice === "Start tour") {
        expect(tour()?.textContent).toContain(
          "Koed makes conversations from your connected AI clients searchable."
        );
        expect(writeProfile).not.toHaveBeenCalled();
      } else {
        expect(tour()).toBeNull();
        const saved = writeProfile.mock.calls[0]?.[0];
        expect(saved?.onboarding.homeTour).toBe("dismissed");
        await act(async () => savedProfile.resolve(saved!));
        expect(quietStart()).toBeNull();
        expect(tour()).toBeNull();
      }

      desktopStatus.status = homeStatus({
        historicalIngestion: { codex: progress(1) },
        lifecycle: { state: "stopped", message: "Stopped" }
      });
      await render();
      if (choice === "Start tour") {
        expect(tour()?.getAttribute("data-home-tour")).toBe("1");
        expect(tour()?.textContent).toContain(
          "Wait for Projects and Anchors to load."
        );
      } else expect(tour()).toBeNull();
    }
  );

  it.each(["unknown", "waiting", "completed"] as const)(
    "offers the tour with no captured Conversation when history import is %s",
    async (lifecycle) => {
      vi.useFakeTimers();
      inventoryLoad.load = () => ({
        ...snapshot,
        projectsById: new Map([[localProject.id, localProject]])
      });
      desktopStatus.status = homeStatus(
        {
          historicalIngestion: {
            codex: {
              lifecycle,
              selected:
                lifecycle === "waiting"
                  ? 2
                  : lifecycle === "completed"
                    ? 0
                    : null,
              completed: 0,
              skipped: 0,
              updatedAt: null,
              lastErrorCode: null,
              failingSince: null
            }
          }
        },
        { codex: {} }
      );
      await renderOwner({
        onboarding: { selections: {}, completed: true, homeTour: "pending" }
      });
      const phase = () =>
        container!
          .querySelector(".v1-home-onboarding")
          ?.getAttribute("data-phase");
      if (lifecycle !== "completed") {
        expect(phase()).toBe("importing");
        await act(async () => vi.advanceTimersByTime(30_000));
      }
      expect(phase()).toBe("ready");
      await act(async () =>
        container!
          .querySelector<HTMLButtonElement>(
            ".v1-home-onboarding-actions button"
          )!
          .click()
      );
      await act(async () =>
        container!
          .querySelector(".v1-home-scene[data-entering]")!
          .dispatchEvent(new Event("animationend", { bubbles: true }))
      );
      expect(container!.querySelector('[data-home-tour="1"]')).not.toBeNull();
    }
  );

  it("starts a replay before inventory loads and keeps step one available after a failed read", async () => {
    const initialInventory = deferred<unknown>();
    inventoryLoad.pending = initialInventory.promise;
    await renderOwner({
      onboarding: {
        selections: {},
        completed: true,
        homeTour: "pending-replay"
      }
    });
    expect(
      container!.querySelector('.v1-home-onboarding[data-phase="ready"]')
    ).not.toBeNull();
    expect(container!.querySelector("[data-home-tour]")).toBeNull();
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>(".v1-home-onboarding-actions button")!
        .click()
    );
    await act(async () =>
      container!
        .querySelector(".v1-home-scene[data-entering]")!
        .dispatchEvent(new Event("animationend", { bubbles: true }))
    );
    const stepOne = () => container!.querySelector('[data-home-tour="1"]');
    const next = () =>
      [...stepOne()!.querySelectorAll("button")].find(
        (button) => button.textContent === "Next"
      )!;
    expect(stepOne()?.textContent).toContain("Your conversations");
    expect(next().disabled).toBe(true);
    await act(async () =>
      initialInventory.resolve({
        ...snapshot,
        inventoryPhase: "empty",
        error: "Could not load inventory"
      })
    );
    expect(stepOne()).not.toBeNull();
    expect(next().disabled).toBe(true);
    const retryLoad = vi.fn(() => snapshot);
    inventoryLoad.load = retryLoad;
    const retry = [...container!.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry"
    )!;
    await act(async () => retry.click());
    expect(retryLoad).toHaveBeenCalledWith(undefined);
    expect(next().disabled).toBe(false);
    await act(async () => next().click());
    expect(document.querySelector('[data-home-tour="2"]')).not.toBeNull();
  });

  it.each(["on focus", "on selection"])(
    "revalidates a cached Conversation %s after a missed change notice",
    async (trigger) => {
      const first: PersonalDesktopConversationEvent = {
        id: uuid(1),
        actor: "user",
        eventType: "message",
        timestamp: "2026-07-23T00:00:00.000Z",
        sourceEventTime: null,
        sourceSequence: 1,
        content: "First captured message",
        contentPreview: "First captured message",
        invalidatedAt: null,
        metadata: {}
      };
      const second = {
        ...first,
        id: uuid(2),
        timestamp: "2026-07-23T00:00:01.000Z",
        sourceSequence: 2,
        content: "Second captured message"
      };
      const initialThread: PersonalDesktopProjectThread = {
        id: uuid(98),
        sessionId: uuid(98),
        name: "External captured Conversation",
        sourceAiClient: "codex",
        projectId: "unassigned",
        projectName: "Unresolved history",
        projectPath: null,
        projectAssignmentSource: null,
        eventCount: 1,
        invalidatedCount: 0,
        latestAt: first.timestamp,
        sample: "",
        presentation: null
      };
      let thread = initialThread;
      const detail = deferred<PersonalDesktopConversationEvent[]>();
      const loadEventPage = vi
        .fn(() => detail.promise)
        .mockResolvedValueOnce([first]);
      const api: PersonalDesktopApi = {
        listProjects: async () => [
          {
            id: initialThread.projectId,
            name: initialThread.projectName,
            path: null,
            eventCount: thread.eventCount,
            threads: [thread]
          }
        ],
        loadEventPage,
        updateSessionTitle: async ({ title }) => ({ title }),
        updateSessionPresentation: async () => {
          throw new Error("not used");
        },
        subscribe: () => () => undefined
      };
      inventoryLoad.realApi = api;
      await renderOwner();
      const conversation = () =>
        container!.querySelector<HTMLButtonElement>("[data-coin-conversation]");
      await vi.waitFor(() => expect(conversation()).not.toBeNull());
      const openCoin = async () => {
        await act(async () => conversation()!.click());
        const preview = container!.querySelector<HTMLButtonElement>(
          ".v1-home-inspector h3 button"
        );
        expect(preview?.textContent).toBe(initialThread.name);
        await act(async () => preview!.click());
      };
      await openCoin();
      expect(container!.textContent).toContain(first.content);
      expect(loadEventPage).toHaveBeenCalledOnce();

      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(loadEventPage).toHaveBeenCalledOnce();

      if (trigger === "on selection") {
        await act(async () =>
          container!
            .querySelector<HTMLButtonElement>('[aria-label="Koed, home"]')!
            .click()
        );
      }
      thread = { ...thread, eventCount: 2, latestAt: second.timestamp };
      await act(async () => window.dispatchEvent(new Event("focus")));
      if (trigger === "on selection") {
        expect(loadEventPage).toHaveBeenCalledOnce();
        await openCoin();
      }
      expect(inventoryLoad.conversationProps?.thread).toMatchObject({
        eventCount: 2
      });
      expect(loadEventPage).toHaveBeenCalledTimes(2);
      expect(container!.textContent).toContain(first.content);
      expect(container!.textContent).not.toContain(second.content);

      await act(async () => detail.resolve([first, second]));
      expect(container!.textContent).toContain(
        `${first.content} | ${second.content}`
      );
    }
  );

  it.each(["blocked", "failed"] as const)(
    "replaces Home recovery during installation and restores it when %s",
    async (phase) => {
      vi.useFakeTimers();
      const available: DesktopUpdateState = {
        status: "available",
        checkedAt: null,
        installedVersion: "1.0.0",
        release: { version: "1.1.0", summary: "", inApp: true }
      };
      let publish!: (state: DesktopUpdateState) => void;
      const render = await renderOwner(undefined, false, undefined, undefined, {
        getState: async () => available,
        checkForUpdates: vi.fn(),
        openReleasePage: vi.fn(),
        downloadUpdate: vi.fn(),
        installUpdate: vi.fn(),
        subscribe(listener) {
          publish = listener;
          return () => {};
        }
      });
      await act(async () =>
        publish({
          ...available,
          transfer: { phase: "installing", percent: 100 }
        })
      );
      desktopStatus.status = homeStatus({
        lifecycle: { state: "stopped", message: "Stopped" }
      });
      await render();
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(container!.textContent).toContain("Restarting Koed…");
      expect(container!.textContent).not.toContain("Start them in Settings");
      expect(container!.textContent).not.toContain("Services stopped");
      expect(container!.textContent).not.toContain("needs a hand");
      expect(container!.textContent).not.toContain("Start Koed");
      await act(async () =>
        publish({ ...available, transfer: { phase, percent: 100 } })
      );
      expect(container!.textContent).toContain("Ada needs a hand");
      expect(container!.textContent).toContain("Start Koed");
    }
  );

  it("waits for the replacement to restore services without offering a competing start", async () => {
    vi.useFakeTimers();
    desktopStatus.status = homeStatus({
      api: { state: "starting", url: "" },
      updateRecoveryPending: true,
      lifecycle: { state: "starting", message: "Restoring services" }
    });
    const render = await renderOwner();
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(container!.textContent).toContain("Making room for your Projects");
    expect(container!.textContent).not.toContain("needs a hand");
    expect(container!.textContent).not.toContain("Start Koed");

    desktopStatus.status = homeStatus({
      lifecycle: { state: "stopped", message: "Stopped" }
    });
    await render();
    expect(container!.textContent).toContain("Start Koed");
  });

  it("reveals recovery after the initial grace and does not hide it on returning Home", async () => {
    vi.useFakeTimers();
    desktopStatus.status = homeStatus({
      lifecycle: { state: "stopped", message: "Stopped" }
    });
    await renderOwner();
    expect(container!.textContent).toContain("Making room for your Projects");
    expect(container!.textContent).not.toContain("needs a hand");
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(container!.textContent).toContain("Ada needs a hand");
    expect(container!.querySelector(".v1-home-spinner")).toBeNull();
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Koed, home"]')!
        .click()
    );
    expect(container!.textContent).toContain("Ada needs a hand");
  });

  it("keeps background startup conflicts out of Home while retaining diagnostics", async () => {
    const failure = new Error("This item changed. Reload it and try again.");
    inventoryLoad.backgroundLoad = async () => {
      throw failure;
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await renderOwner();
    expect(container!.textContent).toContain("External captured Conversation");
    expect(container!.textContent).not.toContain(failure.message);
    expect(warn).toHaveBeenCalledWith(
      "Could not connect background updates.",
      failure
    );
  });

  it("does not let a successful background connection clear an inventory error", async () => {
    let connect!: () => void;
    inventoryLoad.backgroundLoad = () =>
      new Promise<void>((resolve) => {
        connect = resolve;
      });
    inventoryLoad.load = () => {
      throw new Error("Project inventory could not load");
    };
    await renderOwner();
    expect(container!.textContent).toContain(
      "Project inventory could not load"
    );
    await act(async () => connect());
    expect(container!.textContent).toContain(
      "Project inventory could not load"
    );
  });

  it("ignores background connection failures after their startup scope is disposed", async () => {
    let reject!: (cause: Error) => void;
    inventoryLoad.backgroundLoad = () =>
      new Promise((_, fail) => {
        reject = fail;
      });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await renderOwner();
    await act(async () => root!.unmount());
    root = undefined;
    await act(async () =>
      reject(new Error("This item changed. Reload it and try again."))
    );
    expect(warn).not.toHaveBeenCalled();
  });

  const failedInventory = {
    ...snapshot,
    error: "Inventory is unavailable",
    inventoryPhase: "empty"
  };
  it("shows the inventory once a background load recovers from a failed initial load", async () => {
    inventoryLoad.load = (options) =>
      options?.silent ? snapshot : failedInventory;
    await renderOwner();
    expect(container!.textContent).toContain("External captured Conversation");
  });
  it("recovers the inventory gate from a durable event after every load failed", async () => {
    inventoryLoad.load = () => failedInventory;
    await renderOwner();
    expect(container!.textContent).not.toContain(
      "External captured Conversation"
    );
    inventoryLoad.load = null;
    await act(async () =>
      inventoryLoad.collaborationListener?.(
        {},
        {
          kind: "realtime",
          realtimeUpdate: { type: "personal_memory_upserted" }
        }
      )
    );
    expect(container!.textContent).toContain("External captured Conversation");
    expect(inventoryLoad.durableRefresh).toHaveBeenCalledTimes(1);
    await act(async () =>
      inventoryLoad.collaborationListener?.(
        {},
        {
          kind: "realtime",
          realtimeUpdate: { type: "personal_memory_upserted" }
        }
      )
    );
    expect(inventoryLoad.durableRefresh).toHaveBeenCalledTimes(2);
  });
  it("hides the previous owner's inventory while the new owner's inventory loads", async () => {
    let scopeKey = "a".repeat(64);
    let statusChanged: (() => void) | undefined;
    Object.defineProperty(window, "koedDesktop", {
      configurable: true,
      value: {
        status: {
          subscribe: (listener: () => void) => {
            statusChanged = listener;
            return () => {};
          }
        },
        v1State: {
          readProfile: async () => ({
            agentName: "Ada",
            onboarding: { selections: {}, completed: true }
          }),
          readIdentity: async () => ({ ownerId: uuid(3), scopeKey }),
          readProvenance: async () => ({
            schemaVersion: 1,
            projects: {},
            conversations: {}
          })
        }
      }
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <V1App
          personalMemoryApi={{} as never}
          managedConversations={null}
          statusStore={{ refresh: async () => undefined } as never}
          themeStore={{ load: async () => undefined } as never}
        />
      )
    );
    expect(container.textContent).toContain("External captured Conversation");
    let finish!: (value: unknown) => void;
    inventoryLoad.pending = new Promise((resolve) => {
      finish = resolve;
    });
    scopeKey = "b".repeat(64);
    await act(async () => statusChanged!());
    expect(container.textContent).not.toContain(
      "External captured Conversation"
    );
    await act(async () =>
      finish({
        ...failedInventory,
        error: "New owner's inventory is unavailable"
      })
    );
    expect(container.textContent).not.toContain(
      "External captured Conversation"
    );
  });
  it("expands Projects without replacing the conversation pane", async () => {
    const namedId = uuid(30),
      requestId = uuid(31);
    const identity = {
      originatingDeploymentId: uuid(1),
      originatingDeviceId: uuid(2),
      originatingProfileId: uuid(3),
      folderId: uuid(4),
      directoryIncarnationId: uuid(5)
    };
    const reference = { ...identity, ownerUserId: uuid(3) };
    const named = {
      id: namedId,
      name: "Made here",
      ownerUserId: uuid(3),
      namedProject: { projectId: namedId, version: 1 },
      inclusionRules: [
        { target: { kind: "folder", folder: reference }, removedAt: null }
      ],
      eventCount: 0,
      threads: []
    } as unknown as DesktopProject;
    snapshot.projectsById.set(namedId, named);
    (snapshot.inventory.localFolders as unknown[]).push({
      identity,
      normalizedPath: "/tmp/koed-v1-project",
      capturedPath: "/tmp/koed-v1-project"
    });
    const registry: V1Provenance = {
      schemaVersion: 1,
      conversations: {},
      projects: {
        [requestId]: {
          requestId,
          name: "Made here",
          projectId: namedId,
          createdAt: new Date().toISOString()
        }
      }
    };
    Object.defineProperty(window, "koedDesktop", {
      configurable: true,
      value: {
        v1State: {
          readProfile: async () => ({
            agentName: "Ada",
            onboarding: { selections: {}, completed: true }
          }),
          readIdentity: async () => ({
            ownerId: uuid(3),
            scopeKey: "a".repeat(64)
          }),
          readProvenance: async () => registry
        },
        collaboration: {
          command: async () => ({}),
          subscribe: () => () => undefined
        }
      }
    });
    const managed = {
      launchOptions: async () => ({ operation: "launch_options", options }),
      readRecovery: async () => ({ operation: "recovery_read", value: "" })
    } as unknown as ManagedConversationDesktopApi;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <V1App
          personalMemoryApi={{} as never}
          managedConversations={managed}
          onboardingComplete
          statusStore={{ refresh: async () => undefined } as never}
          themeStore={{ load: async () => undefined } as never}
        />
      )
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    const rail = container.querySelector<HTMLButtonElement>(
      ".v1-nav-project-disclosure[aria-label='Expand Made here'], .v1-nav-project-disclosure[aria-label='Collapse Made here']"
    );
    expect(rail).not.toBeNull();
    await act(async () => rail!.click());
    expect(container.querySelector(".v1-project-page")).toBeNull();
    snapshot.projectsById.delete(namedId);
    (snapshot.inventory.localFolders as unknown[]).length = 0;
  });

  it("preserves pending Conversation intents without launching or inspecting them", async () => {
    const intent: V1ConversationIntent = {
      idempotencyKey: "pending",
      projectId: localProject.localProjectId!,
      contextKind: "independent",
      aiClientDriverId: "codex",
      aiClientInstanceId: "client-1",
      model: "model-1",
      reasoningEffort: null,
      permissionMode: "supervised",
      runnerKind: "local_device",
      initialPrompt: {
        clientUserMessageId: uuid(5),
        prompt: "Keep this",
        status: "reconciling",
        message: ""
      },
      createdAt: "2025-01-01T00:00:00Z"
    };
    const provenance: V1Provenance = {
      schemaVersion: 1,
      projects: {
        [uuid(6)]: {
          requestId: uuid(6),
          name: "Recovery sentinel",
          createdAt: "2025-01-01T00:00:00Z"
        }
      },
      conversations: {
        pending: intent,
        acknowledged: {
          ...intent,
          idempotencyKey: "acknowledged",
          executionId: uuid(4)
        }
      }
    };
    const start = vi.fn(async () => {
      throw new Error("unexpected launch");
    });
    const inspect = vi.fn(async () => {
      throw new Error("unexpected inspection");
    });
    const ackConversation = vi.fn();
    const storedProvenance = structuredClone(provenance);
    const readProvenance = vi.fn(async () => structuredClone(storedProvenance));
    const createProject = vi.fn(async () => {
      throw new Error("Recovery sentinel reached");
    });
    Object.defineProperty(window, "koedDesktop", {
      configurable: true,
      value: {
        v1State: {
          readProfile: async () => ({
            onboarding: { selections: {}, completed: true }
          }),
          readIdentity: async () => ({
            ownerId: uuid(3),
            scopeKey: "a".repeat(64)
          }),
          readProvenance,
          ackConversation
        }
      }
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <V1App
          personalMemoryApi={{ createProject } as never}
          managedConversations={{ start, inspect } as never}
          statusStore={{ refresh: async () => undefined } as never}
          themeStore={{ load: async () => undefined } as never}
        />
      )
    );
    await vi.waitFor(() => {
      expect(container!.textContent).toContain("Recovery sentinel reached");
    });
    expect(readProvenance).toHaveBeenCalled();
    expect(createProject).toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(ackConversation).not.toHaveBeenCalled();
    expect(storedProvenance.conversations).toEqual(provenance.conversations);
    expect(container.textContent).toContain("External captured Project");
  });

  it("shows external captures and returns to Home from them", async () => {
    const calls: string[] = [];
    const state: { profile: V1Profile; provenance: V1Provenance } = {
      profile: {
        agentName: "Ada",
        onboarding: { selections: {}, completed: true }
      },
      provenance: { schemaVersion: 1, conversations: {}, projects: {} }
    };
    const v1State = {
      readProfile: async () => state.profile,
      writeProfile: async (value: V1Profile) => (state.profile = value),
      readIdentity: async () => ({
        ownerId: uuid(3),
        scopeKey: "a".repeat(64)
      }),
      readProvenance: async () => state.provenance,
      putConversationIntent: async (intent: V1ConversationIntent) => {
        calls.push("intent");
        state.provenance = {
          ...state.provenance,
          conversations: {
            ...state.provenance.conversations,
            [intent.idempotencyKey]: intent
          }
        };
        return intent;
      },
      ackConversation: async ({
        idempotencyKey,
        executionId
      }: {
        idempotencyKey: string;
        executionId: string;
      }) => {
        calls.push("ack");
        const intent = {
          ...state.provenance.conversations[idempotencyKey]!,
          executionId
        };
        state.provenance = {
          ...state.provenance,
          conversations: {
            ...state.provenance.conversations,
            [idempotencyKey]: intent
          }
        };
        return intent;
      },
      saveInitialPrompt: async ({
        idempotencyKey,
        initialPrompt
      }: {
        idempotencyKey: string;
        initialPrompt: V1ConversationIntent["initialPrompt"];
      }) => {
        calls.push("prompt-persist");
        const intent = {
          ...state.provenance.conversations[idempotencyKey]!,
          initialPrompt
        };
        state.provenance = {
          ...state.provenance,
          conversations: {
            ...state.provenance.conversations,
            [idempotencyKey]: intent
          }
        };
        return intent;
      }
    };
    const managed = {
      launchOptions: async () => ({ operation: "launch_options", options }),
      start: async () => {
        calls.push("start");
        return {
          operation: "start",
          status: "ready",
          executionId: uuid(4),
          conversation: {
            executionId: uuid(4),
            projectId: localProject.localProjectId!,
            capturedSessionId: uuid(4),
            threadId: uuid(4)
          }
        };
      },
      send: async () => {
        calls.push("send");
        return {
          operation: "send",
          status: "queued",
          message: "",
          conversation: {
            executionId: uuid(4),
            projectId: localProject.localProjectId!,
            capturedSessionId: uuid(4),
            threadId: uuid(4)
          }
        };
      },
      writeDraft: async () => ({ operation: "draft_write", ok: true }),
      deleteDraft: async () => ({ operation: "draft_delete", ok: true }),
      readRecovery: async () => ({ operation: "recovery_read", value: "" }),
      writeRecovery: async () => ({ operation: "recovery_write", ok: true }),
      inspect: async () => ({
        operation: "inspect",
        status: "ready",
        executionId: uuid(4),
        conversation: {
          executionId: uuid(4),
          projectId: localProject.localProjectId!,
          capturedSessionId: uuid(4),
          threadId: uuid(4)
        }
      })
    } as unknown as ManagedConversationDesktopApi;
    Object.defineProperty(window, "koedDesktop", {
      configurable: true,
      value: {
        v1State,
        localAiClients: { list: async () => null },
        collaboration: {
          command: async () => ({}),
          subscribe: () => () => undefined
        },
        setup: { inspect: async () => ({}) }
      }
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <V1App
          personalMemoryApi={{} as never}
          managedConversations={managed}
          onboardingComplete
          statusStore={{ refresh: async () => undefined } as never}
          themeStore={{ load: async () => undefined } as never}
        />
      )
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(container.textContent).toContain("External captured Conversation");
    const captured = container.querySelector<HTMLButtonElement>(
      ".v1-nav-conversation"
    );
    await act(async () => captured!.click());
    expect(container.textContent).toContain("Conversation opened");
    expect(inventoryLoad.conversationProps?.managedConversations).toBeNull();
    expect(inventoryLoad.conversationProps?.managedDraft).toBeNull();
    expect(
      inventoryLoad.conversationProps?.onRetryManagedConversation
    ).toBeNull();
    expect(container.querySelector('[aria-label="Create Project"]')).toBeNull();
    expect(container.querySelector('[aria-label^="Projects for"]')).toBeNull();
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[aria-label="Koed, home"]')!
        .click()
    );
    // Home is the stage; there is no new-chat composer any more.
    expect(container.querySelector(".v1-home")).not.toBeNull();
    expect(container.querySelector('[aria-label="First message"]')).toBeNull();
    expect(
      container.querySelector(".v1-navigation-bar")?.querySelectorAll("button")
    ).toHaveLength(3);
  });
});
