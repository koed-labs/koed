import { createHash } from "node:crypto";
import {
  antigravityCliSourceAdapter,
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
  prior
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
  const items: RawConversationItemRequest[] = [];
  const { sourceKind, sourceRuntime, sourceAdapterVersion } = source;

  for (const [index, line] of lines.entries()) {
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
      idempotencyKey: `antigravity-cli:${externalSessionId}:${externalItemId}`,
      observationKind: "reconciliation",
      observationComponent: "message",
      projectionStatus: "pending",
      projectionVersion: sourceAdapterVersion,
      metadata: {
        actor: message.actor,
        transcriptType,
        transcriptItemDiscriminator: externalItemId,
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
