// This observer exists only for synthetic writes in the historical upgrade
// test. Neither private keys nor permissions leave this process.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  unlinkSync
} from "node:fs";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import process from "node:process";
import { signOriginal } from "./legacy-sign.mjs";
import { URL, pathToFileURL } from "node:url";
const root = resolve(import.meta.dirname, "../../..");
const sharedFile = (name) =>
  pathToFileURL(resolve(root, "packages/shared/dist", name + ".js")).href;
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const { revision } = JSON.parse(
  readFileSync(resolve(process.env.KOED_LEGACY_RELEASE, "writer.json"), "utf8")
);
assert.match(revision, /^[0-9a-f]{40}$/);
const rules = [false, true].map((allowWorkReuse) => ({
  rule: sha("fixture/controlled/" + revision + "/" + String(allowWorkReuse)),
  publicKey: publicKey.export({ format: "jwk" }).x,
  allowWorkReuse
}));
const compatibility = sharedFile("embedding-compatibility");
const { embeddingContractId, localMlxEpoch } = await import(
  compatibility + "?original"
);
const permissions = ["gguf-metal", "gguf-cpu"].flatMap((target) => {
  const gguf = embeddingContractId(target);
  return ["recall", "work", "import"].map((use) => ({
    consumer: localMlxEpoch,
    document: gguf,
    use
  }));
});
const fixtures = new Map([
  [
    sharedFile("embedding-permissions"),
    "export const releaseEmbeddingPermissions=" + JSON.stringify(permissions)
  ],
  [
    sharedFile("legacy-gguf-authorities"),
    "export const legacyGgufAuthorities=" + JSON.stringify(rules)
  ]
]);
registerHooks({
  resolve(specifier, context, next) {
    const entry = next(specifier, context);
    return fixtures.has(entry.url)
      ? { ...entry, url: entry.url + "?fixture" }
      : entry;
  },
  load(url, context, next) {
    const source = fixtures.get(url.split("?")[0]);
    return source && url.endsWith("?fixture")
      ? { format: "module", source, shortCircuit: true }
      : next(url, context);
  }
});
const shared = await import(sharedFile("index"));
const { checkSwitchCoverage } =
  await import("../../../packages/koed-server/dist/embedding-switch.js");
const { mixedIndexAuditSql, ggufHistoryAuditSql, parseGgufAudit } =
  await import("../../../packages/koed-server/dist/gguf-index-audit.js");
export function observeOriginal(pool) {
  return signOriginal(pool, shared, rules, privateKey);
}

// The prior source is fully mapped for Personal Device Sync. It can still
// follow the existing exact wire format. Enabling an approved pair cannot
// mint the missing original processing stamp.
async function checkPublication(pool, repo, userId, sourceId) {
  const groupId = "group-fixture";
  const key = (label) => createHash("sha256").update(label).digest("base64url");
  const result = await pool.query(
    `
 with identity as (
   insert into local_personal_identities(owner_user_id,opaque_identity_id)
   values ($1,'fixture-owner') returning id
 )
 insert into personal_device_groups(local_personal_identity_id,group_id,authority_key_id,
 authority_public_key,recovery_signing_key_id,recovery_signing_public_key,recovery_kem_key_id,
 recovery_kem_public_key,recovery_kit_hash,current_epoch,head_sequence,head_hash)
 select id,$2,'authority','auth-key','signing','sign-key','kem','kem-key','recovery','1','1','head'
 from identity returning id`,
    [userId, groupId]
  );
  const group = result.rows[0].id;
  await pool.query(
    `insert into pds_retained_packages(group_id,owner_user_id,package_id,source_manifest_hash,
 source_fingerprint,source_closure_hash,origin_deployment_id,origin_device_id,source_sequence,encrypted_envelope,state)
 values($1,$2,$3,$4,$5,$6,'deployment','origin','1','{"ciphertext":"fixture"}','ready')`,
    [group, userId, key("pkg"), key("manifest"), key("source"), key("closure")]
  );
  await pool.query(
    `insert into pds_memory_event_mappings(group_id,memory_event_id,logical_event_id,
 source_fingerprint,source_closure_hash,content_hash,source_ordinals)
 values ($1,$2,$3,$4,$5,$6,array['0']::text[])`,
    [
      group,
      sourceId,
      key("logical"),
      key("source"),
      key("closure"),
      key("content")
    ]
  );
  const gguf = shared.resolveSupportedEmbeddingModelConfig("qwen3-0.6b");
  const contract = {
    artifactClass: "memory_embedding/v1",
    modelKey: gguf.key,
    embeddingVersion: gguf.key,
    dimensions: String(gguf.dimensions),
    modelArtifactHash: gguf.defaultArtifactSha256,
    tokenizer: gguf.tokenizer,
    inputTransform: gguf.inputTransform,
    pooling: gguf.pooling,
    normalization: gguf.normalization
  };
  const candidates = () =>
    repo.listPdsPortableMemoryEmbeddingCandidates({
      userId,
      groupId,
      contract
    });
  delete process.env.KOED_LOCAL_EMBEDDING_SELECTION;
  delete process.env.KOED_EMBEDDING_MODEL_SHA256;
  process.env.EMBEDDING_MODEL = gguf.key;
  const exact = await candidates();
  assert.equal(exact.length, 1);
  assert.equal(exact[0].chunks[0].embedding.processing, undefined);
  process.env.KOED_LOCAL_GGUF_EPOCH = shared.localGgufEpoch;
  assert.equal(
    shared.pdsEmbeddingPair("import", "send").contractHash,
    shared.pdsArtifactCompatibilityHash(contract)
  );
  assert.deepEqual(await candidates(), []);
  return group;
}

export async function exerciseLegacyRecall({
  pool,
  repo,
  id,
  ambiguous,
  custom,
  actor,
  signed
}) {
  const home = mkdtempSync(resolve(root, "scratch/history-"));
  const store = resolve(home, "runtime/native");
  const file = shared.legacyGgufEvidencePath(home);
  mkdirSync(store, { recursive: true });
  symlinkSync("native", file);
  assert.throws(
    () => shared.readLegacyGgufEvidence(home),
    /regular GGUF history/
  );
  unlinkSync(file);
  const env = { ...process.env };
  const originalFetch = globalThis.fetch;
  const model = shared.mlxModelConfig;
  const sourceId = (
    await pool.query(
      "select memory_event_id from memory_embeddings where id=$1",
      [id]
    )
  ).rows[0].memory_event_id;
  const source = await repo.getEmbeddableSource("memory_event", sourceId);
  const search = async () =>
    repo.searchMemoryNodes(actor, {
      scope: "personal",
      searchDomain: "global",
      query: "historical",
      retrievalStage: "fresh_pending_search",
      limit: 8
    });
  const covered = () =>
    repo.getCurrentSourceEmbeddingChunkCount({
      source,
      model: model.key,
      version: model.key,
      dimensions: model.dimensions
    });
  try {
    process.env.KOED_HOME = home;
    process.env.KOED_DEPENDENCY_MODE = "bundled-local";
    process.env.EMBEDDING_MODEL = model.key;
    process.env.EMBEDDING_SERVICE_URL = "http://fixture.local";
    delete process.env.KOED_LOCAL_GGUF_EPOCH;
    delete process.env.KOED_LOCAL_MLX_EPOCH;
    globalThis.fetch = async (url) => {
      assert.equal(new URL(url).host, "fixture.local");
      const active = shared.resolveSupportedEmbeddingModelConfig(
        process.env.EMBEDDING_MODEL
      );
      return globalThis.Response.json({
        model: active.key,
        dimensions: active.dimensions,
        artifactHash: active.defaultArtifactSha256,
        vectors: [Array.from({ length: 1024 }, (_, i) => Number(i === 0))]
      });
    };
    // A blocked review must leave the existing runtime usable, including
    // results from custom and partially written historical sources.
    delete process.env.KOED_LOCAL_EMBEDDING_SELECTION;
    delete process.env.KOED_LOCAL_MLX_SELECTION;
    delete process.env.KOED_EMBEDDING_MODEL_SHA256;
    process.env.EMBEDDING_MODEL = "qwen3-0.6b";
    const existing = async () =>
      (await search()).results.map((row) => row.sourceId).sort();
    const expected = (
      await pool.query(
        "select memory_event_id from memory_embeddings where id=any($1::uuid[])",
        [[id, ambiguous, custom]]
      )
    ).rows
      .map((row) => row.memory_event_id)
      .sort();
    assert.equal(expected.length, 3);
    for (const count of [1, 2]) {
      await pool.query(
        "update memory_embeddings set source_chunk_count=$2 where id=$1",
        [ambiguous, count]
      );
      assert.deepEqual(await existing(), expected);
      const report = (await pool.query(mixedIndexAuditSql())).rows[0].audit;
      const blocked = parseGgufAudit(report.split(":").slice(2).join(":"));
      assert.equal(blocked.unsupported, 1);
      assert.equal(blocked.incomplete, count - 1);
      assert.throws(
        () => checkSwitchCoverage(blocked),
        /Keep the current runtime/
      );
      assert.deepEqual(await existing(), expected);
    }
    await pool.query(
      "update memory_embeddings set source_chunk_count=1 where id=$1",
      [ambiguous]
    );
    await pool.query(
      "update memory_embeddings set invalidated_at=now() where id=$1",
      [custom]
    );
    process.env.EMBEDDING_MODEL = model.key;
    const exclude = () =>
      pool.query(
        "update memory_embeddings set invalidated_at=now() where id=$1",
        [ambiguous]
      );
    for (const record of signed) {
      await pool.query(
        "update memory_embeddings set invalidated_at=null where id=$1",
        [ambiguous]
      );
      writeFileSync(file, JSON.stringify(record));
      const evidence = shared.readLegacyGgufEvidence(home);
      assert(evidence);
      const mixed = async (client = pool) => {
        const { audit } = (
          await client.query(mixedIndexAuditSql(undefined, evidence))
        ).rows[0];
        return parseGgufAudit(audit.split(":").slice(2).join(":"));
      };
      const check = await mixed();
      assert.equal(check.historical, evidence.work ? 1 : 2);
      assert.throws(
        () => checkSwitchCoverage(check),
        /Keep the current runtime/
      );
      const result = (await pool.query(ggufHistoryAuditSql(evidence))).rows[0];
      assert.equal(
        parseGgufAudit(result.audit.slice("koed-audit:".length)).verified,
        1
      );
      // Exercise the retrieval decision on its own. A real switch also
      // requires the independent work rule as checked above.
      const receipt = JSON.stringify({
        core: { components: { swiftMlx: {} } },
        localRetrieval: {
          version: 2,
          target: "swift-mlx",
          database: evidence.database,
          rule: shared.releaseEmbeddingPolicy.revision,
          legacy: evidence.revision,
          indexDigest: check.fingerprint,
          sourceSelection: sha("fixture")
        }
      });
      const selection = sha(receipt);
      const dir = resolve(store, "selections", selection);
      mkdirSync(dir, { recursive: true });
      writeFileSync(resolve(dir, "selection.json"), receipt);
      symlinkSync("selections/" + selection, resolve(store, "current"));
      process.env.KOED_LOCAL_EMBEDDING_SELECTION = selection;
      const partial = await search();
      assert.deepEqual(
        partial.results.map((row) => row.sourceId),
        [sourceId]
      );
      assert.equal(partial.metadata.semanticRetrievalComplete, false);
      assert.equal(await covered(), evidence.work ? 1 : null);
      const pending = await repo.listSourcesNeedingEmbeddings();
      assert.equal(
        pending.some((row) => row.sourceId === sourceId),
        !evidence.work
      );
      assert.equal(
        shared.localReceiptDatabase(
          JSON.parse(receipt).localRetrieval,
          "import"
        ),
        undefined
      );
      await exclude();
      const clean = await mixed();
      assert.notEqual(clean.fingerprint, check.fingerprint);
      assert.equal(clean.historical, evidence.work ? 0 : 1);
      if (evidence.work) checkSwitchCoverage(clean);
      else assert.throws(() => checkSwitchCoverage(clean));
      assert.equal((await search()).metadata.semanticRetrievalComplete, true);
      // A different unit vector with otherwise identical provenance must
      // invalidate the source-specific approval even when every norm passes.
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query(
          "update memory_embeddings_1024 set embedding=('[0,1,' || repeat('0,',1021) || '0]')::vector where memory_embedding_id=$1",
          [id]
        );
        assert.equal((await mixed(client)).historical, 1);
        assert.equal(
          (await client.query(shared.legacyGgufRowsSql(evidence))).rowCount,
          0
        );
      } finally {
        await client.query("rollback");
        client.release();
      }
      writeFileSync(
        file,
        JSON.stringify({
          ...record,
          observation: { ...record.observation, sources: [sha("untrusted")] }
        })
      );
      await assert.rejects(covered, /could not verify/);
      unlinkSync(file);
      await assert.rejects(covered, /evidence changed/);
      unlinkSync(resolve(store, "current"));
    }
    const group = await checkPublication(pool, repo, actor.userId, sourceId);
    const evidence = shared.verifyLegacyGgufEvidence(signed[1]);
    const client = await pool.connect();
    try {
      await client.query("begin");
      const matches = async () =>
        (await client.query(shared.legacyGgufRowsSql(evidence))).rowCount;
      assert.equal(await matches(), 1);
      const stale = await client.query(
        mixedIndexAuditSql(shared.compileEmbeddingPolicy([]), evidence)
      );
      assert.equal(
        parseGgufAudit(stale.rows[0].audit.split(":").slice(2).join(":"))
          .historical,
        1
      );
      // A mapped source can be locally embedded. A mapped vector of
      // uncertain origin cannot be admitted under the local writer rule.
      await client.query(
        `insert into pds_memory_embedding_mappings(group_id,memory_embedding_id,
          logical_embedding_id,logical_source_type,logical_source_id,source_content_hash,
          compatibility_contract_hash,vector_hash)
          values($1,$2,'fixture-embedding','memory_event','fixture-event','source','contract','vector')`,
        [group, id]
      );
      assert.equal(await matches(), 0);
    } finally {
      await client.query("rollback");
      client.release();
    }
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env))
      if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    rmSync(home, { recursive: true, force: true });
  }
}
