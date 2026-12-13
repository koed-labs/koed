import type pg from "pg";
import { readRecommendationStorageSnapshot } from "@koed-labs/db";
import { describe, expect, it, vi } from "vitest";
import {
  defaultComparisonSettings,
  phase0bComparison,
  reviewSplit,
  scoreFrozenComparison
} from "./comparison.js";
import { discoverRecommendations } from "./discovery.js";
import { recommendationFixture } from "./fixture.js";
import { prepareSample } from "./input.js";
import { recommendationChallenge } from "./snapshot-challenge.js";
import { runRecommendationSnapshotCli } from "./snapshot-cli.js";
import {
  fixtureHash,
  fixtureStorageContract,
  rebindFixtureEvent,
  recommendationStorageFixture
} from "./snapshot-fixture.js";
import { adaptStorageSnapshot } from "./snapshot.js";

const fixtureSettings = {
  ...defaultComparisonSettings,
  splitSeed: "fixture-holdout-117"
};
const observe = (fixture: ReturnType<typeof recommendationStorageFixture>) =>
  adaptStorageSnapshot(fixture.snapshot, fixture.scope, fixtureStorageContract);

describe("Personal Memory snapshot bindings", () => {
  it("admits the same four methods and verified coverage on one storage-shaped sample", () => {
    const { sample, exclusions } = observe(recommendationStorageFixture());
    const { runs } = discoverRecommendations(sample);
    expect(Object.values(runs).map((run) => run.length)).toEqual([1, 2, 2, 3]);
    expect(Object.values(exclusions).every((count) => count === 0)).toBe(true);
    const semantic = runs.B.find(({ origins }) =>
      origins.includes("semantic_prompt")
    );
    expect(
      runs.D.find(({ origins }) => origins.length === 2)?.submissionIds
    ).toEqual(semantic?.submissionIds);
  });

  it("withholds an unverified whole turn and retains exact evidence without an embedding", () => {
    const fixture = recommendationStorageFixture();
    const event = fixture.snapshot.events.find(
      ({ id }) => id === fixture.snapshot.promptEmbeddings[0]!.source_id
    )!;
    const metadata = event.payload.metadata as Record<string, unknown>;
    const manifest = metadata.semanticItemManifest as Record<string, unknown>[];
    metadata.sourceChunkCount = 2;
    manifest[0]!.itemSplitCount = 2;
    const prompt = observe(fixture).sample.prompts.find(
      ({ sourceId }) => sourceId === event.id
    );
    expect(prompt?.representation.kind).toBe("projection_chunk");
    // Even plausible, freshly hashed body changes cannot bind to old inputs.
    metadata.sourceChunkCount = 1;
    delete manifest[0]!.itemSplitCount;
    const stale = fixture.snapshot.promptEmbeddings[0]!;
    stale.content_hash = fixtureHash("different invented body", "base64url");
    const { sample, exclusions } = observe(fixture);
    expect(exclusions.prompt_embedding_binding).toBe(1);
    expect(
      sample.prompts.find(({ sourceId }) => sourceId === event.id)
        ?.representation
    ).toMatchObject({
      kind: "complete",
      wholeTurnEmbedding: undefined
    });
  });

  it("excludes denied links, superseded source hashes and ungrounded Leaves", () => {
    const fixture = recommendationStorageFixture();
    const first = fixture.snapshot.nodes[0]!;
    const second = fixture.snapshot.nodes[1]!;
    const third = fixture.snapshot.nodes[2]!;
    const last = fixture.snapshot.nodes.at(-1)!;
    first.revision = "changed-current-revision";
    const eventLink = fixture.snapshot.nodeLinks.find(
      ({ node_id }) => node_id === second.id
    )!;
    fixture.snapshot.projectionLinks.find(
      ({ event_id }) => event_id === eventLink.event_id
    )!.eligible = false;
    (
      third.summary_structured_json as { lexical_anchors: string[] }
    ).lexical_anchors = ["invented unsupported claim"];
    fixture.snapshot.nodeLinks.find(
      ({ node_id }) => node_id === last.id
    )!.has_other_source = true;
    const { sample, exclusions } = observe(fixture);
    expect(exclusions).toMatchObject({
      leaf_embedding_binding: 1,
      event_projection_binding: 1,
      leaf_lineage_or_anchor_binding: 3
    });
    expect(prepareSample(sample).leaves.some(({ id }) => id === first.id)).toBe(
      false
    );
    expect(
      sample.nodes.some(({ id }) => [second.id, third.id, last.id].includes(id))
    ).toBe(false);
  });

  it("requires every Leaf vector chunk in order with a verified content and input hash", () => {
    const fixture = recommendationStorageFixture();
    const original = fixture.snapshot.leafEmbeddings[0]!;
    const text = original.input_text!;
    const boundary = text.indexOf("\n");
    const make = (input_text: string, chunk_index: number) => ({
      ...original,
      input_text,
      chunk_index,
      chunk_count: 2,
      input_hash: fixtureHash(input_text, "base64url")
    });
    const first = make(text.slice(0, boundary).trim(), 0);
    const second = make(text.slice(boundary).trim(), 1);
    fixture.snapshot.leafEmbeddings.splice(0, 1, first, second);
    const vectors = () =>
      observe(fixture).sample.nodes.find(({ id }) => id === original.source_id)
        ?.embeddings.length;
    expect(vectors()).toBe(2);
    second.input_text = second.input_text!.slice(2);
    second.input_hash = fixtureHash(second.input_text!, "base64url");
    expect(vectors()).toBe(0);
    second.input_text = text.slice(boundary).trim();
    second.input_hash = fixtureHash(second.input_text, "base64url");
    second.chunk_index = 0;
    expect(vectors()).toBe(0);
  });

  it("allows authorised boundary context but never counts it as Leaf evidence", () => {
    const fixture = recommendationStorageFixture();
    const node = fixture.snapshot.nodes[0]!;
    const original = fixture.snapshot.events.find(
      (event) =>
        event.session_id !== node.session_id &&
        event.payload.actor === "assistant"
    )!;
    const link = fixture.snapshot.projectionLinks.find(
      ({ event_id }) => event_id === original.id
    )!;
    const event = structuredClone(original);
    const contextId = "invented-context-source";
    const at = new Date(node.source_span_end.getTime() + 60_000);
    event.id = contextId;
    event.session_id = node.session_id;
    event.occurred_at = at;
    event.captured_at = at;
    const metadata = event.payload.metadata as {
      semanticItemManifest: { sourceEventTime: string }[];
    };
    metadata.semanticItemManifest[0]!.sourceEventTime = at.toISOString();
    rebindFixtureEvent(event);
    fixture.snapshot.events.push(event);
    fixture.snapshot.projectionLinks.push({
      ...link,
      event_id: contextId,
      event_time: at
    });
    node.context_event_id = contextId;
    const firstRead = observe(fixture).sample.nodes.find(
      ({ id }) => id === node.id
    );
    expect(firstRead?.embeddings).toHaveLength(1);
    expect(firstRead?.sourceIds).not.toContain(contextId);
    fixture.snapshot.projectionLinks.at(-1)!.eligible = false;
    expect(observe(fixture).sample.nodes.some(({ id }) => id === node.id)).toBe(
      false
    );
  });

  it("stops before evidence selection when the Personal API Token or named Project is denied", async () => {
    const fixture = recommendationStorageFixture();
    const req = {
      ...fixture.scope,
      tokenHash: fixtureHash("invented-token"),
      contract: fixtureStorageContract,
      limits: {
        sessions: 10,
        events: 20,
        nodes: 10,
        links: 25,
        vectors: 10,
        statementTimeoutMs: 1_000,
        readTimeoutMs: 2_000
      }
    };
    for (const tokenValid of [false, true]) {
      const calls: string[] = [];
      const release = vi.fn();
      const pool = {
        connect: async () =>
          ({
            query: async (statement: string | { text: string }) => {
              const sql =
                typeof statement === "string" ? statement : statement.text;
              calls.push(sql);
              return {
                rows:
                  sql.includes('"api_tokens"') && tokenValid
                    ? [[fixture.scope.ownerUserId]]
                    : []
              };
            },
            release
          }) as unknown as pg.PoolClient
      };
      await expect(
        readRecommendationStorageSnapshot(pool, req)
      ).rejects.toThrow(
        tokenValid ? /Projects are unavailable/ : /Token does not authorize/
      );
      expect(calls[0]).toBe("begin isolation level repeatable read read only");
      expect(calls.at(-1)).toBe("rollback");
      expect(calls.some((sql) => sql.includes("memory_events"))).toBe(false);
      expect(calls.join("\n")).toMatch(
        /"api_tokens"."revoked_at" is null.*"api_tokens"."expires_at"/s
      );
      expect(calls.join("\n")).toMatch(
        /"users"."disabled_at" is null and "users"."deleted_at" is null/
      );
      expect(release).toHaveBeenCalledOnce();
    }
  });
});

describe("Phase 0B comparison and review", () => {
  it("compares full, common and held-out samples with unlabelled review metrics unknown", () => {
    const { sample } = observe(recommendationStorageFixture());
    const { report, packet } = phase0bComparison(
      sample,
      fixtureSettings,
      "synthetic",
      true
    );
    expect(report.cohorts.full.coverage).toMatchObject({
      eligibleSessions: 9,
      sessionsWithPromptVectors: { sessions: 6 },
      sessionsWithBoth: { sessions: 6 }
    });
    expect(report.cohorts.common.coverage.eligibleSessions).toBe(6);
    expect(report.cohorts.partition.coverage.eligibleSessions).toBe(7);
    expect(
      report.cohorts.partition.cost.runs.D.elapsedMs
    ).toBeGreaterThanOrEqual(report.cohorts.partition.cost.runs.B.elapsedMs);
    expect(report.modelCalls).toEqual({
      newEmbeddings: 0,
      newSummaries: 0,
      aiClientCalls: 0
    });
    expect(report.unmeasured.interactiveRecallImpact).toBeNull();
    expect(report.reviewMetrics.partition.comparison.netGain).toBeNull();
    expect(packet.review.labels.length).toBeGreaterThan(0);
    expect(packet.candidates[0]?.evidence.length).toBeGreaterThan(0);
    const reportJson = JSON.stringify(report);
    for (const value of [
      "fixture-owner",
      "fixture-slate",
      "conversation-10",
      "event-30",
      "pull request",
      "fixed-vectors",
      "fixture-holdout-117"
    ])
      expect(reportJson).not.toContain(value);
    expect(JSON.stringify(packet)).not.toContain("event-30");
  });

  it("scores only matching frozen labels and retains methods' original ranks", () => {
    const { sample } = observe(recommendationStorageFixture());
    const result = phase0bComparison(
      sample,
      fixtureSettings,
      "synthetic",
      true
    );
    const other = phase0bComparison(
      sample,
      fixtureSettings,
      "synthetic",
      false
    );
    expect(other.packet.candidates).toEqual([]);
    expect(() => scoreFrozenComparison(other.report, result.packet)).toThrow(
      /frozen ranking/
    );
    for (const [index, label] of result.packet.review.labels.entries()) {
      Object.assign(label, {
        coherentClaim: true,
        sourceSupport: true,
        useful: true,
        commonOpportunityId: `opp-${index}`
      });
    }
    const scored = scoreFrozenComparison(result.report, result.packet);
    expect(scored.provenance).toBe("synthetic");
    expect(
      scored.reviewMetrics.partition.runs.D.reviewedList.evidencePrecision
    ).toBe(1);
    expect(scored.reviewMetrics.partition.comparison.netGain).toBeGreaterThan(
      0
    );
    expect(scored.reviewMetrics.full.comparison.netGain).toBeNull();
    expect(JSON.stringify(scored)).not.toContain("opp-");
    result.report.reviewManifest.ranking.partition.D.reverse();
    expect(() => scoreFrozenComparison(result.report, result.packet)).toThrow(
      /frozen ranking/
    );
  });

  it("keeps related sources together across input order and rejects overly broad comparisons", () => {
    const base = recommendationFixture();
    const sources = base.sources.map((row) =>
      row.kind === "user_turn"
        ? { ...row, logicalSubmissionId: "shared-test-identity" }
        : row
    );
    const input = { ...base, sources };
    const split = reviewSplit(input, "split");
    expect(split.development.size === 0 || split.heldOut.size === 0).toBe(true);
    expect(
      reviewSplit({ ...input, sources: [...sources].reverse() }, "split")
    ).toEqual(split);
    expect(() =>
      phase0bComparison(
        base,
        { ...fixtureSettings, maxComparisons: 1 },
        "synthetic",
        false
      )
    ).toThrow(/resource limit/);
  });

  it("keeps the separate invented challenge cases out of evaluation ranks", () => {
    expect(recommendationChallenge()).toEqual({
      createVersusReview: { A: 0, B: 2, C: 0, D: 2 },
      contradictoryInstructions: { A: 0, B: 0, C: 0, D: 0 },
      unrelatedIssuesWithOneTopic: { A: 0, B: 0, C: 0, D: 0 },
      repeatedLogWithoutProblem: { A: 0, B: 0, C: 0, D: 0 },
      multiTopicLeaves: { A: 0, B: 0, C: 1, D: 1 }
    });
  });

  it("does not attempt data access without explicit scope and authorization", async () => {
    const write = vi.fn();
    await expect(
      runRecommendationSnapshotCli(["personal-memory"], {}, write)
    ).rejects.toThrow(/Explicit authorization/);
    await expect(
      runRecommendationSnapshotCli(
        ["personal-memory", "--authorize-personal-snapshot"],
        {},
        write
      )
    ).rejects.toThrow(/named Project/);
    expect(write).not.toHaveBeenCalled();
  });
});
