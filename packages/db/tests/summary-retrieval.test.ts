import {
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
  rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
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

  it("keeps verified local GGUF work complete and recalls both formats only for the authorized owner", async () => {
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
      const first = await create(actor, "First memory");
      const original = await write(first, gguf, localGgufEpoch);
      await write(
        await create(await owner(), "Private memory"),
        gguf,
        localGgufEpoch
      );
      const unknown = await create(actor, "Unknown provenance");
      await write(unknown, gguf);
      const pending = await create(actor, "Pending memory");
      const { database } = (
        await pool.query<{ database: string }>(
          "select encode(sha256(convert_to(system_identifier::text || ':' || current_database() || ':' || (select oid::text from pg_catalog.pg_database where datname=current_database()),'UTF8')),'hex') as database from pg_control_system()"
        )
      ).rows[0]!;
      const receipt = JSON.stringify({
        core: { components: { swiftMlx: {} } },
        localRetrieval: {
          version: 1,
          rule: localMlxRule,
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
      vi.stubEnv("EMBEDDING_MODEL", mlx.key);
      vi.stubEnv("KOED_LOCAL_MLX_SELECTION", selection);
      const queue = (await repo.listSourcesNeedingEmbeddings()).map(
        (row) => row.sourceId
      );
      expect(queue).not.toContain(first.sourceId);
      expect(queue).toEqual(
        expect.arrayContaining([pending.sourceId, unknown.sourceId])
      );
      expect(
        await repo.getCurrentSourceEmbeddingChunkCount({
          source: first,
          model: mlx.key,
          version: mlx.key,
          dimensions: 1024
        })
      ).toBe(1);
      expect(await write(first, mlx)).toEqual({
        inserted: false,
        ids: original.ids
      });
      await write(pending, mlx);
      vi.stubEnv("EMBEDDING_SERVICE_URL", "http://summary.fixture");
      vi.spyOn(globalThis, "fetch").mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              model: mlx.key,
              dimensions: 1024,
              artifactHash: mlx.defaultArtifactSha256,
              vectors: [vector(1)]
            })
          )
      );
      const search = async () =>
        (
          await repo.searchMemoryNodes(actor, {
            query: "related",
            scope: "personal",
            searchDomain: "global",
            retrievalStage: "leaf_search",
            limit: 5
          })
        ).results
          .map((row) => row.summaryText)
          .sort();
      expect(await search()).toEqual(["First memory", "Pending memory"]);
      vi.stubEnv("KOED_LOCAL_MLX_SELECTION", undefined);
      expect(await search()).toEqual(["Pending memory"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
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
