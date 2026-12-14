import {
  antigravitySourceAdapters,
  antigravityTurnCompletionEvent,
  findAntigravitySourceAdapter
} from "@koed-labs/shared";

export const antigravityTurnCompletionSql = (alias: string): string => `
  coalesce((${alias}.source_event_type='${antigravityTurnCompletionEvent}'
    and ${alias}.metadata->>'semanticControl'='turn_completed'
    and (${antigravitySourceAdapters
      .map(
        ({ sourceKind, sourceAdapterVersion }) =>
          `(${alias}.source_kind='${sourceKind}' and ${alias}.source_adapter_version='${sourceAdapterVersion}')`
      )
      .join(" or ")})), false)
`;

export const isAntigravityTurnCompletion = (item: {
  source_kind: string;
  source_adapter_version?: string;
  source_event_type: string | null;
  metadata?: unknown;
}): boolean => {
  const adapter = findAntigravitySourceAdapter(item.source_kind);
  return Boolean(
    adapter &&
    item.source_adapter_version === adapter.sourceAdapterVersion &&
    item.source_event_type === antigravityTurnCompletionEvent &&
    item.metadata &&
    typeof item.metadata === "object" &&
    "semanticControl" in item.metadata &&
    item.metadata.semanticControl === "turn_completed"
  );
};
