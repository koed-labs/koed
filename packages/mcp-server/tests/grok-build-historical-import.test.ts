import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { HISTORICAL_CAPTURE_POLICY_EXCLUDED } from "../src/automatic-historical-provider.js";
import { createGrokBuildHistoricalProvider } from "../src/grok-build-historical-import.js";
import { startHistoricalIngestionCoordinator } from "../src/historical-ingestion-coordinator.js";
import type { MemoryApiClient } from "../src/index.js";
import { first, second, session } from "./grok-build-fixtures.js";

vi.mock("../src/grok-build-history.js", () => ({
  grokBuildHistoryGrant: () => ({}),
  discoverGrokBuildHistory: async () =>
    [first, second].map((sourceSessionId, i) => ({
      sourceSessionId,
      folder: "/demo",
      frontierOffset: 125,
      snapshot: "a".repeat(64),
      latestActivityAt: new Date(Date.now() - 1000 * (i + 1)).toISOString()
    }))
}));

afterEach(() => {
  vi.useRealTimers();
});

const allowed = {
  visibility: "personal",
  captureState: "enabled",
  paused: false,
  source: "default",
  policy: null
};
const denied = (captureState: string) => ({
  ...allowed,
  captureState,
  source: "thread",
  policy: { captureState }
});

describe.each(["cli", "desktop"] as const)(
  "Grok Build %s history policy",
  (installation) => {
    function fixture() {
      const koedHome = mkdtempSync(join(tmpdir(), "koed-grok-history-"));
      onTestFinished(() => rmSync(koedHome, { recursive: true, force: true }));
      const client = {
        effectiveCapturePolicy: vi
          .fn<MemoryApiClient["effectiveCapturePolicy"]>()
          .mockResolvedValue({ policy: allowed }),
        historicalImportAdmission: vi
          .fn()
          .mockResolvedValue({ admitted: true }),
        prepareGrokBuildHistory: vi
          .fn()
          .mockResolvedValue({ status: "skipped" }),
        lookupHistoricalImportSource: vi.fn(),
        transitionHistoricalImportSource:
          vi.fn<MemoryApiClient["transitionHistoricalImportSource"]>(),
        ingestHistoricalImportBatch: vi.fn()
      };
      const adapter = createGrokBuildHistoricalProvider(
        client as unknown as MemoryApiClient,
        koedHome,
        installation,
        "test",
        new AbortController().signal
      );
      const selection = {
        aiClient: adapter.aiClient,
        candidateId: first,
        frontierOffset: 125,
        frontierLine: -1,
        latestActivityAt: new Date().toISOString(),
        adapterState: { projectId: "/demo", snapshot: "a".repeat(64) }
      };
      return { client, adapter, koedHome, selection };
    }

    it.each(["disabled", "ask"])(
      "skips a thread marked %s and advances to the next Conversation",
      async (state) => {
        vi.useFakeTimers();
        const { client, adapter, koedHome } = fixture();
        client.effectiveCapturePolicy.mockImplementation(
          async ({ threadId }) => ({
            policy: threadId === first ? denied(state) : allowed
          })
        );
        const coordinator = startHistoricalIngestionCoordinator({
          adapter,
          koedHome,
          retryMs: 100,
          selectionScope: "test"
        });
        try {
          await vi.advanceTimersByTimeAsync(450);
          expect(coordinator.selectionFor(first)).toMatchObject({
            terminalState: "skipped",
            terminalReason: HISTORICAL_CAPTURE_POLICY_EXCLUDED
          });
          expect(
            client.prepareGrokBuildHistory
          ).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ externalSessionId: second })
          );
          expect(coordinator.snapshot().runCompleted).toBe(true);
        } finally {
          await coordinator.stop();
        }
      }
    );

    it.each([
      { ...denied("disabled"), paused: true },
      { ...allowed, source: "global", captureState: "disabled" },
      { ...allowed, source: "project", captureState: "disabled" },
      { ...denied("enabled"), captureState: "disabled" },
      { ...allowed, visibility: "private" }
    ])(
      "waits for a pause or wider restriction to clear ($source, $visibility, paused=$paused)",
      async (policy) => {
        const { client, adapter, selection } = fixture();
        client.effectiveCapturePolicy.mockResolvedValueOnce({ policy });
        expect(await adapter.processNextBatch({ selection })).toMatchObject({
          state: "waiting",
          waitReason: "capture_policy"
        });
        expect(client.prepareGrokBuildHistory).not.toHaveBeenCalled();
        await adapter.processNextBatch({ selection });
        expect(client.prepareGrokBuildHistory).toHaveBeenCalledOnce();
      }
    );

    it("reports a recovered prefix as partial even after a restart", async () => {
      const { client, adapter, selection } = fixture();
      client.prepareGrokBuildHistory.mockResolvedValue({
        status: "ready",
        digest: "b".repeat(64),
        artifactId: session,
        partial: true
      });
      const prepared = await adapter.processNextBatch({ selection });
      client.lookupHistoricalImportSource.mockResolvedValue({
        source: {
          id: first,
          sessionId: session,
          runId: second,
          state: "completed",
          historicalCursorOffset: 99,
          registrationFrontierOffset: 99
        }
      });
      expect(
        await adapter.processNextBatch({ selection: prepared.selection })
      ).toMatchObject({
        state: "completed",
        partial: true,
        diagnosticCode: "grok_history_incomplete_turn"
      });
    });
    it("settles a registered source excluded before its first write", async () => {
      const { client, adapter, selection } = fixture();
      client.lookupHistoricalImportSource.mockResolvedValue({
        source: {
          id: first,
          sessionId: session,
          runId: second,
          state: "importing",
          historicalCursorOffset: 0,
          registrationFrontierOffset: 125
        }
      });
      client.effectiveCapturePolicy.mockResolvedValue({
        policy: denied("disabled")
      });
      const result = await adapter.processNextBatch({
        selection: { ...selection, artifactId: first }
      });
      expect(client.effectiveCapturePolicy).toHaveBeenCalledWith({
        sessionId: session,
        threadId: first,
        projectId: "/demo",
        requireUniformProjectCapture: "1"
      });
      expect(
        client.transitionHistoricalImportSource.mock.calls.map(
          ([, t]) => t.state
        )
      ).toEqual(["failed", "skipped"]);
      expect(result).toMatchObject({
        state: "skipped",
        runId: second,
        diagnosticCode: HISTORICAL_CAPTURE_POLICY_EXCLUDED
      });
      expect(client.ingestHistoricalImportBatch).not.toHaveBeenCalled();
    });
  }
);
