ALTER TABLE "memory_embeddings" ADD COLUMN "local_processing_contract" text;--> statement-breakpoint
ALTER TABLE "memory_embeddings" ADD COLUMN "pds_embedding_receipt" jsonb;--> statement-breakpoint
ALTER TABLE "pds_semantic_work_claims" ADD COLUMN "completed_artifact_id" text, ADD COLUMN "embedding_work_token" text;--> statement-breakpoint
CREATE INDEX "pds_embedding_work_token_idx" ON "pds_semantic_work_claims" USING btree ("group_id","embedding_work_token") WHERE "pds_semantic_work_claims"."embedding_work_token" is not null;--> statement-breakpoint
CREATE INDEX "memory_embeddings_active_peer_owner_idx" ON "memory_embeddings" USING btree ("owner_user_id") WHERE "memory_embeddings"."pds_embedding_receipt" is not null and "memory_embeddings"."invalidated_at" is null and "memory_embeddings"."personal_deleted_at" is null;--> statement-breakpoint
-- Shared by the stopped-index audit, Recall and work checks. The caller
-- supplies the independently approved artifact contract, rule and epoch.
CREATE FUNCTION public.pds_embedding_receipt_valid(embedding_id uuid, expected_contract_hash text)
RETURNS boolean
LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, public
AS $$
  select exists (
    select 1 from memory_embeddings e
    where e.id=embedding_id and e.pds_embedding_receipt is not null
      and e.invalidated_at is null and e.personal_deleted_at is null
      and e.visibility='personal' and e.input_token_count between 1 and 4096
    and e.local_processing_contract is null
    and e.source_chunk_index::text=e.pds_embedding_receipt->>'chunkIndex'
    and e.source_chunk_count::text=e.pds_embedding_receipt->>'chunkCount'
    and e.input_token_count::text=e.pds_embedding_receipt->>'tokenCount'
    and e.embedding_source_content_hash=e.pds_embedding_receipt->>'sourceTextHash'
    and e.embedding_input_hash=e.pds_embedding_receipt->>'inputHash'
    and e.embedding_input_hash=translate(encode(sha256(convert_to(e.source_text,'UTF8')),'base64'),'+/=','-_')
    and exists(
      select 1 from pds_memory_embedding_mappings mapping
      join personal_device_groups g on g.id=mapping.group_id and g.state='active'
      join local_personal_identities i on i.id=g.local_personal_identity_id
      join pds_portable_artifacts a on a.group_id=g.id and a.artifact_id=e.pds_embedding_receipt->>'artifactId'
      join personal_device_group_members member on member.group_id=g.id
        and member.device_id=a.producer_device_id and member.status='active'
      join pds_retained_packages package on package.group_id=g.id
        and package.package_id=a.source_package_id and package.source_manifest_hash=a.source_manifest_hash
        and package.source_fingerprint=a.source_fingerprint and package.source_closure_hash=a.source_closure_hash
        and package.state='ready'
      join memory_embeddings_1024 peer_vector on peer_vector.memory_embedding_id=mapping.memory_embedding_id
      where mapping.memory_embedding_id=e.id and i.owner_user_id=e.owner_user_id
        and mapping.logical_embedding_id=e.pds_embedding_receipt->>'logicalEmbeddingId'
        and a.owner_user_id=i.owner_user_id and a.artifact_class='memory_embedding/v1'
        and a.state='imported' and a.semantic_claim_completed_at is not null
        and a.producer_device_id=e.pds_embedding_receipt->>'producerDeviceId'
        and member.signing_key_id=e.pds_embedding_receipt->>'signingKeyId'
        and member.signing_public_key=e.pds_embedding_receipt->>'signingPublicKey'
        and a.claim_generation=e.pds_embedding_receipt->>'generation'
        and a.payload_hash=e.pds_embedding_receipt->>'payloadHash'
        and a.compatibility_contract_hash=mapping.compatibility_contract_hash
        and mapping.compatibility_contract_hash=expected_contract_hash
        and encode(sha256(vector_send(peer_vector.embedding)),'hex')=e.pds_embedding_receipt->>'vectorDigest'
        and ((mapping.logical_source_type='memory_event' and exists(
          select 1 from pds_memory_event_mappings src where src.group_id=g.id
            and src.logical_event_id=mapping.logical_source_id and src.memory_event_id=e.memory_event_id
            and src.content_hash=mapping.source_content_hash and src.source_fingerprint=a.source_fingerprint
            and src.source_closure_hash=a.source_closure_hash))
          or (mapping.logical_source_type='lcm_node' and exists(
          select 1 from pds_lcm_node_mappings src where src.group_id=g.id
            and src.logical_node_id=mapping.logical_source_id and src.memory_node_id=e.memory_node_id
            and src.content_hash=mapping.source_content_hash and src.source_fingerprint=a.source_fingerprint
            and src.source_closure_hash=a.source_closure_hash)))

    )
  )
$$;
