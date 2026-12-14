import {
  compareIds,
  fingerprintVersion,
  groupBy,
  prepareSample,
  sortedUnique,
  type EmbeddedLeaf,
  type PreparedSample,
  type RecommendationSample,
  type SourceEvent,
  type Submission
} from "./input.js";
import {
  groundedAnchors,
  groundedProblems,
  isBoilerplate,
  requestAction,
  type Action
} from "./evidence.js";

import {
  searchBucket,
  searchDiagnostics,
  searchLimits,
  searchUpperBound,
  type SearchItem,
  type SearchOptions
} from "./similarity.js";

export const settings = {
  fingerprint: fingerprintVersion,
  promptCosine: 0.9,
  leafCosine: 0.9,
  minimumRequestSubmissions: 3,
  minimumRequestSessions: 2,
  minimumProblemSessions: 3,
  displayBudget: 10,
  reviewDepth: 50,
  combinedFirst: "prompt",
  rankVersion: "recommendations-phase-0c-v1",
  searchLimits,
  minimumMergeCoverage: 0.75,
  tieBreak: "ascending_identity",
  maxSourcesPerLeafAndAction: 3,
  promptRanking: {
    recurrence: { weight: 0.25, saturation: 10 },
    repeatedTokens: { weight: 0.25, saturation: 1_000 },
    sessionDiversity: { weight: 0.2, saturation: 10 },
    coherenceWeight: 0.2,
    recencyWeight: 0.1
  }
} as const;

type Origin = "exact" | "semantic_prompt" | "lcm_leaf";

interface Evidence {
  identity: string;
  sourceId: string;
  sessionId: string;
  occurredAt: string;
  submissionId?: string;
  nodeId?: string;
  anchor?: string;
}

interface CandidateInput {
  id: string;
  kind: "request" | "problem";
  action?: Action;
  origins: Origin[];
  evidence: Evidence[];
  representative: { kind: "submission" | "leaf"; id: string };
  coherence: number;
  leafCoherence: number | null;
  estimatedRepeatedTokens: number | null;
  repeatedTokensEstimated: boolean | null;
  score: number;
  boilerplate: boolean;
}

function withCounts(candidate: CandidateInput, sample: PreparedSample) {
  const evidenceGroups = groupBy(
    candidate.evidence,
    ({ identity }) => identity
  );
  const distinct = [...evidenceGroups.values()].map((observations) => {
    const earliest = observations.sort(
      (left, right) =>
        Date.parse(left.occurredAt) - Date.parse(right.occurredAt) ||
        compareIds(left.sourceId, right.sourceId)
    )[0]!;
    const submission = observations.find(({ submissionId }) => submissionId);
    return submission
      ? sample.submissions.get(submission.submissionId!)!
      : earliest;
  });
  const sessionIds = sortedUnique(distinct.map(({ sessionId }) => sessionId));
  const latest = Math.max(
    ...distinct.map(({ occurredAt }) => Date.parse(occurredAt))
  );
  const dates = sortedUnique(
    distinct.map(({ occurredAt }) =>
      new Date(occurredAt).toISOString().slice(0, 10)
    )
  );
  return {
    ...candidate,
    sourceIdentities: sortedUnique(evidenceGroups.keys()),
    submissionIds: sortedUnique(
      candidate.evidence.flatMap(({ submissionId }) =>
        submissionId ? [submissionId] : []
      )
    ),
    sessionIds,
    projectIds: sortedUnique(
      sessionIds.flatMap((id) => sample.sessions.get(id)!.projectIds)
    ),
    dateCount: dates.length,
    latest
  };
}

export type Candidate = ReturnType<typeof withCounts>;

function evidenceForSource(
  source: SourceEvent,
  submissionId?: string
): Evidence {
  return {
    identity:
      source.kind === "user_turn" && source.logicalSubmissionId
        ? JSON.stringify(["submission", source.logicalSubmissionId])
        : JSON.stringify(["event", source.id]),
    sourceId: source.id,
    sessionId: source.sessionId,
    occurredAt: source.occurredAt,
    submissionId
  };
}

function recency(latest: number, sample: PreparedSample): number {
  const from = Date.parse(sample.sample.scope.from);
  const until = Date.parse(sample.sample.scope.until);
  return (latest - from) / (until - from);
}

function scoreRequest(candidate: Candidate, sample: PreparedSample): number {
  const {
    recurrence,
    repeatedTokens,
    sessionDiversity,
    coherenceWeight,
    recencyWeight
  } = settings.promptRanking;
  return (
    recurrence.weight *
      Math.min(candidate.submissionIds.length / recurrence.saturation, 1) +
    repeatedTokens.weight *
      Math.min(
        (candidate.estimatedRepeatedTokens ?? 0) / repeatedTokens.saturation,
        1
      ) +
    sessionDiversity.weight *
      Math.min(candidate.sessionIds.length / sessionDiversity.saturation, 1) +
    coherenceWeight * candidate.coherence +
    recencyWeight * recency(candidate.latest, sample)
  );
}

interface ExactGroup {
  representative: Submission;
  submissions: Submission[];
  action?: Action;
}

function exactGroups(sample: PreparedSample): ExactGroup[] {
  return [
    ...groupBy(
      sample.submissions.values(),
      (submission) => submission.fingerprint
    ).values()
  ]
    .map((members) => {
      const submissions = members.sort((left, right) =>
        compareIds(left.id, right.id)
      );
      const representative = submissions[0]!;
      return {
        representative,
        submissions,
        action: requestAction(representative.text)
      };
    })
    .sort((left, right) =>
      compareIds(left.representative.id, right.representative.id)
    );
}

function vectorRepresentative(group: ExactGroup, options: SearchOptions) {
  const withVectors = group.submissions.filter(({ vector }) => vector);
  const first = withVectors[0]!;
  if (withVectors.length < 3) return first;
  // A unit-vector medoid maximizes its dot product with the vector sum.
  // This computes the same objective without enumerating its pairwise terms.
  const centroid = new Float64Array(first.vector!.length);
  for (const { vector } of withVectors) {
    options.checkpoint();
    for (const [index, value] of vector!.entries()) centroid[index]! += value;
  }
  let best = first;
  let maximum = -Infinity;
  options.charge(withVectors.length);
  for (const submission of withVectors) {
    options.checkpoint();
    let score = 0;
    for (const [index, value] of submission.vector!.entries())
      score += value * centroid[index]!;
    if (score > maximum) {
      maximum = score;
      best = submission;
    }
  }
  return best;
}

function promptCandidate(
  groups: ExactGroup[],
  sample: PreparedSample,
  chosen = groups[0]!,
  coherence = 1
): Candidate {
  const { action } = chosen;
  const representative =
    groups.length === 1 ? groups[0]!.submissions[0]! : chosen.representative;
  const descriptions = groups.flatMap(({ submissions }) => submissions);
  const origins: Origin[] = [];
  if (groups.some(({ submissions }) => submissions.length > 1))
    origins.push("exact");
  if (groups.length > 1) origins.push("semantic_prompt");
  const evidence = descriptions.map(({ sourceId, id }) =>
    evidenceForSource(sample.sources.get(sourceId)!, id)
  );
  const candidate = withCounts(
    {
      id: JSON.stringify([
        "prompt",
        sortedUnique(descriptions.map(({ id }) => id))
      ]),
      kind: "request",
      action,
      evidence,
      representative: { kind: "submission", id: representative.id },
      coherence,
      leafCoherence: null,
      origins,
      estimatedRepeatedTokens: descriptions.reduce(
        (total, item) =>
          total + (item.id === representative.id ? 0 : item.tokenCount),
        0
      ),
      repeatedTokensEstimated: descriptions.some(
        (item) => item.id !== representative.id && item.estimatedTokens
      ),
      score: 0,
      boilerplate: isBoilerplate(representative.text)
    },
    sample
  );
  return { ...candidate, score: scoreRequest(candidate, sample) };
}

interface SupportedLeaf {
  leaf: EmbeddedLeaf;
  action: Action;
  evidence: Evidence[];
}

function leafEvidence(
  leaf: EmbeddedLeaf,
  sample: PreparedSample,
  diagnostics: ReturnType<typeof discoveryDiagnostics>
): SupportedLeaf[] {
  const supported = leaf.sources.flatMap((source) => {
    const anchors = groundedAnchors(source.text, leaf.anchors);
    if (!anchors.length) {
      diagnostics.observations.leafSourcesWithoutGroundedAnchor++;
      return [];
    }
    const submission = sample.submissions.get(source.logicalSubmissionId ?? "");
    const request =
      source.kind === "user_turn" && submission?.sessionId === source.sessionId
        ? requestAction(submission.text)
        : undefined;
    const anchor =
      request && request === requestAction(source.text)
        ? anchors.find((value) => requestAction(value) === request)
        : undefined;
    if (request && anchor) {
      return [
        {
          action: request as Action,
          evidence: { ...evidenceForSource(source, submission?.id), anchor }
        }
      ];
    }
    const problems = groundedProblems(source.text, anchors);
    if (!problems.length) diagnostics.observations.leafSourcesWithWeakAnchors++;
    return problems.map(({ action, anchor }) => ({
      action,
      evidence: { ...evidenceForSource(source), anchor }
    }));
  });
  return [...groupBy(supported, ({ action }) => action).values()].map(
    (entries) => ({
      leaf,
      action: entries[0]!.action,
      evidence: [
        ...groupBy(entries, ({ evidence }) => evidence.identity).values()
      ]
        .slice(0, settings.maxSourcesPerLeafAndAction)
        .map(([entry]) => ({ ...entry!.evidence, nodeId: leaf.id }))
    })
  );
}

function summaryCandidate(
  group: SupportedLeaf[],
  representative: SupportedLeaf,
  coherence: number,
  sample: PreparedSample
) {
  const { action } = representative;
  return withCounts(
    {
      id: JSON.stringify([
        "leaf",
        action,
        sortedUnique(group.map(({ leaf }) => leaf.id))
      ]),
      kind: action.startsWith("problem:") ? "problem" : "request",
      action,
      origins: ["lcm_leaf"],
      evidence: group.flatMap(({ evidence }) => evidence),
      representative: { kind: "leaf", id: representative.leaf.id },
      coherence,
      leafCoherence: coherence,
      estimatedRepeatedTokens: null,
      repeatedTokensEstimated: null,
      score: 0,
      boilerplate: false
    },
    sample
  );
}

function rankPrompts(left: Candidate, right: Candidate): number {
  return (
    Number(left.boilerplate) - Number(right.boilerplate) ||
    right.score - left.score ||
    compareIds(left.id, right.id)
  );
}

function rankLeaves(left: Candidate, right: Candidate): number {
  return (
    right.sessionIds.length - left.sessionIds.length ||
    right.coherence - left.coherence ||
    right.latest - left.latest ||
    compareIds(left.id, right.id)
  );
}

function combinedCandidates(
  prompts: Candidate[],
  leaves: Candidate[],
  sample: PreparedSample,
  diagnostics: ReturnType<typeof discoveryDiagnostics>,
  checkpoint: () => void
) {
  // Prompt clusters partition submissions. Index shared evidence within each
  // action so a Leaf never scans unrelated candidates.
  const promptsBySource = new Map<string, Map<string, Candidate>>();
  for (const prompt of prompts) {
    if (!prompt.action) continue;
    let bySource = promptsBySource.get(prompt.action);
    if (!bySource) {
      bySource = new Map();
      promptsBySource.set(prompt.action, bySource);
    }
    for (const identity of prompt.sourceIdentities)
      bySource.set(identity, prompt);
  }
  const edges: { prompt: Candidate; leaf: Candidate }[] = [];
  const promptDegree = new Map<string, number>();
  const leafDegree = new Map<string, number>();
  for (const leaf of leaves) {
    checkpoint();
    const bySource = leaf.action && promptsBySource.get(leaf.action);
    if (!bySource) continue;
    const overlap = new Map<Candidate, number>();
    for (const identity of leaf.sourceIdentities) {
      const prompt = bySource.get(identity);
      if (prompt) overlap.set(prompt, (overlap.get(prompt) ?? 0) + 1);
    }
    if (!overlap.size) diagnostics.merges.leavesWithoutSharedSources++;
    for (const [prompt, shared] of overlap) {
      if (
        prompt.projectIds.length !== leaf.projectIds.length ||
        !prompt.projectIds.every(
          (project, index) => project === leaf.projectIds[index]
        )
      ) {
        diagnostics.merges.incompatibleScope++;
        continue;
      }
      if (
        shared < settings.minimumRequestSubmissions ||
        shared /
          Math.max(
            prompt.sourceIdentities.length,
            leaf.sourceIdentities.length
          ) <
          settings.minimumMergeCoverage
      ) {
        diagnostics.merges.weakOverlap++;
        continue;
      }
      edges.push({ prompt, leaf });
      promptDegree.set(prompt.id, (promptDegree.get(prompt.id) ?? 0) + 1);
      leafDegree.set(leaf.id, (leafDegree.get(leaf.id) ?? 0) + 1);
    }
  }
  const ambiguousKeys = [
    ...promptDegree.values(),
    ...leafDegree.values()
  ].filter((degree) => degree > 1).length;
  const replacements = new Map<string, Candidate>();
  let mergedPairs = 0;
  for (const { prompt, leaf } of edges) {
    checkpoint();
    if (promptDegree.get(prompt.id) !== 1 || leafDegree.get(leaf.id) !== 1) {
      diagnostics.merges.ambiguousPairs++;
      continue;
    }
    const combined = withCounts(
      {
        ...prompt,
        id: JSON.stringify(["combined", prompt.id, leaf.id]),
        origins: [...prompt.origins, ...leaf.origins],
        leafCoherence: leaf.leafCoherence,
        evidence: [...prompt.evidence, ...leaf.evidence]
      },
      sample
    );
    replacements.set(prompt.id, combined);
    replacements.set(leaf.id, combined);
    mergedPairs++;
  }

  const interleave = (first: Candidate[], second: Candidate[]) => {
    const ranked = new Map<string, Candidate>();
    const queues = [first, second].map((list) => list.values());
    let previousSize = -1;
    while (ranked.size !== previousSize) {
      previousSize = ranked.size;
      for (const queue of queues) {
        for (const entry of queue) {
          const candidate = replacements.get(entry.id) ?? entry;
          if (ranked.has(candidate.id)) continue;
          ranked.set(candidate.id, candidate);
          break;
        }
      }
    }
    return [...ranked.values()];
  };
  return {
    ranked: interleave(prompts, leaves),
    leafFirst: interleave(leaves, prompts),
    mergedPairs,
    ambiguousKeys
  };
}

type Stage =
  | "prepare"
  | "exactGroups"
  | "promptInputs"
  | "leafInputs"
  | "A"
  | "B"
  | "C"
  | "merge";

interface DiscoveryOptions {
  promptCosine?: number;
  leafCosine?: number;
  reference?: boolean;
  measureStage?: <T>(name: Stage, work: () => T) => T;
  observeQuery?: (mode: "B" | "C", elapsedMs: number) => void;
  budget?: ReturnType<typeof analysisBudget>;
}

function discoveryDiagnostics() {
  return {
    observations: {
      exactGroups: 0,
      promptGroupsWithoutVector: 0,
      promptGroupsWithoutRecognizedAction: 0,
      promptGroupsSearchable: 0,
      leafSourcesWithoutGroundedAnchor: 0,
      leafSourcesWithWeakAnchors: 0,
      leafActionObservations: 0
    },
    support: {
      exactGroupsRejected: 0,
      promptBucketsRejected: 0,
      promptGroupsRejected: 0,
      leafBucketsRejected: 0,
      leafGroupsRejected: 0
    },
    search: {
      exactRepresentativeComparisons: 0,
      prompt: searchDiagnostics(),
      leaf: searchDiagnostics()
    },
    merges: {
      leavesWithoutSharedSources: 0,
      incompatibleScope: 0,
      weakOverlap: 0,
      ambiguousPairs: 0
    }
  };
}

function promptSupport(submissions: readonly Submission[]) {
  return (
    submissions.length >= settings.minimumRequestSubmissions &&
    new Set(submissions.map(({ sessionId }) => sessionId)).size >=
      settings.minimumRequestSessions
  );
}

function leafSupport(units: SupportedLeaf[]) {
  const evidence = units.flatMap(({ evidence }) => evidence);
  const sessions = new Set(evidence.map(({ sessionId }) => sessionId)).size;
  return units[0]!.action.startsWith("problem:")
    ? sessions >= settings.minimumProblemSessions
    : sessions >= settings.minimumRequestSessions &&
        new Set(
          evidence.flatMap(({ submissionId }) =>
            submissionId ? [submissionId] : []
          )
        ).size >= settings.minimumRequestSubmissions;
}

function leafSearchItem(value: SupportedLeaf): SearchItem<SupportedLeaf> {
  return {
    value,
    id: value.leaf.id,
    vectors: value.leaf.vectors,
    sessionId: value.leaf.sessionId
  };
}

function promptInputs(
  groups: ExactGroup[],
  diagnostics: ReturnType<typeof discoveryDiagnostics>,
  checkpoint: () => void
) {
  const exactOnly: ExactGroup[] = [];
  const searchable: ExactGroup[] = [];
  diagnostics.observations.exactGroups = groups.length;
  for (const group of groups) {
    checkpoint();
    const vector = group.submissions.some((submission) => submission.vector);
    if (!vector) diagnostics.observations.promptGroupsWithoutVector++;
    if (!group.action)
      diagnostics.observations.promptGroupsWithoutRecognizedAction++;
    if (group.action && vector) searchable.push(group);
    else exactOnly.push(group);
  }
  diagnostics.observations.promptGroupsSearchable = searchable.length;
  // prepareSample admits exactly the frozen prompt and Leaf contracts,
  // respectively. Split each representation further by compatible action.
  const promptBuckets = [
    ...groupBy(searchable, ({ action }) => action!).values()
  ].filter((bucket) => {
    if (
      bucket.length > 1 &&
      promptSupport(bucket.flatMap(({ submissions }) => submissions))
    )
      return true;
    diagnostics.support.promptBucketsRejected++;
    exactOnly.push(...bucket);
    return false;
  });
  return { exactOnly, promptBuckets };
}

function leafInputs(
  sample: PreparedSample,
  diagnostics: ReturnType<typeof discoveryDiagnostics>,
  checkpoint: () => void
) {
  const supported = [...sample.leaves]
    .sort((left, right) => compareIds(left.id, right.id))
    .flatMap((leaf) => {
      checkpoint();
      const units = leafEvidence(leaf, sample, diagnostics);
      if (!units.length) sample.exclusions.node_no_action_evidence++;
      return units;
    });
  diagnostics.observations.leafActionObservations = supported.length;
  const leafBuckets = [
    ...groupBy(supported, ({ action }) => action).values()
  ].filter((units) => {
    if (leafSupport(units)) return true;
    diagnostics.support.leafBucketsRejected++;
    return false;
  });
  return leafBuckets;
}

export function inspectDiscoveryInput(
  sample: PreparedSample,
  checkpoint: () => void
) {
  const groups = exactGroups(sample);
  const diagnostics = discoveryDiagnostics();
  const { promptBuckets } = promptInputs(groups, diagnostics, checkpoint);
  const leafBuckets = leafInputs(sample, diagnostics, checkpoint);
  let representativeDotProducts = 0;
  let promptDotProducts = 0;
  let leafDotProducts = 0;
  for (const bucket of promptBuckets) {
    const items = bucket.map((value) => {
      const submissions = value.submissions.filter(({ vector }) => vector);
      if (submissions.length >= 3)
        representativeDotProducts += submissions.length;
      const first = submissions[0]!;
      return {
        value,
        id: first.id,
        vectors: [first.vector!],
        sessionId: first.sessionId
      };
    });
    promptDotProducts += searchUpperBound(items, false);
  }
  for (const bucket of leafBuckets)
    leafDotProducts += searchUpperBound(bucket.map(leafSearchItem), false);
  return {
    observations: diagnostics.observations,
    support: {
      ...diagnostics.support,
      qualifyingExactGroups: groups.filter(({ submissions }) =>
        promptSupport(submissions)
      ).length,
      eligiblePromptActionBuckets: promptBuckets.length,
      eligibleLeafActionBuckets: leafBuckets.length,
      largestPromptActionBucket: promptBuckets.reduce(
        (max, bucket) => Math.max(max, bucket.length),
        0
      ),
      largestLeafActionBucket: leafBuckets.reduce(
        (max, bucket) => Math.max(max, bucket.length),
        0
      )
    },
    upperBound: {
      representativeDotProducts,
      promptDotProducts,
      leafDotProducts,
      totalDotProducts:
        representativeDotProducts + promptDotProducts + leafDotProducts
    }
  };
}

export const defaultAnalysisLimits = {
  maxComparisons: 1_000_000,
  maxAnalysisMs: 60_000
};

export class AnalysisLimitError extends Error {
  constructor(
    readonly resource: "vector_dot_products" | "analysis_milliseconds",
    readonly limit: number
  ) {
    super(
      `Analysis exceeds a resource limit (${resource}, limit ${limit}); narrow the approved window or Project selection`
    );
  }
}

export function analysisBudget(limits = defaultAnalysisLimits) {
  let comparisons = 0;
  const started = performance.now();
  const checkpoint = () => {
    if (performance.now() - started > limits.maxAnalysisMs)
      throw new AnalysisLimitError(
        "analysis_milliseconds",
        limits.maxAnalysisMs
      );
  };
  return {
    checkpoint,
    charge(count: number) {
      checkpoint();
      if (comparisons + count > limits.maxComparisons)
        throw new AnalysisLimitError(
          "vector_dot_products",
          limits.maxComparisons
        );
      comparisons += count;
    },
    get comparisons() {
      return comparisons;
    }
  };
}

export function discoverRecommendations(
  input: RecommendationSample,
  options: DiscoveryOptions = {}
) {
  const measure = options.measureStage ?? ((_name, work) => work());
  const budget = options.budget ?? analysisBudget();
  const { checkpoint, charge } = budget;
  const searchOptions = (mode: "B" | "C"): SearchOptions => ({
    checkpoint,
    charge,
    reference: options.reference,
    observeQuery:
      options.observeQuery &&
      ((elapsedMs) => options.observeQuery?.(mode, elapsedMs))
  });
  const sample = measure("prepare", () => prepareSample(input));
  checkpoint();
  const groups = measure("exactGroups", () => exactGroups(sample));
  const diagnostics = discoveryDiagnostics();
  const exact = measure("A", () =>
    groups
      .flatMap((group) => {
        checkpoint();
        if (promptSupport(group.submissions))
          return [promptCandidate([group], sample)];
        diagnostics.support.exactGroupsRejected++;
        return [];
      })
      .sort(rankPrompts)
  );
  const inputs = measure("promptInputs", () =>
    promptInputs(groups, diagnostics, checkpoint)
  );
  const leafBuckets = measure("leafInputs", () =>
    leafInputs(sample, diagnostics, checkpoint)
  );
  const prompts = measure("B", () => {
    const search = searchOptions("B");
    const singleton = inputs.exactOnly.map((group) => ({
      members: [group],
      representative: group,
      coherence: 1
    }));
    const matched = inputs.promptBuckets.flatMap((bucket) => {
      const items = bucket.map((value) => {
        const representative = vectorRepresentative(value, {
          ...search,
          charge(count) {
            charge(count);
            diagnostics.search.exactRepresentativeComparisons += count;
          }
        });
        return {
          value: { ...value, representative },
          id: representative.id,
          vectors: [representative.vector!],
          sessionId: representative.sessionId
        };
      });
      return searchBucket(
        items,
        options.promptCosine ?? settings.promptCosine,
        false,
        search,
        diagnostics.search.prompt
      );
    });
    return [...singleton, ...matched]
      .flatMap(({ members, representative, coherence }) => {
        checkpoint();
        if (promptSupport(members.flatMap(({ submissions }) => submissions)))
          return [promptCandidate(members, sample, representative, coherence)];
        diagnostics.support.promptGroupsRejected++;
        return [];
      })
      .sort(rankPrompts);
  });
  const leaves = measure("C", () =>
    leafBuckets
      .flatMap((bucket) =>
        searchBucket(
          bucket.map(leafSearchItem),
          options.leafCosine ?? settings.leafCosine,
          true,
          searchOptions("C"),
          diagnostics.search.leaf
        ).flatMap(({ members, representative, coherence }) => {
          checkpoint();
          if (leafSupport(members))
            return [
              summaryCandidate(members, representative, coherence, sample)
            ];
          diagnostics.support.leafGroupsRejected++;
          return [];
        })
      )
      .sort(rankLeaves)
  );
  const combined = measure("merge", () =>
    combinedCandidates(prompts, leaves, sample, diagnostics, checkpoint)
  );
  checkpoint();
  return {
    sample,
    runs: { A: exact, B: prompts, C: leaves, D: combined.ranked },
    leafFirst: combined.leafFirst,
    overlap: {
      mergedPairs: combined.mergedPairs,
      ambiguousKeys: combined.ambiguousKeys
    },
    diagnostics
  };
}
