import { historicalPrefixComponentId } from "@koed-labs/shared";
import {
  ensureHistoricalPrefix,
  isHistoricalPrefixConflict
} from "./historical-source-prefix.js";
import { piCaptureRegistrationContext } from "./capture-repository-context.js";
import { createHash } from "node:crypto";
import fs from "node:fs";

import {
  newlineTerminatedTranscriptBoundary,
  countTranscriptLines
} from "./codex-transcript-journal.js";
import type { RawConversationItemRequest } from "./conversation-source-types.js";
import { MemoryApiClient, MemoryApiError } from "./index.js";
import {
  parsePiSessionJournalBytes,
  piHistoricalImportItem,
  piSessionRecordTimestamp,
  type PiSessionParserState
} from "./pi-session-parser.js";
import {
  discoverPiTranscriptSignals,
  piSessionIdentity,
  piSourceFingerprint,
  PI_HISTORY_IDENTITY_CHANGED,
  readPiTranscriptBaselines,
  readPiWatcherActivation,
  verifiedPiSessionPath,
  type PiTranscriptWatcherSignal
} from "./pi-transcript-watcher.js";
import {
  HISTORICAL_CAPTURE_POLICY_EXCLUDED,
  historicalBatchGate,
  completeAutomaticHistoricalRun,
  completeAutomaticHistoricalSource,
  createHistoricalSourceInOpenRun,
  historicalObjectValue,
  historicalSourceExcludedByRange,
  resolveAutomaticHistoricalJournalBatchBytes,
  resumeHistoricalSourceExcludedByRange,
  selectHistoricalCandidates,
  skipAutomaticHistoricalSource,
  skippedHistoricalSourceResult,
  transitionAutomaticHistoricalSource
} from "./automatic-historical-provider.js";
import { rawConversationTransportItems } from "./raw-conversation-items.js";
import type {
  HistoricalCandidateSelection,
  HistoricalProviderBatchResult,
  HistoricalProviderAdapter
} from "./historical-ingestion-coordinator.js";
import {
  readLastTranscriptTimestamp,
  readTranscriptPrefixAt
} from "./transcript-activity.js";

type Artifact = {
  id: string;
  sessionId: string;
  providerCursorOffset: number;
  providerCursorLine: number;
  journalStartOffset?: number;
  journalStartLine?: number;
  priorGenerationClosure?: Record<string, unknown> | null;
  liveStartOffset?: number;
  liveStartLine?: number;
  sourceFingerprint: string;
};
type HistoricalSource = {
  id: string;
  runId: string;
  artifactId: string;
  sessionId: string;
  sourceSessionId: string;
  sourceFingerprint: string;
  historicalCursorOffset: number;
  historicalCursorLine: number;
  historicalCursorParserState?: Record<string, unknown>;
  historicalCursorCurrentTurnId?: string;
  registrationFrontierOffset: number;
  state: string;
  failureReason?: string | null;
  rawIngestedRecordCount?: number;
  semanticReady?: boolean;
  lcmComplete?: boolean;
};

export interface PiHistoricalCandidate {
  sourceSessionId: string;
  transcriptPath: string;
  cwd: string;
  latestActivityAt: string;
  frontierOffset: number;
  frontierLine?: number;
}
type Segment = {
  id: string;
  segmentIndex: number;
  sourceStartOffset: number;
  sourceEndOffset: number;
  plaintextDigest: string;
};
const hash = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const artifactFrom = (response: Record<string, unknown>): Artifact => {
  if (!response.artifact || typeof response.artifact !== "object")
    throw new Error("pi_historical_artifact_missing");
  return response.artifact as Artifact;
};
const lookupPiArtifact = async (
  client: MemoryApiClient,
  externalSessionId: string,
  sourceComponentId?: string
): Promise<Artifact | null> => {
  try {
    return artifactFrom(
      await client.lookupConversationSourceArtifact({
        sourceKind: "pi",
        externalSessionId,
        ...(sourceComponentId ? { sourceComponentId } : {})
      })
    );
  } catch (error) {
    if (error instanceof MemoryApiError && error.status === 404) return null;
    throw error;
  }
};
const objectFrom = <T>(response: Record<string, unknown>, key: string): T => {
  const value = response[key];
  if (!value || typeof value !== "object")
    throw new Error(`pi_historical_${key}_missing`);
  return value as T;
};
const readRange = (target: string, start: number, end: number): Buffer => {
  if (end - start > 16 * 1024 * 1024)
    throw new Error("pi_historical_read_range_unbounded");
  const bytes = Buffer.alloc(end - start);
  const descriptor = fs.openSync(target, "r");
  try {
    if (fs.readSync(descriptor, bytes, 0, bytes.length, start) !== bytes.length)
      throw new Error("pi_historical_short_read");
    return bytes;
  } finally {
    fs.closeSync(descriptor);
  }
};

const PI_HISTORICAL_FRONTIER_UNTERMINATED =
  "pi_historical_frontier_unterminated";
const PI_HISTORICAL_FRONTIER_CONFLICT = "pi_historical_frontier_conflict";

class PiHistoricalRegistrationBoundaryError extends Error {
  constructor(
    readonly diagnosticCode:
      | typeof PI_HISTORICAL_FRONTIER_CONFLICT
      | typeof PI_HISTORICAL_FRONTIER_UNTERMINATED
      | typeof PI_HISTORY_IDENTITY_CHANGED,
    readonly artifactId: string,
    readonly missingHistoricalPrefix = false
  ) {
    super(diagnosticCode);
  }
}

const nextCompleteJournalSegment = (
  target: string,
  start: number,
  boundary: number,
  targetBytes: number
): Buffer => {
  const requestedEnd = Math.min(boundary, start + targetBytes);
  const candidate = readRange(target, start, requestedEnd);
  if (requestedEnd === boundary) {
    if (candidate.at(-1) !== 0x0a)
      throw new Error(PI_HISTORICAL_FRONTIER_UNTERMINATED);
    return candidate;
  }
  const lastNewline = candidate.lastIndexOf(0x0a);
  if (lastNewline >= 0) return candidate.subarray(0, lastNewline + 1);
  const expandedEnd = Math.min(boundary, start + 16 * 1024 * 1024);
  const expanded = readRange(target, start, expandedEnd);
  const expandedNewline = expanded.indexOf(0x0a);
  if (expandedNewline < 0) throw new Error("pi_historical_record_too_large");
  return expanded.subarray(0, expandedNewline + 1);
};

export const registerPiHistoricalTranscriptSource = async (
  client: MemoryApiClient,
  signal: PiTranscriptWatcherSignal,
  env: NodeJS.ProcessEnv = process.env,
  options: {
    frontierOffset?: number;
    frontierLine?: number;
    maxBytesPerPass?: number;
    expectedSourceFingerprint?: string;
  } = {}
): Promise<
  Artifact & {
    registrationFrontierOffset: number;
    registrationFrontierLine: number;
  }
> => {
  const target = await verifiedPiSessionPath(signal.transcriptPath, env);
  const identity = piSessionIdentity(target);
  if (identity.id !== signal.sourceSessionId)
    throw new Error("pi_historical_session_identity_mismatch");
  const file = fs.statSync(target);
  const savedBoundary =
    options.frontierOffset ?? newlineTerminatedTranscriptBoundary(target);
  if (
    !Number.isSafeInteger(savedBoundary) ||
    savedBoundary < 0 ||
    savedBoundary > file.size
  ) {
    throw new Error("pi_historical_frontier_unavailable");
  }
  const boundary = newlineTerminatedTranscriptBoundary(target, savedBoundary);
  const fingerprint = piSourceFingerprint(identity.id, target);
  if (
    options.expectedSourceFingerprint &&
    (fingerprint !== options.expectedSourceFingerprint ||
      identity.cwd !== signal.cwd)
  )
    throw new Error("pi_historical_session_identity_mismatch");

  const liveStartLine =
    boundary === savedBoundary &&
    options.frontierLine !== undefined &&
    options.frontierLine >= 0
      ? options.frontierLine
      : await countTranscriptLines(target, boundary);
  const registration = {
    sourceSession: {
      externalSessionId: identity.id,
      ...piCaptureRegistrationContext(identity.id, env),
      sourceRuntime: "pi",
      captureMethod: "api",
      cwd: identity.cwd,
      idempotencyKey: `pi-session:${identity.id}`,
      sourceHash: hash({ provider: "pi", sessionId: identity.id }),
      metadata: {
        sourceKind: "pi",
        sourceAdapterVersion: "pi-session-v1",
        parentSession: identity.parentSession ?? null
      }
    },
    sourceKind: "pi",
    sourceComponentId: "main",
    sourceComponentRole: "primary",
    parentSourceComponentId: null,
    contentFraming: "jsonl",
    externalSessionId: identity.id,
    sourceFingerprint: fingerprint,
    artifactFormat: "pi_session_jsonl",
    artifactFormatVersion: 1,
    journalStartOffset: 0,
    journalStartLine: 0,
    liveStartOffset: boundary,
    liveStartLine,
    currentSourceLength: file.size,
    sourceCreatedAt: file.birthtime.toISOString(),
    sourceModifiedAt: file.mtime.toISOString(),
    redactedSourceLabel: `${identity.id}.jsonl`
  };
  let artifact =
    (await lookupPiArtifact(client, identity.id)) ??
    artifactFrom(await client.ensureConversationSourceArtifact(registration));
  if (
    options.expectedSourceFingerprint &&
    artifact.sourceFingerprint !== options.expectedSourceFingerprint
  )
    throw new PiHistoricalRegistrationBoundaryError(
      PI_HISTORY_IDENTITY_CHANGED,
      artifact.id,
      true
    );
  let prefixComponentId: string | undefined;
  try {
    const prefix =
      !artifact.priorGenerationClosure &&
      (await ensureHistoricalPrefix({
        client,
        parent: artifact,
        registration,
        transcriptPath: target,
        selectedOffset: boundary
      }));
    if (prefix) {
      artifact = artifactFrom(prefix);
      prefixComponentId = historicalPrefixComponentId();
    }
  } catch (error) {
    if (isHistoricalPrefixConflict(error)) {
      throw new PiHistoricalRegistrationBoundaryError(
        PI_HISTORICAL_FRONTIER_CONFLICT,
        artifact.id,
        true
      );
    }
    throw error;
  }
  const registrationFrontierOffset =
    typeof artifact.liveStartOffset === "number"
      ? artifact.liveStartOffset
      : boundary;
  if (
    !Number.isSafeInteger(registrationFrontierOffset) ||
    registrationFrontierOffset < 0 ||
    registrationFrontierOffset > file.size
  ) {
    throw new PiHistoricalRegistrationBoundaryError(
      PI_HISTORICAL_FRONTIER_CONFLICT,
      artifact.id
    );
  }
  if (
    newlineTerminatedTranscriptBoundary(target, registrationFrontierOffset) !==
    registrationFrontierOffset
  ) {
    throw new PiHistoricalRegistrationBoundaryError(
      PI_HISTORICAL_FRONTIER_UNTERMINATED,
      artifact.id
    );
  }
  if (registrationFrontierOffset > boundary)
    throw new PiHistoricalRegistrationBoundaryError(
      PI_HISTORICAL_FRONTIER_CONFLICT,
      artifact.id
    );
  const registrationFrontierLine =
    typeof artifact.liveStartLine === "number" &&
    Number.isSafeInteger(artifact.liveStartLine) &&
    artifact.liveStartLine >= 0
      ? artifact.liveStartLine
      : registrationFrontierOffset === savedBoundary &&
          options.frontierLine !== undefined &&
          options.frontierLine >= 0
        ? options.frontierLine
        : await countTranscriptLines(target, registrationFrontierOffset);
  while (artifact.providerCursorOffset < registrationFrontierOffset) {
    const bytes = nextCompleteJournalSegment(
      target,
      artifact.providerCursorOffset,
      registrationFrontierOffset,
      options.maxBytesPerPass ?? 16 * 1024 * 1024
    );
    const lines = bytes.reduce(
      (count, byte) => count + (byte === 10 ? 1 : 0),
      0
    );
    const expectedOffset = artifact.providerCursorOffset;
    try {
      artifact = artifactFrom(
        await client.appendConversationSourceSegment(artifact.id, {
          expectedProviderOffset: expectedOffset,
          expectedProviderLine: artifact.providerCursorLine,
          sourceEndOffset: expectedOffset + bytes.length,
          sourceEndLine: artifact.providerCursorLine + lines,
          plaintextDigest: createHash("sha256").update(bytes).digest("hex"),
          plaintextSize: bytes.length,
          bytesBase64: bytes.toString("base64"),
          currentSourceLength: prefixComponentId
            ? registrationFrontierOffset
            : file.size,
          sourceModifiedAt: file.mtime.toISOString()
        })
      );
    } catch (error) {
      if (!(error instanceof MemoryApiError) || error.status !== 409) {
        throw error;
      }
      const converged = artifactFrom(
        await client.lookupConversationSourceArtifact({
          sourceKind: "pi",
          externalSessionId: identity.id,
          ...(prefixComponentId ? { sourceComponentId: prefixComponentId } : {})
        })
      );
      if (
        converged.id !== artifact.id ||
        converged.providerCursorOffset <= expectedOffset
      )
        throw error;
      artifact = converged;
    }
    if (options.maxBytesPerPass !== undefined) break;
  }
  return {
    ...artifact,
    sourceFingerprint: artifact.sourceFingerprint ?? fingerprint,
    registrationFrontierOffset,
    registrationFrontierLine
  };
};

const historicalItem = piHistoricalImportItem;

const piHistoricalGapItem = (input: {
  source: HistoricalSource;
  sourceOffset: number;
  sourceLength: number;
  sourceLine: number;
  sourceBytes: Buffer;
}): ReturnType<typeof historicalItem> => {
  const sourceDigest = createHash("sha256")
    .update(input.sourceBytes)
    .digest("hex");
  const discriminator = `gap:${input.sourceLine}:${sourceDigest.slice(0, 16)}`;
  const rawJson = {
    type: "pi_historical_gap",
    reason: "pi_historical_record_exceeds_product_ceiling",
    sourceOffset: input.sourceOffset,
    sourceLength: input.sourceLength,
    sourceDigest
  };
  return historicalItem({
    sourceKind: "pi",
    sourceAdapterVersion: "pi-session-v1",
    sourceTransport: "historical_import",
    sessionId: input.source.sessionId,
    externalSessionId: input.source.sourceSessionId,
    externalThreadId: input.source.sourceSessionId,
    externalItemId: discriminator,
    sourceRecordType: "historical_gap",
    sourceEventType: "record_skipped",
    sourceLineNumber: input.sourceLine,
    sourceSequence: input.sourceLine * 1_000,
    rawJson,
    sourceHash: hash(rawJson),
    idempotencyKey: `pi-session:${input.source.sourceSessionId}:${discriminator}`,
    observationKind: "reconciliation",
    observationComponent: "historical_gap",
    projectionStatus: "raw_only",
    projectionVersion: "pi-session-v1",
    metadata: {
      transcriptItemDiscriminator: discriminator,
      transcriptSourceLineNumber: input.sourceLine,
      transcriptByteOffset: input.sourceOffset,
      sourceFingerprint: input.source.sourceFingerprint,
      gapReason: "pi_historical_record_exceeds_product_ceiling",
      gapSourceDigest: sourceDigest,
      gapSourceLength: input.sourceLength
    }
  });
};

export const importPiHistoricalSource = async (
  client: MemoryApiClient,
  source: HistoricalSource
): Promise<{ sourceId: string; batchCount: number; itemCount: number }> => {
  let offset = source.historicalCursorOffset;
  let line = source.historicalCursorLine;
  let parserState: PiSessionParserState | undefined;
  let batchCount = 0;
  let itemCount = 0;
  while (offset < source.registrationFrontierOffset) {
    const page = await client.listConversationSourceSegments(
      source.artifactId,
      { afterOffset: offset, limit: 20 }
    );
    const segments = (page.segments as Segment[] | undefined) ?? [];
    if (segments.length === 0)
      throw new Error("pi_historical_journal_segment_missing");
    for (const segment of segments) {
      if (
        offset >= source.registrationFrontierOffset ||
        segment.sourceEndOffset <= offset ||
        segment.sourceStartOffset > offset
      )
        continue;
      const content = await client.getConversationSourceSegmentContent(
        source.artifactId,
        segment.id
      );
      if (typeof content.bytesBase64 !== "string")
        throw new Error("pi_historical_segment_content_missing");
      const sourceBytes = Buffer.from(content.bytesBase64, "base64");
      const end = Math.min(
        segment.sourceEndOffset,
        source.registrationFrontierOffset
      );
      const bytes = sourceBytes.subarray(
        offset - segment.sourceStartOffset,
        end - segment.sourceStartOffset
      );
      const parsed = parsePiSessionJournalBytes({
        bytes,
        absoluteStartOffset: offset,
        lineIndexOffset: line,
        sessionId: source.sessionId,
        externalSessionId: source.sourceSessionId,
        sourceFingerprint: source.sourceFingerprint,
        prior: parserState,
        sourceTransport: "historical_import"
      });
      const items = parsed.items.map(historicalItem);
      await client.ingestHistoricalImportBatch(
        source.id,
        {
          expectedSourceOffset: offset,
          sourceOffset: end,
          sourceLine: parsed.checkpoint.lineCount,
          segmentIndex: segment.segmentIndex,
          lastVerifiedDigest: segment.plaintextDigest,
          parserState: parsed.parserState,
          items
        },
        "receipt"
      );
      offset = end;
      line = parsed.checkpoint.lineCount;
      parserState = parsed.parserState;
      batchCount += 1;
      itemCount += items.length;
    }
  }
  return { sourceId: source.id, batchCount, itemCount };
};

const lookupHistoricalSource = async (
  client: MemoryApiClient,
  artifactId: string
): Promise<HistoricalSource | null> => {
  try {
    return historicalObjectValue<HistoricalSource>(
      await client.lookupHistoricalImportSource(artifactId),
      "source",
      "pi_historical_source_missing"
    );
  } catch (error) {
    if (error instanceof MemoryApiError && error.status === 404) return null;
    throw error;
  }
};

// A source can commit before its artifact ID reaches the local checkpoint.
// The prefix and the primary journal may both exist for the same Session.
const findRegisteredPiSource = async (
  client: MemoryApiClient,
  selection: HistoricalCandidateSelection
): Promise<HistoricalSource | null> => {
  for (const component of [historicalPrefixComponentId(), undefined]) {
    const artifact = await lookupPiArtifact(
      client,
      selection.candidateId,
      component
    );
    if (
      !artifact ||
      artifact.sourceFingerprint !== selection.adapterState?.sourceFingerprint
    )
      continue;
    const source = await lookupHistoricalSource(client, artifact.id);
    if (source) return source;
  }
  return null;
};

export const importNextPiHistoricalBatch = async (
  client: MemoryApiClient,
  source: HistoricalSource,
  config: { maxRows: number; maxBytes: number }
): Promise<boolean> => {
  if (source.historicalCursorOffset >= source.registrationFrontierOffset) {
    return false;
  }
  const page = await client.listConversationSourceSegments(source.artifactId, {
    afterOffset: source.historicalCursorOffset,
    limit: 1
  });
  const segment = (page.segments as Segment[] | undefined)?.[0];
  if (
    !segment ||
    segment.sourceStartOffset > source.historicalCursorOffset ||
    segment.sourceEndOffset <= source.historicalCursorOffset
  ) {
    throw new Error("pi_historical_journal_segment_missing");
  }
  const content = await client.getConversationSourceSegmentContent(
    source.artifactId,
    segment.id
  );
  if (typeof content.bytesBase64 !== "string") {
    throw new Error("pi_historical_segment_content_missing");
  }
  const sourceBytes = Buffer.from(content.bytesBase64, "base64");
  if (
    sourceBytes.length !==
    segment.sourceEndOffset - segment.sourceStartOffset
  ) {
    throw new Error("pi_historical_segment_content_incomplete");
  }
  const availableEnd = Math.min(
    segment.sourceEndOffset,
    source.registrationFrontierOffset
  );
  const available = sourceBytes.subarray(
    source.historicalCursorOffset - segment.sourceStartOffset,
    availableEnd - segment.sourceStartOffset
  );
  if (
    availableEnd === source.registrationFrontierOffset &&
    available.at(-1) !== 0x0a
  ) {
    throw new Error(PI_HISTORICAL_FRONTIER_UNTERMINATED);
  }
  const sourceByteLimit = Math.max(1_024, Math.floor(config.maxBytes / 3));
  let localEnd = Math.min(available.length, sourceByteLimit);
  if (localEnd < available.length) {
    const newline = available.lastIndexOf(0x0a, localEnd - 1);
    if (newline < 0) {
      const next = available.indexOf(0x0a, localEnd);
      if (next < 0) throw new Error("pi_historical_record_incomplete");
      localEnd = next + 1;
    } else {
      localEnd = newline + 1;
    }
  }
  let rows = 0;
  for (let index = 0; index < localEnd; index += 1) {
    if (available[index] !== 0x0a) continue;
    rows += 1;
    if (rows === config.maxRows) {
      localEnd = index + 1;
      break;
    }
  }
  const parserState = source.historicalCursorParserState as
    | PiSessionParserState
    | undefined;
  let parsed: ReturnType<typeof parsePiSessionJournalBytes>;
  let items: ReturnType<typeof historicalItem>[];
  for (;;) {
    parsed = parsePiSessionJournalBytes({
      bytes: available.subarray(0, localEnd),
      absoluteStartOffset: source.historicalCursorOffset,
      lineIndexOffset: source.historicalCursorLine,
      sessionId: source.sessionId,
      externalSessionId: source.sourceSessionId,
      sourceFingerprint: source.sourceFingerprint,
      prior: parserState,
      sourceTransport: "historical_import"
    });
    let transportItems: RawConversationItemRequest[];
    try {
      transportItems = parsed.items.flatMap((item) =>
        rawConversationTransportItems(item).map((transportItem) => ({
          ...transportItem,
          metadata: {
            ...transportItem.metadata,
            transcriptItemDiscriminator:
              item.metadata.transcriptItemDiscriminator,
            ...(item.metadata.transcriptByteOffset !== undefined
              ? {
                  transcriptByteOffset: item.metadata.transcriptByteOffset
                }
              : {}),
            ...(item.metadata.transcriptSourceLineNumber !== undefined
              ? {
                  transcriptSourceLineNumber:
                    item.metadata.transcriptSourceLineNumber
                }
              : {})
          }
        }))
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        ![
          "Raw conversation item exceeds the logical item limit",
          "Raw conversation item requires too many transport chunks"
        ].includes(error.message)
      ) {
        throw error;
      }
      transportItems = [];
    }
    items = transportItems.map(historicalItem);
    if (Buffer.byteLength(JSON.stringify(items), "utf8") <= config.maxBytes) {
      break;
    }
    const previous = available.lastIndexOf(0x0a, localEnd - 2);
    if (previous < 0) {
      break;
    }
    localEnd = previous + 1;
  }
  const end = source.historicalCursorOffset + localEnd;
  let skippedRecordCount = 0;
  if (Buffer.byteLength(JSON.stringify(items), "utf8") > 3_800_000) {
    items = [];
  }
  const range = {
    expectedSourceOffset: source.historicalCursorOffset,
    sourceOffset: end,
    segmentIndex: segment.segmentIndex,
    lastVerifiedDigest: segment.plaintextDigest
  };
  if (
    items.length === 0 &&
    parsed.items.length > 0 &&
    available.indexOf(0x0a) === localEnd - 1
  ) {
    // One record that no item batch can carry. The API already stores it in
    // the journal and imports it from there. If the API cannot import it
    // either, the gap below keeps the Conversation moving.
    try {
      await client.ingestHistoricalImportBatch(source.id, {
        kind: "journal_range",
        ...range
      });
      return true;
    } catch (error) {
      if (!(error instanceof MemoryApiError) || error.status !== 422) {
        throw error;
      }
    }
  }
  if (items.length === 0 && parsed.items.length > 0) {
    items = [
      piHistoricalGapItem({
        source,
        sourceOffset: source.historicalCursorOffset,
        sourceLength: localEnd,
        sourceLine: source.historicalCursorLine,
        sourceBytes: available.subarray(0, localEnd)
      })
    ];
    skippedRecordCount = 1;
  }
  await client.ingestHistoricalImportBatch(
    source.id,
    {
      ...range,
      sourceLine: parsed.checkpoint.lineCount,
      parserState: parsed.parserState,
      ...(skippedRecordCount > 0 ? { skippedRecordCount } : {}),
      items
    },
    "receipt"
  );
  return true;
};

const selectionSignal = (
  candidate: PiHistoricalCandidate
): PiTranscriptWatcherSignal => ({
  sourceSessionId: candidate.sourceSessionId,
  transcriptPath: candidate.transcriptPath,
  cwd: candidate.cwd,
  eventName: "HistoricalImport",
  observedAt: candidate.latestActivityAt
});

export const discoverPiHistoricalCandidates = async (
  env: NodeJS.ProcessEnv = process.env,
  candidateIds?: readonly string[],
  historical?: { anchorAt: string; client: MemoryApiClient }
): Promise<PiHistoricalCandidate[]> => {
  const pending = candidateIds ? new Set(candidateIds) : undefined;
  const baselines = historical ? readPiTranscriptBaselines(env) : undefined;
  const candidates: PiHistoricalCandidate[] = [];
  for (const signal of await discoverPiTranscriptSignals(env)) {
    if (pending && !pending.has(signal.sourceSessionId)) continue;
    const transcriptPath = await verifiedPiSessionPath(
      signal.transcriptPath,
      env
    );
    const frontierOffset = newlineTerminatedTranscriptBoundary(transcriptPath);
    const latestActivityAt = pending
      ? (signal.observedAt ?? new Date(0).toISOString())
      : await readLastTranscriptTimestamp(
          transcriptPath,
          frontierOffset,
          piSessionRecordTimestamp
        );
    if (!latestActivityAt) continue;
    let prefix: {
      frontierOffset: number;
      frontierLine?: number;
      latestActivityAt?: string;
    } = { frontierOffset, latestActivityAt };
    if (
      historical &&
      !pending &&
      Date.parse(latestActivityAt) > Date.parse(historical.anchorAt)
    ) {
      const artifact = await lookupPiArtifact(
        historical.client,
        signal.sourceSessionId
      );
      const savedFrontier =
        artifact?.liveStartOffset ?? baselines?.[transcriptPath];
      const boundary =
        typeof savedFrontier === "number" &&
        Number.isSafeInteger(savedFrontier) &&
        savedFrontier >= 0
          ? Math.min(frontierOffset, savedFrontier)
          : frontierOffset;
      prefix = await readTranscriptPrefixAt(
        transcriptPath,
        boundary,
        historical.anchorAt,
        piSessionRecordTimestamp
      );
    }
    if (!prefix.latestActivityAt) continue;
    candidates.push({
      sourceSessionId: signal.sourceSessionId,
      transcriptPath,
      cwd: signal.cwd,
      ...prefix,
      latestActivityAt: prefix.latestActivityAt
    });
  }
  return candidates;
};

const matchesFrozenPiSource = (
  candidate: PiHistoricalCandidate,
  selection: HistoricalCandidateSelection
) =>
  selection.candidateId === candidate.sourceSessionId &&
  selection.adapterState?.projectId === candidate.cwd &&
  selection.adapterState.sourceFingerprint ===
    piSourceFingerprint(candidate.sourceSessionId, candidate.transcriptPath);

export const createPiHistoricalProviderAdapter = (input: {
  client: MemoryApiClient;
  env?: NodeJS.ProcessEnv;
}): HistoricalProviderAdapter<PiHistoricalCandidate> => {
  const env = input.env ?? process.env;
  const configuredRows = Number(env.MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_ROWS);
  const configuredBytes = Number(
    env.MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_BYTES
  );
  const batchConfig = {
    maxRows:
      Number.isSafeInteger(configuredRows) && configuredRows >= 1
        ? Math.min(configuredRows, 500)
        : 500,
    maxBytes:
      Number.isSafeInteger(configuredBytes) && configuredBytes >= 1_024
        ? Math.min(configuredBytes, 3_800_000)
        : 3_800_000
  };
  const maxJournalBytesPerPass =
    resolveAutomaticHistoricalJournalBatchBytes(env);
  const terminalSourceResult = (
    source: HistoricalSource | null,
    selection: HistoricalCandidateSelection,
    fallbackDiagnostic?: string
  ): HistoricalProviderBatchResult | null => {
    if (source?.state === "skipped")
      return skippedHistoricalSourceResult(
        source,
        selection,
        source.failureReason ?? fallbackDiagnostic
      );
    if (source?.state !== "completed") return null;
    return { state: "completed", selection, runId: source.runId };
  };
  const skipSource = async (
    source: HistoricalSource,
    selection: HistoricalCandidateSelection,
    diagnosticCode: string
  ) => {
    await skipAutomaticHistoricalSource(input.client, source, diagnosticCode);
    return skippedHistoricalSourceResult(source, selection, diagnosticCode);
  };
  return {
    aiClient: "pi",
    legacyActivationAt: readPiWatcherActivation,
    retryLegacyHistoricalPrefix: (selection) =>
      (selection.terminalState === "completed" &&
        selection.frontierOffset > 0) ||
      (selection.terminalState === "skipped" &&
        selection.terminalReason === PI_HISTORICAL_FRONTIER_CONFLICT),
    discoverCandidates: (candidateIds, _onDiagnostic, anchorAt) =>
      discoverPiHistoricalCandidates(
        env,
        candidateIds,
        anchorAt ? { anchorAt, client: input.client } : undefined
      ),
    candidateId: (candidate) => candidate.sourceSessionId,
    matchesFrozenSource: matchesFrozenPiSource,
    selectCandidates: (candidates, now) =>
      selectHistoricalCandidates({
        aiClient: "pi",
        candidates,
        now,
        adapterState: (candidate) => ({
          projectId: candidate.cwd,
          sourceFingerprint: piSourceFingerprint(
            candidate.sourceSessionId,
            candidate.transcriptPath
          )
        })
      }),
    async processNextBatch({ candidate, selection, runId }) {
      const fingerprint = selection.adapterState?.sourceFingerprint;
      let currentSelection = selection;
      let source = selection.artifactId
        ? await lookupHistoricalSource(input.client, selection.artifactId)
        : null;
      if (
        !source &&
        fingerprint !== undefined &&
        (!candidate || !matchesFrozenPiSource(candidate, selection))
      ) {
        if (!selection.artifactId) {
          source = await findRegisteredPiSource(input.client, selection);
          if (source)
            currentSelection = { ...selection, artifactId: source.artifactId };
        }
        if (!source && candidate)
          return {
            state: "skipped",
            selection,
            ...(runId ? { runId } : {}),
            diagnosticCode: PI_HISTORY_IDENTITY_CHANGED
          };
      }
      if (!source && !candidate)
        return { state: "waiting", selection, ...(runId ? { runId } : {}) };
      // A registered source has the entire prefix. Never reopen a replacement
      // transcript to count lines or resume already journaled work.
      if (!source && candidate && currentSelection.frontierLine < 0) {
        currentSelection = {
          ...currentSelection,
          frontierLine: await countTranscriptLines(
            candidate.transcriptPath,
            currentSelection.frontierOffset
          )
        };
      }
      const settled =
        source && !historicalSourceExcludedByRange(source)
          ? terminalSourceResult(source, currentSelection)
          : null;
      if (settled) return settled;
      // The shared scheduler keeps this decision and the resulting producer
      // work under one lease. Check before artifact registration as that step
      // can append raw transcript segments of its own.
      const gate = await historicalBatchGate(
        input.client,
        currentSelection,
        runId,
        source?.sessionId
      );
      if (gate?.state === "skipped") {
        if (!source && !currentSelection.artifactId) {
          const artifact =
            (await lookupPiArtifact(
              input.client,
              currentSelection.candidateId,
              historicalPrefixComponentId()
            )) ??
            (await lookupPiArtifact(
              input.client,
              currentSelection.candidateId
            ));
          if (artifact) {
            currentSelection = { ...currentSelection, artifactId: artifact.id };
            source = await lookupHistoricalSource(input.client, artifact.id);
          }
        }
        return (
          terminalSourceResult(source, currentSelection) ??
          (source
            ? await skipSource(
                source,
                currentSelection,
                HISTORICAL_CAPTURE_POLICY_EXCLUDED
              )
            : gate)
        );
      }
      if (gate) return gate;
      if (!source) {
        if (!candidate) return { state: "waiting", selection, runId };
        let artifact: Awaited<
          ReturnType<typeof registerPiHistoricalTranscriptSource>
        >;
        try {
          artifact = await registerPiHistoricalTranscriptSource(
            input.client,
            selectionSignal(candidate),
            env,
            {
              frontierOffset: currentSelection.frontierOffset,
              frontierLine: currentSelection.frontierLine,
              ...(typeof fingerprint === "string"
                ? { expectedSourceFingerprint: fingerprint }
                : {}),
              maxBytesPerPass: maxJournalBytesPerPass
            }
          );
        } catch (error) {
          if (!(error instanceof PiHistoricalRegistrationBoundaryError))
            throw error;
          if (error.missingHistoricalPrefix) {
            return {
              state: "skipped",
              selection: currentSelection,
              ...(runId ? { runId } : {}),
              diagnosticCode: error.diagnosticCode
            };
          }
          // Source creation may have committed before the coordinator saved the artifact ID.
          currentSelection = {
            ...currentSelection,
            artifactId: error.artifactId
          };
          const existingSource = await lookupHistoricalSource(
            input.client,
            error.artifactId
          );
          const recovered = terminalSourceResult(
            existingSource,
            currentSelection,
            error.diagnosticCode
          );
          if (recovered) return recovered;
          if (existingSource) {
            return skipSource(
              existingSource,
              currentSelection,
              error.diagnosticCode
            );
          }
          return {
            state: "skipped",
            selection: currentSelection,
            ...(runId ? { runId } : {}),
            diagnosticCode: error.diagnosticCode
          };
        }
        currentSelection = {
          ...currentSelection,
          artifactId: artifact.id,
          frontierOffset: artifact.registrationFrontierOffset,
          frontierLine: artifact.registrationFrontierLine
        };
        if (artifact.providerCursorOffset < currentSelection.frontierOffset) {
          return {
            state: "progress",
            selection: currentSelection,
            ...(runId ? { runId } : {})
          };
        }
        const artifactId = artifact.id;
        source = await lookupHistoricalSource(input.client, artifactId);
        if (!source) {
          const created = await createHistoricalSourceInOpenRun(
            input.client,
            runId,
            {
              artifactId,
              aiClient: "pi",
              detectedProject: {
                path: candidate.cwd,
                cwd: candidate.cwd
              }
            }
          );
          return {
            state: "progress",
            selection: currentSelection,
            runId: created.runId
          };
        }
      }
      const activeRunId = source.runId;
      if (historicalSourceExcludedByRange(source)) {
        await resumeHistoricalSourceExcludedByRange(input.client, source);
        return {
          state: "progress",
          selection: currentSelection,
          runId: activeRunId
        };
      }
      const recovered = terminalSourceResult(source, currentSelection);
      if (recovered) return recovered;
      if (
        source.state === "failed" &&
        (source.failureReason === PI_HISTORICAL_FRONTIER_UNTERMINATED ||
          source.failureReason === PI_HISTORICAL_FRONTIER_CONFLICT)
      ) {
        return skipSource(source, currentSelection, source.failureReason);
      }
      if (["paused", "failed"].includes(source.state)) {
        return {
          state: "waiting",
          selection: currentSelection,
          runId: activeRunId
        };
      }
      if (["discovered", "eligible", "queued"].includes(source.state)) {
        await transitionAutomaticHistoricalSource(input.client, source);
        return {
          state: "progress",
          selection: currentSelection,
          runId: activeRunId
        };
      }
      if (source.state !== "importing") {
        return {
          state: "waiting",
          selection: currentSelection,
          runId: activeRunId
        };
      }
      let progressed: boolean;
      try {
        progressed = await importNextPiHistoricalBatch(
          input.client,
          source,
          batchConfig
        );
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== PI_HISTORICAL_FRONTIER_UNTERMINATED
        )
          throw error;
        return skipSource(
          source,
          currentSelection,
          PI_HISTORICAL_FRONTIER_UNTERMINATED
        );
      }
      if (progressed) {
        return {
          state: "progress",
          selection: currentSelection,
          runId: activeRunId
        };
      }
      const completion = await completeAutomaticHistoricalSource(
        input.client,
        source
      );
      return {
        state: completion.completed ? "completed" : "source_exhausted",
        selection: currentSelection,
        runId: activeRunId,
        ...(!completion.completed && completion.diagnosticCode
          ? { diagnosticCode: completion.diagnosticCode }
          : {}),
        ...(!completion.completed && completion.waitReason
          ? { waitReason: completion.waitReason }
          : {})
      };
    },
    completeRun: (runId) => completeAutomaticHistoricalRun(input.client, runId)
  };
};

const transition = (
  client: MemoryApiClient,
  kind: "run" | "source",
  id: string,
  expectedState: string,
  state: string
) =>
  kind === "run"
    ? client.transitionHistoricalImportRun(id, { expectedState, state })
    : client.transitionHistoricalImportSource(id, { expectedState, state });

export const importSelectedPiHistory = async (input: {
  client: MemoryApiClient;
  sourceSessionIds: readonly string[];
  env?: NodeJS.ProcessEnv;
}): Promise<Record<string, unknown>> => {
  const requested = new Set(input.sourceSessionIds);
  if (requested.size === 0)
    throw new Error("pi_historical_import_requires_session_selection");
  const signals = (await discoverPiTranscriptSignals(input.env)).filter(
    (signal) => requested.has(signal.sourceSessionId)
  );
  const found = new Set(signals.map((signal) => signal.sourceSessionId));
  const missing = [...requested].filter((id) => !found.has(id));
  if (missing.length)
    throw new Error(`pi_historical_sessions_not_found:${missing.join(",")}`);
  const run = objectFrom<{ id: string }>(
    await input.client.createHistoricalImportRun(),
    "run"
  );
  for (const [from, to] of [
    ["discovered", "eligible"],
    ["eligible", "queued"],
    ["queued", "importing"]
  ] as const)
    await transition(input.client, "run", run.id, from, to);
  const results = [];
  for (const signal of signals) {
    const artifact = await registerPiHistoricalTranscriptSource(
      input.client,
      signal,
      input.env
    );
    let source = objectFrom<HistoricalSource>(
      await input.client.createHistoricalImportSource({
        runId: run.id,
        artifactId: artifact.id,
        aiClient: "pi",
        detectedProject: { path: signal.cwd, cwd: signal.cwd }
      }),
      "source"
    );
    for (const [from, to] of [
      ["discovered", "eligible"],
      ["eligible", "queued"],
      ["queued", "importing"]
    ] as const)
      if (source.state === from)
        source = objectFrom<HistoricalSource>(
          await transition(input.client, "source", source.id, from, to),
          "source"
        );
    const result = await importPiHistoricalSource(input.client, {
      ...source,
      registrationFrontierOffset: artifact.registrationFrontierOffset,
      sourceFingerprint: artifact.sourceFingerprint
    });
    await transition(
      input.client,
      "source",
      source.id,
      "importing",
      "completed"
    );
    results.push(result);
  }
  return { runId: run.id, sources: results };
};
