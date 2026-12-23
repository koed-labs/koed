import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  assertNoSymlinkComponents,
  isPathInside,
  readTextFileNoFollow,
  validateExistingRunDirectory
} from "./artifacts.js";
import type { AttemptTelemetryIdentity } from "./telemetry.js";
import { redactKnownExecutionCredentials } from "../semantic-judge/execution-privacy.js";
import {
  projectRejectedCandidates,
  type RejectedCandidatePrivacyContext
} from "./rejected-candidate-audit.js";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const opaque = z
  .string()
  .max(4096)
  .regex(/^[A-Za-z0-9_.:@+-]+$/)
  .refine((value) => !/^(?:bearer|sk-|gh[pousr]_)/i.test(value));
const field = z.strictObject({
  name: z.enum([
    "evidence_index",
    "sourceType",
    "source_type",
    "sourceId",
    "source_id",
    "sourceChunkIndex",
    "source_chunk_index",
    "chunkIndex",
    "chunk_index",
    "nodeId",
    "node_id",
    "visibility"
  ]),
  type: z.enum([
    "string",
    "number",
    "boolean",
    "null",
    "array",
    "object",
    "undefined"
  ]),
  value: z.union([opaque, count]).optional(),
  length: count.optional(),
  omitted: z.enum(["too_long", "unsafe_string", "invalid_type"]).optional()
});
const auditSchema = z.strictObject({
  version: z.literal(1),
  limits: z.strictObject({
    maxAttempts: z.literal(25),
    maxEventsPerAttempt: z.literal(128),
    maxRecordsPerEvent: z.literal(512),
    maxStringLength: z.literal(4096),
    maxRecordBytes: z.literal(524288)
  }),
  attempts: z
    .array(
      z.strictObject({
        attemptOrdinal: count,
        outcome: z.enum(["running", "succeeded", "failed"]),
        events: z
          .array(
            z.strictObject({
              kind: z.enum([
                "initial_context",
                "tool_observation",
                "submitted_pre_parse",
                "submitted_post_parse",
                "admitted",
                "registry_active",
                "registry_retired"
              ]),
              operationOrdinal: count,
              tool: z.enum(["scan", "search", "expand"]).optional(),
              records: z
                .array(
                  z.strictObject({
                    location: z
                      .string()
                      .max(512)
                      .regex(
                        /^\$(?:(?:\[(?:0|[1-9][0-9]*)\])|(?:\.(?:evidence|hits|expandedEvidence|citations|citation|item|canonicalSourceIdentity|canonical_source_identity|observedReferences)))*$/
                      ),
                    fields: z.array(field).max(12)
                  })
                )
                .max(512),
              omittedRecords: count,
              omittedBranches: count
            })
          )
          .max(128),
        omittedEvents: count
      })
    )
    .max(25),
  omittedAttempts: count,
  recordBytes: count.max(524288)
});

export interface PrivateEvidenceReferenceAuditTarget {
  runRoot: string;
  executionGeneration: number;
  executionPrivacy?: () => RejectedCandidatePrivacyContext;
  rejectedCandidatePrivacy?: () => RejectedCandidatePrivacyContext;
}

const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;

async function privateDirectory(runRoot: string): Promise<string> {
  if (
    !path.isAbsolute(runRoot) ||
    path.resolve(runRoot) !== runRoot ||
    runRoot === path.parse(runRoot).root
  )
    throw new Error("Unsafe private audit scope");
  const repositoryRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../.."
  );
  if (isPathInside(repositoryRoot, runRoot))
    throw new Error("Unsafe private audit scope");
  let current = await validateExistingRunDirectory(runRoot, repositoryRoot);
  for (const component of ["private", "evidence-reference-audit"]) {
    current = path.join(current, component);
    try {
      await mkdir(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = await lstat(current);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error("Unsafe private audit directory");
  }
  return current;
}

/** Called only after the API response's question, owner and origin are authorized. */
export async function capturePrivateEvidenceReferenceAudit(
  target: PrivateEvidenceReferenceAuditTarget,
  identity: AttemptTelemetryIdentity,
  questionId: string,
  value: unknown,
  rejectedCandidateAudit?: unknown
): Promise<void> {
  // Optional diagnostics must never replace a successful worker/verifier result.
  try {
    if (
      !Number.isSafeInteger(target.executionGeneration) ||
      target.executionGeneration < 0 ||
      !/^sha256:[a-f0-9]{64}$/.test(identity.taskDigest) ||
      !Number.isSafeInteger(identity.repeat) ||
      identity.repeat < 0 ||
      !/^[a-f0-9-]{36}$/i.test(questionId)
    )
      return;
    const binding = {
      ...identity,
      executionGeneration: target.executionGeneration,
      questionId
    };
    let status:
      | "captured"
      | "unknown_missing"
      | "unknown_invalid"
      | "unknown_incomplete" = "unknown_missing";
    let audit: z.infer<typeof auditSchema> | undefined;
    if (value !== undefined) {
      if (Buffer.byteLength(JSON.stringify(value)) > MAX_ARTIFACT_BYTES)
        status = "unknown_invalid";
      else {
        const parsed = auditSchema.safeParse(value);
        if (!parsed.success) status = "unknown_invalid";
        else {
          audit = parsed.data;
          status =
            audit.omittedAttempts ||
            audit.attempts.length === 0 ||
            audit.attempts.some(
              (attempt) =>
                attempt.outcome === "running" ||
                attempt.omittedEvents ||
                attempt.events.some(
                  (event) =>
                    event.omittedRecords ||
                    event.omittedBranches ||
                    event.records.some((record) =>
                      record.fields.some((item) => item.omitted)
                    )
                )
            )
              ? "unknown_incomplete"
              : "captured";
        }
      }
    }
    const privacy = target.executionPrivacy?.();
    if (
      audit &&
      privacy &&
      redactKnownExecutionCredentials(
        audit,
        privacy.environment,
        privacy.additionalSecrets
      ).leaked
    ) {
      audit = undefined;
      status = "unknown_invalid";
    }
    const rejectedCandidates = target.rejectedCandidatePrivacy
      ? projectRejectedCandidates(
          rejectedCandidateAudit,
          target.rejectedCandidatePrivacy()
        )
      : undefined;
    if (rejectedCandidates) {
      for (const candidate of rejectedCandidates.attempts) {
        if (
          status !== "captured" ||
          !audit?.attempts.some(
            (attempt) =>
              attempt.attemptOrdinal === candidate.attemptOrdinal &&
              attempt.outcome === "failed"
          )
        ) {
          candidate.judgeEligibility = "unknown";
          rejectedCandidates.status = "unknown";
        }
      }
    }
    const contents =
      JSON.stringify({
        schema: "koed-private-evidence-reference-audit-v1",
        binding,
        status,
        ...(audit ? { audit } : {}),
        ...(rejectedCandidates ? { rejectedCandidates } : {})
      }) + "\n";
    if (Buffer.byteLength(contents) > MAX_ARTIFACT_BYTES) return;
    const directory = await privateDirectory(target.runRoot);
    const digest = createHash("sha256")
      .update(JSON.stringify(binding))
      .digest("hex");
    const filePath = path.join(directory, `${digest}.json`);
    let file;
    try {
      file = await open(
        filePath,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const existing = await lstat(filePath);
        if (
          !existing.isFile() ||
          (existing.mode & 0o077) !== 0 ||
          (process.getuid && existing.uid !== process.getuid())
        )
          return;
        // Repeated authorized observations may verify, but never overwrite, bytes.
        if (
          (await readTextFileNoFollow(filePath, MAX_ARTIFACT_BYTES)) ===
          contents
        )
          return;
      }
      return;
    }
    try {
      await assertNoSymlinkComponents(directory);
      const stat = await file.stat();
      const current = await lstat(path.join(directory, `${digest}.json`));
      if (
        !stat.isFile() ||
        stat.ino !== current.ino ||
        stat.dev !== current.dev ||
        (stat.mode & 0o077) !== 0
      )
        return;
      await file.writeFile(contents);
    } finally {
      await file.close();
    }
  } catch {
    // Absent artifacts mean unknown, including unsafe paths and create-only collisions.
  }
}
