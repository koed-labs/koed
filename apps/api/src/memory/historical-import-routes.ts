import {
  buildGrokBuildHistory,
  grokBuildHistoryGrant
} from "@koed-labs/mcp-server/grok-build-journal";
import type {
  ConversationSourceSegmentRecord,
  HistoricalImportRunDetail,
  HistoricalImportRunRecord,
  HistoricalImportSourceContext,
  MemorySourceRepository
} from "@koed-labs/db";
import {
  grokBuildSourceAdapters,
  findGrokBuildSourceAdapter,
  antigravityAppSourceAdapter,
  antigravityCliSourceAdapter,
  findAntigravitySourceAdapter,
  isHistoricalPrefixComponent,
  safeHistoricalCursorParserState,
  type AntigravitySourceAdapter
} from "@koed-labs/shared";
import { buildAntigravityHistoricalJournalRange } from "@koed-labs/mcp-server/antigravity-transcript-adapter";
import {
  nextLineBoundary,
  refusedHistoryCodes,
  oversizedRecordCode
} from "@koed-labs/mcp-server/codex-historical-batch";
import { parseClaudeHistoricalImportBytes } from "@koed-labs/mcp-server/claude-transcript-parser";
import {
  buildCodexHistoricalJournalRange,
  type TranscriptJournalParserState
} from "@koed-labs/mcp-server/codex-transcript-parser";
import {
  buildPiHistoricalJournalRange,
  type PiSessionParserState
} from "@koed-labs/mcp-server/pi-session-parser";
import type { FastifyInstance } from "fastify";
import { z, ZodError } from "zod";
import type { ApiRouteContext } from "../server/context.js";
import { parseCodexPage } from "./codex-page.js";
import {
  readConversationSourceSegmentBytes,
  requireAntigravityWorkspaceIdentity,
  requireAntigravityHistoricalImportConsent
} from "./conversation-source-journal-routes.js";
import {
  createFilesystemConversationSourceStorage,
  type ConversationSourceStorage
} from "./conversation-source-storage.js";
import {
  createHistoricalImportSourceSchema,
  historicalImportBatchSchema,
  historicalImportJournalRangeItemSchema,
  historicalImportJournalRangeSchema,
  historicalImportRunListSchema,
  historicalImportRunParamsSchema,
  historicalImportRunDetailQuerySchema,
  historicalImportSourceLookupSchema,
  historicalImportSourceParamsSchema,
  historicalImportTransitionSchema
} from "./historical-import-schemas.js";

const localProfiles = new Set(["developer", "local_personal"]);

const requireLocalImportSurface = (context: ApiRouteContext): void => {
  if (!localProfiles.has(context.config.deploymentProfile)) {
    throw Object.assign(new Error("Historical import is local-only"), {
      statusCode: 404
    });
  }
};

const safeProjectProvenance = (
  project: Record<string, unknown>
): Record<string, unknown> =>
  Object.fromEntries(
    ["projectId", "name", "branch", "ref", "fingerprint"]
      .filter((key) => project[key] !== undefined)
      .map((key) => [key, project[key]])
  );

const presentSource = (
  source: HistoricalImportSourceContext & {
    historicalCursorCurrentTurnId?: string;
  },
  options: { includeResumeState?: boolean } = {}
) => {
  const safe = Object.fromEntries(
    Object.entries(source).filter(
      ([key]) =>
        key !== "redactedSourceLabel" &&
        key !== "detectedProject" &&
        key !== "historicalCursorParserState" &&
        key !== "historicalCursorCurrentTurnId"
    )
  );
  return {
    ...safe,
    ...(options.includeResumeState
      ? {
          historicalCursorParserState: safeHistoricalCursorParserState(
            source.historicalCursorParserState
          ),
          ...(source.historicalCursorCurrentTurnId
            ? {
                historicalCursorCurrentTurnId:
                  source.historicalCursorCurrentTurnId
              }
            : {})
        }
      : {}),
    sourceLabel: source.redactedSourceLabel,
    detectedProject: safeProjectProvenance(source.detectedProject)
  };
};

const presentRun = (
  run: HistoricalImportRunRecord | HistoricalImportRunDetail
) => ({
  ...run,
  ...("sources" in run
    ? { sources: run.sources.map((source) => presentSource(source)) }
    : {})
});

const requireSource = async (
  repo: MemorySourceRepository,
  userId: string,
  sourceId: string
): Promise<HistoricalImportSourceContext> => {
  const source = await repo.getHistoricalImportSourceContext(
    { userId },
    sourceId
  );
  if (!source) {
    throw Object.assign(new Error("Historical import source not found"), {
      statusCode: 404
    });
  }
  return source;
};

// A rejected transition is either already applied, a completion that still
// waits for downstream work, or a conflict with another state change.
const transitionConflict = (
  kind: "run" | "source",
  current: { state: string } | null,
  input: { expectedState: string; state: string }
): Error => {
  const label =
    kind === "run" ? "Historical import run" : "Historical import source";
  if (current?.state === input.state)
    return Object.assign(new Error(`${label} transition already applied`), {
      statusCode: 409,
      code: "historical_import_transition_already_applied"
    });
  if (current?.state === input.expectedState && input.state === "completed")
    return Object.assign(new Error(`${label} completion is pending`), {
      statusCode: 409,
      code: "historical_import_completion_pending"
    });
  return Object.assign(new Error(`${label} state conflict`), {
    statusCode: 409,
    code: "historical_import_state_conflict"
  });
};

const policyProjectId = (
  source: HistoricalImportSourceContext
): string | undefined => {
  for (const key of ["projectId", "path", "cwd"] as const) {
    const value = source.detectedProject[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return undefined;
};

const requireImportPolicy = async (
  context: ApiRouteContext,
  repo: MemorySourceRepository,
  userId: string,
  source: HistoricalImportSourceContext
) => {
  const primary = {
    projectId: policyProjectId(source),
    threadId: source.sourceSessionId
  };
  let mountedFolders: readonly string[] = [];
  let sessionId: string | undefined;
  const antigravity = findAntigravitySourceAdapter(source.sourceKind);
  const grok = findGrokBuildSourceAdapter(source.sourceKind);
  if (antigravity || grok) {
    const session = await repo.getCapturedSession({ userId }, source.sessionId);
    if (!session)
      throw Object.assign(new Error("Captured Session is unavailable"), {
        statusCode: 404
      });
    if (
      grok &&
      (!session.cwd || session.sourceFingerprint !== source.sourceFingerprint)
    )
      throw journalRangeInvalid("Grok Build Folder is unavailable");
    if (antigravity)
      mountedFolders = requireAntigravityWorkspaceIdentity(
        antigravity,
        source.sourceSessionId,
        source.sourceFingerprint,
        session
      );
    sessionId = source.sessionId;
    primary.projectId = session.cwd ?? undefined;
  }
  const scopes = [
    primary,
    ...mountedFolders.map((projectId) => ({ ...primary, projectId }))
  ];
  for (const scope of scopes) {
    const policy =
      antigravity || grok
        ? await repo.getEffectiveCapturePolicy(
            { userId },
            {
              ...scope,
              sessionId,
              requireUniformProjectCapture: true
            }
          )
        : await context.capture.resolveCapturePolicyForRequest(
            repo,
            { userId },
            scope
          );
    if (
      policy.visibility !== "personal" ||
      policy.captureState !== "enabled" ||
      policy.paused
    ) {
      throw Object.assign(
        new Error("Historical import blocked by effective Capture Policy"),
        { statusCode: 409, code: "historical_import_capture_policy_blocked" }
      );
    }
  }
};

type HistoricalBatchInput = ReturnType<
  typeof historicalImportBatchSchema.parse
>;
type HistoricalJournalRangeInput = ReturnType<
  typeof historicalImportJournalRangeSchema.parse
>;

// A record index reserves 1000 source sequences, one per content block, and
// an item batch carries at most as many items.
const JOURNAL_RANGE_MAXIMUM_ITEMS = 1_000;
// How many consecutive segments one range may read. The importer reads at
// most this many while it looks for the record that resolves deferred ones.
const JOURNAL_RANGE_MAXIMUM_SEGMENTS = 4;

const journalRangeError = (
  statusCode: number,
  code: string,
  message: string
): Error => Object.assign(new Error(message), { statusCode, code });

const journalRangeInvalid = (message: string): Error =>
  journalRangeError(422, "historical_import_journal_range_invalid", message);

const journalRangeTooManyItems = (): Error =>
  journalRangeError(
    422,
    "historical_import_journal_range_too_many_items",
    "Journal range holds more items than one range may contribute"
  );

type JournalRangeBuildInput = {
  bytes: Buffer;
  absoluteStartOffset: number;
  source: HistoricalImportSourceContext;
  sourceComponentId: string;
  request: HistoricalJournalRangeInput;
};

/**
 * How one AI Client's journal range becomes items. `build` runs the parser
 * and mapping that client's importer uses for an item batch, so both paths
 * store the same items.
 */
type JournalRangeAdapter = {
  /** Whether a range may hold several complete records. */
  severalRecords: boolean;
  /** Request fields this adapter needs or refuses, checked before any read. */
  checkRequest(request: HistoricalJournalRangeInput): void;
  build(input: JournalRangeBuildInput): {
    items: unknown[];
    /** Set when the parser may stop short of the range end. */
    resolvedOffset?: number;
    /** A verified Antigravity page may cover only a prefix of the segment. */
    pageEndOffset?: number;
    sourceLine: number;
    parserState: Record<string, unknown>;
  };
  /** Whether a build error means the stored record cannot be imported. */
  rejectsRecord(error: Error): boolean;
};

const refuseCodexContext = (request: HistoricalJournalRangeInput): void => {
  if (
    request.threadKind !== undefined ||
    request.parentThreadId !== undefined
  ) {
    throw journalRangeInvalid(
      "Thread context applies to Codex journal ranges only"
    );
  }
  if (request.assistantMessagePreference !== undefined) {
    throw journalRangeInvalid(
      "Assistant message preference applies to Codex journal ranges only"
    );
  }
};

const codexJournalRangeAdapter: JournalRangeAdapter = {
  // A deferred assistant event resolves only together with the record
  // after it, so the unit the importer could not send may be several.
  severalRecords: true,
  checkRequest(request) {
    if (request.threadKind === undefined) {
      throw journalRangeInvalid("A Codex journal range needs its thread kind");
    }
  },
  build({ bytes, absoluteStartOffset, source, request }) {
    return buildCodexHistoricalJournalRange({
      bytes,
      absoluteStartOffset,
      lineIndexOffset: source.historicalCursorLine,
      prior: {
        ...(source.historicalCursorParserState as TranscriptJournalParserState),
        // The importer's parser read past the range and found the response
        // item that supersedes the assistant events in it.
        ...(request.assistantMessagePreference
          ? { assistantMessagePreference: request.assistantMessagePreference }
          : {})
      },
      sessionId: source.sessionId,
      sourceSessionId: source.sourceSessionId,
      sourceFingerprint: source.sourceFingerprint,
      threadKind: request.threadKind!,
      ...(request.parentThreadId
        ? { parentThreadId: request.parentThreadId }
        : {})
    });
  },
  rejectsRecord: (error) =>
    /malformed complete JSONL record/.test(error.message)
};

const antigravityJournalRangeAdapter = (
  adapter: AntigravitySourceAdapter
): JournalRangeAdapter => ({
  severalRecords: true,
  checkRequest: refuseCodexContext,
  build({ bytes, absoluteStartOffset, source, request }) {
    return buildAntigravityHistoricalJournalRange({
      allowPartialPage: request.antigravityPage,
      bytes,
      absoluteStartOffset,
      lineIndexOffset: source.historicalCursorLine,
      capturedSessionId: source.sessionId,
      externalSessionId: source.sourceSessionId,
      sourceFingerprint: source.sourceFingerprint,
      source: adapter,
      prior: source.historicalCursorParserState,
      maximumItems: JOURNAL_RANGE_MAXIMUM_ITEMS
    });
  },
  rejectsRecord: (error) =>
    error instanceof SyntaxError ||
    (error instanceof TypeError &&
      (error as NodeJS.ErrnoException).code ===
        "ERR_ENCODING_INVALID_ENCODED_DATA") ||
    error.message.startsWith("antigravity_transcript_")
});

function requireGrokHistory(home: string, kind: string, id?: string) {
  const source = findGrokBuildSourceAdapter(kind);
  if (!source) return;
  const installation =
    source === grokBuildSourceAdapters.cli ? "cli" : "desktop";
  if (!id || !grokBuildHistoryGrant(home, installation, id))
    throw journalRangeError(
      409,
      "grok_history_consent_changed",
      "Grok Build history permission is unavailable"
    );
}

const grokRange = (installation: "cli" | "desktop"): JournalRangeAdapter => ({
  severalRecords: true,
  checkRequest: refuseCodexContext,
  build({ bytes, absoluteStartOffset, source }) {
    if (
      absoluteStartOffset !== 0 ||
      bytes.length !== source.registrationFrontierOffset
    )
      throw journalRangeInvalid(
        "Grok Build requires the entire verified snapshot"
      );
    return buildGrokBuildHistory(installation, bytes, source);
  },
  rejectsRecord: (error) => error.message === "grok_history_invalid"
});

const journalRangeAdapters: Record<string, JournalRangeAdapter> = {
  [grokBuildSourceAdapters.cli.sourceAdapterVersion]: grokRange("cli"),
  [grokBuildSourceAdapters.desktop.sourceAdapterVersion]: grokRange("desktop"),
  [antigravityCliSourceAdapter.sourceAdapterVersion]:
    antigravityJournalRangeAdapter(antigravityCliSourceAdapter),
  [antigravityAppSourceAdapter.sourceAdapterVersion]:
    antigravityJournalRangeAdapter(antigravityAppSourceAdapter),
  // Legacy and paginated Codex histories share one importer.
  "codex-transcript-v1": codexJournalRangeAdapter,
  "codex-transcript-v2": codexJournalRangeAdapter,
  "claude-code-transcript-v1": {
    severalRecords: false,
    checkRequest: refuseCodexContext,
    build({ bytes, absoluteStartOffset, source, sourceComponentId }) {
      const currentTurnId = source.historicalCursorParserState.currentTurnId;
      const parsed = parseClaudeHistoricalImportBytes({
        bytes,
        absoluteStartOffset,
        lineIndexOffset: source.historicalCursorLine,
        sessionId: source.sessionId,
        externalSessionId: source.sourceSessionId,
        sourceFingerprint: source.sourceFingerprint,
        sourceComponentId,
        maximumItems: JOURNAL_RANGE_MAXIMUM_ITEMS,
        ...(typeof currentTurnId === "string"
          ? { prior: { currentTurnId } }
          : {})
      });
      return {
        items: parsed.items,
        sourceLine: parsed.checkpoint.lineCount,
        parserState: parsed.parserState
      };
    },
    rejectsRecord: (error) => error.message.startsWith("claude_transcript_")
  },
  "pi-session-v1": {
    severalRecords: false,
    checkRequest: refuseCodexContext,
    build({ bytes, absoluteStartOffset, source }) {
      return buildPiHistoricalJournalRange({
        bytes,
        absoluteStartOffset,
        lineIndexOffset: source.historicalCursorLine,
        prior: source.historicalCursorParserState as PiSessionParserState,
        sessionId: source.sessionId,
        sourceSessionId: source.sourceSessionId,
        sourceFingerprint: source.sourceFingerprint
      });
    },
    rejectsRecord: (error) => error.message.startsWith("pi_session_")
  }
};

/**
 * Builds the item batch for a journal range the client could not upload. The
 * range is read from the stored segment, so nothing here trusts client
 * content; the repository still revalidates the cursor and Capture Policy in
 * the transaction that writes the items.
 */
const journalRangeBatch = async (
  context: ApiRouteContext,
  journalStorage: () => ConversationSourceStorage,
  repo: MemorySourceRepository,
  userId: string,
  source: HistoricalImportSourceContext,
  input: HistoricalJournalRangeInput,
  selectedSegment?: ConversationSourceSegmentRecord
): Promise<HistoricalBatchInput> => {
  const adapter = Object.hasOwn(
    journalRangeAdapters,
    source.sourceAdapterVersion
  )
    ? journalRangeAdapters[source.sourceAdapterVersion]
    : undefined;
  if (!adapter) {
    throw journalRangeError(
      422,
      "historical_import_journal_range_unsupported",
      "Journal range import is not supported for this AI Client"
    );
  }
  adapter.checkRequest(input);
  if (input.antigravityPage && !findAntigravitySourceAdapter(source.sourceKind))
    throw journalRangeInvalid(
      "Antigravity pages require an Antigravity source"
    );
  if (
    input.codexPage &&
    (adapter !== codexJournalRangeAdapter || input.assistantMessagePreference)
  ) {
    throw journalRangeInvalid("Page limits require a Codex journal segment");
  }
  // Refuse before reading stored content. The repository repeats both checks
  // in the transaction that writes the items.
  await requireImportPolicy(context, repo, userId, source);
  if (input.sourceOffset > source.registrationFrontierOffset) {
    throw journalRangeError(
      409,
      "historical_import_cursor_conflict",
      "Historical import cursor conflict"
    );
  }
  const actor = { userId };
  const segmentVerificationFailed = (): Error =>
    journalRangeError(
      409,
      "historical_import_segment_verification_failed",
      "Historical import segment verification failed"
    );
  const segment =
    selectedSegment ??
    (
      await repo.listConversationSourceSegmentsByIndex(actor, {
        artifactId: source.artifactId,
        afterSegmentIndex: input.segmentIndex - 1,
        throughSegmentIndex: input.segmentIndex,
        limit: 1
      })
    )[0];
  if (
    !segment ||
    segment.artifactId !== source.artifactId ||
    segment.segmentIndex !== input.segmentIndex ||
    segment.plaintextDigest !== input.lastVerifiedDigest ||
    input.sourceOffset <= segment.sourceStartOffset ||
    input.sourceOffset > segment.sourceEndOffset
  ) {
    throw segmentVerificationFailed();
  }
  // The named segment holds the end of the range. Records that resolve
  // together can start in an earlier segment, because the journal cuts
  // segments at record ends without regard to what a record waits for.
  let segments = [segment];
  if (input.expectedSourceOffset < segment.sourceStartOffset) {
    if (!adapter.severalRecords) throw segmentVerificationFailed();
    const covering = await repo.listConversationSourceSegments(actor, {
      artifactId: source.artifactId,
      afterOffset: input.expectedSourceOffset,
      limit: JOURNAL_RANGE_MAXIMUM_SEGMENTS
    });
    const last = covering.findIndex(({ id }) => id === segment.id);
    segments = covering.slice(0, last + 1);
    const contiguous = segments.every(
      (current, index) =>
        index === 0 ||
        (current.segmentIndex === segments[index - 1]!.segmentIndex + 1 &&
          current.sourceStartOffset === segments[index - 1]!.sourceEndOffset)
    );
    if (
      last < 0 ||
      !contiguous ||
      segments[0]!.sourceStartOffset > input.expectedSourceOffset
    ) {
      throw segmentVerificationFailed();
    }
  }
  const firstSegment = segments[0]!;
  const verified = await Promise.all(
    segments.map((current) =>
      readConversationSourceSegmentBytes(context, journalStorage(), current)
    )
  );
  const segmentBytes =
    verified.length === 1 && Buffer.isBuffer(verified[0])
      ? verified[0]
      : Buffer.concat(verified);
  const start = input.expectedSourceOffset - firstSegment.sourceStartOffset;
  const records = segmentBytes.subarray(
    start,
    input.sourceOffset - firstSegment.sourceStartOffset
  );
  // Complete records only: the range starts after a line end and ends with
  // one. Unless the adapter resolves records together, it holds exactly one.
  if (
    records.byteLength !== input.sourceOffset - input.expectedSourceOffset ||
    (start > 0 && segmentBytes[start - 1] !== 0x0a) ||
    records.at(-1) !== 0x0a ||
    (!adapter.severalRecords &&
      records.indexOf(0x0a) !== records.byteLength - 1)
  ) {
    throw journalRangeInvalid(
      adapter.severalRecords
        ? "Journal range must cover complete records"
        : "Journal range must cover exactly one complete record"
    );
  }
  const range = {
    expectedSourceOffset: input.expectedSourceOffset,
    sourceOffset: input.sourceOffset,
    segmentIndex: input.segmentIndex,
    lastVerifiedDigest: input.lastVerifiedDigest
  };
  if (source.historicalCursorOffset === input.sourceOffset) {
    // Already committed, for example after a lost response. The repository
    // answers with a replay, or with a conflict if the import moved on.
    return { ...range, sourceLine: source.historicalCursorLine, items: [] };
  }
  if (source.historicalCursorOffset !== input.expectedSourceOffset) {
    throw journalRangeError(
      409,
      "historical_import_cursor_conflict",
      "Historical import cursor conflict"
    );
  }
  if (input.codexPage) {
    const fallback = () =>
      journalRangeError(
        422,
        "historical_import_page_needs_client",
        "Continue with the journal reader"
      );
    if (segments.length !== 1) throw fallback();
    const limits = input.codexPage;
    let page: Awaited<ReturnType<typeof parseCodexPage>>;
    try {
      page = await parseCodexPage({
        segmentIndex: range.segmentIndex,
        lastVerifiedDigest: range.lastVerifiedDigest,
        bytes: records.subarray(
          0,
          nextLineBoundary(records, limits.maxBatchBytes)
        ),
        absoluteStartOffset: input.expectedSourceOffset,
        lineIndexOffset: source.historicalCursorLine,
        prior: safeHistoricalCursorParserState(
          source.historicalCursorParserState
        ) as TranscriptJournalParserState,
        source: {
          sessionId: source.sessionId,
          sourceSessionId: source.sourceSessionId,
          sourceFingerprint: source.sourceFingerprint
        },
        selection: {
          adapterState: {
            threadKind: input.threadKind,
            parentThreadId: input.parentThreadId
          }
        },
        config: { ...limits, maxJournalBytesPerBatch: records.length }
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (refusedHistoryCodes.has(error.message) ||
          error.message === oversizedRecordCode)
      )
        throw fallback();
      throw error;
    }
    if (!page) throw fallback();
    return page;
  }
  const artifact = await repo.getConversationSourceArtifact(
    actor,
    source.artifactId
  );
  if (!artifact) {
    throw journalRangeError(
      409,
      "historical_import_artifact_unavailable",
      "Conversation Source Artifact is unavailable"
    );
  }
  let built: ReturnType<JournalRangeAdapter["build"]>;
  let items: HistoricalBatchInput["items"];
  try {
    built = adapter.build({
      bytes: records,
      absoluteStartOffset: input.expectedSourceOffset,
      source,
      sourceComponentId: isHistoricalPrefixComponent(artifact.sourceComponentId)
        ? (artifact.parentSourceComponentId ?? artifact.sourceComponentId)
        : artifact.sourceComponentId,
      request: input
    });
    if (
      built.resolvedOffset !== undefined &&
      built.resolvedOffset !== input.sourceOffset
    ) {
      // Committing the range would move the cursor past records that
      // produced no items.
      throw journalRangeInvalid(
        "Journal range ends in records that are not resolved yet"
      );
    }
    if (input.antigravityPage && built.pageEndOffset !== undefined) {
      if (
        built.pageEndOffset <= range.expectedSourceOffset ||
        built.pageEndOffset > range.sourceOffset
      )
        throw journalRangeInvalid("Invalid Antigravity page boundary");
      range.sourceOffset = built.pageEndOffset;
    }
    if (built.items.length > JOURNAL_RANGE_MAXIMUM_ITEMS) {
      throw journalRangeTooManyItems();
    }
    items = built.items.map((item) =>
      historicalImportJournalRangeItemSchema.parse(item)
    );
  } catch (error) {
    // These parsers stop at the item limit instead of building a larger batch.
    if (
      error instanceof Error &&
      [
        "claude_transcript_too_many_items",
        "antigravity_transcript_too_many_items"
      ].includes(error.message)
    ) {
      throw journalRangeTooManyItems();
    }
    // Only a record the parser or the item rules reject is a data error.
    const invalidRecord =
      error instanceof ZodError ||
      (error instanceof Error && adapter.rejectsRecord(error));
    if (!invalidRecord) throw error;
    throw journalRangeInvalid("Journal range does not hold importable records");
  }
  return {
    ...range,
    sourceLine: built.sourceLine,
    parserState: built.parserState,
    items
  };
};

const registerCreateRunRoute = (
  app: FastifyInstance,
  context: ApiRouteContext
): void => {
  app.post(
    "/v1/historical-imports",
    { preHandler: context.rateLimit.memoryWrite },
    async (request) => {
      requireLocalImportSurface(context);
      const user = await context.auth.authenticate(request);
      const run = await context.requireRepository().createHistoricalImportRun({
        userId: user.id
      });
      return { run: presentRun(run) };
    }
  );
};

const registerAdmissionRoute = (
  app: FastifyInstance,
  context: ApiRouteContext
): void => {
  app.get(
    "/v1/historical-import-admission",
    { preHandler: context.rateLimit.memoryRead },
    async (request) => {
      requireLocalImportSurface(context);
      await context.auth.authenticate(request);
      return context.historicalImport.admission();
    }
  );
};

const registerListRunsRoute = (
  app: FastifyInstance,
  context: ApiRouteContext
): void => {
  app.get(
    "/v1/historical-imports",
    { preHandler: context.rateLimit.memoryRead },
    async (request) => {
      requireLocalImportSurface(context);
      const user = await context.auth.authenticate(request);
      const query = historicalImportRunListSchema.parse(request.query);
      const runs = await context
        .requireRepository()
        .listHistoricalImportRuns({ userId: user.id }, query);
      return { runs: runs.map(presentRun) };
    }
  );
};

const registerGetRunRoute = (
  app: FastifyInstance,
  context: ApiRouteContext
): void => {
  app.get(
    "/v1/historical-imports/:runId",
    { preHandler: context.rateLimit.memoryRead },
    async (request) => {
      requireLocalImportSurface(context);
      const user = await context.auth.authenticate(request);
      const { runId } = historicalImportRunParamsSchema.parse(request.params);
      const query = historicalImportRunDetailQuerySchema.parse(request.query);
      if (query.progress === "recorded") {
        const sources = await context
          .requireRepository()
          .getHistoricalImportRecordedProgress({ userId: user.id }, runId);
        if (!sources) {
          throw Object.assign(new Error("Historical import run not found"), {
            statusCode: 404
          });
        }
        return { run: { id: runId, sources }, progressMode: "recorded" };
      }
      const run = await context
        .requireRepository()
        .getHistoricalImportRun({ userId: user.id }, runId);
      if (!run) {
        throw Object.assign(new Error("Historical import run not found"), {
          statusCode: 404
        });
      }
      return { run: presentRun(run) };
    }
  );
};

// Matches the run states that accept new sources.
const openRunStates = new Set([
  "discovered",
  "eligible",
  "queued",
  "importing",
  "paused"
]);

const registerCreateSourceRoute = (
  app: FastifyInstance,
  context: ApiRouteContext
): void => {
  app.post(
    "/v1/historical-import-sources",
    { preHandler: context.rateLimit.memoryWrite },
    async (request) => {
      requireLocalImportSurface(context);
      const user = await context.auth.authenticate(request);
      const { grokHistoryId, antigravityHistoryConsentId, ...input } =
        createHistoricalImportSourceSchema.parse(request.body);
      requireGrokHistory(
        context.config.koedHome,
        input.aiClient,
        grokHistoryId
      );
      requireAntigravityHistoricalImportConsent(
        context.config.koedHome,
        input.aiClient,
        antigravityHistoryConsentId
      );
      const repository = context.requireRepository();
      const actor = { userId: user.id };
      const { maxFrontierOffset, ...sourceInput } = input;
      const artifact =
        maxFrontierOffset === undefined
          ? undefined
          : await repository.getConversationSourceArtifact(
              actor,
              input.artifactId
            );
      // A source uses the artifact's immutable live start as its import cutoff.
      if (
        maxFrontierOffset !== undefined &&
        artifact &&
        artifact.liveStartOffset > maxFrontierOffset
      ) {
        throw Object.assign(
          new Error("Historical import exceeds the saved cutoff"),
          {
            statusCode: 409,
            code: "historical_import_frontier_conflict"
          }
        );
      }
      const source =
        maxFrontierOffset !== undefined && !artifact
          ? null
          : await repository.createHistoricalImportSource(actor, sourceInput);
      if (!source) {
        // An open run means the artifact was the problem; a missing or closed
        // run tells the caller to start a new one.
        const run = await repository.getHistoricalImportRun(
          { userId: user.id },
          input.runId
        );
        if (run && openRunStates.has(run.state)) {
          throw Object.assign(
            new Error("Historical import artifact is not available"),
            {
              statusCode: 409,
              code: "historical_import_artifact_unavailable"
            }
          );
        }
        throw Object.assign(new Error("Historical import run not found"), {
          statusCode: 409,
          code: "historical_import_run_not_found"
        });
      }
      return {
        source: {
          ...presentSource(source, { includeResumeState: true }),
          ...((request.query as { response?: unknown }).response === "resume" &&
          source.aiClient === "codex" &&
          journalRangeAdapters[source.sourceAdapterVersion] ===
            codexJournalRangeAdapter
            ? { codexAdvance: true }
            : {})
        }
      };
    }
  );
};

const registerSourceLookupRoute = (
  app: FastifyInstance,
  context: ApiRouteContext
): void => {
  app.get(
    "/v1/historical-import-sources/lookup",
    { preHandler: context.rateLimit.memoryRead },
    async (request) => {
      requireLocalImportSurface(context);
      const user = await context.auth.authenticate(request);
      const { response, ...identity } =
        historicalImportSourceLookupSchema.parse(request.query);
      const repo = context.requireRepository();
      const actor = { userId: user.id };
      // Only an exhausted source needs live downstream completion counters.
      let source: HistoricalImportSourceContext | null;
      if (response === "resume") {
        source = await repo.getHistoricalImportSourceContext(actor, identity);
        if (
          source?.state === "importing" &&
          source.historicalCursorOffset >= source.registrationFrontierOffset
        ) {
          source = await repo.getHistoricalImportSourceByIdentity(
            actor,
            identity
          );
        }
      } else {
        source = await repo.getHistoricalImportSourceByIdentity(
          actor,
          identity
        );
      }
      if (!source) {
        throw Object.assign(new Error("Historical import source not found"), {
          statusCode: 404
        });
      }
      return {
        source: {
          ...presentSource(source, { includeResumeState: true }),
          ...(response === "resume" &&
          journalRangeAdapters[source.sourceAdapterVersion] ===
            codexJournalRangeAdapter
            ? { codexJournalPages: true, codexAdvance: true }
            : {})
        }
      };
    }
  );
};

const registerSettleExcludedSourcesRoute = (
  app: FastifyInstance,
  context: ApiRouteContext
): void => {
  const schema = z
    .object({
      aiClient: createHistoricalImportSourceSchema.shape.aiClient,
      candidateIds: z.array(z.string().min(1).max(1024)).min(1).max(100)
    })
    .strict();
  app.post(
    "/v1/historical-import-sources/settle-excluded",
    { preHandler: context.rateLimit.memoryWrite },
    async (request) => {
      requireLocalImportSurface(context);
      const user = await context.auth.authenticate(request);
      await context
        .requireRepository()
        .settleExcludedHistoricalSources(
          { userId: user.id },
          schema.parse(request.body)
        );
      return { ok: true };
    }
  );
};

const registerRunTransitionRoute = (
  app: FastifyInstance,
  context: ApiRouteContext
): void => {
  app.patch(
    "/v1/historical-imports/:runId",
    { preHandler: context.rateLimit.memoryWrite },
    async (request) => {
      requireLocalImportSurface(context);
      const user = await context.auth.authenticate(request);
      const { runId } = historicalImportRunParamsSchema.parse(request.params);
      const input = historicalImportTransitionSchema.parse(request.body);
      const run = await context
        .requireRepository()
        .transitionHistoricalImportRun(
          { userId: user.id },
          { runId, ...input }
        );
      if (!run) {
        throw transitionConflict(
          "run",
          await context
            .requireRepository()
            .getHistoricalImportRun({ userId: user.id }, runId),
          input
        );
      }
      return { run: presentRun(run) };
    }
  );
};

const registerSourceTransitionRoute = (
  app: FastifyInstance,
  context: ApiRouteContext
): void => {
  app.patch(
    "/v1/historical-import-sources/:sourceId",
    { preHandler: context.rateLimit.memoryWrite },
    async (request) => {
      requireLocalImportSurface(context);
      const user = await context.auth.authenticate(request);
      const { sourceId } = historicalImportSourceParamsSchema.parse(
        request.params
      );
      const input = historicalImportTransitionSchema.parse(request.body);
      const repo = context.requireRepository();
      const source = await requireSource(repo, user.id, sourceId);
      if (input.state === "eligible" || input.state === "queued") {
        await requireImportPolicy(context, repo, user.id, source);
      }
      const updated = await repo.transitionHistoricalImportSource(
        { userId: user.id },
        { sourceId, ...input }
      );
      if (!updated) {
        throw transitionConflict(
          "source",
          await repo.getHistoricalImportSource({ userId: user.id }, sourceId),
          input
        );
      }
      return { source: presentSource(updated) };
    }
  );
};

const ingestHistoricalBatch = async (
  context: ApiRouteContext,
  journalStorage: () => ConversationSourceStorage,
  userId: string,
  sourceId: string,
  request: HistoricalBatchInput | HistoricalJournalRangeInput,
  receipt: boolean,
  snapshot?: HistoricalImportSourceContext,
  selectedSegment?: ConversationSourceSegmentRecord
) => {
  const repo = context.requireRepository();
  const source = snapshot ?? (await requireSource(repo, userId, sourceId));
  const checkConsent = () => {
    requireGrokHistory(
      context.config.koedHome,
      source.sourceKind,
      request.grokHistoryId
    );
    requireAntigravityHistoricalImportConsent(
      context.config.koedHome,
      source.sourceKind,
      request.antigravityHistoryConsentId
    );
  };
  checkConsent();
  if (findGrokBuildSourceAdapter(source.sourceKind) && !("kind" in request))
    throw journalRangeInvalid("Grok Build requires a verified journal range");
  if (findAntigravitySourceAdapter(source.sourceKind) && !("kind" in request))
    throw journalRangeInvalid(
      "Antigravity Historical Import requires a verified journal range"
    );
  const {
    grokHistoryId: _grok,
    antigravityHistoryConsentId: _historyConsent,
    ...input
  } = "kind" in request
    ? await journalRangeBatch(
        context,
        journalStorage,
        repo,
        userId,
        source,
        request,
        selectedSegment
      )
    : request;
  checkConsent();
  const batch = {
    sourceId,
    ...input,
    items: input.items.map((item) => ({
      ...item,
      sourceKind: source.sourceKind,
      sourceAdapterVersion: source.sourceAdapterVersion,
      sourceTransport: "historical_import" as const
    }))
  };
  if (snapshot) {
    const committed = await repo.ingestHistoricalImportBatchReceipt(
      { userId },
      batch
    );
    return { ...committed, sourceOffset: batch.sourceOffset };
  }
  return receipt && (!("kind" in request) || request.codexPage)
    ? repo.ingestHistoricalImportBatchReceipt({ userId }, batch)
    : repo.ingestHistoricalImportBatch({ userId }, batch);
};

const advanceSchema = z
  .object({
    kind: z.literal("advance_codex"),
    prepareRunId: z.string().uuid().optional(),
    artifactId: z.string().uuid(),
    threadId: z.string().min(1),
    projectId: z.string().min(1).optional(),
    expectedSourceOffset:
      historicalImportJournalRangeSchema.shape.expectedSourceOffset,
    frontier: historicalImportJournalRangeSchema.shape.sourceOffset,
    threadKind: historicalImportJournalRangeSchema.shape.threadKind.unwrap(),
    parentThreadId: historicalImportJournalRangeSchema.shape.parentThreadId,
    codexPage: historicalImportJournalRangeSchema.shape.codexPage.unwrap()
  })
  .strict();

// A receipt is a hint, not a lease. Re-read all mutable state on each
// admission and use the normal journal verifier and transactional cursor.
const advanceCodex = async (
  context: ApiRouteContext,
  storage: () => ConversationSourceStorage,
  userId: string,
  sourceId: string,
  input: z.infer<typeof advanceSchema>
) => {
  const repo = context.requireRepository();
  const actor = { userId };
  const source = await requireSource(repo, userId, sourceId);
  if (
    (input.prepareRunId
      ? source.state !== "discovered" || source.runId !== input.prepareRunId
      : source.state !== "importing") ||
    source.artifactId !== input.artifactId ||
    source.sourceSessionId !== input.threadId ||
    journalRangeAdapters[source.sourceAdapterVersion] !==
      codexJournalRangeAdapter ||
    source.registrationFrontierOffset !== input.frontier ||
    source.historicalCursorOffset !== input.expectedSourceOffset ||
    input.expectedSourceOffset >= input.frontier
  )
    return { resume: true };
  const policy = await repo.getEffectiveCapturePolicy(actor, {
    threadId: input.threadId,
    ...(input.projectId ? { projectId: input.projectId } : {})
  });
  if (
    policy.visibility !== "personal" ||
    policy.captureState !== "enabled" ||
    policy.paused
  )
    return { waitReason: "capture_policy" };
  const admission = await context.historicalImport.admission();
  if (!admission.admitted) return { waitReason: admission.reason };
  if (input.prepareRunId) {
    await requireImportPolicy(context, repo, userId, source);
    const prepared = await repo.prepareHistoricalImportSource(actor, {
      sourceId,
      runId: input.prepareRunId
    });
    return prepared ? { prepared: true } : { resume: true };
  }
  const [segment] = await repo.listConversationSourceSegments(actor, {
    artifactId: source.artifactId,
    afterOffset: input.expectedSourceOffset,
    limit: 1
  });
  if (
    !segment ||
    segment.sourceStartOffset > input.expectedSourceOffset ||
    segment.sourceEndOffset <= input.expectedSourceOffset ||
    segment.sourceEndOffset > input.frontier
  )
    return { resume: true };
  return ingestHistoricalBatch(
    context,
    storage,
    userId,
    sourceId,
    {
      kind: "journal_range",
      expectedSourceOffset: input.expectedSourceOffset,
      sourceOffset: segment.sourceEndOffset,
      segmentIndex: segment.segmentIndex,
      lastVerifiedDigest: segment.plaintextDigest,
      threadKind: input.threadKind,
      parentThreadId: input.parentThreadId,
      codexPage: input.codexPage
    },
    true,
    source,
    segment
  );
};

const registerBatchRoute = (
  app: FastifyInstance,
  context: ApiRouteContext
): void => {
  // Local profiles keep the journal on disk. The storage is opened once, on
  // the first journal range, and never for an item batch.
  let openedStorage: ConversationSourceStorage | undefined;
  const storageForJournalRange = (): ConversationSourceStorage =>
    (openedStorage ??= createFilesystemConversationSourceStorage(
      context.config.koedHome
    ));
  app.post(
    "/v1/historical-import-sources/:sourceId/batches",
    { preHandler: context.rateLimit.memoryWrite },
    async (request) => {
      requireLocalImportSurface(context);
      const user = await context.auth.authenticate(request);
      const { sourceId } = historicalImportSourceParamsSchema.parse(
        request.params
      );
      // The batch kind picks the schema, so an item batch keeps reporting
      // the path of the field that is wrong.
      const body = request.body;
      if (
        typeof body === "object" &&
        body !== null &&
        "kind" in body &&
        body.kind === "advance_codex"
      ) {
        return advanceCodex(
          context,
          storageForJournalRange,
          user.id,
          sourceId,
          advanceSchema.parse(body)
        );
      }
      const input =
        typeof body === "object" && body !== null && "kind" in body
          ? historicalImportJournalRangeSchema.parse(body)
          : historicalImportBatchSchema.parse(body);
      const result = await ingestHistoricalBatch(
        context,
        storageForJournalRange,
        user.id,
        sourceId,
        input,
        (request.query as { response?: unknown }).response === "receipt"
      );
      if (!("source" in result)) return result;
      const { items, source, policy, replayed } = result;
      if ("kind" in input) {
        // The client holds no parser state for a record it did not parse, so
        // it continues from the committed cursor. The items stay out of the
        // response: the record was too large to upload in the first place.
        return {
          itemCount: items.length,
          source: presentSource(source, { includeResumeState: true }),
          policy,
          replayed
        };
      }
      return {
        items: items.map((item) => ({
          ...item,
          capturedProject: safeProjectProvenance(item.capturedProject)
        })),
        source: presentSource(source),
        policy,
        replayed
      };
    }
  );
};

export const registerHistoricalImportRoutes = (
  app: FastifyInstance,
  context: ApiRouteContext
): void => {
  registerAdmissionRoute(app, context);
  registerCreateRunRoute(app, context);
  registerListRunsRoute(app, context);
  registerGetRunRoute(app, context);
  registerCreateSourceRoute(app, context);
  registerSourceLookupRoute(app, context);
  registerSettleExcludedSourcesRoute(app, context);
  registerRunTransitionRoute(app, context);
  registerSourceTransitionRoute(app, context);
  registerBatchRoute(app, context);
};
