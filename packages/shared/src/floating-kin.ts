import { z } from "zod";

const synthesisClient = z.enum([
  "codex",
  "claude-code",
  "pi",
  "antigravity-cli"
]);
const capturedClient = synthesisClient.or(z.literal("antigravity-app"));
const capturedAt = z.string().datetime({ offset: true });
const sessionId = z.string().uuid();
const projectId = z.string().min(1).max(2048);

const conversation = z
  .object({
    sessionId,
    projectId: projectId.nullable(),
    client: capturedClient,
    lastActivityAt: capturedAt,
    workingUntil: capturedAt.optional(),
    // Best guess from captured items: "active" while a turn looks underway,
    // "idle" once it looks finished. Absent when capture can't tell.
    turn: z.enum(["active", "idle"]).optional()
  })
  .strict();

export const floatingKinActivitySchema = z
  .object({
    conversations: z.array(conversation).max(16),
    overflowCount: z.number().int().nonnegative()
  })
  .strict();

export const floatingKinPreviewTextLimit = 240;
export const floatingKinPreviewRequestSchema = z.strictObject({ sessionId });
const previewText = z.string().min(1).max(floatingKinPreviewTextLimit);
const previewSnippet = z.strictObject({
  text: previewText,
  occurredAt: capturedAt
});
export const floatingKinPreviewSchema = z
  .strictObject({
    title: previewText.nullable(),
    projectName: previewText.nullable(),
    request: previewSnippet.nullable(),
    reply: previewSnippet.nullable()
  })
  .nullable();
export type FloatingKinPreviewRequest = z.infer<
  typeof floatingKinPreviewRequestSchema
>;
export type FloatingKinPreview = z.infer<typeof floatingKinPreviewSchema>;

const conversationSummary = z.strictObject({
  sessionId,
  action: z.literal("conversation")
});
const projectSummary = z.strictObject({
  sessionId,
  action: z.literal("project"),
  projectId
});
export const floatingKinSummaryRequestSchema = z.discriminatedUnion("action", [
  conversationSummary,
  projectSummary
]);

export const floatingKinEvidenceLimit = 32;
export const floatingKinEvidenceBudgetBytes = 48_000;
const evidenceIds = z
  .array(z.string().uuid())
  .min(1)
  .max(floatingKinEvidenceLimit)
  .refine(
    (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length
  )
  .optional();
export const floatingKinEvidenceRequestSchema = z.discriminatedUnion("action", [
  conversationSummary.extend({ evidenceIds }),
  projectSummary.extend({ evidenceIds })
]);
export type FloatingKinEvidenceRequest = z.infer<
  typeof floatingKinEvidenceRequestSchema
>;

const source = z
  .object({
    id: z.string().uuid(),
    sessionId,
    kind: z.enum(["conversation_item", "memory_event"]),
    occurredAt: capturedAt
  })
  .strict();

export const floatingKinEvidenceSchema = z
  .object({
    items: z
      .array(source.extend({ text: z.string().min(1).max(8192) }))
      .max(64),
    truncated: z.boolean()
  })
  .strict();

const floatingKinAnsweredSummarySchema = z.strictObject({
  status: z.literal("answered"),
  captured: z.string().min(1).max(8192),
  inferred: z.string().min(1).max(8192).nullable(),
  asOf: capturedAt,
  truncated: z.boolean(),
  sources: z.array(source).min(1).max(64),
  client: synthesisClient,
  model: z.string().min(1).max(256),
  effort: z.string().min(1).max(256).nullable()
});

export const floatingKinSummarySchema = z.union([
  floatingKinAnsweredSummarySchema,
  z
    .object({
      status: z.enum([
        "no_evidence",
        "client_unavailable",
        "unavailable",
        "cancelled",
        "busy",
        "timed_out"
      ])
    })
    .strict()
]);

const summaryAction = z.enum(["conversation", "project"]);

export const floatingKinSummaryTargetSchema = z.strictObject({
  sessionId,
  projectId: projectId.nullable()
});
export const floatingKinSummaryLatestSchema = z.strictObject({
  action: summaryAction.nullable()
});
export const floatingKinSummaryOpenSchema = z
  .strictObject({
    action: summaryAction,
    result: floatingKinAnsweredSummarySchema
  })
  .nullable();

export type FloatingKinSummaryTarget = z.infer<
  typeof floatingKinSummaryTargetSchema
>;
export type FloatingKinSummaryLatest = z.infer<
  typeof floatingKinSummaryLatestSchema
>;
export type FloatingKinSummaryOpen = z.infer<
  typeof floatingKinSummaryOpenSchema
>;

export type FloatingKinActivity = z.infer<typeof floatingKinActivitySchema>;
export type FloatingKinEvidence = z.infer<typeof floatingKinEvidenceSchema>;
export type FloatingKinSummaryRequest = z.infer<
  typeof floatingKinSummaryRequestSchema
>;
export type FloatingKinSummary = z.infer<typeof floatingKinSummarySchema>;
