import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

import {
  buildCodexHistoricalBatch,
  nextLineBoundary,
  oversizedRecordCode,
  refusedHistoryCodes,
  type HistoricalBatchCheckpoint,
  type HistoricalSource,
  type CodexHistoricalIngestionConfig
} from "./codex-historical-batch.js";
export {
  buildCodexHistoricalBatch,
  type CodexHistoricalIngestionConfig
} from "./codex-historical-batch.js";

import {
  automaticHistoricalAdmission,
  automaticHistoricalPolicyAdmits,
  completeAutomaticHistoricalRun,
  completeAutomaticHistoricalSource,
  createHistoricalSourceInOpenRun,
  historicalBatchGate,
  historicalSourceExcludedByRange,
  isHistoricalSourceFrontierConflict,
  resolveAutomaticHistoricalJournalBatchBytes,
  resumeHistoricalSourceExcludedByRange,
  skipAutomaticHistoricalSource,
  skippedHistoricalSourceResult,
  transitionAutomaticHistoricalSource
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
import { readCodexWatcherActivation } from "./codex-transcript-watcher.js";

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
    500,
    1,
    500
  ),
  maxBatchBytes: boundedInteger(
    env,
    "MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_BYTES",
    3_800_000,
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
  maxJournalBytesPerBatch: resolveAutomaticHistoricalJournalBatchBytes(env)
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
      await client.lookupHistoricalImportSource(artifactId, "resume"),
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
  if (input.source.codexJournalPages && segment.sourceEndOffset <= frontier) {
    const { maxBatchRows, maxBatchBytes, maxBatchRuntimeMs } = input.config;
    const parentThreadId = input.selection.adapterState?.parentThreadId;
    try {
      await input.client.ingestHistoricalImportBatch(
        input.source.id,
        {
          kind: "journal_range",
          expectedSourceOffset: input.source.historicalCursorOffset,
          sourceOffset: segment.sourceEndOffset,
          segmentIndex: segment.segmentIndex,
          lastVerifiedDigest: segment.plaintextDigest,
          threadKind:
            input.selection.adapterState?.threadKind === "subagent"
              ? "subagent"
              : "conversation",
          ...(typeof parentThreadId === "string" ? { parentThreadId } : {}),
          codexPage: { maxBatchRows, maxBatchBytes, maxBatchRuntimeMs }
        },
        "receipt"
      );
      return true;
    } catch (error) {
      if (!(error instanceof MemoryApiError)) throw error;
      const code = rejectedHistoricalBatchCode(error);
      if (code) return code;
      if (
        error.status !== 422 ||
        (error.payload as { code?: string } | null)?.code !==
          "historical_import_page_needs_client"
      )
        throw error;
      // Unresolved records may need cross-segment lookahead or an oversized range.
    }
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
      await input.client.ingestHistoricalImportBatch(
        input.source.id,
        {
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
        },
        "receipt"
      );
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
  // One disposable continuation, never a cached policy or parser state.
  let continuation:
    | (Pick<
        HistoricalSource,
        "artifactId" | "id" | "runId" | "historicalCursorOffset"
      > & { prepare?: boolean })
    | undefined;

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
    legacyActivationAt: readCodexWatcherActivation,
    // With this ID the first operation on restart is lookupSource, even
    // without a candidate. A newly assigned ID must be checkpointed first.
    canReplayCompletion: (previous, completed) =>
      Boolean(previous.artifactId) &&
      previous.artifactId === completed.artifactId,
    retryLegacyHistoricalPrefix: (selection) =>
      (selection.terminalState === "completed" &&
        selection.frontierOffset > 0) ||
      (selection.terminalState === "skipped" &&
        selection.terminalReason === CODEX_HISTORICAL_FRONTIER_CONFLICT),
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
      const hint = continuation;
      continuation = undefined;
      if (
        hint &&
        savedArtifactId === hint.artifactId &&
        hint.runId === runId &&
        hint.historicalCursorOffset < selection.frontierOffset &&
        !selection.rawExhausted
      ) {
        const { maxBatchRows, maxBatchBytes, maxBatchRuntimeMs } = config;
        const { projectId, parentThreadId, threadKind } =
          selection.adapterState ?? {};
        try {
          const response = await input.client.ingestHistoricalImportBatch(
            hint.id,
            {
              kind: "advance_codex",
              ...(hint.prepare ? { prepareRunId: hint.runId } : {}),
              artifactId: savedArtifactId,
              expectedSourceOffset: hint.historicalCursorOffset,
              frontier: selection.frontierOffset,
              threadId: selection.candidateId,
              ...(typeof projectId === "string" && projectId
                ? { projectId }
                : {}),
              threadKind:
                threadKind === "subagent" ? "subagent" : "conversation",
              ...(typeof parentThreadId === "string" ? { parentThreadId } : {}),
              codexPage: { maxBatchRows, maxBatchBytes, maxBatchRuntimeMs }
            },
            "receipt"
          );
          if (typeof response.waitReason === "string")
            return {
              state: "waiting",
              selection,
              runId,
              waitReason: response.waitReason
            };
          if (hint.prepare && response.prepared === true) {
            continuation = { ...hint, prepare: false };
            return { state: "progress", selection, runId };
          }
          const offset = response.sourceOffset;
          if (
            typeof offset === "number" &&
            Number.isSafeInteger(offset) &&
            offset > hint.historicalCursorOffset &&
            offset <= selection.frontierOffset
          ) {
            if (offset === selection.frontierOffset)
              return { state: "source_exhausted", selection, runId };
            continuation = { ...hint, historicalCursorOffset: offset };
            return { state: "progress", selection, runId };
          }
        } catch (error) {
          // The ordinary reader handles cross-segment lookahead, oversized
          // records and the established per-source rejection rules.
          if (!(error instanceof MemoryApiError) || error.status !== 422)
            throw error;
        }
      }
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
        const registered = objectValue<HistoricalSource>(
          created.response,
          "source",
          "historical_source_response_missing"
        );
        if (registered.codexAdvance && registered.state === "discovered")
          continuation = {
            artifactId: registered.artifactId,
            id: registered.id,
            runId: registered.runId,
            historicalCursorOffset: registered.historicalCursorOffset,
            prepare: true
          };
        return {
          state: "progress",
          selection: currentSelection,
          runId: created.runId
        };
      }
      const activeRunId = source.runId;
      if (
        source.state === "skipped" &&
        !historicalSourceExcludedByRange(source)
      )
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
      if (
        !(await automaticHistoricalPolicyAdmits(input.client, currentSelection))
      ) {
        return {
          state: "waiting",
          selection: currentSelection,
          runId: activeRunId,
          waitReason: "capture_policy"
        };
      }
      const admission = await automaticHistoricalAdmission(input.client);
      if (!admission.admitted) {
        return {
          state: "waiting",
          selection: currentSelection,
          runId: activeRunId,
          waitReason: admission.reason
        };
      }
      if (historicalSourceExcludedByRange(source)) {
        await resumeHistoricalSourceExcludedByRange(input.client, source);
        return {
          state: "progress",
          selection: currentSelection,
          runId: activeRunId
        };
      }
      if (["discovered", "eligible", "queued"].includes(source.state)) {
        // One bounded metadata pass, like run setup. Each conditional PATCH
        // uses the previous receipt. Yield before reading or importing data
        // so the next batch checks policy and admission against fresh state.
        const canAdvance = source.codexAdvance;
        for (const expected of ["discovered", "eligible", "queued"]) {
          if (source.state === expected)
            source = await transitionAutomaticHistoricalSource(
              input.client,
              source
            );
        }
        if (canAdvance && source.state === "importing")
          continuation = {
            artifactId: source.artifactId,
            id: source.id,
            runId: source.runId,
            historicalCursorOffset: source.historicalCursorOffset
          };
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
      // A fresh lookup can already establish that completion would be denied.
      // A positive (or missing) signal still requires the server transition.
      if (source.semanticReady === false || source.lcmComplete === false) {
        return {
          state: "source_exhausted",
          selection: currentSelection,
          runId: activeRunId,
          ...(source.semanticReady === true
            ? { waitReason: "lcm_summary" as const }
            : {})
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
