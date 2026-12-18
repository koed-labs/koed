import {
  mlxModelConfig as mlx,
  localGgufEpoch,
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

function migratedDatabase() {
  const home = process.env.KOED_HOME;
  const selection = process.env.KOED_LOCAL_MLX_SELECTION;
  if (
    !selection ||
    !home ||
    process.env.EMBEDDING_MODEL !== mlx.key ||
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
    core?: { components?: { swiftMlx?: unknown } };
    localRetrieval?: unknown;
  };
  if (!receipt.core?.components?.swiftMlx)
    throw new Error("Unsupported local retrieval runtime.");
  return localRetrievalSchema.parse(receipt.localRetrieval).database;
}

export function localEmbeddingMatchSql(
  alias: "me" | "embedding" | "e" | "",
  start: 1 | 4 | 5,
  recall = false
) {
  const c = alias ? alias + "." : "";
  const model = "$" + start,
    dimensions = "$" + (start + 1),
    version = "$" + (start + 2);
  const exact = `${c}embedding_model = ${model} and ${c}embedding_dimensions = ${dimensions}
   and ${c}embedding_version = ${version}`;
  const database = migratedDatabase();
  if (!database)
    return recall ? exact + " and " + embeddingProvenanceSql(alias) : exact;
  // The database fingerprint is validated hex. Values supplied by a caller
  // remain bind parameters, including the requested model and version.
  return `((${exact} and ${embeddingProvenanceSql(alias)}) or (
     ${model} = '${mlx.key}' and ${version} = '${mlx.key}' and ${dimensions} = 1024
     and (select encode(sha256(convert_to(system_identifier::text || ':' || current_database() || ':' || (select oid::text from pg_catalog.pg_database where datname=current_database()), 'UTF8')), 'hex') from pg_catalog.pg_control_system()) = '${database}'
     and ${c}visibility='personal' and ${c}personal_deleted_at is null
     and ${c}local_processing_contract='${localGgufEpoch}'
     and ${c}embedding_model='${gguf.key}' and ${c}embedding_version='${gguf.key}'
     and ${c}embedding_dimensions=1024 and ${c}model_artifact_hash='${gguf.defaultArtifactSha256}'
     and ${c}tokenizer='${gguf.tokenizer}' and ${c}input_transform='${gguf.inputTransform}'
     and ${c}pooling='last' and ${c}normalization='l2'
   ))`;
}
