import { localEmbeddingMatchSql } from "./embedding-provenance-sql.js";
import type { MemorySearchDomain } from "@koed-labs/core";
import {
  approvalConversationItemSql,
  semanticMemoryEventEligibleSql
} from "./approval-activity-sql.js";
import { globalRepositoryContextJoinSql } from "./global-repository-context-sql.js";
import {
  personalMemoryNodeHasSelectedSourcesSql,
  personalMemoryNodeSelectionSql
} from "./personal-derived-selection-sql.js";

export type RetrievalStageName =
  | "rollup_search"
  | "scoped_leaf_search"
  | "leaf_search"
  | "curated_memory_search"
  | "fresh_pending_search"
  | "raw_fallback_search";

// Any eligible summary must reach a source or an authored leaf in the selected
// session. Include ancestors so rollups and placeholders can still be tested by
// the full lineage and source-visibility checks below.
const sessionSummaryNodesSql = `session_summary_nodes as materialized (
    with recursive matching_nodes(id) as (
      (
        select node.id from memory_nodes node
        where node.session_id = ($14::jsonb->>'sessionId')::uuid
          and node.owner_user_id = $1 and node.visibility = 'personal'
          and node.invalidated_at is null and node.personal_deleted_at is null
        union
        select ref.memory_node_id from memory_events event
        join memory_node_sources ref on ref.memory_event_id = event.id
        where event.session_id = ($14::jsonb->>'sessionId')::uuid
        union
        select ref.memory_node_id from messages message
        join memory_node_sources ref on ref.message_id = message.id
        where message.session_id = ($14::jsonb->>'sessionId')::uuid
      )
      union
      select parent.id from matching_nodes child
      join memory_node_children edge on edge.child_memory_node_id = child.id
      join memory_nodes parent on parent.id = edge.parent_memory_node_id
      where parent.owner_user_id = $1 and parent.visibility = 'personal'
        and parent.invalidated_at is null and parent.personal_deleted_at is null
    )
    select id from matching_nodes
  ),`;

// Materialization keeps recursive lineage, parent selection and Global repository
// provenance at one evaluation per node when a summary spans many chunks.
const eligibleSummaryNodesSql = (
  domain: MemorySearchDomain,
  stage: RetrievalStageName,
  filter: string
) => {
  const options = { correlatedApprovalLookup: domain === "session" };
  return `eligible_summary_nodes as materialized (
    select node.id,
      ${domain === "global" ? "repo_context.contexts" : "null::jsonb"} as repository_contexts,
      array(
        select edge.parent_memory_node_id::text
        from memory_node_children edge
        where edge.child_memory_node_id = node.id
          and exists (
            select 1 from memory_nodes parent_node
            where parent_node.id = edge.parent_memory_node_id
              and parent_node.invalidated_at is null
              and parent_node.personal_deleted_at is null
              and parent_node.visibility = 'personal'
              and parent_node.owner_user_id = $1
              and ${personalMemoryNodeSelectionSql("parent_node.id", "$14", "$9", "$10", options)}
            -- Keep the lineage check correlated with an actual parent edge.
            offset 0
          )
        order by edge.parent_memory_node_id::text
      ) as parent_node_ids
    ${
      domain === "session"
        ? "from session_summary_nodes candidate join memory_nodes node on node.id = candidate.id"
        : "from memory_nodes node"
    }
    ${domain === "global" ? globalRepositoryContextJoinSql("summary", "$9", "$10", stage === "leaf_search") : ""}
    where node.owner_user_id = $1
      and node.visibility = 'personal'
      and node.invalidated_at is null and node.personal_deleted_at is null
      and node.kind = case when $8::text = 'rollup_search' then 'rollup' else 'leaf' end
      and ($8::text <> 'scoped_leaf_search' or node.id in (select child_memory_node_id from requested_children))
      and exists (
        select 1 from memory_embeddings embedding
        where embedding.memory_node_id = node.id and embedding.invalidated_at is null
          and ${filter}
      )
      and (
        ${personalMemoryNodeSelectionSql("node.id", "$14", "$9", "$10", options)}
        or (node.summary_model is null and ${personalMemoryNodeHasSelectedSourcesSql("node.id", "$14", "$9", "$10", options)})
      )
      and not exists (
        select 1 from memory_node_sources approval_node_source
        left join memory_events approval_event on approval_event.id = approval_node_source.memory_event_id
        left join messages approval_message on approval_message.id = approval_node_source.message_id
        where approval_node_source.memory_node_id = node.id
          and (
            not (${semanticMemoryEventEligibleSql("approval_event", options.correlatedApprovalLookup)})
            or case when approval_message.id is not null then exists (
              select 1 from conversation_items approval_item
              where approval_message.idempotency_key = 'message:' || coalesce(approval_item.metadata ->> 'canonicalConversationItemKey', approval_item.canonical_item_key, approval_item.logical_source_id, approval_item.id::text)
                and ${approvalConversationItemSql("approval_item")}
                ${options.correlatedApprovalLookup ? "offset 0" : ""}
            ) else false end
          )
        ${options.correlatedApprovalLookup ? "offset 0" : ""}
      )
      and not exists (
        select 1 from memory_node_sources ready_mns
        left join memory_events ready_ev on ready_ev.id = ready_mns.memory_event_id
        left join messages ready_msg on ready_msg.id = ready_mns.message_id
        where ready_mns.memory_node_id = node.id
          and not sync_session_recall_ready(coalesce(ready_ev.session_id, ready_msg.session_id))
      )
  ),`;
};

const sessionEmbeddingsSql = `session_embeddings as materialized (
    select embedding.*
    from memory_events event
    join memory_embeddings embedding on embedding.memory_event_id = event.id
    where event.session_id = ($14::jsonb->>'sessionId')::uuid
      and embedding.invalidated_at is null
    union all
    select embedding.*
    from messages message
    join memory_embeddings embedding on embedding.message_id = message.id
    where message.session_id = ($14::jsonb->>'sessionId')::uuid
      and embedding.invalidated_at is null
    union all
    select embedding.*
    from memory_embeddings embedding
    where embedding.curated_memory_assertion_id is not null
      and embedding.invalidated_at is null
      and embedding.owner_user_id = $1
  ),`;

// All stages bind the same parameters. Only scoped leaves consume the parent IDs ($11).
const requestedChildrenSql = `requested_children as (
  select edge.child_memory_node_id
  from memory_node_children edge
  join memory_nodes parent on parent.id = edge.parent_memory_node_id
  where edge.parent_memory_node_id = any($11::uuid[])
    and parent.owner_user_id = $1 and parent.visibility = 'personal'
    and parent.invalidated_at is null and parent.personal_deleted_at is null
),`;

export function personalSearchCandidatesSql(
  domain: MemorySearchDomain,
  stage: RetrievalStageName,
  checkCoverage = false
) {
  // A mixed query needs to distinguish missing coverage from zero hits.
  // Keep candidate admission scoped to the same authorised lineage.
  const filter = checkCoverage
    ? "embedding.personal_deleted_at is null and embedding.owner_user_id=$1 and embedding.visibility='personal'"
    : localEmbeddingMatchSql("embedding", 5, "recall");
  if (
    stage === "rollup_search" ||
    stage === "leaf_search" ||
    stage === "scoped_leaf_search"
  ) {
    return {
      summaryStage: true,
      ctes:
        requestedChildrenSql +
        (domain === "session" ? sessionSummaryNodesSql : "") +
        eligibleSummaryNodesSql(domain, stage, filter),
      // Keep the embedding lookup correlated so PostgreSQL starts with eligible nodes.
      from: `eligible_summary_nodes eligible_node
        join lateral (
          select embedding.* from memory_embeddings embedding
          where embedding.memory_node_id = eligible_node.id
            and embedding.invalidated_at is null
            and ${filter}
          offset 0
        ) me on true`,
      parentNodeIds: "eligible_node.parent_node_ids",
      repositoryContexts: "eligible_node.repository_contexts",
      contextJoin: ""
    };
  }
  const sessionEvents =
    domain === "session" &&
    (stage === "fresh_pending_search" || stage === "raw_fallback_search");
  return {
    summaryStage: false,
    ctes: requestedChildrenSql + (sessionEvents ? sessionEmbeddingsSql : ""),
    from: sessionEvents ? "session_embeddings me" : "memory_embeddings me",
    parentNodeIds: "array[]::text[]",
    repositoryContexts:
      domain === "global" ? "repo_context.contexts" : "null::jsonb",
    contextJoin:
      domain === "global"
        ? globalRepositoryContextJoinSql("direct", "$9", "$10")
        : ""
  };
}
