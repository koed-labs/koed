import { createHash } from "node:crypto";
import { z } from "zod";
import { personalProjectRecallResolutionSchema } from "@koed-labs/shared";
import type { BenchmarkNativeConversationReference } from "./bridge.js";
import type {
  ProductApiHandle,
  ProductApiJson,
  ProductApiRequest
} from "./product-api-process.js";

const nativeReference = z
  .object({
    externalSessionId: z.uuid(),
    sourceRuntime: z.literal("codex-cli")
  })
  .strict();
const sessionResponse = z.object({
  session: z.object({
    id: z.uuid(),
    ownerUserId: z.string().min(1),
    visibility: z.literal("personal"),
    externalSessionId: z.string().nullable(),
    sourceRuntime: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()).default({})
  })
});
const projectResponse = z.object({
  project: z.object({
    projectId: z.uuid(),
    version: z.number().int().positive()
  })
});
const nativeGrouping = z.object({
  relation: z.literal("synthetic_replay_grouping"),
  historicalSourceFolderClaimed: z.literal(false),
  cloneId: z.string(),
  canonicalProjectId: z.uuid(),
  nativeConversationId: z.uuid()
});

export interface ReplayNativeConversationOptions {
  api: Pick<ProductApiHandle, "request">;
  authorization: string;
  ownerUserId: string;
  canonicalProjectId: string;
  projectId: string;
  projectCwd: string;
  cloneId: string;
  historicalSessionIds: readonly string[];
  otherProtectedSessionIds?: readonly string[];
  expectedHistoricalSessionCount?: number;
}

const httpStatus = (error: unknown, status: number): boolean =>
  error instanceof Error &&
  error.message === `Koed API returned HTTP ${status}`;

/** Host-owned replay plumbing. Neither native identity nor Project authority is
 * taken from tool arguments, and no captured source is rewritten or adopted.
 */
export const createReplayNativeConversationRegistrar = (
  options: ReplayNativeConversationOptions
) => {
  const projectId = z.uuid().parse(options.canonicalProjectId);
  const historicalIds = new Set(
    options.historicalSessionIds.map((id) => z.uuid().parse(id).toLowerCase())
  );
  if (
    options.expectedHistoricalSessionCount !== undefined &&
    historicalIds.size !== options.expectedHistoricalSessionCount
  )
    throw new Error(
      "Native replay registration does not protect every frozen Conversation"
    );
  const protectedIds = new Set([
    ...historicalIds,
    ...(options.otherProtectedSessionIds ?? []).map((id) =>
      z.uuid().parse(id).toLowerCase()
    )
  ]);
  const nativeIds = new Set<string>();
  const registrations = new Map<
    string,
    Promise<BenchmarkNativeConversationReference>
  >();
  let initialization: Promise<void> | undefined;
  let membershipTail = Promise.resolve();
  const request = (
    method: ProductApiRequest["method"],
    path: string,
    body?: ProductApiJson
  ) =>
    options.api.request({
      method,
      path,
      headers: { authorization: options.authorization },
      ...(body === undefined ? {} : { body })
    });
  const initialize = () =>
    (initialization ??= (async () => {
      const access = z
        .object({ user: z.object({ id: z.string().min(1) }) })
        .parse(await request("GET", "/v1/access/check"));
      if (access.user.id !== options.ownerUserId)
        throw new Error("Native replay API belongs to another User");
      for (const id of protectedIds) {
        const { session } = sessionResponse.parse(
          await request("GET", `/v1/sessions/${id}`)
        );
        if (session.id !== id || session.ownerUserId !== options.ownerUserId)
          throw new Error(
            "Native replay protected Conversation identity changed"
          );
        if (session.externalSessionId)
          nativeIds.add(session.externalSessionId.toLowerCase());
      }
    })());

  return (
    raw: BenchmarkNativeConversationReference
  ): Promise<BenchmarkNativeConversationReference> => {
    const reference = nativeReference.parse(raw);
    const existing = registrations.get(reference.externalSessionId);
    if (existing) return existing;
    const registration = (async () => {
      await initialize();
      if (
        protectedIds.has(reference.externalSessionId.toLowerCase()) ||
        nativeIds.has(reference.externalSessionId.toLowerCase())
      )
        throw new Error(
          "Native replay cannot reuse a captured source Conversation"
        );
      const bindingKey = createHash("sha256")
        .update(JSON.stringify([options.cloneId, reference]))
        .digest("hex");
      const { session } = sessionResponse.parse(
        await request("POST", "/v1/sessions", {
          projectId: options.projectId,
          cwd: options.projectCwd,
          externalSessionId: reference.externalSessionId,
          createOnly: true,
          sourceRuntime: reference.sourceRuntime,
          captureMethod: "api",
          idempotencyKey: `experience-replay-native:${bindingKey}`,
          sourceHash: `sha256:${bindingKey}`,
          metadata: {
            sourceKind: "benchmark_replay_native_caller",
            benchmarkContextMapping: {
              relation: "synthetic_replay_grouping",
              historicalSourceFolderClaimed: false,
              cloneId: options.cloneId,
              canonicalProjectId: projectId,
              nativeConversationId: reference.externalSessionId
            }
          }
        }).catch((error: unknown) => {
          throw new Error(
            "Native replay cannot adopt an existing or unavailable Conversation",
            { cause: error }
          );
        })
      );
      const grouping = nativeGrouping.safeParse(
        session.metadata.benchmarkContextMapping
      );
      if (
        protectedIds.has(session.id) ||
        session.ownerUserId !== options.ownerUserId ||
        session.externalSessionId !== reference.externalSessionId ||
        session.sourceRuntime !== reference.sourceRuntime ||
        session.metadata.sourceKind !== "benchmark_replay_native_caller" ||
        !grouping.success ||
        grouping.data.cloneId !== options.cloneId ||
        grouping.data.canonicalProjectId !== projectId ||
        grouping.data.nativeConversationId !== reference.externalSessionId
      )
        throw new Error("Native replay admitted a different Conversation");
      const membership = membershipTail.then(async () => {
        for (let attempt = 0; attempt < 3; attempt++) {
          const { project } = projectResponse.parse(
            await request(
              "GET",
              `/v1/personal/projects/${projectId}/memberships`
            )
          );
          if (project.projectId !== projectId)
            throw new Error("Native replay Project identity changed");
          try {
            await request(
              "POST",
              `/v1/personal/projects/${projectId}/memberships`,
              { sessionId: session.id, expectedVersion: project.version }
            );
            return;
          } catch (membershipError) {
            if (attempt === 2 || !httpStatus(membershipError, 409))
              throw membershipError;
          }
        }
      });
      membershipTail = membership.then(
        () => undefined,
        () => undefined
      );
      await membership;
      const resolved = personalProjectRecallResolutionSchema.parse(
        await request("POST", "/v1/personal/projects/resolve-recall", reference)
      );
      if (
        resolved.sessionId !== session.id ||
        resolved.target.callerSessionId !== session.id ||
        resolved.target.projects.length !== 1 ||
        resolved.target.projects[0]?.ownerUserId !== options.ownerUserId ||
        resolved.target.projects[0]?.projectId !== projectId
      )
        throw new Error(
          "Native replay Conversation resolved outside its fixed Project"
        );
      return reference;
    })();
    // Retain failures too: an ambiguous admission must not be retried as a
    // different Conversation or silently adopt a partially admitted identity.
    registrations.set(reference.externalSessionId, registration);
    return registration;
  };
};
