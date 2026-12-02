import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ConversationSourceArtifactRecord,
  ConversationSourceSegmentRecord,
  MemorySourceRepository,
  PrivacyClassificationRepository,
  PrivacySanitizedSourceArtifactRecord,
  PrivacySanitizedSourceChunkRecord,
  TeamConversationSourceGrantRecord,
  UserRecord
} from "@koed-labs/db";
import {
  antigravitySanitizedTeamSourceFormat,
  antigravityTurnCompletionEvent
} from "@koed-labs/shared";
import Fastify, { type FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import type { ApiRouteContext } from "../server/context.js";
import { sealOpaqueCursor } from "../local-edge/opaque-cursor.js";
import { createTeamConversationSourceService } from "./routes.js";

const iso = "2026-08-10T00:00:00.000Z";

const buildFixture = async (options?: {
  authorized?: boolean;
  credentialKind?: "session" | "device_credential";
  freshSession?: boolean;
  completeArtifact?: boolean;
  streaming?: boolean;
  successfulFork?: boolean;
  antigravityFork?: boolean;
  forkRecords?: string[];
  listenerConnectGate?: Promise<void>;
  authorizationRecheckMs?: number;
  mismatchedSanitizedArtifact?: boolean;
  pendingSuccessor?: boolean;
  activeSuccessor?: boolean;
}) => {
  const ids = {
    owner: randomUUID(),
    viewer: randomUUID(),
    shareGrant: randomUUID(),
    team: randomUUID(),
    workspace: randomUUID(),
    session: randomUUID(),
    artifact: randomUUID(),
    logicalSource: randomUUID(),
    generation: randomUUID(),
    segment: randomUUID(),
    sourceGrant: randomUUID(),
    sanitizedArtifact: randomUUID(),
    sanitizedChunk: randomUUID()
  };
  const viewer: UserRecord = {
    id: ids.viewer,
    email: "viewer@example.test",
    displayName: "Viewer",
    passwordHash: null
  };
  const grant: TeamConversationSourceGrantRecord = {
    id: ids.sourceGrant,
    shareGrantId: ids.shareGrant,
    artifactId: ids.artifact,
    logicalSourceId: ids.logicalSource,
    sourceGenerationId: ids.generation,
    ownerUserId: ids.owner,
    sessionId: ids.session,
    teamId: ids.team,
    teamWorkspaceId: ids.workspace,
    mode: "continuous",
    maximumSegmentIndex: null,
    maximumSourceOffset: null,
    version: 1,
    lifecycle: "active",
    mutationId: randomUUID(),
    grantedByUserId: ids.owner,
    creatorAuthority: "browser_session:test",
    createdAt: iso,
    updatedAt: iso,
    revokedAt: null,
    revokedByUserId: null,
    revocationReason: null
  };
  const artifact: ConversationSourceArtifactRecord = {
    id: ids.artifact,
    ownerUserId: ids.owner,
    sessionId: ids.session,
    logicalSourceId: ids.logicalSource,
    sourceGenerationId: ids.generation,
    sourceComponentId: "main",
    sourceComponentRole: "primary",
    parentSourceComponentId: null,
    contentFraming: "jsonl",
    replicaRole: "origin_local",
    sourceKind: options?.antigravityFork ? "antigravity" : "codex",
    sourceRuntime: options?.antigravityFork ? "antigravity-cli" : "codex",
    externalSessionId: "redacted-external-session",
    sourceFingerprint: "a".repeat(64),
    artifactFormat: "jsonl",
    artifactFormatVersion: 1,
    sourceAdapterVersion: "codex-transcript-v1",
    lifecycle: "finalized",
    journalStartOffset: options?.completeArtifact === false ? 128 : 0,
    journalStartLine: options?.completeArtifact === false ? 2 : 0,
    liveStartOffset: 0,
    liveStartLine: 0,
    providerCursorOffset: 128,
    providerCursorLine: 2,
    currentSourceLength: 128,
    currentJournalSequence: 0,
    sourceCreatedAt: iso,
    sourceModifiedAt: iso,
    storageProvider: "envelope_db",
    storagePrefix: "must-not-leak/storage-prefix",
    closureHash: null,
    closureManifest: null,
    closureSignature: null,
    sourceSetClosureHash: null,
    sourceSetClosureManifest: null,
    sourceSetClosureSignature: null,
    sourceSetFinalizedAt: null,
    originDeploymentId: "must-not-leak-deployment",
    originDeviceId: "must-not-leak-device",
    originKeyId: "must-not-leak-key",
    originPublicKey: "a".repeat(43),
    originKeyStatus: "active",
    priorGenerationClosure: null,
    redactedSourceLabel: "Codex session",
    createdAt: iso,
    updatedAt: iso,
    finalizedAt: null
  };
  const successor = options?.pendingSuccessor
    ? {
        ...artifact,
        id: randomUUID(),
        sourceGenerationId: randomUUID(),
        lifecycle: options.activeSuccessor
          ? ("active" as const)
          : ("finalized" as const)
      }
    : null;
  const koedHome = mkdtempSync(join(tmpdir(), "koed-team-source-route-"));
  const forkRecords = options?.forkRecords ?? [
    JSON.stringify({
      type: "response_item",
      payload: { role: "user", content: "Fork me" }
    }),
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } })
  ];
  const forkBytes = Buffer.from(`${forkRecords.join("\n")}\n`);
  const forkDigest = createHash("sha256").update(forkBytes).digest("hex");
  const segment: ConversationSourceSegmentRecord = {
    id: ids.segment,
    artifactId: ids.artifact,
    segmentIndex: 0,
    sourceStartOffset: 0,
    sourceEndOffset: options?.successfulFork ? forkBytes.byteLength : 128,
    sourceStartLine: 0,
    sourceEndLine: 2,
    plaintextDigest: options?.successfulFork ? forkDigest : "b".repeat(64),
    ciphertextDigest: "c".repeat(64),
    plaintextSize: options?.successfulFork ? forkBytes.byteLength : 128,
    storedSize: options?.successfulFork ? forkBytes.byteLength : 256,
    storageKey: "must-not-leak-storage-key",
    storageProvider: "envelope_db",
    encryptionEnvelope: { ciphertext: "must-not-leak-ciphertext" },
    signedManifest: { private: "must-not-leak-manifest" },
    originSignature: "d".repeat(86),
    manifestDigest: "e".repeat(64),
    previousContentDigest: null,
    contentDigest: "f".repeat(64),
    createdAt: iso,
    sealedAt: iso
  };
  const sanitizedArtifact: PrivacySanitizedSourceArtifactRecord = {
    id: ids.sanitizedArtifact,
    shareGrantId: ids.shareGrant,
    sourceArtifactId: options?.mismatchedSanitizedArtifact
      ? randomUUID()
      : ids.artifact,
    ownerUserId: ids.owner,
    teamId: ids.team,
    teamWorkspaceId: ids.workspace,
    classifierGenerationId: randomUUID(),
    classifierHash: "1".repeat(64),
    effectivePolicyHash: "2".repeat(64),
    sourceFrontierHash: "3".repeat(64),
    sourceFrontierCursor: forkBytes.byteLength,
    sourceSegmentCount: 1,
    sourceClosureHash: null,
    ownerManifestFingerprint: "4".repeat(64),
    metadataBindingHash: "5".repeat(64),
    artifactBindingHash: "6".repeat(64),
    chunkCount: 1,
    sanitizedByteCount: forkBytes.byteLength,
    format: options?.antigravityFork
      ? antigravitySanitizedTeamSourceFormat
      : "codex_sanitized_ndjson",
    formatVersion: 1,
    status: "ready",
    failureCode: null,
    createdAt: iso,
    readyAt: iso,
    invalidatedAt: null,
    invalidationReasonCode: null
  };
  const sanitizedChunks: Array<{
    record: PrivacySanitizedSourceChunkRecord;
    text: string;
  }> = [
    {
      record: {
        id: ids.sanitizedChunk,
        artifactId: ids.sanitizedArtifact,
        classificationResultId: randomUUID(),
        chunkIndex: 0,
        sourceStartByte: 0,
        sourceEndByte: forkBytes.byteLength,
        sanitizedByteLength: forkBytes.byteLength,
        ownerChunkFingerprint: "7".repeat(64),
        payloadBindingHash: "8".repeat(64)
      },
      text: forkBytes.toString("utf8")
    }
  ];
  let authorized = options?.authorized !== false;
  let consentActive = true;
  let credentialAuthorized = true;
  const sessionId = randomUUID();
  const deviceCredentialId = randomUUID();
  const credentialExpiresAt = new Date(Date.now() + 60 * 60 * 1000);
  const segments = [segment];
  const auditActions: string[] = [];
  let accessReads = 0;
  let manifestReads = 0;
  const repository = {
    async getTeamConversationSourceAccess(
      _actor: unknown,
      input: { sourceArtifactId?: string }
    ) {
      accessReads += 1;
      if (!authorized || !consentActive) return null;
      const selected = input.sourceArtifactId
        ? [artifact, successor].find(
            (entry) => entry?.id === input.sourceArtifactId
          )
        : (successor ?? artifact);
      return selected ? { grant, artifact: selected } : null;
    },
    async getTeamConversationSourceManifest(
      _actor: unknown,
      input: { afterSegmentIndex: number; limit: number }
    ) {
      manifestReads += 1;
      return authorized && consentActive
        ? {
            grant,
            artifact,
            segments: segments
              .filter(
                (candidate) => candidate.segmentIndex > input.afterSegmentIndex
              )
              .slice(0, input.limit)
          }
        : null;
    },
    async getTeamConversationSourceSegment() {
      return authorized && consentActive ? { grant, artifact, segment } : null;
    },
    async recordAuditEvent(input: { action: string }) {
      auditActions.push(input.action);
      return undefined;
    }
  } as unknown as MemorySourceRepository;
  const privacyRepository = {
    async readLatestSanitizedSourceManifestByGrant() {
      return authorized && consentActive
        ? {
            record: sanitizedArtifact,
            chunks: sanitizedChunks.map((chunk) => chunk.record)
          }
        : null;
    },
    async readSanitizedSourceChunkByGrant(input: {
      sanitizedArtifactId: string;
      chunkId: string;
    }) {
      if (
        !authorized ||
        !consentActive ||
        input.sanitizedArtifactId !== sanitizedArtifact.id
      ) {
        return null;
      }
      const chunk = sanitizedChunks.find(
        (candidate) => candidate.record.id === input.chunkId
      );
      return chunk ? { artifact: sanitizedArtifact, chunk } : null;
    }
  } as unknown as PrivacyClassificationRepository;
  let notificationListener:
    | ((message: { channel: string; payload?: string }) => void)
    | null = null;
  let listenerReleaseCount = 0;
  const listenClient = {
    async query() {
      return undefined;
    },
    on(event: "notification" | "error", callback: (value: never) => void) {
      if (event === "notification") {
        notificationListener = callback as typeof notificationListener;
      } else {
        void callback;
      }
    },
    release() {
      listenerReleaseCount += 1;
      notificationListener = null;
    }
  };
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => {
    const statusCode =
      error instanceof z.ZodError
        ? 400
        : typeof error === "object" &&
            error !== null &&
            "statusCode" in error &&
            typeof error.statusCode === "number"
          ? error.statusCode
          : 500;
    reply.status(statusCode).send({
      error: error instanceof Error ? error.message : String(error)
    });
  });
  const sessionUser = async (request: FastifyRequest) => {
    if (!credentialAuthorized) {
      throw Object.assign(new Error("Credential is no longer valid"), {
        statusCode: 401
      });
    }
    if (request.headers.authorization) {
      throw Object.assign(new Error("Session cookie required"), {
        statusCode: 401
      });
    }
    return viewer;
  };
  const context = {
    config: {
      koedHome,
      collaborationRealtime: { cursorSecret: "s".repeat(64) }
    },
    requireRepository: () => repository,
    auth: {
      authenticateSessionOrDeviceCredential: async (
        request: FastifyRequest
      ) => {
        if (/^Bearer /i.test(request.headers.authorization ?? "")) {
          throw Object.assign(
            new Error("API Tokens cannot read Team-shared transcripts"),
            { statusCode: 403 }
          );
        }
        if (options?.credentialKind === "device_credential") {
          if (!/^Koed-Device /i.test(request.headers.authorization ?? "")) {
            throw Object.assign(new Error("Device credential required"), {
              statusCode: 401
            });
          }
          if (!credentialAuthorized) {
            throw Object.assign(new Error("Invalid device credential"), {
              statusCode: 401
            });
          }
          return viewer;
        }
        return sessionUser(request);
      },
      resolveDeviceCredentialContext: async () =>
        credentialAuthorized && options?.credentialKind === "device_credential"
          ? {
              user: viewer,
              credential: {
                id: deviceCredentialId,
                operationFamilies: ["team_workspace_read"],
                expiresAt: credentialExpiresAt.toISOString()
              }
            }
          : null,
      authenticateSessionContext: async (request: FastifyRequest) => ({
        sessionId,
        createdAt: new Date(
          options?.freshSession === false
            ? Date.now() - 60 * 60 * 1000
            : Date.now()
        ),
        expiresAt: credentialExpiresAt,
        user: await sessionUser(request)
      })
    },
    rateLimit: { memoryRead: async () => undefined }
  } as unknown as ApiRouteContext;
  const service = createTeamConversationSourceService({
    app,
    context,
    privacyRepository,
    teamEncryptionProvider: {} as never,
    pool: options?.streaming
      ? {
          async connect() {
            await options.listenerConnectGate;
            return listenClient;
          }
        }
      : null,
    authorizationRecheckMs: options?.authorizationRecheckMs
  });
  await app.ready();
  return {
    app,
    service,
    ids,
    auditActions,
    forkBytes,
    get listenerReleaseCount() {
      return listenerReleaseCount;
    },
    get sourceReadCounts() {
      return { accessReads, manifestReads };
    },
    cleanup() {
      rmSync(koedHome, { recursive: true, force: true });
    },
    appendSegment() {
      const text = `${JSON.stringify({
        type: "event_msg",
        payload: { type: "task_complete", message: "Sanitized append" }
      })}\n`;
      const start = sanitizedArtifact.sourceFrontierCursor;
      const nextArtifactId = randomUUID();
      sanitizedArtifact.id = nextArtifactId;
      sanitizedArtifact.sourceFrontierCursor += Buffer.byteLength(text, "utf8");
      sanitizedArtifact.sourceSegmentCount += 1;
      sanitizedArtifact.sourceFrontierHash = createHash("sha256")
        .update(`${nextArtifactId}:${sanitizedArtifact.sourceFrontierCursor}`)
        .digest("hex");
      for (const prior of sanitizedChunks) {
        prior.record.id = randomUUID();
        prior.record.artifactId = nextArtifactId;
      }
      const sanitized = {
        record: {
          ...sanitizedChunks[0]!.record,
          id: randomUUID(),
          artifactId: nextArtifactId,
          classificationResultId: randomUUID(),
          chunkIndex: sanitizedChunks.length,
          sourceStartByte: start,
          sourceEndByte: sanitizedArtifact.sourceFrontierCursor,
          sanitizedByteLength: Buffer.byteLength(text, "utf8"),
          ownerChunkFingerprint: "9".repeat(64),
          payloadBindingHash: "a".repeat(64)
        },
        text
      };
      sanitizedChunks.push(sanitized);
      sanitizedArtifact.chunkCount = sanitizedChunks.length;
      sanitizedArtifact.sanitizedByteCount = sanitizedChunks.reduce(
        (total, chunk) => total + chunk.record.sanitizedByteLength,
        0
      );
      const next = {
        ...segment,
        id: randomUUID(),
        segmentIndex: 1,
        sourceStartOffset: 128,
        sourceEndOffset: 256,
        sourceStartLine: 2,
        sourceEndLine: 4,
        previousContentDigest: segment.contentDigest,
        contentDigest: "1".repeat(64)
      };
      segments.push(next);
      return next;
    },
    corruptDigest() {
      sanitizedChunks[0]!.text = "not-json\n";
    },
    appendBrokenChainSegment() {
      const next = this.appendSegment();
      sanitizedChunks[1]!.record.chunkIndex += 1;
      return next;
    },
    rotatePrivacyGeneration() {
      sanitizedArtifact.classifierHash = "b".repeat(64);
    },
    publishSuccessor() {
      if (!successor) throw new Error("No pending successor");
      sanitizedArtifact.id = randomUUID();
      sanitizedArtifact.sourceArtifactId = successor.id;
      for (const chunk of sanitizedChunks) {
        chunk.record.id = randomUUID();
        chunk.record.artifactId = sanitizedArtifact.id;
      }
    },
    revoke() {
      authorized = false;
    },
    expireConsent() {
      consentActive = false;
    },
    revokeCredential() {
      credentialAuthorized = false;
    },
    notify(input?: { shareGrantId?: string }) {
      notificationListener?.({
        channel: "koed_team_conversation_source",
        payload: JSON.stringify({
          shareGrantId: input?.shareGrantId ?? ids.shareGrant
        })
      });
    },
    notifyTeam() {
      notificationListener?.({
        channel: "koed_collaboration_realtime",
        payload: JSON.stringify({ teamId: ids.team })
      });
    }
  };
};

describe("Team Conversation source routes", () => {
  it("releases a listener connection that completes during shutdown", async () => {
    let releaseConnect: (() => void) | null = null;
    const listenerConnectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const fixture = await buildFixture({
      streaming: true,
      listenerConnectGate
    });

    const closing = fixture.service.close();
    releaseConnect!();
    await closing;

    expect(fixture.listenerReleaseCount).toBe(1);
    await fixture.app.close();
    fixture.cleanup();
  });

  it.each([false, true])(
    "pushes publications and revokes source streams without polling (pending successor: %s)",
    async (pendingSuccessor) => {
      const fixture = await buildFixture({ streaming: true, pendingSuccessor });
      const baseUrl = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
      const controller = new AbortController();
      const response = await fetch(
        `${baseUrl}/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/stream`,
        { signal: controller.signal }
      );
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";
      const readUntil = async (needle: string) => {
        const deadline = Date.now() + 2_000;
        while (!received.includes(needle)) {
          if (Date.now() > deadline) {
            throw new Error(
              `Timed out waiting for source stream event: ${needle}`
            );
          }
          const read = await reader.read();
          if (read.done) break;
          received += decoder.decode(read.value, { stream: true });
        }
        expect(received).toContain(needle);
      };

      await readUntil('"segmentIndex":0');
      if (pendingSuccessor) {
        fixture.publishSuccessor();
        fixture.notify();
        await readUntil("event: generation_changed");
      } else {
        fixture.appendSegment();
        fixture.notify();
        await readUntil('"segmentIndex":1');
      }
      fixture.revoke();
      fixture.notifyTeam();
      await readUntil('"reason":"access_revoked"');
      expect(received).toContain("event: ready");
      expect(received).toContain("event: segment_available");
      expect(received).toContain("event: closed");
      expect(fixture.auditActions).toEqual([
        "team_conversation_source.stream_opened",
        "team_conversation_source.stream_authorization_lost"
      ]);

      controller.abort();
      await fixture.service.close();
      await fixture.app.close();
      fixture.cleanup();
    }
  );

  it.each(["session", "device_credential"] as const)(
    "closes an idle source stream when its %s is revoked",
    async (credentialKind) => {
      const fixture = await buildFixture({
        streaming: true,
        credentialKind,
        authorizationRecheckMs: 10
      });
      const baseUrl = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
      const controller = new AbortController();
      const response = await fetch(
        `${baseUrl}/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/stream`,
        {
          signal: controller.signal,
          headers:
            credentialKind === "device_credential"
              ? { authorization: "Koed-Device fixture:secret" }
              : undefined
        }
      );
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";
      while (!received.includes('"segmentIndex":0')) {
        const read = await reader.read();
        if (read.done) break;
        received += decoder.decode(read.value, { stream: true });
      }

      fixture.revokeCredential();
      const deadline = Date.now() + 2_000;
      while (!received.includes('"reason":"access_revoked"')) {
        if (Date.now() > deadline) {
          throw new Error("Timed out waiting for credential revocation");
        }
        const read = await reader.read();
        if (read.done) break;
        received += decoder.decode(read.value, { stream: true });
      }
      expect(received).toContain('"reason":"access_revoked"');
      expect(fixture.auditActions).toEqual([
        "team_conversation_source.stream_opened",
        "team_conversation_source.stream_authorization_lost"
      ]);

      controller.abort();
      await fixture.service.close();
      await fixture.app.close();
      fixture.cleanup();
    }
  );

  it("closes an idle source stream after owner consent expires", async () => {
    const fixture = await buildFixture({
      streaming: true,
      authorizationRecheckMs: 10
    });
    const baseUrl = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const response = await fetch(
      `${baseUrl}/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/stream`,
      { signal: controller.signal }
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    while (!received.includes('"segmentIndex":0')) {
      const read = await reader.read();
      if (read.done) break;
      received += decoder.decode(read.value, { stream: true });
    }

    fixture.expireConsent();
    const deadline = Date.now() + 2_000;
    while (!received.includes('"reason":"access_revoked"')) {
      if (Date.now() > deadline) {
        throw new Error("Timed out waiting for consent expiry");
      }
      const read = await reader.read();
      if (read.done) break;
      received += decoder.decode(read.value, { stream: true });
    }
    expect(received).toContain('"reason":"access_revoked"');

    controller.abort();
    await fixture.service.close();
    await fixture.app.close();
    fixture.cleanup();
  });

  it("routes source notifications without waking unrelated streams", async () => {
    const fixture = await buildFixture({ streaming: true });
    const baseUrl = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const response = await fetch(
      `${baseUrl}/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/stream`,
      { signal: controller.signal }
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    while (!received.includes('"segmentIndex":0')) {
      const read = await reader.read();
      if (read.done) break;
      received += decoder.decode(read.value, { stream: true });
    }
    const before = fixture.sourceReadCounts;

    fixture.notify({ shareGrantId: randomUUID() });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.sourceReadCounts).toEqual(before);

    controller.abort();
    await fixture.service.close();
    await fixture.app.close();
    fixture.cleanup();
  });

  it("replays source changes committed before the listener is ready", async () => {
    let releaseConnect: (() => void) | null = null;
    const listenerConnectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const fixture = await buildFixture({
      streaming: true,
      listenerConnectGate
    });
    const baseUrl = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const response = await fetch(
      `${baseUrl}/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/stream`,
      { signal: controller.signal }
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    while (!received.includes('"segmentIndex":0')) {
      const read = await reader.read();
      if (read.done) break;
      received += decoder.decode(read.value, { stream: true });
    }

    fixture.appendSegment();
    releaseConnect!();
    const deadline = Date.now() + 2_000;
    while (!received.includes('"segmentIndex":1') && Date.now() < deadline) {
      const read = await reader.read();
      if (read.done) break;
      received += decoder.decode(read.value, { stream: true });
    }
    expect(received).toContain('"segmentIndex":1');

    controller.abort();
    await fixture.service.close();
    await fixture.app.close();
    fixture.cleanup();
  });

  it("returns a redacted manifest to an authorized Team viewer", async () => {
    const fixture = await buildFixture();
    const response = await fixture.app.inject({
      method: "GET",
      url: `/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/manifest`
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      transcriptAccess: {
        shareGrantId: fixture.ids.shareGrant,
        mode: "continuous"
      },
      artifact: {
        id: fixture.ids.sanitizedArtifact,
        classifierHash: "1".repeat(64),
        effectivePolicyHash: "2".repeat(64)
      },
      segments: [{ id: fixture.ids.sanitizedChunk, segmentIndex: 0 }]
    });
    for (const secret of [
      "storage-prefix",
      "storage-key",
      "ciphertext",
      "originDeploymentId",
      "originDeviceId",
      "originKeyId",
      "externalSessionId"
    ]) {
      expect(response.body).not.toContain(secret);
    }
    const segment = await fixture.app.inject({
      method: "GET",
      url: `/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/segments/${fixture.ids.sanitizedChunk}`
    });
    expect(segment.statusCode).toBe(200);
    expect(segment.headers["x-koed-privacy-classifier-hash"]).toBe(
      "1".repeat(64)
    );
    expect(segment.headers["x-koed-privacy-policy-hash"]).toBe("2".repeat(64));
    await fixture.service.close();
    await fixture.app.close();
    fixture.cleanup();
  });

  it("fails closed for API Tokens, unauthorized viewers, and unavailable streaming", async () => {
    const authorized = await buildFixture();
    const bearer = await authorized.app.inject({
      method: "GET",
      url: `/v1/shared-memory/share-grants/${authorized.ids.shareGrant}/transcript/manifest`,
      headers: { authorization: "Bearer personal-token" }
    });
    const stream = await authorized.app.inject({
      method: "GET",
      url: `/v1/shared-memory/share-grants/${authorized.ids.shareGrant}/transcript/stream`
    });
    const unauthorized = await buildFixture({ authorized: false });
    const absent = await unauthorized.app.inject({
      method: "GET",
      url: `/v1/shared-memory/share-grants/${unauthorized.ids.shareGrant}/transcript/manifest`
    });

    expect([bearer.statusCode, stream.statusCode, absent.statusCode]).toEqual([
      403, 503, 404
    ]);
    expect(unauthorized.auditActions).toEqual([
      "team_conversation_source.access_denied"
    ]);
    await authorized.service.close();
    await authorized.app.close();
    await unauthorized.service.close();
    await unauthorized.app.close();
    authorized.cleanup();
    unauthorized.cleanup();
  });

  it("binds opaque live cursors to the viewer and Share Grant", async () => {
    const fixture = await buildFixture({ streaming: true });
    const baseUrl = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const response = await fetch(
      `${baseUrl}/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/stream`,
      { signal: controller.signal }
    );
    const reader = response.body!.getReader();
    let body = "";
    while (!/^id: /m.test(body)) {
      const { value, done } = await reader.read();
      if (done) break;
      body += new TextDecoder().decode(value);
    }
    const cursor = /^id: (.+)$/m.exec(body)?.[1];
    expect(cursor).toBeTruthy();
    controller.abort();

    fixture.appendSegment();
    const resumeController = new AbortController();
    const resumed = await fetch(
      `${baseUrl}/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/stream?cursor=${encodeURIComponent(cursor!)}`,
      { signal: resumeController.signal }
    );
    const resumedReader = resumed.body!.getReader();
    let resumedBody = "";
    while (!resumedBody.includes('"segmentIndex":1')) {
      const { value, done } = await resumedReader.read();
      if (done) break;
      resumedBody += new TextDecoder().decode(value);
    }
    expect(resumedBody).toContain('"segmentIndex":1');
    expect(resumedBody).not.toContain('"segmentIndex":0');
    expect(resumedBody).not.toContain("generation_changed");
    resumeController.abort();

    const expiredCursor = sealOpaqueCursor({
      secret: "s".repeat(64),
      prefix: "tcs1",
      domain: "team-conversation-source",
      payload: {
        version: 1,
        viewerHash: createHash("sha256")
          .update(
            `koed:team-conversation-source-viewer:v1\n${fixture.ids.viewer}`
          )
          .digest("hex"),
        shareGrantId: fixture.ids.shareGrant,
        sourceArtifactId: fixture.ids.artifact,
        segmentIndex: 0,
        sourceEndByte: fixture.forkBytes.byteLength,
        classifierHash: "1".repeat(64),
        effectivePolicyHash: "2".repeat(64),
        expiresAt: Date.now() - 1
      }
    });

    const tampered = await fixture.app.inject({
      method: "GET",
      url: `/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/stream?cursor=${encodeURIComponent(`${cursor}x`)}`
    });
    const crossGrant = await fixture.app.inject({
      method: "GET",
      url: `/v1/shared-memory/share-grants/${randomUUID()}/transcript/stream?cursor=${encodeURIComponent(cursor!)}`
    });
    const expired = await fixture.app.inject({
      method: "GET",
      url: `/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/stream?cursor=${encodeURIComponent(expiredCursor)}`
    });
    expect([
      tampered.statusCode,
      crossGrant.statusCode,
      expired.statusCode
    ]).toEqual([400, 400, 410]);

    await fixture.service.close();
    await fixture.app.close();
    fixture.cleanup();
  });

  it("resets an active stream only when its stable privacy generation changes", async () => {
    const fixture = await buildFixture({ streaming: true });
    const baseUrl = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const response = await fetch(
      `${baseUrl}/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/stream`,
      { signal: controller.signal }
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    while (!received.includes('"segmentIndex":0')) {
      const read = await reader.read();
      if (read.done) break;
      received += decoder.decode(read.value, { stream: true });
    }

    fixture.rotatePrivacyGeneration();
    fixture.notify();
    const deadline = Date.now() + 2_000;
    while (
      (!received.includes("generation_changed") ||
        (received.match(/"segmentIndex":0/g)?.length ?? 0) < 2) &&
      Date.now() < deadline
    ) {
      const read = await reader.read();
      if (read.done) break;
      received += decoder.decode(read.value, { stream: true });
    }

    expect(received).toContain("generation_changed");
    expect(received.match(/"segmentIndex":0/g)).toHaveLength(2);

    controller.abort();
    await fixture.service.close();
    await fixture.app.close();
    fixture.cleanup();
  });

  it("requires a fresh browser session and POST for fork snapshot export", async () => {
    const stale = await buildFixture({
      freshSession: false,
      completeArtifact: false
    });
    const staleResponse = await stale.app.inject({
      method: "POST",
      url: `/v1/shared-memory/share-grants/${stale.ids.shareGrant}/transcript/fork-snapshot`,
      payload: { expectedSourceGenerationId: stale.ids.generation }
    });
    const getResponse = await stale.app.inject({
      method: "GET",
      url: `/v1/shared-memory/share-grants/${stale.ids.shareGrant}/transcript/fork-snapshot`
    });
    const fresh = await buildFixture({ completeArtifact: false });
    const incomplete = await fresh.app.inject({
      method: "POST",
      url: `/v1/shared-memory/share-grants/${fresh.ids.shareGrant}/transcript/fork-snapshot`,
      payload: { expectedSourceGenerationId: fresh.ids.generation }
    });

    expect(staleResponse.statusCode).toBe(403);
    expect(getResponse.statusCode).toBe(404);
    expect(incomplete.statusCode).toBe(409);
    await stale.service.close();
    await stale.app.close();
    await fresh.service.close();
    await fresh.app.close();
    stale.cleanup();
    fresh.cleanup();
  });

  it("exports an exact verified snapshot of the expected source generation", async () => {
    const fixture = await buildFixture({ successfulFork: true });
    const response = await fixture.app.inject({
      method: "POST",
      url: `/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/fork-snapshot`,
      payload: { expectedSourceGenerationId: fixture.ids.generation }
    });

    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(fixture.forkBytes);
    expect(response.headers["x-koed-parent-session-id"]).toBe(
      fixture.ids.session
    );
    expect(response.headers["x-koed-snapshot-digest"]).toBe(
      createHash("sha256").update(fixture.forkBytes).digest("hex")
    );
    expect(response.headers["x-koed-privacy-classifier-hash"]).toBe(
      "1".repeat(64)
    );
    expect(response.headers["x-koed-privacy-policy-hash"]).toBe("2".repeat(64));
    expect(fixture.auditActions).toEqual([
      "team_conversation_source.fork_snapshot_exported"
    ]);
    await fixture.service.close();
    await fixture.app.close();
    fixture.cleanup();
  });

  it.each([
    {
      ending: { type: antigravityTurnCompletionEvent, role: "system" },
      status: 200
    },
    {
      ending: { type: "message", actor: "assistant", text: "Done." },
      status: 409
    },
    {
      ending: { type: "event_msg", payload: { type: "task_complete" } },
      status: 409
    },
    {
      ending: {
        type: antigravityTurnCompletionEvent,
        role: "system",
        note: "arbitrary"
      },
      status: 409
    }
  ])(
    "forks only an Antigravity derivative ending in the verified structural marker ($status)",
    async ({ ending, status }) => {
      const fixture = await buildFixture({
        successfulFork: true,
        antigravityFork: true,
        forkRecords: [
          JSON.stringify({ type: "message", actor: "user", text: "Question." }),
          JSON.stringify(ending)
        ]
      });
      try {
        const response = await fixture.app.inject({
          method: "POST",
          url: `/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/fork-snapshot`,
          payload: { expectedSourceGenerationId: fixture.ids.generation }
        });
        expect(response.statusCode, response.body).toBe(status);
        if (status === 200)
          expect(response.rawPayload).toEqual(fixture.forkBytes);
        else expect(fixture.auditActions).toEqual([]);
      } finally {
        await fixture.service.close();
        await fixture.app.close();
        fixture.cleanup();
      }
    }
  );

  it("rejects a fork manifest from a different source artifact", async () => {
    const fixture = await buildFixture({
      successfulFork: true,
      mismatchedSanitizedArtifact: true
    });
    const response = await fixture.app.inject({
      method: "POST",
      url: `/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript/fork-snapshot`,
      payload: { expectedSourceGenerationId: fixture.ids.generation }
    });

    expect(response.statusCode).toBe(409);
    expect(fixture.auditActions).toEqual([]);
    await fixture.service.close();
    await fixture.app.close();
    fixture.cleanup();
  });

  it("keeps the authorized completed publication during successor classification", async () => {
    const fixture = await buildFixture({
      successfulFork: true,
      pendingSuccessor: true,
      activeSuccessor: true
    });
    const url = `/v1/shared-memory/share-grants/${fixture.ids.shareGrant}/transcript`;
    try {
      const pending = await fixture.app.inject({
        method: "GET",
        url: `${url}/manifest`
      });
      expect(pending.statusCode, pending.body).toBe(200);
      const { id: expectedSanitizedArtifactId } = pending.json().artifact;
      expect(expectedSanitizedArtifactId).toBe(fixture.ids.sanitizedArtifact);
      expect(pending.body).not.toContain(fixture.ids.generation);
      const chunk = await fixture.app.inject({
        method: "GET",
        url: `${url}/segments/${fixture.ids.sanitizedChunk}`
      });
      expect(chunk.statusCode, chunk.body).toBe(200);
      expect(chunk.rawPayload).toEqual(fixture.forkBytes);
      const fork = () =>
        fixture.app.inject({
          method: "POST",
          url: `${url}/fork-snapshot`,
          payload: { expectedSanitizedArtifactId }
        });
      expect((await fork()).statusCode).toBe(200);

      fixture.publishSuccessor();
      const published = await fixture.app.inject({
        method: "GET",
        url: `${url}/manifest`
      });
      expect(published.statusCode, published.body).toBe(200);
      expect(published.json().artifact.id).not.toBe(
        fixture.ids.sanitizedArtifact
      );
      expect((await fork()).statusCode).toBe(409);
      const activeFork = await fixture.app.inject({
        method: "POST",
        url: `${url}/fork-snapshot`,
        payload: { expectedSanitizedArtifactId: published.json().artifact.id }
      });
      expect(activeFork.statusCode).toBe(409);
      const stale = await fixture.app.inject({
        method: "GET",
        url: `${url}/segments/${fixture.ids.sanitizedChunk}`
      });
      expect(stale.statusCode).toBe(404);
    } finally {
      await fixture.service.close();
      await fixture.app.close();
      fixture.cleanup();
    }
  });

  it("rejects malformed sanitized JSONL and incomplete sanitized snapshots", async () => {
    const digest = await buildFixture({ successfulFork: true });
    digest.corruptDigest();
    const wrongDigest = await digest.app.inject({
      method: "POST",
      url: `/v1/shared-memory/share-grants/${digest.ids.shareGrant}/transcript/fork-snapshot`,
      payload: { expectedSourceGenerationId: digest.ids.generation }
    });

    const malformed = await buildFixture({
      successfulFork: true,
      forkRecords: [
        "not-json",
        JSON.stringify({
          type: "event_msg",
          payload: { type: "task_complete" }
        })
      ]
    });
    const malformedJsonl = await malformed.app.inject({
      method: "POST",
      url: `/v1/shared-memory/share-grants/${malformed.ids.shareGrant}/transcript/fork-snapshot`,
      payload: { expectedSourceGenerationId: malformed.ids.generation }
    });

    const chain = await buildFixture({ successfulFork: true });
    chain.appendBrokenChainSegment();
    const reordered = await chain.app.inject({
      method: "POST",
      url: `/v1/shared-memory/share-grants/${chain.ids.shareGrant}/transcript/fork-snapshot`,
      payload: { expectedSourceGenerationId: chain.ids.generation }
    });

    expect([
      wrongDigest.statusCode,
      malformedJsonl.statusCode,
      reordered.statusCode
    ]).toEqual([409, 409, 409]);
    for (const fixture of [digest, malformed, chain]) {
      await fixture.service.close();
      await fixture.app.close();
      fixture.cleanup();
    }
  });
});
