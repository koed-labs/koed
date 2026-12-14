import {
  discoverRecommendations,
  settings,
  type Candidate
} from "./discovery.js";
import { sortedUnique, type RecommendationSample } from "./input.js";
import { reviewTemplate, scoreReviews } from "./review.js";

function references(prefix: string, values: Iterable<string>) {
  const ids = new Map(
    sortedUnique(values).map((value, index) => [value, `${prefix}${index + 1}`])
  );
  return (id: string) => ids.get(id)!;
}

export function syntheticReport(input: RecommendationSample) {
  const { sample, runs, leafFirst, overlap, diagnostics } =
    discoverRecommendations(input);
  const candidateRef = references(
    "candidate-",
    Object.values(runs).flatMap((list) => list.map(({ id }) => id))
  );
  const submissionRef = references("submission-", sample.submissions.keys());
  const sessionRef = references("session-", sample.sessions.keys());
  const sourceRef = references("source-", sample.sources.keys());
  const projectRef = references("project-", input.scope.projectIds);
  const leafRef = references(
    "leaf-",
    sample.leaves.map(({ id }) => id)
  );
  const nodeRevisions = new Map(
    sample.leaves.map(({ id, revision }) => [
      id,
      JSON.stringify([revision, id])
    ])
  );
  const revisionRef = references("revision-", nodeRevisions.values());
  const identityRef = references(
    "evidence-",
    Object.values(runs).flatMap((list) =>
      list.flatMap(({ sourceIdentities }) => sourceIdentities)
    )
  );

  const project = (candidate: Candidate, index: number) => ({
    id: candidateRef(candidate.id),
    rank: index + 1,
    status: "unverified_candidate",
    kind: candidate.kind,
    matchOrigins: candidate.origins,
    qualifications: {
      minimumSubmissions:
        candidate.kind === "request"
          ? settings.minimumRequestSubmissions
          : null,
      minimumSessions:
        candidate.kind === "request"
          ? settings.minimumRequestSessions
          : settings.minimumProblemSessions,
      minimumPromptPairCosine: candidate.origins.includes("semantic_prompt")
        ? candidate.coherence
        : null,
      minimumLeafPairCosine: candidate.leafCoherence,
      compatibleActionScopeAndEvidence:
        candidate.origins.includes("lcm_leaf") &&
        candidate.origins.some((origin) => origin !== "lcm_leaf")
    },
    counts: {
      sources: candidate.sourceIdentities.length,
      submissions: candidate.submissionIds.length,
      sessions: candidate.sessionIds.length,
      projects: candidate.projectIds.length,
      dates: candidate.dateCount
    },
    projects: candidate.projectIds.map(projectRef),
    repeatedTokens: candidate.estimatedRepeatedTokens,
    repeatedTokensEstimated: candidate.repeatedTokensEstimated,
    representative: {
      kind: candidate.representative.kind,
      ref:
        candidate.representative.kind === "submission"
          ? submissionRef(candidate.representative.id)
          : leafRef(candidate.representative.id)
    },
    evidence: candidate.evidence.map((item) => ({
      identity: identityRef(item.identity),
      event: sourceRef(item.sourceId),
      session: sessionRef(item.sessionId),
      submission: item.submissionId ? submissionRef(item.submissionId) : null,
      leaf: item.nodeId
        ? {
            ref: leafRef(item.nodeId),
            currentRevision: revisionRef(nodeRevisions.get(item.nodeId)!)
          }
        : null,
      link: item.nodeId
        ? "action_with_exact_source_anchor"
        : "whole_user_submission"
    }))
  });

  const rows = (candidates: Candidate[]) => ({
    totalCandidates: candidates.length,
    displayedCount: Math.min(candidates.length, settings.displayBudget),
    ranked: candidates.slice(0, settings.reviewDepth).map(project)
  });
  const rankedIds = (candidates: Candidate[]) =>
    candidates.slice(0, settings.reviewDepth).map(({ id }) => candidateRef(id));
  const ranking = {
    A: rankedIds(runs.A),
    B: rankedIds(runs.B),
    C: rankedIds(runs.C),
    D: rankedIds(runs.D)
  };
  const submissionSessions = new Set(
    [...sample.submissions.values()].map(({ sessionId }) => sessionId)
  );
  const promptVectorSessions = new Set(
    [...sample.submissions.values()].flatMap(({ sessionId, vector }) =>
      vector ? [sessionId] : []
    )
  );
  const leafSessions = new Set(sample.leaves.map(({ sessionId }) => sessionId));
  const covered = (sessions: number) => ({
    sessions,
    fraction: sample.sessions.size ? sessions / sample.sessions.size : null
  });
  const displayed = runs.D.slice(0, settings.displayBudget);
  const both = displayed.filter(
    ({ origins }) => origins.includes("lcm_leaf") && origins.length > 1
  ).length;
  const summaryOnly = displayed.filter(
    ({ origins }) => origins.length === 1 && origins[0] === "lcm_leaf"
  ).length;
  return {
    version: "koed-recommendations-eval-v2",
    provenance: "hand_authored_synthetic_fixture",
    settings: {
      ...settings,
      window: {
        from: new Date(input.scope.from).toISOString(),
        untilExclusive: new Date(input.scope.until).toISOString()
      },
      embeddingContracts: {
        prompt: {
          ref: "contract-1",
          dimensions: input.contracts.prompt.dimensions
        },
        leaf: { ref: "contract-2", dimensions: input.contracts.leaf.dimensions }
      }
    },
    coverage: {
      inputSessions: input.sessions.length,
      inputProjects: new Set(input.scope.projectIds).size,
      inputEvents: input.sources.length,
      inputPromptObservations: input.prompts.length,
      inputNodes: input.nodes.length,
      eligibleSessions: sample.sessions.size,
      eligibleProjects: new Set(
        [...sample.sessions.values()].flatMap(({ projectIds }) => projectIds)
      ).size,
      completeSubmissions: sample.submissions.size,
      currentEmbeddedLeaves: sample.leaves.length,
      sessionsWithCompleteSubmissions: covered(submissionSessions.size),
      sessionsWithPromptVectors: covered(promptVectorSessions.size),
      sessionsWithEmbeddedLeaves: covered(leafSessions.size),
      sessionsWithPromptVectorsAndEmbeddedLeaves: covered(
        [...promptVectorSessions].filter((id) => leafSessions.has(id)).length
      )
    },
    exclusions: sample.exclusions,
    diagnostics,
    runs: {
      A: rows(runs.A),
      B: rows(runs.B),
      C: rows(runs.C),
      D: rows(runs.D)
    },
    overlap: {
      ...overlap,
      displayedPromptOnly: displayed.length - both - summaryOnly,
      displayedSummaryOnly: summaryOnly,
      displayedBoth: both,
      leafFirstDisplay: leafFirst
        .slice(0, settings.displayBudget)
        .map(({ id }) => candidateRef(id))
    },
    reviewTemplate: reviewTemplate(ranking),
    reviewMetrics: scoreReviews(ranking, [], settings.displayBudget),
    cost: {
      newEmbeddings: 0,
      newSummaries: 0,
      aiClientCalls: 0,
      interactiveRecallImpact: null
    }
  };
}
