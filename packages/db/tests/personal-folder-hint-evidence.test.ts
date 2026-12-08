import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  antigravityAppSourceAdapter,
  antigravityCliSourceAdapter,
  createLocalTestKeyEnvelopeEncryptionProvider,
  personalFolderHintEvidenceSchema,
  type RepositoryIdentity
} from "@koed-labs/shared";
import {
  createDbPool,
  createMemorySourceRepository,
  runDbMigrations
} from "../src/index.js";

const databaseUrl = process.env.DATABASE_URL;
const options = {
  envelopeEncryptionProvider: createLocalTestKeyEnvelopeEncryptionProvider(
    Buffer.alloc(32, 94).toString("base64")
  )
};
const portable = {
  kind: "portable_repository",
  key: "gr_folder_hint",
  root: "/repo",
  branch: "main",
  reason: "origin",
  checkoutId: "checkout",
  originatingDeviceId: "device",
  selectedRemote: "origin",
  anchorDisplay: "example.test/repo"
} as const satisfies RepositoryIdentity;
const local = {
  ...portable,
  kind: "device_local_repository",
  reason: "local_fallback",
  selectedRemote: null,
  anchorDisplay: null
} as const satisfies RepositoryIdentity;
const unresolved = {
  ...local,
  kind: "unresolved",
  key: null,
  reason: "probe_failed"
} as const satisfies RepositoryIdentity;
const nonGit = {
  ...local,
  kind: "non_git_project",
  reason: "non_git"
} as const satisfies RepositoryIdentity;

describe.skipIf(!databaseUrl)("Folder hint evidence in PostgreSQL", () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = createDbPool({ connectionString: databaseUrl });
    await runDbMigrations(pool);
  });
  afterAll(async () => {
    await pool?.end();
  });

  it("returns only proposed owned Folder references that correction preview can resolve", async () => {
    const repo = createMemorySourceRepository(pool, options);
    const user = async () => ({
      userId: (
        await repo.createUser({ email: `hint-${randomUUID()}@example.test` })
      ).id
    });
    const actor = await user();
    const other = await user();
    const source = await repo.createCapturedSession(actor, {
      externalSessionId: randomUUID()
    });
    const observation = {
      identity: {
        folderId: "folder",
        originatingDeploymentId: "deployment",
        originatingDeviceId: "device",
        originatingProfileId: "profile",
        directoryIncarnationId: "recorded"
      },
      normalizedPath: "/work/recorded",
      capturedPath: "/work/recorded",
      observedAt: new Date().toISOString()
    };
    await repo.createCapturedSession(actor, {
      externalSessionId: randomUUID(),
      currentFolderObservation: observation
    });
    const unproposed = {
      ...observation.identity,
      directoryIncarnationId: "unproposed"
    };
    await repo.createCapturedSession(actor, {
      externalSessionId: randomUUID(),
      currentFolderObservation: { ...observation, identity: unproposed }
    });
    const foreignIdentity = {
      ...observation.identity,
      directoryIncarnationId: "foreign-only"
    };
    const foreign = await repo.createCapturedSession(other, {
      externalSessionId: randomUUID(),
      currentFolderObservation: { ...observation, identity: foreignIdentity }
    });
    const folder = { ...observation.identity, ownerUserId: actor.userId };
    const unknown = { ...folder, directoryIncarnationId: "registry-only" };
    const result = await repo.getPersonalFolderHintEvidence(actor, {
      sessionIds: [source.id, foreign.id],
      proposedFolders: [
        folder,
        folder,
        unknown,
        { ...folder, ownerUserId: other.userId },
        { ...foreignIdentity, ownerUserId: actor.userId }
      ]
    });
    expect(
      (
        await repo.getPersonalFolderHintEvidence(actor, {
          sessionIds: [foreign.id],
          proposedFolders: [folder]
        })
      ).knownFolders
    ).toEqual([]);
    expect(personalFolderHintEvidenceSchema.parse(result).knownFolders).toEqual(
      [folder]
    );
    expect(result.evidence.map(({ sessionId }) => sessionId)).toEqual([
      source.id
    ]);
    const preview = (target: typeof folder) =>
      repo.previewPersonalSourceCorrection(actor, source.id, {
        axis: "folder",
        action: "set",
        expectedVersion: 1,
        folder: target
      });
    expect(
      (await preview(folder)).preview.after.folder.correction
    ).toMatchObject({
      state: "corrected",
      value: { state: "known", value: { reference: folder } }
    });
    await expect(preview(unknown)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("uses native historical start and rechecks restricted reviews before writing", async () => {
    const repo = createMemorySourceRepository(pool, options);
    const actor = {
      userId: (await repo.createUser({ email: `${randomUUID()}@example.test` }))
        .id
    };
    const externalSessionId = randomUUID();
    const source = await repo.createCapturedSession(actor, {
      externalSessionId,
      importObservedAt: "2025-03-01T00:00:00.000Z",
      repositoryIdentity: {
        kind: "unresolved",
        key: null,
        root: null,
        branch: null,
        reason: "probe_ambiguous",
        checkoutId: null,
        originatingDeviceId: "historical_unknown_device",
        selectedRemote: null,
        anchorDisplay: null
      }
    });
    const event = await repo.createMemoryEvent(actor, {
      sessionId: source.id,
      projectId: "legacy",
      actor: "user",
      visibility: "personal",
      eventType: "captured",
      rawEventType: "user_message",
      content: "Not a Conversation start",
      idempotencyKey: randomUUID()
    });
    await pool.query(
      "update memory_events set source_event_time=$2 where id=$1",
      [event.id, "2024-08-01T00:00:00.000Z"]
    );
    const evidence = async () =>
      (
        await repo.getPersonalFolderHintEvidence(actor, {
          sessionIds: [source.id]
        })
      ).evidence[0];
    let importBasis:
      | {
          artifactId: string;
          importSourceId: string;
          deploymentId: string;
          deviceId: string;
          startedAt: string;
        }
      | undefined;
    const preview = (
      inferenceIntent:
        | "recording-device"
        | "user-confirmed-unknown"
        | "assumed-local-import"
    ) => {
      const correction = {
        axis: "git",
        action: "set",
        repository: portable,
        expectedVersion: 1,
        inferenceIntent,
        ...(inferenceIntent === "assumed-local-import" && importBasis
          ? { localImportBasis: importBasis }
          : {})
      } as const;
      return repo.previewPersonalSourceCorrection(actor, source.id, correction);
    };
    expect(await evidence()).toMatchObject({
      firstConversationAt: null,
      capturedOnThisDevice: false,
      recordingDeviceProvenance: "unknown",
      gitInferenceEligibility: false
    });
    await expect(preview("user-confirmed-unknown")).rejects.toMatchObject({
      statusCode: 409
    });

    const nativeStart = "2024-07-01T00:00:00.000Z";
    const addArtifact = async (role: "origin_local" | "hosted_personal") =>
      (
        await pool.query<{ id: string }>(
          `insert into conversation_source_artifacts
          (owner_user_id,session_id,logical_source_id,source_generation_id,replica_role,source_kind,
           source_runtime,external_session_id,source_fingerprint,artifact_format,artifact_format_version,
           source_adapter_version,live_start_offset,live_start_line,current_source_length,source_created_at,
           storage_provider,storage_prefix,origin_deployment_id,origin_device_id,origin_key_id,origin_public_key,redacted_source_label)
         values($1,$2,$3,$4,$5,'codex','codex-cli',$6,repeat('a',64),'codex_rollout_jsonl',1,
           'codex-transcript-v1',100,2,100,$7,'test',$4::uuid::text,'deployment','device','test-key',repeat('a',43),'rollout') returning id`,
          [
            actor.userId,
            source.id,
            randomUUID(),
            randomUUID(),
            role,
            externalSessionId,
            nativeStart
          ]
        )
      ).rows[0]!.id;
    const artifactId = await addArtifact("origin_local");
    expect(await evidence()).toMatchObject({
      firstConversationAt: nativeStart,
      gitInferenceEligibility: false
    });
    await expect(preview("assumed-local-import")).rejects.toMatchObject({
      statusCode: 409
    });
    const run = await repo.createHistoricalImportRun(actor);
    const {
      rows: [importRecord]
    } = await pool.query<{ id: string }>(
      `insert into historical_import_sources(run_id,owner_user_id,artifact_id,ai_client,raw_ingested_record_count)
       values($1,$2,$3,'codex',1) returning id`,
      [run.id, actor.userId, artifactId]
    );
    const correctBasis = {
      artifactId,
      importSourceId: importRecord!.id,
      startedAt: "2024-07-01T00:00:00.000000Z",
      deploymentId: "deployment",
      deviceId: "device"
    };
    expect(await evidence()).toMatchObject({
      firstConversationAt: nativeStart,
      capturedOnThisDevice: false,
      recordingDeviceProvenance: "assumed-local-import",
      importAuthority: correctBasis,
      gitInferenceEligibility: true,
      gitUnknownReviewEligible: true,
      gitRevision: 1
    });
    await expect(preview("recording-device")).rejects.toMatchObject({
      statusCode: 409
    });
    await expect(preview("user-confirmed-unknown")).rejects.toMatchObject({
      statusCode: 404
    });
    await repo.createCapturedSession(actor, {
      externalSessionId: randomUUID(),
      repositoryIdentity: portable
    });
    await expect(preview("user-confirmed-unknown")).rejects.toMatchObject({
      statusCode: 409,
      message: "Git inference requires an active Project Git Anchor rule."
    });
    const created = await repo.createNamedPersonalProject(actor, {
      name: "Reviewed destination"
    });
    const { project, rule } = await repo.addPersonalProjectRepositoryRule(
      actor,
      created.projectId,
      {
        expectedVersion: created.version,
        repository: portable
      }
    );
    for (const mismatch of [
      undefined,
      { ...correctBasis, artifactId: randomUUID() },
      { ...correctBasis, importSourceId: randomUUID() },
      { ...correctBasis, startedAt: "2024-07-01T00:00:00.000001Z" },
      { ...correctBasis, deploymentId: "elsewhere" },
      { ...correctBasis, deviceId: "elsewhere" }
    ]) {
      importBasis = mismatch;
      await expect(preview("assumed-local-import")).rejects.toMatchObject({
        statusCode: 409
      });
    }
    importBasis = correctBasis;
    const legacyOriginal = { state: "unresolved", reason: "unreliable" };
    const legacyAssignment = {
      revision: 1,
      original: legacyOriginal,
      correction: { state: "original" }
    };
    const {
      rows: [legacy]
    } = await pool.query<{ binding_id: string }>(
      `insert into personal_source_bindings (
        owner_user_id, local_session_id, source_logical_session_id,
        originating_deployment_id, originating_device_id, context_version,
        availability, git_state, folder_state, git_original, git_frontier, git_assignment
      ) values ($1, $2::uuid, $2::uuid::text, $3, $4, 1, 'available', 'available', 'available',
        $5, array['git_original'], $6) returning binding_id`,
      [
        actor.userId,
        source.id,
        correctBasis.deploymentId,
        correctBasis.deviceId,
        legacyOriginal,
        legacyAssignment
      ]
    );
    await pool.query(
      `insert into personal_source_context_revisions (binding_id, axis, revision_id, replaces, assignment)
       values ($1, 'git', 'git_original', '{}', $2)`,
      [legacy!.binding_id, legacyAssignment]
    );
    expect(await evidence()).toMatchObject({
      gitInferenceEligibility: true,
      gitUnknownReviewEligible: false,
      importAuthority: correctBasis
    });
    await expect(preview("user-confirmed-unknown")).rejects.toMatchObject({
      statusCode: 409,
      message: "Conversation is not eligible for Git inference."
    });
    await expect(preview("assumed-local-import")).resolves.toHaveProperty(
      "preview"
    );
    await pool.query(
      "delete from personal_source_bindings where binding_id=$1",
      [legacy!.binding_id]
    );

    const staleReview = (await preview("assumed-local-import")).preview;
    expect(staleReview.projects).toContainEqual(
      expect.objectContaining({
        projectId: project.projectId,
        version: project.version,
        beforeIncluded: false,
        afterIncluded: true
      })
    );
    const apply = (reviewId: string) =>
      repo.applyPersonalSourceCorrection(actor, source.id, reviewId, {
        expectedVersion: 1
      });
    const removed = await repo.removePersonalProjectRule(
      actor,
      project.projectId,
      rule.inclusionId,
      { expectedVersion: project.version }
    );
    await expect(apply(staleReview.reviewId)).rejects.toMatchObject({
      statusCode: 409,
      message: "Git inference requires an active Project Git Anchor rule."
    });
    expect(await evidence()).toMatchObject({
      gitRevision: 1,
      gitInferenceEligibility: true
    });
    await repo.addPersonalProjectRepositoryRule(actor, project.projectId, {
      expectedVersion: removed.project.version,
      repository: portable
    });
    const review = (await preview("assumed-local-import")).preview;
    expect(review).toMatchObject({ inferenceIntent: "assumed-local-import" });
    const setImportCount = (count: number) =>
      pool.query(
        "update historical_import_sources set raw_ingested_record_count=$2 where artifact_id=$1",
        [artifactId, count]
      );
    await setImportCount(0);
    await expect(apply(review.reviewId)).rejects.toMatchObject({
      statusCode: 409
    });
    await setImportCount(1);
    const setImportingDevice = (device: string) =>
      pool.query(
        "update conversation_source_artifacts set origin_device_id=$2 where id=$1",
        [artifactId, device]
      );
    await setImportingDevice("different-device");
    await expect(apply(review.reviewId)).rejects.toMatchObject({
      statusCode: 409
    });
    await setImportingDevice("device");
    const setImportSourceId = (id: string) =>
      pool.query(
        "update historical_import_sources set id=$2 where artifact_id=$1",
        [artifactId, id]
      );
    await setImportSourceId(randomUUID());
    await expect(apply(review.reviewId)).rejects.toMatchObject({
      statusCode: 409
    });
    await setImportSourceId(correctBasis.importSourceId);
    const copyId = await addArtifact("hosted_personal");
    await expect(preview("assumed-local-import")).rejects.toMatchObject({
      statusCode: 409
    });
    expect(await evidence()).toMatchObject({
      recordingDeviceProvenance: "known-copy",
      gitInferenceEligibility: false
    });
    await expect(apply(review.reviewId)).rejects.toMatchObject({
      statusCode: 409
    });
    await pool.query("delete from conversation_source_artifacts where id=$1", [
      copyId
    ]);
    const competing = (await preview("assumed-local-import")).preview;
    const outcomes = await Promise.allSettled([
      apply(review.reviewId),
      apply(competing.reviewId)
    ]);
    expect(outcomes.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected"
    ]);
    expect(await evidence()).toMatchObject({
      gitAnchorKnown: true,
      gitRevision: 2,
      recordingDeviceProvenance: "assumed-local-import",
      gitInferenceEligibility: false
    });
    const reset = (
      await repo.previewPersonalSourceCorrection(actor, source.id, {
        axis: "git",
        action: "reset",
        expectedVersion: 2
      })
    ).preview;
    await repo.applyPersonalSourceCorrection(actor, source.id, reset.reviewId, {
      expectedVersion: 2
    });
    expect(await evidence()).toMatchObject({
      gitRevision: 3,
      gitInferenceEligibility: false
    });
    const afterReset = {
      axis: "git",
      action: "set",
      repository: portable,
      expectedVersion: 3,
      localImportBasis: correctBasis,
      inferenceIntent: "assumed-local-import"
    } as const;
    await expect(
      repo.previewPersonalSourceCorrection(actor, source.id, afterReset)
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it.each([
    ["historical import", false, {}, true],
    ["live capture first", true, {}, true],
    ["whole seconds", false, { timestamp: "2026-08-01T10:20:30Z" }, true],
    [
      "offset timestamp",
      false,
      { timestamp: "2026-08-01T06:20:30-04:00" },
      true
    ],
    ["impossible date", false, { timestamp: "2026-02-30T10:20:30Z" }, false],
    ["different instant", false, { timestamp: "2026-08-01T10:20:31Z" }, false],
    ["different session", false, { sessionId: randomUUID() }, false],
    ["subagent", false, { agentId: "delegated-agent" }, false],
    ["parent agent", false, { parentAgentId: "parent-agent" }, false],
    ["non-root record", false, { parentUuid: "prior-turn" }, false]
  ] as const)(
    "uses committed Claude start evidence (%s)",
    async (_name, capturedLiveFirst, rawStart, eligible) => {
      const repo = createMemorySourceRepository(pool, options);
      const actor = {
        userId: (
          await repo.createUser({ email: `${randomUUID()}@example.test` })
        ).id
      };
      const externalSessionId = randomUUID();
      const nativeStart = "2026-08-01T10:20:30.000Z";
      const importedAt = "2026-08-06T00:00:00.000Z";
      const session = await repo.createCapturedSession(actor, {
        externalSessionId,
        sourceRuntime: "claude-code",
        cwd: portable.root,
        repositoryIdentity: {
          ...unresolved,
          root: null,
          branch: null,
          reason: "probe_ambiguous",
          checkoutId: null,
          originatingDeviceId: "historical_unknown_device"
        }
      });
      const artifactId = (
        await pool.query<{ id: string }>(
          `insert into conversation_source_artifacts
        (owner_user_id,session_id,logical_source_id,source_generation_id,replica_role,source_kind,
         source_runtime,external_session_id,source_fingerprint,artifact_format,artifact_format_version,
         source_adapter_version,live_start_offset,live_start_line,current_source_length,source_created_at,
         storage_provider,storage_prefix,origin_deployment_id,origin_device_id,origin_key_id,origin_public_key,redacted_source_label)
        values($1,$2,$3,$4,'origin_local','claude-code','claude-code',$5,repeat('a',64),'claude_session_jsonl',1,
          'claude-code-transcript-v1',100,6,100,$6,'test',$4::uuid::text,'deployment','device','test-key',repeat('a',43),'session') returning id`,
          [
            actor.userId,
            session.id,
            randomUUID(),
            randomUUID(),
            externalSessionId,
            importedAt
          ]
        )
      ).rows[0]!.id;
      const run = await repo.createHistoricalImportRun(actor);
      const importSourceId = (
        await pool.query<{ id: string }>(
          `insert into historical_import_sources(run_id,owner_user_id,artifact_id,ai_client,raw_ingested_record_count)
         values($1,$2,$3,'claude',2) returning id`,
          [run.id, actor.userId, artifactId]
        )
      ).rows[0]!.id;
      const userItem = (line: number, timestamp: string) => {
        const uuid = randomUUID();
        return {
          sessionId: session.id,
          sourceKind: "claude-code",
          sourceAdapterVersion: "claude-code-transcript-v1",
          sourceTransport: "historical_import",
          externalSessionId,
          externalItemId: `main:${uuid}:0`,
          sourceRecordType: "session_message",
          sourceEventType: "user_message",
          sourceLineNumber: line,
          sourceSequence: line * 1_000,
          eventTime: timestamp,
          importObservedAt: importedAt,
          rawJson: {
            sourceRecord: {
              type: "user",
              sessionId: externalSessionId,
              cwd: portable.root,
              uuid,
              parentUuid: null,
              isSidechain: false,
              origin: { kind: "human" },
              message: { role: "user", content: "Original prompt" },
              timestamp
            }
          },
          metadata: {
            historicalImportSourceId: importSourceId,
            conversationSourceArtifactId: artifactId
          },
          sourceHash: randomUUID(),
          idempotencyKey: randomUUID()
        } as const;
      };
      const firstUserItem = userItem(4, nativeStart);
      const historicalStart = {
        ...firstUserItem,
        rawJson: {
          sourceRecord: {
            ...firstUserItem.rawJson.sourceRecord,
            ...rawStart
          }
        }
      };
      if (capturedLiveFirst) {
        await repo.createMemoryEvent(actor, {
          sessionId: session.id,
          projectId: "live-first",
          actor: "user",
          visibility: "personal",
          eventType: "captured",
          rawEventType: "user_message",
          content: "Original prompt",
          idempotencyKey: randomUUID()
        });
        await repo.createConversationItems(actor, {
          items: [
            {
              ...firstUserItem,
              sourceTransport: "transcript",
              importObservedAt: undefined,
              metadata: {}
            }
          ]
        });
      }
      const [item] = await repo.createConversationItems(actor, {
        items: [historicalStart, userItem(5, "2026-08-02T11:00:00.000Z")]
      });
      expect(item?.sourceTransport).toBe(
        capturedLiveFirst ? "transcript" : "historical_import"
      );
      const evidence = async () =>
        (
          await repo.getPersonalFolderHintEvidence(actor, {
            sessionIds: [session.id]
          })
        ).evidence[0];
      expect(await evidence()).toMatchObject({
        firstConversationAt: null,
        gitInferenceEligibility: false
      });
      const inventoryThread = async () =>
        (
          await repo.listLcmGraphThreads(actor, {
            groupBySession: true,
            inventoryOrder: true
          })
        )
          .flatMap((project) => project.threads)
          .find((thread) => thread.sessionId === session.id);
      if (capturedLiveFirst) {
        const thread = await inventoryThread();
        expect(thread?.eventCount).toBe(1);
        expect(thread?.historicalEvidenceRevision).toBeUndefined();
      }

      await pool.query(
        `insert into conversation_source_consumer_cursors(artifact_id, consumer_kind, source_line, source_offset)
       values ($1, 'canonical_historical', 6, 100)`,
        [artifactId]
      );
      if (capturedLiveFirst)
        expect(await inventoryThread()).toMatchObject({
          eventCount: 1,
          historicalEvidenceRevision: 6
        });
      if (!eligible) {
        expect(await evidence()).toMatchObject({
          firstConversationAt: null,
          gitInferenceEligibility: false
        });
        return;
      }
      const basis = {
        artifactId,
        importSourceId,
        deploymentId: "deployment",
        deviceId: "device",
        startedAt: "2026-08-01T10:20:30.000000Z"
      };
      expect(await evidence()).toMatchObject({
        firstConversationAt: nativeStart,
        gitInferenceEligibility: true,
        recordingDeviceProvenance: "assumed-local-import",
        importAuthority: basis
      });
      await repo.createCapturedSession(actor, {
        externalSessionId: randomUUID(),
        repositoryIdentity: portable
      });
      const project = await repo.createNamedPersonalProject(actor, {
        name: "Claude Project"
      });
      await repo.addPersonalProjectRepositoryRule(actor, project.projectId, {
        expectedVersion: project.version,
        repository: portable
      });
      const preview = (
        await repo.previewPersonalSourceCorrection(actor, session.id, {
          axis: "git",
          action: "set",
          expectedVersion: 1,
          repository: portable,
          inferenceIntent: "assumed-local-import",
          localImportBasis: basis
        })
      ).preview;

      await pool.query(
        "update conversation_items set personal_deleted_at=now() where id=$1",
        [item!.id]
      );
      expect(await evidence()).toMatchObject({
        firstConversationAt: null,
        gitInferenceEligibility: false
      });
      await expect(
        repo.applyPersonalSourceCorrection(
          actor,
          session.id,
          preview.reviewId,
          {
            expectedVersion: 1
          }
        )
      ).rejects.toMatchObject({ statusCode: 409 });

      await pool.query(
        "update conversation_items set personal_deleted_at=null where id=$1",
        [item!.id]
      );
      await repo.applyPersonalSourceCorrection(
        actor,
        session.id,
        preview.reviewId,
        {
          expectedVersion: 1
        }
      );
      expect(await evidence()).toMatchObject({
        gitAnchorKnown: true,
        gitInferenceEligibility: false,
        gitRevision: 2
      });
    }
  );

  it.each([
    { adapter: antigravityCliSourceAdapter, backfill: false },
    { adapter: antigravityCliSourceAdapter, backfill: true },
    { adapter: antigravityAppSourceAdapter, backfill: false }
  ])(
    "uses the committed Antigravity start ($adapter.sourceKind, backfill=$backfill)",
    async ({ adapter, backfill }) => {
      const repo = createMemorySourceRepository(pool, options);
      const actor = {
        userId: (
          await repo.createUser({ email: `${randomUUID()}@example.test` })
        ).id
      };
      const externalSessionId = randomUUID();
      const startedAt = "2026-08-01T10:20:30.000Z";
      const importedAt = "2026-08-06T00:00:00.000Z";
      const fingerprint = "a".repeat(64);
      const session = await repo.createCapturedSession(actor, {
        externalSessionId,
        sourceRuntime: adapter.sourceRuntime,
        cwd: portable.root
      });
      const logicalSourceId = randomUUID();
      const generationId = randomUUID();
      const addArtifact = (component: "main" | "history", liveOnly: boolean) =>
        pool.query<{ id: string }>(
          `insert into conversation_source_artifacts
       (owner_user_id,session_id,logical_source_id,source_generation_id,replica_role,
        source_kind,source_runtime,external_session_id,source_fingerprint,artifact_format,
        artifact_format_version,source_adapter_version,live_start_offset,live_start_line,
        current_source_length,source_created_at,storage_provider,storage_prefix,
        origin_deployment_id,origin_device_id,origin_key_id,origin_public_key,redacted_source_label,
        source_component_id,source_component_role,parent_source_component_id,antigravity_capture_scope,
        journal_start_offset,journal_start_line,provider_cursor_offset,provider_cursor_line)
       values($1,$2,$3,$4,'origin_local',$5,$6,$7,$8,$9,1,$10,100,6,100,$11,'test',
        $4::uuid::text,'deployment','device','test-key',repeat('a',43),'transcript.jsonl',
        $12,$13,$14,$15,$16,$17,$16,$17) returning id`,
          [
            actor.userId,
            session.id,
            logicalSourceId,
            generationId,
            adapter.sourceKind,
            adapter.sourceRuntime,
            externalSessionId,
            fingerprint,
            adapter.artifactFormat,
            adapter.sourceAdapterVersion,
            importedAt,
            component,
            component === "history" ? "auxiliary" : "primary",
            component === "history" ? "main" : null,
            { cwd: portable.root },
            liveOnly ? 100 : 0,
            liveOnly ? 6 : 0
          ]
        );
      if (backfill) await addArtifact("main", true);
      const artifact = await addArtifact(backfill ? "history" : "main", false);
      const artifactId = artifact.rows[0]!.id;
      const run = await repo.createHistoricalImportRun(actor);
      const imported = await pool.query<{ id: string }>(
        `insert into historical_import_sources(run_id,owner_user_id,artifact_id,ai_client,raw_ingested_record_count)
       values($1,$2,$3,$4,1) returning id`,
        [run.id, actor.userId, artifactId, adapter.sourceKind]
      );
      const importSourceId = imported.rows[0]!.id;
      await repo.createConversationItems(actor, {
        items: [
          {
            sessionId: session.id,
            sourceKind: adapter.sourceKind,
            sourceAdapterVersion: adapter.sourceAdapterVersion,
            sourceTransport: "historical_import",
            externalSessionId,
            externalItemId: "step:4",
            sourceRecordType: "user_message",
            sourceEventType: "user_message",
            sourceLineNumber: 4,
            sourceSequence: 4,
            eventTime: startedAt,
            importObservedAt: importedAt,
            rawJson: {
              type: "user_message",
              role: "user",
              stepIndex: 4,
              text: "Prompt"
            },
            metadata: {
              historicalImportSourceId: importSourceId,
              conversationSourceArtifactId: artifactId,
              sourceFingerprint: fingerprint
            },
            sourceHash: randomUUID(),
            idempotencyKey: randomUUID()
          }
        ]
      });
      const evidence = async () =>
        (
          await repo.getPersonalFolderHintEvidence(actor, {
            sessionIds: [session.id]
          })
        ).evidence[0];
      await expect(evidence()).resolves.toMatchObject({
        firstConversationAt: null,
        gitInferenceEligibility: false
      });
      await pool.query(
        `insert into conversation_source_consumer_cursors(artifact_id, consumer_kind, source_line, source_offset)
       values ($1, 'canonical_historical', 6, 100)`,
        [artifactId]
      );
      await expect(evidence()).resolves.toMatchObject({
        firstConversationAt: startedAt,
        recordedCwd: portable.root,
        recordingDeviceProvenance: "assumed-local-import",
        importAuthority: { artifactId, importSourceId },
        gitInferenceEligibility: true
      });
      await pool.query(
        "update conversation_source_artifacts set antigravity_capture_scope = $2 where id = $1",
        [artifactId, { cwd: null }]
      );
      await expect(evidence()).resolves.toMatchObject({
        firstConversationAt: null,
        gitInferenceEligibility: false
      });
    }
  );

  it("reports known Git Anchors from effective identity without invalidating a mixed batch", async () => {
    const repo = createMemorySourceRepository(pool, options);
    const actor = {
      userId: (
        await repo.createUser({ email: `hint-${randomUUID()}@example.test` })
      ).id
    };
    const cases = [
      { automatic: null, override: null, known: false },
      { automatic: unresolved, override: null, known: false },
      { automatic: null, override: unresolved, known: false },
      { automatic: portable, override: unresolved, known: false },
      { automatic: portable, override: nonGit, known: false },
      { automatic: portable, override: null, known: true },
      { automatic: local, override: null, known: true },
      { automatic: unresolved, override: portable, known: true },
      { automatic: unresolved, override: local, known: true }
    ];
    const anchors = new Map<string, boolean>();
    for (const { automatic, override, known } of cases) {
      const session = await repo.createCapturedSession(actor, {
        externalSessionId: randomUUID(),
        ...(automatic ? { repositoryIdentity: automatic } : {})
      });
      if (override)
        await pool.query(
          "update sessions set repository_override_identity=$2 where id=$1",
          [session.id, override]
        );
      anchors.set(session.id, known);
    }
    const deleted = await repo.createCapturedSession(actor, {
      externalSessionId: randomUUID()
    });
    const invalidated = await repo.createCapturedSession(actor, {
      externalSessionId: randomUUID()
    });
    await pool.query(
      "update sessions set personal_deleted_at=now() where id=$1",
      [deleted.id]
    );
    await pool.query("update sessions set invalidated_at=now() where id=$1", [
      invalidated.id
    ]);

    const result = await repo.getPersonalFolderHintEvidence(actor, {
      sessionIds: [...anchors.keys(), deleted.id, invalidated.id]
    });
    const bySession = new Map(
      result.evidence.map((row) => [row.sessionId, row.gitAnchorKnown])
    );
    expect(bySession.get(anchors.keys().next().value!)).toBe(false);
    expect(personalFolderHintEvidenceSchema.parse(result).ownerUserId).toBe(
      actor.userId
    );
    expect(bySession).toEqual(anchors);
  });
});
