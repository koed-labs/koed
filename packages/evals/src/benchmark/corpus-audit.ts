import { join, resolve } from "node:path";
import { lstat } from "node:fs/promises";
import { readTextFileNoFollow } from "../experience-replay/artifacts.js";
import { sha256 } from "../experience-replay/core/hash.js";
import {
  ORACLE_CORPUS_ARTIFACT_FILE,
  validateOracleCorpusArtifactEntry,
  type OracleCorpusArtifactEntry
} from "../experience-replay/oracle-corpus-artifact.js";
import { inspectOracleCorpusCollection } from "../experience-replay/oracle-corpus-collection.js";

export interface CorpusAuditOptions {
  corpusRoot: string;
  repositoryRoot: string;
  expectedTaskCount?: number;
}

export interface CorpusAuditReport {
  schema_version: 1;
  evidence_level: "E1_source_artifact_integrity";
  checked_at: string;
  corpus_root: string;
  valid: boolean;
  task_count: number;
  collection_manifest_sha256?: string;
  tasks: Array<{
    task_name: string;
    task_digest: string;
    artifact_file: string;
    artifact_bytes: number;
    file_sha256: string;
    attestation_sha256: string;
    source_attempt_id: string;
    source_model: string;
    source_reasoning: string;
    source_reward: number;
    source_cutoff_attested: boolean;
    sanitized_source_sha256: string;
    variant_sha256: Record<string, string>;
  }>;
  issues: string[];
  limitations: string[];
}

/** Read-only artifact attestation, not a restore, image check or product runtime proof. */
export async function auditSourceCorpus(
  options: CorpusAuditOptions
): Promise<CorpusAuditReport> {
  if (
    options.expectedTaskCount !== undefined &&
    (!Number.isSafeInteger(options.expectedTaskCount) ||
      options.expectedTaskCount < 1)
  )
    throw new Error("expectedTaskCount must be a positive safe integer");
  const report: CorpusAuditReport = {
    schema_version: 1,
    evidence_level: "E1_source_artifact_integrity",
    checked_at: new Date().toISOString(),
    corpus_root: resolve(options.corpusRoot),
    valid: false,
    task_count: 0,
    tasks: [],
    issues: [],
    limitations: [
      "Verifies current schema, artifact attestation, sanitized ATIF rematerialization, source cutoff and reconstructed variant provenance using the existing replay importer.",
      "The source artifact embeds its sanitized source and all three variants; raw pre-sanitization input hashes are recorded provenance, not independently checked against absent raw source files.",
      "Does not rerun hidden verifiers, independently certify sanitizer safety, validate local task images, restore prepared databases, or establish current runtime compatibility.",
      "No model calls, downloads, Docker operations, database writes, or corpus writes are performed."
    ]
  };
  try {
    const collection = await inspectOracleCorpusCollection({
      corpusRoot: report.corpus_root,
      repositoryRoot: resolve(options.repositoryRoot)
    });
    report.collection_manifest_sha256 = collection.manifest.manifestSha256;
    for (const [digest, entry] of collection.entries) {
      const directory = collection.directories.get(digest);
      if (!directory)
        throw new Error("Validated corpus directory identity is missing");
      const file = join(directory, ORACLE_CORPUS_ARTIFACT_FILE);
      const before = await lstat(file);
      const text = await readTextFileNoFollow(file, 256 * 1024 * 1024);
      const after = await lstat(file);
      if (
        before.ino !== after.ino ||
        before.dev !== after.dev ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs
      )
        throw new Error("Corpus artifact changed during audit");
      // Bind the byte digest to exactly the entry verified by the importer.
      const raw = validateOracleCorpusArtifactEntry(
        JSON.parse(text) as OracleCorpusArtifactEntry
      );
      if (raw.attestationSha256 !== entry.attestationSha256)
        throw new Error("Corpus artifact changed after importer validation");
      if (
        !entry.source.sanitization.manifest.cutoffAttested ||
        entry.source.sanitization.manifest.rejectionReason !== null
      )
        throw new Error(
          "Corpus source cutoff or sanitization was not accepted"
        );
      if (entry.source.reward === null)
        throw new Error(
          "Qualified corpus source is missing its verifier reward"
        );
      report.tasks.push({
        task_name: entry.identity.task.name,
        task_digest: digest,
        artifact_file: file,
        artifact_bytes: Buffer.byteLength(text),
        file_sha256: sha256(text),
        attestation_sha256: entry.attestationSha256,
        source_attempt_id: entry.source.sourceAttemptId,
        source_model: entry.identity.model,
        source_reasoning: entry.identity.reasoningEffort,
        source_reward: entry.source.reward,
        source_cutoff_attested:
          entry.source.sanitization.manifest.cutoffAttested,
        sanitized_source_sha256:
          entry.corpus.provenance.sanitizedSource.outputSha256,
        variant_sha256: { ...entry.corpus.provenance.artifacts }
      });
    }
    report.tasks.sort((left, right) =>
      left.task_digest.localeCompare(right.task_digest)
    );
    report.task_count = report.tasks.length;
    if (
      options.expectedTaskCount !== undefined &&
      report.task_count !== options.expectedTaskCount
    )
      report.issues.push(
        `Expected ${options.expectedTaskCount} tasks; validated ${report.task_count}`
      );
    report.valid = report.issues.length === 0;
  } catch (error) {
    const causes: string[] = [];
    let current: unknown = error;
    while (current instanceof Error && causes.length < 4) {
      causes.push(current.message);
      current = current.cause;
    }
    report.issues.push(causes.join(": ") || "Corpus source validation failed");
  }
  return report;
}
