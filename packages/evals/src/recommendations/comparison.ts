import { createHash, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  discoverRecommendations,
  settings,
  type Candidate
} from "./discovery.js";
import { groupBy, prepareSample, type RecommendationSample } from "./input.js";
import { reviewTemplate, scoreReviews, type ReviewLabel } from "./review.js";

const modes = ["A", "B", "C", "D"] as const;
type Mode = (typeof modes)[number];
const cohortNames = ["full", "common", "partition", "partitionCommon"] as const;
type Cohort = (typeof cohortNames)[number];
export type ReviewPartition = "development" | "held-out";
export const comparisonVersion = "koed-recommendations-phase-0b-v1";
const reviewVersion = "koed-recommendations-review-v1";

export interface ComparisonSettings {
  partition: ReviewPartition;
  splitSeed: string;
  promptCosine: number;
  leafCosine: number;
  maxComparisons: number;
  maxAnalysisMs: number;
}

export const defaultComparisonSettings: ComparisonSettings = {
  partition: "held-out",
  splitSeed: "phase-0b-v1",
  promptCosine: settings.promptCosine,
  leafCosine: settings.leafCosine,
  maxComparisons: 1_000_000,
  maxAnalysisMs: 60_000
};

function byMode<T>(create: (mode: Mode) => T): Record<Mode, T> {
  return { A: create("A"), B: create("B"), C: create("C"), D: create("D") };
}

function byCohort<T>(create: (name: Cohort) => T): Record<Cohort, T> {
  return {
    full: create("full"),
    common: create("common"),
    partition: create("partition"),
    partitionCommon: create("partitionCommon")
  };
}

function subset(sample: RecommendationSample, sessions: ReadonlySet<string>) {
  const sources = sample.sources.filter(({ sessionId }) =>
    sessions.has(sessionId)
  );
  const sourceIds = new Set(sources.map(({ id }) => id));
  const matchingNodes = sample.nodes.filter(({ sessionId }) =>
    sessions.has(sessionId)
  );
  const nodes = matchingNodes.filter((node) =>
    node.sourceIds.every((id) => sourceIds.has(id))
  );
  return {
    sample: {
      ...sample,
      sessions: sample.sessions.filter(({ id }) => sessions.has(id)),
      sources,
      prompts: sample.prompts.filter(({ sourceId }) => sourceIds.has(sourceId)),
      nodes
    },
    nodesWithExcludedSources: matchingNodes.length - nodes.length
  };
}

export function reviewSplit(sample: RecommendationSample, seed: string) {
  const parent = new Map(sample.sessions.map(({ id }) => [id, id]));
  const root = (id: string) => {
    let head = id;
    while (parent.get(head) !== head) head = parent.get(head)!;
    let cursor = id;
    while (cursor !== head) {
      const next = parent.get(cursor)!;
      parent.set(cursor, head);
      cursor = next;
    }
    return head;
  };
  const byLogicalSource = groupBy(
    sample.sources.filter(
      ({ sessionId, logicalSubmissionId }) =>
        logicalSubmissionId && parent.has(sessionId)
    ),
    ({ logicalSubmissionId }) => logicalSubmissionId!
  );
  for (const group of byLogicalSource.values()) {
    const first = group[0]!.sessionId;
    for (const { sessionId } of group) {
      const left = root(first);
      const right = root(sessionId);
      if (left < right) parent.set(right, left);
      else if (right < left) parent.set(left, right);
    }
  }
  const development = new Set<string>();
  const heldOut = new Set<string>();
  for (const { id } of sample.sessions) {
    const bucket = createHash("sha256")
      .update(JSON.stringify([seed, root(id)]))
      .digest()
      .readUInt32BE(0);
    (bucket < 2 ** 31 ? development : heldOut).add(id);
  }
  return { development, heldOut };
}

export function latency(samples: readonly number[]) {
  const ordered = [...samples].sort((a, b) => a - b);
  const percentile = (fraction: number) =>
    ordered[Math.ceil(ordered.length * fraction) - 1] ?? null;
  return {
    samples: ordered.length,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95)
  };
}

function elapsed(start: number, cpu: NodeJS.CpuUsage) {
  const used = process.cpuUsage(cpu);
  return {
    elapsedMs: performance.now() - start,
    cpuMs: (used.user + used.system) / 1_000
  };
}

function experimentCosts() {
  const stages = new Map<string, ReturnType<typeof elapsed>>();
  const searches: Record<"B" | "C", number[]> = { B: [], C: [] };
  const initialRss = process.memoryUsage.rss();
  return {
    measureStage<T>(name: string, operation: () => T): T {
      const start = performance.now();
      const cpu = process.cpuUsage();
      const result = operation();
      stages.set(name, elapsed(start, cpu));
      return result;
    },
    observeQuery(mode: "B" | "C", elapsedMs: number) {
      searches[mode].push(elapsedMs);
    },
    results() {
      function add(...names: string[]) {
        return names.reduce(
          (total, name) => {
            const stage = stages.get(name)!;
            return {
              elapsedMs: total.elapsedMs + stage.elapsedMs,
              cpuMs: total.cpuMs + stage.cpuMs
            };
          },
          { elapsedMs: 0, cpuMs: 0 }
        );
      }
      return {
        method: "sum_of_measured_in_process_stages",
        runs: {
          A: add("prepare", "exactGroups", "A"),
          B: add("prepare", "exactGroups", "B"),
          C: add("prepare", "C"),
          D: add("prepare", "exactGroups", "B", "C", "merge")
        },
        semanticQueryLatency: {
          prompt: latency(searches.B),
          leaf: latency(searches.C)
        },
        addedCostDOverB: add("C", "merge"),
        rssAtStartBytes: initialRss,
        rssAtEndBytes: process.memoryUsage.rss()
      };
    }
  };
}

function coverage(sample: ReturnType<typeof prepareSample>) {
  const complete = new Set(
    [...sample.submissions.values()].map(({ sessionId }) => sessionId)
  );
  const vectors = new Set(
    [...sample.submissions.values()].flatMap((item) =>
      item.vector ? [item.sessionId] : []
    )
  );
  const leaves = new Set(sample.leaves.map(({ sessionId }) => sessionId));
  const both = [...vectors].filter((id) => leaves.has(id));
  const count = (number: number) => ({
    sessions: number,
    fraction: sample.sessions.size ? number / sample.sessions.size : null
  });
  return {
    eligibleSessions: sample.sessions.size,
    eligibleProjects: new Set(
      [...sample.sessions.values()].flatMap(({ projectIds }) => projectIds)
    ).size,
    completeSubmissions: sample.submissions.size,
    currentEmbeddedLeaves: sample.leaves.length,
    sessionsWithCompleteSubmissions: count(complete.size),
    sessionsWithPromptVectors: count(vectors.size),
    sessionsWithEmbeddedLeaves: count(leaves.size),
    sessionsWithBoth: count(both.length)
  };
}

function redactedExcerpt(text: string, anchor?: string) {
  const index = anchor ? Math.max(0, text.indexOf(anchor) - 25) : 0;
  const snippet = text.slice(index, index + 200);
  // Remove broad secret-bearing strings before applying per-pattern rules.
  if (
    /-----BEGIN |\b(?:password|passwd|secret|credential|authorization|api[_ -]?key|bearer|access[_ -]?token)\b/i.test(
      snippet
    )
  )
    return "[excerpt withheld]";
  return snippet
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(
      /https?:\/\/\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\/+|[a-z]:[\\/])[^\s,;]+|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[\w-]{16,}\b|\+?\d[\d ().-]{8,}\d/gi,
      "[redacted]"
    )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

function reviewEvidence(
  candidate: Candidate,
  sample: ReturnType<typeof prepareSample>
) {
  const sources = new Map<
    number,
    { session: number; actor: string; excerpt: string }
  >();
  const seen = new Set<string>();
  const leaves = new Map(sample.leaves.map((leaf) => [leaf.id, leaf]));
  for (const link of candidate.evidence) {
    if (seen.has(link.sessionId)) continue;
    const source = sample.sources.get(link.sourceId);
    if (!source) continue;
    const leaf = link.nodeId ? leaves.get(link.nodeId) : undefined;
    const anchor = leaf?.anchors.find((value) => source.text.includes(value));
    const submission = link.submissionId
      ? sample.submissions.get(link.submissionId)
      : undefined;
    const excerpt = redactedExcerpt(submission?.text ?? source.text, anchor);
    if (!excerpt) continue;
    seen.add(link.sessionId);
    sources.set(sources.size + 1, {
      session: sources.size + 1,
      actor: source.kind === "user_turn" ? "user" : "ai_client",
      excerpt
    });
    if (sources.size === 3) break;
  }
  return [...sources.values()];
}

const displayCandidate = z.strictObject({
  id: z.string().regex(/^candidate-[0-9a-f]{32}$/),
  origins: z.array(z.enum(["exact", "semantic_prompt", "lcm_leaf"])).min(1),
  submissions: z.number().int().nonnegative(),
  sessions: z.number().int().nonnegative(),
  projects: z.number().int().nonnegative()
});
const reviewRunSchema = z.array(displayCandidate).max(settings.reviewDepth);
const reviewCohortSchema = z.strictObject({
  A: reviewRunSchema,
  B: reviewRunSchema,
  C: reviewRunSchema,
  D: reviewRunSchema
});
const reviewManifestSchema = z.strictObject({
  version: z.literal(reviewVersion),
  runId: z.string().regex(/^[0-9a-f]{32}$/),
  provenance: z.enum(["synthetic", "authorized_personal_memory"]),
  partition: z.enum(["development", "held-out"]),
  displayBudget: z.literal(settings.displayBudget),
  ranking: z.strictObject({
    full: reviewCohortSchema,
    common: reviewCohortSchema,
    partition: reviewCohortSchema,
    partitionCommon: reviewCohortSchema
  }),
  digest: z.string().regex(/^[0-9a-f]{64}$/)
});

type ReviewManifest = z.infer<typeof reviewManifestSchema>;
type Ranked = ReviewManifest["ranking"];

function freezeDigest(data: Omit<ReviewManifest, "digest">) {
  // Canonicalize the parsed shape, including ranking order, before hashing.
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

function rankIds(ranking: Ranked[Cohort]) {
  return byMode((mode) => ranking[mode].map(({ id }) => id));
}

function precisionInterval(precision: number | null, n: number) {
  if (precision === null || !n) return null;
  const z95 = 1.95996398454;
  const coefficient = z95 ** 2 / n;
  const midpoint = (precision + coefficient / 2) / (1 + coefficient);
  const radius =
    (z95 * Math.sqrt((precision * (1 - precision) + coefficient / 4) / n)) /
    (1 + coefficient);
  return [Math.max(0, midpoint - radius), Math.min(1, midpoint + radius)];
}

function metricSummary(
  ranking: Ranked[Cohort],
  labels: readonly ReviewLabel[]
) {
  const ids = rankIds(ranking);
  const score = scoreReviews(ids, labels, settings.displayBudget);
  const byId = new Map(labels.map((label) => [label.candidateId, label]));
  const opportunities = (ranked: string[]) =>
    ranked.map((id) => byId.get(id)?.commonOpportunityId);
  const promptTop = new Set(
    opportunities(ids.B.slice(0, settings.displayBudget))
  );
  const promptLower = new Set(
    opportunities(ids.B.slice(settings.displayBudget))
  );
  const rankingImprovements = new Set(
    ids.D.slice(0, settings.displayBudget).flatMap((id) => {
      const label = byId.get(id);
      const opportunity = label?.commonOpportunityId;
      return opportunity &&
        label.coherentClaim &&
        label.sourceSupport &&
        label.useful &&
        promptLower.has(opportunity) &&
        !promptTop.has(opportunity)
        ? [opportunity]
        : [];
    })
  );
  const precision = (reviewIds: string[]) => {
    const judged = reviewIds.flatMap((id) => {
      const review = byId.get(id);
      return review?.coherentClaim != null && review.sourceSupport != null
        ? [review.coherentClaim && review.sourceSupport]
        : [];
    });
    const estimate = judged.length
      ? judged.filter(Boolean).length / judged.length
      : null;
    return {
      candidates: reviewIds.length,
      reviewed: judged.length,
      evidencePrecision: estimate,
      evidencePrecision95PercentWilsonInterval: precisionInterval(
        estimate,
        judged.length
      )
    };
  };
  return {
    ...score,
    comparison: {
      ...score.comparison,
      usefulRankingImprovementsAtTen:
        score.comparison.usefulAdditions !== null &&
        opportunities(ids.B).every(Boolean)
          ? rankingImprovements.size
          : null
    },
    evidencePrecisionIntervals: byMode((mode) => ({
      firstSlots: precision(ids[mode].slice(0, settings.displayBudget))
        .evidencePrecision95PercentWilsonInterval,
      reviewedList: precision(ids[mode])
        .evidencePrecision95PercentWilsonInterval
    })),
    promptSemanticPrecision: precision(
      ranking.B.filter(({ origins }) =>
        origins.includes("semantic_prompt")
      ).map(({ id }) => id)
    ),
    combinedLeafOnlyPrecision: precision(
      ranking.D.filter(
        ({ origins }) => origins.length === 1 && origins[0] === "lcm_leaf"
      ).map(({ id }) => id)
    )
  };
}

const labelSchema = z.strictObject({
  candidateId: displayCandidate.shape.id,
  commonOpportunityId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,50}$/)
    .nullable(),
  coherentClaim: z.boolean().nullable(),
  sourceSupport: z.boolean().nullable(),
  useful: z.boolean().nullable()
});
const labelsSchema = z.strictObject({
  version: z.literal(reviewVersion),
  runId: reviewManifestSchema.shape.runId,
  digest: reviewManifestSchema.shape.digest,
  labels: z.array(labelSchema).max(8 * settings.reviewDepth)
});

export function scoreFrozenComparison(report: unknown, packet: unknown) {
  const manifest = reviewManifestSchema.parse(
    z.object({ reviewManifest: z.unknown() }).parse(report).reviewManifest
  );
  const { digest, ...unsigned } = manifest;
  const labels = labelsSchema.parse(
    z.object({ review: z.unknown() }).parse(packet).review
  );
  if (
    freezeDigest(unsigned) !== digest ||
    labels.digest !== digest ||
    labels.runId !== manifest.runId
  )
    throw new Error("Review labels do not match the frozen ranking");
  const reviewable = new Set(
    ["partition", "partitionCommon"].flatMap((name) =>
      Object.values(
        manifest.ranking[name as "partition" | "partitionCommon"]
      ).flatMap((run) => run.map(({ id }) => id))
    )
  );
  if (
    labels.labels.some(({ candidateId }) => !reviewable.has(candidateId)) ||
    new Set(labels.labels.map(({ candidateId }) => candidateId)).size !==
      labels.labels.length
  )
    throw new Error("Review labels contain an unknown or duplicate candidate");
  return {
    version: comparisonVersion,
    runId: manifest.runId,
    partition: manifest.partition,
    provenance: manifest.provenance,
    reviewMetrics: byCohort((name) =>
      metricSummary(
        manifest.ranking[name],
        name === "partition" || name === "partitionCommon" ? labels.labels : []
      )
    ),
    decision: "human_decision_required"
  };
}

export function phase0bComparison(
  sample: RecommendationSample,
  config: ComparisonSettings,
  provenance: "synthetic" | "authorized_personal_memory",
  includeReviewExcerpts: boolean
) {
  const idSecret = randomBytes(32);
  const runId = randomBytes(16).toString("hex");
  const opaque = (text: string) =>
    createHmac("sha256", idSecret).update(text).digest("hex").slice(0, 32);
  const initial = prepareSample(sample);
  const covered = new Set(initial.leaves.map(({ sessionId }) => sessionId));
  const common = new Set(
    [...initial.submissions.values()].flatMap(({ sessionId, vector }) =>
      vector && covered.has(sessionId) ? [sessionId] : []
    )
  );
  const split = reviewSplit(sample, config.splitSeed);
  const selected =
    config.partition === "development" ? split.development : split.heldOut;
  const selectedCommon = new Set([...selected].filter((id) => common.has(id)));
  const cohorts = {
    full: { sample, nodesWithExcludedSources: 0 },
    common: subset(sample, common),
    partition: subset(sample, selected),
    partitionCommon: subset(sample, selectedCommon)
  };

  let comparisons = 0;
  const analysisStarted = performance.now();
  const reviewCandidates = new Map<
    string,
    { candidate: Candidate; sample: ReturnType<typeof prepareSample> }
  >();
  const results = byCohort((name) => {
    const cost = experimentCosts();
    const cohort = cohorts[name];
    const discovered = discoverRecommendations(cohort.sample, {
      promptCosine: config.promptCosine,
      leafCosine: config.leafCosine,
      measureStage: cost.measureStage,
      observeQuery: cost.observeQuery,
      chargeComparison: (count) => {
        comparisons += count;
        if (
          comparisons > config.maxComparisons ||
          performance.now() - analysisStarted > config.maxAnalysisMs
        )
          throw new Error(
            "Analysis exceeds a resource limit; narrow the approved scope"
          );
      }
    });
    const ranking = byMode((mode) =>
      discovered.runs[mode].slice(0, settings.reviewDepth).map((candidate) => {
        const id = `candidate-${opaque(candidate.id)}`;
        if (name === "partition" || name === "partitionCommon")
          reviewCandidates.set(id, { candidate, sample: discovered.sample });
        return {
          id,
          origins: candidate.origins,
          submissions: candidate.submissionIds.length,
          sessions: candidate.sessionIds.length,
          projects: candidate.projectIds.length
        };
      })
    );
    return {
      ranking,
      coverage: coverage(discovered.sample),
      exclusions: {
        ...discovered.sample.exclusions,
        node_crosses_cohort_or_unresolved: cohort.nodesWithExcludedSources
      },
      runLengths: byMode((mode) => ({
        totalCandidates: discovered.runs[mode].length,
        topSlots: Math.min(
          discovered.runs[mode].length,
          settings.displayBudget
        ),
        rankedForReview: ranking[mode].length
      })),
      overlap: discovered.overlap,
      cost: cost.results()
    };
  });
  const ranking = byCohort((name) => results[name].ranking);
  const unsigned = {
    version: reviewVersion,
    runId,
    provenance,
    partition: config.partition,
    displayBudget: settings.displayBudget,
    ranking
  } as const;
  const reviewManifest = { ...unsigned, digest: freezeDigest(unsigned) };

  const reviewable = [...reviewCandidates.keys()].sort((a, b) =>
    opaque(`review-${a}`).localeCompare(opaque(`review-${b}`))
  );
  const template = reviewTemplate({ A: reviewable, B: [], C: [], D: [] });
  const byCandidate = new Map(
    template.map((label) => [label.candidateId, label])
  );
  const { splitSeed: _splitSeed, ...reportedConfig } = config;
  return {
    report: {
      version: comparisonVersion,
      provenance,
      window: { from: sample.scope.from, untilExclusive: sample.scope.until },
      analysis: {
        ...settings,
        ...reportedConfig,
        similarityComparisonsCharged: comparisons,
        dimensions: {
          prompt: sample.contracts.prompt.dimensions,
          leaf: sample.contracts.leaf.dimensions
        }
      },
      split: {
        method: "seeded_logical_session_components_v1",
        developmentSessions: split.development.size,
        heldOutSessions: split.heldOut.size
      },
      cohorts: byCohort((name) => {
        const { ranking: _ranking, ...result } = results[name];
        return result;
      }),
      modelCalls: { newEmbeddings: 0, newSummaries: 0, aiClientCalls: 0 },
      unmeasured: {
        interactiveRecallImpact: null,
        databaseServerCpuOrMemory: null,
        approximateSearchRecall: null,
        queueLag: null
      },
      reviewManifest,
      reviewMetrics: byCohort((name) => metricSummary(ranking[name], []))
    },
    packet: {
      review: {
        version: reviewVersion,
        runId,
        digest: reviewManifest.digest,
        labels: reviewable.map((id) => byCandidate.get(id)!)
      },
      candidates: includeReviewExcerpts
        ? reviewable.map((id) => {
            const item = reviewCandidates.get(id)!;
            return {
              candidateId: id,
              kind: item.candidate.kind,
              submissions: item.candidate.submissionIds.length,
              sessions: item.candidate.sessionIds.length,
              projects: item.candidate.projectIds.length,
              evidence: reviewEvidence(item.candidate, item.sample)
            };
          })
        : []
    }
  };
}
