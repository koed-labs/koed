import { mlxModelConfig } from "./embedding-runtime.js";
import {
  localGgufEpoch,
  embeddingArtifactOverride,
  resolveSupportedEmbeddingModelConfig
} from "./embedding-models.js";
import {
  localMlxEpoch,
  localPairApproved,
  localEmbeddingRule,
  releaseEmbeddingPolicy,
  type EmbeddingUse
} from "./embedding-compatibility.js";
import {
  pdsArtifactCompatibilityHash,
  type PdsEmbeddingContractV1
} from "./personal-device-artifact.js";

// A GGUF processing stamp cannot distinguish CPU and Metal. Require
// qualification for both. A local migration receipt confers no import right.
export function pdsEmbeddingPair(
  use: EmbeddingUse,
  direction: "receive" | "send",
  policy = releaseEmbeddingPolicy
) {
  const env = process.env;
  const mlx = mlxModelConfig;
  const gguf = resolveSupportedEmbeddingModelConfig("qwen3-0.6b");
  const local = env.EMBEDDING_MODEL === mlx.key ? mlx : gguf;
  if (
    env.KOED_DEPENDENCY_MODE !== "bundled-local" ||
    env.EMBEDDING_MODEL !== local.key ||
    (embeddingArtifactOverride(env) ?? local.defaultArtifactSha256) !==
      local.defaultArtifactSha256 ||
    (local === mlx
      ? env.KOED_LOCAL_MLX_EPOCH !== localMlxEpoch ||
        !!env.KOED_LOCAL_GGUF_EPOCH
      : env.KOED_LOCAL_GGUF_EPOCH !== localGgufEpoch ||
        !!env.KOED_LOCAL_MLX_EPOCH)
  )
    return;
  const document = direction === "send" ? local : local === mlx ? gguf : mlx;
  return pdsDocumentPermission(document.key, use, policy);
}

// The stopped-index audit has no running Worker or local environment.
// Resolve only the two compiled candidates from the approved release rule.
export function pdsDocumentPermission(
  key: string,
  use: EmbeddingUse,
  policy = releaseEmbeddingPolicy
) {
  const mlx = mlxModelConfig;
  const gguf = resolveSupportedEmbeddingModelConfig("qwen3-0.6b");
  if (key !== gguf.key && key !== mlx.key) return;
  const document = key === mlx.key ? mlx : gguf;
  const target = document === mlx ? "llama-server" : "swift-mlx";
  if (
    !localPairApproved(target, "import", policy) ||
    (use !== "import" && !localPairApproved(target, use, policy))
  )
    return;
  return {
    rule: policy.revision,
    receiptRule: localEmbeddingRule(target, "import"),
    epoch: document === mlx ? localMlxEpoch : localGgufEpoch,
    contractHash: portableHash(document),
    document,
    consumer: document === mlx ? gguf : mlx
  };
}

function portableHash(
  document: ReturnType<typeof resolveSupportedEmbeddingModelConfig>
) {
  const contract: PdsEmbeddingContractV1 = {
    artifactClass: "memory_embedding/v1",
    modelKey: document.key,
    embeddingVersion: document.key,
    dimensions: String(document.dimensions),
    modelArtifactHash: document.defaultArtifactSha256,
    tokenizer: document.tokenizer,
    inputTransform: document.inputTransform,
    pooling: document.pooling,
    normalization: document.normalization
  };
  return pdsArtifactCompatibilityHash(contract);
}

// A relay may coordinate only a fully reciprocal pair. It never needs the
// plaintext, the source hash or either device's runtime environment.
export function pdsEmbeddingWorkRule(policy = releaseEmbeddingPolicy) {
  for (const target of ["swift-mlx", "llama-server"] as const)
    for (const use of ["import", "work", "recall"] as const)
      if (!localPairApproved(target, use, policy)) return;
  return {
    revision: policy.revision,
    contracts: [
      portableHash(mlxModelConfig),
      portableHash(resolveSupportedEmbeddingModelConfig("qwen3-0.6b"))
    ].sort()
  };
}
