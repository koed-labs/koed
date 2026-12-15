import type pg from "pg";
import {
  findAntigravitySourceAdapter,
  safeHistoricalCursorParserState
} from "@koed-labs/shared";
import { HISTORICAL_RANGE_EXCLUDED } from "@koed-labs/shared/historical-ingestion-progress";
import { createDb } from "./connection.js";
import { createConversationItemRepository } from "./conversation-item-repository.js";
import { currentEmbeddingConfig } from "./embedding-coverage.js";
import {
  CONSERVATIVE_EMBEDDING_TOKENS_PER_SECOND,
  EMBEDDING_CAPACITY_PROFILE_STALE_AFTER_SECONDS,
  EMBEDDING_CAPACITY_CONTRACT_REVISION
} from "./embedding-capacity-repository.js";
import { createSettingsRepository } from "./settings-repository.js";
import type {
  ActorContext,
  EffectiveCapturePolicy,
  HistoricalImportBatchWriteInput,
  HistoricalImportBatchWriteResult,
  HistoricalImportProgressResult,
  HistoricalImportProgressScope,
  HistoricalImportRecordedProgress,
  HistoricalImportRunDetail,
  HistoricalImportRunRecord,
  HistoricalImportSourceIdentity,
  HistoricalImportSourceContext,
  HistoricalImportSourceRecord,
  HistoricalImportState
} from "./types.js";

export interface HistoricalImportRepository {
  createHistoricalImportRun(
    actor: ActorContext
  ): Promise<HistoricalImportRunRecord>;
  listHistoricalImportRuns(
    actor: ActorContext,
    input?: { limit?: number }
  ): Promise<HistoricalImportRunRecord[]>;
  getHistoricalImportRecordedProgress(
    actor: ActorContext,
    runId: string
  ): Promise<HistoricalImportRecordedProgress[] | null>;
  settleExcludedHistoricalSources(
    actor: ActorContext,
    input: { aiClient: string; candidateIds: string[] }
  ): Promise<void>;
  getHistoricalImportRun(
    actor: ActorContext,
    runId: string
  ): Promise<HistoricalImportRunDetail | null>;
  createHistoricalImportSource(
    actor: ActorContext,
    input: CreateHistoricalImportSourceInput
  ): Promise<HistoricalImportSourceRecord | null>;
  transitionHistoricalImportRun(
    actor: ActorContext,
    input: TransitionHistoricalImportRunInput
  ): Promise<HistoricalImportRunRecord | null>;
  transitionHistoricalImportSource(
    actor: ActorContext,
    input: TransitionHistoricalImportSourceInput
  ): Promise<HistoricalImportSourceRecord | null>;
  ingestHistoricalImportBatch(
    actor: ActorContext,
    input: HistoricalImportBatchWriteInput
  ): Promise<HistoricalImportBatchWriteResult>;
  ingestHistoricalImportBatchReceipt(
    actor: ActorContext,
    input: HistoricalImportBatchWriteInput
  ): Promise<{ itemCount: number; replayed: boolean }>;
  getHistoricalImportSourceContext(
    actor: ActorContext,
    sourceId: string
  ): Promise<HistoricalImportSourceContext | null>;
  getHistoricalImportSource(
    actor: ActorContext,
    sourceId: string
  ): Promise<HistoricalImportSourceRecord | null>;
  getHistoricalImportSourceByIdentity(
    actor: ActorContext,
    identity: HistoricalImportSourceIdentity
  ): Promise<HistoricalImportSourceRecord | null>;
  reconcileHistoricalImportProgress(
    input: HistoricalImportProgressScope
  ): Promise<HistoricalImportProgressResult>;
  listHistoricalImportSourcesNeedingLcmFinalization(): Promise<
    Array<{ sourceId: string; ownerUserId: string; sessionId: string }>
  >;
  reconcileHistoricalImportCompletion(): Promise<{
    sourcesCompleted: number;
    runsCompleted: number;
  }>;
}

type CreateHistoricalImportSourceInput = {
  runId: string;
  artifactId: string;
  aiClient: string;
  sourceEventFrom?: string;
  sourceEventTo?: string;
  discoveredRecordCount?: number;
  detectedProject?: Record<string, unknown>;
};

type TransitionHistoricalImportRunInput = {
  runId: string;
  expectedState: HistoricalImportState;
  state: HistoricalImportState;
  failureReason?: string | null;
  nextRetryAt?: string | null;
};

type TransitionHistoricalImportSourceInput = {
  sourceId: string;
  expectedState: HistoricalImportState;
  state: HistoricalImportState;
  failureReason?: string | null;
  nextRetryAt?: string | null;
};

type RunRow = {
  id: string;
  owner_user_id: string;
  state: HistoricalImportState;
  source_count: number;
  completed_source_count: number;
  failed_source_count: number;
  skipped_source_count: number;
  discovered_record_count: number;
  imported_record_count: number;
  skipped_record_count: number;
  scanned_byte_count: string | number;
  retry_count: number;
  failure_reason: string | null;
  next_retry_at: Date | null;
  discovered_at: Date;
  eligible_at: Date | null;
  queued_at: Date | null;
  import_started_at: Date | null;
  paused_at: Date | null;
  skipped_at: Date | null;
  completed_at: Date | null;
  failed_at: Date | null;
  last_attempt_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

type SourceRow = {
  id: string;
  run_id: string;
  owner_user_id: string;
  state: HistoricalImportState;
  artifact_id: string;
  ai_client: string;
  source_kind: string;
  source_adapter_version: string;
  source_session_id: string;
  source_fingerprint: string;
  session_id: string;
  registration_frontier_offset: string | number;
  redacted_source_label: string;
  historical_cursor_offset: string | number;
  historical_cursor_line: number;
  historical_cursor_digest: string | null;
  historical_cursor_parser_state: Record<string, unknown> | null;
  historical_cursor_current_turn_id: string | null;
  provider_cursor_offset: string | number;
  provider_cursor_line: number;
  source_size_bytes: string | number;
  source_modified_at: Date | null;
  source_event_from: Date | null;
  source_event_to: Date | null;
  discovered_record_count: number;
  imported_record_count: number;
  skipped_record_count: number;
  malformed_record_count: number;
  raw_ingested_record_count: number;
  projected_record_count: number;
  projection_complete: boolean;
  embedding_eligible_event_count: number;
  embedded_event_count: number;
  embedding_eligible_estimated_token_count: string | number;
  embedded_measured_token_count: string | number;
  pending_embedding_estimated_token_count: string | number;
  queue_ahead_estimated_token_count: string | number;
  capacity_tokens_per_second: number | null;
  capacity_calibration_mode: "quick" | "refined" | null;
  oldest_embedded_source_time: Date | null;
  newest_embedded_source_time: Date | null;
  lcm_eligible_event_count: number;
  lcm_completed_event_count: number;
  retry_count: number;
  failure_reason: string | null;
  next_retry_at: Date | null;
  detected_project: Record<string, unknown>;
  discovered_at: Date;
  eligible_at: Date | null;
  queued_at: Date | null;
  import_started_at: Date | null;
  paused_at: Date | null;
  skipped_at: Date | null;
  completed_at: Date | null;
  failed_at: Date | null;
  last_observed_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

const historicalObservationScope = (sessionIdColumn: string): string => `
  observation.owner_user_id = source.owner_user_id
  and observation.session_id = ${sessionIdColumn}
  and observation.source_transport = 'historical_import'
`;
// Observation provenance survives canonical deduplication and live overlap.
const SOURCE_OBSERVATION_MATCH = `
  observation.metadata ->> 'historicalImportSourceId' = source.id::text
`;
const OBSERVATION_ITEM_JOIN = `
  left join conversation_items item
    on item.id = observation.conversation_item_id
   and item.owner_user_id = observation.owner_user_id
   and item.session_id = observation.session_id
`;
const OBSERVATION_PROJECTION_TERMINAL = `
  case when observation.conversation_item_id is null
    then observation.ingestion_status = 'identity_unresolved'
    else item.projection_status = 'raw_only'
      or (item.projection_status = 'projected' and item.projected_at is not null)
  end
`;
const HISTORICAL_CURSOR_OFFSET =
  "coalesce(historical_cursor.source_offset, artifact.journal_start_offset)";

// Batch observations and cursor acknowledgements commit atomically. An exact
// identity replay can retain another source's provenance, so a count deficit
// requires nonempty, entirely terminal history in this owner/session instead.
const sourceProjectionComplete = (projectedCount: string) => `
  case when ${HISTORICAL_CURSOR_OFFSET} < artifact.live_start_offset then false
  when ${projectedCount} >= source.raw_ingested_record_count
    then not exists (
      select 1 from conversation_item_observations observation
      ${OBSERVATION_ITEM_JOIN}
      where ${historicalObservationScope("artifact.session_id")}
        and ${SOURCE_OBSERVATION_MATCH}
        and (${OBSERVATION_PROJECTION_TERMINAL}) is not true
    )
    else (
      select coalesce(bool_and((${OBSERVATION_PROJECTION_TERMINAL}) is true), false)
      from conversation_item_observations observation
      ${OBSERVATION_ITEM_JOIN}
      where ${historicalObservationScope("artifact.session_id")}
    )
  end
`;

type HistoricalEmbeddingConfig = ReturnType<typeof currentEmbeddingConfig>;

const SOURCE_WRITE_FIELDS = `
  source.id, source.run_id, source.owner_user_id, source.state,
  source.artifact_id, source.ai_client,
  artifact.source_kind,
  artifact.source_adapter_version,
  artifact.external_session_id as source_session_id,
  artifact.source_fingerprint,
  artifact.session_id,
  artifact.live_start_offset as registration_frontier_offset,
  artifact.redacted_source_label,
  ${HISTORICAL_CURSOR_OFFSET} as historical_cursor_offset,
  coalesce(historical_cursor.source_line, artifact.journal_start_line)
    as historical_cursor_line,
  historical_cursor.last_verified_digest as historical_cursor_digest,
  source.failure_reason, source.detected_project
`;

const sourceSelect = (
  embedding: HistoricalEmbeddingConfig,
  liveProgress: boolean
): string => `
  ${SOURCE_WRITE_FIELDS},
  historical_cursor.parser_state as historical_cursor_parser_state,
  case
    when jsonb_typeof(historical_cursor.parser_state -> 'currentTurnId') = 'string'
     and length(historical_cursor.parser_state ->> 'currentTurnId') between 1 and 512
     and historical_cursor.parser_state ->> 'currentTurnId' !~ '[[:cntrl:]]'
    then historical_cursor.parser_state ->> 'currentTurnId'
    else null
  end as historical_cursor_current_turn_id,
  artifact.provider_cursor_offset,
  artifact.provider_cursor_line,
  artifact.current_source_length as source_size_bytes,
  artifact.source_modified_at,
  source.source_event_from, source.source_event_to,
  source.discovered_record_count, source.imported_record_count,
  source.skipped_record_count, source.malformed_record_count,
  source.raw_ingested_record_count,
  ${
    liveProgress
      ? `
    progress.projected_count as projected_record_count,
    progress.projection_complete,
    progress.embedding_eligible_count as embedding_eligible_event_count,
    progress.embedded_count as embedded_event_count,
    progress.embedding_eligible_tokens as embedding_eligible_estimated_token_count,
    progress.embedded_tokens as embedded_measured_token_count,
    progress.pending_embedding_estimated_tokens as pending_embedding_estimated_token_count,
    progress.oldest_embedded_source_time, progress.newest_embedded_source_time,
    progress.lcm_eligible_count as lcm_eligible_event_count,
    progress.lcm_completed_count as lcm_completed_event_count
  `
      : `
    source.projected_record_count,
    (${sourceProjectionComplete("source.projected_record_count")}) as projection_complete,
    source.embedding_eligible_event_count, source.embedded_event_count,
    source.embedding_eligible_estimated_token_count,
    source.embedded_measured_token_count,
    source.pending_embedding_estimated_token_count,
    source.oldest_embedded_source_time, source.newest_embedded_source_time,
    source.lcm_eligible_event_count, source.lcm_completed_event_count
  `
  },
  coalesce(embedding_position.queue_ahead_estimated_tokens, 0)
    as queue_ahead_estimated_token_count,
  (select sum(profile.measured_tokens_per_second)
     from embedding_capacity_profiles profile
    where profile.state = 'usable'
      and profile.invalidated_at is null
      and profile.updated_at >= now() - make_interval(secs => ${EMBEDDING_CAPACITY_PROFILE_STALE_AFTER_SECONDS})
      and profile.capacity_contract_revision = '${EMBEDDING_CAPACITY_CONTRACT_REVISION}'
      and profile.model_key = '${embedding.model}'
      and profile.embedding_dimensions = ${embedding.dimensions})
    as capacity_tokens_per_second,
  (select case
      when count(*) = 0 then null
      when bool_and(profile.calibration_mode = 'refined') then 'refined'
      else 'quick'
    end
     from embedding_capacity_profiles profile
    where profile.state = 'usable'
      and profile.invalidated_at is null
      and profile.updated_at >= now() - make_interval(secs => ${EMBEDDING_CAPACITY_PROFILE_STALE_AFTER_SECONDS})
      and profile.capacity_contract_revision = '${EMBEDDING_CAPACITY_CONTRACT_REVISION}'
      and profile.model_key = '${embedding.model}'
      and profile.embedding_dimensions = ${embedding.dimensions})
    as capacity_calibration_mode,
  source.retry_count, source.next_retry_at,
  source.discovered_at, source.eligible_at,
  source.queued_at, source.import_started_at, source.paused_at,
  source.skipped_at, source.completed_at, source.failed_at,
  source.last_observed_at, source.created_at, source.updated_at
`;

const SOURCE_SCOPE_JOINS = `
  from historical_import_sources source
  join conversation_source_artifacts artifact
    on artifact.id = source.artifact_id
   and artifact.owner_user_id = source.owner_user_id
  left join conversation_source_consumer_cursors historical_cursor
    on historical_cursor.artifact_id = artifact.id
   and historical_cursor.consumer_kind = 'canonical_historical'
`;

// Completeness depends on the event or summary, while queue position depends
// on the source session. Find pending embeddings once per status statement.
const EMBEDDING_QUEUE_CTES = `
  with pending_embedding_events as materialized (
      select event.session_id,
        greatest(coalesce(event.token_count, 0), 0)::bigint as tokens,
        coalesce(event.source_event_time, event.captured_at) as activity_at,
        (processing.work_class = 'historical_import_backfill') is true as historical
      from memory_events event
      left join conversation_projection_processing_outbox processing
        on processing.event_id = event.id
      left join (
        select embedding.memory_event_id, embedding.source_hash,
          count(*) = max(embedding.source_chunk_count)
            and count(distinct embedding.source_chunk_index) = max(embedding.source_chunk_count)
            and min(embedding.source_chunk_index) = 0
            and max(embedding.source_chunk_index) = max(embedding.source_chunk_count) - 1 as complete
        from memory_embeddings embedding
        where embedding.memory_event_id is not null
          and embedding.invalidated_at is null
          and embedding.personal_deleted_at is null
        group by embedding.memory_event_id, embedding.source_hash
      ) coverage on coverage.memory_event_id = event.id and coverage.source_hash = event.source_hash
      where event.session_id is not null
        and event.invalidated_at is null
        and event.personal_deleted_at is null
        and event.include_in_embedding
        and coverage.complete is not true
  ), pending_summary_tokens as materialized (
      select coalesce(sum(greatest(coalesce(node.summary_token_estimate,
                                      node.source_token_estimate, 0), 0)), 0)::bigint as tokens
      from memory_nodes node
      where node.invalidated_at is null
        and node.personal_deleted_at is null
        and length(btrim(coalesce(node.summary_text, ''))) > 0
        and not exists (
          select 1
          from memory_embeddings embedding
          where embedding.memory_node_id = node.id
            and embedding.invalidated_at is null
            and embedding.personal_deleted_at is null
            and embedding.source_hash = node.source_hash
          group by embedding.memory_node_id, embedding.source_hash
          having count(*) = max(embedding.source_chunk_count)
            and count(distinct embedding.source_chunk_index) =
              max(embedding.source_chunk_count)
            and min(embedding.source_chunk_index) = 0
            and max(embedding.source_chunk_index) =
              max(embedding.source_chunk_count) - 1
        )
  )
`;

const SOURCE_QUEUE_POSITION_JOIN = `
  left join lateral (
    select (coalesce(sum(pending.tokens), 0) + (select tokens from pending_summary_tokens))::bigint
      as queue_ahead_estimated_tokens
    from pending_embedding_events pending
    where pending.session_id <> artifact.session_id
      and (not pending.historical or pending.activity_at > (
        select min(source_event.activity_at)
        from pending_embedding_events source_event
        where source_event.session_id = artifact.session_id
      ))
  ) embedding_position on true
`;

const iso = (value: Date | null): string | null => value?.toISOString() ?? null;

const mapRun = (row: RunRow): HistoricalImportRunRecord => ({
  id: row.id,
  ownerUserId: row.owner_user_id,
  state: row.state,
  sourceCount: row.source_count,
  completedSourceCount: row.completed_source_count,
  failedSourceCount: row.failed_source_count,
  skippedSourceCount: row.skipped_source_count,
  discoveredRecordCount: row.discovered_record_count,
  importedRecordCount: row.imported_record_count,
  skippedRecordCount: row.skipped_record_count,
  scannedByteCount: Number(row.scanned_byte_count),
  retryCount: row.retry_count,
  failureReason: row.failure_reason,
  nextRetryAt: iso(row.next_retry_at),
  discoveredAt: row.discovered_at.toISOString(),
  eligibleAt: iso(row.eligible_at),
  queuedAt: iso(row.queued_at),
  importStartedAt: iso(row.import_started_at),
  pausedAt: iso(row.paused_at),
  skippedAt: iso(row.skipped_at),
  completedAt: iso(row.completed_at),
  failedAt: iso(row.failed_at),
  lastAttemptAt: iso(row.last_attempt_at),
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString()
});

type SourceWriteRow = Pick<
  SourceRow,
  | "id"
  | "run_id"
  | "owner_user_id"
  | "state"
  | "artifact_id"
  | "ai_client"
  | "source_kind"
  | "source_adapter_version"
  | "source_session_id"
  | "source_fingerprint"
  | "session_id"
  | "registration_frontier_offset"
  | "redacted_source_label"
  | "historical_cursor_offset"
  | "historical_cursor_line"
  | "historical_cursor_digest"
  | "failure_reason"
  | "detected_project"
>;

const mapSourceForWrite = (row: SourceWriteRow) => {
  const cursorOffset = Number(row.historical_cursor_offset);
  const frontier = Number(row.registration_frontier_offset);
  return {
    id: row.id,
    runId: row.run_id,
    ownerUserId: row.owner_user_id,
    state: row.state,
    artifactId: row.artifact_id,
    aiClient: row.ai_client,
    sourceKind: row.source_kind,
    sourceAdapterVersion: row.source_adapter_version,
    sourceSessionId: row.source_session_id,
    sourceFingerprint: row.source_fingerprint,
    sessionId: row.session_id,
    registrationFrontierOffset: frontier,
    redactedSourceLabel: row.redacted_source_label,
    historicalCursorOffset: cursorOffset,
    historicalCursorLine: row.historical_cursor_line,
    historicalCursorDigest: row.historical_cursor_digest,
    rawIngested: cursorOffset >= frontier,
    failureReason: row.failure_reason,
    detectedProject: row.detected_project
  };
};

type SourceForWrite = ReturnType<typeof mapSourceForWrite>;

const mapSource = (row: SourceRow): HistoricalImportSourceRecord => {
  const source = mapSourceForWrite(row);
  const projected = source.rawIngested && row.projection_complete;
  const fullyEmbedded =
    row.embedding_eligible_event_count === row.embedded_event_count;
  const pendingEstimatedTokens = Number(
    row.pending_embedding_estimated_token_count
  );
  const queueAheadEstimatedTokens = Number(
    row.queue_ahead_estimated_token_count
  );
  const capacityRate =
    row.capacity_tokens_per_second ?? CONSERVATIVE_EMBEDDING_TOKENS_PER_SECOND;
  const estimatedCompletionTokens =
    pendingEstimatedTokens > 0
      ? pendingEstimatedTokens + queueAheadEstimatedTokens
      : 0;
  const embeddingEtaLowerSeconds =
    capacityRate && capacityRate > 0
      ? Math.ceil(estimatedCompletionTokens / capacityRate)
      : null;
  const embeddingEtaUpperSeconds =
    capacityRate && capacityRate > 0
      ? Math.ceil(estimatedCompletionTokens / (capacityRate * 0.6))
      : null;
  return {
    ...source,
    historicalCursorParserState: row.historical_cursor_parser_state ?? {},
    ...(row.historical_cursor_current_turn_id
      ? {
          historicalCursorCurrentTurnId: row.historical_cursor_current_turn_id
        }
      : {}),
    providerCursorOffset: Number(row.provider_cursor_offset),
    providerCursorLine: row.provider_cursor_line,
    sourceSizeBytes: Number(row.source_size_bytes),
    sourceModifiedAt: iso(row.source_modified_at),
    sourceEventFrom: iso(row.source_event_from),
    sourceEventTo: iso(row.source_event_to),
    discoveredRecordCount: row.discovered_record_count,
    importedRecordCount: row.imported_record_count,
    skippedRecordCount: row.skipped_record_count,
    malformedRecordCount: row.malformed_record_count,
    rawIngestedRecordCount: row.raw_ingested_record_count,
    projectedRecordCount: row.projected_record_count,
    embeddingEligibleEventCount: row.embedding_eligible_event_count,
    embeddedEventCount: row.embedded_event_count,
    embeddingEligibleEstimatedTokenCount: Number(
      row.embedding_eligible_estimated_token_count
    ),
    embeddedMeasuredTokenCount: Number(row.embedded_measured_token_count),
    pendingEmbeddingEstimatedTokenCount: pendingEstimatedTokens,
    embeddingQueueAheadEstimatedTokenCount: queueAheadEstimatedTokens,
    embeddingEtaLowerSeconds,
    embeddingEtaUpperSeconds,
    embeddingEtaConfidence:
      row.capacity_calibration_mode === "refined"
        ? "medium"
        : row.capacity_calibration_mode === "quick"
          ? "low"
          : "conservative",
    oldestEmbeddedSourceTime: iso(row.oldest_embedded_source_time),
    newestEmbeddedSourceTime: iso(row.newest_embedded_source_time),
    lcmEligibleEventCount: row.lcm_eligible_event_count,
    lcmCompletedEventCount: row.lcm_completed_event_count,
    projected,
    partiallyEmbedded:
      row.embedded_event_count > 0 &&
      row.embedded_event_count < row.embedding_eligible_event_count,
    fullyEmbedded,
    semanticReady: projected && fullyEmbedded,
    lcmComplete: row.lcm_eligible_event_count === row.lcm_completed_event_count,
    retryCount: row.retry_count,
    nextRetryAt: iso(row.next_retry_at),
    discoveredAt: row.discovered_at.toISOString(),
    eligibleAt: iso(row.eligible_at),
    queuedAt: iso(row.queued_at),
    importStartedAt: iso(row.import_started_at),
    pausedAt: iso(row.paused_at),
    skippedAt: iso(row.skipped_at),
    completedAt: iso(row.completed_at),
    failedAt: iso(row.failed_at),
    lastObservedAt: iso(row.last_observed_at),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
};

const allowedTransitions: Record<
  HistoricalImportState,
  HistoricalImportState[]
> = {
  discovered: ["eligible", "paused", "skipped", "failed"],
  eligible: ["queued", "paused", "skipped", "failed"],
  queued: ["importing", "paused", "skipped", "failed"],
  importing: ["paused", "completed", "failed"],
  paused: ["eligible", "queued", "importing", "skipped", "failed"],
  skipped: ["eligible"],
  completed: [],
  failed: ["queued", "skipped"]
};

export const validateHistoricalImportTransition = (
  from: HistoricalImportState,
  to: HistoricalImportState
): void => {
  if (!allowedTransitions[from].includes(to)) {
    throw Object.assign(
      new Error(`Invalid historical import transition: ${from} -> ${to}`),
      { statusCode: 409, code: "historical_import_transition_invalid" }
    );
  }
};

const validateTransitionFailure = (input: {
  state: HistoricalImportState;
  failureReason?: string | null;
}): void => {
  if (input.state === "failed" && !input.failureReason?.trim()) {
    throw Object.assign(
      new Error("Failed import state requires failure reason"),
      { statusCode: 400 }
    );
  }
  if (
    input.failureReason &&
    !/^[a-z0-9_.:-]{1,128}$/.test(input.failureReason)
  ) {
    throw Object.assign(
      new Error("Import failure reason must be a safe code"),
      { statusCode: 400 }
    );
  }
};

const withTransaction = async <T>(
  pool: pg.Pool,
  operation: (client: pg.PoolClient) => Promise<T>
): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await operation(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
};

const lockImportOwner = (client: pg.PoolClient, ownerUserId: string) =>
  client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `historical-import-owner:${ownerUserId}`
  ]);

const lockCapturePolicy = (client: pg.PoolClient, ownerUserId: string) =>
  client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `capture-policy-owner:${ownerUserId}`
  ]);

const sourceQuery = async (
  client: pg.Pool | pg.PoolClient,
  ownerUserId: string,
  predicate: string,
  values: unknown[],
  // Mutation paths use persisted counters; only status reads need live progress.
  liveProgress = false
): Promise<HistoricalImportSourceRecord | null> => {
  const embedding = currentEmbeddingConfig();
  const result = await client.query<SourceRow>(
    `${EMBEDDING_QUEUE_CTES}
      select ${sourceSelect(embedding, liveProgress)} ${SOURCE_SCOPE_JOINS}
      ${liveProgress ? sourceProgressJoin(embedding) : ""}
      ${SOURCE_QUEUE_POSITION_JOIN}
      where source.owner_user_id = $1 and ${predicate}
      limit 1`,
    liveProgress
      ? [ownerUserId, ...values, ...progressEmbeddingParameters(embedding)]
      : [ownerUserId, ...values]
  );
  return result.rows[0] ? mapSource(result.rows[0]) : null;
};

const requireSourceForUpdate = async (
  client: pg.PoolClient,
  actor: ActorContext,
  sourceId: string
): Promise<SourceForWrite> => {
  await client.query(
    `select id from historical_import_sources
      where owner_user_id = $1 and id = $2 for update`,
    [actor.userId, sourceId]
  );
  // Read the cursor after acquiring the lock. Only returned status needs an ETA.
  const {
    rows: [source]
  } = await client.query<SourceWriteRow>(
    `select ${SOURCE_WRITE_FIELDS} ${SOURCE_SCOPE_JOINS}
     where source.owner_user_id = $1 and source.id = $2`,
    [actor.userId, sourceId]
  );
  if (!source) {
    throw Object.assign(new Error("Historical import source not found"), {
      statusCode: 404
    });
  }
  return mapSourceForWrite(source);
};

const getRun = async (
  pool: pg.Pool,
  actor: ActorContext,
  runId: string
): Promise<HistoricalImportRunRecord | null> => {
  const result = await pool.query<RunRow>(
    "select * from historical_import_runs where id = $2 and owner_user_id = $1",
    [actor.userId, runId]
  );
  return result.rows[0] ? mapRun(result.rows[0]) : null;
};

const refreshRunCounters = async (
  client: pg.Pool | pg.PoolClient,
  ownerUserId: string,
  runId: string
): Promise<void> => {
  await client.query(
    `update historical_import_runs run set
       source_count = stats.source_count,
       completed_source_count = stats.completed_source_count,
       failed_source_count = stats.failed_source_count,
       skipped_source_count = stats.skipped_source_count,
       discovered_record_count = stats.discovered_record_count,
       imported_record_count = stats.imported_record_count,
       skipped_record_count = stats.skipped_record_count,
       scanned_byte_count = stats.scanned_byte_count,
       updated_at = now()
     from (
       select count(*)::int as source_count,
         count(*) filter (where source.state = 'completed')::int
           as completed_source_count,
         count(*) filter (where source.state = 'failed')::int
           as failed_source_count,
         count(*) filter (where source.state = 'skipped')::int
           as skipped_source_count,
         coalesce(sum(source.discovered_record_count), 0)::int
           as discovered_record_count,
         coalesce(sum(source.imported_record_count), 0)::int
           as imported_record_count,
         coalesce(sum(source.skipped_record_count), 0)::int
           as skipped_record_count,
         coalesce(sum(
           greatest(
             coalesce(cursor.source_offset, artifact.journal_start_offset)
               - artifact.journal_start_offset,
             0
           )
         ), 0)::bigint as scanned_byte_count
       from historical_import_sources source
       join conversation_source_artifacts artifact
         on artifact.id = source.artifact_id
        and artifact.owner_user_id = source.owner_user_id
       left join conversation_source_consumer_cursors cursor
         on cursor.artifact_id = artifact.id
        and cursor.consumer_kind = 'canonical_historical'
       where source.run_id = $2 and source.owner_user_id = $1
     ) stats
     where run.id = $2 and run.owner_user_id = $1`,
    [ownerUserId, runId]
  );
};

const progressEmbeddingParameters = (embedding: HistoricalEmbeddingConfig) =>
  [embedding.model, embedding.dimensions, embedding.version] as const;

// Status reads and worker refreshes use the same live progress calculation.
const sourceProgressJoin = (embedding: HistoricalEmbeddingConfig) => `
  cross join lateral (
     with source_scope as (
       select source.id, source.owner_user_id, artifact.session_id
     ), source_observations as (
       select observation.conversation_item_id,
         (${OBSERVATION_PROJECTION_TERMINAL}) as projection_terminal
       from source_scope source
       join conversation_item_observations observation
         on ${historicalObservationScope("source.session_id")}
        and ${SOURCE_OBSERVATION_MATCH}
       ${OBSERVATION_ITEM_JOIN}
     ), session_history_events as (
       select distinct event_source.memory_event_id
       from source_scope source
       join conversation_item_observations observation
         on ${historicalObservationScope("source.session_id")}
       join memory_event_sources event_source using (conversation_item_id)
     ), progress as materialized (
       select scope.id,
         (select count(*)::int from source_observations
          where projection_terminal) as projected_count,
         (select count(*)::int
          from memory_events event
          where event.session_id = scope.session_id
            and event.invalidated_at is null
            and event.personal_deleted_at is null
            and event.include_in_embedding
            and event.id in (select memory_event_id from session_history_events)
         ) as embedding_eligible_count,
         (select coalesce(sum(greatest(coalesce(event.token_count, 0), 0)), 0)::bigint
          from memory_events event
          where event.session_id = scope.session_id
            and event.invalidated_at is null
            and event.personal_deleted_at is null
            and event.include_in_embedding
            and event.id in (select memory_event_id from session_history_events)
         ) as embedding_eligible_tokens,
         (select count(*)::int
          from memory_events event
          where event.session_id = scope.session_id
            and event.invalidated_at is null
            and event.personal_deleted_at is null
            and event.include_in_embedding
            and event.id in (select memory_event_id from session_history_events)
            and exists (
              select 1
              from memory_embeddings embedding
              join ${embedding.table} vector
                on vector.memory_embedding_id = embedding.id
              where embedding.memory_event_id = event.id
                and embedding.invalidated_at is null
                and embedding.personal_deleted_at is null
                and embedding.embedding_model = $3
                and embedding.embedding_dimensions = $4
                and embedding.embedding_version = $5
                and embedding.source_hash = event.source_hash
              group by embedding.memory_event_id, embedding.source_hash
              having count(*) = max(embedding.source_chunk_count)
                and count(distinct embedding.source_chunk_index) =
                  max(embedding.source_chunk_count)
                and min(embedding.source_chunk_index) = 0
                and max(embedding.source_chunk_index) =
                  max(embedding.source_chunk_count) - 1
            )) as embedded_count,
         (select coalesce(sum(complete.measured_tokens), 0)::bigint
          from memory_events event
          join lateral (
            select sum(embedding.input_token_count)::bigint as measured_tokens
            from memory_embeddings embedding
            join ${embedding.table} vector on vector.memory_embedding_id = embedding.id
            where embedding.memory_event_id = event.id
              and embedding.invalidated_at is null
              and embedding.personal_deleted_at is null
              and embedding.embedding_model = $3
              and embedding.embedding_dimensions = $4
              and embedding.embedding_version = $5
              and embedding.source_hash = event.source_hash
            group by embedding.memory_event_id, embedding.source_hash
            having count(*) = max(embedding.source_chunk_count)
              and count(distinct embedding.source_chunk_index) = max(embedding.source_chunk_count)
              and min(embedding.source_chunk_index) = 0
              and max(embedding.source_chunk_index) = max(embedding.source_chunk_count) - 1
          ) complete on true
          where event.session_id = scope.session_id
            and event.invalidated_at is null
            and event.personal_deleted_at is null
            and event.include_in_embedding
            and event.id in (select memory_event_id from session_history_events)
         ) as embedded_tokens,
         (select coalesce(sum(greatest(coalesce(event.token_count, 0), 0)), 0)::bigint
          from memory_events event
          where event.session_id = scope.session_id
            and event.invalidated_at is null
            and event.personal_deleted_at is null
            and event.include_in_embedding
            and event.id in (select memory_event_id from session_history_events)
            and not exists (
              select 1
              from memory_embeddings embedding
              join ${embedding.table} vector
                on vector.memory_embedding_id = embedding.id
              where embedding.memory_event_id = event.id
                and embedding.invalidated_at is null
                and embedding.personal_deleted_at is null
                and embedding.embedding_model = $3
                and embedding.embedding_dimensions = $4
                and embedding.embedding_version = $5
                and embedding.source_hash = event.source_hash
              group by embedding.memory_event_id, embedding.source_hash
              having count(*) = max(embedding.source_chunk_count)
                and count(distinct embedding.source_chunk_index) =
                  max(embedding.source_chunk_count)
                and min(embedding.source_chunk_index) = 0
                and max(embedding.source_chunk_index) =
                  max(embedding.source_chunk_count) - 1
            )) as pending_embedding_estimated_tokens,
         (select min(event.source_event_time)
          from memory_events event
          where event.session_id = scope.session_id
            and event.invalidated_at is null
            and event.personal_deleted_at is null
            and event.include_in_embedding
            and event.id in (select memory_event_id from session_history_events)
            and exists (
              select 1
              from memory_embeddings embedding
              join ${embedding.table} vector
                on vector.memory_embedding_id = embedding.id
              where embedding.memory_event_id = event.id
                and embedding.invalidated_at is null
                and embedding.personal_deleted_at is null
                and embedding.embedding_model = $3
                and embedding.embedding_dimensions = $4
                and embedding.embedding_version = $5
                and embedding.source_hash = event.source_hash
              group by embedding.memory_event_id, embedding.source_hash
              having count(*) = max(embedding.source_chunk_count)
                and count(distinct embedding.source_chunk_index) =
                  max(embedding.source_chunk_count)
                and min(embedding.source_chunk_index) = 0
                and max(embedding.source_chunk_index) =
                  max(embedding.source_chunk_count) - 1
            )) as oldest_embedded_source_time,
         (select max(event.source_event_time)
          from memory_events event
          where event.session_id = scope.session_id
            and event.invalidated_at is null
            and event.personal_deleted_at is null
            and event.include_in_embedding
            and event.id in (select memory_event_id from session_history_events)
            and exists (
              select 1
              from memory_embeddings embedding
              join ${embedding.table} vector
                on vector.memory_embedding_id = embedding.id
              where embedding.memory_event_id = event.id
                and embedding.invalidated_at is null
                and embedding.personal_deleted_at is null
                and embedding.embedding_model = $3
                and embedding.embedding_dimensions = $4
                and embedding.embedding_version = $5
                and embedding.source_hash = event.source_hash
              group by embedding.memory_event_id, embedding.source_hash
              having count(*) = max(embedding.source_chunk_count)
                and count(distinct embedding.source_chunk_index) =
                  max(embedding.source_chunk_count)
                and min(embedding.source_chunk_index) = 0
                and max(embedding.source_chunk_index) =
                  max(embedding.source_chunk_count) - 1
            )) as newest_embedded_source_time,
         (select count(*)::int
          from memory_events event
          where event.session_id = scope.session_id
            and event.invalidated_at is null
            and event.include_in_lcm
            and event.id in (select memory_event_id from session_history_events)
         ) as lcm_eligible_count,
         (select count(distinct event.id)::int
          from memory_events event
          join memory_node_sources node_source
            on node_source.memory_event_id = event.id
          join memory_nodes node
            on node.id = node_source.memory_node_id
           and node.invalidated_at is null
           and node.summary_model is not null
          where event.session_id = scope.session_id
            and event.invalidated_at is null
            and event.include_in_lcm
            and event.id in (select memory_event_id from session_history_events)
         ) as lcm_completed_count
       from source_scope scope
     )
     select progress.*,
       (${sourceProjectionComplete("progress.projected_count")}) as projection_complete
     from progress
  ) progress
`;

const refreshSourceProgress = async (
  client: pg.Pool | pg.PoolClient,
  ownerUserId: string,
  sourceId: string
) => {
  const embedding = currentEmbeddingConfig();
  const result = await client.query<{
    importing: boolean;
    projected: boolean;
    fully_embedded: boolean;
    lcm_complete: boolean;
    lcm_pending: boolean;
  }>(
    `with progress as materialized (
       select progress.* ${SOURCE_SCOPE_JOINS}
       ${sourceProgressJoin(embedding)}
       where source.id = $2 and source.owner_user_id = $1
     ), updated as (
     update historical_import_sources source set
       projected_record_count = progress.projected_count,
       embedding_eligible_event_count = progress.embedding_eligible_count,
       embedded_event_count = progress.embedded_count,
       embedding_eligible_estimated_token_count = progress.embedding_eligible_tokens,
       embedded_measured_token_count = progress.embedded_tokens,
       pending_embedding_estimated_token_count =
         progress.pending_embedding_estimated_tokens,
       oldest_embedded_source_time = progress.oldest_embedded_source_time,
       newest_embedded_source_time = progress.newest_embedded_source_time,
       lcm_eligible_event_count = progress.lcm_eligible_count,
       lcm_completed_event_count = progress.lcm_completed_count
     from progress where source.id = progress.id
       and ROW(
         source.projected_record_count,
         source.embedding_eligible_event_count,
         source.embedded_event_count,
         source.embedding_eligible_estimated_token_count,
         source.embedded_measured_token_count,
         source.pending_embedding_estimated_token_count,
         source.oldest_embedded_source_time,
         source.newest_embedded_source_time,
         source.lcm_eligible_event_count,
         source.lcm_completed_event_count
       ) is distinct from ROW(
         progress.projected_count,
         progress.embedding_eligible_count,
         progress.embedded_count,
         progress.embedding_eligible_tokens,
         progress.embedded_tokens,
         progress.pending_embedding_estimated_tokens,
         progress.oldest_embedded_source_time,
         progress.newest_embedded_source_time,
         progress.lcm_eligible_count,
         progress.lcm_completed_count
       )
     returning source.id
     )
     select source.state = 'importing' as importing,
       progress.projection_complete as projected,
       progress.embedded_count = progress.embedding_eligible_count as fully_embedded,
       progress.lcm_completed_count = progress.lcm_eligible_count as lcm_complete,
       progress.lcm_completed_count < progress.lcm_eligible_count as lcm_pending
     from progress join historical_import_sources source on source.id = progress.id`,
    [ownerUserId, sourceId, ...progressEmbeddingParameters(embedding)]
  );
  return result.rows[0];
};

const projectPolicyId = (source: SourceForWrite): string | undefined => {
  for (const key of ["projectId", "path", "cwd"] as const) {
    const value = source.detectedProject[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
};

const requireImportPolicy = async (
  client: pg.PoolClient,
  actor: ActorContext,
  source: SourceForWrite
): Promise<EffectiveCapturePolicy> => {
  const policy = await createSettingsRepository(
    createDb(client as unknown as pg.Pool)
  ).getEffectiveCapturePolicy(actor, {
    projectId: projectPolicyId(source),
    threadId: source.sourceSessionId,
    ...(findAntigravitySourceAdapter(source.sourceKind)
      ? { sessionId: source.sessionId, requireUniformProjectCapture: true }
      : {})
  });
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
  return policy;
};

const requireWritableRun = async (
  client: pg.PoolClient,
  actor: ActorContext,
  runId: string
): Promise<void> => {
  const result = await client.query(
    `select id from historical_import_runs
      where owner_user_id = $1 and id = $2
        and state in ('queued', 'importing', 'paused')
      for update`,
    [actor.userId, runId]
  );
  if (result.rowCount === 0) {
    throw Object.assign(new Error("Historical import run is not writable"), {
      statusCode: 409,
      code: "historical_import_run_not_writable"
    });
  }
};

const importedItem = (
  item: HistoricalImportBatchWriteInput["items"][number],
  source: SourceForWrite,
  observedAt: string
) => ({
  ...item,
  visibility: "personal" as const,
  sessionId: source.sessionId,
  turnId: undefined,
  sourceKind: source.sourceKind,
  sourceAdapterVersion: source.sourceAdapterVersion,
  sourceTransport: "historical_import" as const,
  externalSessionId: source.sourceSessionId,
  externalThreadId: source.sourceSessionId,
  importObservedAt: observedAt,
  sourceFingerprint: source.sourceFingerprint,
  projectionStatus: item.projectionStatus ?? ("pending" as const),
  projectionVersion: item.projectionVersion ?? source.sourceAdapterVersion,
  metadata: {
    ...(item.metadata ?? {}),
    historicalImportRunId: source.runId,
    historicalImportSourceId: source.id,
    conversationSourceArtifactId: source.artifactId
  }
});

const batchSourceEventRange = (
  input: HistoricalImportBatchWriteInput
): { sourceEventFrom: string | null; sourceEventTo: string | null } => {
  const eventTimes = [
    input.sourceEventFrom,
    input.sourceEventTo,
    ...input.items.map((item) => item.eventTime)
  ].filter((value): value is string => Boolean(value));
  if (eventTimes.length === 0) {
    return { sourceEventFrom: null, sourceEventTo: null };
  }
  const ordered = [...eventTimes].sort(
    (left, right) => Date.parse(left) - Date.parse(right)
  );
  return {
    sourceEventFrom: ordered[0]!,
    sourceEventTo: ordered.at(-1)!
  };
};

const historicalCursor = async (
  client: pg.PoolClient,
  source: SourceForWrite
): Promise<{
  sourceOffset: number;
  sourceLine: number;
  lastVerifiedDigest: string | null;
}> => {
  const result = await client.query<{
    source_offset: string | number;
    source_line: number;
    last_verified_digest: string | null;
  }>(
    `select source_offset, source_line, last_verified_digest
       from conversation_source_consumer_cursors
      where artifact_id = $1 and consumer_kind = 'canonical_historical'
      for update`,
    [source.artifactId]
  );
  return result.rows[0]
    ? {
        sourceOffset: Number(result.rows[0].source_offset),
        sourceLine: result.rows[0].source_line,
        lastVerifiedDigest: result.rows[0].last_verified_digest
      }
    : {
        sourceOffset: source.historicalCursorOffset,
        sourceLine: source.historicalCursorLine,
        lastVerifiedDigest: source.historicalCursorDigest
      };
};

const validateBatchBoundary = async (
  client: pg.PoolClient,
  source: SourceForWrite,
  input: HistoricalImportBatchWriteInput
): Promise<"advance" | "replay"> => {
  const cursor = await historicalCursor(client, source);
  if (
    cursor.sourceOffset === input.sourceOffset &&
    cursor.lastVerifiedDigest === input.lastVerifiedDigest &&
    input.sourceOffset > input.expectedSourceOffset
  ) {
    return "replay";
  }
  if (
    cursor.sourceOffset !== input.expectedSourceOffset ||
    input.sourceOffset <= input.expectedSourceOffset ||
    input.sourceOffset > source.registrationFrontierOffset
  ) {
    throw Object.assign(new Error("Historical import cursor conflict"), {
      statusCode: 409,
      code: "historical_import_cursor_conflict"
    });
  }
  const segment = await client.query<{
    source_start_offset: string | number;
    source_end_offset: string | number;
    plaintext_digest: string;
  }>(
    `select source_start_offset, source_end_offset, plaintext_digest
       from conversation_source_segments
      where artifact_id = $1 and segment_index = $2
      limit 1`,
    [source.artifactId, input.segmentIndex]
  );
  const row = segment.rows[0];
  if (
    !row ||
    Number(row.source_start_offset) >= input.sourceOffset ||
    Number(row.source_end_offset) < input.sourceOffset ||
    row.plaintext_digest !== input.lastVerifiedDigest
  ) {
    throw Object.assign(
      new Error("Historical import segment verification failed"),
      { statusCode: 409, code: "historical_import_segment_verification_failed" }
    );
  }
  return "advance";
};

const createRunRecord = async (
  pool: pg.Pool,
  actor: ActorContext
): Promise<HistoricalImportRunRecord> => {
  const result = await pool.query<RunRow>(
    "insert into historical_import_runs (owner_user_id) values ($1) returning *",
    [actor.userId]
  );
  return mapRun(result.rows[0]!);
};

const createSourceRecord = (
  pool: pg.Pool,
  actor: ActorContext,
  input: CreateHistoricalImportSourceInput
): Promise<HistoricalImportSourceRecord | null> =>
  withTransaction(pool, async (client) => {
    await lockImportOwner(client, actor.userId);
    const result = await client.query<{ id: string }>(
      `insert into historical_import_sources (
         run_id, owner_user_id, artifact_id, ai_client,
         source_event_from, source_event_to, discovered_record_count,
         detected_project, last_observed_at
       )
       select run.id, run.owner_user_id, artifact.id, $4, $5, $6, $7, $8, now()
       from historical_import_runs run
       join conversation_source_artifacts artifact
         on artifact.id = $3
        and artifact.owner_user_id = run.owner_user_id
        and artifact.lifecycle = 'active'
        and (($4 = 'codex' and artifact.source_kind = 'codex')
          or ($4 = 'claude' and artifact.source_kind = 'claude-code')
          or ($4 = 'pi' and artifact.source_kind = 'pi')
          or ($4 = 'antigravity' and artifact.source_kind = 'antigravity')
          or ($4 = 'antigravity-app' and artifact.source_kind = 'antigravity-app'))
       where run.id = $2 and run.owner_user_id = $1
         and run.state in ('discovered', 'eligible', 'queued', 'importing', 'paused')
       on conflict (owner_user_id, artifact_id)
       do update set
         ai_client = excluded.ai_client,
         last_observed_at = now(),
         updated_at = now()
       where historical_import_sources.run_id = excluded.run_id
       returning id`,
      [
        actor.userId,
        input.runId,
        input.artifactId,
        input.aiClient,
        input.sourceEventFrom ?? null,
        input.sourceEventTo ?? null,
        input.discoveredRecordCount ?? 0,
        input.detectedProject ?? {}
      ]
    );
    const id = result.rows[0]?.id;
    if (!id) return null;
    const source = await sourceQuery(client, actor.userId, "source.id = $2", [
      id
    ]);
    if (source) {
      await refreshRunCounters(client, actor.userId, source.runId);
    }
    return source;
  });

const transitionTimestampSql = `
  eligible_at = case when $4 = 'eligible' then now() else eligible_at end,
  queued_at = case when $4 = 'queued' then now() else queued_at end,
  import_started_at = case
    when $4 = 'importing' then coalesce(import_started_at, now())
    else import_started_at
  end,
  paused_at = case when $4 = 'paused' then now() else paused_at end,
  skipped_at = case when $4 = 'skipped' then now() else skipped_at end,
  completed_at = case when $4 = 'completed' then now() else completed_at end,
  failed_at = case when $4 = 'failed' then now() else failed_at end
`;

const transitionRunRecord = (
  pool: pg.Pool,
  actor: ActorContext,
  input: TransitionHistoricalImportRunInput
): Promise<HistoricalImportRunRecord | null> => {
  validateHistoricalImportTransition(input.expectedState, input.state);
  validateTransitionFailure(input);
  return withTransaction(pool, async (client) => {
    await lockImportOwner(client, actor.userId);
    await refreshRunCounters(client, actor.userId, input.runId);
    const result = await client.query<RunRow>(
      `update historical_import_runs set
         state = $4::historical_import_state,
         failure_reason = $5,
         next_retry_at = $6,
         retry_count = retry_count +
           case when state = 'failed' and $4 = 'queued' then 1 else 0 end,
         last_attempt_at = case
           when $4 in ('queued', 'importing') then now()
           else last_attempt_at
         end,
         ${transitionTimestampSql},
         updated_at = now()
       where owner_user_id = $1 and id = $2 and state = $3
         and ($4::text <> 'completed' or (
           failed_source_count = 0
           and source_count = completed_source_count + skipped_source_count
         ))
       returning *`,
      [
        actor.userId,
        input.runId,
        input.expectedState,
        input.state,
        input.failureReason ?? null,
        input.nextRetryAt ?? null
      ]
    );
    return result.rows[0] ? mapRun(result.rows[0]) : null;
  });
};

const updateSourceState = async (
  client: pg.PoolClient,
  actor: ActorContext,
  input: TransitionHistoricalImportSourceInput
) => {
  const result = await client.query<{ id: string; run_id: string }>(
    `update historical_import_sources set
         state = $4::historical_import_state,
         failure_reason = $5,
         next_retry_at = $6,
         retry_count = retry_count +
           case when state = 'failed' and $4 = 'queued' then 1 else 0 end,
         ${transitionTimestampSql},
         updated_at = now()
       where owner_user_id = $1 and id = $2 and state = $3
       returning id, run_id`,
    [
      actor.userId,
      input.sourceId,
      input.expectedState,
      input.state,
      input.failureReason ?? null,
      input.nextRetryAt ?? null
    ]
  );
  const row = result.rows[0];
  if (row) await refreshRunCounters(client, actor.userId, row.run_id);
  return row ?? null;
};

const transitionSourceRecord = (
  pool: pg.Pool,
  actor: ActorContext,
  input: TransitionHistoricalImportSourceInput
): Promise<HistoricalImportSourceRecord | null> => {
  validateHistoricalImportTransition(input.expectedState, input.state);
  validateTransitionFailure(input);
  return withTransaction(pool, async (client) => {
    await lockImportOwner(client, actor.userId);
    // Projection and downstream counters must describe the same snapshot.
    const progress =
      input.state === "completed"
        ? await refreshSourceProgress(client, actor.userId, input.sourceId)
        : undefined;
    const source = await requireSourceForUpdate(client, actor, input.sourceId);
    if (
      input.state === "completed" &&
      (!source.rawIngested ||
        !progress?.projected ||
        !progress.fully_embedded ||
        !progress.lcm_complete)
    ) {
      return null;
    }
    const row = await updateSourceState(client, actor, input);
    if (!row) return null;
    if (
      input.expectedState === "skipped" &&
      input.state === "eligible" &&
      source.failureReason === HISTORICAL_RANGE_EXCLUDED
    ) {
      await client.query(
        `update historical_import_runs
            set state = 'importing', completed_at = null, updated_at = now()
          where owner_user_id = $1 and id = $2 and state = 'completed'`,
        [actor.userId, row.run_id]
      );
    }
    return sourceQuery(client, actor.userId, "source.id = $2", [row.id]);
  });
};

const ingestBatchRecord = <T>(
  pool: pg.Pool,
  actor: ActorContext,
  input: HistoricalImportBatchWriteInput,
  respond: (
    client: pg.PoolClient,
    result: Omit<HistoricalImportBatchWriteResult, "source">
  ) => Promise<T>
): Promise<T> =>
  withTransaction(pool, async (client) => {
    await lockCapturePolicy(client, actor.userId);
    await lockImportOwner(client, actor.userId);
    const source = await requireSourceForUpdate(client, actor, input.sourceId);
    const action = await validateBatchBoundary(client, source, input);
    const policy = await requireImportPolicy(client, actor, source);
    if (action === "replay") {
      return respond(client, { items: [], policy, replayed: true });
    }
    await requireWritableRun(client, actor, source.runId);
    if (!["queued", "importing"].includes(source.state)) {
      throw Object.assign(
        new Error("Historical import source is not writable"),
        {
          statusCode: 409,
          code: "historical_import_source_not_writable"
        }
      );
    }
    const observedAt = new Date().toISOString();
    const items = await createConversationItemRepository(
      client as unknown as pg.Pool,
      { transactionClient: client }
    ).createConversationItems(actor, {
      items: input.items.map((item) => importedItem(item, source, observedAt))
    });
    const cursorResult = await client.query(
      `insert into conversation_source_consumer_cursors (
         artifact_id, consumer_kind, segment_index, source_offset,
         source_line, last_verified_digest, parser_state
       ) values ($1, 'canonical_historical', $2, $3, $4, $5, $6)
       on conflict (artifact_id, consumer_kind)
       do update set
         segment_index = excluded.segment_index,
         source_offset = excluded.source_offset,
         source_line = excluded.source_line,
         last_verified_digest = excluded.last_verified_digest,
         parser_state = excluded.parser_state,
         failure_code = null,
         retry_count = 0,
         updated_at = now()
       where conversation_source_consumer_cursors.source_offset = $7
         and excluded.source_offset >
           conversation_source_consumer_cursors.source_offset
       returning artifact_id`,
      [
        source.artifactId,
        input.segmentIndex,
        input.sourceOffset,
        input.sourceLine,
        input.lastVerifiedDigest,
        safeHistoricalCursorParserState(input.parserState),
        input.expectedSourceOffset
      ]
    );
    if (cursorResult.rowCount !== 1) {
      throw Object.assign(new Error("Historical import cursor conflict"), {
        statusCode: 409,
        code: "historical_import_cursor_conflict"
      });
    }
    const range = batchSourceEventRange(input);
    await client.query(
      `update historical_import_sources set
         state = 'importing',
         imported_record_count = imported_record_count + $3,
         raw_ingested_record_count = raw_ingested_record_count + $3,
         skipped_record_count = skipped_record_count + $4,
         malformed_record_count = malformed_record_count + $5,
         source_event_from = case
           when $6::timestamptz is null then source_event_from
           when source_event_from is null then $6::timestamptz
           else least(source_event_from, $6::timestamptz)
         end,
         source_event_to = case
           when $7::timestamptz is null then source_event_to
           when source_event_to is null then $7::timestamptz
           else greatest(source_event_to, $7::timestamptz)
         end,
         import_started_at = coalesce(import_started_at, now()),
         last_observed_at = now(),
         updated_at = now()
       where owner_user_id = $1 and id = $2`,
      [
        actor.userId,
        source.id,
        input.items.length,
        input.skippedRecordCount ?? 0,
        input.malformedRecordCount ?? 0,
        range.sourceEventFrom,
        range.sourceEventTo
      ]
    );
    if (source.sessionId) {
      await wakeHistoricalImportForSessionProgress(client, actor.userId, {
        sessionId: source.sessionId
      });
    }
    await refreshRunCounters(client, actor.userId, source.runId);
    return respond(client, { items, policy, replayed: false });
  });

export const wakeHistoricalImportForSessionProgress = async (
  client: Pick<pg.PoolClient, "query">,
  ownerUserId: string,
  source: { sessionId: string } | { memoryEventId: string }
): Promise<void> => {
  // Send only a wakeup, and only after the caller's transaction commits.
  await client.query(
    `select pg_notify('koed_projection_work', 'history-session:' || artifact.session_id::text)
      from conversation_source_artifacts artifact
        join historical_import_sources source
          on source.artifact_id = artifact.id
         and source.owner_user_id = artifact.owner_user_id
        where artifact.owner_user_id = $1
          and artifact.session_id = coalesce($2::uuid, (
            select event.session_id from memory_events event
            where event.id = $3::uuid and event.owner_user_id = $1
          ))
          and source.state = 'importing'
        limit 1`,
    [
      ownerUserId,
      "sessionId" in source ? source.sessionId : null,
      "memoryEventId" in source ? source.memoryEventId : null
    ]
  );
};

const listSourcesNeedingLcmFinalization = async (
  pool: pg.Pool
): Promise<
  Array<{ sourceId: string; ownerUserId: string; sessionId: string }>
> => {
  const candidates = await pool.query<{
    id: string;
    session_id: string;
    owner_user_id: string;
  }>(
    `select source.id, source.owner_user_id, artifact.session_id
       from historical_import_sources source
       join conversation_source_artifacts artifact
         on artifact.id = source.artifact_id
       left join conversation_source_consumer_cursors cursor
         on cursor.artifact_id = artifact.id
        and cursor.consumer_kind = 'canonical_historical'
      where source.state = 'importing'
        and coalesce(cursor.source_offset, artifact.journal_start_offset)
          >= artifact.live_start_offset`
  );
  const eligible = await Promise.all(
    candidates.rows.map(async (source) => {
      const progress = await refreshSourceProgress(
        pool,
        source.owner_user_id,
        source.id
      );
      return progress?.importing &&
        progress.projected &&
        progress.fully_embedded &&
        progress.lcm_pending
        ? [
            {
              sourceId: source.id,
              ownerUserId: source.owner_user_id,
              sessionId: source.session_id
            }
          ]
        : [];
    })
  );
  return eligible.flat();
};

const reconcileHistoricalImportCompletion = async (
  pool: pg.Pool
): Promise<{ sourcesCompleted: number; runsCompleted: number }> => {
  const sourceCandidates = await pool.query<{
    id: string;
    owner_user_id: string;
  }>(
    `select id, owner_user_id
       from historical_import_sources
      where state = 'importing'
      order by updated_at, id
      limit 1000`
  );
  let sourcesCompleted = 0;
  for (const source of sourceCandidates.rows) {
    const completed = await transitionSourceRecord(
      pool,
      { userId: source.owner_user_id },
      {
        sourceId: source.id,
        expectedState: "importing",
        state: "completed"
      }
    );
    if (completed) sourcesCompleted += 1;
  }

  const runCandidates = await pool.query<{
    id: string;
    owner_user_id: string;
  }>(
    `select id, owner_user_id
       from historical_import_runs
      where state = 'importing'
      order by updated_at, id
      limit 1000`
  );
  let runsCompleted = 0;
  for (const run of runCandidates.rows) {
    const completed = await transitionRunRecord(
      pool,
      { userId: run.owner_user_id },
      {
        runId: run.id,
        expectedState: "importing",
        state: "completed"
      }
    );
    if (completed) runsCompleted += 1;
  }
  return { sourcesCompleted, runsCompleted };
};

const recoveryPageSize = 16;

const reconcileHistoricalImportProgress = async (
  pool: pg.Pool,
  input: HistoricalImportProgressScope
): Promise<HistoricalImportProgressResult> => {
  type Candidate = { id: string; owner_user_id: string; session_id: string };
  const recovery =
    input.recoveryAfterSourceId === undefined
      ? []
      : (
          await pool.query<Candidate>(
            `select source.id, source.owner_user_id, artifact.session_id
       from historical_import_sources source
       join conversation_source_artifacts artifact on artifact.id = source.artifact_id
       where source.state = 'importing'
         and ($1::uuid is null or source.id > $1)
       order by source.id
       limit $2`,
            [input.recoveryAfterSourceId, recoveryPageSize + 1]
          )
        ).rows;
  const touched =
    input.sessionIds.length === 0
      ? []
      : (
          await pool.query<Candidate>(
            `select source.id, source.owner_user_id, artifact.session_id
       from conversation_source_artifacts artifact
       join historical_import_sources source on source.artifact_id = artifact.id
         and source.owner_user_id = artifact.owner_user_id
       where artifact.session_id = any($1::uuid[]) and source.state = 'importing'
       order by source.id`,
            [input.sessionIds]
          )
        ).rows;
  const candidates = new Map(
    [...recovery.slice(0, recoveryPageSize), ...touched].map((row) => [
      row.id,
      row
    ])
  );
  let sourcesCompleted = 0;
  const finalizations: HistoricalImportProgressResult["finalizations"] = [];
  for (const source of candidates.values()) {
    const actor = { userId: source.owner_user_id };
    const outcome = await withTransaction(pool, async (client) => {
      await lockImportOwner(client, actor.userId);
      const progress = await refreshSourceProgress(
        client,
        actor.userId,
        source.id
      );
      if (
        !progress?.importing ||
        !progress.projected ||
        !progress.fully_embedded
      )
        return;
      if (progress.lcm_pending) return "finalize";
      const completed = await updateSourceState(client, actor, {
        sourceId: source.id,
        expectedState: "importing",
        state: "completed"
      });
      return completed ? "completed" : undefined;
    });
    if (outcome === "completed") sourcesCompleted++;
    if (outcome === "finalize")
      finalizations.push({
        sourceId: source.id,
        ownerUserId: actor.userId,
        sessionId: source.session_id
      });
  }
  let runsCompleted = 0;
  if (sourcesCompleted > 0 || input.recoveryAfterSourceId !== undefined) {
    const runs = await pool.query<{ id: string; owner_user_id: string }>(
      `select id, owner_user_id
       from historical_import_runs
       where state = 'importing' and failed_source_count = 0
         and source_count = completed_source_count + skipped_source_count
       order by updated_at, id limit 1000`
    );
    for (const run of runs.rows) {
      const completed = await transitionRunRecord(
        pool,
        { userId: run.owner_user_id },
        {
          runId: run.id,
          expectedState: "importing",
          state: "completed"
        }
      );
      if (completed) runsCompleted++;
    }
  }
  return {
    sourcesCompleted,
    runsCompleted,
    finalizations,
    nextRecoverySourceId:
      recovery.length > recoveryPageSize
        ? recovery[recoveryPageSize - 1]!.id
        : null
  };
};

export const createHistoricalImportRepository = (
  pool: pg.Pool
): HistoricalImportRepository => ({
  createHistoricalImportRun: (actor) => createRunRecord(pool, actor),
  settleExcludedHistoricalSources: (actor, input) =>
    withTransaction(pool, async (client) => {
      await lockImportOwner(client, actor.userId);
      // Settle all components across runs while leaving their cursors intact.
      const result = await client.query<{ run_id: string }>(
        `update historical_import_sources source
         set state = 'skipped', failure_reason = $4, next_retry_at = null,
             skipped_at = now(), updated_at = now()
         from conversation_source_artifacts artifact
         where source.owner_user_id = $1 and source.ai_client = $2
           and artifact.id = source.artifact_id
           and artifact.owner_user_id = source.owner_user_id
           and artifact.external_session_id = any($3::text[])
           and source.state not in ('completed', 'skipped')
         returning source.run_id`,
        [
          actor.userId,
          input.aiClient,
          input.candidateIds,
          HISTORICAL_RANGE_EXCLUDED
        ]
      );
      for (const runId of new Set(result.rows.map((row) => row.run_id)))
        await refreshRunCounters(client, actor.userId, runId);
    }),
  listHistoricalImportRuns: async (actor, input = {}) => {
    const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
    const result = await pool.query<RunRow>(
      `select * from historical_import_runs
        where owner_user_id = $1
        order by updated_at desc, id desc
        limit $2`,
      [actor.userId, limit]
    );
    return result.rows.map(mapRun);
  },
  getHistoricalImportRecordedProgress: async (actor, runId) => {
    // Use recorded counts for the usual case. An exhausted source with an
    // observation deficit can still be ready after exact identity replays.
    const result = await pool.query<
      HistoricalImportRecordedProgress | { id: null }
    >(
      `select source.id, source.artifact_id as "artifactId",
              source.ai_client as "aiClient", source.state,
              artifact.external_session_id as "sourceSessionId",
              artifact.source_component_id as "sourceComponentId",
              source.raw_ingested_record_count as "rawIngestedRecordCount",
              source.embedded_event_count as "embeddedEventCount",
              source.embedding_eligible_event_count as "embeddingEligibleEventCount",
              (case
                when source.state = 'completed' then true
                when source.state <> 'importing'
                  or ${HISTORICAL_CURSOR_OFFSET} < artifact.live_start_offset
                  or source.embedded_event_count <> source.embedding_eligible_event_count
                  then false
                when source.projected_record_count >= source.raw_ingested_record_count
                  then true
                else ${sourceProjectionComplete("source.projected_record_count")}
              end) as "semanticReady",
              (source.lcm_eligible_event_count = source.lcm_completed_event_count) as "lcmComplete"
       from historical_import_runs run
       left join historical_import_sources source
         on source.run_id = run.id and source.owner_user_id = run.owner_user_id
       left join conversation_source_artifacts artifact
         on artifact.id = source.artifact_id and artifact.owner_user_id = source.owner_user_id
       left join conversation_source_consumer_cursors historical_cursor
         on historical_cursor.artifact_id = artifact.id
        and historical_cursor.consumer_kind = 'canonical_historical'
       where run.owner_user_id = $1 and run.id = $2
       order by source.discovered_at, source.id`,
      [actor.userId, runId]
    );
    return result.rowCount === 0
      ? null
      : result.rows.filter((row) => row.id !== null);
  },
  getHistoricalImportRun: async (actor, runId) => {
    const run = await getRun(pool, actor, runId);
    if (!run) return null;
    const embedding = currentEmbeddingConfig();
    const sources = await pool.query<SourceRow>(
      `${EMBEDDING_QUEUE_CTES}
        select ${sourceSelect(embedding, true)} ${SOURCE_SCOPE_JOINS}
        ${sourceProgressJoin(embedding)} ${SOURCE_QUEUE_POSITION_JOIN}
        where source.owner_user_id = $1 and source.run_id = $2
        order by source.discovered_at, source.id`,
      [actor.userId, runId, ...progressEmbeddingParameters(embedding)]
    );
    return { ...run, sources: sources.rows.map(mapSource) };
  },
  createHistoricalImportSource: (actor, input) =>
    createSourceRecord(pool, actor, input),
  transitionHistoricalImportRun: (actor, input) =>
    transitionRunRecord(pool, actor, input),
  transitionHistoricalImportSource: (actor, input) =>
    transitionSourceRecord(pool, actor, input),
  ingestHistoricalImportBatch: (actor, input) =>
    ingestBatchRecord(pool, actor, input, async (client, result) => {
      const source = await sourceQuery(
        client,
        actor.userId,
        "source.id = $2",
        [input.sourceId],
        result.replayed
      );
      if (!source) throw new Error("Historical import source disappeared");
      return { ...result, source };
    }),
  ingestHistoricalImportBatchReceipt: (actor, input) =>
    ingestBatchRecord(pool, actor, input, (_, { items, replayed }) =>
      Promise.resolve({ itemCount: items.length, replayed })
    ),
  getHistoricalImportSourceContext: async (actor, sourceId) => {
    const {
      rows: [row]
    } = await pool.query<
      SourceWriteRow & Pick<SourceRow, "historical_cursor_parser_state">
    >(
      `select ${SOURCE_WRITE_FIELDS}, historical_cursor.parser_state as historical_cursor_parser_state
       ${SOURCE_SCOPE_JOINS}
       where source.owner_user_id = $1 and source.id = $2`,
      [actor.userId, sourceId]
    );
    return row
      ? {
          ...mapSourceForWrite(row),
          historicalCursorParserState: row.historical_cursor_parser_state ?? {}
        }
      : null;
  },
  getHistoricalImportSource: (actor, sourceId) =>
    sourceQuery(pool, actor.userId, "source.id = $2", [sourceId], true),
  getHistoricalImportSourceByIdentity: (actor, identity) =>
    sourceQuery(
      pool,
      actor.userId,
      "source.artifact_id = $2",
      [identity.artifactId],
      true
    ),
  reconcileHistoricalImportProgress: (input) =>
    reconcileHistoricalImportProgress(pool, input),
  listHistoricalImportSourcesNeedingLcmFinalization: () =>
    listSourcesNeedingLcmFinalization(pool),
  reconcileHistoricalImportCompletion: () =>
    reconcileHistoricalImportCompletion(pool)
});
