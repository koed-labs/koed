import { createHash } from "node:crypto";
import {
  canonicalConversationItemKey,
  readPiToolProvenance
} from "@koed-labs/shared";
import type { RawConversationItemRequest } from "./conversation-source-types.js";
import {
  assistantUsage,
  piTurnOutcome,
  toolResultMetadata
} from "./transcript-observations.js";

type JsonRecord = Record<string, unknown>;
export interface PiSessionParserState extends Record<string, unknown> {
  version?: number;
  sessionId?: string;
  cwd?: string;
  model?: string;
}
export interface PiSessionParseResult {
  items: RawConversationItemRequest[];
  checkpoint: { offset: number; lineCount: number };
  parserState: PiSessionParserState;
}
const record = (value: unknown): JsonRecord =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
const hash = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const validTimestamp = (value: unknown): string | undefined => {
  if (typeof value !== "number" && typeof value !== "string") {
    return undefined;
  }
  const time = new Date(value);
  return Number.isFinite(time.getTime()) ? time.toISOString() : undefined;
};
export const piSessionRecordTimestamp = (
  value: unknown
): string | undefined => {
  const entry = record(value);
  return (
    validTimestamp(record(entry.message).timestamp) ??
    validTimestamp(entry.timestamp)
  );
};
const contentText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) {
    const item = record(value);
    return typeof item.text === "string"
      ? item.text
      : typeof item.thinking === "string"
        ? item.thinking
        : "";
  }
  return value.map(contentText).filter(Boolean).join("\n");
};

export const parsePiSessionJournalBytes = (input: {
  bytes: Uint8Array;
  absoluteStartOffset: number;
  lineIndexOffset: number;
  sessionId: string;
  externalSessionId: string;
  sourceFingerprint: string;
  prior?: PiSessionParserState;
  managedProjection?: boolean;
  sourceTransport?: "transcript" | "historical_import";
}): PiSessionParseResult => {
  const bytes = Buffer.from(input.bytes);
  if (bytes.length > 0 && bytes.at(-1) !== 0x0a)
    throw new Error("pi_session_segment_incomplete");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const lines = source.length === 0 ? [] : source.split("\n").slice(0, -1);
  const state: PiSessionParserState = { ...(input.prior ?? {}) };
  const items: RawConversationItemRequest[] = [];
  lines.forEach((line, localIndex) => {
    if (!line.trim()) throw new Error("pi_session_empty_record");
    let entry: JsonRecord;
    try {
      entry = record(JSON.parse(line));
    } catch {
      throw new Error("pi_session_malformed_record");
    }
    const lineIndex = input.lineIndexOffset + localIndex;
    const type = typeof entry.type === "string" ? entry.type : "unknown";
    if (type === "session") {
      if (entry.version !== 3)
        throw new Error(
          `pi_session_version_unsupported:${String(entry.version)}`
        );
      if (typeof entry.id !== "string" || entry.id !== input.externalSessionId)
        throw new Error("pi_session_identity_mismatch");
      state.version = 3;
      state.sessionId = entry.id;
      if (typeof entry.cwd === "string") state.cwd = entry.cwd;
    }
    if (
      type === "model_change" &&
      typeof entry.provider === "string" &&
      typeof entry.modelId === "string"
    )
      state.model = `${entry.provider}/${entry.modelId}`;
    const message = record(entry.message);
    const timestamp = piSessionRecordTimestamp(entry);
    const role = typeof message.role === "string" ? message.role : "system";
    const blocks: unknown[] =
      type === "message" && Array.isArray(message.content)
        ? (message.content as unknown[])
        : type === "message"
          ? [message.content]
          : [entry];
    const assistant =
      !input.managedProjection && type === "message" && role === "assistant";
    const outcome = assistant ? piTurnOutcome(message.stopReason) : undefined;
    // An aborted response may have no visible text. Leave reasoning raw-only
    // and give the boundary its own contentless item in that case.
    const terminalControl =
      outcome &&
      (!blocks.length ||
        !["text", "toolCall"].includes(String(record(blocks.at(-1)).type)));
    const emptyTool =
      !input.managedProjection &&
      type === "message" &&
      (role === "toolResult" || role === "bashExecution") &&
      !blocks.length;
    const parts = terminalControl || emptyTool ? [...blocks, null] : blocks;
    parts.forEach((rawBlock, blockIndex) => {
      const last = blockIndex === parts.length - 1;
      const block = record(rawBlock);
      const entryId =
        typeof entry.id === "string" && entry.id
          ? entry.id
          : `line:${lineIndex}`;
      const stableItemId = `${entryId}:${blockIndex}`;
      let actor: "user" | "assistant" | "tool" | "system" = "system";
      let transcriptType = "unknown";
      let rawText = "";
      let component = "unknown";
      let projectionStatus: "pending" | "raw_only" = "raw_only";
      if (last && terminalControl) {
        transcriptType = "turn_completed";
        component = "control";
        projectionStatus = "pending";
      } else if (type === "message" && role === "user") {
        actor = "user";
        transcriptType = "user_message";
        rawText = contentText(rawBlock);
        component = "message";
        projectionStatus = "pending";
      } else if (
        type === "message" &&
        role === "assistant" &&
        block.type === "text"
      ) {
        actor = "assistant";
        transcriptType = "agent_message";
        rawText = typeof block.text === "string" ? block.text : "";
        component = "message";
        projectionStatus = "pending";
      } else if (
        type === "message" &&
        role === "assistant" &&
        block.type === "toolCall"
      ) {
        actor = "tool";
        transcriptType = "tool_call";
        const toolName = typeof block.name === "string" ? block.name : "tool";
        rawText = `Tool call: ${toolName}\n\nInput: ${JSON.stringify(block.arguments ?? {})}`;
        component = "tool_call";
        projectionStatus = "pending";
      } else if (type === "message" && role === "toolResult") {
        actor = "tool";
        transcriptType = "tool_result";
        rawText =
          contentText(message.content) || "Tool completed without text output.";
        component = "tool_result";
        projectionStatus = "pending";
      } else if (type === "message" && role === "bashExecution") {
        actor = "tool";
        transcriptType = "bash_execution";
        const command =
          typeof message.command === "string" ? message.command : "";
        const output = typeof message.output === "string" ? message.output : "";
        rawText = `Command: ${command}\n\n${output}`;
        component = "tool_result";
        projectionStatus = "pending";
      } else if (
        type === "compaction" ||
        type === "branch_summary" ||
        role === "compactionSummary" ||
        role === "branchSummary"
      ) {
        transcriptType = type;
        component = "summary";
      } else if (
        type === "message" &&
        role === "assistant" &&
        block.type === "thinking"
      ) {
        actor = "assistant";
        transcriptType = "agent_reasoning";
        rawText = typeof block.thinking === "string" ? block.thinking : "";
        component = "reasoning";
      }
      const rawJson =
        last && terminalControl
          ? {
              type: "pi_turn_boundary",
              entryId,
              blockCount: blocks.length,
              stopReason: message.stopReason
            }
          : {
              type: "pi_session_record",
              ...(blockIndex === 0 || blockIndex === blocks.length - 1
                ? { sourceRecord: entry }
                : { sourceRecordReference: entryId }),
              contentBlock: rawBlock
            };
      const toolProvenance = readPiToolProvenance({
        sourceKind: "pi",
        sourceEventType: transcriptType,
        // Every block is normalized from the complete record, even when its
        // retained transport form refers to another block of the same record.
        rawJson: { ...rawJson, sourceRecord: entry }
      });
      const parentId =
        typeof entry.parentId === "string" ? entry.parentId : undefined;
      const provider =
        typeof message.provider === "string" ? message.provider : undefined;
      const model =
        typeof message.model === "string" ? message.model : undefined;
      items.push({
        sourceKind: "pi",
        sourceAdapterVersion: "pi-session-v1",
        sourceTransport: input.sourceTransport ?? "transcript",
        sessionId: input.sessionId,
        externalSessionId: input.externalSessionId,
        externalThreadId: input.externalSessionId,
        externalTurnId: parentId ?? entryId,
        externalItemId: stableItemId,
        parentExternalItemId: parentId,
        canonicalStableItemId: stableItemId,
        sourceRecordType: type,
        sourceEventType: transcriptType,
        sourceLineNumber: lineIndex,
        sourceSequence: lineIndex * 1_000 + blockIndex,
        eventTime: timestamp,
        observedAt: timestamp,
        rawJson,
        ...(rawText ? { rawText } : {}),
        sourceHash: hash(rawJson),
        idempotencyKey: `pi-session:${input.externalSessionId}:${stableItemId}`,
        ...(projectionStatus === "pending"
          ? {
              canonicalItemKey: canonicalConversationItemKey({
                provider: "pi",
                externalThreadId: input.externalSessionId,
                externalTurnId: parentId ?? entryId,
                stableItemId,
                component
              })
            }
          : {}),
        observationKind: "reconciliation",
        observationComponent: component,
        projectionStatus,
        projectionVersion: "pi-session-v1",
        metadata: {
          actor,
          ...(last && assistant ? assistantUsage("pi", message, entryId) : {}),
          ...(last && outcome ? { turnOutcome: outcome } : {}),
          ...(!input.managedProjection && component === "tool_result"
            ? toolResultMetadata(
                message.isError,
                message.exitCode,
                message.cancelled
              )
            : {}),
          ...(toolProvenance
            ? {
                toolName: toolProvenance.toolName,
                ...(toolProvenance.toolCallId
                  ? { toolCallId: toolProvenance.toolCallId }
                  : {})
              }
            : {}),
          transcriptType,
          transcriptItemDiscriminator: stableItemId,
          sourceRuntime: "pi",
          sourceFingerprint: input.sourceFingerprint,
          piEntryId: entryId,
          piParentEntryId: parentId ?? null,
          appendPosition: lineIndex,
          modelIdentity:
            provider && model ? `${provider}/${model}` : state.model,
          projectId: state.cwd
        }
      });
    });
  });
  return {
    items,
    checkpoint: {
      offset: input.absoluteStartOffset + bytes.length,
      lineCount: input.lineIndexOffset + lines.length
    },
    parserState: state
  };
};

/**
 * One Pi item in the shape the historical import batch accepts. The API
 * stamps source kind, adapter version, transport and session provenance.
 */
export const piHistoricalImportItem = (item: RawConversationItemRequest) => ({
  observationOnly: item.observationOnly,
  sessionId: item.sessionId,
  turnId: item.turnId,
  externalThreadId: item.externalThreadId,
  externalTurnId: item.externalTurnId,
  externalItemId: item.externalItemId,
  parentExternalItemId: item.parentExternalItemId,
  sourceRecordType: item.sourceRecordType,
  sourceEventType: item.sourceEventType,
  sourceLineNumber: item.sourceLineNumber,
  sourceSequence: item.sourceSequence,
  eventTime: item.eventTime,
  rawJson: item.rawJson,
  rawText: item.rawText,
  logicalSourceId: item.logicalSourceId,
  transportChunkIndex: item.transportChunkIndex,
  transportChunkCount: item.transportChunkCount,
  transportChunkText: item.transportChunkText,
  transportChunkEncoding: item.transportChunkEncoding,
  sourceHash: item.sourceHash,
  idempotencyKey: item.idempotencyKey,
  canonicalItemKey: item.canonicalItemKey,
  canonicalStableItemId: item.canonicalStableItemId,
  canonicalSourcePriority: item.canonicalSourcePriority,
  observationKind: item.observationKind,
  observationComponent: item.observationComponent,
  projectionStatus: item.projectionStatus,
  projectionVersion: "pi-session-v1" as const,
  metadata: item.metadata
});

export type PiHistoricalImportItem = ReturnType<typeof piHistoricalImportItem>;

/**
 * Builds the historical import items for complete Pi journal records the
 * importer could not send. The items are the parsed ones, whole: transport
 * chunks exist to fit an item into requests, and a journal range is built
 * where the record is already stored.
 */
export const buildPiHistoricalJournalRange = (input: {
  bytes: Uint8Array;
  absoluteStartOffset: number;
  lineIndexOffset: number;
  prior?: PiSessionParserState;
  sessionId: string;
  sourceSessionId: string;
  sourceFingerprint: string;
}): {
  items: PiHistoricalImportItem[];
  sourceLine: number;
  parserState: PiSessionParserState;
} => {
  const parsed = parsePiSessionJournalBytes({
    bytes: input.bytes,
    absoluteStartOffset: input.absoluteStartOffset,
    lineIndexOffset: input.lineIndexOffset,
    sessionId: input.sessionId,
    externalSessionId: input.sourceSessionId,
    sourceFingerprint: input.sourceFingerprint,
    prior: input.prior,
    sourceTransport: "historical_import"
  });
  return {
    items: parsed.items.map(piHistoricalImportItem),
    sourceLine: parsed.checkpoint.lineCount,
    parserState: parsed.parserState
  };
};
