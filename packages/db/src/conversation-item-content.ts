import type pg from "pg";
import {
  combineStorageSanitizationCounts,
  metadataWithStorageSanitization,
  RAW_CONVERSATION_LOGICAL_ITEM_MAX_BYTES,
  RAW_CONVERSATION_TRANSPORT_CHUNK_MAX_COUNT,
  sanitizeForPostgresStorage,
  type EnvelopeEncryptionProvider
} from "@koed-labs/shared";
import { decryptAuthorizedEncryptedFieldPayload } from "./encrypted-payload-repository.js";
import type { Visibility } from "./types.js";
import { isRecord, stringField } from "./value-helpers.js";

export type ConversationProjectionRawRow = {
  projection_source_table?:
    | "conversation_items"
    | "conversation_item_observations";
  id: string;
  owner_user_id: string | null;
  visibility: Visibility;
  session_id: string | null;
  turn_id: string | null;
  source_kind: string;
  source_adapter_version: string;
  source_transport: string;
  external_session_id: string | null;
  external_thread_id: string | null;
  external_turn_id: string | null;
  external_item_id: string | null;
  source_record_type: string;
  source_event_type: string | null;
  source_sequence: number | null;
  event_time: Date | null;
  observed_at: Date;
  raw_json: unknown;
  raw_text: string | null;
  logical_source_id: string | null;
  transport_chunk_index: number;
  transport_chunk_count: number;
  transport_chunk_text: string | null;
  transport_chunk_encoding: string | null;
  source_hash: string;
  canonical_item_key: string;
  historical_prefix_open?: boolean | null;
  canonical_source_priority?: number;
  projection_policy_revision: number | null;
  idempotency_key: string;
  projection_work_class:
    | "live_capture_projection"
    | "historical_import_backfill";
  metadata: Record<string, unknown> | null;
  session_project_id: string | null;
  session_cwd: string | null;
  session_metadata: Record<string, unknown> | null;
};

export type LogicalConversationProjectionItem = {
  row: ConversationProjectionRawRow;
  sourceIds: string[];
  sourceIdentity: string;
  sourceHash: string;
  representativeSourceHash: string;
};

const isTransportChunkRow = (row: {
  logical_source_id: string | null;
  transport_chunk_count: number;
  transport_chunk_text: string | null;
}): boolean =>
  Boolean(row.logical_source_id) ||
  row.transport_chunk_count > 1 ||
  row.transport_chunk_text !== null;

export const encryptedConversationItemSource = (row: {
  projection_source_table?:
    | "conversation_items"
    | "conversation_item_observations";
  metadata: Record<string, unknown> | null;
  raw_json: unknown;
  raw_text?: string | null;
  transport_chunk_text?: string | null;
}): {
  sourceTable: "conversation_items" | "conversation_item_observations";
  columns: Set<string>;
} => {
  const observationColumns =
    row.metadata?.encryptedConversationItemObservationColumns;
  const itemColumns = row.metadata?.encryptedConversationItemColumns;
  const sourceTable = row.projection_source_table ?? "conversation_items";
  const rawColumns =
    sourceTable === "conversation_item_observations"
      ? observationColumns
      : itemColumns;
  const values = Array.isArray(rawColumns)
    ? rawColumns.filter(
        (column): column is string => typeof column === "string"
      )
    : [];
  if (
    isRecord(row.raw_json) &&
    row.raw_json.contentEncrypted === true &&
    row.raw_json.encryptedSourceTable === sourceTable
  ) {
    values.push("raw_json");
  }
  if (
    row.metadata?.contentEncrypted === true &&
    row.metadata.encryptedSourceTable === sourceTable &&
    row.metadata.encryptedSourceColumn === "metadata"
  ) {
    values.push("metadata");
  }
  if (
    row.raw_text === "[koed encrypted conversation item]" ||
    row.raw_text === "[koed encrypted conversation item observation]"
  ) {
    values.push("raw_text");
  }
  if (
    row.transport_chunk_text === "[koed encrypted conversation item]" ||
    row.transport_chunk_text ===
      "[koed encrypted conversation item observation]"
  ) {
    values.push("transport_chunk_text");
  }
  return { sourceTable, columns: new Set(values) };
};

const decryptConversationItemColumn = async (
  pool: pg.Pool | pg.PoolClient,
  provider: EnvelopeEncryptionProvider | undefined,
  row: ConversationProjectionRawRow,
  sourceTable: "conversation_items" | "conversation_item_observations",
  sourceColumn: "raw_json" | "raw_text" | "transport_chunk_text" | "metadata"
): Promise<unknown> => {
  const plaintext = await decryptAuthorizedEncryptedFieldPayload(
    pool,
    provider,
    {
      ownerUserId: row.owner_user_id,
      sourceTable,
      sourceId: row.id,
      sourceColumn
    }
  );
  if (plaintext === null) {
    throw new Error(
      `Encrypted conversation item source is missing ${sourceColumn}`
    );
  }
  return plaintext;
};

export const hydrateConversationProjectionRow = async (
  pool: pg.Pool | pg.PoolClient,
  provider: EnvelopeEncryptionProvider | undefined,
  row: ConversationProjectionRawRow
): Promise<ConversationProjectionRawRow> => {
  const encryptedSource = encryptedConversationItemSource(row);
  const encryptedColumns = encryptedSource.columns;
  if (encryptedColumns.size === 0) {
    return row;
  }
  if (!provider) {
    throw new Error(
      "Envelope encryption provider is required to project encrypted conversation items"
    );
  }
  const rawJson = encryptedColumns.has("raw_json")
    ? await decryptConversationItemColumn(
        pool,
        provider,
        row,
        encryptedSource.sourceTable,
        "raw_json"
      )
    : row.raw_json;
  const rawText = encryptedColumns.has("raw_text")
    ? await decryptConversationItemColumn(
        pool,
        provider,
        row,
        encryptedSource.sourceTable,
        "raw_text"
      )
    : row.raw_text;
  const transportChunkText = encryptedColumns.has("transport_chunk_text")
    ? await decryptConversationItemColumn(
        pool,
        provider,
        row,
        encryptedSource.sourceTable,
        "transport_chunk_text"
      )
    : row.transport_chunk_text;
  const metadata = encryptedColumns.has("metadata")
    ? await decryptConversationItemColumn(
        pool,
        provider,
        row,
        encryptedSource.sourceTable,
        "metadata"
      )
    : row.metadata;

  return {
    ...row,
    raw_json: rawJson,
    raw_text: typeof rawText === "string" ? rawText : row.raw_text,
    metadata: isRecord(metadata) ? metadata : row.metadata,
    transport_chunk_text:
      typeof transportChunkText === "string"
        ? transportChunkText
        : row.transport_chunk_text
  };
};

const decodeTransportChunkEnvelope = (
  text: string,
  encoding: string | null
): {
  rawJson: unknown;
  rawText: string | null;
  metadata?: Record<string, unknown>;
} => {
  const parsed = JSON.parse(text) as unknown;
  if (
    encoding === "conversation-item-json-v1" ||
    encoding === "conversation-item-json-v2"
  ) {
    if (!isRecord(parsed)) {
      throw new Error("Invalid conversation item transport chunk envelope");
    }
    return {
      rawJson: parsed.rawJson,
      rawText: typeof parsed.rawText === "string" ? parsed.rawText : null,
      ...(encoding === "conversation-item-json-v2" && isRecord(parsed.metadata)
        ? { metadata: parsed.metadata }
        : {})
    };
  }
  return { rawJson: parsed, rawText: null };
};

const decodedConversationMetadata = (
  metadata: Record<string, unknown> | undefined
): Record<string, unknown> => {
  const serverAuthoritative = new Set([
    "managedConversation",
    "projectionPolicyKey",
    "projectionActor",
    "semanticControl",
    "canonicalConversationItemKey",
    "canonicalConversationItemActor",
    "canonicalConversationItemKind",
    "canonicalConversationItemContentHash",
    "canonicalStableItemId",
    "includeInLcm",
    "projectId",
    "storageSanitization",
    "koedSanitization",
    "transportChunkGroupId",
    "sourceItemHash",
    "sourceChunkIndex",
    "sourceChunkCount"
  ]);
  return Object.fromEntries(
    Object.entries(metadata ?? {}).filter(
      ([key]) => !serverAuthoritative.has(key)
    )
  );
};

export const loadLogicalConversationProjectionItem = async (
  pool: pg.Pool | pg.PoolClient,
  provider: EnvelopeEncryptionProvider | undefined,
  row: ConversationProjectionRawRow
): Promise<LogicalConversationProjectionItem> => {
  if (!isTransportChunkRow(row)) {
    return {
      row,
      sourceIds: [row.id],
      sourceIdentity:
        stringField(row.metadata ?? {}, "canonicalConversationItemKey") ??
        row.canonical_item_key,
      sourceHash: row.source_hash,
      representativeSourceHash: row.source_hash
    };
  }

  return loadChunkedConversationItem(pool, provider, row);
};

export type ChunkedConversationRow = Pick<
  ConversationProjectionRawRow,
  | "id"
  | "owner_user_id"
  | "visibility"
  | "session_id"
  | "turn_id"
  | "source_kind"
  | "source_adapter_version"
  | "source_transport"
  | "logical_source_id"
  | "transport_chunk_count"
  | "transport_chunk_encoding"
  | "metadata"
  | "canonical_item_key"
  | "canonical_source_priority"
  | "idempotency_key"
>;

export const loadChunkedConversationItem = async (
  pool: pg.Pool | pg.PoolClient,
  provider: EnvelopeEncryptionProvider | undefined,
  row: ChunkedConversationRow
): Promise<LogicalConversationProjectionItem> => {
  if (!row.logical_source_id) {
    throw new Error("Transport chunk row is missing logical_source_id");
  }
  const transportChunkGroupId = stringField(
    row.metadata ?? {},
    "transportChunkGroupId"
  );
  if (!transportChunkGroupId) {
    throw new Error("Transport chunk row is missing its group identity");
  }
  if (
    row.transport_chunk_count < 1 ||
    row.transport_chunk_count > RAW_CONVERSATION_TRANSPORT_CHUNK_MAX_COUNT
  ) {
    throw new Error("Transport chunk count exceeds the server limit");
  }

  const observationChunks = await pool.query<ConversationProjectionRawRow>(
    `
      select
        'conversation_item_observations'::text as projection_source_table,
        cio.id, cio.owner_user_id, cio.visibility, cio.session_id,
        ci.turn_id, cio.source_kind, cio.source_adapter_version,
        cio.source_transport, cio.external_session_id, cio.external_thread_id,
        cio.external_turn_id, cio.external_item_id, cio.source_record_type,
        cio.source_event_type, cio.source_sequence,
        cio.event_time, cio.raw_json, cio.raw_text, ci.logical_source_id,
        cio.transport_chunk_index, cio.transport_chunk_count,
        cio.transport_chunk_text, cio.transport_chunk_encoding,
        cio.source_hash, ci.canonical_item_key, ci.canonical_source_priority,
        ci.projection_policy_revision, ci.projection_work_class,
        cio.source_idempotency_key as idempotency_key,
        cio.metadata, cio.observed_at,
        coalesce(
          s.project_override_id,
          s.automatic_project_id,
          s.metadata ->> 'projectId',
          s.cwd
        ) as session_project_id,
        s.cwd as session_cwd,
        s.metadata as session_metadata
      from conversation_item_observations cio
      join conversation_items ci on ci.id = cio.conversation_item_id
      left join sessions s on s.id = cio.session_id
      where cio.conversation_item_id = $1
        and cio.owner_user_id = $2
        and cio.visibility = $3::visibility_scope
        and cio.ingestion_status = 'persisted'
        and cio.transport_chunk_count is not null
        and cio.transport_chunk_count = $4
        and cio.source_kind = $5
        and cio.source_adapter_version = $6
        and cio.source_transport = $7
        and cio.metadata ->> 'transportChunkGroupId' = $8
        and cio.transport_chunk_encoding = $9
        and cio.session_id is not distinct from $10
      order by cio.transport_chunk_index asc, cio.id asc
    `,
    [
      row.id,
      row.owner_user_id,
      row.visibility,
      row.transport_chunk_count,
      row.source_kind,
      row.source_adapter_version,
      row.source_transport,
      transportChunkGroupId,
      row.transport_chunk_encoding,
      row.session_id
    ]
  );
  const expectedCount = row.transport_chunk_count;
  const usesObservationChunks =
    expectedCount > 1 && observationChunks.rows.length === expectedCount;
  const parentChunks = usesObservationChunks
    ? null
    : await pool.query<ConversationProjectionRawRow>(
        `
      select
        'conversation_items'::text as projection_source_table,
        ci.id, ci.owner_user_id, ci.visibility, ci.session_id,
        ci.turn_id, ci.source_kind, ci.source_adapter_version,
        ci.source_transport, ci.external_session_id, ci.external_thread_id,
        ci.external_turn_id, ci.external_item_id, ci.source_record_type,
        ci.source_event_type, ci.source_sequence,
        ci.event_time, ci.raw_json, ci.raw_text, ci.logical_source_id,
        ci.transport_chunk_index, ci.transport_chunk_count,
        ci.transport_chunk_text, ci.transport_chunk_encoding,
        ci.source_hash, ci.canonical_item_key, ci.canonical_source_priority,
        ci.projection_policy_revision, ci.idempotency_key,
        ci.projection_work_class, ci.metadata, ci.observed_at,
        coalesce(
          s.project_override_id,
          s.automatic_project_id,
          s.metadata ->> 'projectId',
          s.cwd
        ) as session_project_id,
        s.cwd as session_cwd,
        s.metadata as session_metadata
      from conversation_items ci
      left join sessions s on s.id = ci.session_id
      where ci.logical_source_id = $1
        and ci.visibility = $2::visibility_scope
        and ci.owner_user_id = $3
        and (
          ($4::text is not null and ci.metadata ->> 'transportChunkGroupId' = $4)
          or ($4::text is null and not (ci.metadata ? 'transportChunkGroupId'))
        )
        and ci.memory_excluded_at is null
        and ci.personal_deleted_at is null
        and ci.session_id is not distinct from $5
      order by ci.transport_chunk_index asc, ci.id asc
    `,
        [
          row.logical_source_id,
          row.visibility,
          row.owner_user_id,
          transportChunkGroupId,
          row.session_id
        ]
      );
  const chunkRows = usesObservationChunks
    ? observationChunks.rows
    : (parentChunks?.rows ?? []);

  // A sibling may still need this transaction's client for another column
  // after a decryption fails. Drain every read before rollback and release.
  const reads = await Promise.allSettled(
    chunkRows.map((chunk) =>
      hydrateConversationProjectionRow(pool, provider, chunk)
    )
  );
  const hydratedChunks = reads.map((read) => {
    if (read.status === "rejected") throw read.reason;
    return read.value;
  });
  if (hydratedChunks.length !== expectedCount) {
    throw new Error(
      `Incomplete transport chunk group: expected ${expectedCount}, found ${hydratedChunks.length}`
    );
  }
  const logicalItemBytes = hydratedChunks.reduce(
    (total, chunk) =>
      total + Buffer.byteLength(chunk.transport_chunk_text ?? "", "utf8"),
    0
  );
  if (logicalItemBytes > RAW_CONVERSATION_LOGICAL_ITEM_MAX_BYTES) {
    throw new Error("Transport chunk group exceeds the logical item limit");
  }

  const seen = new Set<number>();
  for (const chunk of hydratedChunks) {
    if (chunk.transport_chunk_count !== expectedCount) {
      throw new Error("Transport chunk count mismatch");
    }
    if (
      chunk.transport_chunk_index < 0 ||
      chunk.transport_chunk_index >= expectedCount
    ) {
      throw new Error("Transport chunk index out of range");
    }
    if (seen.has(chunk.transport_chunk_index)) {
      throw new Error("Duplicate transport chunk index");
    }
    if (typeof chunk.transport_chunk_text !== "string") {
      throw new Error("Transport chunk text is missing");
    }
    seen.add(chunk.transport_chunk_index);
  }
  for (let index = 0; index < expectedCount; index += 1) {
    if (!seen.has(index)) {
      throw new Error(`Missing transport chunk index ${index}`);
    }
  }

  const sorted = [...hydratedChunks].sort(
    (a, b) => a.transport_chunk_index - b.transport_chunk_index
  );
  const encoding = sorted[0]?.transport_chunk_encoding ?? null;
  const envelope = sorted
    .map((chunk) => chunk.transport_chunk_text ?? "")
    .join("");
  const decoded = decodeTransportChunkEnvelope(envelope, encoding);
  const decodedRawJson = sanitizeForPostgresStorage(decoded.rawJson);
  const decodedRawText = sanitizeForPostgresStorage(decoded.rawText);
  const decodedMetadata = metadataWithStorageSanitization(
    {
      ...(row.metadata ?? {}),
      ...decodedConversationMetadata(decoded.metadata)
    },
    combineStorageSanitizationCounts(decodedRawJson, decodedRawText)
  );
  const representative = sorted[0]!;
  const representativeSourceHash = representative.source_hash;
  const sourceItemHash =
    stringField(representative.metadata ?? {}, "sourceItemHash") ??
    row.logical_source_id;

  return {
    row: {
      ...representative,
      ...(usesObservationChunks
        ? {
            id: row.id,
            canonical_item_key: row.canonical_item_key,
            canonical_source_priority: row.canonical_source_priority,
            idempotency_key: row.idempotency_key,
            logical_source_id: row.logical_source_id,
            turn_id: row.turn_id
          }
        : {}),
      raw_json: decodedRawJson.value,
      raw_text: decodedRawText.value as string | null,
      metadata: decodedMetadata,
      source_hash: sourceItemHash
    },
    sourceIds: usesObservationChunks
      ? [row.id]
      : sorted.map((chunk) => chunk.id),
    sourceIdentity: usesObservationChunks
      ? row.canonical_item_key
      : row.logical_source_id,
    sourceHash: sourceItemHash,
    representativeSourceHash
  };
};
