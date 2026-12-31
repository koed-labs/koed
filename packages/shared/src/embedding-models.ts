import { createHash } from "node:crypto";
import { z } from "zod";
import { mlxModelConfig } from "./embedding-runtime.js";

export interface SupportedEmbeddingModelConfig {
  key: string;
  dimensions: number;
  artifact: string;
  artifactRevision: string;
  defaultArtifactSha256: string;
  tokenizer: string;
  tokenizerRevision: string;
  inputTransform: string;
  pooling: string;
  normalization: string;
}

// Resolve the same override in the installer, service, worker and device
// contracts. SHA-256 hex is case-insensitive, stored provenance is canonical.
export const embeddingArtifactEnvKeys = [
  "MODEL_ARTIFACT_SHA256",
  "EMBEDDING_MODEL_ARTIFACT_SHA256",
  "KOED_EMBEDDING_MODEL_SHA256"
] as const;

export function embeddingArtifactOverride(environment: NodeJS.ProcessEnv) {
  const value = embeddingArtifactEnvKeys
    .map((key) => environment[key]?.trim())
    .find(Boolean);
  if (!value) return undefined;
  if (!/^[a-f0-9]{64}$/i.test(value))
    throw new Error(
      "embedding model artifact SHA-256 must be 64 hex characters"
    );
  return value.toLowerCase();
}

export const DEFAULT_EMBEDDING_MODEL_KEY = "qwen3-0.6b";
export const DEFAULT_EMBEDDING_QUERY_INSTRUCTION =
  "Given a question about captured AI-client memory, retrieve relevant memory events, conversation items, and summaries that answer the question.";
export const EMBEDDING_RETRIEVAL_QUERY_TRANSFORM = "qwen3-retrieval-query-v1";
export const EMBEDDING_RETRIEVAL_DOCUMENT_TRANSFORM =
  "qwen3-retrieval-document-v1";

export const formatEmbeddingRetrievalQuery = (
  query: string,
  options: { instruction?: string; enabled?: boolean } = {}
): string =>
  options.enabled === false
    ? query
    : `Instruct: ${options.instruction?.trim() || DEFAULT_EMBEDDING_QUERY_INSTRUCTION}\nQuery: ${query}`;

export const formatEmbeddingRetrievalDocument = (document: string): string =>
  document;

export const SUPPORTED_EMBEDDING_MODELS: Record<
  string,
  SupportedEmbeddingModelConfig
> = {
  [mlxModelConfig.key]: mlxModelConfig,
  "qwen3-0.6b": {
    key: "qwen3-0.6b",
    dimensions: 1024,
    artifact:
      "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf",
    artifactRevision: "main",
    defaultArtifactSha256:
      "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439",
    tokenizer: "qwen3-embedding-0.6b-gguf",
    tokenizerRevision:
      "embedded-in-artifact:06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439",
    inputTransform: "qwen3-retrieval-document-v1",
    pooling: "last",
    normalization: "l2"
  }
};

// ADR 0031. Bump this epoch before changing serialization, chunking or EOS
// semantics. Neither model keys nor vector dimensions attest to these inputs.
export const localGgufEpoch = createHash("sha256")
  .update(
    JSON.stringify({
      epoch: 1,
      serialization: "source-segments-v1",
      model: SUPPORTED_EMBEDDING_MODELS["qwen3-0.6b"],
      query: EMBEDDING_RETRIEVAL_QUERY_TRANSFORM,
      instruction: DEFAULT_EMBEDDING_QUERY_INSTRUCTION,
      document: EMBEDDING_RETRIEVAL_DOCUMENT_TRANSFORM,
      chunking: "qwen3-token-chunks-4096-v1",
      eos: "qwen3-last-token-v1",
      output: "float32",
      implementation: "llama.cpp-b10514"
    })
  )
  .digest("hex");
export const localMlxRule = createHash("sha256")
  .update(
    JSON.stringify({
      version: 1,
      from: localGgufEpoch,
      to: mlxModelConfig,
      inference: "swift-mlx-0.33.0-v1"
    })
  )
  .digest("hex");

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const originalReceipt = z
  .object({
    version: z.literal(1),
    rule: z.literal(localMlxRule),
    sourceSelection: digest,
    database: digest,
    indexDigest: digest
  })
  .strict();
// V1 is the database-bound, one-way local exception. V2 binds a target
// engine to the reviewed policy and rechecks each use independently.
export const localRetrievalSchema = z.discriminatedUnion("version", [
  originalReceipt,
  originalReceipt.extend({
    version: z.literal(2),
    rule: digest,
    target: z.enum(["swift-mlx", "llama-server"]),
    legacy: digest.optional(),
    // A reviewed local switch can reuse the original GGUF format without
    // asserting a processing contract on the stored rows.
    legacyGguf: z.literal("qwen3-0.6b-v1").optional()
  })
]);
export type LocalRetrieval = z.infer<typeof localRetrievalSchema>;

export const resolveSupportedEmbeddingModelConfig = (
  key: string | undefined = DEFAULT_EMBEDDING_MODEL_KEY
): SupportedEmbeddingModelConfig => {
  const normalized = key.trim() || DEFAULT_EMBEDDING_MODEL_KEY;
  const config = SUPPORTED_EMBEDDING_MODELS[normalized];
  if (!config) {
    throw new Error(
      `Unsupported embedding model key: ${normalized}. Supported model keys: ${Object.keys(
        SUPPORTED_EMBEDDING_MODELS
      )
        .sort()
        .join(", ")}`
    );
  }
  return config;
};
