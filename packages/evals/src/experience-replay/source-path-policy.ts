import { z } from "zod";
import { canonicalJson, sha256 } from "./core/hash.js";

const canonicalAbsolute = (value: string): boolean =>
  /^\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value) &&
  !value.split("/").some((part) => part === "." || part === "..");
const sensitive = (value: string): boolean =>
  value
    .split("/")
    .some((part) =>
      /^(?:\.?hidden[-_]?tests?|private[-_]?tests?|held[-_]?out[-_]?tests?|(?:reference[-_]?)?solutions?|gold\.patch|logs)$/i.test(
        part
      )
    );

const image = z.string().regex(/^[^@\s]+@sha256:[a-f0-9]{64}$/);
const taskDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const hasCaptureAuditSensitiveComponent = (value: string): boolean =>
  value
    .split(/[\\/]/)
    .some((part) =>
      /^(?:\.?(?:hidden|private)(?:[-_]?tests?)?|held[-_]?out[-_]?tests?|(?:reference[-_]?)?solutions?|gold\.patch|logs|verifier|\.git|\.ssh|\.codex|\.claude|\.env(?:\..*)?|\.?credentials?(?:\..*)?|secrets?|auth\.json|\.\.)$/i.test(
        part
      )
    );

const reviewableLexeme = (value: string): boolean =>
  /^(?:\/|\.\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value) &&
  !value.split("/").some((part) => part === "..") &&
  !hasCaptureAuditSensitiveComponent(value);

const retainedPointer = (value: string): boolean =>
  /^\/steps\/(?:0|[1-9][0-9]*)\/(?:message|reasoning_content|observation\/results\/(?:0|[1-9][0-9]*)\/content|tool_calls\/(?:0|[1-9][0-9]*)\/arguments(?:\/(?:[^~/]|~[01])+)*)$/.test(
    value
  );

/** Exact Operator-reviewed spans; offsets use JavaScript UTF-16 string indices. */
export const sourceCaptureAuditSchema = z.strictObject({
  schemaVersion: z.literal("koed-source-capture-audit-v1"),
  reviewNonce: z.string().regex(/^[a-f0-9]{32}$/),
  captureSha256: digest,
  taskDigest,
  agentImage: image,
  verifierImage: image,
  review: z.literal(
    "operator-reviewed-exact-capture-public-paths-cwd-image-no-verifier-mounts-or-symlinks"
  ),
  entries: z
    .array(
      z.strictObject({
        jsonPointer: z.string().refine(retainedPointer),
        stringSha256: digest,
        lexemeStart: z
          .number()
          .int()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER),
        pathLexeme: z.string().min(1).max(4096).refine(reviewableLexeme),
        canonicalPublicPath: z
          .string()
          .refine(canonicalAbsolute)
          .refine((value) => !hasCaptureAuditSensitiveComponent(value))
      })
    )
    .min(1)
    .max(1024)
});

export type SourceCaptureAudit = z.infer<typeof sourceCaptureAuditSchema>;

export const sourceCaptureAuditSha256 = (audit: SourceCaptureAudit): string =>
  sha256(canonicalJson(sourceCaptureAuditSchema.parse(audit)));

const escapedBoundary = (value: string, start: number): boolean =>
  /^\\[nrt]/.test(value.slice(start, start + 2)) && value[start - 1] !== "\\";

export const captureAuditSpanMatches = (
  value: string,
  entry: SourceCaptureAudit["entries"][number]
): boolean => {
  const start = entry.lexemeStart;
  const end = start + entry.pathLexeme.length;
  const boundaryAt = (offset: number): boolean =>
    offset === value.length ||
    /[\s"'`<>),;\]}]/.test(value[offset]!) ||
    escapedBoundary(value, offset);
  // Compiler and crash-report locations may append line/column numbers. The
  // entire suffix must terminate before it can delimit an exact reviewed path.
  const location = /^:[0-9]+(?::[0-9]+)?/.exec(value.slice(end));
  const locationEnd = end + (location?.[0].length ?? 0);
  const locationBoundary =
    location !== null &&
    (boundaryAt(locationEnd) ||
      (value[locationEnd] === ":" && boundaryAt(locationEnd + 1)));
  return (
    sha256(value) === entry.stringSha256 &&
    value.slice(start, end) === entry.pathLexeme &&
    (start === 0 ||
      /[\s"'`=(]/.test(value[start - 1]!) ||
      (start >= 2 && escapedBoundary(value, start - 2))) &&
    (boundaryAt(end) || locationBoundary)
  );
};

export const captureAuditPointerValue = (
  root: unknown,
  pointer: string
): unknown => {
  let value = root;
  for (const encoded of pointer.slice(1).split("/")) {
    const key = encoded.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(value)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(key)) return undefined;
      value = value[Number(key)];
    } else if (
      value &&
      typeof value === "object" &&
      Object.hasOwn(value, key)
    ) {
      value = (value as Record<string, unknown>)[key];
    } else return undefined;
  }
  return value;
};

/** Trusted Operator review assertion, not a runtime filesystem/symlink proof. */
export const sourcePathPolicySchema = z
  .object({
    schemaVersion: z.literal("koed-source-path-policy-v1"),
    taskDigest,
    agentImage: image,
    verifierImage: image,
    publicAgentRoot: z
      .string()
      .refine(canonicalAbsolute)
      .refine(
        (p) => !sensitive(p) && !p.toLowerCase().split("/").includes("tests")
      ),
    publicTestRoots: z
      .array(
        z
          .string()
          .refine(canonicalAbsolute)
          .refine((p) => !sensitive(p))
      )
      .min(1)
      .max(32),
    review: z.literal(
      "public-agent-image-paths-no-verifier-mounts-or-symlinks"
    ),
    captureAudit: sourceCaptureAuditSchema.optional()
  })
  .strict()
  .superRefine((policy, context) => {
    if (
      new Set(policy.publicTestRoots).size !== policy.publicTestRoots.length ||
      policy.publicTestRoots.some(
        (root) =>
          !root.startsWith(`${policy.publicAgentRoot}/`) ||
          root.split("/").at(-1) !== "tests"
      )
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Public test roots must be unique tests directories within the reviewed agent root"
      });
    }
    const audit = policy.captureAudit;
    if (
      audit &&
      (audit.taskDigest !== policy.taskDigest ||
        audit.agentImage !== policy.agentImage ||
        audit.verifierImage !== policy.verifierImage ||
        audit.entries.some(
          (entry) =>
            !policy.publicTestRoots.some(
              (root) =>
                entry.canonicalPublicPath === root ||
                entry.canonicalPublicPath.startsWith(`${root}/`)
            )
        ) ||
        audit.entries.some(
          (entry, index) =>
            (entry.pathLexeme.startsWith("/") &&
              entry.pathLexeme !== entry.canonicalPublicPath) ||
            audit.entries
              .slice(0, index)
              .some(
                (other) =>
                  other.jsonPointer === entry.jsonPointer &&
                  entry.lexemeStart <
                    other.lexemeStart + other.pathLexeme.length &&
                  other.lexemeStart <
                    entry.lexemeStart + entry.pathLexeme.length
              )
        ) ||
        new Set(
          audit.entries.map(
            (entry) => `${entry.jsonPointer}:${entry.lexemeStart}`
          )
        ).size !== audit.entries.length)
    )
      context.addIssue({
        code: "custom",
        message:
          "Capture audit must bind the policy and unique reviewed public path spans"
      });
  });

export type SourcePathPolicy = z.infer<typeof sourcePathPolicySchema>;

export const sourcePathPolicySha256 = (policy: SourcePathPolicy): string =>
  sha256(canonicalJson(parseSourcePathPolicy(policy)));

export const parseSourcePathPolicy = (value: unknown): SourcePathPolicy => {
  const policy = sourcePathPolicySchema.parse(value);
  if (policy.captureAudit === undefined) delete policy.captureAudit;
  Object.freeze(policy.publicTestRoots);
  if (policy.captureAudit) {
    policy.captureAudit.entries.forEach(Object.freeze);
    Object.freeze(policy.captureAudit.entries);
    Object.freeze(policy.captureAudit);
  }
  return Object.freeze(policy);
};

/** Source-capture exceptions never authorize paths in a new replay capture. */
export const sourcePathPolicyForReplay = (
  policy: SourcePathPolicy | undefined
): SourcePathPolicy | undefined => {
  if (policy === undefined) return undefined;
  const replayPolicy = { ...parseSourcePathPolicy(policy) };
  delete replayPolicy.captureAudit;
  return parseSourcePathPolicy(replayPolicy);
};

export const assertSourcePathPolicyBinding = (
  policy: SourcePathPolicy,
  binding: {
    taskDigest: string;
    agentImage: string;
    verifierImage: string;
  }
): void => {
  if (
    policy.taskDigest !== binding.taskDigest ||
    policy.agentImage !== binding.agentImage ||
    policy.verifierImage !== binding.verifierImage
  ) {
    throw new Error("Source path policy task/image binding mismatch");
  }
};

export const isReviewedPublicTestPath = (
  candidate: string,
  policy: SourcePathPolicy
): boolean => {
  // No resolution against a model-reported cwd or filesystem: ambiguity stays denied.
  if (!canonicalAbsolute(candidate)) return false;
  return policy.publicTestRoots.some(
    (root) => candidate === root || candidate.startsWith(`${root}/`)
  );
};
