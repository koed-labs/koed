import {
  combineAuthorizedRecall,
  type MemorySearchResult,
  type AuthorizedRecallPage
} from "@koed-labs/core";
import { randomUUID } from "node:crypto";
import {
  teamSemanticEmbeddingGeneration,
  sharedMemoryGrantScopedSourceId,
  embeddingContractId,
  type compileEmbeddingPolicy,
  type createLocalTestKeyEnvelopeEncryptionProvider,
  type resolveSupportedEmbeddingModelConfig
} from "@koed-labs/shared";
import { expect, vi } from "vitest";
import {
  SHARED_MEMORY_AUTHORITY,
  type SharedMemorySemanticCandidate,
  type createDbPool,
  type createSharedMemoryRepository
} from "../../src/index.js";

type Pool = ReturnType<typeof createDbPool>;
type Model = ReturnType<typeof resolveSupportedEmbeddingModelConfig>;
type Runtime = {
  personalProvider: ReturnType<
    typeof createLocalTestKeyEnvelopeEncryptionProvider
  >;
  sharedMemoryRepository: ReturnType<typeof createSharedMemoryRepository>;
};
interface TeamFixture {
  createFixtureRuntime(
    pool: Pool,
    options: { environment: { NODE_ENV: string } }
  ): Promise<Runtime>;
  seedFixture(client: unknown, runtime: Runtime): Promise<void>;
  validateFixture(client: unknown, runtime: Runtime): Promise<unknown>;
  seedFixtureReplicaShare(
    client: unknown,
    runtime: Runtime,
    eventId: string
  ): Promise<string>;
  fixtureUsers: Record<"bob" | "carol" | "dana", { id: string }>;
  fixtureWorkspaces: { electron: { id: string } };
  fixtureSessionRows: { bob: { id: string } };
}

// The caller owns a fresh, disposable receiver database. Seed the standard
// encrypted fixture before delivering any Personal data to Bob's device.
export async function prepareReplicaTeam(pool: Pool) {
  const fixture = (await import(
    new URL("../../../../scripts/team-saas-fixture-lib.mjs", import.meta.url)
      .href
  )) as TeamFixture;
  vi.stubEnv("API_TOKEN_PEPPER", randomUUID());
  const runtime = await fixture.createFixtureRuntime(pool, {
    environment: { NODE_ENV: "test" }
  });
  const client = await pool.connect();
  try {
    await fixture.seedFixture(client, runtime);
    await fixture.validateFixture(client, runtime);
  } finally {
    client.release();
  }
  const { bob, carol, dana } = fixture.fixtureUsers;
  const team = runtime.sharedMemoryRepository;
  return {
    owner: bob.id,
    encryption: runtime.personalProvider,
    async check(
      eventId: string,
      producer: Model,
      target: Model,
      personalVector: number[],
      checkPersonalBoundary: (
        reader: string,
        shared: SharedMemorySemanticCandidate
      ) => Promise<void>
    ) {
      const generation = (model: Model) => ({
        model: model.key,
        dimensions: 1024 as const,
        version: teamSemanticEmbeddingGeneration({ ...model, model: model.key })
      });
      const query = (model: Model) => ({
        teamWorkspaceId: fixture.fixtureWorkspaces.electron.id,
        queryVector: personalVector,
        ...generation(model),
        limit: 5,
        searchDomain: "global" as const
      });
      const search = (model: Model, userId = carol.id) =>
        team.searchAuthorizedSharedMemorySemanticItems(
          { userId },
          query(model)
        );
      expect(await search(producer)).toEqual([]);
      const shareGrantId = await fixture.seedFixtureReplicaShare(
        pool,
        runtime,
        eventId
      );
      const pending = (
        await team.listPendingSharedMemorySemanticItems({ limit: 100 })
      ).filter((item) => item.shareGrantId === shareGrantId);
      expect(pending).toHaveLength(1);
      expect(await search(producer)).toEqual([]);
      expect(await search(target)).toEqual([]);
      // Use a distinct, orthogonal vector for the grant-scoped representation.
      const item = pending[0]!;
      expect(
        await team.storeSharedMemorySemanticEmbedding({
          semanticItemId: item.semanticItemId,
          contentHash: item.contentHash,
          ...generation(target),
          vector: Array.from({ length: 1024 }, (_, i) => Number(i === 2))
        })
      ).toBe(true);
      expect((await search(target)).map((hit) => hit.shareGrantId)).toEqual([
        shareGrantId
      ]);
      expect(await search(producer)).toEqual([]);
      const scores = await team.scanAuthorizedSharedMemorySemanticItems(
        { userId: carol.id },
        query(target)
      );
      expect(scores).toHaveLength(1);
      expect(scores[0]!.topScore).toBeCloseTo(0);
      expect(await search(target, dana.id)).toEqual([]);
      // Bob is independently authorised in each store. Restrict the
      // test request to the replicated grant, excluding other pending work.
      const owner = { userId: bob.id };
      const boundary = await team.freezeSharedMemorySemanticRecallBoundary(
        owner,
        {
          teamWorkspaceId: fixture.fixtureWorkspaces.electron.id,
          maximumGrantCount: 100
        }
      );
      expect(boundary.shareGrantIds).toContain(shareGrantId);
      const reportIncompleteCoverage = vi.fn();
      const shared = await team.searchAuthorizedSharedMemorySemanticItems(
        owner,
        {
          ...query(target),
          reportIncompleteCoverage,
          authorizationBoundary: { ...boundary, shareGrantIds: [shareGrantId] }
        }
      );
      expect(reportIncompleteCoverage).not.toHaveBeenCalled();
      expect(shared).toHaveLength(1);
      await checkPersonalBoundary(carol.id, shared[0]!);
      await team.revokeShareGrant(
        { userId: bob.id },
        {
          mutationId: randomUUID(),
          shareGrantId,
          expectedGrantVersion: 1,
          reasonCode: "owner_revoked",
          authority: {
            action: SHARED_MEMORY_AUTHORITY,
            source: "browser_session",
            referenceId: fixture.fixtureSessionRows.bob.id
          }
        }
      );
      expect(await search(target)).toEqual([]);
    }
  };
}

type FixtureEvidence = {
  visibility: "personal" | "team";
  summaryText: string;
  citation: { visibility: "personal" | "team"; sourceId: string };
};

export async function checkCombinedRecall(input: {
  pool: Pool;
  ownerId: string;
  policy: ReturnType<typeof compileEmbeddingPolicy>;
  swiftSender: boolean;
  queryVector: number[];
  signed: { logicalId: string; contentHash: string };
  personal: MemorySearchResult;
  team: SharedMemorySemanticCandidate;
}) {
  const {
    pool,
    ownerId,
    swiftSender,
    policy,
    personal,
    team,
    signed,
    queryVector
  } = input;
  const eventId = personal.sourceId!;
  // The fixture grants the initial revision of one signed event. Verify
  // the pseudonym before using the replica mapping to join the results.
  expect(team.pseudonymousSourceId).toBe(
    sharedMemoryGrantScopedSourceId(team.shareGrantId, eventId)
  );
  expect(team.sourceRevision).toBe(1);
  expect(team.text).not.toBe(personal.summaryText);
  const request = Symbol();
  const queryContract = embeddingContractId(
    swiftSender ? "gguf-metal" : "mlx-metal"
  );
  const producer = embeddingContractId(
    swiftSender ? "mlx-metal" : "gguf-metal"
  );
  // Read the raw score for this exact signed, authorised result. Personal
  // stage weights and Team repository bonuses aren't comparable.
  const raw = await pool.query<{ score: number }>(
    `select 1-(v.embedding <=> $3::vector) as score from memory_embeddings me
     join memory_embeddings_1024 v on v.memory_embedding_id=me.id
     join pds_memory_event_mappings mapped on mapped.memory_event_id=me.memory_event_id
     where me.memory_event_id=$1 and me.owner_user_id=$2
       and mapped.logical_event_id=$4 and mapped.content_hash=$5
       and me.invalidated_at is null and me.personal_deleted_at is null`,
    [
      eventId,
      ownerId,
      JSON.stringify(queryVector),
      signed.logicalId,
      signed.contentHash
    ]
  );
  expect(raw.rowCount).toBe(1);
  expect(raw.rows[0]!.score).toBeCloseTo(1);
  expect(team.score).toBeCloseTo(0);
  const store = (
    documentContract: string,
    score: number,
    evidence: FixtureEvidence
  ) => ({
    visibility: evidence.visibility,
    page: {
      request,
      queryContract,
      scoreTransform: "cosine_similarity",
      policyRevision: policy.revision,
      complete: true,
      documentContracts: [documentContract],
      items: [
        {
          logicalSource: signed.logicalId,
          revision: signed.contentHash,
          documentContract,
          score,
          evidence
        }
      ]
    }
  });
  const own = store(producer, raw.rows[0]!.score, {
    visibility: personal.visibility,
    summaryText: personal.summaryText,
    citation: {
      visibility: personal.citation.visibility,
      sourceId: personal.citation.sourceId!
    }
  });
  const published = store(queryContract, team.score, {
    visibility: "team",
    summaryText: team.text,
    citation: { visibility: "team", sourceId: team.pseudonymousSourceId }
  });
  const combine = (
    stores: {
      visibility: FixtureEvidence["visibility"];
      page: AuthorizedRecallPage<FixtureEvidence> | null;
    }[]
  ) =>
    combineAuthorizedRecall(
      { request, queryContract, stores, limit: 4 },
      policy
    );
  expect(combine([published, own])).toEqual({
    semanticRetrievalComplete: true,
    results: [own.page.items[0]!.evidence]
  });
  const outage = combine([published, { visibility: "personal", page: null }]);
  expect(outage).toMatchObject({
    semanticRetrievalComplete: false,
    results: [published.page.items[0]!.evidence]
  });
  expect(JSON.stringify(outage)).not.toContain(eventId);
  expect(JSON.stringify(outage)).not.toContain(personal.summaryText);
}
