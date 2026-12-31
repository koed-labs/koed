import { z } from "zod";
import {
  activeCuratedMemoryEvidencePredicate,
  semanticMemoryEventEligibleSql
} from "./embedding-source-eligibility.js";
import {
  localGgufEpoch,
  resolveSupportedEmbeddingModelConfig
} from "./embedding-models.js";
import { mlxModelConfig as mlx } from "./embedding-runtime.js";
import {
  releaseEmbeddingPolicy,
  localMlxEpoch
} from "./embedding-compatibility.js";
import { pdsDocumentPermission } from "./pds-embedding-policy.js";
import type { LegacyGgufEvidence } from "./legacy-gguf-evidence.js";

const gguf = resolveSupportedEmbeddingModelConfig("qwen3-0.6b");
// The stopped cluster returns only aggregate counts and an internal fingerprint.
// Retain historical NULLs. Older schemas may not have the column at all.
const sha = (expr: string) =>
  `encode(sha256(convert_to(${expr},'UTF8')),'hex')`;
const inputHash = (expr: string) =>
  `translate(encode(sha256(convert_to(${expr},'UTF8')),'base64'),'+/=','-_')`;

// The stopped audit and live Recall join the same source aliases. Hash the
// complete Worker input, including anchors, independently of chunk boundaries.
const lexicalAnchorsSql = (
  alias: "mn" | "s"
) => `coalesce(chr(10)||chr(10)||'Lexical anchors:'||chr(10)||(
      select string_agg('- '||anchor,chr(10) order by position)
      from jsonb_array_elements_text(${alias}.summary_structured_json->'lexical_anchors')
        with ordinality as anchors(anchor,position)), '')`;

const canonicalSourceTextSql = `case
   when ev.id is not null then coalesce(ev.payload #>> '{metadata,embeddingContent}',ev.payload->>'content')
   when msg.id is not null then msg.content
   when cma.id is not null then concat_ws(chr(10),nullif(cma.assertion_text,''),
    case when cmt.title<>'' then 'Topic: ' || cmt.title end,
    case when cardinality(cma.tags)>0 then 'Tags: ' || array_to_string(cma.tags,', ') end)
   when mn.id is not null and (
     (mn.summary_model is null and mn.summary_structured_json is null)
     or jsonb_typeof(mn.summary_structured_json->'lexical_anchors')='array'
   ) then
    (case when mn.body_text is null or btrim(mn.body_text) in ('',btrim(mn.summary_text))
      then btrim(mn.summary_text) else btrim(mn.summary_text || ' ' || mn.body_text) end)
    || ${lexicalAnchorsSql("mn")}
  end`;
export const canonicalEmbeddingSourceHashSql = inputHash(
  canonicalSourceTextSql
);
export const queuedSourceContentHashSql = inputHash(`s.text || case
  when s.source_type='memory_node' and jsonb_typeof(s.summary_structured_json->'lexical_anchors')='array'
  then ${lexicalAnchorsSql("s")} else '' end`);

// Match String.trim() explicitly. PostgreSQL's locale and the launcher's
// whitespace normalization must not alter the set of accepted separators.
const trimCharacters =
  "U&'\\0009\\000A\\000B\\000C\\000D\\0020\\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\2028\\2029\\202F\\205F\\3000\\FEFF'";

// The Worker and tokenizer may trim each segment. Only skip whitespace
// between matching excerpts, never within one. Keep the common case cheap.
const coversText = `case when cardinality(parts)=1 then parts[1]=canonical
  else exists (
    with recursive matched(n,remaining) as (
      select 0,canonical
      union all
      select n+1,ltrim(substr(remaining,length(parts[n+1])+1),${trimCharacters})
      from matched
      where n<cardinality(parts) and starts_with(remaining,parts[n+1])
    )
    select 1 from matched where n=cardinality(parts) and remaining=''
  ) end`;

export const ggufDatabaseIdentitySql = `system_identifier::text || ':' || current_database() || ':' ||
 (select oid::text from pg_catalog.pg_database where datname=current_database())`;

// The installer examines every producer. During Recall or work checks, only
// historical GGUF sets need this additional check. Keep both decisions on
// the same source serialization and published revision.
export function ggufSourceSetsSql(
  mode: "gguf" | "mixed" | "historical",
  policy = releaseEmbeddingPolicy
) {
  const mixed = mode === "mixed";
  const historicalOnly = mode === "historical";
  const receipt = "to_jsonb(m)->'pds_embedding_receipt'";
  const peerChecks = mixed
    ? [gguf, mlx].flatMap((document) => {
        const permission = pdsDocumentPermission(document.key, "work", policy);
        if (
          !permission ||
          !pdsDocumentPermission(document.key, "recall", policy)
        )
          return [];
        return [
          `when m.embedding_model='${document.key}' and ${receipt}->>'rule' in ('${permission.receiptRule}','${permission.rule}')
      and ${receipt}->>'processingContract'='${permission.epoch}'
      and public.pds_embedding_receipt_valid(m.id,'${permission.contractHash}') then '${permission.epoch}'`
        ];
      })
    : [];
  // Preserve the difference between absent history and a failed receipt.
  const epoch = `case
    when to_jsonb(m)->>'hosted_upstream_id' is not null then 'hosted'
    when ${receipt} is null or ${receipt}='null'::jsonb
    then case when to_jsonb(m)->>'local_processing_contract' is null
      and exists (select 1 from public.pds_memory_embedding_mappings mapped
       where mapped.memory_embedding_id=m.id)
      then 'unverified-peer' else to_jsonb(m)->>'local_processing_contract' end
    ${peerChecks.join(" ")} else 'unverified-peer' end`;

  const allowedMlx = mixed
    ? `or (embedding_model='${mlx.key}' and embedding_version='${mlx.key}'
    and embedding_dimensions=1024 and model_artifact_hash='${mlx.defaultArtifactSha256}'
    and tokenizer='${mlx.tokenizer}' and input_transform='${mlx.inputTransform}'
    and pooling='last' and normalization='l2' and epoch='${localMlxEpoch}')`
    : "";
  return `active as (
 select m.*, v.embedding, ${epoch} as epoch, ${receipt} as peer_receipt,
  case
   when m.memory_event_id is not null then coalesce(ev.source_hash,
    ${sha("'memory_event:' || ev.id::text || ':' || coalesce(ev.payload #>> '{metadata,embeddingContent}',ev.payload->>'content')")})
   when m.memory_node_id is not null then
    ${sha("coalesce(mn.source_hash,mn.id::text) || ':lcm-summary-embedding-anchors-v1:' || mn.summary_embedding_revision::text")}
   when m.message_id is not null then coalesce(msg.source_hash,
    ${sha("'message:' || msg.id::text || ':' || msg.content")})
   when m.curated_memory_assertion_id is not null then
    ${sha("cma.id::text || ':curated-memory-embedding-v1:' || extract(epoch from greatest(cma.updated_at,coalesce(cmt.updated_at,cma.updated_at)))::text")}
  end as current_hash,
  mn.summary_model as node_summary_model,
  ${canonicalSourceTextSql} as current_text
 from public.memory_embeddings m
 left join public.memory_embeddings_1024 v on v.memory_embedding_id=m.id
 left join public.memory_events ev on ev.id=m.memory_event_id
  and ev.owner_user_id=m.owner_user_id and ev.invalidated_at is null and ev.personal_deleted_at is null
  and ev.include_in_embedding and ev.visibility='personal'
  and public.pds_session_recall_ready(ev.session_id) and ${semanticMemoryEventEligibleSql("ev")}
 left join public.memory_nodes mn on mn.id=m.memory_node_id and mn.owner_user_id=m.owner_user_id
  and mn.invalidated_at is null and mn.personal_deleted_at is null and mn.visibility='personal'
 left join public.messages msg on msg.id=m.message_id and msg.owner_user_id=m.owner_user_id
  and msg.invalidated_at is null and msg.visibility='personal'
 left join public.curated_memory_assertions cma on cma.id=m.curated_memory_assertion_id
  and cma.owner_user_id=m.owner_user_id and cma.status='current' and cma.suppressed_at is null
  and cma.visibility='personal' and (cma.expires_at is null or cma.expires_at>now())
  and ${activeCuratedMemoryEvidencePredicate("cma")}
 left join public.curated_memory_topics cmt on cmt.id=cma.topic_id
 where m.invalidated_at is null and m.personal_deleted_at is null
 ${historicalOnly ? `and m.embedding_model='${gguf.key}'` : ""}
), checked as materialized (
 select id,memory_node_id,memory_event_id,message_id,curated_memory_assertion_id,
  source_hash,embedding_source_content_hash,source_chunk_index,source_chunk_count,epoch,embedding_model,
  current_text,source_text,
  peer_receipt->>'artifactId' as peer_artifact,
  (${sha(`jsonb_build_array(id,extract(epoch from created_at),owner_user_id,visibility,memory_node_id,memory_event_id,message_id,
   curated_memory_assertion_id,source_hash,current_hash,source_chunk_index,source_chunk_count,
   embedding_source_content_hash,${inputHash("current_text")},embedding_input_hash,input_token_count,embedding_model,embedding_version,
   embedding_dimensions,model_artifact_hash,tokenizer,input_transform,pooling,normalization,epoch,peer_receipt,
   encode(sha256(vector_send(embedding)),'hex'))::text ||
   case when memory_node_id is null then '' else jsonb_build_array(node_summary_model)::text end`)}) as fingerprint,
  ((embedding_model='${gguf.key}' and embedding_version='${gguf.key}' and embedding_dimensions=1024
   and model_artifact_hash='${gguf.defaultArtifactSha256}' and tokenizer='${gguf.tokenizer}'
   and input_transform='${gguf.inputTransform}' and pooling='last' and normalization='l2'
   and (epoch is null or epoch='${localGgufEpoch}')) ${allowedMlx}) is true as valid_model,
  (embedding is not null and abs(vector_norm(embedding)-1)<0.001 and input_token_count between 1 and 4096
   and owner_user_id is not null and visibility='personal' and source_hash<>'' and source_hash=current_hash
   and num_nonnulls(memory_node_id,memory_event_id,message_id,curated_memory_assertion_id)=1
   and length(btrim(current_text))>0 and embedding_source_content_hash=${inputHash("current_text")}
   and source_text<>'' and source_text=btrim(source_text,${trimCharacters})
   and source_text<>'[koed encrypted embedding source]' and embedding_input_hash=${inputHash("source_text")}
  ) is true as valid_source
 from active
), grouped_sets as (
 select memory_node_id,memory_event_id,message_id,curated_memory_assertion_id,
  array_agg(id) as row_ids,
  ${sha("string_agg(fingerprint,'' order by id)")} as source_digest,
  btrim(min(current_text),${trimCharacters}) as canonical,
  array_agg(source_text order by source_chunk_index) as parts,
  case
  when not bool_and(valid_model) then 'unsupported'
  when not bool_and(valid_source) then 'invalid'
  when count(distinct source_hash)<>1 or count(distinct embedding_source_content_hash)<>1
   or count(distinct coalesce(peer_artifact,''))<>1
   or count(distinct coalesce(epoch,''))<>1 or min(source_chunk_count)<>max(source_chunk_count)
   or count(*)<>min(source_chunk_count) or count(distinct source_chunk_index)<>count(*)
   or min(source_chunk_index)<>0 or max(source_chunk_index)<>count(*)-1 then 'incomplete'
  when bool_and(epoch is null) then 'historical'
  else 'verified' end as state
 from checked group by memory_node_id,memory_event_id,message_id,curated_memory_assertion_id,embedding_model
), producer_sets as (
 select memory_node_id,memory_event_id,message_id,curated_memory_assertion_id,
   row_ids, source_digest,
   case when state in ('verified','historical') and (${coversText}) is not true
    then 'invalid' else state end as state
 from grouped_sets
)`;
}

// Bind each approved source independently. An unrelated new document cannot
// inherit an old decision or invalidate another document's original proof.
export function legacyGgufMatchSql(history: LegacyGgufEvidence) {
  const digest = z.string().regex(/^[0-9a-f]{64}$/);
  const sources = history.sources.map((value) => digest.parse(value));
  return `((select ${sha(ggufDatabaseIdentitySql)} from pg_catalog.pg_control_system())='${digest.parse(history.database)}'
 and source_digest=any('{${sources.join(",")}}'::text[]))`;
}

export function legacyGgufRowsSql(history: LegacyGgufEvidence) {
  return `with ${ggufSourceSetsSql("historical")}
 select unnest(row_ids) from producer_sets
 where state='historical' and ${legacyGgufMatchSql(history)}`;
}
