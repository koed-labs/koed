import { createHash } from "node:crypto";
import {
  antigravityCliSourceAdapter,
  antigravityTurnCompletionEvent,
  type AntigravitySourceAdapter,
  canonicalConversationItemKey
} from "@koed-labs/shared";
import { z } from "zod";
import { parseAntigravityTranscriptMessage } from "./antigravity-transcript.js";
import type { RawConversationItemRequest } from "./conversation-source-types.js";

const stepIndex = z.number().int().nonnegative().max(2_147_483_647);
const parserStateSchema = z
  .object({
    version: z.literal(1),
    lastStepIndex: stepIndex.optional(),
    userStepIndex: stepIndex.optional(),
    captureNotBeforeMs: z.number().finite().optional()
  })
  .strict();

const terminalStepSchema = z.object({
  step_index: stepIndex,
  created_at: z.iso.datetime({ offset: true }),
  type: z.string().optional(),
  source: z.string().optional(),
  status: z.enum(["DONE", "ERROR", "CANCELED", "CANCELLED"])
});

/** Use an observed turn only after its complete range has been consumed. */
export const buildAntigravityTurnCompletion = (input: {
  bytes: Buffer;
  capturedSessionId: string;
  externalSessionId: string;
  rawCursorState: unknown;
  source: AntigravitySourceAdapter;
}): RawConversationItemRequest | null => {
  const { bytes, source, externalSessionId } = input;
  const firstNewline = bytes.indexOf(10);
  if (firstNewline < 0 || bytes.at(-1) !== 10) return null;
  const previousNewline =
    bytes.length > 1 ? bytes.lastIndexOf(10, bytes.length - 2) : -1;
  const user = parseAntigravityTranscriptMessage(
    JSON.parse(bytes.subarray(0, firstNewline).toString("utf8"))
  );
  const cursor = parserStateSchema.safeParse(input.rawCursorState);
  const terminal = terminalStepSchema.safeParse(
    JSON.parse(
      bytes.subarray(previousNewline + 1, bytes.length - 1).toString("utf8")
    )
  );
  if (
    user?.actor !== "user" ||
    !cursor.success ||
    cursor.data.userStepIndex !== user.stepIndex ||
    !terminal.success ||
    terminal.data.step_index < user.stepIndex ||
    (cursor.data.lastStepIndex ?? Infinity) > terminal.data.step_index
  )
    return null;
  const externalTurnId = `step:${user.stepIndex}`;
  const externalItemId = `turn-complete:${user.stepIndex}:${terminal.data.step_index}`;
  const eventTime = new Date(terminal.data.created_at).toISOString();
  const rawJson = { type: antigravityTurnCompletionEvent, role: "system" };
  return {
    sessionId: input.capturedSessionId,
    sourceKind: source.sourceKind,
    sourceAdapterVersion: source.sourceAdapterVersion,
    sourceTransport: "transcript",
    externalSessionId,
    externalThreadId: externalSessionId,
    externalTurnId,
    externalItemId,
    canonicalStableItemId: externalItemId,
    canonicalItemKey: canonicalConversationItemKey({
      provider: source.sourceKind,
      externalThreadId: externalSessionId,
      externalTurnId,
      stableItemId: externalItemId,
      component: "control"
    }),
    sourceRecordType: antigravityTurnCompletionEvent,
    sourceEventType: antigravityTurnCompletionEvent,
    sourceSequence: terminal.data.step_index,
    eventTime,
    // Native messages use eventTime as observedAt. Order this marker after the
    // last message if it shares the final native step's sequence.
    observedAt: new Date(Date.parse(eventTime) + 1).toISOString(),
    rawJson,
    sourceHash: createHash("sha256")
      .update(JSON.stringify(rawJson))
      .digest("hex"),
    idempotencyKey: `${source.sourceRuntime}:${externalSessionId}:${externalItemId}`,
    observationKind: "reconciliation",
    observationComponent: "control",
    projectionStatus: "pending",
    projectionVersion: source.sourceAdapterVersion,
    metadata: {
      sourceRole: "system",
      transcriptType: antigravityTurnCompletionEvent,
      // The signed Stop proves the boundary. Only a final model response
      // proves success. A DONE request or tool step alone does not.
      turnOutcome:
        terminal.data.status === "ERROR"
          ? "failed"
          : terminal.data.status !== "DONE"
            ? "cancelled"
            : terminal.data.type === "PLANNER_RESPONSE" &&
                terminal.data.source === "MODEL"
              ? "completed"
              : "unknown"
    }
  };
};

export interface AntigravityTranscriptSegmentInput {
  bytes: Uint8Array;
  absoluteStartOffset: number;
  lineIndexOffset: number;
  capturedSessionId: string;
  externalSessionId: string;
  sourceFingerprint: string;
  source?: AntigravitySourceAdapter;
  captureNotBeforeMs?: number;
  prior?: unknown;
  maximumItems?: number;
}

export interface AntigravityTranscriptSegmentResult {
  items: RawConversationItemRequest[];
  checkpoint: { offset: number; lineCount: number };
  parserState: z.infer<typeof parserStateSchema>;
}

export const parseAntigravityTranscriptSegment = ({
  bytes,
  absoluteStartOffset,
  lineIndexOffset,
  capturedSessionId,
  externalSessionId,
  sourceFingerprint,
  source = antigravityCliSourceAdapter,
  captureNotBeforeMs,
  prior,
  maximumItems
}: AntigravityTranscriptSegmentInput): AntigravityTranscriptSegmentResult => {
  if (bytes.length > 0 && bytes.at(-1) !== 10)
    throw new Error("antigravity_transcript_segment_incomplete");
  const state = parserStateSchema.parse(prior ?? { version: 1 });
  if (captureNotBeforeMs !== state.captureNotBeforeMs) {
    delete state.userStepIndex;
    if (captureNotBeforeMs === undefined) delete state.captureNotBeforeMs;
    else state.captureNotBeforeMs = captureNotBeforeMs;
  }
  const lines = new TextDecoder("utf-8", { fatal: true })
    .decode(bytes)
    .split("\n")
    .slice(0, -1);
  const sourceBytes = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength
  );
  const items: RawConversationItemRequest[] = [];
  const { sourceKind, sourceRuntime, sourceAdapterVersion } = source;
  let relativeOffset = 0;

  for (const [index, line] of lines.entries()) {
    const transcriptByteOffset = absoluteStartOffset + relativeOffset;
    relativeOffset = sourceBytes.indexOf(10, relativeOffset) + 1;
    const message = parseAntigravityTranscriptMessage(JSON.parse(line));
    if (!message) continue;
    if (
      captureNotBeforeMs !== undefined &&
      Date.parse(message.eventTime) <= captureNotBeforeMs
    ) {
      delete state.userStepIndex;
      continue;
    }
    if (
      state.lastStepIndex !== undefined &&
      message.stepIndex <= state.lastStepIndex
    ) {
      throw new Error("antigravity_transcript_semantic_steps_not_in_order");
    }
    state.lastStepIndex = message.stepIndex;
    if (message.actor === "user") state.userStepIndex = message.stepIndex;
    // At a consent boundary do not capture a reply to an excluded request.
    if (state.userStepIndex === undefined) continue;
    if (maximumItems !== undefined && items.length >= maximumItems)
      throw new Error("antigravity_transcript_too_many_items");

    const sourceLineNumber = lineIndexOffset + index;
    const externalTurnId = `step:${state.userStepIndex}`;
    const externalItemId = `step:${message.stepIndex}`;
    const transcriptType =
      message.actor === "user" ? "user_message" : "agent_message";
    const rawJson = {
      type: transcriptType,
      role: message.actor,
      stepIndex: message.stepIndex,
      text: message.text,
      ...(message.model ? { model: message.model } : {})
    };
    items.push({
      sessionId: capturedSessionId,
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
      sourceRecordType: transcriptType,
      sourceEventType: transcriptType,
      sourceLineNumber,
      sourceSequence: message.stepIndex,
      eventTime: message.eventTime,
      observedAt: message.eventTime,
      rawJson,
      rawText: message.text,
      sourceHash: createHash("sha256")
        .update(JSON.stringify(rawJson))
        .digest("hex"),
      idempotencyKey: `${sourceRuntime}:${externalSessionId}:${externalItemId}`,
      observationKind: "reconciliation",
      observationComponent: "message",
      projectionStatus: "pending",
      projectionVersion: sourceAdapterVersion,
      metadata: {
        actor: message.actor,
        transcriptType,
        transcriptItemDiscriminator: externalItemId,
        transcriptByteOffset,
        transcriptSourceLineNumber: sourceLineNumber,
        sourceRuntime,
        sourceFingerprint,
        ...(message.model ? { modelIdentity: message.model } : {})
      }
    });
  }
  return {
    items,
    checkpoint: {
      offset: absoluteStartOffset + bytes.length,
      lineCount: lineIndexOffset + lines.length
    },
    parserState: state
  };
};

/** Map a verified journal range to the shared Historical Import batch shape. */
export const buildAntigravityHistoricalJournalRange = (
  input: Omit<AntigravityTranscriptSegmentInput, "captureNotBeforeMs"> & {
    prior?: Record<string, unknown>;
  }
) => {
  const parsed = parseAntigravityTranscriptSegment({
    ...input,
    prior: {
      version: 1,
      lastStepIndex: input.prior?.antigravityLastStepIndex,
      userStepIndex: input.prior?.antigravityUserStepIndex
    }
  });
  return {
    items: parsed.items.map((item) => ({
      sessionId: item.sessionId,
      externalThreadId: item.externalThreadId,
      externalTurnId: item.externalTurnId,
      externalItemId: item.externalItemId,
      canonicalStableItemId: item.canonicalStableItemId,
      canonicalItemKey: item.canonicalItemKey,
      sourceRecordType: item.sourceRecordType,
      sourceEventType: item.sourceEventType,
      sourceLineNumber: item.sourceLineNumber,
      sourceSequence: item.sourceSequence,
      eventTime: item.eventTime,
      rawJson: item.rawJson,
      rawText: item.rawText,
      sourceHash: item.sourceHash,
      idempotencyKey: item.idempotencyKey,
      observationKind: item.observationKind,
      observationComponent: item.observationComponent,
      projectionStatus: item.projectionStatus,
      projectionVersion: item.projectionVersion,
      metadata: item.metadata
    })),
    sourceLine: parsed.checkpoint.lineCount,
    parserState: {
      antigravityLastStepIndex: parsed.parserState.lastStepIndex,
      antigravityUserStepIndex: parsed.parserState.userStepIndex
    }
  };
};
