import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDbPool,
  createMemorySourceRepository,
  runDbMigrations
} from "../src/index.js";
import {
  createLocalTestKeyEnvelopeEncryptionProvider,
  unresolvedTeamRepositorySnapshot
} from "@koed-labs/shared";

const databaseUrl = process.env.DATABASE_URL;
describe.skipIf(!databaseUrl)("create-only captured Session admission", () => {
  const pool = createDbPool({ connectionString: databaseUrl });
  const repo = createMemorySourceRepository(pool);
  beforeAll(() => runDbMigrations(pool));
  afterAll(() => pool.end());
  const actor = async () => ({
    userId: (await repo.createUser({ email: `${randomUUID()}@example.test` }))
      .id
  });

  it("serializes native identity admission and leaves the winning Conversation unchanged", async () => {
    const owner = await actor();
    const input = {
      externalSessionId: randomUUID(),
      createOnly: true,
      sourceRuntime: "codex-cli" as const,
      cwd: "/current/task",
      metadata: { sourceKind: "current-caller" }
    };
    const results = await Promise.allSettled([
      repo.createCapturedSession(owner, input),
      repo.createCapturedSession(owner, {
        ...input,
        metadata: { sourceKind: "collision" }
      })
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected");
    expect(rejected).toMatchObject({ reason: { statusCode: 409 } });
    const rows = await pool.query(
      "select id,metadata from sessions where owner_user_id=$1 and external_session_id=$2",
      [owner.userId, input.externalSessionId]
    );
    expect(rows.rows).toHaveLength(1);
    const winner = results.find((r) => r.status === "fulfilled");
    if (winner?.status !== "fulfilled")
      throw new Error("Missing winning admission");
    expect(rows.rows[0]).toMatchObject({
      id: winner.value.id,
      metadata: winner.value.metadata
    });
  });

  it.each(["other_runtime", "pending", "invalidated", "deleted"] as const)(
    "rejects an existing %s identity before changing any source fact",
    async (state) => {
      const owner = await actor();
      const original = await repo.createCapturedSession(owner, {
        externalSessionId: randomUUID(),
        sourceRuntime: state === "other_runtime" ? "claude-code" : "codex-cli",
        cwd: "/historical/source",
        metadata: { original: true }
      });
      if (state === "pending")
        await pool.query(
          "insert into personal_source_bindings(owner_user_id,originating_deployment_id,originating_device_id,source_logical_session_id,local_session_id) values($1,'fixture','fixture',$2,$3)",
          [owner.userId, randomUUID(), original.id]
        );
      if (state === "invalidated")
        await pool.query(
          "update sessions set invalidated_at=now() where id=$1",
          [original.id]
        );
      if (state === "deleted")
        await pool.query(
          "update sessions set personal_deleted_at=now(),personal_deleted_by_user_id=$2 where id=$1",
          [original.id, owner.userId]
        );
      const before = await pool.query(
        "select to_jsonb(s) as value from sessions s where id=$1",
        [original.id]
      );
      await expect(
        repo.createCapturedSession(owner, {
          externalSessionId: original.externalSessionId!,
          createOnly: true,
          sourceRuntime: "codex-cli",
          cwd: "/different/current",
          metadata: { takeover: true }
        })
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(
        (
          await pool.query(
            "select to_jsonb(s) as value from sessions s where id=$1",
            [original.id]
          )
        ).rows
      ).toEqual(before.rows);
    }
  );

  it("protects idempotency collisions, retains ordinary capture convergence, and keeps owner namespaces separate", async () => {
    const owner = await actor(),
      other = await actor();
    const input = {
      externalSessionId: randomUUID(),
      idempotencyKey: randomUUID(),
      sourceRuntime: "codex-cli" as const,
      metadata: { original: true }
    };
    const original = await repo.createCapturedSession(owner, input);
    const before = await pool.query(
      "select to_jsonb(s) as value from sessions s where id=$1",
      [original.id]
    );
    await expect(
      repo.createCapturedSession(owner, {
        ...input,
        externalSessionId: randomUUID(),
        createOnly: true,
        metadata: { takeover: true }
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await pool.query(
          "select to_jsonb(s) as value from sessions s where id=$1",
          [original.id]
        )
      ).rows
    ).toEqual(before.rows);
    expect(
      (
        await repo.createCapturedSession(owner, {
          ...input,
          metadata: { ordinary: true }
        })
      ).id
    ).toBe(original.id);
    expect(
      (await repo.createCapturedSession(other, { ...input, createOnly: true }))
        .id
    ).not.toBe(original.id);
    await expect(
      repo.createCapturedSession(owner, { createOnly: true })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("rejects an existing synchronized target identity even before it becomes recall-ready", async () => {
    const encryptedRepo = createMemorySourceRepository(pool, {
      envelopeEncryptionProvider: createLocalTestKeyEnvelopeEncryptionProvider(
        Buffer.alloc(32, 77).toString("base64")
      )
    });
    const owner = await actor();
    const sourceDeploymentProtocolId = randomUUID(),
      sourceUserId = randomUUID(),
      challengeHash = randomUUID();
    await encryptedRepo.createDeviceEnrollmentChallenge({
      challengeHash,
      upstreamBackendId: "fixture-source",
      deviceInstanceId: randomUUID(),
      requestedOperationFamilies: ["sync"],
      metadata: {
        protocolDeploymentId: sourceDeploymentProtocolId,
        sourceOwnerPrincipalId: sourceUserId
      },
      expiresAt: new Date(Date.now() + 60_000)
    });
    const credential = await encryptedRepo.redeemDeviceEnrollmentChallenge(
      owner,
      {
        challengeHash,
        credentialKeyId: randomUUID(),
        verifierKind: "secret_hash",
        verifierHash: "b".repeat(64),
        operationFamilies: ["sync"]
      }
    );
    const local =
      (await encryptedRepo.getLocalSyncDeployment()) ??
      (await encryptedRepo.ensureLocalSyncDeployment({
        profile: "team_self_hosted",
        protocolDeploymentId: randomUUID()
      }));
    const remote = await encryptedRepo.upsertRemoteSyncDeployment({
      profile: "local_personal",
      protocolDeploymentId: sourceDeploymentProtocolId
    });
    const remoteUser = await encryptedRepo.upsertExternalSyncUserIdentity({
      deploymentIdentityId: remote.id,
      externalSubjectId: sourceUserId
    });
    await encryptedRepo.linkExternalSyncUser(owner, {
      externalUserIdentityId: remoteUser.id,
      proofKind: "device_credential_lineage",
      proofReference: credential!.lineageId
    });
    const originSessionId = randomUUID();
    const target = await encryptedRepo.createTargetSyncRelationship(
      { ...owner, deviceCredentialId: credential!.id },
      {
        relationshipId: randomUUID(),
        logicalMemoryId: randomUUID(),
        originSessionId,
        localDeploymentIdentityId: local.id,
        sourceDeploymentProtocolId,
        sourceUserId,
        remoteReplicaId: randomUUID(),
        localReplicaId: randomUUID(),
        idempotencyKey: randomUUID(),
        creationRequestHash: "c".repeat(64),
        policyManifest: { sourceBoundary: "captured_session" },
        consentManifest: { consented: true },
        session: {
          repositorySnapshot: unresolvedTeamRepositorySnapshot(),
          originSessionId,
          externalSessionId: randomUUID(),
          sourceRuntime: "codex",
          captureMethod: "transcript",
          capturedAt: new Date().toISOString(),
          title: "Synthetic synchronized source",
          sourceAdapterVersion: "1"
        }
      }
    );
    const sessionId = target!.localReplica.localSessionId!;
    expect(
      (
        await pool.query("select sync_session_recall_ready($1) as ready", [
          sessionId
        ])
      ).rows
    ).toEqual([{ ready: false }]);
    // Identity collision safety applies to retained native IDs in any persisted state.
    const externalSessionId = randomUUID();
    await pool.query("update sessions set external_session_id=$2 where id=$1", [
      sessionId,
      externalSessionId
    ]);
    const before = (
      await pool.query(
        "select to_jsonb(s) as value from sessions s where id=$1",
        [sessionId]
      )
    ).rows;
    await expect(
      encryptedRepo.createCapturedSession(owner, {
        externalSessionId,
        createOnly: true,
        sourceRuntime: "codex-cli",
        metadata: { takeover: true }
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await pool.query(
          "select to_jsonb(s) as value from sessions s where id=$1",
          [sessionId]
        )
      ).rows
    ).toEqual(before);
  });
});
