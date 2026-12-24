import {
  canonicalConversationItemKey,
  grokBuildSourceAdapters
} from "@koed-labs/shared";
import {
  grokBuildDigest,
  type GrokBuildInstallation
} from "./grok-build-transcript.js";

// Called after validating the entire range, including completion evidence.
// Both native formats have one User record and one final reply per turn.
export function grokBuildItems(input: {
  installation: GrokBuildInstallation;
  sessionId: string;
  externalSessionId: string;
  turnId: string;
  sourceFingerprint: string;
  observedAt: string;
  lineIndexOffset: number;
  turn: { prompt: string; answer: string; lines: number; digest: string };
}) {
  const { sourceKind, sourceRuntime, sourceAdapterVersion } =
    grokBuildSourceAdapters[input.installation];
  const {
    sessionId,
    externalSessionId,
    turnId: externalTurnId,
    sourceFingerprint,
    observedAt,
    turn
  } = input;
  return (["user", "agent"] as const).map((role) => {
    const user = role === "user";
    const type = user ? "user_message" : "agent_message";
    const text = user ? turn.prompt : turn.answer;
    const externalItemId = externalTurnId + ":" + role;
    const rawJson = { type, role, text, externalSessionId, externalItemId };
    const sourceLineNumber =
      input.lineIndexOffset +
      (user ? 0 : turn.lines - (input.installation === "desktop" ? 2 : 1));
    return {
      sessionId,
      sourceKind,
      sourceAdapterVersion,
      sourceTransport: "transcript",
      externalSessionId,
      externalThreadId: externalSessionId,
      externalTurnId,
      externalItemId,
      canonicalStableItemId: externalItemId,
      canonicalItemKey: canonicalConversationItemKey({
        provider: sourceKind,
        externalThreadId: externalSessionId,
        externalTurnId,
        stableItemId: externalItemId,
        component: "message"
      }),
      sourceRecordType: type,
      sourceEventType: type,
      sourceLineNumber,
      sourceSequence: sourceLineNumber,
      eventTime: observedAt,
      observedAt,
      rawJson,
      rawText: text,
      sourceHash: grokBuildDigest(JSON.stringify(rawJson)),
      idempotencyKey: externalSessionId + ":" + externalItemId,
      observationKind: "reconciliation" as const,
      observationComponent: "message",
      projectionStatus: "pending" as const,
      projectionVersion: sourceAdapterVersion,
      metadata: {
        actor: role,
        ...(!user ? { turnOutcome: "completed" } : {}),
        transcriptType: type,
        transcriptItemDiscriminator: externalItemId,
        transcriptSourceLineNumber: sourceLineNumber,
        sourceRuntime,
        sourceFingerprint,
        rangeDigest: turn.digest
      }
    };
  });
}
