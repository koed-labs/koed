import { useCallback, useEffect, useMemo, useState } from "react";
import type { PersonalDesktopConversationRecallData } from "@koed-labs/shared/personal-desktop";
import type { DesktopConversationTimelineItem } from "../../../desktop-conversation.js";
import type { TimelineVisibleRange } from "../../conversation/VirtualizedTimeline.js";

const requestSize = 96;
const windowStep = 48;
const precedingMessages = 16;
const requestDelayMs = 120;
const messageId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type LoadTranscriptRecall = (
  transcriptIds: string[]
) => Promise<PersonalDesktopConversationRecallData>;

function capturedMessageId(row: DesktopConversationTimelineItem) {
  if (row.kind !== "event") return null;
  const event = row.event;
  if (
    (event.actor !== "user" &&
      event.actor !== "assistant" &&
      event.actor !== "agent") ||
    !messageId.test(event.id) ||
    event.invalidatedAt ||
    event.responseStreaming ||
    event.approvalDecisionDisplay ||
    event.transcriptDisplay ||
    event.activityDisplay ||
    event.eventType === "approval_activity" ||
    event.presentation?.reason === "live-owned-conversation-provider-output" ||
    event.presentation?.reason === "optimistic-owned-conversation-prompt"
  ) {
    return null;
  }
  return event.id;
}

export function useTranscriptRecall({
  rows,
  load,
  revision
}: {
  rows: readonly DesktopConversationTimelineItem[];
  load?: LoadTranscriptRecall;
  revision?: string;
}) {
  const [visibleStartId, setVisibleStartId] = useState<string | null>(null);
  const [lastRead, setLastRead] = useState<{
    load: LoadTranscriptRecall;
    result: PersonalDesktopConversationRecallData | null;
  } | null>(null);
  const onVisibleRangeChange = useCallback(
    (range: TimelineVisibleRange<DesktopConversationTimelineItem> | null) =>
      setVisibleStartId(range?.startItem.id ?? null),
    []
  );
  const transcript = useMemo(() => {
    const rankByRow = new Map<string, number>();
    const ids = new Set<string>();
    for (const row of rows) {
      rankByRow.set(row.id, ids.size);
      const id = capturedMessageId(row);
      if (id) ids.add(id);
    }
    return { rankByRow, ids: [...ids] };
  }, [rows]);
  const rank = transcript.rankByRow.get(visibleStartId ?? "") ?? 0;
  // Group nearby scrolling positions into overlapping requests. Keep the
  // row anchor by ID so inserted messages don't displace the visible window.
  const start = Math.max(
    0,
    Math.floor(rank / windowStep) * windowStep - precedingMessages
  );
  const requestedIds = useMemo(
    () => transcript.ids.slice(start, start + requestSize).join(","),
    [start, transcript.ids]
  );
  useEffect(() => {
    if (!load) return;
    let active = true;
    const timer = window.setTimeout(() => {
      const ids = requestedIds ? requestedIds.split(",") : [];
      void Promise.resolve()
        .then(() => load(ids))
        .then(
          (result) => {
            if (active) setLastRead({ load, result });
          },
          () => {
            if (active) setLastRead({ load, result: null });
          }
        );
    }, requestDelayMs);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [load, requestedIds, revision]);
  const result = lastRead?.load === load ? lastRead?.result : undefined;
  const recall =
    result === undefined ? undefined : (result?.conversations[0] ?? null);
  const coverage = useMemo<ReadonlyMap<string, boolean> | undefined>(() => {
    if (!result?.indexAvailable || !recall?.transcriptCoverage)
      return undefined;
    // Only report explicitly returned IDs which are still in the request
    // window. This drops invalidated or removed transcript items immediately.
    const requested = new Set(requestedIds.split(","));
    return new Map(
      recall.transcriptCoverage
        .filter(({ id }) => requested.has(id))
        .map(({ id, searchable }) => [id, searchable])
    );
  }, [recall, requestedIds, result?.indexAvailable]);
  return {
    coverage,
    recall,
    indexAvailable: result?.indexAvailable,
    onVisibleRangeChange
  };
}
