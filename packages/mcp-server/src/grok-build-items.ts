import { transcriptToolFields } from "./transcript-tool.js";
import {
  canonicalConversationItemKey,
  grokBuildSourceAdapters
} from "@koed-labs/shared";
import {
  grokBuildDigest,
  type parseGrokBuildTurn,
  type GrokBuildInstallation
} from "./grok-build-transcript.js";

// Live projection and Historical Import both process up to 1,000 items.
export const grokBuildItemLimit = 1_000;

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
  remainingToolItems?: number;
  turn: NonNullable<ReturnType<typeof parseGrokBuildTurn>>;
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
  // Never lose a previously importable message or split a tool pair.
  const tools =
    turn.tools.length <= (input.remainingToolItems ?? grokBuildItemLimit - 2)
      ? turn.tools
      : [];
  const records = [
    { role: "user", line: 0, text: turn.prompt } as const,
    ...tools.map((tool) => ({
      role: "tool" as const,
      line: tool.line,
      block: tool.block,
      ...transcriptToolFields(tool, externalTurnId, tool.block)
    })),
    {
      role: "agent",
      line: turn.lines - (input.installation === "desktop" ? 2 : 1),
      text: turn.answer
    } as const
  ];
  return records.map((record) => {
    const { role, text, line } = record;
    const component = record.role === "tool" ? record.component : "message";
    const type =
      role === "user"
        ? "user_message"
        : role === "agent"
          ? "agent_message"
          : component;
    const externalItemId =
      externalTurnId +
      ":" +
      (record.role === "tool" ? `tool:${line}:${record.block}` : role);
    const rawJson =
      record.role === "tool"
        ? { ...record.raw, externalSessionId, externalItemId }
        : { type, role, text, externalSessionId, externalItemId };
    const sourceLineNumber = input.lineIndexOffset + line;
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
        component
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
      observationComponent: component,
      projectionStatus: "pending" as const,
      projectionVersion: sourceAdapterVersion,
      metadata: {
        actor: role,
        ...(role === "agent" ? { turnOutcome: "completed" } : {}),
        ...(role === "agent" && tools.length < turn.tools.length
          ? { omittedToolItems: turn.tools.length }
          : {}),
        ...(record.role === "tool" ? record.metadata : {}),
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
