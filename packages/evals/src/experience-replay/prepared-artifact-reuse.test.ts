import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { immutableHash } from "./core/hash.js";
import {
  oracleCampaignTemplateContentIdentity,
  type OracleCampaignTemplateCacheEntry,
  type OracleCampaignTemplateIdentity
} from "./oracle-campaign-template-cache.js";
import {
  assertReviewedPreparedArtifactEntry,
  loadReviewedPreparedArtifactReuse,
  preparedArtifactMaterializationHashAt,
  validatePreparedArtifactReuseReceipt,
  type PreparedArtifactReuseReceipt
} from "./prepared-artifact-reuse.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

const fixture = () => {
  const oldCommit = "a".repeat(40);
  const currentCommit = "b".repeat(40);
  const oldBlob = "c".repeat(40);
  const newBlob = "d".repeat(40);
  const changedPath = "packages/mcp-server/src/memory-tool-schemas.ts";
  const git = (args: readonly string[]): string => {
    if (args[0] === "status") return "";
    if (args[0] === "diff")
      return `:100644 100644 ${oldBlob} ${newBlob} M\0${changedPath}\0`;
    if (args[1] === "HEAD") return currentCommit;
    if (args[1]?.endsWith("^{commit}")) return args[1].slice(0, -9);
    if (args[1]?.includes(":"))
      return args[1].startsWith(`${oldCommit}:`) ? oldBlob : newBlob;
    throw new Error("Unexpected fixture git read");
  };
  const oldHash = preparedArtifactMaterializationHashAt(oldCommit, git);
  const currentHash = preparedArtifactMaterializationHashAt(currentCommit, git);
  const recipe = {
    schema: "koed-oracle-campaign-template-identity-v2",
    corpusCollectionManifestSha256: "corpus",
    latestMigrationTimestamp: 42,
    lcm: {
      model: "gpt-6-luna",
      reasoningEffort: "medium",
      promptVersion: "v5",
      outputSchemaVersion: "v1",
      maxPromptTokens: 10000000
    },
    embedding: {
      model: "qwen3-0.6b",
      artifactSha256: "artifact",
      tokenizer: "qwen3",
      transform: "query-document-v1",
      dimensions: 1024
    }
  };
  const originalIdentity = { ...recipe, materializationSourceHash: oldHash };
  const currentIdentity = { ...recipe, materializationSourceHash: currentHash };
  const attestation = {
    database: {
      rows: { memoryEvents: 335, memoryNodes: 23, embeddingChunks: 1253 }
    },
    campaignScheduledLcmJobs: { inputTokens: 1178649, outputTokens: 8212 }
  };
  const entry: OracleCampaignTemplateCacheEntry = {
    schema: "koed-oracle-campaign-template-cache-v1",
    contentIdentity: oracleCampaignTemplateContentIdentity(originalIdentity),
    identity: originalIdentity,
    databaseName: "koed_eval_campaign_original",
    template: { templateId: "koed_eval_campaign_original", attestation },
    frozen: { allowConnections: false, isTemplate: true },
    archive: { sha256: `sha256:${"e".repeat(64)}`, bytes: 11972706 },
    entryHash: `sha256:${"f".repeat(64)}`
  };
  const receipt: PreparedArtifactReuseReceipt = {
    schema: "koed-reviewed-prepared-artifact-reuse-v1",
    review: {
      reviewer: "Operator review",
      reviewedAt: "2026-11-14T00:00:00Z",
      rationale:
        "Exact recall-only schema correction; import, Projection, LCM and embeddings unchanged.",
      classification: "recall-only-no-materialization-change"
    },
    original: {
      sourceCommit: oldCommit,
      materializationSourceHash: oldHash,
      contentIdentity: entry.contentIdentity,
      entryHash: entry.entryHash,
      archiveSha256: entry.archive!.sha256,
      physicalPreparationId: immutableHash(attestation)
    },
    current: {
      sourceCommit: currentCommit,
      materializationSourceHash: currentHash
    },
    sourceChanges: [
      {
        path: changedPath,
        oldBlob,
        newBlob,
        oldMode: "100644",
        newMode: "100644",
        effect: "non-materializing"
      }
    ]
  };
  return {
    git,
    receipt,
    entry,
    originalIdentity,
    currentIdentity,
    currentSourceCommit: currentCommit
  };
};

describe("explicit reviewed prepared artifact reuse", () => {
  it("retains original recipe, physical artifact and measured usage with separate current-source review provenance", () => {
    const f = fixture();
    const reuse = validatePreparedArtifactReuseReceipt(f);
    expect(reuse.originalIdentity).toEqual(f.originalIdentity);
    expect(reuse.originalIdentity).not.toEqual(f.currentIdentity);
    expect(reuse.provenance).toMatchObject({
      originalSourceCommit: f.receipt.original.sourceCommit,
      currentSourceCommit: f.currentSourceCommit,
      originalMaterializationSourceHash:
        f.receipt.original.materializationSourceHash,
      currentMaterializationSourceHash:
        f.receipt.current.materializationSourceHash
    });
    expect(reuse.provenance.receiptSha256).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(() =>
      assertReviewedPreparedArtifactEntry(reuse, f.entry)
    ).not.toThrow();
    expect(f.entry.template).toHaveProperty(
      "attestation.campaignScheduledLcmJobs.inputTokens",
      1178649
    );
  });

  it.each([
    "corpus",
    "migration",
    "lcm-model",
    "reasoning",
    "prompt",
    "output-schema",
    "embedding",
    "dimensions"
  ])(
    "rejects changed %s identity even with an otherwise exact review",
    (field) => {
      const f = fixture();
      const recipe = structuredClone(f.currentIdentity);
      if (field === "corpus")
        recipe.corpusCollectionManifestSha256 = "different";
      else if (field === "migration") recipe.latestMigrationTimestamp++;
      else if (field === "embedding")
        recipe.embedding.artifactSha256 = "different";
      else if (field === "dimensions") recipe.embedding.dimensions = 2048;
      else if (field === "lcm-model") recipe.lcm.model = "another-model";
      else if (field === "reasoning") recipe.lcm.reasoningEffort = "high";
      else if (field === "prompt") recipe.lcm.promptVersion = "v6";
      else recipe.lcm.outputSchemaVersion = "v2";
      expect(() =>
        validatePreparedArtifactReuseReceipt({ ...f, currentIdentity: recipe })
      ).toThrow("non-source preparation identity changed");
    }
  );

  it("requires clean current HEAD and the exact complete changed-blob manifest", () => {
    const f = fixture();
    expect(() =>
      validatePreparedArtifactReuseReceipt({
        ...f,
        git: (args) =>
          args[0] === "status"
            ? " M packages/db/src/repository.ts"
            : f.git(args)
      })
    ).toThrow("not clean");
    expect(() =>
      validatePreparedArtifactReuseReceipt({
        ...f,
        git: (args) => (args[1] === "HEAD" ? "e".repeat(40) : f.git(args))
      })
    ).toThrow("reviewed HEAD");
    expect(() =>
      validatePreparedArtifactReuseReceipt({
        ...f,
        receipt: {
          ...f.receipt,
          sourceChanges: [
            { ...f.receipt.sourceChanges[0], newBlob: "e".repeat(40) }
          ]
        }
      })
    ).toThrow("changed-blob manifest");
    expect(() =>
      validatePreparedArtifactReuseReceipt({
        ...f,
        git: (args) =>
          args[0] === "diff"
            ? `${f.git(args)}:100644 100644 ${"c".repeat(40)} ${"d".repeat(40)} M\0packages/db/src/repository.ts\0`
            : f.git(args)
      })
    ).toThrow("changed-blob manifest");
  });

  it("cannot override materialization hashes or weaken receipt shape", () => {
    const f = fixture();
    expect(() =>
      validatePreparedArtifactReuseReceipt({
        ...f,
        receipt: {
          ...f.receipt,
          original: {
            ...f.receipt.original,
            materializationSourceHash: `sha256:${"0".repeat(64)}`
          }
        }
      })
    ).toThrow("source roots differ");
    expect(() =>
      validatePreparedArtifactReuseReceipt({
        ...f,
        receipt: { ...f.receipt, allowAnySource: true }
      })
    ).toThrow();
  });

  it("rejects altered archive, cache entry, original identity or physical preparation", () => {
    const f = fixture();
    const reuse = validatePreparedArtifactReuseReceipt(f);
    for (const entry of [
      {
        ...f.entry,
        archive: { ...f.entry.archive!, sha256: `sha256:${"0".repeat(64)}` }
      },
      { ...f.entry, entryHash: `sha256:${"0".repeat(64)}` },
      {
        ...f.entry,
        identity: f.currentIdentity as OracleCampaignTemplateIdentity
      },
      { ...f.entry, template: { attestation: { changed: true } } }
    ])
      expect(() => assertReviewedPreparedArtifactEntry(reuse, entry)).toThrow(
        "artifact pins differ"
      );
  });

  it("rejects unsafe receipt files before reading repository state", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "koed-reviewed-reuse-"));
    roots.push(root);
    const receiptPath = path.join(root, "receipt.json");
    await writeFile(receiptPath, JSON.stringify(fixture().receipt), {
      mode: 0o644
    });
    const input = {
      receiptPath,
      repositoryRoot: process.cwd(),
      currentSourceCommit: fixture().currentSourceCommit,
      currentIdentity: fixture().currentIdentity
    };
    await expect(loadReviewedPreparedArtifactReuse(input)).rejects.toThrow(
      "private owned regular file"
    );
    await chmod(receiptPath, 0o600);
    const link = path.join(root, "receipt-link.json");
    await symlink(receiptPath, link);
    await expect(
      loadReviewedPreparedArtifactReuse({ ...input, receiptPath: link })
    ).rejects.toThrow("private owned regular file");
  });
});
