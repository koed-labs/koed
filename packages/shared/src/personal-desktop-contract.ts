import {
  recommendationInputSchema,
  recommendationResultSchema,
  type RecommendationInput,
  type RecommendationResult
} from "./personal-recommendations.js";
export * from "./personal-recommendations.js";
import {
  liveRecallSchema,
  type LiveRecall,
  recallActivityOverviewInputSchema,
  recallActivityOverviewSchema,
  type RecallActivityOverviewInput,
  type RecallActivityOverview
} from "./recall-activity.js";
import {
  recallActivityDetailInputSchema,
  recallActivityDetailSchema,
  type RecallActivityDetail
} from "./recall-activity.js";
import {
  recallActivityListInputSchema,
  recallActivityPageSchema,
  type RecallActivityListInput,
  type RecallActivityPage
} from "./recall-activity.js";
export * from "./recall-activity.js";
export { selectPersonalMembershipHead } from "./personal-membership-contract.js";
export {
  personalConversationOrganizationInputSchema,
  personalConversationOrganizationResultSchema
} from "./personal-source-correction-contract.js";
export * from "./personal-inventory.js";
export * from "./personal-inventory-classification.js";
export { personalFolderExecutionId } from "./personal-folder-execution-id.js";
export { repositoryScopeId } from "./repository-recall.js";
import {
  personalMembershipSyncCommandSchema,
  personalMembershipSyncCommandResultSchema
} from "./personal-membership-review-contract.js";
export {
  personalMembershipSyncCommandSchema,
  personalMembershipSyncCommandResultSchema
} from "./personal-membership-review-contract.js";
import {
  personalSourceContextCommandSchema,
  personalSourceContextCommandResultSchema
} from "./personal-source-correction-contract.js";
export {
  personalSourceContextCommandSchema,
  personalSourceContextCommandResultSchema
} from "./personal-source-correction-contract.js";
export { personalRecallTargetsEqual } from "./personal-selection-contract.js";
export { personalFolderScopeId } from "./personal-source-contract.js";
import {
  personalNamedProjectSchema,
  personalDirectMembershipSchema,
  personalProjectRuleSchema,
  personalProjectCommandSchema,
  personalProjectCommandResultSchema
} from "./personal-project-contract.js";
import {
  personalFolderScopeId,
  personalFolderContextSchema,
  personalFolderObservationSchema,
  personalGitContextSchema,
  personalFolderReferenceSchema,
  personalProjectReferenceSchema
} from "./personal-source-contract.js";
import { personalMembershipReasonSchema } from "./personal-membership-contract.js";
export {
  PERSONAL_PROJECT_INSPECTION_BATCH_SIZE,
  personalProjectCommandSchema,
  personalProjectCommandResultSchema
} from "./personal-project-contract.js";
import {
  personalFolderHintConfirmDataSchema,
  personalFolderHintConfirmRequestSchema,
  personalFolderHintRequestSchema,
  personalFolderHintsDataSchema
} from "./personal-folder-hint-contract.js";
export {
  PERSONAL_FOLDER_HINT_BATCH_SIZE,
  personalFolderHintConfirmRequestSchema,
  personalFolderHintRequestSchema
} from "./personal-folder-hint-contract.js";
import { z } from "zod";
export { personalProjectKinSchema } from "./personal-project-kin.js";
import { repositoryAssignmentSchema } from "./repository-assignment.js";
import { repositoryIdentitySchema } from "./repository-identity.js";
import { conversationPresentationDecisionSchema } from "./conversation-presentation-policy.js";

export const PERSONAL_DESKTOP_CONTRACT_VERSION = 37;
export const personalDesktopFolderHintInputSchema =
  personalFolderHintRequestSchema.extend({
    expectedScopeKey: z.string().regex(/^[0-9a-f]{64}$/u)
  });
const personalDesktopFolderHintConfirmInputSchema =
  personalFolderHintConfirmRequestSchema.extend({
    expectedScopeKey: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional()
  });
export const PERSONAL_DESKTOP_INITIAL_EVENT_LIMIT = 50;
export const PERSONAL_DESKTOP_OLDER_EVENT_LIMIT = 500;
export const PERSONAL_CONVERSATION_SETTLE_AFTER_DAYS = 3;

const APPROVAL_REVIEW_TRANSCRIPT_MAX_SEGMENTS = 200;
const APPROVAL_REVIEW_TRANSCRIPT_MAX_CONTENT_LENGTH = 65_536;
const APPROVAL_REVIEW_TRANSCRIPT_MAX_TOTAL_LENGTH = 524_288;
const APPROVAL_REVIEW_TRANSCRIPT_PREFIXES = [
  "The following is the Codex agent history whose request action you are assessing",
  "The following is the Codex agent history added since your last approval assessment"
] as const;

export const isApprovalReviewTranscriptEnvelopeText = (
  source: string
): boolean => {
  const normalized = source.trimStart();
  return APPROVAL_REVIEW_TRANSCRIPT_PREFIXES.some((prefix) =>
    normalized.startsWith(prefix)
  );
};

export const approvalReviewTranscriptSegmentSchema = z.discriminatedUnion(
  "kind",
  [
    z
      .object({
        kind: z.literal("message"),
        sequence: z.number().int().safe().nonnegative(),
        actor: z.enum(["user", "agent"]),
        content: z.string().max(APPROVAL_REVIEW_TRANSCRIPT_MAX_CONTENT_LENGTH)
      })
      .strict(),
    z
      .object({
        kind: z.enum(["tool_call", "tool_result"]),
        sequence: z.number().int().safe().nonnegative(),
        toolName: z.string().trim().min(1).max(128),
        content: z.string().max(APPROVAL_REVIEW_TRANSCRIPT_MAX_CONTENT_LENGTH)
      })
      .strict()
  ]
);

export const approvalReviewTranscriptDisplaySchema = z
  .object({
    kind: z.literal("approval_review"),
    version: z.literal(1),
    segments: z
      .array(approvalReviewTranscriptSegmentSchema)
      .min(1)
      .max(APPROVAL_REVIEW_TRANSCRIPT_MAX_SEGMENTS),
    truncated: z.boolean()
  })
  .strict();

export const approvalDecisionDisplaySchema = z
  .object({
    kind: z.literal("auto_approval"),
    version: z.literal(1),
    riskLevel: z.enum(["low", "medium", "high"]),
    userAuthorization: z.enum(["low", "medium", "high"]),
    outcome: z.enum(["allow", "deny"]),
    rationale: z.string().trim().min(1).max(8_192)
  })
  .strict();

export const personalDesktopToolDisplaySchema = z
  .object({
    kind: z.enum(["command", "file_change", "file_read", "search", "tool"]),
    label: z.string().trim().min(1).max(80),
    preview: z.string().max(2_048),
    toolName: z.string().max(256).optional(),
    status: z.string().max(64).optional(),
    callId: z.string().max(512).optional(),
    patchSource: z.string().max(1_048_576).optional()
  })
  .strict();

type ApprovalReviewTranscriptHeader = {
  actor?: "user" | "agent";
  contentStart: number;
  headerStart: number;
  kind: "message" | "tool_call" | "tool_result";
  sequence: number;
  toolName?: string;
};

const approvalReviewTranscriptHeaders = (
  source: string
): ApprovalReviewTranscriptHeader[] => {
  const pattern =
    /\[(\d+)\]\s+(?:(user|assistant):\s*|tool\s+([a-zA-Z0-9_.:-]{1,128})\s+(call|result):\s*)/gu;
  const headers: ApprovalReviewTranscriptHeader[] = [];
  let previousSequence = -1;
  for (const match of source.matchAll(pattern)) {
    const sequence = Number(match[1]);
    if (!Number.isSafeInteger(sequence) || sequence <= previousSequence) {
      continue;
    }
    previousSequence = sequence;
    const role = match[2];
    const toolName = match[3];
    const toolDirection = match[4];
    headers.push({
      sequence,
      headerStart: match.index,
      contentStart: match.index + match[0].length,
      ...(role
        ? {
            kind: "message" as const,
            actor: role === "user" ? ("user" as const) : ("agent" as const)
          }
        : {
            kind:
              toolDirection === "call"
                ? ("tool_call" as const)
                : ("tool_result" as const),
            toolName: toolName!
          })
    });
  }
  return headers;
};

export const approvalReviewTranscriptDisplayFromText = (
  source: string
): ApprovalReviewTranscriptDisplay | undefined => {
  const normalized = source.trimStart();
  if (!isApprovalReviewTranscriptEnvelopeText(normalized)) {
    return undefined;
  }
  const start = /\bTRANSCRIPT( DELTA)? START\s+/u.exec(normalized);
  if (!start) return undefined;
  const endLabel = start[1] ? "TRANSCRIPT DELTA END" : "TRANSCRIPT END";
  const contentStart = start.index + start[0].length;
  const endIndex = normalized.indexOf(endLabel, contentStart);
  if (endIndex < 0) return undefined;
  const suffix = normalized.slice(endIndex + endLabel.length, endIndex + 512);
  if (!/Reviewed Codex session id:\s*[0-9a-f-]{16,}/iu.test(suffix)) {
    return undefined;
  }

  const transcript = normalized.slice(contentStart, endIndex).trim();
  const headers = approvalReviewTranscriptHeaders(transcript);
  if (headers.length === 0) return undefined;
  const segments: ApprovalReviewTranscriptSegment[] = [];
  let totalLength = 0;
  let truncated = headers.length > APPROVAL_REVIEW_TRANSCRIPT_MAX_SEGMENTS;
  for (const [index, header] of headers.entries()) {
    if (segments.length >= APPROVAL_REVIEW_TRANSCRIPT_MAX_SEGMENTS) break;
    const next = headers[index + 1];
    const rawContent = transcript
      .slice(header.contentStart, next?.headerStart ?? transcript.length)
      .trim();
    const remaining = Math.max(
      0,
      APPROVAL_REVIEW_TRANSCRIPT_MAX_TOTAL_LENGTH - totalLength
    );
    if (remaining === 0) {
      truncated = true;
      break;
    }
    const limit = Math.min(
      APPROVAL_REVIEW_TRANSCRIPT_MAX_CONTENT_LENGTH,
      remaining
    );
    const content = rawContent.slice(0, limit);
    if (content.length < rawContent.length) truncated = true;
    if (header.kind === "message") {
      segments.push({
        kind: "message",
        sequence: header.sequence,
        actor: header.actor!,
        content
      });
    } else {
      segments.push({
        kind: header.kind,
        sequence: header.sequence,
        toolName: header.toolName!,
        content
      });
    }
    totalLength += content.length;
  }
  return approvalReviewTranscriptDisplaySchema.parse({
    kind: "approval_review",
    version: 1,
    segments,
    truncated
  });
};

const identifierSchema = z.string().trim().min(1).max(1024);
const projectNameSchema = z.string().trim().min(1).max(160);
const localProjectPathSchema = z.string().trim().min(1).max(4_096);
const timestampSchema = z.string().max(64).datetime({ offset: true });

export const personalDesktopConversationRecallInputSchema = z
  .object({
    sessionIds: z.array(z.uuid().toLowerCase()).min(1).max(5_000),
    projectId: z.uuid().toLowerCase().optional(),
    includeTimeline: z.boolean().optional(),
    transcriptIds: z.array(z.uuid()).max(250).optional(),
    includeEvidence: z
      .object({
        kind: z.enum(["memory-event", "lcm-summary"]),
        id: z.uuid()
      })
      .strict()
      .optional()
  })
  .strict()
  .refine(
    ({
      projectId,
      sessionIds,
      includeTimeline,
      transcriptIds,
      includeEvidence
    }) =>
      projectId
        ? includeTimeline === undefined &&
          transcriptIds === undefined &&
          includeEvidence === undefined
        : sessionIds.length <= 50,
    { message: "Load Project Recall status or Conversation Recall details" }
  )
  .refine((input) => !input.includeTimeline || input.sessionIds.length === 1, {
    message: "Load a timeline for one Conversation at a time"
  })
  .refine((input) => !input.includeEvidence || input.includeTimeline === true, {
    message: "Load a timeline to include specific Recall evidence"
  })
  .refine(
    (input) =>
      input.transcriptIds === undefined || input.sessionIds.length === 1,
    { message: "Load transcript coverage for one Conversation at a time" }
  );

const personalDesktopCaptureSnippetSchema = z
  .object({
    id: z.uuid(),
    timestamp: timestampSchema,
    text: z.string().max(4096)
  })
  .strict();

const personalDesktopRecallEvidenceSchema =
  personalDesktopCaptureSnippetSchema.extend({
    searchable: z.boolean(),
    transcriptIds: z.array(z.uuid()).max(500)
  });

const pendingRecallSchema = z
  .object({
    count: z.number().int().safe().positive(),
    position: z.enum(["recent", "earlier", "mixed"])
  })
  .strict();

const personalDesktopConversationRecallSchema = z
  .object({
    sessionId: z.uuid(),
    latestCapture: personalDesktopCaptureSnippetSchema.nullable(),
    latestSearchableAt: timestampSchema.nullable(),
    searchableCaptureCount: z.number().int().safe().nonnegative(),
    lcmCaptureCount: z.number().int().safe().nonnegative(),
    captureCount: z.number().int().safe().nonnegative(),
    pendingRecall: pendingRecallSchema.optional(),
    transcriptCoverage: z
      .array(z.object({ id: z.uuid(), searchable: z.boolean() }).strict())
      .max(250)
      .optional(),
    memoryEvents: z.array(personalDesktopRecallEvidenceSchema).max(50),
    lcmSummaries: z
      .array(
        personalDesktopRecallEvidenceSchema.extend({
          memoryEventIds: z.array(z.uuid()).max(500),
          depth: z.number().int().safe().nonnegative(),
          startAt: timestampSchema.nullable()
        })
      )
      .max(50),
    memoryQuestions: z
      .array(
        z
          .object({
            id: z.uuid(),
            text: z.string().max(4096),
            createdAt: timestampSchema
          })
          .strict()
      )
      .max(10)
  })
  .strict();

const personalDesktopProjectRecallSchema = z
  .object({
    conversationCount: z.number().int().safe().nonnegative(),
    recallableCount: z.number().int().safe().nonnegative(),
    fullyRecallableCount: z.number().int().safe().nonnegative(),
    pendingRecall: pendingRecallSchema.optional()
  })
  .strict();

export type PersonalDesktopProjectRecall = z.infer<
  typeof personalDesktopProjectRecallSchema
>;

export const personalDesktopConversationRecallDataSchema = z
  .object({
    conversations: z.array(personalDesktopConversationRecallSchema).max(50),
    indexAvailable: z.boolean(),
    projectRecall: personalDesktopProjectRecallSchema.optional()
  })
  .strict();

export type PersonalDesktopConversationRecall = z.infer<
  typeof personalDesktopConversationRecallSchema
>;
export type PersonalDesktopConversationRecallInput = z.infer<
  typeof personalDesktopConversationRecallInputSchema
>;
export type PersonalDesktopConversationRecallData = z.infer<
  typeof personalDesktopConversationRecallDataSchema
>;

export const personalConversationPresentationSchema = z
  .object({
    pinnedAt: timestampSchema.nullable(),
    displayMode: z.enum(["automatic", "active", "settled"]),
    snoozedAt: timestampSchema.nullable(),
    snoozedUntil: timestampSchema.nullable(),
    version: z.number().int().safe().nonnegative(),
    updatedAt: timestampSchema
  })
  .strict();

/** Local source bindings retained when inventory groups records into one Conversation. */
export const personalConversationSourceReferenceSchema = z
  .object({
    sessionId: z.uuid(),
    logicalSessionId: z.uuid(),
    logicalMemoryId: z.uuid().nullable()
  })
  .strict();

export const personalThreadAiClientSchema = z.enum([
  "codex",
  "codex-cli",
  "claude-code",
  "pi",
  "antigravity-cli",
  "antigravity-app",
  "grok-build-cli",
  "grok-build-desktop"
]);

export const personalDesktopProjectThreadSchema = z
  .object({
    id: identifierSchema,
    name: z.string().max(512),
    sessionId: z.uuid().nullable(),
    logicalMemoryId: z.uuid().nullable().optional(),
    namedProjectId: z.uuid().optional(),
    folderSelection: personalFolderReferenceSchema.optional(),
    sourceThreadId: identifierSchema.optional(),
    sourceProject: z
      .object({
        id: identifierSchema,
        name: projectNameSchema,
        path: localProjectPathSchema.nullable()
      })
      .strict()
      .optional(),
    membershipReasons: z.array(personalMembershipReasonSchema).optional(),
    sourceReferences: z
      .array(personalConversationSourceReferenceSchema)
      .optional(),
    originDevice: z
      .object({ id: identifierSchema, name: z.string().max(80) })
      .nullable()
      .optional(),
    sourceAiClient: personalThreadAiClientSchema.nullable(),
    projectId: identifierSchema,
    projectName: projectNameSchema,
    projectPath: localProjectPathSchema.nullable(),
    capturedCwd: localProjectPathSchema.nullable().optional(),
    projectAssignmentSource: z.enum(["detected", "user_override"]).nullable(),
    repositoryAssignment: repositoryAssignmentSchema.optional(),
    historicalEvidenceRevision: z.number().int().nonnegative().optional(),
    eventCount: z.number().int().safe().nonnegative(),
    invalidatedCount: z.number().int().safe().nonnegative(),
    latestAt: timestampSchema,
    sample: z.string().max(16_384),
    threadKind: z.enum(["conversation", "subagent"]).optional(),
    parentThreadId: identifierSchema.nullable().optional(),
    parentSessionId: identifierSchema.nullable().optional(),
    presentation: personalConversationPresentationSchema.nullable()
  })
  .strict();

export const personalDesktopProjectSchema = z
  .object({
    ownerUserId: z.uuid().optional(),
    namedProject: personalNamedProjectSchema.optional(),
    projectReference: personalProjectReferenceSchema.optional(),
    inclusionRules: z.array(personalProjectRuleSchema).optional(),
    directInclusions: z.array(personalDirectMembershipSchema).optional(),
    folder: personalFolderContextSchema.optional(),
    id: identifierSchema,
    name: projectNameSchema,
    repository: repositoryIdentitySchema.optional(),
    path: localProjectPathSchema.nullable(),
    eventCount: z.number().int().safe().nonnegative(),
    threads: z.array(personalDesktopProjectThreadSchema).max(5_000)
  })
  .strict();

export const personalDesktopConversationRecentSchema = z
  .object({
    id: identifierSchema,
    title: z.string().max(512),
    projectId: identifierSchema,
    projectName: projectNameSchema,
    sessionId: identifierSchema,
    latestAt: timestampSchema
  })
  .strict();

export const personalDesktopConversationRecentListInputSchema = z
  .object({
    cursor: z.string().regex(/^\d+$/u).max(512).optional(),
    limit: z.literal(50)
  })
  .strict();

const personalDesktopProjectMetadataRemoteSchema = z
  .object({
    name: z.string().min(1).max(512).optional(),
    display: z.string().trim().min(1).max(512).nullable()
  })
  .strict();

export const personalDesktopProjectMetadataSchema = z
  .object({
    schemaVersion: z.literal(1),
    discoveredAt: timestampSchema,
    lastSeenAt: timestampSchema,
    localProjectId: identifierSchema,
    displayName: projectNameSchema,
    contextKind: z.enum(["project", "independent"]).optional(),
    repository: repositoryIdentitySchema.optional(),
    path: z
      .object({
        cwd: localProjectPathSchema,
        projectRoot: localProjectPathSchema.nullable()
      })
      .strict(),
    git: z
      .object({
        branch: z.string().trim().min(1).max(512).nullable(),
        isWorktree: z.boolean(),
        remotes: z.array(personalDesktopProjectMetadataRemoteSchema).max(100)
      })
      .strict()
      .optional()
  })
  .strict();

export const personalDesktopConversationEventSchema = z
  .object({
    id: z.uuid(),
    actor: z.string().max(64).nullable(),
    eventType: z.string().max(256),
    timestamp: timestampSchema,
    sourceEventTime: timestampSchema.nullable(),
    sourceSequence: z.number().int().safe().nonnegative().nullable(),
    content: z.string().max(1_048_576).optional(),
    contentPreview: z.string().max(16_384),
    invalidatedAt: timestampSchema.nullable(),
    presentation: conversationPresentationDecisionSchema
      .refine((value) => value.mode !== "hidden", {
        message: "Hidden Conversation items cannot cross the Desktop boundary"
      })
      .optional(),
    approvalDecisionDisplay: approvalDecisionDisplaySchema.optional(),
    transcriptDisplay: approvalReviewTranscriptDisplaySchema.optional(),
    toolDisplay: personalDesktopToolDisplaySchema.optional(),
    activityDisplay: z
      .discriminatedUnion("kind", [
        z
          .object({
            kind: z.literal("approval_review"),
            label: z.literal("Approval activity"),
            transcript: approvalReviewTranscriptDisplaySchema
          })
          .strict(),
        z
          .object({
            kind: z.literal("approval_decision"),
            label: z.literal("Approval activity"),
            decision: approvalDecisionDisplaySchema
          })
          .strict(),
        z
          .object({
            kind: z.literal("approval_status"),
            label: z.literal("Approval activity"),
            status: z.enum([
              "request",
              "decision",
              "tool_result",
              "helper_conversation",
              "incomplete"
            ])
          })
          .strict()
      ])
      .optional(),
    metadata: z
      .object({
        parentSourceComponentId: identifierSchema.optional(),
        sourceComponentId: identifierSchema.optional(),
        sourceComponentRole: z.enum(["primary", "auxiliary"]).optional(),
        clientUserMessageId: z.uuid().optional(),
        providerTurnId: identifierSchema.optional(),
        providerItemId: identifierSchema.optional(),
        toolName: z.string().max(256).optional()
      })
      .strict()
  })
  .strict();

export const personalDesktopConversationCursorSchema = z
  .object({
    id: z.uuid(),
    sourceSequence: z.number().int().safe().nonnegative().nullable(),
    timestamp: timestampSchema
  })
  .strict();

export const personalDesktopChangeEventRefSchema = z
  .object({
    id: z.uuid(),
    projectId: identifierSchema,
    sourceTable: z.enum(["messages", "tool_events"]),
    threadId: identifierSchema
  })
  .strict();

export const personalDesktopChangeSchema = z.discriminatedUnion("type", [
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      type: z.literal("conversation_events_changed"),
      eventRefs: z.array(personalDesktopChangeEventRefSchema).min(1).max(500)
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      type: z.literal("ask_questions_changed"),
      questionIds: z.array(z.uuid()).min(1).max(500)
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      type: z.literal("notes_changed"),
      noteIds: z.array(z.uuid()).min(1).max(500)
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      type: z.literal("conversation_presentation_changed"),
      sessionIds: z.array(z.uuid()).min(1).max(500)
    })
    .strict()
]);

export const personalDesktopEventPageInputSchema = z
  .object({
    namedProjectId: z.uuid().optional(),
    folderSelection: personalFolderReferenceSchema.optional(),
    sessionId: z.uuid().optional(),
    projectId: identifierSchema,
    threadId: identifierSchema,
    limit: z.union([
      z.literal(PERSONAL_DESKTOP_INITIAL_EVENT_LIMIT),
      z.literal(PERSONAL_DESKTOP_OLDER_EVENT_LIMIT)
    ]),
    cursor: personalDesktopConversationCursorSchema.optional(),
    eventIds: z.array(z.uuid()).min(1).max(500).optional()
  })
  .strict()
  .superRefine((input, context) => {
    if (
      input.folderSelection &&
      (!input.sessionId ||
        input.namedProjectId ||
        input.projectId !== personalFolderScopeId(input.folderSelection))
    )
      context.addIssue({
        code: "custom",
        message:
          "Folder inspection requires its Folder and Conversation identity"
      });
    if (
      input.namedProjectId &&
      (!input.sessionId || input.namedProjectId !== input.projectId)
    )
      context.addIssue({
        code: "custom",
        message:
          "Named Project inspection requires its Project and Conversation identity"
      });
    if (input.cursor && input.eventIds) {
      context.addIssue({
        code: "custom",
        path: ["eventIds"],
        message: "eventIds cannot be combined with a pagination cursor"
      });
    }
    if (
      input.eventIds &&
      new Set(input.eventIds).size !== input.eventIds.length
    ) {
      context.addIssue({
        code: "custom",
        path: ["eventIds"],
        message: "eventIds must be distinct"
      });
    }
  });

export const personalDesktopSessionTitleInputSchema = z
  .object({
    sessionId: z.uuid(),
    title: z.string().trim().min(1).max(120)
  })
  .strict();

export const personalDesktopProjectCreateInputSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    requestId: z.uuid().optional()
  })
  .strict();

export const personalDesktopAskTurnSchema = z
  .object({
    id: z.uuid(),
    askThreadId: z.uuid(),
    askTurnIndex: z.number().int().safe().nonnegative(),
    query: z.string().min(1).max(32_000),
    answerMarkdown: z.string().max(1_048_576).nullable(),
    errorMessage: z.string().max(8_192).nullable(),
    status: z.enum(["pending", "answered", "error"]),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    answeredAt: timestampSchema.nullable()
  })
  .strict();

export const personalDesktopAskThreadSchema = z
  .object({
    askThreadId: z.uuid(),
    firstQuestion: z.string().min(1).max(32_000),
    latestStatus: z.enum(["pending", "answered", "error"]),
    turnCount: z.number().int().safe().positive(),
    updatedAt: timestampSchema
  })
  .strict();

export const personalDesktopAskListInputSchema = z
  .object({
    cursor: z.string().min(1).max(512).optional(),
    limit: z.literal(50)
  })
  .strict();

export const personalDesktopAskThreadInputSchema = z
  .object({ askThreadId: z.uuid() })
  .strict();

export const personalDesktopAskSubmitInputSchema = z
  .object({
    namedProjectId: z.uuid().optional(),
    folderSelection: personalFolderReferenceSchema.optional(),
    repositorySelection: personalGitContextSchema.optional(),
    askThreadId: z.uuid().optional(),
    idempotencyKey: z.string().trim().min(1).max(500),
    query: z.string().trim().min(1).max(32_000)
  })
  .strict()
  .refine(
    (input) =>
      [
        input.namedProjectId,
        input.folderSelection,
        input.repositorySelection
      ].filter(Boolean).length <= 1,
    { message: "Ask requires one explicit target" }
  );

export const personalDesktopNoteSummarySchema = z
  .object({
    noteId: z.uuid(),
    title: z.string().trim().min(1).max(80),
    titleVersion: z.number().int().safe().positive(),
    revisionId: z.uuid(),
    revision: z.number().int().safe().positive(),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    memoryEventId: z.uuid().nullable(),
    projectionState: z.enum(["pending", "available", "failed"]),
    projectionFailureCode: z.string().max(80).nullable(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    sourceSequence: z.number().int().safe().positive()
  })
  .strict();

export const personalDesktopNoteSchema = personalDesktopNoteSummarySchema
  .extend({
    body: z.string().min(1).max(32_768),
    logicalMemoryId: z.uuid(),
    event: personalDesktopConversationEventSchema.nullable()
  })
  .strict();

export const personalDesktopNoteListInputSchema = z
  .object({
    beforeSequence: z.number().int().safe().positive().optional(),
    limit: z.number().int().safe().min(1).max(50)
  })
  .strict();

export const personalDesktopNoteLoadInputSchema = z
  .object({ noteId: z.uuid() })
  .strict();

export const personalDesktopNoteCreateInputSchema = z
  .object({
    body: z.string().trim().min(1).max(32_768),
    idempotencyKey: z.string().trim().min(1).max(500)
  })
  .strict();

export const personalDesktopNoteRenameInputSchema = z
  .object({
    noteId: z.uuid(),
    expectedTitleVersion: z.number().int().safe().positive(),
    title: z.string().trim().min(1).max(80)
  })
  .strict();

export const personalDesktopNoteUpdateInputSchema = z
  .object({
    noteId: z.uuid(),
    expectedRevision: z.number().int().safe().positive(),
    body: z.string().trim().min(1).max(32_768),
    idempotencyKey: z.string().trim().min(1).max(500)
  })
  .strict();

export const personalDesktopSessionPresentationInputSchema = z
  .object({
    sessionId: z.uuid(),
    expectedVersion: z.number().int().safe().nonnegative(),
    pinned: z.boolean().optional(),
    displayMode: z.enum(["automatic", "active", "settled"]).optional(),
    snoozedUntil: timestampSchema.nullable().optional()
  })
  .strict()
  .refine(
    (input) =>
      input.pinned !== undefined ||
      input.displayMode !== undefined ||
      input.snoozedUntil !== undefined,
    { message: "At least one presentation change is required" }
  );

export const personalDesktopLocalFolderPrepareInputSchema = z
  .object({
    localProjectId: z.string().trim().min(1).max(2048)
  })
  .strict();

export const personalDesktopRequestSchema = z.discriminatedUnion("operation", [
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.conversations.recall"),
      input: personalDesktopConversationRecallInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.recall.overview"),
      input: recallActivityOverviewInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.recall.detail"),
      input: recallActivityDetailInputSchema
    })
    .strict(),
  z.strictObject({
    contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
    operation: z.literal("personal.recommendations"),
    input: z.strictObject({
      expectedScopeKey: z.string().regex(/^[0-9a-f]{64}$/u),
      request: recommendationInputSchema
    })
  }),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.recall.live"),
      input: z
        .object({
          expectedScopeKey: z.string().regex(/^[0-9a-f]{64}$/u),
          taskId: z.string().uuid().optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.recall.list"),
      input: recallActivityListInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.projects.status"),
      input: z.object({}).strict()
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.folders.local.list"),
      input: z.object({}).strict()
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.folders.local.prepare"),
      input: personalDesktopLocalFolderPrepareInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.folders.hints"),
      input: personalDesktopFolderHintInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.folders.hints.confirm"),
      input: personalDesktopFolderHintConfirmInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.projects.sync"),
      input: personalMembershipSyncCommandSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.sources.manage"),
      input: personalSourceContextCommandSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.projects.manage"),
      input: personalProjectCommandSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.projects.create"),
      input: personalDesktopProjectCreateInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.projects.named.list"),
      input: z.object({ catalogOnly: z.literal(true).optional() }).strict()
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.projects.list"),
      input: z.object({}).strict()
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.conversations.recent.list"),
      input: personalDesktopConversationRecentListInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.projects.metadata.list"),
      input: z.object({}).strict()
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.events.load_page"),
      input: personalDesktopEventPageInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.sessions.update_title"),
      input: personalDesktopSessionTitleInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.ask.threads.list"),
      input: personalDesktopAskListInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.ask.thread.load"),
      input: personalDesktopAskThreadInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.ask.submit"),
      input: personalDesktopAskSubmitInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.notes.list"),
      input: personalDesktopNoteListInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.notes.load"),
      input: personalDesktopNoteLoadInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.notes.create"),
      input: personalDesktopNoteCreateInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.notes.rename"),
      input: personalDesktopNoteRenameInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.notes.update"),
      input: personalDesktopNoteUpdateInputSchema
    })
    .strict(),
  z
    .object({
      contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION),
      operation: z.literal("personal.sessions.update_presentation"),
      input: personalDesktopSessionPresentationInputSchema
    })
    .strict()
]);

export const personalDesktopProjectsDataSchema = z
  .object({
    // Inventory pages are bounded in transport; source enumeration must not
    // silently truncate a catalog because it exceeds one graph page.
    projects: z.array(personalDesktopProjectSchema)
  })
  .strict();

export const personalDesktopConversationRecentsDataSchema = z
  .object({
    conversations: z.array(personalDesktopConversationRecentSchema).max(50),
    nextCursor: z.string().regex(/^\d+$/u).max(512).nullable()
  })
  .strict();

export const personalDesktopProjectMetadataDataSchema = z
  .object({
    projects: z.array(personalDesktopProjectMetadataSchema).max(500)
  })
  .strict();

export const personalDesktopLocalFoldersDataSchema = z
  .object({ folders: z.array(personalFolderObservationSchema) })
  .strict();

export const personalDesktopEventsDataSchema = z
  .object({
    events: z.array(personalDesktopConversationEventSchema).max(500)
  })
  .strict();

export const personalDesktopProjectCreateDataSchema = z
  .object({
    projectId: identifierSchema,
    project: personalNamedProjectSchema.optional()
  })
  .strict()
  .refine(
    ({ projectId, project }) => !project || project.projectId === projectId
  );

export const personalDesktopSessionTitleDataSchema = z
  .object({
    title: z.string().trim().min(1).max(120)
  })
  .strict();

export const personalDesktopAskThreadsDataSchema = z
  .object({
    threads: z.array(personalDesktopAskThreadSchema).max(50),
    nextCursor: z.string().max(512).nullable()
  })
  .strict();

export const personalDesktopAskThreadDataSchema = z
  .object({ turns: z.array(personalDesktopAskTurnSchema).max(10_000) })
  .strict();

export const personalDesktopAskSubmitDataSchema = z
  .object({ question: personalDesktopAskTurnSchema })
  .strict();

export const personalDesktopNotesDataSchema = z
  .object({
    notes: z.array(personalDesktopNoteSummarySchema).max(50),
    nextBeforeSequence: z.number().int().safe().positive().nullable()
  })
  .strict();

export const personalDesktopNoteDataSchema = z
  .object({ note: personalDesktopNoteSchema })
  .strict();

export const personalDesktopNoteRenameDataSchema = z
  .object({ note: personalDesktopNoteSummarySchema })
  .strict();

export const personalDesktopSessionPresentationDataSchema = z
  .object({
    presentation: personalConversationPresentationSchema
  })
  .strict();

export const personalDesktopErrorSchema = z
  .object({
    code: z.enum([
      "unsupported_operation",
      "not_ready",
      "not_found",
      "conflict",
      "request_failed",
      "invalid_response"
    ]),
    message: z.string().min(1).max(256),
    retryable: z.boolean(),
    retryAfterMs: z.number().int().min(1000).max(86_400_000).optional()
  })
  .strict();

const resultBase = {
  contractVersion: z.literal(PERSONAL_DESKTOP_CONTRACT_VERSION)
} as const;

const failedResult = <Operation extends string>(operation: Operation) =>
  z
    .object({
      ...resultBase,
      operation: z.literal(operation),
      ok: z.literal(false),
      error: personalDesktopErrorSchema
    })
    .strict();

export const personalDesktopResultSchema = z.union([
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.conversations.recall"),
      ok: z.literal(true),
      data: personalDesktopConversationRecallDataSchema
    })
    .strict(),
  failedResult("personal.conversations.recall"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.recall.overview"),
      ok: z.literal(true),
      data: recallActivityOverviewSchema
    })
    .strict(),
  failedResult("personal.recall.overview"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.recall.detail"),
      ok: z.literal(true),
      data: recallActivityDetailSchema
    })
    .strict(),
  failedResult("personal.recall.detail"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.recall.live"),
      ok: z.literal(true),
      data: liveRecallSchema
    })
    .strict(),
  failedResult("personal.recall.live"),
  z.strictObject({
    ...resultBase,
    operation: z.literal("personal.recommendations"),
    ok: z.literal(true),
    data: recommendationResultSchema
  }),
  failedResult("personal.recommendations"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.recall.list"),
      ok: z.literal(true),
      data: recallActivityPageSchema
    })
    .strict(),
  failedResult("personal.recall.list"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.projects.status"),
      ok: z.literal(true),
      data: z.object({ reconciliationPending: z.boolean() }).strict()
    })
    .strict(),
  failedResult("personal.projects.status"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.folders.local.list"),
      ok: z.literal(true),
      data: personalDesktopLocalFoldersDataSchema
    })
    .strict(),
  failedResult("personal.folders.local.list"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.folders.local.prepare"),
      ok: z.literal(true),
      data: z.object({ folder: personalFolderObservationSchema }).strict()
    })
    .strict(),
  failedResult("personal.folders.local.prepare"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.folders.hints"),
      ok: z.literal(true),
      data: personalFolderHintsDataSchema
    })
    .strict(),
  failedResult("personal.folders.hints"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.folders.hints.confirm"),
      ok: z.literal(true),
      data: personalFolderHintConfirmDataSchema
    })
    .strict(),
  failedResult("personal.folders.hints.confirm"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.projects.sync"),
      ok: z.literal(true),
      data: personalMembershipSyncCommandResultSchema
    })
    .strict(),
  failedResult("personal.projects.sync"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.sources.manage"),
      ok: z.literal(true),
      data: personalSourceContextCommandResultSchema
    })
    .strict(),
  failedResult("personal.sources.manage"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.projects.manage"),
      ok: z.literal(true),
      data: personalProjectCommandResultSchema
    })
    .strict(),
  failedResult("personal.projects.manage"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.projects.create"),
      ok: z.literal(true),
      data: personalDesktopProjectCreateDataSchema
    })
    .strict(),
  failedResult("personal.projects.create"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.projects.named.list"),
      ok: z.literal(true),
      data: personalDesktopProjectsDataSchema
    })
    .strict(),
  failedResult("personal.projects.named.list"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.projects.list"),
      ok: z.literal(true),
      data: personalDesktopProjectsDataSchema
    })
    .strict(),
  failedResult("personal.projects.list"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.conversations.recent.list"),
      ok: z.literal(true),
      data: personalDesktopConversationRecentsDataSchema
    })
    .strict(),
  failedResult("personal.conversations.recent.list"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.projects.metadata.list"),
      ok: z.literal(true),
      data: personalDesktopProjectMetadataDataSchema
    })
    .strict(),
  failedResult("personal.projects.metadata.list"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.events.load_page"),
      ok: z.literal(true),
      data: personalDesktopEventsDataSchema
    })
    .strict(),
  failedResult("personal.events.load_page"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.sessions.update_title"),
      ok: z.literal(true),
      data: personalDesktopSessionTitleDataSchema
    })
    .strict(),
  failedResult("personal.sessions.update_title"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.ask.threads.list"),
      ok: z.literal(true),
      data: personalDesktopAskThreadsDataSchema
    })
    .strict(),
  failedResult("personal.ask.threads.list"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.ask.thread.load"),
      ok: z.literal(true),
      data: personalDesktopAskThreadDataSchema
    })
    .strict(),
  failedResult("personal.ask.thread.load"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.ask.submit"),
      ok: z.literal(true),
      data: personalDesktopAskSubmitDataSchema
    })
    .strict(),
  failedResult("personal.ask.submit"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.notes.list"),
      ok: z.literal(true),
      data: personalDesktopNotesDataSchema
    })
    .strict(),
  failedResult("personal.notes.list"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.notes.load"),
      ok: z.literal(true),
      data: personalDesktopNoteDataSchema
    })
    .strict(),
  failedResult("personal.notes.load"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.notes.create"),
      ok: z.literal(true),
      data: personalDesktopNoteDataSchema
    })
    .strict(),
  failedResult("personal.notes.create"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.notes.rename"),
      ok: z.literal(true),
      data: personalDesktopNoteRenameDataSchema
    })
    .strict(),
  failedResult("personal.notes.rename"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.notes.update"),
      ok: z.literal(true),
      data: personalDesktopNoteDataSchema
    })
    .strict(),
  failedResult("personal.notes.update"),
  z
    .object({
      ...resultBase,
      operation: z.literal("personal.sessions.update_presentation"),
      ok: z.literal(true),
      data: personalDesktopSessionPresentationDataSchema
    })
    .strict(),
  failedResult("personal.sessions.update_presentation")
]);

export type PersonalDesktopProjectThread = z.infer<
  typeof personalDesktopProjectThreadSchema
>;
export type PersonalDesktopProject = z.infer<
  typeof personalDesktopProjectSchema
>;
export type PersonalDesktopConversationRecent = z.infer<
  typeof personalDesktopConversationRecentSchema
>;
export type PersonalDesktopConversationRecentListInput = z.infer<
  typeof personalDesktopConversationRecentListInputSchema
>;
export type PersonalDesktopProjectMetadata = z.infer<
  typeof personalDesktopProjectMetadataSchema
>;
export type PersonalDesktopConversationEvent = z.infer<
  typeof personalDesktopConversationEventSchema
>;
export type ApprovalReviewTranscriptSegment = z.infer<
  typeof approvalReviewTranscriptSegmentSchema
>;
export type ApprovalReviewTranscriptDisplay = z.infer<
  typeof approvalReviewTranscriptDisplaySchema
>;
export type ApprovalDecisionDisplay = z.infer<
  typeof approvalDecisionDisplaySchema
>;
export type PersonalDesktopConversationCursor = z.infer<
  typeof personalDesktopConversationCursorSchema
>;
export type PersonalDesktopChange = z.infer<typeof personalDesktopChangeSchema>;
export type PersonalDesktopEventPageInput = z.infer<
  typeof personalDesktopEventPageInputSchema
>;
export type PersonalDesktopSessionTitleInput = z.infer<
  typeof personalDesktopSessionTitleInputSchema
>;
export type PersonalDesktopAskTurn = z.infer<
  typeof personalDesktopAskTurnSchema
>;
export type PersonalDesktopAskThread = z.infer<
  typeof personalDesktopAskThreadSchema
>;
export type PersonalDesktopAskListInput = z.infer<
  typeof personalDesktopAskListInputSchema
>;
export type PersonalDesktopAskThreadInput = z.infer<
  typeof personalDesktopAskThreadInputSchema
>;
export type PersonalDesktopAskSubmitInput = z.infer<
  typeof personalDesktopAskSubmitInputSchema
>;
export type PersonalDesktopNoteSummary = z.infer<
  typeof personalDesktopNoteSummarySchema
>;
export type PersonalDesktopNote = z.infer<typeof personalDesktopNoteSchema>;
export type PersonalDesktopNoteListInput = z.infer<
  typeof personalDesktopNoteListInputSchema
>;
export type PersonalDesktopNoteLoadInput = z.infer<
  typeof personalDesktopNoteLoadInputSchema
>;
export type PersonalDesktopNoteCreateInput = z.infer<
  typeof personalDesktopNoteCreateInputSchema
>;
export type PersonalDesktopNoteRenameInput = z.infer<
  typeof personalDesktopNoteRenameInputSchema
>;
export type PersonalDesktopNoteUpdateInput = z.infer<
  typeof personalDesktopNoteUpdateInputSchema
>;
export type PersonalDesktopSessionPresentationInput = z.infer<
  typeof personalDesktopSessionPresentationInputSchema
>;
export type PersonalConversationPresentation = z.infer<
  typeof personalConversationPresentationSchema
>;
export type PersonalDesktopRequest = z.infer<
  typeof personalDesktopRequestSchema
>;
export type PersonalDesktopResult = z.infer<typeof personalDesktopResultSchema>;

export const conversationToolKindAndLabel = (
  toolName: string,
  signals: {
    command?: string;
    path?: string;
    query?: string;
    patchSource?: string;
  } = {}
): Pick<
  NonNullable<PersonalDesktopConversationEvent["toolDisplay"]>,
  "kind" | "label"
> => {
  const canonicalName =
    toolName
      .toLocaleLowerCase()
      .split(/__|[.:/]/u)
      .at(-1)
      ?.trim() ?? "";
  const explicitKinds: Record<
    string,
    Pick<
      NonNullable<PersonalDesktopConversationEvent["toolDisplay"]>,
      "kind" | "label"
    >
  > = {
    apply_patch: { kind: "file_change", label: "Changed files" },
    exec_command: { kind: "command", label: "Ran command" },
    read_file: { kind: "file_read", label: "Read file" },
    rg: { kind: "search", label: "Searched files" },
    view_image: { kind: "file_read", label: "Read file" },
    write_stdin: { kind: "command", label: "Ran command" }
  };
  const explicit = explicitKinds[canonicalName];
  if (explicit) return explicit;
  const lowerName = toolName.toLocaleLowerCase().replace(/[_-]+/gu, " ");
  if (
    signals.command ||
    /\b(exec|shell|bash|terminal|command|run)\b/u.test(lowerName)
  ) {
    return { kind: "command", label: "Ran command" };
  }
  if (
    signals.patchSource ||
    /\b(write|edit|patch|save|change|diff)\b/u.test(lowerName)
  ) {
    return { kind: "file_change", label: "Changed files" };
  }
  if (signals.path || /\b(read|open|cat|view|file)\b/u.test(lowerName)) {
    return { kind: "file_read", label: "Read file" };
  }
  if (signals.query || /\b(search|find|grep|rg|list)\b/u.test(lowerName)) {
    return { kind: "search", label: "Searched files" };
  }
  const humanized = toolName
    .replace(/[_-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return {
    kind: "tool",
    label: humanized
      ? humanized.charAt(0).toLocaleUpperCase() + humanized.slice(1)
      : "Tool call"
  };
};

export interface PersonalDesktopApi {
  recommendations?: (
    expectedScopeKey: string,
    request: RecommendationInput
  ) => Promise<RecommendationResult>;
  loadConversationRecall?: (
    input: PersonalDesktopConversationRecallInput
  ) => Promise<PersonalDesktopConversationRecallData>;
  recallActivityOverview?: (
    input: RecallActivityOverviewInput
  ) => Promise<RecallActivityOverview>;
  loadRecallActivity?: (input: {
    questionId: string;
  }) => Promise<RecallActivityDetail>;
  liveRecall?: (
    expectedScopeKey: string,
    taskId?: string
  ) => Promise<LiveRecall | { retryAfterMs: number }>;
  listRecallActivity?: (
    input: RecallActivityListInput
  ) => Promise<RecallActivityPage>;
  manageMembershipSync?: (
    input: z.infer<typeof personalMembershipSyncCommandSchema>
  ) => Promise<z.infer<typeof personalMembershipSyncCommandResultSchema>>;
  manageSourceContext?: (
    input: z.infer<typeof personalSourceContextCommandSchema>
  ) => Promise<z.infer<typeof personalSourceContextCommandResultSchema>>;
  manageProject?: (
    input: z.infer<typeof personalProjectCommandSchema>
  ) => Promise<z.infer<typeof personalProjectCommandResultSchema>>;
  createProject?: (
    input: z.infer<typeof personalDesktopProjectCreateInputSchema>
  ) => Promise<z.infer<typeof personalDesktopProjectCreateDataSchema>>;
  listProjects: () => Promise<PersonalDesktopProject[]>;
  listNamedProjects?: (options?: {
    catalogOnly?: true;
  }) => Promise<PersonalDesktopProject[]>;
  projectStatus?: () => Promise<{ reconciliationPending: boolean }>;
  folderHints?: (
    input: z.infer<typeof personalDesktopFolderHintInputSchema>
  ) => Promise<z.infer<typeof personalFolderHintsDataSchema>["hints"]>;
  confirmFolderHint?: (
    input: z.infer<typeof personalDesktopFolderHintConfirmInputSchema>
  ) => Promise<z.infer<typeof personalFolderHintConfirmDataSchema>>;
  listLocalFolders?: () => Promise<
    z.infer<typeof personalFolderObservationSchema>[]
  >;
  prepareLocalFolder?: (
    input: z.infer<typeof personalDesktopLocalFolderPrepareInputSchema>
  ) => Promise<z.infer<typeof personalFolderObservationSchema>>;
  listRecentConversations?: (
    input: PersonalDesktopConversationRecentListInput
  ) => Promise<{
    conversations: PersonalDesktopConversationRecent[];
    nextCursor: string | null;
  }>;
  listProjectMetadata?: () => Promise<PersonalDesktopProjectMetadata[]>;
  loadEventPage: (
    input: PersonalDesktopEventPageInput
  ) => Promise<PersonalDesktopConversationEvent[]>;
  updateSessionTitle: (
    input: PersonalDesktopSessionTitleInput
  ) => Promise<{ title: string }>;
  listAskThreads?: (input: PersonalDesktopAskListInput) => Promise<{
    threads: PersonalDesktopAskThread[];
    nextCursor: string | null;
  }>;
  loadAskThread?: (
    input: PersonalDesktopAskThreadInput
  ) => Promise<PersonalDesktopAskTurn[]>;
  submitAsk?: (
    input: PersonalDesktopAskSubmitInput
  ) => Promise<PersonalDesktopAskTurn>;
  listNotes?: (input: PersonalDesktopNoteListInput) => Promise<{
    notes: PersonalDesktopNoteSummary[];
    nextBeforeSequence: number | null;
  }>;
  loadNote?: (
    input: PersonalDesktopNoteLoadInput
  ) => Promise<PersonalDesktopNote>;
  createNote?: (
    input: PersonalDesktopNoteCreateInput
  ) => Promise<PersonalDesktopNote>;
  renameNote?: (
    input: PersonalDesktopNoteRenameInput
  ) => Promise<PersonalDesktopNoteSummary>;
  updateNote?: (
    input: PersonalDesktopNoteUpdateInput
  ) => Promise<PersonalDesktopNote>;
  updateSessionPresentation: (
    input: PersonalDesktopSessionPresentationInput
  ) => Promise<{ presentation: PersonalConversationPresentation }>;
  subscribe: (listener: (change: PersonalDesktopChange) => void) => () => void;
}
