import { describe, expect, it } from "vitest";
import { discoverRecommendations } from "./discovery.js";
import { recommendationFixture } from "./fixture.js";
import { normalizePrompt, type RecommendationSample } from "./input.js";
import { syntheticReport } from "./report.js";

type TestSample = {
  [
    Key in keyof RecommendationSample
  ]: RecommendationSample[Key] extends readonly (infer Entry)[]
    ? Entry[]
    : RecommendationSample[Key];
};

function fixture(): TestSample {
  const sample = structuredClone(recommendationFixture());
  return {
    ...sample,
    nodes: [...sample.nodes],
    prompts: [...sample.prompts],
    sessions: [...sample.sessions],
    sources: [...sample.sources]
  };
}

function counts(sample: RecommendationSample) {
  const { runs } = discoverRecommendations(sample);
  return [runs.A.length, runs.B.length, runs.C.length, runs.D.length];
}

function changePrompt(sample: TestSample, sourceId: string, text: string) {
  const index = sample.prompts.findIndex(
    (prompt) => prompt.sourceId === sourceId
  );
  const prompt = sample.prompts[index]!;
  if (prompt.representation.kind !== "complete")
    throw new Error("Expected a complete prompt");
  sample.prompts[index] = {
    ...prompt,
    representation: { ...prompt.representation, text }
  };
  const sourceIndex = sample.sources.findIndex(({ id }) => id === sourceId);
  sample.sources[sourceIndex] = { ...sample.sources[sourceIndex]!, text };
}

function permute<T>(items: readonly T[]): T[] {
  return [
    ...items.filter((_, index) => index % 2),
    ...items.filter((_, index) => index % 2 === 0)
  ].reverse();
}

describe("Phase 0A recommendations fixture", () => {
  it("discovers release notes, a shared pull request, and a summary-only problem", () => {
    const report = syntheticReport(fixture());
    expect(
      Object.values(report.runs).map(({ totalCandidates }) => totalCandidates)
    ).toEqual([1, 2, 2, 3]);
    expect(report.overlap).toMatchObject({
      mergedPairs: 1,
      displayedPromptOnly: 1,
      displayedSummaryOnly: 1,
      displayedBoth: 1
    });
    expect(report.runs.A.ranked[0]!.matchOrigins).toEqual(["exact"]);
    const combined = report.runs.D.ranked.find(
      ({ matchOrigins }) => matchOrigins.length === 2
    )!;
    expect(combined.matchOrigins).toEqual(["semantic_prompt", "lcm_leaf"]);
    expect(combined.counts).toEqual({
      sources: 3,
      submissions: 3,
      sessions: 3,
      projects: 2,
      dates: 3
    });
    expect(combined.qualifications).toMatchObject({
      compatibleActionScopeAndEvidence: true
    });
    expect(combined.qualifications.minimumPromptPairCosine).toBeGreaterThan(
      0.9
    );
    expect(combined.qualifications.minimumLeafPairCosine).toBeGreaterThan(0.9);
    expect(combined.evidence).toHaveLength(6);
    expect(
      new Set(combined.evidence.map(({ identity }) => identity)).size
    ).toBe(3);
    const problem = report.runs.D.ranked.find(
      ({ kind }) => kind === "problem"
    )!;
    expect(problem.counts).toMatchObject({
      sources: 3,
      submissions: 0,
      sessions: 3
    });
    expect(
      problem.evidence.every(({ leaf, submission }) => leaf && !submission)
    ).toBe(true);
    expect(
      report.runs.D.ranked.every(
        ({ status }) => status === "unverified_candidate"
      )
    ).toBe(true);
    expect(report.coverage).toMatchObject({
      eligibleSessions: 9,
      sessionsWithCompleteSubmissions: { sessions: 9, fraction: 1 },
      sessionsWithPromptVectors: { sessions: 6, fraction: 6 / 9 },
      sessionsWithEmbeddedLeaves: { sessions: 6, fraction: 6 / 9 },
      sessionsWithPromptVectorsAndEmbeddedLeaves: {
        sessions: 6,
        fraction: 6 / 9
      }
    });
    expect(report.reviewMetrics.comparison.netGain).toBeNull();
    expect(report.reviewMetrics.runs.D.firstSlots.evidencePrecision).toBeNull();
  });

  it("exports only opaque references and preserves rank under input shuffling", () => {
    const sample = fixture();
    const report = syntheticReport(sample);
    const serialized = JSON.stringify(report);
    for (const prohibited of [
      sample.scope.id,
      ...sample.scope.projectIds,
      ...sample.sources.flatMap(({ id, text, logicalSubmissionId }) => [
        id,
        text,
        logicalSubmissionId ?? id
      ]),
      ...sample.sessions.map(({ id }) => id),
      ...sample.nodes.flatMap(({ id, summary, currentRevision }) => [
        id,
        currentRevision,
        summary!.summary_text,
        ...summary!.lexical_anchors
      ]),
      sample.contracts.prompt.model,
      "semantic_prompt:",
      '"values":',
      '"embedding":'
    ]) {
      expect(serialized).not.toContain(prohibited);
    }
    const shuffled = {
      ...sample,
      sessions: permute(sample.sessions),
      prompts: permute(sample.prompts),
      sources: permute(sample.sources),
      nodes: permute(sample.nodes).map((node) => ({
        ...node,
        embeddings: permute(node.embeddings),
        sourceIds: permute(node.sourceIds)
      }))
    };
    expect(syntheticReport(shuffled)).toEqual(report);
  });

  it("reports empty input, including unknown zero-denominator coverage and review", () => {
    const sample = {
      ...fixture(),
      sessions: [],
      sources: [],
      prompts: [],
      nodes: []
    };
    const report = syntheticReport(sample);
    expect(Object.values(report.runs).map(({ ranked }) => ranked)).toEqual([
      [],
      [],
      [],
      []
    ]);
    expect(report.coverage.sessionsWithCompleteSubmissions).toEqual({
      sessions: 0,
      fraction: null
    });
    expect(report.reviewTemplate).toEqual([]);
    expect(report.reviewMetrics.runs.D.firstSlots).toMatchObject({
      emptySlots: 10,
      usefulOpportunities: null
    });
    expect(report.reviewMetrics.comparison.netGain).toBeNull();
  });

  it("normalizes only NFC, line endings and outer whitespace", () => {
    expect(normalizePrompt("  Pre\u0301pare\r\n  notes.\r\n")).toBe(
      "Prépare\n  notes."
    );
    expect(normalizePrompt("Please review Acme-13.")).not.toBe(
      normalizePrompt("Please review Acme-14")
    );
    expect(normalizePrompt("Open the PR.")).not.toBe(
      normalizePrompt("Do not open the PR.")
    );
    expect(normalizePrompt("Draft a PR.")).not.toBe(
      normalizePrompt("draft a PR.")
    );
  });

  it("deduplicates retries and counts genuine repeats even within a session", () => {
    const sample = fixture();
    const original = sample.sources[0]!;
    const originalPrompt = sample.prompts[0]!;
    sample.sources.push({ ...original, id: "retry-event" });
    sample.prompts.push({ ...originalPrompt, sourceId: "retry-event" });
    const releaseAcrossThree = discoverRecommendations(sample);
    expect(releaseAcrossThree.runs.A[0]!.submissionIds).toHaveLength(3);
    expect(
      releaseAcrossThree.sample.exclusions.prompt_redundant_observation
    ).toBe(1);

    sample.sessions = sample.sessions.filter(
      ({ id }) => id !== sample.sessions[6]!.id
    );
    expect(discoverRecommendations(sample).runs.A).toEqual([]);
    sample.sources.push({
      ...original,
      id: "second-event",
      logicalSubmissionId: "second-input"
    });
    sample.prompts.push({ ...originalPrompt, sourceId: "second-event" });
    const releaseAcrossTwo = discoverRecommendations(sample).runs.A[0]!;
    expect(releaseAcrossTwo.submissionIds).toHaveLength(3);
    expect(releaseAcrossTwo.sessionIds).toHaveLength(2);
  });

  it("does not stitch overlapping Projection chunks or compare their vectors", () => {
    const sample = fixture();
    const original = sample.prompts[0]!;
    const source = sample.sources[0]!;
    sample.sources.push({
      ...source,
      id: "chunk-2",
      text: "release notes for the next version."
    });
    sample.prompts.push({
      sourceId: "chunk-2",
      representation: {
        kind: "projection_chunk",
        index: 1,
        count: 2,
        chunkEmbedding: {
          contract: sample.contracts.prompt,
          values: [1, 0, 0, 0, 0]
        }
      }
    });
    expect(counts(sample)).toEqual([1, 2, 2, 3]);
    sample.prompts[0] = {
      sourceId: original.sourceId,
      representation: {
        kind: "projection_chunk",
        index: 0,
        count: 2,
        chunkEmbedding: {
          contract: sample.contracts.prompt,
          values: [1, 0, 0, 0, 0]
        }
      }
    };
    const result = discoverRecommendations(sample);
    expect(result.sample.exclusions.prompt_incomplete_submission).toBe(1);
    expect(result.sample.submissions.has(source.logicalSubmissionId!)).toBe(
      false
    );
    expect(result.runs.A).toEqual([]);
  });

  it("keeps compatible whole-turn evidence available when chunk observations also exist", () => {
    const sample = fixture();
    const original = sample.prompts[1]!;
    sample.prompts.push({
      sourceId: original.sourceId,
      representation: { kind: "projection_chunk", index: 1, count: 2 }
    });
    expect(counts(sample)).toEqual([1, 2, 2, 3]);
  });

  it("does not count additional chunks, retries from one session, or a Rollup as independent Leaves", () => {
    const sample = fixture();
    const original = sample.nodes[1]!;
    sample.nodes[1] = {
      ...original,
      embeddings: [
        {
          revision: original.currentRevision,
          embedding: {
            contract: sample.contracts.leaf,
            values: [0, 0, 1, 0, 0]
          }
        },
        ...original.embeddings,
        ...original.embeddings
      ]
    };
    sample.nodes.push({ ...original, id: "another-leaf-in-same-session" });
    sample.nodes.push({
      ...original,
      id: "rollup",
      kind: "rollup",
      sourceIds: sample.nodes.flatMap(({ sourceIds }) => sourceIds)
    });
    const result = discoverRecommendations(sample);
    expect(counts(sample)).toEqual([1, 2, 2, 3]);
    expect(
      result.runs.C.find(({ kind }) => kind === "problem")!.sessionIds
    ).toHaveLength(3);
    expect(result.sample.exclusions.node_rollup).toBe(1);
    // Two sessions are insufficient even when the remaining session has two Leaves.
    sample.nodes.splice(5, 1);
    expect(
      discoverRecommendations(sample).runs.C.map(({ kind }) => kind)
    ).toEqual(["request"]);
  });

  it("excludes a superseded summary embedding until a current compatible chunk exists", () => {
    const sample = fixture();
    const node = sample.nodes[1]!;
    sample.nodes[1] = { ...node, currentRevision: "replacement" };
    const result = discoverRecommendations(sample);
    expect(result.sample.exclusions).toMatchObject({
      node_embedding_stale: 1,
      node_no_current_embedding: 1
    });
    expect(result.runs.C.map(({ kind }) => kind)).toEqual(["request"]);
    sample.nodes[1] = {
      ...sample.nodes[1]!,
      embeddings: [
        ...node.embeddings,
        { ...node.embeddings[0]!, revision: "replacement" }
      ]
    };
    expect(counts(sample)).toEqual([1, 2, 2, 3]);
  });

  it("requires every Leaf source to be resolvable even when a different source supports a claim", () => {
    const sample = fixture();
    const node = sample.nodes[1]!;
    sample.nodes[1] = {
      ...node,
      sourceIds: [...node.sourceIds, "missing-event"]
    };
    const result = discoverRecommendations(sample);
    expect(result.sample.exclusions.node_unresolved_source).toBe(1);
    expect(result.runs.C.map(({ kind }) => kind)).toEqual(["request"]);
  });

  it.each([
    { personal: false },
    { permitted: false },
    { captureAllowed: false },
    { retained: false },
    { deleted: true },
    { scopeId: "different-owner" }
  ])("excludes a disallowed event and its Leaf (%j)", (blocked) => {
    const sample = fixture();
    const node = sample.nodes[0]!;
    const source = sample.sources.find(({ id }) => id === node.sourceIds[0])!;
    const index = sample.sources.indexOf(source);
    sample.sources[index] = {
      ...source,
      access: { ...source.access, ...blocked }
    };
    const result = discoverRecommendations(sample);
    expect(result.sample.exclusions.source_scope_or_access).toBe(1);
    expect(result.sample.exclusions.node_unresolved_source).toBe(1);
    expect(result.runs.B).toHaveLength(1);
    expect(result.runs.C.map(({ kind }) => kind)).toEqual(["problem"]);
  });

  it("filters Project and exclusive time bounds before matching", () => {
    const sample = fixture();
    sample.sessions[0] = {
      ...sample.sessions[0]!,
      projectIds: ["other-project"]
    };
    const noProject = discoverRecommendations(sample);
    expect(noProject.sample.exclusions.session_scope).toBe(1);
    expect(noProject.runs.A).toEqual([]);
    sample.sources[4] = {
      ...sample.sources[4]!,
      occurredAt: sample.scope.until
    };
    const atEnd = discoverRecommendations(sample);
    expect(atEnd.sample.exclusions.source_outside_window).toBe(1);
  });

  it.each([
    "approval_activity",
    "hidden_reasoning",
    "injected_context",
    "tool_output"
  ] as const)("cannot support a user request with %s", (kind) => {
    const sample = fixture();
    sample.sources[0] = { ...sample.sources[0]!, kind };
    const result = discoverRecommendations(sample);
    expect(
      result.sample.exclusions.prompt_source_unavailable_or_ineligible
    ).toBe(1);
    expect(result.runs.A).toEqual([]);
  });

  it("rejects incompatible prompt and summary embeddings independently and preserves exact matches", () => {
    const sample = fixture();
    const prompt = sample.prompts[1]!;
    if (prompt.representation.kind !== "complete")
      throw new Error("Expected complete prompt");
    sample.prompts[1] = {
      ...prompt,
      representation: {
        ...prompt.representation,
        wholeTurnEmbedding: {
          contract: { ...sample.contracts.prompt, revision: "different" },
          values: [1, 0, 0, 0, 0]
        }
      }
    };
    const node = sample.nodes[1]!;
    sample.nodes[1] = {
      ...node,
      embeddings: [
        {
          revision: node.currentRevision,
          embedding: {
            contract: sample.contracts.leaf,
            values: [0, 0, 0, 0, 0]
          }
        }
      ]
    };
    const result = discoverRecommendations(sample);
    expect(result.sample.exclusions).toMatchObject({
      prompt_embedding_incompatible: 1,
      node_embedding_incompatible: 1
    });
    expect(counts(sample)).toEqual([1, 1, 1, 2]);
    expect(result.runs.A[0]!.id).toBe(result.runs.B[0]!.id);
    expect(result.runs.C.map(({ kind }) => kind)).toEqual(["request"]);
  });

  it.each([
    "Review the PR with a summary and test plan.",
    "Open the PR with a summary and test plan.",
    "Never prepare the PR with a summary and test plan.",
    "Prepare the PR with a summary and test plan for KOED-42."
  ])(
    "keeps highly similar but incompatible prompt actions apart (%s)",
    (text) => {
      const sample = fixture();
      changePrompt(sample, sample.prompts[1]!.sourceId, text);
      expect(
        discoverRecommendations(sample).runs.B.map(({ origins }) => origins)
      ).toEqual([["exact"]]);
    }
  );

  it("keeps an anchored term or a negated issue out of summary findings", () => {
    const sample = fixture();
    const node = sample.nodes[1]!;
    const problemSource = sample.sources.findIndex(
      ({ id }) => id === node.sourceIds[1]
    );
    sample.sources[problemSource] = {
      ...sample.sources[problemSource]!,
      text: "We verified that no migrations ran out of order."
    };
    let result = discoverRecommendations(sample);
    expect(result.sample.exclusions.node_no_action_evidence).toBe(1);
    expect(result.runs.C.map(({ kind }) => kind)).toEqual(["request"]);
    sample.nodes[1] = {
      ...node,
      summary: { ...node.summary!, lexical_anchors: ["migrations"] }
    };
    result = discoverRecommendations(sample);
    expect(result.runs.C.map(({ kind }) => kind)).toEqual(["request"]);
  });

  it("keeps one logical source, session and date when a Leaf cites its retry", () => {
    const sample = fixture();
    const node = sample.nodes[0]!;
    const source = sample.sources.find(({ id }) => id === node.sourceIds[0])!;
    sample.sources.push({
      ...source,
      id: "later-replica-of-the-same-submission",
      occurredAt: "2026-11-23T00:00:00.000Z"
    });
    sample.nodes[0] = {
      ...node,
      sourceIds: ["later-replica-of-the-same-submission"]
    };
    const result = syntheticReport(sample);
    const combined = result.runs.D.ranked.find(
      ({ matchOrigins }) => matchOrigins.length === 2
    )!;
    expect(combined.counts).toMatchObject({
      sources: 3,
      submissions: 3,
      sessions: 3,
      dates: 3
    });
    expect(new Set(combined.evidence.map(({ event }) => event)).size).toBe(4);
  });

  it("merges three Leaf-backed submissions with a prompt group containing the fourth", () => {
    const sample = fixture();
    const node = sample.nodes[0]!;
    const source = sample.sources.find(({ id }) => id === node.sourceIds[0])!;
    const prompt = sample.prompts.find(
      ({ sourceId }) => sourceId === source.id
    )!;
    sample.sources.push({
      ...source,
      id: "other-pr-event",
      logicalSubmissionId: "other-pr-submission"
    });
    sample.prompts.push({ ...prompt, sourceId: "other-pr-event" });
    const result = discoverRecommendations(sample);
    expect(result.overlap.mergedPairs).toBe(1);
    expect(result.runs.D).toHaveLength(3);
    const merged = result.runs.D.find(({ origins }) => origins.length === 3)!;
    expect(merged.submissionIds).toHaveLength(4);
    expect(merged.evidence.filter(({ nodeId }) => nodeId)).toHaveLength(3);
    sample.sources.push({
      ...source,
      id: "fifth-pr-event",
      logicalSubmissionId: "fifth-pr-submission"
    });
    sample.prompts.push({ ...prompt, sourceId: "fifth-pr-event" });
    const weak = discoverRecommendations(sample);
    expect(weak.overlap.mergedPairs).toBe(0);
    expect(weak.diagnostics.merges.weakOverlap).toBe(1);
    expect(weak.runs.D).toHaveLength(4);
  });

  it("does not merge strong containment across different Project scopes", () => {
    const sample = fixture();
    const projectId = "additional-synthetic-project";
    sample.scope = {
      ...sample.scope,
      projectIds: [...sample.scope.projectIds, projectId]
    };
    const source = sample.sources.find(
      ({ id }) => id === sample.nodes[0]!.sourceIds[0]
    )!;
    const prompt = sample.prompts.find(
      ({ sourceId }) => sourceId === source.id
    )!;
    const session = sample.sessions.find(({ id }) => id === source.sessionId)!;
    sample.sessions.push({
      ...session,
      id: "other-project-session",
      projectIds: [projectId]
    });
    sample.sources.push({
      ...source,
      id: "other-project-source",
      sessionId: "other-project-session",
      logicalSubmissionId: "other-project-input"
    });
    sample.prompts.push({ ...prompt, sourceId: "other-project-source" });
    const result = discoverRecommendations(sample);
    expect(result.overlap.mergedPairs).toBe(0);
    expect(result.diagnostics.merges.incompatibleScope).toBe(1);
  });

  it("leaves ambiguous one-to-many duplicates separate", () => {
    const sample = fixture();
    for (const node of sample.nodes.filter((_, index) => index % 2 === 0)) {
      sample.nodes.push({
        ...node,
        id: `alternative-${node.id}`,
        embeddings: [
          {
            revision: node.currentRevision,
            embedding: {
              contract: sample.contracts.leaf,
              values: [-1, 0, 0, 0, 0]
            }
          }
        ]
      });
    }
    const result = discoverRecommendations(sample);
    expect(result.overlap).toMatchObject({ ambiguousKeys: 1, mergedPairs: 0 });
    expect(result.runs.D).toHaveLength(5);
  });

  it("forms provisional candidates for an unfamiliar request and an unfamiliar grounded problem", () => {
    const sample = fixture();
    const requests = [
      "Export the audit manifest for the handoff.",
      "Please export an audit manifest with the checksums.",
      "Can you export our audit manifest for archiving?"
    ];
    const problems = [
      "The cache warmup timed out during cold boot.",
      "Checks stopped after the cache warmup timed out.",
      "Yesterday cache warmup timed out during recovery."
    ];
    for (const [offset, text] of requests.entries()) {
      const index = offset * 2;
      const node = sample.nodes[index]!;
      changePrompt(sample, node.sourceIds[0]!, text);
      sample.nodes[index] = {
        ...node,
        summary: {
          ...node.summary!,
          summary_text: "The User requested an export of the audit manifest.",
          lexical_anchors: [text]
        }
      };
      const problemNode = sample.nodes[index + 1]!;
      const sourceIndex = sample.sources.findIndex(
        ({ id }) => id === problemNode.sourceIds[1]
      );
      sample.sources[sourceIndex] = {
        ...sample.sources[sourceIndex]!,
        text: problems[offset]!
      };
      sample.nodes[index + 1] = {
        ...problemNode,
        summary: {
          ...problemNode.summary!,
          summary_text: "A cache warmup timeout interrupted work.",
          lexical_anchors: ["cache warmup timed out"]
        }
      };
    }
    const result = discoverRecommendations(sample);
    expect(counts(sample)).toEqual([1, 2, 2, 3]);
    expect(result.overlap.mergedPairs).toBe(1);
    expect(
      result.runs.C.find(({ kind }) => kind === "problem")?.submissionIds
    ).toEqual([]);
  });
});
