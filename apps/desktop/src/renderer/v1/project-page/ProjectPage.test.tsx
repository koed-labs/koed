// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  PersonalDesktopApi,
  PersonalDesktopConversationRecall,
  PersonalDesktopConversationRecallData
} from "@koed-labs/shared/personal-desktop";
import type { DesktopProject } from "../../../project-memory-ui.js";
import type { ConversationSummaryCards } from "../conversation/use-conversation-summary.js";
import type { SidebarProject } from "../project-sidebar-model.js";
import { ProjectPage } from "./ProjectPage.js";

vi.mock("../conversation/ConversationSummaryCard.js", () => ({
  ConversationSummaryCard: ({
    projectId,
    sessionId,
    variant
  }: {
    projectId?: string;
    sessionId?: string;
    variant?: string;
  }) => (
    <section
      data-summary-variant={variant}
      data-project-id={projectId}
      data-session-id={sessionId}
    />
  )
}));

const now = new Date("2026-12-02T10:35:00Z");
const newer = "2026-12-02T10:29:00Z";
const searchable = "2026-12-02T10:24:00Z";
const older = "2026-11-30T14:40:00Z";
const active = "a6bae972-1661-4352-a59a-64fa3bf0e042";
const quiet = "fd564c8b-a482-4f49-b8fa-5b42dff467dc";
const activeTitle = "Explain Project membership";
const quietTitle = "Review the Project brief";
const ruleIds = [
  "9b13f909-cc9a-4a8d-a0bb-30a81460b56f",
  "e36ed4b0-0a8f-4192-9dd7-c3bc773957ed"
] as const;
const projectId = "286a8e0b-23ea-4516-8d13-207044771543";
const revisionId = "212403ad-2cc9-4077-808c-1a4f7a43cd01";

const rule = {
  projectId,
  version: 1,
  headRevisionId: revisionId,
  removedAt: null
};
const folder = {
  folderId: "02167b43-da16-4b0f-b5ec-d888814d7851",
  ownerUserId: "a6cb0a3b-f558-4570-8119-aec13c89f85a",
  originatingDeploymentId: "local",
  originatingDeviceId: "device",
  originatingProfileId: "profile",
  directoryIncarnationId: "desktop"
};
const group: SidebarProject = {
  id: projectId,
  name: "Koed",
  latestAt: newer,
  managed: true,
  conversations: [
    { sessionId: active, title: activeTitle, latestAt: newer, client: "codex" },
    { sessionId: quiet, title: quietTitle, latestAt: older, client: "claude" }
  ].map(({ sessionId, title, latestAt, client }) => ({
    key: `session:${sessionId}`,
    aliases: [`session:${sessionId}`],
    title,
    client: client === "codex" ? "codex" : "claude",
    latestAt,
    route: { kind: "conversation", sessionId },
    sessionId,
    projectName: "Koed"
  }))
};
const project: DesktopProject = {
  id: projectId,
  name: "Koed",
  path: null,
  eventCount: 10,
  catalogued: true,
  discoveredAt: null,
  lastSeenAt: null,
  localProjectId: null,
  branch: null,
  remoteDisplay: null,
  isWorktree: false,
  inclusionRules: [
    {
      ...rule,
      inclusionId: ruleIds[0],
      target: {
        kind: "repository",
        repository: {
          kind: "portable_repository",
          key: "github.com/org/koed",
          root: "/projects/koed",
          branch: "main",
          reason: "upstream",
          checkoutId: null,
          originatingDeviceId: "device",
          selectedRemote: "origin",
          anchorDisplay: "github.com/org/koed"
        }
      }
    },
    {
      ...rule,
      inclusionId: ruleIds[1],
      target: { kind: "folder", folder },
      folderContext: {
        reference: folder,
        capturedPath: "/projects/desktop",
        normalizedPath: "/projects/desktop"
      }
    }
  ],
  threads: group.conversations.map((row, index) => ({
    id: row.key,
    name: row.title,
    sessionId: row.sessionId!,
    sourceAiClient: row.client === "codex" ? "codex" : "claude-code",
    projectId,
    projectName: "Koed",
    projectPath: null,
    projectAssignmentSource: null,
    eventCount: 5,
    invalidatedCount: 0,
    latestAt: row.latestAt,
    sample: "",
    presentation: null,
    membershipReasons:
      index === 0
        ? [
            { inclusionId: ruleIds[0], revisionId, kind: "repository" },
            { inclusionId: ruleIds[1], revisionId, kind: "folder" }
          ]
        : [{ inclusionId: "direct", revisionId, kind: "session" }]
  }))
};
const activeRecall: PersonalDesktopConversationRecall = {
  sessionId: active,
  latestCapture: { id: "turn", timestamp: newer, text: "Show its Git Anchor?" },
  latestSearchableAt: searchable,
  captureCount: 4,
  searchableCaptureCount: 2,
  lcmCaptureCount: 2,
  memoryEvents: [
    {
      id: "event",
      timestamp: searchable,
      text: "Both Anchors were verified",
      transcriptIds: ["source-turn"],
      searchable: true
    }
  ],
  lcmSummaries: [
    {
      id: "summary",
      timestamp: searchable,
      text: "Keep both Project membership reasons.",
      transcriptIds: ["source-turn"],
      memoryEventIds: ["event"],
      searchable: true,
      depth: 0,
      startAt: searchable
    }
  ],
  memoryQuestions: [
    {
      id: "question-new",
      text: "How do overlapping Anchors work?",
      createdAt: searchable
    },
    {
      id: "question-old",
      text: "How do I add a Conversation?",
      createdAt: "2026-12-02T10:19:00Z"
    }
  ]
};
const quietRecall: PersonalDesktopConversationRecall = {
  ...activeRecall,
  sessionId: quiet,
  latestCapture: {
    id: "old-turn",
    timestamp: older,
    text: "Keep the Project goal visible."
  },
  latestSearchableAt: null,
  searchableCaptureCount: 0,
  lcmCaptureCount: 0,
  memoryEvents: [],
  lcmSummaries: [],
  memoryQuestions: [
    {
      id: "question-quiet",
      text: "What is the Project goal?",
      createdAt: older
    }
  ]
};

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now.getTime());
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it("keeps Recall details and opens the Conversation from its title without showing snippets", async () => {
  const loadConversationRecall = vi.fn(async () => ({
    conversations: [quietRecall, activeRecall],
    indexAvailable: true
  }));
  const api = { loadConversationRecall } as unknown as PersonalDesktopApi;
  const onOpenConversation = vi.fn();
  const onOpenQuestion = vi.fn();
  await act(async () =>
    root.render(
      <ProjectPage
        project={project}
        group={group}
        api={api}
        revision={1}
        onOpenConversation={onOpenConversation}
        onOpenQuestion={onOpenQuestion}
      />
    )
  );
  expect(loadConversationRecall).toHaveBeenCalledWith({
    sessionIds: [active, quiet]
  });
  const rows = [...container.querySelectorAll(".v1-project-conversation")];
  const recent = rows[0]!;
  const compact = rows[1]!;
  expect(container.querySelector(".v1-project-active-clients")).toBeNull();
  expect(container.textContent).not.toContain("active in the last 24h");
  expect(recent.querySelector("h3")?.textContent).toBe(activeTitle);
  expect(recent.textContent).toContain("Partly searchable");
  expect(recent.textContent).not.toMatch(/Latest capture|Latest searchable/);
  expect(recent.textContent).not.toContain("Both Anchors were verified");
  expect(recent.textContent).not.toContain("Show its Git Anchor?");
  expect(container.textContent).not.toContain(
    "Keep both Project membership reasons."
  );
  expect(container.querySelector(".v1-project-row-disclosure")).toBeNull();
  expect(container.querySelector(".v1-project-activity-timeline")).toBeNull();
  expect(container.querySelector(".v1-project-evidence-links")).toBeNull();
  const title = recent.querySelector<HTMLButtonElement>("h3 button")!;
  await act(async () => title.click());
  expect(onOpenConversation).toHaveBeenLastCalledWith(group.conversations[0]);

  const chooser = recent.querySelector<HTMLDetailsElement>("details")!;
  chooser.open = true;
  const [firstQuestion, secondQuestion] =
    recent.querySelectorAll<HTMLButtonElement>(
      ".v1-project-questions li button"
    );
  expect(firstQuestion?.textContent).toContain(
    "How do overlapping Anchors work?"
  );
  await act(async () => secondQuestion?.click());
  expect(onOpenQuestion).toHaveBeenCalledWith("question-old", secondQuestion);
  const singleQuestion = compact.querySelector<HTMLButtonElement>(
    ".v1-project-question-trigger"
  )!;
  await act(async () => singleQuestion.click());
  expect(onOpenQuestion).toHaveBeenCalledWith("question-quiet", singleQuestion);
});

it("scopes the Project summary and expandable Conversation summaries independently of Recall details", async () => {
  let resolveActivity!: (value: PersonalDesktopConversationRecallData) => void;
  const activity = new Promise<PersonalDesktopConversationRecallData>(
    (resolve) => {
      resolveActivity = resolve;
    }
  );
  const loadConversationRecall = vi.fn(() => activity);
  await act(async () =>
    root.render(
      <ProjectPage
        project={project}
        group={group}
        api={{ loadConversationRecall } as unknown as PersonalDesktopApi}
        revision={1}
        summaryCards={
          {
            resources: { project: {}, conversation: {} }
          } as unknown as ConversationSummaryCards
        }
        onOpenConversation={() => {}}
        onOpenQuestion={() => {}}
      />
    )
  );
  const [recent, older] = container.querySelectorAll(
    ".v1-project-conversation"
  );
  const disclosure = (row: Element) =>
    row.querySelector<HTMLButtonElement>(".v1-project-row-disclosure")!;
  const body = (row: Element) =>
    row.querySelector<HTMLElement>(".v1-project-conversation-body")!;

  const projectSummary = container.querySelector(
    '[data-summary-variant="project"]'
  );
  expect(projectSummary?.getAttribute("data-project-id")).toBe(projectId);
  expect(projectSummary?.hasAttribute("data-session-id")).toBe(false);
  expect(
    body(recent!)
      .querySelector('[data-summary-variant="row"]')
      ?.getAttribute("data-session-id")
  ).toBe(active);
  expect(body(older!).querySelector('[data-summary-variant="row"]')).toBeNull();
  expect(disclosure(recent!).getAttribute("aria-expanded")).toBe("true");
  expect(disclosure(older!).getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    disclosure(recent!).click();
    disclosure(older!).click();
  });
  expect(body(older!).hidden).toBe(false);
  expect(
    body(older!)
      .querySelector('[data-summary-variant="row"]')
      ?.getAttribute("data-session-id")
  ).toBe(quiet);

  await act(async () =>
    resolveActivity({
      conversations: [quietRecall, activeRecall],
      indexAvailable: true
    })
  );
  expect(body(recent!).hidden).toBe(true);
  expect(body(older!).hidden).toBe(false);
  expect(body(older!).textContent).not.toContain(
    "Keep the Project goal visible."
  );
});

it("restores the Anchor floor, its read-only preview, and canonical Conversation links", async () => {
  const onOpenConversation = vi.fn();
  const sourceSessionId = "0ddac96a-dcf7-4054-9f25-be77769dd74c";
  const mappedGroup = {
    ...group,
    conversations: group.conversations.map((row) =>
      row.sessionId === active
        ? { ...row, sourceSessionIds: [sourceSessionId] }
        : row
    )
  };
  const sourceProject = {
    ...project,
    threads: project.threads.map((thread) =>
      thread.sessionId === active
        ? { ...thread, sessionId: sourceSessionId }
        : thread
    )
  };
  await act(async () =>
    root.render(
      <ProjectPage
        project={sourceProject}
        group={mappedGroup}
        api={null}
        revision={1}
        onOpenConversation={onOpenConversation}
        onOpenQuestion={() => {}}
      />
    )
  );
  expect(container.querySelector(".v1-project-floor")).toBeNull();
  const anchors = container.querySelector<HTMLButtonElement>(
    ".v1-project-anchors-disclosure"
  )!;
  await act(async () => anchors.click());
  expect(anchors.getAttribute("aria-expanded")).toBe("true");
  const floor = container.querySelector(".v1-project-floor")!;
  expect(floor.querySelectorAll(".v1-project-glow")).toHaveLength(3);
  const coins = [
    ...floor.querySelectorAll<HTMLButtonElement>("button.v1-project-coin")
  ];
  expect(coins).toHaveLength(2);
  const sharedCoin = coins.find((coin) =>
    coin.getAttribute("aria-label")?.startsWith(activeTitle)
  )!;
  expect(sharedCoin.getAttribute("aria-label")).toContain("projects/desktop");
  expect(sharedCoin.getAttribute("aria-label")).toContain(
    "github.com/org/koed"
  );
  expect(
    coins
      .find((coin) => coin.getAttribute("aria-label")?.startsWith(quietTitle))
      ?.getAttribute("aria-label")
  ).toContain("added directly");
  const inspector = container.querySelector(".v1-project-inspector")!;
  expect(inspector.querySelector(".v1-project-list")).toBeNull();

  const anchor = floor.querySelector<HTMLButtonElement>(
    '[aria-label^="Git Anchor "]'
  )!;
  await act(async () => anchor.click());
  const preview = inspector.querySelector<HTMLButtonElement>(
    '[aria-pressed="false"]'
  )!;
  await act(async () => preview.click());
  expect(inspector.querySelector('[role="status"]')?.textContent).toContain(
    "No Conversation leaves Koed"
  );
  expect(floor.querySelectorAll(".v1-project-glow[data-off]")).toHaveLength(1);
  expect(inspector.textContent).not.toContain("Remove Anchor");
  await act(async () => preview.click());
  expect(floor.querySelector(".v1-project-glow[data-off]")).toBeNull();

  await act(async () => sharedCoin.click());
  const open = [
    ...inspector.querySelectorAll<HTMLButtonElement>("button")
  ].find((button) => button.textContent === "Open Conversation")!;
  await act(async () => open.click());
  expect(onOpenConversation).toHaveBeenCalledWith(mappedGroup.conversations[0]);
  await act(async () => {
    open.focus();
    open.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
  });
  expect(document.activeElement).toBe(sharedCoin);
});

it("appends Conversations at the scroll boundary and keeps per-batch Recall status", async () => {
  const observed: Array<{
    callback: IntersectionObserverCallback;
    root?: Element | Document | null;
    target?: Element;
  }> = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      entry: (typeof observed)[number];
      constructor(
        callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit
      ) {
        this.entry = { callback, root: options?.root };
        observed.push(this.entry);
      }
      observe(target: Element) {
        this.entry.target = target;
      }
      unobserve() {}
      disconnect() {
        this.entry.target = undefined;
      }
    }
  );
  try {
    const conversations = Array.from({ length: 78 }, (_, index) => {
      const sessionId = `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
      return {
        ...group.conversations[0]!,
        key: `session:${sessionId}`,
        aliases: [`session:${sessionId}`],
        title: `Conversation ${index + 1}`,
        sessionId,
        route: { kind: "conversation", sessionId } as const
      };
    });
    const expandedGroup = { ...group, conversations };
    const loadConversationRecall = vi.fn<
      NonNullable<PersonalDesktopApi["loadConversationRecall"]>
    >(async ({ sessionIds }) => ({
      indexAvailable: true,
      conversations: sessionIds.map((sessionId) => ({
        ...activeRecall,
        sessionId,
        memoryQuestions: []
      }))
    }));
    const api = { loadConversationRecall } as unknown as PersonalDesktopApi;
    const render = async (isActive: boolean) => {
      await act(async () =>
        root.render(
          <ProjectPage
            project={project}
            group={expandedGroup}
            api={api}
            active={isActive}
            revision={1}
            onOpenConversation={() => {}}
            onOpenQuestion={() => {}}
          />
        )
      );
    };
    const rows = () =>
      container.querySelectorAll(".v1-project-conversation-list > li");
    const fallback = () =>
      container.querySelector<HTMLButtonElement>(".v1-project-load-more");
    const showEnd = () =>
      act(async () => {
        const boundary = observed.find(({ target }) => target === fallback());
        expect(boundary?.root).toBe(
          container.querySelector(".v1-project-page")
        );
        boundary!.callback(
          [
            {
              isIntersecting: true,
              target: boundary!.target
            } as IntersectionObserverEntry
          ],
          {} as IntersectionObserver
        );
      });

    await render(true);
    expect(rows()).toHaveLength(25);
    const first = rows()[0];
    expect(first?.textContent).toContain("Partly searchable");
    await showEnd();
    expect(rows()).toHaveLength(50);
    await showEnd();
    expect(rows()).toHaveLength(75);
    expect(rows()[0]).toBe(first);
    expect(rows()[51]?.textContent).toContain("Partly searchable");

    await act(async () => fallback()?.click());
    expect(rows()).toHaveLength(78);
    expect(fallback()).toBeNull();
    expect(document.activeElement?.textContent).toBe("Conversation 76");
    expect(
      loadConversationRecall.mock.calls.map(
        ([request]) => request.sessionIds.length
      )
    ).toEqual([25, 25, 25, 3]);
    expect(
      new Set(
        loadConversationRecall.mock.calls.flatMap(
          ([request]) => request.sessionIds
        )
      ).size
    ).toBe(78);

    await render(false);
    await render(true);
    expect(rows()).toHaveLength(78);
    expect(rows()[0]).toBe(first);
    expect(first?.textContent).toContain("Partly searchable");
  } finally {
    vi.unstubAllGlobals();
  }
});
