import { personalProjectNativeRecallSourceSchema } from "@koed-labs/shared";
import type { LocalRuntimeConversationBinding } from "./local-runtime-protocol.js";

const validId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.length <= 4096 &&
  !value.includes("\0");

const nativeBinding = (
  id: unknown,
  source: unknown
): LocalRuntimeConversationBinding | undefined => {
  if (id === undefined && source === undefined) return undefined;
  const parsedSource =
    personalProjectNativeRecallSourceSchema.safeParse(source);
  if (!validId(id) || !parsedSource.success)
    throw new Error("Koed requires a valid native Conversation ID and source.");
  return {
    externalSessionId: id,
    sourceRuntime: parsedSource.data
  };
};

/**
 * Resolve invocation-local context, not authorization. Body-only identity is a
 * client claim: the adapter cannot prove that a native hook produced it.
 * Native metadata and trusted resolvers constrain that claim when available.
 * MCP transport sessions are unrelated to native Conversation identity.
 */
export const resolveMcpConversationBinding = (input: {
  conversationId?: unknown;
  conversationSource?: unknown;
  metadata?: Record<string, unknown>;
  clientName?: unknown;
  trustedConversation?: LocalRuntimeConversationBinding;
}): LocalRuntimeConversationBinding | undefined => {
  const isCodex =
    (typeof input.clientName === "string" && /codex/i.test(input.clientName)) ||
    input.metadata?.["x-codex-turn-metadata"] !== undefined;
  const native = isCodex
    ? nativeBinding(
        input.metadata?.threadId,
        input.metadata?.threadId === undefined ? undefined : "codex-cli"
      )
    : undefined;
  const trusted = input.trustedConversation;
  if (trusted) {
    if ("sessionId" in trusted) {
      if (
        !validId(trusted.sessionId) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          trusted.sessionId
        )
      )
        throw new Error("Koed requires a valid captured Conversation ID.");
    } else nativeBinding(trusted.externalSessionId, trusted.sourceRuntime);
  }
  const bound = trusted ?? native;
  const partial =
    (input.conversationId === undefined) !==
    (input.conversationSource === undefined);
  if (bound && partial && "externalSessionId" in bound) {
    if (
      (input.conversationId !== undefined &&
        input.conversationId !== bound.externalSessionId) ||
      (input.conversationSource !== undefined &&
        input.conversationSource !== bound.sourceRuntime)
    )
      throw new Error("Koed received conflicting Conversation context.");
  }
  // A partial hint cannot bind a Conversation or replace integration context.
  const hook =
    bound && partial
      ? undefined
      : nativeBinding(input.conversationId, input.conversationSource);
  const candidates = [trusted, native, hook].filter(
    (value): value is LocalRuntimeConversationBinding => value !== undefined
  );
  const selected = candidates[0];
  for (const candidate of candidates.slice(1)) {
    const matches =
      selected &&
      "externalSessionId" in selected &&
      "externalSessionId" in candidate &&
      selected.externalSessionId === candidate.externalSessionId &&
      selected.sourceRuntime === candidate.sourceRuntime;
    // A captured UUID cannot be compared with an unverified native reference.
    if (!matches)
      throw new Error("Koed received conflicting Conversation context.");
  }
  return selected;
};
