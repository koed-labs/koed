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
import { SidebarPinsContext } from "../use-sidebar-pins.js";
import { ProjectPage } from "./ProjectPage.js";
import { buildProjectStage } from "./project-stage-model.js";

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

it("labels the Grok Build icon in Project Conversations", async () => {
  const api = {
    loadConversationRecall: async () => ({
      conversations: [],
      indexAvailable: true
    })
  } as unknown as PersonalDesktopApi;
  await act(async () =>
    root.render(
      <ProjectPage
        project={project}
        group={{
          ...group,
          conversations: [{ ...group.conversations[0]!, client: "grok-build" }]
        }}
        api={api}
        revision={1}
        onOpenConversation={vi.fn()}
        onOpenQuestion={vi.fn()}
      />
    )
  );
  const icon = container.querySelector('.v1-project-client-mark[role="img"]');
  expect(icon?.getAttribute("title")).toBe("Grok Build");
  expect(icon?.getAttribute("aria-label")).toBe("Grok Build");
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
  const recentDate = recent.querySelector(
    ".v1-project-conversation-head > time"
  );
  expect(recentDate?.getAttribute("datetime")).toBe(newer);
  const recentMarker = recentDate?.nextElementSibling;
  expect(recentMarker?.querySelector(".sr-only")?.textContent).toBe(
    "Partly recallable"
  );
  expect(
    recent.querySelector(
      '.v1-conversation-recall-status[data-tone="partial"] .v1-recall-marker'
    )
  ).not.toBeNull();
  expect(
    container.querySelector(".v1-project-recall-heading [role=status]")
  ).toBeNull();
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

it("puts pinned Conversations first and reads Project Recall once independently of the rows", async () => {
  const loadConversationRecall = vi.fn<
    NonNullable<PersonalDesktopApi["loadConversationRecall"]>
  >(async (input) =>
    input.projectId
      ? {
          conversations: [],
          indexAvailable: true,
          projectRecall: {
            conversationCount: input.sessionIds.length,
            recallableCount: input.sessionIds.length,
            fullyRecallableCount: input.sessionIds.length
          }
        }
      : {
          conversations: [activeRecall, quietRecall].map((recall) => ({
            ...recall,
            searchableCaptureCount: recall.captureCount
          })),
          indexAvailable: true
        }
  );
  const api = { loadConversationRecall } as unknown as PersonalDesktopApi;
  const namedProject: DesktopProject = {
    ...project,
    namedProject: {
      projectId,
      name: project.name,
      version: 1,
      headRevisionId: revisionId,
      deletedAt: null,
      createdAt: older,
      updatedAt: newer
    }
  };
  const render = async (pins: string[]) =>
    act(async () =>
      root.render(
        <SidebarPinsContext.Provider
          value={{ pins, toggle: () => false, ready: true, error: null }}
        >
          <ProjectPage
            project={namedProject}
            group={group}
            api={api}
            revision={1}
            onOpenConversation={() => {}}
            onOpenQuestion={() => {}}
          />
        </SidebarPinsContext.Provider>
      )
    );
  const titles = () =>
    Array.from(
      container.querySelectorAll(".v1-project-conversation h3 button"),
      (button) => button.textContent
    );
  await render([]);
  expect(titles()).toEqual([activeTitle, quietTitle]);
  const status = container.querySelector(
    ".v1-project-recall-heading .v1-conversation-recall-status"
  );
  const track = container.querySelector(".v1-project-conversation-rail")!;
  expect(status?.parentElement?.querySelector("h2")?.textContent).toBe(
    "Conversations"
  );
  expect(track.querySelectorAll(".v1-project-conversation")).toHaveLength(2);
  expect(status?.textContent).toBe(
    "All captured Conversations available for Recall"
  );
  expect(status?.getAttribute("data-tone")).toBe("ready");
  expect(
    container.querySelectorAll(
      '.v1-project-conversation-head [data-tone="ready"]'
    )
  ).toHaveLength(2);
  expect(
    status?.querySelector('button[aria-label="Recall coverage details"]')
  ).not.toBeNull();
  expect(loadConversationRecall).toHaveBeenCalledWith({
    projectId,
    sessionIds: [active, quiet]
  });

  await render([`session:${quiet}`]);
  expect(titles()).toEqual([quietTitle, activeTitle]);
  expect(
    container.querySelector(
      '.v1-project-conversation-head > [aria-label="Pinned"]'
    )
  ).not.toBeNull();
  await render([]);
  expect(titles()).toEqual([activeTitle, quietTitle]);
  expect(loadConversationRecall).toHaveBeenCalledTimes(2);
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
  const heading = container.querySelector(".v1-project-recall-heading")!;
  expect(heading.textContent).toContain("Checking Recall…");
  expect(
    heading.querySelector('button[aria-label="Recall coverage details"]')
  ).toBeNull();
  expect(
    recent?.querySelector(
      '.v1-conversation-recall-status[data-tone="checking"]'
    )
  ).not.toBeNull();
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
  expect(
    recent?.querySelector(".v1-project-conversation-head")?.firstElementChild
  ).toBe(disclosure(recent!));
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

it("keeps the Anchor controls and expanded map together below the Project title", async () => {
  const onOpenAnchor = vi.fn();
  const onOpenConversationSettings = vi.fn();
  await act(async () =>
    root.render(
      <ProjectPage
        project={project}
        group={group}
        api={null}
        revision={1}
        summaryCards={
          {
            resources: { project: {} }
          } as unknown as ConversationSummaryCards
        }
        onOpenAnchor={onOpenAnchor}
        onOpenConversationSettings={onOpenConversationSettings}
        onOpenConversation={() => {}}
        onOpenQuestion={() => {}}
      />
    )
  );
  const header = container.querySelector(".v1-project-page-hero")!;
  const anchors = container.querySelector(".v1-project-anchors")!;
  const controls = anchors.querySelector(".v1-project-anchor-controls")!;
  const chip = controls.querySelector<HTMLButtonElement>(
    'button[title="github.com/org/koed"]'
  )!;
  const direct = controls.querySelector<HTMLButtonElement>(
    'button[title="1 Conversation added directly"]'
  )!;
  const disclosure = controls.querySelector<HTMLButtonElement>(
    'button[aria-label="Show Anchor map"]'
  )!;
  const panel = anchors.querySelector<HTMLElement>(".v1-project-anchor-map")!;
  expect(header.nextElementSibling).toBe(anchors);
  expect(controls.firstElementChild).toBe(disclosure);
  expect(controls.nextElementSibling).toBe(panel);
  expect(direct.textContent).toBe("+1 direct");
  expect(controls.textContent).not.toContain("Settings");
  expect(disclosure.getAttribute("aria-controls")).toBe(panel.id);
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  expect(panel.hidden).toBe(true);
  expect(panel.childElementCount).toBe(0);
  expect(anchors.nextElementSibling?.getAttribute("data-summary-variant")).toBe(
    "project"
  );
  await act(async () => chip.click());
  expect(onOpenAnchor).toHaveBeenCalledWith(ruleIds[0], chip);
  expect(panel.hidden).toBe(true);

  await act(async () => disclosure.click());
  expect(disclosure.getAttribute("aria-expanded")).toBe("true");
  expect(panel.hidden).toBe(false);
  const anchor = panel.querySelector<HTMLButtonElement>(
    '.v1-project-floor [aria-label^="Git Anchor "]'
  )!;
  await act(async () => anchor.click());
  expect(anchor.getAttribute("aria-pressed")).toBe("true");

  await act(async () => disclosure.click());
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  expect(panel.hidden).toBe(true);
  await act(async () => disclosure.click());
  expect(panel.hidden).toBe(false);
  expect(anchor.isConnected).toBe(true);
  expect(anchor.getAttribute("aria-pressed")).toBe("true");
  await act(async () => direct.click());
  expect(onOpenAnchor).toHaveBeenCalledWith(null, direct);
  expect(onOpenConversationSettings).not.toHaveBeenCalled();
  expect(panel.hidden).toBe(false);
});

async function renderPackedMap(count: number) {
  const threads = Array.from({ length: count }, (_, index) => ({
    ...project.threads[0]!,
    id: `thread-${index}`,
    sessionId: `session-${index}`,
    name: `Conversation ${index}`,
    latestAt: new Date(Date.UTC(2026, 10, 26 - index)).toISOString()
  }));
  const largerProject = { ...project, threads };
  const conversations = threads.map((thread) => ({
    ...group.conversations[0]!,
    key: thread.id,
    aliases: [thread.id],
    title: thread.name,
    sessionId: thread.sessionId,
    latestAt: thread.latestAt
  }));
  const onOpenConversation = vi.fn();
  await act(async () =>
    root.render(
      <ProjectPage
        project={largerProject}
        group={{ ...group, conversations }}
        api={null}
        revision={1}
        summaryCards={
          {
            resources: { conversation: {} }
          } as unknown as ConversationSummaryCards
        }
        onOpenConversation={onOpenConversation}
        onOpenQuestion={() => {}}
      />
    )
  );
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Show Anchor map"]')!
      .click()
  );
  const map = container.querySelector(".v1-project-anchor-map")!;
  return { map, largerProject, conversations, onOpenConversation };
}

it("opens a treasure chest into rolls and closes it from a released coin", async () => {
  const { map } = await renderPackedMap(304);
  const packed = () =>
    Array.from(
      map.querySelectorAll<HTMLButtonElement>("button.v1-project-roll")
    );
  const loose = () => map.querySelectorAll("button.v1-project-coin").length;
  const action = (name: string) =>
    Array.from(map.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === name
    )!;
  const chest = packed()[4]!;
  expect(chest.getAttribute("aria-label")).toBe(
    "Treasure chest of 200 Conversations"
  );
  expect(chest.querySelector("svg")).toBeTruthy();
  await act(async () => chest.click());
  await act(async () => action("Open chest").click());
  expect(packed().map((button) => button.getAttribute("aria-label"))).toEqual(
    Array(14).fill("Roll of 20 Conversations")
  );
  expect(document.activeElement).toBe(packed()[4]);
  expect(loose()).toBe(24);
  await act(async () => packed()[6]!.click());
  await act(async () => action("Unroll coins").click());
  expect(packed()).toHaveLength(13);
  expect(loose()).toBe(44);
  await act(async () => action("Close chest").click());
  expect(document.activeElement).toBe(packed()[4]);
  expect(packed()).toHaveLength(5);
  expect(packed()[4]?.getAttribute("aria-label")).toBe(
    "Treasure chest of 200 Conversations"
  );
  expect(loose()).toBe(24);
});

it("unrolls only the selected roll and previews a released Conversation in its expanded row", async () => {
  const { map, largerProject, conversations, onOpenConversation } =
    await renderPackedMap(84);
  const rolls = map.querySelectorAll<HTMLButtonElement>(
    "button.v1-project-roll"
  );
  const loose = map.querySelectorAll("button.v1-project-coin").length;
  const released = buildProjectStage(largerProject, now).clusters.flatMap(
    ({ rolls }) => rolls
  )[0]!;
  expect(rolls).toHaveLength(3);
  expect(map.querySelector('[aria-label="Reading a coin"]')).toBeNull();
  await act(async () => rolls[0]!.click());
  const footer = map.querySelector(".v1-project-roll-preview")!;
  expect(map.querySelector(".v1-project-inspector")).toBeNull();
  expect(footer.querySelector("strong")?.textContent).toBe(
    `${released.coins.length} Conversations`
  );
  expect(footer.textContent).toMatch(/Last active Oct.*Nov/);
  expect(
    footer.querySelector(".v1-project-roll-sprite")?.firstElementChild
  ).toBeTruthy();
  const unroll = footer.querySelector<HTMLButtonElement>("button")!;
  expect(unroll.textContent).toBe("Unroll coins");
  await act(async () => unroll.click());
  expect(footer.isConnected).toBe(false);
  expect(rolls[0]!.isConnected).toBe(false);
  expect(rolls[1]!.isConnected).toBe(true);
  expect(rolls[2]!.isConnected).toBe(true);
  expect(map.querySelectorAll("button.v1-project-coin")).toHaveLength(
    loose + released.coins.length
  );
  const releasedRow = conversations.find(
    (row) => row.sessionId === released.coins[0]!.sessionId
  )!;
  const coin = Array.from(
    map.querySelectorAll<HTMLButtonElement>("button.v1-project-coin")
  ).find((coin) =>
    coin.getAttribute("aria-label")?.startsWith(`${releasedRow.title},`)
  )!;
  expect(document.activeElement).toBe(coin);
  await act(async () => coin.click());
  const preview = map.querySelector(".v1-project-conversation")!;
  expect(preview.querySelector(".v1-project-row-disclosure")).toBeNull();
  expect(
    preview
      .querySelector("[data-summary-variant=row]")
      ?.getAttribute("data-session-id")
  ).toBe(releasedRow.sessionId);
  const title = preview.querySelector<HTMLButtonElement>("h3 button")!;
  expect(title.textContent).toBe(releasedRow.title);
  await act(async () => title.click());
  expect(onOpenConversation).toHaveBeenCalledWith(releasedRow);
  await act(async () =>
    map.querySelector<HTMLElement>(".v1-project-floor")!.click()
  );
  expect(coin.getAttribute("aria-pressed")).toBe("false");
  expect(preview.isConnected).toBe(false);
  await act(async () => coin.click());
  const rollUp = map.querySelector<HTMLButtonElement>(
    ".v1-project-roll-up button"
  )!;
  expect(rollUp.textContent).toContain("Roll up");
  await act(async () => rollUp.click());
  expect(map.querySelectorAll("button.v1-project-coin")).toHaveLength(loose);
  expect(map.querySelectorAll("button.v1-project-roll")).toHaveLength(3);
  expect(map.querySelector(".v1-project-roll-up")).toBeNull();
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
    >(async ({ sessionIds }) => {
      return {
        indexAvailable: true,
        conversations: sessionIds.map((sessionId) => {
          const fullyRecallable = Number(sessionId.slice(-12)) >= 60;
          return {
            ...activeRecall,
            sessionId,
            searchableCaptureCount: fullyRecallable
              ? activeRecall.captureCount
              : activeRecall.searchableCaptureCount,
            memoryQuestions: []
          };
        })
      };
    });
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
    expect(loadConversationRecall).toHaveBeenCalledTimes(1);
    const first = rows()[0];
    expect(first?.textContent).toContain("Partly recallable");
    await showEnd();
    expect(rows()).toHaveLength(50);
    expect(loadConversationRecall).toHaveBeenCalledTimes(2);
    await showEnd();
    expect(rows()).toHaveLength(75);
    expect(loadConversationRecall).toHaveBeenCalledTimes(3);
    expect(rows()[0]).toBe(first);
    expect(rows()[51]?.textContent).toContain("Partly recallable");

    await act(async () => fallback()?.click());
    expect(rows()).toHaveLength(78);
    expect(
      rows()[77]?.querySelector(".v1-conversation-recall-status")?.textContent
    ).toBe("Recallable");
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
    expect(first?.textContent).toContain("Partly recallable");
  } finally {
    vi.unstubAllGlobals();
  }
});
