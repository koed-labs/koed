import { isLocalRuntimeRequest } from "./local-runtime-authorization.js";
import {
  floatingKinActivitySchema,
  floatingKinEvidenceRequestSchema,
  floatingKinEvidenceSchema,
  floatingKinPreviewRequestSchema,
  floatingKinPreviewSchema
} from "@koed-labs/shared";
import type { FastifyInstance } from "fastify";
import type { ApiRouteContext } from "../server/context.js";

export const registerFloatingKinRoutes = (
  app: FastifyInstance,
  context: ApiRouteContext
) => {
  const options = { preHandler: context.rateLimit.memoryRead };
  app.get(
    "/v1/memory/floating-kin/activity",
    options,
    async (request, reply) => {
      const user = await context.auth.authenticateApiToken(request);
      if (
        context.auth.authenticatedCredentialKind(request) !== "api_token" ||
        !(await isLocalRuntimeRequest(request, context))
      )
        return reply
          .code(403)
          .send({ error: "Local AI Runtime and Personal API Token required" });
      reply.header("cache-control", "no-store");
      return floatingKinActivitySchema.parse(
        await context
          .requireRepository()
          .getFloatingKinActivity({ userId: user.id })
      );
    }
  );
  app.post(
    "/v1/memory/floating-kin/preview",
    options,
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const user = await context.auth.authenticateApiToken(request);
      if (
        context.auth.authenticatedCredentialKind(request) !== "api_token" ||
        !(await isLocalRuntimeRequest(request, context))
      )
        return reply
          .code(403)
          .send({ error: "Local AI Runtime and Personal API Token required" });
      const input = floatingKinPreviewRequestSchema.parse(request.body);
      return floatingKinPreviewSchema.parse(
        await context
          .requireRepository()
          .getFloatingKinPreview({ userId: user.id }, input)
      );
    }
  );
  app.post(
    "/v1/memory/floating-kin/evidence",
    options,
    async (request, reply) => {
      const user = await context.auth.authenticateApiToken(request);
      if (
        context.auth.authenticatedCredentialKind(request) !== "api_token" ||
        !(await isLocalRuntimeRequest(request, context))
      )
        return reply
          .code(403)
          .send({ error: "Local AI Runtime and Personal API Token required" });
      const input = floatingKinEvidenceRequestSchema.parse(request.body);
      reply.header("cache-control", "no-store");
      return floatingKinEvidenceSchema.parse(
        await context
          .requireRepository()
          .getFloatingKinEvidence({ userId: user.id }, input)
      );
    }
  );
};
