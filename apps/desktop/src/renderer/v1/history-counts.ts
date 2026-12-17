import type { HistoricalIngestionProgress as Progress } from "@koed-labs/shared/historical-ingestion-progress";

// Combined rows retain the original checkpoints. A settled import can have
// saved outcomes while its sibling still has live indexing counts.
export type HistoryProgress = Progress & { sources?: readonly Progress[] };

// The legacy skipped count describes the root thread. A skipped root can
// contain retained history, so prefer the mutually exclusive family outcomes.
export function historyCounts(imports: readonly HistoryProgress[]) {
  let selected = 0,
    searchable = 0,
    pending = 0,
    partial = 0,
    skipped = 0;
  let known = imports.length > 0;
  for (const p of imports.flatMap((item) => item.sources ?? [item])) {
    const gaps = p.outcomes?.partiallyImported ?? 0;
    const omitted = p.outcomes?.skipped ?? p.skipped;
    partial += gaps;
    skipped += omitted;
    const total = p.selected;
    if (total === null) {
      known = false;
      continue;
    }
    selected += total;
    if (!total) continue;
    const indexing = p.activity?.indexing;
    // Stopped services and bounded status queries may have only the saved
    // outcomes. Those give an exact count only once every family is settled.
    const finished = p.outcomes?.fullyProcessed;
    if (!indexing) {
      if (finished != null && finished + gaps + omitted === total)
        searchable += finished;
      else known = false;
      continue;
    }
    // A window can change between the checkpoint and activity reads.
    if (
      indexing.indexed + gaps + omitted > total ||
      indexing.pendingSummaries > indexing.indexed
    ) {
      known = false;
      continue;
    }
    searchable += indexing.indexed;
    pending += indexing.pendingSummaries;
  }
  const progress = known
    ? {
        selected,
        searchable,
        pending,
        remaining: selected - searchable - partial - skipped
      }
    : null;
  return { progress, partial, skipped };
}

export type HistoryCounts = ReturnType<typeof historyCounts>;

export function importRatio(progress: HistoryCounts["progress"]) {
  return progress?.selected
    ? progress.searchable.toLocaleString() +
        "/" +
        progress.selected.toLocaleString()
    : null;
}
