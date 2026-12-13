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
  groundedProblemActions,
  isBoilerplate,
  requestAction,
  type Action
} from "./evidence.js";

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
  rankVersion: "recommendations-phase-0a-v1",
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

function cosine(left: readonly number[], right: readonly number[]): number {
  const dot = left.reduce(
    (sum, value, index) => sum + value * right[index]!,
    0
  );
  return Math.max(-1, Math.min(1, dot));
}

// Each new member must pass the threshold against every admitted member.
// This prevents a bridging pair from joining otherwise incompatible clusters.
function cluster<T>(
  ordered: readonly T[],
  threshold: number,
  similarity: (left: T, right: T) => number,
  observeQuery?: (elapsedMs: number) => void
): T[][] {
  const clusters: T[][] = [];
  for (const item of ordered) {
    const started =
      observeQuery && clusters.length ? performance.now() : undefined;
    const compatible = clusters
      .map((members) => ({
        members,
        minimum: Math.min(...members.map((member) => similarity(item, member)))
      }))
      .filter(({ minimum }) => minimum >= threshold)
      .sort((left, right) => right.minimum - left.minimum);
    if (started !== undefined) observeQuery?.(performance.now() - started);
    if (compatible[0]) compatible[0].members.push(item);
    else clusters.push([item]);
  }
  return clusters;
}

function medoid<T>(
  items: readonly T[],
  id: (item: T) => string,
  similarity: (left: T, right: T) => number
): T {
  return items
    .map((item) => ({
      item,
      sum: items.reduce(
        (total, member) =>
          total + (item === member ? 1 : similarity(item, member)),
        0
      )
    }))
    .sort(
      (left, right) =>
        right.sum - left.sum || compareIds(id(left.item), id(right.item))
    )[0]!.item;
}

function minimumSimilarity<T>(
  items: readonly T[],
  similarity: (left: T, right: T) => number
): number {
  let minimum = 1;
  for (const [index, left] of items.entries()) {
    for (const right of items.slice(index + 1)) {
      minimum = Math.min(minimum, similarity(left, right));
    }
  }
  return minimum;
}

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

function requestQualifies(counts: {
  submissionIds: string[];
  sessionIds: string[];
}): boolean {
  return (
    counts.submissionIds.length >= settings.minimumRequestSubmissions &&
    counts.sessionIds.length >= settings.minimumRequestSessions
  );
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

function exactGroups(
  sample: PreparedSample,
  chargeComparison?: (count: number) => void
): ExactGroup[] {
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
      const withVectors = submissions.filter(({ vector }) => vector);
      const representative = withVectors.length
        ? medoid(
            withVectors,
            ({ id }) => id,
            (left, right) => {
              chargeComparison?.(1);
              return cosine(left.vector!, right.vector!);
            }
          )
        : submissions[0]!;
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

function promptSimilarity(left: ExactGroup, right: ExactGroup): number {
  const { vector: a } = left.representative;
  const { vector: b } = right.representative;
  return a && b && left.action && left.action === right.action
    ? cosine(a, b)
    : -1;
}

function promptCandidate(
  groups: ExactGroup[],
  sample: PreparedSample,
  similarity = promptSimilarity
): Candidate {
  const descriptions = groups.flatMap(({ submissions }) => submissions);
  const { representative, action } = medoid(
    groups,
    (group) => group.representative.id,
    similarity
  );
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
      coherence: minimumSimilarity(groups, similarity),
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
  sample: PreparedSample
): SupportedLeaf[] {
  const supported = leaf.sources.flatMap((source) => {
    const anchors = groundedAnchors(source.text, leaf.anchors);
    if (!anchors.length) return [];
    const submission = sample.submissions.get(source.logicalSubmissionId ?? "");
    const request =
      source.kind === "user_turn" && submission?.sessionId === source.sessionId
        ? requestAction(submission.text)
        : undefined;
    const exactSourceRequest = requestAction(source.text);
    if (
      request &&
      request === exactSourceRequest &&
      anchors.some((anchor) => requestAction(anchor) === request)
    ) {
      return [
        {
          action: request as Action,
          evidence: evidenceForSource(source, submission?.id)
        }
      ];
    }
    return groundedProblemActions(source.text, anchors).map((action) => ({
      action,
      evidence: evidenceForSource(source)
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

function leafSimilarity(left: SupportedLeaf, right: SupportedLeaf): number {
  let strongest = -1;
  for (const a of left.leaf.vectors) {
    for (const b of right.leaf.vectors) {
      strongest = Math.max(strongest, cosine(a, b));
    }
  }
  return strongest;
}

function summaryCandidates(
  sample: PreparedSample,
  threshold: number,
  similarity: typeof leafSimilarity,
  observeQuery?: (elapsedMs: number) => void
): Candidate[] {
  const supported = sample.leaves
    .sort((left, right) => compareIds(left.id, right.id))
    .flatMap((leaf) => {
      const units = leafEvidence(leaf, sample);
      if (!units.length) sample.exclusions.node_no_action_evidence++;
      return units;
    });
  return [...groupBy(supported, ({ action }) => action).values()].flatMap(
    (units) =>
      cluster(units, threshold, similarity, observeQuery).flatMap((group) => {
        const representative = medoid(group, ({ leaf }) => leaf.id, similarity);
        const action = representative.action;
        const coherence = minimumSimilarity(group, (left, right) =>
          left.leaf.sessionId === right.leaf.sessionId
            ? 1
            : similarity(left, right)
        );
        const candidate = withCounts(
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
        const qualifies =
          candidate.kind === "request"
            ? requestQualifies(candidate)
            : candidate.sessionIds.length >= settings.minimumProblemSessions;
        return qualifies ? [candidate] : [];
      })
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

function mergeKey(candidate: Candidate): string | undefined {
  return (
    candidate.action &&
    JSON.stringify([
      candidate.kind,
      candidate.action,
      candidate.sourceIdentities
    ])
  );
}

function combinedCandidates(
  prompts: Candidate[],
  leaves: Candidate[],
  sample: PreparedSample
) {
  const byKey = (items: Candidate[]) =>
    groupBy(
      items.filter((candidate) => mergeKey(candidate) !== undefined),
      (candidate) => mergeKey(candidate)!
    );
  const promptGroups = byKey(prompts);
  const leafGroups = byKey(leaves);
  const replacements = new Map<string, Candidate>();
  let mergedPairs = 0;
  let ambiguousKeys = 0;
  for (const [key, promptGroup] of promptGroups) {
    const leafGroup = leafGroups.get(key);
    if (!leafGroup) continue;
    if (promptGroup.length !== 1 || leafGroup.length !== 1) {
      ambiguousKeys++;
      continue;
    }
    const [prompt] = promptGroup;
    const [leaf] = leafGroup;
    const combined = withCounts(
      {
        ...prompt!,
        id: JSON.stringify(["combined", prompt!.id, leaf!.id]),
        origins: [...prompt!.origins, ...leaf!.origins],
        leafCoherence: leaf!.leafCoherence,
        evidence: [...prompt!.evidence, ...leaf!.evidence]
      },
      sample
    );
    replacements.set(prompt!.id, combined);
    replacements.set(leaf!.id, combined);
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

type Stage = "prepare" | "exactGroups" | "A" | "B" | "C" | "merge";

interface DiscoveryOptions {
  promptCosine?: number;
  leafCosine?: number;
  measureStage?: <T>(name: Stage, work: () => T) => T;
  observeQuery?: (mode: "B" | "C", elapsedMs: number) => void;
  chargeComparison?: (pairCount: number) => void;
}

export function discoverRecommendations(
  input: RecommendationSample,
  options: DiscoveryOptions = {}
) {
  const measure = options.measureStage ?? ((_name, work) => work());
  const sample = measure("prepare", () => prepareSample(input));
  const groups = measure("exactGroups", () =>
    exactGroups(sample, options.chargeComparison)
  );
  const comparePrompts: typeof promptSimilarity = (left, right) => {
    options.chargeComparison?.(1);
    return promptSimilarity(left, right);
  };
  const compareLeaves: typeof leafSimilarity = (left, right) => {
    options.chargeComparison?.(
      left.leaf.vectors.length * right.leaf.vectors.length
    );
    return leafSimilarity(left, right);
  };
  const exact = measure("A", () =>
    groups
      .map((group) => promptCandidate([group], sample))
      .filter(requestQualifies)
      .sort(rankPrompts)
  );
  const prompts = measure("B", () =>
    cluster(
      groups,
      options.promptCosine ?? settings.promptCosine,
      comparePrompts,
      options.observeQuery &&
        ((elapsedMs) => options.observeQuery?.("B", elapsedMs))
    )
      .map((members) => promptCandidate(members, sample, comparePrompts))
      .filter(requestQualifies)
      .sort(rankPrompts)
  );
  const leaves = measure("C", () =>
    summaryCandidates(
      sample,
      options.leafCosine ?? settings.leafCosine,
      compareLeaves,
      options.observeQuery &&
        ((elapsedMs) => options.observeQuery?.("C", elapsedMs))
    ).sort(rankLeaves)
  );
  const combined = measure("merge", () =>
    combinedCandidates(prompts, leaves, sample)
  );
  return {
    sample,
    runs: { A: exact, B: prompts, C: leaves, D: combined.ranked },
    leafFirst: combined.leafFirst,
    overlap: {
      mergedPairs: combined.mergedPairs,
      ambiguousKeys: combined.ambiguousKeys
    }
  };
}
