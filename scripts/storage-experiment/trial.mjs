import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID, sign } from "node:crypto";
import {
  mkdirSync,
  realpathSync,
  statSync,
  readdirSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import {
  createDbPool,
  createMemorySourceRepository,
  runDbMigrations
} from "../../packages/db/dist/index.js";
import { decryptAuthorizedEncryptedFieldPayloadsWithClient } from "../../packages/db/dist/encrypted-payload-repository.js";
import {
  createLocalTestKeyEnvelopeEncryptionProvider,
  generateConversationSourceReplicationOriginKeyPair
} from "../../packages/shared/dist/index.js";
import {
  MemoryApiClient,
  defaultConfig
} from "../../packages/mcp-server/dist/index.js";
import {
  appendCodexTranscriptJournal,
  projectAppendedCodexJournal,
  ingestCodexTranscriptJournal
} from "../../packages/mcp-server/dist/codex-transcript-journal.js";
import { buildServer } from "../../apps/api/dist/server/index.js";
import { createFilesystemConversationSourceStorage } from "../../apps/api/dist/memory/conversation-source-storage.js";
import { fixtureRequest, embed } from "./fixture.mjs";
import { migrate } from "./migrate.mjs";
import { adaptWrites } from "./writes.mjs";
import { journalCodec } from "./journal.mjs";
import { shareWriter } from "./shared.mjs";
import { intakeLines } from "./references.mjs";
import { packInput, readField } from "./fields.mjs";

const [dir, name] = process.argv.slice(2);
assert.match(dir, /^\/tmp\/koed-space\.[a-zA-Z0-9]+$/);
assert.equal(realpathSync(dir), dir);
assert.match(name, /^(compact|stock)_(plain|encrypted)$/);
const compact = name.startsWith("compact"),
  encrypted = name.endsWith("encrypted");
const home = join(dir, name);
mkdirSync(home, { mode: 0o700 });
const connect = (db) =>
  createDbPool({
    connectionString:
      "postgresql://lab@localhost:56482/" +
      db +
      "?host=" +
      encodeURIComponent(dir)
  });
const admin = connect("postgres");
try {
  assert.equal(
    (await admin.query("show data_directory")).rows[0].data_directory,
    join(dir, "pg")
  );
  await admin.query("create database " + name);
} finally {
  await admin.end();
}
const pool = connect(name);
const q = async (sql, args) => (await pool.query(sql, args)).rows;
const hash = (data) => createHash("sha256").update(data).digest("hex");
const secret = randomBytes(32).toString("base64");
Object.assign(process.env, {
  KOED_HOME: home,
  KOED_DEVICE_PROOF_DIR: join(home, "proof"),
  KOED_DEPLOYMENT_PROFILE: "developer",
  API_TOKEN_PEPPER: secret,
  WORK_QUEUE_BACKEND: "local",
  EMBEDDING_SERVICE_URL: "http://127.0.0.1:57381",
  EMBEDDING_MODEL: "qwen3-0.6b",
  MEMORY_AGENT_TURN_STALE_MS: "0"
});
let app;

const stats = { name, stages: [], input: 0 };
let startLsn;
function files(root) {
  const result = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    const file = join(root, e.name);
    if (e.isDirectory()) result.push(files(file));
    else if (e.isFile())
      result.push(
        (statSync(file, { throwIfNoEntry: false })?.blocks ?? 0) * 512
      );
  }
  return result.reduce((a, b) => a + b, 0);
}
async function measure(stage) {
  const [disk] = await q(
    "select pg_database_size(current_database()) as db,pg_current_wal_insert_lsn() as lsn,pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1::pg_lsn) as written",
    [startLsn ?? null]
  );
  startLsn ??= disk.lsn;
  const [sizes] = await q(
    "select sum(pg_table_size(relid))::bigint as data,sum(pg_indexes_size(relid))::bigint as indexes from pg_stat_user_tables"
  );
  stats.stages.push({
    stage,
    db: Number(disk.db),
    walGenerated: Number(disk.written),
    data: Number(sizes.data),
    indexes: Number(sizes.indexes),
    external: files(home)
  });
}

try {
  await runDbMigrations(pool);
  if (compact) {
    await migrate(pool, dir);
    await migrate(pool, dir);
  }
  const locations = new Map();
  if (compact) await adaptWrites(pool, encrypted, locations);
  // Fix generated IDs so outline text and embedding inputs match across trials.
  for (const table of ["turns", "memory_events"])
    await pool.query(`create sequence lab_${table}_seq;
alter table ${table} alter column id set default md5('lab-${table}-'||nextval('lab_${table}_seq')::text)::uuid`);
  const journalKey = compact && encrypted ? randomBytes(32) : undefined;
  const storage = createFilesystemConversationSourceStorage(
    home,
    compact ? journalCodec(journalKey) : undefined
  );
  const lineStore = journalKey
    ? await intakeLines(pool, dir, name, journalKey)
    : null;
  const base = createLocalTestKeyEnvelopeEncryptionProvider(
    randomBytes(32).toString("base64")
  );
  const seal = shareWriter(base);
  const originals = new Map();
  const provider = !encrypted
    ? undefined
    : {
        ...base,
        async encrypt(input) {
          const position =
            input.aad?.sourceColumn === "raw_json" &&
            locations.get(input.aad.sourceId);
          const linked = position
            ? lineStore.encode({ ...input, aad: { ...input.aad, ...position } })
            : input;
          const envelope = compact
            ? await seal(packInput(linked))
            : await base.encrypt(input);
          originals.set(hash(envelope.ciphertext), {
            digest: hash(input.plaintext),
            envelope: structuredClone(envelope)
          });
          return envelope;
        },
        async decrypt(envelope) {
          const original = originals.get(hash(envelope.ciphertext));
          assert.ok(original);
          const bytes = compact
            ? await readField(base, envelope, lineStore)
            : await base.decrypt(envelope);
          assert.equal(hash(bytes), original.digest);
          return bytes;
        }
      };
  const repo = createMemorySourceRepository(pool, {
    envelopeEncryptionProvider: provider
  });
  const owner = await repo.createUser({
    email: randomUUID() + "@example.test"
  });
  const actor = { userId: owner.id },
    token = randomUUID();
  await repo.createApiToken({
    ownerUserId: owner.id,
    name: "Storage fixture",
    tokenHash: hash(secret + token),
    tokenPrefix: token.slice(0, 12)
  });

  const deploymentId = randomUUID(),
    deviceInstanceId = randomUUID(),
    keys = new Map();
  app = await buildServer({
    repository: repo,
    conversationSourceStorageForTests: storage,
    envelopeEncryptionProvider: provider,
    runMemoryJobsInlineForTests: true,
    inspectDeploymentIdentity: () => ({
      health: "healthy",
      deploymentId,
      deviceInstanceId,
      remoteOperationsAllowed: true,
      message: "Synthetic",
      platformProtection: "verified"
    }),
    conversationSourceSignerFactory: ({ sourceGenerationId, originKeyId }) => {
      const pair =
        keys.get(sourceGenerationId) ??
        generateConversationSourceReplicationOriginKeyPair();
      keys.set(sourceGenerationId, pair);
      return {
        deploymentId,
        deviceInstanceId,
        keyId: originKeyId,
        publicKey: pair.publicKeyBase64url,
        sign: (bytes) =>
          sign(null, bytes, pair.privateKey).toString("base64url")
      };
    }
  });
  if (encrypted) process.env.KOED_DEPLOYMENT_PROFILE = "team_self_hosted";
  const apiUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new MemoryApiClient(
    defaultConfig({ MEMORY_API_URL: apiUrl, MEMORY_API_TOKEN: token })
  );

  await measure("empty");
  const inputs = new Map(),
    pending = [];
  const start = performance.now();
  for (let i = 0; i < 2; i++) {
    const path = join(dir, name + i + ".jsonl");
    const { request, data } = fixtureRequest(client, i, path);
    stats.input += data.length;
    const result = compact
      ? await appendCodexTranscriptJournal(request)
      : await ingestCodexTranscriptJournal(request);
    assert.equal(result.artifact.providerCursorOffset, data.length);
    inputs.set(result.artifact.id, hash(data));
    unlinkSync(path);
    if (compact) pending.push({ request, result });
  }
  stats.foregroundMs = performance.now() - start;
  await lineStore?.refresh();
  for (const { request, result } of pending)
    await projectAppendedCodexJournal(request, result);
  if (compact)
    await pool.query(
      "vacuum (index_cleanup on, truncate false) conversation_items"
    );
  await measure("projection");
  const scopes = await repo.listPendingLcmDispatchScopes({
    ownerUserId: owner.id
  });
  for (const scope of scopes)
    await repo.createLcmNodes(actor, {
      visibility: "personal",
      workClass: scope.workClass,
      sessionId: scope.sessionId,
      finalize: true
    });
  await measure("lcm");
  const sources = await repo.listSourcesNeedingEmbeddings(10000);
  assert.ok(sources.length > 0);
  const embeddingStart = performance.now();

  await embed(repo, sources);
  stats.embeddingMs = performance.now() - embeddingStart;
  stats.readyMs = performance.now() - start;
  await measure("vectors");
  stats.counts = (
    await q(
      "select (select count(*) from conversation_items) as items,(select count(*) from conversation_item_observations) as observations,(select count(*) from memory_events) as events,(select count(*) from memory_nodes) as nodes,(select count(*) from memory_embeddings_1024) as vectors,(select count(*) from encrypted_field_payloads) as protected_fields"
    )
  )[0];

  const readStart = performance.now();
  for (const [id, expected] of inputs) {
    const segments = await q(
      "select storage_key,plaintext_digest,plaintext_size from conversation_source_segments where artifact_id=$1 order by source_start_offset",
      [id]
    );
    const chunks = segments.map((s) =>
      storage.read({
        storageKey: s.storage_key,
        expectedDigest: s.plaintext_digest,
        maximumBytes: Number(s.plaintext_size)
      })
    );
    assert.equal(hash(Buffer.concat(chunks)), expected);
  }
  stats.journalMs = performance.now() - readStart;
  if (encrypted) {
    const refs = await q(
      'select source_table as "sourceTable",source_column as "sourceColumn",source_id as "sourceId" from encrypted_field_payloads where invalidated_at is null'
    );
    assert.ok(refs.length > 0);
    const stranger = { userId: randomUUID() };
    const fields = {};
    const digests = [];
    for (let i = 0; i < refs.length; i += 100) {
      const batch = refs.slice(i, i + 100);
      const found = await decryptAuthorizedEncryptedFieldPayloadsWithClient(
        pool,
        actor,
        provider,
        batch
      );
      assert.equal(found.size, batch.length);
      for (const { record } of found.values()) {
        const { digest, envelope } = originals.get(
          hash(record.envelope.ciphertext)
        );
        assert.deepEqual(record.envelope, envelope);
        fields[record.id] = digest;
        if (
          [
            "raw_json",
            "raw_text",
            "tool_input",
            "tool_response",
            "summary_text",
            "source_text"
          ].includes(record.sourceColumn)
        )
          digests.push(digest);
      }
    }
    stats.content = hash(digests.sort().join(""));
    assert.ok(digests.length > 0);
    const samples = [];
    for (let pass = 0; pass < 4; pass++) {
      const before = performance.now();
      lineStore?.clear();
      const seen = new Set();
      for (let i = 0; i < refs.length; i += 100) {
        const batch = refs.slice(i, i + 100);
        const found = await decryptAuthorizedEncryptedFieldPayloadsWithClient(
          pool,
          actor,
          provider,
          batch
        );
        assert.equal(found.size, batch.length);
        for (const { record } of found.values()) seen.add(record.id);
        if (!pass) {
          const denied =
            await decryptAuthorizedEncryptedFieldPayloadsWithClient(
              pool,
              stranger,
              provider,
              batch
            );
          assert.equal(denied.size, 0);
        }
      }
      const elapsed = performance.now() - before;
      assert.deepEqual(seen, new Set(Object.keys(fields)));
      if (pass) samples.push(elapsed);
    }
    stats.batchReadMs = samples.sort((a, b) => a - b)[1];

    if (lineStore) {
      stats.references = lineStore.stats;
      lineStore.clear();
      const [shared] = await q(
        "select count(*)::int n from (select lab_blob from lab_envelopes where lab_blob is not null group by lab_blob having count(*)>1) pairs"
      );
      stats.sharedBodies = shared.n;
      assert.ok(shared.n > 0 && lineStore.stats.links > 0);
    }
  } else if (compact) {
    const [linked] = await q("select count(lab_segment)::int n from lab_items");
    assert.ok(linked.n > 0);
    stats.linkedItems = linked.n;
  }
  writeFileSync(join(dir, name + ".json"), JSON.stringify(stats), {
    flag: "wx",
    mode: 0o600
  });
} finally {
  await app?.close();
  await pool.end();
}
