import { describe, expect, it } from "vitest";
import {
  HISTORICAL_INGESTION_STALE_MS,
  summarizeHistoricalIngestionState
} from "./historical-ingestion-progress.js";

const now = Date.parse("2026-11-03T12:00:00Z");
const at = (msAgo: number) => new Date(now - msAgo).toISOString();
const state = (overrides: Record<string, unknown> = {}) => ({
  version: 1,
  selectionFrozen: true,
  runCompleted: false,
  selections: [
    { candidateId: "a", terminalState: "completed" },
    { candidateId: "b", terminalState: "skipped" },
    { candidateId: "c" }
  ],
  progress: { updatedAt: at(1_000), lastBatchState: "progress" },
  ...overrides
});

describe("summarizeHistoricalIngestionState", () => {
  it("is unknown without a readable, frozen selection", () => {
    expect(summarizeHistoricalIngestionState(undefined, now)).toMatchObject({
      lifecycle: "unknown",
      selected: null
    });
    expect(
      summarizeHistoricalIngestionState(state({ selectionFrozen: false }), now)
        .lifecycle
    ).toBe("unknown");
  });

  it.each([45, "all"])(
    "reports the recorded range %s for windowed imports",
    (lookbackDays) => {
      expect(
        summarizeHistoricalIngestionState(
          state({ version: 2, history: { lookbackDays } }),
          now
        ).lookbackDays
      ).toBe(lookbackDays);
    }
  );
  it("counts completed and skipped Conversations separately", () => {
    expect(summarizeHistoricalIngestionState(state(), now)).toEqual({
      lookbackDays: 30,
      lifecycle: "running",
      phase: "reading",
      selected: 3,
      completed: 1,
      skipped: 1,
      outcomes: {
        fullyProcessed: 1,
        partiallyImported: 0,
        skipped: 1,
        skipReasons: { unknown: 1 }
      },
      updatedAt: at(1_000),
      lastProgressAt: null,
      lastErrorCode: null,
      failingSince: null
    });
  });

  it("counts subagent threads as part of their parent Conversation", () => {
    const subagent = (
      candidateId: string,
      parent: string,
      done?: string,
      terminalReason?: string
    ) => ({
      candidateId,
      ...(done ? { terminalState: done } : {}),
      ...(terminalReason ? { terminalReason } : {}),
      adapterState: { threadKind: "subagent", parentThreadId: parent }
    });
    const summary = summarizeHistoricalIngestionState(
      state({
        selections: [
          { candidateId: "done", terminalState: "completed" },
          subagent("done-child", "done", "skipped", "source_limit"),
          subagent("done-grandchild", "done-child", "skipped", "source_limit"),
          { candidateId: "busy", terminalState: "completed" },
          subagent("busy-child", "busy"),
          {
            candidateId: "dropped",
            terminalState: "skipped",
            terminalReason: "frontier_conflict"
          },
          {
            candidateId: "partial",
            terminalState: "skipped",
            terminalPartial: true,
            terminalReason: "source_limit"
          },
          // Its parent is not selected, so it stands as a Conversation.
          subagent("orphan", "unselected-parent", "completed")
        ]
      }),
      now
    );
    expect(summary).toMatchObject({
      selected: 5,
      completed: 2,
      skipped: 2,
      outcomes: {
        fullyProcessed: 1,
        partiallyImported: 2,
        skipped: 1,
        skipReasons: { source_limit: 2, frontier_conflict: 1 }
      }
    });
  });

  it("counts pages within the active window and hides it once raw reading finishes", () => {
    const newer = { from: at(20_000), through: at(10_000) };
    const older = { from: at(40_000), through: at(20_001) };
    const history = {
      pages: [newer, newer, newer, older, older],
      pageIndex: 1
    };
    const summary = (overrides: Record<string, unknown> = {}) =>
      summarizeHistoricalIngestionState(
        state({ version: 2, history, ...overrides }),
        now
      );
    expect(summary().window).toEqual({ ...newer, page: 2, pages: 3 });
    expect(summary({ history: { ...history, pageIndex: 3 } }).window).toEqual({
      ...older,
      page: 1,
      pages: 2
    });
    const processing = summary({
      history: { ...history, rawFinished: true },
      progress: {
        updatedAt: at(1),
        lastBatchState: "source_exhausted",
        waitReason: "lcm_summary"
      }
    });
    expect(processing).toMatchObject({
      phase: "processing",
      lifecycle: "waiting",
      waitReason: "lcm_summary"
    });
    expect(processing.window).toBeUndefined();
  });

  it("treats an empty selection or completed run as completed", () => {
    expect(
      summarizeHistoricalIngestionState(state({ selections: [] }), now)
        .lifecycle
    ).toBe("completed");
    expect(
      summarizeHistoricalIngestionState(state({ runCompleted: true }), now)
        .lifecycle
    ).toBe("completed");
  });

  it("reports a failure newer than the last progress", () => {
    const summary = summarizeHistoricalIngestionState(
      state({
        progress: {
          updatedAt: at(1_000),
          lastProgressAt: at(60_000),
          lastErrorCode: "historical_ingestion_pass_failed",
          lastErrorAt: at(1_000),
          failingSince: at(30_000)
        }
      }),
      now
    );
    expect(summary).toMatchObject({
      lifecycle: "failed",
      lastErrorCode: "historical_ingestion_pass_failed",
      failingSince: at(30_000)
    });
  });

  it("does not claim an interrupted or waiting run is running", () => {
    expect(
      summarizeHistoricalIngestionState(
        state({
          progress: { updatedAt: at(HISTORICAL_INGESTION_STALE_MS + 1) }
        }),
        now
      ).lifecycle
    ).toBe("idle");
    expect(
      summarizeHistoricalIngestionState(
        state({ progress: { updatedAt: at(1), lastBatchState: "waiting" } }),
        now
      ).lifecycle
    ).toBe("waiting");
    // A clean pass after a failure ends it, even without new progress.
    expect(
      summarizeHistoricalIngestionState(
        state({
          progress: {
            updatedAt: at(1),
            lastBatchState: "waiting",
            lastProgressAt: at(60_000),
            lastErrorCode: "historical_batch_rejected",
            lastErrorAt: at(30_000),
            recoveredAt: at(5_000)
          }
        }),
        now
      ).lifecycle
    ).toBe("waiting");
    expect(
      summarizeHistoricalIngestionState(state({ progress: undefined }), now)
        .lifecycle
    ).toBe("unknown");
  });
});
