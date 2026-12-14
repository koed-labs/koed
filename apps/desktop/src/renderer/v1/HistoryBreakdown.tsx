import type { HistoricalIngestionProgress } from "@koed-labs/shared/historical-ingestion-progress";
import type { HistoryCounts } from "./history-counts.js";

const format = (n: number) => n.toLocaleString();

// The sidebar calls out outstanding work. Settings also shows zero pending
// summaries and the record and embedding totals for the selected client.
export function HistoryBreakdown({
  counts: { progress, partial, skipped },
  inspection
}: {
  counts: HistoryCounts;
  inspection?: HistoricalIngestionProgress;
}) {
  const activity = inspection?.activity;
  const pending = progress?.pending;
  if (!inspection && !partial && !skipped && !pending) return null;
  return (
    <dl className="history-breakdown">
      {pending !== undefined && (inspection || pending > 0) && (
        <>
          <dt title="Searchable conversations with unfinished summaries">
            Awaiting summaries
          </dt>
          <dd>{format(pending)}</dd>
        </>
      )}
      {!progress && inspection?.outcomes && (
        <>
          <dt>Fully processed</dt>
          <dd>{format(inspection.outcomes.fullyProcessed)}</dd>
        </>
      )}
      {partial > 0 && (
        <>
          <dt>Partially imported</dt>
          <dd>{format(partial)}</dd>
        </>
      )}
      {skipped > 0 && (
        <>
          <dt>Skipped</dt>
          <dd>{format(skipped)}</dd>
        </>
      )}
      {activity && (
        <>
          <dt>Records read</dt>
          <dd>{format(activity.recordsRead)}</dd>
          <dt>Events embedded for Recall</dt>
          <dd>
            {format(activity.embedded)} of {format(activity.eligible)} eligible
          </dd>
        </>
      )}
    </dl>
  );
}
