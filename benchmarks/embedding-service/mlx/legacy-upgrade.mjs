// Run only against an isolated local fixture cluster. Build the pinned
// historical writer separately as described in the benchmark guide.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import process from "node:process";
import { URL, pathToFileURL } from "node:url";
const release = process.env.KOED_LEGACY_RELEASE;
const socket = process.env.KOED_TEST_PG_SOCKET;
assert(
  release && socket && socket.startsWith("/"),
  "Provide a release tree and private test socket."
);
import { checkSourceKinds } from "./legacy-sources.mjs";
const { observeOriginal, exerciseLegacyRecall } =
  await import("./legacy-observer-fixture.mjs");
const { createDbPool, createMemorySourceRepository, runDbMigrations } =
  await import("../../../packages/db/dist/index.js");
const { localGgufEpoch, localMlxEpoch, mlxModelConfig } =
  await import("../../../packages/shared/dist/index.js");
const { describeGgufAudit, ggufAuditSql, mixedIndexAuditSql, parseGgufAudit } =
  await import("../../../packages/koed-server/dist/gguf-index-audit.js");

const old = await import(
  pathToFileURL(resolve(release, "packages/db/dist/index.js")).href
);
const { resolveSupportedEmbeddingModelConfig } = await import(
  pathToFileURL(resolve(release, "packages/shared/dist/index.js")).href
);
const { tag, revision } = JSON.parse(
  readFileSync(resolve(release, "writer.json"), "utf8")
);
const { resolveWorkerEnv } = await import(
  pathToFileURL(resolve(release, "apps/worker/dist/env-config.js")).href
);
const { createEmbeddingWorkflow } = await import(
  pathToFileURL(resolve(release, "apps/worker/dist/embedding-workflow.js")).href
);
const model = resolveSupportedEmbeddingModelConfig();
assert.equal(model.key, "qwen3-0.6b");
const vector = Array.from({ length: 1024 }, (_, i) => Number(i === 0));
const name = "upgrade_" + randomUUID().replaceAll("-", "");
const url = new URL("postgresql://koed@localhost/postgres");
url.port = process.env.KOED_TEST_PG_PORT ?? "5432";
url.searchParams.set("host", socket);
const admin = createDbPool({ connectionString: url.href });
try {
  await admin.query(`create database "${name}"`);
  url.pathname = "/" + name;
  const pool = createDbPool({ connectionString: url.href });
  try {
    await old.runDbMigrations(pool);
    const before = old.createMemorySourceRepository(pool);
    const actor = {
      userId: (
        await before.createUser({ email: randomUUID() + "@fixture.test" })
      ).id
    };
    const session = await before.createCapturedSession(actor, {
      externalSessionId: randomUUID(),
      cwd: "/fixture"
    });
    const create = (repo) =>
      repo.createMemoryEvent(actor, {
        sessionId: session.id,
        projectId: "fixture",
        actor: "user",
        visibility: "personal",
        eventType: "captured",
        rawEventType: "user_message",
        content: "Synthetic historical input",
        idempotencyKey: randomUUID()
      });
    // Exercise the unmodified release configuration, parser and database
    // writer. Only inference is synthetic. Never contact either endpoint.
    async function embedHistorical(type, sourceId, text, overrides = {}) {
      const env = resolveWorkerEnv(overrides);
      const endpoint =
        overrides.EMBEDDING_SERVICE_URL ?? "http://embedding-service:8000";
      assert.equal(env.embeddingServiceUrl, endpoint);
      let calls = 0;
      const workflow = createEmbeddingWorkflow({
        env,
        repository: () => before,
        fetchFn: async (url, request) => {
          calls++;
          assert.equal(String(url), endpoint + "/embed");
          const { texts } = JSON.parse(request.body);
          assert.deepEqual(texts, [text]);
          return globalThis.Response.json({
            model: model.key,
            dimensions: 1024,
            measuredTokens: 4,
            vectors: [vector],
            chunks: [
              {
                inputIndex: 0,
                chunkIndex: 0,
                chunkCount: 1,
                tokenCount: 4,
                text: texts[0],
                vector
              }
            ]
          });
        }
      });
      assert.equal((await workflow.embedSource(type, sourceId)).inserted, true);
      assert.equal(calls, 1);
    }
    async function historicalWrite(overrides = {}) {
      const event = await create(before);
      await embedHistorical(
        "memory_event",
        event.id,
        "Synthetic historical input",
        overrides
      );
      const result = await pool.query(
        `select me.id,me.embedding_model,me.embedding_version,
        me.embedding_dimensions,me.model_artifact_hash,me.tokenizer,me.input_transform,me.pooling,me.normalization,
        me.embedding_source_content_hash,me.embedding_input_hash,me.source_chunk_count,me.source_chunk_index,
        me.input_token_count,encode(sha256(vector_send(v.embedding)),'hex') as vector
        from memory_embeddings me join memory_embeddings_1024 v on v.memory_embedding_id=me.id
        where me.memory_event_id=$1`,
        [event.id]
      );
      assert.equal(result.rowCount, 1);
      return result.rows[0];
    }
    async function write(
      repo,
      { producer = model, epoch, excerpts, hostedPersonalAuthority }
    ) {
      const event = await create(repo);
      const source = await repo.getEmbeddableSource("memory_event", event.id);
      assert(source);
      const result = await repo.replaceSourceEmbeddings({
        source,
        model: producer.key,
        version: producer.key,
        dimensions: producer.dimensions,
        modelArtifactHash: producer.defaultArtifactSha256,
        tokenizer: producer.tokenizer,
        inputTransform: producer.inputTransform,
        pooling: producer.pooling,
        normalization: producer.normalization,
        ...(epoch ? { localProcessingContract: epoch } : {}),
        hostedPersonalAuthority,
        chunks: (excerpts ?? [source.text]).map(
          (sourceText, chunkIndex, all) => ({
            sourceText,
            chunkIndex,
            chunkCount: all.length,
            inputTokenCount: 4,
            vector: Array.from({ length: producer.dimensions }, (_, i) =>
              Number(i === 0)
            )
          })
        )
      });
      return result.ids[0];
    }
    const { id, ...retained } = await historicalWrite();
    assert.equal(retained.model_artifact_hash, model.defaultArtifactSha256);
    const snapshot = async () =>
      (
        await pool.query(
          `
      select (to_jsonb(m)-'local_processing_contract'-'pds_embedding_receipt') as original,
        encode(sha256(vector_send(v.embedding)),'hex') as vector,
        m.xmin::text as row_version,v.xmin::text as vector_version
      from memory_embeddings m join memory_embeddings_1024 v on v.memory_embedding_id=m.id
      where m.id=$1`,
          [id]
        )
      ).rows[0];
    const unchanged = await snapshot();
    const audit = async (client = pool) => {
      const { audit: value } = (await client.query(ggufAuditSql)).rows[0];
      assert.match(value, /^koed-audit:/);
      return parseGgufAudit(value.slice("koed-audit:".length));
    };
    const original = await audit();
    const changed = await pool.connect();
    try {
      await changed.query("begin");
      await changed.query(
        `update memory_events set payload=payload || '{"metadata":{"approvalReview":true}}'::jsonb
        where id=(select memory_event_id from memory_embeddings where id=$1)`,
        [id]
      );
      assert.equal((await audit(changed)).invalid, 1);
    } finally {
      await changed.query("rollback");
      changed.release();
    }
    const signed = await observeOriginal(pool);
    await checkSourceKinds({
      before,
      pool,
      actor,
      event: await create(before),
      embedHistorical,
      audit
    });
    assert.equal(original.historical, 1);
    // A different endpoint can claim the same model and return valid unit
    // vectors. Each saved excerpt also hashes correctly on its own.
    for (const [parts, valid] of [
      [["Synthetic historical"], false],
      [["input", "Synthetic historical"], false],
      [["Synthetic", "historical input"], true],
      [["Synthe", "tic historical", "input"], true],
      [["Synthetic", "historical  input"], false]
    ]) {
      const sample = await write(before, { excerpts: parts });
      const result = await audit();
      assert.equal(result.invalid, valid ? 0 : 1, JSON.stringify(parts));
      assert.equal(result.historical, valid ? 2 : 1);
      assert.equal(describeGgufAudit(result).eligible, valid ? 2 : 1);
      await pool.query(
        "update memory_embeddings set invalidated_at=now() where memory_event_id=(select memory_event_id from memory_embeddings where id=$1)",
        [sample]
      );
    }
    // Same input, metadata, vector and writer as the observed source.
    // A different endpoint would be indistinguishable from these fields.
    const { id: ambiguous, ...overridden } = await historicalWrite({
      EMBEDDING_SERVICE_URL: "http://alternative.invalid"
    });
    assert.deepEqual(overridden, retained);
    const { id: custom, ...customMetadata } = await historicalWrite({
      KOED_EMBEDDING_MODEL_SHA256: "f".repeat(64)
    });
    assert.deepEqual(customMetadata, {
      ...retained,
      model_artifact_hash: "f".repeat(64)
    });
    await runDbMigrations(pool);
    assert.equal(
      (
        await pool.query(
          "select count(*) from memory_embeddings where local_processing_contract is null and hosted_upstream_id is null and invalidated_at is null"
        )
      ).rows[0].count,
      "3"
    );
    assert.equal((await audit()).unsupported, 1);
    assert.equal(describeGgufAudit(await audit()).eligible, 2);
    await exerciseLegacyRecall({
      pool,
      repo: createMemorySourceRepository(pool),
      id,
      ambiguous,
      custom,
      actor,
      signed
    });
    const current = await audit();
    assert.deepEqual(current, original);
    assert.equal(describeGgufAudit(current).blocked, 0);
    for (const [column, value, reason] of [
      ["input_transform", "'unknown'", "unsupported"],
      ["tokenizer", "null", "unsupported"],
      ["embedding_version", "'unknown'", "unsupported"],
      ["embedding_dimensions", "384", "unsupported"],
      ["normalization", "null", "unsupported"],
      ["pooling", "'mean'", "unsupported"],
      ["local_processing_contract", "'forged'", "unsupported"],
      ["source_chunk_count", "2", "incomplete"],
      ["source_hash", "'wrong'", "invalid"],
      ["embedding_source_content_hash", "repeat('A',43)", "invalid"],
      ["source_text", "'[koed encrypted embedding source]'", "invalid"],
      ["embedding_input_hash", "repeat('A',43)", "invalid"]
    ]) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query(
          `update memory_embeddings set ${column}=${value} where id=$1`,
          [id]
        );
        const check = parseGgufAudit(
          (await client.query(ggufAuditSql)).rows[0].audit.slice(
            "koed-audit:".length
          )
        );
        assert.equal(check[reason], 1, column);
        assert.equal(describeGgufAudit(check).eligible, 0);
      } finally {
        await client.query("rollback");
        client.release();
      }
    }
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(
        "update memory_embeddings_1024 set embedding=embedding * embedding - embedding where memory_embedding_id=$1",
        [id]
      );
      const invalid = parseGgufAudit(
        (await client.query(ggufAuditSql)).rows[0].audit.slice(
          "koed-audit:".length
        )
      );
      assert.equal(invalid.invalid, 1);
      await client.query(
        "update memory_embeddings set personal_deleted_at=now() where id=$1",
        [id]
      );
      const deleted = parseGgufAudit(
        (await client.query(ggufAuditSql)).rows[0].audit.slice(
          "koed-audit:".length
        )
      );
      assert.equal(deleted.historical, 0);
      assert.notEqual(deleted.fingerprint, current.fingerprint);
    } finally {
      await client.query("rollback");
      client.release();
    }
    const repo = createMemorySourceRepository(pool);
    await write(repo, { epoch: localGgufEpoch });
    const mixed = describeGgufAudit(await audit());
    assert.equal(mixed.verified, 1);
    assert.equal(mixed.eligible, 2);
    assert.equal(mixed.unverified, 0);
    assert.equal(mixed.blocked, 0);
    const mixedAudit = async () => {
      const value = (await pool.query(mixedIndexAuditSql())).rows[0].audit;
      assert.match(value, /^koed-mixed:[a-f0-9]{64}:/);
      return parseGgufAudit(value.slice("koed-mixed:".length + 65));
    };
    const prior = await mixedAudit();
    await write(repo, { producer: mlxModelConfig, epoch: localMlxEpoch });
    const withMlx = await mixedAudit();
    assert.notEqual(withMlx.fingerprint, prior.fingerprint);
    assert.equal(withMlx.verified, 2);
    assert.equal(withMlx.historical, 1);
    assert.equal((await audit()).unsupported, 1);
    const policy = await repo.upsertPersonalSourceReplicationPolicy(actor, {
      enabled: true,
      targetUpstreamId: "hosted-fixture",
      mode: "hosted_personal",
      effectiveFrom: new Date().toISOString()
    });
    assert.notEqual((await mixedAudit()).fingerprint, withMlx.fingerprint);
    await write(repo, {
      hostedPersonalAuthority: {
        ownerUserId: actor.userId,
        targetUpstreamId: "hosted-fixture",
        policyUpdatedAt: policy.updatedAt
      }
    });
    await repo.deletePersonalSourceReplicationPolicy(actor);
    const imported = await mixedAudit();
    assert.equal(imported.unsupported, 1);
    assert.equal(imported.historical, 1);
    assert.equal(imported.verified, 2);
    assert.equal((await audit()).unsupported, 2);
    assert.deepEqual(await snapshot(), {
      ...unchanged,
      original: { ...unchanged.original, hosted_upstream_id: null }
    });
    process.stdout.write(
      `${tag} (${revision})` +
        " Historical Worker, schema upgrade, mixed-age coverage and negative controls passed.\n"
    );
  } finally {
    await pool.end();
    await admin.query(`drop database "${name}"`);
  }
} finally {
  await admin.end();
}
