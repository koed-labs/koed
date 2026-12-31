import {
  mlxModelConfig as mlx,
  canonicalEmbeddingSourceHashSql,
  queuedSourceContentHashSql,
  localGgufEpoch,
  pdsEmbeddingPair,
  localReceiptDatabase,
  readLegacyGgufEvidence,
  legacyGgufRowsSql,
  localMlxEpoch,
  localReceiptRuntime,
  localRetrievalSchema,
  resolveSupportedEmbeddingModelConfig
} from "@koed-labs/shared";
import { createHash } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { resolve } from "node:path";

// A new checkpoint must carry positive evidence for the complete contract.
// Preserve legacy GGUF rows whose provenance predates these columns. Only
// compiled constants enter this fragment, never request or environment data.
export function embeddingProvenanceSql(alias: "me" | "embedding" | "e" | "") {
  const column = alias ? alias + "." : "";
  return `(${column}embedding_model <> '${mlx.key}' or (
    ${column}model_artifact_hash = '${mlx.defaultArtifactSha256}'
    and ${column}embedding_dimensions = ${mlx.dimensions}
    and ${column}embedding_version = '${mlx.key}'
    and ${column}tokenizer = '${mlx.tokenizer}'
    and ${column}input_transform = '${mlx.inputTransform}'
    and ${column}pooling = '${mlx.pooling}'
    and ${column}normalization = '${mlx.normalization}'
  ))`;
}

// Only local Recall and completion detection can consume this receipt. Sync,
// import, hosted processing and work claims still require exact identities.
const gguf = resolveSupportedEmbeddingModelConfig("qwen3-0.6b");

function selectedPair(use: "recall" | "work") {
  const home = process.env.KOED_HOME;
  const selection =
    process.env.KOED_LOCAL_EMBEDDING_SELECTION ??
    process.env.KOED_LOCAL_MLX_SELECTION;
  if (
    !selection ||
    !home ||
    process.env.KOED_DEPENDENCY_MODE !== "bundled-local"
  )
    return;
  const store = resolve(home, "runtime/native");
  if (
    !/^[a-f0-9]{64}$/.test(selection) ||
    readlinkSync(resolve(store, "current")) !== "selections/" + selection
  )
    throw new Error("Local retrieval selection changed. Restart Koed.");
  const raw = readFileSync(
    resolve(store, "selections", selection, "selection.json")
  );
  if (createHash("sha256").update(raw).digest("hex") !== selection)
    throw new Error("Invalid local retrieval receipt.");
  const receipt = JSON.parse(raw.toString("utf8")) as {
    core?: { components?: { swiftMlx?: unknown; llamaCpp?: unknown } };
    localRetrieval?: unknown;
  };
  const local = localRetrievalSchema.parse(receipt.localRetrieval);
  const swift = localReceiptRuntime(local) === "swift-mlx";
  const components = receipt.core?.components;
  if (
    !components ||
    !!components.swiftMlx !== swift ||
    !!components.llamaCpp === swift ||
    process.env.EMBEDDING_MODEL !== (swift ? mlx.key : gguf.key) ||
    (local.version === 2 && !process.env.KOED_LOCAL_EMBEDDING_SELECTION)
  )
    throw new Error("Unsupported local retrieval runtime.");
  const database = localReceiptDatabase(local, use);
  if (!database) return;
  const observation =
    swift && local.version === 2 && local.legacy
      ? readLegacyGgufEvidence(home)
      : undefined;
  if (
    swift &&
    local.version === 2 &&
    local.legacy &&
    (!observation ||
      (observation.revision !== local.legacy &&
        observation.priorRevision !== local.legacy) ||
      observation.database !== database)
  ) {
    throw new Error(
      "Historical GGUF evidence changed. Review the selected runtime."
    );
  }
  const history =
    use === "recall" || observation?.work ? observation : undefined;
  return {
    database,
    legacyGguf:
      swift && local.version === 2 && !local.legacy && local.legacyGguf,
    history,
    query: swift ? mlx : gguf,
    stored: swift ? gguf : mlx,
    epoch: swift ? localGgufEpoch : localMlxEpoch
  };
}

export function mixedLocalRecall() {
  return Boolean(
    selectedPair("recall") ||
    pdsEmbeddingPair("import", "receive") ||
    pdsEmbeddingPair("import", "send")
  );
}

export const matchingQueuedSourceSql = `(me.embedding_model=$1 or (
  me.owner_user_id=s.owner_user_id and
  me.embedding_source_content_hash=${queuedSourceContentHashSql}
))`;

// The summary query already checks the published node revision. Direct
// candidates must also belong to the current source, including after a
// producer change that preserved the earlier result for offline use.
const currentDirectEmbeddingSql = `(me.memory_node_id is not null or
  me.source_hash = case
    when ev.id is not null then coalesce(ev.source_hash,
      encode(sha256(convert_to('memory_event:' || ev.id::text || ':' ||
        coalesce(ev.payload #>> '{metadata,embeddingContent}',ev.payload->>'content'),'UTF8')),'hex'))
    when msg.id is not null then coalesce(msg.source_hash,
      encode(sha256(convert_to('message:' || msg.id::text || ':' || msg.content,'UTF8')),'hex'))
    when cma.id is not null then encode(sha256(convert_to(
      cma.id::text || ':curated-memory-embedding-v1:' ||
      extract(epoch from greatest(cma.updated_at,cmt.updated_at))::text,'UTF8')),'hex')
  end)`;

// Keep a mismatched row in the coverage calculation, but never score it.
export const matchingRecallSourceSql = `(${currentDirectEmbeddingSql}
  and (me.embedding_model=$5 or me.embedding_source_content_hash=${canonicalEmbeddingSourceHashSql}))`;

// Imported evidence stays separate from local processing stamps. Verify
// the retained group, producer and source closure on every use, including
// after changing back to the producer's own model. No network is needed.
function peerReceiptSql(
  alias: string,
  pair: NonNullable<ReturnType<typeof pdsEmbeddingPair>>
) {
  const m = alias || "memory_embeddings";
  const receipt = m + ".pds_embedding_receipt";
  const { document } = pair;
  return `(${m}.embedding_model='${document.key}' and ${m}.embedding_version='${document.key}'
    and ${m}.embedding_dimensions=${document.dimensions} and ${m}.model_artifact_hash='${document.defaultArtifactSha256}'
    and ${m}.tokenizer='${document.tokenizer}' and ${m}.input_transform='${document.inputTransform}'
    and ${m}.pooling='${document.pooling}' and ${m}.normalization='${document.normalization}'
    and ${receipt}->>'rule' in ('${pair.receiptRule}','${pair.rule}')
    and ${receipt}->>'processingContract'='${pair.epoch}'
    and public.pds_embedding_receipt_valid(${m}.id,'${pair.contractHash}'))`;
}

export function localEmbeddingMatchSql(
  alias: "me" | "embedding" | "e" | "",
  start: 1 | 3 | 4 | 5,
  use: "recall" | "work",
  vectorAlias?: "v" | "vectors" | "vector"
) {
  const c = alias ? alias + "." : "";
  const model = "$" + start,
    dimensions = "$" + (start + 1),
    version = "$" + (start + 2);
  const sameProducer = pdsEmbeddingPair("import", "send");
  // A same-producer MLX row that Recall cannot trust must remain repairable.
  const exact = `${c}embedding_model = ${model} and ${c}embedding_dimensions = ${dimensions}
   and ${c}embedding_version = ${version}
   and ${embeddingProvenanceSql(alias)}
   and (${c}pds_embedding_receipt is null ${sameProducer ? `or ${peerReceiptSql(alias, sameProducer)}` : ""})`;
  const pair = selectedPair(use);
  const peer = pdsEmbeddingPair(use, "receive");
  if (!pair && !peer) return exact;
  const query = pair?.query ?? peer!.consumer;
  const stored = pair?.stored ?? peer!.document;
  const authorities: string[] = [];
  if (pair) {
    // Keep the pinned producer, vector, source and database checks below.
    // Hosted imports and peer mappings cannot establish a local write.
    const historical = pair.legacyGguf
      ? `or (${c}local_processing_contract is null and not exists (
          select 1 from public.pds_memory_embedding_mappings mapped
          where mapped.memory_embedding_id=${alias || "memory_embeddings"}.id))`
      : pair.history
        ? `or (${c}local_processing_contract is null and ${c}id in (${legacyGgufRowsSql(pair.history)}))`
        : "";
    authorities.push(`((${c}local_processing_contract='${pair.epoch}' ${historical}) and ${c}pds_embedding_receipt is null
      and ${c}hosted_upstream_id is null
      and (select encode(sha256(convert_to(system_identifier::text || ':' || current_database() || ':' || (select oid::text from pg_catalog.pg_database where datname=current_database()), 'UTF8')), 'hex') from pg_catalog.pg_control_system()) = '${pair.database}')`);
  }
  if (peer && peer.document.key === stored.key)
    authorities.push(peerReceiptSql(alias, peer));
  // Preflight only describes the rows at activation. Recheck other-producer
  // vectors on use, including later writes and replicas. A zero vector gives
  // NaN cosine distance and must never satisfy a coverage or work check.
  const unitVector = vectorAlias
    ? `abs(vector_norm(${vectorAlias}.embedding) - 1) < 0.001`
    : `exists (select 1 from memory_embeddings_1024 checked_vector
        where checked_vector.memory_embedding_id=${alias || "memory_embeddings"}.id
          and abs(vector_norm(checked_vector.embedding) - 1) < 0.001)`;
  // The database fingerprint is validated hex. Values supplied by a caller
  // remain bind parameters, including the requested model and version.
  return `((${exact}) or (
     ${model} = '${query.key}' and ${version} = '${query.key}' and ${dimensions} = 1024
     and (${authorities.join(" or ")})
     and ${c}visibility='personal' and ${c}personal_deleted_at is null
     and ${c}embedding_source_content_hash ~ '^[a-zA-Z0-9_-]{43}$'
     and ${c}embedding_input_hash ~ '^[a-zA-Z0-9_-]{43}$'
     and (${c}source_text='[koed encrypted embedding source]' or
       ${c}embedding_input_hash=translate(encode(sha256(convert_to(${c}source_text,'UTF8')),'base64'),'+/=','-_'))
     and ${unitVector}
     and ${c}embedding_model='${stored.key}' and ${c}embedding_version='${stored.key}'
     and ${c}embedding_dimensions=1024 and ${c}model_artifact_hash='${stored.defaultArtifactSha256}'
     and ${c}tokenizer='${stored.tokenizer}' and ${c}input_transform='${stored.inputTransform}'
     and ${c}pooling='last' and ${c}normalization='l2'
   ))`;
}
