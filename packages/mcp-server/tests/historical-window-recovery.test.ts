import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { summarizeHistoricalIngestionState } from "@koed-labs/shared";

import {
  createClaudeHistoricalProviderAdapter,
  discoverClaudeHistoricalCandidates
} from "../src/claude-historical-import.js";
import type { MemoryApiClient } from "../src/index.js";
import { readPiWatcherActivation } from "../src/pi-transcript-watcher.js";
import {
  startHistoricalIngestionCoordinator,
  type HistoricalProviderAdapter
} from "../src/historical-ingestion-coordinator.js";
import {
  readHistoricalWindowConfig,
  scheduleHistoricalPages
} from "../src/historical-ingestion-windows.js";

const roots: string[] = [];
const root = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "koed-window-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const anchor = new Date("2026-08-12T12:00:00Z");
const dayMs = 86_400_000;
const at = (days: number) =>
  new Date(anchor.getTime() - days * dayMs).toISOString();
const selection = (id: string, activity = at(1)) => ({
  aiClient: "pi",
  candidateId: id,
  latestActivityAt: activity,
  frontierOffset: 10,
  frontierLine: 1
});
type Entry = ReturnType<typeof selection>;

describe("windowed historical ingestion", () => {
  it("validates the configured window width and optional depth", () => {
    expect(readHistoricalWindowConfig({})).toEqual({ windowDays: 7 });
    expect(
      readHistoricalWindowConfig({
        MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS: "all",
        MEMORY_HISTORICAL_IMPORT_WINDOW_DAYS: "2"
      })
    ).toEqual({ lookbackDays: "all", windowDays: 2 });
    for (const key of [
      "MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS",
      "MEMORY_HISTORICAL_IMPORT_WINDOW_DAYS"
    ]) {
      for (const value of ["0", "-1", "1.5", "many", "10000000000000"]) {
        expect(() => readHistoricalWindowConfig({ [key]: value })).toThrow(key);
      }
    }
  });

  it("keeps the fiftieth root and its subagent on one page", () => {
    const roots = Array.from({ length: 51 }, (_, index) =>
      selection(String(index))
    );
    const child = {
      ...selection("child"),
      adapterState: { parentThreadId: "49" }
    };
    const { history, selections } = scheduleHistoricalPages(
      [...roots, child],
      at(0),
      "all",
      7
    );
    expect(history.pages.map((p) => [p.start, p.end])).toEqual([
      [0, 51],
      [51, 52]
    ]);
    expect(selections.slice(49).map((s) => s.candidateId)).toEqual([
      "49",
      "child",
      "50"
    ]);
  });

  it("keeps a partial metadata scan from freezing or completing a new profile", async () => {
    const koedHome = root();
    const adapter: HistoricalProviderAdapter<Entry> = {
      aiClient: "pi",
      candidateId: (s) => s.candidateId,
      selectCandidates: (items) => [...items],
      processNextBatch: async ({ selection }) => ({
        state: "completed",
        selection
      })
    };
    const handle = startHistoricalIngestionCoordinator({
      adapter,
      koedHome,
      now: () => anchor,
      retryMs: 5
    });
    try {
      handle.offerCandidates([selection("first")], false);
      expect(handle.snapshot().selectionFrozen).toBe(false);
      const saved: unknown = JSON.parse(
        readFileSync(
          path.join(koedHome, "state/pi-historical-ingestion.json"),
          "utf8"
        )
      );
      expect(
        summarizeHistoricalIngestionState(saved, anchor.getTime())
      ).toMatchObject({
        phase: "discovering",
        lifecycle: "waiting",
        selected: null,
        waitReason: "inventory_discovery"
      });
      handle.offerCandidates(
        [selection("first"), selection("recovered")],
        true
      );
      await vi.waitFor(() => expect(handle.snapshot().runCompleted).toBe(true));
      expect(handle.snapshot().selections.map((s) => s.candidateId)).toEqual([
        "first",
        "recovered"
      ]);
    } finally {
      await handle.stop();
    }
  });

  it.each([false, true])(
    "resumes a saved unreadable selection after healthy history (legacy skip=%s)",
    async (legacySkip) => {
      const koedHome = root();
      const first = { ...selection("unreadable", at(2)), aiClient: "codex" };
      const later = { ...selection("healthy", at(9)), aiClient: "codex" };
      const imported: string[] = [];
      let metadataAvailable = false;
      const adapter: HistoricalProviderAdapter<Entry> = {
        aiClient: "codex",
        candidateId: (entry) => entry.candidateId,
        selectCandidates: (entries) => [...entries],
        retryLegacyHistoricalPrefix: () => false,
        async processNextBatch({ selection }) {
          if (selection.candidateId === first.candidateId && !metadataAvailable)
            return { state: "waiting", selection };
          imported.push(selection.candidateId);
          return { state: "completed", selection };
        }
      };
      const start = () =>
        startHistoricalIngestionCoordinator({
          koedHome,
          adapter,
          config: { lookbackDays: 14, windowDays: 7 },
          now: () => anchor,
          retryMs: 5
        });
      let handle = start();
      try {
        handle.offerCandidates([first, later]);
        await vi.waitFor(() =>
          expect(handle.snapshot().progress?.lastBatchState).toBe("waiting")
        );
        await handle.stop();
        if (legacySkip) {
          const stateFile = path.join(
            koedHome,
            "state/codex-historical-ingestion.json"
          );
          const previous = handle.snapshot();
          writeFileSync(
            stateFile,
            JSON.stringify({
              version: 1,
              selectionFrozen: true,
              selections: previous.selections.map((selection) =>
                selection.candidateId === first.candidateId
                  ? { ...selection, terminalState: "skipped" }
                  : selection
              )
            })
          );
        }
        handle = start();
        handle.offerCandidates([later], true, [first.candidateId]);
        await vi.waitFor(() => expect(imported).toEqual([later.candidateId]));
        if (!legacySkip) expect(handle.snapshot().history?.pageIndex).toBe(1);

        metadataAvailable = true;
        handle.offerCandidates([first, later], true, []);
        await vi.waitFor(() =>
          expect(handle.snapshot().runCompleted).toBe(true)
        );
        expect(imported).toEqual([later.candidateId, first.candidateId]);
      } finally {
        await handle.stop();
      }
    }
  );

  it("pages a busy week, preserves exact boundaries and crosses an empty week", () => {
    const busy = Array.from({ length: 120 }, (_, i) => selection(String(i)));
    const result = scheduleHistoricalPages(
      [
        ...busy,
        selection("week-edge", at(7)),
        selection("older", at(21)),
        selection("too-old", at(21 + 1 / dayMs))
      ],
      at(0),
      21,
      7
    );
    expect(result.history.pages.map((p) => p.end - p.start)).toEqual([
      50, 50, 21, 1
    ]);
    expect(result.history.pages[0]?.from).toBe(at(7));
    expect(result.history.pages.at(-1)?.through).toBe(
      new Date(Date.parse(at(14)) - 1).toISOString()
    );
    expect(result.selections.at(-1)?.candidateId).toBe("older");
  });

  it("resumes the second page without replaying records and fills older windows while downstream work waits", async () => {
    const koedHome = root();
    const entries = Array.from({ length: 120 }, (_, index) =>
      selection(String(index).padStart(3, "0"))
    );
    entries.push(selection("older", at(25)));
    let resumed = false;
    let downstreamReady = false;
    const counts = new Map<string, number>();
    const adapter: HistoricalProviderAdapter<Entry> = {
      aiClient: "pi",
      candidateId: (s) => s.candidateId,
      discoverCandidates: async () => entries,
      selectCandidates: (items) => [...items],
      async processNextBatch({ selection: s }) {
        if (s.candidateId === "061" && !resumed)
          return {
            state: "waiting",
            selection: s,
            waitReason: "live_projection_pressure"
          };
        if (!s.rawExhausted)
          counts.set(s.candidateId, (counts.get(s.candidateId) ?? 0) + 1);
        return {
          state:
            s.candidateId === "001" && !downstreamReady
              ? "source_exhausted"
              : "completed",
          selection: s,
          ...(s.candidateId === "001" && !downstreamReady
            ? { waitReason: "lcm_summary" }
            : {})
        };
      }
    };
    const start = () =>
      startHistoricalIngestionCoordinator({
        koedHome,
        adapter,
        now: () => (resumed ? new Date("2026-09-15") : anchor),
        retryMs: 5
      });
    const first = start();
    try {
      await vi.waitFor(() =>
        expect(first.snapshot().progress?.waitReason).toBe(
          "live_projection_pressure"
        )
      );
      expect(first.snapshot().history?.pageIndex).toBe(1);
      expect(
        summarizeHistoricalIngestionState(first.snapshot(), anchor.getTime())
      ).toMatchObject({
        phase: "reading",
        window: { page: 2, pages: 3 },
        waitReason: "live_projection_pressure"
      });
    } finally {
      await first.stop();
    }
    resumed = true;
    const second = start();
    try {
      await vi.waitFor(() =>
        expect(second.snapshot().history?.rawFinished).toBe(true)
      );
      expect(counts.size).toBe(entries.length);
      expect(second.snapshot().runCompleted).toBe(false);
      expect(
        summarizeHistoricalIngestionState(
          second.snapshot(),
          Date.parse("2026-09-15")
        )
      ).toMatchObject({
        phase: "processing",
        outcomes: { fullyProcessed: 120 }
      });
      downstreamReady = true;
      await vi.waitFor(() => expect(second.snapshot().runCompleted).toBe(true));
      expect(
        summarizeHistoricalIngestionState(
          second.snapshot(),
          Date.parse("2026-09-15")
        )
      ).toMatchObject({
        phase: "finished",
        outcomes: { fullyProcessed: 121, partiallyImported: 0, skipped: 0 }
      });
      expect(new Set(counts.values())).toEqual(new Set([1]));
      expect(second.snapshot().history?.anchorAt).toBe(at(0));
    } finally {
      await second.stop();
    }
  });

  it.each([undefined, "pi_historical_frontier_conflict"])(
    "reopens a saved live-then-history skip once (reason %s)",
    async (terminalReason) => {
      const koedHome = root();
      const dir = path.join(koedHome, "state");
      mkdirSync(dir);
      writeFileSync(
        path.join(dir, "pi-transcript-watcher.json"),
        JSON.stringify({ version: 1, activatedAt: at(0), baselines: {} })
      );
      const skipped = selection("live-first");
      const stateFile = path.join(dir, "pi-historical-ingestion.json");
      writeFileSync(
        stateFile,
        JSON.stringify({
          version: 1,
          selectionFrozen: true,
          runCompleted: true,
          selections: [
            {
              ...skipped,
              artifactId: "live-artifact",
              terminalState: "skipped",
              terminalReason,
              rawExhausted: true
            }
          ]
        })
      );
      const processNextBatch = vi.fn<
        HistoricalProviderAdapter<Entry>["processNextBatch"]
      >(async ({ selection: saved }) => {
        expect(saved).toMatchObject(skipped);
        expect(saved.artifactId).toBeUndefined();
        expect(saved.rawExhausted).toBeUndefined();
        expect(saved.terminalState).toBeUndefined();
        expect(saved.legacySkipped).toBeUndefined();
        return {
          state: "completed" as const,
          selection: { ...saved, artifactId: "prefix-artifact" }
        };
      });
      const adapter: HistoricalProviderAdapter<Entry> = {
        aiClient: "pi",
        legacyActivationAt: readPiWatcherActivation,
        candidateId: (s) => s.candidateId,
        discoverCandidates: async () => [{ ...skipped, frontierOffset: 200 }],
        selectCandidates: (entries) => [...entries],
        retryLegacyHistoricalPrefix: (s) =>
          s.terminalReason === "pi_historical_frontier_conflict",
        processNextBatch,
        completeRun: async () => {}
      };
      for (let start = 0; start < 2; start++) {
        const handle = startHistoricalIngestionCoordinator({
          adapter,
          koedHome,
          retryMs: 5
        });
        try {
          await vi.waitFor(() =>
            expect(handle.snapshot()).toMatchObject({
              runCompleted: true,
              history: { anchorAt: at(0), lookbackDays: 30 },
              selections: [
                {
                  candidateId: skipped.candidateId,
                  terminalState: "completed",
                  artifactId: "prefix-artifact"
                }
              ]
            })
          );
        } finally {
          await handle.stop();
        }
      }
      expect(processNextBatch).toHaveBeenCalledTimes(1);
    }
  );

  it.each([false, true])(
    "upgrades saved legacy selections (complete=%s) and explicitly extends them",
    async (complete) => {
      const koedHome = root();
      const dir = path.join(koedHome, "state");
      mkdirSync(dir);
      writeFileSync(
        path.join(dir, "pi-transcript-watcher.json"),
        JSON.stringify({ version: 1, activatedAt: at(0), baselines: {} })
      );
      const original = Array.from({ length: 50 }, (_, i) =>
        selection("source-" + i)
      );
      const old = original.map((s, i) => ({
        ...s,
        artifactId: "artifact-" + i,
        terminalState: i || complete ? "completed" : undefined
      }));
      const stateFile = path.join(dir, "pi-historical-ingestion.json");
      writeFileSync(
        stateFile,
        JSON.stringify({
          version: 1,
          selectionFrozen: true,
          runCompleted: complete,
          runId: "legacy-run",
          selections: old
        })
      );
      const inventory = [
        ...original.map((s) => ({ ...s, frontierOffset: 200 })),
        selection("source-51", at(30)),
        selection("older", at(31))
      ];
      const seen: string[] = [];
      const adapter: HistoricalProviderAdapter<Entry> = {
        aiClient: "pi",
        legacyActivationAt: readPiWatcherActivation,
        candidateId: (s) => s.candidateId,
        discoverCandidates: async () => inventory,
        selectCandidates: (entries) => [...entries],
        processNextBatch: async ({ selection: s }) => {
          seen.push(s.candidateId);
          if (s.candidateId === "source-0")
            expect(s).toMatchObject({
              artifactId: "artifact-0",
              frontierOffset: 10
            });
          return { state: "completed", selection: s, runId: "run" };
        },
        completeRun: async () => {}
      };
      const run = async (extended: boolean) => {
        const handle = startHistoricalIngestionCoordinator({
          adapter,
          koedHome,
          retryMs: 5,
          config: extended
            ? { windowDays: 7, lookbackDays: "all" }
            : { windowDays: 7 }
        });
        try {
          await vi.waitFor(() =>
            expect(
              handle.snapshot().runCompleted &&
                handle.snapshot().history?.lookbackDays ===
                  (extended ? "all" : 30)
            ).toBe(true)
          );
          expect(handle.snapshot().history?.anchorAt).toBe(at(0));
        } finally {
          await handle.stop();
        }
      };
      await run(false);
      expect(seen).toEqual(
        complete ? ["source-51"] : ["source-0", "source-51"]
      );
      seen.length = 0;
      await run(true);
      await run(true);
      expect(seen).toEqual(["older"]);
      expect(
        summarizeHistoricalIngestionState(
          JSON.parse(readFileSync(stateFile, "utf8")),
          Date.now()
        )
      ).toMatchObject({ completed: 52, skipped: 0, lifecycle: "completed" });
    }
  );

  it("keeps the old checkpoint until the excluded sources and their run settle", async () => {
    const koedHome = root();
    const dir = path.join(koedHome, "state");
    mkdirSync(dir);
    const outside = {
      ...selection("older", at(20)),
      artifactId: "started-artifact"
    };
    const stateFile = path.join(dir, "pi-historical-ingestion.json");
    const previous = {
      version: 2,
      selectionFrozen: true,
      runCompleted: false,
      runId: "started-run",
      history: {
        anchorAt: at(0),
        lookbackDays: 30,
        windowDays: 7,
        pages: [],
        pageIndex: 0
      },
      selections: [outside]
    };
    writeFileSync(stateFile, JSON.stringify(previous));
    const processNextBatch =
      vi.fn<HistoricalProviderAdapter<Entry>["processNextBatch"]>();
    const completeRun = vi
      .fn<NonNullable<HistoricalProviderAdapter<Entry>["completeRun"]>>()
      .mockResolvedValue(undefined);
    const settleExcluded = vi
      .fn(async (_ids: ReadonlySet<string>) => {
        expect(JSON.parse(readFileSync(stateFile, "utf8"))).toMatchObject(
          previous
        );
      })
      .mockRejectedValueOnce(new Error("temporary_api_failure"));
    const handle = startHistoricalIngestionCoordinator({
      adapter: {
        aiClient: "pi",
        candidateId: (entry: Entry) => entry.candidateId,
        discoverCandidates: async () => [outside],
        selectCandidates: (entries) => [...entries],
        processNextBatch,
        completeRun
      },
      koedHome,
      config: { lookbackDays: 2, windowDays: 7 },
      settleExcluded,
      retryMs: 5
    });
    try {
      await vi.waitFor(() => expect(handle.snapshot().runCompleted).toBe(true));
      expect(settleExcluded).toHaveBeenCalledTimes(2);
      expect(settleExcluded).toHaveBeenCalledWith(new Set(["older"]));
      expect(completeRun).toHaveBeenCalledExactlyOnceWith("started-run");
      expect(processNextBatch).not.toHaveBeenCalled();
      expect(handle.snapshot().selections).toEqual([]);
      expect(handle.snapshot().history?.lookbackDays).toBe(2);
    } finally {
      await handle.stop();
    }
  });

  it.each(["{", JSON.stringify({ activatedAt: at(0) })])(
    "starts legacy history with unusable Pi watcher state",
    async (data) => {
      const koedHome = root();
      const dir = path.join(koedHome, "state");
      mkdirSync(dir);
      writeFileSync(path.join(dir, "pi-transcript-watcher.json"), data);
      writeFileSync(
        path.join(dir, "pi-historical-ingestion.json"),
        JSON.stringify({
          version: 1,
          selectionFrozen: true,
          runCompleted: true,
          selections: []
        })
      );
      const anchor = "2026-09-15T00:00:00.000Z";
      const handle = startHistoricalIngestionCoordinator({
        adapter: {
          aiClient: "pi",
          legacyActivationAt: readPiWatcherActivation,
          retryLegacyHistoricalPrefix: () => false,
          candidateId: (entry: Entry) => entry.candidateId,
          discoverCandidates: async () => [selection("recent", anchor)],
          selectCandidates: (entries) => [...entries],
          processNextBatch: async ({ selection }) => ({
            state: "completed",
            selection
          })
        },
        koedHome,
        now: () => new Date(anchor),
        config: { lookbackDays: 2, windowDays: 7 },
        retryMs: 5
      });
      try {
        await vi.waitFor(() =>
          expect(handle.snapshot()).toMatchObject({
            runCompleted: true,
            history: { anchorAt: anchor },
            selections: [
              expect.objectContaining({
                candidateId: "recent",
                terminalState: "completed"
              })
            ]
          })
        );
      } finally {
        await handle.stop();
      }
    }
  );

  it("uses Claude source activity across discovery and selection, including copied and untimed files", async () => {
    const home = root();
    const projects = path.join(home, "projects", "fixture");
    mkdirSync(projects, { recursive: true });
    const make = (activity: string | undefined, modified: string) => {
      const id = randomUUID();
      const file = path.join(projects, id + ".jsonl");
      const record = {
        sessionId: id,
        cwd: home,
        type: "user",
        uuid: randomUUID(),
        timestamp: activity,
        message: { role: "user", content: "marker" }
      };
      writeFileSync(
        file,
        JSON.stringify(record) +
          "\n" +
          JSON.stringify({ sessionId: id, type: "metadata" }) +
          "\n"
      );
      utimesSync(file, new Date(modified), new Date(modified));
      return id;
    };
    const copied = make(at(35), at(0)),
      recent = make(at(1), at(40)),
      untimed = make(undefined, at(0));
    const env = {
      CLAUDE_CONFIG_DIR: home,
      KOED_CLAUDE_SESSION_STORE_DIR: home
    };
    const adapter = createClaudeHistoricalProviderAdapter({
      client: {} as MemoryApiClient,
      env
    });
    const all = adapter.selectCandidates(
      await discoverClaudeHistoricalCandidates(env),
      anchor
    );
    expect(all.map((s) => s.candidateId)).toEqual([recent, copied]);
    expect(
      scheduleHistoricalPages(all, at(0), 30, 7).selections.map(
        (s) => s.candidateId
      )
    ).toEqual([recent]);
    expect(all.some((s) => s.candidateId === untimed)).toBe(false);
  });
});
