import type { PersonalDesktopConversationRecall } from "@koed-labs/shared/personal-desktop";

function formatMemoryTime(timestamp: string) {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit"
      })
    : timestamp;
}

export function RecallCoverage({
  recall,
  indexAvailable
}: {
  recall?: PersonalDesktopConversationRecall | null;
  indexAvailable?: boolean;
}) {
  const searchable =
    recall && indexAvailable !== false ? recall.searchableCaptureCount : null;
  const captured = recall?.captureCount ?? 0;
  const known = searchable !== null && captured > 0;
  const uncovered = searchable === null ? 0 : captured - searchable;
  return (
    <section className="v1-conversation-recall" aria-label="Recall readiness">
      <div>
        <h2>Recall readiness</h2>
        <span>Personal Memory</span>
      </div>
      <div className="v1-conversation-coverage">
        {known && (
          <div className="v1-conversation-coverage-bar" aria-hidden="true">
            {searchable > 0 && (
              <i data-coverage="searchable" style={{ flexGrow: searchable }} />
            )}
            {uncovered > 0 && (
              <i data-coverage="capture" style={{ flexGrow: uncovered }} />
            )}
          </div>
        )}
        <span>
          {known
            ? `${searchable.toLocaleString()} of ${captured.toLocaleString()} captured messages searchable`
            : recall === undefined
              ? "Checking Recall…"
              : searchable === null
                ? "Recall readiness unavailable"
                : "No captured messages yet"}
        </span>
      </div>
      {known && recall?.latestSearchableAt && (
        <div className="v1-conversation-searchable-time">
          <span>Latest searchable</span>{" "}
          <time dateTime={recall.latestSearchableAt}>
            {formatMemoryTime(recall.latestSearchableAt)}
          </time>
        </div>
      )}
    </section>
  );
}
