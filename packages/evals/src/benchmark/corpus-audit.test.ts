import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
  lstat
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { auditSourceCorpus } from "./corpus-audit.js";
import { materializeSanitizedAtifTrajectory } from "../experience-replay/atif/index.js";
import { sha256 } from "../experience-replay/core/hash.js";
import {
  persistOracleCorpusArtifact,
  type OracleCorpusArtifactIdentity
} from "../experience-replay/oracle-corpus-artifact.js";
import {
  buildOracleCorpus,
  type SuccessfulOracleSource
} from "../experience-replay/oracle-corpus.js";

async function fixture(root: string) {
  const repositoryRoot = join(root, "repository");
  const corpusRoot = join(root, "corpus");
  await mkdir(repositoryRoot, { mode: 0o700 });
  await mkdir(corpusRoot, { mode: 0o700 });
  const digest = (value: string) => `sha256:${sha256(value)}`;
  const brief = "Retain the exact parser boundary.";
  const identity: OracleCorpusArtifactIdentity = {
    model: "fixture-model",
    reasoningEffort: "high",
    task: { name: "parser", digest: digest("task") },
    codex: { version: "fixture" },
    taskImage: {
      taskName: "parser",
      taskDigest: digest("task"),
      immutableReference: `fixture@${digest("image")}`,
      imageId: digest("image"),
      contentDigest: digest("image"),
      resolvedBaseImageDigests: [],
      dockerfileSha256: digest("dockerfile"),
      dockerVersion: "fixture",
      buildkitVersion: "fixture",
      provenanceSha256: null,
      attestationHash: sha256("attestation")
    },
    sanitizer: { name: "atif-sanitizer", version: "1.0.0" }
  };
  const source: SuccessfulOracleSource = {
    taskDigest: identity.task.digest,
    sourceAttemptId: "fixture-source",
    passed: true,
    reward: 1,
    expectedSuccessValue: 1,
    failureCategory: null,
    sanitization: materializeSanitizedAtifTrajectory(
      {
        schema_version: "ATIF-v1.7",
        agent: { name: "codex", version: "fixture" },
        steps: [
          { step_id: 1, source: "system", message: brief },
          { step_id: 2, source: "user", message: "Fix the parser" },
          { step_id: 3, source: "agent", message: "Fixed the parser boundary" }
        ]
      },
      {
        taskDigest: identity.task.digest,
        sourceAttemptId: "fixture-source",
        sourceManifest: {
          inputSha256: sha256("original"),
          outputSha256: null,
          schemaVersion: "ATIF-v1.7",
          allowedFieldCounts: {},
          removedFieldCounts: {},
          redactionCounts: {},
          limitUsage: {
            rawBytes: 100,
            nestingDepth: 4,
            steps: 3,
            nestedValues: 12,
            largestStringBytes: 64,
            allowedTextBytes: 100,
            allowedTextTokens: 20
          },
          cutoffAttested: true,
          rejectionReason: null
        }
      }
    )
  };
  const corpusDirectory = join(corpusRoot, "parser");
  await persistOracleCorpusArtifact(
    { corpusDirectory, repositoryRoot },
    {
      identity,
      oracleBrief: brief,
      source,
      corpus: buildOracleCorpus({
        oracleBrief: brief,
        oracleBriefSha256: sha256(brief),
        source
      })
    }
  );
  return {
    corpusRoot,
    repositoryRoot,
    file: join(corpusDirectory, "oracle-corpus-artifact.json")
  };
}

describe("read-only source corpus audit", () => {
  it("validates embedded source and variants without changing artifact bytes or modes", async () => {
    const root = await mkdtemp(join(tmpdir(), "koed-corpus-audit-"));
    try {
      const target = await fixture(root);
      const before = await readFile(target.file);
      const metadata = await lstat(target.file);
      const report = await auditSourceCorpus({
        ...target,
        expectedTaskCount: 1
      });
      expect(report).toMatchObject({
        valid: true,
        task_count: 1,
        evidence_level: "E1_source_artifact_integrity",
        issues: []
      });
      expect(report.tasks[0]).toMatchObject({
        source_reward: 1,
        source_cutoff_attested: true,
        file_sha256: sha256(before.toString()),
        source_model: "fixture-model"
      });
      expect(Object.keys(report.tasks[0]!.variant_sha256).sort()).toEqual([
        "full-experience",
        "guidance-only",
        "trace-only"
      ]);
      expect(await readFile(target.file)).toEqual(before);
      expect((await lstat(target.file)).mode).toBe(metadata.mode);
      expect((await lstat(target.file)).mtimeMs).toBe(metadata.mtimeMs);
      expect(report.limitations.join(" ")).toContain("runtime compatibility");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports count mismatch and rejects tampered attestation", async () => {
    const root = await mkdtemp(join(tmpdir(), "koed-corpus-audit-"));
    try {
      const target = await fixture(root);
      expect(
        await auditSourceCorpus({ ...target, expectedTaskCount: 2 })
      ).toMatchObject({
        valid: false,
        task_count: 1,
        issues: ["Expected 2 tasks; validated 1"]
      });
      const original = await readFile(target.file, "utf8");
      const parsed = JSON.parse(original) as { source: { reward: number } };
      parsed.source.reward = 0;
      await writeFile(target.file, JSON.stringify(parsed));
      const invalid = await auditSourceCorpus(target);
      expect(invalid.valid).toBe(false);
      expect(invalid.issues.join(" ")).toContain("attestation mismatch");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
