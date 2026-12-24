import {
  antigravitySourceAdapters,
  grokBuildSourceAdapters
} from "@koed-labs/shared";

const matchesAdapter = (
  adapters: readonly {
    sourceKind: string;
    artifactFormat: string;
    sourceAdapterVersion: string;
  }[]
) =>
  adapters
    .map(
      ({ sourceKind, artifactFormat, sourceAdapterVersion }) =>
        `(a.source_kind = '${sourceKind}' and a.artifact_format = '${artifactFormat}'
        and a.source_adapter_version = '${sourceAdapterVersion}')`
    )
    .join(" or ");

const primary =
  "(a.source_component_id = 'main' and a.source_component_role = 'primary')";
const history = `(a.source_component_id = 'history' and a.source_component_role = 'auxiliary'
  and a.parent_source_component_id = 'main')`;

// Grok Build stores the immutable prefix separately from live appends.
// Reproduce the journal's compact JSON fingerprint to bind the recorded cwd
// to this installation and Conversation, even if the Session path changes.
const grokBuildHistory = `(
  ${history} and (${matchesAdapter(Object.values(grokBuildSourceAdapters))})
  and a.source_kind = s.source_kind and a.source_runtime = s.source_runtime
  and a.replica_role = 'origin_local'
  and isfinite(a.source_created_at) and s.cwd <> ''
  and a.source_fingerprint = encode(sha256(convert_to(
    '[' || to_json(a.source_adapter_version)::text || ',' ||
    to_json(a.external_session_id)::text || ',' || to_json(s.cwd)::text || ']', 'UTF8'
  )), 'hex')
)`;

// These SQL fragments share the eligibility rule between advisory evidence and
// the restricted correction's write predicate. Both use the owned session (s).
export const personalGitInferenceEvidenceJoins = `
  left join lateral (
    select case when min(evidence.started_at) = max(evidence.started_at)
                then min(evidence.started_at) end as first_at,
           coalesce(bool_or(h.id is not null), false) as imported,
           array_agg(jsonb_build_object(
             'artifactId', a.id, 'importSourceId', h.id,
             'deploymentId', a.origin_deployment_id, 'deviceId', a.origin_device_id,
             'startedAt', to_char(evidence.started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
           )) filter (where h.id is not null and a.replica_role = 'origin_local'
                       and evidence.started_at is not null) as local_imports
    from conversation_source_artifacts a
    left join historical_import_sources h on h.artifact_id = a.id
      and h.owner_user_id = a.owner_user_id
      and h.ai_client = case a.source_kind when 'claude-code' then 'claude' else a.source_kind end
      and a.live_start_offset > 0 and h.raw_ingested_record_count > 0
    left join conversation_source_consumer_cursors history_cursor on history_cursor.artifact_id = a.id
      and history_cursor.consumer_kind = 'canonical_historical'
    left join lateral (
      -- Test the first raw user record. A later match cannot prove the start.
      select case when
        i.id is not null
        and i.personal_deleted_at is null
        and o.ingestion_status = 'persisted'
        and o.source_event_type = 'user_message'
        and o.raw_json #>> '{sourceRecord,message,role}' = 'user'
        and o.raw_json #>> '{sourceRecord,sessionId}' = a.external_session_id
        and o.raw_json #> '{sourceRecord,parentUuid}' = 'null'::jsonb
        and o.raw_json #> '{sourceRecord,isSidechain}' = 'false'::jsonb
        and jsonb_typeof(o.raw_json #> '{sourceRecord,agentId}') is distinct from 'string'
        and jsonb_typeof(o.raw_json #> '{sourceRecord,parentAgentId}') is distinct from 'string'
        and coalesce(o.raw_json #>> '{sourceRecord,origin,kind}', 'human') = 'human'
        and o.raw_json #>> '{sourceRecord,cwd}' = s.cwd
        and (case
          when raw.timestamp ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
            and pg_input_is_valid(raw.timestamp, 'timestamp with time zone')
          then raw.timestamp::timestamptz
        end) = o.event_time
        then o.event_time end as started_at
      from conversation_item_observations o
      left join conversation_items i on i.id = o.conversation_item_id
        and i.owner_user_id = o.owner_user_id and i.session_id = o.session_id
        and i.visibility = o.visibility
      cross join lateral (select o.raw_json #>> '{sourceRecord,timestamp}' as timestamp) raw
      where a.source_kind = 'claude-code' and h.id is not null
        and o.owner_user_id = s.owner_user_id and o.session_id = s.id
        and o.visibility = 'personal'
        and o.source_kind = 'claude-code' and o.source_transport = 'historical_import'
        and o.source_adapter_version = 'claude-code-transcript-v1'
        and o.source_line_number >= 0 and o.source_line_number < history_cursor.source_line
        and o.metadata->>'historicalImportSourceId' = h.id::text
        and o.metadata->>'conversationSourceArtifactId' = a.id::text
        and o.raw_json #>> '{sourceRecord,type}' = 'user'
      order by o.source_line_number, o.source_sequence nulls last, o.id
      limit 1
    ) claude on true
    left join lateral (
      -- Both decoders take event_time from the native user record. Grok
      -- timestamps have minute precision. Never move the checkout age
      -- cutoff later than the native Conversation creation time.
      select case when i.id is not null and i.personal_deleted_at is null
        and o.ingestion_status = 'persisted'
        and o.source_event_type = 'user_message'
        and isfinite(o.event_time)
        then case when a.source_kind in ('antigravity', 'antigravity-app')
          then o.event_time
          when o.source_line_number = 0 and o.external_item_id = 'history-0:user'
            and o.metadata->'transcriptByteOffset' = '0'::jsonb
            and o.event_time + interval '1 minute' > a.source_created_at
          then least(a.source_created_at, o.event_time) end
        end as started_at
      from conversation_item_observations o
      left join conversation_items i on i.id = o.conversation_item_id
        and i.owner_user_id = o.owner_user_id and i.session_id = o.session_id
        and i.visibility = o.visibility
      where h.id is not null and s.cwd <> ''
        and ((a.source_kind in ('antigravity', 'antigravity-app')
              and a.antigravity_capture_scope->>'cwd' = s.cwd)
          or a.source_kind in ('grok-build-cli', 'grok-build-desktop'))
        and o.owner_user_id = s.owner_user_id and o.session_id = s.id
        and o.visibility = 'personal' and o.source_kind = a.source_kind
        and o.source_transport = 'historical_import'
        and o.source_adapter_version = a.source_adapter_version
        and o.external_session_id = a.external_session_id
        and o.source_line_number >= 0 and o.source_line_number < history_cursor.source_line
        and o.source_line_number < a.live_start_line
        and o.metadata->>'historicalImportSourceId' = h.id::text
        and o.metadata->>'conversationSourceArtifactId' = a.id::text
        and o.metadata->>'sourceFingerprint' = a.source_fingerprint
        and o.source_record_type = 'user_message'
      order by o.source_line_number, o.source_sequence nulls last, o.id
      limit 1
    ) first_prompt on true
    cross join lateral (
      select case a.source_kind when 'codex' then a.source_created_at
                                when 'claude-code' then claude.started_at
                                else first_prompt.started_at end as started_at
    ) evidence
    where a.session_id = s.id and a.owner_user_id = s.owner_user_id
      and a.external_session_id = s.external_session_id
      and (
        (${primary} and a.source_kind = 'codex' and a.artifact_format = 'codex_rollout_jsonl'
          and a.source_adapter_version in ('codex-transcript-v1', 'codex-transcript-v2'))
        or (${primary} and a.source_kind = 'claude-code' and a.artifact_format = 'claude_session_jsonl'
          and a.source_adapter_version = 'claude-code-transcript-v1')
        or ((${primary} or ${history}) and (${matchesAdapter(antigravitySourceAdapters)}))
        or ${grokBuildHistory}
      )
      and a.artifact_format_version = 1
      and a.journal_start_offset = 0 and a.journal_start_line = 0
      and a.prior_generation_closure is null and isfinite(evidence.started_at)
      and a.lifecycle in ('active', 'finalizing', 'finalized')
  ) native on true
  cross join lateral (
    select exists (
      select 1 from pds_logical_replicas r
      where r.local_session_id = s.id and r.owner_user_id = s.owner_user_id
    ) or exists (
      select 1 from conversation_source_artifacts a
      where a.session_id = s.id and a.owner_user_id = s.owner_user_id
        and a.replica_role <> 'origin_local'
    ) as known_copy
  ) provenance`;

// Codex uses its initial rollout header. The other supported sources require
// a user record from the committed historical prefix.
// Registration, even origin_local, only proves the importing device.
// The imported prefix identifies historical ingestion, not where it was recorded.
export const personalGitHistoricalImportProvenance = `native.imported and native.first_at is not null and not provenance.known_copy`;

// The sentinel alone does not distinguish a historical import from delayed live capture.
export const personalGitMissingHistoryMarker = `s.repository_automatic_identity @>
  '{"kind":"unresolved","key":null,"reason":"probe_ambiguous","originatingDeviceId":"historical_unknown_device","checkoutId":null}'::jsonb`;

// Do not choose an importing authority when multiple artifacts qualify.
export const personalGitInferenceLocalImport = `case
  when not provenance.known_copy and cardinality(native.local_imports) = 1
  then native.local_imports[1] end`;

// Previously published originals are immutable. Only the matching local import
// authority may use the legacy unresolved baseline for this guarded correction.
const legacyBoundImport = `(
  ${personalGitMissingHistoryMarker}
  and b.git_original = '{"state":"unresolved","reason":"unreliable"}'::jsonb
  and cardinality(b.git_frontier) = 1
  and b.originating_deployment_id = (${personalGitInferenceLocalImport})->>'deploymentId'
  and b.originating_device_id = (${personalGitInferenceLocalImport})->>'deviceId'
)`;

// Preserve actual source pins. The missing-history sentinel allows inference.
const inferenceEligible = (allowLegacyBoundImport: boolean) => `(
  ${personalGitHistoricalImportProvenance}
  and (s.repository_automatic_identity is null or ${personalGitMissingHistoryMarker})
  and s.repository_override_identity is null
  and s.repository_assignment_version = 1
  and s.repository_assignment_revision_id is null
  and not exists (
    select 1 from personal_source_context_changes c
    where c.owner_user_id = s.owner_user_id
      and c.logical_session_id = s.logical_session_id and c.axis = 'git'
  )
  and not exists (
    select 1 from personal_source_bindings b
    where b.owner_user_id = s.owner_user_id and b.local_session_id = s.id
      and (b.availability = 'pending' or (b.context_version = 1 and (
        b.git_state <> 'available' or b.folder_state = 'conflict'
        or (b.git_original->>'reason' is distinct from 'historical_unresolved'
          ${allowLegacyBoundImport ? `and ${legacyBoundImport} is not true` : ""})
        or b.git_assignment->'correction'->>'state' is distinct from 'original'
      )))
  )
)`;

export const personalGitInferenceEligible = inferenceEligible(true);
export const personalGitUnknownReviewEligible = inferenceEligible(false);

const eligibilityQuery = (eligible: string) => `
  select ${personalGitInferenceLocalImport} as local_import from sessions s
  ${personalGitInferenceEvidenceJoins}
  where s.id = $2 and s.owner_user_id = $1 and ${eligible}`;

export const personalGitInferenceEligibilityQuery = eligibilityQuery(
  personalGitUnknownReviewEligible
);
const localImportEligibilityQuery = eligibilityQuery(
  personalGitInferenceEligible
);

export const personalGitInferenceLocalImportPreviewQuery = `
  select 1 from (${localImportEligibilityQuery}) eligible
  where eligible.local_import = $3::jsonb`;

export const personalGitInferenceLocalImportMatchQuery = `
  select 1 from (${localImportEligibilityQuery}) eligible
  where eligible.local_import = $5::jsonb`;
