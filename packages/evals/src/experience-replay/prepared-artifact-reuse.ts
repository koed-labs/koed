import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { canonicalJson, immutableHash } from "./core/hash.js";
import {
  oracleCampaignTemplateContentIdentity,
  type OracleCampaignTemplateIdentity,
  type OracleCampaignTemplateCacheEntry
} from "./oracle-campaign-template-cache.js";

export const PREPARED_ARTIFACT_REUSE_RECEIPT_ENV =
  "KOED_EVAL_PREPARED_ARTIFACT_REUSE_RECEIPT";
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const objectId = z.string().regex(/^[a-f0-9]{40}$/u);
const sourceChange = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(1024)
    .refine(
      (value) =>
        !path.isAbsolute(value) &&
        path.normalize(value) === value &&
        !value.startsWith("..") &&
        !/[\0\r\n]/u.test(value)
    ),
  oldBlob: objectId.nullable(),
  newBlob: objectId.nullable(),
  oldMode: z.string().regex(/^[0-7]{6}$/u),
  newMode: z.string().regex(/^[0-7]{6}$/u),
  effect: z.literal("non-materializing")
});
export const preparedArtifactReuseReceiptSchema = z.strictObject({
  schema: z.literal("koed-reviewed-prepared-artifact-reuse-v1"),
  review: z.strictObject({
    reviewer: z.string().min(1).max(256),
    reviewedAt: z.string().datetime(),
    rationale: z.string().min(1).max(4096),
    classification: z.literal("recall-only-no-materialization-change")
  }),
  original: z.strictObject({
    sourceCommit: objectId,
    materializationSourceHash: digest,
    contentIdentity: digest,
    entryHash: digest,
    archiveSha256: digest,
    physicalPreparationId: z.string().regex(/^[a-f0-9]{64}$/u)
  }),
  current: z.strictObject({
    sourceCommit: objectId,
    materializationSourceHash: digest
  }),
  sourceChanges: z.array(sourceChange).min(1).max(4096)
});
export type PreparedArtifactReuseReceipt = z.infer<
  typeof preparedArtifactReuseReceiptSchema
>;
export interface PreparedArtifactCompatibilityProvenance {
  receiptSha256: string;
  originalSourceCommit: string;
  currentSourceCommit: string;
  originalMaterializationSourceHash: string;
  currentMaterializationSourceHash: string;
  reviewedBy: string;
  reviewedAt: string;
}

// Versioned identity-v2 recipe roots. Recomputing both commits prevents a receipt
// from substituting arbitrary materialization hashes; runtime drift fails closed.
const materializationPaths = [
  "apps/api",
  "apps/worker",
  "packages/core",
  "packages/db",
  "packages/shared",
  "packages/evals/src/experience-replay/atif",
  "packages/evals/src/experience-replay/exact-embedding-tokenizer.ts",
  "packages/evals/src/experience-replay/source-path-policy.ts",
  "packages/evals/src/experience-replay/ingestion.ts",
  "packages/evals/src/experience-replay/local-product-adapter.ts",
  "packages/evals/src/experience-replay/product-api-process.ts",
  "packages/evals/src/experience-replay/product-state.ts",
  "packages/evals/src/experience-replay/recorded-runtime-lcm.ts",
  "packages/evals/src/experience-replay/recorded-runtime.ts",
  "packages/evals/src/experience-replay/product-runtime.ts",
  "packages/mcp-server/src",
  "prompts/ai-client/lcm-summary-base.md",
  "prompts/lcm-summary-leaf.md",
  "prompts/lcm-summary-partial.md",
  "prompts/lcm-summary-reduce.md",
  "prompts/lcm-summary-rollup.md"
] as const;

type GitRead = (args: readonly string[]) => string;
const sha256 = (value: string): string =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
const rejectReuse = (reason: string): never => {
  throw new Error(`Reviewed prepared artifact reuse rejected: ${reason}`);
};

export const preparedArtifactMaterializationHashAt = (
  commit: string,
  git: GitRead
): string => {
  if (!objectId.safeParse(commit).success)
    return rejectReuse("invalid source commit");
  const roots = materializationPaths.map((sourcePath) => {
    const blob = git(["rev-parse", `${commit}:${sourcePath}`]).trim();
    if (!objectId.safeParse(blob).success)
      return rejectReuse("invalid source object");
    return [sourcePath, blob];
  });
  return sha256(JSON.stringify(roots));
};

export interface ReviewedPreparedArtifactReuse {
  originalIdentity: OracleCampaignTemplateIdentity;
  receipt: PreparedArtifactReuseReceipt;
  provenance: PreparedArtifactCompatibilityProvenance;
}

/** Validates exact source bindings, not a general compatibility inference engine. */
export const validatePreparedArtifactReuseReceipt = (input: {
  receipt: unknown;
  currentSourceCommit: string;
  currentIdentity: OracleCampaignTemplateIdentity;
  git: GitRead;
}): ReviewedPreparedArtifactReuse => {
  const receipt = preparedArtifactReuseReceiptSchema.parse(input.receipt);
  if (
    receipt.current.sourceCommit !== input.currentSourceCommit ||
    input.git(["rev-parse", "HEAD"]).trim() !== input.currentSourceCommit
  )
    rejectReuse("current source does not match reviewed HEAD");
  if (input.git(["status", "--porcelain=v1", "--untracked-files=all"]).trim())
    rejectReuse("source worktree is not clean");
  for (const source of [receipt.original, receipt.current]) {
    if (
      input.git(["rev-parse", `${source.sourceCommit}^{commit}`]).trim() !==
      source.sourceCommit
    )
      rejectReuse("source commit is unavailable");
    if (
      preparedArtifactMaterializationHashAt(source.sourceCommit, input.git) !==
      source.materializationSourceHash
    )
      rejectReuse("materialization source roots differ from receipt");
  }
  if (
    input.currentIdentity.materializationSourceHash !==
    receipt.current.materializationSourceHash
  )
    rejectReuse("current recipe differs from reviewed recipe");
  const fields = input
    .git([
      "diff",
      "--raw",
      "-z",
      "--no-abbrev",
      "--no-renames",
      receipt.original.sourceCommit,
      receipt.current.sourceCommit,
      "--"
    ])
    .split("\0");
  if (fields.pop() !== "")
    rejectReuse("source difference is not NUL terminated");
  const changes: z.infer<typeof sourceChange>[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const match =
      /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) [AMD]$/u.exec(
        fields[i]!
      );
    if (!match || !fields[i + 1])
      return rejectReuse("source difference has unsupported entries");
    changes.push(
      sourceChange.parse({
        path: fields[i + 1],
        oldMode: match[1],
        newMode: match[2],
        oldBlob: /^0+$/u.test(match[3]!) ? null : match[3],
        newBlob: /^0+$/u.test(match[4]!) ? null : match[4],
        effect: "non-materializing"
      })
    );
  }
  const sorted = [...changes].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  );
  if (canonicalJson(sorted) !== canonicalJson(receipt.sourceChanges))
    rejectReuse("complete changed-blob manifest differs from review");
  const originalIdentity = {
    ...input.currentIdentity,
    materializationSourceHash: receipt.original.materializationSourceHash
  };
  if (
    oracleCampaignTemplateContentIdentity(originalIdentity) !==
    receipt.original.contentIdentity
  )
    rejectReuse("non-source preparation identity changed");
  return {
    originalIdentity,
    receipt,
    provenance: {
      receiptSha256: sha256(canonicalJson(receipt)),
      originalSourceCommit: receipt.original.sourceCommit,
      currentSourceCommit: receipt.current.sourceCommit,
      originalMaterializationSourceHash:
        receipt.original.materializationSourceHash,
      currentMaterializationSourceHash:
        receipt.current.materializationSourceHash,
      reviewedBy: receipt.review.reviewer,
      reviewedAt: receipt.review.reviewedAt
    }
  };
};

export const loadReviewedPreparedArtifactReuse = async (input: {
  receiptPath: string;
  repositoryRoot: string;
  currentSourceCommit: string;
  currentIdentity: OracleCampaignTemplateIdentity;
}): Promise<ReviewedPreparedArtifactReuse> => {
  if (
    !path.isAbsolute(input.receiptPath) ||
    path.normalize(input.receiptPath) !== input.receiptPath ||
    /[\0\r\n]/u.test(input.receiptPath)
  )
    rejectReuse("receipt path must be normalized absolute");
  const repository = await realpath(input.repositoryRoot);
  const relative = path.relative(repository, input.receiptPath);
  if (
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  )
    rejectReuse("receipt must be outside the source repository");
  const before = await lstat(input.receiptPath);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    before.uid !== process.getuid?.() ||
    (before.mode & 0o777) !== 0o600 ||
    before.size > 1024 * 1024 ||
    (await realpath(input.receiptPath)) !== input.receiptPath
  )
    rejectReuse("receipt must be a private owned regular file");
  const file = await open(
    input.receiptPath,
    constants.O_RDONLY | constants.O_NOFOLLOW
  );
  let receipt: unknown;
  try {
    const opened = await file.stat();
    if (
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size !== before.size
    )
      rejectReuse("receipt changed while opening");
    receipt = JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
  const git: GitRead = (args) =>
    execFileSync("git", [...args], {
      cwd: repository,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024
    });
  return validatePreparedArtifactReuseReceipt({
    receipt,
    currentSourceCommit: input.currentSourceCommit,
    currentIdentity: input.currentIdentity,
    git
  });
};

export const assertReviewedPreparedArtifactEntry = (
  reuse: ReviewedPreparedArtifactReuse,
  entry: OracleCampaignTemplateCacheEntry
): void => {
  const template = entry.template as unknown as { attestation?: unknown };
  if (
    entry.contentIdentity !== reuse.receipt.original.contentIdentity ||
    entry.entryHash !== reuse.receipt.original.entryHash ||
    entry.archive?.sha256 !== reuse.receipt.original.archiveSha256 ||
    canonicalJson(entry.identity) !== canonicalJson(reuse.originalIdentity) ||
    !template.attestation ||
    immutableHash(template.attestation) !==
      reuse.receipt.original.physicalPreparationId
  )
    rejectReuse("original prepared artifact pins differ");
};
