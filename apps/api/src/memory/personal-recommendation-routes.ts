import type { FastifyInstance } from "fastify";
import {
  readRecommendationPilot,
  recommendationIndexKey,
  type DbPool
} from "@koed-labs/db";
import {
  recommendationInputSchema,
  recommendationResultSchema
} from "@koed-labs/shared";
import type { ApiRouteContext } from "../server/context.js";

// No route for enrolment, arbitrary source lookups or dispatch. The worker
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
          parsed.success && parsed.data.action === "feedback"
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
      const parsed = recommendationInputSchema.safeParse(request.body);
      if (!parsed.success)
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
