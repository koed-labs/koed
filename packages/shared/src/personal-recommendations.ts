import { z } from "zod";

const opaque = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const decision = z.enum(["new", "saved", "hidden"]);
const project = { projectId: z.uuid() };
const reviewed = { ...project, id: opaque, version: opaque };
export const recommendationReviewPolicy = {
  model: "gpt-6-luna",
  effort: "medium",
  maxCalls: 5,
  tokens: 40000,
  reservation: 20000,
  maxExamples: 10
} as const;
const confirmation = { ...project, fence: opaque, expiresAt: z.iso.datetime() };
export const confirmRecommendationSchema = z.strictObject({
  ...confirmation,
  action: z.literal("review")
});
export const recommendationInputSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...project, action: z.literal("status") }),
  z.strictObject({ ...project, action: z.literal("feed") }),
  z.strictObject({ ...project, action: z.literal("previewReview") }),
  confirmRecommendationSchema,
  z.strictObject({ ...reviewed, action: z.literal("evidence") }),
  z.strictObject({
    ...reviewed,
    action: z.literal("feedback"),
    decision,
    requestId: z.uuid()
  })
]);
export type RecommendationInput = z.infer<typeof recommendationInputSchema>;

const card = z.strictObject({
  id: opaque,
  version: opaque,
  title: z.string().min(1).max(80),
  proposal: z.string().min(1).max(400),
  conversations: z.int().positive(),
  dates: z.int().positive(),
  wordings: z.int().positive(),
  requests: z.int().positive(),
  latest: z.iso.datetime(),
  reviewed: z.literal(true).optional(),
  decision
});
export type RecommendationCard = z.infer<typeof card>;
const example = z.strictObject({ sessionId: z.uuid(), at: z.iso.datetime() });
const scope = { ...project, ownerUserId: z.uuid() };
export const reviewPreviewSchema = z.strictObject({
  ...scope,
  ...confirmation,
  state: z.literal("preview"),
  groups: z.array(z.string().max(80)).max(10),
  requests: z.int().nonnegative().max(100),
  cached: z.int().nonnegative(),
  estimatedInput: z.int().nonnegative(),
  callsLeft: z.int().nonnegative(),
  tokensLeft: z.int().nonnegative(),
  reason: z.enum(["ready", "empty", "budget", "pending", "unknown", "oversize"])
});
export const reviewReceiptSchema = z.strictObject({
  ...scope,
  state: z.literal("receipt"),
  tokens: z.int().nonnegative().nullable(),
  accepted: z.boolean()
});
export const recommendationResultSchema = z.discriminatedUnion("state", [
  reviewPreviewSchema,
  reviewReceiptSchema,
  z.strictObject({
    ...scope,
    state: z.enum(["off", "paused", "pending", "partial", "stale", "available"])
  }),
  z.strictObject({
    ...scope,
    state: z.literal("ready"),
    cards: z.array(card).max(10)
  }),
  z.strictObject({
    ...scope,
    state: z.literal("evidence"),
    id: opaque,
    version: opaque,
    examples: z.array(example).min(1).max(3)
  })
]);
export type RecommendationResult = z.infer<typeof recommendationResultSchema>;

// Only the authenticated Local AI Runtime exchanges these payloads with
// the API. Never include a packet or a model response in Desktop IPC.
const vote = z.enum(["support", "oppose", "abstain"]);
export const reviewVotesSchema = z.array(vote).min(1).max(100);
export const runtimeReviewInputSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...confirmation, action: z.literal("claim") }),
  z.strictObject({
    ...confirmation,
    action: z.literal("settle"),
    tokens: z.int().positive().nullable(),
    votes: reviewVotesSchema.nullable()
  })
]);
export type RuntimeReviewInput = z.infer<typeof runtimeReviewInputSchema>;
export const reviewPacketSchema = z.strictObject({
  ...scope,
  state: z.literal("packet"),
  fence: opaque,
  prompt: z.string().min(1).max(32000),
  count: z.int().positive().max(100)
});
export type ReviewPacket = z.infer<typeof reviewPacketSchema>;
