import type pg from "pg";
import { countTokensForModel, tokenCounterIdentity } from "@koed-labs/core";
import { semanticMemoryEventEligibleSql } from "./approval-activity-sql.js";
import {
  CURRENT_CONVERSATION_PROJECTION_VERSION,
  type ConversationSemanticProjectionChunk,
  type ConversationSemanticProjectionItem,
  type ConversationSemanticUnitType,
  type SemanticBundleSealReason
} from "./conversation-semantic-projection.js";

// A signed event can arrive before display Projection runs. Only skip the
// semantic output for this exact chunk. The display rows and any remaining
// chunks must still be processed. Embedding reuse has its own receipt check.
export async function hasImportedProjection(
  client: pg.PoolClient,
  input: {
    first: ConversationSemanticProjectionItem;
    chunk: ConversationSemanticProjectionChunk;
    unitType: ConversationSemanticUnitType;
    actor: string;
    sealedReason: SemanticBundleSealReason;
    embeddingContent: string;
    lcmContent: string;
    includeInEmbedding: boolean;
    includeInLcm: boolean;
    model?: string | null;
  }
) {
  const { first, chunk } = input;
  const counter = countTokensForModel(chunk.content, {
    model: input.model ?? "gpt-5.4-mini"
  });
  const result = await client.query(
    `select 1 from memory_events me
      join pds_memory_event_mappings mapping on mapping.memory_event_id=me.id
      join pds_portable_artifacts artifact on artifact.group_id=mapping.group_id
        and artifact.work_identity=mapping.logical_event_id
        and artifact.owner_user_id=me.owner_user_id and artifact.local_session_id=me.session_id
        and artifact.source_fingerprint=mapping.source_fingerprint
        and artifact.source_closure_hash=mapping.source_closure_hash
        and artifact.artifact_class='memory_event/v1' and artifact.state='imported'
      join pds_retained_packages package on package.group_id=artifact.group_id
        and package.package_id=artifact.source_package_id and package.state='ready'
        and package.owner_user_id=me.owner_user_id and package.source_manifest_hash=artifact.source_manifest_hash
        and package.source_fingerprint=mapping.source_fingerprint and package.source_closure_hash=mapping.source_closure_hash
      where me.owner_user_id=$1 and me.session_id=$2 and me.visibility='personal'
        and me.invalidated_at is null and me.personal_deleted_at is null
        and me.source_hash='pds-artifact:'||mapping.logical_event_id
        and me.projection_algorithm_version=$3 and me.projection_policy_key=$4
        and me.projection_policy_revision=$5 and me.token_counter=$6 and me.token_count=$7
        and me.event_type='captured' and me.payload @> $8::jsonb and me.seal_reason=$9
        and me.include_in_embedding=$10 and me.include_in_lcm=$11
        and me.source_event_time=$12 and me.source_sequence=$13
        and (select array_agg(mes.conversation_item_id order by mes.source_order)
          from memory_event_sources mes where mes.memory_event_id=me.id)=$14::uuid[]
        and ${semanticMemoryEventEligibleSql("me")}
      limit 1`,
    [
      first.row.owner_user_id,
      first.row.session_id,
      CURRENT_CONVERSATION_PROJECTION_VERSION,
      first.projectionPolicyKey,
      first.projectionPolicyRevision,
      tokenCounterIdentity(counter),
      counter.tokens,
      JSON.stringify({
        actor: input.actor,
        rawEventType: input.unitType,
        content: chunk.content,
        metadata: {
          embeddingContent: input.embeddingContent,
          lcmContent: input.lcmContent,
          sourceChunkIndex: chunk.chunkIndex,
          sourceChunkCount: chunk.chunkCount
        }
      }),
      input.sealedReason,
      input.includeInEmbedding,
      input.includeInLcm,
      chunk.sourceEventTime,
      chunk.sourceSequence,
      chunk.sourceIds
    ]
  );
  return result.rowCount === 1;
}
