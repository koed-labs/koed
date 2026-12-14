import { privacyMaterializationSourceAdapters } from "@koed-labs/shared";

export const teamSourceAdapterValues = [
  privacyMaterializationSourceAdapters.map((adapter) => adapter.sourceKind),
  privacyMaterializationSourceAdapters.map((adapter) => adapter.artifactFormat),
  privacyMaterializationSourceAdapters.map(
    (adapter) => adapter.artifactFormatVersion
  )
] as const;

// All interpolated identifiers are fixed repository aliases, never request data.
export const privateHistoricalPrefixSql = (
  alias: "sibling" | "artifact" | "segment_artifact"
) => `(
  ${alias}.source_kind in ('antigravity','antigravity-app','codex','claude-code','pi')
  and ${alias}.source_component_id = case
    when ${alias}.parent_source_component_id='main' then 'history'
    else 'history.' || ${alias}.parent_source_component_id
  end
  and ${alias}.source_component_role='auxiliary'
  and ${alias}.journal_start_offset<${alias}.live_start_offset
  and ${alias}.journal_start_line<${alias}.live_start_line
)`;

export const teamSourceSetReadySql = (alias: "candidate" | "artifact") => `(
  ${alias}.source_set_finalized_at is not null or not exists (
    select 1 from conversation_source_artifacts sibling
     where sibling.owner_user_id=${alias}.owner_user_id
       and sibling.logical_source_id=${alias}.logical_source_id
       and sibling.source_generation_id=${alias}.source_generation_id
       and sibling.id<>${alias}.id
       and not (
         sibling.source_kind=${alias}.source_kind
         and ${privateHistoricalPrefixSql("sibling")}
         and (
           sibling.source_kind not in ('antigravity', 'antigravity-app')
           or (${alias}.journal_start_offset=${alias}.live_start_offset
             and ${alias}.journal_start_line=${alias}.live_start_line)
         )
       )
  )
)`;

export const antigravityCompletedFrontierSql = `
  select stop.segment_index, stop.source_end_offset, stop.source_end_line
    from conversation_source_consumer_cursors consumer
    join conversation_source_segments stop on stop.artifact_id=consumer.artifact_id
   where candidate.source_kind in ('antigravity','antigravity-app')
     and candidate.origin_key_status='active'
     and candidate.journal_start_offset=candidate.live_start_offset
     and candidate.journal_start_line=candidate.live_start_line
     and consumer.artifact_id=candidate.id
     and (
       (candidate.replica_role='origin_local' and consumer.consumer_kind='canonical_live')
       or (candidate.replica_role='hosted_personal' and consumer.consumer_kind='remote_processing')
     )
     and stop.segment_index<=consumer.segment_index
     and stop.source_end_offset<=consumer.source_offset
     and stop.source_end_line<=consumer.source_line
     and stop.signed_manifest ? 'antigravityCompletedTurn'
   order by stop.segment_index desc
   limit 1
`;

export const teamSourceLifecycleSql = `(
  (candidate.lifecycle='finalized'
   and (candidate.source_kind not in ('antigravity','antigravity-app') or stop.segment_index is not null))
  or (candidate.lifecycle='active' and source_grant.mode='continuous'
      and candidate.prior_generation_closure is not null and stop.segment_index is not null)
)`;

export const teamSourcePublicationTargetSql = (startParameter: 2 | 8 | 9) => `
  select candidate.id as artifact_id, candidate.source_kind, candidate.artifact_format,
         candidate.artifact_format_version, frontier.source_frontier_cursor,
         frontier.source_segment_count, frontier.through_segment_index,
         frontier.head_content_digest,
         candidate.source_kind in ('antigravity','antigravity-app') as needs_completed_turn_proof,
         case when candidate.lifecycle='finalized'
            and frontier.source_frontier_cursor=candidate.provider_cursor_offset
            and frontier.through_segment_index=candidate.current_journal_sequence
           then candidate.closure_hash else null end as source_closure_hash
    from conversation_source_artifacts anchor
    join conversation_source_artifacts candidate
      on candidate.owner_user_id=anchor.owner_user_id
     and candidate.session_id=anchor.session_id
     and candidate.logical_source_id=anchor.logical_source_id
     and candidate.source_component_id='main'
     and candidate.source_component_role='primary'
    left join lateral (${antigravityCompletedFrontierSql}) stop on true
    join lateral (
      select count(*)::integer as source_segment_count,
             max(segment.segment_index)::integer as through_segment_index,
             max(segment.source_end_offset)::bigint as source_frontier_cursor,
             (array_agg(segment.content_digest order by segment.segment_index desc))[1] as head_content_digest
        from conversation_source_segments segment
       where segment.artifact_id=candidate.id
         and (candidate.source_kind not in ('antigravity','antigravity-app') or (
           segment.segment_index<=stop.segment_index
           and segment.source_end_offset<=stop.source_end_offset
         ))
         and (
           (source_grant.mode='snapshot'
             and segment.segment_index<=source_grant.maximum_segment_index
             and segment.source_end_offset<=source_grant.maximum_source_offset)
           or source_grant.mode='continuous'
         )
    ) frontier on frontier.source_segment_count>0
      and frontier.source_segment_count=frontier.through_segment_index+1
   where anchor.id=source_grant.artifact_id
     and anchor.owner_user_id=source_grant.owner_user_id
     and anchor.session_id=source_grant.session_id
     and anchor.logical_source_id=source_grant.logical_source_id
     and ${teamSourceLifecycleSql}
     and ${teamSourceSetReadySql("candidate")}
     and exists (
       select 1 from unnest($${startParameter}::text[], $${startParameter + 1}::text[], $${startParameter + 2}::integer[])
         supported(source_kind, artifact_format, artifact_format_version)
        where supported.source_kind=candidate.source_kind
          and supported.artifact_format=candidate.artifact_format
          and supported.artifact_format_version=candidate.artifact_format_version
     )
     and (
       (source_grant.mode='snapshot' and candidate.id=anchor.id
        and frontier.through_segment_index=source_grant.maximum_segment_index
        and frontier.source_frontier_cursor=source_grant.maximum_source_offset)
       or (source_grant.mode='continuous' and candidate.source_kind=anchor.source_kind
        and (candidate.source_created_at, candidate.created_at, candidate.id)
         >= (anchor.source_created_at, anchor.created_at, anchor.id))
     )
   order by candidate.source_created_at desc, candidate.created_at desc, candidate.id desc
   limit 1
`;
