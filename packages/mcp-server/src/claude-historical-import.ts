import { latestClaudeTranscriptActivity } from "./claude-transcript-discovery.js";
import {
  HISTORICAL_IMPORT_BATCH_MAX_ITEMS,
  historicalPrefixComponentId,
  liveOnlyHistoryPrefix
} from "@koed-labs/shared";
import { readTranscriptPrefixAt } from "./transcript-activity.js";

import {
  discoverAllClaudeHistoricalTranscriptSignals,
  discoverClaudeHistoricalTranscriptSignals,
  readClaudeWatcherActivation,
  registerClaudeHistoricalTranscriptSources
} from "./claude-transcript-watcher.js";
import { countTranscriptLines } from "./codex-transcript-journal.js";
import {
  CLAUDE_HISTORICAL_FRONTIER_CONFLICT,
  CLAUDE_HISTORICAL_FRONTIER_UNTERMINATED,
  CLAUDE_TRANSCRIPT_RECORD_TOO_LARGE,
  discoverClaudeHistoricalComponentCandidates,
  lookupClaudeArtifact,
  type ClaudeHistoricalComponentCandidate,
  type ClaudeHistoricalComponentFrontier
} from "./claude-transcript-source.js";
import {
  claudeTranscriptRecordTimestamp,
  parseClaudeHistoricalImportBytes,
  type ClaudeTranscriptParserState
} from "./claude-transcript-parser.js";
import { MemoryApiClient, MemoryApiError } from "./index.js";
import {
  HISTORICAL_CAPTURE_POLICY_EXCLUDED,
  historicalBatchGate,
  completeAutomaticHistoricalRun,
  historicalCompletionOutcome,
  historicalSourceExcludedByRange,
  isHistoricalRunClosed,
  resolveAutomaticHistoricalJournalBatchBytes,
  resumeHistoricalSourceExcludedByRange,
  selectHistoricalCandidates,
  skipAutomaticHistoricalSource
} from "./automatic-historical-provider.js";
import type {
  HistoricalCandidateSelection,
  HistoricalProviderAdapter,
  HistoricalProviderBatchResult
} from "./historical-ingestion-coordinator.js";

export interface ClaudeHistoricalCandidate {
  sourceSessionId: string;
  transcriptPath: string;
  cwd: string;
  latestActivityAt: string;
  frontierOffset: number;
  frontierLine?: number;
  components?: ClaudeHistoricalComponentCandidate[];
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
  historicalCursorCurrentTurnId?: string;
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
  plaintextDigest: string;
};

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

// What one item batch may carry. The API refuses a larger one.
const ITEM_BATCH_MAXIMUM_BYTES = 3_800_000;
// A longer line is not parsed here at all; the API reads it from the journal.
const UPLOADABLE_RECORD_MAXIMUM_BYTES = 3_500_000;

type JournalChunk = { bytes: Buffer; start: number; end: number };

const completeChunks = (input: {
  bytes: Buffer;
  absoluteStart: number;
  absoluteEnd: number;
  maximumBytes?: number;
}): JournalChunk[] => {
  const chunks: JournalChunk[] = [];
  const maximumBytes = input.maximumBytes ?? 512 * 1024;
  let localStart = 0;
  while (input.absoluteStart + localStart < input.absoluteEnd) {
    const remaining = input.absoluteEnd - input.absoluteStart - localStart;
    let localEnd = localStart + Math.min(remaining, maximumBytes);
    if (localEnd < input.bytes.length) {
      const newline = input.bytes.lastIndexOf(0x0a, localEnd - 1);
      if (newline >= localStart) {
        localEnd = newline + 1;
      } else {
        // One record longer than the window becomes a chunk of its own,
        // whatever its size.
        const next = input.bytes.indexOf(0x0a, localEnd);
        if (next < 0) {
          throw new Error("claude_historical_segment_record_incomplete");
        }
        localEnd = next + 1;
      }
    }
    chunks.push({
      bytes: input.bytes.subarray(localStart, localEnd),
      start: input.absoluteStart + localStart,
      end: input.absoluteStart + localEnd
    });
    localStart = localEnd;
  }
  return chunks;
};

const isSingleRecord = (chunk: JournalChunk): boolean =>
  chunk.bytes.indexOf(0x0a) === chunk.bytes.length - 1;

// Halves a chunk of several records at the line end nearest its middle.
const splitAtLineEnd = (chunk: JournalChunk): [JournalChunk, JournalChunk] => {
  const before = chunk.bytes.lastIndexOf(
    0x0a,
    Math.floor(chunk.bytes.length / 2)
  );
  const cut = (before >= 0 ? before : chunk.bytes.indexOf(0x0a)) + 1;
  return [
    {
      bytes: chunk.bytes.subarray(0, cut),
      start: chunk.start,
      end: chunk.start + cut
    },
    {
      bytes: chunk.bytes.subarray(cut),
      start: chunk.start + cut,
      end: chunk.end
    }
  ];
};

export const importClaudeHistoricalSource = async (input: {
  client: MemoryApiClient;
  source: HistoricalSource;
  sourceComponentId?: string;
  maxBatches?: number;
}): Promise<{
  sourceId: string;
  batchCount: number;
  itemCount: number;
  exhausted: boolean;
}> => {
  let offset = input.source.historicalCursorOffset;
  let line = input.source.historicalCursorLine;
  // Preserve PR #342's current-turn recovery while accepting the shared,
  // bounded parser-state contract used by automatic provider adapters.
  let parserState: ClaudeTranscriptParserState | undefined = input.source
    .historicalCursorParserState
    ? (input.source.historicalCursorParserState as ClaudeTranscriptParserState)
    : input.source.historicalCursorCurrentTurnId
      ? { currentTurnId: input.source.historicalCursorCurrentTurnId }
      : undefined;
  let batchCount = 0;
  let itemCount = 0;
  const maxBatches = input.maxBatches ?? Number.POSITIVE_INFINITY;
  segmentLoop: while (offset < input.source.registrationFrontierOffset) {
    const page = await input.client.listConversationSourceSegments(
      input.source.artifactId,
      { afterOffset: offset, limit: 20 }
    );
    const segments = Array.isArray(page.segments)
      ? (page.segments as SourceSegment[])
      : [];
    if (segments.length === 0) {
      throw new Error("claude_historical_journal_segment_missing");
    }
    for (const segment of segments) {
      if (offset >= input.source.registrationFrontierOffset) break;
      if (
        segment.sourceEndOffset <= offset ||
        segment.sourceStartOffset > offset
      ) {
        continue;
      }
      const content = await input.client.getConversationSourceSegmentContent(
        input.source.artifactId,
        segment.id
      );
      if (typeof content.bytesBase64 !== "string") {
        throw new Error("claude_historical_segment_content_missing");
      }
      const segmentBytes = Buffer.from(content.bytesBase64, "base64");
      const absoluteEnd = Math.min(
        segment.sourceEndOffset,
        input.source.registrationFrontierOffset
      );
      const usable = segmentBytes.subarray(
        offset - segment.sourceStartOffset,
        absoluteEnd - segment.sourceStartOffset
      );
      const pending = completeChunks({
        bytes: usable,
        absoluteStart: offset,
        absoluteEnd
      });
      for (let chunk = pending.shift(); chunk; chunk = pending.shift()) {
        const range = {
          expectedSourceOffset: chunk.start,
          sourceOffset: chunk.end,
          segmentIndex: segment.segmentIndex,
          lastVerifiedDigest: segment.plaintextDigest
        };
        const singleRecord = isSingleRecord(chunk);
        const parsed =
          singleRecord && chunk.bytes.length > UPLOADABLE_RECORD_MAXIMUM_BYTES
            ? null
            : parseClaudeHistoricalImportBytes({
                bytes: chunk.bytes,
                absoluteStartOffset: chunk.start,
                lineIndexOffset: line,
                sessionId: input.source.sessionId,
                externalSessionId: input.source.sourceSessionId,
                sourceFingerprint: input.source.sourceFingerprint,
                sourceComponentId: input.sourceComponentId,
                prior: parserState
              });
        const uploadable =
          parsed !== null &&
          parsed.items.length <= HISTORICAL_IMPORT_BATCH_MAX_ITEMS &&
          Buffer.byteLength(JSON.stringify(parsed.items), "utf8") <=
            ITEM_BATCH_MAXIMUM_BYTES;
        if (parsed && uploadable) {
          await input.client.ingestHistoricalImportBatch(
            input.source.id,
            {
              ...range,
              sourceLine: parsed.checkpoint.lineCount,
              parserState: parsed.parserState,
              items: parsed.items
            },
            "receipt"
          );
          line = parsed.checkpoint.lineCount;
          parserState = parsed.parserState;
          itemCount += parsed.items.length;
        } else if (!singleRecord) {
          // Too much for one batch: retry it as two smaller ones.
          pending.unshift(...splitAtLineEnd(chunk));
          continue;
        } else {
          // A single record no item batch can carry. The API already stores
          // it in the journal, so it builds the items there and returns the
          // cursor to continue from.
          const response = await input.client.ingestHistoricalImportBatch(
            input.source.id,
            { kind: "journal_range", ...range }
          );
          const committed = objectValue<{
            historicalCursorOffset?: unknown;
            historicalCursorLine?: unknown;
            historicalCursorParserState?: { currentTurnId?: unknown };
          }>(
            response,
            "source",
            "claude_historical_journal_range_response_missing"
          );
          const currentTurnId =
            committed.historicalCursorParserState?.currentTurnId;
          // Continue only from the exact end of this one record, with the
          // turn the next record belongs to.
          if (
            committed.historicalCursorOffset !== chunk.end ||
            committed.historicalCursorLine !== line + 1 ||
            typeof currentTurnId !== "string"
          ) {
            throw new Error("claude_historical_journal_range_cursor_mismatch");
          }
          line += 1;
          parserState = { currentTurnId };
          itemCount +=
            typeof response.itemCount === "number" ? response.itemCount : 0;
        }
        offset = chunk.end;
        batchCount += 1;
        if (batchCount >= maxBatches) break segmentLoop;
      }
    }
  }
  return {
    sourceId: input.source.id,
    batchCount,
    itemCount,
    exhausted: offset >= input.source.registrationFrontierOffset
  };
};

const transition = async (
  client: MemoryApiClient,
  kind: "run" | "source",
  id: string,
  expectedState: string,
  state: string
) =>
  kind === "run"
    ? client.transitionHistoricalImportRun(id, { expectedState, state })
    : client.transitionHistoricalImportSource(id, { expectedState, state });

const lookupHistoricalSource = async (
  client: MemoryApiClient,
  artifactId: string
): Promise<HistoricalSource | null> => {
  try {
    return objectValue<HistoricalSource>(
      await client.lookupHistoricalImportSource(artifactId),
      "source",
      "claude_historical_source_missing"
    );
  } catch (error) {
    if (error instanceof MemoryApiError && error.status === 404) return null;
    throw error;
  }
};

const moveSourceToImporting = async (
  client: MemoryApiClient,
  source: HistoricalSource
): Promise<HistoricalSource> => {
  let current = source;
  for (const [expectedState, state] of [
    ["discovered", "eligible"],
    ["eligible", "queued"],
    ["queued", "importing"]
  ] as const) {
    if (current.state !== expectedState) continue;
    current = objectValue<HistoricalSource>(
      await transition(client, "source", current.id, expectedState, state),
      "source",
      "claude_historical_source_transition_missing"
    );
  }
  return current;
};

// Keep the older reasons too so a skip started before the journal fallback
// can resume.
const UNIMPORTABLE_RECORD_CODES = new Set([
  CLAUDE_TRANSCRIPT_RECORD_TOO_LARGE,
  CLAUDE_HISTORICAL_FRONTIER_CONFLICT,
  CLAUDE_HISTORICAL_FRONTIER_UNTERMINATED,
  "historical_import_journal_range_invalid",
  "historical_import_journal_range_too_many_items",
  "claude_historical_record_exceeds_batch_limit",
  "claude_historical_batch_payload_too_large"
]);

const isUnimportableRecordCode = (code: unknown): code is string =>
  typeof code === "string" && UNIMPORTABLE_RECORD_CODES.has(code);

const isPrimaryComponent = (artifact: {
  sourceComponentId?: string;
}): boolean => (artifact.sourceComponentId ?? "main") === "main";

export const importSelectedClaudeHistory = async (input: {
  client: MemoryApiClient;
  sourceSessionIds: readonly string[];
  runId?: string;
  env?: NodeJS.ProcessEnv;
  maxBatches?: number;
  componentFrontiersBySession?: Readonly<
    Record<string, readonly ClaudeHistoricalComponentFrontier[]>
  >;
  maxJournalBytesPerPass?: number;
}): Promise<Record<string, unknown>> => {
  const env = input.env ?? process.env;
  const signals = await discoverClaudeHistoricalTranscriptSignals(
    input.sourceSessionIds,
    env
  );
  let newRun: { id: string } | undefined = input.runId
    ? { id: input.runId }
    : undefined;
  const runIds = new Set<string>();
  const ensureNewRun = async (): Promise<{ id: string }> => {
    if (newRun) return newRun;
    newRun = objectValue<{ id: string }>(
      await input.client.createHistoricalImportRun(),
      "run",
      "claude_historical_run_missing"
    );
    await transition(input.client, "run", newRun.id, "discovered", "eligible");
    await transition(input.client, "run", newRun.id, "eligible", "queued");
    await transition(input.client, "run", newRun.id, "queued", "importing");
    runIds.add(newRun.id);
    return newRun;
  };
  const results: Array<Record<string, unknown>> = [];
  const diagnosticCodes: string[] = [];
  // Raw import finished but a source completion was rejected for now.
  let completionPending = false;
  let summaryPending = false;
  // The main transcript could not be imported, so the Conversation is skipped
  // once its other components are done.
  let primarySkipped = false;
  let skippedComponent = false;
  let importedHistory = false;
  let remainingBatches = input.maxBatches ?? Number.POSITIVE_INFINITY;
  let completed = true;
  signalLoop: for (const [signalIndex, signal] of signals.entries()) {
    const artifacts = await registerClaudeHistoricalTranscriptSources(
      input.client,
      signal,
      env,
      {
        ...(input.componentFrontiersBySession?.[signal.sourceSessionId]
          ? {
              components:
                input.componentFrontiersBySession[signal.sourceSessionId]
            }
          : {}),
        ...(input.maxJournalBytesPerPass !== undefined
          ? { maxBytesPerPass: input.maxJournalBytesPerPass }
          : {})
      }
    );
    if (
      artifacts.some(
        (artifact) =>
          !artifact.registrationFailureReason &&
          typeof artifact.providerCursorOffset === "number" &&
          typeof artifact.registrationFrontierOffset === "number" &&
          artifact.providerCursorOffset < artifact.registrationFrontierOffset
      )
    ) {
      completed = false;
      break signalLoop;
    }
    for (const [artifactIndex, artifact] of artifacts.entries()) {
      let source = await lookupHistoricalSource(input.client, artifact.id);
      const resumed = source !== null;
      const registrationFailure = artifact.registrationFailureReason;
      const invalidFrontier =
        registrationFailure === CLAUDE_HISTORICAL_FRONTIER_CONFLICT ||
        registrationFailure === CLAUDE_HISTORICAL_FRONTIER_UNTERMINATED;
      if (invalidFrontier && (!source || liveOnlyHistoryPrefix(artifact))) {
        if (isPrimaryComponent(artifact)) primarySkipped = true;
        skippedComponent = true;
        diagnosticCodes.push(registrationFailure);
        continue;
      }
      if (!source) {
        const create = async () =>
          input.client.createHistoricalImportSource({
            runId: (await ensureNewRun()).id,
            artifactId: artifact.id,
            aiClient: "claude",
            detectedProject: {
              path: signal.cwd,
              cwd: signal.cwd
            }
          });
        let created: Record<string, unknown>;
        try {
          created = await create();
        } catch (error) {
          // See createHistoricalSourceInOpenRun.
          if (!isHistoricalRunClosed(error)) throw error;
          newRun = undefined;
          created = await create();
        }
        source = objectValue<HistoricalSource>(
          created,
          "source",
          "claude_historical_source_missing"
        );
      }
      if (!invalidFrontier && historicalSourceExcludedByRange(source))
        source = await resumeHistoricalSourceExcludedByRange(
          input.client,
          source
        );
      // Resume any setup transitions that committed before the last process stopped.
      if (!invalidFrontier)
        source = await moveSourceToImporting(input.client, source);
      runIds.add(source.runId);
      importedHistory ||= (source.rawIngestedRecordCount ?? 0) > 0;
      if (source.state === "completed") {
        importedHistory = true;
        results.push({
          sourceComponentId: artifact.sourceComponentId,
          sourceId: source.id,
          resumed: true,
          completed: true,
          batchCount: 0,
          itemCount: 0
        });
        continue;
      }
      let skipCode: string | undefined;
      if (
        source.state === "failed" &&
        isUnimportableRecordCode(source.failureReason)
      )
        skipCode = source.failureReason;
      if (
        source.state === "importing" ||
        (invalidFrontier && source.state !== "skipped")
      )
        skipCode = registrationFailure;
      let imported:
        | Awaited<ReturnType<typeof importClaudeHistoricalSource>>
        | undefined;
      if (source.state === "importing" && !skipCode) {
        try {
          imported = await importClaudeHistoricalSource({
            client: input.client,
            source,
            sourceComponentId: artifact.sourceComponentId,
            maxBatches: remainingBatches
          });
        } catch (error) {
          const payload =
            error instanceof MemoryApiError && error.status === 422
              ? error.payload
              : undefined;
          if (
            !payload ||
            typeof payload !== "object" ||
            !("code" in payload) ||
            !isUnimportableRecordCode(payload.code)
          )
            throw error;
          skipCode = payload.code;
        }
      }
      if (skipCode) {
        await skipAutomaticHistoricalSource(input.client, source, skipCode);
        diagnosticCodes.push(skipCode);
      }
      if (source.state === "skipped" || skipCode) {
        skippedComponent = true;
        if (!skipCode && isUnimportableRecordCode(source.failureReason)) {
          diagnosticCodes.push(source.failureReason);
        }
        if (isPrimaryComponent(artifact)) primarySkipped = true;
        results.push({
          sourceComponentId: artifact.sourceComponentId,
          sourceId: source.id,
          resumed,
          skipped: true,
          batchCount: 0,
          itemCount: 0
        });
        continue;
      }
      if (!imported) {
        throw new Error(
          `claude_historical_source_requires_explicit_resume:${source.state}`
        );
      }
      remainingBatches -= imported.batchCount;
      importedHistory ||= imported.itemCount > 0 || imported.exhausted;
      results.push({
        sourceComponentId: artifact.sourceComponentId,
        resumed,
        ...imported
      });
      if (!imported.exhausted) {
        completed = false;
        break signalLoop;
      }
      try {
        await transition(
          input.client,
          "source",
          source.id,
          "importing",
          "completed"
        );
      } catch (error) {
        const outcome = historicalCompletionOutcome(error, source);
        if (!outcome) throw error;
        if (!outcome.completed) {
          completionPending = true;
          summaryPending ||= outcome.waitReason === "lcm_summary";
          if (outcome.diagnosticCode)
            diagnosticCodes.push(outcome.diagnosticCode);
        }
      }
      if (remainingBatches <= 0) {
        const hasMoreSources =
          artifactIndex < artifacts.length - 1 ||
          signalIndex < signals.length - 1;
        if (hasMoreSources) {
          completed = false;
          break signalLoop;
        }
      }
    }
  }
  const settled = completed && !completionPending;
  return {
    runId: newRun?.id ?? [...runIds][0] ?? null,
    runIds: [...runIds],
    sources: results,
    completed: settled,
    completionPending: completed && completionPending,
    ...(completed && summaryPending ? { waitReason: "lcm_summary" } : {}),
    primarySkipped: settled && primarySkipped,
    ...(settled && skippedComponent && importedHistory
      ? { partial: true }
      : {}),
    diagnosticCodes
  };
};

export const discoverClaudeHistoricalCandidates = async (
  env: NodeJS.ProcessEnv = process.env,
  candidateIds?: readonly string[],
  historical?: { anchorAt: string; client: MemoryApiClient }
): Promise<ClaudeHistoricalCandidate[]> => {
  const signals = candidateIds
    ? await discoverClaudeHistoricalTranscriptSignals(candidateIds, env)
    : await discoverAllClaudeHistoricalTranscriptSignals(env);
  const candidates: ClaudeHistoricalCandidate[] = [];
  // Stream one Conversation at a time. Large archives must not open every
  // transcript and auxiliary component concurrently.
  for (const signal of signals) {
    const components = await discoverClaudeHistoricalComponentCandidates(
      signal,
      env
    );
    const main = components.find(
      (component) => component.componentId === "main"
    );
    if (!main) throw new Error("claude_source_main_component_missing");
    let latestActivityAt: string | undefined;
    for (const component of candidateIds ? [] : components) {
      let activity = await latestClaudeTranscriptActivity(
        component.transcriptPath,
        component.frontierOffset
      );
      if (
        historical &&
        activity &&
        Date.parse(activity) > Date.parse(historical.anchorAt)
      ) {
        const artifact = await lookupClaudeArtifact(
          historical.client,
          signal.sourceSessionId,
          component.componentId
        );
        const prefix = await readTranscriptPrefixAt(
          component.transcriptPath,
          Math.min(
            component.frontierOffset,
            artifact?.liveStartOffset ?? component.frontierOffset
          ),
          historical.anchorAt,
          claudeTranscriptRecordTimestamp
        );
        component.frontierOffset = prefix.frontierOffset;
        component.frontierLine = prefix.frontierLine;
        activity = prefix.latestActivityAt;
      }
      if (activity && (!latestActivityAt || activity > latestActivityAt))
        latestActivityAt = activity;
    }
    // A frozen legacy selection may need its descriptor even without a time.
    if (!latestActivityAt && !candidateIds) continue;
    candidates.push({
      sourceSessionId: signal.sourceSessionId,
      transcriptPath: signal.transcriptPath,
      cwd: signal.cwd,
      latestActivityAt: latestActivityAt ?? "",
      frontierOffset: main.frontierOffset,
      frontierLine: main.frontierLine,
      components
    });
  }
  return candidates;
};

const storedComponentFrontiers = (selection: HistoricalCandidateSelection) => {
  const value = selection.adapterState?.componentFrontiers;
  let components: ClaudeHistoricalComponentFrontier[] | undefined;
  if (Array.isArray(value)) {
    const storedComponents = value.filter(
      (entry): entry is ClaudeHistoricalComponentFrontier => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return false;
        }
        const component = entry as Record<string, unknown>;
        return (
          typeof component.componentId === "string" &&
          (component.componentRole === "primary" ||
            component.componentRole === "auxiliary") &&
          (component.parentComponentId === null ||
            typeof component.parentComponentId === "string") &&
          Number.isSafeInteger(component.frontierOffset) &&
          Number(component.frontierOffset) >= 0 &&
          Number.isSafeInteger(component.frontierLine) &&
          Number(component.frontierLine) >= -1
        );
      }
    );
    if (
      storedComponents.length === value.length &&
      storedComponents.length > 0
    ) {
      components = storedComponents;
    }
  }
  return components;
};

const componentFrontiersFromSelection = async (
  client: MemoryApiClient,
  selection: HistoricalCandidateSelection,
  candidate: ClaudeHistoricalCandidate
): Promise<ClaudeHistoricalComponentFrontier[]> => {
  let components = storedComponentFrontiers(selection);
  const artifacts = new Map<
    string,
    Awaited<ReturnType<typeof lookupClaudeArtifact>>
  >();
  const artifactFor = async (componentId: string) => {
    if (!artifacts.has(componentId)) {
      artifacts.set(
        componentId,
        await lookupClaudeArtifact(
          client,
          candidate.sourceSessionId,
          componentId
        )
      );
    }
    return artifacts.get(componentId) ?? null;
  };
  if (!components) {
    components = [
      {
        componentId: "main",
        componentRole: "primary",
        parentComponentId: null,
        frontierOffset: selection.frontierOffset,
        frontierLine:
          selection.frontierLine >= 0
            ? selection.frontierLine
            : await countTranscriptLines(
                candidate.transcriptPath,
                selection.frontierOffset
              )
      }
    ];
    for (const component of candidate.components ?? []) {
      if (component.componentId === "main") continue;
      const artifact = await artifactFor(component.componentId);
      if (
        !artifact ||
        typeof artifact.liveStartOffset !== "number" ||
        typeof artifact.liveStartLine !== "number"
      ) {
        continue;
      }
      components.push({
        componentId: component.componentId,
        componentRole: component.componentRole,
        parentComponentId: component.parentComponentId,
        frontierOffset: artifact.liveStartOffset,
        frontierLine: artifact.liveStartLine
      });
    }
  }
  return Promise.all(
    components.map(async (component) => {
      const artifact = await artifactFor(component.componentId);
      if (!artifact || typeof artifact.liveStartOffset !== "number") {
        return component;
      }
      if (
        !Number.isSafeInteger(artifact.liveStartOffset) ||
        artifact.liveStartOffset < 0 ||
        artifact.liveStartOffset > component.frontierOffset
      ) {
        // Registration records the failure against this artifact and checks
        // whether an existing import source still needs to be closed.
        return component;
      }
      const transcriptPath =
        component.componentId === "main"
          ? candidate.transcriptPath
          : candidate.components?.find(
              (candidateComponent) =>
                candidateComponent.componentId === component.componentId
            )?.transcriptPath;
      const frontierLine =
        typeof artifact.liveStartLine === "number" &&
        Number.isSafeInteger(artifact.liveStartLine) &&
        artifact.liveStartLine >= 0
          ? artifact.liveStartLine
          : artifact.liveStartOffset === component.frontierOffset &&
              component.frontierLine >= 0
            ? component.frontierLine
            : transcriptPath
              ? await countTranscriptLines(
                  transcriptPath,
                  artifact.liveStartOffset
                )
              : (() => {
                  throw new Error("claude_historical_component_unavailable");
                })();
      return {
        ...component,
        frontierOffset: artifact.liveStartOffset,
        frontierLine
      };
    })
  );
};

const settleExcludedClaudeHistory = async (
  client: MemoryApiClient,
  candidate: ClaudeHistoricalCandidate,
  outcome: HistoricalProviderBatchResult
): Promise<HistoricalProviderBatchResult> => {
  const components = storedComponentFrontiers(outcome.selection) ??
    candidate.components ?? [{ componentId: "main" }];
  let runId = outcome.runId;
  let completed = 0;
  let primaryCompleted = false;
  let imported = false;
  for (const { componentId } of components) {
    for (const sourceComponentId of [
      historicalPrefixComponentId(componentId),
      componentId
    ]) {
      const artifact = await lookupClaudeArtifact(
        client,
        candidate.sourceSessionId,
        sourceComponentId
      );
      const source = artifact
        ? await lookupHistoricalSource(client, artifact.id)
        : null;
      if (!source) continue;
      runId = source.runId;
      if (source.state === "completed") {
        completed++;
        primaryCompleted ||= componentId === "main";
        imported = true;
      } else {
        imported ||= (source.rawIngestedRecordCount ?? 0) > 0;
        await skipAutomaticHistoricalSource(
          client,
          source,
          HISTORICAL_CAPTURE_POLICY_EXCLUDED
        );
      }
      break;
    }
  }
  if (completed === components.length)
    return { state: "completed", selection: outcome.selection, runId };
  return {
    ...outcome,
    state: primaryCompleted ? "completed" : "skipped",
    runId,
    ...(imported ? { partial: true } : {})
  };
};

export const createClaudeHistoricalProviderAdapter = (input: {
  client: MemoryApiClient;
  env?: NodeJS.ProcessEnv;
}): HistoricalProviderAdapter<ClaudeHistoricalCandidate> => {
  const env = input.env ?? process.env;
  const maxJournalBytesPerPass =
    resolveAutomaticHistoricalJournalBatchBytes(env);
  return {
    aiClient: "claude",
    legacyActivationAt: (koedHome) => readClaudeWatcherActivation(koedHome),
    retryLegacyHistoricalPrefix(selection) {
      if (selection.terminalState === "skipped")
        return selection.terminalReason === CLAUDE_HISTORICAL_FRONTIER_CONFLICT;
      if (selection.terminalState !== "completed") return false;
      const components = selection.adapterState?.componentFrontiers;
      return (
        selection.frontierOffset > 0 ||
        selection.terminalPartial === true ||
        (Array.isArray(components) &&
          components.some(
            (component: unknown) =>
              component !== null &&
              typeof component === "object" &&
              "frontierOffset" in component &&
              typeof component.frontierOffset === "number" &&
              component.frontierOffset > 0
          ))
      );
    },
    discoverCandidates: (candidateIds, _onDiagnostic, anchorAt) =>
      discoverClaudeHistoricalCandidates(
        env,
        candidateIds,
        anchorAt ? { anchorAt, client: input.client } : undefined
      ),
    candidateId: (candidate) => candidate.sourceSessionId,
    selectCandidates: (candidates, now) =>
      selectHistoricalCandidates({
        aiClient: "claude",
        candidates,
        now,
        adapterState: (candidate) => ({
          projectId: candidate.cwd,
          componentFrontiers: (
            candidate.components ?? [
              {
                componentId: "main",
                componentRole: "primary" as const,
                parentComponentId: null,
                transcriptPath: candidate.transcriptPath,
                frontierOffset: candidate.frontierOffset,
                frontierLine: candidate.frontierLine ?? -1
              }
            ]
          ).map((component) => ({
            componentId: component.componentId,
            componentRole: component.componentRole,
            parentComponentId: component.parentComponentId,
            frontierOffset: component.frontierOffset,
            frontierLine: component.frontierLine
          }))
        })
      }),
    async processNextBatch({ candidate, selection, runId }) {
      if (!candidate) {
        return { state: "waiting", selection, ...(runId ? { runId } : {}) };
      }
      const gate = await historicalBatchGate(input.client, selection, runId);
      if (gate?.state === "skipped")
        return settleExcludedClaudeHistory(input.client, candidate, gate);
      if (gate) return gate;
      const componentFrontiers = await componentFrontiersFromSelection(
        input.client,
        selection,
        candidate
      );
      const mainFrontier = componentFrontiers.find(
        (component) => component.componentId === "main"
      );
      const currentSelection = {
        ...selection,
        ...(mainFrontier
          ? {
              frontierOffset: mainFrontier.frontierOffset,
              frontierLine: mainFrontier.frontierLine
            }
          : {}),
        adapterState: {
          ...selection.adapterState,
          componentFrontiers
        }
      };
      const result = await importSelectedClaudeHistory({
        client: input.client,
        sourceSessionIds: [candidate.sourceSessionId],
        ...(runId ? { runId } : {}),
        env,
        maxBatches: 1,
        componentFrontiersBySession: {
          [candidate.sourceSessionId]: componentFrontiers
        },
        maxJournalBytesPerPass
      });
      const activeRunId =
        typeof result.runId === "string" ? result.runId : runId;
      const diagnosticCode = Array.isArray(result.diagnosticCodes)
        ? result.diagnosticCodes.find(
            (code): code is string => typeof code === "string"
          )
        : undefined;
      return {
        // Like Codex and Pi, a source awaiting completion stays nonterminal
        // without rescheduling the pass immediately.
        state:
          result.primarySkipped === true
            ? "skipped"
            : result.completed === true
              ? "completed"
              : result.completionPending === true
                ? "source_exhausted"
                : "progress",
        selection: currentSelection,
        ...(activeRunId ? { runId: activeRunId } : {}),
        ...(result.partial === true ? { partial: true } : {}),
        ...(result.waitReason === "lcm_summary"
          ? { waitReason: result.waitReason }
          : {}),
        ...(diagnosticCode ? { diagnosticCode } : {})
      };
    },
    completeRun: (runId) => completeAutomaticHistoricalRun(input.client, runId)
  };
};
