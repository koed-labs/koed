import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

import type { HistoricalAdmissionDecision } from "@koed-labs/shared";

import {
  completeAutomaticHistoricalRun,
  completeAutomaticHistoricalSource,
  createHistoricalSourceInOpenRun,
  type HistoricalCompletionResult
} from "./automatic-historical-provider.js";
import {
  countTranscriptLines,
  ingestCodexTranscriptJournal,
  type ConversationSourceArtifact,
  type ConversationSourceSessionRegistration
} from "./codex-transcript-journal.js";
import {
  buildCodexTranscriptConversationItems,
  codexHistoricalImportItem,
  parseTranscriptJournalBytes,
  transcriptJournalParserState,
  type TranscriptContext,
  type TranscriptJournalParserState
} from "./codex-transcript-parser.js";
import {
  type HistoricalCandidateSelection,
  type HistoricalProviderBatchResult,
  type HistoricalProviderAdapter
} from "./historical-ingestion-coordinator.js";
import { MemoryApiClient, MemoryApiError } from "./index.js";

const AUTOMATIC_WINDOW_DAYS = 30;
const AUTOMATIC_CONVERSATION_CAP = 50;

export interface CodexHistoricalCandidate {
  sourceSessionId: string;
  transcriptPath: string;
  redactedSourceLabel?: string;
  withTranscript?: <T>(
    consume: (readablePath: string) => Promise<T>
  ) => Promise<T>;
  context: TranscriptContext;
  sourceSession: ConversationSourceSessionRegistration;
  frontierOffset: number;
  frontierLine?: number;
  latestActivityAt: string;
  projectId?: string;
  projectName: string;
  projectFingerprint?: string;
}

export interface CodexHistoricalIngestionConfig {
  maxBatchRows: number;
  maxBatchBytes: number;
  maxBatchRuntimeMs: number;
  maxJournalBytesPerBatch: number;
}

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
  registrationFrontierOffset: number;
  state: string;
};

type SourceSegment = {
  id: string;
  segmentIndex: number;
  sourceStartOffset: number;
  sourceEndOffset: number;
  sourceStartLine: number;
  sourceEndLine: number;
  plaintextDigest: string;
  plaintextSize: number;
};

const boundedInteger = (
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number
): number => {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
};

export const resolveCodexHistoricalIngestionConfig = (
  env: NodeJS.ProcessEnv = process.env
): CodexHistoricalIngestionConfig => ({
  maxBatchRows: boundedInteger(
    env,
    "MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_ROWS",
    100,
    1,
    500
  ),
  maxBatchBytes: boundedInteger(
    env,
    "MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_BYTES",
    1_000_000,
    1_024,
    3_800_000
  ),
  maxBatchRuntimeMs: boundedInteger(
    env,
    "MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_RUNTIME_MS",
    15_000,
    100,
    60_000
  ),
  maxJournalBytesPerBatch: boundedInteger(
    env,
    "MEMORY_HISTORICAL_IMPORT_JOURNAL_BATCH_BYTES",
    1_048_576,
    1_024,
    4_194_304
  )
});

const objectValue = <T>(
  response: Record<string, unknown>,
  key: string,
  errorCode: string
): T => {
  const value = response[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(errorCode);
  }
  return value as T;
};

const lookupSource = async (
  client: MemoryApiClient,
  artifactId: string
): Promise<HistoricalSource | null> => {
  try {
    return objectValue<HistoricalSource>(
      await client.lookupHistoricalImportSource(artifactId),
      "source",
      "historical_source_response_missing"
    );
  } catch (error) {
    if (error instanceof MemoryApiError && error.status === 404) return null;
    throw error;
  }
};

const policyAdmits = async (
  client: MemoryApiClient,
  selection: HistoricalCandidateSelection
): Promise<boolean> => {
  const response = await client.effectiveCapturePolicy({
    ...(typeof selection.adapterState?.projectId === "string"
      ? { projectId: selection.adapterState.projectId }
      : {}),
    threadId: selection.candidateId
  });
  const policy = objectValue<Record<string, unknown>>(
    response,
    "policy",
    "historical_policy_response_missing"
  );
  return (
    policy.visibility === "personal" &&
    policy.captureState === "enabled" &&
    policy.paused !== true
  );
};

const rawAdmission = async (
  client: MemoryApiClient
): Promise<HistoricalAdmissionDecision> => {
  const response = await client.historicalImportAdmission();
  if (response.admitted === true) return { admitted: true };
  const reasons = new Set([
    "no_historical_backlog",
    "api_degraded",
    "queue_degraded",
    "embedding_service_degraded",
    "capacity_profile_unavailable",
    "live_projection_pressure",
    "concurrency_cap"
  ]);
  if (
    response.admitted === false &&
    typeof response.reason === "string" &&
    reasons.has(response.reason)
  ) {
    return response as HistoricalAdmissionDecision;
  }
  throw new Error("historical_admission_response_invalid");
};

const transitionSourceOneStep = async (
  client: MemoryApiClient,
  source: HistoricalSource
): Promise<HistoricalSource> => {
  const next =
    source.state === "discovered"
      ? "eligible"
      : source.state === "eligible"
        ? "queued"
        : source.state === "queued"
          ? "importing"
          : null;
  if (!next) return source;
  return objectValue<HistoricalSource>(
    await client.transitionHistoricalImportSource(source.id, {
      expectedState: source.state,
      state: next
    }),
    "source",
    "historical_source_transition_response_missing"
  );
};

const historicalItem = codexHistoricalImportItem;

const parserState = (
  checkpoint: ReturnType<typeof parseTranscriptJournalBytes>["checkpoint"]
): TranscriptJournalParserState => transcriptJournalParserState(checkpoint);

const verifiedSegmentBytes = async (
  client: MemoryApiClient,
  artifactId: string,
  segment: SourceSegment
): Promise<Buffer> => {
  const response = await client.getConversationSourceSegmentContent(
    artifactId,
    segment.id
  );
  if (typeof response.bytesBase64 !== "string") {
    throw new Error("historical_segment_content_missing");
  }
  const bytes = Buffer.from(response.bytesBase64, "base64");
  if (bytes.byteLength !== segment.plaintextSize) {
    throw new Error("historical_segment_size_mismatch");
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== segment.plaintextDigest) {
    throw new Error("historical_segment_digest_mismatch");
  }
  return bytes;
};

const nextLineBoundary = (bytes: Buffer, maximum: number): number => {
  const target = Math.min(bytes.byteLength, maximum);
  if (target === bytes.byteLength) return target;
  const before = bytes.lastIndexOf(0x0a, target - 1);
  if (before >= 0) return before + 1;
  const after = bytes.indexOf(0x0a, target);
  if (after < 0) throw new Error("historical_record_exceeds_batch_limit");
  return after + 1;
};

const historicalItemsFor = (
  input: Parameters<typeof buildCodexHistoricalBatch>[0],
  records: unknown[],
  lineIndexOffset: number
): ReturnType<typeof historicalItem>[] =>
  buildCodexTranscriptConversationItems({
    records,
    indexOffset: lineIndexOffset,
    sessionId: input.source.sessionId,
    sourceSessionId: input.source.sourceSessionId,
    sourceTransport: "historical_import",
    sourceFingerprint: input.source.sourceFingerprint,
    threadKind:
      input.selection.adapterState?.threadKind === "subagent"
        ? "subagent"
        : "conversation",
    ...(typeof input.selection.adapterState?.parentThreadId === "string"
      ? { parentThreadId: input.selection.adapterState.parentThreadId }
      : {})
  }).map(historicalItem);

const exceedsBatchLimits = (
  input: Parameters<typeof buildCodexHistoricalBatch>[0],
  items: ReturnType<typeof historicalItem>[],
  nextItems: ReturnType<typeof historicalItem>[]
): boolean => {
  const combined = [...items, ...nextItems];
  return (
    combined.length > input.config.maxBatchRows ||
    Buffer.byteLength(JSON.stringify(combined), "utf8") >
      input.config.maxBatchBytes
  );
};

const isMalformedRecordError = (error: unknown): boolean =>
  error instanceof Error &&
  /malformed complete JSONL record/.test(error.message);

// The parser refuses a record that contradicts the state it resumed from: an
// ordinal that does not advance, or a session header that changes the history
// mode or the subagent boundary. The same bytes are refused on every pass, so
// retrying cannot help.
const refusedHistoryCodes = new Set([
  "codex_transcript_invalid_ordinal",
  "codex_transcript_history_mode_changed",
  "codex_transcript_history_boundary_changed"
]);

const refusedHistoryCode = (error: unknown): string | undefined =>
  error instanceof Error && refusedHistoryCodes.has(error.message)
    ? error.message
    : undefined;

export const buildCodexHistoricalBatch = (input: {
  bytes: Buffer;
  absoluteStartOffset: number;
  lineIndexOffset: number;
  prior: TranscriptJournalParserState;
  source: HistoricalSource;
  selection: HistoricalCandidateSelection;
  config: CodexHistoricalIngestionConfig;
  now?: () => number;
  /**
   * When the runtime budget started. The importer passes the same start to
   * every attempt at one batch, so looking further ahead does not renew it.
   */
  startedAt?: number;
}) => {
  const now = input.now ?? (() => performance.now());
  const startedAt = input.startedAt ?? now();
  let localOffset = 0;
  let line = input.lineIndexOffset;
  let state = input.prior;
  let malformedRecordCount = 0;
  let items: ReturnType<typeof historicalItem>[] = [];
  const context: TranscriptContext = {
    threadKind:
      input.selection.adapterState?.threadKind === "subagent"
        ? "subagent"
        : "conversation",
    transcriptSessionId: input.source.sourceSessionId,
    transcriptMetadata: {}
  };
  recordLoop: while (localOffset < input.bytes.byteLength) {
    // A trailing event_msg/agent_message with no stable response_item yet
    // must not become its own item: a later page could still supply the
    // response_item that supersedes it, and the two have different source
    // identities, so committing both would duplicate the same assistant
    // turn. Grow this record's page one record at a time -- re-parsing with
    // deferPageEndingAssistantEvent each time -- until the parser actually
    // advances past localOffset (nothing was deferred, or a later record
    // resolved it), we run out of available records (leave the deferred
    // tail for the next batch, exactly like the live watcher), or growth
    // hits the batch caps (force a non-deferred resolve so a source can
    // never stall on this the way an oversized single record used to).
    // Undated records wait for a dated one whatever the caps say, so a page
    // that resolved nothing at the caps keeps growing: parsing the same
    // bytes again cannot move it.
    let pageEnd = localOffset;
    let lastGoodPageEnd = localOffset;
    let recordsInPage = 0;
    for (;;) {
      const newline = input.bytes.indexOf(0x0a, pageEnd);
      if (newline < 0) {
        if (pageEnd === localOffset) {
          throw new Error("historical_segment_record_incomplete");
        }
        break recordLoop;
      }
      pageEnd = newline + 1;
      recordsInPage += 1;
      const pageBytes = input.bytes.subarray(localOffset, pageEnd);
      const atGrowthCap =
        pageBytes.byteLength >= input.config.maxBatchBytes ||
        recordsInPage >= input.config.maxBatchRows;
      let parsed: ReturnType<typeof parseTranscriptJournalBytes>;
      try {
        parsed = parseTranscriptJournalBytes({
          bytes: pageBytes,
          absoluteStartOffset: input.absoluteStartOffset + localOffset,
          lineIndexOffset: line,
          prior: state,
          context,
          deferPageEndingAssistantEvent: !atGrowthCap
        });
      } catch (error) {
        const refused = refusedHistoryCode(error) !== undefined;
        if (!refused && !isMalformedRecordError(error)) throw error;
        // The parser throws on the first record it cannot accept, in file
        // order, so a page that only just started failing must be failing
        // on the record most recently added to it: everything through
        // lastGoodPageEnd already parsed cleanly on an earlier growth
        // attempt (or there was no growth yet). Re-resolve that known-good
        // prefix without deferral risk and commit it.
        if (lastGoodPageEnd > localOffset) {
          const goodParsed = parseTranscriptJournalBytes({
            bytes: input.bytes.subarray(localOffset, lastGoodPageEnd),
            absoluteStartOffset: input.absoluteStartOffset + localOffset,
            lineIndexOffset: line,
            prior: state,
            context
          });
          const goodItems = historicalItemsFor(input, goodParsed.records, line);
          if (refused) {
            // The batch ends here, so the prefix follows the ordinary batch
            // rules: it waits for the next batch when it does not fit with
            // the items already collected, and the cursor moves only as far
            // as the parser resolved, which stops before a record it still
            // holds back.
            if (exceedsBatchLimits(input, items, goodItems)) {
              if (localOffset === 0) {
                throw new Error("historical_record_exceeds_batch_limit", {
                  cause: error
                });
              }
              break recordLoop;
            }
            localOffset =
              goodParsed.checkpoint.offset - input.absoluteStartOffset;
          }
          items = [...items, ...goodItems];
          state = parserState(goodParsed.checkpoint);
          line = goodParsed.checkpoint.lineCount;
        }
        if (refused) {
          // End the batch before the refused record, so every record the
          // parser resolved ahead of it is committed. A batch that cannot
          // commit anything ahead of the refused record fails, which marks
          // the source as unimportable.
          if (localOffset === 0) throw error;
          break recordLoop;
        }
        // Treat the newly-added record as the isolated malformed one,
        // exactly as a single-record page would have.
        malformedRecordCount += 1;
        localOffset = pageEnd;
        line += 1;
        continue recordLoop;
      }
      const resolvedThroughOffset = parsed.checkpoint.offset;
      const pageAbsoluteEnd = input.absoluteStartOffset + pageEnd;
      const resolvedNothing =
        resolvedThroughOffset <= input.absoluteStartOffset + localOffset;
      if (
        resolvedThroughOffset < pageAbsoluteEnd &&
        (!atGrowthCap || resolvedNothing)
      ) {
        // Still deferred: nothing new to commit yet. Keep growing the page.
        lastGoodPageEnd = pageEnd;
        continue;
      }
      const nextItems = historicalItemsFor(input, parsed.records, line);
      if (exceedsBatchLimits(input, items, nextItems)) {
        if (localOffset === 0) {
          // The first unit of the batch does not fit and there is no smaller
          // one. It is committed as a journal range instead of as items. The
          // range ends where the parser resolved, not at records it holds.
          const journalRangeBytes =
            resolvedThroughOffset - input.absoluteStartOffset;
          if (journalRangeBytes <= 0) {
            throw new Error("historical_record_exceeds_batch_limit");
          }
          return {
            bytesConsumed: 0,
            sourceLine: line,
            parserState: state,
            malformedRecordCount,
            items: [],
            journalRangeBytes,
            // A response item the parser holds back, past the end of the
            // range, already decided how the assistant events in the range
            // are stored. The API reads the range alone and cannot see it.
            journalRangeAssistantMessagePreference:
              parsed.checkpoint.assistantMessagePreference
          };
        }
        break recordLoop;
      }
      items = [...items, ...nextItems];
      state = parserState(parsed.checkpoint);
      line = parsed.checkpoint.lineCount;
      localOffset = resolvedThroughOffset - input.absoluteStartOffset;
      break;
    }
    if (now() - startedAt >= input.config.maxBatchRuntimeMs) break;
  }
  return {
    bytesConsumed: localOffset,
    sourceLine: line,
    parserState: state,
    malformedRecordCount,
    items,
    journalRangeBytes: 0,
    journalRangeAssistantMessagePreference: undefined
  };
};

// How many segments past the cursor's own one batch may read while it looks
// for the record that resolves deferred ones.
const MAXIMUM_FOLLOWING_SEGMENTS = 3;

const importNextBatch = async (input: {
  client: MemoryApiClient;
  source: HistoricalSource;
  selection: HistoricalCandidateSelection;
  config: CodexHistoricalIngestionConfig;
  now?: () => number;
}): Promise<boolean | string> => {
  const now = input.now ?? (() => performance.now());
  // One runtime budget for the batch, however often the window grows.
  const startedAt = now();
  const frontier = input.source.registrationFrontierOffset;
  if (input.source.historicalCursorOffset >= frontier) return false;
  const response = await input.client.listConversationSourceSegments(
    input.source.artifactId,
    { afterOffset: input.source.historicalCursorOffset, limit: 1 }
  );
  const segment = Array.isArray(response.segments)
    ? (response.segments as SourceSegment[])[0]
    : undefined;
  if (
    !segment ||
    segment.sourceStartOffset > input.source.historicalCursorOffset ||
    segment.sourceEndOffset <= input.source.historicalCursorOffset
  ) {
    throw new Error("historical_journal_segment_missing");
  }
  const segmentBytes = await verifiedSegmentBytes(
    input.client,
    input.source.artifactId,
    segment
  );
  const cursor = input.source.historicalCursorOffset;
  const start = cursor - segment.sourceStartOffset;
  const end = Math.min(
    segmentBytes.byteLength,
    frontier - segment.sourceStartOffset
  );
  // The bytes read so far, from the cursor on. They span more than one
  // segment only when the records in a segment wait for one in the next.
  let available = segmentBytes.subarray(start, end);
  let availableEnd = segment.sourceStartOffset + end;
  const readSegments = [segment];
  let boundedEnd = nextLineBoundary(available, input.config.maxBatchBytes);
  let batch: ReturnType<typeof buildCodexHistoricalBatch>;
  for (;;) {
    batch = buildCodexHistoricalBatch({
      bytes: available.subarray(0, boundedEnd),
      absoluteStartOffset: cursor,
      lineIndexOffset: input.source.historicalCursorLine,
      prior: (input.source.historicalCursorParserState ??
        {}) as TranscriptJournalParserState,
      source: input.source,
      selection: input.selection,
      config: input.config,
      now,
      startedAt
    });
    if (batch.bytesConsumed > 0 || batch.journalRangeBytes > 0) break;
    if (now() - startedAt >= input.config.maxBatchRuntimeMs) break;
    // Nothing in the window resolved: its records are deferred until the one
    // after them is read. Take one more record, from the next segment when
    // this one is used up.
    let next = available.indexOf(0x0a, boundedEnd);
    if (next < 0) {
      if (
        availableEnd >= frontier ||
        readSegments.length > MAXIMUM_FOLLOWING_SEGMENTS
      ) {
        break;
      }
      const following = await input.client.listConversationSourceSegments(
        input.source.artifactId,
        { afterOffset: availableEnd, limit: 1 }
      );
      const nextSegment = Array.isArray(following.segments)
        ? (following.segments as SourceSegment[])[0]
        : undefined;
      if (!nextSegment || nextSegment.sourceStartOffset !== availableEnd) {
        throw new Error("historical_journal_segment_missing");
      }
      const nextBytes = await verifiedSegmentBytes(
        input.client,
        input.source.artifactId,
        nextSegment
      );
      const usable = nextBytes.subarray(
        0,
        Math.min(nextBytes.byteLength, frontier - nextSegment.sourceStartOffset)
      );
      available = Buffer.concat([available, usable]);
      availableEnd = nextSegment.sourceStartOffset + usable.byteLength;
      readSegments.push(nextSegment);
      next = available.indexOf(0x0a, boundedEnd);
      if (next < 0) break;
    }
    boundedEnd = next + 1;
  }
  // A batch names the segment its end lies in.
  const endOffset = cursor + (batch.journalRangeBytes || batch.bytesConsumed);
  const endSegment =
    readSegments.find(
      (candidate) =>
        candidate.sourceStartOffset < endOffset &&
        endOffset <= candidate.sourceEndOffset
    ) ?? segment;
  const range = {
    expectedSourceOffset: cursor,
    segmentIndex: endSegment.segmentIndex,
    lastVerifiedDigest: endSegment.plaintextDigest
  };
  if (batch.journalRangeBytes > 0) {
    const parentThreadId = input.selection.adapterState?.parentThreadId;
    try {
      await input.client.ingestHistoricalImportBatch(input.source.id, {
        kind: "journal_range",
        ...range,
        sourceOffset:
          input.source.historicalCursorOffset + batch.journalRangeBytes,
        threadKind:
          input.selection.adapterState?.threadKind === "subagent"
            ? "subagent"
            : "conversation",
        ...(typeof parentThreadId === "string" ? { parentThreadId } : {}),
        ...(batch.journalRangeAssistantMessagePreference
          ? {
              assistantMessagePreference:
                batch.journalRangeAssistantMessagePreference
            }
          : {})
      });
    } catch (error) {
      // The API holds the record but cannot import it either. Report it the
      // way an unrepresentable record always was, so the source is skipped
      // and newer selections keep moving.
      if (error instanceof MemoryApiError && error.status === 422) {
        throw new Error("historical_record_exceeds_batch_limit", {
          cause: error
        });
      }
      throw error;
    }
    return true;
  }
  if (batch.bytesConsumed === 0) {
    throw new Error("historical_batch_made_no_progress");
  }
  const eventTimes = batch.items
    .map((item) => item.eventTime)
    .filter((value): value is string => typeof value === "string")
    .sort();
  try {
    await input.client.ingestHistoricalImportBatch(input.source.id, {
      ...range,
      sourceOffset: input.source.historicalCursorOffset + batch.bytesConsumed,
      sourceLine: batch.sourceLine,
      parserState: batch.parserState,
      malformedRecordCount: batch.malformedRecordCount,
      ...(eventTimes[0]
        ? {
            sourceEventFrom: eventTimes[0],
            sourceEventTo: eventTimes.at(-1)
          }
        : {}),
      items: batch.items
    });
  } catch (error) {
    if (error instanceof MemoryApiError && error.status === 400) {
      const payload = error.payload;
      const code =
        typeof payload === "object" && payload !== null && "code" in payload
          ? payload.code
          : undefined;
      if (
        typeof code === "string" &&
        [
          "observation_only_canonical_identity",
          "canonical_identity_incomplete",
          "canonical_component_mismatch",
          "canonical_identity_mismatch"
        ].includes(code)
      )
        return code;
    }
    throw error;
  }
  return true;
};

// The first unit of a batch that exceeds maxBatchRows/maxBatchBytes can never
// fit a batch, no matter how many times it is retried, so importNextBatch
// commits it as a journal range. This error remains for a unit the API
// cannot import either, and for a record that does not end inside the read
// range: there is nothing smaller to fall back to.
// Left uncaught, the coordinator retries the same oldest chronological
// selection forever and its "exhaust the oldest range first" ordering blocks
// every newer selection from ever running. Skip the source instead so the
// cohort keeps moving; the historical_import_state machine requires passing
// through "failed" (with a failure reason) before "skipped" is reachable.
const isUnrepresentableRecordError = (error: unknown): boolean =>
  error instanceof Error &&
  error.message === "historical_record_exceeds_batch_limit";

const skipUnimportableSource = async (
  client: MemoryApiClient,
  source: HistoricalSource,
  failureReason: string
): Promise<void> => {
  try {
    await client.transitionHistoricalImportSource(source.id, {
      expectedState: "importing",
      state: "failed",
      failureReason
    });
  } catch (error) {
    if (!(error instanceof MemoryApiError) || error.status !== 409) throw error;
  }
  try {
    await client.transitionHistoricalImportSource(source.id, {
      expectedState: "failed",
      state: "skipped"
    });
  } catch (error) {
    if (!(error instanceof MemoryApiError) || error.status !== 409) throw error;
  }
};

const tryComplete = (
  client: MemoryApiClient,
  source: HistoricalSource
): Promise<HistoricalCompletionResult> =>
  completeAutomaticHistoricalSource(client, source.id);

export const createCodexHistoricalProviderAdapter = (input: {
  client: MemoryApiClient;
  config?: CodexHistoricalIngestionConfig;
  now?: () => number;
}): HistoricalProviderAdapter<CodexHistoricalCandidate> => {
  const config = input.config ?? resolveCodexHistoricalIngestionConfig();
  return {
    aiClient: "codex",
    candidateId: (candidate) => candidate.sourceSessionId,
    selectCandidates(candidates, now) {
      const cutoff =
        now.getTime() - AUTOMATIC_WINDOW_DAYS * 24 * 60 * 60 * 1_000;
      const byConversation = new Map<string, CodexHistoricalCandidate>();
      for (const candidate of candidates) {
        const activity = Date.parse(candidate.latestActivityAt);
        if (
          !Number.isFinite(activity) ||
          activity < cutoff ||
          activity > now.getTime()
        ) {
          continue;
        }
        const existing = byConversation.get(candidate.sourceSessionId);
        if (
          !existing ||
          candidate.latestActivityAt > existing.latestActivityAt ||
          (candidate.latestActivityAt === existing.latestActivityAt &&
            candidate.transcriptPath < existing.transcriptPath)
        ) {
          byConversation.set(candidate.sourceSessionId, candidate);
        }
      }
      return [...byConversation.values()]
        .sort(
          (left, right) =>
            right.latestActivityAt.localeCompare(left.latestActivityAt) ||
            left.sourceSessionId.localeCompare(right.sourceSessionId)
        )
        .slice(0, AUTOMATIC_CONVERSATION_CAP)
        .sort(
          (left, right) =>
            left.latestActivityAt.localeCompare(right.latestActivityAt) ||
            left.sourceSessionId.localeCompare(right.sourceSessionId)
        )
        .map((candidate) => ({
          aiClient: "codex",
          candidateId: candidate.sourceSessionId,
          frontierOffset: candidate.frontierOffset,
          frontierLine: candidate.frontierLine ?? -1,
          latestActivityAt: candidate.latestActivityAt,
          adapterState: {
            threadKind: candidate.context.threadKind,
            ...(candidate.context.parentThreadId
              ? { parentThreadId: candidate.context.parentThreadId }
              : {}),
            ...(candidate.projectId ? { projectId: candidate.projectId } : {}),
            projectName: candidate.projectName,
            ...(candidate.projectFingerprint
              ? { projectFingerprint: candidate.projectFingerprint }
              : {})
          }
        }));
    },
    async processNextBatch({ candidate, selection, runId }) {
      const process = async (
        readablePath?: string
      ): Promise<HistoricalProviderBatchResult> => {
        let currentSelection = selection;
        if (currentSelection.frontierLine < 0) {
          if (!candidate) {
            return { state: "waiting", selection, ...(runId ? { runId } : {}) };
          }
          currentSelection = {
            ...currentSelection,
            frontierLine: await countTranscriptLines(
              readablePath ?? candidate.transcriptPath,
              currentSelection.frontierOffset
            )
          };
        }
        let artifact: ConversationSourceArtifact | undefined;
        if (!currentSelection.artifactId || candidate) {
          if (!candidate) {
            return { state: "waiting", selection, ...(runId ? { runId } : {}) };
          }
          const registered = await ingestCodexTranscriptJournal({
            client: input.client,
            sourceSession: candidate.sourceSession,
            sourceSessionId: candidate.sourceSessionId,
            transcriptPath: readablePath ?? candidate.transcriptPath,
            ...(candidate.redactedSourceLabel
              ? { redactedSourceLabel: candidate.redactedSourceLabel }
              : {}),
            context: candidate.context,
            maxBytesPerBatch: config.maxJournalBytesPerBatch,
            journalStartOffset: 0,
            journalStartLine: 0,
            liveStartOffset: currentSelection.frontierOffset,
            liveStartLine: currentSelection.frontierLine
          });
          artifact = registered.artifact;
          currentSelection = { ...currentSelection, artifactId: artifact.id };
          if (artifact.providerCursorOffset < currentSelection.frontierOffset) {
            return {
              state: "progress",
              selection: currentSelection,
              ...(runId ? { runId } : {})
            };
          }
        }
        const artifactId = currentSelection.artifactId;
        if (!artifactId) {
          return { state: "waiting", selection: currentSelection };
        }
        const source = await lookupSource(input.client, artifactId);
        let activeRunId = source?.runId ?? runId;
        if (!source) {
          const created = await createHistoricalSourceInOpenRun(
            input.client,
            activeRunId,
            {
              artifactId,
              aiClient: "codex",
              detectedProject: {
                ...(typeof currentSelection.adapterState?.projectId === "string"
                  ? { projectId: currentSelection.adapterState.projectId }
                  : {}),
                name:
                  typeof currentSelection.adapterState?.projectName === "string"
                    ? currentSelection.adapterState.projectName
                    : "Unassigned",
                ...(typeof currentSelection.adapterState?.projectFingerprint ===
                "string"
                  ? {
                      fingerprint:
                        currentSelection.adapterState.projectFingerprint
                    }
                  : {})
              }
            }
          );
          objectValue<HistoricalSource>(
            created.response,
            "source",
            "historical_source_response_missing"
          );
          activeRunId = created.runId;
          return {
            state: "progress",
            selection: currentSelection,
            runId: activeRunId
          };
        }
        activeRunId = source.runId;
        if (source.state === "completed") {
          return {
            state: "completed",
            selection: currentSelection,
            runId: activeRunId
          };
        }
        if (source.state === "skipped") {
          return {
            state: "skipped",
            selection: currentSelection,
            runId: activeRunId
          };
        }
        if (["paused", "failed"].includes(source.state)) {
          return {
            state: "waiting",
            selection: currentSelection,
            runId: activeRunId
          };
        }
        if (!(await policyAdmits(input.client, currentSelection))) {
          return {
            state: "waiting",
            selection: currentSelection,
            runId: activeRunId
          };
        }
        const admission = await rawAdmission(input.client);
        if (!admission.admitted) {
          return {
            state: "waiting",
            selection: currentSelection,
            runId: activeRunId
          };
        }
        if (["discovered", "eligible", "queued"].includes(source.state)) {
          await transitionSourceOneStep(input.client, source);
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
        let progressed: boolean | string;
        try {
          progressed = await importNextBatch({
            client: input.client,
            source,
            selection: currentSelection,
            config,
            ...(input.now ? { now: input.now } : {})
          });
        } catch (error) {
          const refused = refusedHistoryCode(error);
          if (refused) {
            await skipUnimportableSource(input.client, source, refused);
            return {
              state: "skipped",
              selection: currentSelection,
              runId: activeRunId,
              diagnosticCode: refused
            };
          }
          if (!isUnrepresentableRecordError(error)) throw error;
          await skipUnimportableSource(
            input.client,
            source,
            "historical_record_exceeds_batch_limit"
          );
          return {
            state: "skipped",
            selection: currentSelection,
            runId: activeRunId
          };
        }
        if (typeof progressed === "string") {
          await skipUnimportableSource(input.client, source, progressed);
          return {
            state: "skipped",
            selection: currentSelection,
            runId: activeRunId,
            diagnosticCode: progressed
          };
        }
        if (progressed) {
          return {
            state: "progress",
            selection: currentSelection,
            runId: activeRunId
          };
        }
        const completion = await tryComplete(input.client, source);
        return {
          state: completion.completed ? "completed" : "source_exhausted",
          selection: currentSelection,
          runId: activeRunId,
          ...(!completion.completed && completion.diagnosticCode
            ? { diagnosticCode: completion.diagnosticCode }
            : {})
        };
      };
      return candidate?.withTranscript
        ? candidate.withTranscript(process)
        : process();
    },
    completeRun: (runId) => completeAutomaticHistoricalRun(input.client, runId)
  };
};
