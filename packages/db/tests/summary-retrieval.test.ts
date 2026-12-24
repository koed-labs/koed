import {
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
  rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import * as shared from "@koed-labs/shared";
import {
  compileEmbeddingPolicy,
  embeddingContractId,
  localMlxEpoch,
  localGgufEpoch,
  localMlxRule,
  mlxModelConfig,
  resolveSupportedEmbeddingModelConfig
} from "@koed-labs/shared";
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import {
  createLocalTestKeyEnvelopeEncryptionProvider,
  repositoryScopeId,
  type RepositoryIdentity
} from "@koed-labs/shared";
import {
  createDbPool,
  createEmbeddingCapacityRepository,
  createMemorySourceRepository,
  runDbMigrations
} from "../src/index.js";

const databaseUrl = process.env.DATABASE_URL;
const identity = (key: string): RepositoryIdentity => ({
  kind: "portable_repository",
  key: `gr_${key}`,
  root: `/fixture/${key}`,
  branch: "main",
  reason: "origin",
  checkoutId: key,
  originatingDeviceId: "fixture",
  selectedRemote: "origin",
  anchorDisplay: key
});
const vector = (score: number) =>
  Array.from({ length: 1024 }, (_, index) =>
    index === 0 ? score : index === 1 ? Math.sqrt(1 - score * score) : 0
  );

interface QueryPlan {
  "Subplan Name"?: string;
  "Actual Loops": number;
  Plans?: QueryPlan[];
}

function lineageEvaluations(plan: QueryPlan, name: string): number {
  const loops =
    plan["Subplan Name"] === `CTE ${name}` ? plan["Actual Loops"] : 0;
  return (plan.Plans ?? []).reduce(
    (total, child) => total + lineageEvaluations(child, name),
    loops
  );
}

describe.skipIf(!databaseUrl)("authorized full-summary retrieval", () => {
  // The embedding queue spans all owners. Give each encryption mode its own
  // database so the queue cannot read fixtures that use a different key.
  let admin: pg.Pool;
  let name: string;
  let pool: pg.Pool;
  beforeAll(() => {
    admin = createDbPool({ connectionString: databaseUrl });
  });
  beforeEach(async () => {
    name = `summary_retrieval_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`create database "${name}"`);
    const url = new URL(databaseUrl!);
    url.pathname = `/${name}`;
    pool = createDbPool({ connectionString: url.toString() });
    await runDbMigrations(pool);
  }, 60_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await pool?.end();
    await admin.query(`drop database if exists "${name}"`);
  }, 60_000);
  afterAll(() => admin?.end());

  it("repairs MLX rows that cannot participate in Recall without a cross-runtime receipt", async () => {
    const mlx = mlxModelConfig;
    vi.stubEnv("EMBEDDING_MODEL", mlx.key);
    vi.stubEnv("KOED_LOCAL_EMBEDDING_SELECTION", undefined);
    vi.stubEnv("KOED_LOCAL_MLX_SELECTION", undefined);
    vi.stubEnv("EMBEDDING_SERVICE_URL", "http://summary.fixture");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({
        model: mlx.key,
        dimensions: 1024,
        artifactHash: mlx.defaultArtifactSha256,
        vectors: [vector(1)]
      })
    );
    const repo = createMemorySourceRepository(pool);
    const actor = {
      userId: (await repo.createUser({ email: randomUUID() + "@summary.test" }))
        .id
    };
    const session = await repo.createCapturedSession(actor, {
      externalSessionId: randomUUID(),
      cwd: "/fixture"
    });
    const event = await repo.createMemoryEvent(actor, {
      sessionId: session.id,
      projectId: "fixture",
      actor: "user",
      visibility: "personal",
      eventType: "captured",
      rawEventType: "user_message",
      content: "The orchard is in bloom.",
      idempotencyKey: randomUUID()
    });
    const source = (await repo.getEmbeddableSource("memory_event", event.id))!;
    const identity = {
      source,
      model: mlx.key,
      version: mlx.key,
      dimensions: 1024
    };
    const write = () =>
      repo.replaceSourceEmbeddings({
        ...identity,
        modelArtifactHash: mlx.defaultArtifactSha256,
        tokenizer: mlx.tokenizer,
        inputTransform: mlx.inputTransform,
        pooling: mlx.pooling,
        normalization: mlx.normalization,
        chunks: [
          {
            sourceText: source.text,
            chunkIndex: 0,
            chunkCount: 1,
            inputTokenCount: 6,
            vector: vector(1)
          }
        ]
      });
    const hits = async () =>
      (
        await repo.searchMemoryNodes(actor, {
          query: "related",
          scope: "personal",
          searchDomain: "global",
          retrievalStage: "fresh_pending_search",
          limit: 5
        })
      ).results.map((hit) => hit.sourceId);
    const queued = async () =>
      (await repo.listSourcesNeedingEmbeddings()).some(
        (row) => row.sourceId === event.id
      );
    let row = await write();
    for (const badHash of [
      mlx.defaultArtifactSha256.toUpperCase(),
      "0".repeat(64)
    ]) {
      // Simulate an old worker or a damaged row. Never relax the read check.
      await pool.query(
        "update memory_embeddings set model_artifact_hash=$2 where id=$1",
        [row.ids[0], badHash]
      );
      expect(await hits()).not.toContain(event.id);
      expect(
        await repo.getCurrentSourceEmbeddingChunkCount(identity)
      ).toBeNull();
      expect(await queued()).toBe(true);
      row = await write();
      expect(row.inserted).toBe(true);
      expect(await repo.getCurrentSourceEmbeddingChunkCount(identity)).toBe(1);
      expect(await queued()).toBe(false);
      expect(await hits()).toEqual([event.id]);
      expect(await write()).toEqual({ inserted: false, ids: row.ids });
    }
  });

  it.each(["original", "forward", "reverse", "recall-only"] as const)(
    "uses the %s receipt only for approved operations and authorised sources",
    async (mode) => {
      const version = mode === "original" ? 1 : 2;
      const reverse = mode === "reverse";
      const reuse = mode !== "recall-only";
      const selectionKey =
        version === 1
          ? "KOED_LOCAL_MLX_SELECTION"
          : "KOED_LOCAL_EMBEDDING_SELECTION";
      const policy = compileEmbeddingPolicy(
        (["gguf-metal", "gguf-cpu"] as const).flatMap((key) => {
          const gguf = embeddingContractId(key);
          const pair = reverse
            ? { consumer: gguf, document: localMlxEpoch }
            : { consumer: localMlxEpoch, document: gguf };
          return reuse
            ? [
                { ...pair, use: "recall" as const },
                { ...pair, use: "work" as const }
              ]
            : [{ ...pair, use: "recall" as const }];
        })
      );
      if (version === 2) {
        // Supply a reviewed fixture policy without enabling a production pair.
        const check = shared.localReceiptDatabase;
        vi.spyOn(shared, "localReceiptDatabase").mockImplementation(
          (value, use) => check(value, use, policy)
        );
      }
      const home = mkdtempSync(resolve(tmpdir(), "koed-mixed-"));
      try {
        const repo = createMemorySourceRepository(pool);
        const owner = async () => ({
          userId: (
            await repo.createUser({ email: randomUUID() + "@summary.test" })
          ).id
        });
        const actor = await owner();
        const gguf = resolveSupportedEmbeddingModelConfig("qwen3-0.6b");
        const mlx = mlxModelConfig;
        const create = async (user: typeof actor, text: string) => {
          const session = await repo.createCapturedSession(user, {
            externalSessionId: randomUUID(),
            cwd: "/fixture"
          });
          const event = await repo.createMemoryEvent(user, {
            sessionId: session.id,
            projectId: "fixture",
            actor: "user",
            visibility: "personal",
            eventType: "captured",
            rawEventType: "user_message",
            content: text,
            idempotencyKey: randomUUID()
          });
          const node = await repo.createMemoryNode(user, {
            visibility: "personal",
            summaryText: text,
            sourceHash: randomUUID()
          });
          await pool.query(
            "insert into memory_node_sources(memory_node_id,memory_event_id,source_order) values($1,$2,0)",
            [node.id, event.id]
          );
          await repo.updateLcmNodeSummary({
            nodeId: node.id,
            summaryText: text,
            summaryModel: "fixture",
            summaryTokenEstimate: 4,
            summaryPromptVersion: "fixture",
            summaryStructuredSchemaVersion: "lcm-semantic-summary-v1",
            summaryStructuredJson: {
              schema_version: "lcm-semantic-summary-v1",
              title: "Summary",
              summary_text: text,
              lexical_anchors: []
            }
          });
          return (await repo.getEmbeddableSource("memory_node", node.id))!;
        };
        const write = (
          source: Awaited<ReturnType<typeof create>>,
          model: typeof gguf,
          localProcessingContract?: string
        ) =>
          repo.replaceSourceEmbeddings({
            source,
            model: model.key,
            version: model.key,
            dimensions: 1024,
            modelArtifactHash: model.defaultArtifactSha256,
            tokenizer: model.tokenizer,
            inputTransform: model.inputTransform,
            pooling: model.pooling,
            normalization: model.normalization,
            localProcessingContract,
            chunks: [
              {
                sourceText: source.text,
                chunkIndex: 0,
                chunkCount: 1,
                inputTokenCount: 4,
                vector: vector(1)
              }
            ]
          });
        const [stored, target] = reverse ? [mlx, gguf] : [gguf, mlx];
        const epoch = reverse ? localMlxEpoch : localGgufEpoch;
        const first = await create(actor, "First memory");
        const original = await write(first, stored, epoch);
        await write(
          await create(await owner(), "Private memory"),
          stored,
          epoch
        );
        const unknown = await create(actor, "Unknown provenance");
        await write(unknown, stored);
        const pending = await create(actor, "Pending memory");
        const { database } = (
          await pool.query<{ database: string }>(
            "select encode(sha256(convert_to(system_identifier::text || ':' || current_database() || ':' || (select oid::text from pg_catalog.pg_database where datname=current_database()),'UTF8')),'hex') as database from pg_control_system()"
          )
        ).rows[0]!;
        const receipt = JSON.stringify({
          core: { components: reverse ? { llamaCpp: {} } : { swiftMlx: {} } },
          localRetrieval: {
            version,
            ...(version === 2
              ? { target: reverse ? "llama-server" : "swift-mlx" }
              : {}),
            rule: version === 1 ? localMlxRule : policy.revision,
            database,
            sourceSelection: "b".repeat(64),
            indexDigest: "c".repeat(64)
          }
        });
        const selection = createHash("sha256").update(receipt).digest("hex");
        const store = resolve(home, "runtime/native");
        const dir = resolve(store, "selections", selection);
        mkdirSync(dir, { recursive: true });
        writeFileSync(resolve(dir, "selection.json"), receipt);
        symlinkSync("selections/" + selection, resolve(store, "current"));
        vi.stubEnv("KOED_HOME", home);
        vi.stubEnv("KOED_DEPENDENCY_MODE", "bundled-local");
        vi.stubEnv("EMBEDDING_MODEL", target.key);
        vi.stubEnv(selectionKey, selection);
        const queue = (await repo.listSourcesNeedingEmbeddings()).map(
          (row) => row.sourceId
        );
        expect(queue.includes(first.sourceId)).toBe(!reuse);
        expect(queue).toEqual(
          expect.arrayContaining([pending.sourceId, unknown.sourceId])
        );
        expect(
          await repo.getCurrentSourceEmbeddingChunkCount({
            source: first,
            model: target.key,
            version: target.key,
            dimensions: 1024
          })
        ).toBe(reuse ? 1 : null);
        for (const change of [
          { text: "Changed source" },
          { ownerUserId: randomUUID() },
          { sourceHash: "new-generation" }
        ]) {
          expect(
            await repo.getCurrentSourceEmbeddingChunkCount({
              source: { ...first, ...change },
              model: target.key,
              version: target.key,
              dimensions: 1024
            })
          ).toBeNull();
        }
        if (reuse)
          expect(await write(first, target)).toEqual({
            inserted: false,
            ids: original.ids
          });
        await write(pending, target, reverse ? localGgufEpoch : localMlxEpoch);
        vi.stubEnv("EMBEDDING_SERVICE_URL", "http://summary.fixture");
        vi.spyOn(globalThis, "fetch").mockImplementation(
          async () =>
            new Response(
              JSON.stringify({
                model: target.key,
                dimensions: 1024,
                artifactHash: target.defaultArtifactSha256,
                vectors: [vector(1)]
              })
            )
        );
        const recall = (user = actor) =>
          repo.searchMemoryNodes(user, {
            query: "related",
            scope: "personal",
            searchDomain: "global",
            retrievalStage: "leaf_search",
            limit: 5
          });
        const search = async () =>
          (await recall()).results.map((row) => row.summaryText).sort();
        expect(await search()).toEqual(["First memory", "Pending memory"]);
        expect((await recall()).metadata).toMatchObject({
          semanticRetrievalComplete: false,
          semanticRetrievalError: expect.stringContaining(
            "Some memories"
          ) as unknown
        });
        await pool.query(
          "update memory_nodes set personal_deleted_at=now() where id=$1",
          [unknown.sourceId]
        );
        expect((await recall()).metadata.semanticRetrievalComplete).toBe(true);
        const other = await owner();
        const empty = await recall(other);
        expect(empty.results).toEqual([]);
        expect(empty.metadata.semanticRetrievalComplete).toBe(true);
        await write(await create(other, "Unverified private result"), stored);
        const unavailable = await recall(other);
        expect(unavailable.results).toEqual([]);
        expect(unavailable.metadata.semanticRetrievalComplete).toBe(false);
        expect((await recall()).metadata.semanticRetrievalComplete).toBe(true);
        const backlog = () =>
          createEmbeddingCapacityRepository(pool).getSemanticBacklog({
            model: target.key,
            dimensions: 1024,
            version: target.key
          });
        const before = await backlog();
        const setContentHash = (hash: string) =>
          pool.query(
            "update memory_embeddings set embedding_source_content_hash=$2 where id=$1",
            [original.ids[0], hash]
          );
        await setContentHash("A".repeat(43));
        expect(await search()).toEqual(["Pending memory"]);
        expect((await recall()).metadata.semanticRetrievalComplete).toBe(false);
        await setContentHash(
          createHash("sha256").update(first.text).digest("base64url")
        );
        expect((await recall()).metadata.semanticRetrievalComplete).toBe(true);
        // Damage after preflight must not make a zero vector a top result
        // (cosine distance is NaN), or satisfy another runtime's work.
        const setOriginalVector = (values: number[]) =>
          pool.query(
            "update memory_embeddings_1024 set embedding=$2::vector where memory_embedding_id=$1",
            [original.ids[0], JSON.stringify(values)]
          );
        for (const scale of [0, 2]) {
          await setOriginalVector(vector(1).map((n) => n * scale));
          expect(await search()).toEqual(["Pending memory"]);
          expect((await recall()).metadata.semanticRetrievalComplete).toBe(
            false
          );
          expect(
            await repo.getCurrentSourceEmbeddingChunkCount({
              source: first,
              model: target.key,
              version: target.key,
              dimensions: 1024
            })
          ).toBeNull();
          expect(
            (await repo.listSourcesNeedingEmbeddings()).map(
              (row) => row.sourceId
            )
          ).toContain(first.sourceId);
          expect((await backlog()).pendingMemoryNodes).toBe(
            before.pendingMemoryNodes + (reuse ? 1 : 0)
          );
        }
        await setOriginalVector(vector(1));
        expect(await backlog()).toEqual(before);
        expect((await recall()).metadata.semanticRetrievalComplete).toBe(true);
        // A local result and a later replica of the same source must share
        // one Recall slot and count as only one complete set of chunks.
        await write(pending, stored, epoch);
        expect(await search()).toEqual(["First memory", "Pending memory"]);
        expect(await backlog()).toEqual(before);
        await pool.query(
          "update memory_embeddings set source_chunk_count=2 where id=$1",
          [original.ids[0]]
        );
        // A surviving chunk remains searchable, but missing chunks must
        // be reported until one producer has a complete representation.
        expect(await search()).toEqual(["First memory", "Pending memory"]);
        expect((await recall()).metadata.semanticRetrievalComplete).toBe(false);
        expect(
          await repo.getCurrentSourceEmbeddingChunkCount({
            source: first,
            model: target.key,
            version: target.key,
            dimensions: 1024
          })
        ).toBeNull();
        expect(
          (await repo.listSourcesNeedingEmbeddings()).map((row) => row.sourceId)
        ).toContain(first.sourceId);
        expect(
          (await write(first, target, reverse ? localGgufEpoch : localMlxEpoch))
            .inserted
        ).toBe(true);
        expect(
          (
            await pool.query(
              "select invalidated_at from memory_embeddings where id=$1",
              [original.ids[0]]
            )
          ).rows
        ).toEqual([{ invalidated_at: null }]);
        expect((await recall()).metadata.semanticRetrievalComplete).toBe(true);
        expect(await search()).toEqual(["First memory", "Pending memory"]);
        await pool.query(
          "update memory_nodes set personal_deleted_at=now() where id=$1",
          [first.sourceId]
        );
        expect(await search()).toEqual(["Pending memory"]);
        // The same current event can have different chunk boundaries on
        // two producers. Preserve one coherent set before applying quotas.
        const session = await repo.createCapturedSession(actor, {
          externalSessionId: randomUUID(),
          cwd: "/fixture"
        });
        const direct = await repo.createMemoryEvent(actor, {
          sessionId: session.id,
          projectId: "fixture",
          actor: "user",
          visibility: "personal",
          eventType: "captured",
          rawEventType: "user_message",
          content: "First part. Second part.",
          idempotencyKey: randomUUID()
        });
        const source = (await repo.getEmbeddableSource(
          "memory_event",
          direct.id
        ))!;
        const directHits = async () =>
          (
            await repo.searchMemoryNodes(actor, {
              query: "related",
              scope: "personal",
              searchDomain: "global",
              retrievalStage: "fresh_pending_search",
              limit: 5
            })
          ).results
            .filter((hit) => hit.sourceId === direct.id)
            .map((hit) => hit.summaryText);
        const local = await write(
          source,
          target,
          reverse ? localGgufEpoch : localMlxEpoch
        );
        expect(local.inserted).toBe(true);
        const splitResult = await repo.replaceSourceEmbeddings({
          source,
          model: stored.key,
          version: stored.key,
          dimensions: 1024,
          modelArtifactHash: stored.defaultArtifactSha256,
          tokenizer: stored.tokenizer,
          inputTransform: stored.inputTransform,
          pooling: stored.pooling,
          normalization: stored.normalization,
          localProcessingContract: epoch,
          chunks: ["First part.", "Second part."].map(
            (sourceText, chunkIndex) => ({
              sourceText,
              chunkIndex,
              chunkCount: 2,
              inputTokenCount: 3,
              vector: vector(1)
            })
          )
        });
        expect(splitResult.inserted).toBe(true);
        expect(await directHits()).toEqual([source.text]);
        await pool.query(
          "update memory_embeddings set invalidated_at=now() where id=$1",
          [local.ids[0]]
        );
        expect((await directHits()).sort()).toEqual([
          "First part.",
          "Second part."
        ]);
        vi.stubEnv(selectionKey, undefined);
        expect(await search()).toEqual(["Pending memory"]);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  );
  it.each([false, true])(
    "admits each summary generation once before quotas (encrypted=%s)",
    async (encrypted) => {
      vi.stubEnv(
        "KOED_DEPLOYMENT_PROFILE",
        encrypted ? "private_vps" : "self_hosted"
      );
      const repo = createMemorySourceRepository(
        pool,
        encrypted
          ? {
              envelopeEncryptionProvider:
                createLocalTestKeyEnvelopeEncryptionProvider(
                  Buffer.alloc(32, 79).toString("base64")
                )
            }
          : {}
      );
      const owner = await repo.createUser({
        email: `${randomUUID()}@summary.test`
      });
      const actor = { userId: owner.id };
      const current = identity(randomUUID()),
        foreign = identity(randomUUID());
      const body =
        // A captured code discussion may quote both storage placeholders.
        "Complete authorized summary. [koed encrypted embedding source] and [koed encrypted memory node] are examples. " +
        "Detailed retained context. ".repeat(180) +
        "End of complete summary.";
      vi.stubEnv("EMBEDDING_SERVICE_URL", "http://summary.fixture");
      vi.stubEnv("MEMORY_RAG_LEAF_CANDIDATE_LIMIT", "3");
      vi.spyOn(globalThis, "fetch").mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              model: "qwen3-0.6b",
              dimensions: 1024,
              vectors: [vector(1)]
            }),
            { status: 200 }
          )
      );
      const session = await repo.createCapturedSession(actor, {
        externalSessionId: randomUUID(),
        cwd: current.root!,
        repositoryIdentity: current
      });
      const foreignSession = await repo.createCapturedSession(actor, {
        externalSessionId: randomUUID(),
        cwd: foreign.root!,
        repositoryIdentity: foreign
      });
      const capture = async (sessionId: string, content: string) =>
        repo.createMemoryEvent(actor, {
          sessionId,
          projectId: "fixture",
          actor: "user",
          visibility: "personal",
          eventType: "captured",
          rawEventType: "user_message",
          content,
          idempotencyKey: randomUUID()
        });
      const currentEvent = await capture(session.id, "CURRENT_SAFE_SOURCE");
      const foreignEvent = await capture(
        foreignSession.id,
        "FOREIGN_SECRET_SOURCE"
      );
      const summarize = async (
        eventIds: string[],
        score: number,
        chunks: number,
        pending = false
      ) => {
        const node = await repo.createMemoryNode(actor, {
          visibility: "personal",
          summaryText: body,
          sourceHash: randomUUID()
        });
        for (const [order, eventId] of eventIds.entries())
          await pool.query(
            "insert into memory_node_sources(memory_node_id,memory_event_id,source_order) values($1,$2,$3)",
            [node.id, eventId, order]
          );
        if (!pending)
          await repo.updateLcmNodeSummary({
            nodeId: node.id,
            summaryText: body,
            summaryModel: "fixture-client",
            summaryTokenEstimate: 1000,
            summaryPromptVersion: "fixture",
            summaryStructuredSchemaVersion: "lcm-semantic-summary-v1",
            summaryStructuredJson: {
              schema_version: "lcm-semantic-summary-v1",
              title: "Summary",
              summary_text: body,
              lexical_anchors: []
            }
          });
        const source = (await repo.getEmbeddableSource(
          "memory_node",
          node.id
        ))!;
        expect(source.text).toContain(body);
        const queued = await repo.listSourcesNeedingEmbeddings(100);
        expect(
          queued.find((item) => item.sourceId === node.id)?.text
        ).toContain(body);
        for (let index = 0; index < chunks; index++)
          await repo.upsertSourceEmbedding({
            source,
            model: "qwen3-0.6b",
            dimensions: 1024,
            version: "qwen3-0.6b",
            vector: vector(score - index * 0.001),
            chunkIndex: index,
            chunkCount: chunks,
            sourceText: `Search chunk ${index}`,
            modelArtifactHash: "a".repeat(64),
            tokenizer: "qwen3-embedding-0.6b-gguf",
            inputTransform: "qwen3-retrieval-document-v1",
            pooling: "last",
            normalization: "l2"
          });
        return node;
      };
      const first = await summarize([currentEvent.id], 0.95, 3);
      const second = await summarize([currentEvent.id], 0.8, 1);
      const third = await summarize([foreignEvent.id], 0.75, 1);
      const search = (domain: "global" | "project" | "session") =>
        repo.searchMemoryNodes(actor, {
          query: "authorized summary",
          scope: "personal",
          searchDomain: domain,
          repositoryContext: current,
          projectId: repositoryScopeId(current)!,
          sessionId: session.id,
          retrievalStage: "leaf_search",
          limit: 3
        });
      const queries = vi.spyOn(pool, "query");
      const global = await search("global");
      const calls: unknown[][] = queries.mock.calls;
      queries.mockRestore();
      // A per-chunk regression returns identical answers. Measure the work
      // on the actual search SQL without depending on machine speed.
      const [sql, parameters] =
        calls.find(
          ([text]) =>
            typeof text === "string" && text.includes("as candidate_key")
        ) ?? [];
      if (typeof sql !== "string" || !Array.isArray(parameters))
        throw new Error("Missing summary candidate query");
      const explained = await pool.query<{
        "QUERY PLAN": { Plan: QueryPlan }[];
      }>(`explain (analyze, timing off, format json) ${sql}`, parameters);
      const plan = explained.rows[0]!["QUERY PLAN"][0]!.Plan;
      // Three eligible nodes share five chunks across both candidate pools.
      expect(lineageEvaluations(plan, "selection_nodes")).toBe(3);
      expect(lineageEvaluations(plan, "repo_nodes")).toBe(3);
      expect(global.results.map((result) => result.sourceId)).toEqual([
        first.id,
        second.id,
        third.id
      ]);
      expect(global.metadata).toMatchObject({
        semanticRetrievalComplete: true,
        globalCandidateCount: 2,
        currentRepositoryCandidateCount: 1,
        hydrationCount: 3
      });
      if (encrypted) expect(global.metadata.decryptCount).toBe(6);
      for (const result of global.results) {
        expect(result.summaryText).toBe(body);
        expect(result.summaryRepresentation).toBe("complete_summary");
        expect(typeof result.sourceGeneration).toBe("string");
      }
      expect(
        new Set(
          global.results[0]!.observedReferences?.map(
            (reference) => reference.sourceChunkIndex
          )
        )
      ).toEqual(new Set([0, 1, 2]));
      expect(global.results[0]!.observedReferences).toHaveLength(6);
      expect(global.results[0]!.sourceChunkIndex).toBe(0);
      expect(global.results[0]!.provenance).toMatchObject({
        project: { classification: "current", branch: "main" },
        lineageSessionIds: [session.id]
      });
      expect(global.results[2]!.provenance).toMatchObject({
        project: { classification: "other" },
        lineageSessionIds: [foreignSession.id]
      });
      const scan = await repo.searchMemoryNodes(actor, {
        query: "authorized summary",
        scope: "personal",
        searchDomain: "global",
        repositoryContext: current,
        retrievalStage: "score_scan",
        limit: 3
      });
      expect(scan.results).toEqual([]);
      expect(scan.metadata.stages).toContainEqual(
        expect.objectContaining({
          name: "leaf_search",
          countAboveThreshold: 3
        })
      );
      for (const domain of ["project", "session"] as const) {
        const scoped = await search(domain);
        expect(scoped.results.map((result) => result.sourceId)).toEqual([
          first.id,
          second.id
        ]);
        expect(scoped.metadata.hydrationCount).toBe(2);
        expect(scoped.results[0]!.observedReferences).toHaveLength(3);
      }
      const projectScan = await repo.searchMemoryNodes(actor, {
        query: "authorized summary",
        scope: "personal",
        searchDomain: "project",
        repositoryContext: current,
        projectId: repositoryScopeId(current)!,
        sessionId: session.id,
        retrievalStage: "score_scan",
        projectStageBudget: 6,
        limit: 3
      });
      const prepared = projectScan.projectStages?.leaf_search;
      expect(prepared?.limit).toBe(2);
      expect(prepared?.hits).toEqual((await search("project")).results);
      const defaultSession = await repo.searchMemoryNodes(actor, {
        query: "authorized summary",
        scope: "personal",
        searchDomain: "session",
        sessionId: session.id,
        limit: 3
      });
      expect(defaultSession.results.map((result) => result.sourceId)).toEqual([
        first.id,
        second.id
      ]);
      expect(defaultSession.metadata.stages).toContainEqual(
        expect.objectContaining({ name: "leaf_search", selectedCount: 2 })
      );
      // A revised summary must not inherit matches from its old embedding chunks.
      await repo.updateLcmNodeSummary({
        nodeId: first.id,
        summaryText: "Revised summary",
        summaryModel: "fixture-client",
        summaryTokenEstimate: 3,
        summaryPromptVersion: "fixture",
        summaryStructuredSchemaVersion: "lcm-semantic-summary-v1",
        summaryStructuredJson: {
          schema_version: "lcm-semantic-summary-v1",
          title: "Revised",
          summary_text: "Revised summary",
          lexical_anchors: []
        }
      });
      await pool.query(
        "update memory_embeddings set invalidated_at=null,invalidation_reason=null where memory_node_id=$1",
        [first.id]
      );
      expect(
        (await search("global")).results.map((result) => result.sourceId)
      ).toEqual([second.id, third.id]);

      const mixed = await summarize(
        [currentEvent.id, foreignEvent.id],
        0.99,
        3,
        true
      );
      const partial = await search("project");
      const filtered = partial.results.find(
        (result) => result.sourceId === mixed.id
      )!;
      expect(filtered.summaryRepresentation).toBe("filtered_sources");
      expect(filtered.summaryText).toContain("CURRENT_SAFE_SOURCE");
      expect(filtered.summaryText).not.toContain("FOREIGN_SECRET_SOURCE");
      expect(filtered.observedReferences).toHaveLength(3);
      const full = (await search("global")).results.find(
        (result) => result.sourceId === mixed.id
      )!;
      expect(full.summaryRepresentation).toBe("complete_summary");
      expect(full.summaryText).toBe(body);
      expect(full.provenance?.project).toMatchObject({
        classification: "unknown",
        branch: null
      });
      expect(full.provenance?.lineageSessionIds).toEqual(
        expect.arrayContaining([session.id, foreignSession.id])
      );
    }
  );
});
