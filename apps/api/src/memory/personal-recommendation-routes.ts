import { isLocalRuntimeRequest } from "./local-runtime-authorization.js";
import type { FastifyInstance } from "fastify";
import {
  readRecommendationPilot,
  recommendationIndexKey,
  type DbPool
} from "@koed-labs/db";
import {
  runtimeReviewInputSchema,
  reviewPacketSchema,
  recommendationInputSchema,
  recommendationResultSchema
} from "@koed-labs/shared";
import type { ApiRouteContext } from "../server/context.js";

// Only the authenticated Local AI Runtime can claim or settle work. The worker
// must already have enrolled the authenticated owner and this named Project.
export function registerPersonalRecommendationRoutes(
  app: FastifyInstance,
  context: Pick<
    ApiRouteContext,
    "config" | "auth" | "rateLimit" | "encryption"
  >,
  pool: DbPool | null,
  key: string | undefined
) {
  const provider = context.encryption.envelopeEncryptionProvider;
  if (
    !pool ||
    !key ||
    !provider ||
    context.config.deploymentProfile !== "local_personal"
  )
    return;
  const indexKey = recommendationIndexKey(key);
  app.post(
    "/v1/personal/recommendations",
    {
      bodyLimit: 2048,
      preHandler: async (request, reply) => {
        const parsed = recommendationInputSchema.safeParse(request.body);
        const limit =
          !parsed.success || parsed.data.action === "feedback"
            ? context.rateLimit.memoryWrite
            : context.rateLimit.memoryRead;
        await limit(request, reply);
      }
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const user = await context.auth.resolveApiTokenUser(request);
      const bearer = request.headers.authorization
        ?.trim()
        .match(/^Bearer +(.+)$/i)?.[1];
      if (!user || !bearer)
        return reply.code(401).send({ error: "Authentication required" });
      const runtime = runtimeReviewInputSchema.safeParse(request.body);
      if (runtime.success) {
        if (!(await isLocalRuntimeRequest(request, context)))
          return reply.code(403).send({ error: "Local AI Runtime required" });
        try {
          const result = await readRecommendationPilot(
            pool,
            {
              ownerUserId: user.id,
              tokenHash: context.auth.hashSecret(bearer),
              provider,
              indexKey
            },
            runtime.data
          );
          return result.state === "packet"
            ? reviewPacketSchema.parse(result)
            : recommendationResultSchema.parse(result);
        } catch {
          return reply.code(503).send({ error: "Review unavailable" });
        }
      }
      const parsed = recommendationInputSchema.safeParse(request.body);
      if (!parsed.success || parsed.data.action === "review")
        return reply.code(400).send({ error: "Invalid recommendation action" });
      try {
        const data = await readRecommendationPilot(
          pool,
          {
            ownerUserId: user.id,
            tokenHash: context.auth.hashSecret(bearer),
            provider,
            indexKey
          },
          parsed.data
        );
        return recommendationResultSchema.parse(data);
      } catch {
        // Driver exceptions may contain credentials, source references or query data.
        return reply.code(503).send({ error: "Recommendations unavailable" });
      }
    }
  );
}
