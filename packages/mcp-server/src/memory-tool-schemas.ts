import { isConversationDirectory } from "./conversation-directory.js";
import {
  repositoryIdentitySchema,
  personalProjectReferenceSchema,
  personalFolderReferenceSchema,
  personalProjectNativeRecallSourceSchema,
  CURATED_MEMORY_REVIEW_MAX_EVIDENCE,
  type PersonalSelectionSnapshot
} from "@koed-labs/shared";
import { z } from "zod";
import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { memoryAnswerRetrievalHintsSchema } from "./memory-answer-request.js";
import { MEMORY_ANSWER_DELIVERY_MODES } from "../integrations/pi/memory-answer-delivery-policy.mjs";

export const searchDomainSchema = z.enum(["global", "project", "session"]);
export const memoryAnswerResponseDetailSchema = z.enum([
  "answer_only",
  "with_citations",
  "with_evidence"
]);
export const uuidSchema = z.string().uuid().toLowerCase();

export const memoryWorkspacesInputSchema = z
  .object({
    team_backend_id: z.string().trim().min(1).max(160).optional()
  })
  .strict();

export const memoryAccessCheckInputSchema = z.object({
  include_notes: z.boolean().optional().default(true),
  include_lcm_pending_count: z.boolean().optional().default(true)
});

export const memoryAnswerInputSchema = z
  .object({
    query: z.string().trim().min(1).max(32_000),
    retrieval_hints: memoryAnswerRetrievalHintsSchema,
    response_detail: memoryAnswerResponseDetailSchema.default("answer_only"),
    search_domain: searchDomainSchema
      .default("project")
      .describe(
        "Use search_domain=project for the union of Personal Projects containing the current Conversation, global for all Personal Memory, or session for a known Conversation. Project recall requires a current Conversation binding and never falls back to a repository or Global."
      ),
    project_id: z.string().trim().min(1).max(4096).optional(),
    repository_context: repositoryIdentitySchema.nullable().optional(),
    session_id: uuidSchema.optional(),
    team_workspace_id: uuidSchema.optional(),
    team_backend_id: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .optional()
      .describe(
        "Backend id from memory_workspaces. Use with team_workspace_id to select Team Memory."
      ),
    recent_days: z.number().int().positive().max(36500).optional(),
    source_after: z.string().datetime().optional(),
    source_before: z.string().datetime().optional(),
    limit: z.number().int().positive().max(50).default(10),
    include_evidence: z.boolean().default(false)
  })
  .strict()
  .refine(
    (input) =>
      input.search_domain !== "project" ||
      input.repository_context === undefined ||
      (input.repository_context !== null &&
        input.repository_context.kind !== "unresolved"),
    "Project recall requires a resolved repository context"
  )
  .refine(
    (input) =>
      input.team_backend_id === undefined ||
      input.team_workspace_id !== undefined,
    "team_workspace_id is required with team_backend_id"
  )
  .refine(
    (input) =>
      input.recent_days === undefined || input.source_after === undefined,
    "recent_days and source_after cannot be combined"
  )
  .refine(
    (input) =>
      input.search_domain !== "session" || input.session_id !== undefined,
    "session_id is required for session search"
  );

// Public targets are normalized before acceptance; durable workers consume only
// the pinned execution schema above. Keep defaults out of selector validation.
export const memoryAnswerRequestSchema = z
  .object({
    ...memoryAnswerInputSchema.shape,
    search_domain: searchDomainSchema.optional(),
    recall_target: z
      .union([
        z
          .object({
            kind: z.literal("project"),
            project: personalProjectReferenceSchema
          })
          .strict(),
        z
          .object({
            kind: z.literal("folder"),
            folder: personalFolderReferenceSchema
          })
          .strict()
      ])
      .optional()
      .describe(
        "Explicit Personal Project or exact Folder target. Use it by itself to select the recall scope."
      )
  })
  .strict()
  .superRefine(({ recall_target, ...input }, ctx) => {
    if (recall_target) return;
    // Adapter extensions (delivery mode and caller cwd) are transport metadata.
    const execution = Object.fromEntries(
      Object.entries(input).filter(([key]) =>
        Object.hasOwn(memoryAnswerInputSchema.shape, key)
      )
    );
    if (
      (input.search_domain === undefined ||
        input.search_domain === "project") &&
      input.project_id === undefined &&
      input.team_workspace_id === undefined &&
      input.team_backend_id === undefined
    ) {
      delete execution.repository_context;
      if (input.session_id !== undefined)
        ctx.addIssue({
          code: "custom",
          path: ["session_id"],
          message:
            "Implicit Project recall cannot contain session_id; use search_domain=session"
        });
    }
    const result = memoryAnswerInputSchema.safeParse(execution);
    if (!result.success)
      for (const issue of result.error.issues)
        ctx.addIssue({
          code: "custom",
          path: issue.path,
          message: issue.message
        });
  })
  .refine(
    (input) =>
      !input.recall_target ||
      (input.search_domain === undefined &&
        input.project_id === undefined &&
        input.session_id === undefined &&
        input.team_workspace_id === undefined &&
        input.team_backend_id === undefined),
    "Personal recall_target cannot be combined with legacy selectors or Team routing"
  );

export const parseMemoryAnswerRequest = (raw: unknown) => {
  const request = memoryAnswerRequestSchema.parse(raw);
  if (request.recall_target) return request;
  const { recall_target: _target, ...input } = request;
  void _target;
  return memoryAnswerInputSchema.parse(input);
};

/** A Personal Project or Folder selection recalls without a repository. */
export const isNonRepositorySelection = (
  selection: PersonalSelectionSnapshot | undefined
): boolean =>
  selection?.version === 1 &&
  (selection.target.kind === "projects" ||
    selection.target.kind === "project" ||
    selection.target.kind === "folder");

/**
 * The pinned input of a selection without a repository records that as an
 * explicit null. Acceptance, routing and execution read the input through this
 * parser so they agree on that shape.
 */
export const parsePinnedMemoryAnswerInput = (
  raw: unknown,
  selection: PersonalSelectionSnapshot | undefined
): z.infer<typeof memoryAnswerInputSchema> => {
  if (!isNonRepositorySelection(selection))
    return memoryAnswerInputSchema.parse(raw);
  return {
    ...memoryAnswerInputSchema.parse({
      ...z.record(z.string(), z.unknown()).parse(raw),
      repository_context: undefined
    }),
    repository_context: null
  };
};

export const memoryAnswerAdapterInputSchema =
  memoryAnswerRequestSchema.safeExtend({
    conversation_id: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Native Conversation ID supplied by the AI Client integration."
      ),
    conversation_source: personalProjectNativeRecallSourceSchema
      .optional()
      .describe(
        "Native Conversation source supplied by the AI Client integration."
      ),
    conversation_cwd: z
      .string()
      .min(1)
      .max(4096)
      .refine(isConversationDirectory, {
        message: "conversation_cwd must be an absolute conversation directory"
      })
      .nullable()
      .optional()
      .describe(
        "Current conversation directory, supplied automatically by the client integration. Overrides the MCP process directory, without changing an explicit Project target."
      ),
    delivery_mode: z
      .enum(MEMORY_ANSWER_DELIVERY_MODES)
      .optional()
      .describe(
        "Use non-blocking by default. Set delivery_mode=non_blocking for those memory_answer calls. Blocking is an option only when you absolutely cannot start any work until you have checked for relevant memory."
      )
  });

// The preview grant covers the calling Conversation's Personal Projects.
// Keep new selectors out until their permission and binding rules are tested.
const fields = memoryAnswerAdapterInputSchema.shape;
const grokProjectQuery = z.strictObject({
  query: fields.query,
  retrieval_hints: fields.retrieval_hints,
  search_domain: z.literal("project").optional(),
  response_detail: fields.response_detail,
  delivery_mode: fields.delivery_mode,
  recent_days: fields.recent_days,
  source_after: fields.source_after,
  source_before: fields.source_before,
  limit: fields.limit,
  include_evidence: fields.include_evidence
});
const grokWireQuery = grokProjectQuery.extend({ bind_call: z.uuid() });

export const memoryAnswerMcpSchema = (
  advertiseTeamRecall: boolean,
  grok?: {
    installation: "cli" | "desktop";
    consume: (input: Record<string, unknown>) => Record<string, unknown> | null;
  }
): StandardSchemaWithJSON => {
  const adapterSchema = memoryAnswerAdapterInputSchema;
  const publicSchema = grok
    ? grok.installation === "desktop"
      ? grokProjectQuery.extend({
          bind_call: z
            .literal("current")
            .describe(
              "Use current. Grok Build binds this call to the active Conversation."
            )
        })
      : grokProjectQuery
    : z.strictObject({
        ...Object.fromEntries(
          Object.entries(adapterSchema.shape).filter(
            ([field]) =>
              field !== "conversation_id" &&
              field !== "conversation_source" &&
              field !== "conversation_cwd" &&
              (advertiseTeamRecall ||
                (field !== "team_workspace_id" && field !== "team_backend_id"))
          )
        )
      });
  // Bind the original arguments before parsing defaults or transforming text.
  const validated = grok
    ? z.preprocess((value) => {
        const input = z.record(z.string(), z.unknown()).safeParse(value);
        if (!input.success || !grokWireQuery.safeParse(input.data).success)
          return null;
        return grok.consume(input.data);
      }, adapterSchema)
    : adapterSchema.refine(
        (value) =>
          value.conversation_source !== "grok-build-cli" &&
          value.conversation_source !== "grok-build-desktop",
        "Grok Build requires a verified call"
      );
  // Keep validating the wire request, including Capture Hook context and
  // Team selectors from older clients, against the full adapter schema.
  return {
    "~standard": {
      ...validated["~standard"],
      jsonSchema: publicSchema["~standard"].jsonSchema
    }
  };
};

export const memoryIntakeProposeInputSchema = z
  .object({
    proposed_claim: z.string().trim().min(1).max(4000),
    proposed_topic: z.string().trim().min(1).max(500).optional(),
    rationale: z.string().trim().max(4000).optional(),
    tags: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
    sensitivity_hint: z
      .enum(["normal", "sensitive", "review_required"])
      .default("normal"),
    expires_at: z.string().datetime({ offset: true }).optional(),
    evidence_conversation_item_ids: z
      .array(uuidSchema)
      .max(CURATED_MEMORY_REVIEW_MAX_EVIDENCE)
      .default([]),
    evidence_memory_event_ids: z
      .array(uuidSchema)
      .max(CURATED_MEMORY_REVIEW_MAX_EVIDENCE)
      .default([]),
    evidence_exact_quote: z.string().trim().min(1).max(16_000).optional(),
    operation: z
      .enum(["store", "merge", "supersede", "conflict"])
      .default("store"),
    target_assertion_id: uuidSchema.optional(),
    source_project_id: z.string().trim().min(1).max(4096).optional(),
    source_session_id: uuidSchema.optional()
  })
  .strict()
  .refine(
    (input) =>
      input.evidence_conversation_item_ids.length +
        input.evidence_memory_event_ids.length <=
      CURATED_MEMORY_REVIEW_MAX_EVIDENCE,
    `At most ${CURATED_MEMORY_REVIEW_MAX_EVIDENCE} total evidence sources are allowed`
  );

export const memorySearchInputSchema = z
  .object({
    query: z.string().trim().min(1).max(32_000),
    search_domain: searchDomainSchema.default("project"),
    project_id: z.string().trim().min(1).max(4096).optional(),
    repository_context: repositoryIdentitySchema.nullable().optional(),
    session_id: uuidSchema.optional(),
    recent_days: z.number().int().positive().max(36500).optional(),
    source_after: z.string().datetime().optional(),
    source_before: z.string().datetime().optional(),
    limit: z.number().int().positive().max(50).default(10)
  })
  .strict();

export const memoryExpandInputSchema = z
  .object({
    nodeId: uuidSchema,
    search_domain: searchDomainSchema.default("project"),
    project_id: z.string().trim().min(1).max(4096).optional(),
    repository_context: repositoryIdentitySchema.nullable().optional(),
    session_id: uuidSchema.optional(),
    recent_days: z.number().int().positive().max(36500).optional(),
    source_after: z.string().datetime().optional(),
    source_before: z.string().datetime().optional()
  })
  .strict();

export type MemoryAnswerToolInput = z.infer<typeof memoryAnswerInputSchema>;
export type MemoryIntakeProposeToolInput = z.infer<
  typeof memoryIntakeProposeInputSchema
>;
