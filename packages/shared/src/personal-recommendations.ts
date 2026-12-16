import { z } from "zod";

const opaque = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const decision = z.enum(["new", "saved", "hidden"]);
const project = { projectId: z.uuid() };
const reviewed = { ...project, id: opaque, version: opaque };
export const recommendationInputSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...project, action: z.literal("status") }),
  z.strictObject({ ...project, action: z.literal("feed") }),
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
  decision
});
export type RecommendationCard = z.infer<typeof card>;
const example = z.strictObject({ sessionId: z.uuid(), at: z.iso.datetime() });
const scope = { ...project, ownerUserId: z.uuid() };
export const recommendationResultSchema = z.discriminatedUnion("state", [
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
