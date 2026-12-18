import { mlxModelConfig as mlx } from "@koed-labs/shared";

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
