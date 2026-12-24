import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";

import {
  HISTORICAL_IMPORT_BATCH_MAX_ITEM_BYTES,
  HISTORICAL_IMPORT_BATCH_MAX_ITEMS
} from "@koed-labs/shared";

import {
  buildCodexTranscriptConversationItems,
  codexHistoricalImportItem,
  parseTranscriptJournalBytes,
  transcriptJournalParserState,
  type TranscriptContext,
  type TranscriptJournalParserState
} from "./codex-transcript-parser.js";

import type { HistoricalCandidateSelection } from "./historical-ingestion-coordinator.js";

export interface CodexHistoricalIngestionConfig {
  maxBatchRows: number;
  maxBatchBytes: number;
  maxBatchRuntimeMs: number;
  maxJournalBytesPerBatch: number;
}

export type HistoricalSource = {
  codexJournalPages?: boolean;
  codexAdvance?: boolean;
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

const historicalItem = codexHistoricalImportItem;

const parserState = (
  checkpoint: ReturnType<typeof parseTranscriptJournalBytes>["checkpoint"]
): TranscriptJournalParserState => transcriptJournalParserState(checkpoint);

export const nextLineBoundary = (bytes: Buffer, maximum: number): number => {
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
  items: ReturnType<typeof historicalItem>[],
  bytes = Buffer.byteLength(JSON.stringify(items), "utf8")
): "api" | "configured" | undefined => {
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
export const refusedHistoryCodes = new Set([
  "codex_transcript_invalid_ordinal",
  "codex_transcript_history_mode_changed",
  "codex_transcript_history_boundary_changed"
]);

export const oversizedRecordCode = "historical_record_exceeds_batch_limit";

export type HistoricalBatchCheckpoint = {
  bytesConsumed: number;
  sourceLine: number;
  parserState: TranscriptJournalParserState;
  malformedRecordCount: number;
  itemCount: number;
};

type CodexHistoricalBatchInput = {
  bytes: Buffer;
  absoluteStartOffset: number;
  lineIndexOffset: number;
  prior: TranscriptJournalParserState;
  source:
    | HistoricalSource
    | Pick<
        HistoricalSource,
        "sessionId" | "sourceSessionId" | "sourceFingerprint"
      >;
  selection: Partial<HistoricalCandidateSelection>;
  config: CodexHistoricalIngestionConfig;
  now?: () => number;
  /**
   * When the runtime budget started. The importer passes the same start to
   * every attempt at one batch, so looking further ahead does not renew it.
   */
  startedAt?: number;
};

function* codexHistoricalBatchSteps(input: CodexHistoricalBatchInput) {
  const now = input.now ?? (() => performance.now());
  const startedAt = input.startedAt ?? now();
  let localOffset = 0;
  let line = input.lineIndexOffset;
  let state = input.prior;
  let malformedRecordCount = 0;
  let items: ReturnType<typeof historicalItem>[] = [];
  let itemBytes = 2; // Empty JSON array.
  const appendedBytes = (next: typeof items) =>
    itemBytes +
    Buffer.byteLength(JSON.stringify(next), "utf8") -
    2 +
    (items.length && next.length ? 1 : 0);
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
      yield pageBytes.byteLength;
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
          const next = historicalItemsFor(input, goodParsed.records, line);
          itemBytes = appendedBytes(next);
          const combined = [...items, ...next];
          if (refused) {
            // The batch ends here, so the prefix follows the ordinary batch
            // rules: it waits for the next batch when it does not fit with
            // the items already collected, and the cursor moves only as far
            // as the parser resolved, which stops before a record it still
            // holds back.
            const limit = historicalBatchLimit(
              input.config,
              combined,
              itemBytes
            );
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
      const next = historicalItemsFor(input, parsed.records, line);
      itemBytes = appendedBytes(next);
      const combined = [...items, ...next];
      const limit = historicalBatchLimit(input.config, combined, itemBytes);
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
}

export const buildCodexHistoricalBatch = (input: CodexHistoricalBatchInput) => {
  const steps = codexHistoricalBatchSteps(input);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

// Bound each synchronous parsing unit as well as the time between yields.
// Larger unresolved units retain the importer's existing journal-reader path.
const COOPERATIVE_PARSE_MAX_BYTES = 256 * 1024;
const COOPERATIVE_SLICE_MS = 4;

export const buildCodexHistoricalBatchCooperatively = async (
  input: CodexHistoricalBatchInput
) => {
  const steps = codexHistoricalBatchSteps(input);
  let sliceStarted = performance.now();
  let step = steps.next();
  while (!step.done) {
    if (step.value > COOPERATIVE_PARSE_MAX_BYTES) {
      throw new Error(oversizedRecordCode);
    }
    if (performance.now() - sliceStarted >= COOPERATIVE_SLICE_MS) {
      await setImmediate();
      sliceStarted = performance.now();
    }
    step = steps.next();
  }
  return step.value;
};
