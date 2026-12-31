import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import * as shared from "@koed-labs/shared";
import {
  createDbPool,
  createEmbeddingCapacityRepository,
  createMemorySourceRepository,
  runDbMigrations
} from "@koed-labs/db";
import { createEmbeddingWorkflow } from "./embedding-workflow.js";
import { resolveWorkerEnv } from "./env-config.js";
import { resolvePdsEmbeddingCapability } from "./personal-device-sync-runtime.js";

const url = process.env.DATABASE_URL;

// Exercise Worker and PostgreSQL together. Only inference and the reviewed
// policy are fixtures. No public catalog entry or accelerator is needed.
it.skipIf(!url)(
  "reuses legacy and stamped Personal embeddings across both switches and Worker restarts",
  async () => {
    const admin = createDbPool({ connectionString: url });
    const name = "worker_switch_" + randomUUID().replaceAll("-", "");
    const home = mkdtempSync(resolve(tmpdir(), "worker-switch-"));
    const store = resolve(home, "runtime/native");
    const policy = shared.compileEmbeddingPolicy(
      (["gguf-cpu", "gguf-metal"] as const).flatMap((key) => {
        const gguf = shared.embeddingContractId(key);
        const mlx = shared.localMlxEpoch;
        return (["recall", "work"] as const).flatMap((use) => [
          { consumer: gguf, document: mlx, use },
          { consumer: mlx, document: gguf, use }
        ]);
      })
    );
    const check = shared.localReceiptDatabase;
    try {
      await admin.query(`create database "${name}"`);
      const testUrl = new URL(url!);
      testUrl.pathname = "/" + name;
      const pool = createDbPool({ connectionString: testUrl.href });
      try {
        await runDbMigrations(pool);
        vi.spyOn(shared, "localReceiptDatabase").mockImplementation(
          (receipt, use) => check(receipt, use, policy)
        );
        vi.stubEnv("KOED_HOME", home);
        vi.stubEnv("KOED_DEPENDENCY_MODE", "bundled-local");
        vi.stubEnv("EMBEDDING_SERVICE_URL", "http://fixture.invalid");
        const { database } = (
          await pool.query<{ database: string }>(`
        select encode(sha256(convert_to(system_identifier::text || ':' || current_database() || ':' ||
          (select oid::text from pg_catalog.pg_database where datname=current_database()),'UTF8')),'hex') as database
        from pg_control_system()`)
        ).rows[0]!;
        const repo = createMemorySourceRepository(pool);
        const actor = {
          userId: (
            await repo.createUser({ email: randomUUID() + "@fixture.test" })
          ).id
        };
        const session = await repo.createCapturedSession(actor, {
          externalSessionId: randomUUID(),
          cwd: "/fixture"
        });
        const create = async (content: string) =>
          (
            await repo.createMemoryEvent(actor, {
              sessionId: session.id,
              projectId: "fixture",
              actor: "user",
              visibility: "personal",
              eventType: "captured",
              rawEventType: "user_message",
              content,
              idempotencyKey: randomUUID()
            })
          ).id;
        const vector = Array.from({ length: 1024 }, (_, i) => Number(i === 0));
        let previous = "a".repeat(64);
        const restart = (swift: boolean) => {
          const model = shared.resolveSupportedEmbeddingModelConfig(
            swift ? shared.mlxModelKey : "qwen3-0.6b"
          );
          const raw = JSON.stringify({
            core: { components: swift ? { swiftMlx: {} } : { llamaCpp: {} } },
            localRetrieval: {
              version: 2,
              ...(swift ? { legacyGguf: "qwen3-0.6b-v1" } : {}),
              rule: policy.revision,
              database,
              sourceSelection: previous,
              indexDigest: "c".repeat(64),
              target: swift ? "swift-mlx" : "llama-server"
            }
          });
          const id = createHash("sha256").update(raw).digest("hex");
          const directory = resolve(store, "selections", id);
          mkdirSync(directory, { recursive: true });
          writeFileSync(resolve(directory, "selection.json"), raw);
          if (previous !== "a".repeat(64))
            unlinkSync(resolve(store, "current"));
          symlinkSync("selections/" + id, resolve(store, "current"));
          previous = id;
          vi.stubEnv("KOED_LOCAL_EMBEDDING_SELECTION", id);
          vi.stubEnv("EMBEDDING_MODEL", model.key);
          vi.stubEnv(
            "KOED_LOCAL_GGUF_EPOCH",
            swift ? undefined : shared.localGgufEpoch
          );
          vi.stubEnv(
            "KOED_LOCAL_MLX_EPOCH",
            swift ? shared.localMlxEpoch : undefined
          );
          const response = {
            model: model.key,
            dimensions: 1024,
            artifactHash: model.defaultArtifactSha256,
            vectors: [vector]
          };
          const infer = vi.fn(async (_url: unknown, options?: RequestInit) => {
            const { texts } = JSON.parse(String(options?.body)) as {
              texts: string[];
            };
            return Response.json({
              ...response,
              measuredTokens: 4,
              chunks: texts.map((text, inputIndex) => ({
                inputIndex,
                chunkIndex: 0,
                chunkCount: 1,
                tokenCount: 4,
                text,
                vector
              }))
            });
          });
          vi.stubGlobal("fetch", async () => Response.json(response));
          const workflow = createEmbeddingWorkflow({
            env: resolveWorkerEnv({ EMBEDDING_MODEL: model.key }),
            repository: () => createMemorySourceRepository(pool),
            fetchFn: infer
          });
          return { workflow, infer };
        };
        const backlog = () =>
          createEmbeddingCapacityRepository(pool).getSemanticBacklog({
            model: process.env.EMBEDDING_MODEL!,
            dimensions: 1024,
            version: process.env.EMBEDDING_MODEL!
          });
        const ids: string[] = [];
        const fingerprints = async () =>
          (
            await pool.query(`select m.id,m.local_processing_contract,
        m.xmin::text as row_version,v.xmin::text as vector_version,encode(sha256(vector_send(v.embedding)),'hex') as fingerprint
        from memory_embeddings m join memory_embeddings_1024 v on v.memory_embedding_id=m.id
        where m.invalidated_at is null order by m.created_at`)
          ).rows;
        for (const swift of [false, true, false, true]) {
          const before = await fingerprints();
          const { workflow, infer } = restart(swift);
          for (const id of ids)
            expect(
              await workflow.embedSource("memory_event", id)
            ).toMatchObject({ inserted: false });
          await workflow.embedSources(
            ids.map((sourceId) => ({ sourceType: "memory_event", sourceId }))
          );
          expect(infer).not.toHaveBeenCalled();
          expect(await repo.listSourcesNeedingEmbeddings()).toEqual([]);
          expect(await fingerprints()).toEqual(before);
          expect(await backlog()).toMatchObject({
            completedSources: ids.length,
            blockedOnDeviceClaim: 0,
            pendingMemoryEvents: 0
          });
          const id = await create("Fixture event " + ids.length);
          ids.push(id);
          expect(await backlog()).toMatchObject({
            completedSources: ids.length - 1,
            blockedOnDeviceClaim: 0,
            pendingMemoryEvents: 1
          });
          // The original GGUF writer did not record a processing contract.
          if (ids.length === 1) vi.stubEnv("KOED_LOCAL_GGUF_EPOCH", undefined);
          expect(await workflow.embedSource("memory_event", id)).toMatchObject({
            inserted: true
          });
          expect(infer).toHaveBeenCalledTimes(1);
          const after = await fingerprints();
          expect(after).toHaveLength(ids.length);
          expect(after.at(-1)?.local_processing_contract).toBe(
            ids.length === 1
              ? null
              : swift
                ? shared.localMlxEpoch
                : shared.localGgufEpoch
          );
          const { results } = await repo.searchMemoryNodes(actor, {
            query: "fixture",
            scope: "personal",
            searchDomain: "global",
            retrievalStage: "raw_fallback_search",
            limit: 10
          });
          expect(results.map((row) => row.citation.sourceId).sort()).toEqual(
            [...ids].sort()
          );
        }
        const vectorOnly = () =>
          repo.searchMemoryNodes(actor, {
            query: "unrelated",
            scope: "personal",
            searchDomain: "global",
            retrievalStage: "raw_fallback_search",
            limit: 10
          });
        const setHash = (hash: string) =>
          pool.query(
            "update memory_embeddings set embedding_source_content_hash=$2 where memory_event_id=$1",
            [ids[0], hash]
          );
        await setHash("A".repeat(43));
        expect(
          (await repo.listSourcesNeedingEmbeddings()).map((row) => row.sourceId)
        ).toEqual([ids[0]]);
        expect(await backlog()).toMatchObject({
          completedSources: 3,
          blockedOnDeviceClaim: 0,
          pendingMemoryEvents: 1
        });
        // The source revision and chunk hash still match. Only the full
        // canonical content hash is damaged, and no lexical hit can mask it.
        const damaged = await vectorOnly();
        expect(
          damaged.results.map((hit) => hit.citation.sourceId).sort()
        ).toEqual(ids.slice(1).sort());
        expect(damaged.metadata.semanticRetrievalComplete).toBe(false);
        await setHash(
          createHash("sha256").update("Fixture event 0").digest("base64url")
        );
        const repaired = await vectorOnly();
        expect(repaired.results).toHaveLength(4);
        expect(repaired.metadata.semanticRetrievalComplete).toBe(true);
        await pool.query(
          "update memory_events set source_hash='different-revision-'||id::text where id=any($1::uuid[])",
          [ids.slice(0, 2)]
        );
        // Both producers now have an intact vector for a superseded revision.
        expect(await backlog()).toMatchObject({
          completedSources: 2,
          blockedOnDeviceClaim: 0,
          pendingMemoryEvents: 2
        });
        const stale = await repo.searchMemoryNodes(actor, {
          query: "fixture",
          scope: "personal",
          searchDomain: "global",
          retrievalStage: "raw_fallback_search",
          limit: 10
        });
        expect(
          stale.results.map((row) => row.citation.sourceId).sort()
        ).toEqual(ids.slice(2).sort());
        expect(stale.metadata.semanticRetrievalComplete).toBe(false);

        // Map the two intact local results (one from each producer) and a
        // missing result. No peer import or publication grant is installed.
        const missing = await create("Pending device work");
        const groupId = randomUUID();
        await pool.query(
          `with identity as (
             insert into local_personal_identities(owner_user_id,opaque_identity_id)
             values ($1,$2) returning id
           ), device_group as (
             insert into personal_device_groups(local_personal_identity_id,group_id,
               authority_key_id,authority_public_key,recovery_signing_key_id,
               recovery_signing_public_key,recovery_kem_key_id,recovery_kem_public_key,
               recovery_kit_hash,current_epoch,head_sequence,head_hash)
             select id,$2,'authority','public','recovery','public','kem','public','hash','1','1','head'
             from identity returning id
           )
           insert into pds_memory_event_mappings(group_id,memory_event_id,logical_event_id,
             source_fingerprint,source_closure_hash,content_hash,source_ordinals)
           select g.id,e.id,e.id::text,e.id::text,'closure',e.id::text,array['0']
           from device_group g cross join memory_events e where e.id=any($3::uuid[])`,
          [actor.userId, groupId, [...ids.slice(2), missing]]
        );
        const claimable = async () => {
          const model = shared.resolveSupportedEmbeddingModelConfig(
            process.env.EMBEDDING_MODEL
          );
          const { contract } = resolvePdsEmbeddingCapability({
            model,
            modelArtifactHash: model.defaultArtifactSha256,
            status: {
              enabled: true,
              healthy: true,
              model: model.key,
              dimensions: model.dimensions
            }
          });
          const claims = await repo.listPdsMemoryEmbeddingClaimCandidates({
            userId: actor.userId,
            groupId,
            contract
          });
          return claims.map((claim) => claim.localSourceId).sort();
        };
        const mapped = await fingerprints();
        for (const swift of [false, true]) {
          restart(swift);
          expect(await claimable()).toEqual([missing]);
          expect(await fingerprints()).toEqual(mapped);
        }
        // An incomplete or stale GGUF result must still allow a new MLX claim.
        await pool.query(
          "update memory_embeddings set source_chunk_count=2 where memory_event_id=$1",
          [ids[2]]
        );
        expect(await claimable()).toEqual([missing, ids[2]!].sort());
        await pool.query(
          "update memory_embeddings set source_chunk_count=1 where memory_event_id=$1",
          [ids[2]]
        );
        await pool.query(
          "update memory_events set source_hash='changed' where id=$1",
          [ids[2]]
        );
        expect(await claimable()).toEqual([missing, ids[2]!].sort());

        // An unstamped GGUF vector mapped to a peer cannot use the local
        // legacy rule, even when its source and model match.
        await pool.query(
          "update memory_embeddings set local_processing_contract=null where memory_event_id=$1",
          [ids[2]]
        );
        await pool.query(
          "update memory_events set source_hash=(select source_hash from memory_embeddings where memory_event_id=$1) where id=$1",
          [ids[2]]
        );
        expect(await claimable()).toEqual([missing]);
        await pool.query(
          `insert into pds_memory_embedding_mappings(group_id,memory_embedding_id,
             logical_embedding_id,logical_source_type,logical_source_id,source_content_hash,
             compatibility_contract_hash,vector_hash)
           select g.id,m.id,'peer','memory_event',m.memory_event_id::text,'source','contract','vector'
           from personal_device_groups g cross join memory_embeddings m
           where g.group_id=$1 and m.memory_event_id=$2`,
          [groupId, ids[2]]
        );
        expect(await claimable()).toEqual([missing, ids[2]!].sort());
        expect(
          (await vectorOnly()).results.map((hit) => hit.citation.sourceId)
        ).toEqual([ids[3]]);

        // A hosted GGUF import after MLX activation has neither a local
        // contract nor a peer mapping. It must still miss the legacy rule.
        const hostedId = await create("Hosted Personal result");
        const source = await repo.getEmbeddableSource("memory_event", hostedId);
        if (!source) throw new Error("Missing hosted source");
        const hostedPolicy = await repo.upsertPersonalSourceReplicationPolicy(
          actor,
          {
            enabled: true,
            mode: "hosted_personal",
            targetUpstreamId: "hosted-fixture",
            effectiveFrom: new Date().toISOString()
          }
        );
        const gguf = shared.resolveSupportedEmbeddingModelConfig("qwen3-0.6b");
        const imported = await repo.replaceSourceEmbeddings({
          source,
          hostedPersonalAuthority: {
            ownerUserId: actor.userId,
            targetUpstreamId: "hosted-fixture",
            policyUpdatedAt: hostedPolicy.updatedAt
          },
          model: gguf.key,
          version: gguf.key,
          dimensions: gguf.dimensions,
          modelArtifactHash: gguf.defaultArtifactSha256,
          tokenizer: gguf.tokenizer,
          inputTransform: gguf.inputTransform,
          pooling: gguf.pooling,
          normalization: gguf.normalization,
          chunks: [
            {
              vector,
              chunkIndex: 0,
              chunkCount: 1,
              inputTokenCount: 4,
              sourceText: source.text
            }
          ]
        });
        expect(imported.inserted).toBe(true);
        const request = vi.fn(async () =>
          Response.json({ state: "hosted_pending" })
        );
        const hostedWorkflow = createEmbeddingWorkflow({
          env: resolveWorkerEnv({
            EMBEDDING_MODEL: shared.mlxModelKey,
            MEMORY_API_URL: "http://fixture.invalid",
            MEMORY_API_TOKEN: "fixture"
          }),
          repository: () => repo,
          fetchFn: request
        });
        await expect(
          hostedWorkflow.embedSource("memory_event", hostedId)
        ).rejects.toThrow(
          "Hosted Personal embedding artifact is not available yet"
        );
        expect(request).toHaveBeenCalledWith(
          new URL(
            "http://fixture.invalid/v1/personal-semantic-artifacts/import"
          ),
          expect.objectContaining({
            body: expect.stringContaining(shared.mlxModelKey)
          })
        );
        await repo.deletePersonalSourceReplicationPolicy(actor);
        expect(
          (await vectorOnly()).results.map((hit) => hit.citation.sourceId)
        ).not.toContain(hostedId);
        expect(
          (await repo.listSourcesNeedingEmbeddings()).map((row) => row.sourceId)
        ).toContain(hostedId);
        // The original GGUF contract remains searchable.
        restart(false);
        expect(
          (await vectorOnly()).results.map((hit) => hit.citation.sourceId)
        ).toContain(hostedId);
      } finally {
        await pool.end();
        await admin.query(`drop database "${name}"`);
      }
    } finally {
      await admin.end();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      rmSync(home, { force: true, recursive: true });
    }
  },
  60000
);
