import { describe, expect, it } from "vitest";
import {
  defaultComparisonSettings,
  phase0cComparison,
  preflightComparison
} from "./comparison.js";
import { analysisBudget, discoverRecommendations } from "./discovery.js";
import { recommendationFixture } from "./fixture.js";
import type { RecommendationSample } from "./input.js";

type Turn = {
  text: string;
  vector?: number[];
  leafChunks?: number[][];
};

function history(turns: Turn[]): RecommendationSample {
  const base = recommendationFixture();
  const sources: RecommendationSample["sources"][number][] = [];
  const prompts: RecommendationSample["prompts"][number][] = [];
  const nodes: RecommendationSample["nodes"][number][] = [];

  for (const [index, { text, vector, leafChunks }] of turns.entries()) {
    const session = base.sessions[index % base.sessions.length]!;
    const position = String(index).padStart(5, "0");
    const source = {
      id: `source-${position}`,
      sessionId: session.id,
      occurredAt: session.startedAt,
      access: session.access,
      kind: "user_turn" as const,
      logicalSubmissionId: `submission-${position}`,
      text
    };
    sources.push(source);
    prompts.push({
      sourceId: source.id,
      representation: {
        kind: "complete",
        text,
        wholeTurnEmbedding: vector
          ? { contract: base.contracts.prompt, values: vector }
          : undefined
      }
    });
    if (leafChunks) {
      nodes.push({
        ...source,
        id: `node-${position}`,
        kind: "leaf",
        status: "completed",
        currentRevision: "current",
        sourceIds: [source.id],
        summary: {
          schema_version: "lcm-semantic-summary-v1",
          title: "Synthetic evidence",
          summary_text: "The user requested a testing operation.",
          lexical_anchors: [text]
        },
        embeddings: leafChunks.map((values) => ({
          revision: "current",
          embedding: { contract: base.contracts.leaf, values }
        }))
      });
    }
  }
  return { ...base, sources, prompts, nodes };
}

describe("Phase 0C search and resource limits", () => {
  it("does no semantic work for 1,500 unique vectorless prompts and preserves exact repetition", () => {
    const input = history([
      ...Array.from({ length: 1_500 }, (_, index) => ({
        text: `Run tests with batch ${index}.`
      })),
      ...Array.from({ length: 3 }, () => ({ text: "Export the manifest." }))
    ]);
    const config = { ...defaultComparisonSettings, maxComparisons: 1 };
    const preflight = preflightComparison(input, config, "synthetic");
    expect(preflight.work).toMatchObject({
      upperBoundDotProducts: 0,
      withinDotProductBudget: true
    });
    expect(preflight.cohorts.full!.observations.promptGroupsWithoutVector).toBe(
      1_501
    );
    const { report } = phase0cComparison(input, config, "synthetic", false);
    expect(report.analysis.similarityComparisonsCharged).toBe(0);
    expect(report.cohorts.full!.runLengths).toMatchObject({
      A: { totalCandidates: 1 },
      B: { totalCandidates: 1 },
      C: { totalCandidates: 0 },
      D: { totalCandidates: 1 }
    });
  });

  function denseAndRare(size: number, withLeafChunks: boolean) {
    const rare = new Set([1, Math.floor(size / 2), size - 1]);
    return history(
      Array.from({ length: size }, (_, index) => {
        const z = ((index * 19937) % size) / size / 10;
        const vector = rare.has(index) ? [0, 1, 0, 0, 0] : [1, 0, z, 0, 0];
        const leafChunks = withLeafChunks
          ? [
              vector,
              [vector[0]!, vector[1]!, vector[2]!, 0.01, 0],
              [vector[0]!, vector[1]!, vector[2]!, 0, 0.02]
            ]
          : undefined;
        return { text: `Run tests with batch ${index}.`, vector, leafChunks };
      })
    );
  }

  it("matches the exhaustive reference's evidence on a 45-item cohort using bounded search", () => {
    const sample = denseAndRare(45, true);
    const bounded = discoverRecommendations(sample);
    const reference = discoverRecommendations(sample, { reference: true });
    for (const mode of ["B", "C", "D"] as const) {
      expect(bounded.runs[mode]).toHaveLength(2);
      expect(reference.runs[mode].map(({ id }) => id).sort()).toEqual(
        bounded.runs[mode].map(({ id }) => id).sort()
      );
      for (const item of bounded.runs[mode]) {
        const checked = reference.runs[mode].find(({ id }) => id === item.id)!;
        expect(item.coherence).toBeGreaterThanOrEqual(0.9);
        expect(item.coherence).toBeLessThanOrEqual(checked.coherence + 1e-12);
      }
    }
    expect(bounded.diagnostics.search.leaf.comparisons).toBeLessThan(
      reference.diagnostics.search.leaf.comparisons
    );
    expect(() =>
      discoverRecommendations(denseAndRare(65, false), { reference: true })
    ).toThrow(/Exhaustive reference/);
  });

  it("keeps a 1,497-member dense cluster and rare triple in the same action, including multi-chunk Leaves", () => {
    const input = denseAndRare(1_500, true);
    const budget = analysisBudget();
    const discovered = discoverRecommendations(input, { budget });
    for (const mode of ["B", "C", "D"] as const)
      expect(
        discovered.runs[mode]
          .map(({ submissionIds }) => submissionIds.length)
          .sort((a, b) => a - b)
      ).toEqual([3, 1_497]);
    const { search } = discovered.diagnostics;
    expect(search.prompt.boundedBuckets).toBe(1);
    expect(search.leaf.boundedBuckets).toBe(1);
    expect(search.leaf.radiusCertifiedAdmissions).toBeGreaterThan(1_400);
    expect(budget.comparisons).toBe(
      search.leaf.comparisons + search.prompt.comparisons
    );
    expect(budget.comparisons).toBeLessThan(20_000);
    const config = {
      ...defaultComparisonSettings,
      partition: "full-exploratory" as const,
      maxComparisons: 100_000
    };
    const checked = preflightComparison(input, config, "synthetic");
    expect(
      checked.cohorts.full!.upperBound.totalDotProducts
    ).toBeGreaterThanOrEqual(budget.comparisons);
    const shuffled = discoverRecommendations({
      ...input,
      sources: [...input.sources].reverse(),
      nodes: [...input.nodes].reverse(),
      prompts: [...input.prompts].reverse(),
      sessions: [...input.sessions].reverse()
    });
    expect(shuffled.runs).toEqual(discovered.runs);
    expect(shuffled.diagnostics).toEqual(discovered.diagnostics);
  });

  it("charges exact medoid selection at most linearly and avoids comparisons across incompatible actions", () => {
    const unique = Array.from({ length: 450 }, (_, index) => ({
      text: `Run experimental-task-${index}.`,
      vector: [1, 0, 0, 0, 0]
    }));
    const repeated = Array.from({ length: 900 }, (_, index) => ({
      text: "Run tests.",
      vector: [1, 0, (index % 100) / 1000, 0, 0]
    }));
    const sameAction = { text: "Please run tests.", vector: [1, 0, 0, 0, 0] };
    const config = {
      ...defaultComparisonSettings,
      partition: "full-exploratory" as const,
      maxComparisons: 902
    };
    const { report } = phase0cComparison(
      history([...unique, ...repeated, sameAction]),
      config,
      "synthetic",
      false
    );
    expect(report.analysis.similarityComparisonsCharged).toBe(901);
    expect(
      report.cohorts.full!.diagnostics.search.exactRepresentativeComparisons
    ).toBe(900);
    expect(report.cohorts.full!.runLengths.B.totalCandidates).toBe(1);
  });

  it("counts unsupported groups, missing actions, low similarity and incoherent links", () => {
    const x = [1, 0, 0, 0, 0];
    const y = [0.92, 0.39, 0, 0, 0];
    const z = [0.92, 0, 0.39, 0, 0];
    const input = history([
      { text: "Run tests.", vector: x },
      { text: "Please run tests.", vector: y },
      { text: "Always run tests.", vector: z },
      { text: "Great work, thanks.", vector: x },
      { text: "Export the manifest.", vector: x }
    ]);
    const { runs, diagnostics } = discoverRecommendations(input);
    expect(runs.B).toEqual([]);
    expect(diagnostics.search.prompt).toMatchObject({
      comparisons: 3,
      belowThreshold: 1,
      incoherentClusterRejections: 1
    });
    expect(diagnostics.support.promptBucketsRejected).toBe(1);
    expect(diagnostics.observations.promptGroupsWithoutRecognizedAction).toBe(
      1
    );
  });
});

describe("Phase 0C action compatibility", () => {
  const sameVector = [1, 0, 0, 0, 0];
  it.each([
    [
      "Use pnpm instead of npm.",
      "Please use pnpm for this repo.",
      "Always use pnpm here.",
      "Use npm here.",
      "Never use pnpm.",
      "Use pnpm only in production."
    ],
    [
      "Never edit a migration that has already run.",
      "Don't change an existing applied migration.",
      "Avoid modifying migrations that have already been applied.",
      "Edit an applied migration.",
      "Never edit a pending migration.",
      "Never edit an applied migration before deploy."
    ],
    [
      "Use the offline catalog instead of the remote catalog.",
      "Prefer the offline catalog over the remote catalog.",
      "Always use the offline catalog here.",
      "Use the remote catalog.",
      "Never use the offline catalog."
    ],
    [
      "Never alter a contract that has already been published.",
      "Avoid editing published contracts.",
      "Do not change an existing published contract.",
      "Edit published contracts.",
      "Never edit a deployed contract."
    ],
    [
      "Never use npm.",
      "Do not use npm.",
      "Please avoid using npm.",
      "Use npm.",
      "Never use pnpm."
    ]
  ])("groups compatible preferences and corrections (%s)", (...texts) => {
    const input = history(
      texts.map((text) => ({
        text,
        vector: sameVector,
        leafChunks: [sameVector]
      }))
    );
    const { runs } = discoverRecommendations(input);
    expect(runs.B.map(({ submissionIds }) => submissionIds.length)).toEqual([
      3
    ]);
    expect(runs.C.map(({ submissionIds }) => submissionIds.length)).toEqual([
      3
    ]);
    expect(runs.D.map(({ submissionIds }) => submissionIds.length)).toEqual([
      3
    ]);
  });

  it.each([
    [
      "Run tests after deploy.",
      "Run tests before deploy.",
      "Please run tests before deploy."
    ],
    [
      "Run tests, not the integration tests.",
      "Run tests.",
      "Please run tests."
    ],
    [
      "Use pnpm instead of npm in backend.",
      "Use pnpm instead of npm in frontend.",
      "Please use pnpm in frontend."
    ],
    [
      "Publish the package to private.",
      "Publish the package to public.",
      "Please publish the package to public."
    ],
    [
      "Format code using Prettier.",
      "Format code using Biome.",
      "Please format code using Biome."
    ]
  ])("preserves incompatible restrictions (%s)", (...texts) => {
    expect(
      discoverRecommendations(
        history(texts.map((text) => ({ text, vector: sameVector })))
      ).runs.B
    ).toHaveLength(0);
  });
});
