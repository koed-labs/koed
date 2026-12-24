import { createHash, randomUUID, sign } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { createSavepointPool } from "../src/savepoint-pool.js";
import {
  estimateTokens,
  LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION
} from "@koed-labs/core";
import { HISTORICAL_RANGE_EXCLUDED } from "@koed-labs/shared/historical-ingestion-progress";
import {
  calculateConversationSourceReplicationContentDigest,
  calculateConversationSourceComponentSetDigest,
  calculateConversationSourceReplicationManifestDigest,
  calculateConversationSourceRootDigest,
  codexCanonicalConversationItemKey,
  conversationSourceRewriteGenerationId,
  antigravityCaptureScopeRewriteDigest,
  antigravitySourceIdentity,
  antigravityAppSourceAdapter,
  antigravityCliSourceAdapter,
  type AntigravitySourceAdapter,
  type AntigravityObservedTurn,
  type ConversationSourceRewriteFrontier,
  CONVERSATION_SOURCE_REPLICATION_PROTOCOL,
  generateConversationSourceReplicationOriginKeyPair,
  signConversationSourceClosureManifest,
  signConversationSourceSetClosureManifest,
  signStoredConversationSourceClosure,
  signConversationSourceReplicationManifest,
  type ConversationSourceOriginKeyPair,
  type ConversationSourcePriorGenerationClosure
} from "@koed-labs/shared";
import {
  createDbPool,
  createEmbeddingCapacityRepository,
  createMemorySourceRepository,
  runDbMigrations,
  validateHistoricalImportTransition,
  type ConversationItemInput,
  type ConversationSourceArtifactRecord,
  type EmbeddingCapacityProfileInput,
  type MemorySourceRepository
} from "../src/index.js";

const databaseUrl = process.env.DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;
const digest = (value: string): string =>
  createHash("sha256").update(value).digest("hex");
const sourceCreatedAt = "2026-07-01T00:00:00.000Z";

const sourceIdentity = (
  keys: ConversationSourceOriginKeyPair,
  sourceGenerationId = randomUUID()
) => ({
  logicalSourceId: randomUUID(),
  sourceGenerationId,
  replicaRole: "origin_local" as const,
  sourceRuntime: "codex-cli" as const,
  sourceAdapterVersion: "codex-transcript-v1",
  sourceCreatedAt,
  originDeploymentId: randomUUID(),
  originDeviceId: randomUUID(),
  originKeyId: keys.originKeyId,
  originPublicKey: keys.publicKeyBase64url
});

const signedSegment = (input: {
  artifact: {
    logicalSourceId: string;
    sourceGenerationId: string;
    originKeyId: string;
    artifactFormat: string;
    sourceAdapterVersion: string;
    sourceCreatedAt: string;
    sourceComponentId: string;
    sourceComponentRole: "primary" | "auxiliary";
    parentSourceComponentId: string | null;
    contentFraming: "jsonl" | "immutable_blob";
  };
  keys: ConversationSourceOriginKeyPair;
  segmentIndex: number;
  sourceStartOffset: number;
  sourceEndOffset: number;
  sourceStartLine: number;
  sourceEndLine: number;
  plaintextDigest: string;
  previousContentDigest: string | null;
  priorGenerationClosure?: ConversationSourcePriorGenerationClosure;
  antigravityCompletedTurn?: AntigravityObservedTurn;
}) => {
  const signed = signConversationSourceReplicationManifest(
    {
      protocol: CONVERSATION_SOURCE_REPLICATION_PROTOCOL,
      sourceComponentSchemaVersion: 1,
      sourceComponentId: input.artifact.sourceComponentId,
      sourceComponentRole: input.artifact.sourceComponentRole,
      parentSourceComponentId: input.artifact.parentSourceComponentId,
      contentFraming: input.artifact.contentFraming,
      logicalSourceId: input.artifact.logicalSourceId,
      sourceGenerationId: input.artifact.sourceGenerationId,
      originKeyId: input.artifact.originKeyId,
      segmentIndex: input.segmentIndex,
      startByteCursor: input.sourceStartOffset,
      endByteCursor: input.sourceEndOffset,
      startItemCursor: input.sourceStartLine,
      endItemCursor: input.sourceEndLine,
      previousContentDigest: input.previousContentDigest,
      plaintextDigest: input.plaintextDigest,
      sourceFormat: input.artifact.artifactFormat,
      adapterVersion: input.artifact.sourceAdapterVersion,
      sourceCreatedAt: input.artifact.sourceCreatedAt,
      priorGenerationClosure: input.priorGenerationClosure ?? null,
      ...(input.antigravityCompletedTurn
        ? {
            antigravityCompletedTurn: input.antigravityCompletedTurn
          }
        : {})
    },
    input.keys.privateKey
  );
  return {
    signedManifest: signed.manifest as unknown as Record<string, unknown>,
    originSignature: signed.signature,
    manifestDigest: calculateConversationSourceReplicationManifestDigest(
      signed.manifest
    ),
    previousContentDigest: input.previousContentDigest,
    contentDigest: calculateConversationSourceReplicationContentDigest(signed)
  };
};

const sourceItem = (input: {
  externalSessionId: string;
  rawText?: string;
  byteOffset?: number;
}): ConversationItemInput => ({
  sourceKind: "codex",
  sourceAdapterVersion: "codex-transcript-v1",
  sourceTransport: "historical_import",
  externalSessionId: input.externalSessionId,
  externalThreadId: input.externalSessionId,
  externalTurnId: "turn-1",
  sourceRecordType: "event_msg",
  sourceEventType: "user_message",
  sourceLineNumber: 2,
  sourceSequence: 2,
  eventTime: "2026-07-01T12:00:00.000Z",
  rawJson: {
    timestamp: "2026-07-01T12:00:00.000Z",
    type: "event_msg",
    payload: {
      type: "user_message",
      message: input.rawText ?? "Durable historical memory"
    }
  },
  rawText: input.rawText ?? "Durable historical memory",
  sourceHash: digest(`source:${input.externalSessionId}:${input.byteOffset}`),
  idempotencyKey: `item:${input.externalSessionId}:${input.byteOffset ?? 64}`,
  projectionStatus: "pending",
  projectionVersion: "codex-transcript-v1",
  metadata: {
    transcriptByteOffset: input.byteOffset ?? 64,
    transcriptItemDiscriminator: "primary:codex_transcript_user",
    transcriptType: "user_message",
    sourceEventTimeAccuracy: "source"
  }
});

interface JournalFixture {
  ownerId: string;
  sessionId: string;
  artifactId: string;
  externalSessionId: string;
  frontier: number;
  segmentIndex: number;
  segmentDigest: string;
  segmentContentDigest: string;
  artifact: ConversationSourceArtifactRecord;
  keys: ConversationSourceOriginKeyPair;
}

const createJournalFixture = async (
  repo: MemorySourceRepository,
  input: {
    ownerId: string;
    externalSessionId?: string;
    frontier?: number;
    sourceLength?: number;
    aiClient?: "codex" | "pi";
    antigravity?: AntigravitySourceAdapter;
    legacyCaptureScope?: boolean;
    blockedMount?: boolean;
    historicalOnly?: boolean;
    historicalFrontier?: { offset: number; line: number };
    completedFrontier?: boolean;
  }
): Promise<JournalFixture> => {
  const externalSessionId =
    input.externalSessionId ?? `historical-${randomUUID()}`;
  const frontier = input.frontier ?? 128;
  const sourceLength = input.sourceLength ?? frontier;
  const keys = generateConversationSourceReplicationOriginKeyPair();
  const pi = input.aiClient === "pi";
  const cwd = "/projects/original";
  const workspacePaths = input.blockedMount
    ? [cwd, "/projects/removed"]
    : undefined;
  const session = await repo.createCapturedSession(
    { userId: input.ownerId },
    {
      externalSessionId,
      sourceRuntime:
        input.antigravity?.sourceRuntime ?? (pi ? "pi" : "codex-cli"),
      captureMethod: "api",
      sourceKind: input.antigravity?.sourceKind ?? (pi ? "pi" : "codex"),
      sourceAdapterVersion:
        input.antigravity?.sourceAdapterVersion ??
        (pi ? "pi-session-v1" : "codex-transcript-v1"),
      sourceFingerprint: digest(`source:${externalSessionId}`),
      idempotencyKey: `session:${externalSessionId}`,
      projectId: `/projects/${externalSessionId}`,
      ...(input.antigravity ? { cwd } : {}),
      metadata: { projectName: "Historical Project" }
    }
  );
  const artifact = await repo.ensureConversationSourceArtifact(
    { userId: input.ownerId },
    {
      sessionId: session.id,
      ...sourceIdentity(keys),
      sourceRuntime:
        input.antigravity?.sourceRuntime ?? (pi ? "pi" : "codex-cli"),
      sourceAdapterVersion:
        input.antigravity?.sourceAdapterVersion ??
        (pi ? "pi-session-v1" : "codex-transcript-v1"),
      sourceKind: input.antigravity?.sourceKind ?? (pi ? "pi" : "codex"),
      externalSessionId,
      sourceFingerprint: input.antigravity
        ? digest(
            antigravitySourceIdentity(
              input.antigravity,
              externalSessionId,
              cwd,
              workspacePaths
            )
          )
        : digest(`artifact:${externalSessionId}`),
      artifactFormat:
        input.antigravity?.artifactFormat ??
        (pi ? "pi_session_jsonl" : "codex_rollout_jsonl"),
      ...(input.antigravity && !input.legacyCaptureScope
        ? { antigravityCaptureScope: { cwd, workspacePaths } }
        : {}),
      artifactFormatVersion: 1,
      journalStartOffset: 0,
      journalStartLine: 0,
      liveStartOffset:
        input.historicalFrontier?.offset ??
        (input.antigravity && !input.historicalOnly ? 0 : frontier),
      liveStartLine:
        input.historicalFrontier?.line ??
        (input.antigravity && !input.historicalOnly ? 0 : 2),
      currentSourceLength: input.historicalFrontier?.offset ?? sourceLength,
      storageProvider: "test",
      storagePrefix: `artifact-${externalSessionId}`,
      redactedSourceLabel: pi ? `${externalSessionId}.jsonl` : "rollout.jsonl"
    }
  );
  const segmentDigest = digest(`segment:${externalSessionId}`);
  const segmentProof = signedSegment({
    artifact,
    keys,
    segmentIndex: 0,
    sourceStartOffset: 0,
    sourceEndOffset: sourceLength,
    sourceStartLine: 0,
    sourceEndLine: 2,
    plaintextDigest: segmentDigest,
    ...(input.completedFrontier
      ? {
          antigravityCompletedTurn: {
            startOffset: 0,
            endOffset: sourceLength,
            digest: segmentDigest
          }
        }
      : {}),
    previousContentDigest: null
  });
  const appended = await repo.appendConversationSourceSegment(
    { userId: input.ownerId },
    {
      artifactId: artifact.id,
      expectedProviderOffset: 0,
      expectedProviderLine: 0,
      sourceEndOffset: sourceLength,
      sourceEndLine: 2,
      plaintextDigest: segmentDigest,
      plaintextSize: sourceLength,
      storedSize: sourceLength,
      storageKey: `test/${artifact.id}/${segmentDigest}`,
      storageProvider: "test",
      currentSourceLength: input.historicalFrontier?.offset ?? sourceLength,
      ...segmentProof
    }
  );
  return {
    ownerId: input.ownerId,
    sessionId: session.id,
    artifactId: artifact.id,
    externalSessionId,
    frontier,
    segmentIndex: appended.segment.segmentIndex,
    segmentDigest,
    segmentContentDigest: appended.segment.contentDigest,
    artifact: appended.artifact,
    keys
  };
};

describe("historical import transitions", () => {
  it("accepts resumable transitions and rejects invalid terminal edges", () => {
    expect(() =>
      validateHistoricalImportTransition("discovered", "eligible")
    ).not.toThrow();
    expect(() =>
      validateHistoricalImportTransition("paused", "importing")
    ).not.toThrow();
    expect(() =>
      validateHistoricalImportTransition("failed", "queued")
    ).not.toThrow();
    expect(() =>
      validateHistoricalImportTransition("completed", "queued")
    ).toThrow("Invalid historical import transition");
    expect(() =>
      validateHistoricalImportTransition("discovered", "completed")
    ).toThrow("Invalid historical import transition");
  });
});

describeDb("journal-backed historical import repository", () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = createDbPool({ connectionString: databaseUrl! });
    await runDbMigrations(pool);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("opens a local historical prefix after sealing the live source set", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `live-first-${randomUUID()}@example.com`
    });
    const actor = { userId: owner.id };
    const externalSessionId = randomUUID();
    const liveKeys = generateConversationSourceReplicationOriginKeyPair();
    const registration = {
      ...sourceIdentity(liveKeys),
      sourceKind: "claude-code",
      sourceRuntime: "claude-code" as const,
      sourceAdapterVersion: "claude-code-transcript-v1",
      externalSessionId,
      sourceFingerprint: digest(externalSessionId),
      artifactFormat: "claude_session_jsonl",
      artifactFormatVersion: 1,
      journalStartOffset: 200,
      journalStartLine: 2,
      liveStartOffset: 200,
      liveStartLine: 2,
      currentSourceLength: 200,
      storageProvider: "test",
      storagePrefix: `live-first-${externalSessionId}`,
      redactedSourceLabel: "conversation.jsonl"
    };
    const { artifact: main, session } =
      await repo.ensureConversationSourceArtifactForCapturedSession(actor, {
        session: {
          externalSessionId,
          sourceRuntime: "claude-code",
          captureMethod: "api",
          idempotencyKey: `journal-session:${externalSessionId}`
        },
        artifact: registration
      });
    const closedAt = new Date().toISOString();
    const liveClosure = await repo.finalizeConversationSourceArtifact(actor, {
      artifactId: main.id,
      signedClosure: signStoredConversationSourceClosure({
        source: main,
        contentDigests: [],
        closedAt,
        sign: (payload) =>
          sign(null, payload, liveKeys.privateKey).toString("base64url")
      })
    });
    const components = [
      {
        sourceComponentId: "main",
        sourceComponentRole: "primary" as const,
        parentSourceComponentId: null,
        contentFraming: "jsonl" as const,
        artifactClosureDigest: liveClosure.artifact.closureHash!
      }
    ];
    const signedClosure = signConversationSourceSetClosureManifest(
      {
        protocol: CONVERSATION_SOURCE_REPLICATION_PROTOCOL,
        sourceSetClosureVersion: 1,
        sourceComponentSchemaVersion: 1,
        logicalSourceId: main.logicalSourceId,
        sourceGenerationId: main.sourceGenerationId,
        signingComponentId: "main",
        originKeyId: main.originKeyId,
        components,
        componentSetDigest:
          calculateConversationSourceComponentSetDigest(components),
        closedAt
      },
      liveKeys.privateKey
    );
    const sourceSet = {
      sourceGenerationId: main.sourceGenerationId,
      signedClosure
    };
    const finalized = await repo.finalizeConversationSourceSet(
      actor,
      sourceSet
    );
    const targetUpstreamId = `up_${randomUUID().replaceAll("-", "")}`;
    await repo.upsertPersonalSourceReplicationPolicy(actor, {
      enabled: true,
      targetUpstreamId,
      mode: "hosted_personal",
      effectiveFrom: "2026-06-01T00:00:00.000Z"
    });
    const prefixKeys = generateConversationSourceReplicationOriginKeyPair();
    const prefixInput = {
      ...registration,
      sessionId: session.id,
      sourceComponentId: "history",
      sourceComponentRole: "auxiliary" as const,
      parentSourceComponentId: "main",
      originKeyId: prefixKeys.originKeyId,
      originPublicKey: prefixKeys.publicKeyBase64url,
      storagePrefix: `${registration.storagePrefix}-prefix`,
      journalStartOffset: 0,
      journalStartLine: 0
    };
    const prefix = await repo.ensureConversationSourceArtifact(
      actor,
      prefixInput
    );
    expect(prefix).toMatchObject({
      sessionId: session.id,
      providerCursorOffset: 0,
      liveStartOffset: 200
    });
    await expect(
      repo.ensureConversationSourceArtifact(actor, prefixInput)
    ).resolves.toMatchObject({ id: prefix.id });
    await expect(
      repo.ensureConversationSourceArtifact(actor, {
        ...prefixInput,
        sourceComponentId: "subagent.late"
      })
    ).rejects.toMatchObject({
      code: "conversation_source_set_membership_finalized"
    });
    await expect(
      repo.finalizeConversationSourceSet(actor, sourceSet)
    ).resolves.toMatchObject({
      artifacts: finalized.artifacts,
      replayed: true
    });
    await expect(
      repo.listConversationSourceArtifactsByGeneration(
        actor,
        main.sourceGenerationId
      )
    ).resolves.toEqual(finalized.artifacts);
    await expect(
      repo.enqueueConversationSourceGenerationRegistration(actor, {
        artifactId: prefix.id,
        targetUpstreamId,
        mode: "hosted_personal"
      })
    ).rejects.toMatchObject({
      code: "conversation_source_transfer_registration_not_ready"
    });
    await expect(
      repo.listConversationSourceArtifactsForUpload(actor)
    ).resolves.toEqual([]);
  });

  it("resumes after partially written history and a Folder change only at or beyond the frozen live boundary", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `partial-${randomUUID()}@example.com`
    });
    const actor = { userId: owner.id };
    const fixture = await createJournalFixture(repo, {
      ownerId: owner.id,
      antigravity: antigravityCliSourceAdapter,
      historicalFrontier: { offset: 256, line: 4 }
    });
    const { artifact: parent } = await repo.finalizeConversationSourceArtifact(
      actor,
      {
        artifactId: fixture.artifactId,
        signedClosure: signStoredConversationSourceClosure({
          source: fixture.artifact,
          contentDigests: [fixture.segmentContentDigest],
          closedAt: new Date().toISOString(),
          sign: (payload) =>
            sign(null, payload, fixture.keys.privateKey).toString("base64url")
        })
      }
    );
    const resume = (offset: number, line: number) => {
      const scope = {
        cwd: "/projects/original",
        workspacePaths: ["/projects/added", "/projects/original"]
      };
      const frontier = {
        kind: "antigravity_capture_resume" as const,
        journalStartOffset: offset,
        journalStartLine: line,
        liveStartOffset: offset,
        liveStartLine: line,
        currentSourceLength: 320
      };
      const prefixDigest = antigravityCaptureScopeRewriteDigest(
        frontier,
        scope
      );
      const keys = generateConversationSourceReplicationOriginKeyPair();
      return repo.createConversationSourceSuccessorGeneration(actor, {
        parentArtifactId: parent.id,
        expectedParentClosureHash: parent.closureHash!,
        sourceGenerationId: conversationSourceRewriteGenerationId(
          parent.sourceGenerationId,
          prefixDigest
        ),
        originDeploymentId: parent.originDeploymentId,
        originDeviceId: parent.originDeviceId,
        originKeyId: keys.originKeyId,
        originPublicKey: keys.publicKeyBase64url,
        sourceCreatedAt,
        storageProvider: "test",
        storagePrefix: randomUUID(),
        sourceRewrite: {
          ...frontier,
          prefixDigest,
          antigravityCaptureScope: scope
        }
      });
    };
    await expect(resume(192, 3)).rejects.toMatchObject({
      code: "conversation_source_rewrite_invalid"
    });
    await expect(resume(256, 4)).resolves.toMatchObject({
      artifact: { sessionId: parent.sessionId, providerCursorOffset: 256 }
    });
  });

  it.each([
    { journalStartOffset: 0 },
    { journalStartOffset: 64 },
    { journalStartOffset: 256 },
    { journalStartOffset: 128, antigravity: antigravityCliSourceAdapter },
    { journalStartOffset: 128, antigravity: antigravityAppSourceAdapter },
    {
      journalStartOffset: 128,
      antigravity: antigravityCliSourceAdapter,
      blockedMount: true
    },
    {
      journalStartOffset: 128,
      antigravity: antigravityCliSourceAdapter,
      historicalOnly: true
    },
    {
      journalStartOffset: 128,
      antigravity: antigravityAppSourceAdapter,
      historicalOnly: true
    },
    {
      journalStartOffset: 128,
      antigravity: antigravityCliSourceAdapter,
      completedFrontier: true
    },
    {
      journalStartOffset: 128,
      antigravity: antigravityAppSourceAdapter,
      completedFrontier: true
    },
    {
      journalStartOffset: 128,
      antigravity: antigravityCliSourceAdapter,
      legacyCaptureScope: true
    }
  ])(
    "creates a rewrite at byte $journalStartOffset without replacing its signed predecessor or Captured Session ($antigravity.sourceRuntime, history-only parent: $historicalOnly)",
    async ({
      journalStartOffset,
      antigravity,
      blockedMount,
      legacyCaptureScope,
      historicalOnly,
      completedFrontier
    }) => {
      const piResume = journalStartOffset === 256;
      const repo = createMemorySourceRepository(pool);
      const owner = await repo.createUser({
        email: `rewrite-${randomUUID()}@example.com`
      });
      const actor = { userId: owner.id };
      const eligibleForSync = antigravity === antigravityCliSourceAdapter;
      if (historicalOnly)
        await repo.upsertPersonalSourceReplicationPolicy(actor, {
          enabled: true,
          targetUpstreamId: "fixture-hosted",
          mode: "hosted_personal",
          effectiveFrom: eligibleForSync
            ? "2026-06-01T00:00:00.000Z"
            : "2026-07-02T00:00:00.000Z"
        });
      const fixture = await createJournalFixture(repo, {
        ownerId: owner.id,
        aiClient: piResume ? "pi" : "codex",
        antigravity,
        blockedMount,
        legacyCaptureScope,
        historicalOnly,
        completedFrontier
      });
      const consumeParent = () =>
        repo.advanceConversationSourceConsumerCursor(actor, {
          artifactId: fixture.artifactId,
          consumerKind: "canonical_live",
          expectedSourceOffset: antigravity ? 0 : fixture.frontier,
          sourceOffset: fixture.frontier,
          sourceLine: 2,
          segmentIndex: fixture.segmentIndex,
          lastVerifiedDigest: fixture.segmentDigest
        });
      if (!historicalOnly && !completedFrontier && !blockedMount)
        await consumeParent();
      const parent = (
        await repo.finalizeConversationSourceArtifact(actor, {
          artifactId: fixture.artifactId,
          signedClosure: signConversationSourceClosureManifest(
            {
              protocol: CONVERSATION_SOURCE_REPLICATION_PROTOCOL,
              sourceComponentSchemaVersion: 1,
              sourceComponentId: fixture.artifact.sourceComponentId,
              sourceComponentRole: fixture.artifact.sourceComponentRole,
              parentSourceComponentId: fixture.artifact.parentSourceComponentId,
              contentFraming: fixture.artifact.contentFraming,
              logicalSourceId: fixture.artifact.logicalSourceId,
              sourceGenerationId: fixture.artifact.sourceGenerationId,
              originKeyId: fixture.artifact.originKeyId,
              segmentCount: 1,
              endByteCursor: fixture.artifact.providerCursorOffset,
              endItemCursor: fixture.artifact.providerCursorLine,
              chainHeadDigest: fixture.segmentContentDigest,
              sourceRootDigest: calculateConversationSourceRootDigest([
                fixture.segmentContentDigest
              ]),
              sourceCreatedAt: fixture.artifact.sourceCreatedAt,
              closedAt: new Date().toISOString(),
              priorGenerationClosure: null
            },
            fixture.keys.privateKey
          )
        })
      ).artifact;
      const keys = generateConversationSourceReplicationOriginKeyPair();
      const sourceRewrite: ConversationSourceRewriteFrontier = {
        kind: antigravity
          ? antigravity === antigravityAppSourceAdapter
            ? "antigravity_app_capture_resume"
            : "antigravity_capture_resume"
          : piResume
            ? "pi_capture_resume"
            : "codex_legacy_to_paginated",
        journalStartOffset,
        journalStartLine: antigravity
          ? 2
          : piResume
            ? 5
            : journalStartOffset
              ? 1
              : 0,
        liveStartOffset: antigravity ? journalStartOffset : 256,
        liveStartLine: antigravity ? 2 : 5,
        prefixDigest: digest("verified rewritten prefix"),
        currentSourceLength: 256
      };
      if (historicalOnly || completedFrontier) {
        sourceRewrite.prefixDigest = digest(
          JSON.stringify([sourceRewrite.kind, journalStartOffset, 2])
        );
      } else if (antigravity) {
        const scope =
          antigravity === antigravityAppSourceAdapter
            ? { cwd: null }
            : {
                cwd: "/projects/original",
                workspacePaths: ["/projects/added", "/projects/original"]
              };
        sourceRewrite.antigravityCaptureScope = scope;
        sourceRewrite.prefixDigest = antigravityCaptureScopeRewriteDigest(
          sourceRewrite,
          scope
        );
      }
      const input = {
        parentArtifactId: parent.id,
        expectedParentClosureHash: parent.closureHash!,
        sourceGenerationId: conversationSourceRewriteGenerationId(
          parent.sourceGenerationId,
          sourceRewrite.prefixDigest
        ),
        originDeploymentId: randomUUID(),
        originDeviceId: randomUUID(),
        originKeyId: keys.originKeyId,
        originPublicKey: keys.publicKeyBase64url,
        sourceCreatedAt: new Date().toISOString(),
        storageProvider: "test",
        storagePrefix: `rewrite-${randomUUID()}`,
        sourceRewrite
      };
      if (blockedMount) {
        await expect(
          repo.createConversationSourceSuccessorGeneration(actor, input)
        ).rejects.toMatchObject({
          code: "conversation_source_rewrite_capture_incomplete"
        });
        await repo.upsertCapturePolicy(actor, {
          targetType: "project",
          projectId: "/projects/removed",
          captureState: "disabled",
          visibility: "personal"
        });
      }
      if (completedFrontier) {
        await expect(
          repo.createConversationSourceSuccessorGeneration(actor, input)
        ).rejects.toMatchObject({
          code: "conversation_source_rewrite_capture_incomplete"
        });
        await consumeParent();
      }
      const child = (
        await repo.createConversationSourceSuccessorGeneration(actor, input)
      ).artifact;
      if (blockedMount) {
        expect(
          await repo.getConversationSourceConsumerCursor(actor, {
            artifactId: parent.id,
            consumerKind: "canonical_live"
          })
        ).toBeNull();
        await repo.upsertCapturePolicy(actor, {
          targetType: "project",
          projectId: "/projects/removed",
          captureState: "enabled",
          visibility: "personal"
        });
      }
      expect(child).toMatchObject({
        sessionId: parent.sessionId,
        logicalSourceId: parent.logicalSourceId,
        sourceAdapterVersion:
          antigravity?.sourceAdapterVersion ??
          (piResume ? "pi-session-v1" : "codex-transcript-v2"),
        sourceFingerprint: parent.sourceFingerprint,
        journalStartOffset,
        providerCursorOffset: journalStartOffset,
        liveStartOffset: sourceRewrite.liveStartOffset,
        liveStartLine: sourceRewrite.liveStartLine,
        ...(antigravity
          ? {
              antigravityCaptureScope:
                sourceRewrite.antigravityCaptureScope ??
                parent.antigravityCaptureScope,
              sourceCreatedAt: parent.sourceCreatedAt
            }
          : {}),
        priorGenerationClosure: {
          sourceGenerationId: parent.sourceGenerationId,
          contentDigest: parent.closureHash
        }
      });
      expect(
        await repo.getConversationSourceArtifact(actor, parent.id)
      ).toMatchObject({
        lifecycle: "finalized",
        closureHash: parent.closureHash
      });
      expect(
        (
          await repo.getConversationSourceArtifactByProviderIdentity(actor, {
            sourceKind: antigravity?.sourceKind ?? (piResume ? "pi" : "codex"),
            externalSessionId: parent.externalSessionId
          })
        )?.id
      ).toBe(child.id);
      expect(
        (await repo.createConversationSourceSuccessorGeneration(actor, input))
          .replayed
      ).toBe(true);
      if (antigravity) {
        const unchanged = parent.antigravityCaptureScope ?? {
          cwd: "/projects/original"
        };
        const unchangedDigest = antigravityCaptureScopeRewriteDigest(
          sourceRewrite,
          unchanged
        );
        await expect(
          repo.createConversationSourceSuccessorGeneration(actor, {
            ...input,
            sourceGenerationId: conversationSourceRewriteGenerationId(
              parent.sourceGenerationId,
              unchangedDigest
            ),
            sourceRewrite: {
              ...sourceRewrite,
              prefixDigest: unchangedDigest,
              antigravityCaptureScope: unchanged
            }
          })
        ).rejects.toMatchObject({
          code: "conversation_source_rewrite_invalid"
        });
        const nextDigest = digest("synthetic allowed successor bytes");
        const childSegment = await repo.appendConversationSourceSegment(actor, {
          artifactId: child.id,
          expectedProviderOffset: journalStartOffset,
          expectedProviderLine: sourceRewrite.liveStartLine,
          sourceEndOffset: journalStartOffset + 16,
          sourceEndLine: sourceRewrite.liveStartLine + 1,
          plaintextDigest: nextDigest,
          plaintextSize: 16,
          storedSize: 16,
          storageProvider: "test",
          storageKey: `test/${child.id}/successor`,
          currentSourceLength: journalStartOffset + 16,
          ...signedSegment({
            artifact: child,
            keys,
            segmentIndex: 0,
            sourceStartOffset: journalStartOffset,
            sourceStartLine: sourceRewrite.liveStartLine,
            sourceEndOffset: journalStartOffset + 16,
            sourceEndLine: sourceRewrite.liveStartLine + 1,
            plaintextDigest: nextDigest,
            previousContentDigest: null,
            priorGenerationClosure: {
              sourceGenerationId: parent.sourceGenerationId,
              contentDigest: parent.closureHash!,
              closedAt: parent.finalizedAt!
            }
          })
        });
        expect(childSegment.artifact).toMatchObject({
          providerCursorOffset: journalStartOffset + 16,
          antigravityCaptureScope:
            sourceRewrite.antigravityCaptureScope ??
            parent.antigravityCaptureScope,
          sourceFingerprint: parent.sourceFingerprint
        });
        expect(
          (await repo.getConversationSourceArtifact(actor, parent.id))
            ?.closureHash
        ).toBe(parent.closureHash);
        if (historicalOnly) {
          const outbox = await pool.query(
            `select artifact_id, operation_kind
               from conversation_source_replication_outbox
              where owner_user_id = $1
              order by operation_kind::text`,
            [owner.id]
          );
          expect(outbox.rows).toEqual(
            eligibleForSync
              ? [
                  { artifact_id: child.id, operation_kind: "registration" },
                  { artifact_id: child.id, operation_kind: "segment" }
                ]
              : []
          );
        }
      }
      await expect(
        repo.createConversationSourceSuccessorGeneration(actor, {
          ...input,
          sourceGenerationId: randomUUID()
        })
      ).rejects.toMatchObject({ code: "conversation_source_rewrite_invalid" });
      await expect(
        repo.createConversationSourceSuccessorGeneration(actor, {
          ...input,
          sourceRewrite: piResume
            ? {
                ...sourceRewrite,
                journalStartOffset: 257,
                liveStartOffset: 257,
                currentSourceLength: 257
              }
            : { ...sourceRewrite, liveStartOffset: 255 }
        })
      ).rejects.toMatchObject({
        code: antigravity
          ? "conversation_source_rewrite_invalid"
          : "conversation_source_successor_conflict"
      });
      await expect(
        repo.createConversationSourceSuccessorGeneration(
          { userId: randomUUID() },
          input
        )
      ).rejects.toMatchObject({ statusCode: 409 });
      if (piResume) {
        for (const rewrite of [
          {
            ...sourceRewrite,
            journalStartOffset: fixture.frontier,
            liveStartOffset: fixture.frontier
          },
          { ...sourceRewrite, journalStartLine: 2, liveStartLine: 2 },
          { ...sourceRewrite, journalStartOffset: 255 },
          { ...sourceRewrite, journalStartLine: 4 }
        ])
          await expect(
            repo.createConversationSourceSuccessorGeneration(actor, {
              ...input,
              sourceRewrite: rewrite
            })
          ).rejects.toMatchObject({
            code: "conversation_source_rewrite_invalid"
          });
      }
    }
  );

  it("creates, reads, and touches a hosted Personal source authorization", async () => {
    const repository = createMemorySourceRepository(pool);
    const owner = await repository.createUser({
      email: `source-download-${randomUUID()}@example.com`
    });
    const fixture = await createJournalFixture(repository, {
      ownerId: owner.id
    });
    await pool.query(
      `update conversation_source_artifacts
          set replica_role = 'hosted_personal'
        where owner_user_id = $1 and id = $2`,
      [owner.id, fixture.artifactId]
    );
    const challengeHash = digest(`challenge:${randomUUID()}`);
    await repository.createDeviceEnrollmentChallenge({
      challengeHash,
      upstreamBackendId: "source-download-test",
      deviceInstanceId: randomUUID(),
      requestedOperationFamilies: ["sync"],
      expiresAt: new Date(Date.now() + 60_000)
    });
    const credential = await repository.redeemDeviceEnrollmentChallenge(
      { userId: owner.id },
      {
        challengeHash,
        credentialKeyId: `source-download-${randomUUID()}`,
        verifierKind: "secret_hash",
        verifierHash: digest(`verifier:${randomUUID()}`)
      }
    );
    expect(credential).not.toBeNull();
    const capabilityHash = digest(`capability:${randomUUID()}`);
    const authorization =
      await repository.createConversationSourceDownloadAuthorization(
        { userId: owner.id },
        {
          deviceCredentialId: credential!.id,
          artifactId: fixture.artifactId,
          recipientKey: { targetDeploymentId: randomUUID() },
          capabilityHash,
          firstSegmentIndex: 0,
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString()
        }
      );

    await expect(
      repository.getConversationSourceDownloadAuthorization(
        { userId: owner.id },
        {
          deviceCredentialId: credential!.id,
          authorizationId: authorization.id,
          capabilityHash
        }
      )
    ).resolves.toMatchObject({
      id: authorization.id,
      artifactId: fixture.artifactId,
      firstSegmentIndex: 0,
      lastSegmentIndex: 0
    });
    await expect(
      repository.touchConversationSourceDownloadAuthorization(
        { userId: owner.id },
        authorization.id
      )
    ).resolves.toBe(true);
    await expect(
      repository.listConversationSourceSegmentsByIndex(
        { userId: owner.id },
        {
          artifactId: fixture.artifactId,
          afterSegmentIndex: -1,
          throughSegmentIndex: authorization.lastSegmentIndex,
          limit: 100
        }
      )
    ).resolves.toEqual([
      expect.objectContaining({
        artifactId: fixture.artifactId,
        segmentIndex: 0,
        plaintextDigest: fixture.segmentDigest
      })
    ]);

    const closedAt = new Date().toISOString();
    await repository.finalizeConversationSourceArtifact(
      { userId: owner.id },
      {
        artifactId: fixture.artifactId,
        signedClosure: signConversationSourceClosureManifest(
          {
            protocol: CONVERSATION_SOURCE_REPLICATION_PROTOCOL,
            sourceComponentSchemaVersion: 1,
            sourceComponentId: fixture.artifact.sourceComponentId,
            sourceComponentRole: fixture.artifact.sourceComponentRole,
            parentSourceComponentId: fixture.artifact.parentSourceComponentId,
            contentFraming: fixture.artifact.contentFraming,
            logicalSourceId: fixture.artifact.logicalSourceId,
            sourceGenerationId: fixture.artifact.sourceGenerationId,
            originKeyId: fixture.artifact.originKeyId,
            segmentCount: 1,
            endByteCursor: fixture.artifact.providerCursorOffset,
            endItemCursor: fixture.artifact.providerCursorLine,
            chainHeadDigest: fixture.segmentContentDigest,
            sourceRootDigest: calculateConversationSourceRootDigest([
              fixture.segmentContentDigest
            ]),
            sourceCreatedAt: fixture.artifact.sourceCreatedAt,
            closedAt,
            priorGenerationClosure: null
          },
          fixture.keys.privateKey
        )
      }
    );

    const finalizedCapabilityHash = digest(`sealed-capability:${randomUUID()}`);
    const finalizedAuthorization =
      await repository.createConversationSourceDownloadAuthorization(
        { userId: owner.id },
        {
          deviceCredentialId: credential!.id,
          artifactId: fixture.artifactId,
          recipientKey: { targetDeploymentId: randomUUID() },
          capabilityHash: finalizedCapabilityHash,
          firstSegmentIndex: 0,
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString()
        }
      );
    expect(finalizedAuthorization).toMatchObject({
      artifactId: fixture.artifactId,
      firstSegmentIndex: 0,
      lastSegmentIndex: 0
    });
    await expect(
      repository.getConversationSourceDownloadAuthorization(
        { userId: owner.id },
        {
          deviceCredentialId: credential!.id,
          authorizationId: finalizedAuthorization.id,
          capabilityHash: finalizedCapabilityHash
        }
      )
    ).resolves.toMatchObject({
      artifactId: fixture.artifactId,
      id: finalizedAuthorization.id
    });

    const successorKeys = generateConversationSourceReplicationOriginKeyPair();
    const successor =
      await repository.createConversationSourceSuccessorGeneration(
        { userId: owner.id },
        {
          parentArtifactId: fixture.artifactId,
          expectedParentClosureHash:
            (await repository.getConversationSourceArtifact(
              { userId: owner.id },
              fixture.artifactId
            ))!.closureHash!,
          sourceGenerationId: randomUUID(),
          originDeploymentId: randomUUID(),
          originDeviceId: randomUUID(),
          originKeyId: successorKeys.originKeyId,
          originPublicKey: successorKeys.publicKeyBase64url,
          sourceCreatedAt: new Date().toISOString(),
          storageProvider: "postgres",
          storagePrefix: `test/${randomUUID()}`
        }
      );
    const successorClosedAt = new Date().toISOString();
    const finalizedSuccessor =
      await repository.finalizeConversationSourceArtifact(
        { userId: owner.id },
        {
          artifactId: successor.artifact.id,
          signedClosure: signConversationSourceClosureManifest(
            {
              protocol: CONVERSATION_SOURCE_REPLICATION_PROTOCOL,
              sourceComponentSchemaVersion: 1,
              sourceComponentId: successor.artifact.sourceComponentId,
              sourceComponentRole: successor.artifact.sourceComponentRole,
              parentSourceComponentId:
                successor.artifact.parentSourceComponentId,
              contentFraming: successor.artifact.contentFraming,
              logicalSourceId: successor.artifact.logicalSourceId,
              sourceGenerationId: successor.artifact.sourceGenerationId,
              originKeyId: successor.artifact.originKeyId,
              segmentCount: 0,
              endByteCursor: successor.artifact.providerCursorOffset,
              endItemCursor: successor.artifact.providerCursorLine,
              chainHeadDigest: null,
              sourceRootDigest: calculateConversationSourceRootDigest([]),
              sourceCreatedAt: successor.artifact.sourceCreatedAt,
              closedAt: successorClosedAt,
              priorGenerationClosure: successor.artifact
                .priorGenerationClosure as ConversationSourcePriorGenerationClosure | null
            },
            successorKeys.privateKey
          )
        }
      );
    await pool.query(
      `update conversation_source_artifacts
          set replica_role = 'hosted_personal'
        where owner_user_id = $1 and id = $2`,
      [owner.id, finalizedSuccessor.artifact.id]
    );
    const emptyAuthorization =
      await repository.createConversationSourceDownloadAuthorization(
        { userId: owner.id },
        {
          deviceCredentialId: credential!.id,
          artifactId: finalizedSuccessor.artifact.id,
          recipientKey: { targetDeploymentId: randomUUID() },
          capabilityHash: digest(`empty-capability:${randomUUID()}`),
          firstSegmentIndex: 0,
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString()
        }
      );
    expect(emptyAuthorization).toMatchObject({
      artifactId: finalizedSuccessor.artifact.id,
      firstSegmentIndex: 0,
      lastSegmentIndex: -1
    });
  });

  it("atomically registers a Captured Session with its source artifact", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `journal-registration-${randomUUID()}@example.com`
    });
    const externalSessionId = `journal-${randomUUID()}`;
    const keys = generateConversationSourceReplicationOriginKeyPair();
    const session = {
      externalSessionId,
      sourceRuntime: "codex-cli" as const,
      captureMethod: "api" as const,
      cwd: `/projects/${externalSessionId}`,
      idempotencyKey: `journal-session:${externalSessionId}`,
      metadata: { sourceTransport: "transcript" }
    };
    const artifact = {
      ...sourceIdentity(keys),
      sourceKind: "codex",
      externalSessionId,
      sourceFingerprint: digest(`artifact:${externalSessionId}`),
      artifactFormat: "codex_rollout_jsonl",
      artifactFormatVersion: 1,
      journalStartOffset: 0,
      journalStartLine: 0,
      liveStartOffset: 128,
      liveStartLine: 2,
      currentSourceLength: 128,
      storageProvider: "test",
      storagePrefix: `artifact-${externalSessionId}`,
      redactedSourceLabel: "rollout.jsonl"
    };

    const registered =
      await repo.ensureConversationSourceArtifactForCapturedSession(
        { userId: owner.id },
        { session, artifact }
      );
    expect(registered.artifact.sessionId).toBe(registered.session.id);
    expect(registered.artifact).toMatchObject({
      sourceComponentId: "main",
      sourceComponentRole: "primary",
      parentSourceComponentId: null,
      contentFraming: "jsonl"
    });

    const auxiliaryKeys = generateConversationSourceReplicationOriginKeyPair();
    const auxiliary = await repo.ensureConversationSourceArtifact(
      { userId: owner.id },
      {
        ...artifact,
        sessionId: registered.session.id,
        sourceComponentId: "attachment.notes",
        sourceComponentRole: "auxiliary",
        parentSourceComponentId: "main",
        contentFraming: "immutable_blob",
        artifactFormat: "claude_attachment_blob",
        originKeyId: auxiliaryKeys.originKeyId,
        originPublicKey: auxiliaryKeys.publicKeyBase64url,
        storagePrefix: `${artifact.storagePrefix}-attachment`
      }
    );
    expect(auxiliary.sourceGenerationId).toBe(
      registered.artifact.sourceGenerationId
    );
    await expect(
      repo.getConversationSourceArtifactByIdentity(
        { userId: owner.id },
        {
          logicalSourceId: registered.artifact.logicalSourceId,
          sourceGenerationId: registered.artifact.sourceGenerationId,
          sourceComponentId: "attachment.notes"
        }
      )
    ).resolves.toMatchObject({ id: auxiliary.id });

    const invalidExternalSessionId = `invalid-${randomUUID()}`;
    await expect(
      repo.ensureConversationSourceArtifactForCapturedSession(
        { userId: owner.id },
        {
          session: {
            ...session,
            externalSessionId: invalidExternalSessionId,
            idempotencyKey: `journal-session:${invalidExternalSessionId}`
          },
          artifact: {
            ...artifact,
            externalSessionId: `mismatch-${randomUUID()}`
          }
        }
      )
    ).rejects.toThrow("Captured Session not found for source artifact");
    const rolledBack = await pool.query<{ count: string }>(
      `select count(*)::text as count
         from sessions
        where owner_user_id = $1 and external_session_id = $2`,
      [owner.id, invalidExternalSessionId]
    );
    expect(rolledBack.rows[0]?.count).toBe("0");
  });

  it("registers only owner-scoped journal artifacts on writable runs", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `historical-owner-${randomUUID()}@example.com`
    });
    const outsider = await repo.createUser({
      email: `historical-outsider-${randomUUID()}@example.com`
    });
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const run = await repo.createHistoricalImportRun({ userId: owner.id });

    await expect(
      repo.createHistoricalImportSource(
        { userId: outsider.id },
        {
          runId: run.id,
          artifactId: fixture.artifactId,
          aiClient: "codex"
        }
      )
    ).resolves.toBeNull();

    const source = await repo.createHistoricalImportSource(
      { userId: owner.id },
      {
        runId: run.id,
        artifactId: fixture.artifactId,
        aiClient: "codex",
        discoveredRecordCount: 2,
        detectedProject: {
          projectId: `/projects/${fixture.externalSessionId}`,
          name: "Historical Project",
          path: `/private/${fixture.externalSessionId}`
        }
      }
    );
    expect(source).toMatchObject({
      artifactId: fixture.artifactId,
      sessionId: fixture.sessionId,
      sourceSessionId: fixture.externalSessionId,
      registrationFrontierOffset: fixture.frontier,
      historicalCursorOffset: 0,
      providerCursorOffset: fixture.frontier,
      redactedSourceLabel: "rollout.jsonl"
    });
    expect(
      await repo.getHistoricalImportSourceByIdentity(
        { userId: owner.id },
        { artifactId: fixture.artifactId }
      )
    ).toMatchObject({ id: source!.id });

    const auxiliaryKeys = generateConversationSourceReplicationOriginKeyPair();
    const {
      id: persistedArtifactId,
      sourceModifiedAt,
      priorGenerationClosure,
      ...artifactWithoutId
    } = fixture.artifact;
    expect(persistedArtifactId).toBe(fixture.artifactId);
    const auxiliaryArtifact = await repo.ensureConversationSourceArtifact(
      { userId: owner.id },
      {
        ...artifactWithoutId,
        sourceModifiedAt: sourceModifiedAt ?? undefined,
        priorGenerationClosure: priorGenerationClosure ?? undefined,
        sourceComponentId: "subagent.researcher",
        sourceComponentRole: "auxiliary",
        parentSourceComponentId: "main",
        contentFraming: "jsonl",
        sourceFingerprint: digest(
          `artifact:${fixture.externalSessionId}:subagent.researcher`
        ),
        originKeyId: auxiliaryKeys.originKeyId,
        originPublicKey: auxiliaryKeys.publicKeyBase64url,
        storagePrefix: `${fixture.artifact.storagePrefix}-subagent-researcher`,
        redactedSourceLabel: "agent-researcher.jsonl"
      }
    );
    const auxiliarySource = await repo.createHistoricalImportSource(
      { userId: owner.id },
      {
        runId: run.id,
        artifactId: auxiliaryArtifact.id,
        aiClient: "codex"
      }
    );
    expect(
      await repo.getHistoricalImportSourceByIdentity(
        { userId: owner.id },
        { artifactId: auxiliaryArtifact.id }
      )
    ).toMatchObject({ id: auxiliarySource!.id });
    expect(
      await repo.getHistoricalImportSourceByIdentity(
        { userId: owner.id },
        { artifactId: fixture.artifactId }
      )
    ).toMatchObject({ id: source!.id });
    expect(
      await repo.getHistoricalImportSource({ userId: outsider.id }, source!.id)
    ).toBeNull();

    await repo.transitionHistoricalImportRun(
      { userId: owner.id },
      {
        runId: run.id,
        expectedState: "discovered",
        state: "failed",
        failureReason: "test.closed"
      }
    );
    const secondFixture = await createJournalFixture(repo, {
      ownerId: owner.id
    });
    expect(
      await repo.createHistoricalImportSource(
        { userId: owner.id },
        {
          runId: run.id,
          artifactId: secondFixture.artifactId,
          aiClient: "codex"
        }
      )
    ).toBeNull();
  });

  it("registers Pi journal artifacts for Pi historical sources", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `pi-historical-owner-${randomUUID()}@example.com`
    });
    const fixture = await createJournalFixture(repo, {
      ownerId: owner.id,
      aiClient: "pi"
    });
    const run = await repo.createHistoricalImportRun({ userId: owner.id });

    const source = await repo.createHistoricalImportSource(
      { userId: owner.id },
      {
        runId: run.id,
        artifactId: fixture.artifactId,
        aiClient: "pi",
        detectedProject: { path: "/projects/pi", cwd: "/projects/pi" }
      }
    );

    expect(source).toMatchObject({
      artifactId: fixture.artifactId,
      sourceSessionId: fixture.externalSessionId,
      registrationFrontierOffset: fixture.frontier,
      historicalCursorOffset: 0
    });
  });

  it("allows repeated content-addressed bytes at different source ranges", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `journal-repeated-segment-${randomUUID()}@example.com`
    });
    const externalSessionId = `journal-repeated-segment-${randomUUID()}`;
    const keys = generateConversationSourceReplicationOriginKeyPair();
    const session = await repo.createCapturedSession(
      { userId: owner.id },
      {
        externalSessionId,
        sourceRuntime: "codex-cli",
        captureMethod: "api",
        sourceKind: "codex",
        sourceAdapterVersion: "codex-transcript-v1",
        sourceFingerprint: digest(`source:${externalSessionId}`),
        idempotencyKey: `session:${externalSessionId}`,
        projectId: `/projects/${externalSessionId}`
      }
    );
    const artifact = await repo.ensureConversationSourceArtifact(
      { userId: owner.id },
      {
        sessionId: session.id,
        ...sourceIdentity(keys),
        sourceKind: "codex",
        externalSessionId,
        sourceFingerprint: digest(`artifact:${externalSessionId}`),
        artifactFormat: "codex_rollout_jsonl",
        artifactFormatVersion: 1,
        journalStartOffset: 0,
        journalStartLine: 0,
        liveStartOffset: 0,
        liveStartLine: 0,
        currentSourceLength: 64,
        storageProvider: "test",
        storagePrefix: `artifact-${externalSessionId}`,
        redactedSourceLabel: "rollout.jsonl"
      }
    );
    const plaintextDigest = digest("identical-valid-jsonl-segment");
    const storageKey = `test/${artifact.id}/${plaintextDigest}`;
    const firstProof = signedSegment({
      artifact,
      keys,
      segmentIndex: 0,
      sourceStartOffset: 0,
      sourceEndOffset: 32,
      sourceStartLine: 0,
      sourceEndLine: 1,
      plaintextDigest,
      previousContentDigest: null
    });

    const first = await repo.appendConversationSourceSegment(
      { userId: owner.id },
      {
        artifactId: artifact.id,
        expectedProviderOffset: 0,
        expectedProviderLine: 0,
        sourceEndOffset: 32,
        sourceEndLine: 1,
        plaintextDigest,
        plaintextSize: 32,
        storedSize: 32,
        storageKey,
        storageProvider: "test",
        currentSourceLength: 64,
        ...firstProof
      }
    );
    const secondProof = signedSegment({
      artifact,
      keys,
      segmentIndex: 1,
      sourceStartOffset: 32,
      sourceEndOffset: 64,
      sourceStartLine: 1,
      sourceEndLine: 2,
      plaintextDigest,
      previousContentDigest: first.segment.contentDigest
    });
    const second = await repo.appendConversationSourceSegment(
      { userId: owner.id },
      {
        artifactId: artifact.id,
        expectedProviderOffset: 32,
        expectedProviderLine: 1,
        sourceEndOffset: 64,
        sourceEndLine: 2,
        plaintextDigest,
        plaintextSize: 32,
        storedSize: 32,
        storageKey,
        storageProvider: "test",
        currentSourceLength: 64,
        ...secondProof
      }
    );

    expect(first.segment.storageKey).toBe(storageKey);
    expect(second.segment.storageKey).toBe(storageKey);
    expect(second.segment.segmentIndex).toBe(first.segment.segmentIndex + 1);
  });

  it("claims a newly appended segment for an enabled Personal replica", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `source-replication-claim-${randomUUID()}@example.com`
    });
    const targetUpstreamId = `up_${randomUUID().replaceAll("-", "")}`;
    await repo.upsertPersonalSourceReplicationPolicy(
      { userId: owner.id },
      {
        enabled: true,
        targetUpstreamId,
        mode: "hosted_personal",
        effectiveFrom: "2026-06-01T00:00:00.000Z"
      }
    );
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });

    await expect(
      repo.listConversationSourceReplicationActors({
        direction: "upload",
        limit: 25
      })
    ).resolves.toContainEqual({ userId: owner.id });
    const claims = await repo.claimConversationSourceReplicationOutbox(
      { userId: owner.id },
      {
        workerId: "source-replication-claim-test",
        leaseMs: 180_000,
        limit: 8
      }
    );
    expect(claims).toMatchObject([
      {
        ownerUserId: owner.id,
        artifactId: fixture.artifactId,
        operationKind: "registration",
        targetUpstreamId,
        mode: "hosted_personal",
        state: "in_flight",
        attempts: 1,
        artifact: {
          id: fixture.artifactId,
          replicaRole: "origin_local"
        },
        segment: null
      }
    ]);
    await repo.completeConversationSourceReplicationOutbox(
      { userId: owner.id },
      {
        outboxId: claims[0]!.id,
        leaseToken: claims[0]!.leaseToken!
      }
    );
    const segmentClaims = await repo.claimConversationSourceReplicationOutbox(
      { userId: owner.id },
      {
        workerId: "source-replication-claim-test",
        leaseMs: 180_000,
        limit: 8
      }
    );
    expect(segmentClaims).toMatchObject([
      {
        operationKind: "segment",
        segment: {
          segmentIndex: fixture.segmentIndex
        }
      }
    ]);
    await expect(
      repo.failConversationSourceReplicationOutbox(
        { userId: owner.id },
        {
          outboxId: segmentClaims[0]!.id,
          leaseToken: segmentClaims[0]!.leaseToken!,
          errorCode: "SourceReplicationGapError",
          retryAt: new Date(Date.now() + 60_000).toISOString()
        }
      )
    ).resolves.toMatchObject({
      state: "failed",
      lastErrorCode: "SourceReplicationGapError"
    });
  });

  it("publishes a finalized peer source for execution transfer without a Personal sync policy", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `source-transfer-publish-${randomUUID()}@example.com`
    });
    const targetUpstreamId = `up_${randomUUID().replaceAll("-", "")}`;
    await repo.upsertPersonalSourceReplicationPolicy(
      { userId: owner.id },
      {
        enabled: true,
        targetUpstreamId,
        mode: "hosted_personal",
        effectiveFrom: "2026-06-01T00:00:00.000Z"
      }
    );
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    await repo.finalizeConversationSourceArtifact(
      { userId: owner.id },
      {
        artifactId: fixture.artifactId,
        signedClosure: signConversationSourceClosureManifest(
          {
            protocol: CONVERSATION_SOURCE_REPLICATION_PROTOCOL,
            sourceComponentSchemaVersion: 1,
            sourceComponentId: fixture.artifact.sourceComponentId,
            sourceComponentRole: fixture.artifact.sourceComponentRole,
            parentSourceComponentId: fixture.artifact.parentSourceComponentId,
            contentFraming: fixture.artifact.contentFraming,
            logicalSourceId: fixture.artifact.logicalSourceId,
            sourceGenerationId: fixture.artifact.sourceGenerationId,
            originKeyId: fixture.artifact.originKeyId,
            segmentCount: 1,
            endByteCursor: fixture.artifact.providerCursorOffset,
            endItemCursor: fixture.artifact.providerCursorLine,
            chainHeadDigest: fixture.segmentContentDigest,
            sourceRootDigest: calculateConversationSourceRootDigest([
              fixture.segmentContentDigest
            ]),
            sourceCreatedAt: fixture.artifact.sourceCreatedAt,
            closedAt: new Date().toISOString(),
            priorGenerationClosure: null
          },
          fixture.keys.privateKey
        )
      }
    );
    await repo.upsertPersonalSourceReplicationPolicy(
      { userId: owner.id },
      { enabled: false, mode: "hosted_personal" }
    );
    await pool.query(
      `update conversation_source_artifacts
          set replica_role = 'peer_personal'
        where owner_user_id = $1 and id = $2`,
      [owner.id, fixture.artifactId]
    );

    await expect(
      repo.enqueueConversationSourceArtifactReplication(
        { userId: owner.id },
        {
          artifactId: fixture.artifactId,
          targetUpstreamId,
          mode: "hosted_personal"
        }
      )
    ).resolves.toBe(3);
    await expect(
      repo.enqueueConversationSourceArtifactReplication(
        { userId: owner.id },
        {
          artifactId: fixture.artifactId,
          targetUpstreamId,
          mode: "hosted_personal"
        }
      )
    ).resolves.toBe(3);
    await expect(
      repo.listConversationSourceReplicationActors({
        direction: "upload",
        limit: 25
      })
    ).resolves.toContainEqual({ userId: owner.id });

    const claims = await repo.claimConversationSourceReplicationOutbox(
      { userId: owner.id },
      {
        workerId: "source-transfer-publish-test",
        leaseMs: 180_000,
        limit: 8
      }
    );
    expect(claims).toMatchObject([
      {
        operationKind: "registration",
        authorizationBasis: "execution_transfer",
        state: "in_flight",
        artifact: {
          id: fixture.artifactId,
          replicaRole: "peer_personal"
        }
      }
    ]);
    await repo.completeConversationSourceReplicationOutbox(
      { userId: owner.id },
      {
        outboxId: claims[0]!.id,
        leaseToken: claims[0]!.leaseToken!
      }
    );
    const segmentClaims = await repo.claimConversationSourceReplicationOutbox(
      { userId: owner.id },
      {
        workerId: "source-transfer-publish-test",
        leaseMs: 180_000,
        limit: 8
      }
    );
    expect(segmentClaims).toMatchObject([
      {
        operationKind: "segment",
        authorizationBasis: "execution_transfer",
        state: "in_flight",
        artifact: {
          id: fixture.artifactId,
          replicaRole: "peer_personal"
        }
      }
    ]);
    await repo.completeConversationSourceReplicationOutbox(
      { userId: owner.id },
      {
        outboxId: segmentClaims[0]!.id,
        leaseToken: segmentClaims[0]!.leaseToken!
      }
    );
    const closureClaims = await repo.claimConversationSourceReplicationOutbox(
      { userId: owner.id },
      {
        workerId: "source-transfer-publish-test",
        leaseMs: 180_000,
        limit: 8
      }
    );
    expect(closureClaims).toMatchObject([
      {
        operationKind: "closure",
        authorizationBasis: "execution_transfer",
        state: "in_flight",
        artifact: {
          id: fixture.artifactId,
          replicaRole: "peer_personal"
        }
      }
    ]);
    await expect(
      pool.query<{ count: string }>(
        `select count(*)::text as count
           from conversation_source_replication_outbox
          where owner_user_id = $1
            and artifact_id = $2
            and target_upstream_id = $3`,
        [owner.id, fixture.artifactId, targetUpstreamId]
      )
    ).resolves.toMatchObject({ rows: [{ count: "3" }] });
  });

  it("publishes an active successor registration before any source payload", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `source-transfer-registration-${randomUUID()}@example.com`
    });
    const targetUpstreamId = `up_${randomUUID().replaceAll("-", "")}`;
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });

    await expect(
      repo.enqueueConversationSourceGenerationRegistration(
        { userId: owner.id },
        {
          artifactId: fixture.artifactId,
          targetUpstreamId,
          mode: "hosted_personal"
        }
      )
    ).resolves.toBe(true);
    await expect(
      repo.enqueueConversationSourceGenerationRegistration(
        { userId: owner.id },
        {
          artifactId: fixture.artifactId,
          targetUpstreamId,
          mode: "hosted_personal"
        }
      )
    ).resolves.toBe(true);

    const claims = await repo.claimConversationSourceReplicationOutbox(
      { userId: owner.id },
      {
        workerId: "source-transfer-registration-test",
        leaseMs: 180_000,
        limit: 8
      }
    );
    expect(claims).toMatchObject([
      {
        operationKind: "registration",
        segment: null,
        authorizationBasis: "execution_transfer",
        state: "in_flight",
        targetUpstreamId,
        artifact: {
          id: fixture.artifactId,
          lifecycle: "active",
          replicaRole: "origin_local"
        }
      }
    ]);
    await expect(
      pool.query<{ count: string }>(
        `select count(*)::text as count
           from conversation_source_replication_outbox
          where owner_user_id = $1
            and artifact_id = $2
            and target_upstream_id = $3
            and operation_kind = 'registration'`,
        [owner.id, fixture.artifactId, targetUpstreamId]
      )
    ).resolves.toMatchObject({ rows: [{ count: "1" }] });
  });

  it("does not enqueue a source created before future-session sync consent", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `source-replication-future-only-${randomUUID()}@example.com`
    });
    await repo.upsertPersonalSourceReplicationPolicy(
      { userId: owner.id },
      {
        enabled: true,
        targetUpstreamId: `up_${randomUUID().replaceAll("-", "")}`,
        mode: "hosted_personal",
        effectiveFrom: "2026-07-02T00:00:00.000Z"
      }
    );

    await createJournalFixture(repo, { ownerId: owner.id });

    await expect(
      repo.listConversationSourceReplicationActors({
        direction: "upload",
        limit: 25
      })
    ).resolves.not.toContainEqual({ userId: owner.id });
  });

  it("keeps old agent output together across import batches and seals the last response at the saved frontier", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `seal-${randomUUID()}@example.com`
    });
    const actor = { userId: owner.id };
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const run = await repo.createHistoricalImportRun(actor);
    const source = await repo.createHistoricalImportSource(actor, {
      runId: run.id,
      artifactId: fixture.artifactId,
      aiClient: "codex"
    });
    for (const [expectedState, state] of [
      ["discovered", "eligible"],
      ["eligible", "queued"]
    ] as const) {
      await repo.transitionHistoricalImportRun(actor, {
        runId: run.id,
        expectedState,
        state
      });
      await repo.transitionHistoricalImportSource(actor, {
        sourceId: source!.id,
        expectedState,
        state
      });
    }
    const append = async (
      start: number,
      end: number,
      line: number,
      message: string
    ) => {
      const item = sourceItem({
        externalSessionId: fixture.externalSessionId,
        byteOffset: start,
        rawText: message
      });
      await repo.ingestHistoricalImportBatch(actor, {
        sourceId: source!.id,
        expectedSourceOffset: start,
        sourceOffset: end,
        sourceLine: line,
        segmentIndex: fixture.segmentIndex,
        lastVerifiedDigest: fixture.segmentDigest,
        items: [
          {
            ...item,
            sourceLineNumber: line,
            sourceSequence: line,
            sourceEventType: "agent_message",
            rawJson: {
              type: "event_msg",
              payload: { type: "agent_message", message }
            },
            metadata: {
              ...item.metadata,
              transcriptType: "agent_message",
              transcriptItemDiscriminator: "primary:codex_transcript_agent"
            }
          }
        ]
      });
    };
    const project = () =>
      repo.projectPendingConversationItems(actor, {
        workClass: "historical_import_backfill",
        maxRuntimeMs: 15000
      });
    await append(0, 64, 1, "I found the print setting.");
    const partial = await project();
    expect(partial.memoryEventsCreated).toBe(0);
    expect(partial.rawItemsWaitingForAgentSeal).toBe(1);
    expect(partial.nextAgentSealAtMs).toBeUndefined();
    await append(64, fixture.frontier, 2, "Use printMode in printer.ts.");
    const result = await project();
    expect(result.rawItemsProjected).toBe(2);
    expect(result.memoryEventsCreated).toBe(1);
    const links = await pool.query<{ raw_text: string }>(
      `select ci.raw_text from memory_event_sources link
       join conversation_items ci on ci.id = link.conversation_item_id
       where link.memory_event_id = $1 order by link.source_order`,
      [result.memoryEventIds[0]]
    );
    expect(links.rows.map((row) => row.raw_text)).toEqual([
      "I found the print setting.",
      "Use printMode in printer.ts."
    ]);
  });

  it("advances canonical historical ingestion and source counters atomically", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `historical-batch-${randomUUID()}@example.com`
    });
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const run = await repo.createHistoricalImportRun({ userId: owner.id });
    const source = await repo.createHistoricalImportSource(
      { userId: owner.id },
      {
        runId: run.id,
        artifactId: fixture.artifactId,
        aiClient: "codex",
        discoveredRecordCount: 2,
        detectedProject: {
          projectId: `/projects/${fixture.externalSessionId}`,
          name: "Historical Project"
        }
      }
    );
    await repo.transitionHistoricalImportRun(
      { userId: owner.id },
      { runId: run.id, expectedState: "discovered", state: "eligible" }
    );
    await repo.transitionHistoricalImportRun(
      { userId: owner.id },
      { runId: run.id, expectedState: "eligible", state: "queued" }
    );
    await repo.transitionHistoricalImportSource(
      { userId: owner.id },
      {
        sourceId: source!.id,
        expectedState: "discovered",
        state: "eligible"
      }
    );
    await repo.transitionHistoricalImportSource(
      { userId: owner.id },
      {
        sourceId: source!.id,
        expectedState: "eligible",
        state: "queued"
      }
    );

    const batch = {
      sourceId: source!.id,
      expectedSourceOffset: 0,
      sourceOffset: fixture.frontier,
      sourceLine: 2,
      segmentIndex: fixture.segmentIndex,
      lastVerifiedDigest: fixture.segmentDigest,
      items: [
        sourceItem({
          externalSessionId: fixture.externalSessionId,
          byteOffset: 64
        })
      ]
    };
    const result = await repo.ingestHistoricalImportBatch(
      { userId: owner.id },
      batch
    );
    expect(result.replayed).toBe(false);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.sessionId).toBe(fixture.sessionId);
    await expect(
      repo.ingestHistoricalImportBatchReceipt({ userId: owner.id }, batch)
    ).resolves.toEqual({ itemCount: 0, replayed: true });
    expect(result.source).toMatchObject({
      state: "importing",
      historicalCursorOffset: fixture.frontier,
      importedRecordCount: 1,
      rawIngested: true
    });
    const runDetail = await repo.getHistoricalImportRun(
      { userId: owner.id },
      run.id
    );
    expect(runDetail).toMatchObject({
      sourceCount: 1,
      discoveredRecordCount: 2,
      importedRecordCount: 1,
      scannedByteCount: fixture.frontier
    });
  });

  it.each([false, true])(
    "resumes recorded progress after narrowing (legacy interruption=%s)",
    async (interrupted) => {
      const repo = createMemorySourceRepository(pool);
      const owner = await repo.createUser({
        email: `range-shrink-${randomUUID()}@example.com`
      });
      const actor = { userId: owner.id };
      const fixture = await createJournalFixture(repo, { ownerId: owner.id });
      const run = await repo.createHistoricalImportRun(actor);
      const source = (await repo.createHistoricalImportSource(actor, {
        runId: run.id,
        artifactId: fixture.artifactId,
        aiClient: "codex"
      }))!;
      for (const [expectedState, state] of [
        ["discovered", "eligible"],
        ["eligible", "queued"],
        ["queued", "importing"]
      ] as const) {
        await repo.transitionHistoricalImportRun(actor, {
          runId: run.id,
          expectedState,
          state
        });
        await repo.transitionHistoricalImportSource(actor, {
          sourceId: source.id,
          expectedState,
          state
        });
      }
      await repo.ingestHistoricalImportBatch(actor, {
        sourceId: source.id,
        expectedSourceOffset: 0,
        sourceOffset: 96,
        sourceLine: 1,
        segmentIndex: fixture.segmentIndex,
        lastVerifiedDigest: fixture.segmentDigest,
        items: [
          sourceItem({
            externalSessionId: fixture.externalSessionId,
            byteOffset: 64
          })
        ]
      });
      if (interrupted) {
        await repo.transitionHistoricalImportSource(actor, {
          sourceId: source.id,
          expectedState: "importing",
          state: "failed",
          failureReason: HISTORICAL_RANGE_EXCLUDED
        });
      } else {
        const otherFixture = await createJournalFixture(repo, {
          ownerId: owner.id
        });
        const otherRun = await repo.createHistoricalImportRun(actor);
        const otherSource = (await repo.createHistoricalImportSource(actor, {
          runId: otherRun.id,
          artifactId: otherFixture.artifactId,
          aiClient: "codex"
        }))!;
        const excluded = {
          aiClient: "codex",
          candidateIds: [
            fixture.externalSessionId,
            otherFixture.externalSessionId
          ]
        };
        await repo.settleExcludedHistoricalSources(
          { userId: randomUUID() },
          excluded
        );
        await expect(
          repo.getHistoricalImportSource(actor, source.id)
        ).resolves.toMatchObject({ state: "importing" });
        await repo.settleExcludedHistoricalSources(actor, excluded);
        await repo.settleExcludedHistoricalSources(actor, excluded);
        await expect(
          repo.getHistoricalImportSource(actor, otherSource.id)
        ).resolves.toMatchObject({
          state: "skipped",
          failureReason: HISTORICAL_RANGE_EXCLUDED
        });
        await expect(
          repo.transitionHistoricalImportRun(actor, {
            runId: run.id,
            expectedState: "importing",
            state: "completed"
          })
        ).resolves.toMatchObject({ state: "completed", skippedSourceCount: 1 });
      }
      const resumedState = interrupted ? "queued" : "eligible";
      await expect(
        repo.transitionHistoricalImportSource(actor, {
          sourceId: source.id,
          expectedState: interrupted ? "failed" : "skipped",
          state: resumedState
        })
      ).resolves.toMatchObject({
        state: resumedState,
        historicalCursorOffset: 96,
        rawIngestedRecordCount: 1
      });
      await expect(
        repo.getHistoricalImportRun(actor, run.id)
      ).resolves.toMatchObject({
        state: "importing",
        completedAt: null,
        skippedSourceCount: 0
      });
    }
  );

  it("stores an item larger than an uploaded batch may carry", async () => {
    // A journal range batch is built by the API from the stored journal, so
    // its items are bounded by the journal segment and not by the upload
    // limits. The batch write itself must not add a smaller bound.
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `historical-large-item-${randomUUID()}@example.com`
    });
    const actor = { userId: owner.id };
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const run = await repo.createHistoricalImportRun(actor);
    const source = await repo.createHistoricalImportSource(actor, {
      runId: run.id,
      artifactId: fixture.artifactId,
      aiClient: "codex",
      detectedProject: { projectId: `/projects/${fixture.externalSessionId}` }
    });
    for (const [expectedState, state] of [
      ["discovered", "eligible"],
      ["eligible", "queued"]
    ] as const) {
      await repo.transitionHistoricalImportRun(actor, {
        runId: run.id,
        expectedState,
        state
      });
      await repo.transitionHistoricalImportSource(actor, {
        sourceId: source!.id,
        expectedState,
        state
      });
    }
    // Ordinary words: the tokenizer is quadratic on one repeated character,
    // which would test the tokenizer and not the import.
    const largeText = Array.from(
      { length: 600_000 },
      (_, index) => `word${index % 977}`
    )
      .join(" ")
      .slice(0, 4_100_000);
    expect(largeText).toHaveLength(4_100_000);

    const result = await repo.ingestHistoricalImportBatch(actor, {
      sourceId: source!.id,
      expectedSourceOffset: 0,
      sourceOffset: fixture.frontier,
      sourceLine: 2,
      segmentIndex: fixture.segmentIndex,
      lastVerifiedDigest: fixture.segmentDigest,
      items: [
        sourceItem({
          externalSessionId: fixture.externalSessionId,
          rawText: largeText
        })
      ]
    });

    expect(result.source).toMatchObject({
      historicalCursorOffset: fixture.frontier,
      importedRecordCount: 1
    });
    const stored = await pool.query<{
      text_length: number;
      json_length: number;
    }>(
      `select length(raw_text)::int as text_length,
              length(raw_json -> 'payload' ->> 'message')::int as json_length
         from conversation_items
        where id = $1`,
      [result.items[0]!.id]
    );
    expect(stored.rows[0]).toEqual({
      text_length: 4_100_000,
      json_length: 4_100_000
    });

    // Projection takes the item as it takes any other.
    await repo.projectPendingConversationItems(actor, { limit: 10 });
    const projected = await pool.query<{ projection_status: string }>(
      "select projection_status from conversation_items where id = $1",
      [result.items[0]!.id]
    );
    expect(projected.rows[0]?.projection_status).toBe("projected");
  });

  it("reports historical pending cost and a capacity-derived ETA range", async () => {
    const repo = createMemorySourceRepository(pool);
    const capacity = createEmbeddingCapacityRepository(pool);
    const owner = await repo.createUser({
      email: `historical-eta-${randomUUID()}@example.com`
    });
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const run = await repo.createHistoricalImportRun({ userId: owner.id });
    const source = await repo.createHistoricalImportSource(
      { userId: owner.id },
      { runId: run.id, artifactId: fixture.artifactId, aiClient: "codex" }
    );
    await repo.transitionHistoricalImportRun(
      { userId: owner.id },
      { runId: run.id, expectedState: "discovered", state: "eligible" }
    );
    await repo.transitionHistoricalImportRun(
      { userId: owner.id },
      { runId: run.id, expectedState: "eligible", state: "queued" }
    );
    await repo.transitionHistoricalImportSource(
      { userId: owner.id },
      {
        sourceId: source!.id,
        expectedState: "discovered",
        state: "eligible"
      }
    );
    await repo.transitionHistoricalImportSource(
      { userId: owner.id },
      { sourceId: source!.id, expectedState: "eligible", state: "queued" }
    );
    const profileKey = createHash("sha256").update(randomUUID()).digest("hex");
    const capacityProfile: EmbeddingCapacityProfileInput = {
      poolKey: "test-pool",
      profileKey,
      profileVersion: "koed-embedding-capacity-v1",
      capacityContractRevision: "embedding-capacity-v1",
      state: "usable",
      calibrationMode: "refined",
      modelKey: "qwen3-0.6b",
      modelArtifactHash: "a".repeat(64),
      embeddingDimensions: 1024,
      tokenizer: "qwen3",
      inputTransform: "query-document-v1",
      pooling: "last-token",
      normalization: "l2",
      runtimeKind: "llama-server",
      runtimeVersion: "test",
      backendClass: "cpu",
      hardwareFingerprint: "b".repeat(64),
      settingsFingerprint: "c".repeat(64),
      runtimeSettings: {},
      sampleMeasurements: [],
      testedConcurrency: 1,
      sampleCount: 1,
      measuredTokenCount: 1_000,
      durationMs: 1_000,
      measuredTokensPerSecond: 1_000,
      p50LatencyMs: 100,
      p95LatencyMs: 100
    };
    await capacity.invalidateProfilesExcept(
      "test-pool",
      profileKey,
      "test_identity"
    );
    await capacity.replaceActiveProfile(capacityProfile, "test_replaced");
    const incompatibleProfileKey = createHash("sha256")
      .update(randomUUID())
      .digest("hex");
    await capacity.replaceActiveProfile(
      {
        ...capacityProfile,
        poolKey: "incompatible-pool",
        profileKey: incompatibleProfileKey,
        modelKey: "incompatible-model",
        embeddingDimensions: 384,
        measuredTokensPerSecond: 1_000_000
      },
      "incompatible_test_profile"
    );

    const imported = await repo.ingestHistoricalImportBatch(
      { userId: owner.id },
      {
        sourceId: source!.id,
        expectedSourceOffset: 0,
        sourceOffset: fixture.frontier,
        sourceLine: 3,
        segmentIndex: fixture.segmentIndex,
        lastVerifiedDigest: fixture.segmentDigest,
        items: [
          sourceItem({
            externalSessionId: fixture.externalSessionId,
            rawText: "Embedded historical event",
            byteOffset: 64
          }),
          sourceItem({
            externalSessionId: fixture.externalSessionId,
            rawText: "Pending historical event ".repeat(500),
            byteOffset: 96
          })
        ]
      }
    );
    expect(imported.items).toHaveLength(2);
    const itemRows = await pool.query<{ id: string }>(
      `select item.id
         from conversation_items item
         join conversation_item_observations observation
           on observation.conversation_item_id = item.id
        where item.session_id = $1
          and observation.source_transport = 'historical_import'
        order by item.created_at asc, item.id asc`,
      [fixture.sessionId]
    );
    expect(itemRows.rows).toHaveLength(2);
    const embeddedEvent = await repo.createMemoryEvent(
      { userId: owner.id },
      {
        sessionId: fixture.sessionId,
        projectId: "historical-capacity",
        actor: "user",
        eventType: "captured",
        rawEventType: "user_turn",
        visibility: "personal",
        content: "Embedded historical event",
        sourceEventTime: "2026-01-01T00:00:00.000Z",
        sourceHash: digest(`historical-event:${fixture.externalSessionId}:1`),
        metadata: { rawConversationItemId: itemRows.rows[0]!.id }
      }
    );
    const pendingEvent = await repo.createMemoryEvent(
      { userId: owner.id },
      {
        sessionId: fixture.sessionId,
        projectId: "historical-capacity",
        actor: "user",
        eventType: "captured",
        rawEventType: "user_turn",
        visibility: "personal",
        content: "Pending historical event ".repeat(500),
        sourceEventTime: "2026-01-02T00:00:00.000Z",
        sourceHash: digest(`historical-event:${fixture.externalSessionId}:2`),
        metadata: { rawConversationItemId: itemRows.rows[1]!.id }
      }
    );
    const embeddable = await repo.getEmbeddableSource(
      "memory_event",
      embeddedEvent.id
    );
    expect(embeddable).not.toBeNull();
    await repo.replaceSourceEmbeddings({
      source: embeddable!,
      model: "qwen3-0.6b",
      dimensions: 1024,
      version: "qwen3-0.6b",
      modelArtifactHash: "a".repeat(64),
      tokenizer: "qwen3-embedding-0.6b-gguf",
      inputTransform: "qwen3-retrieval-document-v1",
      pooling: "last",
      normalization: "l2",
      chunks: [
        {
          vector: Array<number>(1024).fill(0.01),
          chunkIndex: 0,
          chunkCount: 1,
          inputTokenCount: 3_750,
          sourceText: "Embedded historical event"
        }
      ]
    });
    if (embeddedEvent.tokenCount == null || pendingEvent.tokenCount == null) {
      throw new Error("Expected historical Memory Event token estimates");
    }
    const eligibleEstimatedTokens =
      embeddedEvent.tokenCount + pendingEvent.tokenCount;
    const pendingEstimatedTokens = pendingEvent.tokenCount;

    const initialStatus = await repo.getHistoricalImportSource(
      { userId: owner.id },
      source!.id
    );
    const baselineQueueAhead =
      initialStatus?.embeddingQueueAheadEstimatedTokenCount ?? 0;
    expect(initialStatus).toMatchObject({
      embeddingEligibleEstimatedTokenCount: eligibleEstimatedTokens,
      embeddedMeasuredTokenCount: 3_750,
      pendingEmbeddingEstimatedTokenCount: pendingEstimatedTokens,
      embeddingQueueAheadEstimatedTokenCount: baselineQueueAhead,
      embeddingEtaLowerSeconds: Math.ceil(
        (pendingEstimatedTokens + baselineQueueAhead) / 1_000
      ),
      embeddingEtaUpperSeconds: Math.ceil(
        (pendingEstimatedTokens + baselineQueueAhead) / (1_000 * 0.6)
      ),
      embeddingEtaConfidence: "medium"
    });

    const liveFixture = await createJournalFixture(repo, {
      ownerId: owner.id
    });
    const liveEvent = await repo.createMemoryEvent(
      { userId: owner.id },
      {
        sessionId: liveFixture.sessionId,
        projectId: "live-capacity",
        actor: "user",
        eventType: "captured",
        rawEventType: "user_turn",
        visibility: "personal",
        content: "Higher priority live event ".repeat(100),
        sourceHash: digest(`live-event:${liveFixture.externalSessionId}`),
        metadata: {}
      }
    );
    if (liveEvent.tokenCount == null) {
      throw new Error("Expected live Memory Event token estimate");
    }
    const liveEventTokenCount = liveEvent.tokenCount;
    const queuedStatus = await repo.getHistoricalImportSource(
      { userId: owner.id },
      source!.id
    );
    expect(queuedStatus?.embeddingQueueAheadEstimatedTokenCount).toBe(
      baselineQueueAhead + liveEventTokenCount
    );
    expect(queuedStatus?.embeddingEtaLowerSeconds).toBe(
      Math.ceil(
        (pendingEstimatedTokens + baselineQueueAhead + liveEventTokenCount) /
          1_000
      )
    );

    const liveEmbeddable = await repo.getEmbeddableSource(
      "memory_event",
      liveEvent.id
    );
    await repo.replaceSourceEmbeddings({
      source: liveEmbeddable!,
      model: "qwen3-0.6b",
      dimensions: 1024,
      version: "qwen3-0.6b",
      modelArtifactHash: "a".repeat(64),
      tokenizer: "qwen3-embedding-0.6b-gguf",
      inputTransform: "qwen3-retrieval-document-v1",
      pooling: "last",
      normalization: "l2",
      chunks: [
        {
          vector: Array<number>(1024).fill(0.01),
          chunkIndex: 0,
          chunkCount: 1,
          inputTokenCount: liveEventTokenCount,
          sourceText: "Higher priority live event"
        }
      ]
    });
    await expect(
      repo.getHistoricalImportSource({ userId: owner.id }, source!.id)
    ).resolves.toMatchObject({
      embeddingQueueAheadEstimatedTokenCount: baselineQueueAhead,
      embeddingEtaLowerSeconds: Math.ceil(
        (pendingEstimatedTokens + baselineQueueAhead) / 1_000
      )
    });

    const setCoverage = (chunks: number, hash: string) =>
      pool.query(
        `update memory_embeddings set source_chunk_count = $2, source_hash = $3
          where memory_event_id = $1 and invalidated_at is null`,
        [liveEvent.id, chunks, hash]
      );
    const currentHash = digest(`live-event:${liveFixture.externalSessionId}`);
    await setCoverage(2, currentHash);
    await expect(
      repo.getHistoricalImportSource({ userId: owner.id }, source!.id)
    ).resolves.toMatchObject({
      embeddingQueueAheadEstimatedTokenCount:
        baselineQueueAhead + liveEventTokenCount
    });
    await setCoverage(1, digest("previous revision"));
    await expect(
      repo.getHistoricalImportSource({ userId: owner.id }, source!.id)
    ).resolves.toMatchObject({
      embeddingQueueAheadEstimatedTokenCount:
        baselineQueueAhead + liveEventTokenCount
    });
    await setCoverage(1, currentHash);

    await pool.query(
      "delete from embedding_capacity_profiles where profile_key = $1",
      [profileKey]
    );
    await expect(
      repo.getHistoricalImportSource({ userId: owner.id }, source!.id)
    ).resolves.toMatchObject({
      embeddingQueueAheadEstimatedTokenCount: baselineQueueAhead,
      embeddingEtaConfidence: "conservative"
    });

    const futureLiveEvent = await repo.createMemoryEvent(
      { userId: owner.id },
      {
        sessionId: fixture.sessionId,
        projectId: "historical-capacity",
        actor: "user",
        eventType: "captured",
        rawEventType: "user_turn",
        visibility: "personal",
        content: "Later live event in the same captured session",
        sourceEventTime: "2099-01-01T00:00:00.000Z",
        sourceHash: digest(`future-live:${fixture.externalSessionId}`),
        metadata: {}
      }
    );
    const futureLiveEmbeddable = await repo.getEmbeddableSource(
      "memory_event",
      futureLiveEvent.id
    );
    await repo.replaceSourceEmbeddings({
      source: futureLiveEmbeddable!,
      model: "qwen3-0.6b",
      dimensions: 1024,
      version: "qwen3-0.6b",
      modelArtifactHash: "a".repeat(64),
      tokenizer: "qwen3-embedding-0.6b-gguf",
      inputTransform: "qwen3-retrieval-document-v1",
      pooling: "last",
      normalization: "l2",
      chunks: [
        {
          vector: Array<number>(1024).fill(0.01),
          chunkIndex: 0,
          chunkCount: 1,
          inputTokenCount: 9,
          sourceText: "Later live event in the same captured session"
        }
      ]
    });
    await expect(
      repo.getHistoricalImportSource({ userId: owner.id }, source!.id)
    ).resolves.toMatchObject({
      oldestEmbeddedSourceTime: "2026-01-01T00:00:00.000Z",
      newestEmbeddedSourceTime: "2026-01-01T00:00:00.000Z"
    });

    const pendingEmbeddable = await repo.getEmbeddableSource(
      "memory_event",
      pendingEvent.id
    );
    await repo.replaceSourceEmbeddings({
      source: pendingEmbeddable!,
      model: "qwen3-0.6b",
      dimensions: 1024,
      version: "qwen3-0.6b",
      modelArtifactHash: "a".repeat(64),
      tokenizer: "qwen3-embedding-0.6b-gguf",
      inputTransform: "qwen3-retrieval-document-v1",
      pooling: "last",
      normalization: "l2",
      chunks: [
        {
          vector: Array<number>(1024).fill(0.01),
          chunkIndex: 0,
          chunkCount: 1,
          inputTokenCount: pendingEstimatedTokens,
          sourceText: "Pending historical event"
        }
      ]
    });
    await expect(
      repo.getHistoricalImportSource({ userId: owner.id }, source!.id)
    ).resolves.toMatchObject({
      pendingEmbeddingEstimatedTokenCount: 0,
      embeddingEtaLowerSeconds: 0,
      embeddingEtaUpperSeconds: 0,
      fullyEmbedded: true,
      newestEmbeddedSourceTime: "2026-01-02T00:00:00.000Z"
    });
  });

  it.each(["source ID", "artifact identity", "run detail"] as const)(
    "reports snapshot-consistent progress by %s when Projection commits",
    async (lookup) => {
      const repo = createMemorySourceRepository(pool);
      const { id: userId } = await repo.createUser({
        email: `historical-snapshot-${randomUUID()}@example.com`
      });
      const actor = { userId };
      const fixture = await createJournalFixture(repo, { ownerId: userId });
      const run = await repo.createHistoricalImportRun(actor);
      const source = await repo.createHistoricalImportSource(actor, {
        runId: run.id,
        artifactId: fixture.artifactId,
        aiClient: "codex"
      });
      for (const [expectedState, state] of [
        ["discovered", "eligible"],
        ["eligible", "queued"]
      ] as const) {
        await repo.transitionHistoricalImportRun(actor, {
          runId: run.id,
          expectedState,
          state
        });
        await repo.transitionHistoricalImportSource(actor, {
          sourceId: source!.id,
          expectedState,
          state
        });
      }
      await repo.ingestHistoricalImportBatch(actor, {
        sourceId: source!.id,
        expectedSourceOffset: 0,
        sourceOffset: fixture.frontier,
        sourceLine: 2,
        segmentIndex: fixture.segmentIndex,
        lastVerifiedDigest: fixture.segmentDigest,
        items: [sourceItem({ externalSessionId: fixture.externalSessionId })]
      });

      const readPool = createDbPool({ connectionString: databaseUrl! });
      const reader = createMemorySourceRepository(readPool);
      const readStatus = async () => {
        if (lookup === "run detail") {
          return (await reader.getHistoricalImportRun(actor, run.id))
            ?.sources[0];
        }
        if (lookup === "artifact identity") {
          return reader.getHistoricalImportSourceByIdentity(actor, {
            artifactId: fixture.artifactId
          });
        }
        return reader.getHistoricalImportSource(actor, source!.id);
      };
      const promisePool: {
        query(text: string, values: unknown[]): Promise<pg.QueryResult>;
      } = readPool;
      const query = promisePool.query.bind(promisePool);
      let crossedBarrier = false;
      const barrier = vi
        .spyOn(promisePool, "query")
        .mockImplementation(async (text, values) => {
          const result = await query(text, values);
          // Commit on a separate pool after the first progress statement returns.
          if (
            !crossedBarrier &&
            text.includes("conversation_item_observations")
          ) {
            crossedBarrier = true;
            await repo.projectPendingConversationItems(actor, { limit: 10 });
          }
          return result;
        });
      try {
        await expect(readStatus()).resolves.toMatchObject({
          rawIngested: true,
          projected: false,
          projectedRecordCount: 0,
          embeddingEligibleEventCount: 0,
          lcmEligibleEventCount: 0,
          semanticReady: false,
          lcmComplete: true
        });
        expect(crossedBarrier).toBe(true);
        await expect(readStatus()).resolves.toMatchObject({
          rawIngested: true,
          projected: true,
          projectedRecordCount: 1,
          embeddingEligibleEventCount: 1,
          embeddedEventCount: 0,
          lcmEligibleEventCount: 1,
          lcmCompletedEventCount: 0,
          semanticReady: false,
          lcmComplete: false
        });
        expect(
          await pool.query(
            `select projected_record_count, embedding_eligible_event_count, lcm_eligible_event_count
             from historical_import_sources where id = $1`,
            [source!.id]
          )
        ).toMatchObject({
          rows: [
            {
              projected_record_count: 0,
              embedding_eligible_event_count: 0,
              lcm_eligible_event_count: 0
            }
          ]
        });
      } finally {
        barrier.mockRestore();
        await readPool.end();
      }
    }
  );

  const seedHistoricalPage = async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `mixed-page-${randomUUID()}@example.com`
    });
    const actor = { userId: owner.id };
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const run = await repo.createHistoricalImportRun(actor);
    const source = await repo.createHistoricalImportSource(actor, {
      runId: run.id,
      artifactId: fixture.artifactId,
      aiClient: "codex"
    });
    if (!source) throw new Error("Expected historical source");
    for (const [expectedState, state] of [
      ["discovered", "eligible"],
      ["eligible", "queued"]
    ] as const) {
      await repo.transitionHistoricalImportRun(actor, {
        runId: run.id,
        expectedState,
        state
      });
      await repo.transitionHistoricalImportSource(actor, {
        sourceId: source.id,
        expectedState,
        state
      });
    }
    const item = (byteOffset: number) =>
      sourceItem({ externalSessionId: fixture.externalSessionId, byteOffset });
    const boundary = {
      sourceId: source.id,
      segmentIndex: fixture.segmentIndex,
      lastVerifiedDigest: fixture.segmentDigest
    };
    const first = await repo.ingestHistoricalImportBatch(actor, {
      ...boundary,
      expectedSourceOffset: 0,
      sourceOffset: 64,
      sourceLine: 1,
      items: [item(0), item(32)]
    });
    const page = {
      ...boundary,
      expectedSourceOffset: 64,
      sourceOffset: fixture.frontier,
      sourceLine: 2
    };
    return { repo, actor, fixture, source, item, first, page };
  };

  it.each([true, false])(
    "keeps unresolved observations unlinked when a fresh page contains canonical records: %s",
    async (mixed) => {
      const { repo, actor, fixture, item, page } = await seedHistoricalPage();
      const unresolved = (offset: number): ConversationItemInput => ({
        ...item(offset),
        observationOnly: true,
        observationKind: "control",
        observationComponent: "unresolved",
        projectionStatus: "raw_only"
      });
      const input = {
        ...page,
        items: [unresolved(64), ...(mixed ? [item(80)] : []), unresolved(96)]
      };
      const result = await repo.ingestHistoricalImportBatch(actor, input);
      expect(result.items).toHaveLength(mixed ? 1 : 0);
      expect(result.source.historicalCursorOffset).toBe(fixture.frontier);
      await repo.ingestHistoricalImportBatch(actor, input);
      const rows = await pool.query(
        `select count(*)::int as total,
              count(*) filter (where conversation_item_id is null
                and canonical_item_key is null and ingestion_status = 'identity_unresolved')::int as unresolved
       from conversation_item_observations where session_id=$1`,
        [fixture.sessionId]
      );
      expect(rows.rows).toEqual([{ total: mixed ? 5 : 4, unresolved: 2 }]);
    }
  );

  it("replays known observations after PDS closure without admitting new items", async () => {
    const { repo, actor, fixture, source, item, first, page } =
      await seedHistoricalPage();
    await pool.query(
      `with identity_row as (
        insert into local_personal_identities (owner_user_id,opaque_identity_id)
        values ($1,$3) returning id
      ), group_row as (
        insert into personal_device_groups
          (local_personal_identity_id,group_id,authority_key_id,authority_public_key,
          recovery_signing_key_id,recovery_signing_public_key,recovery_kem_key_id,
          recovery_kem_public_key,recovery_kit_hash,current_epoch,head_sequence,head_hash)
        select id,$3,'a','b','c','d','e','f','g','1','1','h' from identity_row returning id
      )
      insert into pds_session_closures
        (group_id,owner_user_id,source_session_id,source_sequence,terminal_cursor,
         terminal_item_count,source_closure_hash,package_id,source_manifest_hash,closed_at)
      select id,$1,$2,'1','2','2',$3,$3,$3,now() from group_row`,
      [actor.userId, fixture.sessionId, randomUUID()]
    );
    await expect(
      repo.ingestHistoricalImportBatch(actor, {
        ...page,
        items: [item(32), item(96)]
      })
    ).rejects.toThrow("PDS closed source Session cannot accept later items");
    expect(
      (await repo.getHistoricalImportSource(actor, source.id))
        ?.historicalCursorOffset
    ).toBe(64);
    const replay = await repo.ingestHistoricalImportBatch(actor, {
      ...page,
      items: [item(0), item(32)]
    });
    expect(replay.items.map((row) => row.id)).toEqual(
      first.items.map((row) => row.id)
    );
    expect(replay.source.historicalCursorOffset).toBe(fixture.frontier);
    const observations = await pool.query(
      "select id from conversation_item_observations where session_id=$1",
      [fixture.sessionId]
    );
    expect(observations.rows).toHaveLength(2);
  });

  it("falls back on a known canonical item with a new observation", async () => {
    const { repo, actor, fixture, item, first, page } =
      await seedHistoricalPage();
    const result = await repo.ingestHistoricalImportBatch(actor, {
      ...page,
      items: [item(96), { ...item(32), observationKind: "reconciliation" }]
    });
    expect(result.items[1]?.id).toBe(first.items[1]?.id);
    expect(result.source.historicalCursorOffset).toBe(fixture.frontier);
    const rows = await pool.query<{ observation_kind: string }>(
      "select observation_kind from conversation_item_observations where conversation_item_id=$1 order by observation_kind",
      [first.items[1]!.id]
    );
    expect(rows.rows.map((row) => row.observation_kind)).toEqual([
      "reconciliation",
      "snapshot"
    ]);
  });

  it("preserves the cursor and observations when a fresh page collides with an earlier item", async () => {
    const { repo, actor, fixture, source, item, first, page } =
      await seedHistoricalPage();
    await expect(
      repo.ingestHistoricalImportBatch(actor, {
        ...page,
        items: [
          item(96),
          {
            ...item(32),
            rawText: "different bytes",
            sourceHash: digest("different bytes")
          }
        ]
      })
    ).rejects.toMatchObject({ code: "observation_integrity_conflict" });
    expect(
      (await repo.getHistoricalImportSource(actor, source.id))
        ?.historicalCursorOffset
    ).toBe(64);
    const count = async () =>
      (
        await pool.query<{ items: number; observations: number }>(
          `select count(distinct ci.id)::int as items,count(o.id)::int as observations
       from conversation_items ci left join conversation_item_observations o on o.conversation_item_id=ci.id
       where ci.session_id=$1`,
          [fixture.sessionId]
        )
      ).rows[0];
    expect(await count()).toEqual({ items: 2, observations: 2 });
    const final = await repo.ingestHistoricalImportBatch(actor, {
      ...page,
      items: [item(96), item(32)]
    });
    expect(final.items[1]?.id).toBe(first.items[1]?.id);
    expect(final.source.historicalCursorOffset).toBe(fixture.frontier);
    expect(await count()).toEqual({ items: 3, observations: 3 });
  });

  it("reconciles terminal observations rather than distinct canonical items", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `historical-completion-${randomUUID()}@example.com`
    });
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const run = await repo.createHistoricalImportRun({ userId: owner.id });
    const source = await repo.createHistoricalImportSource(
      { userId: owner.id },
      {
        runId: run.id,
        artifactId: fixture.artifactId,
        aiClient: "codex"
      }
    );
    for (const [expectedState, state] of [
      ["discovered", "eligible"],
      ["eligible", "queued"]
    ] as const) {
      await repo.transitionHistoricalImportRun(
        { userId: owner.id },
        { runId: run.id, expectedState, state }
      );
      await repo.transitionHistoricalImportSource(
        { userId: owner.id },
        { sourceId: source!.id, expectedState, state }
      );
    }
    await repo.transitionHistoricalImportRun(
      { userId: owner.id },
      { runId: run.id, expectedState: "queued", state: "importing" }
    );
    const canonicalKey = (stableItemId: string) =>
      codexCanonicalConversationItemKey({
        externalThreadId: fixture.externalSessionId,
        externalTurnId: "turn-1",
        stableItemId,
        component: "control"
      });
    const rawOnly = {
      ...sourceItem({ externalSessionId: fixture.externalSessionId }),
      canonicalStableItemId: "retained-record",
      canonicalItemKey: canonicalKey("retained-record"),
      observationComponent: "control",
      sourceEventType: "provider_internal_record",
      rawJson: { type: "provider_internal_record", retained: true },
      rawText: "",
      metadata: {
        transcriptByteOffset: 64,
        transcriptItemDiscriminator: "primary:provider_internal_record",
        transcriptType: "provider_internal_record",
        sourceEventTimeAccuracy: "source"
      }
    };
    const actor = { userId: owner.id };
    const boundary = {
      sourceId: source!.id,
      segmentIndex: fixture.segmentIndex,
      lastVerifiedDigest: fixture.segmentDigest
    };
    const unresolved = {
      ...sourceItem({
        externalSessionId: fixture.externalSessionId,
        byteOffset: 80
      }),
      observationOnly: true,
      observationKind: "control",
      observationComponent: "unresolved",
      projectionStatus: "raw_only"
    } as const;
    await repo.ingestHistoricalImportBatch(actor, {
      ...boundary,
      expectedSourceOffset: 0,
      sourceOffset: 96,
      sourceLine: 1,
      items: [
        rawOnly,
        { ...rawOnly, idempotencyKey: `${rawOnly.idempotencyKey}:repeat` },
        unresolved
      ]
    });
    await repo.projectPendingConversationItems(actor, { limit: 10 });
    const observations = await pool.query(
      `select count(*)::int as observations,
              count(distinct conversation_item_id)::int as items,
              count(*) filter (where conversation_item_id is null
                and ingestion_status = 'identity_unresolved')::int as unresolved
       from conversation_item_observations
       where metadata ->> 'historicalImportSourceId' = $1`,
      [source!.id]
    );
    expect(observations.rows).toEqual([
      { observations: 3, items: 1, unresolved: 1 }
    ]);
    await expect(
      repo.getHistoricalImportRecordedProgress(actor, run.id)
    ).resolves.toEqual([
      expect.objectContaining({
        id: source!.id,
        artifactId: fixture.artifactId,
        sourceSessionId: fixture.externalSessionId,
        state: "importing",
        rawIngestedRecordCount: 3,
        semanticReady: false,
        lcmComplete: true
      })
    ]);
    const lcmCandidates = async () =>
      (await repo.listHistoricalImportSourcesNeedingLcmFinalization()).filter(
        (candidate) => candidate.ownerUserId === owner.id
      );
    const item = await pool.query<{ id: string }>(
      "select id from conversation_items where owner_user_id = $1 and canonical_item_key = $2",
      [owner.id, canonicalKey("retained-record")]
    );
    const projectId = `/projects/${fixture.externalSessionId}`;
    const lcmEvent = await repo.createMemoryEvent(actor, {
      projectId,
      sessionId: fixture.sessionId,
      actor: "user",
      eventType: "captured",
      rawEventType: "user_turn",
      visibility: "personal",
      content: "Historical content awaiting an LCM Summary",
      sourceHash: digest(`lcm-event:${source!.id}`),
      metadata: {
        includeInEmbedding: false,
        rawConversationItemId: item.rows[0]!.id
      }
    });
    expect(await lcmCandidates()).toEqual([]);
    await expect(
      repo.getHistoricalImportSource(actor, source!.id)
    ).resolves.toMatchObject({
      rawIngested: false,
      projected: false,
      projectedRecordCount: 3,
      lcmEligibleEventCount: 1,
      lcmComplete: false
    });
    await expect(repo.reconcileHistoricalImportCompletion()).resolves.toEqual({
      sourcesCompleted: 0,
      runsCompleted: 0
    });

    const message = sourceItem({
      externalSessionId: fixture.externalSessionId,
      byteOffset: 112
    });
    const finalBatch = await repo.ingestHistoricalImportBatch(actor, {
      ...boundary,
      expectedSourceOffset: 96,
      sourceOffset: fixture.frontier,
      sourceLine: 2,
      items: [message, message]
    });
    await expect(
      repo.getHistoricalImportSource(actor, source!.id)
    ).resolves.toMatchObject({
      rawIngested: true,
      projected: false
    });
    expect(await lcmCandidates()).toEqual([]);
    await expect(repo.reconcileHistoricalImportCompletion()).resolves.toEqual({
      sourcesCompleted: 0,
      runsCompleted: 0
    });
    const scoped = await repo.reconcileHistoricalImportProgress({
      sessionIds: [fixture.sessionId]
    });
    expect(
      scoped.finalizations.some((row) => row.sourceId === source!.id)
    ).toBe(false);
    expect(
      await repo.getHistoricalImportSource(actor, source!.id)
    ).toMatchObject({
      state: "importing",
      rawIngested: true,
      projected: false
    });
    const sibling = await createJournalFixture(repo, {
      ownerId: owner.id,
      externalSessionId: fixture.externalSessionId
    });
    expect(sibling.sessionId).toBe(fixture.sessionId);
    expect(sibling.artifactId).not.toBe(fixture.artifactId);
    const siblingRun = await repo.createHistoricalImportRun(actor);
    const siblingSource = await repo.createHistoricalImportSource(actor, {
      runId: siblingRun.id,
      artifactId: sibling.artifactId,
      aiClient: "codex"
    });
    for (const [expectedState, state] of [
      ["discovered", "eligible"],
      ["eligible", "queued"]
    ] as const) {
      await repo.transitionHistoricalImportRun(actor, {
        runId: siblingRun.id,
        expectedState,
        state
      });
      await repo.transitionHistoricalImportSource(actor, {
        sourceId: siblingSource!.id,
        expectedState,
        state
      });
    }
    const siblingBatch = await repo.ingestHistoricalImportBatch(actor, {
      sourceId: siblingSource!.id,
      expectedSourceOffset: 0,
      sourceOffset: sibling.frontier,
      sourceLine: 2,
      segmentIndex: sibling.segmentIndex,
      lastVerifiedDigest: sibling.segmentDigest,
      items: [
        rawOnly, // Exact observation replay retains first source's provenance.
        {
          ...rawOnly,
          idempotencyKey: `${rawOnly.idempotencyKey}:sibling`,
          canonicalStableItemId: "sibling-record",
          canonicalItemKey: canonicalKey("sibling-record"),
          metadata: { ...rawOnly.metadata, transcriptByteOffset: 120 }
        }
      ]
    });
    await expect(
      repo.getHistoricalImportSource(actor, siblingSource!.id)
    ).resolves.toMatchObject({ rawIngested: true, projected: false });
    const siblingEvent = await repo.createMemoryEvent(actor, {
      projectId,
      sessionId: sibling.sessionId,
      actor: "user",
      eventType: "captured",
      rawEventType: "user_turn",
      visibility: "personal",
      content: "Sibling source content still awaiting embedding",
      sourceHash: digest(`sibling-event:${siblingSource!.id}`),
      metadata: { rawConversationItemId: siblingBatch.items[1]!.id }
    });
    await repo.projectPendingConversationItems(actor, { limit: 10 });
    const projectedItem = await pool.query<{
      projection_status: string;
      projected_at: Date | null;
    }>(
      "select projection_status, projected_at from conversation_items where id = $1",
      [finalBatch.items[0]!.id]
    );
    expect(projectedItem.rows[0]?.projection_status).toBe("projected");
    expect(projectedItem.rows[0]?.projected_at).toBeInstanceOf(Date);
    expect(await lcmCandidates()).toEqual([]);
    const projectionEvents = await pool.query<{ memory_event_id: string }>(
      "select memory_event_id from memory_event_sources where conversation_item_id = $1",
      [finalBatch.items[0]!.id]
    );
    expect(projectionEvents.rows).toHaveLength(1);
    const projectedEventId = projectionEvents.rows[0]!.memory_event_id;
    const embeddable = await repo.getEmbeddableSource(
      "memory_event",
      projectedEventId
    );
    expect(embeddable).not.toBeNull();
    const expectProgressWake = async (write: () => Promise<unknown>) => {
      const listener = await pool.connect();
      const notified = vi.fn();
      try {
        await listener.query("listen koed_projection_work");
        listener.on("notification", notified);
        await write();
        await vi.waitFor(() => {
          expect(notified).toHaveBeenCalledWith(
            expect.objectContaining({
              channel: "koed_projection_work",
              payload: `history-session:${fixture.sessionId}`
            })
          );
        });
      } finally {
        listener.off("notification", notified);
        await listener.query("unlisten koed_projection_work");
        listener.release();
      }
    };
    await expectProgressWake(() =>
      repo.replaceSourceEmbeddings({
        source: embeddable!,
        model: "qwen3-0.6b",
        dimensions: 1024,
        version: "qwen3-0.6b",
        modelArtifactHash: "a".repeat(64),
        tokenizer: "qwen3-embedding-0.6b-gguf",
        inputTransform: "qwen3-retrieval-document-v1",
        pooling: "last",
        normalization: "l2",
        chunks: [
          {
            vector: Array<number>(1024).fill(0.01),
            chunkIndex: 0,
            chunkCount: 1,
            inputTokenCount: 4,
            sourceText: "Durable historical memory"
          }
        ]
      })
    );

    // Both sources must wait on the sibling's outstanding historical Embedding.
    expect(await lcmCandidates()).toEqual([]);
    await expect(repo.reconcileHistoricalImportCompletion()).resolves.toEqual({
      sourcesCompleted: 0,
      runsCompleted: 0
    });
    await pool.query(
      "update memory_events set include_in_embedding = false where id = $1",
      [siblingEvent.id]
    );
    // A still-pending item belonging to the other source blocks the fallback.
    const siblingItemId = siblingBatch.items[1]!.id;
    await pool.query(
      "update conversation_items set projection_status = 'pending' where id = $1",
      [siblingItemId]
    );
    expect(await lcmCandidates()).toEqual([]);
    await repo.projectPendingConversationItems(actor, { limit: 10 });
    expect(
      (await lcmCandidates()).map((candidate) => candidate.sourceId).sort()
    ).toEqual([source!.id, siblingSource!.id].sort());
    await repo.reconcileHistoricalImportProgress({
      sessionIds: [fixture.sessionId]
    });
    await expect(
      repo.getHistoricalImportRecordedProgress(actor, run.id)
    ).resolves.toEqual([
      expect.objectContaining({
        id: source!.id,
        semanticReady: true,
        lcmComplete: false
      })
    ]);
    const missing = await createJournalFixture(repo, { ownerId: owner.id });
    const missingSource = await repo.createHistoricalImportSource(actor, {
      runId: siblingRun.id,
      artifactId: missing.artifactId,
      aiClient: "codex"
    });
    for (const [expectedState, state] of [
      ["discovered", "eligible"],
      ["eligible", "queued"]
    ] as const) {
      await repo.transitionHistoricalImportSource(actor, {
        sourceId: missingSource!.id,
        expectedState,
        state
      });
    }
    const otherSessionBoundary = {
      sourceId: missingSource!.id,
      segmentIndex: missing.segmentIndex,
      lastVerifiedDigest: missing.segmentDigest
    };
    await repo.ingestHistoricalImportBatch(actor, {
      ...otherSessionBoundary,
      expectedSourceOffset: 0,
      sourceOffset: 96,
      sourceLine: 1,
      items: [
        {
          ...sourceItem({
            externalSessionId: missing.externalSessionId,
            byteOffset: 64
          }),
          projectionStatus: "raw_only"
        }
      ]
    });
    // Terminal history in the target session cannot cover a replay belonging
    // to a different session, even though the observation key is owner-wide.
    await expect(
      repo.ingestHistoricalImportBatch(actor, {
        ...otherSessionBoundary,
        expectedSourceOffset: 96,
        sourceOffset: missing.frontier,
        sourceLine: 2,
        items: [unresolved]
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "observation_integrity_conflict"
    });
    await expect(
      repo.getHistoricalImportSource(actor, missingSource!.id)
    ).resolves.toMatchObject({
      rawIngested: false,
      rawIngestedRecordCount: 1,
      historicalCursorOffset: 96,
      projected: false
    });

    const summary = await repo.createMemoryNode(actor, {
      visibility: "personal",
      summaryText: "Pending historical summary"
    });
    await pool.query("update memory_nodes set session_id = $2 where id = $1", [
      summary.id,
      fixture.sessionId
    ]);
    await pool.query(
      `insert into memory_node_sources (memory_node_id, memory_event_id, source_order)
       values ($1, $2, 0), ($1, $3, 1), ($1, $4, 2)`,
      [summary.id, lcmEvent.id, siblingEvent.id, projectedEventId]
    );
    await expectProgressWake(() =>
      repo.updateLcmNodeSummary({
        nodeId: summary.id,
        summaryText: "Test historical summary",
        summaryModel: "codex:test",
        summaryPromptVersion: "fixture",
        summaryTokenEstimate: 4,
        summaryStructuredJson: {
          schema_version: LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION,
          title: "Historical summary",
          summary_text: "Test historical summary",
          lexical_anchors: []
        },
        summaryStructuredSchemaVersion: LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION
      })
    );

    await expect(repo.reconcileHistoricalImportCompletion()).resolves.toEqual({
      sourcesCompleted: 2,
      runsCompleted: 1
    });
    await expect(
      repo.getHistoricalImportSource({ userId: owner.id }, source!.id)
    ).resolves.toMatchObject({
      state: "completed",
      rawIngestedRecordCount: 5,
      projectedRecordCount: 4,
      lcmComplete: true
    });
    await expect(
      repo.getHistoricalImportRun({ userId: owner.id }, run.id)
    ).resolves.toMatchObject({ state: "completed", completedSourceCount: 1 });
    await expect(
      repo.getHistoricalImportRecordedProgress(actor, run.id)
    ).resolves.toEqual([
      expect.objectContaining({
        id: source!.id,
        state: "completed",
        semanticReady: true,
        lcmComplete: true
      })
    ]);
    await expect(
      repo.getHistoricalImportSource(actor, siblingSource!.id)
    ).resolves.toMatchObject({
      state: "completed",
      rawIngestedRecordCount: 2,
      projectedRecordCount: 1,
      lcmComplete: true,
      projected: true
    });
    await expect(repo.reconcileHistoricalImportCompletion()).resolves.toEqual({
      sourcesCompleted: 0,
      runsCompleted: 0
    });
  });

  const prepareReplayBatch = async (existing?: {
    owner: { id: string };
    run: { id: string };
  }) => {
    const repo = createMemorySourceRepository(pool);
    const owner =
      existing?.owner ??
      (await repo.createUser({
        email: `historical-replay-${randomUUID()}@example.com`
      }));
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const run =
      existing?.run ??
      (await repo.createHistoricalImportRun({ userId: owner.id }));
    const source = await repo.createHistoricalImportSource(
      { userId: owner.id },
      {
        runId: run.id,
        artifactId: fixture.artifactId,
        aiClient: "codex"
      }
    );
    for (const [expectedState, state] of [
      ["discovered", "eligible"],
      ["eligible", "queued"]
    ] as const) {
      if (!existing)
        await repo.transitionHistoricalImportRun(
          { userId: owner.id },
          { runId: run.id, expectedState, state }
        );
      await repo.transitionHistoricalImportSource(
        { userId: owner.id },
        { sourceId: source!.id, expectedState, state }
      );
    }
    const input = {
      sourceId: source!.id,
      expectedSourceOffset: 0,
      sourceOffset: fixture.frontier,
      sourceLine: 2,
      segmentIndex: fixture.segmentIndex,
      lastVerifiedDigest: fixture.segmentDigest,
      parserState: {
        currentTurnId: "turn-before-resume",
        rawTranscript: "must-not-be-presented"
      },
      items: [
        sourceItem({
          externalSessionId: fixture.externalSessionId,
          byteOffset: 64
        })
      ]
    };
    return { repo, owner, fixture, run, input };
  };

  it.each([
    ["same encoding", "gpt-5.6-luna", null],
    ["different encoding", "gpt-4", null],
    ["policy-filtered text", "gpt-5.6-luna", "only this part"]
  ] as const)(
    "packs historical LCM leaves using exact counts for %s",
    async (_, model, filtered) => {
      const { repo, owner, input, fixture } = await prepareReplayBatch();
      const actor = { userId: owner.id };
      const text = "お誕生日おめでとう ".repeat(12).trim();
      const item = sourceItem({
        externalSessionId: fixture.externalSessionId,
        rawText: text
      });
      await repo.ingestHistoricalImportBatchReceipt(actor, {
        ...input,
        items: [item]
      });
      const projected = await repo.projectPendingConversationItems(actor, {
        workClass: "historical_import_backfill"
      });
      expect(projected.memoryEventsCreated).toBe(1);
      if (filtered)
        await pool.query(
          "update memory_events set payload=jsonb_set(payload,'{metadata,lcmContent}',to_jsonb($2::text)) where id=$1",
          [projected.memoryEventIds[0], filtered]
        );
      vi.stubEnv("MEMORY_LCM_SUMMARY_MODEL", model);
      try {
        const { leafNodeIds } = await repo.createLcmNodes(actor, {
          visibility: "personal",
          workClass: "historical_import_backfill",
          finalize: true
        });
        expect(leafNodeIds).toHaveLength(1);
        const nodes = await pool.query<{ source_token_estimate: number }>(
          "select source_token_estimate from memory_nodes where id=$1",
          [leafNodeIds[0]]
        );
        expect(nodes.rows[0]?.source_token_estimate).toEqual(
          estimateTokens(filtered ?? text, { model })
        );
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  it("prepares a discovered source once without advancing its cursor and respects policy changes", async () => {
    const { repo, owner, run } = await prepareReplayBatch();
    const actor = { userId: owner.id };
    const discover = async () => {
      const fixture = await createJournalFixture(repo, { ownerId: owner.id });
      const source = await repo.createHistoricalImportSource(actor, {
        runId: run.id,
        artifactId: fixture.artifactId,
        aiClient: "codex"
      });
      return { sourceId: source!.id, runId: run.id };
    };
    const input = await discover();
    const prepare = () => repo.prepareHistoricalImportSource(actor, input);
    await expect(
      repo.prepareHistoricalImportSource(actor, {
        ...input,
        runId: randomUUID()
      })
    ).resolves.toBe(false);
    expect((await Promise.all([prepare(), prepare()])).sort()).toEqual([
      false,
      true
    ]);
    const ready = await repo.getHistoricalImportSource(actor, input.sourceId);
    expect(ready?.eligibleAt).toBeTypeOf("string");
    expect(ready?.queuedAt).toBeTypeOf("string");
    expect(ready?.importStartedAt).toBeTypeOf("string");
    expect(ready).toMatchObject({
      state: "importing",
      historicalCursorOffset: 0,
      rawIngestedRecordCount: 0
    });
    const blocked = await discover();
    await repo.upsertCapturePolicy(actor, {
      targetType: "global",
      captureState: "disabled",
      visibility: "personal"
    });
    await expect(
      repo.prepareHistoricalImportSource(actor, blocked)
    ).rejects.toThrow("Capture Policy");
    await expect(
      repo.getHistoricalImportSource(actor, blocked.sourceId)
    ).resolves.toMatchObject({
      state: "discovered",
      eligibleAt: null,
      queuedAt: null,
      importStartedAt: null
    });
  });

  const waitForBlockedWriter = async (client: pg.PoolClient) => {
    const { rows } = await client.query<{ pid: number }>(
      "select pg_backend_pid() as pid"
    );
    if (!rows[0]) throw new Error("Missing PostgreSQL backend ID");
    const { pid } = rows[0];
    await vi.waitFor(
      async () => {
        const blocked = await pool.query(
          "select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
          [pid]
        );
        expect(blocked.rows).toHaveLength(1);
      },
      { timeout: 2000 }
    );
  };

  it("commits an independent source while another Session is busy, then counts both pages once", async () => {
    const first = await prepareReplayBatch();
    const second = await prepareReplayBatch(first);
    const { repo, owner, run, fixture, input } = first;
    const actor = { userId: owner.id };
    const blocker = await pool.connect();
    const submit = () => repo.ingestHistoricalImportBatchReceipt(actor, input);
    try {
      await blocker.query("begin");
      await blocker.query(
        "select pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`conversation-projection-session:${owner.id}:${fixture.sessionId}`]
      );
      const writing = submit();
      void writing.catch(() => undefined);
      try {
        await waitForBlockedWriter(blocker);
        // A live writer that already owns the Session must still be able to
        // finish the same item while historical ingestion waits its turn.
        const live = await blocker.query<{ acquired: boolean }>(
          "select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as acquired",
          [
            `conversation-item:${owner.id}:personal:${input.items[0]!.idempotencyKey}`
          ]
        );
        expect(live.rows[0]?.acquired).toBe(true);
        const sibling = repo.ingestHistoricalImportBatchReceipt(
          actor,
          second.input
        );
        void sibling.catch(() => undefined);
        await vi.waitFor(
          async () => {
            await expect(
              repo.getHistoricalImportRun(actor, run.id)
            ).resolves.toMatchObject({ importedRecordCount: 1 });
          },
          { timeout: 2000 }
        );
        await expect(sibling).resolves.toEqual({
          itemCount: 1,
          replayed: false
        });
      } finally {
        await blocker.query("rollback");
        await writing;
      }
      await expect(submit()).resolves.toEqual({ itemCount: 0, replayed: true });
      await expect(
        repo.getHistoricalImportRun(actor, run.id)
      ).resolves.toMatchObject({
        importedRecordCount: 2,
        scannedByteCount: fixture.frontier + second.fixture.frontier
      });
    } finally {
      blocker.release(true);
    }
  });

  it("serializes simultaneous deliveries at the same source cursor", async () => {
    const { repo, owner, run, input } = await prepareReplayBatch();
    const actor = { userId: owner.id };
    const submit = () => repo.ingestHistoricalImportBatchReceipt(actor, input);
    const receipts = await Promise.all([submit(), submit()]);
    expect(receipts).toEqual(
      expect.arrayContaining([
        { itemCount: 1, replayed: false },
        { itemCount: 0, replayed: true }
      ])
    );
    await expect(
      repo.getHistoricalImportRun(actor, run.id)
    ).resolves.toMatchObject({ importedRecordCount: 1 });
  });

  it("orders a Capture Policy update after an in-flight page and blocks the next source", async () => {
    const first = await prepareReplayBatch();
    const second = await prepareReplayBatch(first);
    const { owner, repo, run } = first;
    const actor = { userId: owner.id };
    const writer = await pool.connect();
    try {
      await writer.query("begin");
      const tx = createMemorySourceRepository(
        createSavepointPool(writer, "historical_projection")
      );
      await tx.ingestHistoricalImportBatchReceipt(actor, first.input);
      const disable = repo.upsertCapturePolicy(actor, {
        targetType: "global",
        captureState: "disabled",
        visibility: "personal"
      });
      void disable.catch(() => undefined);
      await waitForBlockedWriter(writer);
      await writer.query("commit");
      await disable;
      await expect(
        repo.ingestHistoricalImportBatchReceipt(actor, second.input)
      ).rejects.toThrow("Capture Policy");
      await expect(
        repo.getHistoricalImportRun(actor, run.id)
      ).resolves.toMatchObject({ importedRecordCount: 1 });
    } finally {
      writer.release(true);
    }
  });

  it("counts canonical results in a receipt, including duplicate observations only on an advancing batch", async () => {
    const { repo, owner, fixture, input } = await prepareReplayBatch();
    const batch = { ...input, items: [...input.items, ...input.items] };
    const submit = () =>
      repo.ingestHistoricalImportBatchReceipt({ userId: owner.id }, batch);
    await expect(submit()).resolves.toEqual({ itemCount: 2, replayed: false });
    await expect(submit()).resolves.toEqual({ itemCount: 0, replayed: true });
    const stored = await pool.query(
      "select id from conversation_items where session_id = $1",
      [fixture.sessionId]
    );
    expect(stored.rows).toHaveLength(1);
  });

  it("replays an acknowledged batch with live readiness and no duplicate rows", async () => {
    const { repo, owner, fixture, run, input } = await prepareReplayBatch();
    const first = await repo.ingestHistoricalImportBatch(
      { userId: owner.id },
      input
    );
    await repo.projectPendingConversationItems(
      { userId: owner.id },
      { limit: 10 }
    );
    const liveStatus = await repo.getHistoricalImportSource(
      { userId: owner.id },
      input.sourceId
    );
    const readiness = {
      projected: true,
      embeddingEligibleEventCount: 1,
      embeddedEventCount: 0,
      semanticReady: false,
      lcmEligibleEventCount: 1,
      lcmCompletedEventCount: 0,
      lcmComplete: false
    };
    expect(liveStatus).toMatchObject(readiness);
    const replay = await repo.ingestHistoricalImportBatch(
      { userId: owner.id },
      input
    );
    expect(replay.source).toMatchObject(readiness);
    expect(first.replayed).toBe(false);
    expect(replay).toMatchObject({ replayed: true, items: [] });
    const resumedSource = await repo.getHistoricalImportSourceByIdentity(
      { userId: owner.id },
      { artifactId: fixture.artifactId }
    );
    expect(resumedSource).toMatchObject({
      historicalCursorOffset: fixture.frontier,
      historicalCursorLine: 2,
      historicalCursorCurrentTurnId: "turn-before-resume"
    });
    expect(JSON.stringify(resumedSource)).not.toContain(
      "must-not-be-presented"
    );
    const stored = await pool.query<{ count: string }>(
      `select count(*)::text as count
         from conversation_items
        where session_id = $1`,
      [fixture.sessionId]
    );
    expect(Number(stored.rows[0]?.count)).toBe(1);
    await pool.query(
      "update memory_events set include_in_embedding = false where session_id = $1",
      [fixture.sessionId]
    );
    await repo.reconcileHistoricalImportProgress({
      sessionIds: [fixture.sessionId]
    });
    await expect(
      repo.getHistoricalImportRecordedProgress({ userId: owner.id }, run.id)
    ).resolves.toEqual([
      expect.objectContaining({
        state: "importing",
        semanticReady: true,
        lcmComplete: false
      })
    ]);
  });

  it("stores the position in a paginated Codex history with the cursor", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `historical-paginated-${randomUUID()}@example.com`
    });
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const run = await repo.createHistoricalImportRun({ userId: owner.id });
    const source = await repo.createHistoricalImportSource(
      { userId: owner.id },
      {
        runId: run.id,
        artifactId: fixture.artifactId,
        aiClient: "codex"
      }
    );
    for (const [expectedState, state] of [
      ["discovered", "eligible"],
      ["eligible", "queued"]
    ] as const) {
      await repo.transitionHistoricalImportRun(
        { userId: owner.id },
        { runId: run.id, expectedState, state }
      );
      await repo.transitionHistoricalImportSource(
        { userId: owner.id },
        { sourceId: source!.id, expectedState, state }
      );
    }
    const resumeState = {
      lastEventTime: "2026-07-01T00:00:01.000Z",
      assistantMessagePreference: "response_item",
      historyMode: "paginated",
      subagentHistoryStartOrdinal: 4,
      lastRecordOrdinal: 2,
      approvalHelperConversation: true
    };

    await repo.ingestHistoricalImportBatch(
      { userId: owner.id },
      {
        sourceId: source!.id,
        expectedSourceOffset: 0,
        sourceOffset: fixture.frontier,
        sourceLine: 2,
        segmentIndex: fixture.segmentIndex,
        lastVerifiedDigest: fixture.segmentDigest,
        parserState: {
          ...resumeState,
          rawTranscript: "must-not-be-stored"
        },
        items: [
          sourceItem({
            externalSessionId: fixture.externalSessionId,
            byteOffset: 64
          })
        ]
      }
    );

    const resumedSource = await repo.getHistoricalImportSourceByIdentity(
      { userId: owner.id },
      { artifactId: fixture.artifactId }
    );
    expect(resumedSource?.historicalCursorParserState).toEqual(resumeState);
    const context = await repo.getHistoricalImportSourceContext(
      { userId: owner.id },
      resumedSource!.id
    );
    expect(context).toMatchObject({
      artifactId: fixture.artifactId,
      historicalCursorParserState: resumeState,
      historicalCursorOffset: resumedSource!.historicalCursorOffset
    });
    expect(
      await repo.getHistoricalImportSourceContext(
        { userId: owner.id },
        { artifactId: fixture.artifactId }
      )
    ).toEqual(context);
    expect(
      await repo.getHistoricalImportSourceContext(
        { userId: randomUUID() },
        { artifactId: fixture.artifactId }
      )
    ).toBeNull();
    expect(
      await repo.getHistoricalImportSourceContext(
        { userId: randomUUID() },
        resumedSource!.id
      )
    ).toBeNull();
  });

  it("fails closed on wrong segment, cursor, ownership, or Capture Policy", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `historical-security-${randomUUID()}@example.com`
    });
    const outsider = await repo.createUser({
      email: `historical-security-outsider-${randomUUID()}@example.com`
    });
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const run = await repo.createHistoricalImportRun({ userId: owner.id });
    const source = await repo.createHistoricalImportSource(
      { userId: owner.id },
      {
        runId: run.id,
        artifactId: fixture.artifactId,
        aiClient: "codex"
      }
    );
    for (const [expectedState, state] of [
      ["discovered", "eligible"],
      ["eligible", "queued"]
    ] as const) {
      await repo.transitionHistoricalImportRun(
        { userId: owner.id },
        { runId: run.id, expectedState, state }
      );
      await repo.transitionHistoricalImportSource(
        { userId: owner.id },
        { sourceId: source!.id, expectedState, state }
      );
    }
    const input = {
      sourceId: source!.id,
      expectedSourceOffset: 0,
      sourceOffset: fixture.frontier,
      sourceLine: 2,
      segmentIndex: fixture.segmentIndex,
      lastVerifiedDigest: fixture.segmentDigest,
      items: [sourceItem({ externalSessionId: fixture.externalSessionId })]
    };
    await expect(
      repo.ingestHistoricalImportBatch({ userId: outsider.id }, input)
    ).rejects.toThrow("not found");
    await expect(
      repo.ingestHistoricalImportBatch(
        { userId: owner.id },
        { ...input, lastVerifiedDigest: digest("wrong") }
      )
    ).rejects.toThrow("segment verification");
    await expect(
      repo.ingestHistoricalImportBatch(
        { userId: owner.id },
        { ...input, sourceOffset: fixture.frontier + 1 }
      )
    ).rejects.toThrow("cursor conflict");

    await repo.upsertCapturePolicy(
      { userId: owner.id },
      {
        targetType: "global",
        captureState: "disabled",
        visibility: "personal"
      }
    );
    await expect(
      repo.ingestHistoricalImportBatch({ userId: owner.id }, input)
    ).rejects.toThrow("Capture Policy");
    const cursor = await repo.getConversationSourceConsumerCursor(
      { userId: owner.id },
      {
        artifactId: fixture.artifactId,
        consumerKind: "canonical_historical"
      }
    );
    expect(cursor).toBeNull();
  });

  it("advances consumer cursors only through exact owner-visible journal segments", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `journal-cursor-owner-${randomUUID()}@example.com`
    });
    const outsider = await repo.createUser({
      email: `journal-cursor-outsider-${randomUUID()}@example.com`
    });
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const input = {
      artifactId: fixture.artifactId,
      consumerKind: "canonical_historical" as const,
      expectedSourceOffset: 0,
      sourceOffset: fixture.frontier,
      sourceLine: 2,
      segmentIndex: fixture.segmentIndex,
      lastVerifiedDigest: fixture.segmentDigest
    };

    await expect(
      repo.advanceConversationSourceConsumerCursor(
        { userId: outsider.id },
        input
      )
    ).rejects.toThrow("cursor conflict");
    await expect(
      repo.advanceConversationSourceConsumerCursor(
        { userId: owner.id },
        { ...input, lastVerifiedDigest: "0".repeat(64) }
      )
    ).rejects.toThrow("cursor conflict");
    await expect(
      repo.advanceConversationSourceConsumerCursor(
        { userId: owner.id },
        { ...input, segmentIndex: fixture.segmentIndex + 1 }
      )
    ).rejects.toThrow("cursor conflict");
    await expect(
      repo.advanceConversationSourceConsumerCursor(
        { userId: owner.id },
        { ...input, sourceLine: 3 }
      )
    ).rejects.toThrow("cursor conflict");

    await expect(
      repo.advanceConversationSourceConsumerCursor({ userId: owner.id }, input)
    ).resolves.toMatchObject({
      artifactId: fixture.artifactId,
      sourceOffset: fixture.frontier,
      sourceLine: 2,
      segmentIndex: fixture.segmentIndex,
      lastVerifiedDigest: fixture.segmentDigest
    });
  });

  it("resumes from a verified line boundary inside a sealed segment", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `journal-mid-segment-owner-${randomUUID()}@example.com`
    });
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const firstCheckpoint = {
      artifactId: fixture.artifactId,
      consumerKind: "canonical_historical" as const,
      expectedSourceOffset: 0,
      sourceOffset: Math.floor(fixture.frontier / 2),
      sourceLine: 1,
      segmentIndex: fixture.segmentIndex,
      lastVerifiedDigest: fixture.segmentDigest
    };

    await expect(
      repo.advanceConversationSourceConsumerCursor(
        { userId: owner.id },
        firstCheckpoint
      )
    ).resolves.toMatchObject({
      sourceOffset: firstCheckpoint.sourceOffset,
      sourceLine: 1,
      segmentIndex: fixture.segmentIndex
    });

    await expect(
      repo.advanceConversationSourceConsumerCursor(
        { userId: owner.id },
        {
          ...firstCheckpoint,
          expectedSourceOffset: firstCheckpoint.sourceOffset,
          sourceOffset: fixture.frontier,
          sourceLine: 2
        }
      )
    ).resolves.toMatchObject({
      sourceOffset: fixture.frontier,
      sourceLine: 2,
      segmentIndex: fixture.segmentIndex
    });
  });

  it("converges historical and live observations onto one canonical item", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: `historical-convergence-${randomUUID()}@example.com`
    });
    const fixture = await createJournalFixture(repo, { ownerId: owner.id });
    const canonical = sourceItem({
      externalSessionId: fixture.externalSessionId,
      byteOffset: 64
    });
    const live = await repo.createConversationItems(
      { userId: owner.id },
      {
        items: [
          {
            ...canonical,
            sessionId: fixture.sessionId,
            sourceTransport: "transcript"
          }
        ]
      }
    );
    const run = await repo.createHistoricalImportRun({ userId: owner.id });
    const source = await repo.createHistoricalImportSource(
      { userId: owner.id },
      {
        runId: run.id,
        artifactId: fixture.artifactId,
        aiClient: "codex"
      }
    );
    for (const [expectedState, state] of [
      ["discovered", "eligible"],
      ["eligible", "queued"]
    ] as const) {
      await repo.transitionHistoricalImportRun(
        { userId: owner.id },
        { runId: run.id, expectedState, state }
      );
      await repo.transitionHistoricalImportSource(
        { userId: owner.id },
        { sourceId: source!.id, expectedState, state }
      );
    }
    const imported = await repo.ingestHistoricalImportBatch(
      { userId: owner.id },
      {
        sourceId: source!.id,
        expectedSourceOffset: 0,
        sourceOffset: fixture.frontier,
        sourceLine: 2,
        segmentIndex: fixture.segmentIndex,
        lastVerifiedDigest: fixture.segmentDigest,
        items: [canonical]
      }
    );
    expect(imported.items[0]?.id).toBe(live[0]?.id);
    const observations = await pool.query<{ source_transport: string }>(
      `select source_transport
         from conversation_item_observations
        where conversation_item_id = $1
        order by source_transport`,
      [live[0]!.id]
    );
    expect(observations.rows.map((row) => row.source_transport)).toEqual([
      "historical_import",
      "transcript"
    ]);
  });
});
