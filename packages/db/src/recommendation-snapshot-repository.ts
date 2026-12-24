import { createHash } from "node:crypto";
import type pg from "pg";
import type { EnvelopeEncryptionProvider } from "@koed-labs/shared";
import {
  approvalConversationItemSql,
  semanticMemoryEventEligibleSql
} from "./approval-activity-sql.js";
import { createDb } from "./connection.js";
import { CURRENT_CONVERSATION_PROJECTION_VERSION } from "./conversation-semantic-projection.js";
import { embeddingTableForDimensions } from "./embedding-coverage.js";
import { decryptAuthorizedEncryptedFieldPayloadWithClient } from "./encrypted-payload-repository.js";
import {
  personalGraphExclusionBlocksSql,
  personalProjectCatalogReadySql
} from "./personal-membership-selection-sql.js";
import {
  personalSessionProjectMembershipSql,
  personalSourceSelectionSql
} from "./personal-selection-sql.js";
import { createSettingsRepository } from "./settings-repository.js";
import { authorizePersonalApiTokenReadOnly } from "./user-api-token-repository.js";
import { isRecord } from "./value-helpers.js";

// Shared SQL aliases and parameters for the snapshot and incremental page.
// $1 owner, $3/$4 half-open window, $5 current Projection algorithm.
export const recommendationEventGuard = `(me.invalidated_at is null and me.personal_deleted_at is null
               and me.event_type='captured'
               and (me.include_in_embedding or me.include_in_lcm)
               and coalesce(me.projection_algorithm_version=$5, false)
               and coalesce(me.projection_policy_revision=(select revision from projection_policy_state where id=1), false)
               and pds_session_recall_ready(me.session_id)
               and ${semanticMemoryEventEligibleSql("me")})`;
export const recommendationLinkGuard = `coalesce(link.source_role='derived_from' and ci.owner_user_id=$1 and ci.visibility='personal' and ci.session_id=me.session_id
                  and ci.personal_deleted_at is null and ci.memory_excluded_at is null
                  and ci.event_time >= $3::timestamptz and ci.event_time < $4::timestamptz
                  and not ${approvalConversationItemSql("ci")}, false)`;

export interface RecommendationStorageContract {
  model: string;
  dimensions: number;
  version: string;
  artifactHash: string;
  tokenizer: string;
  inputTransform: string;
  pooling: string;
  normalization: string;
}

export interface RecommendationSnapshotLimits {
  sessions: number;
  events: number;
  nodes: number;
  links: number;
  vectors: number;
  statementTimeoutMs: number;
  readTimeoutMs: number;
}

export interface RecommendationSnapshotRequest {
  ownerUserId: string;
  projectIds: readonly string[];
  /** Also read main Conversations that belong to no named Project. This is a
   * separate choice by the User, never a fallback for a missing Project. */
  includeUnassigned?: boolean;
  from: string;
  until: string;
  tokenHash: string;
  contract: RecommendationStorageContract;
  limits: RecommendationSnapshotLimits;
}

interface SnapshotSession {
  id: string;
  logical_session_id: string;
  /** Empty only for an unassigned Conversation that was explicitly requested. */
  project_ids: string[];
  /** Members added one at a time, rather than through a Git Anchor or Folder. */
  direct_project_ids: string[];
  /** Selected Projects the User has excluded this Conversation from. */
  excluded_project_ids: string[];
  /** Earliest and latest retained event occurrence in the selected window. */
  first_activity_at: Date;
  last_activity_at: Date;
}

interface SnapshotEvent {
  id: string;
  session_id: string;
  occurred_at: Date;
  captured_at: Date;
  source_hash: string | null;
  include_in_embedding: boolean;
  include_in_lcm: boolean;
  payload: Record<string, unknown>;
}

interface SnapshotProjectionLink {
  event_id: string;
  source_id: string;
  eligible: boolean;
  source_hash: string | null;
  source_identity: string | null;
  event_time: Date | null;
  source_sequence: string | null;
  transport_chunk_count: number | null;
}

interface SnapshotNode {
  id: string;
  session_id: string;
  source_span_start: Date;
  source_span_end: Date;
  source_event_count: number;
  revision: string;
  source_hash: string | null;
  source_items_json: unknown;
  summary_structured_json: unknown;
  summary_text: string;
  body_text: string | null;
  context_event_id: string | null;
}

interface SnapshotNodeLink {
  node_id: string;
  event_id: string | null;
  source_order: number;
  has_other_source: boolean;
}

interface SnapshotEmbedding {
  source_id: string;
  source_hash: string;
  content_hash: string;
  input_hash: string;
  chunk_index: number;
  chunk_count: number;
  input_tokens: number | null;
  input_text: string | null;
  vector: unknown;
}

export interface RecommendationStorageSnapshot {
  sessions: SnapshotSession[];
  events: SnapshotEvent[];
  projectionLinks: SnapshotProjectionLink[];
  nodes: SnapshotNode[];
  nodeLinks: SnapshotNodeLink[];
  promptEmbeddings: SnapshotEmbedding[];
  leafEmbeddings: SnapshotEmbedding[];
  exclusions: {
    session_capture_policy: number;
    event_lifecycle_or_projection: number;
    event_unreadable: number;
    node_lifecycle_or_completion: number;
    node_unresolved_lineage: number;
    node_unreadable: number;
    prompt_embedding_inactive_or_contract: number;
    prompt_embedding_unreadable: number;
    leaf_embedding_inactive_or_contract: number;
    leaf_embedding_unreadable: number;
  };
}

// Suggestions are for Conversations the User started. A subagent belongs with
// its parent. Any named Project counts, including those outside the selection.
// A membership still waiting for its source, or in conflict, is not an absence.
const unassignedConversationSql = `(
  s.parent_session_id is null and s.parent_external_thread_id is null
  and s.thread_source is distinct from 'subagent'
  and coalesce(s.metadata->>'threadKind', s.metadata->>'thread_kind', 'conversation')='conversation'
  and coalesce(s.source_metadata->>'threadKind', s.source_metadata->>'thread_kind', 'conversation')='conversation'
  and s.metadata#>'{source,subagent}' is null and s.source_metadata#>'{source,subagent}' is null
  and not exists (
    select 1 from personal_named_projects assigned_project
     where assigned_project.owner_user_id=$1
       and ${personalSessionProjectMembershipSql("s", "assigned_project")})
  and not exists (
    select 1 from personal_project_inclusions held
      join personal_named_projects held_project on held_project.owner_user_id=held.owner_user_id
        and held_project.project_id=held.project_id and held_project.deleted_at is null
     where held.owner_user_id=$1 and held.logical_session_id=s.logical_session_id and held.removed_at is null
       and not exists (select 1 from personal_project_exclusions held_exclusion
         where held_exclusion.owner_user_id=$1 and held_exclusion.project_id=held.project_id
           and held_exclusion.logical_session_id=held.logical_session_id and held_exclusion.cleared_at is null))
  and not exists (
    select 1 from personal_membership_entities unresolved
      join personal_source_bindings unresolved_source on unresolved_source.binding_id=unresolved.source_binding_id
        and unresolved_source.owner_user_id=unresolved.owner_user_id
     where unresolved.owner_user_id=$1 and unresolved.entity_kind='direct' and unresolved.state<>'available'
       and unresolved_source.local_session_id=s.id))`;

export class RecommendationSnapshotError extends Error {}

class RecommendationSnapshotLimitError extends RecommendationSnapshotError {
  constructor(resource: keyof RecommendationSnapshotLimits, limit: number) {
    super(
      `Snapshot exceeds a resource limit (${resource}, limit ${limit}); narrow the approved window or Project selection`
    );
  }
}

function bounded<T>(
  rows: T[],
  resource: keyof RecommendationSnapshotLimits,
  limit: number,
  alreadyRead = 0
): T[] {
  if (alreadyRead + rows.length > limit)
    throw new RecommendationSnapshotLimitError(resource, limit);
  return rows;
}

function activeRows<T extends { eligible: boolean }>(rows: T[]) {
  return rows.filter((row) => row.eligible);
}

interface PendingNode extends Omit<
  SnapshotNode,
  "source_items_json" | "summary_structured_json" | "summary_text" | "body_text"
> {
  eligible: boolean;
}

export function currentRecommendationLeafLineage(
  node: Pick<
    SnapshotNode,
    | "source_span_start"
    | "source_span_end"
    | "source_event_count"
    | "session_id"
    | "context_event_id"
  >,
  links: readonly SnapshotNodeLink[],
  eventForId: (id: string) => SnapshotEvent | undefined
) {
  if (
    !(node.source_span_start instanceof Date) ||
    !(node.source_span_end instanceof Date) ||
    !links.length ||
    links.length !== node.source_event_count
  )
    return undefined;
  const sourceIds = new Set<string>();
  const sources: SnapshotEvent[] = [];
  for (const [order, link] of links.entries()) {
    const source = link.event_id ? eventForId(link.event_id) : undefined;
    if (
      !source ||
      link.source_order !== order ||
      link.has_other_source ||
      !source.include_in_lcm ||
      source.session_id !== node.session_id ||
      source.captured_at < node.source_span_start ||
      source.captured_at > node.source_span_end ||
      sourceIds.has(source.id)
    )
      return undefined;
    sourceIds.add(source.id);
    sources.push(source);
  }
  if (
    sources[0]!.captured_at.getTime() !== node.source_span_start.getTime() ||
    sources.at(-1)!.captured_at.getTime() !== node.source_span_end.getTime()
  )
    return undefined;
  const context = node.context_event_id
    ? eventForId(node.context_event_id)
    : undefined;
  if (
    node.context_event_id &&
    (!context ||
      !context.include_in_lcm ||
      context.session_id !== node.session_id ||
      !(context.captured_at >= node.source_span_end) ||
      sourceIds.has(context.id))
  )
    return undefined;
  return { sources, context };
}

/**
 * Operator-only evaluation read. All selected data and authorization decisions
 * share one connection and one database snapshot, including decryption lookups.
 */
export async function readRecommendationStorageSnapshot(
  pool: Pick<pg.Pool, "connect">,
  request: RecommendationSnapshotRequest,
  provider?: EnvelopeEncryptionProvider,
  observeRead?: (elapsedMs: number) => void
): Promise<RecommendationStorageSnapshot> {
  const client = await pool.connect();
  const startedAt = Date.now();
  const { ownerUserId, projectIds, from, until, contract, limits } = request;
  const actor = { userId: ownerUserId };
  const checkReadDeadline = () => {
    if (Date.now() - startedAt > limits.readTimeoutMs)
      throw new RecommendationSnapshotLimitError(
        "readTimeoutMs",
        limits.readTimeoutMs
      );
  };
  const query = async <T extends pg.QueryResultRow>(
    sql: string,
    values: unknown[] = []
  ) => {
    checkReadDeadline();
    const start = performance.now();
    const rows = (await client.query<T>(sql, values)).rows;
    observeRead?.(performance.now() - start);
    return rows;
  };
  try {
    await client.query("begin isolation level repeatable read read only");
    await query("select set_config('statement_timeout', $1, true)", [
      String(limits.statementTimeoutMs)
    ]);
    const db = createDb(client);
    if (
      !(await authorizePersonalApiTokenReadOnly(
        db,
        ownerUserId,
        request.tokenHash
      ))
    )
      throw new RecommendationSnapshotError(
        "Personal API Token does not authorize the requested User"
      );
    const projects = await query<{ project_id: string }>(
      `select p.project_id from personal_named_projects p
        where p.owner_user_id=$1 and p.project_id=any($2::uuid[])
          and p.deleted_at is null and ${personalProjectCatalogReadySql("p")}`,
      [ownerUserId, projectIds]
    );
    if (!projectIds.length || projects.length !== new Set(projectIds).size)
      throw new RecommendationSnapshotError(
        "Requested named Projects are unavailable for this User"
      );
    // An unresolved Project or rule could cover any Conversation.
    if (
      request.includeUnassigned &&
      (
        await query(
          `select 1 from personal_membership_entities
            where owner_user_id=$1 and entity_kind in ('project','rule') and state<>'available' limit 1`,
          [ownerUserId]
        )
      ).length
    )
      throw new RecommendationSnapshotError(
        "Project membership is still being resolved, so unassigned Conversations cannot be identified"
      );

    const candidates = bounded(
      await query<SnapshotSession>(
        `select s.id, s.logical_session_id,
              coalesce(membership.project_ids, '{}') as project_ids,
              coalesce(direct.project_ids, '{}') as direct_project_ids,
              coalesce(excluded.project_ids, '{}') as excluded_project_ids,
              observed.first_activity_at, observed.last_activity_at
         from sessions s
         cross join lateral (
           select array_agg(p.project_id order by p.project_id) as project_ids
             from personal_named_projects p
             where p.project_id=any($2::uuid[])
               and ${personalSessionProjectMembershipSql("s", "p")}
         ) membership
         cross join lateral (
           select array_agg(distinct i.project_id order by i.project_id) as project_ids
             from personal_project_inclusions i
             where i.owner_user_id=$1 and i.logical_session_id=s.logical_session_id
               and i.removed_at is null and i.project_id=any(membership.project_ids)
         ) direct
         cross join lateral (
           select array_agg(p.project_id order by p.project_id) as project_ids
             from personal_named_projects p
             where p.owner_user_id=$1 and p.project_id=any($2::uuid[])
               and (exists (select 1 from personal_project_exclusions e
                     where e.owner_user_id=$1 and e.project_id=p.project_id
                       and e.logical_session_id=s.logical_session_id and e.cleared_at is null)
                 or ${personalGraphExclusionBlocksSql("s", "p.owner_user_id", "p.project_id")})
         ) excluded
         cross join lateral (
           select min(activity.at) as first_activity_at, max(activity.at) as last_activity_at
             from (
               select coalesce(me.source_event_time, me.captured_at) as at from memory_events me
                where me.session_id=s.id and me.owner_user_id=$1 and me.visibility='personal'
                  and me.invalidated_at is null and me.personal_deleted_at is null
               union all
               select coalesce(ci.event_time, ci.observed_at, ci.created_at) from conversation_items ci
                where ci.session_id=s.id and ci.owner_user_id=$1 and ci.visibility='personal'
                  and ci.personal_deleted_at is null and ci.memory_excluded_at is null
                  and not ${approvalConversationItemSql("ci")}
             ) activity where activity.at >= $3::timestamptz and activity.at < $4::timestamptz
         ) observed
         where s.owner_user_id=$1 and ${personalSourceSelectionSql("s", "$5")}
           and (membership.project_ids is not null or ($6::boolean and ${unassignedConversationSql}))
           and observed.first_activity_at is not null
         order by s.logical_session_id limit $7`,
        [
          ownerUserId,
          projectIds,
          from,
          until,
          JSON.stringify({ ownerUserId, searchDomain: "global" }),
          request.includeUnassigned === true,
          limits.sessions + 1
        ]
      ),
      "sessions",
      limits.sessions
    );
    const settings = createSettingsRepository(db);
    const sessions: SnapshotSession[] = [];
    for (const row of candidates) {
      checkReadDeadline();
      const policy = await settings.getEffectiveCapturePolicy(
        actor,
        { sessionId: row.id },
        startedAt
      );
      if (
        policy.captureState === "enabled" &&
        policy.visibility === "personal" &&
        !policy.paused
      )
        sessions.push(row);
    }
    const sessionIds = sessions.map(({ id }) => id);

    // Apply owner, active Personal lifecycle, and current Projection checks
    // before hydration. Return masked rows to count exclusion without text.
    const eventCandidates = bounded(
      await query<
        Omit<SnapshotEvent, "payload"> & {
          eligible: boolean;
        }
      >(
        `select e.id, e.session_id, e.occurred_at, e.captured_at, e.source_hash,
              e.include_in_embedding, e.include_in_lcm, e.eligible
         from (
           select me.*, coalesce(me.source_event_time, me.captured_at) as occurred_at,
             ${recommendationEventGuard} as eligible
           from memory_events me
           where me.owner_user_id=$1 and me.visibility='personal' and me.session_id=any($2::uuid[])
             and coalesce(me.source_event_time, me.captured_at) >= $3::timestamptz
             and coalesce(me.source_event_time, me.captured_at) < $4::timestamptz
         ) e order by e.session_id, e.occurred_at, e.id limit $6`,
        [
          ownerUserId,
          sessionIds,
          from,
          until,
          CURRENT_CONVERSATION_PROJECTION_VERSION,
          limits.events + 1
        ]
      ),
      "events",
      limits.events
    );
    const eligibleEvents = activeRows(eventCandidates);
    const projectionLinks = bounded(
      await query<SnapshotProjectionLink>(
        `select link.memory_event_id as event_id, ci.id as source_id,
              guard.eligible,
              case when guard.eligible then ci.source_hash end as source_hash,
              case when guard.eligible then coalesce(ci.metadata->>'canonicalConversationItemKey', ci.canonical_item_key) end as source_identity,
              case when guard.eligible then ci.event_time end as event_time,
              case when guard.eligible then ci.source_sequence::text end as source_sequence,
              case when guard.eligible then ci.transport_chunk_count end as transport_chunk_count
         from memory_event_sources link
         join conversation_items ci on ci.id=link.conversation_item_id
         join memory_events me on me.id=link.memory_event_id
         cross join lateral (
           select ${recommendationLinkGuard} as eligible
         ) guard
         where link.memory_event_id=any($2::uuid[])
           and link.source_role is distinct from 'supporting_context'
         order by link.memory_event_id, link.source_order, ci.id limit $5`,
        [
          ownerUserId,
          eligibleEvents.map(({ id }) => id),
          from,
          until,
          limits.links + 1
        ]
      ),
      "links",
      limits.links
    );
    const eventsWithDeniedLinks = new Set(
      projectionLinks
        .filter(({ eligible }) => !eligible)
        .map(({ event_id }) => event_id)
    );
    const linkedEvents = new Set(
      projectionLinks.map(({ event_id }) => event_id)
    );

    const decrypt = async (reference: {
      sourceTable: "memory_nodes" | "memory_events" | "memory_embeddings";
      sourceId: string;
      sourceColumn: string;
    }) => {
      if (!provider) return null;
      checkReadDeadline();
      const value = await decryptAuthorizedEncryptedFieldPayloadWithClient(
        client,
        actor,
        provider,
        reference
      );
      return value?.plaintext ?? null;
    };
    const linkedEventRows = eligibleEvents.filter(
      (event) =>
        linkedEvents.has(event.id) && !eventsWithDeniedLinks.has(event.id)
    );
    const payloads = new Map(
      (
        await query<{ id: string; payload: unknown }>(
          `select id, payload from memory_events where owner_user_id=$1 and visibility='personal'
         and personal_deleted_at is null and invalidated_at is null and id=any($2::uuid[])`,
          [ownerUserId, linkedEventRows.map(({ id }) => id)]
        )
      ).map(({ id, payload }) => [id, payload])
    );
    const events: SnapshotEvent[] = [];
    let unreadableEvents = 0;
    for (const event of linkedEventRows) {
      const value = payloads.get(event.id);
      const payload =
        isRecord(value) && value.contentEncrypted === true
          ? await decrypt({
              sourceTable: "memory_events",
              sourceId: event.id,
              sourceColumn: "payload"
            })
          : value;
      if (
        !isRecord(payload) ||
        typeof payload.content !== "string" ||
        payload.content === "[koed encrypted memory event]"
      ) {
        unreadableEvents++;
        continue;
      }
      const { eligible: _eligible, ...record } = event;
      events.push({ ...record, payload });
    }

    // Use captured times for span integrity (the writer's clock) and source
    // occurrence times for the history window. Old Leaves with no resolved
    // event in this sample cannot contribute.
    const candidateNodes = bounded(
      await query<PendingNode>(
        `select mn.id, mn.session_id, mn.source_span_start, mn.source_span_end,
              mn.source_event_count, mn.summary_embedding_revision as revision,
              mn.source_hash, context.memory_event_id as context_event_id,
              (mn.invalidated_at is null and mn.personal_deleted_at is null
                and mn.kind='leaf' and mn.depth=0 and mn.summary_model is not null
                and mn.summary_prompt_version is not null
                and mn.summary_structured_schema_version='lcm-semantic-summary-v1'
                and not exists(select 1 from memory_node_children child where child.parent_memory_node_id=mn.id)) as eligible
         from memory_nodes mn
         left join memory_node_context_events context on context.memory_node_id=mn.id
         where mn.owner_user_id=$1 and mn.visibility='personal' and mn.session_id=any($2::uuid[])
           and (exists (select 1 from memory_node_sources link
                         where link.memory_node_id=mn.id and link.memory_event_id=any($3::uuid[]))
                or mn.kind='rollup' and mn.source_span_end >= $4::timestamptz
                   and mn.source_span_start < $5::timestamptz)
         order by mn.id limit $6`,
        [
          ownerUserId,
          sessionIds,
          eligibleEvents.map(({ id }) => id),
          from,
          until,
          limits.nodes + 1
        ]
      ),
      "nodes",
      limits.nodes
    );
    const eligibleNodes = activeRows(candidateNodes);
    const nodeLinks = bounded(
      await query<SnapshotNodeLink>(
        `select memory_node_id as node_id, memory_event_id as event_id, source_order,
              message_id is not null or tool_event_id is not null as has_other_source
         from memory_node_sources where memory_node_id=any($1::uuid[])
         order by memory_node_id, source_order limit $2`,
        [
          eligibleNodes.map(({ id }) => id),
          limits.links - projectionLinks.length + 1
        ]
      ),
      "links",
      limits.links,
      projectionLinks.length
    );
    const linksByNode = new Map<string, SnapshotNodeLink[]>();
    for (const link of nodeLinks) {
      const group = linksByNode.get(link.node_id) ?? [];
      group.push(link);
      linksByNode.set(link.node_id, group);
    }
    const eventMap = new Map(events.map((event) => [event.id, event]));
    const linkedNodes = eligibleNodes.filter((node) =>
      currentRecommendationLeafLineage(
        node,
        linksByNode.get(node.id) ?? [],
        (id) => eventMap.get(id)
      )
    );
    const nodeContents = await query<
      Pick<
        SnapshotNode,
        | "id"
        | "summary_text"
        | "body_text"
        | "summary_structured_json"
        | "source_items_json"
      >
    >(
      `select id, summary_text, body_text, summary_structured_json, source_items_json
         from memory_nodes where owner_user_id=$1 and visibility='personal'
           and personal_deleted_at is null and invalidated_at is null and id=any($2::uuid[])`,
      [ownerUserId, linkedNodes.map(({ id }) => id)]
    );
    const contentByNode = new Map(
      nodeContents.map((content) => [content.id, content])
    );
    const nodes: SnapshotNode[] = [];
    const marker = "[koed encrypted memory node]";
    for (const node of linkedNodes) {
      const content = contentByNode.get(node.id);
      if (!content) continue;
      const field = (
        name:
          | "summary_text"
          | "body_text"
          | "source_items_json"
          | "summary_structured_json"
      ) => {
        const value = content[name];
        return value === marker ||
          (isRecord(value) && value.contentEncrypted === true)
          ? decrypt({
              sourceTable: "memory_nodes",
              sourceId: node.id,
              sourceColumn: name
            })
          : value;
      };
      const summary = await field("summary_text");
      const body = await field("body_text");
      const items = await field("source_items_json");
      const structured = await field("summary_structured_json");
      if (
        typeof summary !== "string" ||
        !summary.trim() ||
        summary === marker ||
        (content.body_text !== null && typeof body !== "string") ||
        body === marker ||
        !Array.isArray(items) ||
        !isRecord(structured)
      )
        continue;
      const { eligible: _eligible, ...record } = node;
      nodes.push({
        ...record,
        summary_text: summary,
        body_text: typeof body === "string" ? body : null,
        source_items_json: items,
        summary_structured_json: structured
      });
    }

    const vectorTable = embeddingTableForDimensions(contract.dimensions);
    const loadEmbeddings = async (
      kind: "memory_event_id" | "memory_node_id",
      ids: string[],
      limit: number
    ) => {
      const rows = bounded(
        await query<
          Omit<SnapshotEmbedding, "vector"> & {
            eligible: boolean;
            vector_text: string | null;
            id: string;
          }
        >(
          `select me.id, me.${kind} as source_id, me.source_hash,
                me.embedding_source_content_hash as content_hash, me.embedding_input_hash as input_hash,
                me.source_chunk_index as chunk_index, me.source_chunk_count as chunk_count,
                me.input_token_count as input_tokens, guard.eligible,
                case when guard.eligible then me.source_text end as input_text,
                case when guard.eligible then v.embedding::text end as vector_text
           from memory_embeddings me
           left join ${vectorTable} v on v.memory_embedding_id=me.id
           cross join lateral (
             select coalesce(me.invalidated_at is null and me.personal_deleted_at is null
                  and me.embedding_model=$3 and me.embedding_dimensions=$4 and me.embedding_version=$5
                  and me.model_artifact_hash=$6 and me.tokenizer=$7 and me.input_transform=$8
                  and me.pooling=$9 and me.normalization=$10
                  and me.queryable_vector_strategy='trusted_backend_pgvector_v1'
                  and me.search_boundary='owner_user_dynamic_grants'
                  and num_nonnulls(me.memory_event_id,me.memory_node_id,me.message_id,me.curated_memory_assertion_id)=1
                  and v.embedding is not null, false) as eligible
           ) guard
           where me.owner_user_id=$1 and me.visibility='personal' and me.${kind}=any($2::uuid[])
           order by me.${kind}, me.source_chunk_index, me.id limit $11`,
          [
            ownerUserId,
            ids,
            contract.model,
            contract.dimensions,
            contract.version,
            contract.artifactHash,
            contract.tokenizer,
            contract.inputTransform,
            contract.pooling,
            contract.normalization,
            limit + 1
          ]
        ),
        "vectors",
        limits.vectors,
        limits.vectors - limit
      );
      const eligible = activeRows(rows);
      const available: SnapshotEmbedding[] = [];
      for (const row of eligible) {
        if (!row.vector_text) continue;
        const input =
          row.input_text === "[koed encrypted embedding source]"
            ? await decrypt({
                sourceTable: "memory_embeddings",
                sourceId: row.id,
                sourceColumn: "source_text"
              })
            : row.input_text;
        if (typeof input !== "string") continue;
        const {
          id: _id,
          eligible: _eligible,
          vector_text: vectorText,
          ...record
        } = row;
        available.push({
          ...record,
          input_text: typeof input === "string" ? input : null,
          vector: JSON.parse(vectorText!) as unknown
        });
      }
      return {
        available,
        excluded: rows.length - eligible.length,
        unreadable: eligible.length - available.length,
        read: rows.length
      };
    };
    const promptVectors = await loadEmbeddings(
      "memory_event_id",
      events
        .filter(
          (event) =>
            event.include_in_embedding && event.payload.actor === "user"
        )
        .map(({ id }) => id),
      limits.vectors
    );
    const leafVectors = await loadEmbeddings(
      "memory_node_id",
      nodes.map(({ id }) => id),
      limits.vectors - promptVectors.read
    );
    checkReadDeadline();
    await client.query("rollback");
    return {
      sessions,
      events,
      projectionLinks,
      nodes,
      nodeLinks,
      promptEmbeddings: promptVectors.available,
      leafEmbeddings: leafVectors.available,
      exclusions: {
        session_capture_policy: candidates.length - sessions.length,
        event_lifecycle_or_projection:
          eventCandidates.length -
          eligibleEvents.length +
          eligibleEvents.length -
          events.length -
          unreadableEvents,
        event_unreadable: unreadableEvents,
        node_lifecycle_or_completion:
          candidateNodes.length - eligibleNodes.length,
        node_unresolved_lineage: eligibleNodes.length - linkedNodes.length,
        node_unreadable: linkedNodes.length - nodes.length,
        prompt_embedding_inactive_or_contract: promptVectors.excluded,
        prompt_embedding_unreadable: promptVectors.unreadable,
        leaf_embedding_inactive_or_contract: leafVectors.excluded,
        leaf_embedding_unreadable: leafVectors.unreadable
      }
    };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    if (isRecord(error) && error.code === "57014")
      throw new RecommendationSnapshotLimitError(
        "statementTimeoutMs",
        limits.statementTimeoutMs
      );
    throw error;
  } finally {
    client.release();
  }
}

export const recommendationTokenHash = (pepper: string, token: string) =>
  createHash("sha256").update(pepper).update(token).digest("hex");
