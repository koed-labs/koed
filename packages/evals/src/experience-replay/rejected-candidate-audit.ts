import { z } from "zod";
import { redactKnownExecutionCredentials } from "../semantic-judge/execution-privacy.js";

export interface RejectedCandidatePrivacyContext {
  environment: NodeJS.ProcessEnv;
  additionalSecrets: readonly string[];
  privatePaths: readonly string[];
}

const opaque = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[A-Za-z0-9_.:@+-]+$/);
const evidence = z
  .strictObject({
    evidence_index: z.number().int().nonnegative().optional(),
    source_type: opaque.optional(),
    source_id: opaque.optional(),
    source_chunk_index: z.number().int().nonnegative().optional(),
    node_id: opaque.optional(),
    visibility: opaque.optional()
  })
  .refine(
    (item) =>
      item.evidence_index !== undefined ||
      (item.source_type !== undefined &&
        item.source_id !== undefined &&
        item.source_chunk_index !== undefined)
  );
const candidate = z.strictObject({
  memoryStatus: z.enum([
    "found",
    "not_found",
    "insufficient",
    "pending_summary"
  ]),
  answerMarkdown: z
    .string()
    .refine((value) => Buffer.byteLength(value) <= 32768),
  evidence: z.array(evidence).max(200)
});
const attempt = z
  .strictObject({
    attemptOrdinal: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    status: z.enum([
      "captured",
      "unknown_output",
      "unknown_privacy",
      "unknown_bounds"
    ]),
    provider: z.enum(["codex", "claude", "pi"]),
    threadId: opaque.optional(),
    turnId: opaque.optional(),
    candidate: candidate.optional()
  })
  .refine(
    (item) => (item.status === "captured") === (item.candidate !== undefined)
  );
const audit = z
  .strictObject({
    version: z.literal(1),
    attempts: z.array(attempt).max(25),
    omittedAttempts: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
  })
  .superRefine((value, context) => {
    if (
      new Set(value.attempts.map((item) => item.attemptOrdinal)).size !==
        value.attempts.length ||
      value.attempts.reduce(
        (total, item) =>
          total +
          (item.candidate
            ? Buffer.byteLength(JSON.stringify(item.candidate))
            : 0),
        0
      ) > 262144
    )
      context.addIssue({
        code: "custom",
        message: "Invalid private candidate coverage"
      });
  });

interface CandidateObservation extends z.infer<typeof attempt> {
  judgeEligibility: "eligible" | "unknown";
}
export interface RejectedCandidateObservation {
  status: "complete" | "unknown";
  reason?: "missing" | "invalid" | "bounds";
  attempts: CandidateObservation[];
}

/** Accept only the worker's bounded parsed candidate field after authorized hydration. */
export function projectRejectedCandidates(
  value: unknown,
  privacy: RejectedCandidatePrivacyContext
): RejectedCandidateObservation {
  if (value === undefined)
    return { status: "unknown", reason: "missing", attempts: [] };
  if (Buffer.byteLength(JSON.stringify(value)) > 512 * 1024)
    return { status: "unknown", reason: "bounds", attempts: [] };
  const parsed = audit.safeParse(value);
  if (!parsed.success)
    return { status: "unknown", reason: "invalid", attempts: [] };
  const attempts = parsed.data.attempts.map((item): CandidateObservation => {
    const safe = redactKnownExecutionCredentials(
      item,
      privacy.environment,
      privacy.additionalSecrets
    );
    const serialized = JSON.stringify(safe.value);
    if (
      safe.leaked ||
      privacy.privatePaths.some(
        (path) => path.length > 1 && serialized.includes(path)
      ) ||
      /(?:\/home\/|\/Users\/|[A-Za-z]:\\Users\\)/.test(
        item.candidate?.answerMarkdown ?? ""
      )
    ) {
      return {
        attemptOrdinal: item.attemptOrdinal,
        provider: item.provider,
        status: "unknown_privacy",
        judgeEligibility: "unknown"
      };
    }
    return {
      ...safe.value,
      judgeEligibility:
        item.status === "captured" && parsed.data.omittedAttempts === 0
          ? "eligible"
          : "unknown"
    };
  });
  return {
    status:
      parsed.data.omittedAttempts === 0 &&
      attempts.every((item) => item.judgeEligibility === "eligible")
        ? "complete"
        : "unknown",
    attempts
  };
}
