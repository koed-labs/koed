import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalize } from "json-canonicalize";
import { describe, expect, it } from "vitest";
import {
  compileEmbeddingPolicy,
  embeddingContractId,
  localMlxEpoch
} from "./embedding-compatibility.js";
import { verifyLegacyGgufEvidence } from "./legacy-gguf-evidence.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const authority = {
  rule: "a".repeat(64),
  publicKey: publicKey.export({ format: "jwk" }).x!,
  allowWorkReuse: true
};
const observation = {
  format: "koed/gguf-history/v1",
  rule: authority.rule,
  database: "b".repeat(64),
  sources: ["c".repeat(64)]
};
const signed = {
  observation,
  signature: sign(
    null,
    Buffer.from(canonicalize(observation)),
    privateKey
  ).toString("base64url")
};
const recall = (["gguf-metal", "gguf-cpu"] as const).map((key) => ({
  consumer: localMlxEpoch,
  document: embeddingContractId(key),
  use: "recall" as const
}));
const recallOnly = compileEmbeddingPolicy(recall);
const both = compileEmbeddingPolicy([
  ...recall,
  ...recall.map((row) => ({ ...row, use: "work" as const }))
]);

describe("historical GGUF evidence", () => {
  it("requires a unique trusted rule and an authentic, strictly scoped observation", () => {
    expect(() => verifyLegacyGgufEvidence(signed, undefined, both)).toThrow();
    const other = generateKeyPairSync("ed25519").publicKey.export({
      format: "jwk"
    }).x!;
    for (const authorities of [
      [authority, authority],
      [{ ...authority, publicKey: other }],
      [{ ...authority, rule: "d".repeat(64) }]
    ]) {
      expect(() =>
        verifyLegacyGgufEvidence(signed, authorities, both)
      ).toThrow();
    }
    for (const record of [
      { ...signed, authority },
      { ...signed, signature: "A".repeat(86) },
      ...[
        { database: "d".repeat(64) },
        { sources: ["d".repeat(64)] },
        { sources: [] },
        { work: true }
      ].map((change) => ({
        ...signed,
        observation: { ...observation, ...change }
      }))
    ])
      expect(() =>
        verifyLegacyGgufEvidence(record, [authority], both)
      ).toThrow();
  });

  it("requires forward Recall for both possible GGUF backends", () => {
    for (const permissions of [
      [],
      recall.slice(1),
      recall.map(({ consumer, document, use }) => ({
        consumer: document,
        document: consumer,
        use
      })),
      recall.map((row) => ({ ...row, use: "import" as const })),
      recall.map((row) => ({ ...row, use: "work" as const }))
    ])
      expect(() =>
        verifyLegacyGgufEvidence(
          signed,
          [authority],
          compileEmbeddingPolicy(permissions)
        )
      ).toThrow();
  });

  it("keeps an observed source verifiable when only a CUDA permission changes", () => {
    const updated = compileEmbeddingPolicy([
      ...recall,
      ...recall.map((row) => ({ ...row, use: "work" as const })),
      {
        consumer: localMlxEpoch,
        document: embeddingContractId("gguf-cuda"),
        use: "recall"
      }
    ]);
    const prior = verifyLegacyGgufEvidence(signed, [authority], both);
    const after = verifyLegacyGgufEvidence(signed, [authority], updated);
    expect(after.policyRevision).not.toBe(prior.policyRevision);
    expect(after.revision).toBe(prior.revision);
  });

  it("binds the decision to the policy and independent work permission", () => {
    const accepted = verifyLegacyGgufEvidence(signed, [authority], both);
    expect(accepted).toMatchObject({
      work: true,
      policyRevision: both.revision,
      database: observation.database,
      sources: observation.sources
    });
    expect(Object.isFrozen(accepted.sources)).toBe(true);
    for (const limited of [
      verifyLegacyGgufEvidence(signed, [authority], recallOnly),
      verifyLegacyGgufEvidence(
        signed,
        [{ ...authority, allowWorkReuse: false }],
        both
      )
    ]) {
      expect(limited.work).toBe(false);
      expect(limited.revision).not.toBe(accepted.revision);
    }
  });
});
