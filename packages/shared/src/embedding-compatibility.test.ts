import { describe, expect, it, vi } from "vitest";
import {
  compileEmbeddingPolicy,
  describeEmbeddingPair,
  embeddingContractId,
  embeddingProducerContract,
  localGgufEpoch,
  localMlxRule,
  localEmbeddingRule,
  localReceiptDatabase,
  pdsEmbeddingPair,
  pdsEmbeddingWorkRule,
  releaseEmbeddingPolicy
} from "./index.js";

const consumer = embeddingContractId("mlx-metal");
const document = embeddingContractId("gguf-metal");
const third = embeddingContractId("gguf-cuda");
const pair = { consumer, document };
const recall = { ...pair, use: "recall" } as const;
const next = { consumer: document, document: third, use: "recall" } as const;

describe("embedding contract compatibility", () => {
  it("recognises pinned producer digests without trusting model or space names", () => {
    const gguf = embeddingProducerContract("gguf-metal");
    const mlx = embeddingProducerContract("mlx-metal");
    expect(gguf.tokenizerRevision).toBe(
      "embedded-in-artifact:" + gguf.artifact
    );
    expect(mlx.tokenizerRevision).toBe(
      "sha256:def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a"
    );
    expect(mlx).toMatchObject({
      dimensions: 1024,
      pooling: "last",
      normalization: "l2",
      metric: "cosine",
      document: gguf.document,
      query: gguf.query,
      instruction: gguf.instruction,
      chunking: gguf.chunking,
      serialization: gguf.serialization,
      eos: gguf.eos,
      precision: "float32"
    });
    expect(
      new Set([consumer, document, third, embeddingContractId("gguf-cpu")]).size
    ).toBe(4);
    expect(describeEmbeddingPair("gguf-metal", document).recall).toBe(
      "exact_contract"
    );
    for (const forged of [
      gguf.space,
      gguf.model,
      gguf.artifact,
      "1024",
      "constructor",
      "f".repeat(64)
    ]) {
      expect(describeEmbeddingPair(forged, forged)).toMatchObject({
        recall: "unknown_contract",
        work: "unknown_contract",
        import: "unknown_contract"
      });
      expect(() =>
        compileEmbeddingPolicy([{ ...recall, document: forged }])
      ).toThrow();
    }
  });
  it("grants only the reviewed use and direction, without transitive permissions", () => {
    const policy = compileEmbeddingPolicy([recall, next]);
    expect(policy.inspect(consumer, document)).toMatchObject({
      recall: "qualified_pair",
      work: "unqualified_pair",
      import: "unqualified_pair"
    });
    expect(policy.inspect(document, consumer).recall).toBe("unqualified_pair");
    expect(policy.inspect(consumer, third).recall).toBe("unqualified_pair");
    const separate = compileEmbeddingPolicy([
      { ...pair, use: "work" },
      { ...next, use: "import" }
    ]);
    expect(separate.inspect(consumer, document)).toMatchObject({
      work: "qualified_pair",
      recall: "unqualified_pair",
      import: "unqualified_pair"
    });
    expect(separate.inspect(document, third)).toMatchObject({
      work: "unqualified_pair",
      recall: "unqualified_pair",
      import: "qualified_pair"
    });
  });
  it("allows local MLX and GGUF switches both ways without granting import or CUDA", () => {
    for (const gguf of [document, embeddingContractId("gguf-cpu")]) {
      for (const [query, stored] of [
        [consumer, gguf],
        [gguf, consumer]
      ] as const) {
        expect(releaseEmbeddingPolicy.inspect(query, stored)).toMatchObject({
          recall: "qualified_pair",
          work: "qualified_pair",
          import: "unqualified_pair"
        });
      }
    }
    for (const [query, stored] of [
      [consumer, third],
      [third, consumer]
    ] as const) {
      expect(releaseEmbeddingPolicy.inspect(query, stored)).toMatchObject({
        recall: "unqualified_pair",
        work: "unqualified_pair",
        import: "unqualified_pair"
      });
    }
  });
  it("invalidates prior decisions after withdrawal or replacement", () => {
    const prior = compileEmbeddingPolicy([recall, next]);
    expect(compileEmbeddingPolicy([next, recall]).revision).toBe(
      prior.revision
    );
    for (const policy of [
      releaseEmbeddingPolicy,
      compileEmbeddingPolicy([{ ...pair, use: "import" }])
    ]) {
      expect(policy.inspect(consumer, document, prior.revision)).toMatchObject({
        recall: "stale_policy",
        work: "stale_policy",
        import: "stale_policy"
      });
    }
  });
  it("requires both possible local GGUF backends, the reviewed direction and a current policy", () => {
    const reviewed = compileEmbeddingPolicy([
      recall,
      { ...recall, document: embeddingContractId("gguf-cpu") }
    ]);
    const partial = compileEmbeddingPolicy([recall]);
    const receipt = {
      version: 2,
      target: "swift-mlx",
      rule: reviewed.revision,
      database: "a".repeat(64),
      sourceSelection: "b".repeat(64),
      indexDigest: "c".repeat(64)
    };
    expect(localReceiptDatabase(receipt, "recall", reviewed)).toBe(
      receipt.database
    );
    expect(localReceiptDatabase(receipt, "work", reviewed)).toBeUndefined();
    expect(localReceiptDatabase(receipt, "import", reviewed)).toBeUndefined();
    expect(
      localReceiptDatabase(
        { ...receipt, target: "llama-server" },
        "recall",
        reviewed
      )
    ).toBeUndefined();
    expect(
      localReceiptDatabase(
        { ...receipt, rule: partial.revision },
        "recall",
        partial
      )
    ).toBeUndefined();
    expect(() => localReceiptDatabase(receipt, "recall")).toThrow(
      "policy changed"
    );
  });
  it("keeps installed rules independent of unrelated permissions, without carrying over a withdrawn use", () => {
    const rules = [document, embeddingContractId("gguf-cpu")].flatMap((id) =>
      (["recall", "work"] as const).map((use) => ({
        consumer,
        document: id,
        use
      }))
    );
    const initial = compileEmbeddingPolicy(rules);
    const updated = compileEmbeddingPolicy([...rules, next]);
    const receipt = {
      version: 2,
      target: "swift-mlx",
      rule: localEmbeddingRule("swift-mlx", "local"),
      database: "a".repeat(64),
      sourceSelection: "b".repeat(64),
      indexDigest: "c".repeat(64)
    };
    expect(initial.revision).not.toBe(updated.revision);
    for (const use of ["recall", "work"] as const) {
      expect(localReceiptDatabase(receipt, use, updated)).toBe(
        receipt.database
      );
      for (const row of rules.filter((entry) => entry.use === use)) {
        const reduced = compileEmbeddingPolicy(
          rules.filter((entry) => entry !== row)
        );
        expect(localReceiptDatabase(receipt, use, reduced)).toBeUndefined();
      }
    }
    for (const rule of [
      initial.revision,
      localEmbeddingRule("llama-server", "local"),
      localEmbeddingRule("swift-mlx", "import")
    ])
      expect(() =>
        localReceiptDatabase({ ...receipt, rule }, "recall", updated)
      ).toThrow("policy changed");
    expect(localReceiptDatabase(receipt, "import", updated)).toBeUndefined();
  });
  it("requires reciprocal approval for shared claims and a pinned local runtime for sync", () => {
    const rules = (["gguf-cpu", "gguf-metal"] as const).flatMap((backend) => {
      const gguf = embeddingContractId(backend);
      return (["import", "work", "recall"] as const).flatMap((use) => [
        { consumer, document: gguf, use },
        { consumer: gguf, document: consumer, use }
      ]);
    });
    const approved = compileEmbeddingPolicy(rules);
    expect(pdsEmbeddingWorkRule()).toBeUndefined();
    for (const omitted of rules)
      expect(
        pdsEmbeddingWorkRule(
          compileEmbeddingPolicy(rules.filter((rule) => rule !== omitted))
        )
      ).toBeUndefined();
    expect(pdsEmbeddingWorkRule(approved)?.contracts).toHaveLength(2);
    try {
      vi.stubEnv("KOED_DEPENDENCY_MODE", "bundled-local");
      vi.stubEnv("EMBEDDING_MODEL", "qwen3-0.6b");
      vi.stubEnv("KOED_LOCAL_GGUF_EPOCH", localGgufEpoch);
      vi.stubEnv("KOED_LOCAL_MLX_EPOCH", undefined);
      vi.stubEnv("KOED_EMBEDDING_MODEL_SHA256", undefined);
      const imports = compileEmbeddingPolicy(
        rules.filter((rule) => rule.use === "import")
      );
      expect(pdsEmbeddingPair("import", "receive", imports)?.epoch).toBe(
        consumer
      );
      expect(pdsEmbeddingPair("work", "receive", imports)).toBeUndefined();
      expect(pdsEmbeddingPair("recall", "receive", imports)).toBeUndefined();
      expect(pdsEmbeddingPair("import", "send", approved)?.epoch).toBe(
        localGgufEpoch
      );
      vi.stubEnv("KOED_EMBEDDING_MODEL_SHA256", "0".repeat(64));
      expect(pdsEmbeddingPair("import", "send", approved)).toBeUndefined();
      expect(pdsEmbeddingPair("import", "receive", approved)).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("retains the exact pre-ADR 71 local receipt, excluding import", () => {
    expect(localGgufEpoch).toBe(
      "3a46ba4d9fefca26edeabb6b321d0ddaa98f1c6645429e56ca69fa4e4a2dc1c8"
    );
    const receipt = {
      version: 1,
      rule: "d02b7a102e73bf9d99f93925d4f6a08087c18a8520f4bac542d292bb95461dd1",
      database: "a".repeat(64),
      sourceSelection: "b".repeat(64),
      indexDigest: "c".repeat(64)
    };
    expect(receipt.rule).toBe(localMlxRule);
    for (const use of ["recall", "work"] as const) {
      expect(localReceiptDatabase(receipt, use)).toBe(receipt.database);
      for (const change of [
        { version: 2 },
        { rule: document },
        { space: "qwen3-0.6b-v1" },
        { database: "x" }
      ])
        expect(() =>
          localReceiptDatabase({ ...receipt, ...change }, use)
        ).toThrow();
    }
    expect(localReceiptDatabase(receipt, "import")).toBeUndefined();
  });
});
