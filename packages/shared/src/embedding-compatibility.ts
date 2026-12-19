import { releaseEmbeddingPermissions } from "./embedding-permissions.js";
import { createHash } from "node:crypto";
import { canonicalize } from "json-canonicalize";
import { z } from "zod";
import {
  DEFAULT_EMBEDDING_QUERY_INSTRUCTION,
  EMBEDDING_RETRIEVAL_QUERY_TRANSFORM,
  localRetrievalSchema,
  type LocalRetrieval,
  resolveSupportedEmbeddingModelConfig
} from "./embedding-models.js";
import { mlxModelKey } from "./embedding-runtime.js";

// ADR 0071. These are candidates, not approvals. The GGUF digest also pins
// the embedded tokenizer. Throughput, machine identifiers and capacity tuning
// deliberately play no part in a producer's compatibility identity.
export const embeddingSpace = "qwen3-0.6b-v1";
const producers = {
  "gguf-cpu": "cpu",
  "gguf-metal": "metal",
  "gguf-cuda": "cuda",
  "mlx-metal": "metal"
} as const;
export type EmbeddingProducer = keyof typeof producers;
export type EmbeddingUse = "recall" | "work" | "import";
const hash = (domain: string, value: unknown) =>
  createHash("sha256")
    .update(domain + "\0" + canonicalize(value))
    .digest("hex");

export function embeddingProducerContract(producer: EmbeddingProducer) {
  const swift = producer === "mlx-metal";
  const model = resolveSupportedEmbeddingModelConfig(
    swift ? mlxModelKey : "qwen3-0.6b"
  );
  return {
    space: embeddingSpace,
    producer,
    backend: producers[producer],
    implementation: swift ? "swift-mlx-0.33.0-v1" : "llama.cpp-b10514",
    model: model.key,
    artifact: model.defaultArtifactSha256,
    tokenizer: model.tokenizer,
    tokenizerRevision: model.tokenizerRevision,
    document: model.inputTransform,
    query: EMBEDDING_RETRIEVAL_QUERY_TRANSFORM,
    instruction: DEFAULT_EMBEDDING_QUERY_INSTRUCTION,
    serialization: "source-segments-v1",
    chunking: "qwen3-token-chunks-4096-v1",
    eos: "qwen3-last-token-v1",
    pooling: model.pooling,
    dimensions: model.dimensions,
    normalization: model.normalization,
    precision: "float32",
    metric: "cosine"
  } as const;
}

export function embeddingContractId(producer: EmbeddingProducer): string {
  return hash(
    "koed/embedding-producer/v1",
    embeddingProducerContract(producer)
  );
}

const contractIds = new Map(
  (Object.keys(producers) as EmbeddingProducer[]).map(
    (key) => [embeddingContractId(key), key] as const
  )
);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const permission = z
  .object({
    // Exact digests, not producer aliases. Rebuilding with different semantics
    // cannot silently move an existing approval to the updated contract.
    consumer: digest,
    document: digest,
    use: z.enum(["recall", "work", "import"])
  })
  .strict();
export type EmbeddingPermission = z.infer<typeof permission>;

// Only compile reviewed entries from trusted release inputs. Neither the
// stored artifact nor a requesting peer may supply these permissions.
export function compileEmbeddingPolicy(
  entries: readonly EmbeddingPermission[]
) {
  const keys = new Set<string>();
  for (const row of entries) {
    const { consumer, document, use } = permission.parse(row);
    if (!contractIds.has(consumer) || !contractIds.has(document))
      throw new Error("Unknown embedding contract in compatibility policy.");
    keys.add([consumer, document, use].join("/"));
  }
  const revision = hash("koed/embedding-policy/v1", {
    space: embeddingSpace,
    contracts: [...contractIds.keys()].sort(),
    permissions: [...keys].sort()
  });
  function inspect(
    consumer: string,
    document: string,
    expectedRevision = revision
  ) {
    const check = (use: EmbeddingUse) => {
      if (expectedRevision !== revision) return "stale_policy";
      if (!contractIds.has(consumer) || !contractIds.has(document))
        return "unknown_contract";
      if (consumer === document) return "exact_contract";
      return keys.has([consumer, document, use].join("/"))
        ? "qualified_pair"
        : "unqualified_pair";
    };
    return {
      space: embeddingSpace,
      revision,
      recall: check("recall"),
      work: check("work"),
      import: check("import")
    } as const;
  }
  return Object.freeze({ revision, inspect });
}

// No release has qualified a cross-producer pair. Exact matches still need
// the caller's normal access, work-identity or artifact verification checks.
export const releaseEmbeddingPolicy = compileEmbeddingPolicy(
  releaseEmbeddingPermissions
);

export const localMlxEpoch = embeddingContractId("mlx-metal");

export function localReceiptRuntime(receipt: LocalRetrieval) {
  return receipt.version === 1 ? "swift-mlx" : receipt.target;
}

// Installed evidence identifies the exact directed contracts, independent
// of future permissions for other producers. A digest is never authority:
// the current release must still grant each use. Pending plans, transfers
// and claims continue to bind the entire policy revision.
export function localEmbeddingRule(
  target: ReturnType<typeof localReceiptRuntime>,
  purpose: "local" | "import"
) {
  return hash("koed/installed-embedding-rule/v1", {
    space: embeddingSpace,
    target,
    purpose,
    mlx: localMlxEpoch,
    gguf: [embeddingContractId("gguf-cpu"), embeddingContractId("gguf-metal")]
  });
}

// GGUF's original local epoch covers CPU and Metal. Auto may also retry
// llama-server on CPU. Require both backends instead of guessing which ran.
export function localPairApproved(
  target: ReturnType<typeof localReceiptRuntime>,
  use: EmbeddingUse,
  policy = releaseEmbeddingPolicy
) {
  return (["gguf-cpu", "gguf-metal"] as const).every((key) => {
    const gguf = embeddingContractId(key);
    const decision =
      target === "swift-mlx"
        ? policy.inspect(localMlxEpoch, gguf)
        : policy.inspect(gguf, localMlxEpoch);
    return decision[use] === "qualified_pair";
  });
}

// Receipt scope never extends to sync or import. The caller verifies the
// active selection, actual database identity and each stored row's contract.
export function localReceiptDatabase(
  receipt: unknown,
  use: EmbeddingUse,
  policy = releaseEmbeddingPolicy
) {
  const checked = localRetrievalSchema.parse(receipt);
  if (use !== "recall" && use !== "work") return undefined;
  if (checked.version === 2) {
    // Earlier V2 receipts remain valid only under their original policy.
    if (
      checked.rule !== policy.revision &&
      checked.rule !== localEmbeddingRule(checked.target, "local")
    )
      throw new Error(
        "Embedding compatibility policy changed. Review the selected runtime."
      );
    if (!localPairApproved(checked.target, use, policy)) return undefined;
  }
  return checked.database;
}

export function describeEmbeddingPair(query: string, document: string) {
  const resolve = (value: string) =>
    Object.hasOwn(producers, value)
      ? embeddingContractId(value as EmbeddingProducer)
      : value;
  return releaseEmbeddingPolicy.inspect(resolve(query), resolve(document));
}
