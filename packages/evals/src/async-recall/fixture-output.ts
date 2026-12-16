import type { Phase } from "./benchmark.js";

export function recallFixtureMemoryResult(
  phase: Phase,
  memory: string | null,
  detail: { response_detail?: unknown; include_evidence?: unknown } = {}
): Record<string, unknown> {
  const withEvidence =
    detail.include_evidence === true ||
    detail.response_detail === "with_evidence";
  const withCitations =
    withEvidence || detail.response_detail === "with_citations";
  return {
    markdown: memory ?? "No relevant memory found.",
    ...(withCitations
      ? { citations: memory === null ? [] : [{ sourceId: `fixture-${phase}` }] }
      : {}),
    ...(withEvidence
      ? {
          evidence:
            memory === null
              ? []
              : [{ sourceId: `fixture-${phase}`, summaryText: memory }]
        }
      : {})
  };
}

export function recallFixtureDiagnostics(): Record<string, unknown> {
  return {
    error: "Import timed out after a transient connection failure.",
    current_retry_count: 0
  };
}
