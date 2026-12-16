import assert from "node:assert/strict";
const refs =
  "memory_events e cross join lateral jsonb_array_elements_text(e.payload::jsonb#>'{metadata,rawConversationItemIds}') with ordinality r(id,ord) join conversation_items c on c.id=r.id::uuid";
// Only strip generated headers. Keep text within outline entries unmodified.
const outline =
  "memory_nodes cross join lateral regexp_split_to_table(summary_text,'- [[]memory_event memory_events:[a-f0-9-]{36} turn:[a-f0-9-]{36}[]]') with ordinality parts(entry,pos)";
const checks = {
  itemLabels: [
    "conversation_items",
    "source_hash::text,source_adapter_version::text,source_transport::text,source_record_type::text,source_event_type::text,projection_version::text,external_item_id::text"
  ],
  observationLabels: [
    "conversation_item_observations",
    "source_hash::text,source_adapter_version::text,source_transport::text,source_record_type::text,source_event_type::text,observation_kind::text,ingestion_status::text,external_item_id::text"
  ],
  items: [
    "conversation_items",
    "raw_json::jsonb,raw_text,metadata::jsonb,source_hash,projection_status"
  ],
  observations: [
    "conversation_item_observations",
    "raw_json::jsonb,raw_text,metadata::jsonb,source_hash"
  ],
  tools: [
    "tool_events",
    "tool_name,tool_input::jsonb,tool_response::jsonb,status"
  ],
  events: [
    "memory_events",
    "event_type,payload::jsonb->'content',payload::jsonb#>'{metadata,lcmContent}',payload::jsonb#>'{metadata,embeddingContent}',token_count,include_in_embedding,include_in_lcm"
  ],
  references: [refs, "c.source_hash,c.source_line_number,c.source_sequence"],
  referencePositions: [
    refs,
    "c.source_hash,c.source_line_number,c.source_sequence,r.ord"
  ],
  outlineEntries: [outline, "source_event_count,entry"],
  outlinePositions: [outline, "source_event_count,entry,pos"],
  eventIdentity: [
    "memory_events",
    "id,turn_id,event_type,payload::jsonb->'content',payload::jsonb#>'{metadata,lcmContent}'"
  ],
  fullOutlines: ["memory_nodes", "summary_text,source_event_count"],
  nodeBodies: [
    "memory_nodes",
    "body_text,summary_token_estimate,source_token_estimate,source_span_start,source_span_end"
  ],
  nodeLinks: [
    "memory_node_sources s join memory_nodes n on n.id=s.memory_node_id",
    "n.summary_text,s.memory_event_id,s.source_order"
  ],
  linkedReferences: [
    refs,
    "e.id,c.source_hash,c.source_line_number,c.source_sequence,r.ord"
  ],
  nodeInputs: [
    "memory_embeddings where memory_node_id is not null",
    "embedding_input_hash,source_chunk_index,source_chunk_count"
  ],
  vectorBytes: [
    "memory_embeddings e join memory_embeddings_1024 v on v.memory_embedding_id=e.id",
    "e.embedding_input_hash,e.source_chunk_index,sha256(vector_send(v.embedding))"
  ],
  vectorLinks: [
    "memory_embeddings e left join memory_embeddings_1024 v on v.memory_embedding_id=e.id left join memory_nodes n on n.id=e.memory_node_id",
    "e.memory_event_id,n.summary_text,e.source_chunk_index,e.source_chunk_count,e.source_text,e.input_token_count,e.embedding_input_hash,e.embedding_model,e.embedding_dimensions,e.embedding_version,e.model_artifact_hash,e.tokenizer,e.input_transform,e.pooling,e.normalization,sha256(vector_send(v.embedding))"
  ],
  eventInputs: [
    "memory_embeddings where memory_event_id is not null",
    "embedding_input_hash,source_chunk_index,source_chunk_count"
  ],
  nodeChunks: [
    "memory_embeddings where memory_node_id is not null",
    "source_text,source_chunk_index,source_chunk_count,input_token_count"
  ]
};

export async function compare(pools, encrypted) {
  for (const [label, [from, columns]] of Object.entries(checks)) {
    if (
      encrypted &&
      !["vectorBytes", "eventInputs", "nodeInputs"].includes(label)
    )
      continue;
    const sql =
      "select encode(sha256(convert_to(row(" +
      columns +
      ")::text,'UTF8')),'hex') digest from " +
      from +
      " order by digest";
    const [left, right] = await Promise.all(
      pools.map(async (p) => (await p.query(sql)).rows)
    );
    assert.ok(
      left.length > 0 &&
        left.length === right.length &&
        left.every((row, i) => row.digest === right[i].digest),
      label
    );
  }
}
