import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureDeviceIdentity,
  resolveKoedServerPaths,
  readSourceFolderObservation,
  readSourceRepositoryIdentity,
  readCurrentSourceFolderObservation
} from "@koed-labs/server";

import { MemoryApiClient, MemoryApiError } from "../src/index.js";
import { piSourceFingerprint } from "../src/pi-transcript-watcher.js";
import { buildPiHistoricalJournalRange } from "../src/pi-session-parser.js";
import {
  createPiHistoricalProviderAdapter,
  importNextPiHistoricalBatch,
  registerPiHistoricalTranscriptSource
} from "../src/pi-historical-import.js";
import { resolveCaptureFolderObservation } from "../src/capture-repository-context.js";
import { startHistoricalIngestionCoordinator } from "../src/historical-ingestion-coordinator.js";
import { scheduleHistoricalPages } from "../src/historical-ingestion-windows.js";

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const appendLargeValidPrefix = (target: string): number => {
  const recordsPerChunk = 256 * 1024;
  const chunk = "{}\n".repeat(recordsPerChunk);
  let bytes = 0;
  let lines = 0;
  while (bytes <= 17 * 1024 * 1024) {
    fs.appendFileSync(target, chunk);
    bytes += Buffer.byteLength(chunk);
    lines += recordsPerChunk;
  }
  return lines;
};

describe("Pi historical transcript registration", () => {
  it.each(["disabled", "ask"] as const)(
    "settles a partially imported Pi source when Capture Policy changes to %s",
    async (captureState) => {
      const sourceSessionId = randomUUID();
      const historicalImportAdmission = vi.fn();
      const transitionHistoricalImportSource = vi.fn();
      const client = {
        effectiveCapturePolicy: async () => ({
          policy: { visibility: "personal", captureState }
        }),
        historicalImportAdmission,
        lookupConversationSourceArtifact: async () => ({
          artifact: { id: "artifact" }
        }),
        lookupHistoricalImportSource: async () => ({
          source: {
            id: "source",
            runId: "existing-run",
            state: "importing",
            rawIngestedRecordCount: 3
          }
        }),
        transitionHistoricalImportSource
      } as unknown as MemoryApiClient;
      const adapter = createPiHistoricalProviderAdapter({ client, env: {} });
      const candidate = {
        sourceSessionId,
        transcriptPath: "/fixtures/pi.jsonl",
        cwd: "/fixtures",
        latestActivityAt: "2026-08-15T00:00:00.000Z",
        frontierOffset: 100,
        frontierLine: 1
      };
      const selection = adapter.selectCandidates(
        [candidate],
        new Date("2026-08-16")
      )[0]!;
      await expect(
        adapter.processNextBatch({
          candidate,
          selection:
            captureState === "disabled"
              ? { ...selection, artifactId: "artifact" }
              : selection
        })
      ).resolves.toMatchObject({
        state: "skipped",
        runId: "existing-run",
        partial: true,
        diagnosticCode: "historical_capture_policy_excluded"
      });
      expect(transitionHistoricalImportSource.mock.calls).toEqual([
        [
          "source",
          {
            expectedState: "importing",
            state: "failed",
            failureReason: "historical_capture_policy_excluded"
          }
        ],
        [
          "source",
          {
            expectedState: "failed",
            state: "skipped",
            failureReason: "historical_capture_policy_excluded"
          }
        ]
      ]);
      expect(historicalImportAdmission).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])(
    "keeps the frozen Pi source when a second copy is discovered (reverse %s)",
    async (reverse) => {
      const koedHome = fs.mkdtempSync(path.join(os.tmpdir(), "koed-pi-copy-"));
      temporaryDirectories.push(koedHome);
      const original = {
        sourceSessionId: randomUUID(),
        cwd: "/project",
        transcriptPath: "/original.jsonl",
        latestActivityAt: new Date(Date.now() - 5000).toISOString(),
        frontierOffset: 100,
        frontierLine: 1
      };
      const copy = { ...original, transcriptPath: "/copy.jsonl" };
      const adapter = createPiHistoricalProviderAdapter({
        client: {} as MemoryApiClient,
        env: {}
      });
      delete adapter.discoverCandidates;
      const seen: string[] = [];
      adapter.processNextBatch = async ({ candidate, selection }) => {
        if (candidate) seen.push(candidate.transcriptPath);
        return { state: "waiting", selection };
      };
      const options = { adapter, koedHome, retryMs: 1000 };
      const first = startHistoricalIngestionCoordinator(options);
      first.offerCandidates([original]);
      await first.stop();
      const resumed = startHistoricalIngestionCoordinator(options);
      try {
        resumed.offerCandidates(reverse ? [copy, original] : [original, copy]);
        await vi.waitFor(() => expect(seen).toHaveLength(1));
        expect(seen).toEqual([original.transcriptPath]);
      } finally {
        await resumed.stop();
      }
    }
  );

  it.each([false, true])(
    "rediscovers older Pi history at the saved anchor after live activity (registered: %s)",
    async (registered) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-pi-widen-"));
      temporaryDirectories.push(root);
      const sessions = path.join(root, "sessions");
      fs.mkdirSync(sessions);
      const sourceSessionId = randomUUID();
      const file = path.join(sessions, sourceSessionId + ".jsonl");
      const historic = "2026-08-10T00:00:00.000Z";
      const anchor = "2026-08-17T00:00:00.000Z";
      const prefix =
        line({ type: "session", version: 3, id: sourceSessionId, cwd: root }) +
        line({ type: "message", message: { timestamp: historic } });
      fs.writeFileSync(
        file,
        prefix +
          line({
            type: "message",
            message: { timestamp: "2026-08-18T00:00:00.000Z" }
          })
      );
      const client = {
        lookupConversationSourceArtifact: async () => {
          if (!registered)
            throw new MemoryApiError("not found", { status: 404 });
          return {
            artifact: { id: "live", liveStartOffset: Buffer.byteLength(prefix) }
          };
        }
      } as unknown as MemoryApiClient;
      const adapter = createPiHistoricalProviderAdapter({
        client,
        env: { KOED_HOME: root, PI_CODING_AGENT_DIR: root }
      });
      const candidates = await adapter.discoverCandidates!(
        undefined,
        undefined,
        anchor
      );
      const ordered = adapter.selectCandidates(candidates, new Date(anchor));
      expect(scheduleHistoricalPages(ordered, anchor, 2, 7).selections).toEqual(
        []
      );
      expect(
        scheduleHistoricalPages(ordered, anchor, "all", 7).selections
      ).toEqual([
        expect.objectContaining({
          candidateId: sourceSessionId,
          frontierOffset: Buffer.byteLength(prefix),
          latestActivityAt: historic
        })
      ]);
    }
  );

  it("ranks Pi history by recorded activity even when the file times disagree", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-pi-history-"));
    temporaryDirectories.push(root);
    const sessions = path.join(root, "sessions");
    fs.mkdirSync(sessions);
    const write = (activity: string, modifiedAt: string, trailing = "") => {
      const id = randomUUID();
      const target = path.join(sessions, `${id}.jsonl`);
      fs.writeFileSync(
        target,
        line({ type: "session", version: 3, id, cwd: root }) +
          line({
            type: "message",
            message: { timestamp: Date.parse(activity) }
          }) +
          trailing
      );
      fs.utimesSync(target, new Date(modifiedAt), new Date(modifiedAt));
      return id;
    };
    const older = write("2026-08-10T00:00:00Z", "2026-08-16T00:00:00Z");
    const newer = write("2026-08-15T00:00:00Z", "2026-08-01T00:00:00Z");
    const trailing = JSON.stringify({
      type: "message",
      timestamp: "2026-08-17T00:00:00Z"
    });
    const earliest = write(
      "2026-06-01T00:00:00Z",
      "2026-08-17T00:00:00Z",
      trailing
    );
    fs.appendFileSync(path.join(sessions, `${older}.jsonl`), trailing);
    const adapter = createPiHistoricalProviderAdapter({
      client: {} as MemoryApiClient,
      env: { PI_CODING_AGENT_DIR: root }
    });
    const candidates = await adapter.discoverCandidates!();
    const olderPath = path.join(sessions, `${older}.jsonl`);
    expect(
      candidates.find((item) => item.sourceSessionId === older)?.frontierOffset
    ).toBe(fs.statSync(olderPath).size - Buffer.byteLength(trailing));
    const anchor = "2026-08-17T12:00:00Z";
    const selected = adapter.selectCandidates(candidates, new Date(anchor));
    expect(selected.map((selection) => selection.candidateId)).toEqual([
      newer,
      older,
      earliest
    ]);
    expect(
      scheduleHistoricalPages(selected, anchor, 30, 7).selections.map(
        (selection) => selection.candidateId
      )
    ).toEqual([newer, older]);
  });

  it.each([false, true])(
    "pins the frozen frontier and appends one journal page (legacy boundary: %s)",
    async (legacyBoundary) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-pi-history-"));
      temporaryDirectories.push(root);
      const sessions = path.join(root, "sessions");
      fs.mkdirSync(sessions, { recursive: true });
      const sourceSessionId = randomUUID();
      const transcriptPath = path.join(sessions, `${sourceSessionId}.jsonl`);
      const cwd = path.join(root, "checkout");
      fs.mkdirSync(cwd);
      const env = {
        NODE_ENV: "test",
        KOED_HOME: path.join(root, "koed"),
        PI_CODING_AGENT_SESSION_DIR: sessions
      };
      const paths = resolveKoedServerPaths(env);
      await ensureDeviceIdentity(paths, { environment: env });
      const historical = [
        line({ type: "session", version: 3, id: sourceSessionId, cwd }),
        ...Array.from({ length: 4 }, (_, index) =>
          line({
            type: "message",
            id: `historical-${index}`,
            timestamp: `2026-08-17T00:00:0${index}.000Z`,
            message: { role: "user", content: "x".repeat(600) }
          })
        )
      ].join("");
      fs.writeFileSync(transcriptPath, historical);
      const frozenFrontier = Buffer.byteLength(historical);
      fs.appendFileSync(
        transcriptPath,
        JSON.stringify({
          type: "message",
          id: "live-after-selection",
          timestamp: "2026-08-17T00:01:00.000Z",
          message: { role: "user", content: "live" }
        })
      );
      const savedFrontier = legacyBoundary
        ? fs.statSync(transcriptPath).size
        : frozenFrontier;
      fs.appendFileSync(transcriptPath, "\n");
      let artifact: Record<string, unknown> | null = null;
      const appendedEnds: number[] = [];
      const createHistoricalImportRun = vi.fn();
      const createHistoricalImportSource = vi.fn();
      const client = {
        effectiveCapturePolicy: vi.fn(async () => ({
          policy: {
            visibility: "personal",
            captureState: "enabled",
            paused: false
          }
        })),
        historicalImportAdmission: vi.fn(async () => ({ admitted: true })),
        lookupHistoricalImportSource: vi.fn(async () => {
          throw new MemoryApiError("not found", { status: 404 });
        }),
        createHistoricalImportRun,
        createHistoricalImportSource,
        async lookupConversationSourceArtifact() {
          if (!artifact) throw new MemoryApiError("not found", { status: 404 });
          return { artifact };
        },
        async ensureConversationSourceArtifact(input: Record<string, unknown>) {
          expect(input).toMatchObject({
            sourceSession: {
              repositoryIdentity: {
                kind: "unresolved",
                root: null,
                checkoutId: null
              }
            }
          });
          artifact = {
            id: randomUUID(),
            sessionId: randomUUID(),
            providerCursorOffset: 0,
            providerCursorLine: 0,
            liveStartOffset: input.liveStartOffset,
            sourceFingerprint: input.sourceFingerprint
          };
          return { artifact };
        },
        async appendConversationSourceSegment(
          artifactId: string,
          input: Record<string, unknown>
        ) {
          appendedEnds.push(Number(input.sourceEndOffset));
          artifact = {
            ...artifact,
            id: artifactId,
            providerCursorOffset: input.sourceEndOffset,
            providerCursorLine: input.sourceEndLine
          };
          return { artifact };
        }
      } as unknown as MemoryApiClient;

      const registered = await registerPiHistoricalTranscriptSource(
        client,
        { sourceSessionId, transcriptPath, cwd },
        env,
        {
          frontierOffset: savedFrontier,
          frontierLine: 5,
          maxBytesPerPass: 1_024
        }
      );

      expect(artifact).toMatchObject({ liveStartOffset: frozenFrontier });
      expect(appendedEnds).toHaveLength(1);
      expect(appendedEnds[0]).toBeLessThan(frozenFrontier);
      expect(registered.registrationFrontierOffset).toBe(frozenFrontier);
      expect(registered.registrationFrontierLine).toBe(5);
      expect(registered.providerCursorOffset).toBe(appendedEnds[0]);

      // Exact historical registration has no live pin and must not wait for one.
      const key = {
        sourceKind: "pi" as const,
        externalSessionId: sourceSessionId
      };
      await resolveCaptureFolderObservation({
        ...key,
        cwd,
        env,
        newConversation: true
      });
      expect(readSourceFolderObservation(paths, key)).toBeUndefined();
      expect(readSourceRepositoryIdentity(paths, key)).toBeUndefined();
      expect(
        readCurrentSourceFolderObservation(paths, key)?.normalizedPath
      ).toBe(cwd);

      const adapter = createPiHistoricalProviderAdapter({
        client,
        env: {
          KOED_HOME: path.join(root, "koed"),
          PI_CODING_AGENT_SESSION_DIR: sessions,
          MEMORY_HISTORICAL_IMPORT_JOURNAL_BATCH_BYTES: "1024"
        }
      });
      const candidate = {
        sourceSessionId,
        transcriptPath: fs.realpathSync(transcriptPath),
        cwd,
        latestActivityAt: "2026-08-17T00:00:00.000Z",
        frontierOffset: frozenFrontier,
        frontierLine: 5
      };
      const selection = adapter.selectCandidates(
        [candidate],
        new Date("2026-08-17T12:00:00.000Z")
      )[0]!;
      await expect(
        adapter.processNextBatch({ candidate, selection })
      ).resolves.toMatchObject({ state: "progress" });
      expect(appendedEnds).toHaveLength(2);
      expect(appendedEnds[1]).toBeLessThan(frozenFrontier);
      expect(createHistoricalImportRun).not.toHaveBeenCalled();
      expect(createHistoricalImportSource).not.toHaveBeenCalled();
    }
  );

  it("converges when the live watcher wins a journal append race", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-pi-history-"));
    temporaryDirectories.push(root);
    const sessions = path.join(root, "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const sourceSessionId = randomUUID();
    const transcriptPath = path.join(sessions, `${sourceSessionId}.jsonl`);
    const cwd = "/tmp/pi-history";
    fs.writeFileSync(
      transcriptPath,
      line({ type: "session", version: 3, id: sourceSessionId, cwd })
    );
    const boundary = fs.statSync(transcriptPath).size;
    const artifactId = randomUUID();
    let lookupCount = 0;
    const client = {
      async lookupConversationSourceArtifact() {
        lookupCount += 1;
        if (lookupCount === 1) {
          throw new MemoryApiError("not found", { status: 404 });
        }
        return {
          artifact: {
            id: artifactId,
            sessionId: randomUUID(),
            providerCursorOffset: boundary,
            providerCursorLine: 1,
            sourceFingerprint: "fingerprint"
          }
        };
      },
      async ensureConversationSourceArtifact() {
        return {
          artifact: {
            id: artifactId,
            sessionId: randomUUID(),
            providerCursorOffset: 0,
            providerCursorLine: 0,
            sourceFingerprint: "fingerprint"
          }
        };
      },
      async appendConversationSourceSegment() {
        throw new MemoryApiError("cursor conflict", { status: 409 });
      }
    } as unknown as MemoryApiClient;

    const registered = await registerPiHistoricalTranscriptSource(
      client,
      { sourceSessionId, transcriptPath, cwd },
      {
        KOED_HOME: path.join(root, "koed"),
        PI_CODING_AGENT_SESSION_DIR: sessions
      }
    );

    expect(registered.providerCursorOffset).toBe(boundary);
    expect(lookupCount).toBe(2);
  });

  it.each([false, true])(
    "uses an earlier live activation frontier discovered after registration (live-only: %s)",
    async (liveOnly) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-pi-history-"));
      temporaryDirectories.push(root);
      const sessions = path.join(root, "sessions");
      fs.mkdirSync(sessions, { recursive: true });
      const sourceSessionId = randomUUID();
      const transcriptPath = path.join(sessions, `${sourceSessionId}.jsonl`);
      const cwd = "/tmp/pi-history";
      const prefix = line({
        type: "session",
        version: 3,
        id: sourceSessionId,
        cwd
      });
      fs.writeFileSync(transcriptPath, prefix);
      const activationFrontier = fs.statSync(transcriptPath).size;
      const live = line({
        type: "message",
        id: "advanced-before-discovery",
        timestamp: "2026-08-17T00:01:00.000Z",
        message: { role: "user", content: "later" }
      });
      fs.appendFileSync(transcriptPath, live);
      const discoveryFrontier = fs.statSync(transcriptPath).size;
      const parent = {
        id: randomUUID(),
        sessionId: randomUUID(),
        providerCursorOffset: discoveryFrontier,
        providerCursorLine: 2,
        journalStartOffset: liveOnly ? activationFrontier : 0,
        journalStartLine: liveOnly ? 1 : 0,
        liveStartOffset: activationFrontier,
        liveStartLine: 1,
        sourceFingerprint: createHash("sha256")
          .update(
            JSON.stringify({
              adapter: "pi-session-v1",
              sessionId: sourceSessionId,
              path: fs.realpathSync(transcriptPath)
            })
          )
          .digest("hex")
      };
      const historyArtifact = {
        ...parent,
        id: randomUUID(),
        providerCursorOffset: 0,
        providerCursorLine: 0,
        journalStartOffset: 0,
        journalStartLine: 0
      };
      const ensureConversationSourceArtifact = vi.fn(async () => ({
        artifact: historyArtifact
      }));
      const appendConversationSourceSegment = vi.fn(async () => ({
        artifact: {
          ...historyArtifact,
          providerCursorOffset: activationFrontier,
          providerCursorLine: 1
        }
      }));
      const client = {
        lookupConversationSourceArtifact: vi.fn(async () => ({
          artifact: parent
        })),
        listConversationSourceSegments: vi.fn(async () => ({
          segments: [
            {
              sourceStartOffset: activationFrontier,
              sourceStartLine: 1,
              sourceEndOffset: discoveryFrontier,
              plaintextDigest: createHash("sha256").update(live).digest("hex")
            }
          ]
        })),
        ensureConversationSourceArtifact,
        appendConversationSourceSegment
      } as unknown as MemoryApiClient;

      const registered = await registerPiHistoricalTranscriptSource(
        client,
        { sourceSessionId, transcriptPath, cwd },
        {
          KOED_HOME: path.join(root, "koed"),
          PI_CODING_AGENT_SESSION_DIR: sessions
        },
        { frontierOffset: discoveryFrontier, frontierLine: 2 }
      );

      expect(registered.registrationFrontierOffset).toBe(activationFrontier);
      expect(registered.registrationFrontierLine).toBe(1);
      if (liveOnly) {
        expect(registered.id).toBe(historyArtifact.id);
        expect(
          ensureConversationSourceArtifact
        ).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            sourceComponentId: "history",
            parentSourceComponentId: "main",
            journalStartOffset: 0,
            liveStartOffset: activationFrontier
          })
        );
        expect(appendConversationSourceSegment).toHaveBeenCalledExactlyOnceWith(
          historyArtifact.id,
          expect.objectContaining({
            sourceEndOffset: activationFrontier,
            bytesBase64: Buffer.from(prefix).toString("base64")
          })
        );
      } else {
        expect(registered.id).toBe(parent.id);
        expect(ensureConversationSourceArtifact).not.toHaveBeenCalled();
        expect(appendConversationSourceSegment).not.toHaveBeenCalled();
      }
    }
  );

  it.each([false, true])(
    "skips a conflicting live boundary (unterminated: %s)",
    async (invalidBoundary) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-pi-history-"));
      temporaryDirectories.push(root);
      const sessions = path.join(root, "sessions");
      fs.mkdirSync(sessions, { recursive: true });
      const sourceSessionId = randomUUID();
      const transcriptPath = path.join(sessions, `${sourceSessionId}.jsonl`);
      const cwd = "/tmp/pi-history";
      fs.writeFileSync(
        transcriptPath,
        line({ type: "session", version: 3, id: sourceSessionId, cwd })
      );
      const discoveryFrontier = fs.statSync(transcriptPath).size;
      // The session continued after selection, and live capture started later.
      fs.appendFileSync(
        transcriptPath,
        line({
          type: "message",
          id: "after-discovery",
          timestamp: "2026-08-17T00:01:00.000Z",
          message: { role: "user", content: "later" }
        })
      );
      const activationFrontier =
        fs.statSync(transcriptPath).size - (invalidBoundary ? 1 : 0);
      const client = {
        effectiveCapturePolicy: vi.fn(async () => ({
          policy: {
            visibility: "personal",
            captureState: "enabled",
            paused: false
          }
        })),
        historicalImportAdmission: vi.fn(async () => ({ admitted: true })),
        lookupHistoricalImportSource: vi.fn(async () => {
          throw new MemoryApiError("not found", { status: 404 });
        }),
        lookupConversationSourceArtifact: vi.fn(async () => ({
          artifact: {
            id: randomUUID(),
            sessionId: randomUUID(),
            providerCursorOffset: activationFrontier,
            providerCursorLine: 2,
            liveStartOffset: activationFrontier,
            liveStartLine: 2,
            sourceFingerprint: piSourceFingerprint(
              sourceSessionId,
              fs.realpathSync(transcriptPath)
            )
          }
        })),
        appendConversationSourceSegment: vi.fn()
      } as unknown as MemoryApiClient;
      const adapter = createPiHistoricalProviderAdapter({
        client,
        env: {
          KOED_HOME: path.join(root, "koed"),
          PI_CODING_AGENT_SESSION_DIR: sessions
        }
      });
      const candidate = {
        sourceSessionId,
        transcriptPath: fs.realpathSync(transcriptPath),
        cwd,
        latestActivityAt: "2026-08-17T00:00:00.000Z",
        frontierOffset: invalidBoundary
          ? activationFrontier
          : discoveryFrontier,
        frontierLine: 1
      };
      const selection = adapter.selectCandidates(
        [candidate],
        new Date("2026-08-17T12:00:00.000Z")
      )[0]!;

      await expect(
        adapter.processNextBatch({ candidate, selection, runId: "run-pi" })
      ).resolves.toMatchObject({
        state: "skipped",
        diagnosticCode: invalidBoundary
          ? "pi_historical_frontier_unterminated"
          : "pi_historical_frontier_conflict"
      });
      expect(client.appendConversationSourceSegment).not.toHaveBeenCalled();
    }
  );

  it("streams line counting across a large registration frontier", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-pi-history-"));
    temporaryDirectories.push(root);
    const sessions = path.join(root, "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const sourceSessionId = randomUUID();
    const transcriptPath = path.join(sessions, `${sourceSessionId}.jsonl`);
    const cwd = "/tmp/pi-history";
    fs.writeFileSync(
      transcriptPath,
      line({ type: "session", version: 3, id: sourceSessionId, cwd })
    );
    const historicalLines = appendLargeValidPrefix(transcriptPath);
    let artifact: Record<string, unknown> | null = null;
    let ensuredLiveStartLine: unknown;
    const client = {
      async lookupConversationSourceArtifact() {
        throw new MemoryApiError("not found", { status: 404 });
      },
      async ensureConversationSourceArtifact(input: Record<string, unknown>) {
        ensuredLiveStartLine = input.liveStartLine;
        artifact = {
          id: randomUUID(),
          sessionId: randomUUID(),
          providerCursorOffset: 0,
          providerCursorLine: 0,
          sourceFingerprint: input.sourceFingerprint
        };
        return { artifact };
      },
      async appendConversationSourceSegment(
        artifactId: string,
        input: Record<string, unknown>
      ) {
        artifact = {
          ...artifact,
          id: artifactId,
          providerCursorOffset: input.sourceEndOffset,
          providerCursorLine: input.sourceEndLine
        };
        return { artifact };
      }
    } as unknown as MemoryApiClient;

    const registered = await registerPiHistoricalTranscriptSource(
      client,
      { sourceSessionId, transcriptPath, cwd },
      {
        KOED_HOME: path.join(root, "koed"),
        PI_CODING_AGENT_SESSION_DIR: sessions
      }
    );

    expect(ensuredLiveStartLine).toBe(historicalLines + 1);
    expect(registered.registrationFrontierOffset).toBe(
      fs.statSync(transcriptPath).size
    );
  });
});

describe("Pi automatic historical policy ordering", () => {
  it("persists an earlier live artifact frontier in the frozen selection", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-pi-history-"));
    temporaryDirectories.push(root);
    const sessions = path.join(root, "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const sourceSessionId = randomUUID();
    const transcriptPath = path.join(sessions, `${sourceSessionId}.jsonl`);
    const cwd = "/tmp/pi-history";
    fs.writeFileSync(
      transcriptPath,
      [
        line({ type: "session", version: 3, id: sourceSessionId, cwd }),
        ...Array.from({ length: 10 }, (_, index) =>
          line({
            type: "message",
            id: `activation-${index}`,
            timestamp: `2026-08-17T00:00:${String(index).padStart(2, "0")}.000Z`,
            message: { role: "user", content: "x".repeat(300) }
          })
        )
      ].join("")
    );
    const activationFrontier = fs.statSync(transcriptPath).size;
    fs.appendFileSync(
      transcriptPath,
      line({
        type: "message",
        id: "advanced-before-discovery",
        timestamp: "2026-08-17T00:01:00.000Z",
        message: { role: "user", content: "later" }
      })
    );
    const discoveryFrontier = fs.statSync(transcriptPath).size;
    let artifact: Record<string, unknown> = {
      id: randomUUID(),
      sessionId: randomUUID(),
      providerCursorOffset: 0,
      providerCursorLine: 0,
      liveStartOffset: activationFrontier,
      liveStartLine: 11,
      sourceFingerprint: piSourceFingerprint(
        sourceSessionId,
        fs.realpathSync(transcriptPath)
      )
    };
    const client = {
      effectiveCapturePolicy: vi.fn(async () => ({
        policy: {
          visibility: "personal",
          captureState: "enabled",
          paused: false
        }
      })),
      historicalImportAdmission: vi.fn(async () => ({ admitted: true })),
      lookupConversationSourceArtifact: vi.fn(async () => ({ artifact })),
      appendConversationSourceSegment: vi.fn(
        async (artifactId: string, input: Record<string, unknown>) => {
          artifact = {
            ...artifact,
            id: artifactId,
            providerCursorOffset: input.sourceEndOffset,
            providerCursorLine: input.sourceEndLine
          };
          return { artifact };
        }
      )
    } as unknown as MemoryApiClient;
    const adapter = createPiHistoricalProviderAdapter({
      client,
      env: {
        KOED_HOME: path.join(root, "koed"),
        PI_CODING_AGENT_SESSION_DIR: sessions,
        MEMORY_HISTORICAL_IMPORT_JOURNAL_BATCH_BYTES: "1024"
      }
    });
    const candidate = {
      sourceSessionId,
      transcriptPath: fs.realpathSync(transcriptPath),
      cwd,
      latestActivityAt: "2026-08-17T00:01:00.000Z",
      frontierOffset: discoveryFrontier,
      frontierLine: 12
    };
    const selection = adapter.selectCandidates(
      [candidate],
      new Date("2026-08-17T12:00:00.000Z")
    )[0]!;

    const result = await adapter.processNextBatch({ candidate, selection });

    expect(result).toMatchObject({
      state: "progress",
      selection: {
        artifactId: artifact.id,
        frontierOffset: activationFrontier,
        frontierLine: 11
      }
    });
    expect(Number(artifact.providerCursorOffset)).toBeLessThan(
      activationFrontier
    );
  });

  it("does not register or upload an artifact while Capture Pause is active", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-pi-history-"));
    temporaryDirectories.push(root);
    const sessions = path.join(root, "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const sourceSessionId = randomUUID();
    const transcriptPath = path.join(sessions, `${sourceSessionId}.jsonl`);
    const cwd = "/tmp/pi-history";
    fs.writeFileSync(
      transcriptPath,
      line({ type: "session", version: 3, id: sourceSessionId, cwd })
    );
    const lookupConversationSourceArtifact = vi.fn();
    const historicalImportAdmission = vi.fn();
    const client = {
      effectiveCapturePolicy: vi.fn(async () => ({
        policy: {
          visibility: "personal",
          captureState: "enabled",
          paused: true
        }
      })),
      historicalImportAdmission,
      lookupConversationSourceArtifact
    } as unknown as MemoryApiClient;
    const adapter = createPiHistoricalProviderAdapter({
      client,
      env: {
        KOED_HOME: path.join(root, "koed"),
        PI_CODING_AGENT_SESSION_DIR: sessions
      }
    });
    const frontierOffset = fs.statSync(transcriptPath).size;

    await expect(
      adapter.processNextBatch({
        candidate: {
          sourceSessionId,
          transcriptPath,
          cwd,
          latestActivityAt: "2026-08-17T00:00:00.000Z",
          frontierOffset,
          frontierLine: 1
        },
        selection: {
          aiClient: "pi",
          candidateId: sourceSessionId,
          frontierOffset,
          frontierLine: 1,
          latestActivityAt: "2026-08-17T00:00:00.000Z",
          adapterState: { projectId: cwd }
        }
      })
    ).resolves.toMatchObject({ state: "waiting" });

    expect(historicalImportAdmission).not.toHaveBeenCalled();
    expect(lookupConversationSourceArtifact).not.toHaveBeenCalled();
  });
});

describe("Pi bounded historical record representation", () => {
  const sourceFor = (bytes: Buffer) => ({
    id: randomUUID(),
    runId: randomUUID(),
    artifactId: randomUUID(),
    sessionId: randomUUID(),
    sourceSessionId: randomUUID(),
    sourceFingerprint: "a".repeat(64),
    historicalCursorOffset: 0,
    historicalCursorLine: 0,
    registrationFrontierOffset: bytes.length,
    state: "importing"
  });

  const clientFor = (source: ReturnType<typeof sourceFor>, bytes: Buffer) => {
    const batches: Array<Record<string, unknown>> = [];
    const client = {
      listConversationSourceSegments: vi.fn(async () => ({
        segments: [
          {
            id: "segment-0",
            segmentIndex: 0,
            sourceStartOffset: 0,
            sourceEndOffset: bytes.length,
            plaintextDigest: "b".repeat(64)
          }
        ]
      })),
      getConversationSourceSegmentContent: vi.fn(async () => ({
        bytesBase64: bytes.toString("base64")
      })),
      ingestHistoricalImportBatch: vi.fn(
        async (_sourceId: string, batch: Record<string, unknown>) => {
          batches.push(batch);
          return { source };
        }
      )
    } as unknown as MemoryApiClient;
    return { batches, client };
  };

  const messageRecord = (id: string, text: string): string =>
    line({
      type: "message",
      id,
      timestamp: "2026-08-17T00:00:00.000Z",
      message: { role: "user", content: text }
    });

  it.each([
    { saved: true, missing: false },
    { saved: false, missing: false },
    { saved: true, missing: true },
    { saved: false, missing: true }
  ])(
    "resumes the registered journal after a Pi transcript moves (%j)",
    async ({ saved, missing }) => {
      const prefix = messageRecord("prior", "Already imported");
      const bytes = Buffer.from(
        prefix + messageRecord("original", "Saved message")
      );
      const source = {
        ...sourceFor(bytes),
        historicalCursorOffset: Buffer.byteLength(prefix),
        historicalCursorLine: 1
      };
      const original = {
        sourceSessionId: source.sourceSessionId,
        transcriptPath: "/fixtures/original.jsonl",
        cwd: "/fixtures",
        latestActivityAt: "2026-08-17T00:00:00.000Z",
        frontierOffset: bytes.length,
        frontierLine: saved ? 2 : -1
      };
      source.sourceFingerprint = piSourceFingerprint(
        source.sourceSessionId,
        original.transcriptPath
      );
      const { client, batches } = clientFor(source, bytes);
      const effectiveCapturePolicy = vi.fn(async () => ({
        policy: { visibility: "personal", captureState: "enabled" }
      }));
      const transitionHistoricalImportSource = vi.fn(async () => {
        source.state = "completed";
        return { source };
      });
      Object.assign(client, {
        transitionHistoricalImportSource,
        effectiveCapturePolicy,
        historicalImportAdmission: async () => ({ admitted: true }),
        lookupConversationSourceArtifact: async () => ({
          artifact: {
            id: source.artifactId,
            sourceFingerprint: source.sourceFingerprint
          }
        }),
        lookupHistoricalImportSource: async () => ({ source })
      });
      const adapter = createPiHistoricalProviderAdapter({ client, env: {} });
      const [selection] = adapter.selectCandidates(
        [original],
        new Date("2026-08-18")
      );
      const result = await adapter.processNextBatch({
        ...(missing
          ? {}
          : {
              candidate: { ...original, transcriptPath: "/fixtures/copy.jsonl" }
            }),
        selection: {
          ...selection!,
          ...(saved ? { artifactId: source.artifactId } : {})
        },
        runId: source.runId
      });
      expect(result).toMatchObject({
        state: "progress",
        runId: source.runId,
        selection: { artifactId: source.artifactId }
      });
      expect(effectiveCapturePolicy).toHaveBeenCalledWith({
        sessionId: source.sessionId,
        threadId: source.sourceSessionId
      });
      expect(batches).toHaveLength(1);
      expect(batches[0]).toMatchObject({
        expectedSourceOffset: Buffer.byteLength(prefix),
        sourceOffset: bytes.length,
        sourceLine: 2
      });
      source.historicalCursorOffset = bytes.length;
      source.historicalCursorLine = 2;
      const restart = createPiHistoricalProviderAdapter({ client, env: {} });
      const resume = () =>
        restart.processNextBatch({
          selection: result.selection,
          runId: source.runId
        });
      await expect(resume()).resolves.toMatchObject({ state: "completed" });
      await expect(resume()).resolves.toMatchObject({ state: "completed" });
      expect(transitionHistoricalImportSource).toHaveBeenCalledTimes(1);
      expect(transitionHistoricalImportSource).toHaveBeenCalledWith(source.id, {
        expectedState: "importing",
        state: "completed"
      });
      expect(batches).toHaveLength(1);
    }
  );

  it.each([true, false])(
    "skips an existing Pi source with a saved partial record (artifact ID saved: %s)",
    async (artifactIdSaved) => {
      const koedHome = fs.mkdtempSync(
        path.join(os.tmpdir(), "koed-pi-resume-")
      );
      temporaryDirectories.push(koedHome);
      const firstSessionId = randomUUID();
      const firstRecord =
        line({
          type: "session",
          version: 3,
          id: firstSessionId,
          cwd: `/tmp/${firstSessionId}`
        }) + messageRecord("first", "Saved prefix");
      const initialCursor = artifactIdSaved
        ? Buffer.byteLength(firstRecord)
        : 0;
      const badBytes = Buffer.from(
        firstRecord + messageRecord("cut", "Was missing a newline")
      );
      const nextBytes = Buffer.from(messageRecord("next", "Next conversation"));
      const first = {
        ...sourceFor(badBytes),
        sourceSessionId: firstSessionId,
        historicalCursorOffset: initialCursor,
        historicalCursorLine: artifactIdSaved ? 2 : 0,
        registrationFrontierOffset: badBytes.length - 1,
        state: artifactIdSaved ? "importing" : "discovered",
        failureReason: null as string | null
      };
      const next = {
        ...sourceFor(nextBytes),
        runId: first.runId,
        failureReason: null as string | null
      };
      const sources = [first, next];
      const journals = new Map<string, Buffer>([
        [first.artifactId, badBytes],
        [next.artifactId, nextBytes]
      ]);
      const candidateFor = (
        source: typeof first,
        latestActivityAt: string
      ) => ({
        sourceSessionId: source.sourceSessionId,
        transcriptPath: path.join(koedHome, `${source.sourceSessionId}.jsonl`),
        cwd: `/tmp/${source.sourceSessionId}`,
        latestActivityAt,
        frontierOffset: journals.get(source.artifactId)!.length,
        frontierLine: 1
      });
      const candidates = [
        candidateFor(first, "2026-08-17T00:00:00.000Z"),
        candidateFor(next, "2026-08-16T00:00:00.000Z")
      ];
      fs.writeFileSync(candidates[0]!.transcriptPath, badBytes);
      const selections = sources.map((source, index) => ({
        aiClient: "pi",
        candidateId: source.sourceSessionId,
        ...(index > 0 || artifactIdSaved
          ? { artifactId: source.artifactId }
          : {}),
        frontierOffset: source.registrationFrontierOffset,
        frontierLine: index === 0 ? 3 : 1,
        latestActivityAt: candidates[index]!.latestActivityAt
      }));
      const stateDir = path.join(koedHome, "state");
      fs.mkdirSync(stateDir);
      fs.writeFileSync(
        path.join(stateDir, "pi-historical-ingestion.json"),
        JSON.stringify({
          version: 1,
          runId: first.runId,
          selectionFrozen: true,
          runCompleted: false,
          selections
        })
      );
      const client = {
        effectiveCapturePolicy: async () => ({
          policy: { visibility: "personal", captureState: "enabled" }
        }),
        historicalImportAdmission: async () => ({ admitted: true }),
        lookupConversationSourceArtifact: async () => ({
          artifact: {
            id: first.artifactId,
            liveStartOffset: first.registrationFrontierOffset,
            providerCursorOffset: badBytes.length,
            liveStartLine: 3,
            providerCursorLine: 3
          }
        }),
        lookupHistoricalImportSource: async (artifactId: string) => ({
          source: sources.find((source) => source.artifactId === artifactId)
        }),
        listConversationSourceSegments: async (artifactId: string) => ({
          segments: [
            {
              id: artifactId,
              segmentIndex: 0,
              sourceStartOffset: 0,
              sourceEndOffset: journals.get(artifactId)!.length,
              plaintextDigest: "a".repeat(64)
            }
          ]
        }),
        getConversationSourceSegmentContent: async (artifactId: string) => ({
          bytesBase64: journals.get(artifactId)!.toString("base64")
        }),
        ingestHistoricalImportBatch: vi.fn(
          async (sourceId: string, input: { sourceOffset: number }) => {
            const source = sources.find((source) => source.id === sourceId)!;
            source.historicalCursorOffset = input.sourceOffset;
            return { source };
          }
        ),
        transitionHistoricalImportSource: vi.fn(
          async (
            sourceId: string,
            input: {
              expectedState: string;
              state: string;
              failureReason?: string;
            }
          ) => {
            const source = sources.find((source) => source.id === sourceId)!;
            expect(source.state).toBe(input.expectedState);
            source.state = input.state;
            source.failureReason = input.failureReason ?? null;
            return { source };
          }
        ),
        transitionHistoricalImportRun: vi.fn(async () => {
          if (
            sources.some(
              ({ state }) => state !== "skipped" && state !== "completed"
            )
          ) {
            throw new MemoryApiError("Historical import completion pending", {
              status: 409,
              payload: { code: "historical_import_completion_pending" }
            });
          }
          return { run: { state: "completed" } };
        })
      };
      const coordinator = startHistoricalIngestionCoordinator({
        adapter: createPiHistoricalProviderAdapter({
          client: client as unknown as MemoryApiClient,
          env: { KOED_HOME: koedHome, PI_CODING_AGENT_SESSION_DIR: koedHome }
        }),
        koedHome,
        retryMs: 10
      });
      try {
        coordinator.offerCandidates(candidates);
        await vi.waitFor(() =>
          expect(coordinator.snapshot().runCompleted).toBe(true)
        );
        expect(first.failureReason).toBe("pi_historical_frontier_unterminated");
        expect(first.state).toBe("skipped");
        expect(first.historicalCursorOffset).toBe(initialCursor);
        expect(coordinator.selectionFor(firstSessionId)).toMatchObject({
          artifactId: first.artifactId,
          terminalState: "skipped"
        });
        expect(
          client.transitionHistoricalImportRun
        ).toHaveBeenCalledExactlyOnceWith(first.runId, {
          expectedState: "importing",
          state: "completed"
        });
        await expect(
          client.transitionHistoricalImportRun.mock.results[0]?.value
        ).resolves.toEqual({ run: { state: "completed" } });
        expect(
          client.ingestHistoricalImportBatch.mock.calls.map(([id]) => id)
        ).toEqual([next.id]);
      } finally {
        await coordinator.stop();
      }
    }
  );

  it("uses transport chunks for a record above the configured batch target and continues", async () => {
    const firstRecord = messageRecord("large", "x".repeat(1_100_000));
    const bytes = Buffer.from(
      `${firstRecord}${messageRecord("later", "valid later record")}`
    );
    const source = sourceFor(bytes);
    const { batches, client } = clientFor(source, bytes);

    await expect(
      importNextPiHistoricalBatch(client, source, {
        maxRows: 100,
        maxBytes: 1_000_000
      })
    ).resolves.toBe(true);
    const first = batches[0]!;
    const firstItems = first.items as Array<Record<string, unknown>>;
    expect(firstItems.length).toBeGreaterThan(1);
    expect(firstItems.every((item) => item.logicalSourceId)).toBe(true);
    expect(first.skippedRecordCount).toBeUndefined();

    await expect(
      importNextPiHistoricalBatch(
        client,
        {
          ...source,
          historicalCursorOffset: first.sourceOffset as number,
          historicalCursorLine: first.sourceLine as number,
          historicalCursorParserState: first.parserState as Record<
            string,
            unknown
          >
        },
        { maxRows: 100, maxBytes: 1_000_000 }
      )
    ).resolves.toBe(true);
    expect(batches[1]?.items).toEqual([
      expect.objectContaining({ rawText: "valid later record" })
    ]);
  });

  it("commits a record above the hard payload ceiling by journal range and continues", async () => {
    const firstRecord = messageRecord("too-large", "x".repeat(4_100_000));
    const bytes = Buffer.from(
      `${firstRecord}${messageRecord("later", "valid after the large record")}`
    );
    const source = sourceFor(bytes);
    const { batches, client } = clientFor(source, bytes);

    await expect(
      importNextPiHistoricalBatch(client, source, {
        maxRows: 100,
        maxBytes: 1_000_000
      })
    ).resolves.toBe(true);
    // The record travels as a range of the stored journal, never as items.
    expect(batches).toEqual([
      {
        kind: "journal_range",
        expectedSourceOffset: 0,
        sourceOffset: Buffer.byteLength(firstRecord),
        segmentIndex: 0,
        lastVerifiedDigest: "b".repeat(64)
      }
    ]);

    await importNextPiHistoricalBatch(
      client,
      {
        ...source,
        historicalCursorOffset: Buffer.byteLength(firstRecord),
        historicalCursorLine: 1
      },
      { maxRows: 100, maxBytes: 1_000_000 }
    );
    expect(batches[1]?.items).toEqual([
      expect.objectContaining({ rawText: "valid after the large record" })
    ]);
  });

  it("falls back to an auditable gap when the API cannot import the journal range", async () => {
    const firstRecord = messageRecord("too-large", "x".repeat(4_100_000));
    const bytes = Buffer.from(
      `${firstRecord}${messageRecord("later", "valid after gap")}`
    );
    const source = sourceFor(bytes);
    const { batches, client } = clientFor(source, bytes);
    vi.mocked(client.ingestHistoricalImportBatch).mockRejectedValueOnce(
      new MemoryApiError("Journal range does not hold importable records", {
        status: 422,
        payload: { code: "historical_import_journal_range_invalid" }
      })
    );

    await importNextPiHistoricalBatch(client, source, {
      maxRows: 100,
      maxBytes: 1_000_000
    });
    expect(client.ingestHistoricalImportBatch).toHaveBeenCalledTimes(2);
    const gap = batches[0]!;
    expect(gap).toMatchObject({ skippedRecordCount: 1 });
    const gapItems = gap.items as Array<Record<string, unknown>>;
    expect(gapItems).toHaveLength(1);
    expect(gapItems[0]).toMatchObject({
      sourceRecordType: "historical_gap",
      sourceEventType: "record_skipped",
      projectionStatus: "raw_only",
      rawJson: {
        reason: "pi_historical_record_exceeds_product_ceiling"
      }
    });

    await importNextPiHistoricalBatch(
      client,
      {
        ...source,
        historicalCursorOffset: gap.sourceOffset as number,
        historicalCursorLine: gap.sourceLine as number,
        historicalCursorParserState: gap.parserState as Record<string, unknown>
      },
      { maxRows: 100, maxBytes: 1_000_000 }
    );
    expect(batches[1]?.items).toEqual([
      expect.objectContaining({ rawText: "valid after gap" })
    ]);
  });

  it("builds a journal range into the whole items an item batch would chunk", async () => {
    const identity = {
      sessionId: randomUUID(),
      sourceSessionId: randomUUID(),
      sourceFingerprint: "a".repeat(64)
    };
    const rangeFor = (record: string) =>
      buildPiHistoricalJournalRange({
        ...identity,
        bytes: Buffer.from(record),
        absoluteStartOffset: 0,
        lineIndexOffset: 0
      });

    // A record small enough to send: the range holds the very same items.
    const small = messageRecord("small", "fits an item batch");
    const source = { ...sourceFor(Buffer.from(small)), ...identity };
    const { batches, client } = clientFor(source, Buffer.from(small));
    await importNextPiHistoricalBatch(client, source, {
      maxRows: 100,
      maxBytes: 1_000_000
    });
    const smallRange = rangeFor(small);
    expect(JSON.parse(JSON.stringify(smallRange.items))).toEqual(
      JSON.parse(JSON.stringify(batches[0]!.items))
    );
    expect(smallRange.sourceLine).toBe(batches[0]!.sourceLine);
    expect(smallRange.parserState).toEqual(batches[0]!.parserState);

    // A record past the transport envelope: one whole item, no chunks.
    const large = rangeFor(messageRecord("large", "x".repeat(4_100_000)));
    expect(large.items).toHaveLength(1);
    expect(large.items[0]?.rawText).toHaveLength(4_100_000);
    expect(large.items[0]?.transportChunkCount).toBeUndefined();
  });
});
