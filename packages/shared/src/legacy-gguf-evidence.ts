import { createHash, createPublicKey, verify } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalize } from "json-canonicalize";
import { z } from "zod";
import { legacyGgufAuthorities } from "./legacy-gguf-authorities.js";
import {
  localPairApproved,
  localEmbeddingRule,
  releaseEmbeddingPolicy
} from "./embedding-compatibility.js";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const observation = z
  .object({
    format: z.literal("koed/gguf-history/v1"),
    rule: digest,
    database: digest,
    sources: z.array(digest).nonempty()
  })
  .strict();
const signedObservation = z
  .object({
    observation,
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/)
  })
  .strict();

export type LegacyGgufEvidence = Readonly<{
  revision: string;
  priorRevision?: string;
  policyRevision: string;
  database: string;
  sources: readonly string[];
  work: boolean;
}>;

// The historical observation predates selection. The current policy decides
// what that observation permits. A database fingerprint alone proves nothing.
export function verifyLegacyGgufEvidence(
  value: unknown,
  authorities = legacyGgufAuthorities,
  policy = releaseEmbeddingPolicy
): LegacyGgufEvidence {
  const { observation: record, signature } = signedObservation.parse(value);
  const matches = authorities.filter((entry) => entry.rule === record.rule);
  const authority = matches[0];
  if (
    Buffer.from(signature, "base64url").toString("base64url") !== signature ||
    !authority ||
    matches.length !== 1 ||
    !localPairApproved("swift-mlx", "recall", policy) ||
    !verify(
      null,
      Buffer.from(canonicalize(record)),
      createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: authority.publicKey },
        format: "jwk"
      }),
      Buffer.from(signature, "base64url")
    )
  ) {
    throw new Error("Unverified historical GGUF evidence.");
  }
  const work =
    authority.allowWorkReuse && localPairApproved("swift-mlx", "work", policy);
  return Object.freeze({
    revision: createHash("sha256")
      .update(
        canonicalize({
          record,
          authority,
          work,
          rule: localEmbeddingRule("swift-mlx", "local")
        })
      )
      .digest("hex"),
    // Older receipts bound this observation to the full release revision.
    priorRevision: createHash("sha256")
      .update(canonicalize({ record, authority, policy: policy.revision }))
      .digest("hex"),
    policyRevision: policy.revision,
    database: record.database,
    sources: Object.freeze(record.sources),
    work
  });
}

// Keep observations outside the native store, which admits only the
// runtime payloads and selection entries it manages.
export const legacyGgufEvidencePath = (home: string) =>
  resolve(home, "runtime/gguf-history.json");

export function readLegacyGgufEvidence(home: string) {
  if (!legacyGgufAuthorities.length) return;
  let raw: string;
  try {
    const file = legacyGgufEvidencePath(home);
    if (!lstatSync(file).isFile())
      throw new Error("Expected a regular GGUF history file.");
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    return verifyLegacyGgufEvidence(JSON.parse(raw));
  } catch {
    throw new Error("Koed could not verify the historical GGUF evidence.");
  }
}
