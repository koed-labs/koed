import type { DesktopConversationTimelineItem } from "../../../desktop-conversation.js";
import { conversationTime } from "./presentation.js";

const timelineDay = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric"
});

export function timelineItemTime(item: DesktopConversationTimelineItem) {
  const event = item.kind === "event" ? item.event : item.events.at(-1);
  return event?.sourceEventTime ?? event?.timestamp ?? item.timestamp;
}

export function TimelineTime({
  value,
  showDate,
  searchable
}: {
  value: string;
  showDate: boolean;
  searchable?: boolean | undefined;
}) {
  const status =
    searchable === undefined
      ? null
      : searchable
        ? "Searchable in Personal Memory"
        : "Captured only";
  const timestamp = conversationTime(value, true);
  const date = new Date(value);
  return (
    <div className="v1-conversation-timeline-time">
      <div
        className="v1-conversation-time-label"
        title={status ? `${timestamp} · ${status}` : timestamp}
      >
        <time dateTime={value}>
          {showDate && !Number.isNaN(date.getTime()) && (
            <span className="v1-conversation-time-date">
              {timelineDay.format(date)}
            </span>
          )}
          <span>{conversationTime(value)}</span>
        </time>
        {status && <span className="sr-only">{status}</span>}
      </div>
      {status && (
        <span
          className="v1-recall-marker v1-conversation-recall-mark"
          data-searchable={searchable}
          aria-hidden="true"
        />
      )}
    </div>
  );
}
