CREATE TABLE "historical_projection_backlog" (
	"owner_user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"visibility" "visibility_scope" NOT NULL,
	"pending_rows" bigint NOT NULL,
	"pending_bytes" bigint NOT NULL,
	CONSTRAINT "historical_projection_backlog_owner_user_id_session_id_visibility_pk" PRIMARY KEY("owner_user_id","session_id","visibility")
);
--> statement-breakpoint
CREATE INDEX "conversation_items_historical_pending_idx" ON "conversation_items" USING btree ("owner_user_id","session_id","visibility","observed_at") WHERE "conversation_items"."projection_work_class" = 'historical_import_backfill' and "conversation_items"."projection_status" in ('pending', 'error') and "conversation_items"."memory_excluded_at" is null and "conversation_items"."personal_deleted_at" is null;
--> statement-breakpoint
CREATE INDEX "conversation_items_sessionless_history_idx" ON "conversation_items" USING btree ("owner_user_id") WHERE "conversation_items"."session_id" is null and "conversation_items"."projection_work_class" = 'historical_import_backfill' and "conversation_items"."projection_status" in ('pending', 'error') and "conversation_items"."memory_excluded_at" is null and "conversation_items"."personal_deleted_at" is null;
--> statement-breakpoint
CREATE INDEX "conversation_items_tool_call_name_idx" ON "conversation_items" USING btree ("session_id","owner_user_id",md5("metadata" #>> '{toolCall,id}'),"observed_at","source_sequence","id") WHERE "conversation_items"."metadata" ->> 'toolName' is not null;
--> statement-breakpoint
CREATE INDEX "conversation_items_first_import_idx" ON "conversation_items" USING btree ("owner_user_id","session_id","visibility","import_observed_at") WHERE "conversation_items"."import_observed_at" is not null and "conversation_items"."memory_excluded_at" is null and "conversation_items"."personal_deleted_at" is null;
--> statement-breakpoint
-- The index build above holds a write-conflicting lock through this migration.
insert into historical_projection_backlog
select owner_user_id, session_id, visibility, count(*), sum(octet_length(raw_json::text)::bigint + octet_length(coalesce(raw_text, ''))
    + octet_length(coalesce(transport_chunk_text, '')))
from conversation_items
where session_id is not null
  and projection_work_class = 'historical_import_backfill'
  and projection_status in ('pending', 'error')
  and memory_excluded_at is null and personal_deleted_at is null
group by owner_user_id, session_id, visibility;
--> statement-breakpoint
-- Aggregate transition tables once per statement, locking sessions in UUID
-- order even if an update moves records between sessions. The only dynamic
-- fragment selects the transition tables available for this operation.
create function maintain_historical_projection_backlog() returns trigger
language plpgsql as $$
declare
  changes text;
  delta record;
begin
  if tg_op = 'TRUNCATE' then
    truncate historical_projection_backlog;
    return null;
  end if;
  changes := case tg_op
    when 'INSERT' then 'select 1 as sign, * from new_records'
    when 'DELETE' then 'select -1 as sign, * from old_records'
    when 'UPDATE' then 'select -1 as sign, * from old_records union all select 1 as sign, * from new_records'
  end;
  for delta in execute format($query$
    select owner_user_id, session_id, visibility, sum(sign) as n, sum(sign * (
      octet_length(raw_json::text)::bigint + octet_length(coalesce(raw_text, ''))
        + octet_length(coalesce(transport_chunk_text, ''))
    ))::bigint as bytes
    from (%s) changed
    where session_id is not null
      and projection_work_class = 'historical_import_backfill'
      and projection_status in ('pending', 'error')
      and memory_excluded_at is null and personal_deleted_at is null
    group by owner_user_id, session_id, visibility
    order by owner_user_id, session_id, visibility
  $query$, changes)
  loop
    if delta.n = 0 and delta.bytes = 0 then continue; end if;
    insert into historical_projection_backlog as b
      (owner_user_id, session_id, visibility, pending_rows, pending_bytes)
    values (delta.owner_user_id, delta.session_id, delta.visibility, delta.n, delta.bytes)
    on conflict (owner_user_id, session_id, visibility) do update
    set pending_rows = b.pending_rows + excluded.pending_rows,
        pending_bytes = b.pending_bytes + excluded.pending_bytes;
    if delta.n < 0 then
      delete from historical_projection_backlog
      where owner_user_id = delta.owner_user_id and session_id = delta.session_id
        and visibility = delta.visibility and pending_rows = 0;
    end if;
  end loop;
  return null;
end $$;
--> statement-breakpoint
create trigger historical_backlog_insert after insert on conversation_items
referencing new table as new_records
for each statement execute function maintain_historical_projection_backlog();
--> statement-breakpoint
create trigger historical_backlog_update after update on conversation_items
referencing old table as old_records new table as new_records
for each statement execute function maintain_historical_projection_backlog();
--> statement-breakpoint
create trigger historical_backlog_delete after delete on conversation_items
referencing old table as old_records
for each statement execute function maintain_historical_projection_backlog();
--> statement-breakpoint
create trigger historical_backlog_truncate after truncate on conversation_items
for each statement execute function maintain_historical_projection_backlog();
--> statement-breakpoint
-- Source rows may contain large transcripts. Read only the two identifiers
-- needed for Personal Selection, preserving old-before-new change ordering.
create function personal_selection_observe_source() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and new is not distinct from old then return null; end if;
  if tg_op <> 'INSERT' then
    insert into personal_selection_changes (owner_user_id, kind, local_session_id)
    select id, 'source', old.session_id from users where id = old.owner_user_id;
  end if;
  if tg_op <> 'DELETE' then
    insert into personal_selection_changes (owner_user_id, kind, local_session_id)
    select id, 'source', new.session_id from users where id = new.owner_user_id;
  end if;
  return null;
end $$;
--> statement-breakpoint
create or replace trigger personal_selection_observe after insert or update or delete on conversation_items
for each row execute function personal_selection_observe_source();
--> statement-breakpoint
create or replace trigger personal_selection_observe after insert or update or delete on conversation_item_observations
for each row execute function personal_selection_observe_source();
--> statement-breakpoint
create or replace trigger personal_selection_observe after insert or update or delete on messages
for each row execute function personal_selection_observe_source();
--> statement-breakpoint
create or replace trigger personal_selection_observe after insert or update or delete on tool_events
for each row execute function personal_selection_observe_source();
--> statement-breakpoint
create or replace trigger personal_selection_observe after insert or update or delete on memory_events
for each row execute function personal_selection_observe_source();
--> statement-breakpoint
create or replace trigger personal_selection_observe after insert or update or delete on memory_nodes
for each row execute function personal_selection_observe_source();
--> statement-breakpoint
CREATE INDEX "conversation_items_approval_id_idx" ON "conversation_items" USING btree ("id") WHERE (
  coalesce(coalesce(metadata, '{}'::jsonb) ->> 'approvalReview', 'false') = 'true'
  or coalesce(coalesce(metadata, '{}'::jsonb) ->> 'approvalHelperConversation', 'false') = 'true'
  or coalesce(metadata, '{}'::jsonb) ? 'approvalActivity'
  or coalesce(metadata, '{}'::jsonb) ? 'approvalKind'
  or coalesce(metadata, '{}'::jsonb) ? 'providerApprovalKind'
  or lower(btrim(coalesce(coalesce(metadata, '{}'::jsonb) ->> 'transcriptType', ''))) like 'approval\_%' escape '\'
  or lower(btrim(coalesce(coalesce(metadata, '{}'::jsonb) ->> 'toolEventKind', ''))) in (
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
);
