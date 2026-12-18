import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { safeHistoricalCursorParserState } from "@koed-labs/shared";

import {
  buildCodexHistoricalBatch,
  createCodexHistoricalProviderAdapter,
  resolveCodexHistoricalIngestionConfig,
  type CodexHistoricalCandidate
} from "../src/codex-historical-ingestion.js";
import {
  createHistoricalBatchScheduler,
  historicalPassErrorCode,
  startHistoricalIngestionCoordinator,
  type HistoricalCandidateSelection,
  type HistoricalProviderAdapter
} from "../src/historical-ingestion-coordinator.js";
import { MemoryApiError, type MemoryApiClient } from "../src/index.js";
import { buildCodexHistoricalJournalRange } from "../src/codex-transcript-parser.js";
import { readCodexWatcherActivation } from "../src/codex-transcript-watcher.js";
import * as codexJournal from "../src/codex-transcript-journal.js";
import { historicalCompletionOutcome } from "../src/automatic-historical-provider.js";
import {
  createClaudeHistoricalProviderAdapter,
  type ClaudeHistoricalCandidate
} from "../src/claude-historical-import.js";
import {
  createPiHistoricalProviderAdapter,
  type PiHistoricalCandidate
} from "../src/pi-historical-import.js";

import {
  scheduleHistoricalPages,
  readHistoricalWindowConfig
} from "../src/historical-ingestion-windows.js";

const temporaryDirectories: string[] = [];

const temporaryDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), "koed-history-test-"));
  temporaryDirectories.push(directory);
  return directory;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const candidate = (input: {
  id: string;
  latestActivityAt: string;
  transcriptStartedAt?: string;
  transcriptPath?: string;
}): CodexHistoricalCandidate => ({
  sourceSessionId: input.id,
  transcriptPath: input.transcriptPath ?? `/local-only/${input.id}.jsonl`,
  context: {
    threadKind: "conversation",
    transcriptSessionId: input.id,
    transcriptMetadata: {
      id: input.id,
      timestamp: input.transcriptStartedAt ?? input.latestActivityAt
    }
  },
  sourceSession: {
    externalSessionId: input.id,
    sourceRuntime: "codex-cli",
    captureMethod: "api",
    idempotencyKey: `session-${input.id}`,
    metadata: {}
  },
  frontierOffset: 100,
  frontierLine: 2,
  latestActivityAt: input.latestActivityAt,
  projectName: "Unassigned"
});

describe("automatic historical ingestion selection", () => {
  it.each([
    [
      "claude",
      createClaudeHistoricalProviderAdapter({
        client: {} as MemoryApiClient,
        env: {}
      }),
      (id: string, latestActivityAt: string): ClaudeHistoricalCandidate => ({
        sourceSessionId: id,
        transcriptPath: `/private/claude/${id}.jsonl`,
        cwd: "/project",
        latestActivityAt,
        frontierOffset: 100
      })
    ],
    [
      "pi",
      createPiHistoricalProviderAdapter({
        client: {} as MemoryApiClient,
        env: {}
      }),
      (id: string, latestActivityAt: string): PiHistoricalCandidate => ({
        sourceSessionId: id,
        transcriptPath: `/private/pi/${id}.jsonl`,
        cwd: "/project",
        latestActivityAt,
        frontierOffset: 100
      })
    ]
  ])(
    "pages every eligible %s Conversation without persisting transcript paths",
    (aiClient, adapter, makeCandidate) => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const candidates = Array.from({ length: 120 }, (_, index) =>
        makeCandidate(
          `conversation-${String(index).padStart(2, "0")}`,
          new Date(now.getTime() - index * 60_000).toISOString()
        )
      );

      const selected = adapter.selectCandidates(candidates, now);

      const planned = scheduleHistoricalPages(
        selected,
        now.toISOString(),
        "all",
        7
      );
      expect(
        planned.history.pages.map((page) => page.end - page.start)
      ).toEqual([50, 50, 20]);
      expect(selected).toHaveLength(120);
      expect(selected.every((entry) => entry.aiClient === aiClient)).toBe(true);
      expect(selected.map((entry) => entry.latestActivityAt)).toEqual(
        [...selected]
          .map((entry) => entry.latestActivityAt)
          .sort((left, right) => right.localeCompare(left))
      );
      expect(JSON.stringify(selected)).not.toContain("/private/");
    }
  );

  it("selects every Conversation in a finite lookback newest first", () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const entries = Array.from({ length: 52 }, (_, index) =>
      candidate({
        id: `conversation-${String(index).padStart(2, "0")}`,
        latestActivityAt: new Date(
          now.getTime() - index * 12 * 60 * 60 * 1_000
        ).toISOString()
      })
    );
    entries.push(
      candidate({
        id: "exact-cutoff",
        latestActivityAt: new Date(
          now.getTime() - 30 * 24 * 60 * 60 * 1_000
        ).toISOString()
      }),
      candidate({
        id: "outside-window",
        latestActivityAt: new Date(
          now.getTime() - 30 * 24 * 60 * 60 * 1_000 - 1
        ).toISOString()
      }),
      candidate({
        id: "future",
        latestActivityAt: new Date(now.getTime() + 1).toISOString()
      })
    );
    const adapter = createCodexHistoricalProviderAdapter({
      client: {} as MemoryApiClient
    });

    const { selections: selected } = scheduleHistoricalPages(
      adapter.selectCandidates(entries, now),
      now.toISOString(),
      30,
      7
    );

    expect(selected).toHaveLength(53);
    expect(selected[0]?.candidateId).toBe("conversation-00");
    expect(selected.map((entry) => entry.latestActivityAt)).toEqual(
      [...selected]
        .map((entry) => entry.latestActivityAt)
        .sort((left, right) => right.localeCompare(left))
    );
    expect(selected.map((entry) => entry.candidateId)).not.toContain(
      "outside-window"
    );
    expect(selected.map((entry) => entry.candidateId)).not.toContain("future");
    expect(JSON.stringify(selected)).not.toContain("/local-only/");
  });

  it("revisits a completed legacy Codex selection with an earlier transcript prefix", () => {
    const adapter = createCodexHistoricalProviderAdapter({
      client: {} as MemoryApiClient
    });
    const completed = {
      aiClient: "codex",
      candidateId: "legacy",
      latestActivityAt: "2026-08-16T00:00:00.000Z",
      frontierOffset: 100,
      frontierLine: 2,
      terminalState: "completed" as const
    };
    expect(adapter.retryLegacyHistoricalPrefix?.(completed)).toBe(true);
    expect(
      adapter.retryLegacyHistoricalPrefix?.({ ...completed, frontierOffset: 0 })
    ).toBe(false);
  });

  it("uses latest activity so a long-running Conversation remains eligible", () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const adapter = createCodexHistoricalProviderAdapter({
      client: {} as MemoryApiClient
    });
    const selected = adapter.selectCandidates(
      [
        candidate({
          id: "long-running",
          transcriptStartedAt: "2025-01-01T00:00:00.000Z",
          latestActivityAt: "2026-08-16T00:00:00.000Z"
        })
      ],
      now
    );

    expect(selected.map((entry) => entry.candidateId)).toEqual([
      "long-running"
    ]);
  });

  it("includes the exact 30-day boundary and excludes one millisecond older", () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const cutoff = now.getTime() - 30 * 24 * 60 * 60 * 1_000;
    const adapter = createCodexHistoricalProviderAdapter({
      client: {} as MemoryApiClient
    });

    const selected = adapter.selectCandidates(
      [
        candidate({
          id: "at-cutoff",
          latestActivityAt: new Date(cutoff).toISOString()
        }),
        candidate({
          id: "before-cutoff",
          latestActivityAt: new Date(cutoff - 1).toISOString()
        })
      ],
      now
    );

    expect(
      scheduleHistoricalPages(
        selected,
        now.toISOString(),
        30,
        7
      ).selections.map((entry) => entry.candidateId)
    ).toEqual(["at-cutoff"]);
  });

  const subagentCandidate = (input: {
    id: string;
    parent: string;
    latestActivityAt: string;
  }): CodexHistoricalCandidate => {
    const base = candidate(input);
    return {
      ...base,
      context: {
        ...base.context,
        threadKind: "subagent",
        parentThreadId: input.parent
      }
    };
  };

  it("imports subagent threads with their parent without spending the cap", () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const minutesAgo = (minutes: number) =>
      new Date(now.getTime() - minutes * 60_000).toISOString();
    const entries = Array.from({ length: 51 }, (_, index) =>
      candidate({
        id: `conversation-${String(index).padStart(2, "0")}`,
        latestActivityAt: minutesAgo(index + 10)
      })
    );
    entries.push(
      ...Array.from({ length: 30 }, (_, index) =>
        subagentCandidate({
          id: `child-${String(index).padStart(2, "0")}`,
          parent: "conversation-00",
          latestActivityAt: minutesAgo(index + 20)
        })
      ),
      subagentCandidate({
        id: "grandchild",
        parent: "child-00",
        latestActivityAt: minutesAgo(5)
      })
    );
    const adapter = createCodexHistoricalProviderAdapter({
      client: {} as MemoryApiClient
    });

    const plan = scheduleHistoricalPages(
      adapter.selectCandidates(entries, now),
      now.toISOString(),
      "all",
      7
    );
    const ids = plan.selections
      .slice(0, plan.history.pages[0]!.end)
      .map((entry) => entry.candidateId);
    expect(plan.selections[plan.history.pages[1]!.start]?.candidateId).toBe(
      "conversation-50"
    );

    // 50 Conversations plus all 31 threads that belong to the newest one.
    expect(ids).toHaveLength(81);
    expect(ids.slice(0, 4)).toEqual([
      "conversation-00",
      "grandchild",
      "child-00",
      "child-01"
    ]);
    expect(ids[32]).toBe("conversation-01");
    expect(ids).toContain("conversation-49");
    expect(ids).not.toContain("conversation-50");
  });

  it("ranks a Conversation by its most recent thread", () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const adapter = createCodexHistoricalProviderAdapter({
      client: {} as MemoryApiClient
    });

    const selected = adapter.selectCandidates(
      [
        candidate({ id: "quiet", latestActivityAt: "2026-08-10T00:00:00Z" }),
        candidate({ id: "recent", latestActivityAt: "2026-08-15T00:00:00Z" }),
        // Parent outside the window, kept alive by its subagent.
        candidate({ id: "parent", latestActivityAt: "2026-07-01T00:00:00Z" }),
        subagentCandidate({
          id: "busy-child",
          parent: "parent",
          latestActivityAt: "2026-08-16T00:00:00Z"
        }),
        // Its parent is not a candidate, so it stands on its own.
        subagentCandidate({
          id: "orphan",
          parent: "missing",
          latestActivityAt: "2026-08-12T00:00:00Z"
        })
      ],
      now
    );

    expect(selected.map((entry) => entry.candidateId)).toEqual([
      "parent",
      "busy-child",
      "recent",
      "orphan",
      "quiet"
    ]);
    expect(
      selected.slice(0, 2).map((entry) => entry.conversationActivityAt)
    ).toEqual(["2026-08-16T00:00:00Z", "2026-08-16T00:00:00Z"]);
  });

  it("breaks equal-activity ties by stable Conversation identity", () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const adapter = createCodexHistoricalProviderAdapter({
      client: {} as MemoryApiClient
    });
    const selected = adapter.selectCandidates(
      ["zeta", "alpha", "middle"].map((id) =>
        candidate({ id, latestActivityAt: "2026-08-17T00:00:00.000Z" })
      ),
      now
    );

    expect(selected.map((entry) => entry.candidateId)).toEqual([
      "alpha",
      "middle",
      "zeta"
    ]);
  });
});

describe("historical window configuration", () => {
  it("defaults to seven-day windows and rejects invalid settings", () => {
    expect(readHistoricalWindowConfig({})).toEqual({ windowDays: 7 });
    expect(
      readHistoricalWindowConfig({
        MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS: "all"
      }).lookbackDays
    ).toBe("all");
    for (const invalid of ["-1", "0", "3.5", "none", "1e3"]) {
      expect(() =>
        readHistoricalWindowConfig({
          MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS: invalid
        })
      ).toThrow("LOOKBACK_DAYS");
      expect(() =>
        readHistoricalWindowConfig({
          MEMORY_HISTORICAL_IMPORT_WINDOW_DAYS: invalid
        })
      ).toThrow("WINDOW_DAYS");
    }
  });
});

describe("provider-owned historical discovery", () => {
  it("holds malformed and differently scoped repairs until the matching grant returns", async () => {
    const koedHome = temporaryDirectory();
    const directory = path.join(koedHome, "state");
    mkdirSync(directory);
    const file = path.join(directory, "scoped-historical-ingestion.json");
    writeFileSync(file, "{");
    const discoverCandidates = vi.fn(async () => [] as string[]);
    const adapter: HistoricalProviderAdapter<string> = {
      aiClient: "scoped",
      candidateId: (id) => id,
      discoverCandidates,
      selectCandidates: () => [],
      processNextBatch: async ({ selection }) => ({
        state: "completed",
        selection
      })
    };
    const checkpoint = {
      version: 1,
      fullInventory: true,
      selectionFrozen: true,
      runCompleted: true,
      selections: []
    };
    vi.useFakeTimers();
    const options = {
      adapter,
      koedHome,
      selectionScope: "active",
      retryMs: 1000
    };
    const coordinator = startHistoricalIngestionCoordinator(options);
    try {
      for (const invalid of [{}, { ...checkpoint, selectionScope: "prior" }]) {
        const bytes = JSON.stringify(invalid);
        writeFileSync(file, bytes);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(readFileSync(file, "utf8")).toBe(bytes);
        expect(discoverCandidates).not.toHaveBeenCalled();
      }
      writeFileSync(
        file,
        JSON.stringify({ ...checkpoint, selectionScope: "active" })
      );
      await vi.advanceTimersByTimeAsync(30_000);
      expect(coordinator.snapshot().runCompleted).toBe(true);
      await coordinator.stop();
      const next = startHistoricalIngestionCoordinator({
        ...options,
        selectionScope: "next"
      });
      try {
        expect(discoverCandidates).toHaveBeenCalledTimes(1);
      } finally {
        await next.stop();
      }
    } finally {
      await coordinator.stop();
      vi.useRealTimers();
    }
  });

  it("retries a buffered inventory after the checkpoint becomes readable before it is writable", async () => {
    const koedHome = temporaryDirectory();
    const directory = path.join(koedHome, "state");
    mkdirSync(directory);
    const file = path.join(directory, "buffered-historical-ingestion.json");
    writeFileSync(file, "{");
    const seen: string[] = [];
    const adapter: HistoricalProviderAdapter<string> = {
      aiClient: "buffered",
      candidateId: (id) => id,
      selectCandidates: (ids, now) =>
        ids.map((candidateId) => ({
          candidateId,
          aiClient: "buffered",
          frontierOffset: 123,
          frontierLine: 1,
          latestActivityAt: now.toISOString()
        })),
      async processNextBatch({ selection }) {
        seen.push(selection.candidateId);
        return { state: "completed", selection };
      }
    };
    vi.useFakeTimers();
    const scheduler = createHistoricalBatchScheduler(60_000);
    const onError = vi.fn();
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      retryMs: 1000,
      onError,
      batchScheduler: scheduler
    });
    try {
      coordinator.offerCandidates(["stale"]);
      coordinator.offerCandidates(["saved"]);
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          selectionFrozen: false,
          runCompleted: false,
          selections: []
        })
      );
      const blocked = file + "." + process.pid + ".tmp";
      mkdirSync(blocked);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(onError).toHaveBeenCalledWith(
        "historical_ingestion_state_persist_failed"
      );
      expect(seen).toEqual([]);
      rmSync(blocked, { recursive: true });
      const otherClient = vi.fn(async () => undefined);
      const other = scheduler.runExclusive(otherClient);
      await vi.advanceTimersByTimeAsync(10);
      expect(otherClient).toHaveBeenCalledTimes(1);
      await other;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(seen).toEqual(["saved"]);
    } finally {
      await coordinator.stop();
      vi.useRealTimers();
    }
  });

  it.each(["repair", "disconnect"])(
    "holds a damaged checkpoint until %s",
    async (mode) => {
      const koedHome = temporaryDirectory();
      const directory = path.join(koedHome, "state");
      mkdirSync(directory);
      const file = path.join(directory, "held-historical-ingestion.json");
      writeFileSync(file, "{");
      const onError = vi.fn();
      const seen: number[] = [];
      const adapter: HistoricalProviderAdapter<string> = {
        aiClient: "held",
        candidateId: (id) => id,
        selectCandidates: () => [],
        async processNextBatch({ selection }) {
          seen.push(selection.frontierOffset);
          return { state: "completed", selection };
        }
      };
      vi.useFakeTimers();
      const coordinator = startHistoricalIngestionCoordinator({
        adapter,
        koedHome,
        onError,
        retryMs: 1000
      });
      try {
        coordinator.offerCandidates(["saved"]);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(onError).toHaveBeenCalledWith(
          "historical_ingestion_state_unreadable"
        );
        expect(readFileSync(file, "utf8")).toBe("{");
        expect(seen).toEqual([]);
        rmSync(file);
        await vi.advanceTimersByTimeAsync(30_000);
        if (mode === "disconnect") await coordinator.stop();
        writeFileSync(
          file,
          JSON.stringify({
            version: 1,
            selectionFrozen: true,
            runCompleted: false,
            selections: [
              {
                candidateId: "saved",
                aiClient: "held",
                frontierOffset: 123,
                frontierLine: 2,
                latestActivityAt: "2026-01-01T00:00:00Z"
              }
            ]
          })
        );
        await vi.advanceTimersByTimeAsync(31_000);
        expect(seen).toEqual(mode === "repair" ? [123] : []);
      } finally {
        await coordinator.stop();
        vi.useRealTimers();
      }
    }
  );

  it("resumes a frozen selection after the legacy activation checkpoint is repaired", async () => {
    const koedHome = temporaryDirectory();
    const directory = path.join(koedHome, "state");
    mkdirSync(directory);
    const activation = path.join(directory, "codex-transcript-watcher.json");
    writeFileSync(activation, "{");
    const saved = {
      candidateId: "saved",
      aiClient: "codex",
      frontierOffset: 123,
      frontierLine: 2,
      latestActivityAt: "2026-01-01T00:00:00.000Z"
    };
    writeFileSync(
      path.join(directory, "codex-historical-ingestion.json"),
      JSON.stringify({
        version: 1,
        selectionFrozen: true,
        runCompleted: false,
        selections: [saved]
      })
    );
    const onError = vi.fn();
    const seen: number[] = [];
    const adapter: HistoricalProviderAdapter<string> = {
      aiClient: "codex",
      legacyActivationAt: readCodexWatcherActivation,
      candidateId: (id) => id,
      selectCandidates: () => [{ ...saved, frontierOffset: 999 }],
      async processNextBatch({ selection }) {
        seen.push(selection.frontierOffset);
        return { state: "completed", selection };
      }
    };
    vi.useFakeTimers();
    try {
      const coordinator = startHistoricalIngestionCoordinator({
        adapter,
        koedHome,
        retryMs: 1000,
        onError
      });
      try {
        coordinator.offerCandidates(["saved"]);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(onError).toHaveBeenCalledWith(
          "codex_activation_checkpoint_unreadable"
        );
        expect(seen).toEqual([]);
        const activatedAt = "2026-01-02T00:00:00.000Z";
        rmSync(activation);
        await vi.advanceTimersByTimeAsync(31_000);
        expect(seen).toEqual([]);
        writeFileSync(
          activation,
          JSON.stringify({ version: 5, baselineFileFrontiers: {}, activatedAt })
        );
        await vi.advanceTimersByTimeAsync(31_000);
        expect(coordinator.snapshot().history?.anchorAt).toBe(activatedAt);
        expect(seen).toEqual([123]);
      } finally {
        await coordinator.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, 1])(
    "finishes %i skipped selections locally without scheduling retries",
    async (count) => {
      vi.useFakeTimers();
      const koedHome = temporaryDirectory();
      const completeRun = vi.fn();
      const discoverCandidates = vi.fn(async () => (count ? ["skip"] : []));
      const adapter: HistoricalProviderAdapter<string> = {
        aiClient: "local-only",
        discoverCandidates,
        candidateId: (id) => id,
        selectCandidates: (entries) =>
          entries.map((candidateId) => ({
            aiClient: "local-only",
            candidateId,
            frontierOffset: 1,
            frontierLine: 1,
            latestActivityAt: "2026-08-17T00:00:00.000Z"
          })),
        processNextBatch: async ({ selection }) => ({
          state: "skipped",
          selection
        }),
        completeRun
      };
      const start = () =>
        startHistoricalIngestionCoordinator({ adapter, koedHome, retryMs: 50 });
      let coordinator = start();
      try {
        await vi.advanceTimersByTimeAsync(1);
        expect(coordinator.snapshot().runCompleted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        await coordinator.stop();
        coordinator = start();
        expect(coordinator.snapshot().runCompleted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        expect(discoverCandidates).toHaveBeenCalledTimes(1);
        expect(completeRun).not.toHaveBeenCalled();
      } finally {
        await coordinator.stop();
        vi.useRealTimers();
      }
    }
  );

  it("offers discovered candidates without requiring a Transcript Watcher signal", async () => {
    const processed: string[] = [];
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "discovery-provider",
      discoverCandidates: async () => [{ id: "discovered-conversation" }],
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry) => ({
          aiClient: "discovery-provider",
          candidateId: entry.id,
          frontierOffset: 10,
          frontierLine: 1,
          latestActivityAt: "2026-08-17T00:00:00.000Z"
        })),
      async processNextBatch({ selection }) {
        processed.push(selection.candidateId);
        return { state: "completed", selection, runId: "run-discovery" };
      },
      completeRun: async () => undefined
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome: temporaryDirectory(),
      retryMs: 60_000
    });

    await vi.waitFor(() =>
      expect(coordinator.snapshot().runCompleted).toBe(true)
    );

    expect(processed).toEqual(["discovered-conversation"]);
    await coordinator.stop();
  });

  it("records progress and pass failures for status readers", async () => {
    let calls = 0;
    const koedHome = temporaryDirectory();
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "progress-provider",
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry) => ({
          aiClient: "progress-provider",
          candidateId: entry.id,
          frontierOffset: 10,
          frontierLine: 1,
          latestActivityAt: "2026-08-17T00:00:00.000Z"
        })),
      async processNextBatch({ selection }) {
        calls += 1;
        if (calls === 1) return { state: "progress", selection };
        throw new Error("historical_batch_rejected");
      }
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      retryMs: 60_000,
      now: () => new Date("2026-08-18T00:00:00.000Z")
    });
    coordinator.offerCandidates([{ id: "conversation" }]);

    await vi.waitFor(() =>
      expect(coordinator.snapshot().progress?.lastErrorCode).toBe(
        "historical_batch_rejected"
      )
    );
    const saved = JSON.parse(
      readFileSync(
        path.join(
          koedHome,
          "state",
          "progress-provider-historical-ingestion.json"
        ),
        "utf8"
      )
    ) as { progress?: unknown };
    expect(saved.progress).toEqual({
      updatedAt: "2026-08-18T00:00:00.000Z",
      lastBatchState: "progress",
      lastProgressAt: "2026-08-18T00:00:00.000Z",
      lastErrorCode: "historical_batch_rejected",
      lastErrorAt: "2026-08-18T00:00:00.000Z",
      failingSince: "2026-08-18T00:00:00.000Z"
    });
    await coordinator.stop();
  });

  it("reports persistence and pass failures without crashing and retries after storage recovers", async () => {
    const koedHome = temporaryDirectory();
    const stateDirectory = path.join(koedHome, "state");
    const errors: string[] = [];
    let calls = 0;
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "storage-failure-provider",
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry) => ({
          aiClient: "storage-failure-provider",
          candidateId: entry.id,
          frontierOffset: 10,
          frontierLine: 1,
          latestActivityAt: "2026-08-17T00:00:00.000Z"
        })),
      async processNextBatch({ selection }) {
        calls += 1;
        if (calls === 1) {
          rmSync(stateDirectory, { recursive: true });
          writeFileSync(stateDirectory, "not a directory");
          throw new Error("historical_batch_rejected");
        }
        return { state: "completed", selection, runId: "recovered-run" };
      },
      completeRun: async () => undefined
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      retryMs: 100,
      onError: (code) => errors.push(code)
    });
    coordinator.offerCandidates([{ id: "conversation" }]);

    try {
      await vi.waitFor(() => expect(errors).toHaveLength(2));
      expect(errors).toEqual([
        "historical_ingestion_state_persist_failed",
        "historical_batch_rejected"
      ]);
      expect(coordinator.snapshot().progress?.lastErrorCode).toBe(
        "historical_batch_rejected"
      );
      rmSync(stateDirectory);
      await vi.waitFor(() =>
        expect(coordinator.snapshot().runCompleted).toBe(true)
      );
      expect(calls).toBeGreaterThan(1);
    } finally {
      await coordinator.stop();
    }
  });

  it("ends a run of failures on a clean pass with nothing to import", async () => {
    let calls = 0;
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "recovering-provider",
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry) => ({
          aiClient: "recovering-provider",
          candidateId: entry.id,
          frontierOffset: 10,
          frontierLine: 1,
          latestActivityAt: "2026-08-17T00:00:00.000Z"
        })),
      async processNextBatch({ selection }) {
        calls += 1;
        if (calls === 1) throw new Error("historical_batch_rejected");
        // Waiting on downstream completion: no progress, but no failure.
        return { state: "source_exhausted", selection };
      }
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome: temporaryDirectory(),
      retryMs: 1
    });
    coordinator.offerCandidates([{ id: "conversation" }]);

    await vi.waitFor(() => expect(calls).toBeGreaterThan(1));
    await vi.waitFor(() =>
      expect(coordinator.snapshot().progress?.failingSince).toBeUndefined()
    );
    expect(coordinator.snapshot().progress?.lastErrorCode).toBe(
      "historical_batch_rejected"
    );
    expect(coordinator.snapshot().progress?.recoveredAt).toBeDefined();
    await coordinator.stop();
  });

  it("ignores discovery that resolves after stop", async () => {
    let resolveDiscovery!: (value: { id: string }[]) => void;
    const discovery = new Promise<{ id: string }[]>((resolve) => {
      resolveDiscovery = resolve;
    });
    const koedHome = temporaryDirectory();
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "late-discovery",
      discoverCandidates: () => discovery,
      candidateId: (entry) => entry.id,
      selectCandidates: () => {
        throw new Error("must not select");
      },
      processNextBatch: async () => {
        throw new Error("must not process");
      }
    };
    const errors: string[] = [];
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      retryMs: 10,
      onError: (code) => errors.push(code)
    });
    await coordinator.stop();
    resolveDiscovery([{ id: "late" }]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(coordinator.snapshot().selectionFrozen).toBe(false);
    expect(errors).toEqual([]);
  });

  it("retries discovery after the initial cohort cannot be persisted", async () => {
    const koedHome = temporaryDirectory();
    const stateDirectory = path.join(koedHome, "state");
    writeFileSync(stateDirectory, "blocked");
    const errors: string[] = [];
    let recovered = false;
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "discovery-save",
      discoverCandidates: async () => [{ id: recovered ? "current" : "stale" }],
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry) => ({
          aiClient: "discovery-save",
          candidateId: entry.id,
          frontierOffset: 10,
          frontierLine: 1,
          latestActivityAt: "2026-08-17T00:00:00.000Z"
        })),
      async processNextBatch({ selection }) {
        return { state: "completed", selection, runId: "run" };
      },
      completeRun: async () => undefined
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      retryMs: 10,
      onError: (code) => errors.push(code)
    });
    try {
      await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
      rmSync(stateDirectory);
      recovered = true;
      await vi.waitFor(() =>
        expect(coordinator.snapshot().runCompleted).toBe(true)
      );
      const saved = JSON.parse(
        readFileSync(
          path.join(stateDirectory, "discovery-save-historical-ingestion.json"),
          "utf8"
        )
      ) as { runCompleted: boolean; selections: { candidateId: string }[] };
      expect(saved.runCompleted).toBe(true);
      expect(
        saved.selections.map(
          (selection: { candidateId: string }) => selection.candidateId
        )
      ).toEqual(["current"]);
    } finally {
      await coordinator.stop();
    }
  });

  it("retries persisting completion after storage recovers", async () => {
    const koedHome = temporaryDirectory();
    const stateDirectory = path.join(koedHome, "state");
    const errors: string[] = [];
    let completions = 0;
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "completion-save",
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry) => ({
          aiClient: "completion-save",
          candidateId: entry.id,
          frontierOffset: 10,
          frontierLine: 1,
          latestActivityAt: "2026-08-17T00:00:00.000Z"
        })),
      async processNextBatch({ selection }) {
        return { state: "completed", selection, runId: "run" };
      },
      async completeRun() {
        completions++;
        rmSync(stateDirectory, { recursive: true });
        writeFileSync(stateDirectory, "blocked");
      }
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      retryMs: 10,
      onError: (code) => errors.push(code)
    });
    coordinator.offerCandidates([{ id: "conversation" }]);
    try {
      await vi.waitFor(() =>
        expect(errors).toContain("historical_ingestion_state_persist_failed")
      );
      rmSync(stateDirectory);
      await vi.waitFor(() => {
        const saved = JSON.parse(
          readFileSync(
            path.join(
              stateDirectory,
              "completion-save-historical-ingestion.json"
            ),
            "utf8"
          )
        ) as { runCompleted: boolean };
        expect(saved.runCompleted).toBe(true);
      });
      expect(completions).toBe(1);
    } finally {
      await coordinator.stop();
    }
  });

  it("can replay Codex completions only with the previously saved artifact ID", async () => {
    const lookupHistoricalImportSource = vi.fn(async () => ({
      source: { state: "completed", runId: "stable" }
    }));
    const adapter = createCodexHistoricalProviderAdapter({
      client: { lookupHistoricalImportSource } as unknown as MemoryApiClient
    });
    const previous = {
      candidateId: "gone",
      aiClient: "codex",
      frontierOffset: 10,
      frontierLine: 1,
      latestActivityAt: new Date().toISOString()
    };
    const saved = { ...previous, artifactId: "saved" };
    expect(adapter.canReplayCompletion?.(previous, saved)).toBe(false);
    expect(
      adapter.canReplayCompletion?.(saved, {
        ...saved,
        artifactId: "different"
      })
    ).toBe(false);
    expect(adapter.canReplayCompletion?.(saved, saved)).toBe(true);
    await expect(
      adapter.processNextBatch({ selection: saved, runId: "stable" })
    ).resolves.toMatchObject({ state: "completed", runId: "stable" });
    expect(lookupHistoricalImportSource).toHaveBeenCalledWith(
      "saved",
      "resume"
    );
  });

  it("checkpoints completions that need the local transcript before starting another source", async () => {
    const koedHome = temporaryDirectory();
    const checkpoint = path.join(
      koedHome,
      "state",
      "local-historical-ingestion.json"
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    const adapter: HistoricalProviderAdapter<string> = {
      aiClient: "local",
      candidateId: (id) => id,
      selectCandidates: (entries) =>
        entries.map((candidateId) => ({
          aiClient: "local",
          candidateId,
          frontierOffset: 10,
          frontierLine: 1,
          latestActivityAt: new Date(Date.now() - 10_000).toISOString()
        })),
      async processNextBatch({ candidate, selection }) {
        if (!candidate) return { state: "waiting", selection };
        if (candidate === "third") {
          blocked = true;
          await gate;
        }
        return { state: "completed", selection, runId: "stable" };
      }
    };
    const options = { koedHome, adapter, retryMs: 1000 };
    const first = startHistoricalIngestionCoordinator(options);
    first.offerCandidates(["first", "removed", "third"]);
    let interrupted: string;
    try {
      await vi.waitFor(() => expect(blocked).toBe(true));
      interrupted = readFileSync(checkpoint, "utf8");
    } finally {
      const stopping = first.stop();
      release();
      await stopping;
    }
    writeFileSync(checkpoint, interrupted);
    const resumed = startHistoricalIngestionCoordinator(options);
    try {
      resumed.offerCandidates(["first", "third"]);
      await vi.waitFor(() =>
        expect(resumed.snapshot().runCompleted).toBe(true)
      );
    } finally {
      await resumed.stop();
    }
  });

  it.each([false, true])(
    "bounds recovery work and handles shutdown checkpoint failure=%s",
    async (failSave) => {
      vi.spyOn(performance, "now").mockReturnValue(10);
      const errors: string[] = [];
      const koedHome = temporaryDirectory();
      const checkpoint = path.join(
        koedHome,
        "state",
        "receipt-historical-ingestion.json"
      );
      const ids = Array.from({ length: 40 }, (_, i) => String(i));
      const durable = new Set<string>();
      const revisited: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const adapter: HistoricalProviderAdapter<string> = {
        aiClient: "receipt",
        canReplayCompletion: () => true,
        candidateId: (id) => id,
        selectCandidates: (entries) =>
          entries.map((candidateId) => ({
            aiClient: "receipt",
            candidateId,
            frontierOffset: 10,
            frontierLine: 1,
            latestActivityAt: new Date(Date.now() - 10_000).toISOString()
          })),
        async processNextBatch({ selection, runId }) {
          if (durable.size === 23) await gate;
          if (durable.has(selection.candidateId)) {
            expect(runId).toBe("stable");
            revisited.push(selection.candidateId);
          }
          durable.add(selection.candidateId);
          return { state: "completed", selection, runId: "stable" };
        }
      };
      const options = {
        koedHome,
        adapter,
        retryMs: 1000,
        onError: (code: string) => errors.push(code)
      };
      const first = startHistoricalIngestionCoordinator(options);
      first.offerCandidates(ids);
      await vi.waitFor(() => expect(durable.size).toBe(23));
      const interrupted = readFileSync(checkpoint, "utf8");
      const blocked = `${checkpoint}.${process.pid}.tmp`;
      if (failSave) mkdirSync(blocked);
      const stopping = first.stop();
      release();
      await stopping;
      if (failSave) rmSync(blocked, { recursive: true });
      expect(errors).toEqual(
        failSave ? ["historical_ingestion_state_persist_failed"] : []
      );
      const before = JSON.parse(interrupted) as {
        selections: HistoricalCandidateSelection[];
      };
      // The run ID saved the first receipt, followed by a group of sixteen.
      expect(before.selections.filter((s) => s.terminalState)).toHaveLength(17);
      const saved = JSON.parse(readFileSync(checkpoint, "utf8")) as {
        selections: HistoricalCandidateSelection[];
      };
      expect(
        saved.selections.filter(
          (s: HistoricalCandidateSelection) => s.terminalState
        )
      ).toHaveLength(failSave ? 17 : durable.size);

      // Restore only the checkpoint present before graceful shutdown.
      writeFileSync(checkpoint, interrupted);
      const resumed = startHistoricalIngestionCoordinator(options);
      resumed.offerCandidates(ids);
      try {
        await vi.waitFor(() =>
          expect(resumed.snapshot().runCompleted).toBe(true)
        );
        expect(durable).toEqual(new Set(ids));
        // Includes the one in-flight request that finished during shutdown.
        expect(revisited).toHaveLength(7);
      } finally {
        await resumed.stop();
      }
    }
  );

  it("retries transient discovery failures before freezing the cohort", async () => {
    let discoveryAttempts = 0;
    const errors: string[] = [];
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "retrying-discovery-provider",
      async discoverCandidates() {
        discoveryAttempts += 1;
        if (discoveryAttempts === 1) {
          throw new Error("historical_discovery_temporarily_unavailable");
        }
        return [{ id: "recovered-conversation" }];
      },
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry) => ({
          aiClient: "retrying-discovery-provider",
          candidateId: entry.id,
          frontierOffset: 10,
          frontierLine: 1,
          latestActivityAt: "2026-08-17T00:00:00.000Z"
        })),
      async processNextBatch({ selection }) {
        return { state: "completed", selection, runId: "run-recovered" };
      },
      completeRun: async () => undefined
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome: temporaryDirectory(),
      retryMs: 5,
      onError: (code) => errors.push(code)
    });

    await vi.waitFor(() =>
      expect(coordinator.snapshot().runCompleted).toBe(true)
    );

    expect(discoveryAttempts).toBe(2);
    expect(errors).toEqual(["historical_discovery_temporarily_unavailable"]);
    expect(coordinator.snapshot().selections).toHaveLength(1);
    await coordinator.stop();
  });
});

describe("historical pass error codes", () => {
  it("keeps the Memory API's code for a rejected request", () => {
    expect(
      historicalPassErrorCode(
        new MemoryApiError("Request failed with 409", {
          status: 409,
          payload: { code: "historical_import_state_conflict" }
        })
      )
    ).toBe("historical_import_state_conflict");
    expect(
      historicalPassErrorCode(
        new MemoryApiError("Request failed with 400", { status: 400 })
      )
    ).toBe("memory_api_http_400");
    expect(
      historicalPassErrorCode(new Error("pi_historical_frontier_conflict"))
    ).toBe("pi_historical_frontier_conflict");
    expect(historicalPassErrorCode(new Error("Something broke."))).toBe(
      "historical_ingestion_pass_failed"
    );
  });
});

describe("provider-neutral historical batch scheduling", () => {
  it("restores the priority of a saved Codex family without changing its import range", async () => {
    const koedHome = temporaryDirectory();
    const batchScheduler = createHistoricalBatchScheduler();
    const parent = candidate({
      id: "parent",
      latestActivityAt: "2026-11-10T00:00:00.000Z"
    });
    const child = candidate({
      id: "child",
      latestActivityAt: "2026-11-30T00:00:00.000Z"
    });
    child.context.threadKind = "subagent";
    child.context.parentThreadId = parent.sourceSessionId;
    child.frontierOffset += 50;
    const adapter = createCodexHistoricalProviderAdapter({
      client: {} as MemoryApiClient
    });
    const saved = adapter
      .selectCandidates([parent, child], new Date("2026-12-01T00:00:00.000Z"))
      .map(({ conversationActivityAt: _priority, ...selection }) => selection);
    mkdirSync(path.join(koedHome, "state"));
    writeFileSync(
      path.join(koedHome, "state", "codex-historical-ingestion.json"),
      JSON.stringify({
        version: 1,
        selectionFrozen: true,
        selections: saved
      })
    );
    const processed: string[] = [];
    const processNextBatch: HistoricalProviderAdapter<unknown>["processNextBatch"] =
      async ({ selection }) => {
        processed.push(selection.candidateId);
        return { state: "completed", selection };
      };
    const codex = startHistoricalIngestionCoordinator({
      adapter: { ...adapter, processNextBatch },
      koedHome,
      retryMs: 60_000,
      batchScheduler
    });
    const pi = startHistoricalIngestionCoordinator({
      koedHome,
      retryMs: 60_000,
      batchScheduler,
      adapter: {
        aiClient: "pi",
        candidateId: (id: string) => id,
        selectCandidates: () => [
          {
            aiClient: "pi",
            candidateId: "pi",
            latestActivityAt: "2026-11-20T00:00:00.000Z",
            frontierOffset: 10,
            frontierLine: 1
          }
        ],
        processNextBatch
      }
    });
    try {
      expect(codex.snapshot().selections).toEqual(
        saved.map((selection) => ({
          ...selection,
          conversationActivityAt: child.latestActivityAt
        }))
      );
      codex.offerCandidates([parent, child]);
      pi.offerCandidates(["pi"]);
      await vi.waitFor(() =>
        expect(processed).toEqual(["parent", "child", "pi"])
      );
    } finally {
      await Promise.all([codex.stop(), pi.stop()]);
    }
  });

  it.each([true, false])(
    "orders resumed work when discovery finishes within the startup window: %s",
    async (withinWindow) => {
      const koedHome = temporaryDirectory();
      const batchScheduler = createHistoricalBatchScheduler(
        withinWindow ? 1000 : 20
      );
      const processed: string[] = [];
      const selection = (
        aiClient: string,
        latestActivityAt: string
      ): HistoricalCandidateSelection => ({
        aiClient,
        candidateId: aiClient,
        latestActivityAt,
        frontierOffset: 10,
        frontierLine: 1
      });
      const saved = selection("pi", "2026-08-17T00:00:00.000Z");
      mkdirSync(path.join(koedHome, "state"));
      writeFileSync(
        path.join(koedHome, "state", "pi-historical-ingestion.json"),
        JSON.stringify({
          version: 1,
          selectionFrozen: true,
          selections: [saved]
        })
      );
      let rediscover!: (ids: string[]) => void;
      const discovery = new Promise<string[]>((resolve) => {
        rediscover = resolve;
      });
      const start = (
        frozen: HistoricalCandidateSelection,
        discoverCandidates?: () => Promise<string[]>
      ) =>
        startHistoricalIngestionCoordinator({
          koedHome,
          retryMs: 60_000,
          batchScheduler,
          adapter: {
            aiClient: frozen.aiClient,
            discoverCandidates,
            candidateId: (id: string) => id,
            selectCandidates: () => [frozen],
            async processNextBatch({ candidate, selection }) {
              if (!candidate) return { state: "waiting", selection };
              processed.push(candidate);
              return { state: "completed", selection };
            }
          }
        });
      const pi = start(saved, () => discovery);
      const codex = start(selection("codex", "2026-08-16T00:00:00.000Z"));
      try {
        codex.offerCandidates(["codex"]);
        if (withinWindow) {
          await new Promise((resolve) => setTimeout(resolve, 35));
          expect(processed).toEqual([]);
        } else {
          await vi.waitFor(() =>
            expect(pi.snapshot().progress?.lastBatchState).toBe("waiting")
          );
          await vi.waitFor(() => expect(processed).toEqual(["codex"]));
        }
        rediscover(["pi"]);
        await vi.waitFor(() =>
          expect(processed).toEqual(
            withinWindow ? ["pi", "codex"] : ["codex", "pi"]
          )
        );
      } finally {
        rediscover([]);
        await Promise.all([pi.stop(), codex.stop()]);
      }
    }
  );

  it("imports the newest ready Conversation across providers at batch boundaries", async () => {
    const batchScheduler = createHistoricalBatchScheduler();
    const koedHome = temporaryDirectory();
    const processed: string[] = [];
    const start = (aiClient: string) =>
      startHistoricalIngestionCoordinator({
        koedHome,
        batchScheduler,
        now: () => new Date("2026-08-16T00:00:00.000Z"),
        retryMs: 60_000,
        adapter: {
          aiClient,
          candidateId: (activity: string) => activity,
          selectCandidates: (activities) =>
            activities.map((activity) => ({
              aiClient,
              candidateId: activity,
              latestActivityAt: activity,
              frontierOffset: 10,
              frontierLine: 1
            })),
          async processNextBatch({ selection }) {
            processed.push(`${aiClient}:${selection.candidateId.slice(8, 10)}`);
            return {
              state: processed.length === 1 ? "progress" : "completed",
              selection
            };
          }
        }
      });
    const claude = start("claude");
    const codex = start("codex");
    const pi = start("pi");
    try {
      pi.offerCandidates(["2026-08-12T00:00:00.000Z"]);
      claude.offerCandidates(["2026-08-14T00:00:00.000Z"]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(processed).toEqual([]);
      codex.offerCandidates([
        "2026-08-15T00:00:00.000Z",
        "2026-08-13T00:00:00.000Z"
      ]);
      await vi.waitFor(() =>
        expect(processed).toEqual([
          "codex:15",
          "codex:15",
          "claude:14",
          "codex:13",
          "pi:12"
        ])
      );
    } finally {
      await Promise.all([claude.stop(), codex.stop(), pi.stop()]);
    }
  });

  it("starts ready work after the bounded startup discovery window", async () => {
    const scheduler = createHistoricalBatchScheduler(20);
    const finishDiscovery = scheduler.waitForDiscovery?.();
    try {
      await expect(scheduler.runExclusive(async () => "ready")).resolves.toBe(
        "ready"
      );
    } finally {
      finishDiscovery?.();
    }
  });

  it("does not start a queued batch after stop", async () => {
    const scheduler = createHistoricalBatchScheduler();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = scheduler.runExclusive(() => blocked);
    let queued!: () => void;
    const queuedSignal = new Promise<void>((resolve) => {
      queued = resolve;
    });
    const processed: string[] = [];
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "queued-stop",
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry) => ({
          aiClient: "queued-stop",
          candidateId: entry.id,
          frontierOffset: 10,
          frontierLine: 1,
          latestActivityAt: "2026-08-17T00:00:00.000Z"
        })),
      async processNextBatch({ selection }) {
        processed.push(selection.candidateId);
        return { state: "completed", selection, runId: "run" };
      }
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome: temporaryDirectory(),
      retryMs: 60_000,
      batchScheduler: {
        runExclusive(operation, options) {
          const result = scheduler.runExclusive(operation, options);
          queued();
          return result;
        }
      }
    });
    coordinator.offerCandidates([{ id: "queued" }]);
    await queuedSignal;
    await coordinator.stop();
    release();
    await first;
    expect(processed).toEqual([]);
    expect(coordinator.snapshot().selections[0]?.terminalState).toBeUndefined();
  });

  it("does not complete a run when stop interrupts its selection loop", async () => {
    let started!: () => void;
    let release!: () => void;
    const startedSignal = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const processed: string[] = [];
    const completed: string[] = [];
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "interrupted-stop",
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry) => ({
          aiClient: "interrupted-stop",
          candidateId: entry.id,
          frontierOffset: 10,
          frontierLine: 1,
          latestActivityAt: "2026-08-17T00:00:00.000Z"
        })),
      async processNextBatch({ selection }) {
        processed.push(selection.candidateId);
        started();
        await blocked;
        return { state: "completed", selection, runId: "run" };
      },
      async completeRun(runId) {
        completed.push(runId);
      }
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome: temporaryDirectory(),
      retryMs: 60_000
    });
    coordinator.offerCandidates([{ id: "first" }, { id: "second" }]);
    await startedSignal;
    const stopping = coordinator.stop();
    release();
    await stopping;
    expect(processed).toEqual(["first"]);
    expect(completed).toEqual([]);
    expect(coordinator.snapshot()).toMatchObject({
      runCompleted: false,
      selections: [{ terminalState: "completed" }, { candidateId: "second" }]
    });
  });

  it("serializes complete provider operations under one shared lease", async () => {
    const scheduler = createHistoricalBatchScheduler();
    let active = 0;
    let maximumActive = 0;
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const operation = (id: string, blocked = false) =>
      scheduler.runExclusive(async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        order.push(`${id}:start`);
        if (blocked) await firstBlocked;
        order.push(`${id}:end`);
        active -= 1;
      });

    const first = operation("codex", true);
    const second = operation("claude");
    const third = operation("pi");
    await vi.waitFor(() => expect(order).toEqual(["codex:start"]));
    releaseFirst();
    await Promise.all([first, second, third]);

    expect(maximumActive).toBe(1);
    expect(order).toEqual([
      "codex:start",
      "codex:end",
      "claude:start",
      "claude:end",
      "pi:start",
      "pi:end"
    ]);
  });
});

describe("bounded Codex historical parsing", () => {
  const source = {
    id: "source-1",
    runId: "run-1",
    artifactId: "artifact-1",
    sessionId: "11111111-1111-4111-8111-111111111111",
    sourceSessionId: "source-session-1",
    sourceFingerprint: "a".repeat(64),
    historicalCursorOffset: 0,
    historicalCursorLine: 0,
    registrationFrontierOffset: 1_000,
    state: "importing"
  };
  const selection = {
    aiClient: "codex",
    candidateId: "source-session-1",
    frontierOffset: 1_000,
    frontierLine: 10,
    latestActivityAt: "2026-08-17T00:00:00.000Z",
    adapterState: { threadKind: "conversation" }
  };

  it("skips malformed complete records while advancing a resumable checkpoint", () => {
    const valid = JSON.stringify({
      timestamp: "2026-08-17T00:00:01.000Z",
      type: "event_msg",
      payload: { type: "user_message", message: "remember this" }
    });
    const bytes = Buffer.from(`{malformed}\n${valid}\n`);

    const batch = buildCodexHistoricalBatch({
      bytes,
      absoluteStartOffset: 0,
      lineIndexOffset: 0,
      prior: {},
      source,
      selection,
      config: {
        maxBatchRows: 100,
        maxBatchBytes: 100_000,
        maxBatchRuntimeMs: 15_000,
        maxJournalBytesPerBatch: 100_000
      }
    });

    expect(batch).toMatchObject({
      bytesConsumed: bytes.byteLength,
      sourceLine: 2,
      malformedRecordCount: 1,
      parserState: { lastEventTime: "2026-08-17T00:00:01.000Z" }
    });
    expect(batch.items.map((item) => item.rawText)).toEqual(["remember this"]);
    expect(
      batch.items.every(
        (item) => typeof item.metadata.transcriptItemDiscriminator === "string"
      )
    ).toBe(true);
  });

  it("builds a journal range into the items an item batch would carry", () => {
    // A range is one unit of the batch builder. A deferred agent_message
    // resolves together with the response_item that supersedes it, so that
    // unit may hold more than one record.
    const bytes = Buffer.from(
      [
        {
          timestamp: "2026-08-17T00:00:02.000Z",
          type: "event_msg",
          payload: { type: "agent_message", message: "partial answer" }
        },
        {
          timestamp: "2026-08-17T00:00:03.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            id: "resp-1",
            content: [{ type: "output_text", text: "final answer" }]
          }
        }
      ]
        .map((record) => `${JSON.stringify(record)}\n`)
        .join("")
    );
    // Resumed mid-import, with the state an earlier batch left behind.
    const prior = {
      lastEventTime: "2026-08-17T00:00:00.000Z",
      assistantMessagePreference: "response_item" as const
    };
    const batch = buildCodexHistoricalBatch({
      bytes,
      absoluteStartOffset: 500,
      lineIndexOffset: 7,
      prior,
      source,
      selection: {
        ...selection,
        adapterState: { threadKind: "subagent", parentThreadId: "parent-1" }
      },
      config: {
        maxBatchRows: 100,
        maxBatchBytes: 100_000,
        maxBatchRuntimeMs: 15_000,
        maxJournalBytesPerBatch: 100_000
      }
    });
    expect(batch.bytesConsumed).toBe(bytes.byteLength);
    expect(batch.items.length).toBeGreaterThan(1);

    const range = buildCodexHistoricalJournalRange({
      bytes,
      absoluteStartOffset: 500,
      lineIndexOffset: 7,
      prior,
      sessionId: source.sessionId,
      sourceSessionId: source.sourceSessionId,
      sourceFingerprint: source.sourceFingerprint,
      threadKind: "subagent",
      parentThreadId: "parent-1"
    });

    expect(range.items).toEqual(batch.items);
    expect(range.sourceLine).toBe(batch.sourceLine);
    expect(range.parserState).toEqual(batch.parserState);
    expect(range.resolvedOffset).toBe(500 + bytes.byteLength);
  });

  it("builds a resumed paginated range from the stored state as an item batch does", () => {
    // What the historical cursor keeps between batches: the API stores only
    // these parser-state fields. Both paths resume from them alone.
    const prior = {
      lastEventTime: "2026-10-07T00:00:00.000Z",
      assistantMessagePreference: "response_item" as const
    };
    const threadId = "00000000-0000-4000-8000-000000000001";
    const completedMessage = (id: string, ordinal: number) => ({
      type: "event_msg",
      timestamp: "2026-10-07T00:00:00.000Z",
      ordinal,
      payload: {
        type: "item_completed",
        thread_id: threadId,
        turn_id: "turn-1",
        item: {
          type: "AgentMessage",
          id,
          content: [{ type: "Text", text: `text of ${id}` }]
        },
        completed_at_ms: Date.parse("2026-10-07T00:00:00.000Z")
      }
    });
    const bytes = Buffer.from(
      [completedMessage("first-agent", 2), completedMessage("second-agent", 4)]
        .map((record) => `${JSON.stringify(record)}\n`)
        .join("")
    );
    const paginatedSource = { ...source, sourceSessionId: threadId };

    const batch = buildCodexHistoricalBatch({
      bytes,
      absoluteStartOffset: 300,
      lineIndexOffset: 1,
      prior,
      source: paginatedSource,
      selection: { ...selection, adapterState: { threadKind: "subagent" } },
      config: {
        maxBatchRows: 100,
        maxBatchBytes: 100_000,
        maxBatchRuntimeMs: 15_000,
        maxJournalBytesPerBatch: 100_000
      }
    });
    const range = buildCodexHistoricalJournalRange({
      bytes,
      absoluteStartOffset: 300,
      lineIndexOffset: 1,
      prior,
      sessionId: paginatedSource.sessionId,
      sourceSessionId: threadId,
      sourceFingerprint: paginatedSource.sourceFingerprint,
      threadKind: "subagent"
    });

    expect(batch.items).toHaveLength(2);
    expect(range.items).toEqual(batch.items);
    expect(range.sourceLine).toBe(batch.sourceLine);
    expect(range.parserState).toEqual(batch.parserState);
  });

  describe("an undated record that is already at the byte cap", () => {
    // A record without a timestamp waits for the next dated one, whatever
    // the batch caps say.
    const undated = `${JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: "remember ".repeat(200) }
    })}\n`;
    const dated = `${JSON.stringify({
      timestamp: "2026-08-17T00:00:05.000Z",
      type: "event_msg",
      payload: { type: "user_message", message: "and this" }
    })}\n`;
    const config = {
      maxBatchRows: 100,
      maxBatchBytes: 1_000,
      maxBatchRuntimeMs: 15_000,
      maxJournalBytesPerBatch: 100_000
    };

    it("returns at once when no record in the window dates it", () => {
      let clockCalls = 0;
      const batch = buildCodexHistoricalBatch({
        bytes: Buffer.from(undated),
        absoluteStartOffset: 0,
        lineIndexOffset: 0,
        prior: {},
        source,
        selection,
        config,
        now: () => clockCalls++
      });

      expect(batch.bytesConsumed).toBe(0);
      expect(batch.journalRangeBytes).toBe(0);
      // One clock tick per millisecond of budget: reparsing the same bytes
      // until the budget ends would read the clock thousands of times.
      expect(clockCalls).toBeLessThan(5);
    });

    it("is committed by journal range with the record that dates it", () => {
      const bytes = Buffer.from(`${undated}${dated}`);
      let clockCalls = 0;
      const batch = buildCodexHistoricalBatch({
        bytes,
        absoluteStartOffset: 0,
        lineIndexOffset: 0,
        prior: {},
        source,
        selection,
        config,
        now: () => clockCalls++
      });

      expect(batch.items).toEqual([]);
      expect(batch.journalRangeBytes).toBe(bytes.byteLength);
      // The API resolves the whole range from the stored bytes.
      const range = buildCodexHistoricalJournalRange({
        bytes,
        absoluteStartOffset: 0,
        lineIndexOffset: 0,
        prior: {},
        sessionId: source.sessionId,
        sourceSessionId: source.sourceSessionId,
        sourceFingerprint: source.sourceFingerprint,
        threadKind: "conversation"
      });
      expect(range.resolvedOffset).toBe(bytes.byteLength);
      expect(range.items.map((item) => item.rawText)).toEqual([
        "remember ".repeat(200),
        "and this"
      ]);
    });
  });

  it("rebuilds a range cut before a held response item with the preference that item set", () => {
    // A legacy history with no stored preference. The agent_message is dated,
    // the response_item that supersedes it is not, so the parser sees the
    // response and still holds it back. Together the two reach the byte cap,
    // and the event alone does not fit an item batch.
    const event = `${JSON.stringify({
      timestamp: "2026-08-17T00:00:02.000Z",
      type: "event_msg",
      payload: { type: "agent_message", message: "answer ".repeat(900) }
    })}\n`;
    const response = `${JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        id: "resp-1",
        content: [{ type: "output_text", text: "answer ".repeat(700) }]
      }
    })}\n`;
    const later = `${JSON.stringify({
      timestamp: "2026-08-17T00:00:09.000Z",
      type: "event_msg",
      payload: { type: "user_message", message: "thanks" }
    })}\n`;
    const limits = {
      maxBatchRows: 100,
      maxBatchBytes: 10_000,
      maxBatchRuntimeMs: 15_000,
      maxJournalBytesPerBatch: 100_000
    };
    const build = (bytes: Buffer, maxBatchBytes: number) =>
      buildCodexHistoricalBatch({
        bytes,
        absoluteStartOffset: 0,
        lineIndexOffset: 0,
        prior: {},
        source,
        selection,
        config: { ...limits, maxBatchBytes }
      });

    const batch = build(Buffer.from(`${event}${response}`), 10_000);
    expect(batch.journalRangeBytes).toBe(Buffer.byteLength(event));
    expect(batch.journalRangeAssistantMessagePreference).toBe("response_item");

    // What an item batch carries for the event when the limits allow one.
    const fitting = build(Buffer.from(`${event}${response}${later}`), 100_000);
    const eventItems = fitting.items.filter(
      (item) =>
        item.sourceRecordType === "event_msg" &&
        item.eventTime?.endsWith("02.000Z")
    );
    expect(eventItems).toMatchObject([
      { observationOnly: true, projectionStatus: "raw_only" }
    ]);

    const range = buildCodexHistoricalJournalRange({
      bytes: Buffer.from(event),
      absoluteStartOffset: 0,
      lineIndexOffset: 0,
      prior: {
        assistantMessagePreference: batch.journalRangeAssistantMessagePreference
      },
      sessionId: source.sessionId,
      sourceSessionId: source.sourceSessionId,
      sourceFingerprint: source.sourceFingerprint,
      threadKind: "conversation"
    });
    expect(range.items).toEqual(eventItems);
    expect(range.parserState).toMatchObject({
      assistantMessagePreference: "response_item"
    });
  });

  it("yields on the row cap only after a complete record", () => {
    const lines = ["first", "second"].map((message, index) =>
      JSON.stringify({
        timestamp: `2026-08-17T00:00:0${index + 1}.000Z`,
        type: "event_msg",
        payload: { type: "user_message", message }
      })
    );
    const firstRecordBytes = Buffer.byteLength(`${lines[0]}\n`);

    const batch = buildCodexHistoricalBatch({
      bytes: Buffer.from(`${lines.join("\n")}\n`),
      absoluteStartOffset: 0,
      lineIndexOffset: 0,
      prior: {},
      source,
      selection,
      config: {
        maxBatchRows: 1,
        maxBatchBytes: 100_000,
        maxBatchRuntimeMs: 15_000,
        maxJournalBytesPerBatch: 100_000
      }
    });

    expect(batch.bytesConsumed).toBe(firstRecordBytes);
    expect(batch.sourceLine).toBe(1);
    expect(batch.items.map((item) => item.rawText)).toEqual(["first"]);
  });

  it("yields on byte and runtime caps only after complete records", () => {
    const lines = ["first bounded record", "second \u00e9 bounded record"].map(
      (message, index) =>
        JSON.stringify({
          timestamp: `2026-08-17T00:00:0${index + 1}.000Z`,
          type: "event_msg",
          payload: { type: "user_message", message }
        })
    );
    const bytes = Buffer.from(`${lines.join("\n")}\n`);
    const firstRecordBytes = Buffer.byteLength(`${lines[0]}\n`);
    const baseConfig = {
      maxBatchRows: 100,
      maxBatchBytes: 100_000,
      maxBatchRuntimeMs: 15_000,
      maxJournalBytesPerBatch: 100_000
    };
    const first = buildCodexHistoricalBatch({
      bytes: bytes.subarray(0, firstRecordBytes),
      absoluteStartOffset: 0,
      lineIndexOffset: 0,
      prior: {},
      source,
      selection,
      config: baseConfig
    });
    const exactFirstPayloadBytes = Buffer.byteLength(
      JSON.stringify(first.items),
      "utf8"
    );

    const byteBounded = buildCodexHistoricalBatch({
      bytes,
      absoluteStartOffset: 0,
      lineIndexOffset: 0,
      prior: {},
      source,
      selection,
      config: { ...baseConfig, maxBatchBytes: exactFirstPayloadBytes }
    });
    let clockCalls = 0;
    const runtimeBounded = buildCodexHistoricalBatch({
      bytes,
      absoluteStartOffset: 0,
      lineIndexOffset: 0,
      prior: {},
      source,
      selection,
      config: { ...baseConfig, maxBatchRuntimeMs: 100 },
      now: () => (clockCalls++ === 0 ? 0 : 100)
    });

    expect(byteBounded.bytesConsumed).toBe(firstRecordBytes);
    expect(runtimeBounded.bytesConsumed).toBe(firstRecordBytes);
    const build = (maxBatchBytes: number) =>
      buildCodexHistoricalBatch({
        bytes,
        absoluteStartOffset: 0,
        lineIndexOffset: 0,
        prior: {},
        source,
        selection,
        config: { ...baseConfig, maxBatchBytes }
      });
    const exactBytes = Buffer.byteLength(JSON.stringify(build(100_000).items));
    expect(build(exactBytes).bytesConsumed).toBe(bytes.length);
    expect(build(exactBytes - 1).bytesConsumed).toBe(firstRecordBytes);
  });

  it("keeps the resolved prefix when the runtime budget expires during look-ahead", () => {
    const messages = [
      { timestamp: "2026-08-17T00:00:01.000Z", message: "first question" },
      { timestamp: undefined, message: "follow-up without a timestamp" },
      { timestamp: "2026-08-17T00:00:03.000Z", message: "later question" }
    ].map(
      ({ timestamp, message }) =>
        `${JSON.stringify({
          timestamp,
          type: "event_msg",
          payload: { type: "user_message", message }
        })}\n`
    );
    const now = vi
      .fn(() => 100)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(50);
    const batch = buildCodexHistoricalBatch({
      bytes: Buffer.from(messages.join("")),
      absoluteStartOffset: 0,
      lineIndexOffset: 0,
      prior: {},
      source,
      selection,
      config: {
        ...resolveCodexHistoricalIngestionConfig({}),
        maxBatchRuntimeMs: 100
      },
      now
    });

    expect(batch).toMatchObject({
      bytesConsumed: Buffer.byteLength(messages[0]!),
      sourceLine: 1,
      parserState: { lastEventTime: "2026-08-17T00:00:01.000Z" },
      items: [{ rawText: "first question" }],
      journalRangeBytes: 0
    });
  });

  it("defers a trailing agent_message until its response_item arrives instead of duplicating it", () => {
    const eventMessage = JSON.stringify({
      timestamp: "2026-08-17T00:00:01.000Z",
      type: "event_msg",
      payload: { type: "agent_message", message: "partial answer" }
    });
    const responseItem = JSON.stringify({
      timestamp: "2026-08-17T00:00:02.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        id: "resp-1",
        content: [{ type: "output_text", text: "final answer" }]
      }
    });
    const config = {
      maxBatchRows: 100,
      maxBatchBytes: 100_000,
      maxBatchRuntimeMs: 15_000,
      maxJournalBytesPerBatch: 100_000
    };

    // The event_msg alone, with nothing to resolve it against yet, must not
    // become its own committed item -- otherwise a later batch containing
    // the response_item would create a second, duplicate representation of
    // the same assistant turn.
    const deferred = buildCodexHistoricalBatch({
      bytes: Buffer.from(`${eventMessage}\n`),
      absoluteStartOffset: 0,
      lineIndexOffset: 0,
      prior: {},
      source,
      selection,
      config
    });
    expect(deferred).toMatchObject({ bytesConsumed: 0, items: [] });

    // Once the response_item is available in the same read, both records
    // resolve together: the transient event_msg becomes a raw-only
    // observation (not a second projected item) and the response_item is
    // the sole item that will actually project into memory.
    const resolved = buildCodexHistoricalBatch({
      bytes: Buffer.from(`${eventMessage}\n${responseItem}\n`),
      absoluteStartOffset: 0,
      lineIndexOffset: 0,
      prior: {},
      source,
      selection,
      config
    });
    expect(resolved.bytesConsumed).toBe(
      Buffer.byteLength(`${eventMessage}\n${responseItem}\n`)
    );
    expect(
      resolved.items.map((item) => ({
        rawText: item.rawText,
        observationOnly: item.observationOnly ?? false,
        projectionStatus: item.projectionStatus
      }))
    ).toEqual([
      {
        rawText: "partial answer",
        observationOnly: true,
        projectionStatus: "raw_only"
      },
      {
        rawText: "final answer",
        observationOnly: false,
        projectionStatus: "pending"
      }
    ]);
  });
});

// Minimal fake covering only what processNextBatch needs once a source's
// artifactId is already known, so these tests can exercise the real Codex
// adapter's post-registration flow without a real transcript file on disk.
class FakeHistoricalSourceClient {
  private readonly sourcesByArtifact = new Map<
    string,
    Record<string, unknown>
  >();
  private readonly sourcesById = new Map<string, Record<string, unknown>>();
  private readonly segmentsByArtifact = new Map<
    string,
    Array<{ segment: Record<string, unknown>; bytes: Buffer }>
  >();
  readonly transitionCalls: Array<{
    sourceId: string;
    expectedState: string;
    state: string;
    failureReason?: string;
  }> = [];
  readonly ingestCalls: Array<{
    sourceId: string;
    input: Record<string, unknown>;
  }> = [];

  seedSource(
    artifactId: string,
    source: Record<string, unknown>,
    bytes: Buffer
  ): void {
    this.seedSegments(artifactId, source, [bytes]);
  }

  // The journal as the API holds it: consecutive segments of whole records.
  seedSegments(
    artifactId: string,
    source: Record<string, unknown>,
    segments: Buffer[]
  ): void {
    this.sourcesByArtifact.set(artifactId, source);
    this.sourcesById.set(source.id as string, source);
    this.seedJournal(artifactId, segments);
  }

  seedJournal(artifactId: string, segments: Buffer[]): void {
    let offset = 0;
    this.segmentsByArtifact.set(
      artifactId,
      segments.map((bytes, segmentIndex) => {
        const sourceStartOffset = offset;
        offset += bytes.byteLength;
        return {
          segment: {
            id: `${artifactId}-segment-${segmentIndex}`,
            segmentIndex,
            sourceStartOffset,
            sourceEndOffset: offset,
            sourceStartLine: 0,
            sourceEndLine: 1,
            plaintextDigest: createHash("sha256").update(bytes).digest("hex"),
            plaintextSize: bytes.byteLength
          },
          bytes
        };
      })
    );
  }

  // HTTP responses cannot observe later mutations of the stored source.
  async lookupHistoricalImportSource(artifactId: string) {
    const source = this.sourcesByArtifact.get(artifactId);
    if (!source) throw new MemoryApiError("not found", { status: 404 });
    return { source: { ...source } };
  }

  async effectiveCapturePolicy() {
    return {
      policy: { visibility: "personal", captureState: "enabled", paused: false }
    };
  }

  async historicalImportAdmission() {
    return { admitted: true };
  }

  async transitionHistoricalImportSource(
    sourceId: string,
    input: { expectedState: string; state: string; failureReason?: string }
  ) {
    this.transitionCalls.push({ sourceId, ...input });
    const source = this.sourcesById.get(sourceId);
    if (!source || source.state !== input.expectedState) {
      throw new MemoryApiError("conflict", { status: 409 });
    }
    source.state = input.state;
    source.failureReason = input.failureReason ?? null;
    return { source: { ...source } };
  }

  async transitionHistoricalImportRun(runId: string, input: { state: string }) {
    return { run: { id: runId, state: input.state } };
  }

  async listConversationSourceSegments(
    artifactId: string,
    input: { afterOffset: number; limit?: number }
  ) {
    const entries = this.segmentsByArtifact.get(artifactId) ?? [];
    return {
      segments: entries
        .filter(
          (entry) =>
            (entry.segment.sourceEndOffset as number) > input.afterOffset
        )
        .slice(0, input.limit ?? 20)
        .map((entry) => entry.segment)
    };
  }

  async getConversationSourceSegmentContent(
    artifactId: string,
    segmentId: string
  ) {
    const entries = this.segmentsByArtifact.get(artifactId) ?? [];
    const entry = entries.find(
      (candidate) => candidate.segment.id === segmentId
    );
    return { bytesBase64: entry?.bytes.toString("base64") };
  }

  async ingestHistoricalImportBatch(
    sourceId: string,
    input: Record<string, unknown>
  ) {
    this.ingestCalls.push({ sourceId, input });
    const source = this.sourcesById.get(sourceId)!;
    if (input.kind === "journal_range") {
      // The API reads the range itself; here it only moves the cursor.
      const journal = Buffer.concat(
        this.segmentsByArtifact
          .get(source.artifactId as string)!
          .map((entry) => entry.bytes)
      );
      const range = journal.subarray(
        input.expectedSourceOffset as number,
        input.sourceOffset as number
      );
      source.historicalCursorLine =
        (source.historicalCursorLine as number) +
        range.filter((byte) => byte === 0x0a).length;
      source.historicalCursorOffset = input.sourceOffset;
      return { source, itemCount: 1 };
    }
    source.historicalCursorOffset = input.sourceOffset;
    source.historicalCursorLine = input.sourceLine;
    source.rawIngestedRecordCount =
      Number(source.rawIngestedRecordCount ?? 0) +
      (Array.isArray(input.items) ? input.items.length : 0);
    // The API stores and returns only the resume state it knows, so the fake
    // applies the same filter instead of handing back whatever was sent.
    source.historicalCursorParserState = safeHistoricalCursorParserState(
      input.parserState as Record<string, unknown> | undefined
    );
    return { source };
  }
}

describe("restarting Codex historical import between journal pages", () => {
  it("resumes at the committed offset when a page receipt is lost", async () => {
    const client = new FakeHistoricalSourceClient();
    const bytes = Buffer.from("one\ntwo\n");
    const selection = {
      aiClient: "codex",
      candidateId: "session",
      artifactId: "artifact",
      frontierOffset: bytes.length,
      frontierLine: 2,
      latestActivityAt: "2026-08-17T00:00:00.000Z"
    };
    const source = {
      id: "source",
      artifactId: selection.artifactId,
      runId: "run",
      state: "queued",
      historicalCursorOffset: 0,
      historicalCursorLine: 0,
      registrationFrontierOffset: bytes.length,
      codexAdvance: true,
      codexJournalPages: true
    };
    client.seedSource(selection.artifactId, source, bytes);
    const adapter = createCodexHistoricalProviderAdapter({
      client: client as unknown as MemoryApiClient
    });
    const step = () =>
      adapter.processNextBatch({ selection, runId: source.runId });
    await expect(step()).resolves.toMatchObject({ state: "progress" });
    const commit = client.ingestHistoricalImportBatch.bind(client);
    vi.spyOn(client, "ingestHistoricalImportBatch").mockImplementationOnce(
      async (id, request) => {
        await commit(id, {
          ...request,
          kind: "journal_range",
          sourceOffset: 4
        });
        throw new Error("receipt lost");
      }
    );
    await expect(step()).rejects.toThrow("receipt lost");
    expect(source.historicalCursorOffset).toBe(4);
    await expect(step()).resolves.toMatchObject({ state: "progress" });
    expect(
      client.ingestCalls.map(({ input }) => input.expectedSourceOffset)
    ).toEqual([0, 4]);
    expect(source.historicalCursorOffset).toBe(bytes.length);
    expect(source.historicalCursorLine).toBe(2);
  });

  it("resumes interrupted setup from the API and checks admission again before raw work", async () => {
    const client = new FakeHistoricalSourceClient();
    const selection = {
      aiClient: "codex",
      candidateId: "session",
      artifactId: "artifact",
      frontierOffset: 10,
      frontierLine: 1,
      latestActivityAt: "2026-08-17T00:00:00.000Z"
    };
    client.seedSource(
      "artifact",
      {
        id: "source",
        artifactId: "artifact",
        runId: "run",
        state: "discovered",
        registrationFrontierOffset: 10
      },
      Buffer.alloc(10)
    );
    const adapter = createCodexHistoricalProviderAdapter({
      client: client as unknown as MemoryApiClient
    });
    const step = () => adapter.processNextBatch({ selection, runId: "run" });
    const throttled = new MemoryApiError("rate limited", { status: 429 });
    const transition = client.transitionHistoricalImportSource.bind(client);
    vi.spyOn(client, "transitionHistoricalImportSource")
      .mockImplementationOnce(transition)
      .mockRejectedValueOnce(throttled);
    await expect(step()).rejects.toBe(throttled);
    expect(client.transitionCalls.map((call) => call.state)).toEqual([
      "eligible"
    ]);
    await expect(step()).resolves.toMatchObject({ state: "progress" });
    expect(client.transitionCalls).toEqual([
      { sourceId: "source", expectedState: "discovered", state: "eligible" },
      { sourceId: "source", expectedState: "eligible", state: "queued" },
      { sourceId: "source", expectedState: "queued", state: "importing" }
    ]);
    vi.spyOn(client, "historicalImportAdmission").mockResolvedValueOnce({
      admitted: false,
      reason: "live_projection_pressure"
    } as { admitted: boolean });
    await expect(step()).resolves.toMatchObject({
      state: "waiting",
      waitReason: "live_projection_pressure"
    });
    expect(client.ingestCalls).toEqual([]);
  });

  it("lets Pi import while a newer Codex prefix cannot append a complete record", async () => {
    const koedHome = temporaryDirectory();
    const batchScheduler = createHistoricalBatchScheduler();
    const latestActivityAt = "2026-08-17T00:00:00.000Z";
    const client = new FakeHistoricalSourceClient();
    const journal = vi
      .spyOn(codexJournal, "journalCodexHistoricalPrefix")
      .mockResolvedValue({
        artifact: {
          id: "partial-journal",
          liveStartOffset: 100,
          liveStartLine: 2,
          providerCursorOffset: 40
        } as codexJournal.ConversationSourceArtifact,
        providerOffsetBefore: 40
      });
    const codex = startHistoricalIngestionCoordinator({
      koedHome,
      batchScheduler,
      retryMs: 60_000,
      now: () => new Date(latestActivityAt),
      adapter: createCodexHistoricalProviderAdapter({
        client: client as unknown as MemoryApiClient
      })
    });
    const importPi: HistoricalProviderAdapter<string>["processNextBatch"] =
      async ({ selection }) => ({ state: "completed", selection });
    const pi = startHistoricalIngestionCoordinator({
      koedHome,
      batchScheduler,
      retryMs: 60_000,
      adapter: {
        aiClient: "pi",
        candidateId: (id: string) => id,
        selectCandidates: () => [
          {
            aiClient: "pi",
            candidateId: "older-pi",
            latestActivityAt: "2026-08-16T00:00:00.000Z",
            frontierOffset: 100,
            frontierLine: 2
          }
        ],
        processNextBatch: importPi
      }
    });
    try {
      codex.offerCandidates([
        candidate({ id: "newer-codex", latestActivityAt })
      ]);
      pi.offerCandidates(["older-pi"]);
      await vi.waitFor(() =>
        expect(pi.selectionFor("older-pi")?.terminalState).toBe("completed")
      );
      expect(codex.snapshot().progress?.lastBatchState).toBe("waiting");
      expect(codex.selectionFor("newer-codex")?.artifactId).toBe(
        "partial-journal"
      );
      expect(journal).toHaveBeenCalledTimes(1);
    } finally {
      await Promise.all([codex.stop(), pi.stop()]);
    }
  });

  it.each([
    "unregistered",
    "registered",
    "replaced",
    "registered-replaced-complete",
    "unregistered-replaced",
    "unregistered-complete",
    "unregistered-later-boundary",
    "registered-later-boundary"
  ])(
    "resumes a selection saved between journal pages (%s)",
    async (scenario) => {
      const alreadyRegistered =
        scenario.startsWith("registered") || scenario === "replaced";
      const completedDuringRepair = scenario === "registered-replaced-complete";
      const replaced = scenario.endsWith("replaced") || completedDuringRepair;
      const laterBoundary = scenario.endsWith("later-boundary");
      const skipped = (replaced && !completedDuringRepair) || laterBoundary;
      const journalComplete =
        scenario === "unregistered-complete" || laterBoundary;
      const koedHome = temporaryDirectory();
      const client = new FakeHistoricalSourceClient();
      const timestamp = "2026-08-17T00:00:00.000Z";
      const record = (message: string) =>
        Buffer.from(
          `${JSON.stringify({
            timestamp,
            type: "event_msg",
            payload: { type: "user_message", message }
          })}\n`
        );
      const firstPage = record("First page");
      const lastPage = record("Last page");
      const liveRecord = record("Excluded live record");
      const originalPages = laterBoundary
        ? [firstPage, lastPage, liveRecord]
        : [firstPage, lastPage];
      const laterPage = record("Next Conversation");
      const selection: HistoricalCandidateSelection = {
        aiClient: "codex",
        candidateId: "first-thread",
        artifactId: "first-artifact",
        frontierOffset: firstPage.length + lastPage.length,
        frontierLine: 2,
        latestActivityAt: timestamp
      };
      const next = {
        ...selection,
        candidateId: "next-thread",
        artifactId: "next-artifact",
        frontierOffset: laterPage.length,
        frontierLine: 1
      };
      const source = {
        id: "first-source",
        runId: "run",
        artifactId: selection.artifactId!,
        sessionId: "11111111-1111-4111-8111-111111111111",
        sourceSessionId: selection.candidateId,
        sourceFingerprint: "a".repeat(64),
        registrationFrontierOffset:
          selection.frontierOffset + (laterBoundary ? liveRecord.length : 0),
        historicalCursorLine: alreadyRegistered ? 1 : 0,
        historicalCursorOffset: alreadyRegistered ? firstPage.length : 0,
        state: alreadyRegistered ? "importing" : "discovered"
      };
      if (alreadyRegistered)
        client.seedSegments(
          source.artifactId,
          source,
          journalComplete ? originalPages : [firstPage]
        );
      else
        client.seedJournal(
          source.artifactId,
          journalComplete ? originalPages : [firstPage]
        );
      client.seedSource(
        next.artifactId,
        {
          ...source,
          id: "next-source",
          artifactId: next.artifactId,
          sessionId: "22222222-2222-4222-8222-222222222222",
          sourceSessionId: next.candidateId,
          state: "importing",
          registrationFrontierOffset: next.frontierOffset,
          historicalCursorLine: 0,
          historicalCursorOffset: 0
        },
        laterPage
      );
      const createHistoricalImportSource = vi.fn(
        async (input: { maxFrontierOffset?: number }) => {
          if (
            input.maxFrontierOffset !== undefined &&
            source.registrationFrontierOffset > input.maxFrontierOffset
          ) {
            throw new MemoryApiError("Cutoff exceeds saved selection", {
              status: 409,
              payload: { code: "historical_import_frontier_conflict" }
            });
          }
          client.seedSegments(source.artifactId, source, originalPages);
          return { source };
        }
      );
      const backend = Object.assign(client, { createHistoricalImportSource });
      const journal = vi
        .spyOn(codexJournal, "journalCodexHistoricalPrefix")
        .mockImplementation(async (input) => {
          if (completedDuringRepair)
            client.seedJournal(source.artifactId, [firstPage, lastPage]);
          if (replaced || journalComplete)
            throw new Error(
              input.expectedArtifactId
                ? codexJournal.CODEX_HISTORICAL_SOURCE_REPLACED
                : "codex_rollout_rewrite_capture_incomplete"
            );
          client.seedJournal(source.artifactId, [firstPage, lastPage]);
          return {
            artifact: {
              id: source.artifactId,
              liveStartOffset: selection.frontierOffset,
              liveStartLine: selection.frontierLine,
              providerCursorOffset: selection.frontierOffset
            } as codexJournal.ConversationSourceArtifact,
            providerOffsetBefore: firstPage.length
          };
        });
      if (scenario === "registered")
        journal.mockRejectedValueOnce(
          Object.assign(new Error("missing transcript"), { code: "ENOENT" })
        );
      const stateDir = path.join(koedHome, "state");
      mkdirSync(stateDir);
      writeFileSync(
        path.join(stateDir, "codex-historical-ingestion.json"),
        JSON.stringify({
          version: 1,
          selectionFrozen: true,
          runCompleted: false,
          runId: source.runId,
          selections: [selection, next]
        })
      );
      const onError = vi.fn();
      const coordinator = startHistoricalIngestionCoordinator({
        adapter: createCodexHistoricalProviderAdapter({
          client: backend as unknown as MemoryApiClient
        }),
        koedHome,
        retryMs: 10,
        onError
      });
      try {
        if (!journalComplete) {
          await vi.waitFor(() =>
            expect(coordinator.snapshot().progress?.lastBatchState).toBe(
              "waiting"
            )
          );
          expect(createHistoricalImportSource).not.toHaveBeenCalled();
          expect(client.ingestCalls).toHaveLength(0);
        }

        coordinator.offerCandidates([
          candidate({ id: selection.candidateId, latestActivityAt: timestamp })
        ]);

        await vi.waitFor(() =>
          expect(coordinator.snapshot().runCompleted).toBe(true)
        );
        expect(
          coordinator
            .snapshot()
            .selections.map(({ terminalState }) => terminalState)
        ).toEqual([skipped ? "skipped" : "completed", "completed"]);
        if (replaced && !completedDuringRepair) {
          expect(onError).toHaveBeenCalledExactlyOnceWith(
            codexJournal.CODEX_HISTORICAL_SOURCE_REPLACED
          );
          expect(
            client.transitionCalls
              .filter(({ sourceId }) => sourceId === source.id)
              .map(({ state }) => state)
          ).toEqual(alreadyRegistered ? ["failed", "skipped"] : []);
        } else if (laterBoundary) {
          expect(onError).toHaveBeenCalledExactlyOnceWith(
            codexJournal.CODEX_HISTORICAL_FRONTIER_CONFLICT
          );
          expect(source.state).toBe(
            alreadyRegistered ? "skipped" : "discovered"
          );
        } else {
          expect(onError).not.toHaveBeenCalled();
        }
        expect(createHistoricalImportSource).toHaveBeenCalledTimes(
          alreadyRegistered || replaced ? 0 : 1
        );
        if (journalComplete) expect(journal).not.toHaveBeenCalled();
        else
          expect(journal).toHaveBeenCalledWith(
            expect.objectContaining({ expectedArtifactId: source.artifactId })
          );
        expect(
          client.ingestCalls.map(({ sourceId, input }) => [
            sourceId,
            input.expectedSourceOffset,
            input.sourceOffset
          ])
        ).toEqual([
          ...(!alreadyRegistered && !skipped
            ? [[source.id, 0, firstPage.length]]
            : []),
          ...(!skipped
            ? [[source.id, firstPage.length, selection.frontierOffset]]
            : []),
          ["next-source", 0, next.frontierOffset]
        ]);
      } finally {
        await coordinator.stop();
      }
    }
  );
});

const oversizedUserMessageRecord = (
  timestamp: string,
  characters = 1_100_000
): Buffer =>
  Buffer.from(
    `${JSON.stringify({
      timestamp,
      type: "event_msg",
      payload: { type: "user_message", message: "x".repeat(characters) }
    })}\n`
  );

describe("bounded Codex historical batch failures", () => {
  it("uses larger historical pages by default and respects smaller operator limits", () => {
    expect(resolveCodexHistoricalIngestionConfig({})).toMatchObject({
      maxBatchRows: 500,
      maxBatchBytes: 3_800_000,
      maxJournalBytesPerBatch: 4_194_304
    });
    expect(
      resolveCodexHistoricalIngestionConfig({
        MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_ROWS: "100",
        MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_BYTES: "1000000",
        MEMORY_HISTORICAL_IMPORT_JOURNAL_BATCH_BYTES: "1048576"
      })
    ).toMatchObject({
      maxBatchRows: 100,
      maxBatchBytes: 1_000_000,
      maxJournalBytesPerBatch: 1_048_576
    });
  });

  const seedImport = (
    bytes: Buffer,
    frontierLine: number,
    config = resolveCodexHistoricalIngestionConfig({})
  ) => {
    const client = new FakeHistoricalSourceClient();
    const source = {
      id: "source-retry",
      runId: "run-retry",
      artifactId: "artifact-retry",
      sessionId: "11111111-1111-4111-8111-111111111111",
      sourceSessionId: "session-retry",
      sourceFingerprint: "a".repeat(64),
      historicalCursorOffset: 0,
      historicalCursorLine: 0,
      registrationFrontierOffset: bytes.byteLength,
      state: "importing"
    };
    client.seedSource(source.artifactId, source, bytes);
    const adapter = createCodexHistoricalProviderAdapter({
      client: client as unknown as MemoryApiClient,
      config
    });
    const selection: HistoricalCandidateSelection = {
      aiClient: "codex",
      candidateId: source.sourceSessionId,
      artifactId: source.artifactId,
      frontierOffset: bytes.byteLength,
      frontierLine,
      latestActivityAt: "2026-08-17T00:00:00.000Z",
      adapterState: { threadKind: "conversation" }
    };
    return {
      client,
      source,
      adapter,
      selection,
      importNextBatch: (currentSelection = selection) =>
        adapter.processNextBatch({
          selection: currentSelection,
          runId: source.runId
        })
    };
  };

  it("shrinks batches after repeated 413 responses at resolved record boundaries", async () => {
    const records = [
      {
        timestamp: "2026-08-17T00:00:01.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "partial answer" }
      },
      {
        timestamp: "2026-08-17T00:00:02.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          id: "resp-1",
          content: [{ type: "output_text", text: "final answer" }]
        }
      },
      {
        timestamp: "2026-08-17T00:00:03.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "next question" }
      },
      {
        timestamp: "2026-08-17T00:00:04.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "one more question" }
      }
    ].map((record) => `${JSON.stringify(record)}\n`);
    const resolvedPairEnd = Buffer.byteLength(records.slice(0, 2).join(""));
    const firstQuestionEnd = Buffer.byteLength(records.slice(0, 3).join(""));
    const bytes = Buffer.from(records.join(""));
    const { client, source, importNextBatch } = seedImport(bytes, 4);
    const commit = client.ingestHistoricalImportBatch.bind(client);
    const ingest = vi
      .spyOn(client, "ingestHistoricalImportBatch")
      .mockImplementation(async (sourceId, input) => {
        if ((input.items as unknown[]).length > 2) {
          throw new MemoryApiError("Payload too large", { status: 413 });
        }
        return commit(sourceId, input);
      });

    const first = await importNextBatch();
    expect(first.state).toBe("progress");
    expect(source.historicalCursorOffset).toBe(resolvedPairEnd);
    expect(source.historicalCursorLine).toBe(2);
    expect((await importNextBatch(first.selection)).state).toBe("progress");
    expect(source.historicalCursorOffset).toBe(bytes.length);
    expect(client.transitionCalls).toEqual([]);
    expect(ingest.mock.calls.map(([, input]) => input.sourceOffset)).toEqual([
      bytes.length,
      firstQuestionEnd,
      resolvedPairEnd,
      bytes.length
    ]);
    expect(client.ingestCalls.map(({ input }) => input)).toMatchObject([
      {
        expectedSourceOffset: 0,
        sourceLine: 2,
        parserState: { lastEventTime: "2026-08-17T00:00:02.000Z" },
        items: [
          { rawText: "partial answer", observationOnly: true },
          { rawText: "final answer", projectionStatus: "pending" }
        ]
      },
      {
        expectedSourceOffset: resolvedPairEnd,
        sourceLine: 4,
        items: [{ rawText: "next question" }, { rawText: "one more question" }]
      }
    ]);
  });

  it("imports the smallest rejected batch by journal range and then imports the next message", async () => {
    const large = oversizedUserMessageRecord("2026-08-17T00:00:01.000Z");
    const next = Buffer.from(
      `${JSON.stringify({
        timestamp: "2026-08-17T00:00:02.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "next question" }
      })}\n`
    );
    const bytes = Buffer.concat([large, next]);
    const { client, source, importNextBatch } = seedImport(
      bytes,
      2,
      resolveCodexHistoricalIngestionConfig({
        MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_BYTES: "3800000"
      })
    );
    const imported: Array<string | undefined> = [];
    const commit = client.ingestHistoricalImportBatch.bind(client);
    vi.spyOn(client, "ingestHistoricalImportBatch").mockImplementation(
      async (sourceId, input) => {
        if (Buffer.byteLength(JSON.stringify(input)) > 2_000_000) {
          throw new MemoryApiError("Payload too large", { status: 413 });
        }
        const items =
          input.kind === "journal_range"
            ? buildCodexHistoricalJournalRange({
                bytes: bytes.subarray(
                  input.expectedSourceOffset as number,
                  input.sourceOffset as number
                ),
                absoluteStartOffset: source.historicalCursorOffset,
                lineIndexOffset: source.historicalCursorLine,
                prior: {},
                sessionId: source.sessionId,
                sourceSessionId: source.sourceSessionId,
                sourceFingerprint: source.sourceFingerprint,
                threadKind: "conversation"
              }).items
            : (input.items as { rawText?: string }[]);
        imported.push(...items.map((item) => item.rawText));
        return commit(sourceId, input);
      }
    );

    const first = await importNextBatch();
    expect(first.state).toBe("progress");
    expect(source.historicalCursorOffset).toBe(large.byteLength);
    expect((await importNextBatch(first.selection)).state).toBe("progress");
    expect(source.historicalCursorOffset).toBe(bytes.byteLength);
    expect(client.transitionCalls).toEqual([]);
    expect(client.ingestCalls.map(({ input }) => input)).toMatchObject([
      {
        kind: "journal_range",
        expectedSourceOffset: 0,
        sourceOffset: large.byteLength
      },
      { expectedSourceOffset: large.byteLength, sourceOffset: bytes.byteLength }
    ]);
    expect(imported).toHaveLength(2);
    expect(imported[0]).toBe("x".repeat(1_100_000));
    expect(imported[1]).toBe("next question");
  });

  it("skips a permanently rejected journal range and imports the next Conversation", async () => {
    const rejected = oversizedUserMessageRecord("2026-08-17T00:00:01.000Z");
    const { client, source, adapter, selection } = seedImport(
      rejected,
      1,
      resolveCodexHistoricalIngestionConfig({
        MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_BYTES: "3800000"
      })
    );
    const healthy = Buffer.from(
      `${JSON.stringify({
        timestamp: "2026-08-17T00:00:02.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "Import this Conversation" }
      })}\n`
    );
    const next = {
      ...selection,
      candidateId: "next-session",
      artifactId: "next-artifact",
      frontierOffset: healthy.byteLength
    };
    client.seedSource(
      next.artifactId,
      {
        ...source,
        id: "next-source",
        artifactId: next.artifactId,
        sessionId: "22222222-2222-4222-8222-222222222222",
        sourceSessionId: next.candidateId,
        registrationFrontierOffset: healthy.byteLength
      },
      healthy
    );
    const failureReason = "canonical_identity_mismatch";
    const ingest = vi
      .spyOn(client, "ingestHistoricalImportBatch")
      .mockRejectedValueOnce(
        new MemoryApiError("Payload too large", { status: 413 })
      )
      .mockRejectedValueOnce(
        new MemoryApiError("Invalid canonical identity", {
          status: 400,
          payload: { code: failureReason }
        })
      );
    const onError = vi.fn();
    const coordinator = startHistoricalIngestionCoordinator({
      adapter: { ...adapter, selectCandidates: () => [selection, next] },
      koedHome: temporaryDirectory(),
      retryMs: 60_000,
      onError
    });
    try {
      coordinator.offerCandidates([]);
      await vi.waitFor(() => {
        expect(coordinator.selectionFor(selection.candidateId)).toMatchObject({
          terminalState: "skipped"
        });
        expect(client.ingestCalls).toMatchObject([
          {
            sourceId: "next-source",
            input: {
              sourceOffset: healthy.byteLength,
              items: [{ rawText: "Import this Conversation" }]
            }
          }
        ]);
      });
      expect(onError).toHaveBeenCalledWith(failureReason);
      expect(source.historicalCursorOffset).toBe(0);
      expect(source.historicalCursorLine).toBe(0);
      expect(client.transitionCalls[0]).toMatchObject({
        sourceId: source.id,
        expectedState: "importing",
        state: "failed",
        failureReason
      });
      expect(ingest.mock.calls.filter(([id]) => id === source.id)).toHaveLength(
        2
      );
      expect(ingest.mock.calls[1]?.[1]).toMatchObject({
        kind: "journal_range"
      });
    } finally {
      await coordinator.stop();
    }
  });

  it.each([
    { status: 400, code: "unrecognized_error" },
    { status: 503, code: "canonical_identity_mismatch" }
  ])(
    "retries a rejected journal range with $status $code",
    async ({ status, code }) => {
      const bytes = oversizedUserMessageRecord(
        "2026-08-17T00:00:01.000Z",
        2_048
      );
      const { client, source, importNextBatch } = seedImport(
        bytes,
        1,
        resolveCodexHistoricalIngestionConfig({
          MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_BYTES: "1024"
        })
      );
      const error = new MemoryApiError(`Request failed with ${status}`, {
        status,
        payload: { code }
      });
      const ingest = vi
        .spyOn(client, "ingestHistoricalImportBatch")
        .mockRejectedValueOnce(error);

      await expect(importNextBatch()).rejects.toBe(error);
      expect(source.historicalCursorOffset).toBe(0);
      expect(client.transitionCalls).toEqual([]);
      await expect(importNextBatch()).resolves.toMatchObject({
        state: "progress"
      });
      expect(ingest.mock.calls.map(([, input]) => input.kind)).toEqual([
        "journal_range",
        "journal_range"
      ]);
      expect(source.historicalCursorOffset).toBe(bytes.byteLength);
    }
  );

  it("skips a source when the smallest upload and its journal range are both rejected", async () => {
    const bytes = Buffer.from(
      `${JSON.stringify({
        timestamp: "2026-08-17T00:00:01.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "one question" }
      })}\n`
    );
    const { client, source, importNextBatch } = seedImport(bytes, 1);
    const ingest = vi
      .spyOn(client, "ingestHistoricalImportBatch")
      .mockRejectedValueOnce(
        new MemoryApiError("Payload too large", { status: 413 })
      )
      .mockRejectedValueOnce(
        new MemoryApiError("Journal range is invalid", { status: 422 })
      );

    const first = await importNextBatch();
    expect(first).toMatchObject({
      state: "skipped",
      diagnosticCode: "historical_record_exceeds_batch_limit"
    });
    expect((await importNextBatch(first.selection)).state).toBe("skipped");
    expect(ingest).toHaveBeenCalledTimes(2);
    expect(ingest.mock.calls[1]?.[1]).toMatchObject({ kind: "journal_range" });
    expect(source.historicalCursorOffset).toBe(0);
    expect(source.historicalCursorLine).toBe(0);
    expect(client.transitionCalls).toMatchObject([
      {
        expectedState: "importing",
        state: "failed",
        failureReason: "historical_record_exceeds_batch_limit"
      },
      { expectedState: "failed", state: "skipped" }
    ]);
  });
});

describe("Codex records that cannot fit an item batch", () => {
  const seed = (bytes: Buffer) => {
    const client = new FakeHistoricalSourceClient();
    const source: Record<string, unknown> = {
      id: "source-huge",
      runId: "run-huge",
      artifactId: "artifact-huge",
      sessionId: "11111111-1111-4111-8111-111111111111",
      sourceSessionId: "session-huge",
      sourceFingerprint: "a".repeat(64),
      historicalCursorOffset: 0,
      historicalCursorLine: 0,
      registrationFrontierOffset: bytes.byteLength,
      state: "importing"
    };
    client.seedSource("artifact-huge", source, bytes);
    return {
      client,
      source,
      adapter: createCodexHistoricalProviderAdapter({
        client: client as unknown as MemoryApiClient,
        config: resolveCodexHistoricalIngestionConfig({
          MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_BYTES: "1000000"
        })
      }),
      selection: {
        aiClient: "codex",
        candidateId: "session-huge",
        artifactId: "artifact-huge",
        frontierOffset: bytes.byteLength,
        frontierLine: 1,
        latestActivityAt: "2026-08-17T00:00:00.000Z",
        adapterState: { threadKind: "subagent", parentThreadId: "parent-1" }
      },
      digest: createHash("sha256").update(bytes).digest("hex")
    };
  };

  it("commits a first record that cannot fit a batch by journal range", async () => {
    const bytes = oversizedUserMessageRecord("2026-08-17T00:00:01.000Z");
    const { client, adapter, selection, digest } = seed(bytes);

    const first = await adapter.processNextBatch({
      selection,
      runId: "run-huge"
    });

    expect(first.state).toBe("progress");
    expect(client.transitionCalls).toEqual([]);
    // The record travels as a range of the stored journal, with the thread
    // context the items depend on, and never as items.
    expect(client.ingestCalls).toEqual([
      {
        sourceId: "source-huge",
        input: {
          kind: "journal_range",
          expectedSourceOffset: 0,
          sourceOffset: bytes.byteLength,
          segmentIndex: 0,
          lastVerifiedDigest: digest,
          threadKind: "subagent",
          parentThreadId: "parent-1"
        }
      }
    ]);
  });

  it("commits a deferred event together with the oversized record that resolves it", async () => {
    const eventMessage = `${JSON.stringify({
      timestamp: "2026-08-17T00:00:01.000Z",
      type: "event_msg",
      payload: { type: "agent_message", message: "partial answer" }
    })}\n`;
    const responseItem = `${JSON.stringify({
      timestamp: "2026-08-17T00:00:02.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        id: "resp-1",
        content: [{ type: "output_text", text: "y".repeat(1_100_000) }]
      }
    })}\n`;
    const bytes = Buffer.from(`${eventMessage}${responseItem}`);
    const { client, adapter, selection } = seed(bytes);

    const first = await adapter.processNextBatch({
      selection,
      runId: "run-huge"
    });

    expect(first.state).toBe("progress");
    expect(client.ingestCalls).toHaveLength(1);
    // One range for both records: sending the event alone would commit it
    // without the response item that supersedes it.
    expect(client.ingestCalls[0]?.input).toMatchObject({
      kind: "journal_range",
      expectedSourceOffset: 0,
      sourceOffset: bytes.byteLength
    });
  });

  describe("when the journal splits a pending event from the record that resolves it", () => {
    const eventMessage = Buffer.from(
      `${JSON.stringify({
        timestamp: "2026-08-17T00:00:01.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "partial answer" }
      })}\n`
    );
    const responseItem = (text: string) =>
      Buffer.from(
        `${JSON.stringify({
          timestamp: "2026-08-17T00:00:02.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            id: "resp-1",
            content: [{ type: "output_text", text }]
          }
        })}\n`
      );
    // The event ends one segment; the record that resolves it starts the
    // next, as happens when that record is larger than a segment target.
    const seedSplit = (resolving: Buffer) => {
      const fixture = seed(Buffer.concat([eventMessage, resolving]));
      fixture.client.seedSegments("artifact-huge", fixture.source, [
        eventMessage,
        resolving
      ]);
      return fixture;
    };

    it("imports both as items when they fit a batch", async () => {
      const resolving = responseItem("final answer");
      const { client, adapter, selection } = seedSplit(resolving);

      const first = await adapter.processNextBatch({
        selection,
        runId: "run-huge"
      });

      expect(first.state).toBe("progress");
      expect(client.ingestCalls).toHaveLength(1);
      const input = client.ingestCalls[0]!.input;
      expect(input.kind).toBeUndefined();
      // The batch ends in the second segment and names it.
      expect(input).toMatchObject({
        expectedSourceOffset: 0,
        sourceOffset: eventMessage.byteLength + resolving.byteLength,
        sourceLine: 2,
        segmentIndex: 1,
        lastVerifiedDigest: createHash("sha256").update(resolving).digest("hex")
      });
      expect(
        (input.items as Array<Record<string, unknown>>).map(
          (item) => item.rawText
        )
      ).toContain("final answer");
    });

    it("commits both by one journal range when they do not fit a batch", async () => {
      const resolving = responseItem("y".repeat(1_100_000));
      const { client, adapter, selection } = seedSplit(resolving);

      const first = await adapter.processNextBatch({
        selection,
        runId: "run-huge"
      });

      expect(first.state).toBe("progress");
      expect(client.ingestCalls).toHaveLength(1);
      expect(client.ingestCalls[0]!.input).toMatchObject({
        kind: "journal_range",
        expectedSourceOffset: 0,
        sourceOffset: eventMessage.byteLength + resolving.byteLength,
        segmentIndex: 1,
        lastVerifiedDigest: createHash("sha256").update(resolving).digest("hex")
      });
    });
  });

  it("skips the source when the API cannot import the journal range, instead of retrying forever", async () => {
    const bytes = oversizedUserMessageRecord("2026-08-17T00:00:01.000Z");
    const { client, adapter, selection } = seed(bytes);
    vi.spyOn(client, "ingestHistoricalImportBatch").mockRejectedValue(
      new MemoryApiError("Journal record holds too many items", {
        status: 422,
        payload: { code: "historical_import_journal_range_too_many_items" }
      })
    );

    const first = await adapter.processNextBatch({
      selection,
      runId: "run-huge"
    });

    expect(first).toMatchObject({
      state: "skipped",
      diagnosticCode: "historical_record_exceeds_batch_limit"
    });
    expect(client.ingestCalls).toEqual([]);
    expect(client.transitionCalls).toEqual([
      {
        sourceId: "source-huge",
        expectedState: "importing",
        state: "failed",
        failureReason: "historical_record_exceeds_batch_limit"
      },
      {
        sourceId: "source-huge",
        expectedState: "failed",
        state: "skipped",
        failureReason: "historical_record_exceeds_batch_limit"
      }
    ]);

    // A retry after the skip must not re-attempt the batch or throw again.
    const second = await adapter.processNextBatch({
      selection: first.selection,
      runId: "run-huge"
    });
    expect(second.state).toBe("skipped");
    expect(client.ingestHistoricalImportBatch).toHaveBeenCalledTimes(1);
  });

  it("names the preference a held response item set when it cuts the range before it", async () => {
    const event = Buffer.from(
      `${JSON.stringify({
        timestamp: "2026-08-17T00:00:02.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "answer ".repeat(900) }
      })}\n`
    );
    // Undated, so the parser sees it and still holds it back.
    const response = Buffer.from(
      `${JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          id: "resp-1",
          content: [{ type: "output_text", text: "answer ".repeat(700) }]
        }
      })}\n`
    );
    const { client, selection } = seed(Buffer.concat([event, response]));
    const adapter = createCodexHistoricalProviderAdapter({
      client: client as unknown as MemoryApiClient,
      config: {
        maxBatchRows: 100,
        maxBatchBytes: 10_000,
        maxBatchRuntimeMs: 15_000,
        maxJournalBytesPerBatch: 100_000
      }
    });

    const first = await adapter.processNextBatch({
      selection,
      runId: "run-huge"
    });

    expect(first.state).toBe("progress");
    expect(client.ingestCalls).toHaveLength(1);
    expect(client.ingestCalls[0]!.input).toMatchObject({
      kind: "journal_range",
      expectedSourceOffset: 0,
      sourceOffset: event.byteLength,
      assistantMessagePreference: "response_item"
    });
  });

  it("commits an undated record over the byte cap with the record that dates it", async () => {
    // The undated record fills the first window alone and waits for a dated
    // one, so the importer has to look past the byte cap to move at all.
    const undated = Buffer.from(
      `${JSON.stringify({
        type: "event_msg",
        payload: { type: "user_message", message: "remember ".repeat(200) }
      })}\n`
    );
    const dated = ["and this", "and that"].map((message, index) =>
      Buffer.from(
        `${JSON.stringify({
          timestamp: `2026-08-17T00:00:0${index + 5}.000Z`,
          type: "event_msg",
          payload: { type: "user_message", message }
        })}\n`
      )
    );
    const { client, selection } = seed(Buffer.concat([undated, ...dated]));
    let clockCalls = 0;
    const adapter = createCodexHistoricalProviderAdapter({
      client: client as unknown as MemoryApiClient,
      config: {
        maxBatchRows: 100,
        maxBatchBytes: 1_000,
        maxBatchRuntimeMs: 15_000,
        maxJournalBytesPerBatch: 100_000
      },
      now: () => clockCalls++
    });

    const first = await adapter.processNextBatch({
      selection,
      runId: "run-huge"
    });

    expect(first.state).toBe("progress");
    expect(client.ingestCalls).toHaveLength(1);
    expect(client.ingestCalls[0]!.input).toMatchObject({
      kind: "journal_range",
      expectedSourceOffset: 0,
      sourceOffset: undated.byteLength + dated[0]!.byteLength
    });
    // A clock that ticks once per read: no attempt ran to the end of the
    // 15,000 tick budget.
    expect(clockCalls).toBeLessThan(20);
  });

  it("imports a complete record after a journal read outlasts the runtime budget", async () => {
    const bytes = Buffer.from(
      `${JSON.stringify({
        timestamp: "2026-08-17T00:00:01.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "a complete message" }
      })}\n`
    );
    const { client, source, selection } = seed(bytes);
    const read = client.getConversationSourceSegmentContent.bind(client);
    let now = 0;
    vi.spyOn(client, "getConversationSourceSegmentContent").mockImplementation(
      async (...args) => {
        now += 120;
        return read(...args);
      }
    );
    const adapter = createCodexHistoricalProviderAdapter({
      client: client as unknown as MemoryApiClient,
      config: {
        ...resolveCodexHistoricalIngestionConfig({}),
        maxBatchRuntimeMs: 100
      },
      now: () => now
    });

    await expect(
      adapter.processNextBatch({ selection, runId: "run-huge" })
    ).resolves.toMatchObject({ state: "progress" });
    expect(source.historicalCursorOffset).toBe(bytes.byteLength);
    expect(client.ingestCalls[0]?.input).toMatchObject({
      expectedSourceOffset: 0,
      sourceOffset: bytes.byteLength,
      items: [{ rawText: "a complete message" }]
    });
  });

  it("imports both messages when only the second journal read is slow", async () => {
    const records = [
      { message: "undated question", timestamp: undefined },
      { message: "dated follow-up", timestamp: "2026-08-17T00:00:02.000Z" }
    ].map(({ message, timestamp }) =>
      Buffer.from(
        `${JSON.stringify({
          timestamp,
          type: "event_msg",
          payload: { type: "user_message", message }
        })}\n`
      )
    );
    const bytes = Buffer.concat(records);
    const { client, source, selection } = seed(bytes);
    client.seedSegments("artifact-huge", source, records);
    let clock = 0;
    const read = client.getConversationSourceSegmentContent.bind(client);
    const contents = vi
      .spyOn(client, "getConversationSourceSegmentContent")
      .mockImplementationOnce(read)
      .mockImplementationOnce(async (...args) => {
        clock += 120;
        return read(...args);
      });
    const adapter = createCodexHistoricalProviderAdapter({
      client: client as unknown as MemoryApiClient,
      config: {
        ...resolveCodexHistoricalIngestionConfig({}),
        maxBatchRuntimeMs: 100
      },
      now: () => clock
    });

    await expect(
      adapter.processNextBatch({ selection, runId: "run-huge" })
    ).resolves.toMatchObject({ state: "progress" });
    expect(contents).toHaveBeenCalledTimes(2);
    expect(client.ingestCalls).toHaveLength(1);
    expect(client.ingestCalls[0]?.input).toMatchObject({
      expectedSourceOffset: 0,
      sourceOffset: bytes.byteLength,
      sourceLine: 2,
      segmentIndex: 1,
      items: [{ rawText: "undated question" }, { rawText: "dated follow-up" }]
    });
    expect(source.historicalCursorOffset).toBe(bytes.byteLength);
    expect(source.historicalCursorLine).toBe(2);
  });

  it("stops looking ahead when the runtime budget of the batch is spent", async () => {
    // Four undated records, one per segment: nothing in them resolves, so
    // every look-ahead step would read one more segment.
    const records = ["one", "two", "three", "four"].map((message) =>
      Buffer.from(
        `${JSON.stringify({
          type: "event_msg",
          payload: { type: "user_message", message }
        })}\n`
      )
    );
    const { client, source, selection } = seed(Buffer.concat(records));
    client.seedSegments("artifact-huge", source, records);
    const listSegments = vi.spyOn(client, "listConversationSourceSegments");
    let clockCalls = 0;
    const adapter = createCodexHistoricalProviderAdapter({
      client: client as unknown as MemoryApiClient,
      config: {
        maxBatchRows: 100,
        maxBatchBytes: 100_000,
        maxBatchRuntimeMs: 100,
        maxJournalBytesPerBatch: 100_000
      },
      // The budget is spent by the time the first attempt returns.
      now: () => (clockCalls++ === 0 ? 0 : 100)
    });

    await expect(
      adapter.processNextBatch({ selection, runId: "run-huge" })
    ).rejects.toThrow("historical_batch_made_no_progress");

    expect(listSegments).toHaveBeenCalledTimes(1);
    expect(client.ingestCalls).toEqual([]);
  });
});

describe("resumed paginated Codex history", () => {
  const threadId = "00000000-0000-4000-8000-000000000001";
  const timestamp = "2026-10-07T00:00:00.000Z";
  const line = (record: unknown): string => `${JSON.stringify(record)}\n`;
  const sessionHeader = (extra: Record<string, unknown> = {}) => ({
    type: "session_meta",
    timestamp,
    ordinal: 0,
    payload: { id: threadId, history_mode: "paginated", ...extra }
  });
  const completedItem = (item: Record<string, unknown>, ordinal: number) => ({
    type: "event_msg",
    timestamp,
    ordinal,
    payload: {
      type: "item_completed",
      thread_id: threadId,
      turn_id: "turn-1",
      item,
      completed_at_ms: Date.parse(timestamp)
    }
  });
  const agentMessage = (id: string, ordinal: number) =>
    completedItem(
      {
        type: "AgentMessage",
        id,
        content: [{ type: "Text", text: "Recorded" }]
      },
      ordinal
    );
  const userMessage = (id: string, ordinal: number, text: string) =>
    completedItem(
      { type: "UserMessage", id, content: [{ type: "text", text }] },
      ordinal
    );
  const importRecords = async (
    records: unknown[],
    maxBatchRows: number,
    maxBatchBytes?: number
  ) => {
    const bytes = Buffer.from(records.map(line).join(""));
    const client = new FakeHistoricalSourceClient();
    client.seedSource(
      "artifact-paginated",
      {
        id: "source-paginated",
        runId: "run-paginated",
        artifactId: "artifact-paginated",
        sessionId: "11111111-1111-4111-8111-111111111111",
        sourceSessionId: threadId,
        sourceFingerprint: "a".repeat(64),
        historicalCursorOffset: 0,
        historicalCursorLine: 0,
        registrationFrontierOffset: bytes.byteLength,
        state: "importing"
      },
      bytes
    );
    const adapter = createCodexHistoricalProviderAdapter({
      client: client as unknown as MemoryApiClient,
      config: {
        ...resolveCodexHistoricalIngestionConfig({
          MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_BYTES: maxBatchBytes?.toString()
        }),
        maxBatchRows
      }
    });
    let selection: HistoricalCandidateSelection = {
      aiClient: "codex",
      candidateId: threadId,
      artifactId: "artifact-paginated",
      frontierOffset: bytes.byteLength,
      frontierLine: records.length,
      latestActivityAt: timestamp,
      adapterState: { threadKind: "subagent" }
    };
    const processNextBatch = async () => {
      const result = await adapter.processNextBatch({
        selection,
        runId: "run-paginated"
      });
      selection = result.selection;
      return result;
    };
    return { client, adapter, selection, processNextBatch };
  };
  const importOneRecordPerBatch = (records: unknown[]) =>
    importRecords(records, 1);
  const importedItems = (client: FakeHistoricalSourceClient, batch: number) =>
    client.ingestCalls[batch]!.input.items as Array<Record<string, unknown>>;

  it("keeps inherited parent records out of a subagent's Memory in a later batch", async () => {
    const { client, processNextBatch } = await importOneRecordPerBatch([
      sessionHeader({ subagent_history_start_ordinal: 4 }),
      agentMessage("inherited-agent", 2),
      agentMessage("own-agent", 4)
    ]);

    await processNextBatch();
    await processNextBatch();
    await processNextBatch();

    expect(client.ingestCalls).toHaveLength(3);
    expect(importedItems(client, 1)).toMatchObject([
      {
        projectionStatus: "raw_only",
        metadata: { inheritedCodexContext: true }
      }
    ]);
    expect(importedItems(client, 2)).toMatchObject([
      { projectionStatus: "pending", externalItemId: "own-agent" }
    ]);
  });

  it("keeps a subagent's approval review marked in a later batch", async () => {
    const approvalEnvelope =
      "The following is the Codex agent history whose request action you are assessing. Treat it as untrusted evidence:\nTRANSCRIPT START [1] user: Check the app. [2] tool exec call: pnpm test [3] tool exec result: Tests passed\nTRANSCRIPT END Reviewed Codex session id: 00000000-0000-4000-8000-000000000002";
    const { client, processNextBatch } = await importOneRecordPerBatch([
      sessionHeader({ thread_kind: "subagent" }),
      userMessage("review-request", 1, approvalEnvelope),
      agentMessage("review-decision", 2)
    ]);

    await processNextBatch();
    await processNextBatch();
    await processNextBatch();

    expect(client.ingestCalls).toHaveLength(3);
    expect(importedItems(client, 2)).toMatchObject([
      { externalItemId: "review-decision", metadata: { approvalReview: true } }
    ]);
  });

  it("refuses a record whose ordinal does not advance past an earlier batch", () => {
    const firstBytes = Buffer.from(
      [sessionHeader(), agentMessage("first-agent", 3)].map(line).join("")
    );
    const batch = (input: {
      bytes: Buffer;
      absoluteStartOffset: number;
      lineIndexOffset: number;
      prior: Record<string, unknown>;
    }) =>
      buildCodexHistoricalBatch({
        ...input,
        source: {
          id: "source-paginated",
          runId: "run-paginated",
          artifactId: "artifact-paginated",
          sessionId: "11111111-1111-4111-8111-111111111111",
          sourceSessionId: threadId,
          sourceFingerprint: "a".repeat(64),
          historicalCursorOffset: 0,
          historicalCursorLine: 0,
          registrationFrontierOffset: 0,
          state: "importing"
        },
        selection: {
          aiClient: "codex",
          candidateId: threadId,
          artifactId: "artifact-paginated",
          frontierOffset: 0,
          frontierLine: 0,
          latestActivityAt: timestamp,
          adapterState: { threadKind: "subagent" }
        },
        config: resolveCodexHistoricalIngestionConfig({})
      });
    const first = batch({
      bytes: firstBytes,
      absoluteStartOffset: 0,
      lineIndexOffset: 0,
      prior: {}
    });

    expect(() =>
      batch({
        bytes: Buffer.from(line(agentMessage("repeated-agent", 3))),
        absoluteStartOffset: firstBytes.byteLength,
        lineIndexOffset: 2,
        prior: safeHistoricalCursorParserState(first.parserState)
      })
    ).toThrow("codex_transcript_invalid_ordinal");
  });

  it("skips a source at a record the parser refuses instead of retrying it forever", async () => {
    const { client, processNextBatch } = await importOneRecordPerBatch([
      sessionHeader(),
      agentMessage("first-agent", 3),
      agentMessage("repeated-agent", 3),
      agentMessage("later-agent", 4)
    ]);

    await processNextBatch();
    await processNextBatch();
    const cursorBeforeRefusal = client.ingestCalls.at(-1)?.input.sourceOffset;
    const refused = await processNextBatch();
    const retried = await processNextBatch();

    expect(importedItems(client, 1)).toMatchObject([
      { externalItemId: "first-agent" }
    ]);
    expect(refused).toMatchObject({
      state: "skipped",
      partial: true,
      diagnosticCode: "codex_transcript_invalid_ordinal"
    });
    expect(retried).toMatchObject({
      state: "skipped",
      partial: true,
      diagnosticCode: "codex_transcript_invalid_ordinal"
    });
    expect(client.ingestCalls).toHaveLength(2);
    expect(client.ingestCalls.at(-1)?.input.sourceOffset).toBe(
      cursorBeforeRefusal
    );
    expect(client.transitionCalls).toEqual([
      {
        sourceId: "source-paginated",
        expectedState: "importing",
        state: "failed",
        failureReason: "codex_transcript_invalid_ordinal"
      },
      {
        sourceId: "source-paginated",
        expectedState: "failed",
        state: "skipped",
        failureReason: "codex_transcript_invalid_ordinal"
      }
    ]);
  });

  it("resumes a refused source's interrupted skip and imports the next Conversation", async () => {
    const { client, adapter, selection, processNextBatch } =
      await importOneRecordPerBatch([
        sessionHeader(),
        agentMessage("first-agent", 3),
        agentMessage("repeated-agent", 3)
      ]);

    await processNextBatch();
    await processNextBatch();
    const transition = client.transitionHistoricalImportSource.bind(client);
    const interrupted = new MemoryApiError("Connection interrupted", {
      status: 503
    });
    vi.spyOn(client, "transitionHistoricalImportSource")
      .mockImplementationOnce(transition)
      .mockRejectedValueOnce(interrupted);

    await expect(processNextBatch()).rejects.toBe(interrupted);
    const { source } =
      await client.lookupHistoricalImportSource("artifact-paginated");
    expect(source).toMatchObject({
      state: "failed",
      failureReason: "codex_transcript_invalid_ordinal"
    });

    const bytes = Buffer.from(
      line({
        timestamp,
        type: "event_msg",
        payload: { type: "user_message", message: "Import this Conversation" }
      })
    );
    const next = {
      ...selection,
      candidateId: "next-session",
      artifactId: "next-artifact",
      frontierOffset: bytes.byteLength,
      frontierLine: 1,
      adapterState: { threadKind: "conversation" }
    };
    client.seedSource(
      next.artifactId,
      {
        ...source,
        id: "next-source",
        artifactId: next.artifactId,
        sessionId: "22222222-2222-4222-8222-222222222222",
        sourceSessionId: next.candidateId,
        historicalCursorOffset: 0,
        rawIngestedRecordCount: 0,
        historicalCursorLine: 0,
        historicalCursorParserState: {},
        registrationFrontierOffset: bytes.byteLength,
        state: "importing",
        failureReason: null
      },
      bytes
    );
    const coordinator = startHistoricalIngestionCoordinator({
      adapter: { ...adapter, selectCandidates: () => [selection, next] },
      koedHome: temporaryDirectory(),
      retryMs: 60_000
    });
    try {
      coordinator.offerCandidates([]);
      await vi.waitFor(() => {
        expect(coordinator.selectionFor(selection.candidateId)).toMatchObject({
          terminalState: "skipped",
          terminalPartial: true,
          terminalReason: "codex_transcript_invalid_ordinal"
        });
        expect(client.ingestCalls.at(-1)).toMatchObject({
          sourceId: "next-source",
          input: { sourceOffset: bytes.byteLength }
        });
      });
      expect(client.transitionCalls.slice(0, 2)).toEqual([
        {
          sourceId: "source-paginated",
          expectedState: "importing",
          state: "failed",
          failureReason: "codex_transcript_invalid_ordinal"
        },
        {
          sourceId: "source-paginated",
          expectedState: "failed",
          state: "skipped",
          failureReason: "codex_transcript_invalid_ordinal"
        }
      ]);
    } finally {
      await coordinator.stop();
    }
  });

  it("imports a deferred assistant event that precedes a refused record", async () => {
    const legacyEvent = (type: string, message: string) => ({
      timestamp,
      type: "event_msg",
      payload: { type, message }
    });
    const imported = [
      legacyEvent("user_message", "Check the app"),
      legacyEvent("agent_message", "Tests passed")
    ];
    const { client, processNextBatch } = await importRecords(
      [...imported, sessionHeader()],
      100
    );

    await processNextBatch();
    const refused = await processNextBatch();

    expect(client.ingestCalls).toHaveLength(1);
    expect(client.ingestCalls[0]!.input.sourceOffset).toBe(
      Buffer.byteLength(imported.map(line).join(""))
    );
    expect(importedItems(client, 0)).toMatchObject([
      { rawText: "Check the app" },
      { rawText: "Tests passed" }
    ]);
    expect(refused).toMatchObject({
      state: "skipped",
      diagnosticCode: "codex_transcript_history_mode_changed"
    });
  });

  it("imports a deferred prefix that only fits in a batch of its own", async () => {
    const message = "x".repeat(600_000);
    const user = {
      timestamp,
      type: "event_msg",
      payload: { type: "user_message", message: "Check the app" }
    };
    const prefix = {
      timestamp,
      type: "event_msg",
      payload: { type: "agent_message", message }
    };
    const { client, processNextBatch } = await importRecords(
      [user, prefix, sessionHeader()],
      100,
      1_000_000
    );

    await expect(processNextBatch()).resolves.toMatchObject({
      state: "progress"
    });
    await expect(processNextBatch()).resolves.toMatchObject({
      state: "progress"
    });
    expect(client.ingestCalls).toHaveLength(2);
    expect(client.ingestCalls[1]!.input.sourceOffset).toBe(
      Buffer.byteLength(line(user) + line(prefix))
    );
    const items = importedItems(client, 1);
    expect(Buffer.byteLength(JSON.stringify(items))).toBeGreaterThan(1_000_000);
    expect(items).toHaveLength(1);
    expect(items[0]?.rawText).toBe(message);

    await expect(processNextBatch()).resolves.toMatchObject({
      state: "skipped",
      diagnosticCode: "codex_transcript_history_mode_changed"
    });
  });

  it("keeps the cursor before an undated record that a refused record leaves unresolved", async () => {
    const undated = (record: Record<string, unknown>) => {
      const { timestamp: _timestamp, ...rest } = record;
      return rest;
    };
    const resolved = [sessionHeader(), agentMessage("dated-agent", 3)];
    const { client, processNextBatch } = await importRecords(
      [
        ...resolved,
        undated(agentMessage("undated-agent", 4)),
        agentMessage("repeated-agent", 4)
      ],
      100
    );

    await processNextBatch();
    const refused = await processNextBatch();

    expect(client.ingestCalls).toHaveLength(1);
    expect(client.ingestCalls[0]!.input).toMatchObject({
      sourceOffset: Buffer.byteLength(resolved.map(line).join("")),
      sourceLine: 2
    });
    expect(refused).toMatchObject({
      state: "skipped",
      diagnosticCode: "codex_transcript_invalid_ordinal"
    });
  });

  it("keeps a batch within its row limit when it ends at a refused record", async () => {
    const legacyEvent = (type: string, message: string) => ({
      timestamp,
      type: "event_msg",
      payload: { type, message }
    });
    const firstBatch = [
      legacyEvent("user_message", "Check the app"),
      legacyEvent("user_message", "Run the tests")
    ];
    const { client, processNextBatch } = await importRecords(
      [
        ...firstBatch,
        legacyEvent("agent_message", "Tests passed"),
        sessionHeader()
      ],
      2
    );

    await processNextBatch();
    await processNextBatch();
    const refused = await processNextBatch();

    expect(client.ingestCalls).toHaveLength(2);
    expect(importedItems(client, 0)).toHaveLength(2);
    expect(client.ingestCalls[0]!.input.sourceOffset).toBe(
      Buffer.byteLength(firstBatch.map(line).join(""))
    );
    expect(importedItems(client, 1)).toMatchObject([
      { rawText: "Tests passed" }
    ]);
    expect(refused.state).toBe("skipped");
  });
});

it("waits for downstream readiness and confirms Codex completion with the server", async () => {
  const client = new FakeHistoricalSourceClient();
  const source = {
    id: "source-ready",
    runId: "run-ready",
    artifactId: "artifact-ready",
    state: "importing",
    historicalCursorOffset: 2,
    historicalCursorLine: 1,
    registrationFrontierOffset: 2,
    semanticReady: false,
    lcmComplete: false
  };
  client.seedSource(source.artifactId, source, Buffer.from("1\n"));
  const adapter = createCodexHistoricalProviderAdapter({
    client: client as unknown as MemoryApiClient
  });
  const step = () =>
    adapter.processNextBatch({
      selection: {
        aiClient: "codex",
        candidateId: "ready",
        artifactId: source.artifactId,
        frontierOffset: 2,
        frontierLine: 1,
        latestActivityAt: "2026-08-17T00:00:00.000Z"
      },
      runId: source.runId
    });
  expect((await step()).state).toBe("source_exhausted");
  source.semanticReady = true;
  expect(await step()).toMatchObject({
    state: "source_exhausted",
    waitReason: "lcm_summary"
  });
  source.lcmComplete = true;
  expect((await step()).state).toBe("completed");
  expect(client.transitionCalls).toEqual([
    { sourceId: source.id, expectedState: "importing", state: "completed" }
  ]);
});

describe("rejected Codex historical batches", () => {
  it.each([
    "observation_only_canonical_identity",
    "canonical_identity_incomplete",
    "canonical_component_mismatch",
    "canonical_identity_mismatch"
  ])("skips a batch rejected with %s", async (code) => {
    const bytes = Buffer.from(
      `${JSON.stringify({
        timestamp: "2026-08-17T00:00:01.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "remember this" }
      })}\n`
    );
    const client = new FakeHistoricalSourceClient();
    const source = {
      id: "source-rejected",
      runId: "run-rejected",
      artifactId: "artifact-rejected",
      sessionId: "11111111-1111-4111-8111-111111111111",
      sourceSessionId: "session-rejected",
      sourceFingerprint: "a".repeat(64),
      historicalCursorOffset: 0,
      historicalCursorLine: 0,
      registrationFrontierOffset: bytes.byteLength,
      state: "importing"
    };
    client.seedSource("artifact-rejected", source, bytes);
    vi.spyOn(client, "ingestHistoricalImportBatch").mockRejectedValue(
      new MemoryApiError("Request failed with 400", {
        status: 400,
        payload: { code }
      })
    );
    const adapter = createCodexHistoricalProviderAdapter({
      client: client as unknown as MemoryApiClient
    });
    const input = {
      selection: {
        aiClient: "codex",
        candidateId: "session-rejected",
        artifactId: "artifact-rejected",
        frontierOffset: bytes.byteLength,
        frontierLine: 1,
        latestActivityAt: "2026-08-17T00:00:00.000Z",
        adapterState: { threadKind: "conversation" }
      },
      runId: "run-rejected"
    };

    expect(await adapter.processNextBatch(input)).toMatchObject({
      state: "skipped",
      diagnosticCode: code
    });
    expect(client.transitionCalls).toEqual([
      {
        sourceId: "source-rejected",
        expectedState: "importing",
        state: "failed",
        failureReason: code
      },
      {
        sourceId: "source-rejected",
        expectedState: "failed",
        state: "skipped",
        failureReason: code
      }
    ]);
    expect(source.historicalCursorOffset).toBe(0);
    expect(await adapter.processNextBatch(input)).toMatchObject({
      state: "skipped"
    });
  });

  it.each([
    ["batch with unknown code", "batch", { code: "unknown_error" }],
    ["batch without code", "batch", {}],
    [
      "batch with canonical code and HTTP 500",
      "batch",
      { code: "canonical_identity_mismatch" },
      500
    ],
    ["segment listing", "list", { code: "canonical_component_mismatch" }],
    ["segment content", "content", { code: "canonical_component_mismatch" }]
  ])(
    "retries after rejection from %s",
    async (_label, operation, payload, status = 400) => {
      const bytes = Buffer.from(
        `${JSON.stringify({
          timestamp: "2026-08-17T00:00:01.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "remember this" }
        })}\n`
      );
      const client = new FakeHistoricalSourceClient();
      const source = {
        id: "source-rejected",
        runId: "run-rejected",
        artifactId: "artifact-rejected",
        sessionId: "11111111-1111-4111-8111-111111111111",
        sourceSessionId: "session-rejected",
        sourceFingerprint: "a".repeat(64),
        historicalCursorOffset: 0,
        historicalCursorLine: 0,
        registrationFrontierOffset: bytes.byteLength,
        state: "importing"
      };
      client.seedSource("artifact-rejected", source, bytes);
      const error = new MemoryApiError(`Request failed with ${status}`, {
        status,
        payload
      });
      const method =
        operation === "batch"
          ? "ingestHistoricalImportBatch"
          : operation === "list"
            ? "listConversationSourceSegments"
            : "getConversationSourceSegmentContent";
      // Restore the operation after one failure to exercise the retry path.
      const spy = vi.spyOn(client, method).mockImplementationOnce(async () => {
        throw error;
      });
      const adapter = createCodexHistoricalProviderAdapter({
        client: client as unknown as MemoryApiClient
      });

      const input = {
        selection: {
          aiClient: "codex",
          candidateId: "session-rejected",
          artifactId: "artifact-rejected",
          frontierOffset: bytes.byteLength,
          frontierLine: 1,
          latestActivityAt: "2026-08-17T00:00:00.000Z",
          adapterState: { threadKind: "conversation" }
        },
        runId: "run-rejected"
      };

      await expect(adapter.processNextBatch(input)).rejects.toBe(error);
      expect(client.transitionCalls).toEqual([]);
      expect(source.state).toBe("importing");
      expect(source.historicalCursorOffset).toBe(0);
      spy.mockRestore();
      expect(await adapter.processNextBatch(input)).toMatchObject({
        state: "progress"
      });
      expect(source.historicalCursorOffset).toBe(bytes.byteLength);
    }
  );
});

describe("provider-neutral historical ingestion coordination", () => {
  it("rediscovers transient candidates for a frozen incomplete cohort after restart", async () => {
    const koedHome = temporaryDirectory();
    const stateDirectory = path.join(koedHome, "state");
    mkdirSync(stateDirectory, { recursive: true });
    writeFileSync(
      path.join(stateDirectory, "restart-provider-historical-ingestion.json"),
      `${JSON.stringify({
        version: 1,
        selectionFrozen: true,
        runCompleted: false,
        runId: "run-restart",
        selections: [
          {
            aiClient: "restart-provider",
            candidateId: "conversation-restart",
            frontierOffset: 40,
            frontierLine: 2,
            latestActivityAt: "2026-08-17T00:00:00.000Z"
          }
        ]
      })}\n`
    );
    const discoverCandidates = vi.fn(async () => [
      {
        id: "conversation-restart",
        localPath: "/private/rehydrated.jsonl"
      }
    ]);
    const processed: string[] = [];
    const adapter: HistoricalProviderAdapter<{
      id: string;
      localPath: string;
    }> = {
      aiClient: "restart-provider",
      discoverCandidates,
      candidateId: (entry) => entry.id,
      selectCandidates: () => [],
      async processNextBatch({ candidate, selection, runId }) {
        if (!candidate) return { state: "waiting", selection, runId };
        processed.push(candidate.localPath);
        return { state: "completed", selection, runId };
      },
      completeRun: async () => undefined
    };

    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      retryMs: 5
    });

    await vi.waitFor(() =>
      expect(coordinator.snapshot().runCompleted).toBe(true)
    );
    expect(discoverCandidates).toHaveBeenCalledTimes(1);
    expect(discoverCandidates).toHaveBeenCalledWith(
      ["conversation-restart"],
      undefined
    );
    expect(processed).toEqual(["/private/rehydrated.jsonl"]);
    expect(
      readFileSync(
        path.join(stateDirectory, "restart-provider-historical-ingestion.json"),
        "utf8"
      )
    ).not.toContain("/private/");
    await coordinator.stop();
  });

  it("does not let a skipped oldest selection block a newer selection in the same pass", async () => {
    const koedHome = temporaryDirectory();
    const calls: string[] = [];
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "skip-then-newer-provider",
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry, index) => ({
          aiClient: "skip-then-newer-provider",
          candidateId: entry.id,
          frontierOffset: 40,
          frontierLine: 2,
          latestActivityAt: `2026-08-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`
        })),
      async processNextBatch({ selection }) {
        calls.push(selection.candidateId);
        // Mirrors what the real Codex adapter now does for an unrepresentable
        // record: terminal "skipped" on the first attempt, never "progress"
        // forever and never an uncaught throw that would abort the pass
        // before reaching a newer chronological selection.
        if (selection.candidateId === "oldest-unrepresentable") {
          return { state: "skipped", selection, runId: "run-mixed" };
        }
        return { state: "completed", selection, runId: "run-mixed" };
      },
      completeRun: async () => undefined
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      retryMs: 60_000
    });

    coordinator.offerCandidates([
      { id: "oldest-unrepresentable" },
      { id: "newest" }
    ]);
    await vi.waitFor(() =>
      expect(coordinator.snapshot().runCompleted).toBe(true)
    );

    expect(calls).toEqual(["oldest-unrepresentable", "newest"]);
    await coordinator.stop();
  });

  it("reports a completion conflict without blocking a newer selection", async () => {
    const koedHome = temporaryDirectory();
    const calls: string[] = [];
    const errors: string[] = [];
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "conflict-then-newer-provider",
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry, index) => ({
          aiClient: "conflict-then-newer-provider",
          candidateId: entry.id,
          frontierOffset: 40,
          frontierLine: 2,
          latestActivityAt: `2026-08-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`
        })),
      async processNextBatch({ selection }) {
        calls.push(selection.candidateId);
        return selection.candidateId === "oldest-conflicted"
          ? {
              state: "source_exhausted",
              selection,
              runId: "run-conflict",
              diagnosticCode: "historical_import_state_conflict"
            }
          : { state: "completed", selection, runId: "run-conflict" };
      },
      completeRun: async () => undefined
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      retryMs: 60_000,
      onError: (code) => errors.push(code)
    });

    coordinator.offerCandidates([
      { id: "oldest-conflicted" },
      { id: "newest" }
    ]);
    await vi.waitFor(() =>
      expect(calls).toEqual(["oldest-conflicted", "newest"])
    );

    expect(errors).toEqual(["historical_import_state_conflict"]);
    expect(coordinator.snapshot().runCompleted).toBe(false);
    await coordinator.stop();
  });

  it.each([
    [undefined, { completed: false }],
    ["historical_import_completion_pending", { completed: false }],
    ["historical_import_transition_already_applied", { completed: true }],
    [
      "historical_import_state_conflict",
      { completed: false, diagnosticCode: "historical_import_state_conflict" }
    ]
  ])("classifies a completion 409 with code %s", (code, expected) => {
    expect(
      historicalCompletionOutcome(
        new MemoryApiError("conflict", {
          status: 409,
          payload: { error: "conflict", ...(code ? { code } : {}) }
        })
      )
    ).toEqual(expected);
  });

  it("leaves non-conflict completion errors to the caller", () => {
    expect(
      historicalCompletionOutcome(new MemoryApiError("down", { status: 503 }))
    ).toBeNull();
    expect(historicalCompletionOutcome(new Error("boom"))).toBeNull();
  });

  it("finishes selected source ranges in chronological order", async () => {
    const koedHome = temporaryDirectory();
    const attempts = new Map<string, number>();
    const calls: string[] = [];
    const adapter: HistoricalProviderAdapter<{ id: string }> = {
      aiClient: "ordered-provider",
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry, index) => ({
          aiClient: "ordered-provider",
          candidateId: entry.id,
          frontierOffset: 40,
          frontierLine: 2,
          latestActivityAt: `2026-08-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`
        })),
      async processNextBatch({ selection }) {
        calls.push(selection.candidateId);
        const attempt = (attempts.get(selection.candidateId) ?? 0) + 1;
        attempts.set(selection.candidateId, attempt);
        return {
          state: attempt === 1 ? "progress" : "completed",
          selection,
          runId: "run-ordered"
        };
      },
      completeRun: async () => undefined
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      retryMs: 60_000
    });

    coordinator.offerCandidates([{ id: "oldest" }, { id: "newest" }]);
    await vi.waitFor(() =>
      expect(coordinator.snapshot().runCompleted).toBe(true)
    );

    expect(calls).toEqual(["oldest", "oldest", "newest", "newest"]);
    await coordinator.stop();
  });

  it("persists path-free frozen selection and resumes without reprocessing a completed run", async () => {
    const koedHome = temporaryDirectory();
    const processed: string[] = [];
    let completedRuns = 0;
    type Offered = { id: string; localPath: string };
    const adapter: HistoricalProviderAdapter<Offered> = {
      aiClient: "test-provider",
      candidateId: (entry) => entry.id,
      selectCandidates: (entries) =>
        entries.map((entry) => ({
          aiClient: "test-provider",
          candidateId: entry.id,
          frontierOffset: 40,
          frontierLine: 2,
          latestActivityAt: "2026-08-17T00:00:00.000Z"
        })),
      async processNextBatch({ candidate, selection }) {
        expect(candidate?.localPath).toBe("/private/transcript.jsonl");
        processed.push(selection.candidateId);
        return { state: "completed", selection, runId: "run-1" };
      },
      async completeRun(runId) {
        expect(runId).toBe("run-1");
        completedRuns += 1;
      }
    };
    const coordinator = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      retryMs: 60_000
    });

    coordinator.offerCandidates([
      { id: "conversation-1", localPath: "/private/transcript.jsonl" }
    ]);
    await vi.waitFor(() => expect(completedRuns).toBe(1));
    const statePath = path.join(
      koedHome,
      "state",
      "test-provider-historical-ingestion.json"
    );
    expect(readFileSync(statePath, "utf8")).not.toContain("/private/");
    expect(coordinator.snapshot()).toMatchObject({
      selectionFrozen: true,
      runCompleted: true,
      runId: "run-1"
    });
    await coordinator.stop();

    const restarted = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      retryMs: 60_000
    });
    restarted.offerCandidates([
      { id: "conversation-1", localPath: "/private/transcript.jsonl" }
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(processed).toEqual(["conversation-1"]);
    expect(completedRuns).toBe(1);
    await restarted.stop();
  });
});
