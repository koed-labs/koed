import {
  pdsArtifactCompatibilityHash,
  embeddingArtifactOverride,
  resolveSupportedEmbeddingModelConfig
} from "@koed-labs/shared";

export interface CurrentEmbeddingConfig {
  model: string;
  dimensions: number;
  version: string;
  table: string;
}

export const embeddingTableForDimensions = (dimensions: number): string => {
  if (dimensions === 384) return "memory_embeddings_384";
  if (dimensions === 1024) return "memory_embeddings_1024";
  if (dimensions === 1536) return "memory_embeddings_1536";
  if (dimensions === 3072) return "memory_embeddings_3072";
  throw new Error(`Unsupported local embedding dimensions: ${dimensions}`);
};

export const currentEmbeddingConfig = (): CurrentEmbeddingConfig => {
  const config = resolveSupportedEmbeddingModelConfig(
    process.env.EMBEDDING_MODEL
  );
  return {
    model: config.key,
    dimensions: config.dimensions,
    version: config.key,
    table: embeddingTableForDimensions(config.dimensions)
  };
};

export const ENCRYPTED_MEMORY_NODE_TEXT = "[koed encrypted memory node]";
// Test the stored fields before joining them. Captured code can quote either
// placeholder inside an otherwise ordinary summary.
export const nodeEmbeddingTextSql = `
  ('${ENCRYPTED_MEMORY_NODE_TEXT}' in (mn.summary_text, mn.body_text)) is true as encrypted_node_text,
  case
    when mn.body_text is null or btrim(mn.body_text) = ''
      or btrim(mn.body_text) = btrim(mn.summary_text)
    then btrim(mn.summary_text)
    else btrim(mn.summary_text || ' ' || mn.body_text)
  end as text`;

export const nodeWorkRevisionSql = `encode(digest(
  coalesce(mn.source_hash, mn.id::text)
    || ':lcm-summary-embedding-anchors-v1:'
    || mn.summary_embedding_revision::text,
  'sha256'
), 'hex')`;

export const deviceEmbeddingContractHash = (
  embeddingModelConfig: ReturnType<typeof resolveSupportedEmbeddingModelConfig>
) =>
  pdsArtifactCompatibilityHash({
    artifactClass: "memory_embedding/v1",
    modelKey: embeddingModelConfig.key,
    modelArtifactHash:
      embeddingArtifactOverride(process.env) ??
      embeddingModelConfig.defaultArtifactSha256,
    dimensions: String(embeddingModelConfig.dimensions),
    tokenizer: embeddingModelConfig.tokenizer,
    inputTransform: embeddingModelConfig.inputTransform,
    pooling: embeddingModelConfig.pooling,
    normalization: embeddingModelConfig.normalization,
    embeddingVersion: embeddingModelConfig.key
  });

// Shared by queue discovery and aggregate backlog diagnostics. Inference and
// commit still check the full identity, membership and fencing generation.
export const deviceClaimReadySql = (parameter: 4 | 5) => `
  not exists (
    select 1
    from pds_memory_event_mappings event_mapping
    where s.source_type = 'memory_event'
      and event_mapping.memory_event_id = s.source_id
    union all
    select 1
    from pds_lcm_node_mappings node_mapping
    where s.source_type = 'memory_node'
      and node_mapping.memory_node_id = s.source_id
  )
  or (
    s.source_type = 'memory_event'
    and exists (
      select 1
      from pds_memory_event_mappings source_mapping
      join pds_semantic_work_claims claim
        on claim.group_id = source_mapping.group_id
       and claim.local_source_type = 'memory_event'
       and claim.local_source_id = source_mapping.memory_event_id
       and claim.source_content_hash = source_mapping.content_hash
      where source_mapping.memory_event_id = s.source_id
        and claim.work_class = 'memory_embedding'
        and claim.compatibility_contract_hash = $${parameter}
        and claim.state = 'active'
        and claim.expires_at > now()
    )
  )
  or (
    s.source_type = 'memory_node'
    and exists (
      select 1
      from pds_lcm_node_mappings source_mapping
      join pds_semantic_work_claims claim
        on claim.group_id = source_mapping.group_id
       and claim.local_source_type = 'lcm_node'
       and claim.local_source_id = source_mapping.memory_node_id
       and claim.source_content_hash = source_mapping.content_hash
      where source_mapping.memory_node_id = s.source_id
        and claim.work_class = 'memory_embedding'
        and claim.compatibility_contract_hash = $${parameter}
        and claim.state = 'active'
        and claim.expires_at > now()
    )
  )
`;
