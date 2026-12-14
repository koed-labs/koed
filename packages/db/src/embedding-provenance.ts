import { createHash } from "node:crypto";

export function embeddingTextHash(text: string) {
  return createHash("sha256").update(text, "utf8").digest("base64url");
}

export const lcmSummaryEmbeddingHashSeparator =
  ":lcm-summary-embedding-anchors-v1:";

export function lcmSummaryEmbeddingSourceHash(
  sourceHash: string | null,
  nodeId: string,
  revision: string
) {
  return createHash("sha256")
    .update(
      `${sourceHash ?? nodeId}${lcmSummaryEmbeddingHashSeparator}${revision}`,
      "utf8"
    )
    .digest("hex");
}
