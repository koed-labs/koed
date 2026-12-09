import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import {
  CONVERSATION_SOURCE_REPLICATION_MAX_SEGMENT_BYTES,
  historicalPrefixComponentId,
  liveOnlyHistoryPrefix
} from "@koed-labs/shared";
import { isHistoricalSourceFrontierConflict } from "./automatic-historical-provider.js";

type HistoricalPrefixSource = {
  id: string;
  sourceFingerprint?: string;
  journalStartOffset?: number;
  journalStartLine?: number;
  liveStartOffset?: number;
  liveStartLine?: number;
  providerCursorOffset: number;
};

type HistoricalPrefixClient = {
  ensureConversationSourceArtifact(
    input: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
  listConversationSourceSegments(
    artifactId: string,
    input: { afterOffset: number; limit: number }
  ): Promise<Record<string, unknown>>;
};

const HISTORICAL_PREFIX_CONFLICT = "historical_import_frontier_conflict";

export const isHistoricalPrefixConflict = (error: unknown): boolean =>
  (error instanceof Error && error.message === HISTORICAL_PREFIX_CONFLICT) ||
  isHistoricalSourceFrontierConflict(error);

export const verifyHistoricalPrefixParent = async (input: {
  client: Pick<HistoricalPrefixClient, "listConversationSourceSegments">;
  parent: HistoricalPrefixSource;
  sourceFingerprint: unknown;
  transcriptPath: string;
  selectedOffset: number;
}): Promise<{ offset: number; line: number } | null> => {
  const { client, parent } = input;
  const frontier = liveOnlyHistoryPrefix(parent);
  if (!frontier) return null;
  if (
    frontier.offset > input.selectedOffset ||
    typeof input.sourceFingerprint !== "string" ||
    parent.sourceFingerprint !== input.sourceFingerprint
  ) {
    throw new Error(HISTORICAL_PREFIX_CONFLICT);
  }

  if (parent.providerCursorOffset > frontier.offset) {
    const { segments } = await client.listConversationSourceSegments(
      parent.id,
      {
        afterOffset: frontier.offset,
        limit: 1
      }
    );
    const segment = Array.isArray(segments)
      ? (segments[0] as Record<string, unknown> | undefined)
      : undefined;
    if (
      !segment ||
      segment.sourceStartOffset !== frontier.offset ||
      segment.sourceStartLine !== frontier.line ||
      typeof segment.sourceEndOffset !== "number" ||
      !Number.isSafeInteger(segment.sourceEndOffset) ||
      segment.sourceEndOffset <= frontier.offset ||
      segment.sourceEndOffset > parent.providerCursorOffset ||
      segment.sourceEndOffset - frontier.offset >
        CONVERSATION_SOURCE_REPLICATION_MAX_SEGMENT_BYTES
    ) {
      throw new Error(HISTORICAL_PREFIX_CONFLICT);
    }
    const bytes = Buffer.alloc(segment.sourceEndOffset - frontier.offset);
    const fd = openSync(input.transcriptPath, "r");
    try {
      if (
        readSync(fd, bytes, 0, bytes.length, frontier.offset) !==
          bytes.length ||
        createHash("sha256").update(bytes).digest("hex") !==
          segment.plaintextDigest
      ) {
        throw new Error(HISTORICAL_PREFIX_CONFLICT);
      }
    } finally {
      closeSync(fd);
    }
  }
  return frontier;
};

/** Open a separate journal for eligible bytes before an established live cutoff. */
export const ensureHistoricalPrefix = async (input: {
  client: HistoricalPrefixClient;
  parent: HistoricalPrefixSource;
  parentComponentId?: string;
  registration: Record<string, unknown>;
  transcriptPath: string;
  selectedOffset: number;
}): Promise<Record<string, unknown> | null> => {
  const frontier = await verifyHistoricalPrefixParent({
    ...input,
    sourceFingerprint: input.registration.sourceFingerprint
  });
  if (!frontier) return null;
  const parentSourceComponentId = input.parentComponentId ?? "main";
  return input.client.ensureConversationSourceArtifact({
    ...input.registration,
    sourceComponentId: historicalPrefixComponentId(parentSourceComponentId),
    sourceComponentRole: "auxiliary",
    parentSourceComponentId,
    journalStartOffset: 0,
    journalStartLine: 0,
    liveStartOffset: frontier.offset,
    liveStartLine: frontier.line,
    currentSourceLength: frontier.offset
  });
};
