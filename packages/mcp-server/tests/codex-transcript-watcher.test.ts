import {
  discoverProjectMetadata,
  setProjectRepositoryAnchor,
  resolveKoedServerPaths
} from "@koed-labs/server";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCodexHistoricalProviderAdapter,
  selectCodexConversationFamilies,
  type CodexHistoricalCandidate
} from "../src/codex-historical-ingestion.js";
import { CodexCompressedTranscriptReader } from "../src/codex-compressed-transcript.js";
import {
  ingestCodexTranscriptJournal,
  journalCodexHistoricalPrefix
} from "../src/codex-transcript-journal.js";

import { MemoryApiError, type MemoryApiClient } from "../src/index.js";
import { startHistoricalIngestionCoordinator } from "../src/historical-ingestion-coordinator.js";
import { summarizeHistoricalIngestionState } from "@koed-labs/shared";
import {
  completeTranscriptBoundary,
  discoverCodexTranscripts,
  latestTranscriptActivity,
  resolveCodexTranscriptWatcherConfig,
  startCodexTranscriptWatcher,
  type CodexHistoricalCandidateObserver,
  type CodexTranscriptWatcherClient,
  type CodexTranscriptWatcherConfig
} from "../src/codex-transcript-watcher.js";
import { signalCodexTranscriptWatcher } from "../src/codex-transcript-watcher-signal.js";
import { recordCaptureHookFolder } from "../src/capture-hook.js";
import type { CodexHistoryMetadataReader } from "../src/codex-history-metadata.js";
import * as sharedRewritePolicy from "@koed-labs/shared";
import {
  extractTranscriptSessionMetadata,
  parseTranscriptJournalBytes,
  transcriptJournalParserState
} from "../src/codex-transcript-parser.js";

const temporaryDirectories: string[] = [];
const watcherHandles: Array<ReturnType<typeof startCodexTranscriptWatcher>> =
  [];

const temporaryDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), "koed-watcher-test-"));
  temporaryDirectories.push(directory);
  return directory;
};

beforeEach(() => {
  vi.stubEnv("KOED_HOME", temporaryDirectory());
});

afterEach(async () => {
  await Promise.all(watcherHandles.splice(0).map((watcher) => watcher.stop()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
});

const trackedWatcher = (
  client: CodexTranscriptWatcherClient,
  config: CodexTranscriptWatcherConfig,
  historicalObserver?: CodexHistoricalCandidateObserver,
  historyMetadataReader?: CodexHistoryMetadataReader
) => {
  const watcher = startCodexTranscriptWatcher(
    client,
    config,
    historicalObserver,
    historyMetadataReader
  );
  watcherHandles.push(watcher);
  return watcher;
};

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 1_000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(predicate()).toBe(true);
};

const line = (record: unknown): string => `${JSON.stringify(record)}\n`;
const sessionRecord = (
  sessionId: string,
  cwd = "/tmp/project",
  timestamp = "2099-01-01T00:00:00.000Z"
) => ({
  timestamp,
  type: "session_meta",
  payload: { id: sessionId, cwd, timestamp }
});
const userRecord = (message: string, second = 1) => ({
  timestamp: `2026-01-01T00:00:0${second}.000Z`,
  type: "event_msg",
  payload: { type: "user_message", message }
});
const assistantEventRecord = (message: string, second = 2) => ({
  timestamp: `2026-01-01T00:00:0${second}.000Z`,
  type: "event_msg",
  payload: { type: "agent_message", message }
});
const assistantResponseRecord = (message: string, second = 3) => ({
  timestamp: `2026-01-01T00:00:0${second}.000Z`,
  type: "response_item",
  payload: {
    id: `assistant-${second}`,
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: message }]
  }
});
const controlRecord = (second = 4) => ({
  timestamp: `2026-01-01T00:00:0${second}.000Z`,
  type: "event_msg",
  payload: { type: "task_complete" }
});

interface Artifact {
  id: string;
  sessionId: string;
  externalSessionId: string;
  sourceFingerprint: string;
  sourceComponentId?: string;
  journalStartOffset: number;
  journalStartLine: number;
  liveStartOffset: number;
  liveStartLine: number;
  providerCursorOffset: number;
  providerCursorLine: number;
  currentSourceLength: number;
  sourceModifiedAt: string | null;
  sourceGenerationId: string;
  closureHash?: string;
  priorGenerationClosure?: { sourceGenerationId: string };
}

interface Segment {
  id: string;
  artifactId: string;
  segmentIndex: number;
  sourceStartOffset: number;
  sourceEndOffset: number;
  sourceStartLine: number;
  sourceEndLine: number;
  plaintextDigest: string;
  plaintextSize: number;
  bytesBase64: string;
}

interface Cursor {
  artifactId: string;
  consumerKind: "canonical_live";
  segmentIndex: number;
  sourceOffset: number;
  sourceLine: number;
  lastVerifiedDigest: string | null;
  parserState: Record<string, unknown>;
}

class FakeWatcherClient implements CodexTranscriptWatcherClient {
  readonly artifacts = new Map<string, Artifact>();
  readonly segments = new Map<string, Segment[]>();
  readonly cursors = new Map<string, Cursor>();
  readonly itemBatches: Array<Array<Record<string, unknown>>> = [];
  readonly operationOrder: string[] = [];
  readonly policyRequests: Array<Record<string, unknown>> = [];
  readonly sourceSessions: Array<Record<string, unknown>> = [];
  sessionCalls = 0;
  captureState: "enabled" | "disabled" | "ask" = "enabled";
  policyPaused = false;
  policyVisibility = "personal";
  failProjection = false;
  conflictNextCanonicalCursor = false;
  private nextItem = 0;

  async ensureConversationSourceArtifact(input: Record<string, unknown>) {
    const externalSessionId = String(input.externalSessionId);
    const sourceComponentId = String(input.sourceComponentId ?? "main");
    const key =
      sourceComponentId === "main"
        ? externalSessionId
        : `${externalSessionId}:${sourceComponentId}`;
    const sourceSession = input.sourceSession as Record<string, unknown>;
    this.sourceSessions.push(sourceSession);
    this.policyRequests.push({
      projectId: sourceSession.cwd,
      threadId: externalSessionId
    });
    if (
      this.captureState !== "enabled" ||
      this.policyPaused ||
      this.policyVisibility !== "personal"
    ) {
      throw new Error("capture_policy_blocked");
    }
    const existing = this.artifacts.get(key);
    if (existing) {
      existing.currentSourceLength = Math.max(
        existing.currentSourceLength,
        Number(input.currentSourceLength)
      );
      existing.sourceModifiedAt =
        typeof input.sourceModifiedAt === "string"
          ? input.sourceModifiedAt
          : existing.sourceModifiedAt;
      return { artifact: existing };
    }
    this.sessionCalls += 1;
    const artifact: Artifact = {
      sourceGenerationId: `generation-${this.artifacts.size + 1}`,
      id: `artifact-${this.artifacts.size + 1}`,
      sessionId: `22222222-2222-4222-8222-${externalSessionId.padEnd(12, "0").slice(-12)}`,
      externalSessionId,
      sourceComponentId,
      sourceFingerprint: String(input.sourceFingerprint),
      journalStartOffset: Number(input.journalStartOffset),
      journalStartLine: Number(input.journalStartLine),
      liveStartOffset: Number(input.liveStartOffset),
      liveStartLine: Number(input.liveStartLine),
      providerCursorOffset: Number(input.journalStartOffset),
      providerCursorLine: Number(input.journalStartLine),
      currentSourceLength: Number(input.currentSourceLength),
      sourceModifiedAt:
        typeof input.sourceModifiedAt === "string"
          ? input.sourceModifiedAt
          : null
    };
    this.artifacts.set(key, artifact);
    this.segments.set(artifact.id, []);
    return { artifact };
  }

  async lookupConversationSourceArtifact(input: {
    externalSessionId: string;
    sourceComponentId?: string;
  }) {
    const key =
      !input.sourceComponentId || input.sourceComponentId === "main"
        ? input.externalSessionId
        : `${input.externalSessionId}:${input.sourceComponentId}`;
    const artifact = this.artifacts.get(key);
    if (!artifact) throw new MemoryApiError("not found", { status: 404 });
    return { artifact };
  }

  async appendConversationSourceSegment(
    artifactId: string,
    input: Record<string, unknown>
  ) {
    const artifact = [...this.artifacts.values()].find(
      (candidate) => candidate.id === artifactId
    )!;
    const existing = this.segments
      .get(artifactId)!
      .find(
        (segment) =>
          segment.sourceStartOffset === Number(input.expectedProviderOffset) &&
          segment.sourceEndOffset === Number(input.sourceEndOffset)
      );
    if (existing) {
      return { artifact, segment: existing, replayed: true };
    }
    if (
      artifact.providerCursorOffset !== Number(input.expectedProviderOffset) ||
      artifact.providerCursorLine !== Number(input.expectedProviderLine)
    ) {
      throw new MemoryApiError("cursor conflict", { status: 409 });
    }
    const segment: Segment = {
      id: `segment-${artifactId}-${this.segments.get(artifactId)!.length + 1}`,
      artifactId,
      segmentIndex: this.segments.get(artifactId)!.length + 1,
      sourceStartOffset: artifact.providerCursorOffset,
      sourceEndOffset: Number(input.sourceEndOffset),
      sourceStartLine: artifact.providerCursorLine,
      sourceEndLine: Number(input.sourceEndLine),
      plaintextDigest: String(input.plaintextDigest),
      plaintextSize: Number(input.plaintextSize),
      bytesBase64: String(input.bytesBase64)
    };
    this.segments.get(artifactId)!.push(segment);
    artifact.providerCursorOffset = segment.sourceEndOffset;
    artifact.providerCursorLine = segment.sourceEndLine;
    artifact.currentSourceLength = Number(input.currentSourceLength);
    this.operationOrder.push("journal");
    return { artifact, segment, replayed: false };
  }

  async finalizeConversationSourceArtifact(
    artifactId: string,
    input: { expectedProviderOffset: number; expectedProviderLine: number }
  ) {
    const artifact = [...this.artifacts.values()].find(
      (candidate) => candidate.id === artifactId
    );
    if (
      !artifact ||
      artifact.providerCursorOffset !== input.expectedProviderOffset ||
      artifact.providerCursorLine !== input.expectedProviderLine
    ) {
      throw new MemoryApiError("finalization conflict", { status: 409 });
    }
    artifact.closureHash = "1".repeat(64);
    return { artifact, replayed: false };
  }

  async createConversationSourceSuccessorGeneration(
    artifactId: string,
    input: {
      expectedParentClosureHash: string;
      sourceGenerationId: string;
      originKeyId: string;
      sourceRewrite?: import("@koed-labs/shared").ConversationSourceRewriteFrontier;
    }
  ) {
    const parent = [...this.artifacts.values()].find(
      (candidate) => candidate.id === artifactId
    )!;
    expect(parent.closureHash).toBe(input.expectedParentClosureHash);
    if (this.captureState !== "enabled" || this.policyPaused)
      throw new Error("capture_policy_blocked");
    const frontier = input.sourceRewrite!;
    const artifact: Artifact = {
      ...parent,
      id: `${parent.id}-rewrite`,
      sourceGenerationId: input.sourceGenerationId,
      priorGenerationClosure: { sourceGenerationId: parent.sourceGenerationId },
      journalStartOffset: frontier.journalStartOffset,
      journalStartLine: frontier.journalStartLine,
      liveStartOffset: frontier.liveStartOffset,
      liveStartLine: frontier.liveStartLine,
      providerCursorOffset: frontier.journalStartOffset,
      providerCursorLine: frontier.journalStartLine,
      currentSourceLength: frontier.currentSourceLength,
      closureHash: undefined
    };
    this.artifacts.set(parent.externalSessionId, artifact);
    this.segments.set(artifact.id, []);
    return { artifact, replayed: false };
  }

  async listConversationSourceSegments(
    artifactId: string,
    input: { afterOffset: number; limit?: number }
  ) {
    return {
      segments: this.segments
        .get(artifactId)!
        .filter((segment) => segment.sourceEndOffset > input.afterOffset)
        .slice(0, input.limit ?? 20)
        .map(({ bytesBase64, ...segment }) => {
          void bytesBase64;
          return segment;
        })
    };
  }

  async getConversationSourceSegmentContent(
    artifactId: string,
    segmentId: string
  ) {
    const segment = this.segments
      .get(artifactId)!
      .find((candidate) => candidate.id === segmentId)!;
    const { bytesBase64, ...safeSegment } = segment;
    return { segment: safeSegment, bytesBase64 };
  }

  async getConversationSourceCursor(artifactId: string, consumerKind: string) {
    void consumerKind;
    return { cursor: this.cursors.get(artifactId) ?? null };
  }

  async advanceConversationSourceCursor(
    artifactId: string,
    input: Record<string, unknown>
  ) {
    const existing = this.cursors.get(artifactId);
    const artifact = [...this.artifacts.values()].find(
      (candidate) => candidate.id === artifactId
    )!;
    const expected = existing?.sourceOffset ?? artifact.liveStartOffset;
    if (expected !== Number(input.expectedSourceOffset)) {
      throw new MemoryApiError("cursor conflict", { status: 409 });
    }
    const cursor: Cursor = {
      artifactId,
      consumerKind: "canonical_live",
      segmentIndex: Number(input.segmentIndex),
      sourceOffset: Number(input.sourceOffset),
      sourceLine: Number(input.sourceLine),
      lastVerifiedDigest: String(input.lastVerifiedDigest),
      parserState: (input.parserState ?? {}) as Record<string, unknown>
    };
    this.cursors.set(artifactId, cursor);
    if (this.conflictNextCanonicalCursor) {
      this.conflictNextCanonicalCursor = false;
      throw new MemoryApiError("Conversation source consumer cursor conflict", {
        status: 409,
        payload: {
          error: "Conversation source consumer cursor conflict",
          code: "conversation_source_consumer_cursor_conflict"
        }
      });
    }
    this.operationOrder.push("canonical_cursor");
    return { cursor };
  }

  async createConversationItems(input: Record<string, unknown>) {
    const items = input.items as Array<Record<string, unknown>>;
    this.itemBatches.push(items);
    this.operationOrder.push("canonical_items");
    return {
      items: items.map((item) => ({ ...item, id: `item-${++this.nextItem}` }))
    };
  }

  async projectConversationItems() {
    if (this.failProjection) throw new Error("projection unavailable");
    this.operationOrder.push("projection");
    return {};
  }
}

const watcherConfig = (
  root: string,
  overrides: Partial<CodexTranscriptWatcherConfig> = {}
): CodexTranscriptWatcherConfig => ({
  roots: [path.join(root, "codex", "sessions")],
  koedHome: path.join(root, "koed"),
  debounceMs: 60_000,
  pollMs: 60_000,
  turnBoundarySettleMs: 25,
  maxEntriesPerScan: 1_000,
  maxFilesPerScan: 100,
  maxBytesPerBatch: 64 * 1024,
  ...overrides
});

const transcriptPath = (root: string, name = "rollout-test.jsonl"): string => {
  const directory = path.join(root, "codex", "sessions", "2026", "01", "01");
  mkdirSync(directory, { recursive: true });
  return path.join(directory, name);
};

describe("Codex Transcript Watcher source journal", () => {
  it("preserves captured Memory and old evidence when a verified native migration rewrites the source", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    const sourceId = "native-rewrite";
    const original = [
      sessionRecord(sourceId),
      {
        ...userRecord("original"),
        payload: { type: "task_started", turn_id: "turn-1" }
      },
      userRecord("Original prompt"),
      assistantEventRecord("Original answer"),
      {
        ...controlRecord(),
        payload: { type: "task_complete", turn_id: "turn-1" }
      }
    ];
    writeFileSync(transcript, original.map(line).join(""));
    await watcher.scanNow();
    const parent = { ...client.artifacts.get(sourceId)! };
    const oldSegments = structuredClone(client.segments.get(parent.id));
    const batches = client.itemBatches.length;
    const rewritten = original.map((record, ordinal) => {
      if (ordinal === 0)
        return {
          ...record,
          ordinal,
          payload: { ...record.payload, history_mode: "paginated" }
        };
      if (ordinal !== 2 && ordinal !== 3) return { ...record, ordinal };
      return {
        timestamp: record.timestamp,
        ordinal,
        type: "event_msg",
        payload: {
          type: "item_completed",
          thread_id: sourceId,
          turn_id: "turn-1",
          completed_at_ms: Date.parse(record.timestamp),
          item:
            ordinal === 2
              ? {
                  type: "UserMessage",
                  id: "item-1",
                  content: [
                    { type: "text", text: "Original prompt", text_elements: [] }
                  ]
                }
              : {
                  type: "AgentMessage",
                  id: "item-2",
                  content: [{ type: "Text", text: "Original answer" }]
                }
        }
      };
    });
    writeFileSync(transcript, rewritten.map(line).join(""));
    await watcher.scanNow();
    expect(watcher.snapshot().lastErrorCode).toBeNull();
    const successor = client.artifacts.get(sourceId)!;
    expect(successor.id).not.toBe(parent.id);
    expect(successor.sessionId).toBe(parent.sessionId);
    expect(successor.journalStartOffset).toBe(0);
    expect(client.segments.get(parent.id)).toEqual(oldSegments);
    expect(client.itemBatches).toHaveLength(batches);
    const snapshots = vi.spyOn(
      CodexCompressedTranscriptReader.prototype,
      "withMaterialized"
    );
    try {
      for (let scan = 0; scan < 3; scan++) {
        snapshots.mockClear();
        await watcher.scanNow();
        expect(
          snapshots.mock.calls.filter(([source]) => source === transcript)
        ).toHaveLength(1);
        expect(client.itemBatches).toHaveLength(batches);
      }
    } finally {
      snapshots.mockRestore();
    }
    appendFileSync(
      transcript,
      line({
        timestamp: "2099-01-01T00:00:02.000Z",
        ordinal: 5,
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn-2" }
      }) +
        line({
          timestamp: "2099-01-01T00:00:03.000Z",
          ordinal: 6,
          type: "event_msg",
          payload: {
            type: "item_completed",
            thread_id: sourceId,
            turn_id: "turn-2",
            item: {
              type: "UserMessage",
              id: "new-user",
              content: [{ type: "text", text: "New prompt" }]
            }
          }
        })
    );
    await watcher.scanNow();
    expect(watcher.snapshot().lastErrorCode).toBeNull();
    expect(
      client.itemBatches
        .flat()
        .filter(
          (item) =>
            item.rawText === "Original prompt" &&
            item.projectionStatus === "pending"
        )
    ).toHaveLength(1);
    expect(
      client.itemBatches
        .flat()
        .filter(
          (item) =>
            item.rawText === "New prompt" && item.projectionStatus === "pending"
        )
    ).toHaveLength(1);
  });
  it("retains paginated mode and own-history boundaries across watcher restart", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    let watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const sourceId = "paginated-restart";
    const transcript = transcriptPath(root);
    writeFileSync(
      transcript,
      line({
        ...sessionRecord(sourceId),
        ordinal: 0,
        payload: {
          ...sessionRecord(sourceId).payload,
          history_mode: "paginated",
          thread_kind: "subagent",
          subagent_history_start_ordinal: 3
        }
      })
    );
    await watcher.scanNow();
    const artifact = client.artifacts.get(sourceId)!;
    expect(client.cursors.get(artifact.id)?.parserState).toMatchObject({
      historyMode: "paginated",
      subagentHistoryStartOrdinal: 3
    });
    await watcher.stop();
    watcherHandles.splice(watcherHandles.indexOf(watcher), 1);
    watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const completed = (ordinal: number, threadId: string, text: string) => ({
      timestamp: "2099-01-01T00:00:01.000Z",
      ordinal,
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: threadId,
        turn_id: "own-turn",
        item: {
          type: "AgentMessage",
          id: `message-${ordinal}`,
          content: [{ type: "Text", text }]
        }
      }
    });
    appendFileSync(
      transcript,
      line(completed(1, "parent-thread", "Inherited context")) +
        line(completed(3, sourceId, "Own child answer")) +
        line({
          ...controlRecord(),
          ordinal: 4,
          payload: { type: "task_complete", turn_id: "own-turn" }
        })
    );
    await watcher.scanNow();
    expect(watcher.snapshot().lastErrorCode).toBeNull();
    const rows = client.itemBatches.flat();
    expect(
      rows.find(
        (item) =>
          (item.metadata as Record<string, unknown>)?.inheritedCodexContext ===
          true
      )?.projectionStatus
    ).toBe("raw_only");
    expect(
      rows.find((item) => item.rawText === "Own child answer")
    ).toMatchObject({ projectionStatus: "pending" });
    expect(
      rows.some(
        (item) =>
          item.rawText === "Inherited context" &&
          item.projectionStatus === "pending"
      )
    ).toBe(false);
    expect(client.cursors.get(artifact.id)?.sourceOffset).toBe(
      statSync(transcript).size
    );
  });

  it("does not advance the canonical cursor across an unsupported native item", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    writeFileSync(
      transcript,
      line({
        ...sessionRecord("unsupported-native"),
        ordinal: 0,
        payload: {
          ...sessionRecord("unsupported-native").payload,
          history_mode: "paginated"
        }
      })
    );
    await watcher.scanNow();
    const artifact = client.artifacts.get("unsupported-native")!;
    const prior = client.cursors.get(artifact.id)!.sourceOffset;
    appendFileSync(
      transcript,
      line({
        timestamp: "2099-01-01T00:00:01.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: {
          type: "item_completed",
          thread_id: "unsupported-native",
          turn_id: "turn-1",
          item: { type: "FutureItem", id: "future-1" }
        }
      })
    );
    await watcher.scanNow();
    expect(watcher.snapshot().lastErrorCode).toBe(
      "codex_completed_item_unsupported_type"
    );
    expect(client.cursors.get(artifact.id)!.sourceOffset).toBe(prior);
    expect(artifact.providerCursorOffset).toBe(statSync(transcript).size);
  });

  it("keeps journal cursors unchanged when a compressed replacement is incomplete", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const compressed = `${transcriptPath(root)}.zst`;
    const content =
      line(sessionRecord("truncated-compressed")) +
      line(userRecord("Original prompt")) +
      line(controlRecord());
    writeFileSync(compressed, zstdCompressSync(Buffer.from(content)));
    await watcher.scanNow();
    const artifact = { ...client.artifacts.get("truncated-compressed")! };
    const cursor = { ...client.cursors.get(artifact.id)! };
    const replacement = zstdCompressSync(
      Buffer.from(content + line(userRecord("Unfinished prompt")))
    );
    writeFileSync(compressed, replacement.subarray(0, -2));
    await watcher.scanNow();
    expect(watcher.snapshot().lastErrorCode).toBe(
      "codex_compressed_transcript_invalid"
    );
    expect(
      client.artifacts.get("truncated-compressed")!.providerCursorOffset
    ).toBe(artifact.providerCursorOffset);
    expect(client.cursors.get(artifact.id)!.sourceOffset).toBe(
      cursor.sourceOffset
    );
    expect(
      client.itemBatches
        .flat()
        .some((item) => item.rawText === "Unfinished prompt")
    ).toBe(false);
  });
  it("captures a compressed source once across plain/compressed storage changes", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const plain = transcriptPath(root);
    const compressed = `${plain}.zst`;
    const content =
      line(sessionRecord("compressed-session")) +
      line(userRecord("Compressed prompt")) +
      line(controlRecord());
    const encoded = zstdCompressSync(Buffer.from(content));
    writeFileSync(compressed, encoded);
    await watcher.scanNow();
    expect(watcher.snapshot().lastErrorCode).toBeNull();
    expect(client.artifacts.size).toBe(1);
    expect(
      client.itemBatches
        .flat()
        .some((item) => item.rawText === "Compressed prompt")
    ).toBe(true);
    const batches = client.itemBatches.length;
    writeFileSync(plain, content);
    await watcher.scanNow();
    unlinkSync(plain);
    await watcher.scanNow();
    expect(client.artifacts.size).toBe(1);
    expect(client.itemBatches).toHaveLength(batches);
    expect(readFileSync(compressed)).toEqual(encoded);
    await watcher.stop();
    expect(
      fs
        .readdirSync(path.join(root, "koed", "state"))
        .filter((entry) => entry.startsWith("codex-decoded-"))
    ).toEqual([]);
  });

  it("discovers compressed histories while preferring an existing regular plain sibling", async () => {
    const root = temporaryDirectory();
    const plain = transcriptPath(root);
    const compressed = `${plain}.zst`;
    writeFileSync(
      compressed,
      zstdCompressSync(Buffer.from(line(sessionRecord("compressed-discovery"))))
    );
    expect(await discoverCodexTranscripts(watcherConfig(root))).toEqual([
      compressed
    ]);
    writeFileSync(plain, line(sessionRecord("compressed-discovery")));
    expect(await discoverCodexTranscripts(watcherConfig(root))).toEqual([
      plain
    ]);
  });

  it("keeps baseline compressed history behind the historical admission frontier", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const plain = transcriptPath(root);
    const compressed = `${plain}.zst`;
    writeFileSync(
      compressed,
      zstdCompressSync(
        Buffer.from(
          line(
            sessionRecord(
              "old-compressed",
              "/fixture/project",
              "2026-01-01T00:00:00.000Z"
            )
          ) + line(userRecord("Older prompt"))
        )
      )
    );
    const candidates: CodexHistoricalCandidate[] = [];
    const watcher = trackedWatcher(client, watcherConfig(root), {
      offerCandidates(offered) {
        candidates.push(...offered);
      },
      selectionFor() {
        return undefined;
      }
    });
    await watcher.scanNow();
    await watcher.scanNow();
    expect(client.artifacts.size).toBe(0);
    expect(client.itemBatches).toHaveLength(0);
    expect(candidates).toContainEqual(
      expect.objectContaining({
        sourceSessionId: "old-compressed",
        redactedSourceLabel: path.basename(compressed)
      })
    );
  });

  it("recovers the history of a live-only Conversation after depth expansion", async () => {
    const root = temporaryDirectory();
    const file = transcriptPath(root);
    const id = "expanded-depth";
    const historicTime = "2025-01-01T00:00:00.000Z";
    const history = line(sessionRecord(id, "/fixture/project", historicTime));
    writeFileSync(file, history);
    const client = Object.assign(new FakeWatcherClient(), {
      effectiveCapturePolicy: async () => ({
        policy: { captureState: "enabled", visibility: "personal" }
      }),
      historicalImportAdmission: async () => ({ admitted: true }),
      lookupHistoricalImportSource: async () => {
        throw new MemoryApiError("not found", { status: 404 });
      },
      createHistoricalImportSource: vi.fn(async () => ({
        source: { id: "history-source" }
      }))
    });
    const offered = new Map<string, CodexHistoricalCandidate>();
    const observer: CodexHistoricalCandidateObserver = {
      offerCandidates(candidates) {
        for (const entry of candidates)
          offered.set(entry.sourceSessionId, entry);
      },
      selectionFor: () => undefined
    };
    const config = watcherConfig(root);
    const initial = trackedWatcher(client, config, observer);
    await initial.scanNow();
    await waitFor(() => offered.has(id));
    appendFileSync(
      file,
      line({
        ...userRecord("live update"),
        timestamp: new Date().toISOString()
      })
    );
    await initial.scanNow();
    await waitFor(() => client.artifacts.has(id));
    await initial.stop();
    offered.clear();

    const restarted = trackedWatcher(client, config, observer);
    await restarted.scanNow();
    await waitFor(() => offered.has(id));
    const entry = offered.get(id)!;
    expect(entry).toMatchObject({
      latestActivityAt: historicTime,
      frontierOffset: Buffer.byteLength(history)
    });
    const adapter = createCodexHistoricalProviderAdapter({
      client: client as unknown as MemoryApiClient
    });
    const [selection] = adapter.selectCandidates([entry], new Date());
    const primary = client.artifacts.get(id)!;
    const savedLiveItems = client.itemBatches.flat().length;
    const savedLiveCursor = primary.providerCursorOffset;
    const first = await adapter.processNextBatch({
      candidate: entry,
      selection: selection!,
      runId: "test-run"
    });
    const recovered = client.artifacts.get(`${id}:history`)!;
    expect(first).toMatchObject({
      state: "progress",
      selection: { artifactId: recovered.id }
    });
    expect(recovered).toMatchObject({
      sessionId: primary.sessionId,
      journalStartOffset: 0,
      liveStartOffset: Buffer.byteLength(history),
      providerCursorOffset: Buffer.byteLength(history)
    });
    expect(client.createHistoricalImportSource).toHaveBeenCalledWith(
      expect.objectContaining({ artifactId: recovered.id })
    );
    expect(client.artifacts.get(id)?.id).toBe(primary.id);
    expect(primary.journalStartOffset).toBe(Buffer.byteLength(history));
    expect(primary.providerCursorOffset).toBe(savedLiveCursor);
    expect(client.itemBatches.flat()).toHaveLength(savedLiveItems);
  });

  it.each(["parent", "subagent"])(
    "includes an older family member in the first historical offer when the %s is recent",
    async (recentThread) => {
      const root = temporaryDirectory();
      const now = new Date();
      const dayMs = 24 * 60 * 60 * 1_000;
      for (const thread of ["parent", "subagent"]) {
        const recent = thread === recentThread;
        const activity = new Date(now.getTime() - (recent ? 1 : 90) * dayMs);
        const record = sessionRecord(
          thread,
          "/fixture/project",
          activity.toISOString()
        );
        const file = transcriptPath(
          root,
          recent ? "rollout-2-recent.jsonl" : "rollout-1-older.jsonl"
        );
        writeFileSync(
          file,
          line({
            ...record,
            payload: {
              ...record.payload,
              ...(thread === "subagent" ? { parent_thread_id: "parent" } : {})
            }
          })
        );
        utimesSync(file, activity, activity);
      }
      const offers: string[][] = [];
      const watcher = trackedWatcher(
        new FakeWatcherClient(),
        watcherConfig(root, { maxFilesPerScan: 1 }),
        {
          offerCandidates(candidates) {
            offers.push(
              selectCodexConversationFamilies(candidates, now).map(
                (candidate) => candidate.sourceSessionId
              )
            );
          },
          selectionFor: () => undefined
        }
      );

      await watcher.scanNow();
      expect(offers).toEqual([]);

      await watcher.scanNow();
      await watcher.scanNow();
      expect(offers[0]).toEqual(["parent", "subagent"]);
    }
  );

  it("ingests a delayed compressed historical candidate after a plain replacement", async () => {
    const root = temporaryDirectory();
    const plain = transcriptPath(root, "rollout-delayed-storage.jsonl");
    const compressed = `${plain}.zst`;
    const content =
      line(
        sessionRecord(
          "delayed-storage",
          "/fixture/project",
          "2026-01-01T00:00:00.000Z"
        )
      ) + line(userRecord("Delayed history"));
    writeFileSync(compressed, zstdCompressSync(Buffer.from(content)));
    let offered: CodexHistoricalCandidate | undefined;
    const watcher = trackedWatcher(
      new FakeWatcherClient(),
      watcherConfig(root),
      {
        offerCandidates(candidates) {
          offered ??= candidates.find(
            (candidate) => candidate.sourceSessionId === "delayed-storage"
          );
        },
        selectionFor: () => undefined
      }
    );
    await watcher.scanNow();
    expect(offered?.transcriptPath).toBe(compressed);
    const consume = (readablePath: string) =>
      Promise.resolve(readFileSync(readablePath, "utf8"));
    writeFileSync(plain, content);
    unlinkSync(compressed);
    await expect(offered!.withTranscript!(consume)).resolves.toBe(content);
  });

  it("uses platform-delimited supported roots and rejects unsafe root scope", () => {
    const home = temporaryDirectory();
    const first = path.join(home, ".codex-a");
    const second = path.join(home, ".codex-b");

    expect(
      resolveCodexTranscriptWatcherConfig({
        HOME: home,
        MEMORY_CODEX_TRANSCRIPT_ROOTS: [first, second].join(path.delimiter)
      }).roots
    ).toEqual([first, second]);
    expect(() =>
      resolveCodexTranscriptWatcherConfig({
        HOME: home,
        MEMORY_CODEX_TRANSCRIPT_ROOTS: "relative/sessions"
      })
    ).toThrow("must be absolute");
    expect(() =>
      resolveCodexTranscriptWatcherConfig({ HOME: home, CODEX_HOME: home })
    ).toThrow("too broad");
  });

  const registerCodexInstance = (koedHome: string, executablePath: string) => {
    mkdirSync(path.join(koedHome, "config"), { recursive: true });
    writeFileSync(
      path.join(koedHome, "config", "ai-client-instances.json"),
      JSON.stringify({
        version: 1,
        instances: [
          {
            instanceId: "codex.default",
            driverId: "codex",
            displayName: "Codex",
            executablePath
          }
        ]
      })
    );
  };
  const codexExecutable = (directory: string): string => {
    const executable = path.join(directory, "bin", "codex");
    mkdirSync(path.dirname(executable), { recursive: true });
    writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
    return executable;
  };
  const codexCommandName = process.platform === "win32" ? "codex.cmd" : "codex";

  it("reads history metadata through the registered Codex executable when it is not on PATH", () => {
    const home = temporaryDirectory();
    const koedHome = path.join(home, "koed-home");
    const executable = codexExecutable(home);
    registerCodexInstance(koedHome, executable);

    expect(
      resolveCodexTranscriptWatcherConfig({
        HOME: home,
        KOED_HOME: koedHome,
        PATH: "/usr/bin:/bin"
      }).historyMetadata?.binary
    ).toBe(executable);
  });

  it("finds the registered Codex executable under the default Koed home", () => {
    const home = temporaryDirectory();
    const executable = codexExecutable(home);
    registerCodexInstance(path.join(home, ".koed"), executable);

    expect(
      resolveCodexTranscriptWatcherConfig({ HOME: home }).historyMetadata
        ?.binary
    ).toBe(executable);
  });

  it("keeps the Codex command name when no usable Codex instance is registered", () => {
    const home = temporaryDirectory();
    const koedHome = path.join(home, "koed-home");
    const env = { HOME: home, KOED_HOME: koedHome };

    expect(
      resolveCodexTranscriptWatcherConfig(env).historyMetadata?.binary
    ).toBe(codexCommandName);

    registerCodexInstance(koedHome, path.join(home, "missing", "codex"));

    expect(
      resolveCodexTranscriptWatcherConfig(env).historyMetadata?.binary
    ).toBe(codexCommandName);
  });

  it("discovers the newest timestamped transcript first", async () => {
    const root = temporaryDirectory();
    const oldTranscript = transcriptPath(root, "rollout-2026-01-01.jsonl");
    const newTranscript = transcriptPath(root, "rollout-2026-01-02.jsonl");
    writeFileSync(oldTranscript, line(sessionRecord("old")));
    writeFileSync(newTranscript, line(sessionRecord("new")));

    const discovered = await discoverCodexTranscripts(
      watcherConfig(root, { maxFilesPerScan: 1 })
    );

    expect(discovered).toEqual([newTranscript]);
  });

  it("rejects a configured directory alias that expands capture to the whole home", () => {
    const home = temporaryDirectory();
    const alias = path.join(home, "history-alias");
    symlinkSync(home, alias, "dir");
    expect(() =>
      resolveCodexTranscriptWatcherConfig({
        HOME: home,
        MEMORY_CODEX_TRANSCRIPT_ROOTS: alias
      })
    ).toThrow("too broad");
  });

  it.each([
    ["restart", "history"],
    ["restart", "live"],
    ["filesystem hint", "history"],
    ["filesystem hint", "live"],
    ["stale compressed hint", "history"],
    ["stale compressed hint", "live"]
  ])(
    "keeps one complete boundary across a discovery %s with %s registered first",
    async (mode, first) => {
      const root = temporaryDirectory();
      const transcript = transcriptPath(root, "rollout-z.jsonl");
      const initial =
        line(
          sessionRecord("handoff", "/missing/project", "2025-12-01T00:00:00Z")
        ) + line(userRecord("original"));
      writeFileSync(transcript, initial);
      writeFileSync(
        transcriptPath(root, "rollout-a.jsonl"),
        line(sessionRecord("other"))
      );
      const client = new FakeWatcherClient();
      const config = watcherConfig(root, { maxFilesPerScan: 1 });
      let selected:
        | { frontierOffset: number; frontierLine: number }
        | undefined;
      const observer: CodexHistoricalCandidateObserver = {
        offerCandidates(candidates) {
          const entry = candidates.find((c) => c.sourceSessionId === "handoff");
          if (entry)
            selected ??= {
              frontierOffset: entry.frontierOffset,
              frontierLine: 3
            };
        },
        selectionFor: (id) => (id === "handoff" ? selected : undefined)
      };
      const watch = vi.spyOn(fs, "watch");
      // Node 26 can retain the named fs.watch binding across a default-export spy.
      let watcher: ReturnType<typeof trackedWatcher>;
      let rootWatcher: fs.FSWatcher;
      try {
        syncBuiltinESMExports();
        watcher = trackedWatcher(client, config, observer);
        const result = watch.mock.results[0];
        if (result?.type !== "return")
          throw new Error("Root watch was not installed");
        rootWatcher = result.value;
      } finally {
        watch.mockRestore();
        syncBuiltinESMExports();
      }
      await watcher.scanNow();
      expect(watcher.snapshot().state).toBe("starting");
      if (mode === "restart") await watcher.stop();
      const middle = line(userRecord("during discovery", 2));
      const live = line(userRecord("after activation", 3));
      appendFileSync(transcript, middle + live.slice(0, 10));
      if (mode === "restart") {
        watcher = trackedWatcher(client, config, observer);
      } else {
        rootWatcher.emit(
          "change",
          "change",
          path.relative(config.roots[0]!, transcript)
        );
        if (mode === "stale compressed hint") {
          const compressed = `${transcript}.zst`;
          writeFileSync(compressed, zstdCompressSync(Buffer.from(initial)));
          rootWatcher.emit(
            "change",
            "change",
            path.relative(config.roots[0]!, compressed)
          );
        }
      }
      for (let i = 0; i < 3 && watcher.snapshot().state === "starting"; i++)
        await watcher.scanNow();
      expect(watcher.snapshot().state).toBe("running");
      const frontier = Buffer.byteLength(initial + middle);
      expect(selected?.frontierOffset).toBe(frontier);
      const registerHistory = () =>
        journalCodexHistoricalPrefix({
          client,
          sourceSessionId: "handoff",
          sourceSession: {
            externalSessionId: "handoff",
            sourceRuntime: "codex",
            captureMethod: "api",
            idempotencyKey: "handoff",
            metadata: {}
          },
          transcriptPath: transcript,
          context: { threadKind: "conversation", transcriptMetadata: {} },
          maxBytesPerBatch: 64 * 1024,
          liveStartOffset: frontier,
          liveStartLine: 3
        });
      if (first === "history") await registerHistory();
      appendFileSync(transcript, live.slice(10));
      await watcher.scanNow();
      if (first === "live") await registerHistory();
      const artifact = client.artifacts.get("handoff")!;
      expect(artifact).toMatchObject({
        journalStartOffset: 0,
        providerCursorOffset: frontier + Buffer.byteLength(live),
        liveStartOffset: frontier
      });
      expect(client.itemBatches.flat().map((item) => item.rawText)).toEqual([
        "after activation"
      ]);
    }
  );

  it("automatically completes a bounded activation cycle before ingesting live growth", async () => {
    const root = temporaryDirectory();
    const transcripts = Array.from({ length: 3 }, (_, index) => {
      const transcript = transcriptPath(
        root,
        `rollout-2026-01-0${index + 1}.jsonl`
      );
      writeFileSync(transcript, line(sessionRecord(`baseline-${index}`)));
      return transcript;
    });
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(
      client,
      watcherConfig(root, {
        debounceMs: 5,
        maxFilesPerScan: 1
      })
    );

    await waitFor(() => watcher.snapshot().state === "running");

    expect(watcher.snapshot().scans).toBeGreaterThan(1);
    expect(client.artifacts.size).toBe(0);

    appendFileSync(
      transcripts.at(-1)!,
      line(userRecord("live after activation"))
    );
    watcher.wake();

    await waitFor(() =>
      client.itemBatches
        .flat()
        .some((item) => item.rawText === "live after activation")
    );
  });

  it("rebuilds an interrupted discovery and resumes all files at the published boundary", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const files = Array.from({ length: 4 }, (_, i) => {
      const file = transcriptPath(root, `rollout-${i}.jsonl`);
      writeFileSync(file, line(sessionRecord(`resume-${i}`)));
      return file;
    });
    const config = watcherConfig(root, { maxFilesPerScan: 2 });
    const interrupted = trackedWatcher(client, config);
    await interrupted.scanNow();
    expect(interrupted.snapshot().state).toBe("starting");
    await interrupted.stop();
    for (const file of files) appendFileSync(file, line(userRecord("before")));
    const restarted = trackedWatcher(client, config);
    await restarted.scanNow();
    expect(restarted.snapshot().state).toBe("starting");
    for (let i = 0; i < 3 && restarted.snapshot().state === "starting"; i++)
      await restarted.scanNow();
    expect(restarted.snapshot().state).toBe("running");
    await restarted.stop();
    expect(client.itemBatches).toEqual([]);

    for (const [i, file] of files.entries())
      appendFileSync(file, line(userRecord(`after-${i}`, 2)));
    const active = trackedWatcher(client, config);
    await active.scanNow();
    await active.scanNow();
    expect(
      client.itemBatches
        .flat()
        .map((item) => item.rawText)
        .sort()
    ).toEqual(files.map((_, i) => `after-${i}`));
  });

  it("refreshes a stale directory snapshot after a Hook wake during a bounded live sweep", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(
      client,
      watcherConfig(root, {
        debounceMs: 25,
        maxFilesPerScan: 1
      })
    );

    // Activate while the transcript root is absent so no filesystem watcher can
    // provide an exact-path hint for the file created later in this test.
    await watcher.scanNow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const scansBeforeSweep = watcher.snapshot().scans;

    for (let index = 0; index < 12; index += 1) {
      writeFileSync(
        transcriptPath(root, `rollout-baseline-${index}.jsonl`),
        line(
          sessionRecord(
            `stale-baseline-${index}`,
            "/tmp/project",
            "2025-01-01T00:00:00.000Z"
          )
        )
      );
    }

    watcher.wake();
    await waitFor(() => watcher.snapshot().scans > scansBeforeSweep);

    const liveTranscript = transcriptPath(root, "rollout-zzzz-live.jsonl");
    writeFileSync(
      liveTranscript,
      line(sessionRecord("stale-snapshot-live")) +
        line(userRecord("discover me after refreshing the snapshot"))
    );
    watcher.wake();

    await waitFor(() => client.artifacts.has("stale-snapshot-live"), 3_000);
    expect(
      client.itemBatches
        .flat()
        .some(
          (item) => item.rawText === "discover me after refreshing the snapshot"
        )
    ).toBe(true);
  });

  it("reads one final byte for a complete large transcript boundary", () => {
    const root = temporaryDirectory();
    const transcript = transcriptPath(root);
    const content = Buffer.alloc(20 * 1024 * 1024, "x");
    content[content.length - 1] = 0x0a;
    writeFileSync(transcript, content);
    const readSync = vi.spyOn(fs, "readSync");

    expect(completeTranscriptBoundary(transcript)).toBe(content.length);
    expect(
      readSync.mock.calls.reduce((total, call) => total + call[1].byteLength, 0)
    ).toBe(1);
    readSync.mockRestore();
  });

  it("reads an oversized final record's own timestamp instead of falling back to the transcript's creation time", () => {
    const root = temporaryDirectory();
    const transcript = transcriptPath(root);
    const smallRecord = JSON.stringify({
      timestamp: "2026-06-01T00:00:00.000Z",
      type: "event_msg",
      payload: { type: "user_message", message: "small opening message" }
    });
    const hugeRecord = JSON.stringify({
      timestamp: "2026-08-17T00:00:00.000Z",
      type: "event_msg",
      payload: { type: "agent_message", message: "x".repeat(1_100_000) }
    });
    const content = `${smallRecord}\n${hugeRecord}\n`;
    writeFileSync(transcript, content);
    const boundary = completeTranscriptBoundary(transcript);
    const context = {
      threadKind: "conversation" as const,
      transcriptMetadata: { timestamp: "2026-01-01T00:00:00.000Z" }
    };

    // A 1MB window landing entirely inside the >1MB trailing record used to
    // find no earlier newline to align on and silently fall back to the
    // transcript's creation timestamp, making a recently active
    // Conversation with one large record look 30+ days stale.
    const latestActivityAt = latestTranscriptActivity(
      transcript,
      boundary,
      1_048_576,
      context
    );

    expect(latestActivityAt).toBe("2026-08-17T00:00:00.000Z");
  });

  it("gives a fresh Codex Conversation time to record its Git Anchor before first registration", async () => {
    const root = temporaryDirectory();
    const projectRoot = path.join(root, "repo");
    mkdirSync(projectRoot);
    execFileSync("git", ["-C", projectRoot, "init", "--initial-branch=main"], {
      stdio: "ignore"
    });
    const withHook = transcriptPath(root, "rollout-hook.jsonl");
    const withoutHook = transcriptPath(root, "rollout-no-hook.jsonl");
    const config = watcherConfig(root);
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, config);
    await watcher.scanNow();

    const startedAt = Date.now() + 10;
    const timestamp = new Date(startedAt).toISOString();
    const now = vi.spyOn(Date, "now").mockReturnValue(startedAt + 100);
    try {
      for (const [file, id] of [
        [withHook, "with-hook"],
        [withoutHook, "without-hook"]
      ] as const) {
        writeFileSync(
          file,
          line(sessionRecord(id, projectRoot, timestamp)) +
            line({ ...userRecord("Fresh Conversation"), timestamp })
        );
      }

      await watcher.scanNow();
      expect(client.sourceSessions).toHaveLength(0);

      await recordCaptureHookFolder(
        { KOED_HOME: config.koedHome },
        {
          sourceSessionId: "with-hook",
          cwd: projectRoot,
          hookEventName: "SessionStart",
          sessionStartSource: "startup"
        },
        []
      );
      await watcher.scanNow();
      expect(client.sourceSessions).toMatchObject([
        {
          externalSessionId: "with-hook",
          repositoryIdentity: { kind: "device_local_repository" }
        }
      ]);

      now.mockReturnValue(startedAt + 11_000);
      await watcher.scanNow();
      expect(client.sourceSessions).toMatchObject([
        { externalSessionId: "with-hook" },
        {
          externalSessionId: "without-hook",
          repositoryIdentity: { kind: "unresolved" }
        }
      ]);
    } finally {
      now.mockRestore();
    }
  });

  it("registers an opaque catalogued Project identity with the source session", async () => {
    const root = temporaryDirectory();
    const projectRoot = path.join(root, "project");
    mkdirSync(projectRoot, { recursive: true });
    const transcript = transcriptPath(root);
    writeFileSync(transcript, line(sessionRecord("catalogued", projectRoot)));
    const koedHome = path.join(root, "koed");
    const discovered = (
      await discoverProjectMetadata(
        resolveKoedServerPaths({ KOED_HOME: koedHome }),
        { cwd: projectRoot }
      )
    ).project!;
    await recordCaptureHookFolder(
      { KOED_HOME: koedHome },
      {
        sourceSessionId: "catalogued",
        cwd: projectRoot,
        hookEventName: "SessionStart",
        sessionStartSource: "startup"
      },
      []
    );
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));

    await watcher.scanNow();
    appendFileSync(transcript, line(userRecord("catalogued project prompt")));
    await watcher.scanNow();

    expect(client.sourceSessions.at(-1)).toMatchObject({
      cwd: projectRoot,
      repositoryIdentity: {
        kind: "non_git_project",
        checkoutId: discovered.repository!.checkoutId
      },
      metadata: {
        localProjectId: discovered.localProjectId,
        projectName: discovered.displayName,
        projectPath: projectRoot
      },
      detectedProjects: [
        {
          id: discovered.localProjectId,
          name: discovered.displayName,
          path: projectRoot
        }
      ]
    });
  });

  it("resolves Codex capture from a subdirectory and worktree with the same selected anchor", async () => {
    const root = temporaryDirectory();
    const repo = path.join(root, "repository");
    mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    git("init", "--initial-branch=main");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "--allow-empty",
      "-m",
      "fixture"
    );
    git(
      "remote",
      "add",
      "origin",
      "https://github.com/example/recall-fixture.git"
    );
    const subdirectory = path.join(repo, "packages", "example");
    mkdirSync(subdirectory, { recursive: true });
    const worktree = path.join(root, "worktree");
    git("worktree", "add", "-b", "preview", worktree);
    const config = watcherConfig(root);
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, config);
    for (const [sessionId, cwd] of [
      ["repo-main", subdirectory],
      ["repo-worktree", worktree]
    ]) {
      const transcript = transcriptPath(root, `rollout-${sessionId}.jsonl`);
      writeFileSync(transcript, line(sessionRecord(sessionId!, cwd)));
      await recordCaptureHookFolder(
        { KOED_HOME: config.koedHome },
        {
          sourceSessionId: sessionId,
          cwd,
          hookEventName: "SessionStart",
          sessionStartSource: "startup"
        },
        []
      );
      await watcher.scanNow();
      appendFileSync(
        transcript,
        line(userRecord("Use the distinctive cobalt release protocol."))
      );
      await watcher.scanNow();
    }
    const registrations = client.sourceSessions.filter((entry) =>
      ["repo-main", "repo-worktree"].includes(String(entry.externalSessionId))
    );
    const first = registrations.find(
      (entry) => entry.externalSessionId === "repo-main"
    )!;
    const second = registrations.find(
      (entry) => entry.externalSessionId === "repo-worktree"
    )!;
    expect(first).toMatchObject({
      cwd: subdirectory,
      repositoryIdentity: {
        kind: "portable_repository",
        root: fs.realpathSync(repo),
        branch: "main"
      }
    });
    expect(second).toMatchObject({
      cwd: worktree,
      repositoryIdentity: {
        kind: "portable_repository",
        root: fs.realpathSync(worktree),
        branch: "preview"
      }
    });
    const firstIdentity = first.repositoryIdentity as {
      key: string;
      checkoutId: string;
    };
    const secondIdentity = second.repositoryIdentity as {
      key: string;
      checkoutId: string;
    };
    expect(firstIdentity.key).toBe(secondIdentity.key);
    expect(firstIdentity.checkoutId).not.toBe(secondIdentity.checkoutId);
  });

  it("preserves an explicit startup selection over native origin after remotes change before ingestion", async () => {
    const root = temporaryDirectory();
    const cwd = path.join(root, "checkout");
    mkdirSync(cwd);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
    git("init");
    git("remote", "add", "origin", "https://example.test/team/origin.git");
    git("remote", "add", "chosen", "https://example.test/team/selected.git");
    const config = watcherConfig(root);
    const env = { KOED_HOME: config.koedHome };
    const paths = resolveKoedServerPaths(env);
    const discovered = (await discoverProjectMetadata(paths, { cwd })).project!;
    await setProjectRepositoryAnchor(paths, {
      localProjectId: discovered.localProjectId,
      expectedCheckoutId: discovered.repository!.checkoutId!,
      remoteName: "chosen"
    });
    const transcript = transcriptPath(root);
    const record = sessionRecord("selected-delayed", cwd);
    writeFileSync(
      transcript,
      line({
        ...record,
        payload: {
          ...record.payload,
          git: {
            repository_url: "https://example.test/team/origin.git",
            branch: "main"
          }
        }
      })
    );
    await recordCaptureHookFolder(
      env,
      {
        sourceSessionId: "selected-delayed",
        cwd,
        hookEventName: "SessionStart",
        sessionStartSource: "startup"
      },
      []
    );
    git("remote", "set-url", "chosen", "https://example.test/team/later.git");
    git("remote", "add", "upstream", "https://example.test/team/upstream.git");
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, config);
    await watcher.scanNow();
    appendFileSync(transcript, line(userRecord("selected startup source")));
    await watcher.scanNow();
    expect(client.sourceSessions.at(-1)).toMatchObject({
      repositoryIdentity: {
        key: sharedRewritePolicy.normalizeGitRemoteUrl(
          "https://example.test/team/selected.git"
        ).fingerprint,
        reason: "local_selection",
        selectedRemote: "chosen"
      }
    });
    appendFileSync(transcript, line(userRecord("continued source")));
    await watcher.scanNow();
    expect(client.sourceSessions.at(-1)?.repositoryIdentity).toEqual(
      client.sourceSessions[0]?.repositoryIdentity
    );
  });

  it.each([false, true])(
    "uses source-time evidence for delayed first live ingestion after checkout replacement (native Git: %s)",
    async (nativeGit) => {
      const root = temporaryDirectory();
      const cwd = path.join(root, "checkout");
      mkdirSync(cwd);
      const transcript = transcriptPath(root);
      const record = sessionRecord("delayed-context", cwd);
      writeFileSync(
        transcript,
        line({
          ...record,
          payload: {
            ...record.payload,
            ...(nativeGit
              ? {
                  git: {
                    repository_url: "https://example.test/team/original.git",
                    branch: "original"
                  }
                }
              : {})
          }
        })
      );
      rmSync(cwd, { recursive: true });
      mkdirSync(cwd);
      execFileSync("git", ["-C", cwd, "init"], { stdio: "pipe" });
      execFileSync(
        "git",
        [
          "-C",
          cwd,
          "remote",
          "add",
          "upstream",
          "https://example.test/team/replacement.git"
        ],
        { stdio: "pipe" }
      );
      const client = new FakeWatcherClient();
      const watcher = trackedWatcher(client, watcherConfig(root));
      await watcher.scanNow();
      appendFileSync(transcript, line(userRecord("delayed capture evidence")));
      await watcher.scanNow();
      expect(client.sourceSessions.at(-1)).toMatchObject({
        cwd,
        repositoryIdentity: {
          kind: nativeGit ? "portable_repository" : "unresolved",
          key: nativeGit
            ? sharedRewritePolicy.normalizeGitRemoteUrl(
                "https://example.test/team/original.git"
              ).fingerprint
            : null,
          root: null,
          branch: nativeGit ? "original" : null
        }
      });
      expect(
        client.itemBatches
          .flat()
          .some((item) => item.rawText === "delayed capture evidence")
      ).toBe(true);
    }
  );

  it("stores normalized lineage for native Codex guardian sessions", async () => {
    const root = temporaryDirectory();
    const transcript = transcriptPath(root);
    const parentThreadId = "019fd15a-eaf3-7ea3-94e3-451dac881974";
    writeFileSync(
      transcript,
      line({
        timestamp: "2099-01-01T00:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "019fd173-d3cd-7753-84a4-421d8010f356",
          cwd: "/tmp/project",
          timestamp: "2099-01-01T00:00:00.000Z",
          thread_source: "subagent",
          parent_thread_id: parentThreadId,
          source: { subagent: { other: "guardian" } }
        }
      })
    );
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));

    await watcher.scanNow();
    appendFileSync(transcript, line(userRecord("approval history")));
    await watcher.scanNow();

    expect(client.sourceSessions.at(-1)).toMatchObject({
      metadata: {
        threadKind: "subagent",
        parentThreadId
      }
    });
  });

  it("starts an existing transcript at the activation frontier", async () => {
    const root = temporaryDirectory();
    const transcript = transcriptPath(root);
    const initial = line(sessionRecord("existing"));
    writeFileSync(transcript, initial);
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));

    await watcher.scanNow();
    expect(client.artifacts.has("existing")).toBe(false);
    expect(client.itemBatches).toHaveLength(0);
    expect(client.sessionCalls).toBe(0);
    expect(client.policyRequests).toHaveLength(0);

    const appended = line(userRecord("captured after activation"));
    appendFileSync(transcript, appended);
    await watcher.scanNow();

    const artifact = client.artifacts.get("existing")!;
    expect(artifact.journalStartOffset).toBe(Buffer.byteLength(initial));
    expect(artifact.journalStartLine).toBe(1);
    expect(artifact.liveStartOffset).toBe(Buffer.byteLength(initial));
    expect(client.segments.get(artifact.id)).toHaveLength(1);
    expect(client.segments.get(artifact.id)?.[0]?.sourceStartOffset).toBe(
      Buffer.byteLength(initial)
    );
    expect(client.segments.get(artifact.id)).toHaveLength(1);
    expect(
      Buffer.from(client.segments.get(artifact.id)![0]!.bytesBase64, "base64")
    ).toEqual(Buffer.from(appended));
    expect(client.itemBatches.flat()).toHaveLength(1);
    expect(client.sessionCalls).toBe(1);
    expect(client.policyRequests).toHaveLength(1);
  });

  it.each(["before", "after"])(
    "resumes from a compressed replacement when first discovered %s activation",
    async (discovery) => {
      const root = temporaryDirectory();
      const plain = transcriptPath(root, "rollout-baseline-storage.jsonl");
      const initial =
        line(
          sessionRecord(
            "baseline-storage",
            "/fixture/project",
            "2026-01-01T00:00:00.000Z"
          )
        ) + line(userRecord("Before activation"));
      const client = new FakeWatcherClient();
      const first = trackedWatcher(client, watcherConfig(root));
      if (discovery === "after") await first.scanNow();
      writeFileSync(plain, initial);
      await first.scanNow();
      await first.stop();
      expect(client.artifacts.size).toBe(0);

      const appended = line(userRecord("After activation"));
      writeFileSync(
        `${plain}.zst`,
        zstdCompressSync(Buffer.from(initial + appended))
      );
      unlinkSync(plain);
      const restarted = trackedWatcher(client, watcherConfig(root));
      await restarted.scanNow();

      const artifact = client.artifacts.get("baseline-storage")!;
      expect(artifact.liveStartOffset).toBe(Buffer.byteLength(initial));
      expect(artifact.liveStartLine).toBe(2);
      expect(client.itemBatches.flat().map((item) => item.rawText)).toEqual([
        "After activation"
      ]);
    }
  );

  it("defers a compressed replacement whose bytes before the frontier changed", async () => {
    const root = temporaryDirectory();
    const plain = transcriptPath(root, "rollout-rewritten-storage.jsonl");
    const header = line(
      sessionRecord(
        "rewritten-storage",
        "/fixture/project",
        "2026-01-01T00:00:00.000Z"
      )
    );
    writeFileSync(plain, header + line(userRecord("Original turn")));
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();

    writeFileSync(
      `${plain}.zst`,
      zstdCompressSync(
        Buffer.from(
          header +
            line(userRecord("Rewritten turn")) +
            line(userRecord("Later turn"))
        )
      )
    );
    unlinkSync(plain);
    await watcher.scanNow();

    expect(client.artifacts.size).toBe(0);
    expect(client.itemBatches).toHaveLength(0);
  });

  it.each([false, true])(
    "shares the durable frontier and source-time assignment when old history grows (Git metadata: %s)",
    async (knownRepository) => {
      const root = temporaryDirectory();
      const transcript = transcriptPath(root, "rollout-history-race.jsonl");
      const startedAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1_000);
      const activityAt = new Date(Date.now() - 24 * 60 * 60 * 1_000);
      const initial =
        line({
          ...sessionRecord(
            "history-race",
            "/missing/project",
            startedAt.toISOString()
          ),
          payload: {
            ...sessionRecord(
              "history-race",
              "/missing/project",
              startedAt.toISOString()
            ).payload,
            ...(knownRepository
              ? {
                  git: {
                    repository_url: "https://example.test/team/original.git",
                    branch: "main"
                  }
                }
              : {})
          }
        }) +
        line({
          ...userRecord("long-running historical prompt"),
          timestamp: activityAt.toISOString()
        });
      writeFileSync(transcript, initial);
      const selections = new Map<
        string,
        { frontierOffset: number; frontierLine: number }
      >();
      let offeredProjectName: string | undefined;
      const observer: CodexHistoricalCandidateObserver = {
        offerCandidates(candidates) {
          for (const candidate of candidates) {
            selections.set(candidate.sourceSessionId, {
              frontierOffset: candidate.frontierOffset,
              frontierLine: 2
            });
            offeredProjectName = candidate.projectName;
            expect(candidate.sourceSession.repositoryIdentity).toMatchObject({
              kind: knownRepository ? "portable_repository" : "unresolved",
              root: null
            });
          }
        },
        selectionFor(sourceSessionId) {
          return selections.get(sourceSessionId);
        }
      };
      const client = new FakeWatcherClient();
      const watcher = trackedWatcher(client, watcherConfig(root), observer);

      await watcher.scanNow();
      expect(selections.get("history-race")?.frontierOffset).toBe(
        Buffer.byteLength(initial)
      );
      expect(offeredProjectName).toBe("Unassigned");

      const appended = line(userRecord("live while history is pending"));
      appendFileSync(transcript, appended);
      await watcher.scanNow();

      expect(client.sourceSessions.at(-1)).toMatchObject({
        repositoryIdentity: {
          kind: knownRepository ? "portable_repository" : "unresolved",
          root: null
        }
      });
      const artifact = client.artifacts.get("history-race")!;
      expect(artifact.journalStartOffset).toBe(0);
      expect(artifact.liveStartOffset).toBe(Buffer.byteLength(initial));
      expect(artifact.liveStartLine).toBe(2);
      expect(
        Buffer.from(client.segments.get(artifact.id)![0]!.bytesBase64, "base64")
      ).toEqual(Buffer.from(initial + appended));
      expect(client.itemBatches.flat().map((item) => item.rawText)).toEqual([
        "live while history is pending"
      ]);
    }
  );

  it("journals a post-activation source from byte zero", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();

    const transcript = transcriptPath(root, "rollout-new.jsonl");
    const content =
      line(
        sessionRecord("new-source", "/tmp/project", "2099-01-01T00:00:00Z")
      ) + line(userRecord("first prompt"));
    writeFileSync(transcript, content);
    await watcher.scanNow();

    const artifact = client.artifacts.get("new-source")!;
    expect(artifact.journalStartOffset).toBe(0);
    expect(
      Buffer.from(client.segments.get(artifact.id)![0]!.bytesBase64, "base64")
    ).toEqual(Buffer.from(content));
    expect(client.itemBatches.flat().length).toBeGreaterThan(0);
  });

  it("rediscovers a selected source moved within a supported root", async () => {
    const root = temporaryDirectory();
    const original = transcriptPath(root, "rollout-before-move.jsonl");
    const initial =
      line(
        sessionRecord(
          "moved-history",
          "/missing/project",
          new Date(Date.now() - 24 * 60 * 60 * 1_000).toISOString()
        )
      ) + line(userRecord("before move"));
    writeFileSync(original, initial);
    const selections = new Map<string, { frontierOffset: number }>();
    const observer: CodexHistoricalCandidateObserver = {
      offerCandidates(candidates) {
        for (const entry of candidates) {
          if (!selections.has(entry.sourceSessionId)) {
            selections.set(entry.sourceSessionId, {
              frontierOffset: entry.frontierOffset
            });
          }
        }
      },
      selectionFor(sourceSessionId) {
        const selected = selections.get(sourceSessionId);
        return selected ? { ...selected, frontierLine: 2 } : undefined;
      }
    };
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root), observer);
    await watcher.scanNow();

    const moved = path.join(path.dirname(original), "rollout-after-move.jsonl");
    renameSync(original, moved);
    appendFileSync(moved, line(userRecord("after move")));
    await watcher.scanNow();

    const artifact = client.artifacts.get("moved-history")!;
    expect(artifact.journalStartOffset).toBe(0);
    expect(artifact.liveStartOffset).toBe(Buffer.byteLength(initial));
    expect(client.itemBatches.flat().map((item) => item.rawText)).toEqual([
      "after move"
    ]);
  });

  it("revalidates historical source confinement and identity for each batch", async () => {
    const root = temporaryDirectory();
    const outside = temporaryDirectory();
    const transcript = transcriptPath(
      root,
      "rollout-historical-identity.jsonl"
    );
    const original =
      line(sessionRecord("historical-identity")) +
      line(userRecord("Original history"));
    writeFileSync(transcript, original);
    let offered: CodexHistoricalCandidate | undefined;
    const observer: CodexHistoricalCandidateObserver = {
      offerCandidates(candidates) {
        offered ??= candidates.find(
          (candidate) => candidate.sourceSessionId === "historical-identity"
        );
      },
      selectionFor: () => undefined
    };
    const watcher = trackedWatcher(
      new FakeWatcherClient(),
      watcherConfig(root),
      observer
    );
    await watcher.scanNow();
    expect(offered?.withTranscript).toBeDefined();
    const consume = vi.fn(async (readablePath: string) =>
      readFileSync(readablePath, "utf8")
    );
    await expect(offered!.withTranscript!(consume)).resolves.toBe(original);
    writeFileSync(
      transcript,
      line(sessionRecord("different-session")) +
        line(userRecord("Other history"))
    );
    consume.mockClear();
    await expect(offered!.withTranscript!(consume)).rejects.toThrow(
      "transcript_source_changed"
    );
    expect(consume).not.toHaveBeenCalled();
    writeFileSync(transcript, original);
    writeFileSync(path.join(outside, path.basename(transcript)), original);
    renameSync(
      path.dirname(transcript),
      `${path.dirname(transcript)}-original`
    );
    symlinkSync(outside, path.dirname(transcript), "dir");
    await expect(offered!.withTranscript!(consume)).rejects.toThrow(
      "transcript_source_outside_roots"
    );
    expect(consume).not.toHaveBeenCalled();
  });

  it("keeps a deleted selected source path-free and retryable", async () => {
    const root = temporaryDirectory();
    const transcript = transcriptPath(root, "rollout-deleted-history.jsonl");
    writeFileSync(
      transcript,
      line(
        sessionRecord(
          "deleted-history",
          "/missing/project",
          new Date(Date.now() - 24 * 60 * 60 * 1_000).toISOString()
        )
      )
    );
    let selection: { frontierOffset: number; frontierLine: number } | undefined;
    const observer: CodexHistoricalCandidateObserver = {
      offerCandidates(candidates) {
        const offered = candidates.find(
          (entry) => entry.sourceSessionId === "deleted-history"
        );
        if (offered && !selection) {
          selection = {
            frontierOffset: offered.frontierOffset,
            frontierLine: 1
          };
        }
      },
      selectionFor: () => selection
    };
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root), observer);
    await watcher.scanNow();
    unlinkSync(transcript);

    await expect(watcher.scanNow()).resolves.toBeUndefined();
    expect(selection).toBeDefined();
    expect(client.artifacts.has("deleted-history")).toBe(false);
    expect(JSON.stringify(watcher.snapshot())).not.toContain(root);
  });

  it("does not rewind either cursor after a selected source is truncated", async () => {
    const root = temporaryDirectory();
    const transcript = transcriptPath(root, "rollout-truncated-history.jsonl");
    const initial =
      line(
        sessionRecord(
          "truncated-history",
          "/missing/project",
          new Date(Date.now() - 24 * 60 * 60 * 1_000).toISOString()
        )
      ) + line(userRecord("historical"));
    writeFileSync(transcript, initial);
    let frontierOffset: number | undefined;
    const observer: CodexHistoricalCandidateObserver = {
      offerCandidates(candidates) {
        frontierOffset ??= candidates.find(
          (entry) => entry.sourceSessionId === "truncated-history"
        )?.frontierOffset;
      },
      selectionFor: () =>
        frontierOffset === undefined
          ? undefined
          : { frontierOffset, frontierLine: 2 }
    };
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root), observer);
    await watcher.scanNow();
    appendFileSync(transcript, line(userRecord("live")));
    await watcher.scanNow();
    const before = { ...client.artifacts.get("truncated-history")! };
    const cursorBefore = { ...client.cursors.get(before.id)! };

    writeFileSync(transcript, initial.slice(0, 1));
    await watcher.scanNow();

    expect(client.artifacts.get("truncated-history")).toMatchObject({
      providerCursorOffset: before.providerCursorOffset,
      liveStartOffset: before.liveStartOffset
    });
    expect(client.cursors.get(before.id)).toMatchObject({
      sourceOffset: cursorBefore.sourceOffset
    });
    expect(watcher.snapshot().lastErrorCode).toBe("transcript_truncated");
  });

  it.each([false, true])(
    "baselines an old source first discovered after empty-root activation (future-only=%s)",
    async (futureCaptureOnly) => {
      const root = temporaryDirectory();
      const client = new FakeWatcherClient();
      const watcher = trackedWatcher(client, {
        ...watcherConfig(root),
        futureCaptureOnly
      });
      await watcher.scanNow();

      const transcript = transcriptPath(root, "rollout-late-old.jsonl");
      const initial =
        line(
          sessionRecord(
            "late-old-source",
            "/tmp/project",
            "2026-01-01T00:00:00.000Z"
          )
        ) + line(userRecord("historical prompt"));
      writeFileSync(transcript, initial);
      await watcher.scanNow();

      expect(client.artifacts.has("late-old-source")).toBe(false);
      expect(client.itemBatches).toHaveLength(0);

      const appended = line(userRecord("captured after discovery"));
      appendFileSync(transcript, appended);
      await watcher.scanNow();

      const artifact = client.artifacts.get("late-old-source")!;
      expect(artifact.liveStartOffset).toBe(Buffer.byteLength(initial));
      expect(artifact.journalStartOffset).toBe(Buffer.byteLength(initial));
      expect(
        (client.segments.get(artifact.id) ?? [])
          .map((segment) =>
            Buffer.from(segment.bytesBase64, "base64").toString()
          )
          .join("")
      ).toBe(appended);
      expect(client.itemBatches.flat()).toHaveLength(1);
      expect(client.itemBatches.flat()[0]).toMatchObject({
        rawText: "captured after discovery"
      });
    }
  );

  it("rejects a remote journal predating headless consent even when its upload cursor is current", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, {
      ...watcherConfig(root),
      futureCaptureOnly: true
    });
    await watcher.scanNow();
    const transcript = transcriptPath(root, "rollout-prior-remote.jsonl");
    const initial =
      line(
        sessionRecord(
          "prior-remote",
          "/tmp/project",
          "2026-01-01T00:00:00.000Z"
        )
      ) + line(userRecord("pre-consent source"));
    writeFileSync(transcript, initial);
    await watcher.scanNow();
    await client.ensureConversationSourceArtifact({
      externalSessionId: "prior-remote",
      sourceSession: { cwd: "/tmp/project" },
      journalStartOffset: 0,
      journalStartLine: 0,
      liveStartOffset: 0,
      liveStartLine: 0,
      currentSourceLength: Buffer.byteLength(initial),
      sourceFingerprint: "prior-source"
    });
    client.artifacts.get("prior-remote")!.providerCursorOffset =
      Buffer.byteLength(initial);
    appendFileSync(transcript, line(userRecord("later activity")));
    await watcher.scanNow();
    expect(watcher.snapshot().lastErrorCode).toBe(
      "codex_source_precedes_capture_consent"
    );
    expect(client.itemBatches).toHaveLength(0);
    expect(
      client.segments.get(client.artifacts.get("prior-remote")!.id)
    ).toHaveLength(0);
  });

  it.each([false, true])(
    "journals an active Conversation without consuming its live tail (concurrent append: %s)",
    async (concurrent) => {
      const root = temporaryDirectory();
      const transcript = transcriptPath(root);
      const sourceSessionId = "active-history";
      const prefix =
        line(sessionRecord(sourceSessionId, root)) +
        line(userRecord("Old prompt"));
      const tail = line(userRecord("Live prompt"));
      writeFileSync(transcript, prefix + tail);
      const client = new FakeWatcherClient();
      if (concurrent) {
        const append = client.appendConversationSourceSegment.bind(client);
        const bytes = Buffer.from(prefix + tail);
        vi.spyOn(
          client,
          "appendConversationSourceSegment"
        ).mockImplementationOnce(async (id, request) => {
          expect(request.sourceEndOffset).toBe(Buffer.byteLength(prefix));
          await append(id, {
            ...request,
            sourceEndOffset: bytes.length,
            sourceEndLine: 3,
            plaintextDigest: createHash("sha256").update(bytes).digest("hex"),
            plaintextSize: bytes.length,
            bytesBase64: bytes.toString("base64")
          });
          throw new MemoryApiError(
            "Conversation source segment replay conflict",
            { status: 409 }
          );
        });
      }
      const input = {
        client,
        sourceSessionId,
        sourceSession: {
          externalSessionId: sourceSessionId,
          sourceRuntime: "codex" as const,
          captureMethod: "api" as const,
          idempotencyKey: sourceSessionId,
          metadata: {}
        },
        transcriptPath: transcript,
        context: {
          threadKind: "conversation" as const,
          transcriptMetadata: {}
        },
        maxBytesPerBatch: 64 * 1024,
        liveStartOffset: Buffer.byteLength(prefix),
        liveStartLine: 2
      };
      const { artifact } = await journalCodexHistoricalPrefix(input);
      expect(artifact.providerCursorOffset).toBe(
        Buffer.byteLength(concurrent ? prefix + tail : prefix)
      );
      expect(client.itemBatches).toEqual([]);
      expect(client.cursors.size).toBe(0);

      await expect(
        journalCodexHistoricalPrefix({
          ...input,
          expectedArtifactId: "replaced-artifact"
        })
      ).rejects.toThrow("codex_historical_source_replaced");
      expect(client.segments.get(artifact.id)).toHaveLength(1);

      await ingestCodexTranscriptJournal(input);
      expect(client.cursors.get(artifact.id)?.sourceOffset).toBe(
        Buffer.byteLength(prefix + tail)
      );
      expect(client.itemBatches.flat().map((item) => item.rawText)).toEqual([
        "Live prompt"
      ]);

      const savedSegments = client.segments.get(artifact.id)?.length;
      writeFileSync(
        transcript,
        (prefix + tail).replace("Live prompt", "Next prompt")
      );
      await expect(
        journalCodexHistoricalPrefix({
          ...input,
          expectedArtifactId: artifact.id
        })
      ).rejects.toThrow("codex_historical_source_replaced");
      expect(client.segments.get(artifact.id)).toHaveLength(savedSegments!);
    }
  );

  it("commits exact source bytes before canonical rows and cursor", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    const content =
      line(sessionRecord("ordered")) + line(userRecord("exact bytes"));
    writeFileSync(transcript, content);

    await watcher.scanNow();

    expect(client.operationOrder).toEqual([
      "journal",
      "canonical_items",
      "projection",
      "canonical_cursor"
    ]);
  });

  it("never journals a partial final JSONL record", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    const complete = line(sessionRecord("partial"));
    writeFileSync(transcript, `${complete}{"type":"event_msg"`);

    await watcher.scanNow();
    const artifact = client.artifacts.get("partial")!;
    expect(artifact.providerCursorOffset).toBe(Buffer.byteLength(complete));

    const remainder = line({
      type: "event_msg",
      timestamp: "2026-01-01T00:00:01.000Z",
      payload: { type: "user_message", message: "complete" }
    }).replace('{"type":"event_msg"', "");
    appendFileSync(transcript, remainder);
    await watcher.scanNow();
    expect(artifact.providerCursorOffset).toBe(statSync(transcript).size);
  });

  it("keeps one oversized JSONL record intact within the source segment limit", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(
      client,
      watcherConfig(root, { maxBytesPerBatch: 512 })
    );
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    const oversizedRecord = line(
      userRecord(`whole-record-${"x".repeat(2 * 1024)}`)
    );
    const content =
      line(sessionRecord("oversized-record")) +
      oversizedRecord +
      line(userRecord("following record"));
    writeFileSync(transcript, content);

    await watcher.scanNow();
    await watcher.scanNow();

    const artifact = client.artifacts.get("oversized-record")!;
    const segments = client.segments.get(artifact.id)!;
    const decoded = segments.map((segment) =>
      Buffer.from(segment.bytesBase64, "base64").toString("utf8")
    );
    expect(decoded).toContain(oversizedRecord);
    expect(decoded.join("")).toBe(content);
    expect(artifact.providerCursorOffset).toBe(Buffer.byteLength(content));
  });

  it("advances bounded journal pages toward a later turn boundary", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const config = watcherConfig(root, { maxBytesPerBatch: 512 });
    const watcher = trackedWatcher(client, config);
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    const content =
      line(sessionRecord("bounded-turn-boundary")) +
      Array.from({ length: 8 }, (_, index) =>
        line(
          userRecord(`bounded record ${index} ${"x".repeat(256)}`, index + 2)
        )
      ).join("") +
      line(assistantResponseRecord("bounded final answer"));
    writeFileSync(transcript, content);
    signalCodexTranscriptWatcher(
      { KOED_HOME: config.koedHome },
      {
        sourceSessionId: "bounded-turn-boundary",
        transcriptPath: transcript,
        turnBoundary: true
      }
    );

    for (let attempt = 0; attempt < 12; attempt += 1) {
      await watcher.scanNow();
      if (
        client.itemBatches
          .flat()
          .some(
            (item) =>
              item.sourceAdapterVersion === "codex-hook-signal-v1" &&
              item.sourceEventType === "turn_completed"
          )
      ) {
        break;
      }
    }

    const artifact = client.artifacts.get("bounded-turn-boundary")!;
    expect(watcher.snapshot().lastErrorCode).toBeNull();
    expect(artifact.providerCursorOffset).toBe(Buffer.byteLength(content));
    expect(client.cursors.get(artifact.id)?.sourceOffset).toBe(
      artifact.providerCursorOffset
    );
    expect(
      client.itemBatches
        .flat()
        .filter(
          (item) =>
            item.sourceAdapterVersion === "codex-hook-signal-v1" &&
            item.sourceEventType === "turn_completed"
        )
    ).toHaveLength(1);
  });

  it("replays durable journal bytes after Projection failure without appending twice", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    writeFileSync(
      transcript,
      line(sessionRecord("replay")) + line(userRecord("durable"))
    );
    client.failProjection = true;

    await watcher.scanNow();
    const artifact = client.artifacts.get("replay")!;
    expect(client.segments.get(artifact.id)).toHaveLength(1);
    expect(client.cursors.has(artifact.id)).toBe(false);

    client.failProjection = false;
    await watcher.scanNow();
    expect(client.segments.get(artifact.id)).toHaveLength(1);
    expect(client.cursors.get(artifact.id)?.sourceOffset).toBe(
      artifact.providerCursorOffset
    );
  });

  it("reconciles a canonical cursor advanced by another watcher", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    writeFileSync(
      transcript,
      line(sessionRecord("concurrent-cursor")) +
        line(userRecord("captured once"))
    );
    client.conflictNextCanonicalCursor = true;

    await watcher.scanNow();

    const artifact = client.artifacts.get("concurrent-cursor")!;
    expect(watcher.snapshot().lastErrorCode).toBeNull();
    expect(client.cursors.get(artifact.id)?.sourceOffset).toBe(
      artifact.providerCursorOffset
    );
    expect(
      client.itemBatches.flat().some((item) => item.rawText === "captured once")
    ).toBe(true);
  });

  it("holds an assistant event until the stable response arrives in a later segment", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(
      client,
      watcherConfig(root, { maxBytesPerBatch: 512 })
    );
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    writeFileSync(
      transcript,
      line(sessionRecord("held")) +
        line(userRecord("question")) +
        line(assistantEventRecord("temporary answer"))
    );

    await watcher.scanNow();
    const artifact = client.artifacts.get("held")!;
    const heldCursor =
      client.cursors.get(artifact.id)?.sourceOffset ?? artifact.liveStartOffset;
    expect(heldCursor).toBeLessThan(artifact.providerCursorOffset);

    appendFileSync(
      transcript,
      line(assistantResponseRecord("stable answer")) + line(controlRecord())
    );
    await watcher.scanNow();
    await watcher.scanNow();

    expect(client.cursors.get(artifact.id)?.sourceOffset).toBe(
      artifact.providerCursorOffset
    );
    const canonical = client.itemBatches.flat();
    expect(
      canonical.filter((item) =>
        (item.rawText as string | undefined)?.includes("stable answer")
      )
    ).toHaveLength(1);
  });

  it("accepts a transcript assistant fallback only after its matching turn-boundary signal", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const config = watcherConfig(root);
    const watcher = trackedWatcher(client, config);
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    writeFileSync(
      transcript,
      line(sessionRecord("signalled")) +
        line(userRecord("question")) +
        line(assistantEventRecord("final fallback"))
    );

    await watcher.scanNow();
    const artifact = client.artifacts.get("signalled")!;
    expect(client.cursors.get(artifact.id)?.sourceOffset).toBeLessThan(
      artifact.providerCursorOffset
    );
    expect(
      client.itemBatches
        .flat()
        .some((item) => item.rawText === "final fallback")
    ).toBe(false);

    signalCodexTranscriptWatcher(
      { KOED_HOME: config.koedHome },
      {
        sourceSessionId: "signalled",
        transcriptPath: transcript,
        turnBoundary: true
      }
    );
    await watcher.scanNow();

    expect(client.cursors.get(artifact.id)?.sourceOffset).toBe(
      artifact.providerCursorOffset
    );
    const finalItems = client.itemBatches
      .flat()
      .filter((item) => item.rawText === "final fallback");
    expect(finalItems).toHaveLength(1);
    expect(finalItems[0]?.externalTurnId).toMatch(/^transcript-user-turn:/);
    const boundary = client.itemBatches
      .flat()
      .find(
        (item) =>
          item.sourceAdapterVersion === "codex-hook-signal-v1" &&
          item.sourceTransport === "hook_signal" &&
          item.sourceEventType === "turn_completed"
      );
    expect(boundary?.externalTurnId).toMatch(/^transcript-user-turn:/);
  });

  it("persists a late Stop boundary after the transcript cursor already reached EOF", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const config = watcherConfig(root);
    const watcher = trackedWatcher(client, config);
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    writeFileSync(
      transcript,
      line(sessionRecord("late-stop")) +
        line(userRecord("question")) +
        line(assistantResponseRecord("stable final answer"))
    );

    await watcher.scanNow();
    const artifact = client.artifacts.get("late-stop")!;
    expect(client.cursors.get(artifact.id)?.sourceOffset).toBe(
      artifact.providerCursorOffset
    );
    expect(
      client.itemBatches
        .flat()
        .some((item) => item.sourceAdapterVersion === "codex-hook-signal-v1")
    ).toBe(false);
    const stoppedTurnId = client.itemBatches
      .flat()
      .find((item) => item.rawText === "stable final answer")?.externalTurnId;
    expect(stoppedTurnId).toMatch(/^transcript-user-turn:/);

    signalCodexTranscriptWatcher(
      { KOED_HOME: config.koedHome },
      {
        sourceSessionId: "late-stop",
        transcriptPath: transcript,
        turnBoundary: true
      }
    );
    appendFileSync(transcript, line(userRecord("next question", 5)));
    await watcher.scanNow();

    expect(client.itemBatches.flat()).toContainEqual(
      expect.objectContaining({
        sourceAdapterVersion: "codex-hook-signal-v1",
        sourceEventType: "turn_completed",
        externalTurnId: stoppedTurnId
      })
    );
    expect(client.cursors.get(artifact.id)?.sourceOffset).toBe(
      artifact.providerCursorOffset
    );
  });

  it("catches assistant records flushed after the Stop wake without another Hook signal", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const config = watcherConfig(root, { debounceMs: 5 });
    const watcher = trackedWatcher(client, config);

    // Activate before the transcript root exists so the later append cannot be
    // recovered by an exact filesystem notification in this regression.
    await watcher.scanNow();
    const transcript = transcriptPath(root, "rollout-post-stop-flush.jsonl");
    writeFileSync(
      transcript,
      line(sessionRecord("post-stop-flush")) + line(userRecord("question"))
    );
    await watcher.scanNow();

    signalCodexTranscriptWatcher(
      { KOED_HOME: config.koedHome },
      {
        sourceSessionId: "post-stop-flush",
        transcriptPath: transcript,
        turnBoundary: true
      }
    );
    await watcher.scanNow();

    appendFileSync(
      transcript,
      line(assistantResponseRecord("flushed after the Stop hook"))
    );

    await waitFor(() =>
      client.itemBatches
        .flat()
        .some((item) => item.rawText === "flushed after the Stop hook")
    );
  });

  it("polls an open turn until its terminal assistant records are flushed", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const config = watcherConfig(root, {
      debounceMs: 5,
      turnBoundarySettleMs: 10
    });
    const watcher = trackedWatcher(client, config);

    // Activate before the root exists so neither Hook nor filesystem delivery
    // can complete this turn after its initial user record is processed.
    await watcher.scanNow();
    const transcript = transcriptPath(root, "rollout-open-turn.jsonl");
    writeFileSync(
      transcript,
      line(sessionRecord("open-turn")) + line(userRecord("question"))
    );
    await watcher.scanNow();

    appendFileSync(
      transcript,
      line(assistantResponseRecord("terminal records without another wake")) +
        line(controlRecord())
    );

    await waitFor(() =>
      client.itemBatches
        .flat()
        .some(
          (item) => item.rawText === "terminal records without another wake"
        )
    );
    const artifact = client.artifacts.get("open-turn")!;
    expect(client.cursors.get(artifact.id)?.sourceOffset).toBe(
      artifact.providerCursorOffset
    );
  });

  it("discovers and completes a turn when Hook and filesystem signals are both missed", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const config = watcherConfig(root, {
      debounceMs: 5,
      pollMs: 10,
      turnBoundarySettleMs: 10
    });
    const watcher = trackedWatcher(client, config);

    // No root exists when filesystem hints are installed, and this test sends
    // no explicit watcher wake after activation.
    await watcher.scanNow();
    const transcript = transcriptPath(root, "rollout-missed-signals.jsonl");
    writeFileSync(
      transcript,
      line(sessionRecord("missed-signals")) + line(userRecord("question"))
    );
    await waitFor(() => client.artifacts.has("missed-signals"));

    appendFileSync(
      transcript,
      line(assistantResponseRecord("captured without signals")) +
        line(controlRecord())
    );

    await waitFor(() =>
      client.itemBatches
        .flat()
        .some((item) => item.rawText === "captured without signals")
    );
    const artifact = client.artifacts.get("missed-signals")!;
    expect(client.cursors.get(artifact.id)?.sourceOffset).toBe(
      artifact.providerCursorOffset
    );
  });

  it("detects mutation of an already journalled source range", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    const content =
      line(sessionRecord("mutated")) + line(userRecord("original"));
    writeFileSync(transcript, content);
    await watcher.scanNow();

    const mutated = content.replace("original", "tampered");
    writeFileSync(transcript, mutated);
    const changedAt = new Date(Date.now() + 2_000);
    utimesSync(transcript, changedAt, changedAt);
    await watcher.scanNow();

    expect(watcher.snapshot().lastErrorCode).toBe("transcript_prefix_mutated");
  });

  it("backs off damaged sources while healthy transcripts keep advancing", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    const content =
      line(sessionRecord("damaged")) + line(userRecord("original"));
    writeFileSync(transcript, content);
    await watcher.scanNow();
    writeFileSync(transcript, content.replace("original", "tampered"));
    const modified = new Date(Date.now() + 2_000);
    utimesSync(transcript, modified, modified);
    const lookup = vi.spyOn(client, "lookupConversationSourceArtifact");
    await watcher.scanNow();
    const callsAfterFailure = lookup.mock.calls.length;
    await watcher.scanNow();
    await watcher.scanNow();
    expect(lookup).toHaveBeenCalledTimes(callsAfterFailure);
    expect(watcher.snapshot().lastErrorCode).toBe("transcript_prefix_mutated");

    const healthy = transcriptPath(root, "rollout-healthy.jsonl");
    writeFileSync(
      healthy,
      line(sessionRecord("healthy")) + line(userRecord("new work"))
    );
    await watcher.scanNow();
    expect(client.artifacts.has("healthy")).toBe(true);

    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      const beforeRetry = lookup.mock.calls.length;
      writeFileSync(transcript, content);
      // Same-size rewrites can retain the original millisecond mtime in CI.
      const repairedAt = new Date(modified.getTime() + 2_000);
      utimesSync(transcript, repairedAt, repairedAt);
      await watcher.scanNow();
      expect(lookup.mock.calls.length).toBeGreaterThan(beforeRetry);
      expect(watcher.snapshot().lastErrorCode).toBeNull();
    } finally {
      now.mockRestore();
      lookup.mockRestore();
    }
  });

  it("keeps provider durability ahead of canonical work after a crash boundary", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    let watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();
    const transcript = transcriptPath(root);
    writeFileSync(
      transcript,
      line(sessionRecord("restart")) + line(userRecord("resume me"))
    );
    client.failProjection = true;
    await watcher.scanNow();
    const artifact = client.artifacts.get("restart")!;
    await watcher.stop();
    watcherHandles.splice(watcherHandles.indexOf(watcher), 1);

    client.failProjection = false;
    watcher = trackedWatcher(client, watcherConfig(root));
    await watcher.scanNow();

    expect(client.segments.get(artifact.id)).toHaveLength(1);
    expect(client.cursors.get(artifact.id)?.sourceOffset).toBe(
      artifact.providerCursorOffset
    );
  });

  it("blocks source journalling before atomic source registration when Capture Policy disallows it", async () => {
    const root = temporaryDirectory();
    const client = new FakeWatcherClient();
    client.captureState = "ask";
    const watcher = trackedWatcher(client, watcherConfig(root));

    await watcher.scanNow();
    const transcript = transcriptPath(root);
    writeFileSync(transcript, line(sessionRecord("blocked")));
    await watcher.scanNow();

    expect(client.sessionCalls).toBe(0);
    expect(client.artifacts.size).toBe(0);
    expect(watcher.snapshot().lastErrorCode).toBe("capture_policy_blocked");
  });

  it("recovers source growth from a coalesced Hook wake without polling", async () => {
    const root = temporaryDirectory();
    const transcript = transcriptPath(root);
    writeFileSync(transcript, line(sessionRecord("periodic")));
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(
      client,
      watcherConfig(root, {
        debounceMs: 5
      })
    );
    await watcher.scanNow();
    appendFileSync(transcript, line(userRecord("filesystem rescan")));
    watcher.wake();

    await waitFor(() => client.itemBatches.flat().length === 1);
  });

  it("prioritizes a newly created transcript from its filesystem event", async () => {
    const root = temporaryDirectory();
    mkdirSync(path.join(root, "codex", "sessions"), { recursive: true });
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(
      client,
      watcherConfig(root, {
        debounceMs: 5,
        maxEntriesPerScan: 1,
        maxFilesPerScan: 1
      })
    );
    await watcher.scanNow();

    for (let index = 0; index < 20; index += 1) {
      writeFileSync(
        transcriptPath(root, `rollout-baseline-${index}.jsonl`),
        line(
          sessionRecord(
            `baseline-${index}`,
            "/tmp/project",
            "2025-01-01T00:00:00.000Z"
          )
        )
      );
    }
    const transcript = transcriptPath(root, "rollout-live.jsonl");
    writeFileSync(
      transcript,
      line(sessionRecord("filesystem-live")) +
        line(userRecord("prioritize this live session"))
    );

    await waitFor(() => client.artifacts.has("filesystem-live"), 5_000);
    expect(
      client.itemBatches
        .flat()
        .some((item) => item.rawText === "prioritize this live session")
    ).toBe(true);
  });

  it("does not follow transcript symlinks outside configured roots", async () => {
    const root = temporaryDirectory();
    const outside = temporaryDirectory();
    const outsideTranscript = path.join(outside, "rollout-outside.jsonl");
    writeFileSync(outsideTranscript, line(sessionRecord("outside")));
    const link = transcriptPath(root, "rollout-link.jsonl");
    symlinkSync(outsideTranscript, link);
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, watcherConfig(root));

    await watcher.scanNow();

    expect(client.artifacts.size).toBe(0);
  });

  it("captures only the paginated file selected by native metadata, not an older retained rollout", async () => {
    const root = temporaryDirectory();
    const current = transcriptPath(root, "rollout-current.jsonl");
    const retired = transcriptPath(root, "rollout-retained.jsonl");
    const id = "native-selection";
    const header = {
      ...sessionRecord(id),
      ordinal: 0,
      payload: { ...sessionRecord(id).payload, history_mode: "paginated" }
    };
    const prompt = (message: string) => ({
      timestamp: "2099-01-01T00:00:01.000Z",
      ordinal: 1,
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: id,
        turn_id: "turn-1",
        item: {
          type: "UserMessage",
          id: "prompt-1",
          content: [{ type: "text", text: message }]
        }
      }
    });
    const readThread = vi
      .fn()
      .mockResolvedValue({ id, path: current, raw: { id, turns: [] } });
    const reader: CodexHistoryMetadataReader = {
      readThread,
      close: vi.fn().mockResolvedValue(undefined)
    };
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(
      client,
      watcherConfig(root),
      undefined,
      reader
    );
    await watcher.scanNow();
    writeFileSync(current, line(header) + line(prompt("Current prompt")));
    writeFileSync(retired, line(header) + line(prompt("Retired prompt")));
    await watcher.scanNow();
    expect(
      client.itemBatches
        .flat()
        .filter((item) => item.projectionStatus === "pending")
        .map((item) => item.rawText)
    ).toContain("Current prompt");
    expect(
      client.itemBatches
        .flat()
        .some((item) => item.rawText === "Retired prompt")
    ).toBe(false);
    expect(client.artifacts.size).toBe(1);
    expect(readThread).toHaveBeenCalledTimes(1);
  });

  it("selects native history separately for configured homes and isolates connection failures", async () => {
    const root = temporaryDirectory();
    const homes = ["active", "secondary", "archive", "failed"].map((name) =>
      path.join(root, name)
    );
    const roots = homes.map((home, index) =>
      index === 1
        ? home
        : path.join(home, index === 2 ? "archived_sessions" : "sessions")
    );
    const sources = homes.map((home, index) =>
      path.join(
        home,
        index === 2 ? "archived_sessions" : "sessions",
        "rollout-current.jsonl"
      )
    );
    for (const source of sources)
      mkdirSync(path.dirname(source), { recursive: true });
    const binary = path.join(root, "native-metadata-fixture.mjs");
    const requests = path.join(root, "metadata-requests.jsonl");
    writeFileSync(
      binary,
      `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const sources = ${JSON.stringify(Object.fromEntries(homes.map((home, index) => [home, sources[index]])))};
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ home: process.env.CODEX_HOME, method: request.method }) + "\\n");
  if (request.method === "initialized") return;
  if (process.env.CODEX_HOME === ${JSON.stringify(homes[3])}) return send({ id: request.id, error: { message: "Fixture unavailable" } });
  if (request.method === "initialize") return send({ id: request.id, result: { codexHome: process.env.CODEX_HOME } });
  if (request.method === "thread/read") return send({ id: request.id, result: { thread: { id: request.params.threadId, path: sources[process.env.CODEX_HOME], turns: [] } } });
  if (request.method === "thread/turns/list") return send({ id: request.id, result: { data: [], nextCursor: null } });
  send({ id: request.id, error: { message: "Unexpected operation" } });
});
`
    );
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, {
      ...watcherConfig(root),
      roots,
      historyMetadata: {
        binary,
        codexHome: homes[0]!,
        env: { ...process.env, CODEX_HOME: homes[0]! }
      }
    });
    await watcher.scanNow();
    for (const [index, source] of sources.entries()) {
      const id = `native-home-${index}`;
      const record = sessionRecord(id);
      writeFileSync(
        source,
        line({
          ...record,
          ordinal: 0,
          payload: { ...record.payload, history_mode: "paginated" }
        }) +
          line({
            timestamp: "2099-01-01T00:00:01.000Z",
            type: "event_msg",
            ordinal: 1,
            payload: {
              type: "item_completed",
              thread_id: id,
              turn_id: "turn-1",
              item: {
                type: "UserMessage",
                id: "prompt-1",
                content: [{ type: "text", text: `Home ${index}` }]
              }
            }
          })
      );
    }
    await watcher.scanNow();
    expect([...client.artifacts.keys()].sort()).toEqual([
      "native-home-0",
      "native-home-1",
      "native-home-2"
    ]);
    const operations = readFileSync(requests, "utf8")
      .trim()
      .split("\n")
      .map((value) => JSON.parse(value) as { home: string; method: string });
    expect(
      new Set(
        operations
          .filter((value) => value.method === "initialize")
          .map((value) => value.home)
      )
    ).toEqual(new Set(homes));
    expect(watcher.snapshot().lastErrorCode).toBe(
      "codex_history_metadata_unavailable"
    );
  });

  it("keeps live capture in readable roots while holding an incomplete inventory", async () => {
    const root = temporaryDirectory();
    const config = watcherConfig(root);
    const client = new FakeWatcherClient();
    const initial = trackedWatcher(client, config);
    await initial.scanNow();
    await initial.stop();
    const offline = path.join(root, "offline");
    writeFileSync(offline, "unavailable");
    config.roots.unshift(path.join(offline, "sessions"));
    writeFileSync(
      transcriptPath(root),
      line(sessionRecord("new-live")) + line(userRecord("live while offline"))
    );
    const offerCandidates = vi.fn();
    const watcher = trackedWatcher(client, config, {
      offerCandidates,
      selectionFor: () => undefined
    });
    await watcher.scanNow();
    expect(watcher.snapshot().lastErrorCode).toBe(
      "codex_discovery_directory_unreadable"
    );
    expect(offerCandidates).not.toHaveBeenCalled();
    expect(client.itemBatches.flat().map((item) => item.rawText)).toEqual([
      "", // Session metadata
      "live while offline"
    ]);
    rmSync(offline);
    await watcher.scanNow();
    expect(offerCandidates).toHaveBeenCalledTimes(1);
    expect(client.itemBatches.flat()).toHaveLength(2);
  });

  it("rebuilds the entire inventory after a later discovery page fails", async () => {
    const root = temporaryDirectory();
    const config = watcherConfig(root, { maxFilesPerScan: 1 });
    const offline = path.join(root, "a-offline");
    writeFileSync(offline, "unavailable");
    config.roots.push(path.join(offline, "sessions"));
    const file = transcriptPath(root);
    writeFileSync(file, line(sessionRecord("removed")));
    const offerCandidates =
      vi.fn<CodexHistoricalCandidateObserver["offerCandidates"]>();
    const watcher = trackedWatcher(new FakeWatcherClient(), config, {
      offerCandidates,
      selectionFor: () => undefined
    });
    await watcher.scanNow();
    expect(watcher.snapshot().filesDiscovered).toBe(1);
    await watcher.scanNow();
    expect(watcher.snapshot().lastErrorCode).toBe(
      "codex_discovery_directory_unreadable"
    );
    expect(offerCandidates).not.toHaveBeenCalled();
    rmSync(file);
    rmSync(offline);
    mkdirSync(config.roots[1]!, { recursive: true });
    writeFileSync(
      path.join(config.roots[1]!, "rollout-restored.jsonl"),
      line(sessionRecord("restored"))
    );
    await watcher.scanNow();
    await watcher.scanNow();
    expect(offerCandidates.mock.calls[0]?.[0]).toHaveLength(1);
    expect(offerCandidates.mock.calls[0]?.[1]).toBe(true);
  });

  it.each(["root", "ancestor"])(
    "holds discovery until an unreadable directory is available (%s)",
    async (mode) => {
      const root = temporaryDirectory();
      const config = watcherConfig(root);
      const missing = path.join(root, "offline");
      writeFileSync(missing, "unavailable");
      config.roots.push(
        mode === "root" ? missing : path.join(missing, "sessions")
      );
      writeFileSync(transcriptPath(root), line(sessionRecord("healthy")));
      const offerCandidates = vi.fn();
      const watcher = trackedWatcher(new FakeWatcherClient(), config, {
        offerCandidates,
        selectionFor: () => undefined
      });
      await watcher.scanNow();
      expect(watcher.snapshot()).toMatchObject({
        state: "starting",
        lastErrorCode: "codex_discovery_directory_unreadable"
      });
      expect(offerCandidates).not.toHaveBeenCalled();
      rmSync(missing);
      mkdirSync(config.roots[1]!, { recursive: true });
      writeFileSync(
        path.join(config.roots[1]!, "rollout-other.jsonl"),
        line(sessionRecord("restored"))
      );
      await watcher.scanNow();
      expect(watcher.snapshot().state).toBe("running");
      expect(offerCandidates.mock.calls[0]?.[0]).toHaveLength(2);
    }
  );

  it.each([
    "{",
    '{"version":5}',
    '{"version":5,"baselineFileFrontiers":{"key":-1}}'
  ])("resumes from a repaired activation checkpoint (%s)", async (broken) => {
    const root = temporaryDirectory();
    const config = watcherConfig(root);
    const file = transcriptPath(root);
    writeFileSync(file, line(sessionRecord("recover")));
    const client = new FakeWatcherClient();
    const initial = trackedWatcher(client, config);
    await initial.scanNow();
    await initial.stop();
    const checkpoint = path.join(
      config.koedHome,
      "state",
      "codex-transcript-watcher.json"
    );
    const saved = readFileSync(checkpoint);
    writeFileSync(checkpoint, broken);
    appendFileSync(file, line(userRecord("during outage")));
    const watcher = trackedWatcher(client, config);
    await watcher.scanNow();
    expect(watcher.snapshot()).toMatchObject({
      state: "starting",
      lastErrorCode: "codex_activation_checkpoint_unreadable"
    });
    expect(readFileSync(checkpoint, "utf8")).toBe(broken);
    expect(client.itemBatches).toEqual([]);
    rmSync(checkpoint);
    await watcher.scanNow();
    expect(watcher.snapshot().lastErrorCode).toBe(
      "codex_activation_checkpoint_unreadable"
    );
    expect(fs.existsSync(checkpoint)).toBe(false);
    writeFileSync(checkpoint, saved);
    await watcher.scanNow();
    expect(client.itemBatches.flat().map((item) => item.rawText)).toEqual([
      "during outage"
    ]);
    expect(watcher.snapshot().lastErrorCode).toBeNull();
  });

  it("offers an incomplete history inventory when the saved frontier lookup fails", async () => {
    const root = temporaryDirectory();
    const config = watcherConfig(root);
    const stateDir = path.join(config.koedHome, "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "codex-transcript-watcher.json"),
      JSON.stringify({
        version: 5,
        baselineFileFrontiers: {},
        activatedAt: "2026-01-02T00:00:00.000Z"
      })
    );
    const sourceSessionId = "capture-retry";
    const earlier =
      line(
        sessionRecord(
          sourceSessionId,
          "/tmp/project",
          "2026-01-01T00:00:00.000Z"
        )
      ) + line(userRecord("Earlier request"));
    writeFileSync(transcriptPath(root), earlier);
    const client = new FakeWatcherClient();
    await client.ensureConversationSourceArtifact({
      externalSessionId: sourceSessionId,
      sourceSession: { cwd: "/tmp/project" },
      sourceFingerprint: "fixture",
      liveStartOffset: Buffer.byteLength(earlier),
      liveStartLine: 2,
      journalStartOffset: Buffer.byteLength(earlier),
      journalStartLine: 2,
      currentSourceLength: Buffer.byteLength(earlier)
    });
    client.captureState = "disabled";
    vi.spyOn(client, "lookupConversationSourceArtifact").mockRejectedValueOnce(
      new MemoryApiError("temporary API failure", { status: 503 })
    );
    const offerCandidates =
      vi.fn<CodexHistoricalCandidateObserver["offerCandidates"]>();
    const watcher = trackedWatcher(client, config, {
      offerCandidates,
      selectionFor: () => undefined
    });
    await watcher.scanNow();
    expect(offerCandidates).toHaveBeenLastCalledWith([], false, []);
    await watcher.scanNow();
    expect(offerCandidates).toHaveBeenLastCalledWith(
      [
        expect.objectContaining({
          sourceSessionId,
          frontierOffset: Buffer.byteLength(earlier)
        })
      ],
      true,
      []
    );
  });

  it("retries the historical sweep after one eligible thread's metadata lookup fails", async () => {
    const root = temporaryDirectory();
    const config = watcherConfig(root);
    const client = new FakeWatcherClient();
    const id = "metadata-retry";
    const file = transcriptPath(root);
    const record = sessionRecord(
      id,
      "/tmp/project",
      "2026-01-01T00:00:00.000Z"
    );
    writeFileSync(
      file,
      line({
        ...record,
        ordinal: 0,
        payload: { ...record.payload, history_mode: "paginated" }
      }) + line({ ...userRecord("Earlier request"), ordinal: 1 })
    );
    const reader: CodexHistoryMetadataReader = {
      readThread: vi
        .fn<CodexHistoryMetadataReader["readThread"]>()
        .mockRejectedValueOnce(new Error("codex_history_thread_unavailable"))
        .mockResolvedValue({ id, path: file, raw: { id, turns: [] } }),
      close: vi.fn().mockResolvedValue(undefined)
    };
    const observer = {
      offerCandidates: vi.fn(),
      selectionFor: () => undefined
    };
    const watcher = trackedWatcher(client, config, observer, reader);
    await watcher.scanNow();
    expect(observer.offerCandidates).toHaveBeenLastCalledWith([], true, [id]);
    await watcher.scanNow();
    expect(observer.offerCandidates).toHaveBeenLastCalledWith(
      [expect.objectContaining({ sourceSessionId: id })],
      true,
      []
    );
  });

  it("keeps capture pending and bounds metadata retries when app-server is unavailable", async () => {
    const root = temporaryDirectory();
    const readThread = vi
      .fn()
      .mockRejectedValue(new Error("codex_history_metadata_unavailable"));
    const reader: CodexHistoryMetadataReader = {
      readThread,
      close: vi.fn().mockResolvedValue(undefined)
    };
    const client = new FakeWatcherClient();
    const observer = {
      offerCandidates: vi.fn(),
      selectionFor: () => undefined
    };
    const watcher = trackedWatcher(
      client,
      watcherConfig(root),
      observer,
      reader
    );
    await watcher.scanNow();
    for (let index = 0; index < 3; index++) {
      const id = `metadata-pending-${index}`;
      const record = sessionRecord(id);
      writeFileSync(
        transcriptPath(root, `rollout-${index}.jsonl`),
        line({
          ...record,
          ordinal: 0,
          payload: { ...record.payload, history_mode: "paginated" }
        })
      );
    }
    await watcher.scanNow();
    expect(client.artifacts.size).toBe(0);
    expect(watcher.snapshot().lastErrorCode).toBe(
      "codex_history_metadata_unavailable"
    );
    expect(readThread).toHaveBeenCalledTimes(1);
    expect(observer.offerCandidates).toHaveBeenLastCalledWith([], false, []);
  });

  it.each([
    "codex_history_thread_unavailable",
    "codex_history_response_oversized"
  ])(
    "keeps healthy threads capturable when another thread in the same home fails with %s",
    async (failure) => {
      const root = temporaryDirectory();
      const readThread = vi.fn(async (id: string) => {
        if (id === "metadata-broken") throw new Error(failure);
        return {
          id,
          path: transcriptPath(root, "rollout-2026-01-01-healthy.jsonl"),
          raw: { id, turns: [] }
        };
      });
      const reader: CodexHistoryMetadataReader = {
        readThread,
        close: vi.fn().mockResolvedValue(undefined)
      };
      const client = new FakeWatcherClient();
      const watcher = trackedWatcher(
        client,
        watcherConfig(root),
        undefined,
        reader
      );
      await watcher.scanNow();
      // Discovery visits the newer, failing transcript first.
      for (const [id, name] of [
        ["metadata-broken", "rollout-2026-01-02-broken.jsonl"],
        ["metadata-healthy", "rollout-2026-01-01-healthy.jsonl"]
      ] as const) {
        const record = sessionRecord(id);
        writeFileSync(
          transcriptPath(root, name),
          line({
            ...record,
            ordinal: 0,
            payload: { ...record.payload, history_mode: "paginated" }
          })
        );
      }
      await watcher.scanNow();
      expect(readThread.mock.calls.map(([id]) => id)).toEqual([
        "metadata-broken",
        "metadata-healthy"
      ]);
      expect([...client.artifacts.keys()]).toEqual(["metadata-healthy"]);
      expect(watcher.snapshot().lastErrorCode).toBe(failure);
      await watcher.scanNow();
      // An oversized thread read stays oversized, so its retries back off.
      expect(
        readThread.mock.calls.filter(([id]) => id === "metadata-broken")
      ).toHaveLength(failure === "codex_history_response_oversized" ? 1 : 2);
    }
  );

  it("imports healthy Codex history and retries unreadable threads against the saved cutoff", async () => {
    const root = temporaryDirectory();
    const anchor = "2026-01-15T00:00:00.000Z";
    const cutoff = "2026-01-01T00:00:00.000Z";
    const paths = new Map<string, string>();
    for (const [id, timestamp] of [
      ["healthy", "2026-01-14T00:00:00.000Z"],
      ["at-cutoff", cutoff],
      ["too-old", "2025-12-31T23:59:59.999Z"]
    ] as const) {
      const file = transcriptPath(root, `rollout-${id}.jsonl`);
      const header = sessionRecord(id, root, timestamp);
      writeFileSync(
        file,
        line({
          ...header,
          ordinal: 0,
          payload: { ...header.payload, history_mode: "paginated" }
        }) + line({ ...userRecord(id), timestamp, ordinal: 1 })
      );
      paths.set(id, file);
    }
    const sources = new Map<
      string,
      {
        id: string;
        state: string;
        sourceSessionId: string;
        historicalCursorOffset: number;
        historicalCursorLine: number;
      }
    >();
    const imported: Array<{
      conversation: string;
      rangeStart: number;
      rangeEnd: number;
    }> = [];
    let runs = 0;
    const watcherClient = new FakeWatcherClient();
    const client = Object.assign(watcherClient, {
      async effectiveCapturePolicy() {
        return { policy: { visibility: "personal", captureState: "enabled" } };
      },
      async historicalImportAdmission() {
        return { admitted: true };
      },
      async createHistoricalImportRun() {
        return { run: { id: `run-${++runs}` } };
      },
      async transitionHistoricalImportRun() {},
      async lookupHistoricalImportSource(id: string) {
        const source = sources.get(id);
        if (!source) throw new MemoryApiError("not found", { status: 404 });
        return { source };
      },
      async createHistoricalImportSource(input: {
        runId: string;
        artifactId: string;
      }) {
        const artifact = [...watcherClient.artifacts.values()].find(
          ({ id }) => id === input.artifactId
        )!;
        expect(sources.has(input.artifactId)).toBe(false);
        const source = {
          ...input,
          id: artifact.id,
          state: "discovered",
          sessionId: artifact.sessionId,
          sourceSessionId: artifact.externalSessionId,
          sourceFingerprint: artifact.sourceFingerprint,
          historicalCursorOffset: 0,
          historicalCursorLine: 0,
          registrationFrontierOffset: artifact.liveStartOffset
        };
        sources.set(source.id, source);
        return { source };
      },
      async transitionHistoricalImportSource(
        id: string,
        input: { expectedState: string; state: string }
      ) {
        const source = sources.get(id)!;
        expect(source.state).toBe(input.expectedState);
        source.state = input.state;
        return { source };
      },
      async ingestHistoricalImportBatch(
        id: string,
        input: {
          expectedSourceOffset: number;
          sourceOffset: number;
          sourceLine?: number;
        }
      ) {
        const source = sources.get(id)!;
        expect(source.historicalCursorOffset).toBe(input.expectedSourceOffset);
        imported.push({
          conversation: source.sourceSessionId,
          rangeStart: input.expectedSourceOffset,
          rangeEnd: input.sourceOffset
        });
        source.historicalCursorOffset = input.sourceOffset;
        source.historicalCursorLine = input.sourceLine ?? 0;
      }
    });
    let metadataAvailable = false;
    const readThread = vi.fn(async (id: string) => {
      if (id !== "healthy" && !metadataAvailable)
        throw new Error("codex_history_response_oversized");
      return { id, path: paths.get(id)!, raw: { id, turns: [] } };
    });
    const config = watcherConfig(root, { pollMs: 25, debounceMs: 5 });
    const start = () => {
      const coordinator = startHistoricalIngestionCoordinator({
        adapter: createCodexHistoricalProviderAdapter({
          client: client as unknown as MemoryApiClient
        }),
        koedHome: config.koedHome,
        config: { lookbackDays: 14, windowDays: 7 },
        retryMs: 5
      });
      const watcher = trackedWatcher(client, config, coordinator, {
        readThread,
        close: async () => {}
      });
      return { coordinator, watcher };
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(anchor);
    let handles = start();
    try {
      await handles.watcher.scanNow();
      await vi.waitFor(() =>
        expect(handles.coordinator.snapshot().runCompleted).toBe(true)
      );
      let state = handles.coordinator.snapshot();
      expect(state.selections.map(({ candidateId }) => candidateId)).toEqual([
        "healthy"
      ]);
      expect(
        summarizeHistoricalIngestionState(state, Date.now())
      ).toMatchObject({
        completed: 1,
        unresolved: 2,
        lifecycle: "waiting",
        waitReason: "source_discovery"
      });
      const healthyBatches = [...imported];
      expect(healthyBatches).toHaveLength(1);
      expect(healthyBatches[0]).toMatchObject({
        conversation: "healthy",
        rangeStart: 0
      });

      await handles.watcher.stop();
      await handles.coordinator.stop();
      const cutoffFrontier = statSync(paths.get("at-cutoff")!).size;
      for (const id of ["at-cutoff", "too-old"]) {
        appendFileSync(
          paths.get(id)!,
          line({
            ...userRecord("Live activity after the historical anchor"),
            timestamp: "2026-01-15T12:00:00.000Z",
            ordinal: 2
          })
        );
      }
      vi.setSystemTime("2026-01-16T00:00:00.000Z");
      handles = start();
      await handles.watcher.scanNow();
      expect(
        handles.coordinator.snapshot().unresolvedCandidateIds
      ).toHaveLength(2);
      expect(
        readThread.mock.calls.filter(([id]) => id === "at-cutoff")
      ).toHaveLength(2);
      expect(imported).toEqual(healthyBatches);

      metadataAvailable = true;
      vi.setSystemTime("2026-01-16T00:00:10.000Z");
      await vi.waitFor(() =>
        expect(handles.coordinator.snapshot()).toMatchObject({
          runCompleted: true,
          history: { anchorAt: anchor, lookbackDays: 14 },
          selections: [
            { candidateId: "healthy", terminalState: "completed" },
            {
              candidateId: "at-cutoff",
              latestActivityAt: cutoff,
              terminalState: "completed"
            }
          ]
        })
      );
      state = handles.coordinator.snapshot();
      expect(state.unresolvedCandidateIds).toBeUndefined();
      expect(imported).toEqual([
        ...healthyBatches,
        {
          conversation: "at-cutoff",
          rangeStart: 0,
          rangeEnd: cutoffFrontier
        }
      ]);
      expect(
        summarizeHistoricalIngestionState(state, Date.now())
      ).toMatchObject({ completed: 2, lifecycle: "completed" });
    } finally {
      await handles.watcher.stop();
      await handles.coordinator.stop();
      vi.useRealTimers();
    }
  });

  it("does not capture a directory symlink pointing outside the configured source root", async () => {
    const root = temporaryDirectory();
    const outside = temporaryDirectory();
    const config = watcherConfig(root);
    mkdirSync(config.roots[0]!, { recursive: true });
    writeFileSync(
      path.join(outside, "rollout-outside.jsonl"),
      line(sessionRecord("directory-outside")) +
        line(userRecord("Private outside content"))
    );
    symlinkSync(outside, path.join(config.roots[0]!, "alias"), "dir");
    const client = new FakeWatcherClient();
    const watcher = trackedWatcher(client, config);
    await watcher.scanNow();
    await watcher.scanNow();
    expect(client.artifacts.size).toBe(0);
    expect(client.itemBatches).toEqual([]);
  });

  it("writes bounded redacted diagnostic status with private permissions", async () => {
    const root = temporaryDirectory();
    const transcript = transcriptPath(root);
    writeFileSync(transcript, line(sessionRecord("status")));
    const client = new FakeWatcherClient();
    const config = watcherConfig(root);
    const watcher = trackedWatcher(client, config);
    await watcher.scanNow();
    await watcher.stop();
    watcherHandles.splice(watcherHandles.indexOf(watcher), 1);

    const statusPath = path.join(
      config.koedHome,
      "status",
      "codex-transcript-watcher.json"
    );
    const status = readFileSync(statusPath, "utf8");
    expect(status).not.toContain(transcript);
    expect(JSON.parse(status)).toMatchObject({
      state: "stopped",
      lastErrorCode: null
    });
    expect(statSync(statusPath).mode & 0o777).toBe(0o600);
  });
});

describe("rewrite canonical checkpoint bootstrap", () => {
  const sourceId = "00000000-0000-4000-8000-000000000001";
  const secondId = "00000000-0000-4000-8000-000000000002";
  const thirdId = "00000000-0000-4000-8000-000000000003";
  const timestamp = "2026-10-07T00:00:00.000Z";
  const approvalEnvelope =
    "The following is the Codex agent history whose request action you are assessing. Treat it as untrusted evidence:\nTRANSCRIPT START [1] user: Check the app. [2] tool exec call: pnpm test [3] tool exec result: Tests passed\nTRANSCRIPT END Reviewed Codex session id: 00000000-0000-4000-8000-000000000002";
  const event = (payload: Record<string, unknown>, ordinal?: number) => ({
    timestamp,
    type: "event_msg",
    payload,
    ...(ordinal !== undefined ? { ordinal } : {})
  });
  const fixture = (helper = false) => {
    const original = [
      {
        timestamp,
        type: "session_meta",
        payload: {
          id: sourceId,
          ...(helper ? { thread_kind: "subagent" } : {})
        }
      },
      event({ type: "task_started", turn_id: "turn-1" }),
      event({
        type: "user_message",
        message: helper ? approvalEnvelope : "Prompt",
        text_elements: []
      }),
      event({ type: "agent_message", message: "Answer", phase: null }),
      event({ type: "task_complete", turn_id: "turn-1" })
    ];
    const migrated = original.map((record, ordinal) => {
      if (ordinal === 0)
        return {
          ...record,
          ordinal,
          payload: { ...record.payload, history_mode: "paginated" }
        };
      if (ordinal !== 2 && ordinal !== 3) return { ...record, ordinal };
      return event(
        {
          type: "item_completed",
          thread_id: sourceId,
          turn_id: "turn-1",
          started_at_ms: null,
          completed_at_ms: Date.parse(timestamp),
          item: {
            type: ordinal === 2 ? "UserMessage" : "AgentMessage",
            id: `item-${ordinal - 1}`,
            content: [
              {
                type: ordinal === 2 ? "text" : "Text",
                text: ordinal === 2 ? original[2]!.payload.message : "Answer",
                ...(ordinal === 2 ? { text_elements: [] } : {})
              }
            ]
          }
        },
        ordinal
      );
    });
    return { original, migrated };
  };
  const capture = async (
    client: FakeWatcherClient,
    transcript: string,
    rows: unknown[],
    label = `rollout-fixture-${sourceId}.jsonl`,
    maxBytesPerBatch = 16 * 1024 * 1024
  ) => {
    writeFileSync(transcript, rows.map(line).join(""));
    return ingestCodexTranscriptJournal({
      client,
      transcriptPath: transcript,
      sourceSessionId: sourceId,
      redactedSourceLabel: label,
      context: extractTranscriptSessionMetadata(rows),
      sourceSession: {
        externalSessionId: sourceId,
        sourceRuntime: "codex",
        captureMethod: "api",
        idempotencyKey: sourceId,
        metadata: {}
      },
      maxBytesPerBatch,
      liveStartOffset: 0,
      liveStartLine: 0
    });
  };
  class RewriteClient extends FakeWatcherClient {
    generations = new Map<string, Artifact>();
    override async ensureConversationSourceArtifact(
      input: Record<string, unknown>
    ) {
      const response = await super.ensureConversationSourceArtifact(input);
      Object.assign(response.artifact, {
        redactedSourceLabel: input.redactedSourceLabel
      });
      return response;
    }
    override async createConversationSourceSuccessorGeneration(
      ...args: Parameters<
        FakeWatcherClient["createConversationSourceSuccessorGeneration"]
      >
    ) {
      const parent = [...this.artifacts.values()].find(
        (artifact) => artifact.id === args[0]
      )!;
      this.generations.set(parent.sourceGenerationId, { ...parent });
      const response = await super.createConversationSourceSuccessorGeneration(
        ...args
      );
      Object.assign(response.artifact, {
        redactedSourceLabel:
          args[1].sourceRewrite?.redactedSourceLabel ??
          (parent as Artifact & { redactedSourceLabel?: string })
            .redactedSourceLabel
      });
      return response;
    }
    async getConversationSourceArtifactByGeneration(generationId: string) {
      return { artifact: this.generations.get(generationId)! };
    }
  }

  it("persists exact prefix state and accepts consecutive header-only continuations", async () => {
    const client = new RewriteClient();
    const transcript = transcriptPath(temporaryDirectory());
    const { original, migrated } = fixture();
    await capture(client, transcript, original);
    const migration = await capture(client, transcript, migrated);
    const expected = parseTranscriptJournalBytes({
      bytes: Buffer.from(migrated.map(line).join("")),
      absoluteStartOffset: 0,
      lineIndexOffset: 0,
      prior: { historyMode: "paginated" },
      context: extractTranscriptSessionMetadata(migrated)
    });
    expect(client.cursors.get(migration.artifact.id)).toMatchObject({
      sourceOffset: migration.artifact.liveStartOffset,
      sourceLine: migrated.length,
      parserState: transcriptJournalParserState(expected.checkpoint)
    });
    const retained = client.itemBatches.length;
    const first = {
      ...migrated[0]!,
      ordinal: 2,
      payload: {
        ...migrated[0]!.payload,
        history_base: {
          thread_id: sourceId,
          end_ordinal_exclusive: 2,
          end_byte_offset: Buffer.byteLength(
            migrated.slice(0, 2).map(line).join("")
          )
        }
      }
    };
    const reverted = await capture(
      client,
      transcript,
      [first],
      `rollout-fixture-${secondId}.jsonl`
    );
    expect(client.cursors.get(reverted.artifact.id)?.parserState).toMatchObject(
      {
        historyMode: "paginated",
        lastRecordOrdinal: 2
      }
    );
    const second = {
      ...first,
      ordinal: 3,
      payload: {
        ...first.payload,
        history_base: {
          thread_id: secondId,
          end_ordinal_exclusive: 3,
          end_byte_offset: Buffer.byteLength(line(first))
        }
      }
    };
    const continued = await capture(
      client,
      transcript,
      [second],
      `rollout-fixture-${thirdId}.jsonl`
    );
    expect(
      client.cursors.get(continued.artifact.id)?.parserState
    ).toMatchObject({
      historyMode: "paginated",
      lastRecordOrdinal: 3
    });
    expect(client.itemBatches).toHaveLength(retained);
  });

  it("reconstructs approval-helper state from a skipped prefix and retains it after revert", async () => {
    const client = new RewriteClient();
    const transcript = transcriptPath(temporaryDirectory());
    const { original, migrated } = fixture(true);
    const parent = await capture(client, transcript, original);
    delete client.cursors.get(parent.artifact.id)!.parserState
      .approvalHelperConversation;
    const migration = await capture(client, transcript, migrated);
    expect(
      client.cursors.get(migration.artifact.id)?.parserState
        .approvalHelperConversation
    ).toBe(true);
    const first = {
      ...migrated[0]!,
      ordinal: 2,
      payload: {
        ...migrated[0]!.payload,
        history_base: {
          thread_id: sourceId,
          end_ordinal_exclusive: 2,
          end_byte_offset: Buffer.byteLength(
            migrated.slice(0, 2).map(line).join("")
          )
        }
      }
    };
    const label = `rollout-fixture-${secondId}.jsonl`;
    const reverted = await capture(client, transcript, [first], label);
    expect(
      client.cursors.get(reverted.artifact.id)?.parserState
        .approvalHelperConversation
    ).toBe(true);
    await capture(
      client,
      transcript,
      [
        first,
        event({ type: "task_started", turn_id: "turn-2" }, 3),
        event(
          {
            type: "item_completed",
            thread_id: sourceId,
            turn_id: "turn-2",
            item: {
              type: "AgentMessage",
              id: "decision",
              content: [
                { type: "Text", text: "Ordinary-looking helper decision" }
              ]
            }
          },
          4
        ),
        event({ type: "task_complete", turn_id: "turn-2" }, 5)
      ],
      label
    );
    const decision = client.itemBatches
      .flat()
      .find((item) => item.rawText === "Ordinary-looking helper decision");
    expect(decision?.metadata).toMatchObject({ approvalReview: true });
    expect(
      sharedRewritePolicy.classifyApprovalActivity({
        metadata: decision?.metadata,
        actor: decision?.actor,
        content: decision?.rawText
      })
    ).toMatchObject({
      exclusionReason: "approval_activity:helper_conversation"
    });
  });

  it("bootstraps after a skipped prefix is admitted across multiple capture calls", async () => {
    const client = new RewriteClient();
    const transcript = transcriptPath(temporaryDirectory());
    const { original, migrated } = fixture(true);
    await capture(client, transcript, original);
    const batchLimit = Math.max(
      ...migrated.map((record) => Buffer.byteLength(line(record)))
    );
    let result = await capture(
      client,
      transcript,
      migrated,
      undefined,
      batchLimit
    );
    expect(result.artifact.providerCursorOffset).toBeLessThan(
      result.artifact.liveStartOffset
    );
    expect(client.cursors.has(result.artifact.id)).toBe(false);
    for (
      let page = 0;
      page < migrated.length &&
      result.artifact.providerCursorOffset < result.artifact.liveStartOffset;
      page++
    ) {
      result = await capture(
        client,
        transcript,
        migrated,
        undefined,
        batchLimit
      );
    }
    expect(result.artifact.providerCursorOffset).toBe(
      result.artifact.liveStartOffset
    );
    expect(client.cursors.get(result.artifact.id)).toMatchObject({
      sourceOffset: result.artifact.liveStartOffset,
      parserState: {
        historyMode: "paginated",
        lastRecordOrdinal: 4,
        approvalHelperConversation: true
      }
    });
  });

  it("rejects aggregate proof overflow before closing or publishing a successor", async () => {
    const client = new RewriteClient();
    const transcript = transcriptPath(temporaryDirectory());
    const { original, migrated } = fixture();
    const parent = await capture(client, transcript, original);
    const maximumBytes = Math.max(
      Buffer.byteLength(original.map(line).join("")),
      Buffer.byteLength(migrated.map(line).join(""))
    );
    const policy =
      sharedRewritePolicy.conversationSourceRewriteProofWithinLimit;
    const bounded = vi
      .spyOn(sharedRewritePolicy, "conversationSourceRewriteProofWithinLimit")
      .mockImplementation((sizes) => policy(sizes, maximumBytes));
    try {
      await expect(capture(client, transcript, migrated)).rejects.toThrow(
        "codex_rollout_rewrite_input_limit"
      );
      expect(client.artifacts.get(sourceId)?.id).toBe(parent.artifact.id);
      expect(client.artifacts.get(sourceId)?.closureHash).toBeUndefined();
      expect(client.generations.size).toBe(0);
    } finally {
      bounded.mockRestore();
    }
  });

  it("does not charge newly appended activity against the immutable rewrite proof", async () => {
    const client = new RewriteClient();
    const transcript = transcriptPath(temporaryDirectory());
    const { original, migrated } = fixture();
    await capture(client, transcript, original);
    const maximumBytes =
      Buffer.byteLength(original.map(line).join("")) +
      Buffer.byteLength(migrated.map(line).join(""));
    const policy =
      sharedRewritePolicy.conversationSourceRewriteProofWithinLimit;
    const bounded = vi
      .spyOn(sharedRewritePolicy, "conversationSourceRewriteProofWithinLimit")
      .mockImplementation((sizes) => policy(sizes, maximumBytes));
    const answer = "Live answer ".repeat(500).trim();
    try {
      const result = await capture(client, transcript, [
        ...migrated,
        event({ type: "task_started", turn_id: "new-turn" }, 5),
        event(
          {
            type: "item_completed",
            thread_id: sourceId,
            turn_id: "new-turn",
            item: {
              type: "AgentMessage",
              id: "new-answer",
              content: [{ type: "Text", text: answer }]
            }
          },
          6
        ),
        event({ type: "task_complete", turn_id: "new-turn" }, 7)
      ]);
      expect(result.canonicalCursorOffset).toBe(
        result.artifact.providerCursorOffset
      );
      expect(
        client.itemBatches.flat().find((item) => item.rawText === answer)
          ?.projectionStatus
      ).toBe("pending");
    } finally {
      bounded.mockRestore();
    }
  });
});
