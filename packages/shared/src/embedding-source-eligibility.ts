// These SQL expressions also run in the stopped installer, which cannot
// load the database package. Keep eligibility identical on both paths.
type MemoryEventAlias = "me" | "ev" | "source_ev" | "approval_event";

const approvalActivityMetadataSql = (metadata: string): string => `(
  coalesce(${metadata} ->> 'approvalReview', 'false') = 'true'
  or coalesce(${metadata} ->> 'approvalHelperConversation', 'false') = 'true'
  or ${metadata} ? 'approvalActivity'
  or ${metadata} ? 'approvalKind'
  or ${metadata} ? 'providerApprovalKind'
  or lower(btrim(coalesce(${metadata} ->> 'transcriptType', ''))) like 'approval\\_%' escape '\\'
  or lower(btrim(coalesce(${metadata} ->> 'toolEventKind', ''))) in (
    'approval_request',
    'request_approval',
    'exec_command_approval_request',
    'apply_patch_approval_request',
    'approval_decision',
    'approval_response',
    'approval_result',
    'automatic_approval_decision',
    'auto_approval_decision',
    'approval_tool_result',
    'approval_specific_tool_result'
  )
)`;

/**
 * SQL counterpart to classifyApprovalActivity for semantic Memory Event reads.
 * The alias union is closed so callers cannot interpolate user-controlled SQL.
 */
export const semanticMemoryEventEligibleSql = (
  alias: MemoryEventAlias,
  correlatedLookup: boolean | "dispatch" = false
): string => `
  not ${approvalActivityMetadataSql(
    correlatedLookup === "dispatch"
      ? "activity.metadata"
      : `coalesce(${alias}.payload -> 'metadata', '{}'::jsonb)`
  )}
  and not exists (
    select 1
    from memory_event_sources approval_source
    ${
      correlatedLookup === "dispatch"
        ? `cross join lateral (
          -- Extract large JSON values once for all approval predicates.
          select ci.metadata #> '{}' as metadata
          from conversation_items ci
          where ci.id = approval_source.conversation_item_id
          offset 0
        ) approval_item`
        : `join conversation_items approval_item
          on approval_item.id = approval_source.conversation_item_id`
    }
    where approval_source.memory_event_id = ${alias}.id
      and ${approvalConversationItemSql("approval_item")}
    ${correlatedLookup ? "offset 0" : ""}
  )
`;

type ApprovalItemAlias = "ci" | "approval_item";
const qualifier = (alias?: ApprovalItemAlias) => (alias ? `${alias}.` : "");

export const approvalMessageKeySql = (alias?: ApprovalItemAlias) => {
  const q = qualifier(alias);
  return `'message:' || coalesce(${q}metadata->>'canonicalConversationItemKey', ${q}canonical_item_key, ${q}logical_source_id, ${q}id::text)`;
};

// The index uses a fixed-width key; callers must also check exact equality.
export const approvalMessageKeyHashSql = (alias?: ApprovalItemAlias) =>
  `md5(${approvalMessageKeySql(alias)})`;

export const approvalConversationItemSql = (
  alias?: ApprovalItemAlias
): string =>
  approvalActivityMetadataSql(
    `coalesce(${qualifier(alias)}metadata, '{}'::jsonb)`
  );

/** Reconciled bundles and summaries are expansion aids, not the assertion's contributing evidence. */
export const contributingCuratedMemorySourceSql = (
  alias: string
): string => `${alias}.source_role in (
  'primary_evidence','supporting_evidence','superseding_evidence','conflicting_evidence'
)`;

export const curatedMemoryActiveEvidenceRowsSql = (
  assertionAlias: string,
  prefix: string
): string => `
  select
    coalesce(${prefix}_ci.session_id, ${prefix}_me.session_id, ${prefix}_node_me.session_id) as source_session_id,
    coalesce(
      ${prefix}_ci_session.repository_override_identity, ${prefix}_ci_session.repository_automatic_identity,
      ${prefix}_me_session.repository_override_identity, ${prefix}_me_session.repository_automatic_identity,
      ${prefix}_node_session.repository_override_identity, ${prefix}_node_session.repository_automatic_identity
    ) as source_repository_identity,
    coalesce(
      ${prefix}_ci.event_time,
      ${prefix}_ci.observed_at,
      ${prefix}_ci.created_at,
      ${prefix}_me.source_event_time,
      ${prefix}_me.captured_at,
      ${prefix}_me.created_at,
      ${prefix}_node_me.source_event_time,
      ${prefix}_node_me.captured_at,
      ${prefix}_node_me.created_at
    ) as source_event_time
  from curated_memory_sources ${prefix}_cms
  left join conversation_items ${prefix}_ci
    on ${prefix}_ci.id = ${prefix}_cms.conversation_item_id
    and ${prefix}_ci.owner_user_id = ${assertionAlias}.owner_user_id
    and ${prefix}_ci.visibility = 'personal'
    and ${prefix}_ci.personal_deleted_at is null
    and ${prefix}_ci.memory_excluded_at is null
  left join sessions ${prefix}_ci_session
    on ${prefix}_ci_session.id = ${prefix}_ci.session_id
    and ${prefix}_ci_session.owner_user_id = ${assertionAlias}.owner_user_id
    and ${prefix}_ci_session.personal_deleted_at is null
  left join memory_events ${prefix}_me
    on ${prefix}_me.id = ${prefix}_cms.memory_event_id
    and ${prefix}_me.owner_user_id = ${assertionAlias}.owner_user_id
    and ${prefix}_me.visibility = 'personal'
    and ${prefix}_me.invalidated_at is null
    and ${prefix}_me.personal_deleted_at is null
  left join sessions ${prefix}_me_session
    on ${prefix}_me_session.id = ${prefix}_me.session_id
    and ${prefix}_me_session.owner_user_id = ${assertionAlias}.owner_user_id
    and ${prefix}_me_session.personal_deleted_at is null
  left join memory_nodes ${prefix}_mn
    on ${prefix}_mn.id = ${prefix}_cms.lcm_node_id
    and ${prefix}_mn.owner_user_id = ${assertionAlias}.owner_user_id
    and ${prefix}_mn.visibility = 'personal'
    and ${prefix}_mn.invalidated_at is null
    and ${prefix}_mn.personal_deleted_at is null
  left join memory_node_sources ${prefix}_mns
    on ${prefix}_mns.memory_node_id = ${prefix}_mn.id
  left join memory_events ${prefix}_node_me
    on ${prefix}_node_me.id = ${prefix}_mns.memory_event_id
    and ${prefix}_node_me.owner_user_id = ${assertionAlias}.owner_user_id
    and ${prefix}_node_me.visibility = 'personal'
    and ${prefix}_node_me.invalidated_at is null
    and ${prefix}_node_me.personal_deleted_at is null
  left join sessions ${prefix}_node_session
    on ${prefix}_node_session.id = ${prefix}_node_me.session_id
    and ${prefix}_node_session.owner_user_id = ${assertionAlias}.owner_user_id
    and ${prefix}_node_session.personal_deleted_at is null
  where ${prefix}_cms.assertion_id = ${assertionAlias}.id
    and ${contributingCuratedMemorySourceSql(`${prefix}_cms`)}
    and coalesce(${prefix}_ci.id, ${prefix}_me.id, ${prefix}_mn.id) is not null
`;

export const activeCuratedMemoryEvidencePredicate = (
  assertionAlias: string
): string =>
  `exists (${curatedMemoryActiveEvidenceRowsSql(assertionAlias, "active")})`;
