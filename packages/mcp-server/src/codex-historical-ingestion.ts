import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

import {
  HISTORICAL_IMPORT_BATCH_MAX_ITEM_BYTES,
  HISTORICAL_IMPORT_BATCH_MAX_ITEMS,
  type HistoricalAdmissionDecision
} from "@koed-labs/shared";

import {
  completeAutomaticHistoricalRun,
  completeAutomaticHistoricalSource,
  createHistoricalSourceInOpenRun,
  historicalBatchGate,
  isHistoricalSourceFrontierConflict,
  skipAutomaticHistoricalSource,
  skippedHistoricalSourceResult
} from "./automatic-historical-provider.js";
import {
  CODEX_HISTORICAL_FRONTIER_CONFLICT,
  CODEX_HISTORICAL_SOURCE_REPLACED,
  CODEX_HISTORICAL_SOURCE_UNAVAILABLE,
  countTranscriptLines,
  journalCodexHistoricalPrefix,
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
import { isHistoricalPrefixConflict } from "./historical-source-prefix.js";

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
  failureReason?: string | null;
  rawIngestedRecordCount?: number;
  semanticReady?: boolean;
  lcmComplete?: boolean;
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

const journalCoversFrontier = async (
  client: MemoryApiClient,
  artifactId: string,
  frontierOffset: number
): Promise<boolean> => {
  if (frontierOffset === 0) return true;
  const { segments } = await client
    .listConversationSourceSegments(artifactId, {
      afterOffset: frontierOffset - 1,
      limit: 1
    })
    .catch((error: unknown) => {
      if (error instanceof MemoryApiError && error.status === 404) {
        return { segments: [] };
      }
      throw error;
    });
  const tail = Array.isArray(segments)
    ? (segments as SourceSegment[])[0]
    : undefined;
  return (
    !!tail &&
    tail.sourceStartOffset < frontierOffset &&
    tail.sourceEndOffset >= frontierOffset
  );
};

const journalRepairMustWait = (error: unknown): boolean =>
  error instanceof Error &&
  (("code" in error && error.code === "ENOENT") ||
    error.message === CODEX_HISTORICAL_SOURCE_UNAVAILABLE ||
    error.message === "transcript_truncated");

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

const verifiedSegmentBytes = (
  response: Record<string, unknown>,
  segment: SourceSegment
): Buffer => {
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

const historicalBatchLimit = (
  config: CodexHistoricalIngestionConfig,
  items: ReturnType<typeof historicalItem>[]
): "api" | "configured" | undefined => {
  const bytes = Buffer.byteLength(JSON.stringify(items), "utf8");
  if (
    items.length > HISTORICAL_IMPORT_BATCH_MAX_ITEMS ||
    bytes > HISTORICAL_IMPORT_BATCH_MAX_ITEM_BYTES
  ) {
    return "api";
  }
  if (items.length > config.maxBatchRows || bytes > config.maxBatchBytes) {
    return "configured";
  }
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

const oversizedRecordCode = "historical_record_exceeds_batch_limit";
const rejectedHistoricalBatchCodes = new Set([
  "observation_only_canonical_identity",
  "canonical_identity_incomplete",
  "canonical_component_mismatch",
  "canonical_identity_mismatch"
]);
const skippableSourceReasons = new Set([
  oversizedRecordCode,
  CODEX_HISTORICAL_SOURCE_REPLACED,
  ...refusedHistoryCodes,
  ...rejectedHistoricalBatchCodes
]);

const rejectedHistoricalBatchCode = (
  error: MemoryApiError
): string | undefined => {
  if (error.status !== 400) return;
  const payload = error.payload;
  const code =
    typeof payload === "object" && payload !== null && "code" in payload
      ? payload.code
      : undefined;
  if (typeof code === "string" && rejectedHistoricalBatchCodes.has(code))
    return code;
};

type HistoricalBatchCheckpoint = {
  bytesConsumed: number;
  sourceLine: number;
  parserState: TranscriptJournalParserState;
  malformedRecordCount: number;
  itemCount: number;
};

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
  const prefixes: HistoricalBatchCheckpoint[] = [];
  const context: TranscriptContext = {
    threadKind:
      input.selection.adapterState?.threadKind === "subagent"
        ? "subagent"
        : "conversation",
    transcriptSessionId: input.source.sourceSessionId,
    transcriptMetadata: {}
  };
  recordLoop: while (localOffset < input.bytes.byteLength) {
    if (localOffset > 0) {
      // Save resumable prefixes so a smaller upload keeps deferred records
      // together with the records that resolved them.
      prefixes.push({
        bytesConsumed: localOffset,
        sourceLine: line,
        parserState: state,
        malformedRecordCount,
        itemCount: items.length
      });
    }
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
      // Always try the first complete record. Bound every additional parse
      // by the deadline shared with the caller's look-ahead attempts.
      if (pageEnd > 0 && now() - startedAt >= input.config.maxBatchRuntimeMs)
        break recordLoop;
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
        const refused =
          error instanceof Error && refusedHistoryCodes.has(error.message);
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
          const combined = [
            ...items,
            ...historicalItemsFor(input, goodParsed.records, line)
          ];
          if (refused) {
            // The batch ends here, so the prefix follows the ordinary batch
            // rules: it waits for the next batch when it does not fit with
            // the items already collected, and the cursor moves only as far
            // as the parser resolved, which stops before a record it still
            // holds back.
            const limit = historicalBatchLimit(input.config, combined);
            if (limit && localOffset > 0) break recordLoop;
            if (limit === "api") {
              throw new Error(oversizedRecordCode, {
                cause: error
              });
            }
            localOffset =
              goodParsed.checkpoint.offset - input.absoluteStartOffset;
          }
          items = combined;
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
      const combined = [
        ...items,
        ...historicalItemsFor(input, parsed.records, line)
      ];
      const limit = historicalBatchLimit(input.config, combined);
      if (limit && localOffset > 0) break recordLoop;
      if (limit) {
        // The first unit does not fit. Commit its resolved bytes by journal
        // range, with the response preference the API needs to rebuild it.
        return {
          bytesConsumed: 0,
          sourceLine: line,
          parserState: state,
          malformedRecordCount,
          items: [],
          prefixes,
          journalRangeBytes: resolvedThroughOffset - input.absoluteStartOffset,
          journalRangeAssistantMessagePreference:
            parsed.checkpoint.assistantMessagePreference
        };
      }
      items = combined;
      state = parserState(parsed.checkpoint);
      line = parsed.checkpoint.lineCount;
      localOffset = resolvedThroughOffset - input.absoluteStartOffset;
      break;
    }
  }
  if (prefixes.at(-1)?.bytesConsumed === localOffset) prefixes.pop();
  return {
    bytesConsumed: localOffset,
    sourceLine: line,
    parserState: state,
    malformedRecordCount,
    items,
    prefixes,
    journalRangeBytes: 0,
    journalRangeAssistantMessagePreference: undefined
  };
};

// How many segments past the cursor's own one batch may read while it looks
// for the record that resolves deferred ones.
const MAXIMUM_FOLLOWING_SEGMENTS = 3;
const missingJournalSegmentCode = "historical_journal_segment_missing";

const importNextBatch = async (input: {
  client: MemoryApiClient;
  source: HistoricalSource;
  selection: HistoricalCandidateSelection;
  config: CodexHistoricalIngestionConfig;
  now?: () => number;
}): Promise<boolean | string> => {
  const now = input.now ?? (() => performance.now());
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
    throw new Error(missingJournalSegmentCode);
  }
  const segmentBytes = verifiedSegmentBytes(
    await input.client.getConversationSourceSegmentContent(
      input.source.artifactId,
      segment.id
    ),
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
  // The initial journal read cannot spend the parsing budget. Subsequent
  // look-ahead attempts all share the deadline set here.
  let startedAt = now();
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
      const readStartedAt = now();
      const following = await input.client.listConversationSourceSegments(
        input.source.artifactId,
        { afterOffset: availableEnd, limit: 1 }
      );
      const nextSegment = Array.isArray(following.segments)
        ? (following.segments as SourceSegment[])[0]
        : undefined;
      if (!nextSegment || nextSegment.sourceStartOffset !== availableEnd) {
        throw new Error(missingJournalSegmentCode);
      }
      const nextContent =
        await input.client.getConversationSourceSegmentContent(
          input.source.artifactId,
          nextSegment.id
        );
      // Preserve the time already used parsing and exclude the journal fetch.
      startedAt += now() - readStartedAt;
      const nextBytes = verifiedSegmentBytes(nextContent, nextSegment);
      if (now() - startedAt >= input.config.maxBatchRuntimeMs) break;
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
  // Each attempt names the segment its own end lies in.
  const rangeEndingAt = (sourceOffset: number) => {
    const endSegment = readSegments.find(
      (candidate) =>
        candidate.sourceStartOffset < sourceOffset &&
        sourceOffset <= candidate.sourceEndOffset
    );
    if (!endSegment) throw new Error(missingJournalSegmentCode);
    return {
      expectedSourceOffset: cursor,
      sourceOffset,
      segmentIndex: endSegment.segmentIndex,
      lastVerifiedDigest: endSegment.plaintextDigest
    };
  };
  const importJournalRange = async (
    bytesConsumed: number,
    assistantMessagePreference?: TranscriptJournalParserState["assistantMessagePreference"]
  ): Promise<true | string> => {
    const parentThreadId = input.selection.adapterState?.parentThreadId;
    try {
      await input.client.ingestHistoricalImportBatch(input.source.id, {
        kind: "journal_range",
        ...rangeEndingAt(cursor + bytesConsumed),
        threadKind:
          input.selection.adapterState?.threadKind === "subagent"
            ? "subagent"
            : "conversation",
        ...(typeof parentThreadId === "string" ? { parentThreadId } : {}),
        ...(assistantMessagePreference ? { assistantMessagePreference } : {})
      });
    } catch (error) {
      if (!(error instanceof MemoryApiError)) throw error;
      // The API holds the record but cannot import it either. Report it the
      // way an unrepresentable record always was, so the source is skipped
      // and newer selections keep moving.
      if (error.status === 413 || error.status === 422)
        return oversizedRecordCode;
      const code = rejectedHistoricalBatchCode(error);
      if (code) return code;
      throw error;
    }
    return true;
  };
  if (batch.journalRangeBytes > 0) {
    return importJournalRange(
      batch.journalRangeBytes,
      batch.journalRangeAssistantMessagePreference
    );
  }
  if (batch.bytesConsumed === 0) {
    throw new Error("historical_batch_made_no_progress");
  }
  let checkpoint: HistoricalBatchCheckpoint = {
    ...batch,
    itemCount: batch.items.length
  };
  let shorterPrefixCount = batch.prefixes.length;
  for (;;) {
    const items = batch.items.slice(0, checkpoint.itemCount);
    const eventTimes = items
      .map((item) => item.eventTime)
      .filter((value): value is string => typeof value === "string")
      .sort();
    try {
      await input.client.ingestHistoricalImportBatch(input.source.id, {
        ...rangeEndingAt(cursor + checkpoint.bytesConsumed),
        sourceLine: checkpoint.sourceLine,
        parserState: checkpoint.parserState,
        malformedRecordCount: checkpoint.malformedRecordCount,
        ...(eventTimes[0]
          ? {
              sourceEventFrom: eventTimes[0],
              sourceEventTo: eventTimes.at(-1)
            }
          : {}),
        items
      });
      return true;
    } catch (error) {
      if (!(error instanceof MemoryApiError)) throw error;
      if (error.status === 413) {
        if (shorterPrefixCount === 0) {
          return importJournalRange(
            checkpoint.bytesConsumed,
            checkpoint.parserState.assistantMessagePreference
          );
        }
        shorterPrefixCount = Math.floor(shorterPrefixCount / 2);
        checkpoint = batch.prefixes[shorterPrefixCount]!;
        continue;
      }
      const code = rejectedHistoricalBatchCode(error);
      if (code) return code;
      throw error;
    }
  }
};

const byNewestActivity = (
  left: { latestActivityAt: string; sourceSessionId: string },
  right: { latestActivityAt: string; sourceSessionId: string }
): number =>
  right.latestActivityAt.localeCompare(left.latestActivityAt) ||
  left.sourceSessionId.localeCompare(right.sourceSessionId);

const codexFamilyRoot = (
  id: string,
  parents: ReadonlyMap<string, string | undefined>
): string => {
  const visited = new Set([id]);
  let current = id;
  for (
    let parent = parents.get(current);
    parent && parents.has(parent) && !visited.has(parent);
    parent = parents.get(current)
  ) {
    visited.add(parent);
    current = parent;
  }
  return current;
};

const restoreCodexFamilyPriority = (
  selections: HistoricalCandidateSelection[]
): HistoricalCandidateSelection[] => {
  if (
    selections.every(
      ({ conversationActivityAt }) => conversationActivityAt !== undefined
    )
  )
    return selections;
  const parents = new Map(
    selections.map(({ candidateId, adapterState }) => [
      candidateId,
      adapterState?.threadKind === "subagent" &&
      typeof adapterState.parentThreadId === "string"
        ? adapterState.parentThreadId
        : undefined
    ])
  );
  const roots = new Map(
    selections.map(({ candidateId }) => [
      candidateId,
      codexFamilyRoot(candidateId, parents)
    ])
  );
  const latest = new Map<string, number>();
  for (const selection of selections) {
    const root = roots.get(selection.candidateId)!;
    const activity = Date.parse(
      selection.conversationActivityAt ?? selection.latestActivityAt
    );
    latest.set(root, Math.max(activity, latest.get(root) ?? -Infinity));
  }
  return selections.map((selection) => ({
    ...selection,
    conversationActivityAt: new Date(
      latest.get(roots.get(selection.candidateId)!)!
    ).toISOString()
  }));
};

/**
 * Selects the newest Conversations, newest first. A subagent thread belongs to
 * the Conversation at the root of its parent chain: it is imported with that
 * Conversation, right after it, and does not take a separate place in a page. A
 * subagent whose parent is not a candidate stands as its own Conversation.
 */
export const selectCodexConversationFamilies = (
  candidates: readonly CodexHistoricalCandidate[],
  now: Date
): Array<CodexHistoricalCandidate & { conversationActivityAt: string }> => {
  const nowMs = now.getTime();
  const byThread = new Map<string, CodexHistoricalCandidate>();
  for (const candidate of candidates) {
    const activity = Date.parse(candidate.latestActivityAt);
    if (!Number.isFinite(activity) || activity > nowMs) continue;
    const existing = byThread.get(candidate.sourceSessionId);
    if (
      !existing ||
      candidate.latestActivityAt > existing.latestActivityAt ||
      (candidate.latestActivityAt === existing.latestActivityAt &&
        candidate.transcriptPath < existing.transcriptPath)
    ) {
      byThread.set(candidate.sourceSessionId, candidate);
    }
  }
  const parents = new Map(
    [...byThread.values()].map(({ sourceSessionId, context }) => [
      sourceSessionId,
      context.threadKind === "subagent" ? context.parentThreadId : undefined
    ])
  );
  const families = new Map<string, CodexHistoricalCandidate[]>();
  for (const candidate of byThread.values()) {
    const root = codexFamilyRoot(candidate.sourceSessionId, parents);
    const members = families.get(root);
    if (members) members.push(candidate);
    else families.set(root, [candidate]);
  }
  return [...families.entries()]
    .map(([rootId, members]) => {
      const root = byThread.get(rootId)!;
      const subagents = members
        .filter((member) => member.sourceSessionId !== rootId)
        .sort(byNewestActivity);
      // A Conversation is as recent as its most recent thread.
      const latestActivityAt = members.reduce(
        (latest, member) =>
          member.latestActivityAt > latest ? member.latestActivityAt : latest,
        root.latestActivityAt
      );
      return { sourceSessionId: rootId, latestActivityAt, root, subagents };
    })
    .sort(byNewestActivity)
    .flatMap((family) =>
      [family.root, ...family.subagents].map((candidate) => ({
        ...candidate,
        conversationActivityAt: family.latestActivityAt
      }))
    );
};

export const createCodexHistoricalProviderAdapter = (input: {
  client: MemoryApiClient;
  config?: CodexHistoricalIngestionConfig;
  now?: () => number;
}): HistoricalProviderAdapter<CodexHistoricalCandidate> => {
  const config = input.config ?? resolveCodexHistoricalIngestionConfig();

  const journalCandidatePrefix = async (
    candidate: CodexHistoricalCandidate,
    selection: HistoricalCandidateSelection,
    expectedArtifactId?: string
  ) => {
    const journal = async (transcriptPath: string) => {
      const liveStartLine =
        selection.frontierLine >= 0
          ? selection.frontierLine
          : await countTranscriptLines(
              transcriptPath,
              selection.frontierOffset
            );
      return journalCodexHistoricalPrefix({
        client: input.client,
        sourceSession: candidate.sourceSession,
        sourceSessionId: candidate.sourceSessionId,
        transcriptPath,
        redactedSourceLabel: candidate.redactedSourceLabel,
        context: candidate.context,
        maxBytesPerBatch: config.maxJournalBytesPerBatch,
        journalStartOffset: 0,
        journalStartLine: 0,
        liveStartOffset: selection.frontierOffset,
        liveStartLine,
        expectedArtifactId
      });
    };
    try {
      return await (candidate.withTranscript
        ? candidate.withTranscript(journal)
        : journal(candidate.transcriptPath));
    } catch (error) {
      if (
        (error instanceof Error &&
          error.message === CODEX_HISTORICAL_FRONTIER_CONFLICT) ||
        isHistoricalPrefixConflict(error)
      ) {
        return null;
      }
      throw error;
    }
  };

  return {
    aiClient: "codex",
    retryLegacyHistoricalPrefix: (selection) =>
      selection.terminalState === "skipped" &&
      selection.terminalReason === CODEX_HISTORICAL_FRONTIER_CONFLICT,
    restoreSelections: restoreCodexFamilyPriority,
    candidateId: (candidate) => candidate.sourceSessionId,
    selectCandidates(candidates, now) {
      return selectCodexConversationFamilies(candidates, now).map(
        (candidate) => ({
          aiClient: "codex",
          candidateId: candidate.sourceSessionId,
          frontierOffset: candidate.frontierOffset,
          frontierLine: candidate.frontierLine ?? -1,
          latestActivityAt: candidate.latestActivityAt,
          conversationActivityAt: candidate.conversationActivityAt,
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
        })
      );
    },
    async processNextBatch({
      candidate,
      selection,
      runId
    }): Promise<HistoricalProviderBatchResult> {
      let currentSelection = selection;
      const savedArtifactId = selection.artifactId;
      if (!savedArtifactId && candidate) {
        const gate = await historicalBatchGate(input.client, selection, runId);
        if (gate) return gate;
      }
      let source = savedArtifactId
        ? await lookupSource(input.client, savedArtifactId)
        : null;
      let journalReady =
        !source &&
        !!savedArtifactId &&
        selection.frontierLine >= 0 &&
        (await journalCoversFrontier(
          input.client,
          savedArtifactId,
          selection.frontierOffset
        ));
      if (!source && !journalReady && candidate) {
        let prefix:
          | Awaited<ReturnType<typeof journalCandidatePrefix>>
          | undefined;
        try {
          prefix = await journalCandidatePrefix(
            candidate,
            selection,
            savedArtifactId
          );
        } catch (error) {
          if (!savedArtifactId) throw error;
          if (journalRepairMustWait(error)) {
            return { state: "waiting", selection, ...(runId ? { runId } : {}) };
          }
          if (
            !(error instanceof Error) ||
            error.message !== CODEX_HISTORICAL_SOURCE_REPLACED
          ) {
            throw error;
          }
          // The live watcher can finish the original journal before switching generations.
          journalReady =
            selection.frontierLine >= 0 &&
            (await journalCoversFrontier(
              input.client,
              savedArtifactId,
              selection.frontierOffset
            ));
          if (!journalReady) {
            return {
              state: "skipped",
              selection,
              ...(runId ? { runId } : {}),
              diagnosticCode: error.message
            };
          }
        }
        if (prefix === null) {
          return {
            state: "skipped",
            selection: currentSelection,
            ...(runId ? { runId } : {}),
            diagnosticCode: CODEX_HISTORICAL_FRONTIER_CONFLICT
          };
        }
        if (prefix) {
          const { artifact, providerOffsetBefore } = prefix;
          if (
            artifact.journalStartOffset > 0 &&
            artifact.journalStartOffset === artifact.liveStartOffset &&
            !artifact.priorGenerationClosure
          ) {
            // An existing live-only artifact has no signed historical range.
            return {
              state: "skipped",
              selection: { ...currentSelection, artifactId: artifact.id },
              ...(runId ? { runId } : {}),
              diagnosticCode: CODEX_HISTORICAL_FRONTIER_CONFLICT
            };
          }
          currentSelection = {
            ...currentSelection,
            artifactId: artifact.id,
            frontierOffset: artifact.liveStartOffset,
            frontierLine: artifact.liveStartLine
          };
          if (artifact.providerCursorOffset < artifact.liveStartOffset) {
            return {
              state:
                artifact.providerCursorOffset > providerOffsetBefore
                  ? "progress"
                  : "waiting",
              selection: currentSelection,
              ...(runId ? { runId } : {})
            };
          }
          journalReady = true;
          source = await lookupSource(input.client, artifact.id);
        }
      }
      if (!source) {
        const { artifactId, frontierLine } = currentSelection;
        if (!artifactId || frontierLine < 0 || !journalReady) {
          return {
            state: "waiting",
            selection: currentSelection,
            ...(runId ? { runId } : {})
          };
        }
        const created = await createHistoricalSourceInOpenRun(
          input.client,
          runId,
          {
            artifactId,
            aiClient: "codex",
            maxFrontierOffset: currentSelection.frontierOffset,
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
        ).catch((error: unknown) => {
          if (isHistoricalSourceFrontierConflict(error)) return null;
          throw error;
        });
        if (!created) {
          return {
            state: "skipped",
            selection: currentSelection,
            ...(runId ? { runId } : {}),
            diagnosticCode: CODEX_HISTORICAL_FRONTIER_CONFLICT
          };
        }
        objectValue<HistoricalSource>(
          created.response,
          "source",
          "historical_source_response_missing"
        );
        return {
          state: "progress",
          selection: currentSelection,
          runId: created.runId
        };
      }
      const activeRunId = source.runId;
      if (source.state === "skipped")
        return skippedHistoricalSourceResult(source, currentSelection);
      if (source.state === "completed") {
        return {
          state: source.state,
          selection: currentSelection,
          runId: activeRunId
        };
      }
      if (source.registrationFrontierOffset > currentSelection.frontierOffset) {
        await skipAutomaticHistoricalSource(
          input.client,
          source,
          CODEX_HISTORICAL_FRONTIER_CONFLICT
        );
        return skippedHistoricalSourceResult(
          source,
          currentSelection,
          CODEX_HISTORICAL_FRONTIER_CONFLICT
        );
      }
      const { failureReason } = source;
      if (
        source.state === "failed" &&
        failureReason &&
        skippableSourceReasons.has(failureReason)
      ) {
        await skipAutomaticHistoricalSource(
          input.client,
          source,
          failureReason
        );
        return skippedHistoricalSourceResult(
          source,
          currentSelection,
          failureReason
        );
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
          runId: activeRunId,
          waitReason: "capture_policy"
        };
      }
      const admission = await rawAdmission(input.client);
      if (!admission.admitted) {
        return {
          state: "waiting",
          selection: currentSelection,
          runId: activeRunId,
          waitReason: admission.reason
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
        let batchError = error;
        if (
          error instanceof Error &&
          error.message === missingJournalSegmentCode &&
          !(await journalCoversFrontier(
            input.client,
            source.artifactId,
            source.registrationFrontierOffset
          ))
        ) {
          const waiting = {
            state: "waiting" as const,
            selection: currentSelection,
            runId: activeRunId
          };
          if (!candidate) return waiting;
          // An older run can already have registered a source with a short journal.
          try {
            const prefix = await journalCandidatePrefix(
              candidate,
              currentSelection,
              source.artifactId
            );
            if (prefix) {
              const offset = prefix.artifact.providerCursorOffset;
              return offset > prefix.providerOffsetBefore ||
                offset >= source.registrationFrontierOffset
                ? { ...waiting, state: "progress" }
                : waiting;
            }
          } catch (repairError) {
            if (journalRepairMustWait(repairError)) return waiting;
            if (
              repairError instanceof Error &&
              repairError.message === CODEX_HISTORICAL_SOURCE_REPLACED &&
              (await journalCoversFrontier(
                input.client,
                source.artifactId,
                source.registrationFrontierOffset
              ))
            ) {
              return { ...waiting, state: "progress" };
            }
            batchError = repairError;
          }
        }
        if (
          !(batchError instanceof Error) ||
          !skippableSourceReasons.has(batchError.message)
        )
          throw batchError;
        progressed = batchError.message;
      }
      if (typeof progressed === "string") {
        await skipAutomaticHistoricalSource(input.client, source, progressed);
        return skippedHistoricalSourceResult(
          source,
          currentSelection,
          progressed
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
