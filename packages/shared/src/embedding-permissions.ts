import type { EmbeddingPermission } from "./embedding-compatibility.js";

// Release input. Never read compatibility permissions from the environment,
// a runtime receipt, or a Personal Device Sync peer.
// Pin the exact Qwen3 contracts. A change to a model or input transform
// must not silently carry these permissions over to a new producer.
const mlx = "e7eb099775b39d3e121872c43e960f00a1cb774f0784ee3d632db3ce5d7d3c65";
const ggufCpu =
  "2a7dd5145c07f6e2e81c58ff9a6e5fdcc0ef1ea995328252bae75c3de294c6d8";
const ggufMetal =
  "48e1fbd518cb8807fce44da83ca096b3a83647fb83d979d6aa8925b374f8b8f7";

export const releaseEmbeddingPermissions: readonly EmbeddingPermission[] = [
  ggufCpu,
  ggufMetal
].flatMap((gguf) =>
  (["recall", "work"] as const).flatMap((use) => [
    { consumer: mlx, document: gguf, use },
    { consumer: gguf, document: mlx, use }
  ])
);
