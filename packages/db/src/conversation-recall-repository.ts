import { LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION } from "@koed-labs/core";
import {
  authorizedPersonalSelectionSnapshot,
  memoryEmbedQueueName,
  type EnvelopeEncryptionProvider
} from "@koed-labs/shared";
import type {
  PersonalDesktopConversationRecall,
  PersonalDesktopConversationRecallData,
  PersonalDesktopConversationRecallInput,
  PersonalDesktopProjectRecall
} from "@koed-labs/shared/personal-desktop";
import type pg from "pg";
import {
  approvalConversationItemSql,
  approvalMessageKeySql,
  semanticMemoryEventEligibleSql
} from "./approval-activity-sql.js";
import {
  currentEmbeddingConfig,
  type CurrentEmbeddingConfig
} from "./embedding-coverage.js";
import type { EncryptedFieldReference } from "./encrypted-payload-repository.js";
import { personalMemoryNodeSelectionSql } from "./personal-derived-selection-sql.js";
import { personalSourceSelectionSql } from "./personal-selection-sql.js";
import { personalRecallPredicate } from "./recall-activity-query.js";
import { decryptRecallRetrievals } from "./recall-activity-scope.js";
import type { ActorContext, LocalEmbeddingStatus } from "./types.js";
import { truncateDisplayText } from "./value-helpers.js";

interface CaptureRow {
  id: string;
  timestamp: string;
  text: string;
}
interface EvidenceRow extends CaptureRow {
  searchable: boolean;
  transcriptIds: string[];
}
interface MemoryEventRow extends Omit<EvidenceRow, "text"> {
  payload: { content?: string; contentEncrypted?: boolean };
}
interface LcmSummaryRow extends EvidenceRow {
  memoryEventIds: string[];
  depth: number;
  startAt: string | null;
}

interface ConversationRow {
  sessionId: string;
  latestCapture: CaptureRow | null;
  latestSearchableAt: Date | null;
  searchableCaptureCount: number;
  lcmCaptureCount: number;
  captureCount: number;
  pendingRecall: NonNullable<
    PersonalDesktopConversationRecall["pendingRecall"]
  > | null;
  transcriptCoverage: NonNullable<
    PersonalDesktopConversationRecall["transcriptCoverage"]
  > | null;
  memoryEvents: MemoryEventRow[];
  lcmSummaries: LcmSummaryRow[];
}

interface ReadOptions {
  embeddingStatus: () => Promise<LocalEmbeddingStatus>;
  envelopeEncryptionProvider?: EnvelopeEncryptionProvider;
  decryptText: (
    actor: ActorContext,
    reference: EncryptedFieldReference
  ) => Promise<unknown>;
  decryptMemoryEventText: (
    actor: ActorContext,
    memoryEventId: string
  ) => Promise<unknown>;
}

// A page can leave while PostgreSQL is still working. Bound the expensive
// read so a departed caller cannot keep occupying the pool.
async function readCoverage<T>(
  pool: pg.Pool,
  read: (client: pg.PoolClient) => Promise<T>
) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("begin read only");
    await client.query("set local statement_timeout='8s'");
    const result = await read(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => {
      discard = true;
    });
    throw error;
  } finally {
    client.release(discard);
  }
}

const ownerInspection = personalSourceSelectionSql(
  "s",
  "jsonb_build_object('ownerUserId',$1::uuid,'searchDomain','global')",
  { inspection: true }
);
const projectInspection = personalSourceSelectionSql(
  "s",
  "jsonb_build_object('ownerUserId',$1::uuid,'searchDomain','project','namedProjectId',$2::uuid)",
  { inspection: true }
);
const exactSession = `jsonb_build_object('ownerUserId',$1::uuid,'searchDomain','session','sessionId',mn.session_id)`;
const nodeSelection = personalMemoryNodeSelectionSql(
  "mn.id",
  exactSession,
  "null",
  "null",
  {
    inspection: true,
    authorizedSession: "a.id",
    correlatedApprovalLookup: true,
    approvalMessageKeys: "lcm_approval_message_keys"
  }
);
const currentVectors = (
  embedding: CurrentEmbeddingConfig,
  source: string
): string => `exists (
  select 1 from memory_embeddings e
  join ${embedding.table} vector on vector.memory_embedding_id=e.id
  where ${source} and e.owner_user_id=$1 and e.visibility='personal'
    and e.invalidated_at is null and e.personal_deleted_at is null
    and e.embedding_model=$4 and e.embedding_dimensions=$5 and e.embedding_version=$6
)`;
// A sealed Memory Event can retain more than each searchable representation
// used. Its source manifest tells us which raw items actually contributed.
const manifestIncludes = (
  flag: "includeInEmbedding" | "includeInLcm"
): string =>
  `case when jsonb_typeof(ev.source_manifest)='array' then exists (
    select 1 from jsonb_array_elements(ev.source_manifest) item
    where item->'sourceIds' @> jsonb_build_array(ci.id::text)
      and item->'${flag}'='true'::jsonb
  ) else true end`;

const conversationCoverageSql = (
  embedding: CurrentEmbeddingConfig,
  scope: "conversation" | "project"
) => `with recursive authorized as materialized (
      select s.id, ($3::boolean and sync_session_recall_ready(s.id)
        and pds_session_recall_ready(s.id)) as recall_ready
      from sessions s where ${
        scope === "project"
          ? `s.id=any($8::uuid[]) and s.owner_user_id=$1 and ${projectInspection}`
          : `s.id=any($2::uuid[]) and ${ownerInspection}`
      }
    ), transcript_approval_keys as materialized (
      select approval_item.session_id, ${approvalMessageKeySql} as message_key
      from authorized a join conversation_items approval_item on approval_item.session_id=a.id
      where approval_item.owner_user_id=$1 and ${approvalConversationItemSql("approval_item")}
    ), transcript as materialized (
      select m.id,m.session_id,m.idempotency_key,
        coalesce(m.source_event_time,m.captured_at) as timestamp,
        case when m.transcript_item_id ~ '^[0-9]{1,18}$'
          then m.transcript_item_id::bigint end as source_sequence,
        a.recall_ready and m.recall_eligible and
          ${currentVectors(embedding, "e.message_id=m.id")} as searchable
      from authorized a join messages m on m.session_id=a.id
      where m.owner_user_id=$1 and m.visibility='personal'
        and m.role in ('user','assistant') and m.invalidated_at is null
        and m.presentation_mode is distinct from 'hidden'
        and not exists (
          select 1 from transcript_approval_keys approval_item
          where approval_item.session_id=m.session_id and m.idempotency_key=approval_item.message_key
        )
    ), pending_events as materialized (
      select outbox.event_id::text as id
      from conversation_projection_processing_outbox outbox
      where $7::boolean and outbox.owner_user_id=$1 and outbox.visibility='personal'
        and outbox.include_in_embedding and outbox.dispatched_at is null
      union
      select job.data->>'sourceId' from local_work_queue job
      where $7::boolean and job.queue_name='${memoryEmbedQueueName}'
        and job.job_name='embed-source' and job.status in ('pending','active')
        and job.data->>'sourceType'='memory_event'
    ), events as materialized (
      select me.id,me.session_id,me.message_id,me.tool_event_id,me.include_in_embedding,
        me.payload#>'{metadata,semanticItemManifest}' as source_manifest,
        a.recall_ready and me.include_in_embedding
          and coalesce(me.payload->>'actor','')<>'tool' and pending.id is not null as processing,
        coalesce(me.source_event_time,me.captured_at) as timestamp,
        a.recall_ready and me.include_in_embedding
          and coalesce(me.payload->>'actor','')<>'tool'
          and ${currentVectors(embedding, "e.memory_event_id=me.id")} as searchable
      from authorized a join memory_events me on me.session_id=a.id
      left join pending_events pending on pending.id=me.id::text
      where me.owner_user_id=$1 and me.visibility='personal'
        and me.invalidated_at is null and me.personal_deleted_at is null
        and (me.include_in_embedding or me.include_in_lcm)
        and coalesce(me.payload#>>'{metadata,semanticUnitType}','') <> 'personal_note'
        and ${semanticMemoryEventEligibleSql("me", true)}
    ), summary_candidates as materialized (
      select mn.id,mn.session_id,${
        scope === "conversation"
          ? `mn.depth,mn.source_span_start as start_at,
        coalesce(mn.source_span_end,mn.captured_at) as timestamp,`
          : ""
      }
        a.recall_ready and mn.summary_structured_json is not null
          and mn.summary_structured_schema_version is not distinct from '${LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION}'
          and ${currentVectors(
            embedding,
            `e.memory_node_id=mn.id and e.source_hash=encode(digest(
            coalesce(mn.source_hash,mn.id::text) || ':lcm-summary-embedding-anchors-v1:'
              || mn.summary_embedding_revision::text, 'sha256'), 'hex')`
          )} as searchable
      from authorized a join memory_nodes mn on mn.session_id=a.id
      where mn.owner_user_id=$1 and mn.visibility='personal'
        and mn.invalidated_at is null and mn.personal_deleted_at is null
        and mn.summary_model is not null
    ), lcm_message_keys as materialized (
      select distinct m.idempotency_key as message_key
      from (select distinct session_id from summary_candidates ${scope === "project" ? "where searchable" : ""}) candidates
      join messages m on m.session_id=candidates.session_id
      where m.owner_user_id=$1 and m.visibility='personal' and m.invalidated_at is null
        and m.recall_eligible and m.idempotency_key is not null
    ), lcm_approval_message_keys as materialized (
      -- LCM eligibility matches owner and key, even if the approval item is in another session.
      select distinct approval_item.owner_user_id, wanted.message_key
      from lcm_message_keys wanted
      join conversation_items approval_item on approval_item.owner_user_id=$1
        and wanted.message_key=${approvalMessageKeySql}
      where ${approvalConversationItemSql("approval_item")}
    ), summaries as materialized (
      select mn.* from summary_candidates mn join authorized a on a.id=mn.session_id
      where ${scope === "project" ? "mn.searchable and " : ""}${nodeSelection}
    ), summary_lineage(root_id,node_id,searchable) as (
      select id,id,searchable from summaries ${scope === "project" ? "where searchable" : ""}
      union
      select parent.root_id,edge.child_memory_node_id,parent.searchable from summary_lineage parent
      join memory_node_children edge on edge.parent_memory_node_id=parent.node_id
    ), summary_sources as materialized (
      select distinct lineage.root_id,lineage.searchable,ref.memory_event_id,ref.message_id from summary_lineage lineage
      join memory_node_sources ref on ref.memory_node_id=lineage.node_id
    ), event_contributors as materialized (
      select ev.id as event_id,ev.session_id,ev.searchable,ev.processing,coalesce(
          ci.metadata->>'canonicalConversationItemKey',ci.canonical_item_key,ci.logical_source_id,ci.id::text
        ) as item_key,
        coalesce(ci.metadata->>'toolCallId',ci.metadata->>'callId',ci.metadata#>>'{toolCall,id}') as call_id,
        ${manifestIncludes("includeInEmbedding")} as for_embedding,
        ${manifestIncludes("includeInLcm")} as for_lcm
      from events ev
      join memory_event_sources ref on ref.memory_event_id=ev.id
      join conversation_items ci on ci.id=ref.conversation_item_id
        and ci.owner_user_id=$1 and ci.visibility='personal' and ci.session_id=ev.session_id
        and ci.personal_deleted_at is null and ci.memory_excluded_at is null
        and not ${approvalConversationItemSql("ci")}
      where ref.source_role is null or ref.source_role='derived_from'
    ), event_transcript as materialized (
      select ev.id as event_id,t.id as transcript_id,true as for_embedding,true as for_lcm,ev.searchable,ev.processing
      from events ev join transcript t on t.id=ev.message_id and t.session_id=ev.session_id
      union
      select src.event_id,t.id,src.for_embedding,src.for_lcm,src.searchable,src.processing
      from event_contributors src join transcript t on t.session_id=src.session_id
        and t.idempotency_key='message:' || src.item_key
      ${
        scope === "conversation"
          ? `union
      select src.event_id,tool.id,src.for_embedding,src.for_lcm,src.searchable,src.processing
      from event_contributors src join tool_events tool on tool.session_id=src.session_id
        and tool.idempotency_key=case when src.call_id is not null
          then 'tool:tool-call:' || src.session_id::text || ':' || src.call_id
          else 'tool:' || src.item_key end
        and tool.visibility='personal' and tool.owner_user_id=$1 and tool.invalidated_at is null
      union
      select ev.id,tool.id,true,true,ev.searchable,ev.processing from events ev join tool_events tool
        on tool.id=ev.tool_event_id and tool.session_id=ev.session_id
        and tool.visibility='personal' and tool.owner_user_id=$1 and tool.invalidated_at is null
        and tool.presentation_mode is distinct from 'hidden'`
          : ""
      }
    ), summary_transcript as materialized (
      select source.root_id,link.transcript_id,source.searchable from summary_sources source
      join event_transcript link on link.event_id=source.memory_event_id and link.for_lcm
      union
      select source.root_id,t.id,source.searchable from summary_sources source
      join transcript t on t.id=source.message_id
    ), indexed_transcript as (
      select t.id,false as via_summary from transcript t where t.searchable
      union all
      select link.transcript_id,false from event_transcript link
      where link.searchable and link.for_embedding
      union all
      select link.transcript_id,true from summary_transcript link
      where link.searchable
    ), coverage as materialized (
      select id,bool_or(via_summary) as via_summary from indexed_transcript group by id
    ), pending_transcript as materialized (
      select distinct link.transcript_id as id
      from event_transcript link
      where link.processing and link.for_embedding and not link.searchable
    ), capture_stats as (
      select t.session_id, count(*)::int as captured_count,
        count(coverage.id)::int as searchable_count,
        count(*) filter(where coverage.via_summary)::int as summary_count,
        max(t.timestamp) as latest_capture,
        max(t.timestamp) filter(where t.searchable) as latest_searchable_message,
        min(t.timestamp) filter(where coverage.id is not null) as earliest_available,
        max(t.timestamp) filter(where coverage.id is not null) as latest_available,
        count(pending.id) filter(where coverage.id is null)::int as pending_count,
        min(t.timestamp) filter(where coverage.id is null and pending.id is not null) as earliest_pending,
        max(t.timestamp) filter(where coverage.id is null and pending.id is not null) as latest_pending
      from transcript t
      left join coverage on coverage.id=t.id
      left join pending_transcript pending on pending.id=t.id
      group by t.session_id
    )`;

const pendingRecallSql = (
  recentPosition: string,
  earlierPosition: string
) => `case when stats.pending_count > 0 then jsonb_build_object(
        'count',stats.pending_count,
        'position',case
          when ${recentPosition} then 'recent'
          when ${earlierPosition} then 'earlier'
          else 'mixed'
        end
      ) end`;

const readConversationRows = (
  client: pg.PoolClient,
  actor: ActorContext,
  sessionIds: string[],
  embedding: CurrentEmbeddingConfig,
  indexAvailable: boolean,
  timeline: boolean,
  includedEvidence: PersonalDesktopConversationRecallInput["includeEvidence"],
  transcriptIds: PersonalDesktopConversationRecallInput["transcriptIds"]
) =>
  client.query<ConversationRow>(
    `${conversationCoverageSql(embedding, "conversation")}
    select a.id as "sessionId",
      (select jsonb_build_object('id',t.id,'timestamp',t.timestamp,'text',left(m.content,4096))
        from (select id,timestamp from transcript where session_id=a.id
          order by timestamp desc,source_sequence desc nulls last,id desc limit 1) t
        join messages m on m.id=t.id) as "latestCapture",
      greatest(stats.latest_searchable_message,
        (select max(ev.timestamp) from events ev where ev.session_id=a.id and ev.searchable),
        (select max(mn.timestamp) from summaries mn where mn.session_id=a.id and mn.searchable)
      ) as "latestSearchableAt",
      coalesce(stats.searchable_count,0) as "searchableCaptureCount",
      coalesce(stats.summary_count,0) as "lcmCaptureCount",
      coalesce(stats.captured_count,0) as "captureCount",
      ${pendingRecallSql("stats.earliest_pending > stats.latest_available", "stats.latest_pending < stats.earliest_available")} as "pendingRecall",
      case when a.recall_ready and $10::uuid[] is not null then coalesce((
        select jsonb_agg(
          jsonb_build_object('id',t.id,'searchable',coverage.id is not null)
          order by requested.ordinality
        )
        from unnest($10::uuid[]) with ordinality requested(id,ordinality)
        join transcript t on t.id=requested.id and t.session_id=a.id
        left join coverage on coverage.id=t.id
      ),'[]'::jsonb) end as "transcriptCoverage",
      coalesce((select jsonb_agg(jsonb_build_object(
          'id',ev.id,'timestamp',ev.timestamp,'searchable',ev.searchable,
          'payload',jsonb_build_object('content',left(me.payload->>'content',4096),
            'contentEncrypted',me.payload->'contentEncrypted'),
          'transcriptIds',array(select distinct link.transcript_id from event_transcript link
            where link.event_id=ev.id order by link.transcript_id limit 500)
        ) order by ev.timestamp desc,ev.id desc)
        from (select * from events where session_id=a.id
          order by case when $8::text='memory-event' and id=$9::uuid then 0 else 1 end,
            case when $11=1 then searchable end desc,timestamp desc,id desc limit $11) ev
        join memory_events me on me.id=ev.id
      ),'[]'::jsonb) as "memoryEvents",
      coalesce((select jsonb_agg(jsonb_build_object(
          'id',mn.id,'timestamp',mn.timestamp,'searchable',mn.searchable,
          'text',left(node.summary_text,4096),'depth',mn.depth,'startAt',mn.start_at,
          'transcriptIds',array(select link.transcript_id from summary_transcript link
            where link.root_id=mn.id order by link.transcript_id limit 500),
          'memoryEventIds',array(select distinct source.memory_event_id from summary_sources source
            where source.root_id=mn.id and source.memory_event_id in (select id from events)
            order by source.memory_event_id limit 500)
        ) order by mn.timestamp desc,mn.id desc)
        from (select * from summaries where session_id=a.id
          order by case when $8::text='lcm-summary' and id=$9::uuid then 0 else 1 end,
            case when $11=1 then searchable end desc,timestamp desc,id desc limit $11) mn
        join memory_nodes node on node.id=mn.id
      ),'[]'::jsonb) as "lcmSummaries"
    from authorized a left join capture_stats stats on stats.session_id=a.id`,
    [
      actor.userId,
      sessionIds,
      indexAvailable,
      embedding.model,
      embedding.dimensions,
      embedding.version,
      sessionIds.length === 1 && transcriptIds !== undefined,
      timeline ? (includedEvidence?.kind ?? null) : null,
      timeline ? (includedEvidence?.id ?? null) : null,
      sessionIds.length === 1 && transcriptIds
        ? [...new Set(transcriptIds)]
        : null,
      timeline ? 50 : 1
    ]
  );

const readProjectRecall = async (
  client: pg.PoolClient,
  actor: ActorContext,
  projectId: string,
  sessionIds: string[],
  embedding: CurrentEmbeddingConfig
): Promise<PersonalDesktopProjectRecall> => {
  const { rows } = await client.query<
    Omit<PersonalDesktopProjectRecall, "pendingRecall"> & {
      pendingRecall: PersonalDesktopProjectRecall["pendingRecall"] | null;
    }
  >(
    `${conversationCoverageSql(embedding, "project")}, project_stats as (
      select count(*)::int as conversation_count,
        count(*) filter(where searchable_count>0)::int as recallable_count,
        count(*) filter(where searchable_count=captured_count)::int as fully_recallable_count,
        count(*) filter(where pending_count>0)::int as pending_count,
        min(latest_capture) filter(where pending_count>0) as earliest_pending,
        max(latest_capture) filter(where pending_count>0) as latest_pending,
        min(latest_capture) filter(where searchable_count=captured_count) as earliest_available,
        max(latest_capture) filter(where searchable_count=captured_count) as latest_available
      from authorized a left join capture_stats coverage on coverage.session_id=a.id
    )
    select conversation_count as "conversationCount", recallable_count as "recallableCount",
      fully_recallable_count as "fullyRecallableCount",
      ${pendingRecallSql("stats.earliest_pending > stats.latest_available", "stats.latest_pending < stats.earliest_available")} as "pendingRecall"
    from project_stats stats`,
    [
      actor.userId,
      projectId,
      true,
      embedding.model,
      embedding.dimensions,
      embedding.version,
      true,
      sessionIds
    ]
  );
  const { pendingRecall, ...counts } = rows[0]!;
  return { ...counts, ...(pendingRecall && { pendingRecall }) };
};

const readQuestions = async (
  pool: pg.Pool,
  actor: ActorContext,
  sessionIds: Set<string>,
  provider: EnvelopeEncryptionProvider | undefined
) => {
  const { rows } = await pool.query<{
    id: string;
    created_at: Date;
    retrieval: { contentEncrypted?: boolean; personal_selection?: unknown };
  }>(
    `select q.id,q.created_at,jsonb_build_object(
        'contentEncrypted',q.retrieval->'contentEncrypted',
        'personal_selection',q.retrieval->'personal_selection'
      ) as retrieval from memory_questions q
      where ${personalRecallPredicate} and q.search_domain='project'
        and q.project_id is null and q.retrieval is not null
        and (q.recall_scope is null or q.recall_scope @> '{"kind":"projects","provenance":"accepted"}')
      order by q.created_at desc,q.id desc limit 500`,
    [actor.userId]
  );
  const matches = new Map<string, { sessionId: string; createdAt: string }>();
  const counts = new Map<string, number>();
  // Keep the caller in encrypted retrieval data. Only this bounded scan reads
  // that field, and only matching questions have their query text loaded.
  for (let index = 0; index < rows.length; index += 100) {
    const batch = rows.slice(index, index + 100);
    const encrypted = batch.filter((row) => row.retrieval.contentEncrypted);
    const decrypted =
      provider && encrypted.length
        ? (await decryptRecallRetrievals(pool, actor, provider, encrypted))
            .payloads
        : new Map<string, unknown>();
    for (const row of batch) {
      const retained = row.retrieval.contentEncrypted
        ? decrypted.get(row.id)
        : row.retrieval;
      if (
        !retained ||
        typeof retained !== "object" ||
        !("personal_selection" in retained)
      )
        continue;
      let selection;
      try {
        selection = authorizedPersonalSelectionSnapshot(
          retained.personal_selection,
          actor.userId
        );
      } catch {
        continue;
      }
      if (selection.version !== 1 || selection.target.kind !== "projects")
        continue;
      const sessionId = selection.target.callerSessionId;
      const count = counts.get(sessionId) ?? 0;
      if (!sessionIds.has(sessionId) || count >= 10) continue;
      matches.set(row.id, {
        sessionId,
        createdAt: row.created_at.toISOString()
      });
      counts.set(sessionId, count + 1);
    }
    if (
      counts.size === sessionIds.size &&
      [...counts.values()].every((count) => count === 10)
    )
      break;
  }
  if (!matches.size) return [];
  const { rows: textRows } = await pool.query<{ id: string; text: string }>(
    `select q.id,left(q.query,4096) as text from memory_questions q
      where ${personalRecallPredicate} and q.id=any($2::uuid[])
      order by q.created_at desc,q.id desc`,
    [actor.userId, [...matches.keys()]]
  );
  return textRows.map((row) => ({ ...row, ...matches.get(row.id)! }));
};

export async function readConversationRecall(
  pool: pg.Pool,
  actor: ActorContext,
  input: PersonalDesktopConversationRecallInput,
  options: ReadOptions
): Promise<PersonalDesktopConversationRecallData> {
  const embedding = currentEmbeddingConfig();
  const health = await options.embeddingStatus();
  const indexAvailable =
    health.healthy &&
    health.model === embedding.model &&
    health.dimensions === embedding.dimensions;
  const { projectId } = input;
  if (projectId) {
    return {
      conversations: [],
      indexAvailable,
      ...(indexAvailable && {
        projectRecall: await readCoverage(pool, (client) =>
          readProjectRecall(
            client,
            actor,
            projectId,
            input.sessionIds,
            embedding
          )
        )
      })
    };
  }
  const { rows } = await readCoverage(pool, (client) =>
    readConversationRows(
      client,
      actor,
      [...new Set(input.sessionIds)],
      embedding,
      indexAvailable,
      input.includeTimeline ?? false,
      input.includeEvidence,
      input.transcriptIds
    )
  );
  if (!rows.length) return { conversations: [], indexAvailable };

  const questionsBySession = new Map<
    string,
    PersonalDesktopConversationRecall["memoryQuestions"]
  >();
  // truncateDisplayText appends a three-character ellipsis after shortening.
  const previewText = (value: string) => truncateDisplayText(value, 4094);
  const text = async (
    sourceId: string,
    value: string,
    table: EncryptedFieldReference["sourceTable"],
    column: string,
    marker: string
  ) => {
    if (value !== marker) return previewText(value);
    const plaintext = await options
      .decryptText(actor, {
        sourceId,
        sourceTable: table,
        sourceColumn: column
      })
      .catch(() => null);
    return typeof plaintext === "string" ? previewText(plaintext) : null;
  };

  for (const { sessionId, ...question } of await readQuestions(
    pool,
    actor,
    new Set(rows.map((row) => row.sessionId)),
    options.envelopeEncryptionProvider
  )) {
    const entry = questionsBySession.get(sessionId) ?? [];
    const query = await text(
      question.id,
      question.text,
      "memory_questions",
      "query",
      "[koed encrypted memory question]"
    );
    if (query !== null)
      entry.push({
        id: question.id,
        text: query,
        createdAt: question.createdAt
      });
    questionsBySession.set(sessionId, entry);
  }

  const conversations = await Promise.all(
    rows.map(async (row): Promise<PersonalDesktopConversationRecall> => {
      const capture = row.latestCapture;
      const [latestCaptureText, events, summaries] = await Promise.all([
        capture
          ? text(
              capture.id,
              capture.text,
              "messages",
              "content",
              "[koed encrypted message]"
            )
          : null,
        Promise.all(
          row.memoryEvents.map(async ({ payload, ...event }) => {
            const content = payload.contentEncrypted
              ? await options
                  .decryptMemoryEventText(actor, event.id)
                  .catch(() => null)
              : payload.content;
            return typeof content === "string"
              ? { ...event, text: previewText(content) }
              : null;
          })
        ),
        Promise.all(
          row.lcmSummaries.map(async (summary) => {
            const body = await text(
              summary.id,
              summary.text,
              "memory_nodes",
              "summary_text",
              "[koed encrypted memory node]"
            );
            return body === null ? null : { ...summary, text: body };
          })
        )
      ]);
      return {
        sessionId: row.sessionId,
        captureCount: row.captureCount,
        ...(row.pendingRecall && { pendingRecall: row.pendingRecall }),
        ...(row.transcriptCoverage === null
          ? {}
          : { transcriptCoverage: row.transcriptCoverage }),
        searchableCaptureCount: row.searchableCaptureCount,
        lcmCaptureCount: row.lcmCaptureCount,
        latestCapture:
          capture && latestCaptureText !== null
            ? { ...capture, text: latestCaptureText }
            : null,
        latestSearchableAt: row.latestSearchableAt?.toISOString() ?? null,
        memoryEvents: events.filter((event) => event !== null),
        lcmSummaries: summaries.filter((summary) => summary !== null),
        memoryQuestions: questionsBySession.get(row.sessionId) ?? []
      };
    })
  );
  return { conversations, indexAvailable };
}
