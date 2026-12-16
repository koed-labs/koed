import { createHash } from "node:crypto";
import fs, { createReadStream, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

import {
  CONVERSATION_SOURCE_REPLICATION_MAX_SEGMENT_BYTES,
  CONVERSATION_SOURCE_REWRITE_MAX_PROOF_BYTES,
  conversationSourceRewriteProofWithinLimit,
  conversationSourceRewriteGenerationId,
  type RepositoryIdentity,
  type PersonalFolderObservation,
  type ConversationSourceRewriteFrontier
} from "@koed-labs/shared";
import {
  verifyCodexTranscriptRewrite,
  verifyCodexTranscriptContinuation,
  collectCodexTranscriptContinuationAncestors,
  type CodexTranscriptContinuationEvidence
} from "./codex-transcript-rewrite.js";

import { MemoryApiError } from "./index.js";
import {
  historicalPrefixComponentId,
  liveOnlyHistoryPrefix
} from "@koed-labs/shared";
import {
  ensureHistoricalPrefix,
  verifyHistoricalPrefixParent
} from "./historical-source-prefix.js";
import { rawConversationItemBatches } from "./raw-conversation-items.js";
import {
  buildCodexTranscriptConversationItems,
  extractTranscriptSessionMetadata,
  parseTranscriptJournalBytes,
  transcriptJournalParserState,
  type TranscriptContext,
  type TranscriptJournalParserState
} from "./codex-transcript-parser.js";
import { codexCanonicalConversationItemKey } from "./codex-conversation-source-adapter.js";
import type { RawConversationItemRequest } from "./conversation-source-types.js";

const BOUNDARY_SCAN_BYTES = 64 * 1024;

export interface ConversationSourceArtifact {
  id: string;
  sourceComponentId?: string;
  sessionId: string;
  externalSessionId: string;
  sourceFingerprint: string;
  journalStartOffset: number;
  journalStartLine: number;
  liveStartOffset: number;
  liveStartLine: number;
  providerCursorOffset: number;
  providerCursorLine: number;
  currentSourceLength: number;
  sourceModifiedAt: string | null;
  sourceGenerationId?: string;
  priorGenerationClosure?: {
    sourceGenerationId: string;
    contentDigest: string;
  } | null;
  closureHash?: string | null;
  redactedSourceLabel?: string;
}

interface ConversationSourceSegment {
  id: string;
  artifactId: string;
  segmentIndex: number;
  sourceStartOffset: number;
  sourceEndOffset: number;
  sourceStartLine: number;
  sourceEndLine: number;
  plaintextDigest: string;
  plaintextSize: number;
}

interface ConversationSourceCursor {
  artifactId: string;
  consumerKind: "canonical_live";
  segmentIndex: number;
  sourceOffset: number;
  sourceLine: number;
  lastVerifiedDigest: string | null;
  parserState: TranscriptJournalParserState;
}

export interface ConversationSourceSessionRegistration {
  folderObservation?: PersonalFolderObservation;
  currentFolderObservation?: PersonalFolderObservation;
  repositoryIdentity?: RepositoryIdentity;
  externalSessionId: string;
  sourceRuntime: "codex" | "codex-cli";
  captureMethod: "api";
  model?: string;
  cwd?: string;
  idempotencyKey: string;
  sourceHash?: string;
  metadata: Record<string, unknown>;
  detectedProjects?: Array<{
    id: string;
    name: string;
    path: string | null;
  }>;
}

const sourceCreatedAt = (
  context: TranscriptContext,
  transcriptPath: string,
  boundary: number
): string => {
  let value = context.transcriptMetadata.timestamp;
  if (typeof value !== "string" && boundary > 0) {
    const header = nextCompleteSourceSegment(
      transcriptPath,
      0,
      boundary,
      Math.min(boundary, BOUNDARY_SCAN_BYTES)
    );
    const parsed = parseTranscriptJournalBytes({
      bytes: header,
      absoluteStartOffset: 0,
      lineIndexOffset: 0
    });
    value = extractTranscriptSessionMetadata(parsed.records).transcriptMetadata
      .timestamp;
  }
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new Error("transcript_source_created_at_missing");
  }
  return new Date(value).toISOString();
};

export interface CodexTranscriptJournalClient {
  createConversationSourceSuccessorGeneration?(
    artifactId: string,
    input: {
      expectedParentClosureHash: string;
      sourceGenerationId: string;
      originKeyId: string;
      sourceRewrite?: ConversationSourceRewriteFrontier;
    }
  ): Promise<Record<string, unknown>>;
  getConversationSourceArtifactByGeneration?(
    sourceGenerationId: string,
    sourceComponentId?: string
  ): Promise<Record<string, unknown>>;
  ensureConversationSourceArtifact(
    input: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
  lookupConversationSourceArtifact(input: {
    sourceKind: "codex";
    externalSessionId: string;
    sourceComponentId?: string;
  }): Promise<Record<string, unknown>>;
  appendConversationSourceSegment(
    artifactId: string,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
  finalizeConversationSourceArtifact(
    artifactId: string,
    input: { expectedProviderOffset: number; expectedProviderLine: number }
  ): Promise<Record<string, unknown>>;
  listConversationSourceSegments(
    artifactId: string,
    input: { afterOffset: number; limit?: number }
  ): Promise<Record<string, unknown>>;
  getConversationSourceSegmentContent(
    artifactId: string,
    segmentId: string
  ): Promise<Record<string, unknown>>;
  getConversationSourceCursor(
    artifactId: string,
    consumerKind: string
  ): Promise<Record<string, unknown>>;
  advanceConversationSourceCursor(
    artifactId: string,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
  createConversationItems(
    input: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
  projectConversationItems(
    input?: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
}

export interface CodexTranscriptJournalResult {
  artifact: ConversationSourceArtifact;
  providerBytesAdvanced: number;
  canonicalCursorOffset: number;
  cursorAdvanced: boolean;
  turnOpen: boolean;
  turnBoundaryHandled: boolean;
  recordsConsumed: number;
  itemsPersisted: number;
  items: RawConversationItemRequest[];
}

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const sha256Bytes = (value: Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

const responseValue = <T>(
  response: Record<string, unknown>,
  key: string
): T => {
  const value = response[key];
  if (!value || typeof value !== "object") {
    throw new Error(`journal_api_response_missing_${key}`);
  }
  return value as T;
};

const isConcurrentCanonicalCursorAdvance = (error: unknown): boolean => {
  if (!(error instanceof MemoryApiError) || error.status !== 409) return false;
  const payload =
    error.payload && typeof error.payload === "object"
      ? (error.payload as { code?: unknown })
      : null;
  return (
    payload?.code === "conversation_source_consumer_cursor_conflict" ||
    error.message === "Conversation source consumer cursor conflict"
  );
};

const readSourceRange = (
  transcriptPath: string,
  start: number,
  end: number
): Buffer => {
  if (end <= start) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(end - start);
  const descriptor = fs.openSync(transcriptPath, "r");
  try {
    const bytesRead = fs.readSync(
      descriptor,
      buffer,
      0,
      buffer.byteLength,
      start
    );
    if (bytesRead !== buffer.byteLength) {
      throw new Error("transcript_source_short_read");
    }
    return buffer;
  } finally {
    fs.closeSync(descriptor);
  }
};

const nextCompleteSourceSegment = (
  transcriptPath: string,
  start: number,
  boundary: number,
  targetBytes: number,
  maximumRecordBytes = CONVERSATION_SOURCE_REPLICATION_MAX_SEGMENT_BYTES
): Buffer => {
  if (boundary <= start) return Buffer.alloc(0);
  const requestedEnd = Math.min(boundary, start + targetBytes);
  const candidate = readSourceRange(transcriptPath, start, requestedEnd);
  if (requestedEnd === boundary) {
    if (candidate.at(-1) !== 0x0a) {
      throw new Error("journal_segment_incomplete");
    }
    return candidate;
  }
  const lastNewline = candidate.lastIndexOf(0x0a);
  if (lastNewline >= 0) return candidate.subarray(0, lastNewline + 1);

  const expandedEnd = Math.min(boundary, start + maximumRecordBytes);
  const expanded = readSourceRange(transcriptPath, start, expandedEnd);
  const expandedNewline = expanded.indexOf(0x0a);
  if (expandedNewline < 0) throw new Error("transcript_record_too_large");
  return expanded.subarray(0, expandedNewline + 1);
};

export const completeTranscriptBoundary = (
  transcriptPath: string,
  maxRecordBytes = 16 * 1024 * 1024,
  framing: "json" | "newline" = "json",
  throughOffset?: number
): number => {
  const size = Math.min(
    statSync(transcriptPath).size,
    throughOffset ?? Infinity
  );
  if (size === 0) return 0;
  const descriptor = fs.openSync(transcriptPath, "r");
  try {
    const finalByte = Buffer.allocUnsafe(1);
    fs.readSync(descriptor, finalByte, 0, 1, size - 1);
    if (finalByte[0] === 0x0a) return size;
    const segments: Buffer[] = [finalByte];
    let scanned = 1;
    for (let end = size - 1; end > 0;) {
      const length = Math.min(BOUNDARY_SCAN_BYTES, end, maxRecordBytes);
      const start = end - length;
      const buffer = Buffer.allocUnsafe(length);
      fs.readSync(descriptor, buffer, 0, length, start);
      const newline = buffer.lastIndexOf(0x0a);
      if (newline >= 0) {
        if (framing === "newline") return start + newline + 1;
        const trailing = Buffer.concat([
          buffer.subarray(newline + 1),
          ...segments
        ]).toString("utf8");
        if (!trailing.trim()) return size;
        try {
          JSON.parse(trailing);
          return size;
        } catch {
          return start + newline + 1;
        }
      }
      segments.unshift(buffer);
      scanned += length;
      end = start;
      if (scanned > maxRecordBytes) {
        throw new Error("transcript_record_too_large");
      }
    }
    return 0;
  } finally {
    fs.closeSync(descriptor);
  }
};

export const newlineTerminatedTranscriptBoundary = (
  transcriptPath: string,
  throughOffset?: number
): number =>
  completeTranscriptBoundary(
    transcriptPath,
    undefined,
    "newline",
    throughOffset
  );

export const countTranscriptLines = async (
  transcriptPath: string,
  throughOffset: number
): Promise<number> => {
  if (throughOffset === 0) return 0;
  let lines = 0;
  const stream = createReadStream(transcriptPath, {
    start: 0,
    end: throughOffset - 1,
    highWaterMark: 256 * 1024
  });
  for await (const chunk of stream) {
    const bytes = chunk as Buffer;
    for (let index = 0; index < bytes.byteLength; index += 1) {
      if (bytes[index] === 0x0a) lines += 1;
    }
  }
  return lines;
};

const lookupArtifact = async (
  client: CodexTranscriptJournalClient,
  sourceSessionId: string,
  sourceComponentId?: string
): Promise<ConversationSourceArtifact | null> => {
  try {
    const response = await client.lookupConversationSourceArtifact({
      sourceKind: "codex",
      externalSessionId: sourceSessionId,
      ...(sourceComponentId ? { sourceComponentId } : {})
    });
    return responseValue<ConversationSourceArtifact>(response, "artifact");
  } catch (error) {
    if (error instanceof MemoryApiError && error.status === 404) return null;
    throw error;
  }
};

const listSegments = async (
  client: CodexTranscriptJournalClient,
  artifactId: string,
  afterOffset: number,
  limit = 2
): Promise<ConversationSourceSegment[]> => {
  const response = await client.listConversationSourceSegments(artifactId, {
    afterOffset,
    limit
  });
  if (!Array.isArray(response.segments)) {
    throw new Error("journal_api_response_missing_segments");
  }
  return response.segments as ConversationSourceSegment[];
};

const segmentBytes = async (
  client: CodexTranscriptJournalClient,
  artifactId: string,
  segment: ConversationSourceSegment
): Promise<Buffer> => {
  const response = await client.getConversationSourceSegmentContent(
    artifactId,
    segment.id
  );
  if (typeof response.bytesBase64 !== "string") {
    throw new Error("journal_api_response_missing_segment_content");
  }
  const bytes = Buffer.from(response.bytesBase64, "base64");
  if (
    bytes.byteLength !== segment.plaintextSize ||
    sha256Bytes(bytes) !== segment.plaintextDigest
  ) {
    throw new Error("journal_segment_verification_failed");
  }
  return bytes;
};

const verifyJournalledPrefix = async (
  client: CodexTranscriptJournalClient,
  artifact: ConversationSourceArtifact,
  transcriptPath: string,
  sourceSize: number
): Promise<void> => {
  if (sourceSize < artifact.providerCursorOffset) {
    throw new Error("transcript_truncated");
  }
  if (artifact.providerCursorOffset === artifact.journalStartOffset) return;
  const segment = (
    await listSegments(
      client,
      artifact.id,
      artifact.providerCursorOffset - 1,
      1
    )
  )[0];
  if (!segment || segment.sourceEndOffset !== artifact.providerCursorOffset) {
    throw new Error("journal_segment_chain_incomplete");
  }
  const currentBytes = readSourceRange(
    transcriptPath,
    segment.sourceStartOffset,
    segment.sourceEndOffset
  );
  if (sha256Bytes(currentBytes) !== segment.plaintextDigest) {
    throw new Error("transcript_prefix_mutated");
  }
};

const recoverNativeRewrite = async (input: {
  client: CodexTranscriptJournalClient;
  artifact: ConversationSourceArtifact;
  transcriptPath: string;
  boundary: number;
  context: TranscriptContext;
  redactedSourceLabel: string;
  authorize?: () => Promise<void>;
}): Promise<ConversationSourceArtifact> => {
  if (
    input.context.transcriptMetadata.history_mode !== "paginated" ||
    !input.artifact.sourceGenerationId ||
    !input.client.createConversationSourceSuccessorGeneration
  )
    throw new Error("codex_rollout_rewrite_unsupported");
  const cursor = await canonicalCursor(input.client, input.artifact);
  if (cursor.sourceOffset !== input.artifact.providerCursorOffset)
    throw new Error("codex_rollout_rewrite_capture_incomplete");
  let total = 0;
  let pages = 0;
  const evidenceCache = new Map<
    string,
    CodexTranscriptContinuationEvidence & {
      artifact: ConversationSourceArtifact;
    }
  >();
  const loadEvidence = async (artifact: ConversationSourceArtifact) => {
    if (!artifact.sourceGenerationId)
      throw new Error("codex_rollout_continuation_ancestor_unproven");
    const cached = evidenceCache.get(artifact.id);
    if (cached) return cached;
    const parts: Buffer[] = [];
    let offset = artifact.journalStartOffset;
    while (offset < artifact.providerCursorOffset) {
      if (++pages > 4_096)
        throw new Error("codex_rollout_continuation_ancestry_limit");
      const segments = await listSegments(
        input.client,
        artifact.id,
        offset,
        20
      );
      if (!segments.length) throw new Error("journal_segment_chain_incomplete");
      for (const segment of segments) {
        if (
          segment.sourceStartOffset !== offset ||
          segment.sourceEndOffset > artifact.providerCursorOffset
        )
          throw new Error("journal_segment_chain_conflict");
        total += segment.plaintextSize;
        if (
          total > CONVERSATION_SOURCE_REWRITE_MAX_PROOF_BYTES ||
          input.boundary > CONVERSATION_SOURCE_REWRITE_MAX_PROOF_BYTES
        )
          throw new Error("codex_rollout_rewrite_input_limit");
        parts.push(await segmentBytes(input.client, artifact.id, segment));
        offset = segment.sourceEndOffset;
      }
    }
    const evidence = {
      artifact,
      bytes: Buffer.concat(parts),
      startOffset: artifact.journalStartOffset,
      sourceLabel: artifact.redactedSourceLabel ?? "",
      sourceGenerationId: artifact.sourceGenerationId,
      logicalThreadId: artifact.externalSessionId,
      priorGenerationClosure: artifact.priorGenerationClosure,
      closureHash: artifact.closureHash
    };
    evidenceCache.set(artifact.id, evidence);
    return evidence;
  };
  const previousEvidence = await loadEvidence(input.artifact);
  const rewrittenBytes = readSourceRange(
    input.transcriptPath,
    0,
    input.boundary
  );
  const continuation = input.context.transcriptMetadata.history_base != null;
  if (continuation && cursor.parserState.historyMode !== "paginated")
    throw new Error("codex_rollout_continuation_parent_unproven");
  const ancestors = continuation
    ? await collectCodexTranscriptContinuationAncestors({
        previous: previousEvidence,
        rewrittenBytes,
        loadGeneration: async (generationId, from) => {
          if (!input.client.getConversationSourceArtifactByGeneration)
            return null;
          try {
            const response =
              await input.client.getConversationSourceArtifactByGeneration(
                generationId
              );
            const artifact = responseValue<ConversationSourceArtifact>(
              response,
              "artifact"
            );
            if (
              artifact.sessionId !== from.artifact.sessionId ||
              artifact.externalSessionId !== from.artifact.externalSessionId
            )
              throw new Error(
                "codex_rollout_continuation_ancestor_identity_mismatch"
              );
            return loadEvidence(artifact);
          } catch (error) {
            if (error instanceof MemoryApiError && error.status === 404)
              return null;
            throw error;
          }
        },
        loadThread: async (threadId) => {
          const artifact = await lookupArtifact(input.client, threadId);
          return artifact ? loadEvidence(artifact) : null;
        }
      })
    : [];
  const frontier = continuation
    ? verifyCodexTranscriptContinuation({
        previousBytes: previousEvidence.bytes,
        previousStartOffset: input.artifact.journalStartOffset,
        previousSourceLabel: input.artifact.redactedSourceLabel ?? "",
        rewrittenBytes,
        rewrittenSourceLabel: input.redactedSourceLabel,
        externalSessionId: input.artifact.externalSessionId,
        ancestors,
        previousHistory: {
          subagentHistoryStartOrdinal:
            cursor.parserState.subagentHistoryStartOrdinal ?? null
        }
      })
    : verifyCodexTranscriptRewrite({
        previousBytes: previousEvidence.bytes,
        rewrittenBytes,
        externalSessionId: input.artifact.externalSessionId
      });
  if (
    !conversationSourceRewriteProofWithinLimit([
      total,
      frontier.liveStartOffset - frontier.journalStartOffset
    ])
  )
    throw new Error("codex_rollout_rewrite_input_limit");
  await input.authorize?.();
  const finalized = responseValue<ConversationSourceArtifact>(
    await input.client.finalizeConversationSourceArtifact(input.artifact.id, {
      expectedProviderOffset: input.artifact.providerCursorOffset,
      expectedProviderLine: input.artifact.providerCursorLine
    }),
    "artifact"
  );
  if (!finalized.closureHash)
    throw new Error("codex_rollout_rewrite_closure_missing");
  if (
    sha256Bytes(
      readSourceRange(
        input.transcriptPath,
        frontier.journalStartOffset,
        frontier.liveStartOffset
      )
    ) !== frontier.prefixDigest
  )
    throw new Error("codex_rollout_rewrite_source_changed");
  const sourceGenerationId = conversationSourceRewriteGenerationId(
    input.artifact.sourceGenerationId,
    frontier.prefixDigest
  );
  const originKeyId = conversationSourceRewriteGenerationId(
    sourceGenerationId,
    frontier.prefixDigest
  );
  await input.authorize?.();
  return responseValue<ConversationSourceArtifact>(
    await input.client.createConversationSourceSuccessorGeneration(
      input.artifact.id,
      {
        expectedParentClosureHash: finalized.closureHash,
        sourceGenerationId,
        originKeyId,
        sourceRewrite: {
          kind: continuation
            ? "codex_paginated_continuation"
            : "codex_legacy_to_paginated",
          ...frontier,
          currentSourceLength: input.boundary,
          ...(continuation
            ? { redactedSourceLabel: input.redactedSourceLabel }
            : {})
        }
      }
    ),
    "artifact"
  );
};

const canonicalCursor = async (
  client: CodexTranscriptJournalClient,
  artifact: ConversationSourceArtifact
): Promise<ConversationSourceCursor> => {
  const response = await client.getConversationSourceCursor(
    artifact.id,
    "canonical_live"
  );
  if (response.cursor && typeof response.cursor === "object") {
    return response.cursor as ConversationSourceCursor;
  }
  return {
    artifactId: artifact.id,
    consumerKind: "canonical_live",
    segmentIndex: 0,
    sourceOffset: artifact.liveStartOffset,
    sourceLine: artifact.liveStartLine,
    lastVerifiedDigest: null,
    parserState: {}
  };
};

const persistItems = async (
  client: CodexTranscriptJournalClient,
  items: RawConversationItemRequest[],
  authorize?: () => Promise<void>
): Promise<Array<RawConversationItemRequest & { id?: string }>> => {
  const persisted: Array<RawConversationItemRequest & { id?: string }> = [];
  for (const batch of rawConversationItemBatches(items)) {
    await authorize?.();
    const response = await client.createConversationItems({ items: batch });
    if (Array.isArray(response.items)) {
      persisted.push(
        ...(response.items as Array<
          RawConversationItemRequest & { id?: string }
        >)
      );
    }
  }
  return persisted;
};

const projectItems = async (
  client: CodexTranscriptJournalClient,
  items: Array<{ id?: string }>
): Promise<void> => {
  const ids = items
    .map((item) => item.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  for (let index = 0; index < ids.length; index += 1_000) {
    const conversationItemIds = ids.slice(index, index + 1_000);
    await client.projectConversationItems({
      conversationItemIds,
      limit: conversationItemIds.length
    });
  }
};

const transcriptTurnCompleted = (item: RawConversationItemRequest): boolean =>
  (item.sourceAdapterVersion === "codex-transcript-v1" &&
    ["task_complete", "turn_aborted"].includes(item.sourceEventType ?? "")) ||
  (item.sourceAdapterVersion === "codex-app-server-conversation-v1" &&
    item.sourceEventType === "turn/completed");

const turnBoundaryControl = (input: {
  artifact: ConversationSourceArtifact;
  externalTurnId: string;
  sourceOffset: number;
  sourceLine: number;
  observedAt: number;
}): RawConversationItemRequest => {
  const stableItemId = `turn:${input.externalTurnId}:completed`;
  const identityDigest = sha256(
    JSON.stringify({
      version: 1,
      externalSessionId: input.artifact.externalSessionId,
      externalTurnId: input.externalTurnId,
      sourceOffset: input.sourceOffset,
      sourceLine: input.sourceLine
    })
  );
  const observedAt = new Date(input.observedAt).toISOString();
  return {
    sessionId: input.artifact.sessionId,
    sourceKind: "codex",
    sourceAdapterVersion: "codex-hook-signal-v1",
    sourceTransport: "hook_signal",
    externalSessionId: input.artifact.externalSessionId,
    externalThreadId: input.artifact.externalSessionId,
    externalTurnId: input.externalTurnId,
    externalItemId: stableItemId,
    sourceRecordType: "hook_signal",
    sourceEventType: "turn_completed",
    sourceSequence: input.sourceLine,
    eventTime: observedAt,
    observedAt,
    rawJson: {
      type: "hook_signal",
      payload: {
        type: "turn_completed",
        sourceFrontierOffset: input.sourceOffset,
        sourceFrontierLine: input.sourceLine
      }
    },
    sourceHash: identityDigest,
    idempotencyKey: `codex-hook-turn-boundary:${identityDigest}`,
    canonicalItemKey: codexCanonicalConversationItemKey({
      externalThreadId: input.artifact.externalSessionId,
      externalTurnId: input.externalTurnId,
      stableItemId,
      component: "control"
    }),
    canonicalStableItemId: stableItemId,
    observationKind: "control",
    observationComponent: "control",
    projectionStatus: "pending",
    projectionVersion: "codex-hook-signal-v1",
    metadata: {
      sourceEventTimeAccuracy: "source",
      sourceFrontierOffset: input.sourceOffset,
      sourceFrontierLine: input.sourceLine
    }
  };
};

type CodexTranscriptJournalInput = {
  client: CodexTranscriptJournalClient;
  sourceSession: ConversationSourceSessionRegistration;
  sourceSessionId: string;
  transcriptPath: string;
  redactedSourceLabel?: string;
  context: TranscriptContext;
  maxBytesPerBatch: number;
  journalStartOffset?: number;
  journalStartLine?: number;
  liveStartOffset: number;
  liveStartLine: number;
  existingArtifact?: ConversationSourceArtifact | null;
  expectedArtifactId?: string;
  authorize?: () => Promise<void>;
};

type CodexLiveTranscriptJournalInput = CodexTranscriptJournalInput & {
  preferStableResponseItems?: boolean;
  turnBoundaryObservedAt?: number;
  turnBoundarySourceOffset?: number;
  projectPersisted?: (
    persisted: Array<RawConversationItemRequest & { id?: string }>,
    source: RawConversationItemRequest[]
  ) => Promise<boolean | void>;
};

export const CODEX_HISTORICAL_FRONTIER_CONFLICT =
  "codex_historical_frontier_conflict";
export const CODEX_HISTORICAL_SOURCE_REPLACED =
  "codex_historical_source_replaced";
export const CODEX_HISTORICAL_SOURCE_UNAVAILABLE =
  "codex_historical_source_unavailable";

export const appendCodexTranscriptJournal = async (
  input: CodexTranscriptJournalInput,
  historical = false
) => {
  const file = await stat(input.transcriptPath);
  if (!file.isFile()) throw new Error("transcript_source_not_file");
  const boundary = completeTranscriptBoundary(
    input.transcriptPath,
    CONVERSATION_SOURCE_REPLICATION_MAX_SEGMENT_BYTES
  );
  if (boundary > 0) {
    const headBytes = nextCompleteSourceSegment(
      input.transcriptPath,
      0,
      boundary,
      BOUNDARY_SCAN_BYTES
    );
    const firstLine = headBytes.subarray(0, headBytes.indexOf(10));
    let header: unknown;
    try {
      header = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(firstLine)
      );
    } catch {
      /* The normal journal parser reports malformed complete records. */
    }
    if (
      header &&
      typeof header === "object" &&
      (header as Record<string, unknown>).type === "session_meta"
    ) {
      const nativeContext = extractTranscriptSessionMetadata([header]);
      if (nativeContext.transcriptSessionId !== input.sourceSessionId)
        throw new Error("codex_transcript_source_identity_mismatch");
      const metadata = {
        ...input.context.transcriptMetadata,
        ...nativeContext.transcriptMetadata
      };
      input = {
        ...input,
        context: { ...input.context, transcriptMetadata: metadata },
        sourceSession: {
          ...input.sourceSession,
          metadata: {
            ...input.sourceSession.metadata,
            ...(metadata.history_mode !== undefined
              ? { history_mode: metadata.history_mode }
              : {}),
            ...(metadata.subagent_history_start_ordinal !== undefined
              ? {
                  subagent_history_start_ordinal:
                    metadata.subagent_history_start_ordinal
                }
              : {})
          }
        }
      };
    }
  }
  const historyComponentId = historicalPrefixComponentId();
  let artifact =
    input.existingArtifact === undefined
      ? await lookupArtifact(input.client, input.sourceSessionId)
      : input.existingArtifact;
  const mainArtifact = artifact;
  let usingHistoryComponent = false;
  if (
    historical &&
    ((artifact && liveOnlyHistoryPrefix(artifact)) ||
      (input.expectedArtifactId && artifact?.id !== input.expectedArtifactId))
  ) {
    const prefix = await lookupArtifact(
      input.client,
      input.sourceSessionId,
      historyComponentId
    );
    if (
      prefix?.sourceComponentId === historyComponentId &&
      (!input.expectedArtifactId || prefix.id === input.expectedArtifactId)
    ) {
      artifact = prefix;
      usingHistoryComponent = true;
    }
  }
  if (input.expectedArtifactId) {
    if (!artifact) throw new Error(CODEX_HISTORICAL_SOURCE_UNAVAILABLE);
    if (artifact.id !== input.expectedArtifactId)
      throw new Error(CODEX_HISTORICAL_SOURCE_REPLACED);
  }
  const sourceFingerprint = sha256(
    `codex-transcript-v1:${input.sourceSessionId}`
  );
  if (
    usingHistoryComponent &&
    artifact &&
    artifact.providerCursorOffset < artifact.liveStartOffset
  ) {
    const frontier =
      mainArtifact &&
      (await verifyHistoricalPrefixParent({
        client: input.client,
        parent: mainArtifact,
        sourceFingerprint,
        transcriptPath: input.transcriptPath,
        selectedOffset: input.liveStartOffset
      }));
    if (
      !frontier ||
      frontier.offset !== artifact.liveStartOffset ||
      frontier.line !== artifact.liveStartLine ||
      mainArtifact?.sourceGenerationId !== artifact.sourceGenerationId
    )
      throw new Error(CODEX_HISTORICAL_FRONTIER_CONFLICT);
  }
  let rewriteParentParserState: TranscriptJournalParserState | undefined;
  if (artifact) {
    try {
      const previousCursor = await canonicalCursor(input.client, artifact);
      if (
        previousCursor.parserState?.historyMode === "legacy" &&
        input.context.transcriptMetadata.history_mode === "paginated"
      )
        throw new Error("transcript_prefix_mutated");
      await verifyJournalledPrefix(
        input.client,
        artifact,
        input.transcriptPath,
        file.size
      );
    } catch (error) {
      if (
        usingHistoryComponent &&
        error instanceof Error &&
        ["transcript_prefix_mutated", "transcript_truncated"].includes(
          error.message
        )
      )
        throw new Error(CODEX_HISTORICAL_FRONTIER_CONFLICT, { cause: error });
      if (
        input.expectedArtifactId &&
        error instanceof Error &&
        error.message === "transcript_prefix_mutated"
      ) {
        throw new Error(CODEX_HISTORICAL_SOURCE_REPLACED, { cause: error });
      }
      if (
        !(error instanceof Error) ||
        !["transcript_prefix_mutated", "transcript_truncated"].includes(
          error.message
        ) ||
        input.expectedArtifactId ||
        input.context.transcriptMetadata.history_mode !== "paginated" ||
        !input.client.createConversationSourceSuccessorGeneration
      )
        throw error;
      rewriteParentParserState = (await canonicalCursor(input.client, artifact))
        .parserState;
      artifact = await recoverNativeRewrite({
        client: input.client,
        artifact,
        transcriptPath: input.transcriptPath,
        boundary,
        context: input.context,
        redactedSourceLabel:
          input.redactedSourceLabel ?? path.basename(input.transcriptPath),
        authorize: input.authorize
      });
    }
    if (
      artifact.priorGenerationClosure &&
      artifact.liveStartOffset > artifact.journalStartOffset
    ) {
      const prefixDigest = sha256Bytes(
        readSourceRange(
          input.transcriptPath,
          artifact.journalStartOffset,
          artifact.liveStartOffset
        )
      );
      if (
        artifact.sourceGenerationId !==
        conversationSourceRewriteGenerationId(
          artifact.priorGenerationClosure.sourceGenerationId,
          prefixDigest
        )
      )
        throw new Error("codex_rollout_rewrite_source_changed");
    }
  }
  const registration = {
    sourceSession: input.sourceSession,
    sourceKind: "codex",
    externalSessionId: input.sourceSessionId,
    sourceFingerprint,
    artifactFormat: "codex_rollout_jsonl",
    artifactFormatVersion: 1,
    journalStartOffset:
      artifact?.journalStartOffset ?? input.journalStartOffset ?? 0,
    journalStartLine: artifact?.journalStartLine ?? input.journalStartLine ?? 0,
    liveStartOffset: artifact?.liveStartOffset ?? input.liveStartOffset,
    liveStartLine: artifact?.liveStartLine ?? input.liveStartLine,
    currentSourceLength: file.size,
    sourceCreatedAt: sourceCreatedAt(
      input.context,
      input.transcriptPath,
      boundary
    ),
    sourceModifiedAt: file.mtime.toISOString(),
    redactedSourceLabel:
      input.redactedSourceLabel ?? path.basename(input.transcriptPath)
  };
  if (!usingHistoryComponent) {
    artifact = responseValue<ConversationSourceArtifact>(
      await input.client.ensureConversationSourceArtifact(registration),
      "artifact"
    );
    if (
      historical &&
      !input.expectedArtifactId &&
      !artifact.priorGenerationClosure
    ) {
      const prefix = await ensureHistoricalPrefix({
        client: input.client,
        parent: artifact,
        registration,
        transcriptPath: input.transcriptPath,
        selectedOffset: input.liveStartOffset
      });
      if (prefix) {
        artifact = responseValue<ConversationSourceArtifact>(
          prefix,
          "artifact"
        );
        usingHistoryComponent = true;
      }
    }
  }
  if (!artifact) throw new Error(CODEX_HISTORICAL_SOURCE_UNAVAILABLE);
  const artifactId = artifact.id;
  const providerOffsetBefore = artifact.providerCursorOffset;
  if (input.expectedArtifactId && artifactId !== input.expectedArtifactId) {
    throw new Error(CODEX_HISTORICAL_SOURCE_REPLACED);
  }
  if (historical && artifact.liveStartOffset > input.liveStartOffset) {
    throw new Error(CODEX_HISTORICAL_FRONTIER_CONFLICT);
  }
  const appendBoundary = historical
    ? Math.min(boundary, artifact.liveStartOffset)
    : boundary;
  if (appendBoundary > artifact.providerCursorOffset) {
    const bytes = nextCompleteSourceSegment(
      input.transcriptPath,
      artifact.providerCursorOffset,
      appendBoundary,
      input.maxBytesPerBatch
    );
    if (bytes.byteLength > 0) {
      const lineCount = bytes.reduce(
        (count, byte) => count + (byte === 0x0a ? 1 : 0),
        0
      );
      const appendResponse = await input.client
        .appendConversationSourceSegment(artifactId, {
          expectedProviderOffset: artifact.providerCursorOffset,
          expectedProviderLine: artifact.providerCursorLine,
          sourceEndOffset: artifact.providerCursorOffset + bytes.byteLength,
          sourceEndLine: artifact.providerCursorLine + lineCount,
          plaintextDigest: sha256Bytes(bytes),
          plaintextSize: bytes.byteLength,
          bytesBase64: bytes.toString("base64"),
          currentSourceLength: usingHistoryComponent
            ? artifact.liveStartOffset
            : file.size,
          sourceModifiedAt: file.mtime.toISOString()
        })
        .catch(async (error: unknown) => {
          if (
            !historical ||
            !(error instanceof MemoryApiError) ||
            error.status !== 409
          ) {
            throw error;
          }
          // The live watcher can append a different page size for this range.
          // Accept forward progress only on the same verified source generation.
          const winner = await lookupArtifact(
            input.client,
            input.sourceSessionId,
            usingHistoryComponent ? historyComponentId : undefined
          );
          if (
            !winner ||
            winner.id !== artifactId ||
            winner.providerCursorOffset <= providerOffsetBefore
          ) {
            throw error;
          }
          await verifyJournalledPrefix(
            input.client,
            winner,
            input.transcriptPath,
            file.size
          );
          return { artifact: winner };
        });
      artifact = responseValue<ConversationSourceArtifact>(
        appendResponse,
        "artifact"
      );
    }
  }
  return {
    artifact,
    providerOffsetBefore,
    rewriteParentParserState,
    context: input.context
  };
};

/** Journals the frozen historical prefix. The live consumer has its own cursor. */
export const journalCodexHistoricalPrefix = async (
  input: CodexTranscriptJournalInput
): Promise<{
  artifact: ConversationSourceArtifact;
  providerOffsetBefore: number;
}> => {
  const { artifact, providerOffsetBefore } = await appendCodexTranscriptJournal(
    input,
    true
  );
  return { artifact, providerOffsetBefore };
};

export const ingestCodexTranscriptJournal = async (
  input: CodexLiveTranscriptJournalInput
): Promise<CodexTranscriptJournalResult> => {
  const appended = await appendCodexTranscriptJournal(input);
  return projectAppendedCodexJournal(input, appended);
};

/** Reuse the durable append result without reading the transcript again. */
export const projectAppendedCodexJournal = async (
  input: CodexLiveTranscriptJournalInput,
  appended: Awaited<ReturnType<typeof appendCodexTranscriptJournal>>
): Promise<CodexTranscriptJournalResult> => {
  const { artifact, providerOffsetBefore } = appended;
  let { rewriteParentParserState } = appended;
  input = { ...input, context: appended.context };

  if (
    artifact.priorGenerationClosure &&
    artifact.liveStartOffset > artifact.journalStartOffset &&
    artifact.providerCursorOffset >= artifact.liveStartOffset
  ) {
    const current = await input.client.getConversationSourceCursor(
      artifact.id,
      "canonical_live"
    );
    if (!current.cursor) {
      if (!rewriteParentParserState) {
        if (!input.client.getConversationSourceArtifactByGeneration)
          throw new Error("codex_rollout_rewrite_parent_cursor_unavailable");
        const parent = responseValue<ConversationSourceArtifact>(
          await input.client.getConversationSourceArtifactByGeneration(
            artifact.priorGenerationClosure.sourceGenerationId
          ),
          "artifact"
        );
        rewriteParentParserState = (await canonicalCursor(input.client, parent))
          .parserState;
      }
      const prefixBytes = readSourceRange(
        input.transcriptPath,
        artifact.journalStartOffset,
        artifact.liveStartOffset
      );
      if (
        artifact.sourceGenerationId !==
        conversationSourceRewriteGenerationId(
          artifact.priorGenerationClosure.sourceGenerationId,
          sha256Bytes(prefixBytes)
        )
      )
        throw new Error("codex_rollout_rewrite_source_changed");
      const parsedPrefix = parseTranscriptJournalBytes({
        bytes: prefixBytes,
        absoluteStartOffset: artifact.journalStartOffset,
        lineIndexOffset: artifact.journalStartLine,
        prior: {
          historyMode: "paginated",
          ...(rewriteParentParserState.approvalHelperConversation === true
            ? { approvalHelperConversation: true }
            : {})
        },
        context: input.context
      });
      if (
        parsedPrefix.checkpoint.offset !== artifact.liveStartOffset ||
        parsedPrefix.checkpoint.lineCount !== artifact.liveStartLine
      )
        throw new Error("codex_rollout_rewrite_boundary_invalid");
      const [frontierSegment] = await listSegments(
        input.client,
        artifact.id,
        artifact.liveStartOffset - 1,
        1
      );
      if (
        !frontierSegment ||
        frontierSegment.sourceStartOffset >= artifact.liveStartOffset ||
        frontierSegment.sourceEndOffset < artifact.liveStartOffset
      )
        throw new Error("journal_checkpoint_outside_segment");
      await segmentBytes(input.client, artifact.id, frontierSegment);
      await input.authorize?.();
      try {
        await input.client.advanceConversationSourceCursor(artifact.id, {
          consumerKind: "canonical_live",
          expectedSourceOffset: artifact.liveStartOffset,
          sourceOffset: artifact.liveStartOffset,
          sourceLine: artifact.liveStartLine,
          segmentIndex: frontierSegment.segmentIndex,
          lastVerifiedDigest: frontierSegment.plaintextDigest,
          parserState: transcriptJournalParserState(parsedPrefix.checkpoint)
        });
      } catch (error) {
        if (!isConcurrentCanonicalCursorAdvance(error)) throw error;
        const winner = await input.client.getConversationSourceCursor(
          artifact.id,
          "canonical_live"
        );
        if (!winner.cursor) throw error;
      }
    }
  }
  const cursor = await canonicalCursor(input.client, artifact);
  const hasTurnBoundary =
    input.turnBoundaryObservedAt !== undefined &&
    input.turnBoundarySourceOffset !== undefined;
  if (
    (input.turnBoundaryObservedAt === undefined) !==
    (input.turnBoundarySourceOffset === undefined)
  ) {
    throw new Error("turn_boundary_identity_incomplete");
  }
  if (
    hasTurnBoundary &&
    input.turnBoundarySourceOffset! < cursor.sourceOffset
  ) {
    throw new Error("turn_boundary_frontier_already_consumed");
  }
  if (
    hasTurnBoundary &&
    input.turnBoundarySourceOffset === cursor.sourceOffset
  ) {
    const activeTurnId = cursor.parserState.activeTurnId;
    const boundaryItems = activeTurnId
      ? [
          turnBoundaryControl({
            artifact,
            externalTurnId: activeTurnId,
            sourceOffset: cursor.sourceOffset,
            sourceLine: cursor.sourceLine,
            observedAt: input.turnBoundaryObservedAt!
          })
        ]
      : [];
    const persisted =
      boundaryItems.length > 0
        ? await persistItems(input.client, boundaryItems, input.authorize)
        : [];
    if (persisted.length > 0) {
      await projectItems(input.client, persisted);
    }
    return {
      artifact,
      providerBytesAdvanced:
        artifact.providerCursorOffset - providerOffsetBefore,
      canonicalCursorOffset: cursor.sourceOffset,
      cursorAdvanced: false,
      turnOpen: false,
      turnBoundaryHandled: true,
      recordsConsumed: 0,
      itemsPersisted: persisted.length,
      items: boundaryItems
    };
  }
  if (cursor.sourceOffset >= artifact.providerCursorOffset) {
    return {
      artifact,
      providerBytesAdvanced:
        artifact.providerCursorOffset - providerOffsetBefore,
      canonicalCursorOffset: cursor.sourceOffset,
      cursorAdvanced: false,
      turnOpen: Boolean(cursor.parserState.activeTurnId),
      turnBoundaryHandled: false,
      recordsConsumed: 0,
      itemsPersisted: 0,
      items: []
    };
  }
  const segments = await listSegments(
    input.client,
    artifact.id,
    cursor.sourceOffset
  );
  if (segments.length === 0) {
    throw new Error("journal_segment_chain_incomplete");
  }
  let expectedOffset = cursor.sourceOffset;
  const parts: Buffer[] = [];
  for (const segment of segments) {
    if (
      segment.sourceStartOffset > expectedOffset ||
      segment.sourceEndOffset <= expectedOffset
    ) {
      throw new Error("journal_segment_chain_conflict");
    }
    const bytes = await segmentBytes(input.client, artifact.id, segment);
    const start = Math.max(0, expectedOffset - segment.sourceStartOffset);
    parts.push(bytes.subarray(start));
    expectedOffset = segment.sourceEndOffset;
  }
  const availableBytes = Buffer.concat(parts);
  const turnBoundaryInPage =
    hasTurnBoundary &&
    input.turnBoundarySourceOffset! > cursor.sourceOffset &&
    input.turnBoundarySourceOffset! <= expectedOffset;
  const parserBytes = turnBoundaryInPage
    ? availableBytes.subarray(
        0,
        input.turnBoundarySourceOffset! - cursor.sourceOffset
      )
    : availableBytes;
  const parsed = parseTranscriptJournalBytes({
    bytes: parserBytes,
    absoluteStartOffset: cursor.sourceOffset,
    lineIndexOffset: cursor.sourceLine,
    prior: cursor.parserState,
    context: input.context,
    deferPageEndingAssistantEvent: !turnBoundaryInPage
  });
  if (parsed.checkpoint.offset <= cursor.sourceOffset) {
    return {
      artifact,
      providerBytesAdvanced:
        artifact.providerCursorOffset - providerOffsetBefore,
      canonicalCursorOffset: cursor.sourceOffset,
      cursorAdvanced: false,
      turnOpen: Boolean(cursor.parserState.activeTurnId),
      turnBoundaryHandled: false,
      recordsConsumed: 0,
      itemsPersisted: 0,
      items: []
    };
  }
  const checkpointSegment = segments.find(
    (segment) =>
      parsed.checkpoint.offset > segment.sourceStartOffset &&
      parsed.checkpoint.offset <= segment.sourceEndOffset
  );
  if (!checkpointSegment) {
    throw new Error("journal_checkpoint_outside_segment");
  }
  const sourceItems = buildCodexTranscriptConversationItems({
    records: parsed.records,
    indexOffset: parsed.indexOffset,
    sessionId: artifact.sessionId,
    sourceSessionId: artifact.externalSessionId,
    sourceTransport: "transcript",
    sourceFingerprint: artifact.sourceFingerprint,
    threadKind: input.context.threadKind,
    parentThreadId: input.context.parentThreadId,
    preferStableResponseItems: input.preferStableResponseItems
  });
  let activeTurnId = parsed.checkpoint.activeTurnId;
  if (!activeTurnId) {
    for (let index = sourceItems.length - 1; index >= 0; index -= 1) {
      const externalTurnId = sourceItems[index]?.externalTurnId;
      if (externalTurnId) {
        activeTurnId = externalTurnId;
        break;
      }
    }
  }
  const sourceCompletedTurn = sourceItems.some(transcriptTurnCompleted);
  const turnBoundaryAtCheckpoint =
    turnBoundaryInPage &&
    parsed.checkpoint.offset === input.turnBoundarySourceOffset;
  const boundaryControl =
    turnBoundaryAtCheckpoint && activeTurnId && !sourceCompletedTurn
      ? turnBoundaryControl({
          artifact,
          externalTurnId: activeTurnId,
          sourceOffset: parsed.checkpoint.offset,
          sourceLine: parsed.checkpoint.lineCount,
          observedAt: input.turnBoundaryObservedAt!
        })
      : null;
  const items = boundaryControl
    ? [...sourceItems, boundaryControl]
    : sourceItems;
  const persisted = await persistItems(input.client, items, input.authorize);
  let shouldAdvance = true;
  if (input.projectPersisted) {
    shouldAdvance = (await input.projectPersisted(persisted, items)) !== false;
  } else {
    await projectItems(input.client, persisted);
  }
  if (!shouldAdvance) {
    return {
      artifact,
      providerBytesAdvanced:
        artifact.providerCursorOffset - providerOffsetBefore,
      canonicalCursorOffset: cursor.sourceOffset,
      cursorAdvanced: false,
      turnOpen: Boolean(parsed.checkpoint.activeTurnId),
      turnBoundaryHandled: false,
      recordsConsumed: parsed.records.length,
      itemsPersisted: persisted.length,
      items
    };
  }
  const completedTurn = sourceCompletedTurn || boundaryControl !== null;
  let canonicalCursorOffset = parsed.checkpoint.offset;
  let cursorAdvanced = true;
  try {
    await input.client.advanceConversationSourceCursor(artifact.id, {
      consumerKind: "canonical_live",
      expectedSourceOffset: cursor.sourceOffset,
      sourceOffset: parsed.checkpoint.offset,
      sourceLine: parsed.checkpoint.lineCount,
      segmentIndex: checkpointSegment.segmentIndex,
      lastVerifiedDigest: checkpointSegment.plaintextDigest,
      parserState: {
        ...transcriptJournalParserState(parsed.checkpoint),
        ...(activeTurnId && (!completedTurn || parsed.checkpoint.activeTurnId)
          ? { activeTurnId }
          : { activeTurnId: undefined })
      }
    });
  } catch (error) {
    if (!isConcurrentCanonicalCursorAdvance(error)) throw error;
    const winningCursor = await canonicalCursor(input.client, artifact);
    if (winningCursor.sourceOffset < parsed.checkpoint.offset) throw error;
    canonicalCursorOffset = winningCursor.sourceOffset;
    cursorAdvanced = false;
  }
  return {
    artifact,
    providerBytesAdvanced: artifact.providerCursorOffset - providerOffsetBefore,
    canonicalCursorOffset,
    cursorAdvanced,
    turnOpen: !completedTurn && Boolean(activeTurnId),
    turnBoundaryHandled:
      turnBoundaryAtCheckpoint &&
      canonicalCursorOffset >= parsed.checkpoint.offset &&
      (completedTurn || !activeTurnId),
    recordsConsumed: parsed.records.length,
    itemsPersisted: persisted.length,
    items
  };
};
