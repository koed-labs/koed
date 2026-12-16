-- Custom, disposable overlay on the stock schema. Drizzle owns the transaction.
-- PostgreSQL needs absolute paths to the codecs compiled in this private cluster.
DO $storage$
DECLARE
  root text := regexp_replace(current_setting('data_directory'), '/pg$', '');
  db text := current_database();
  encrypted boolean := db = 'compact_encrypted';
BEGIN
  IF root !~ '^/tmp/koed-space\.[a-zA-Z0-9]+$'
     OR current_setting('data_directory') <> root || '/pg'
     OR current_setting('listen_addresses') <> ''
     OR current_user <> 'lab'
     OR db NOT IN ('compact_plain', 'compact_encrypted')
     OR EXISTS (SELECT FROM conversation_items)
     OR EXISTS (SELECT FROM encrypted_field_payloads)
     OR EXISTS (SELECT FROM memory_events)
  THEN
    RAISE EXCEPTION 'Expected an empty private storage experiment';
  END IF;

  -- Both layouts use exact vector search and compact identifiers.
  EXECUTE replace(replace(replace($common$
drop index memory_embeddings_1024_hnsw_idx;

create type lab_vec;
create function lab_vec_in(cstring) returns lab_vec as '@root@/@vector@' language C immutable strict parallel safe;
create function lab_vec_out(lab_vec) returns cstring as '@root@/@vector@' language C immutable strict parallel safe;
       create type lab_vec(input=lab_vec_in,output=lab_vec_out,internallength=variable,storage=plain,alignment=int4);
create function lab_vec_pack(vector) returns lab_vec as '@root@/@vector@' language C immutable strict parallel safe;
create function lab_vec_unpack(lab_vec) returns vector as '@root@/@vector@' language C immutable strict parallel safe;
       create cast (vector as lab_vec) with function lab_vec_pack(vector) as assignment;
       create cast (lab_vec as vector) with function lab_vec_unpack(lab_vec) as implicit;
alter table memory_embeddings_1024 alter column embedding type lab_vec using lab_vec_pack(embedding);

drop index conversation_item_observations_source_idx;
create index conversation_item_observations_source_idx on conversation_item_observations(owner_user_id,source_transport,external_thread_id,external_turn_id);
      drop index conversation_item_observations_item_idx;
create index conversation_item_observations_item_idx on conversation_item_observations(conversation_item_id) where conversation_item_id is not null;

      drop index conversation_items_source_item_idx;
create index conversation_items_source_item_idx on conversation_items using hash(external_item_id) where external_item_id is not null;
      drop index conversation_items_canonical_provider_identity_idx;
create index conversation_items_canonical_provider_identity_idx on conversation_items using hash(canonical_stable_item_id) where canonical_stable_item_id is not null;
      drop index conversation_item_observations_canonical_identity_idx;
create index conversation_item_observations_canonical_identity_idx on conversation_item_observations using hash(canonical_stable_item_id) where canonical_stable_item_id is not null;

drop index personal_selection_changes_owner_id_idx;
create index personal_selection_changes_owner_id_idx on personal_selection_changes(owner_user_id);
      drop index conversation_item_observations_session_idx;
create index conversation_item_observations_session_idx on conversation_item_observations(session_id,observed_at);
      drop index conversation_items_session_observed_idx;
create index conversation_items_session_observed_idx on conversation_items(session_id,observed_at);
      drop index conversation_items_session_turn_observed_idx;
create index conversation_items_session_turn_observed_idx on conversation_items(session_id,turn_id);

create type lab_key;
create function lab_key_in(cstring) returns lab_key as '@root@/@key@' language C immutable strict parallel safe;
create function lab_key_out(lab_key) returns cstring as '@root@/@key@' language C immutable strict parallel safe;
    create type lab_key(input=lab_key_in,output=lab_key_out,internallength=variable,storage=extended,alignment=int4,category='S');
    create cast (lab_key as text) with inout as implicit;
    create cast (text as lab_key) with inout as assignment;
create function lab_key_cmp(lab_key,lab_key) returns integer as '@root@/@key@' language C immutable strict parallel safe;
create function lab_key_lt(lab_key,lab_key) returns boolean as '@root@/@key@' language C immutable strict parallel safe;
    create operator < (leftarg=lab_key,rightarg=lab_key,function=lab_key_lt);
create function lab_key_le(lab_key,lab_key) returns boolean as '@root@/@key@' language C immutable strict parallel safe;
    create operator <= (leftarg=lab_key,rightarg=lab_key,function=lab_key_le);
create function lab_key_eq(lab_key,lab_key) returns boolean as '@root@/@key@' language C immutable strict parallel safe;
    create operator = (leftarg=lab_key,rightarg=lab_key,function=lab_key_eq,restrict=eqsel,join=eqjoinsel);
create function lab_key_ge(lab_key,lab_key) returns boolean as '@root@/@key@' language C immutable strict parallel safe;
    create operator >= (leftarg=lab_key,rightarg=lab_key,function=lab_key_ge);
create function lab_key_gt(lab_key,lab_key) returns boolean as '@root@/@key@' language C immutable strict parallel safe;
    create operator > (leftarg=lab_key,rightarg=lab_key,function=lab_key_gt);
    create operator class lab_key_ops default for type lab_key using btree as
      operator 1 <, operator 2 <=,operator 3 =,operator 4 >=,operator 5 >,function 1 lab_key_cmp(lab_key,lab_key)
      ,function 4 btequalimage(oid);

alter table conversation_items alter column source_adapter_version type lab_key using source_adapter_version::lab_key,
        alter column source_transport type lab_key using source_transport::lab_key,alter column source_event_type type lab_key using source_event_type::lab_key,
        alter column source_record_type type lab_key using source_record_type::lab_key,
        alter column projection_version type lab_key using projection_version::lab_key,
        alter column external_thread_id type lab_key using external_thread_id::lab_key,
        alter column external_turn_id type lab_key using external_turn_id::lab_key,alter column external_session_id type lab_key using external_session_id::lab_key,
        alter column source_hash type lab_key using source_hash::lab_key,alter column idempotency_key type lab_key using idempotency_key::lab_key,
        alter column canonical_item_key type lab_key using canonical_item_key::lab_key;

alter table conversation_item_observations alter column source_adapter_version type lab_key using source_adapter_version::lab_key,
        alter column source_transport type lab_key using source_transport::lab_key,alter column source_event_type type lab_key using source_event_type::lab_key,
        alter column source_record_type type lab_key using source_record_type::lab_key,
        alter column observation_kind type lab_key using observation_kind::lab_key,alter column ingestion_status type lab_key using ingestion_status::lab_key,
        alter column external_item_id type lab_key using external_item_id::lab_key,alter column external_thread_id type lab_key using external_thread_id::lab_key,
        alter column external_turn_id type lab_key using external_turn_id::lab_key,alter column external_session_id type lab_key using external_session_id::lab_key,
        alter column source_hash type lab_key using source_hash::lab_key,alter column payload_hash type lab_key using payload_hash::lab_key,
        alter column source_idempotency_key type lab_key using source_idempotency_key::lab_key,
        alter column canonical_item_key type lab_key using canonical_item_key::lab_key,
        alter column observation_key type lab_key using observation_key::lab_key;

create type lab_json;
create function lab_json_in(cstring) returns lab_json as '@root@/study_dict.so' language C strict immutable parallel safe;
create function lab_json_out(lab_json) returns cstring as '@root@/study_dict.so' language C strict immutable parallel safe;
    create type lab_json(input=lab_json_in,output=lab_json_out,internallength=variable,storage=external,alignment=int4);
create function lab_json_pack(jsonb) returns lab_json as '@root@/study_dict.so' language C strict immutable parallel safe;
create function lab_json_unpack(lab_json) returns jsonb as '@root@/study_dict.so' language C strict immutable parallel safe;
create function lab_json_render(lab_json) returns json as '@root@/study_dict.so' language C strict immutable parallel safe;
    create cast (lab_json as jsonb) with function lab_json_unpack(lab_json) as implicit;
    create cast (jsonb as lab_json) with function lab_json_pack(jsonb) as assignment;
    create cast (lab_json as json) with function lab_json_render(lab_json);
create function lab_equal(lab_json,lab_json) returns boolean language sql immutable strict parallel safe as 'select $1::jsonb=$2::jsonb';
    create operator = (leftarg=lab_json,rightarg=lab_json,function=lab_equal);
create function lab_hash(lab_json) returns integer language sql immutable strict parallel safe as 'select jsonb_hash($1::jsonb)';
    create operator class lab_json_hash_ops default for type lab_json using hash as operator 1 = (lab_json,lab_json),function 1 lab_hash(lab_json);

alter table conversation_items alter column raw_json type lab_json using lab_json_pack(raw_json),
        alter column metadata type lab_json using lab_json_pack(metadata);

alter table conversation_item_observations alter column raw_json type lab_json using lab_json_pack(raw_json),
        alter column metadata type lab_json using lab_json_pack(metadata);

drop index conversation_items_projection_idx;
create index conversation_items_projection_idx on conversation_items(projection_work_class,observed_at)
      where projection_status in ('pending','error','held');
$common$, '@root@', root), '@vector@', CASE WHEN encrypted THEN 'prefix.so' ELSE 'vec.so' END),
    '@key@', CASE WHEN encrypted THEN 'names.so' ELSE 'tags.so' END);

  IF encrypted THEN
    -- Keep logical envelope fields available to existing readers.
    EXECUTE $protected$
create function lab_unpack_key(k bytea) returns jsonb language plpgsql immutable strict as $$
      begin
        if get_byte(k,0)=0 then return convert_from(substr(k,2),'UTF8')::jsonb; end if;
        if get_byte(k,0)<>1 or length(k)<>77 then raise exception 'unknown lab key format'; end if;
        return jsonb_build_object('id',encode(substr(k,2,16),'hex')::uuid,
          'algorithm','aes-256-gcm','version',1,'nonce',encode(substr(k,18,12),'base64'),
          'tag',encode(substr(k,30,16),'base64'),'ciphertext',encode(substr(k,46,32),'base64'));
      end $$;
create function lab_pack_key(k jsonb) returns bytea language plpgsql immutable strict as $$
      declare b bytea;
      begin
        if k->>'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          and k->>'nonce' ~ '^[A-Za-z0-9+/]{16}$' and k->>'tag' ~ '^[A-Za-z0-9+/]{22}==$'
          and k->>'ciphertext' ~ '^[A-Za-z0-9+/]{43}=$' then
          b=decode('01','hex')||uuid_send((k->>'id')::uuid)||decode(k->>'nonce','base64')
            ||decode(k->>'tag','base64')||decode(k->>'ciphertext','base64');
          if lab_unpack_key(b)::text=k::text then return b; end if;
        end if;
        return decode('00','hex')||convert_to(k::text,'UTF8');
      end $$;

create type lab_source_table as enum ('conversation_items','conversation_item_observations',
        'collaboration_messages','collaboration_threads','curated_memory_assertions',
        'curated_memory_proposals','curated_memory_sources','curated_memory_topics','memory_answer_tasks',
        'memory_embeddings','memory_events','memory_nodes','memory_questions','personal_notes',
        'personal_note_revisions','memory_replica_revisions','messages','privacy_classification_results',
        'privacy_sanitized_source_artifacts','privacy_sanitized_source_chunks','shared_source_artifacts',
        'shared_source_semantic_previews','shared_source_previews','team_workspaces',
        'team_memory_representations','tool_events');
alter table encrypted_field_payloads drop constraint encrypted_field_payloads_source_table_check,
          alter column source_table type lab_source_table using source_table::lab_source_table;
alter table encrypted_field_payloads add constraint encrypted_field_payloads_source_table_check CHECK ((source_table::text = ANY (ARRAY['conversation_items'::text,
         'conversation_item_observations'::text, 'collaboration_messages'::text, 'collaboration_threads'::text,
         'curated_memory_assertions'::text, 'curated_memory_proposals'::text, 'curated_memory_sources'::text,
         'curated_memory_topics'::text, 'memory_answer_tasks'::text, 'memory_embeddings'::text,
         'memory_events'::text, 'memory_nodes'::text, 'memory_questions'::text, 'personal_notes'::text,
         'personal_note_revisions'::text, 'memory_replica_revisions'::text, 'messages'::text,
         'privacy_classification_results'::text, 'privacy_sanitized_source_artifacts'::text,
         'privacy_sanitized_source_chunks'::text, 'shared_source_artifacts'::text, 'shared_source_semantic_previews'::text,
         'shared_source_previews'::text, 'team_workspaces'::text, 'team_memory_representations'::text,
         'tool_events'::text])));

create type lab_provider_mode as enum ('local_test_key','managed_kms','operator_kms','byok','cmek');
alter table encrypted_field_payloads drop constraint encrypted_field_payloads_provider_mode_check,
          alter column provider_mode type lab_provider_mode using provider_mode::lab_provider_mode;
alter table encrypted_field_payloads add constraint encrypted_field_payloads_provider_mode_check CHECK ((provider_mode::text = ANY (ARRAY['local_test_key'::text,
         'managed_kms'::text, 'operator_kms'::text, 'byok'::text, 'cmek'::text])));

alter table encrypted_field_payloads alter column source_column type lab_key using source_column::lab_key;

drop index encrypted_field_payloads_source_unique;
      create unique index encrypted_field_payloads_source_unique on encrypted_field_payloads(source_id,
        source_table,source_column) where invalidated_at is null;

alter table encrypted_field_payloads rename to lab_envelopes;
alter table lab_envelopes add column lab_layout boolean not null default false,
      add column lab_tight boolean not null default false,
      add column lab_project uuid,add column lab_parent uuid,add column lab_length int,alter column wrapped_dek type bytea using lab_pack_key(wrapped_dek),
      alter column ciphertext type bytea using decode(ciphertext,'base64');
    create table lab_field_profiles(
      n integer generated always as identity primary key,actor uuid not null,project uuid ,
      scope jsonb not null,aad jsonb not null,plaintext_content_type text not null,plaintext_encoding text not null,
      algorithm text not null,ciphertext_location text not null,
      key_id text not null,
      unique nulls not distinct(actor,project,scope,aad,plaintext_content_type,plaintext_encoding,algorithm,ciphertext_location,key_id));
alter table lab_envelopes add column lab_profile integer references lab_field_profiles;
create function lab_reuse_profile() returns trigger language plpgsql as $$
    declare common_aad jsonb := new.aad; residual jsonb := '{}';
    begin
      if new.lab_tight and new.encryption_scope='personal'
        and ((new.lab_project is not null and new.source_table in ('conversation_items','conversation_item_observations'))
        or new.source_table in ('tool_events','messages','memory_events','memory_embeddings','memory_nodes'))
        and octet_length(new.scope::text)+octet_length(new.aad::text)+octet_length(new.plaintext_content_type)
          +octet_length(new.plaintext_encoding)+octet_length(new.algorithm)+octet_length(new.ciphertext_location)+octet_length(new.key_id)<1024 then
        if new.source_table not in ('conversation_items','conversation_item_observations') then
          common_aad=new.aad-array['transcriptItemId','sourceId','chunkIndex','nodeId','turnId'];
          residual=new.aad-array(select jsonb_object_keys(common_aad));
        end if;
        select n into new.lab_profile from lab_field_profiles
          where project is not distinct from new.lab_project
          and (actor,scope,aad,plaintext_content_type,plaintext_encoding,algorithm,ciphertext_location,key_id)
          =(new.owner_user_id,new.scope,common_aad,new.plaintext_content_type,new.plaintext_encoding,new.algorithm,new.ciphertext_location,new.key_id)
          for key share;
        if not found then
          insert into lab_field_profiles(actor,project,scope,aad,plaintext_content_type,plaintext_encoding,algorithm,ciphertext_location,key_id)
          values(new.owner_user_id,new.lab_project,new.scope,common_aad,new.plaintext_content_type,
        new.plaintext_encoding,new.algorithm,new.ciphertext_location,new.key_id)
          on conflict do nothing returning n into new.lab_profile;
        end if;
        if new.lab_profile is not null then
          new.key_id='';
          new.scope='{}';new.aad=residual;new.plaintext_content_type='';new.plaintext_encoding='';new.algorithm='';new.ciphertext_location='';
        end if;
      end if;
      return new;
    end $$;
create trigger lab_reuse_profile before insert on lab_envelopes for each row execute function lab_reuse_profile();

  create table lab_blobs(id uuid primary key, payload bytea not null);
alter table lab_envelopes add column lab_blob uuid references lab_blobs(id);
create index body_ref on lab_envelopes(lab_blob) where lab_blob is not null;
create index profile_ref on lab_envelopes(lab_profile) where lab_profile is not null;
create function lab_detach() returns trigger language plpgsql as $$
  declare body bytea; existing bytea;
  begin
    if new.aad->>'koedStudyShared'='1' then
      body=substr(new.ciphertext,33);
      new.lab_blob=encode(substr(body,1,16),'hex')::uuid;
      insert into lab_blobs values(new.lab_blob,body) on conflict do nothing;
      if not found then
        select payload into existing from lab_blobs where id=new.lab_blob for key share;
        if not found then
          raise exception 'body released concurrently' using errcode='40001';
        end if;
        if existing<>body then raise exception 'shared body mismatch'; end if;
      end if;
      new.ciphertext=substr(new.ciphertext,1,32);
    end if;
    return new;
  end $$;
create trigger lab_detach before insert on lab_envelopes for each row execute function lab_detach();
create function lab_release() returns trigger language plpgsql as $$
  begin
    if tg_op='UPDATE' then
      -- ON CONFLICT also fires the statement trigger for insert-only batches.
      if not exists (
        select from removed r left join replacements n using (id)
        where (r.lab_blob is not null and r.lab_blob is distinct from n.lab_blob)
           or (r.lab_profile is not null and r.lab_profile is distinct from n.lab_profile)
      ) then return null; end if;
    end if;
    perform id from lab_blobs where id in (select lab_blob from removed)
      order by id for update;
    delete from lab_blobs b where b.id in (select lab_blob from removed)
      and not exists(select from lab_envelopes e where e.lab_blob=b.id);
    update lab_blobs set payload=payload where id in (select lab_blob from removed);
    perform n from lab_field_profiles where n in (select lab_profile from removed)
      order by n for update;
    delete from lab_field_profiles p where p.n in (select lab_profile from removed)
      and not exists(select from lab_envelopes e where e.lab_profile=p.n);
    update lab_field_profiles set scope=scope where n in (select lab_profile from removed);
    return null;
  exception when foreign_key_violation then
    -- A new reference can be visible to PostgreSQL's FK check but not
    -- to the deleting transaction's original snapshot.
    if current_setting('transaction_isolation') in ('repeatable read','serializable') then
      raise exception 'reference set changed concurrently' using errcode='40001';
    end if;
    raise;
  end $$;
create trigger lab_release after delete on lab_envelopes
    referencing old table as removed for each statement execute function lab_release();
create trigger lab_replace after update on lab_envelopes
    referencing old table as removed new table as replacements
    for each statement execute function lab_release();
    create view lab_expanded with (security_invoker=true) as select id,owner_user_id,
        team_id,team_workspace_id,visibility,encryption_scope,source_table,source_id,
        source_column,case when lab_profile is null then plaintext_content_type else (select p.plaintext_content_type from lab_field_profiles p where p.n=lab_profile and p.actor=owner_user_id and p.project is not distinct from lab_project) end as plaintext_content_type,
        case when lab_profile is null then plaintext_encoding else (select p.plaintext_encoding from lab_field_profiles p where p.n=lab_profile and p.actor=owner_user_id and p.project is not distinct from lab_project) end as plaintext_encoding,
        envelope_version,provider_mode,case when lab_profile is null then key_id else (select p.key_id from lab_field_profiles p where p.n=lab_profile and p.actor=owner_user_id and p.project is not distinct from lab_project) end as key_id,
        key_version,case when lab_profile is null then scope else (select p.scope from lab_field_profiles p where p.n=lab_profile and p.actor=owner_user_id and p.project is not distinct from lab_project) end as scope,
        provenance,case when lab_profile is null then algorithm else (select p.algorithm from lab_field_profiles p where p.n=lab_profile and p.actor=owner_user_id and p.project is not distinct from lab_project) end as algorithm,
        case when lab_blob is null then ciphertext else ciphertext||(select payload from lab_blobs where id=lab_blob) end as ciphertext,
        nonce,tag,wrapped_dek,case when lab_profile is null then ciphertext_location else (select p.ciphertext_location from lab_field_profiles p where p.n=lab_profile and p.actor=owner_user_id and p.project is not distinct from lab_project) end as ciphertext_location,
        case when lab_profile is null then aad else (select p.aad from lab_field_profiles p where p.n=lab_profile and p.actor=owner_user_id and p.project is not distinct from lab_project) || aad end as aad,
        envelope_created_at,envelope_reencrypted_at,created_at,updated_at,invalidated_at,
        invalidation_reason,owner_principal_id,lab_layout,lab_tight,lab_project,lab_parent,
        lab_length from lab_envelopes;
    create view encrypted_field_payloads with (security_invoker=true) as
      select id, owner_user_id, team_id, team_workspace_id, visibility, encryption_scope,
         source_table::text as source_table, source_id, source_column::text as source_column,
         plaintext_content_type, plaintext_encoding, envelope_version, provider_mode::text as provider_mode,
         key_id, key_version, case when lab_tight then jsonb_build_object('tenantId',
        owner_user_id) || scope || case when lab_project is null then '{}'::jsonb else jsonb_build_object('projectId',
        lab_project) end else scope end as scope, case when lab_tight then jsonb_build_object('sourceId',
        source_id,'sourceTable',source_table,'sourceColumn',source_column) || jsonb_build_object('rowFamily',
        scope->'objectClass') || provenance when lab_layout then jsonb_build_object('sourceId',
        source_id,'sourceTable',source_table,'sourceColumn',source_column) || provenance else provenance end as provenance,
         algorithm, replace(encode(ciphertext,'base64'),chr(10),'') as ciphertext, nonce,
         tag, lab_unpack_key(wrapped_dek) as wrapped_dek, ciphertext_location, case when lab_layout then jsonb_build_object('sourceId',
        source_id,'sourceTable',source_table,'sourceColumn',source_column) ||
        jsonb_build_object('ownerUserId',owner_user_id,'visibility',visibility,
        'encryptionScope',encryption_scope) || aad || case when lab_parent is null then '{}'::jsonb else jsonb_build_object('conversationItemId',
        lab_parent) end
    || case when lab_length is null then '{}'::jsonb when lab_length<0 then jsonb_build_object('koedStudyDeflateV1',
        (-lab_length)::text) else jsonb_build_object('koedStudyZstdBytes',lab_length::text) end else aad end as aad,
         envelope_created_at, envelope_reencrypted_at, created_at, updated_at, invalidated_at,
         invalidation_reason, owner_principal_id from lab_expanded;

alter table lab_envelopes alter column ciphertext set storage external,
        set (toast_tuple_target=8000);
      drop index encrypted_field_payloads_owner_idx;
create index encrypted_field_payloads_owner_idx on lab_envelopes(owner_user_id,source_table)
        where visibility='personal';

alter table lab_envelopes add column lab_segment uuid references conversation_source_segments(id);
create index lab_line_segments on lab_envelopes(lab_segment) where lab_segment is not null;
create function lab_anchor_line() returns trigger language plpgsql as $$
 begin
   if new.aad ? 'koedStudyLine' then
     select s.id into strict new.lab_segment from conversation_source_segments s
     join conversation_source_artifacts a on s.artifact_id=a.id
     join conversation_item_observations o on o.session_id=a.session_id and o.owner_user_id=a.owner_user_id
       and o.external_session_id::text=a.external_session_id
     where o.id=new.source_id and o.visibility='personal' and o.owner_user_id=new.owner_user_id
       and new.encryption_scope='personal' and new.source_table='conversation_item_observations'
       and new.source_column='raw_json' and s.id=(new.aad->>'koedStudyLine')::uuid
       and o.source_line_number>=s.source_start_line and o.source_line_number<s.source_end_line;
   end if;
   return new;
 end $$;
create trigger lab_anchor_line before insert on lab_envelopes for each row execute function lab_anchor_line();
$protected$;
  ELSE
    -- Resolve canonical items and observations from verified journal lines.
    EXECUTE replace(replace($personal$
alter table tool_events alter column tool_input type lab_json using lab_json_pack(tool_input),
        alter column tool_response type lab_json using lab_json_pack(tool_response);

drop trigger memory_events_sync_update_trigger on memory_events;
alter table memory_events alter column payload type lab_json using lab_json_pack(payload);
CREATE TRIGGER memory_events_sync_update_trigger AFTER UPDATE OF payload, token_count,
         seal_reason, source_event_time, source_sequence, personal_deleted_at, invalidated_at ON public.memory_events FOR EACH ROW WHEN (((old.payload IS DISTINCT FROM new.payload) OR (old.token_count IS DISTINCT FROM new.token_count) OR (old.seal_reason IS DISTINCT FROM new.seal_reason) OR (old.source_event_time IS DISTINCT FROM new.source_event_time) OR (old.source_sequence IS DISTINCT FROM new.source_sequence) OR (old.personal_deleted_at IS DISTINCT FROM new.personal_deleted_at) OR (old.invalidated_at IS DISTINCT FROM new.invalidated_at))) EXECUTE FUNCTION record_sync_semantic_change();

alter table memory_nodes alter column source_items_json type lab_json using lab_json_pack(source_items_json),
        alter column summary_structured_json type lab_json using lab_json_pack(summary_structured_json);

create function lab_cached_line(bytea,integer,bytea,integer) returns text as '@root@/frame.so' language C immutable strict parallel safe;

create function lab_line(seg uuid,actor uuid,sess uuid,line_no integer) returns jsonb
      language plpgsql stable security invoker as $$
    declare rec record; packed bytea;
    begin
      select s.*,a.session_id into strict rec from conversation_source_segments s
        join conversation_source_artifacts a on a.id=s.artifact_id
        where s.id=seg and a.owner_user_id=actor and a.session_id=sess
          and a.source_kind='codex' and s.storage_provider='filesystem'
          and line_no>=s.source_start_line and line_no<s.source_end_line;
      if rec.plaintext_digest !~ '^[a-f0-9]{64}$' or rec.plaintext_size not between 1 and 16777216
        or rec.storage_key is distinct from rec.artifact_id::text||'/'||rec.plaintext_digest||'.segment'
        then raise exception 'invalid journal identity'; end if;
      packed=pg_read_binary_file('@root@/@db@/source-journal/'||rec.storage_key,0,rec.plaintext_size+1);
      if length(packed)<>rec.stored_size then raise exception 'journal size mismatch'; end if;
      return lab_cached_line(packed,rec.plaintext_size::integer,decode(rec.plaintext_digest,'hex'),(line_no-rec.source_start_line)::int)::jsonb;
    end $$;

alter table conversation_items add column lab_version integer not null default 1;
alter table conversation_items rename to lab_items;
alter table lab_items add column lab_segment uuid references conversation_source_segments(id),
      add column lab_line_number integer,
      add check((lab_segment is null)=(lab_line_number is null)),
      add check(lab_segment is null or (raw_json::text='{}' and visibility='personal' and session_id is not null));
create function lab_item_json(i lab_items) returns jsonb language sql stable strict as $$
      select case when i.lab_segment is null then i.raw_json::jsonb else
        lab_line(i.lab_segment,i.owner_user_id,i.session_id,i.lab_line_number) end
    $$;
    create view conversation_items with(security_invoker=true) as
      select id,owner_user_id,visibility,session_id,turn_id,source_kind,source_adapter_version,
        source_transport,external_session_id,external_thread_id,external_turn_id,external_item_id,
        parent_external_item_id,source_record_type,source_event_type,source_line_number,
        source_sequence,event_time,observed_at,lab_item_json(i) as raw_json,raw_text,
        source_hash,idempotency_key,projection_status,projection_version,projected_at,
        projection_error,memory_excluded_at,memory_exclusion_reason,memory_excluded_by_user_id,
        metadata,logical_source_id,transport_chunk_index,transport_chunk_count,transport_chunk_text,
        transport_chunk_encoding,created_at,personal_deleted_at,personal_deleted_by_user_id,
        personal_deletion_reason,canonical_stable_item_id,canonical_item_key,canonical_source_priority,
        projection_policy_revision,projection_work_class,import_observed_at,source_fingerprint,
        captured_project,agent_seal_waiting_at,lab_version from lab_items i;
create function lab_item_pack() returns trigger language plpgsql as $$
    begin
      new.lab_segment=null;
      new.lab_line_number=null;
      if new.visibility='personal' and new.source_kind='codex' and new.session_id is not null
        and new.source_line_number is not null and new.transport_chunk_text is null then
        select case when count(*)=1 then (array_agg(s.id))[1] end into new.lab_segment
          from conversation_source_segments s join conversation_source_artifacts a on a.id=s.artifact_id
          where a.session_id=new.session_id and a.owner_user_id=new.owner_user_id and a.source_kind='codex'
            and a.external_session_id=new.external_session_id::text and s.storage_provider='filesystem'
            and new.source_line_number>=s.source_start_line and new.source_line_number<s.source_end_line;
        if new.lab_segment is not null then
          if lab_line(new.lab_segment,new.owner_user_id,new.session_id,new.source_line_number)::text=new.raw_json::text then
            new.lab_line_number=new.source_line_number;
            new.raw_json='{}';
          else new.lab_segment=null;
          end if;
        end if;
      end if;
      return new;
    end $$;
create function lab_clear_link() returns trigger language plpgsql as $$
    begin
      new.lab_segment=null;
      new.lab_line_number=null;
      return new;
    end $$;
create trigger lab_before_revision before update of raw_json on lab_items for each row execute function lab_clear_link();
create trigger lab_zpack before insert or update of raw_json,session_id on lab_items for each row execute function lab_item_pack();
alter table conversation_item_observations rename to lab_observations;
alter table lab_observations add column lab_version integer;
alter table lab_observations add column lab_segment uuid references conversation_source_segments(id), add column lab_payload boolean not null default false;
alter table lab_observations add column lab_data lab_json;

  create table lab_contexts(
    id bigint generated always as identity,
    owner_id uuid not null references users on delete cascade,
    session uuid not null references sessions on delete cascade,
    body lab_json not null,
    primary key(owner_id,session,id)
  );
alter table lab_observations add column lab_context bigint,
    add foreign key(owner_user_id,session_id,lab_context)
      references lab_contexts(owner_id,session,id);
create function lab_free_context() returns trigger language plpgsql as $$
  begin
    if old.lab_context is not null then
      delete from lab_contexts where id=old.lab_context and owner_id=old.owner_user_id
        and session=old.session_id and not exists(
          select 1 from lab_observations where lab_context=old.lab_context);
    end if;
    return null;
  end $$;
create trigger lab_free_context after delete on lab_observations
    for each row execute function lab_free_context();
  -- A BEFORE INSERT may allocate a context even when the observation
  -- itself hits ON CONFLICT DO NOTHING. Only keep referenced values.
  create function lab_finish_context() returns trigger language plpgsql as $$
  begin
    delete from lab_contexts where owner_id=new.owner_id and session=new.session and id=new.id
      and not exists(select 1 from lab_observations where lab_context=new.id);
    return null;
  end $$;
  create constraint trigger lab_finish_context after insert on lab_contexts
    deferrable initially deferred for each row execute function lab_finish_context();
create function lab_fixed_context() returns trigger language plpgsql as $$
  begin
    raise exception 'immutable observation context' using errcode='55000';
  end $$;
create trigger lab_fixed_context before update on lab_contexts
    for each row execute function lab_fixed_context();
alter table lab_observations add column lab_output boolean not null default false;
create function lab_observation_metadata(m jsonb, payload boolean, output boolean, seg uuid, actor uuid,sess uuid,n integer)
    returns jsonb language plpgsql stable security invoker as $$
  declare p jsonb;
  begin
    if not payload then return m; end if;
    p=lab_line(seg,actor,sess,n)->'payload';
    if output then m=jsonb_set(m,'{toolCall,output}',p->'output'); end if;
    return m||jsonb_build_object('rawTranscriptPayload',p);
  end $$;

      create table lab_versions(
        item uuid references lab_items on delete cascade,version integer,
        owner_id uuid not null,session uuid not null,raw_json jsonb not null, raw_text text,metadata jsonb not null,
        primary key(item,version));
create function lab_link() returns trigger language plpgsql as $$
      begin
        if new.visibility='personal' and new.conversation_item_id is not null
          and new.transport_chunk_text is null and new.session_id is not null then
          select lab_version into new.lab_version from conversation_items
          where id=new.conversation_item_id and owner_user_id=new.owner_user_id
            and session_id=new.session_id and visibility=new.visibility
            and raw_text is not distinct from new.raw_text and raw_json::text=new.raw_json::text
            and metadata::text=new.metadata::text for share;
          if found then
            new.raw_json='{}';new.metadata='{}';new.raw_text=null;
          end if;
        end if;

  if new.lab_version is null and new.visibility='personal' and new.source_kind='codex'
      and new.transport_chunk_text is null and new.source_line_number is not null then
    select case when count(*)=1 then (array_agg(s.id))[1] end into new.lab_segment
      from conversation_source_segments s join conversation_source_artifacts a on a.id=s.artifact_id
      where a.session_id=new.session_id and a.owner_user_id=new.owner_user_id and a.source_kind='codex'
        and a.external_session_id=new.external_session_id and s.storage_provider='filesystem'
        and new.source_line_number>=s.source_start_line and new.source_line_number<s.source_end_line;
    if new.lab_segment is not null then
      if lab_line(new.lab_segment,new.owner_user_id,new.session_id,new.source_line_number)::text
        is distinct from new.raw_json::text then new.lab_segment=null;
      else
        if (new.metadata::jsonb->'rawTranscriptPayload')::text=(new.raw_json::jsonb->'payload')::text then
          new.metadata=new.metadata::jsonb-'rawTranscriptPayload';
          new.lab_payload=true;

  if new.lab_payload and jsonb_typeof(new.metadata::jsonb->'toolCall')='object'
    and (new.metadata::jsonb#>'{toolCall,output}')::text=
        (new.raw_json::jsonb#>'{payload,output}')::text then
    new.metadata=new.metadata::jsonb#-'{toolCall,output}';
    new.lab_output=true;
  end if;

        end if;
        new.raw_json='{}';
      end if;
    end if;
  end if;

  if new.lab_segment is not null and new.metadata::jsonb ? 'transcriptMetadata' then
    declare common jsonb; keys text[]:=array['threadKind','parentThreadId','parentSessionId',
      'parentExternalSessionId','transcriptSessionId','transcriptMetadata'];
    begin
      select jsonb_object_agg(key,value) into common from jsonb_each(new.metadata::jsonb)
        where key=any(keys);
      select id into new.lab_context from lab_contexts
        where owner_id=new.owner_user_id and session=new.session_id and body::text=common::text
        limit 1 for key share;
      if not found then
        insert into lab_contexts(owner_id,session,body) values(new.owner_user_id,new.session_id,common)
          returning id into new.lab_context;
      end if;
      new.metadata=new.metadata::jsonb-keys;
    end;
  end if;

        if new.lab_version is null and new.transport_chunk_text is null then
          new.lab_data=jsonb_build_array(new.raw_json::jsonb,new.raw_text,new.metadata::jsonb);
          new.raw_json='{}'; new.raw_text=null; new.metadata='{}';
        end if;
        return new;
      end $$;
create trigger lab_link before insert on lab_observations for each row execute function lab_link();
create function lab_preserve() returns trigger language plpgsql as $$
      begin
        if old.lab_segment is not null then old.raw_json=lab_item_json(old); end if;
          if new.lab_segment is not null then
            if new.session_id is distinct from old.session_id then new.raw_json=old.raw_json;
            else new.raw_json=lab_item_json(new); end if;
          end if;
        if old.raw_json::text is distinct from new.raw_json::text or old.metadata::text is distinct from new.metadata::text
          or old.raw_text is distinct from new.raw_text or old.session_id is distinct from new.session_id then
          if exists(select 1 from lab_observations where conversation_item_id=old.id and lab_version=old.lab_version) then
            insert into lab_versions values(old.id,old.lab_version,old.owner_user_id,old.session_id,old.raw_json,old.raw_text,old.metadata);
          end if;
          new.lab_version=old.lab_version+1;
        end if;
        if new.lab_segment is not null and new.session_id is not distinct from old.session_id then
          new.raw_json='{}';
        end if;
        return new;
      end $$;
create trigger lab_preserve before update of raw_json,raw_text,metadata,session_id on lab_items for each row execute function lab_preserve();
      create view conversation_item_observations with (security_invoker=true) as select o.id,
        o.conversation_item_id,o.session_id,o.owner_user_id,o.visibility,o.canonical_item_key,
        o.observation_key,o.observation_kind,o.ingestion_status,o.observation_component,
        o.source_kind,o.source_adapter_version,o.source_transport,o.external_session_id,
        o.external_thread_id,o.external_turn_id,o.external_item_id,o.canonical_stable_item_id,
        o.source_record_type,o.source_event_type,o.source_line_number,o.source_sequence,
        o.event_time,o.observed_at,case when o.lab_segment is not null then lab_line(o.lab_segment,
        o.owner_user_id,o.session_id,o.source_line_number) when o.lab_data is not null then o.lab_data->0 when o.lab_version is null then o.raw_json when c.id is not null then c.raw_json else h.raw_json end as raw_json,
        case when o.lab_data is not null then o.lab_data->>1 when o.lab_version is null then o.raw_text when c.id is not null then c.raw_text else h.raw_text end as raw_text,
        o.transport_chunk_index,o.transport_chunk_count,o.transport_chunk_text,o.transport_chunk_encoding,
        o.source_hash,o.payload_hash,o.source_idempotency_key,case when o.lab_segment is not null then lab_observation_metadata(
    case when o.lab_context is null then o.lab_data::jsonb->2 else (o.lab_data::jsonb->2)||ctx.body::jsonb end,
        o.lab_payload,o.lab_output,o.lab_segment,o.owner_user_id,o.session_id,o.source_line_number) when o.lab_data is not null then o.lab_data->2 when o.lab_version is null then o.metadata when c.id is not null then c.metadata else h.metadata end as metadata,
        o.created_at,o.updated_at
      from lab_observations o
      left join lab_contexts ctx on ctx.id=o.lab_context and ctx.owner_id=o.owner_user_id and ctx.session=o.session_id
      left join conversation_items c on c.id=o.conversation_item_id and c.lab_version=o.lab_version
      and c.owner_user_id=o.owner_user_id and c.session_id=o.session_id and c.visibility=o.visibility
      left join lab_versions h on h.item=o.conversation_item_id and h.version=o.lab_version
      and h.owner_id=o.owner_user_id and h.session=o.session_id;

alter table lab_items alter column raw_json set statistics 0,alter column metadata set statistics 0,alter column raw_text set statistics 0;

alter table lab_observations alter column lab_data set statistics 0,alter column raw_json set statistics 0,
        alter column metadata set statistics 0,alter column raw_text set statistics 0;

alter table tool_events alter column tool_input set statistics 0,alter column tool_response set statistics 0;

alter table memory_embeddings alter column source_text set statistics 0;

alter table memory_events alter column payload set statistics 0;

alter table memory_nodes alter column source_items_json set statistics 0,alter column summary_structured_json set statistics 0,
        alter column body_text set statistics 0,alter column summary_text set statistics 0;

alter table messages alter column content set statistics 0,alter column content_json set statistics 0;

alter table workflow_token_usage alter column metadata set statistics 0;

create type lab_string;
create function lab_string_in(cstring) returns lab_string as '@root@/strings.so' language C immutable strict parallel safe;
create function lab_string_out(lab_string) returns cstring as '@root@/strings.so','lab_json_out' language C immutable strict parallel safe;
      create type lab_string(input=lab_string_in,output=lab_string_out,internallength=variable,storage=external,alignment=int4,category='S');
      create cast (lab_string as text) with inout as implicit;
      create cast (text as lab_string) with inout as assignment;
create function lab_join(lab_string,text) returns text language sql immutable strict parallel safe as 'select $1::text || $2';
create function lab_join(text,lab_string) returns text language sql immutable strict parallel safe as 'select $1 || $2::text';
      create operator || (leftarg=lab_string,rightarg=text,function=lab_join);
      create operator || (leftarg=text,rightarg=lab_string,function=lab_join);
alter table memory_embeddings alter column source_text type lab_string using source_text::lab_string;
alter table memory_nodes alter column summary_text type lab_string using summary_text::lab_string,
        alter column body_text type lab_string using body_text::lab_string;

alter table memory_events set (toast_tuple_target=8000);

alter table lab_observations alter column canonical_item_key set statistics 4,alter column observation_key set statistics 4,
        alter column external_item_id set statistics 4,alter column source_hash set statistics 4,
        alter column payload_hash set statistics 4,alter column source_idempotency_key set statistics 4;

alter table lab_items alter column external_item_id set statistics 4,alter column source_hash set statistics 4,
        alter column idempotency_key set statistics 4,alter column canonical_item_key set statistics 4;

alter table memory_embeddings alter column source_hash set statistics 4,alter column embedding_input_hash set statistics 4;

alter table memory_events alter column idempotency_key set statistics 4,alter column source_hash set statistics 4;

alter table memory_nodes alter column idempotency_key set statistics 4,alter column source_hash set statistics 4;

alter table messages alter column idempotency_key set statistics 4,alter column source_hash set statistics 4;

alter table sync_semantic_changes alter column revision_hash set statistics 4;

alter table tool_events alter column idempotency_key set statistics 4,alter column source_hash set statistics 4;
$personal$, '@root@', root), '@db@', db);
  END IF;
END
$storage$;
