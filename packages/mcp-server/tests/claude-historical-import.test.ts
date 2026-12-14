import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MemoryApiError, type MemoryApiClient } from "../src/index.js";
import {
  createClaudeHistoricalProviderAdapter,
  importClaudeHistoricalSource,
  importSelectedClaudeHistory
} from "../src/claude-historical-import.js";
import { parseClaudeHistoricalImportBytes } from "../src/claude-transcript-parser.js";
import { startHistoricalIngestionCoordinator } from "../src/historical-ingestion-coordinator.js";

const watcherMocks = vi.hoisted(() => ({
  discover: vi.fn(),
  register: vi.fn()
}));

vi.mock("../src/claude-transcript-watcher.js", () => ({
  discoverClaudeHistoricalTranscriptSignals: watcherMocks.discover,
  registerClaudeHistoricalTranscriptSources: watcherMocks.register
}));

describe("Claude historical import", () => {
  it("settles unfinished main and auxiliary sources when Capture Policy excludes the Conversation", async () => {
    const candidate = {
      sourceSessionId: randomUUID(),
      transcriptPath: "/fixtures/claude.jsonl",
      cwd: "/fixtures",
      latestActivityAt: "2026-08-15T00:00:00.000Z",
      frontierOffset: 100,
      frontierLine: 1,
      components: ["main", "subagent.abc"].map((componentId) => ({
        componentId,
        componentRole:
          componentId === "main"
            ? ("primary" as const)
            : ("auxiliary" as const),
        parentComponentId: componentId === "main" ? null : "main",
        transcriptPath: "/fixtures/" + componentId + ".jsonl",
        frontierOffset: 100,
        frontierLine: 1
      }))
    };
    const transitionHistoricalImportSource =
      vi.fn<MemoryApiClient["transitionHistoricalImportSource"]>();
    const historicalImportAdmission = vi.fn();
    const client = {
      effectiveCapturePolicy: async () => ({
        policy: { visibility: "personal", captureState: "disabled" }
      }),
      historicalImportAdmission,
      lookupConversationSourceArtifact: async ({
        sourceComponentId
      }: {
        sourceComponentId: string;
      }) => {
        if (
          sourceComponentId === "main" ||
          sourceComponentId === "history.subagent.abc"
        ) {
          return { artifact: { id: sourceComponentId } };
        }
        throw new MemoryApiError("not found", { status: 404 });
      },
      lookupHistoricalImportSource: async (artifactId: string) => ({
        source: {
          id: artifactId,
          runId: "existing-run",
          state: "importing",
          rawIngestedRecordCount: artifactId === "main" ? 3 : 0
        }
      }),
      transitionHistoricalImportSource
    } as unknown as MemoryApiClient;
    const adapter = createClaudeHistoricalProviderAdapter({ client, env: {} });
    const selection = adapter.selectCandidates(
      [candidate],
      new Date("2026-08-16")
    )[0]!;
    await expect(
      adapter.processNextBatch({ candidate, selection })
    ).resolves.toMatchObject({
      state: "skipped",
      runId: "existing-run",
      partial: true,
      diagnosticCode: "historical_capture_policy_excluded"
    });
    expect(
      transitionHistoricalImportSource.mock.calls.map(([id, change]) => [
        id,
        change.state
      ])
    ).toEqual([
      ["main", "failed"],
      ["main", "skipped"],
      ["history.subagent.abc", "failed"],
      ["history.subagent.abc", "skipped"]
    ]);
    expect(historicalImportAdmission).not.toHaveBeenCalled();
  });

  it("skips a later artifact boundary and continues with the next Conversation", async () => {
    const koedHome = await mkdtemp(
      path.join(tmpdir(), "koed-claude-conflict-")
    );
    const now = new Date("2026-08-17T12:00:00.000Z");
    const candidates = ["conflict", "next"].map((sourceSessionId, index) => ({
      sourceSessionId,
      transcriptPath: `/private/${sourceSessionId}.jsonl`,
      cwd: "/work/project",
      latestActivityAt: new Date(now.getTime() - index * 1000).toISOString(),
      frontierOffset: 100,
      frontierLine: 1
    }));
    watcherMocks.discover
      .mockResolvedValueOnce([candidates[0]])
      .mockResolvedValueOnce([candidates[1]]);
    watcherMocks.register
      .mockResolvedValueOnce([
        {
          id: "conflict-artifact",
          sourceComponentId: "main",
          providerCursorOffset: 200,
          registrationFrontierOffset: 200,
          registrationFailureReason: "claude_historical_frontier_conflict"
        }
      ])
      .mockResolvedValueOnce([
        {
          id: "next-artifact",
          sourceComponentId: "main",
          providerCursorOffset: 100,
          registrationFrontierOffset: 100
        }
      ]);
    const client = {
      effectiveCapturePolicy: async () => ({
        policy: {
          visibility: "personal",
          captureState: "enabled",
          paused: false
        }
      }),
      historicalImportAdmission: async () => ({ admitted: true }),
      lookupHistoricalImportSource: async (artifactId: string) => {
        if (artifactId === "conflict-artifact")
          throw new MemoryApiError("not found", { status: 404 });
        return {
          source: { id: "next-source", runId: "run", state: "completed" }
        };
      },
      transitionHistoricalImportRun: async () => ({ run: { id: "run" } }),
      lookupConversationSourceArtifact: vi.fn(
        async ({ externalSessionId }: { externalSessionId: string }) => {
          if (externalSessionId === "next")
            throw new MemoryApiError("not found", { status: 404 });
          return {
            artifact: {
              id: "conflict-artifact",
              liveStartOffset: 200,
              liveStartLine: 2
            }
          };
        }
      )
    } as unknown as MemoryApiClient;
    const onError = vi.fn();
    const adapter = createClaudeHistoricalProviderAdapter({ client, env: {} });
    const coordinator = startHistoricalIngestionCoordinator({
      adapter: { ...adapter, discoverCandidates: undefined },
      koedHome,
      now: () => now,
      retryMs: 60_000,
      onError
    });
    try {
      coordinator.offerCandidates(candidates);
      await vi.waitFor(() =>
        expect(watcherMocks.register).toHaveBeenCalledWith(
          client,
          expect.objectContaining({ sourceSessionId: "next" }),
          expect.anything(),
          expect.anything()
        )
      );
      expect(coordinator.selectionFor("conflict")?.terminalState).toBe(
        "skipped"
      );
      expect(coordinator.selectionFor("next")?.terminalState).toBe("completed");
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        "claude_historical_frontier_conflict"
      );
    } finally {
      await coordinator.stop();
      await rm(koedHome, { recursive: true, force: true });
      watcherMocks.register.mockClear();
    }
  });

  it("uses the frozen component frontier and yields while journaling is incomplete", async () => {
    const sourceSessionId = randomUUID();
    const artifactId = randomUUID();
    watcherMocks.discover.mockResolvedValueOnce([
      { sourceSessionId, cwd: "/work/project" }
    ]);
    watcherMocks.register.mockResolvedValueOnce([
      {
        id: artifactId,
        sourceComponentId: "main",
        providerCursorOffset: 1_024,
        registrationFrontierOffset: 2_048
      }
    ]);
    const client = {
      effectiveCapturePolicy: vi.fn(async () => ({
        policy: {
          visibility: "personal",
          captureState: "enabled",
          paused: false
        }
      })),
      historicalImportAdmission: vi.fn(async () => ({ admitted: true })),
      lookupConversationSourceArtifact: vi.fn(async () => {
        throw new MemoryApiError("not found", { status: 404 });
      }),
      lookupHistoricalImportSource: vi.fn(),
      createHistoricalImportRun: vi.fn(),
      createHistoricalImportSource: vi.fn()
    } as unknown as MemoryApiClient;
    const adapter = createClaudeHistoricalProviderAdapter({
      client,
      env: { MEMORY_HISTORICAL_IMPORT_JOURNAL_BATCH_BYTES: "1024" }
    });
    const candidate = {
      sourceSessionId,
      transcriptPath: `/private/${sourceSessionId}.jsonl`,
      cwd: "/work/project",
      latestActivityAt: "2026-08-17T00:00:00.000Z",
      frontierOffset: 2_048,
      frontierLine: 2,
      components: [
        {
          componentId: "main",
          componentRole: "primary" as const,
          parentComponentId: null,
          transcriptPath: `/private/${sourceSessionId}.jsonl`,
          frontierOffset: 2_048,
          frontierLine: 2
        }
      ]
    };
    const selection = adapter.selectCandidates(
      [candidate],
      new Date("2026-08-17T12:00:00.000Z")
    )[0]!;

    await expect(
      adapter.processNextBatch({ candidate, selection })
    ).resolves.toMatchObject({ state: "progress", selection });

    expect(watcherMocks.register).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ sourceSessionId }),
      expect.any(Object),
      {
        components: [
          {
            componentId: "main",
            componentRole: "primary",
            parentComponentId: null,
            frontierOffset: 2_048,
            frontierLine: 2
          }
        ],
        maxBytesPerPass: 1_024
      }
    );
    expect(client.lookupHistoricalImportSource).not.toHaveBeenCalled();
    expect(client.createHistoricalImportSource).not.toHaveBeenCalled();
  });

  it("rehydrates legacy auxiliary frontiers from existing artifacts", async () => {
    const sourceSessionId = randomUUID();
    watcherMocks.discover.mockResolvedValueOnce([
      { sourceSessionId, cwd: "/work/project" }
    ]);
    watcherMocks.register.mockResolvedValueOnce([
      {
        id: randomUUID(),
        sourceComponentId: "main",
        providerCursorOffset: 0,
        registrationFrontierOffset: 100
      }
    ]);
    const client = {
      effectiveCapturePolicy: vi.fn(async () => ({
        policy: {
          visibility: "personal",
          captureState: "enabled",
          paused: false
        }
      })),
      historicalImportAdmission: vi.fn(async () => ({ admitted: true })),
      lookupConversationSourceArtifact: vi.fn(
        async (query: { sourceComponentId?: string }) => {
          if (query.sourceComponentId === "main") {
            throw new MemoryApiError("not found", { status: 404 });
          }
          return {
            artifact: {
              id: randomUUID(),
              sessionId: randomUUID(),
              providerCursorOffset: 1_500,
              providerCursorLine: 3,
              journalStartOffset: 0,
              liveStartOffset: 1_500,
              liveStartLine: 3
            }
          };
        }
      ),
      lookupHistoricalImportSource: vi.fn()
    } as unknown as MemoryApiClient;
    const adapter = createClaudeHistoricalProviderAdapter({ client, env: {} });
    const candidate = {
      sourceSessionId,
      transcriptPath: `/private/${sourceSessionId}.jsonl`,
      cwd: "/work/project",
      latestActivityAt: "2026-08-17T00:00:00.000Z",
      frontierOffset: 100,
      frontierLine: 1,
      components: [
        {
          componentId: "main",
          componentRole: "primary" as const,
          parentComponentId: null,
          transcriptPath: `/private/${sourceSessionId}.jsonl`,
          frontierOffset: 200,
          frontierLine: 2
        },
        {
          componentId: "subagent.legacy",
          componentRole: "auxiliary" as const,
          parentComponentId: "main",
          transcriptPath: "/private/subagent-legacy.jsonl",
          frontierOffset: 2_000,
          frontierLine: 4
        }
      ]
    };
    const selection = {
      aiClient: "claude",
      candidateId: sourceSessionId,
      frontierOffset: 100,
      frontierLine: 1,
      latestActivityAt: candidate.latestActivityAt,
      adapterState: { projectId: candidate.cwd }
    };

    const result = await adapter.processNextBatch({ candidate, selection });

    expect(result.selection.adapterState?.componentFrontiers).toEqual([
      {
        componentId: "main",
        componentRole: "primary",
        parentComponentId: null,
        frontierOffset: 100,
        frontierLine: 1
      },
      {
        componentId: "subagent.legacy",
        componentRole: "auxiliary",
        parentComponentId: "main",
        frontierOffset: 1_500,
        frontierLine: 3
      }
    ]);
    expect(watcherMocks.register).toHaveBeenCalledWith(
      client,
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({
        components: result.selection.adapterState?.componentFrontiers
      })
    );
  });

  it("narrows a frozen selection to an earlier live artifact frontier", async () => {
    const sourceSessionId = randomUUID();
    watcherMocks.discover.mockResolvedValueOnce([
      { sourceSessionId, cwd: "/work/project" }
    ]);
    watcherMocks.register.mockResolvedValueOnce([
      {
        id: randomUUID(),
        sourceComponentId: "main",
        providerCursorOffset: 1_024,
        registrationFrontierOffset: 1_500
      }
    ]);
    const client = {
      effectiveCapturePolicy: vi.fn(async () => ({
        policy: {
          visibility: "personal",
          captureState: "enabled",
          paused: false
        }
      })),
      historicalImportAdmission: vi.fn(async () => ({ admitted: true })),
      lookupConversationSourceArtifact: vi.fn(async () => ({
        artifact: {
          id: randomUUID(),
          sessionId: randomUUID(),
          providerCursorOffset: 2_000,
          providerCursorLine: 2,
          journalStartOffset: 0,
          liveStartOffset: 1_500,
          liveStartLine: 1
        }
      })),
      lookupHistoricalImportSource: vi.fn()
    } as unknown as MemoryApiClient;
    const adapter = createClaudeHistoricalProviderAdapter({ client, env: {} });
    const candidate = {
      sourceSessionId,
      transcriptPath: `/private/${sourceSessionId}.jsonl`,
      cwd: "/work/project",
      latestActivityAt: "2026-08-17T00:00:00.000Z",
      frontierOffset: 2_000,
      frontierLine: 2,
      components: [
        {
          componentId: "main",
          componentRole: "primary" as const,
          parentComponentId: null,
          transcriptPath: `/private/${sourceSessionId}.jsonl`,
          frontierOffset: 2_000,
          frontierLine: 2
        }
      ]
    };
    const selection = adapter.selectCandidates(
      [candidate],
      new Date("2026-08-17T12:00:00.000Z")
    )[0]!;

    const result = await adapter.processNextBatch({ candidate, selection });

    expect(result.selection).toMatchObject({
      frontierOffset: 1_500,
      frontierLine: 1,
      adapterState: {
        componentFrontiers: [
          expect.objectContaining({
            componentId: "main",
            frontierOffset: 1_500,
            frontierLine: 1
          })
        ]
      }
    });
    expect(watcherMocks.register).toHaveBeenCalledWith(
      client,
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({
        components: [
          expect.objectContaining({
            componentId: "main",
            frontierOffset: 1_500,
            frontierLine: 1
          })
        ]
      })
    );
  });

  it("resumes an existing artifact source without creating duplicate state", async () => {
    const artifactId = randomUUID();
    const sourceId = randomUUID();
    const runId = randomUUID();
    watcherMocks.discover.mockResolvedValueOnce([
      { externalSessionId: "claude-session", cwd: "/work/project" }
    ]);
    watcherMocks.register.mockResolvedValueOnce([
      { id: artifactId, sourceComponentId: "main" }
    ]);
    const client = {
      lookupHistoricalImportSource: vi.fn(async () => ({
        source: {
          id: sourceId,
          runId,
          artifactId,
          sessionId: randomUUID(),
          sourceSessionId: "claude-session",
          sourceFingerprint: "b".repeat(64),
          historicalCursorOffset: 100,
          historicalCursorLine: 2,
          registrationFrontierOffset: 100,
          state: "importing"
        }
      })),
      createHistoricalImportRun: vi.fn(),
      createHistoricalImportSource: vi.fn(),
      listConversationSourceSegments: vi.fn(),
      transitionHistoricalImportSource: vi.fn(async () => ({ source: {} }))
    } as unknown as MemoryApiClient;

    await expect(
      importSelectedClaudeHistory({
        client,
        sourceSessionIds: ["claude-session"]
      })
    ).resolves.toMatchObject({
      runId,
      runIds: [runId],
      sources: [
        {
          sourceId,
          sourceComponentId: "main",
          resumed: true,
          batchCount: 0,
          itemCount: 0
        }
      ]
    });
    expect(client.createHistoricalImportRun).not.toHaveBeenCalled();
    expect(client.createHistoricalImportSource).not.toHaveBeenCalled();
    expect(client.listConversationSourceSegments).not.toHaveBeenCalled();
  });

  it.each([
    [
      "historical_import_completion_pending",
      { completed: false, completionPending: true, diagnosticCodes: [] }
    ],
    [
      "historical_import_state_conflict",
      {
        completed: false,
        completionPending: true,
        diagnosticCodes: ["historical_import_state_conflict"]
      }
    ],
    [
      "historical_import_transition_already_applied",
      { completed: true, completionPending: false, diagnosticCodes: [] }
    ]
  ])(
    "keeps an exhausted source nonterminal when completion returns %s",
    async (code, expected) => {
      const artifactId = randomUUID();
      watcherMocks.discover.mockResolvedValueOnce([
        { externalSessionId: "claude-session", cwd: "/work/project" }
      ]);
      watcherMocks.register.mockResolvedValueOnce([
        { id: artifactId, sourceComponentId: "main" }
      ]);
      const client = {
        lookupHistoricalImportSource: vi.fn(async () => ({
          source: {
            id: randomUUID(),
            runId: randomUUID(),
            artifactId,
            sessionId: randomUUID(),
            sourceSessionId: "claude-session",
            sourceFingerprint: "b".repeat(64),
            historicalCursorOffset: 100,
            historicalCursorLine: 2,
            registrationFrontierOffset: 100,
            state: "importing"
          }
        })),
        transitionHistoricalImportSource: vi.fn(async () => {
          throw new MemoryApiError("conflict", {
            status: 409,
            payload: { error: "conflict", code }
          });
        })
      } as unknown as MemoryApiClient;

      await expect(
        importSelectedClaudeHistory({
          client,
          sourceSessionIds: ["claude-session"]
        })
      ).resolves.toMatchObject(expected);
    }
  );

  it("creates durable import state only when the artifact is new", async () => {
    const artifactId = randomUUID();
    const sourceId = randomUUID();
    const runId = randomUUID();
    const source = {
      id: sourceId,
      runId,
      artifactId,
      sessionId: randomUUID(),
      sourceSessionId: "claude-session-new",
      sourceFingerprint: "c".repeat(64),
      historicalCursorOffset: 0,
      historicalCursorLine: 0,
      registrationFrontierOffset: 0,
      state: "discovered"
    };
    watcherMocks.discover.mockResolvedValueOnce([
      { externalSessionId: "claude-session-new", cwd: "/work/project" }
    ]);
    watcherMocks.register.mockResolvedValueOnce([
      { id: artifactId, sourceComponentId: "main" }
    ]);
    const transitionHistoricalImportSource = vi.fn(
      async (_id: string, input: Record<string, unknown>) => ({
        source: { ...source, state: input.state }
      })
    );
    const client = {
      lookupHistoricalImportSource: vi.fn(async () => {
        throw new MemoryApiError("not found", { status: 404 });
      }),
      createHistoricalImportRun: vi.fn(async () => ({ run: { id: runId } })),
      transitionHistoricalImportRun: vi.fn(async () => ({
        run: { id: runId }
      })),
      createHistoricalImportSource: vi.fn(async () => ({ source })),
      transitionHistoricalImportSource,
      listConversationSourceSegments: vi.fn()
    } as unknown as MemoryApiClient;

    await expect(
      importSelectedClaudeHistory({
        client,
        sourceSessionIds: ["claude-session-new"]
      })
    ).resolves.toMatchObject({ runId, runIds: [runId] });
    expect(client.createHistoricalImportRun).toHaveBeenCalledTimes(1);
    expect(client.createHistoricalImportSource).toHaveBeenCalledWith(
      expect.objectContaining({
        aiClient: "claude",
        detectedProject: { path: "/work/project", cwd: "/work/project" }
      })
    );
    expect(transitionHistoricalImportSource).toHaveBeenCalledTimes(4);
  });

  it("attaches new candidate sources to the coordinator's existing run", async () => {
    const artifactId = randomUUID();
    const sourceId = randomUUID();
    const runId = randomUUID();
    const source = {
      id: sourceId,
      runId,
      artifactId,
      sessionId: randomUUID(),
      sourceSessionId: "claude-session-cohort",
      sourceFingerprint: "c".repeat(64),
      historicalCursorOffset: 0,
      historicalCursorLine: 0,
      registrationFrontierOffset: 0,
      state: "discovered"
    };
    watcherMocks.discover.mockResolvedValueOnce([
      { externalSessionId: "claude-session-cohort", cwd: "/work/project" }
    ]);
    watcherMocks.register.mockResolvedValueOnce([
      { id: artifactId, sourceComponentId: "main" }
    ]);
    const client = {
      lookupHistoricalImportSource: vi.fn(async () => {
        throw new MemoryApiError("not found", { status: 404 });
      }),
      createHistoricalImportRun: vi.fn(),
      transitionHistoricalImportRun: vi.fn(),
      createHistoricalImportSource: vi.fn(async () => ({ source })),
      transitionHistoricalImportSource: vi.fn(
        async (_id: string, transition: Record<string, unknown>) => ({
          source: { ...source, state: transition.state }
        })
      ),
      listConversationSourceSegments: vi.fn()
    } as unknown as MemoryApiClient;

    await expect(
      importSelectedClaudeHistory({
        client,
        sourceSessionIds: ["claude-session-cohort"],
        runId
      })
    ).resolves.toMatchObject({ runId, runIds: [runId] });

    expect(client.createHistoricalImportRun).not.toHaveBeenCalled();
    expect(client.transitionHistoricalImportRun).not.toHaveBeenCalled();
    expect(client.createHistoricalImportSource).toHaveBeenCalledWith(
      expect.objectContaining({ runId, aiClient: "claude" })
    );
  });

  it("imports the signed pre-activation range in source order", async () => {
    const externalSessionId = randomUUID();
    const capturedSessionId = randomUUID();
    const records = [
      {
        type: "user",
        uuid: randomUUID(),
        timestamp: "2026-08-11T12:00:00.000Z",
        message: { role: "user", content: "Historical question" }
      },
      {
        type: "assistant",
        uuid: randomUUID(),
        timestamp: "2026-08-11T12:00:01.000Z",
        message: { role: "assistant", content: "Historical answer" }
      }
    ];
    const bytes = Buffer.from(
      `${records.map((record) => JSON.stringify(record)).join("\n")}\n`
    );
    const batches: Array<Record<string, unknown>> = [];
    const client = {
      listConversationSourceSegments: vi.fn(async () => ({
        segments: [
          {
            id: "segment-1",
            segmentIndex: 0,
            sourceStartOffset: 0,
            sourceEndOffset: bytes.length,
            plaintextDigest: "a".repeat(64)
          }
        ]
      })),
      getConversationSourceSegmentContent: vi.fn(async () => ({
        bytesBase64: bytes.toString("base64")
      })),
      ingestHistoricalImportBatch: vi.fn(
        async (_sourceId: string, batch: Record<string, unknown>) => {
          batches.push(batch);
          return { replayed: false };
        }
      )
    } as unknown as MemoryApiClient;

    const result = await importClaudeHistoricalSource({
      client,
      sourceComponentId: "subagent.researcher",
      source: {
        id: randomUUID(),
        runId: randomUUID(),
        artifactId: randomUUID(),
        sessionId: capturedSessionId,
        sourceSessionId: externalSessionId,
        sourceFingerprint: "b".repeat(64),
        historicalCursorOffset: 0,
        historicalCursorLine: 0,
        registrationFrontierOffset: bytes.length,
        state: "importing"
      }
    });

    expect(result).toMatchObject({ batchCount: 1, itemCount: 2 });
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({
      expectedSourceOffset: 0,
      sourceOffset: bytes.length,
      sourceLine: 2,
      segmentIndex: 0,
      lastVerifiedDigest: "a".repeat(64)
    });
    expect(batches[0]?.items).toEqual([
      expect.objectContaining({
        sourceEventType: "user_message",
        projectionVersion: "claude-code-transcript-v1"
      }),
      expect.objectContaining({
        sourceEventType: "agent_message",
        projectionVersion: "claude-code-transcript-v1"
      })
    ]);
    const importedItems = batches[0]?.items as
      | Array<Record<string, unknown>>
      | undefined;
    expect(
      importedItems?.every(
        (item) =>
          typeof item.canonicalStableItemId === "string" &&
          item.canonicalStableItemId.startsWith("subagent.researcher:")
      )
    ).toBe(true);
  });

  it("restores the persisted turn when resuming before assistant and tool records", async () => {
    const externalSessionId = randomUUID();
    const capturedSessionId = randomUUID();
    const userTurnId = randomUUID();
    const records = [
      {
        type: "user",
        uuid: userTurnId,
        timestamp: "2026-08-11T12:00:00.000Z",
        message: { role: "user", content: "Historical question" }
      },
      {
        type: "assistant",
        uuid: randomUUID(),
        timestamp: "2026-08-11T12:00:01.000Z",
        message: { role: "assistant", content: "Historical answer" }
      },
      {
        type: "user",
        uuid: randomUUID(),
        timestamp: "2026-08-11T12:00:02.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", content: "Tool output" }]
        }
      }
    ];
    const encodedRecords = records.map(
      (record) => `${JSON.stringify(record)}\n`
    );
    const bytes = Buffer.from(encodedRecords.join(""));
    const firstCheckpoint = Buffer.byteLength(encodedRecords[0]!, "utf8");
    const segment = {
      id: "segment-resume",
      segmentIndex: 0,
      sourceStartOffset: 0,
      sourceEndOffset: bytes.length,
      plaintextDigest: "f".repeat(64)
    };
    const source = {
      id: randomUUID(),
      runId: randomUUID(),
      artifactId: randomUUID(),
      sessionId: capturedSessionId,
      sourceSessionId: externalSessionId,
      sourceFingerprint: "a".repeat(64),
      historicalCursorOffset: 0,
      historicalCursorLine: 0,
      registrationFrontierOffset: bytes.length,
      state: "importing"
    };
    const batchesFor = () => {
      const batches: Array<Record<string, unknown>> = [];
      const client = {
        listConversationSourceSegments: vi.fn(async () => ({
          segments: [segment]
        })),
        getConversationSourceSegmentContent: vi.fn(async () => ({
          bytesBase64: bytes.toString("base64")
        })),
        ingestHistoricalImportBatch: vi.fn(
          async (_sourceId: string, batch: Record<string, unknown>) => {
            batches.push(batch);
            return { replayed: false };
          }
        )
      } as unknown as MemoryApiClient;
      return { batches, client };
    };

    const uninterrupted = batchesFor();
    await importClaudeHistoricalSource({
      client: uninterrupted.client,
      source
    });

    const firstPart = batchesFor();
    await importClaudeHistoricalSource({
      client: firstPart.client,
      source: { ...source, registrationFrontierOffset: firstCheckpoint }
    });
    const persistedState = firstPart.batches[0]?.parserState as
      | { currentTurnId?: string }
      | undefined;
    expect(persistedState).toEqual({ currentTurnId: userTurnId });

    const resumed = batchesFor();
    await importClaudeHistoricalSource({
      client: resumed.client,
      source: {
        ...source,
        historicalCursorOffset: firstCheckpoint,
        historicalCursorLine: 1,
        historicalCursorCurrentTurnId: persistedState?.currentTurnId
      }
    });

    const uninterruptedItems = uninterrupted.batches[0]?.items as Array<
      Record<string, unknown>
    >;
    const resumedItems = resumed.batches[0]?.items as Array<
      Record<string, unknown>
    >;
    expect(resumedItems).toEqual(uninterruptedItems.slice(1));
    expect(
      resumedItems.map((item) => ({
        sourceEventType: item.sourceEventType,
        externalTurnId: item.externalTurnId,
        canonicalItemKey: item.canonicalItemKey
      }))
    ).toEqual([
      expect.objectContaining({
        sourceEventType: "agent_message",
        externalTurnId: userTurnId
      }),
      expect.objectContaining({
        sourceEventType: "tool_result",
        externalTurnId: userTurnId
      })
    ]);
  });

  it("does no work once the historical cursor reaches the frontier", async () => {
    const client = {
      listConversationSourceSegments: vi.fn()
    } as unknown as MemoryApiClient;
    const frontier = 100;
    await expect(
      importClaudeHistoricalSource({
        client,
        source: {
          id: randomUUID(),
          runId: randomUUID(),
          artifactId: randomUUID(),
          sessionId: randomUUID(),
          sourceSessionId: randomUUID(),
          sourceFingerprint: "b".repeat(64),
          historicalCursorOffset: frontier,
          historicalCursorLine: 2,
          registrationFrontierOffset: frontier,
          state: "importing"
        }
      })
    ).resolves.toMatchObject({ batchCount: 0, itemCount: 0 });
    expect(client.listConversationSourceSegments).not.toHaveBeenCalled();
  });

  it.each([
    "historical_import_journal_range_too_many_items",
    "claude_transcript_record_too_large"
  ])(
    "resumes an interrupted oversized component skip (%s) and continues importing",
    async (failureReason) => {
      const oversized = Buffer.from(
        `${JSON.stringify({
          type: "user",
          uuid: randomUUID(),
          timestamp: "2026-08-11T12:00:00.000Z",
          message: {
            role: "user",
            content: Array.from({ length: 1_001 }, () => ({
              type: "text",
              text: "A content block"
            }))
          }
        })}\n`
      );
      const mainArtifactId = randomUUID();
      const agentArtifactId = randomUUID();
      const laterArtifactId = randomUUID();
      const mainSourceId = randomUUID();
      const agentSourceId = randomUUID();
      const laterSourceId = randomUUID();
      const runId = randomUUID();
      const signals = [
        { sourceSessionId: "claude-session", cwd: "/work/project" },
        { sourceSessionId: "later-session", cwd: "/work/project" }
      ];
      const failedRegistration =
        failureReason === "claude_transcript_record_too_large";
      const artifacts = [
        {
          id: mainArtifactId,
          sourceComponentId: "main",
          providerCursorOffset: failedRegistration ? 0 : oversized.length,
          registrationFrontierOffset: oversized.length,
          ...(failedRegistration
            ? { registrationFailureReason: failureReason }
            : {})
        },
        { id: agentArtifactId, sourceComponentId: "agent-1" }
      ];
      watcherMocks.discover.mockResolvedValueOnce(signals);
      watcherMocks.register.mockResolvedValueOnce(artifacts);
      const interruptedError = new Error("temporary connection failure");
      let mainState = "importing";
      let failNextSkip = true;
      const sourceIds = new Map<string, string>([
        [mainArtifactId, mainSourceId],
        [agentArtifactId, agentSourceId],
        [laterArtifactId, laterSourceId]
      ]);
      const sourceFor = (artifactId: string) => ({
        id: sourceIds.get(artifactId),
        runId,
        artifactId,
        sessionId: randomUUID(),
        sourceSessionId: "claude-session",
        sourceFingerprint: "b".repeat(64),
        historicalCursorOffset: artifactId === mainArtifactId ? 0 : 100,
        historicalCursorLine: artifactId === mainArtifactId ? 0 : 2,
        registrationFrontierOffset:
          artifactId === mainArtifactId ? oversized.length : 100,
        state: artifactId === mainArtifactId ? mainState : "importing",
        failureReason:
          artifactId === mainArtifactId && mainState === "failed"
            ? failureReason
            : null
      });
      const transitions: Record<string, unknown>[] = [];
      const client = {
        lookupHistoricalImportSource: vi.fn(async (artifactId: string) => ({
          source: sourceFor(artifactId)
        })),
        listConversationSourceSegments: vi.fn(async () => ({
          segments: [
            {
              id: "oversized-segment",
              segmentIndex: 0,
              sourceStartOffset: 0,
              sourceEndOffset: oversized.length,
              plaintextDigest: "d".repeat(64)
            }
          ]
        })),
        getConversationSourceSegmentContent: vi.fn(async () => ({
          bytesBase64: oversized.toString("base64")
        })),
        ingestHistoricalImportBatch: vi.fn(async () => {
          throw new MemoryApiError("Journal record has too many items", {
            status: 422,
            payload: { code: failureReason }
          });
        }),
        transitionHistoricalImportSource: vi.fn(
          async (sourceId: string, input: Record<string, unknown>) => {
            transitions.push({ sourceId, ...input });
            if (sourceId === mainSourceId) {
              expect(input.expectedState).toBe(mainState);
              if (input.state === "failed") mainState = "failed";
              if (input.state === "skipped") {
                if (failNextSkip) {
                  failNextSkip = false;
                  throw interruptedError;
                }
                mainState = "skipped";
              }
            }
            return { source: {} };
          }
        )
      } as unknown as MemoryApiClient;

      const runImport = () =>
        importSelectedClaudeHistory({
          client,
          sourceSessionIds: ["claude-session", "later-session"]
        });
      await expect(runImport()).rejects.toBe(interruptedError);
      expect(mainState).toBe("failed");
      watcherMocks.discover.mockResolvedValueOnce(signals);
      watcherMocks.register
        .mockResolvedValueOnce(artifacts)
        .mockResolvedValueOnce([
          { id: laterArtifactId, sourceComponentId: "main" }
        ]);
      const result = await runImport();

      expect(result).toMatchObject({
        completed: true,
        primarySkipped: true,
        diagnosticCodes: [failureReason],
        sources: [
          { sourceId: mainSourceId, skipped: true },
          { sourceId: agentSourceId, exhausted: true },
          { sourceId: laterSourceId, exhausted: true }
        ]
      });
      expect(mainState).toBe("skipped");
      expect(client.listConversationSourceSegments).toHaveBeenCalledTimes(
        failedRegistration ? 0 : 1
      );
      if (failedRegistration) {
        expect(client.ingestHistoricalImportBatch).not.toHaveBeenCalled();
      } else {
        expect(
          client.ingestHistoricalImportBatch
        ).toHaveBeenCalledExactlyOnceWith(mainSourceId, {
          kind: "journal_range",
          expectedSourceOffset: 0,
          sourceOffset: oversized.length,
          segmentIndex: 0,
          lastVerifiedDigest: "d".repeat(64)
        });
      }
      const skip = {
        sourceId: mainSourceId,
        expectedState: "failed",
        state: "skipped",
        failureReason
      };
      expect(transitions).toEqual([
        {
          sourceId: mainSourceId,
          expectedState: "importing",
          state: "failed",
          failureReason
        },
        skip,
        skip,
        {
          sourceId: agentSourceId,
          expectedState: "importing",
          state: "completed"
        },
        {
          sourceId: laterSourceId,
          expectedState: "importing",
          state: "completed"
        }
      ]);
    }
  );

  it("keeps a Conversation open after skipping the main source while a subagent finishes", async () => {
    const sourceSessionId = randomUUID();
    const artifactId = randomUUID();
    const agentArtifactId = randomUUID();
    const agentSourceId = randomUUID();
    const runId = randomUUID();
    const artifacts = [
      {
        id: artifactId,
        sourceComponentId: "main",
        providerCursorOffset: 2_048,
        registrationFrontierOffset: 2_048
      },
      {
        id: agentArtifactId,
        sourceComponentId: "agent-1",
        providerCursorOffset: 512,
        registrationFrontierOffset: 512
      }
    ];
    const transitionHistoricalImportSource = vi
      .fn()
      .mockRejectedValueOnce(
        new MemoryApiError("Completion is pending", {
          status: 409,
          payload: { code: "historical_import_completion_pending" }
        })
      )
      .mockResolvedValueOnce({ source: { state: "completed" } });
    const client = {
      effectiveCapturePolicy: vi.fn(async () => ({
        policy: {
          visibility: "personal",
          captureState: "enabled",
          paused: false
        }
      })),
      historicalImportAdmission: vi.fn(async () => ({ admitted: true })),
      lookupConversationSourceArtifact: vi.fn(async () => {
        throw new MemoryApiError("not found", { status: 404 });
      }),
      lookupHistoricalImportSource: vi.fn(async (id: string) => ({
        source: {
          id: id === artifactId ? randomUUID() : agentSourceId,
          runId,
          artifactId: id,
          sessionId: randomUUID(),
          sourceSessionId,
          sourceFingerprint: "b".repeat(64),
          historicalCursorOffset: id === artifactId ? 0 : 512,
          historicalCursorLine: id === artifactId ? 0 : 1,
          registrationFrontierOffset: id === artifactId ? 2_048 : 512,
          state: id === artifactId ? "skipped" : "importing"
        }
      })),
      listConversationSourceSegments: vi.fn(),
      transitionHistoricalImportSource
    } as unknown as MemoryApiClient;
    const adapter = createClaudeHistoricalProviderAdapter({ client, env: {} });
    const candidate = {
      sourceSessionId,
      transcriptPath: `/private/${sourceSessionId}.jsonl`,
      cwd: "/work/project",
      latestActivityAt: "2026-08-17T00:00:00.000Z",
      frontierOffset: 2_048,
      frontierLine: 2,
      components: [
        {
          componentId: "main",
          componentRole: "primary" as const,
          parentComponentId: null,
          transcriptPath: `/private/${sourceSessionId}.jsonl`,
          frontierOffset: 2_048,
          frontierLine: 2
        },
        {
          componentId: "agent-1",
          componentRole: "auxiliary" as const,
          parentComponentId: "main",
          transcriptPath: `/private/${sourceSessionId}/agent-1.jsonl`,
          frontierOffset: 512,
          frontierLine: 1
        }
      ]
    };
    const selection = adapter.selectCandidates(
      [candidate],
      new Date("2026-08-17T12:00:00.000Z")
    )[0]!;

    const processNextBatch = () => {
      watcherMocks.discover.mockResolvedValueOnce([
        { sourceSessionId, cwd: candidate.cwd }
      ]);
      watcherMocks.register.mockResolvedValueOnce(artifacts);
      return adapter.processNextBatch({ candidate, selection, runId });
    };
    await expect(processNextBatch()).resolves.toMatchObject({
      state: "source_exhausted"
    });
    await expect(processNextBatch()).resolves.toMatchObject({
      state: "skipped"
    });
    expect(client.listConversationSourceSegments).not.toHaveBeenCalled();
    expect(transitionHistoricalImportSource.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [
        agentSourceId,
        { expectedState: "importing", state: "completed" }
      ])
    );
  });

  // Stands in for the API over one journal segment. It commits item batches
  // as sent and builds journal range batches from the stored bytes, the way
  // the route does, so the returned cursor is the one a real import resumes
  // from.
  const journalApi = (input: {
    records: unknown[];
    segmentStartOffset?: number;
    segmentStartLine?: number;
  }) => {
    const lines = input.records.map((record) =>
      Buffer.from(`${JSON.stringify(record)}\n`)
    );
    const bytes = Buffer.concat(lines);
    const startOffset = input.segmentStartOffset ?? 0;
    const startLine = input.segmentStartLine ?? 0;
    const identity = {
      sessionId: randomUUID(),
      sourceSessionId: randomUUID(),
      sourceFingerprint: "b".repeat(64)
    };
    const segment = {
      id: "segment-1",
      segmentIndex: 3,
      sourceStartOffset: startOffset,
      sourceEndOffset: startOffset + bytes.length,
      plaintextDigest: "a".repeat(64)
    };
    let cursor: {
      offset: number;
      line: number;
      parserState: { currentTurnId?: string };
    } = { offset: startOffset, line: startLine, parserState: {} };
    const batches: Array<Record<string, unknown>> = [];
    const client = {
      listConversationSourceSegments: vi.fn(async () => ({
        segments: [segment]
      })),
      getConversationSourceSegmentContent: vi.fn(async () => ({
        bytesBase64: bytes.toString("base64")
      })),
      ingestHistoricalImportBatch: vi.fn(
        async (_sourceId: string, batch: Record<string, unknown>) => {
          batches.push(batch);
          if (batch.expectedSourceOffset !== cursor.offset) {
            throw new MemoryApiError("Historical import cursor conflict", {
              status: 409
            });
          }
          if (batch.kind !== "journal_range") {
            cursor = {
              offset: batch.sourceOffset as number,
              line: batch.sourceLine as number,
              parserState: batch.parserState as { currentTurnId?: string }
            };
            return { replayed: false };
          }
          const parsed = parseClaudeHistoricalImportBytes({
            bytes: bytes.subarray(
              cursor.offset - startOffset,
              (batch.sourceOffset as number) - startOffset
            ),
            absoluteStartOffset: cursor.offset,
            lineIndexOffset: cursor.line,
            sessionId: identity.sessionId,
            externalSessionId: identity.sourceSessionId,
            sourceFingerprint: identity.sourceFingerprint,
            prior: cursor.parserState
          });
          cursor = {
            offset: batch.sourceOffset as number,
            line: parsed.checkpoint.lineCount,
            parserState: parsed.parserState
          };
          return {
            itemCount: parsed.items.length,
            replayed: false,
            source: {
              historicalCursorOffset: cursor.offset,
              historicalCursorLine: cursor.line,
              historicalCursorParserState: cursor.parserState
            }
          };
        }
      )
    } as unknown as MemoryApiClient;
    // The source as the next pass would look it up.
    const source = () => ({
      id: "source-1",
      runId: randomUUID(),
      artifactId: randomUUID(),
      ...identity,
      historicalCursorOffset: cursor.offset,
      historicalCursorLine: cursor.line,
      historicalCursorParserState: cursor.parserState,
      registrationFrontierOffset: startOffset + bytes.length,
      state: "importing"
    });
    const lineEnd = (index: number) =>
      startOffset +
      lines.slice(0, index + 1).reduce((sum, line) => sum + line.length, 0);
    return { client, source, batches, lineEnd, segment };
  };

  const base64Image = (bytes: number) => ({
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "A".repeat(bytes) }
  });
  const userRecord = (uuid: string, content: unknown) => ({
    type: "user",
    uuid,
    timestamp: "2026-08-11T12:00:01.000Z",
    message: { role: "user", content }
  });
  const assistantRecord = (text: string) => ({
    type: "assistant",
    uuid: randomUUID(),
    timestamp: "2026-08-11T12:00:02.000Z",
    message: { role: "assistant", content: text }
  });
  const itemsOf = (batch: Record<string, unknown> | undefined) =>
    (batch?.items ?? []) as Array<Record<string, unknown>>;

  it.each([
    { label: "shared item batch", padding: 0, kinds: ["items"] },
    {
      label: "standalone item batch",
      padding: 600_000,
      kinds: ["items", "items", "items"]
    },
    {
      label: "journal range",
      padding: 3_600_000,
      kinds: ["items", "journal_range", "items"]
    }
  ])(
    "advances past a raw-only API request blob in a $label",
    async ({ padding, kinds }) => {
      const turnId = randomUUID();
      const prompt = "Check the import";
      const api = journalApi({
        records: [
          userRecord(turnId, [{ type: "text", text: prompt }]),
          {
            type: "api-request-blob",
            hash: "request-1",
            message: {
              role: "user",
              content: [
                { type: "text", text: prompt },
                { type: "text", text: "Tool loaded." },
                { type: "tool_result", content: "x".repeat(padding) }
              ]
            }
          },
          assistantRecord("Import checked")
        ]
      });

      const result = await importClaudeHistoricalSource({
        client: api.client,
        source: api.source()
      });

      expect(result).toMatchObject({
        batchCount: kinds.length,
        itemCount: 2,
        exhausted: true
      });
      expect(api.batches.map((batch) => batch.kind ?? "items")).toEqual(kinds);
      expect(api.batches.flatMap(itemsOf)).toMatchObject([
        {
          sourceEventType: "user_message",
          rawText: prompt,
          eventTime: "2026-08-11T12:00:01.000Z",
          sourceLineNumber: 0
        },
        {
          sourceEventType: "agent_message",
          rawJson: { contentBlock: "Import checked" },
          externalTurnId: turnId,
          eventTime: "2026-08-11T12:00:02.000Z",
          sourceLineNumber: 2
        }
      ]);
      expect(api.source()).toMatchObject({
        historicalCursorOffset: api.lineEnd(2),
        historicalCursorLine: 3,
        historicalCursorParserState: { currentTurnId: turnId }
      });
    }
  );

  it("commits a record too large to upload by journal range, one batch per pass", async () => {
    const pastedImageTurn = randomUUID();
    const api = journalApi({
      records: [
        userRecord(randomUUID(), "Question before the pasted image"),
        userRecord(pastedImageTurn, [
          { type: "text", text: "What does this screenshot show?" },
          base64Image(3_600_000)
        ]),
        assistantRecord("It shows the import progress")
      ]
    });

    const passes = [];
    for (let pass = 0; pass < 3; pass += 1) {
      passes.push(
        await importClaudeHistoricalSource({
          client: api.client,
          source: api.source(),
          maxBatches: 1
        })
      );
    }

    expect(passes.map((pass) => pass.batchCount)).toEqual([1, 1, 1]);
    expect(passes.map((pass) => pass.exhausted)).toEqual([false, false, true]);
    expect(passes.map((pass) => pass.itemCount)).toEqual([1, 2, 1]);
    expect(api.batches).toHaveLength(3);
    // The record travels as a range of the stored journal, never as items.
    expect(api.batches[1]).toEqual({
      kind: "journal_range",
      expectedSourceOffset: api.lineEnd(0),
      sourceOffset: api.lineEnd(1),
      segmentIndex: 3,
      lastVerifiedDigest: "a".repeat(64)
    });
    expect(api.batches[2]).toMatchObject({
      expectedSourceOffset: api.lineEnd(1),
      sourceOffset: api.lineEnd(2),
      sourceLine: 3
    });
    // The answer belongs to the turn the unparsed record opened.
    expect(itemsOf(api.batches[2])[0]).toMatchObject({
      sourceEventType: "agent_message",
      externalTurnId: pastedImageTurn
    });
  });

  it("continues within one pass from the cursor a journal range commit returns", async () => {
    const pastedImageTurn = randomUUID();
    const api = journalApi({
      segmentStartOffset: 4_096,
      segmentStartLine: 12,
      records: [
        userRecord(randomUUID(), "Question before the pasted image"),
        userRecord(pastedImageTurn, [
          { type: "text", text: "What does this screenshot show?" },
          base64Image(3_600_000)
        ]),
        assistantRecord("It shows the import progress")
      ]
    });

    const result = await importClaudeHistoricalSource({
      client: api.client,
      source: api.source()
    });

    expect(result).toMatchObject({
      batchCount: 3,
      itemCount: 4,
      exhausted: true
    });
    expect(api.batches.map((batch) => batch.kind ?? "items")).toEqual([
      "items",
      "journal_range",
      "items"
    ]);
    // Exactly the record, up to its line end, in a segment that starts late.
    expect(api.batches[1]).toMatchObject({
      expectedSourceOffset: api.lineEnd(0),
      sourceOffset: api.lineEnd(1)
    });
    expect(api.batches[2]).toMatchObject({
      expectedSourceOffset: api.lineEnd(1),
      sourceLine: 15
    });
    expect(itemsOf(api.batches[2])[0]?.externalTurnId).toBe(pastedImageTurn);
  });

  it("commits by journal range a record whose items outgrow the batch though its line does not", async () => {
    const api = journalApi({
      records: [
        userRecord(randomUUID(), [
          { type: "text", text: "Three screenshots" },
          base64Image(2_000_000)
        ]),
        assistantRecord("Seen")
      ]
    });
    expect(api.lineEnd(0)).toBeLessThan(3_500_000);

    const result = await importClaudeHistoricalSource({
      client: api.client,
      source: api.source()
    });

    expect(result).toMatchObject({ batchCount: 2, exhausted: true });
    expect(api.batches[0]).toEqual({
      kind: "journal_range",
      expectedSourceOffset: 0,
      sourceOffset: api.lineEnd(0),
      segmentIndex: 3,
      lastVerifiedDigest: "a".repeat(64)
    });
    expect(itemsOf(api.batches[1])).toHaveLength(1);
  });

  it("accepts a replayed journal range commit and continues from its cursor", async () => {
    const pastedImageTurn = randomUUID();
    const api = journalApi({
      records: [
        userRecord(pastedImageTurn, [base64Image(3_600_000)]),
        assistantRecord("Seen")
      ]
    });
    const ingest = vi.mocked(api.client.ingestHistoricalImportBatch);
    const commit = ingest.getMockImplementation()!;
    // The commit was written but its response never arrived, so the same
    // request is answered as a replay that wrote nothing new.
    ingest.mockImplementationOnce(async (sourceId, batch) => ({
      ...(await commit(sourceId, batch)),
      itemCount: 0,
      replayed: true
    }));

    const result = await importClaudeHistoricalSource({
      client: api.client,
      source: api.source()
    });

    expect(result).toMatchObject({
      batchCount: 2,
      itemCount: 1,
      exhausted: true
    });
    expect(itemsOf(api.batches[1])[0]?.externalTurnId).toBe(pastedImageTurn);
  });

  it.each([
    ["another offset", { historicalCursorOffset: 10 }],
    ["another line", { historicalCursorLine: 5 }],
    ["no turn to resume", { historicalCursorParserState: {} }]
  ])(
    "fails when a journal range commit answers with %s",
    async (_case, difference) => {
      const api = journalApi({
        records: [
          userRecord(randomUUID(), [base64Image(3_600_000)]),
          assistantRecord("Seen")
        ]
      });
      vi.mocked(api.client.ingestHistoricalImportBatch).mockResolvedValueOnce({
        itemCount: 1,
        replayed: false,
        source: {
          historicalCursorOffset: api.lineEnd(0),
          historicalCursorLine: 1,
          historicalCursorParserState: { currentTurnId: randomUUID() },
          ...difference
        }
      });

      await expect(
        importClaudeHistoricalSource({
          client: api.client,
          source: api.source()
        })
      ).rejects.toThrow("claude_historical_journal_range_cursor_mismatch");
      // Nothing is sent after a commit the client cannot resume from.
      expect(api.client.ingestHistoricalImportBatch).toHaveBeenCalledTimes(1);
    }
  );

  it("splits records that fit one by one but not together into item batches", async () => {
    const records = Array.from({ length: 1_500 }, (_, index) =>
      assistantRecord(`Short answer ${index}`)
    );
    const api = journalApi({ records });

    const result = await importClaudeHistoricalSource({
      client: api.client,
      source: api.source()
    });

    expect(result).toMatchObject({ itemCount: 1_500, exhausted: true });
    expect(api.batches.length).toBeGreaterThan(1);
    expect(api.batches.every((batch) => batch.kind === undefined)).toBe(true);
    expect(api.batches.every((batch) => itemsOf(batch).length <= 1_000)).toBe(
      true
    );
    expect(
      api.batches.flatMap((batch) =>
        itemsOf(batch).map((item) => item.sourceLineNumber)
      )
    ).toEqual(records.map((_, index) => index));
  });
});
