import type { PersonalDesktopConversationRecall } from "@koed-labs/shared/personal-desktop";
import {
  approvalReviewSourceEventId,
  type DesktopConversationTimelineItem
} from "../../../desktop-conversation.js";

export type ConversationSourceTarget = {
  kind: "transcript" | "memory-event" | "lcm-summary";
  id: string;
};

export type ConversationTimelineJump = ConversationSourceTarget & {
  sequence: number;
};

export type ConversationMemoryEvent =
  PersonalDesktopConversationRecall["memoryEvents"][number];
export type ConversationLcmSummary =
  PersonalDesktopConversationRecall["lcmSummaries"][number];

export type ConversationTimelineRow = {
  id: string;
  timestamp: string;
  transcript?: DesktopConversationTimelineItem;
  transcriptIds: readonly string[];
  memoryEvents: ConversationMemoryEvent[];
  lcmSummaries: ConversationLcmSummary[];
};

export const conversationSourceKey = ({
  kind,
  id
}: ConversationSourceTarget): string => `${kind}:${id}`;

export function conversationRecallTimeline(
  items: DesktopConversationTimelineItem[],
  recall: PersonalDesktopConversationRecall | null | undefined,
  newestFirst: boolean
) {
  const transcripts = newestFirst ? [...items].reverse() : items;
  const rowByTranscriptId = new Map<string, ConversationTimelineRow>();
  const rows: ConversationTimelineRow[] = transcripts.map((item) => {
    const events = item.kind === "event" ? [item.event] : item.events;
    const transcriptIds = events.flatMap((event) => {
      const sourceId = approvalReviewSourceEventId(event.id);
      return sourceId ? [event.id, sourceId] : [event.id];
    });
    const row = {
      id: conversationSourceKey({ kind: "transcript", id: item.id }),
      timestamp: item.timestamp,
      transcript: item,
      transcriptIds,
      memoryEvents: [],
      lcmSummaries: []
    };
    for (const id of transcriptIds) {
      if (!rowByTranscriptId.has(id)) rowByTranscriptId.set(id, row);
    }
    return row;
  });
  if (newestFirst && recall) {
    const rank = new Map(rows.map((row, index) => [row.id, index]));
    const evidenceOnly: ConversationTimelineRow[] = [];
    const evidenceRow = (
      kind: "memory-event" | "lcm-summary",
      evidence: ConversationMemoryEvent | ConversationLcmSummary
    ) => {
      let latestSource: ConversationTimelineRow | undefined;
      let latestRank = Infinity;
      for (const id of evidence.transcriptIds) {
        const source = rowByTranscriptId.get(id);
        const position = source && rank.get(source.id);
        if (source && position !== undefined && position < latestRank) {
          latestSource = source;
          latestRank = position;
        }
      }
      if (latestSource) return latestSource;
      const row: ConversationTimelineRow = {
        id: conversationSourceKey({ kind, id: evidence.id }),
        timestamp: evidence.timestamp,
        transcriptIds: [],
        memoryEvents: [],
        lcmSummaries: []
      };
      evidenceOnly.push(row);
      return row;
    };
    for (const event of recall.memoryEvents) {
      evidenceRow("memory-event", event).memoryEvents.push(event);
    }
    for (const summary of recall.lcmSummaries) {
      evidenceRow("lcm-summary", summary).lcmSummaries.push(summary);
    }
    if (evidenceOnly.length) {
      // Keep transcript order stable when inserting evidence whose source is
      // outside this page. Its own timestamp gives it a place in the timeline.
      for (const row of evidenceOnly) {
        const position = rows.findIndex(
          (item) => Date.parse(item.timestamp) < Date.parse(row.timestamp)
        );
        if (position === -1) rows.push(row);
        else rows.splice(position, 0, row);
      }
    }
  }
  const targetRows = new Map<string, number>();
  rows.forEach((row, index) => {
    for (const id of row.transcriptIds) {
      const key = conversationSourceKey({ kind: "transcript", id });
      if (!targetRows.has(key)) targetRows.set(key, index);
    }
    for (const event of row.memoryEvents) {
      targetRows.set(
        conversationSourceKey({ kind: "memory-event", id: event.id }),
        index
      );
    }
    for (const summary of row.lcmSummaries) {
      targetRows.set(
        conversationSourceKey({ kind: "lcm-summary", id: summary.id }),
        index
      );
    }
  });
  return { rows, targetRows };
}
