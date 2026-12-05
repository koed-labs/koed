// @vitest-environment happy-dom
import { act, type ReactNode, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { V1ConversationSurface } from "./runtime.js";
import type {
  DesktopConversationEvent,
  DesktopConversationTimelineItem
} from "../../desktop-conversation.js";
import type { DesktopThreadGroup } from "../../project-memory-ui.js";
import type { PersonalDesktopConversationRecall } from "@koed-labs/shared/personal-desktop";
const timelineMock = vi.hoisted(() => ({
  scrollToEnd: vi.fn(),
  scrollToLatest: vi.fn(),
  retryOlder: vi.fn(() => true),
  onLoadOlder: null as null | (() => Promise<void> | void),
  onLoadingOlderChange: null as null | ((loading: boolean) => void),
  onAtEndChange: null as null | ((atEnd: boolean) => void),
  onAtLatestChange: null as null | ((atLatest: boolean) => void)
}));
vi.mock("../conversation/VirtualizedTimeline.js", async () => {
  const React = await import("react");
  return {
    VirtualizedTimeline: ({
      events,
      renderEvent,
      controllerRef,
      onAtEndChange,
      onAtLatestChange,
      onLoadOlder,
      onLoadingOlderChange
    }: {
      controllerRef?: Ref<{
        retryOlder: () => boolean;
        scrollToEnd: () => void;
        scrollToLatest: () => void;
      }>;
      onAtEndChange?: (atEnd: boolean) => void;
      onAtLatestChange?: (atLatest: boolean) => void;
      onLoadOlder?: () => Promise<void> | void;
      onLoadingOlderChange?: (loading: boolean) => void;
      events: DesktopConversationTimelineItem[];
      renderEvent: (event: DesktopConversationTimelineItem) => ReactNode;
    }) => {
      React.useImperativeHandle(controllerRef, () => ({
        retryOlder: timelineMock.retryOlder,
        scrollToEnd: timelineMock.scrollToEnd,
        scrollToLatest: timelineMock.scrollToLatest
      }));
      timelineMock.onAtEndChange = onAtEndChange ?? null;
      timelineMock.onAtLatestChange = onAtLatestChange ?? null;
      timelineMock.onLoadOlder = onLoadOlder ?? null;
      timelineMock.onLoadingOlderChange = onLoadingOlderChange ?? null;
      return (
        <>
          {events.map((event) => (
            <div key={event.id}>{renderEvent(event)}</div>
          ))}
        </>
      );
    }
  };
});
it("retains approval risk and uses the injected clipboard adapter", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const timestamp = "2026-01-01T00:00:00.000Z";
  const base: DesktopConversationEvent = {
    id: "answer",
    actor: "assistant",
    eventType: "message",
    timestamp,
    sourceEventTime: timestamp,
    sourceSequence: null,
    content: "An answer",
    contentPreview: "An answer",
    invalidatedAt: null,
    metadata: {}
  };
  const thread: DesktopThreadGroup = {
    id: "thread",
    name: "Conversation",
    projectId: "project",
    projectName: "Example",
    sessionId: "session",
    eventCount: 2,
    invalidatedCount: 0,
    latestAt: timestamp,
    sample: "An answer"
  };
  const writeClipboard = vi.fn(async () => {});
  try {
    await act(async () =>
      root.render(
        <V1ConversationSurface
          thread={thread}
          model={{
            events: [
              base,
              {
                ...base,
                id: "approval",
                actor: "activity",
                content: "",
                contentPreview: "",
                approvalDecisionDisplay: {
                  kind: "auto_approval",
                  version: 1,
                  outcome: "deny",
                  riskLevel: "high",
                  userAuthorization: "low",
                  rationale: "Not authorized"
                }
              }
            ],
            error: "",
            hasOlderEvents: false,
            status: "ready"
          }}
          onLoadOlder={() => {}}
          onRetry={() => {}}
          markdownAdapters={{ writeClipboard, openExternal: async () => {} }}
        />
      )
    );
    expect(container.textContent).toContain("Denied");
    expect(container.textContent).toContain("Risk: high");
    expect(container.textContent).toContain("Authorization: low");
    await act(async () => {
      (
        container.querySelector(
          '[aria-label="Copy response"]'
        ) as HTMLButtonElement
      ).click();
    });
    expect(writeClipboard).toHaveBeenCalledWith("An answer");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

describe("conversation inspector presentation", () => {
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;
  const timestamp = "2026-11-03T14:32:00.000Z";
  const event = (
    id: string,
    overrides: Partial<DesktopConversationEvent> = {}
  ): DesktopConversationEvent => ({
    id,
    actor: "assistant",
    eventType: "message",
    timestamp,
    sourceEventTime: null,
    sourceSequence: null,
    content: "Recorded answer",
    contentPreview: "Recorded answer",
    invalidatedAt: null,
    metadata: {},
    ...overrides
  });
  const thread: DesktopThreadGroup = {
    id: "thread",
    sessionId: "session",
    name: "Conversation",
    projectId: "project",
    projectName: "koed",
    sourceAiClient: "claude-code",
    eventCount: 2,
    invalidatedCount: 0,
    latestAt: timestamp,
    sample: ""
  };
  const adapters = {
    writeClipboard: vi
      .fn<(text: string) => Promise<void>>()
      .mockResolvedValue(),
    openExternal: vi.fn(async () => {})
  };
  const render = async (
    events: DesktopConversationEvent[],
    extra: Partial<
      Extract<
        React.ComponentProps<typeof V1ConversationSurface>,
        { model: object }
      >
    > = {}
  ) => {
    if (!container) {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    }
    await act(async () =>
      root.render(
        <V1ConversationSurface
          thread={thread}
          model={{ events, error: "", hasOlderEvents: false, status: "ready" }}
          onLoadOlder={() => {}}
          onRetry={() => {}}
          markdownAdapters={adapters}
          {...extra}
        />
      )
    );
  };
  const click = async (selector: string) => {
    const target = document.querySelector<HTMLButtonElement>(selector);
    expect(target).not.toBeNull();
    await act(async () => target!.click());
  };
  afterEach(async () => {
    if (root) await act(async () => root.unmount());
    container?.remove();
    container = undefined!;
    adapters.writeClipboard.mockReset();
    timelineMock.scrollToEnd.mockClear();
    timelineMock.scrollToLatest.mockClear();
    timelineMock.retryOlder.mockClear();
  });

  it("labels user messages and copies the exact response", async () => {
    await render([
      event("question", { actor: "user", content: "Keep this exact." }),
      event("answer", { content: "  Keep this whitespace.\n" })
    ]);
    expect(
      container.querySelector('.is-user [data-slot="message-header"]')
        ?.textContent
    ).toBe("You");
    const response = container.querySelector(
      ".v1-conversation-message.is-assistant"
    );
    expect(response?.querySelector('[data-slot="message-header"]')).toBeNull();
    expect(response?.textContent).not.toContain("Claude Code");
    expect(response?.querySelector(".v1-conversation-time")).not.toBeNull();
    expect(
      container.querySelector(".v1-conversation-timeline-time")
    ).toBeNull();
    await click('[aria-label="Copy response"]');
    expect(adapters.writeClipboard).toHaveBeenCalledWith(
      "  Keep this whitespace.\n"
    );
    expect(container.querySelector('[aria-label="Copied"]')).not.toBeNull();
  });

  it("shows the newest transcript first and keeps Recall readiness separate from its messages", async () => {
    const successor = "2026-11-03T15:00:00.000Z";
    const recall: PersonalDesktopConversationRecall = {
      sessionId: "session",
      captureCount: 2,
      searchableCaptureCount: 1,
      pendingRecall: { count: 1, position: "recent" },
      lcmCaptureCount: 1,
      latestCapture: {
        id: "recent",
        timestamp: successor,
        text: "New capture"
      },
      latestSearchableAt: timestamp,
      memoryEvents: [
        {
          id: "memory",
          timestamp,
          text: "Evidence text",
          transcriptIds: ["indexed"],
          searchable: true
        }
      ],
      lcmSummaries: [
        {
          id: "summary",
          timestamp,
          text: "Summary text",
          transcriptIds: ["indexed"],
          memoryEventIds: ["memory"],
          searchable: true,
          depth: 0,
          startAt: timestamp
        }
      ],
      memoryQuestions: []
    };
    const events = [
      event("indexed", { content: "Indexed response" }),
      event("recent", { content: "New capture", timestamp: successor })
    ];
    await render(events, {
      newestFirst: true,
      recall,
      recallIndexAvailable: true
    });
    const heading = container.querySelector(
      ".v1-conversation-timeline-heading"
    );
    expect(heading?.querySelector("h2.sr-only")?.textContent).toBe(
      "Conversation timeline"
    );
    expect(
      heading?.querySelector(".v1-conversation-timeline-order")?.textContent
    ).toBe("Newest first");
    expect(container.textContent).not.toContain("Memory Events");
    expect(container.textContent).not.toContain("LCM Summaries");
    expect(container.textContent).not.toContain("Evidence text");
    expect(container.textContent).not.toContain("Summary text");
    expect(container.querySelector(".v1-conversation-evidence")).toBeNull();
    const captures = [
      ...container.querySelectorAll(".v1-conversation-message.is-assistant")
    ];
    expect(captures).toHaveLength(2);
    expect(captures[0]?.textContent).toContain("New capture");
    expect(captures[1]?.textContent).toContain("Indexed response");
    const status = () =>
      container.querySelector(
        ".v1-conversation-timeline-heading .v1-conversation-recall-status"
      );
    expect(status()?.textContent).toBe(
      "1 recent message being prepared for Recall"
    );
    expect(
      status()?.querySelector('button[aria-label="Recall coverage details"]')
    ).not.toBeNull();
    await act(async () => timelineMock.onAtLatestChange?.(false));
    await click(".v1-conversation-latest");
    expect(timelineMock.scrollToLatest).toHaveBeenCalledOnce();
    const cases = [
      [
        { ...recall, pendingRecall: { count: 1, position: "earlier" } },
        "1 earlier message being prepared for Recall"
      ],
      [
        { ...recall, pendingRecall: { count: 1, position: "mixed" } },
        "1 message being prepared for Recall"
      ],
      [
        { ...recall, pendingRecall: undefined },
        "1 captured message unavailable for Recall"
      ],
      [
        { ...recall, searchableCaptureCount: 2, pendingRecall: undefined },
        "All captured messages available for Recall"
      ]
    ] satisfies Array<[PersonalDesktopConversationRecall, string]>;
    for (const [coverage, label] of cases) {
      await render(events, {
        newestFirst: true,
        recall: coverage,
        recallIndexAvailable: true
      });
      expect(status()?.textContent).toBe(label);
    }
    expect(status()?.getAttribute("data-tone")).toBe("ready");
  });

  it("keeps the transcript readable when Recall coverage cannot be checked", async () => {
    const events = [event("answer")];
    const recall: PersonalDesktopConversationRecall = {
      sessionId: "session",
      captureCount: 1,
      searchableCaptureCount: 0,
      lcmCaptureCount: 0,
      latestCapture: null,
      latestSearchableAt: null,
      lcmSummaries: [],
      memoryQuestions: [],
      memoryEvents: [
        {
          id: "memory",
          timestamp,
          text: "Evidence text",
          transcriptIds: ["answer"],
          searchable: false
        }
      ]
    };
    await render(events, {
      newestFirst: true,
      recallIndexAvailable: false,
      recall
    });
    expect(
      container.querySelector(".v1-conversation-recall-status")?.textContent
    ).toBe("Recall unavailable");
    expect(
      container.querySelector('button[aria-label="Recall coverage details"]')
    ).toBeNull();
    expect(container.textContent).toContain("Recorded answer");
    expect(container.textContent).not.toContain("Evidence text");
    expect(container.querySelector(".v1-conversation-coverage-bar")).toBeNull();
  });

  it("dates the newest-first transcript and marks only messages with known Recall coverage", async () => {
    const stamps = [1600, 1039, 1040, 1041, 1042, 1043].map((time, index) =>
      new Date(
        2026,
        11,
        index === 0 ? 3 : 4,
        Math.floor(time / 100),
        time % 100
      ).toISOString()
    );
    const tool = (id: string, timestamp: string) =>
      event(id, {
        actor: "tool",
        timestamp,
        presentation: {
          mode: "expanded",
          renderer: "tool_result",
          policyKey: null,
          policyRevision: 0,
          reason: "test"
        }
      });
    await render(
      [
        event("indexed", { timestamp: stamps[0] }),
        tool("older-tool", stamps[1]!),
        tool("newer-tool", stamps[2]!),
        event("unknown", { timestamp: stamps[3] }),
        event("live", { timestamp: stamps[4], responseStreaming: true }),
        event("captured", { actor: "user", timestamp: stamps[5] })
      ],
      {
        newestFirst: true,
        transcriptCoverage: new Map([
          ["indexed", true],
          ["newer-tool", true],
          ["live", true],
          ["captured", false]
        ])
      }
    );
    const timeValues = (selector: string) =>
      Array.from(
        container.querySelectorAll<HTMLTimeElement>(selector),
        (time) => time.dateTime
      );
    expect(
      timeValues(
        ".v1-conversation-timeline-entry[data-day-start] .v1-conversation-time-label time"
      )
    ).toEqual([stamps[5], stamps[0]]);
    expect(
      timeValues(
        ".v1-conversation-time-label time:has(.v1-conversation-time-date)"
      )
    ).toEqual([stamps[5], stamps[0]]);
    expect(timeValues(".v1-conversation-timeline-time time")).toEqual([
      stamps[5],
      stamps[4],
      stamps[3],
      stamps[2],
      stamps[0]
    ]);
    const marks = [
      ...container.querySelectorAll(".v1-conversation-recall-mark")
    ];
    expect(marks.map((mark) => mark.getAttribute("data-searchable"))).toEqual([
      "false",
      "true"
    ]);
    expect(marks[0]?.parentElement?.textContent).toContain("Captured only");
    expect(marks[1]?.parentElement?.textContent).toContain(
      "Searchable in Personal Memory"
    );
    expect(timeValues(".v1-conversation-actions time")).toEqual([
      stamps[2],
      stamps[1]
    ]);
  });

  it("shows a central loading status only while the initial conversation is loading", async () => {
    await render([], {
      model: { events: [], error: "", hasOlderEvents: false, status: "loading" }
    });
    expect(
      container.querySelector('[aria-label="Loading conversation"] svg')
    ).not.toBeNull();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.textContent).not.toContain("No messages yet.");
    await render([event("loaded")]);
    expect(
      container.querySelector('[aria-label="Loading conversation"]')
    ).toBeNull();
    expect(container.textContent).toContain("Recorded answer");
  });

  it("keeps the conversation readable during earlier-page loading", async () => {
    await render([event("loaded")]);
    await act(async () => timelineMock.onLoadingOlderChange?.(true));
    expect(container.textContent).toContain("Loading earlier messages…");
    expect(container.textContent).toContain("Recorded answer");
    expect(
      container.querySelector('[aria-label="Loading conversation"]')
    ).toBeNull();
    await act(async () => timelineMock.onLoadingOlderChange?.(false));
    expect(container.textContent).not.toContain("Loading earlier messages…");
  });

  it("exposes source and event IDs for user messages without altering their content", async () => {
    await render([
      event("user-event", {
        actor: "user",
        content: "Original source\n\n",
        sourceSequence: 0
      })
    ]);
    await click('[aria-label="View source details"]');
    expect(
      document.querySelector('[data-slot="sheet-popup"] pre')?.textContent
    ).toBe("Original source\n\n");
    await act(async () => {
      [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find((tab) => tab.textContent === "Details")!
        .click();
    });
    expect(
      document.querySelector('[data-slot="sheet-popup"]')?.textContent
    ).toContain("user-event");
    await click('[aria-label="Copy event ID"]');
    expect(adapters.writeClipboard).toHaveBeenCalledWith("user-event");
  });

  it("retains tool state and expanded output without inventing success", async () => {
    await render([
      event("tool", {
        actor: "tool",
        content: "command failed",
        presentation: {
          mode: "expanded",
          renderer: "tool_result",
          policyKey: null,
          policyRevision: 0,
          reason: "test"
        },
        toolDisplay: {
          kind: "command",
          label: "Run command",
          preview: "run",
          status: "failed",
          toolName: "exec"
        }
      })
    ]);
    expect(container.querySelector('[aria-expanded="true"]')).not.toBeNull();
    expect(container.textContent).toContain("failed");
    expect(container.textContent).toContain("command failed");
    expect(container.textContent).not.toContain("Complete");
    await click('[aria-label="Copy code"]');
    expect(adapters.writeClipboard).toHaveBeenCalledWith("command failed");
  });

  it("routes expanded transcript segments back to the retained source event", async () => {
    const source = event("original", {
      actor: "activity",
      transcriptDisplay: {
        kind: "approval_review",
        version: 1,
        truncated: false,
        segments: [
          {
            kind: "message",
            actor: "agent",
            sequence: 1,
            content: "Expanded reply"
          }
        ]
      }
    });
    const onInspectEvent = vi.fn();
    await render([source], { onInspectEvent });
    await click('[aria-label="View source details"]');
    expect(onInspectEvent).toHaveBeenCalledWith(source);
  });

  it("keeps an expanded tool group open when an older page extends it", async () => {
    const tools = [
      event("tool-1", { actor: "tool" }),
      event("tool-2", { actor: "tool" })
    ];
    await render(tools);
    await click('[data-slot="trace-collapsible-trigger"]');
    expect(
      container
        .querySelector('[data-slot="trace-collapsible-trigger"]')
        ?.getAttribute("aria-expanded")
    ).toBe("true");
    await render([event("tool-0", { actor: "tool" }), ...tools]);
    expect(
      container
        .querySelector('[data-slot="trace-collapsible-trigger"]')
        ?.getAttribute("aria-expanded")
    ).toBe("true");
    expect(container.textContent).toContain("3 steps");
  });

  it("closes stale source details when the conversation changes", async () => {
    await render([event("first")]);
    await click('[aria-label="View source details"]');
    await render([event("second", { content: "New conversation" })], {
      thread: { ...thread, id: "other", sessionId: "other" }
    });
    expect(document.querySelector('[data-slot="sheet-popup"]')).toBeNull();
    expect(container.textContent).toContain("New conversation");
  });

  const retryButton = () =>
    [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Retry")
    );

  it("retries a failed earlier page without reloading the initial page", async () => {
    const onLoadOlder = vi.fn();
    const onRetry = vi.fn();
    const model = {
      events: [event("answer")],
      error: "",
      hasOlderEvents: true,
      status: "ready" as const
    };
    await render([], { model, onLoadOlder, onRetry });
    await act(async () => timelineMock.onLoadOlder?.());
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    await render([], {
      model: { ...model, error: "offline", status: "error" },
      onLoadOlder,
      onRetry
    });
    await act(async () => retryButton()!.click());
    expect(timelineMock.retryOlder).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("reloads the initial page when the initial load failed", async () => {
    const onRetry = vi.fn();
    await render([], {
      model: {
        events: [],
        error: "offline",
        hasOlderEvents: false,
        status: "error"
      },
      onRetry
    });
    await act(async () => retryButton()!.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(timelineMock.retryOlder).not.toHaveBeenCalled();
  });

  it("jumps to the latest message only when requested", async () => {
    await render([event("answer")]);
    await act(async () => timelineMock.onAtEndChange?.(false));
    const latest = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Latest")
    );
    expect(latest).toBeDefined();
    await act(async () => latest!.click());
    expect(timelineMock.scrollToEnd).toHaveBeenCalledTimes(1);
  });
});
