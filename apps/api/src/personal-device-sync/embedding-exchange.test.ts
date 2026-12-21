import {
  prepareReplicaTeam,
  checkCombinedRecall
} from "../../../../packages/db/tests/fixtures/replica-share.js";
import { estimateTokens } from "@koed-labs/core";
import { createHash, randomUUID } from "node:crypto";
import Fastify from "fastify";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  mixedIndexAuditSql,
  parseGgufAudit
} from "../../../../packages/koed-server/src/gguf-index-audit.js";
import { describe, it, vi, expect, beforeEach, afterEach } from "vitest";
import * as shared from "@koed-labs/shared";
import {
  createEmbeddingCapacityRepository,
  createMemorySourceRepository,
  createDbPool,
  runDbMigrations
} from "../../../../packages/db/src/index.js";
import {
  createPeerLifecycleFixture,
  createPeerDeletionControl,
  validatePeerDeletionControl
} from "../../../../packages/db/tests/fixtures/personal-peer-lifecycle.js";
import { personalSourceDeviceFixture } from "../../../../packages/db/tests/fixtures/personal-source-device.js";
import {
  createReloadablePdsWorkerRuntimeFromEnvironment,
  resolvePdsEmbeddingCapability
} from "../../../worker/src/personal-device-sync-runtime.js";
import { registerPersonalDeviceSyncRelayRoutes } from "./relay-routes.js";
import type { ApiRouteContext } from "../server/context.js";

const url = process.env.PDS_EXCHANGE_TEST_DATABASE_URL;
// The switch smoke test starts an empty bundled cluster. Only its synthetic
// receiver survives the test, until the installer removes the entire home.
const stagedHome = process.env.KOED_TEST_PDS_SWITCH_HOME;
async function prepareStagedReceiver(admin: Pool, home: string) {
  const scratch = realpathSync(
    resolve(import.meta.dirname, "../../../../scratch")
  );
  const path = realpathSync(home);
  expect(path.startsWith(scratch + "/mlx-smoke-")).toBe(true);
  expect(path.slice(scratch.length + 1)).toMatch(/^mlx-smoke-[a-zA-Z0-9]{6}$/);
  expect(new URL(url!).hostname).toBe("127.0.0.1");
  const { rows } = await admin.query("show data_directory");
  expect(realpathSync(rows[0].data_directory)).toBe(
    resolve(path, "data/postgres")
  );
  expect(
    (await admin.query("select 1 from pg_tables where schemaname='public'"))
      .rowCount
  ).toBe(0);
  await runDbMigrations(admin);
  return admin;
}
const root = process.env.KOED_TEST_PDS_PEER_ROOT;
const load = createRequire(import.meta.url);
const modules = root && resolve(root, "node_modules/@koed-labs");
const releasedCodec = modules
  ? (load(resolve(modules, "shared/dist/index.js")) as typeof shared)
  : undefined;
const digest = (value: string) =>
  createHash("sha256").update(value).digest("base64url");
type Pool = ReturnType<typeof createDbPool>;

type Fixture = ReturnType<typeof personalSourceDeviceFixture>;
function peerGrants() {
  return (["gguf-cpu", "gguf-metal"] as const).flatMap((key) => {
    const gguf = shared.embeddingContractId(key);
    const mlx = shared.localMlxEpoch;
    return (["recall", "work", "import"] as const).flatMap((use) => [
      { consumer: mlx, document: gguf, use },
      { consumer: gguf, document: mlx, use }
    ]);
  });
}
function installTestPolicy() {
  const policy = shared.compileEmbeddingPolicy(peerGrants());
  const workRule = shared.pdsEmbeddingWorkRule;
  vi.spyOn(shared, "pdsEmbeddingWorkRule").mockImplementation(() =>
    workRule(policy)
  );
  const resolve = shared.pdsEmbeddingPair;
  vi.spyOn(shared, "pdsEmbeddingPair").mockImplementation((use, direction) =>
    resolve(use, direction, policy)
  );
  return policy;
}
const select = (mlx: boolean) => {
  vi.stubEnv("KOED_DEPENDENCY_MODE", "bundled-local");
  vi.stubEnv("EMBEDDING_MODEL", mlx ? shared.mlxModelConfig.key : "qwen3-0.6b");
  vi.stubEnv("KOED_EMBEDDING_MODEL_SHA256", undefined);
  vi.stubEnv("KOED_LOCAL_MLX_EPOCH", mlx ? shared.localMlxEpoch : undefined);
  vi.stubEnv("KOED_LOCAL_GGUF_EPOCH", mlx ? undefined : shared.localGgufEpoch);
  return shared.resolveSupportedEmbeddingModelConfig(
    process.env.EMBEDDING_MODEL
  );
};

async function connectRelay(fixture: Fixture, authority: Pool) {
  const { origin } = fixture;
  const { userId } = await fixture.initialize(authority, origin);
  const relay = createMemorySourceRepository(authority);
  const app = Fastify();
  registerPersonalDeviceSyncRelayRoutes(app, {
    requireRepository: () => relay,
    rateLimit: {
      memoryRead: async () => undefined,
      memoryWrite: async () => undefined
    },
    personalDeviceSync: { authoritySigner: {}, wakePool: null }
  } as unknown as ApiRouteContext);
  const relayCalls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const { pathname: path, search } = new URL(url);
    relayCalls.push(path);
    const res = await app.inject({
      method: init.method as "POST" | "GET" | "PUT",
      url: path + search,
      headers: init.headers as Record<string, string>,
      payload: init.body as Buffer
    });
    if (res.statusCode >= 400) throw new Error(path + " " + res.body);
    return new Response(new Uint8Array(res.rawPayload), {
      status: res.statusCode,
      headers: { "content-type": "application/json" }
    });
  });
  return { app, relayCalls, userId, relay };
}

// The Authority retains the closed source before an enrolled device can
// delete it. Issue a replacement certificate bound to the signed new head.
async function publishDeletion(
  pool: Pool,
  { relay, userId }: Awaited<ReturnType<typeof connectRelay>>,
  fixture: Fixture,
  lifecycle: ReturnType<typeof createPeerLifecycleFixture>,
  signed: SignedSource
) {
  const { groupId, origin, receiver, authorityKeyId, epoch } = fixture;
  const { manifest, pkg } = signed;
  const control = createPeerDeletionControl(lifecycle, manifest);
  validatePeerDeletionControl(lifecycle, control);
  const { tombstone, statement } = control;
  const { draft } = tombstone;
  const statementHash = shared.pdsFinalizedStatementHash(statement);
  const statementSequence = statement.draft.sequence;
  const encryption = shared.createLocalTestKeyEnvelopeEncryptionProvider(
    Buffer.alloc(32, 71).toString("base64")
  );
  const seal = (rowFamily: string, plaintext: string) =>
    encryption.encrypt({
      plaintext,
      scope: { tenantId: userId },
      provenance: { rowFamily },
      ciphertextLocation: "fixture"
    });
  await pool.query(
    `insert into pds_retained_packages(group_id,owner_user_id,package_id,source_manifest_hash,source_fingerprint,source_closure_hash,origin_deployment_id,origin_device_id,source_sequence,encrypted_envelope,state,logical_memory_id,deletion_floor_token)
 select id,$2,$3,$4,$5,$6,$7,$8,'1',$9::jsonb,'ready',$10,$11 from personal_device_groups where group_id=$1`,
    [
      groupId,
      userId,
      manifest.packageId,
      pkg.header.sourceManifestHash,
      manifest.sourceFingerprint,
      manifest.sourceClosureHash,
      origin.deploymentId,
      origin.deviceId,
      JSON.stringify(await seal("pds_retained_packages", signed.signedBytes)),
      draft.logicalMemoryId,
      draft.deletionFloorToken
    ]
  );
  const canonicalRecord = shared.canonicalizePdsJson(tombstone);
  expect(
    await relay.commitPdsTombstone({
      userId,
      groupId,
      expectedHeadHash: fixture.authorityHead,
      sequence: statementSequence,
      statementHash,
      canonicalStatement: shared.canonicalizePdsJson(statement),
      canonicalRecord,
      tombstoneHash: statement.draft.body.tombstoneHash,
      tombstoneSequence: draft.tombstoneSequence,
      sourceFingerprint: draft.sourceFingerprint,
      closureHashes: draft.closureHashes,
      logicalMemoryId: draft.logicalMemoryId,
      deletionFloorToken: draft.deletionFloorToken,
      activeDeviceSnapshot: draft.activeDeviceSnapshot,
      issuedAt: new Date(draft.issuedAt),
      encryptedRecord: await seal("pds_tombstone_ledger", canonicalRecord),
      authorizationKeyId: tombstone.authorization.signerKeyId
    })
  ).toBe("accepted");
  for (const member of [receiver, origin]) {
    const prior = shared.parseCanonicalPdsJson(member.certificate) as Record<
      string,
      unknown
    >;
    delete prior.authoritySignature;
    const issuedAt = new Date(),
      expiresAt = new Date(Date.now() + 3600000);
    const unsigned = {
      ...prior,
      statementSequence,
      statementHash,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString()
    };
    const authoritySignature = {
      keyId: authorityKeyId,
      signature: shared.signPdsRecord(
        "membership-certificate",
        unsigned,
        lifecycle.identities.authority.privateKey
      )
    };
    await relay.storePersonalDeviceMembershipCertificate({
      userId,
      groupId,
      deviceId: member.deviceId,
      epoch,
      statementSequence,
      statementHash,
      authorityKeyId,
      canonicalCertificate: shared.canonicalizePdsJson({
        ...unsigned,
        authoritySignature
      }),
      issuedAt,
      expiresAt
    });
  }
}

async function signedSource(
  fixture: Fixture,
  first: Pool,
  producer: typeof shared
) {
  const { origin } = fixture;
  const content = "The fixture build uses a local embedding service.";
  const now = new Date().toISOString();
  const externalSessionId = randomUUID();
  // Each release authenticates the certificates and brands its own context.
  const producerRuntime = producer.createPdsSessionPackageRuntimeContext({
    authorityPublicKey: fixture.authorityPublicKey,
    authorityKeyId: fixture.authorityKeyId,
    groupId: fixture.groupId,
    authorityHead: fixture.authorityHead,
    currentEpoch: fixture.epoch,
    servingCertificate: origin.certificate,
    recipientCertificate: origin.certificate,
    recipientCertificates: fixture.certificates
  });
  const manifest = producer.createPdsSessionManifest({
    runtime: producerRuntime,
    originDeploymentId: origin.deploymentId,
    sourceSequence: "1",
    sourceNativeSessionId: externalSessionId,
    contentEpoch: fixture.epoch,
    repositoryAssignment: shared.createPdsRepositoryAssignment(
      shared.createRepositoryAssignment({
        state: "historical_unresolved",
        version: 1,
        automatic: null,
        override: null
      }),
      fixture.epoch,
      fixture.projectAliasKey
    ),
    closedSession: {
      closed: true,
      logicalSessionId: randomUUID(),
      externalSessionId,
      sourceAdapter: "codex",
      sourceAdapterVersion: "codex-transcript-v1",
      captureMethod: "transcript",
      sourceCreatedAt: now,
      sourceClosedAt: now,
      observedClosedAt: now
    },
    terminalCursor: "1",
    items: [
      {
        sourceNativeItemId: randomUUID(),
        sequence: "0",
        sourceTimestamp: now,
        observedAt: now,
        actor: "user",
        type: "user_message",
        content,
        metadata: {}
      }
    ],
    sourceFingerprintKey: fixture.sourceFingerprintKey,
    tombstoneFloorKey: fixture.tombstoneFloorKey,
    originSigningPrivateKey: origin.signing.privateKey
  });
  const pkg = producer.createPdsSessionPackage({
    runtime: producerRuntime,
    manifest,
    servingSigningPrivateKey: origin.signing.privateKey,
    expiresAt: new Date(Date.now() + 3600000).toISOString()
  });
  const signedBytes = shared.canonicalizePdsJson(pkg);
  const sourceHash = manifest.sourceFingerprint,
    closureHash = manifest.sourceClosureHash;
  const revision = (
    await first.query(
      "select revision::text from projection_policy_state where id=1"
    )
  ).rows[0].revision;
  const eventContract = {
    artifactClass: "memory_event/v1" as const,
    projectionPolicyKey: "user_message",
    projectionPolicyRevision: revision,
    projectionAlgorithmVersion: "conversation-projection-v3",
    tokenCounter: "koed-token-counter-v1:js-tiktoken:o200k_base"
  };
  const eventContent = {
    sourceOrdinals: ["0"],
    eventType: "captured" as const,
    actor: "user",
    rawEventType: "user_turn",
    content,
    metadata: {
      semanticUnitType: "user_turn",
      sourceChunkIndex: "0",
      sourceChunkCount: "1",
      embeddingContent: content,
      lcmContent: content
    },
    includeInEmbedding: true,
    includeInLcm: true,
    tokenCount: String(estimateTokens(content)),
    sealReason: "user_turn",
    sourceEventTime: now,
    sourceSequence: "0"
  };
  const contentHash = shared.pdsPortableMemoryEventContentHash(eventContent);
  const logicalId = shared.pdsPortableMemoryEventId({
    sourceFingerprint: sourceHash,
    sourceClosureHash: closureHash,
    sourceOrdinals: eventContent.sourceOrdinals,
    projectionPolicyKey: eventContract.projectionPolicyKey,
    projectionPolicyRevision: revision,
    contentHash
  });
  return {
    pkg,
    manifest,
    content,
    externalSessionId,
    now,
    sourceHash,
    closureHash,
    eventContent,
    eventContract,
    logicalId,
    contentHash,
    signedBytes,
    producerRuntime,
    producer
  };
}

async function startDevice(
  pool: Pool,
  fixture: Fixture,
  member: Fixture["origin"],
  team?: Awaited<ReturnType<typeof prepareReplicaTeam>>
) {
  const { groupId } = fixture;
  const actor = await fixture.initialize(pool, member, team?.owner);
  const encryption =
    team?.encryption ??
    shared.createLocalTestKeyEnvelopeEncryptionProvider(
      Buffer.alloc(32, 71).toString("base64")
    );
  const repo = createMemorySourceRepository(pool, {
    envelopeEncryptionProvider: encryption
  });
  const { userId } = actor;
  const secret = {
    version: 1 as const,
    userId,
    relayUrl: "https://fixture.invalid",
    groupId,
    device: {
      id: member.deviceId,
      originDeploymentId: member.deploymentId,
      signingKeyId: member.signingKeyId,
      signingPrivateSeed: member.signing.privateSeed,
      kemKeyId: member.kemKeyId,
      kemPrivateSeed: member.kem.privateSeed
    },
    authority: {
      keyId: fixture.authorityKeyId,
      publicKey: fixture.authorityPublicKey,
      head: fixture.authorityHead
    },
    recovery: {
      signingKeyId: fixture.authorityKeyId,
      signingPublicKey: fixture.authorityPublicKey
    },
    certificate: member.certificate,
    recipientCertificates: fixture.certificates,
    groupSecrets: {
      currentEpoch: fixture.epoch,
      contentKey: digest(groupId),
      sourceFingerprintKey: fixture.sourceFingerprintKey,
      tombstoneFloorKey: fixture.tombstoneFloorKey,
      projectAliasKey: fixture.projectAliasKey
    }
  };
  const startRuntime = (
    create = createReloadablePdsWorkerRuntimeFromEnvironment,
    repository = repo
  ) =>
    create({
      repository,
      environment: {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless",
        EMBEDDING_MODEL: process.env.EMBEDDING_MODEL
      },
      resolveSecret: () => secret,
      envelopeEncryptionProvider: encryption
    })!;
  const runtime = startRuntime();
  // Opt-in only. Exercise the released GGUF receiver against the candidate
  // schema and relay, then restart on the candidate against the same rows.
  const released =
    modules &&
    member === fixture.receiver &&
    process.env.EMBEDDING_MODEL === "qwen3-0.6b"
      ? (() => {
          const worker = load(
            resolve(modules, "worker/dist/personal-device-sync-runtime.js")
          ) as {
            createReloadablePdsWorkerRuntimeFromEnvironment: typeof createReloadablePdsWorkerRuntimeFromEnvironment;
          };
          const db = load(resolve(modules, "db/dist/repository.js")) as {
            createMemorySourceRepository: typeof createMemorySourceRepository;
          };
          const repo = db.createMemorySourceRepository(pool, {
            envelopeEncryptionProvider: encryption
          });
          return {
            repo,
            runtime: startRuntime(
              worker.createReloadablePdsWorkerRuntimeFromEnvironment,
              repo
            )
          };
        })()
      : undefined;
  expect(await (released?.runtime ?? runtime).heartbeatGroups!()).toEqual([
    groupId
  ]);
  return { actor, repo, runtime, released, startRuntime, encryption, secret };
}
type Device = Awaited<ReturnType<typeof startDevice>>;
type SignedSource = Awaited<ReturnType<typeof signedSource>>;

// Seed only the origin's completed Projection. The receiver must import
// the signed source and resolve the projected event against its own IDs.
async function seedOrigin(
  pool: Pool,
  fixture: Fixture,
  device: Device,
  source: SignedSource
) {
  const { groupId, origin } = fixture;
  const { actor, repo, encryption } = device;
  const { userId } = actor;
  const {
    pkg,
    manifest,
    content,
    externalSessionId,
    sourceHash,
    closureHash,
    logicalId,
    contentHash,
    signedBytes
  } = source;
  await pool.query(
    `insert into pds_retained_packages(group_id,owner_user_id,package_id,source_manifest_hash,source_fingerprint,source_closure_hash,origin_deployment_id,origin_device_id,source_sequence,encrypted_envelope,state)
        select id,$2,$3,$4,$5,$6,$7,$8,'1',$9::jsonb,'ready' from personal_device_groups where group_id=$1`,
    [
      groupId,
      userId,
      manifest.packageId,
      pkg.header.sourceManifestHash,
      sourceHash,
      closureHash,
      origin.deploymentId,
      origin.deviceId,
      JSON.stringify(
        await encryption.encrypt({
          plaintext: signedBytes,
          scope: { tenantId: userId },
          provenance: { rowFamily: "pds_retained_packages" },
          ciphertextLocation: "fixture"
        })
      )
    ]
  );
  const session = await repo.createCapturedSession(actor, {
    externalSessionId,
    sourceRuntime: "codex",
    captureMethod: "transcript"
  });
  const event = await repo.createMemoryEvent(actor, {
    projectId: "exchange",
    sessionId: session.id,
    actor: "user",
    visibility: "personal",
    eventType: "captured",
    rawEventType: "user_turn",
    content,
    idempotencyKey: randomUUID()
  });
  await pool.query(
    `insert into pds_memory_event_mappings(group_id,memory_event_id,logical_event_id,source_fingerprint,source_closure_hash,content_hash,source_ordinals)
        select id,$2,$3,$4,$5,$6,array['0']::text[] from personal_device_groups where group_id=$1`,
    [groupId, event.id, logicalId, sourceHash, closureHash, contentHash]
  );
  return event;
}
async function replicateProjection(
  pool: Pool,
  fixture: Fixture,
  device: Device,
  source: SignedSource
) {
  const { groupId, origin } = fixture;
  const {
    actor: { userId },
    secret,
    released
  } = device;
  const { repo, runtime } = released ?? device;
  const {
    pkg,
    manifest,
    now,
    sourceHash,
    closureHash,
    eventContent,
    eventContract,
    logicalId,
    contentHash,
    signedBytes
  } = source;
  const { producer } = source;
  const relayClient = new producer.PdsRelayClient({
    baseUrl: secret.relayUrl,
    identity: {
      certificate: origin.certificate,
      deviceId: origin.deviceId,
      signingKeyId: origin.signingKeyId,
      signingPublicKey: origin.signing.publicKey,
      signingPrivateSeed: origin.signing.privateSeed
    }
  });
  const deliver = async (packet: typeof pkg) => {
    const upload = await relayClient.upload(packet);
    const workerId = randomUUID();
    const identifiers = {
      groupId,
      packageId: packet.header.packageId,
      sourceManifestHash: packet.header.sourceManifestHash
    };
    expect(
      await repo.receivePdsInbox({
        ...identifiers,
        userId,
        transportId: upload.transportId
      })
    ).toBe("new");
    const [entry] = await repo.claimPdsInbox({ workerId });
    return { ...identifiers, workerId, inboxId: entry!.id };
  };
  const work = await deliver(pkg);
  const { workerId } = work;
  const materialized = await runtime.materialize(work);
  if (!("localSessionId" in materialized))
    throw new Error("expected a closed source");
  const result = await repo.materializePdsReplica({
    ...materialized,
    groupId,
    workerId,
    inboxId: work.inboxId
  });
  expect(result.conflict).toBe(false);
  await runtime.acknowledge!({
    ...work,
    originDeviceId: origin.deviceId,
    sourceSequence: materialized.sourceSequence
  });
  expect(
    await repo.completePdsInbox({
      inboxId: work.inboxId,
      workerId,
      retainedPackageId: materialized.retainedPackageId,
      state: "ready"
    })
  ).toBe(true);
  const retained = await pool.query<{
    encrypted_envelope: Parameters<typeof shared.decryptEnvelopeToUtf8>[1];
  }>(
    "select encrypted_envelope from pds_retained_packages where package_id=$1",
    [manifest.packageId]
  );
  expect(
    await shared.decryptEnvelopeToUtf8(
      device.encryption,
      retained.rows[0]!.encrypted_envelope
    )
  ).toBe(signedBytes);
  // Send the projected event as a separate signed derivative. The
  // receiver resolves its source ordinals against the actual replica.
  const record = producer.createPdsArtifactRecord({
    groupId,
    workIdentity: logicalId,
    sourcePackageId: manifest.packageId,
    sourceManifestHash: pkg.header.sourceManifestHash,
    sourceFingerprint: sourceHash,
    sourceClosureHash: closureHash,
    producerDeviceId: origin.deviceId,
    producerSigningKeyId: origin.signingKeyId,
    claimGeneration: "1",
    compatibilityContract: eventContract,
    payload: {
      artifactClass: "memory_event/v1",
      items: [{ ...eventContent, logicalEventId: logicalId, contentHash }]
    },
    createdAt: now,
    producerSigningPrivateKey: origin.signing.privateKey
  });
  const plaintext = shared.canonicalizePdsJson(record);
  const projection = await deliver(
    producer.createPdsEncryptedPayloadPackage({
      runtime: source.producerRuntime,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      servingSigningPrivateKey: origin.signing.privateKey,
      packageId: record.manifest.artifactId,
      manifestHash: digest(plaintext),
      originDeviceId: origin.deviceId,
      contentEpoch: fixture.epoch,
      plaintext
    })
  );
  if (released) {
    // 1.7.0 looks for the protocol at the package root. Signed artifacts
    // carry it in the manifest. Verify the source survives this rejection
    // and the updated Worker can process the original, unmodified delivery.
    await expect(released.runtime.materialize(projection)).rejects.toThrow(
      "PdsCryptoPackageError"
    );
    expect(
      (
        await pool.query(
          "select state from pds_retained_packages where package_id=$1",
          [manifest.packageId]
        )
      ).rows
    ).toEqual([{ state: "ready" }]);
    expect(await device.runtime.heartbeatGroups!()).toEqual([groupId]);
  }
  expect(await device.runtime.materialize(projection)).toMatchObject({
    kind: "artifact",
    artifactState: "ready"
  });
  await device.runtime.acknowledge!({
    ...projection,
    originDeviceId: origin.deviceId
  });
  expect(
    await device.repo.completePdsInbox({
      workerId: projection.workerId,
      inboxId: projection.inboxId,
      verifiedNonSource: true,
      state: "ready"
    })
  ).toBe(true);
  const mapped = await pool.query<{ id: string }>(
    "select m.memory_event_id as id from pds_memory_event_mappings m join memory_events e on e.id=m.memory_event_id where m.logical_event_id=$1 and e.session_id=$2",
    [logicalId, materialized.localSessionId]
  );
  expect(mapped.rows).toHaveLength(1);
  return mapped.rows[0]!;
}
async function preparePeer(
  pool: Pool,
  fixture: Fixture,
  member: Fixture["origin"],
  signed: SignedSource,
  team?: Awaited<ReturnType<typeof prepareReplicaTeam>>
) {
  const device = await startDevice(pool, fixture, member, team);
  const event =
    member === fixture.origin
      ? await seedOrigin(pool, fixture, device, signed)
      : await replicateProjection(pool, fixture, device, signed);
  const source = await device.repo.getEmbeddableSource(
    "memory_event",
    event.id
  );
  if (!source || source.text !== signed.content)
    throw new Error("Missing canonical fixture source");
  return { ...device, source };
}
const vectorBytes = async (pool: Pool, id: string) =>
  (
    await pool.query(
      `select encode(sha256(vector_send(v.embedding)),'hex') as digest,m.embedding_model from memory_embeddings m join memory_embeddings_1024 v on v.memory_embedding_id=m.id where m.memory_event_id=$1 order by m.source_chunk_index`,
      [id]
    )
  ).rows;
describe.skipIf(!url)("Cross-runtime Personal Device Sync", () => {
  const databases = new Map<string, Pool>();
  let admin: Pool, first: Pool, second: Pool, authority: Pool;
  beforeEach(async () => {
    admin = createDbPool({ connectionString: url });
    const create = async () => {
      const name = "embedding_sync_" + randomUUID().replaceAll("-", "");
      await admin.query(`create database "${name}"`);
      const connection = new URL(url!);
      connection.pathname = "/" + name;
      const pool = createDbPool({ connectionString: connection.href });
      databases.set(name, pool);
      await runDbMigrations(pool);
      return pool;
    };
    second = stagedHome
      ? await prepareStagedReceiver(admin, stagedHome)
      : await create();
    first = await create();
    authority = await create();
  }, 60000);
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const [name, pool] of databases) {
      await pool.end();
      await admin.query(`drop database "${name}"`);
    }
    databases.clear();
    await admin?.end();
  });

  it.each(
    stagedHome
      ? [[process.env.MLX_SWITCH_TEST === "gguf-metal", false, true]]
      : [
          [false, false, false],
          [true, false, false],
          [false, false, true],
          [true, false, true],
          [false, true, true],
          [true, true, true]
        ]
  )(
    "publishes once and recalls offline (MLX sender = %s, switch before delivery = %s, multi-chunk = %s)",
    async (swift, delayed, multi) => {
      const lifecycle = createPeerLifecycleFixture();
      const fixture = personalSourceDeviceFixture(lifecycle);
      const { groupId, origin, receiver } = fixture;
      const policy = installTestPolicy();
      const model = select(swift);
      // A released sender can supply the session and Projection. Only the
      // updated Worker can later attest a qualified embedding.
      const signed = await signedSource(
        fixture,
        first,
        !swift && releasedCodec ? releasedCodec : shared
      );
      const { content } = signed;
      const relayContext = await connectRelay(fixture, authority);
      const { app, relayCalls } = relayContext;
      const senderVector = Array.from({ length: 1024 }, (_, i) =>
        i === 0 ? 0.6 : i === 1 ? 0.8 : 0
      );
      try {
        const from = await preparePeer(first, fixture, origin, signed);
        const status = {
          enabled: true,
          healthy: true,
          model: model.key,
          dimensions: model.dimensions
        };
        vi.spyOn(from.repo, "getLocalEmbeddingStatus").mockResolvedValue(
          status
        );
        const { contract } = resolvePdsEmbeddingCapability({
          model,
          modelArtifactHash: model.defaultArtifactSha256,
          status
        });
        expect(await from.runtime.reconcileArtifacts!()).toBe(0);
        const target = select(!swift);
        const team = multi ? undefined : await prepareReplicaTeam(second);
        const to = await preparePeer(second, fixture, receiver, signed, team);
        vi.spyOn(to.repo, "getLocalEmbeddingStatus").mockResolvedValue({
          ...status,
          model: target.key
        });
        const noCompetingClaim = async () => {
          expect(await to.runtime.reconcileArtifacts!()).toBe(0);
          expect(
            (
              await second.query(
                "select work_identity from pds_semantic_work_claims"
              )
            ).rows
          ).toEqual([]);
        };
        await noCompetingClaim();
        select(swift);
        const fence = await from.repo.getEmbeddingWorkFence(
          from.source,
          contract,
          null
        );
        const texts = multi
          ? ["The fixture build", "uses a local embedding service."]
          : [from.source.text];
        const written = await from.repo.replaceSourceEmbeddings({
          source: from.source,
          model: model.key,
          version: model.key,
          dimensions: 1024,
          modelArtifactHash: contract.modelArtifactHash,
          tokenizer: model.tokenizer,
          inputTransform: model.inputTransform,
          pooling: model.pooling,
          normalization: model.normalization,
          workFence: fence,
          localProcessingContract: swift
            ? shared.localMlxEpoch
            : shared.localGgufEpoch,
          chunks: texts.map((sourceText, chunkIndex) => ({
            chunkIndex,
            chunkCount: texts.length,
            inputTokenCount: multi ? (chunkIndex === 0 ? 3 : 6) : 9,
            sourceText,
            vector:
              chunkIndex === 0 ? senderVector : [...senderVector].reverse()
          }))
        });
        expect(written.inserted).toBe(true);
        // A legacy row may be searchable locally. It cannot be certified
        // from today's selected model or from the installed runtime.
        const setEpoch = async (epoch: string | null) =>
          first.query(
            "update memory_embeddings set local_processing_contract=$1 where id=$2",
            [epoch, written.ids[0]]
          );
        await setEpoch(null);
        if (!swift) {
          // The historical GGUF row is still usable by its own local model.
          // Local access must never supply a missing publication stamp.
          expect(
            await from.repo.getCurrentSourceEmbeddingChunkCount({
              source: from.source,
              model: model.key,
              version: model.key,
              dimensions: 1024
            })
          ).toBe(texts.length);
        }
        expect(
          await from.repo.listPdsPortableMemoryEmbeddingCandidates({
            userId: from.actor.userId,
            groupId,
            contract
          })
        ).toEqual([]);
        await setEpoch(swift ? shared.localMlxEpoch : shared.localGgufEpoch);
        // A row limit may never split a source or consume a partial claim.
        const limited =
          await from.repo.listPdsPortableMemoryEmbeddingCandidates({
            userId: from.actor.userId,
            groupId,
            contract,
            limit: 1
          });
        expect(limited).toHaveLength(1);
        expect(limited[0]!.chunks.map((c) => c.embedding.sourceText)).toEqual(
          texts
        );
        if (!multi) {
          // Simulate a local row changing after candidate selection. The
          // original claim can still be used once after a failed transaction.
          const stage = from.repo.stagePdsPortableArtifact.bind(from.repo);
          vi.spyOn(
            from.repo,
            "stagePdsPortableArtifact"
          ).mockImplementationOnce(async (input) => {
            const change = (tokenizer: string) =>
              first.query(
                "update memory_embeddings set tokenizer=$1 where id=$2",
                [tokenizer, written.ids[0]]
              );
            await change("changed-before-publish");
            await expect(stage(input)).rejects.toThrow(
              "local embedding is unavailable"
            );
            await change(model.tokenizer);
            return stage(input);
          });
        }
        expect(await from.runtime.reconcileArtifacts!()).toBe(1);
        select(!swift);
        await noCompetingClaim();
        select(swift);
        const workerId = randomUUID();
        const [entry] = await from.repo.claimPdsArtifactOutbox({ workerId });
        expect(entry).toBeDefined();
        const upload = await from.runtime.publishArtifact!({
          workerId,
          outboxId: entry!.id,
          artifactId: entry!.artifactId,
          packageId: entry!.packageId,
          manifestHash: entry!.manifestHash
        });
        select(!swift);
        await from.repo.completePdsArtifactOutbox({
          workerId,
          outboxId: entry!.id,
          ...upload
        });
        expect(
          await to.repo.receivePdsInbox({
            userId: to.actor.userId,
            groupId,
            packageId: entry!.packageId,
            sourceManifestHash: entry!.manifestHash,
            transportId: upload.transportId
          })
        ).toBe("new");
        const restartReceiver = async (mlx: boolean) => {
          select(mlx);
          to.runtime = to.startRuntime();
          expect(await to.runtime.heartbeatGroups!()).toEqual([groupId]);
        };
        if (delayed) await restartReceiver(swift);
        const [inbound] = await to.repo.claimPdsInbox({ workerId });
        const work = {
          workerId,
          inboxId: inbound!.id,
          groupId,
          packageId: entry!.packageId,
          sourceManifestHash: entry!.manifestHash
        };
        if (to.released) {
          await expect(to.released.runtime.materialize(work)).rejects.toThrow(
            "PdsCryptoPackageError"
          );
          expect(await vectorBytes(second, to.source.sourceId)).toEqual([]);
          expect(
            await to.released.repo.getEmbeddableSource(
              "memory_event",
              to.source.sourceId
            )
          ).toMatchObject({ text: content });
        }
        const changeGeneration = async (generation: string) =>
          authority.query(
            "update pds_semantic_work_claims set claim_generation=$1 where completed_artifact_id=$2",
            [generation, entry!.artifactId]
          );
        expect((await changeGeneration("2")).rowCount).toBe(1);
        await expect(to.runtime.materialize(work)).rejects.toThrow(
          "PdsCryptoEmbeddingClaimError"
        );
        expect(
          (
            await second.query(
              "select id from memory_embeddings where memory_event_id=$1",
              [to.source.sourceId]
            )
          ).rows
        ).toEqual([]);
        expect(
          await to.repo.getEmbeddableSource("memory_event", to.source.sourceId)
        ).toMatchObject({ text: content });
        await changeGeneration("1");
        if (!multi) {
          await expect(
            to.runtime.materialize({ ...work, workerId: randomUUID() })
          ).rejects.toThrow("PdsInboxLeaseUnavailableError");
          await expect(
            to.runtime.materialize({
              ...work,
              sourceManifestHash: digest("other delivery")
            })
          ).rejects.toThrow("PdsCryptoIdentityError");
          const memberState = (state: string) =>
            second.query(
              "update personal_device_group_members set status=$1 where device_id=$2",
              [state, origin.deviceId]
            );
          expect((await memberState("revoked")).rowCount).toBe(1);
          await expect(to.runtime.materialize(work)).rejects.toThrow(
            "producer authority is unavailable"
          );
          await memberState("active");
          const closure = (hash: string) =>
            second.query(
              "update pds_memory_event_mappings set source_closure_hash=$1 where memory_event_id=$2",
              [hash, to.source.sourceId]
            );
          expect(
            (await closure(digest("different source closure"))).rowCount
          ).toBe(1);
          await expect(to.runtime.materialize(work)).rejects.toThrow(
            "embedding artifact source is unavailable"
          );
          await closure(signed.closureHash);
          expect(await vectorBytes(second, to.source.sourceId)).toEqual([]);
        }
        if (multi) {
          if (delayed) {
            // Move the lease past its deadline during the second insert.
            // The database trigger and the simulated expiry stay in this fixture.
            await second.query(`create function expire_lease() returns trigger language plpgsql as $$
             begin
               update pds_inbox_entries set lease_until=clock_timestamp()-interval '1 minute' where state='processing';
               return new;
             end $$;
             create trigger expire_lease after insert on memory_embeddings for each row when (new.source_chunk_index=1) execute function expire_lease()`);
            await expect(to.runtime.materialize(work)).rejects.toThrow(
              "PdsInboxLeaseUnavailableError"
            );
            expect(await vectorBytes(second, to.source.sourceId)).toEqual([]);
            await second.query(
              "drop trigger expire_lease on memory_embeddings; drop function expire_lease()"
            );
          }
          // Fail on the second insert after the first vector and mapping.
          // A retry must see neither work nor a partial retained artifact.
          await second.query(
            "alter table memory_embeddings add constraint inject_failure check (source_chunk_index<>1)"
          );
          await expect(to.runtime.materialize(work)).rejects.toThrow(
            "inject_failure"
          );
          expect(await vectorBytes(second, to.source.sourceId)).toEqual([]);
          expect(
            (await second.query("select 1 from pds_memory_embedding_mappings"))
              .rows
          ).toEqual([]);
          expect(
            (
              await second.query(
                "select 1 from pds_portable_artifacts where artifact_id=$1",
                [entry!.artifactId]
              )
            ).rows
          ).toEqual([]);
          await second.query(
            "alter table memory_embeddings drop constraint inject_failure"
          );
        }
        expect(await to.runtime.materialize(work)).toMatchObject({
          kind: "artifact",
          artifactState: "ready"
        });
        expect(
          relayCalls.some((path) => path.endsWith("/verify-embedding"))
        ).toBe(true);
        const sent = await vectorBytes(first, from.source.sourceId);
        expect(sent).toHaveLength(texts.length);
        expect(await vectorBytes(second, to.source.sourceId)).toEqual(sent);
        // A lost acknowledgement may be followed by another runtime change.
        expect(
          await to.repo.markPdsInboxFailure({
            workerId,
            inboxId: work.inboxId,
            errorClass: "NetworkError",
            retryAt: new Date(0)
          })
        ).toBe(true);
        await restartReceiver(delayed ? !swift : swift);
        const retry = { ...work, workerId: randomUUID() };
        const [reclaimed] = await to.repo.claimPdsInbox({
          workerId: retry.workerId
        });
        expect(reclaimed?.id).toBe(work.inboxId);
        expect(await to.runtime.materialize(retry)).toMatchObject({
          kind: "artifact",
          artifactState: "ready"
        });
        expect(await vectorBytes(second, to.source.sourceId)).toEqual(sent);
        await to.runtime.acknowledge!({
          ...retry,
          originDeviceId: origin.deviceId
        });
        expect(
          await to.repo.completePdsInbox({
            workerId: retry.workerId,
            inboxId: inbound!.id,
            verifiedNonSource: true,
            state: "ready"
          })
        ).toBe(true);
        if (!delayed) await restartReceiver(!swift);
        expect(await to.runtime.reconcileArtifacts!()).toBe(0);
        expect(
          relayCalls.filter((path) => path.endsWith("/acquire"))
        ).toHaveLength(4);
        expect(
          (await second.query("select count(*) from pds_semantic_work_claims"))
            .rows[0].count
        ).toEqual("0");
        const transport = globalThis.fetch;
        vi.stubEnv("EMBEDDING_SERVICE_URL", "http://fixture.local");
        vi.stubGlobal("fetch", async (url: string) => {
          expect(String(url)).toContain("fixture.local");
          return Response.json({
            model: target.key,
            dimensions: 1024,
            artifactHash: target.defaultArtifactSha256,
            vectors: [senderVector]
          });
        });
        const recall = (actor = to.actor) =>
          to.repo.searchMemoryNodes(actor, {
            scope: "personal",
            searchDomain: "global",
            query: content,
            retrievalStage: "fresh_pending_search",
            limit: 5
          });
        const offline = await recall();
        // Enrollment supplies neither another user's access nor an approval
        // for any hosted producer, even when the pinned GGUF bytes match.
        expect((await recall({ userId: randomUUID() })).results).toEqual([]);
        expect(
          policy.inspect(
            shared.localMlxEpoch,
            shared.embeddingContractId("gguf-cuda")
          )
        ).toMatchObject({
          recall: "unqualified_pair",
          work: "unqualified_pair",
          import: "unqualified_pair"
        });
        // Direct event hits retain distinct excerpts and citations (ADR 0028).
        // A replay must return exactly one hit per matching chunk.
        expect(
          offline.results.map((row) => [
            row.sourceId,
            row.summaryText,
            row.citation.sourceChunkIndex,
            row.citation.sourceChunkCount
          ])
        ).toEqual(
          texts.map((text, index) => [
            to.source.sourceId,
            text,
            index,
            texts.length
          ])
        );
        expect(offline.metadata.semanticRetrievalComplete).toBe(true);
        const audit = async (rule = policy) => {
          const value: string = (await second.query(mixedIndexAuditSql(rule)))
            .rows[0].audit;
          return parseGgufAudit(value.split(":").slice(2).join(":"));
        };
        const backlog = () =>
          createEmbeddingCapacityRepository(second).getSemanticBacklog({
            model: target.key,
            dimensions: 1024,
            version: target.key
          });
        const acceptedBacklog = await backlog();
        expect(acceptedBacklog.completedSources).toBeGreaterThan(0);
        if (multi) {
          // Damage after acceptance must expose partial coverage, not a
          // complete claim. The independently verified excerpt stays usable.
          const setLastVector = async (vector: number[]) =>
            second.query(
              "update memory_embeddings_1024 v set embedding=$2::vector from memory_embeddings me where me.memory_event_id=$1 and me.source_chunk_index=1 and v.memory_embedding_id=me.id",
              [to.source.sourceId, JSON.stringify(vector)]
            );
          expect((await setLastVector(senderVector)).rowCount).toBe(1);
          const partial = await recall();
          expect(partial.results.map((row) => row.summaryText)).toEqual([
            texts[0]
          ]);
          expect(partial.metadata.semanticRetrievalComplete).toBe(false);
          expect(
            await to.repo.getCurrentSourceEmbeddingChunkCount({
              source: to.source,
              model: target.key,
              version: target.key,
              dimensions: 1024
            })
          ).toBeNull();
          const { contract: targetContract } = resolvePdsEmbeddingCapability({
            model: target,
            modelArtifactHash: target.defaultArtifactSha256,
            status: { ...status, model: target.key }
          });
          expect(
            await to.repo.listPdsMemoryEmbeddingClaimCandidates({
              userId: to.actor.userId,
              groupId,
              contract: targetContract
            })
          ).toHaveLength(1);
          expect((await audit()).verified).toBe(0);
          expect(await backlog()).toMatchObject({
            completedSources: acceptedBacklog.completedSources - 1,
            pendingMemoryEvents: acceptedBacklog.pendingMemoryEvents + 1,
            blockedOnDeviceClaim: acceptedBacklog.blockedOnDeviceClaim + 1
          });
          await setLastVector([...senderVector].reverse());
          expect(await backlog()).toEqual(acceptedBacklog);
          expect((await recall()).metadata.semanticRetrievalComplete).toBe(
            true
          );
        }
        const prior = await audit();
        expect(prior.verified).toBe(1);
        expect(prior.unsupported).toBe(0);
        // Stored permissions are scoped to the admitted direction. Preserve
        // the signed admission revision and recheck every current grant.
        const receiptRows = await second.query(
          "select pds_embedding_receipt->>'admissionRule' as revision from memory_embeddings where memory_event_id=$1",
          [to.source.sourceId]
        );
        expect(receiptRows.rows).toEqual(
          texts.map(() => ({ revision: policy.revision }))
        );
        const changed = shared.compileEmbeddingPolicy([
          ...peerGrants(),
          {
            consumer: shared.embeddingContractId("gguf-cuda"),
            document: shared.localMlxEpoch,
            use: "recall"
          }
        ]);
        expect(changed.revision).not.toBe(policy.revision);
        expect(await audit(changed)).toEqual(prior);
        for (const use of ["import", "work", "recall"] as const) {
          const reduced = shared.compileEmbeddingPolicy(
            peerGrants().filter(
              (entry) =>
                entry.use !== use ||
                (entry.document === shared.localMlxEpoch) !== swift
            )
          );
          expect((await audit(reduced)).unsupported).toBe(1);
        }
        expect((await audit(shared.releaseEmbeddingPolicy)).unsupported).toBe(
          prior.verified
        );
        if (stagedHome) {
          // Leave the accepted receipt and both chunks at the point where
          // the stopped installer takes over. Normal cases continue below.
          expect(prior.claims).toBe(0);
          expect(prior.team).toBe(0);
          return;
        }
        // A release with no remaining peer approvals must still report
        // missing coverage. Do not reveal a source to another User.
        const pair = vi.mocked(shared.pdsEmbeddingPair);
        const resolvePair = pair.getMockImplementation()!;
        try {
          pair.mockReturnValue(undefined);
          const restricted = await recall();
          expect(restricted.results).toEqual([]);
          expect(restricted.metadata.semanticRetrievalComplete).toBe(false);
          const unrelated = await recall({ userId: randomUUID() });
          expect(unrelated.results).toEqual([]);
          expect(unrelated.metadata.semanticRetrievalComplete).toBe(true);
          expect(await vectorBytes(second, to.source.sourceId)).toHaveLength(
            texts.length
          );
        } finally {
          pair.mockImplementation(resolvePair);
        }
        expect((await recall()).results).toEqual(offline.results);
        // Select the original producer on the receiving device. The result
        // must still depend on its live signed receipt, even on exact match.
        select(swift);
        const current = () =>
          to.repo.getCurrentSourceEmbeddingChunkCount({
            source: to.source,
            model: model.key,
            version: model.key,
            dimensions: 1024
          });
        expect(await current()).toBe(texts.length);
        const setTokenizer = (tokenizer: string) =>
          second.query(
            "update memory_embeddings set tokenizer=$2 where memory_event_id=$1",
            [to.source.sourceId, tokenizer]
          );
        await setTokenizer("different-tokenizer");
        expect(await current()).toBeNull();
        await setTokenizer(model.tokenizer);
        expect(await current()).toBe(texts.length);
        await second.query(
          "update pds_portable_artifacts set state='revoked' where artifact_id=$1",
          [entry!.artifactId]
        );
        expect(await current()).toBeNull();
        const revoked = await audit();
        expect(revoked.unsupported).toBe(1);
        expect(revoked.fingerprint).not.toBe(prior.fingerprint);
        select(!swift);
        const unavailable = await recall();
        expect(unavailable.results).toEqual([]);
        expect(unavailable.metadata.semanticRetrievalComplete).toBe(false);
        await second.query(
          "update pds_portable_artifacts set state='imported' where artifact_id=$1",
          [entry!.artifactId]
        );
        expect((await recall()).results).toHaveLength(texts.length);
        if (team) {
          await team.check(
            to.source.sourceId,
            model,
            target,
            senderVector,
            async (userId, teamHit) => {
              expect((await recall({ userId })).results).toEqual([]);
              const personal = await recall();
              expect(personal.results.map((row) => row.sourceId)).toEqual([
                to.source.sourceId
              ]);
              expect(personal.metadata.semanticRetrievalComplete).toBe(true);
              await checkCombinedRecall({
                pool: second,
                ownerId: to.actor.userId,
                policy,
                swiftSender: swift,
                queryVector: senderVector,
                signed,
                personal: personal.results[0]!,
                team: teamHit
              });
            }
          );
          expect((await recall()).results.map((row) => row.sourceId)).toEqual([
            to.source.sourceId
          ]);
          expect(await vectorBytes(second, to.source.sourceId)).toEqual(sent);
        }
        // A normal Worker launch still projects the replica for display.
        // Neither a stale policy nor a different input can suppress local work.
        if (delayed) {
          await second.query(
            swift
              ? "update memory_events set projection_policy_revision=projection_policy_revision+1 where id=$1"
              : "update memory_events set payload=jsonb_set(payload,'{metadata,embeddingContent}',to_jsonb('different'::text)) where id=$1",
            [to.source.sourceId]
          );
        }
        const projection = await to.repo.projectPendingConversationItems(
          to.actor
        );
        expect(projection.messagesCreated).toBe(1);
        expect(projection.memoryEventIds).toHaveLength(delayed ? 1 : 0);
        expect(
          (
            await second.query(
              "select 1 from conversation_projection_processing_outbox where owner_user_id=$1",
              [to.actor.userId]
            )
          ).rowCount
        ).toBe(delayed ? 1 : 0);
        const candidates = await to.repo.listPdsPortableMemoryEventCandidates({
          userId: to.actor.userId,
          groupId
        });
        expect(candidates).toHaveLength(delayed ? 1 : 0);
        if (delayed) {
          const event = candidates[0]!.event;
          expect(event.metadata).toMatchObject({
            sourceChunkIndex: "0",
            sourceChunkCount: "1",
            semanticItemManifest: [
              {
                sourceOrdinals: ["0"],
                offsetStart: "0",
                offsetEnd: String(content.length)
              }
            ]
          });
          expect(() => shared.canonicalizePdsJson(event)).not.toThrow();
        } else {
          expect(
            (
              await second.query(
                `select id from memory_events where invalidated_at is null and owner_user_id=$1
                 and session_id=(select session_id from memory_events where id=$2)`,
                [to.actor.userId, to.source.sourceId]
              )
            ).rows
          ).toEqual([{ id: to.source.sourceId }]);
        }
        const inference = globalThis.fetch;
        vi.stubGlobal("fetch", transport);
        await publishDeletion(
          authority,
          relayContext,
          fixture,
          lifecycle,
          signed
        );
        await to.runtime.pollLifecycle!();
        expect(
          relayCalls.some((path) => path.endsWith("/tombstone-acks"))
        ).toBe(true);
        expect(
          (await authority.query("select device_id from pds_tombstone_acks"))
            .rows
        ).toEqual([{ device_id: receiver.deviceId }]);
        const quorum = async () =>
          (
            await authority.query(
              "select quorum_completed_at from pds_tombstone_ledger"
            )
          ).rows[0].quorum_completed_at;
        expect(await quorum()).toBeNull();
        await from.runtime.pollLifecycle!();
        expect(await quorum()).toBeInstanceOf(Date);
        vi.stubGlobal("fetch", inference);
        expect(
          await to.repo.getEmbeddableSource("memory_event", to.source.sourceId)
        ).toBeNull();
        expect((await recall()).results).toEqual([]);
      } finally {
        await app.close();
      }
    },
    30000
  );
});
