import { sortedUnique } from "./input.js";

export interface ReviewLabel {
  candidateId: string;
  commonOpportunityId: string | null;
  coherentClaim: boolean | null;
  sourceSupport: boolean | null;
  useful: boolean | null;
}

type Run = "A" | "B" | "C" | "D";
type RankedIds = Record<Run, readonly string[]>;

export function reviewTemplate(ranked: RankedIds): ReviewLabel[] {
  return sortedUnique(Object.values(ranked).flat()).map((candidateId) => ({
    candidateId,
    commonOpportunityId: null,
    coherentClaim: null,
    sourceSupport: null,
    useful: null
  }));
}

function knownEvidence(label: ReviewLabel | undefined): label is ReviewLabel & {
  coherentClaim: boolean;
  sourceSupport: boolean;
} {
  return label?.coherentClaim != null && label.sourceSupport != null;
}

function usefulOpportunity(label: ReviewLabel | undefined): string[] {
  return knownEvidence(label) &&
    label.coherentClaim &&
    label.sourceSupport &&
    label.useful === true &&
    label.commonOpportunityId
    ? [label.commonOpportunityId]
    : [];
}

export function scoreReviews(
  ranked: RankedIds,
  labels: readonly ReviewLabel[],
  budget: number
) {
  const byId = new Map(labels.map((label) => [label.candidateId, label]));
  if (byId.size !== labels.length)
    throw new Error("Duplicate candidate review");
  const summarize = (ids: readonly string[]) => {
    const reviews = ids.map((id) => byId.get(id));
    const evidence = reviews.filter(knownEvidence);
    const opportunities = reviews.flatMap((label) =>
      label?.commonOpportunityId ? [label.commonOpportunityId] : []
    );
    const useful = new Set(reviews.flatMap(usefulOpportunity));
    const usefulKnown =
      reviews.length > 0 &&
      reviews.every(
        (label) =>
          knownEvidence(label) &&
          label.useful != null &&
          Boolean(label.commonOpportunityId)
      );
    return {
      useful,
      opportunities: new Set(opportunities),
      usefulKnown,
      metrics: {
        displayed: ids.length,
        evidenceReviewed: evidence.length,
        evidencePrecision: evidence.length
          ? evidence.filter(
              ({ coherentClaim, sourceSupport }) =>
                coherentClaim && sourceSupport
            ).length / evidence.length
          : null,
        usefulOpportunities: usefulKnown ? useful.size : null,
        duplicateRate:
          ids.length && opportunities.length === ids.length
            ? (ids.length - new Set(opportunities).size) / ids.length
            : null
      }
    };
  };

  const summarizeRun = (ids: readonly string[]) => {
    const top = summarize(ids.slice(0, budget));
    const full = summarize(ids);
    return {
      top,
      full,
      metrics: {
        firstSlots: {
          ...top.metrics,
          emptySlots: budget - top.metrics.displayed
        },
        reviewedList: full.metrics
      }
    };
  };

  const a = summarizeRun(ranked.A);
  const b = summarizeRun(ranked.B);
  const c = summarizeRun(ranked.C);
  const d = summarizeRun(ranked.D);
  const difference = (left: Set<string>, right: Set<string>) =>
    [...left].filter((id) => !right.has(id)).length;
  const topKnown =
    (b.top.usefulKnown || !ranked.B.length) &&
    (d.top.usefulKnown || !ranked.D.length) &&
    (b.top.usefulKnown || d.top.usefulKnown);
  const usefulAdditions = topKnown
    ? difference(d.top.useful, b.top.opportunities)
    : null;
  const usefulDisplacements = topKnown
    ? difference(b.top.useful, d.top.opportunities)
    : null;

  return {
    runs: { A: a.metrics, B: b.metrics, C: c.metrics, D: d.metrics },
    comparison: {
      usefulAdditions,
      usefulDisplacements,
      netGain:
        usefulAdditions !== null && usefulDisplacements !== null
          ? usefulAdditions - usefulDisplacements
          : null,
      newDiscoveriesInC:
        c.full.usefulKnown && (b.full.usefulKnown || !ranked.B.length)
          ? difference(c.full.useful, b.full.opportunities)
          : null,
      promptReviewDepth: ranked.B.length
    }
  };
}
