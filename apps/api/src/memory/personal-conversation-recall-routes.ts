import {
  personalDesktopConversationRecallDataSchema,
  personalDesktopConversationRecallInputSchema
} from "@koed-labs/shared/personal-desktop";
import type { FastifyInstance } from "fastify";
import type { ApiRouteContext } from "../server/context.js";

export const registerPersonalConversationRecallRoutes = (
  app: FastifyInstance,
  context: ApiRouteContext
) => {
  app.post(
    "/v1/personal/conversations/recall",
    { preHandler: context.rateLimit.memoryRead },
    async (request, reply) => {
      const user = await context.auth.authenticateApiToken(request);
      if (context.auth.authenticatedCredentialKind(request) !== "api_token") {
        return reply.code(403).send({ error: "Personal API Token required" });
      }
      const input = personalDesktopConversationRecallInputSchema.parse(
        request.body
      );
      reply.header("cache-control", "no-store");
      return personalDesktopConversationRecallDataSchema.parse(
        await context
          .requireRepository()
          .getConversationRecall({ userId: user.id }, input)
      );
    }
  );
};
