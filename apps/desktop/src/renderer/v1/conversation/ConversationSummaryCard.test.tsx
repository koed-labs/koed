// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ConversationSummaryState } from "@koed-labs/shared";
import { ConversationSummaryCard } from "./ConversationSummaryCard.js";
import { useConversationSummaryCards } from "./use-conversation-summary.js";

it("shares a Conversation summary across cards and auto-refreshes only when due with new evidence", async () => {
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
  const openSettings = vi.fn();
  function Views() {
    const cards = useConversationSummaryCards(
      bridge,
      "scope",
      1,
      openSettings
    )!;
    return (
      <>
        <ConversationSummaryCard cards={cards} sessionId={sessionId} />
        <ConversationSummaryCard
          cards={cards}
          sessionId={sessionId}
          variant="row"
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
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(bridge.refresh).toHaveBeenCalledTimes(1);
    expect(
      container.textContent?.match(/A decision appears in both views/g)
    ).toHaveLength(2);

    state = { ...state, hasNewEvidence: true, newEvidenceCount: 1 };
    await act(async () => vi.advanceTimersByTimeAsync(45_000));
    expect(bridge.refresh).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector(".v1-summary-title + .v1-summary-status")
        ?.textContent
    ).toBe("1 item since summary");
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(bridge.refresh).toHaveBeenCalledTimes(2);

    const current = container.querySelector<HTMLButtonElement>(
      '.v1-conversation-summary.is-conversation [aria-label="Refresh summary"]'
    )!;
    expect(current.disabled).toBe(true);
    expect(current.closest(".v1-summary-refresh-tooltip")).not.toBeNull();
    state = { ...state, hasModelChanged: true };
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(bridge.refresh).toHaveBeenCalledTimes(2);
    const manual = container.querySelector<HTMLButtonElement>(
      '.v1-conversation-summary.is-conversation [aria-label="Refresh summary"]'
    )!;
    expect(manual.disabled).toBe(false);
    await act(async () => manual.click());
    expect(bridge.refresh).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
