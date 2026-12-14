// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type {
  ConversationSummaryState,
  PageSummaryBatchResult,
  PageSummaryRequest
} from "@koed-labs/shared";
import { ConversationSummaryCard } from "./ConversationSummaryCard.js";
import { useConversationSummaryCards } from "./use-conversation-summary.js";

it("checks both summary types but only generates when the user asks, even with a positive cadence", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const sessionId = "00000000-0000-4000-8000-000000000001";
  const initial = {
    status: "answered",
    captured: "The initial goal is captured.",
    inferred: null,
    asOf: "2026-12-03T09:50:00Z",
    truncated: false,
    sources: [
      {
        id: "00000000-0000-4000-8000-000000000002",
        sessionId,
        kind: "conversation_item",
        occurredAt: "2026-12-03T09:50:00Z"
      }
    ],
    client: "codex",
    model: "test-model",
    effort: "low"
  } satisfies NonNullable<ConversationSummaryState["summary"]>;
  let state: ConversationSummaryState = {
    summary: initial,
    hasNewEvidence: false,
    newEvidenceCount: 0,
    hasModelChanged: false
  };
  const bridge = {
    read: vi.fn(async () => state),
    refresh: vi.fn(async () => {
      const summary = {
        ...initial,
        captured: "A decision appears in both views."
      };
      state = {
        summary,
        hasNewEvidence: false,
        newEvidenceCount: 0,
        hasModelChanged: false
      };
      return summary;
    })
  };
  const projectBridge = {
    read: vi.fn(async () => ({
      summary: null,
      hasNewEvidence: true,
      newEvidenceCount: 1,
      hasModelChanged: false
    })),
    refresh: vi.fn(async () => ({ status: "no_evidence" }) as const)
  };
  const openSettings = vi.fn();
  function Views() {
    const cards = useConversationSummaryCards(
      bridge,
      "scope",
      1,
      openSettings,
      false,
      projectBridge
    )!;
    return (
      <>
        <ConversationSummaryCard cards={cards} sessionId={sessionId} />
        <ConversationSummaryCard
          cards={cards}
          sessionId={sessionId}
          variant="row"
        />
        <ConversationSummaryCard
          cards={cards}
          projectId={sessionId}
          variant="project"
        />
      </>
    );
  }
  try {
    await act(async () => root.render(<Views />));
    expect(bridge.read).toHaveBeenCalledTimes(1);
    expect(bridge.refresh).not.toHaveBeenCalled();
    expect(
      container.textContent?.match(/The initial goal is captured/g)
    ).toHaveLength(2);

    state = { ...state, hasNewEvidence: true, newEvidenceCount: 2 };
    await act(async () => vi.advanceTimersByTimeAsync(75_000));
    expect(bridge.read.mock.calls.length).toBeGreaterThan(1);
    expect(projectBridge.read.mock.calls.length).toBeGreaterThan(1);
    expect(bridge.refresh).not.toHaveBeenCalled();
    expect(projectBridge.refresh).not.toHaveBeenCalled();

    const refreshButton = () =>
      container.querySelector<HTMLButtonElement>(
        '.v1-conversation-summary.is-conversation [aria-label="Refresh summary"]'
      )!;
    const generate = container.querySelector<HTMLButtonElement>(
      '[aria-label="Generate summary"]'
    )!;
    await act(async () => generate.click());
    expect(projectBridge.refresh).toHaveBeenCalledTimes(1);
    expect(refreshButton().disabled).toBe(false);
    await act(async () => refreshButton().click());
    expect(bridge.refresh).toHaveBeenCalledTimes(1);
    expect(
      container.textContent?.match(/A decision appears in both views/g)
    ).toHaveLength(2);
    expect(refreshButton().disabled).toBe(true);
    expect(
      refreshButton().closest(".v1-summary-refresh-tooltip")
    ).not.toBeNull();
    state = { ...state, hasModelChanged: true };
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(bridge.refresh).toHaveBeenCalledTimes(1);
    const manual = container.querySelector<HTMLButtonElement>(
      '.v1-conversation-summary.is-conversation [aria-label="Refresh summary"]'
    )!;
    expect(manual.disabled).toBe(false);
    expect(container.textContent).toContain("Memory Model changed");
    await act(async () => manual.click());
    expect(bridge.refresh).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it("batches eleven visible cards with auto-generation off, backs off, and checks returning rows", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const intersections = new Map<Element, (visible: boolean) => void>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        intersections.set(target, (isIntersecting) =>
          this.callback(
            [{ target, isIntersecting }] as IntersectionObserverEntry[],
            this as unknown as IntersectionObserver
          )
        );
      }
      unobserve(target: Element) {
        intersections.delete(target);
      }
      disconnect() {
        intersections.clear();
      }
    }
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const ids = Array.from(
    { length: 11 },
    (_, index) =>
      `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
  );
  const empty: ConversationSummaryState = {
    summary: null,
    hasNewEvidence: true,
    newEvidenceCount: 1,
    hasModelChanged: false
  };
  const bridge = {
    read: vi.fn(async () => empty),
    refresh: vi.fn(async () => ({ status: "busy" }) as const)
  };
  const batch = vi.fn(
    async (
      targets: readonly PageSummaryRequest[]
    ): Promise<PageSummaryBatchResult> => ({
      status: "ready",
      states: targets.map(() => empty)
    })
  );
  const openSettings = vi.fn();
  function Rows() {
    const cards = useConversationSummaryCards(
      bridge,
      "scope",
      0,
      openSettings,
      false,
      undefined,
      batch
    )!;
    return ids.map((id) => (
      <ConversationSummaryCard
        key={id}
        cards={cards}
        sessionId={id}
        variant="row"
      />
    ));
  }
  try {
    await act(async () => root.render(<Rows />));
    expect(batch).not.toHaveBeenCalled();
    const rowIntersections = [...intersections.values()];
    expect(rowIntersections).toHaveLength(11);
    await act(async () => {
      rowIntersections.forEach((emit) => emit(true));
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0]?.[0]).toEqual(
      ids.map((sessionId) => ({ action: "conversation", sessionId }))
    );
    expect(bridge.read).not.toHaveBeenCalled();
    expect(bridge.refresh).not.toHaveBeenCalled();

    const generate = container.querySelector<HTMLButtonElement>(
      '[aria-label="Generate summary"]'
    )!;
    await act(async () => generate.click());
    expect(container.textContent).toContain("The Memory Model is busy");
    batch.mockResolvedValueOnce({
      status: "ready",
      retryAfterMs: 45_000,
      states: [null, ...Array.from({ length: 9 }, () => empty)]
    });
    await act(async () => {
      rowIntersections[10]?.(false);
    });
    await act(async () => vi.advanceTimersByTimeAsync(15_001));
    expect(batch).toHaveBeenCalledTimes(2);
    expect(batch.mock.calls[1]?.[0]).toHaveLength(10);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(batch).toHaveBeenCalledTimes(2);
    await act(async () => {
      rowIntersections[10]?.(true);
    });
    await act(async () => vi.advanceTimersByTimeAsync(15_001));
    expect(batch).toHaveBeenCalledTimes(3);
    expect(batch.mock.calls[2]?.[0]).toHaveLength(5);
    expect(batch.mock.calls[2]?.[0]?.[0]).toEqual({
      action: "conversation",
      sessionId: ids[0]
    });
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    expect(
      batch.mock.calls.slice(2).flatMap(([targets]) => targets)
    ).toContainEqual({
      action: "conversation",
      sessionId: ids[10]
    });
    expect(container.textContent).not.toContain("The Memory Model is busy");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it("keeps Home to one cleaned summary line until the full summary is requested", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const sessionId = "00000000-0000-4000-8000-000000000001";
  const source = "00000000-0000-4000-8000-000000000002";
  const asOf = "2026-12-03T09:50:00Z";
  const bridge = {
    read: vi.fn(async () => ({
      summary: null,
      hasNewEvidence: true,
      newEvidenceCount: 1,
      hasModelChanged: false
    })),
    refresh: vi.fn(
      async () =>
        ({
          status: "answered",
          captured: "- First finding [" + source + "].\n- More detail.",
          inferred: null,
          asOf,
          truncated: false,
          sources: [
            {
              id: source,
              sessionId,
              kind: "conversation_item",
              occurredAt: asOf
            }
          ],
          client: "codex",
          model: "test-model",
          effort: "low"
        }) satisfies NonNullable<ConversationSummaryState["summary"]>
    )
  };
  function Preview() {
    const cards = useConversationSummaryCards(
      bridge,
      "scope",
      0,
      vi.fn(),
      false
    )!;
    return (
      <ConversationSummaryCard
        cards={cards}
        sessionId={sessionId}
        variant="row"
        quickRead={{
          anchor: () => container,
          questions: <button>Memory Question</button>
        }}
      />
    );
  }
  try {
    await act(async () => root.render(<Preview />));
    const button = (label: string) =>
      Array.from(document.querySelectorAll("button")).find(
        (b) => b.textContent === label || b.getAttribute("aria-label") === label
      )!;
    expect(bridge.refresh).not.toHaveBeenCalled();
    const generate = button("Generate summary");
    expect(generate.title).toBe("Generate summary");
    expect(generate.textContent).toBe("");
    expect(generate.querySelector("svg")).not.toBeNull();
    await act(async () => generate.click());
    expect(container.textContent).toContain("First finding.");
    expect(container.textContent).not.toMatch(
      /More detail|Up to date|Memory Question/
    );
    await act(async () => button("Full summary").click());
    const popup = document.querySelector(".v1-quick-read-popup");
    expect(popup?.textContent).toContain("More detail.");
    expect(popup?.textContent).toContain("Memory Question");
    expect(popup?.textContent).toContain("Up to date");
    expect(bridge.refresh).toHaveBeenCalledTimes(1);
    await act(async () => button("Close summary").click());
    expect(button("Full summary").getAttribute("aria-expanded")).toBe("false");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
