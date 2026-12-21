import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, lstat } from "node:fs/promises";
import { join } from "node:path";

export type EmbeddingRuntimeKind = "llama-server" | "swift-mlx";

export const mlxCheckpoint = {
  repo: "mlx-community/Qwen3-Embedding-0.6B-8bit",
  revision: "407ad2329cd30702720aafe83f74a1ba30fdfbca",
  files: [
    {
      name: "config.json",
      bytes: 857,
      sha256: "65fb46306262bac47c6a89e5ad8a766c3d40d559057c1931e9c10976266a4fc7"
    },
    {
      name: "tokenizer.json",
      bytes: 11423705,
      sha256: "def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a"
    },
    {
      name: "model.safetensors",
      bytes: 633152041,
      sha256: "fe956e8d346b4f08215a3cfc48a874354f900c20a59e965b75df0d9d77c54b28"
    }
  ]
} as const;

// This digest identifies the entire pinned checkpoint, including the tokenizer.
// Never alias it to the GGUF key even when dimensions and retrieval scores match.
export const mlxCheckpointHash = createHash("sha256")
  .update(JSON.stringify(mlxCheckpoint))
  .digest("hex");
export const mlxModelKey = "qwen3-0.6b-mlx-8bit";
export const mlxModelConfig = {
  key: mlxModelKey,
  dimensions: 1024,
  artifact: `https://huggingface.co/${mlxCheckpoint.repo}/resolve/${mlxCheckpoint.revision}`,
  artifactRevision: mlxCheckpoint.revision,
  defaultArtifactSha256: mlxCheckpointHash,
  tokenizer: "qwen3-embedding-0.6b-mlx",
  tokenizerRevision: `sha256:${mlxCheckpoint.files[1].sha256}`,
  inputTransform: "qwen3-retrieval-document-v1",
  pooling: "last",
  normalization: "l2"
} as const;

export async function verifyMlxCheckpoint(
  directory: string,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  const entries = await readdir(directory);
  if (
    entries.length !== mlxCheckpoint.files.length ||
    !mlxCheckpoint.files.every((file) => entries.includes(file.name))
  ) {
    throw new Error("Unexpected MLX checkpoint contents.");
  }
  for (const file of mlxCheckpoint.files) {
    const path = join(directory, file.name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size !== file.bytes) {
      throw new Error(`Invalid MLX file: ${file.name}`);
    }
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const digest = createHash("sha256");
      for await (const chunk of handle.createReadStream({ signal })) {
        if (!Buffer.isBuffer(chunk))
          throw new Error("Invalid checkpoint stream.");
        digest.update(chunk);
      }
      if (digest.digest("hex") !== file.sha256) {
        throw new Error(`MLX checksum mismatch: ${file.name}`);
      }
    } finally {
      await handle.close();
    }
  }
}

// Legacy GGUF servers predate per-response provenance. Require the complete
// bundle fingerprint whenever either end of a request selects Swift MLX.
export function matchesEmbeddingResponse(
  expected: string,
  actual: unknown,
  artifactHash: unknown
) {
  return (
    actual === expected &&
    (expected !== mlxModelKey || artifactHash === mlxCheckpointHash)
  );
}
