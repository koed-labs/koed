import { z } from "zod";
import {
  repositoryIdentitySchema,
  personalSelectionSnapshotSchema,
  memoryRetrievalExactHintsSchema
} from "@koed-labs/shared";
import { queryBooleanSchema } from "./common-schemas.js";
import {
  retrievalScopeSchema,
  searchDomainSchema
} from "./retrieval-schemas.js";

export const searchMemorySchema = z
  .object({
    query: z.string().min(1),
    retrieval_scope: retrievalScopeSchema.default("personal"),
    search_domain: searchDomainSchema.default("global"),
    session_id: z.string().uuid().optional(),
    project_id: z.string().min(1).optional(),
    repository_context: repositoryIdentitySchema.nullable().optional(),
    personal_selection: personalSelectionSnapshotSchema.optional(),
    recall_target: z.never().optional(),
    personalSelection: z.never().optional(),
    max_search_passes: z.union([z.literal(1), z.literal(2)]).optional(),
    team_workspace_id: z.string().uuid().optional(),
    authorization_boundary: z.string().min(1).max(32768).optional(),
    exact_hints: memoryRetrievalExactHintsSchema.optional(),
    limit: z.coerce.number().int().positive().max(50).default(10),
    recent_days: z.coerce.number().int().positive().max(36500).optional(),
    source_after: z.coerce.date().optional(),
    source_before: z.coerce.date().optional(),
    retrieval_stage: z
      .enum([
        "score_scan",
        "rollup_search",
        "scoped_leaf_search",
        "leaf_search",
        "curated_memory_search",
        "fresh_pending_search",
        "raw_fallback_search"
      ])
      .optional(),
    project_stage_budget: z.number().int().min(1).max(6).optional(),
    parent_node_ids: z.array(z.string().uuid()).max(20).optional(),
    strict_limit: queryBooleanSchema.optional(),
    include_event_context: z.boolean().optional()
  })
  .superRefine((input, context) => {
    if (
      input.project_stage_budget !== undefined &&
      (input.team_workspace_id ||
        input.search_domain !== "project" ||
        input.retrieval_stage !== "score_scan" ||
        input.recent_days !== undefined ||
        input.parent_node_ids?.length ||
        input.limit > 10)
    ) {
      context.addIssue({
        code: "custom",
        path: ["project_stage_budget"],
        message:
          "Stage reuse requires Personal Project score scan with a limit of ten or less and no rolling time window or parent IDs"
      });
    }
    if (input.personal_selection && input.team_workspace_id)
      context.addIssue({
        code: "custom",
        path: ["personal_selection"],
        message: "Personal selection cannot be used for Team recall"
      });
    if (input.authorization_boundary && !input.team_workspace_id) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["authorization_boundary"],
        message: "authorization_boundary requires team_workspace_id"
      });
    }
    if (input.search_domain === "session" && !input.session_id) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["session_id"],
        message: "session_id is required when search_domain is session"
      });
    }
    if (
      input.search_domain === "project" &&
      !input.project_id &&
      !(
        input.personal_selection?.version === 1 &&
        input.personal_selection.target.kind === "projects"
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["project_id"],
        message: "project_id is required when search_domain is project"
      });
    }
    if (
      input.recent_days !== undefined &&
      (input.source_after !== undefined || input.source_before !== undefined)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recent_days"],
        message:
          "recent_days cannot be combined with explicit source_after/source_before bounds"
      });
    }
    if (
      input.source_after !== undefined &&
      input.source_before !== undefined &&
      input.source_after.getTime() >= input.source_before.getTime()
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["source_after"],
        message: "source_after must be earlier than source_before"
      });
    }
  });
