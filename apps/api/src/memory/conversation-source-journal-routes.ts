import {
  captureGrokBuildTurn,
  prepareGrokBuildHistory,
  registerGrokBuildCaller
} from "./grok-build-journal.js";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ConversationSourceSegmentRecord } from "@koed-labs/db";
import { readAntigravityHistoricalImportConsent } from "@koed-labs/shared/ai-client-connections";
import {
  antigravityAppSourceAdapter,
  antigravityWorkspaceMetadataSchema,
  antigravityCaptureScopeSchema,
  antigravityCaptureScopeRewriteDigest,
  isHistoricalPrefixComponent,
  liveOnlyHistoryPrefix,
  antigravityBackfillLimit,
  antigravitySourceIdentity,
  findAntigravitySourceAdapter,
  findGrokBuildSourceAdapter,
  isAntigravityLiveSource,
  readAttestedAntigravityTurn,
  captureResumeRewriteSourceKind,
  calculateConversationSourceComponentSetDigest,
  calculateConversationSourceReplicationContentDigest,
  calculateConversationSourceReplicationManifestDigest,
  canonicalizeConversationSourceReplicationManifest,
  canonicalizeConversationSourceSetClosureManifest,
  createDeviceBoundSourceSigner,
  decryptEnvelopeToUtf8,
  exportConversationSourceReplicationPublicKey,
  importConversationSourceReplicationPublicKey,
  parseConversationSourceReplicationSegmentEnvelope,
  conversationSourceRewriteGenerationId,
  signStoredConversationSourceClosure,
  type ConversationSourceSetClosureManifest,
  type DeviceBoundSourceSigner,
  type EncryptedPayloadEnvelope,
  type ConversationSourceReplicationManifest,
  type AntigravitySourceAdapter,
  type AntigravityCaptureScope
} from "@koed-labs/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ApiRouteContext } from "../server/context.js";
import {
  conversationSourceArtifactLookupSchema,
  conversationSourceArtifactFinalizeSchema,
  conversationSourceArtifactParamsSchema,
  conversationSourceArtifactSchema,
  conversationSourceCursorLookupSchema,
  conversationSourceCursorSchema,
  conversationSourceGenerationParamsSchema,
  conversationSourceGenerationLookupSchema,
  conversationSourceSegmentAppendSchema,
  conversationSourceSegmentListSchema,
  conversationSourceSegmentParamsSchema,
  conversationSourceSuccessorGenerationSchema
} from "./conversation-source-journal-schemas.js";
import {
  createFilesystemConversationSourceStorage,
  type ConversationSourceStorage
} from "./conversation-source-storage.js";

const localProfiles = new Set(["developer", "local_personal"]);
const MAXIMUM_SEGMENT_BYTES = 16 * 1024 * 1024;
const MAXIMUM_SEGMENT_BASE64_BYTES = Math.ceil(MAXIMUM_SEGMENT_BYTES / 3) * 4;

export const requireAntigravityHistoricalImportConsent = (
  koedHome: string,
  sourceKind: string,
  consentId: string | undefined
): void => {
  const source = findAntigravitySourceAdapter(sourceKind);
  if (!source) {
    if (consentId)
      throw Object.assign(
        new Error(
          "Antigravity history authorization does not apply to this source"
        ),
        { statusCode: 400 }
      );
    return;
  }
  if (
    !consentId ||
    readAntigravityHistoricalImportConsent(koedHome, source.sourceKind)?.id !==
      consentId
  )
    throw Object.assign(
      new Error("Antigravity Historical Import is not authorized"),
      {
        statusCode: 409,
        code: "antigravity_historical_consent_required"
      }
    );
};

export const requireConversationSourceJournalSurface = async (
  context: ApiRouteContext,
  request: FastifyRequest
): Promise<void> => {
  if (localProfiles.has(context.config.deploymentProfile)) return;
  if (!context.config.remoteMcp?.enabled) {
    throw Object.assign(
      new Error("Conversation source journal is local-only"),
      {
        statusCode: 404
      }
    );
  }
  const principal = await context.auth.resolveDelegatedPrincipal(request);
  if (!principal?.scopes.includes("koed:capture")) {
    throw Object.assign(new Error("Delegated capture authorization required"), {
      statusCode: 403
    });
  }
  if (!context.encryption.envelopeEncryptionProvider) {
    throw Object.assign(
      new Error("Encrypted conversation source storage is unavailable"),
      { statusCode: 503 }
    );
  }
};

const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

const requireHostedAntigravityLiveJournal = (
  source: {
    sourceComponentId: string;
    sourceComponentRole: string;
    journalStartOffset: number;
    journalStartLine: number;
    liveStartOffset: number;
    liveStartLine: number;
  },
  historyConsent?: string
): void => {
  if (!isAntigravityLiveSource(source) || historyConsent !== undefined)
    throw Object.assign(
      new Error("Hosted Antigravity Capture accepts only future live source"),
      { statusCode: 409, code: "antigravity_hosted_history_unavailable" }
    );
};

export const requireAntigravityWorkspaceIdentity = (
  source: AntigravitySourceAdapter,
  externalSessionId: string,
  fingerprint: string,
  session: { cwd?: string | null; metadata?: Record<string, unknown> }
): readonly string[] => {
  const metadata = antigravityWorkspaceMetadataSchema.safeParse(
    session.metadata ?? {}
  );
  const paths =
    metadata.data?.antigravityWorkspacePaths ??
    metadata.data?.antigravityAppWorkspacePaths;
  const cwd = session.cwd ?? undefined;
  if (
    !metadata.success ||
    (metadata.data.antigravityAppWorkspacePaths &&
      source !== antigravityAppSourceAdapter) ||
    (paths && (!cwd || !paths.includes(cwd))) ||
    fingerprint !==
      sha256(
        Buffer.from(
          antigravitySourceIdentity(source, externalSessionId, cwd, paths)
        )
      )
  )
    throw Object.assign(
      new Error("Antigravity source Folder identity changed"),
      { statusCode: 409 }
    );
  return paths ?? [];
};

const antigravityCaptureFolders = (scope: AntigravityCaptureScope) =>
  scope.workspacePaths ?? (scope.cwd === null ? [] : [scope.cwd]);

const requireAntigravityGenerationScope = (
  adapter: AntigravitySourceAdapter,
  artifact: {
    externalSessionId: string;
    sourceFingerprint: string;
    antigravityCaptureScope?: AntigravityCaptureScope;
  },
  session: { cwd?: string | null; metadata?: Record<string, unknown> }
): AntigravityCaptureScope => {
  if (artifact.antigravityCaptureScope !== undefined) {
    const result = antigravityCaptureScopeSchema.safeParse(
      artifact.antigravityCaptureScope
    );
    if (
      result.success &&
      (adapter === antigravityAppSourceAdapter || result.data.cwd !== null)
    )
      return result.data;
    throw Object.assign(
      new Error("Antigravity generation Capture scope is invalid"),
      { statusCode: 409 }
    );
  }
  const paths = requireAntigravityWorkspaceIdentity(
    adapter,
    artifact.externalSessionId,
    artifact.sourceFingerprint,
    session
  );
  return {
    cwd: session.cwd ?? null,
    ...(paths.length ? { workspacePaths: [...paths] } : {})
  };
};

const decodeCanonicalBase64 = (encoded: string): Uint8Array => {
  if (
    encoded.length === 0 ||
    encoded.length > MAXIMUM_SEGMENT_BASE64_BYTES ||
    encoded.length % 4 !== 0
  ) {
    throw Object.assign(
      new Error("Conversation source segment encoding is invalid"),
      { statusCode: 400 }
    );
  }
  let padding = 0;
  if (encoded.endsWith("==")) padding = 2;
  else if (encoded.endsWith("=")) padding = 1;
  const contentLength = encoded.length - padding;
  for (let index = 0; index < encoded.length; index += 1) {
    const code = encoded.charCodeAt(index);
    const validContent =
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39) ||
      code === 0x2b ||
      code === 0x2f;
    if (
      (index < contentLength && !validContent) ||
      (index >= contentLength && code !== 0x3d)
    ) {
      throw Object.assign(
        new Error("Conversation source segment encoding is invalid"),
        { statusCode: 400 }
      );
    }
  }
  const bytes = Buffer.from(encoded, "base64");
  if (
    bytes.byteLength > MAXIMUM_SEGMENT_BYTES ||
    Buffer.from(bytes).toString("base64") !== encoded
  ) {
    throw Object.assign(
      new Error("Conversation source segment encoding is non-canonical"),
      { statusCode: 400 }
    );
  }
  return bytes;
};

const decodeCompleteJsonlSegment = (
  bytesBase64: string,
  expectedSize: number,
  expectedDigest: string,
  expectedLineCount: number
): Uint8Array => {
  const bytes = decodeCanonicalBase64(bytesBase64);
  if (
    bytes.byteLength !== expectedSize ||
    bytes.byteLength === 0 ||
    bytes.byteLength > MAXIMUM_SEGMENT_BYTES ||
    bytes.at(-1) !== 0x0a ||
    sha256(bytes) !== expectedDigest
  ) {
    throw Object.assign(new Error("Conversation source segment is invalid"), {
      statusCode: 400
    });
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw Object.assign(
      new Error("Conversation source segment is not valid UTF-8"),
      { statusCode: 400 }
    );
  }
  const lines = text.split(/\n/).slice(0, -1);
  if (
    lines.length !== expectedLineCount ||
    lines.some((line) => !line.trim())
  ) {
    throw Object.assign(
      new Error("Conversation source segment line range is invalid"),
      { statusCode: 400 }
    );
  }
  try {
    for (const line of lines) JSON.parse(line.replace(/\r$/, ""));
  } catch {
    throw Object.assign(
      new Error("Conversation source segment contains malformed JSONL"),
      { statusCode: 400 }
    );
  }
  return bytes;
};

const decodeImmutableBlobSegment = (
  bytesBase64: string,
  expectedSize: number,
  expectedDigest: string
): Uint8Array => {
  const bytes = decodeCanonicalBase64(bytesBase64);
  if (
    bytes.byteLength !== expectedSize ||
    bytes.byteLength === 0 ||
    sha256(bytes) !== expectedDigest
  ) {
    throw Object.assign(
      new Error("Conversation source immutable blob is invalid"),
      { statusCode: 400 }
    );
  }
  return bytes;
};

const safeSegment = (segment: ConversationSourceSegmentRecord) => {
  const { storageKey, encryptionEnvelope, ...safe } = segment;
  void storageKey;
  void encryptionEnvelope;
  return safe;
};

export const readConversationSourceSegmentBytes = async (
  context: ApiRouteContext,
  storage: ConversationSourceStorage | undefined,
  segment: ConversationSourceSegmentRecord
): Promise<Uint8Array> => {
  if (
    !localProfiles.has(context.config.deploymentProfile) &&
    segment.storageProvider !== "envelope_db"
  ) {
    throw Object.assign(
      new Error("Hosted conversation source storage must be encrypted"),
      { statusCode: 409 }
    );
  }
  if (storage && segment.storageProvider === storage.provider) {
    return storage.read({
      storageKey: segment.storageKey,
      expectedDigest: segment.plaintextDigest,
      maximumBytes: MAXIMUM_SEGMENT_BYTES
    });
  }
  if (segment.storageProvider !== "envelope_db") {
    throw Object.assign(
      new Error("Conversation source storage provider is unsupported"),
      { statusCode: 409 }
    );
  }
  const provider = context.encryption.envelopeEncryptionProvider;
  if (!provider || !segment.encryptionEnvelope) {
    throw Object.assign(
      new Error("Conversation source envelope is unavailable"),
      { statusCode: 503 }
    );
  }
  const restored = parseConversationSourceReplicationSegmentEnvelope(
    JSON.parse(
      await decryptEnvelopeToUtf8(
        provider,
        segment.encryptionEnvelope as unknown as EncryptedPayloadEnvelope
      )
    ) as unknown
  );
  const manifest = restored.signedManifest.manifest;
  if (
    manifest.segmentIndex !== segment.segmentIndex ||
    manifest.startByteCursor !== segment.sourceStartOffset ||
    manifest.endByteCursor !== segment.sourceEndOffset ||
    manifest.startItemCursor !== segment.sourceStartLine ||
    manifest.endItemCursor !== segment.sourceEndLine ||
    manifest.plaintextDigest !== segment.plaintextDigest ||
    restored.signedManifest.signature !== segment.originSignature ||
    calculateConversationSourceReplicationManifestDigest(manifest) !==
      segment.manifestDigest ||
    calculateConversationSourceReplicationContentDigest(
      restored.signedManifest
    ) !== segment.contentDigest
  ) {
    throw Object.assign(
      new Error("Conversation source envelope identity is invalid"),
      { statusCode: 409 }
    );
  }
  const bytes = Buffer.from(restored.plaintextBytes, "base64url");
  if (
    bytes.toString("base64url") !== restored.plaintextBytes ||
    bytes.byteLength !== segment.plaintextSize ||
    bytes.byteLength > MAXIMUM_SEGMENT_BYTES ||
    sha256(bytes) !== segment.plaintextDigest
  ) {
    throw Object.assign(
      new Error("Conversation source envelope content is invalid"),
      { statusCode: 409 }
    );
  }
  return bytes;
};

export type ConversationSourceSignerFactory = (input: {
  koedHome: string;
  sourceGenerationId: string;
  originKeyId: string;
}) => DeviceBoundSourceSigner;

export const registerConversationSourceJournalRoutes = (
  app: FastifyInstance,
  context: ApiRouteContext,
  storage?: ConversationSourceStorage,
  sourceSignerFactory: ConversationSourceSignerFactory = createDeviceBoundSourceSigner
): void => {
  const hosted = !localProfiles.has(context.config.deploymentProfile);
  const sourceStorage =
    storage ??
    (hosted
      ? undefined
      : createFilesystemConversationSourceStorage(context.config.koedHome));
  if (!hosted && sourceStorage)
    app.post(
      "/v1/conversation-source-artifacts/grok-build/history",
      { preHandler: context.rateLimit.sourceJournal },
      async (request) => {
        const user = await context.auth.authenticateApiToken(request);
        return prepareGrokBuildHistory(
          context,
          sourceStorage,
          sourceSignerFactory,
          user.id,
          request.body
        );
      }
    );
  if (!hosted && sourceStorage)
    app.post(
      "/v1/conversation-source-artifacts/grok-build",
      {
        preHandler: context.rateLimit.sourceJournal,
        bodyLimit: 6 * 1024 * 1024
      },
      async (request) => {
        const user = await context.auth.authenticateApiToken(request);
        return captureGrokBuildTurn(
          context,
          sourceStorage,
          sourceSignerFactory,
          user.id,
          request.body
        );
      }
    );
  if (!hosted)
    app.post(
      "/v1/conversation-source-artifacts/grok-build/caller",
      { preHandler: context.rateLimit.sourceJournal },
      async (request) => {
        const user = await context.auth.authenticateApiToken(request);
        return registerGrokBuildCaller(context, user.id, request.body);
      }
    );
  const requireGenericSource = (source?: { sourceKind: string } | null) => {
    if (findGrokBuildSourceAdapter(source?.sourceKind))
      throw Object.assign(
        new Error("Grok Build requires a verified local turn"),
        { statusCode: 409 }
      );
  };
  const requireJournalCapturePolicy = async (
    userId: string,
    input: { sessionId?: string; projectId?: string; threadId?: string },
    requireUniformProjectCapture = false
  ) => {
    const repo = context.requireRepository();
    const policy = requireUniformProjectCapture
      ? await repo.getEffectiveCapturePolicy(
          { userId },
          { ...input, requireUniformProjectCapture }
        )
      : await context.capture.resolveCapturePolicyForRequest(
          repo,
          { userId },
          input
        );
    context.capture.rejectUnsupportedCapturePolicy(policy);
    if (policy.captureState !== "enabled" || policy.paused) {
      throw Object.assign(
        new Error("Capture Policy blocks conversation source journaling"),
        { statusCode: 409 }
      );
    }
    return policy;
  };
  app.post(
    "/v1/conversation-source-artifacts",
    { preHandler: context.rateLimit.sourceJournal },
    async (request) => {
      await requireConversationSourceJournalSurface(context, request);
      const user = await context.auth.authenticateApiToken(request);
      const input = conversationSourceArtifactSchema.parse(request.body);
      const antigravity = findAntigravitySourceAdapter(input.sourceKind);
      const isAntigravity = Boolean(antigravity);
      if (isAntigravity && hosted)
        requireHostedAntigravityLiveJournal(
          input,
          input.antigravityHistoryConsentId
        );
      const repo = context.requireRepository();
      const historicalComponent = isHistoricalPrefixComponent(
        input.sourceComponentId
      );
      if (historicalComponent && hosted)
        throw Object.assign(
          new Error("Historical prefixes require a local source journal"),
          {
            statusCode: 409
          }
        );
      const primaryIdentity = {
        sourceKind: input.sourceKind,
        externalSessionId: input.externalSessionId,
        sourceComponentId: input.parentSourceComponentId ?? "main"
      };
      const historyParent = historicalComponent
        ? await repo.getConversationSourceArtifactByProviderIdentity(
            { userId: user.id },
            primaryIdentity
          )
        : null;
      const existing =
        await repo.getConversationSourceArtifactByProviderIdentity(
          { userId: user.id },
          {
            sourceKind: input.sourceKind,
            externalSessionId: input.externalSessionId,
            sourceComponentId: input.sourceComponentId
          }
        );
      if (historicalComponent) {
        const earliest =
          historyParent &&
          (await repo.getConversationSourceArtifactByProviderIdentity(
            { userId: user.id },
            { ...primaryIdentity, earliestJournalStart: true }
          ));
        const limit =
          earliest &&
          (isAntigravity
            ? antigravityBackfillLimit(earliest)
            : liveOnlyHistoryPrefix(earliest));
        if (
          !historyParent ||
          !earliest ||
          earliest.logicalSourceId !== historyParent.logicalSourceId ||
          earliest.sessionId !== historyParent.sessionId ||
          earliest.sourceFingerprint !== historyParent.sourceFingerprint ||
          historyParent.sourceFingerprint !== input.sourceFingerprint ||
          !limit ||
          input.liveStartOffset > limit.offset ||
          input.liveStartLine > limit.line ||
          (input.liveStartOffset === limit.offset) !==
            (input.liveStartLine === limit.line) ||
          (!isAntigravity &&
            (input.liveStartOffset !== limit.offset ||
              input.currentSourceLength !== limit.offset)) ||
          (existing &&
            (existing.sessionId !== historyParent.sessionId ||
              existing.logicalSourceId !== historyParent.logicalSourceId ||
              existing.sourceFingerprint !== input.sourceFingerprint ||
              existing.liveStartOffset !== input.liveStartOffset ||
              existing.liveStartLine !== input.liveStartLine ||
              existing.journalStartOffset !== input.journalStartOffset ||
              existing.journalStartLine !== input.journalStartLine))
        )
          throw Object.assign(
            new Error(
              "Historical prefix overlaps or does not match the existing source journal"
            ),
            {
              statusCode: 409,
              code: isAntigravity
                ? "antigravity_historical_frontier_conflict"
                : "historical_import_frontier_conflict"
            }
          );
      }
      const sessionArtifact = existing ?? historyParent;
      const existingSession = sessionArtifact
        ? await repo.getCapturedSession(
            { userId: user.id },
            sessionArtifact.sessionId
          )
        : null;
      if (sessionArtifact && !existingSession) {
        throw Object.assign(new Error("Captured Session is unavailable"), {
          statusCode: 404
        });
      }
      if (
        isAntigravity &&
        existingSession &&
        (existingSession.cwd ?? undefined) !== input.sourceSession.cwd
      ) {
        throw Object.assign(new Error("Antigravity source Folder changed"), {
          statusCode: 409
        });
      }
      const mountedFolders = antigravity
        ? requireAntigravityWorkspaceIdentity(
            antigravity,
            input.externalSessionId,
            input.sourceFingerprint,
            input.sourceSession
          )
        : [];
      if (sessionArtifact && existingSession && antigravity) {
        requireAntigravityWorkspaceIdentity(
          antigravity,
          input.externalSessionId,
          sessionArtifact.sourceFingerprint,
          existingSession
        );
        if (input.sourceFingerprint !== sessionArtifact.sourceFingerprint)
          throw Object.assign(
            new Error("Antigravity source Folder identity changed"),
            { statusCode: 409 }
          );
      }
      const guardedPolicy =
        hosted || isAntigravity || historicalComponent
          ? await requireJournalCapturePolicy(
              user.id,
              sessionArtifact
                ? {
                    sessionId: sessionArtifact.sessionId,
                    threadId: sessionArtifact.externalSessionId,
                    ...(!isAntigravity && existingSession?.cwd
                      ? { projectId: existingSession.cwd }
                      : {})
                  }
                : {
                    projectId: input.sourceSession.cwd,
                    threadId: input.externalSessionId
                  },
              isAntigravity && Boolean(input.antigravityHistoryConsentId)
            )
          : undefined;
      for (const projectId of mountedFolders) {
        if (!sessionArtifact && projectId === input.sourceSession.cwd) continue;
        await requireJournalCapturePolicy(user.id, {
          sessionId: sessionArtifact?.sessionId,
          threadId: input.externalSessionId,
          projectId
        });
      }
      const policy =
        guardedPolicy ??
        (await context.capture.resolveCapturePolicyForRequest(
          repo,
          { userId: user.id },
          {
            projectId: input.sourceSession.cwd,
            threadId: input.externalSessionId
          }
        ));
      context.capture.rejectUnsupportedCapturePolicy(policy);
      if (policy.captureState !== "enabled") {
        throw Object.assign(
          new Error("Capture Policy blocks conversation source journaling"),
          { statusCode: 409 }
        );
      }
      if (input.antigravityHistoryConsentId)
        requireAntigravityHistoricalImportConsent(
          context.config.koedHome,
          input.sourceKind,
          input.antigravityHistoryConsentId
        );
      if (existing) {
        if (historicalComponent)
          return { session: existingSession, artifact: existing };
        const session = await repo.createCapturedSession(
          { userId: user.id },
          input.sourceSession
        );
        if (session.id !== existing.sessionId)
          throw Object.assign(
            new Error("Conversation source Session identity changed"),
            { statusCode: 409 }
          );
        return { session, artifact: existing };
      }
      const artifactIdPrefix = createHash("sha256")
        .update(
          `${user.id}:${input.sourceKind}:${input.externalSessionId}:${input.sourceComponentId}`
        )
        .digest("hex")
        .slice(0, 24);
      const {
        sourceSession,
        antigravityHistoryConsentId: _historyConsent,
        ...artifactInput
      } = input;
      const primaryArtifact =
        historyParent ??
        (input.sourceComponentRole === "auxiliary"
          ? await repo.getConversationSourceArtifactByProviderIdentity(
              { userId: user.id },
              {
                sourceKind: input.sourceKind,
                externalSessionId: input.externalSessionId,
                sourceComponentId: input.parentSourceComponentId ?? "main"
              }
            )
          : null);
      if (input.sourceComponentRole === "auxiliary" && !primaryArtifact) {
        throw Object.assign(
          new Error("Conversation source parent component not found"),
          { statusCode: 409 }
        );
      }
      const logicalSourceId = primaryArtifact?.logicalSourceId ?? randomUUID();
      const sourceGenerationId =
        primaryArtifact?.sourceGenerationId ?? randomUUID();
      const originKeyId = randomUUID();
      const signer = sourceSignerFactory({
        koedHome: context.config.koedHome,
        sourceGenerationId,
        originKeyId
      });
      const artifact = {
        ...artifactInput,
        logicalSourceId,
        sourceGenerationId,
        replicaRole: "origin_local" as const,
        sourceRuntime: sourceSession.sourceRuntime,
        ...(antigravity
          ? {
              antigravityCaptureScope: {
                cwd: sourceSession.cwd ?? null,
                ...(mountedFolders.length
                  ? { workspacePaths: [...mountedFolders] }
                  : {})
              }
            }
          : {}),
        sourceAdapterVersion:
          input.sourceKind === "claude-code"
            ? "claude-code-transcript-v1"
            : input.sourceKind === "pi"
              ? "pi-session-v1"
              : antigravity
                ? antigravity.sourceAdapterVersion
                : sourceSession.metadata?.history_mode === "paginated"
                  ? "codex-transcript-v2"
                  : "codex-transcript-v1",
        storageProvider: hosted ? "envelope_db" : sourceStorage!.provider,
        storagePrefix: artifactIdPrefix,
        originDeploymentId: signer.deploymentId,
        originDeviceId: signer.deviceInstanceId,
        originKeyId,
        originPublicKey: signer.publicKey
      };
      const result = primaryArtifact
        ? {
            session:
              existingSession ??
              (await repo.getCapturedSession(
                { userId: user.id },
                primaryArtifact.sessionId
              )),
            artifact: await repo.ensureConversationSourceArtifact(
              { userId: user.id },
              { ...artifact, sessionId: primaryArtifact.sessionId }
            )
          }
        : await repo.ensureConversationSourceArtifactForCapturedSession(
            { userId: user.id },
            {
              session: {
                ...sourceSession,
                sourceKind: artifact.sourceKind,
                sourceAdapterVersion: artifact.sourceAdapterVersion
              },
              artifact
            }
          );
      return result;
    }
  );

  app.get(
    "/v1/conversation-source-artifacts/generations/:sourceGenerationId",
    { preHandler: context.rateLimit.sourceJournal },
    async (request) => {
      await requireConversationSourceJournalSurface(context, request);
      const user = await context.auth.authenticateApiToken(request);
      const { sourceGenerationId } =
        conversationSourceGenerationParamsSchema.parse(request.params);
      const { source_component_id: sourceComponentId } =
        conversationSourceGenerationLookupSchema.parse(request.query);
      const artifact = await context
        .requireRepository()
        .getConversationSourceArtifactByGeneration(
          { userId: user.id },
          sourceGenerationId,
          sourceComponentId
        );
      if (!artifact) {
        throw Object.assign(
          new Error("Conversation source generation not found"),
          { statusCode: 404 }
        );
      }
      return { artifact };
    }
  );

  app.get(
    "/v1/conversation-source-artifacts/generations/:sourceGenerationId/components",
    { preHandler: context.rateLimit.sourceJournal },
    async (request) => {
      await requireConversationSourceJournalSurface(context, request);
      const user = await context.auth.authenticateApiToken(request);
      const { sourceGenerationId } =
        conversationSourceGenerationParamsSchema.parse(request.params);
      const artifacts = await context
        .requireRepository()
        .listConversationSourceArtifactsByGeneration(
          { userId: user.id },
          sourceGenerationId
        );
      if (artifacts.length === 0) {
        throw Object.assign(
          new Error("Conversation source generation not found"),
          {
            statusCode: 404
          }
        );
      }
      return {
        sourceGenerationId,
        components: artifacts.map((artifact) => ({
          sourceComponentId: artifact.sourceComponentId,
          sourceComponentRole: artifact.sourceComponentRole,
          parentSourceComponentId: artifact.parentSourceComponentId,
          contentFraming: artifact.contentFraming,
          artifact
        })),
        sourceSetClosure:
          artifacts.find((artifact) => artifact.sourceComponentId === "main")
            ?.sourceSetClosureManifest ?? null
      };
    }
  );

  app.post(
    "/v1/conversation-source-artifacts/generations/:sourceGenerationId/finalize-source-set",
    { preHandler: context.rateLimit.sourceJournal },
    async (request) => {
      await requireConversationSourceJournalSurface(context, request);
      const user = await context.auth.authenticateApiToken(request);
      const { sourceGenerationId } =
        conversationSourceGenerationParamsSchema.parse(request.params);
      const repository = context.requireRepository();
      const artifacts =
        await repository.listConversationSourceArtifactsByGeneration(
          { userId: user.id },
          sourceGenerationId
        );
      const main = artifacts.find(
        (artifact) =>
          artifact.sourceComponentId === "main" &&
          artifact.sourceComponentRole === "primary"
      );
      requireGenericSource(main);
      if (
        !main ||
        artifacts.some(
          (artifact) =>
            artifact.lifecycle !== "finalized" || !artifact.closureHash
        )
      ) {
        throw Object.assign(
          new Error("Conversation source-set components are not finalized"),
          { statusCode: 409 }
        );
      }
      if (
        main.sourceSetClosureHash &&
        main.sourceSetClosureManifest &&
        main.sourceSetClosureSignature &&
        main.sourceSetFinalizedAt
      ) {
        return { artifacts, replayed: true };
      }
      const components = artifacts
        .map((artifact) => ({
          sourceComponentId: artifact.sourceComponentId,
          sourceComponentRole: artifact.sourceComponentRole,
          parentSourceComponentId: artifact.parentSourceComponentId,
          contentFraming: artifact.contentFraming,
          artifactClosureDigest: artifact.closureHash!
        }))
        .sort((left, right) =>
          left.sourceComponentId.localeCompare(right.sourceComponentId)
        );
      const signer = sourceSignerFactory({
        koedHome: context.config.koedHome,
        sourceGenerationId,
        originKeyId: main.originKeyId
      });
      if (signer.publicKey !== main.originPublicKey) {
        throw Object.assign(
          new Error("Conversation source-set signing authority is unavailable"),
          { statusCode: 409 }
        );
      }
      const manifest: ConversationSourceSetClosureManifest = {
        protocol: "koed.conversation-source-replication/v1",
        sourceSetClosureVersion: 1,
        sourceComponentSchemaVersion: 1,
        logicalSourceId: main.logicalSourceId,
        sourceGenerationId,
        signingComponentId: "main",
        originKeyId: main.originKeyId,
        components,
        componentSetDigest:
          calculateConversationSourceComponentSetDigest(components),
        closedAt: new Date().toISOString()
      };
      return repository.finalizeConversationSourceSet(
        { userId: user.id },
        {
          sourceGenerationId,
          signedClosure: {
            manifest,
            signature: signer.sign(
              Buffer.from(
                canonicalizeConversationSourceSetClosureManifest(manifest),
                "utf8"
              )
            )
          }
        }
      );
    }
  );

  app.get(
    "/v1/conversation-source-artifacts/lookup",
    { preHandler: context.rateLimit.sourceJournal },
    async (request) => {
      await requireConversationSourceJournalSurface(context, request);
      const user = await context.auth.authenticateApiToken(request);
      const input = conversationSourceArtifactLookupSchema.parse(request.query);
      const repo = context.requireRepository();
      const artifact =
        await repo.getConversationSourceArtifactByProviderIdentity(
          { userId: user.id },
          {
            sourceKind: input.source_kind,
            externalSessionId: input.external_session_id,
            sourceComponentId: input.source_component_id,
            ...(input.earliest_journal_start
              ? { earliestJournalStart: true }
              : {})
          }
        );
      if (!artifact) {
        throw Object.assign(
          new Error("Conversation source artifact not found"),
          { statusCode: 404 }
        );
      }
      const antigravity = findAntigravitySourceAdapter(artifact.sourceKind);
      if (
        !hosted &&
        antigravity &&
        artifact.replicaRole === "origin_local" &&
        artifact.antigravityCaptureScope === undefined
      ) {
        const session = await repo.getCapturedSession(
          { userId: user.id },
          artifact.sessionId
        );
        if (!session)
          throw Object.assign(new Error("Captured Session is unavailable"), {
            statusCode: 404
          });
        return {
          artifact: {
            ...artifact,
            antigravityCaptureScope: requireAntigravityGenerationScope(
              antigravity,
              artifact,
              session
            )
          }
        };
      }
      return { artifact };
    }
  );

  app.post(
    "/v1/conversation-source-artifacts/:artifactId/segments",
    {
      preHandler: context.rateLimit.sourceJournal,
      bodyLimit: 24 * 1024 * 1024
    },
    async (request) => {
      await requireConversationSourceJournalSurface(context, request);
      const user = await context.auth.authenticateApiToken(request);
      const { artifactId } = conversationSourceArtifactParamsSchema.parse(
        request.params
      );
      const input = conversationSourceSegmentAppendSchema.parse(request.body);
      const artifact = await context
        .requireRepository()
        .getConversationSourceArtifact({ userId: user.id }, artifactId);
      requireGenericSource(artifact);
      if (!artifact) {
        throw Object.assign(
          new Error("Conversation source artifact not found"),
          { statusCode: 404 }
        );
      }
      const antigravity = findAntigravitySourceAdapter(artifact.sourceKind);
      const isAntigravity = Boolean(antigravity);
      const historicalComponent = isHistoricalPrefixComponent(
        artifact.sourceComponentId
      );
      if (historicalComponent && hosted)
        throw Object.assign(
          new Error("Historical prefixes require a local source journal"),
          {
            statusCode: 409
          }
        );
      if (isAntigravity && hosted)
        requireHostedAntigravityLiveJournal(
          artifact,
          input.antigravityHistoryConsentId
        );
      if (hosted || isAntigravity || historicalComponent) {
        const session = await context
          .requireRepository()
          .getCapturedSession({ userId: user.id }, artifact.sessionId);
        if (!session)
          throw Object.assign(new Error("Captured Session is unavailable"), {
            statusCode: 404
          });
        await requireJournalCapturePolicy(user.id, {
          sessionId: artifact.sessionId,
          threadId: artifact.externalSessionId,
          ...(!isAntigravity && session.cwd ? { projectId: session.cwd } : {})
        });
        if (antigravity) {
          for (const projectId of antigravityCaptureFolders(
            requireAntigravityGenerationScope(antigravity, artifact, session)
          )) {
            await requireJournalCapturePolicy(user.id, {
              sessionId: artifact.sessionId,
              threadId: artifact.externalSessionId,
              projectId
            });
          }
        }
      }
      const historicalRange =
        isAntigravity &&
        input.expectedProviderOffset < artifact.liveStartOffset;
      if (
        historicalComponent &&
        (input.expectedProviderOffset >= artifact.liveStartOffset ||
          input.sourceEndOffset > artifact.liveStartOffset ||
          input.sourceEndLine > artifact.liveStartLine ||
          (!isAntigravity &&
            input.currentSourceLength !== artifact.liveStartOffset) ||
          (input.sourceEndOffset === artifact.liveStartOffset) !==
            (input.sourceEndLine === artifact.liveStartLine))
      )
        throw Object.assign(
          new Error("Historical component does not accept live source bytes"),
          {
            statusCode: 409,
            code: isAntigravity
              ? "antigravity_historical_frontier_conflict"
              : "historical_import_frontier_conflict"
          }
        );
      if (historicalRange) {
        requireAntigravityHistoricalImportConsent(
          context.config.koedHome,
          artifact.sourceKind,
          input.antigravityHistoryConsentId
        );
        await requireJournalCapturePolicy(
          user.id,
          {
            sessionId: artifact.sessionId,
            threadId: artifact.externalSessionId
          },
          true
        );
        if (
          input.sourceEndOffset > artifact.liveStartOffset ||
          input.sourceEndLine > artifact.liveStartLine ||
          (input.sourceEndOffset === artifact.liveStartOffset) !==
            (input.sourceEndLine === artifact.liveStartLine)
        )
          throw Object.assign(
            new Error("Antigravity history cannot cross the live frontier"),
            {
              statusCode: 409,
              code: "antigravity_historical_frontier_conflict"
            }
          );
      } else if (input.antigravityHistoryConsentId) {
        throw Object.assign(
          new Error(
            "History authorization applies only before the Antigravity live frontier"
          ),
          { statusCode: 400 }
        );
      }
      if (
        artifact.contentFraming === "immutable_blob" &&
        (input.expectedProviderOffset !== artifact.journalStartOffset ||
          input.expectedProviderLine !== artifact.journalStartLine ||
          input.sourceEndOffset !== input.currentSourceLength ||
          input.sourceEndLine !== input.expectedProviderLine + 1)
      ) {
        throw Object.assign(
          new Error("Conversation source immutable blob range is invalid"),
          { statusCode: 409 }
        );
      }
      const bytes =
        artifact.contentFraming === "immutable_blob"
          ? decodeImmutableBlobSegment(
              input.bytesBase64,
              input.plaintextSize,
              input.plaintextDigest
            )
          : decodeCompleteJsonlSegment(
              input.bytesBase64,
              input.plaintextSize,
              input.plaintextDigest,
              input.sourceEndLine - input.expectedProviderLine
            );
      const completedTurn = input.antigravityCompletedTurn;
      const invalidCompletion = () =>
        Object.assign(
          new Error(
            "Antigravity completion does not match the live journal frontier"
          ),
          {
            statusCode: 409,
            code: "antigravity_completion_frontier_mismatch"
          }
        );
      if (
        completedTurn &&
        (!antigravity ||
          historicalRange ||
          artifact.sourceComponentId !== "main" ||
          completedTurn.startOffset < artifact.liveStartOffset ||
          completedTurn.endOffset !== input.sourceEndOffset)
      )
        throw invalidCompletion();
      if (
        input.expectedProviderOffset < artifact.providerCursorOffset ||
        input.expectedProviderLine < artifact.providerCursorLine
      ) {
        const [existing] = await context
          .requireRepository()
          .listConversationSourceSegments(
            { userId: user.id },
            {
              artifactId,
              afterOffset: input.expectedProviderOffset,
              limit: 1
            }
          );
        if (
          existing?.sourceStartOffset === input.expectedProviderOffset &&
          existing.sourceEndOffset === input.sourceEndOffset &&
          existing.sourceStartLine === input.expectedProviderLine &&
          existing.sourceEndLine === input.sourceEndLine &&
          existing.plaintextDigest === input.plaintextDigest &&
          existing.plaintextSize === input.plaintextSize &&
          (!completedTurn ||
            isDeepStrictEqual(
              completedTurn,
              existing.signedManifest?.antigravityCompletedTurn
            ))
        ) {
          return {
            artifact,
            segment: safeSegment(existing),
            replayed: true
          };
        }
        throw Object.assign(
          new Error("Conversation source segment replay conflict"),
          { statusCode: 409 }
        );
      }
      if (
        artifact.lifecycle !== "active" ||
        input.expectedProviderOffset !== artifact.providerCursorOffset ||
        input.expectedProviderLine !== artifact.providerCursorLine
      ) {
        throw Object.assign(new Error("Conversation source cursor conflict"), {
          statusCode: 409
        });
      }
      const signer = sourceSignerFactory({
        koedHome: context.config.koedHome,
        sourceGenerationId: artifact.sourceGenerationId,
        originKeyId: artifact.originKeyId
      });
      if (
        signer.publicKey !== artifact.originPublicKey ||
        exportConversationSourceReplicationPublicKey(
          importConversationSourceReplicationPublicKey(signer.publicKey)
        ) !== artifact.originPublicKey
      ) {
        throw Object.assign(
          new Error("Conversation source signing authority is unavailable"),
          { statusCode: 409 }
        );
      }
      const segmentIndex = artifact.currentJournalSequence + 1;
      if (completedTurn) {
        const verified = await readAttestedAntigravityTurn(
          completedTurn,
          async (offset) => {
            if (offset >= input.expectedProviderOffset)
              return {
                startOffset: input.expectedProviderOffset,
                endOffset: input.sourceEndOffset,
                bytes
              };
            const [segment] = await context
              .requireRepository()
              .listConversationSourceSegments(
                { userId: user.id },
                { artifactId, afterOffset: offset, limit: 1 }
              );
            if (
              !segment ||
              segment.sourceEndOffset > input.expectedProviderOffset
            )
              return null;
            return {
              startOffset: segment.sourceStartOffset,
              endOffset: segment.sourceEndOffset,
              bytes: await readConversationSourceSegmentBytes(
                context,
                sourceStorage,
                segment
              )
            };
          }
        );
        if (!verified) throw invalidCompletion();
      }
      const [previous] =
        segmentIndex === 0
          ? []
          : await context.requireRepository().listConversationSourceSegments(
              { userId: user.id },
              {
                artifactId,
                afterOffset: Math.max(
                  artifact.journalStartOffset,
                  input.expectedProviderOffset - 1
                ),
                limit: 1
              }
            );
      if (
        segmentIndex > 0 &&
        (!previous ||
          previous.segmentIndex !== segmentIndex - 1 ||
          previous.sourceEndOffset !== input.expectedProviderOffset ||
          previous.sourceEndLine !== input.expectedProviderLine)
      ) {
        throw Object.assign(
          new Error("Conversation source segment predecessor is unavailable"),
          { statusCode: 409 }
        );
      }
      const manifest: ConversationSourceReplicationManifest = {
        protocol: "koed.conversation-source-replication/v1",
        sourceComponentSchemaVersion: 1,
        sourceComponentId: artifact.sourceComponentId,
        sourceComponentRole: artifact.sourceComponentRole,
        parentSourceComponentId: artifact.parentSourceComponentId,
        contentFraming: artifact.contentFraming,
        logicalSourceId: artifact.logicalSourceId,
        sourceGenerationId: artifact.sourceGenerationId,
        originKeyId: artifact.originKeyId,
        segmentIndex,
        startByteCursor: input.expectedProviderOffset,
        endByteCursor: input.sourceEndOffset,
        startItemCursor: input.expectedProviderLine,
        endItemCursor: input.sourceEndLine,
        previousContentDigest: previous?.contentDigest ?? null,
        plaintextDigest: input.plaintextDigest,
        sourceFormat: artifact.artifactFormat,
        adapterVersion: artifact.sourceAdapterVersion,
        ...(completedTurn ? { antigravityCompletedTurn: completedTurn } : {}),
        sourceCreatedAt: artifact.sourceCreatedAt,
        priorGenerationClosure:
          artifact.priorGenerationClosure as ConversationSourceReplicationManifest["priorGenerationClosure"]
      };
      const signedManifest = {
        manifest,
        signature: signer.sign(
          Buffer.from(
            canonicalizeConversationSourceReplicationManifest(manifest),
            "utf8"
          )
        )
      };
      const contentDigest =
        calculateConversationSourceReplicationContentDigest(signedManifest);
      if (historicalRange)
        requireAntigravityHistoricalImportConsent(
          context.config.koedHome,
          artifact.sourceKind,
          input.antigravityHistoryConsentId
        );
      const encryptionEnvelope = hosted
        ? await context.encryption.envelopeEncryptionProvider!.encrypt({
            plaintext: JSON.stringify({
              signedManifest,
              plaintextBytes: Buffer.from(bytes).toString("base64url")
            }),
            scope: {
              tenantId: user.id,
              objectClass: "conversation_source_segment"
            },
            provenance: {
              rowFamily: "conversation_source_segments",
              sourceId: `${artifact.id}:${segmentIndex}`
            },
            ciphertextLocation:
              "conversation_source_segments.encryption_envelope",
            aad: {
              ownerUserId: user.id,
              logicalSourceId: manifest.logicalSourceId,
              sourceGenerationId: manifest.sourceGenerationId,
              segmentIndex,
              contentDigest
            }
          })
        : undefined;
      const stored = encryptionEnvelope
        ? {
            storageKey: `${manifest.logicalSourceId}/${manifest.sourceGenerationId}/${segmentIndex}`,
            storedSize: Buffer.byteLength(
              JSON.stringify(encryptionEnvelope),
              "utf8"
            )
          }
        : sourceStorage!.put({
            artifactId,
            plaintextDigest: input.plaintextDigest,
            bytes
          });
      const result = await context
        .requireRepository()
        .appendConversationSourceSegment(
          { userId: user.id },
          {
            artifactId,
            expectedProviderOffset: input.expectedProviderOffset,
            expectedProviderLine: input.expectedProviderLine,
            sourceEndOffset: input.sourceEndOffset,
            sourceEndLine: input.sourceEndLine,
            plaintextDigest: input.plaintextDigest,
            plaintextSize: input.plaintextSize,
            storedSize: stored.storedSize,
            storageKey: stored.storageKey,
            storageProvider: hosted ? "envelope_db" : sourceStorage!.provider,
            ...(encryptionEnvelope
              ? {
                  encryptionEnvelope: encryptionEnvelope as unknown as Record<
                    string,
                    unknown
                  >,
                  ciphertextDigest: sha256(
                    Buffer.from(encryptionEnvelope.ciphertext, "base64")
                  )
                }
              : {}),
            signedManifest: { ...manifest },
            originSignature: signedManifest.signature,
            manifestDigest:
              calculateConversationSourceReplicationManifestDigest(manifest),
            previousContentDigest: manifest.previousContentDigest,
            contentDigest,
            currentSourceLength: input.currentSourceLength,
            sourceModifiedAt: input.sourceModifiedAt
          }
        );
      return {
        artifact: result.artifact,
        segment: safeSegment(result.segment),
        replayed: result.replayed
      };
    }
  );

  app.get(
    "/v1/conversation-source-artifacts/:artifactId/segments",
    { preHandler: context.rateLimit.sourceJournal },
    async (request) => {
      await requireConversationSourceJournalSurface(context, request);
      const user = await context.auth.authenticateApiToken(request);
      const { artifactId } = conversationSourceArtifactParamsSchema.parse(
        request.params
      );
      const query = conversationSourceSegmentListSchema.parse(request.query);
      const segments = await context
        .requireRepository()
        .listConversationSourceSegments(
          { userId: user.id },
          {
            artifactId,
            afterOffset: query.after_offset,
            limit: query.limit
          }
        );
      return { segments: segments.map(safeSegment) };
    }
  );

  app.post(
    "/v1/conversation-source-artifacts/:artifactId/successor",
    { preHandler: context.rateLimit.sourceJournal },
    async (request) => {
      await requireConversationSourceJournalSurface(context, request);
      const user = await context.auth.authenticateApiToken(request);
      const { artifactId } = conversationSourceArtifactParamsSchema.parse(
        request.params
      );
      const input = conversationSourceSuccessorGenerationSchema.parse(
        request.body
      );
      const repo = context.requireRepository();
      const parent = await repo.getConversationSourceArtifact(
        { userId: user.id },
        artifactId
      );
      requireGenericSource(parent);
      if (!parent)
        throw Object.assign(
          new Error("Conversation source artifact not found"),
          { statusCode: 404 }
        );
      const antigravity = findAntigravitySourceAdapter(parent.sourceKind);
      const isAntigravity = Boolean(antigravity);
      if (isAntigravity && hosted) requireHostedAntigravityLiveJournal(parent);
      let legacyParentScope: AntigravityCaptureScope | undefined;
      if (
        isAntigravity &&
        (!input.sourceRewrite ||
          captureResumeRewriteSourceKind(input.sourceRewrite.kind) !==
            parent.sourceKind)
      )
        throw Object.assign(
          new Error(
            "Antigravity source successors require a Capture resume frontier"
          ),
          { statusCode: 409 }
        );
      if (hosted) {
        const session = await repo.getCapturedSession(
          { userId: user.id },
          parent.sessionId
        );
        if (!session)
          throw Object.assign(new Error("Captured Session is unavailable"), {
            statusCode: 404
          });
        await requireJournalCapturePolicy(user.id, {
          sessionId: parent.sessionId,
          threadId: parent.externalSessionId,
          ...(session.cwd ? { projectId: session.cwd } : {})
        });
      }
      if (input.sourceRewrite) {
        if (
          parent.sourceKind !==
            (captureResumeRewriteSourceKind(input.sourceRewrite.kind) ??
              "codex") ||
          input.sourceGenerationId !==
            conversationSourceRewriteGenerationId(
              parent.sourceGenerationId,
              input.sourceRewrite.prefixDigest
            )
        )
          throw Object.assign(
            new Error("Conversation source rewrite identity is invalid"),
            { statusCode: 409 }
          );
        const session = await repo.getCapturedSession(
          { userId: user.id },
          parent.sessionId
        );
        if (isAntigravity && !session)
          throw Object.assign(new Error("Captured Session is unavailable"), {
            statusCode: 404
          });
        if (session && antigravity) {
          const priorScope = requireAntigravityGenerationScope(
            antigravity,
            parent,
            session
          );
          const updatedScope = input.sourceRewrite.antigravityCaptureScope;
          if (updatedScope && !parent.antigravityCaptureScope)
            legacyParentScope = priorScope;
          if (
            updatedScope &&
            (isDeepStrictEqual(updatedScope, priorScope) ||
              input.sourceRewrite.prefixDigest !==
                antigravityCaptureScopeRewriteDigest(
                  input.sourceRewrite,
                  updatedScope
                ))
          )
            throw Object.assign(
              new Error("Antigravity scope transition identity is invalid"),
              { statusCode: 409 }
            );
          for (const projectId of antigravityCaptureFolders(
            updatedScope ?? priorScope
          )) {
            await requireJournalCapturePolicy(user.id, {
              sessionId: parent.sessionId,
              threadId: parent.externalSessionId,
              projectId
            });
          }
        }
        const policy = await context.capture.resolveCapturePolicyForRequest(
          repo,
          { userId: user.id },
          {
            sessionId: parent.sessionId,
            threadId: parent.externalSessionId,
            ...(!isAntigravity && session?.cwd
              ? { projectId: session.cwd }
              : {})
          }
        );
        context.capture.rejectUnsupportedCapturePolicy(policy);
        if (policy.captureState !== "enabled" || policy.paused)
          throw Object.assign(
            new Error("Capture Policy blocks conversation source rewrite"),
            { statusCode: 409 }
          );
      }
      const signer = sourceSignerFactory({
        koedHome: context.config.koedHome,
        sourceGenerationId: input.sourceGenerationId,
        originKeyId: input.originKeyId
      });
      const storagePrefix = createHash("sha256")
        .update(
          `${user.id}:${artifactId}:${input.sourceGenerationId}:${input.originKeyId}`
        )
        .digest("hex")
        .slice(0, 24);
      return context
        .requireRepository()
        .createConversationSourceSuccessorGeneration(
          { userId: user.id },
          {
            parentArtifactId: artifactId,
            ...(legacyParentScope ? { legacyParentScope } : {}),
            expectedParentClosureHash: input.expectedParentClosureHash,
            sourceGenerationId: input.sourceGenerationId,
            originDeploymentId: signer.deploymentId,
            originDeviceId: signer.deviceInstanceId,
            originKeyId: input.originKeyId,
            originPublicKey: signer.publicKey,
            sourceCreatedAt: new Date().toISOString(),
            storageProvider: hosted ? "envelope_db" : sourceStorage!.provider,
            storagePrefix,
            ...(input.sourceRewrite
              ? { sourceRewrite: input.sourceRewrite }
              : {})
          }
        );
    }
  );

  app.post(
    "/v1/conversation-source-artifacts/:artifactId/finalize",
    { preHandler: context.rateLimit.sourceJournal },
    async (request) => {
      await requireConversationSourceJournalSurface(context, request);
      const user = await context.auth.authenticateApiToken(request);
      const { artifactId } = conversationSourceArtifactParamsSchema.parse(
        request.params
      );
      const input = conversationSourceArtifactFinalizeSchema.parse(
        request.body
      );
      const repository = context.requireRepository();
      const artifact = await repository.getConversationSourceArtifact(
        { userId: user.id },
        artifactId
      );
      requireGenericSource(artifact);
      if (!artifact) {
        throw Object.assign(
          new Error("Conversation source artifact not found"),
          { statusCode: 404 }
        );
      }
      if (
        input.expectedProviderOffset !== artifact.providerCursorOffset ||
        input.expectedProviderLine !== artifact.providerCursorLine
      ) {
        throw Object.assign(
          new Error("Conversation source finalization cursor conflict"),
          { statusCode: 409 }
        );
      }
      const signer = sourceSignerFactory({
        koedHome: context.config.koedHome,
        sourceGenerationId: artifact.sourceGenerationId,
        originKeyId: artifact.originKeyId
      });
      if (signer.publicKey !== artifact.originPublicKey) {
        throw Object.assign(
          new Error("Conversation source signing authority is unavailable"),
          { statusCode: 409 }
        );
      }
      const segments: ConversationSourceSegmentRecord[] = [];
      let afterSegmentIndex = -1;
      while (true) {
        const page = await repository.listConversationSourceSegmentsByIndex(
          { userId: user.id },
          {
            artifactId,
            afterSegmentIndex,
            throughSegmentIndex: artifact.currentJournalSequence,
            limit: 100
          }
        );
        segments.push(...page);
        if (
          page.length === 0 ||
          page.at(-1)!.segmentIndex >= artifact.currentJournalSequence
        ) {
          break;
        }
        afterSegmentIndex = page.at(-1)!.segmentIndex;
      }
      const result = await repository.finalizeConversationSourceArtifact(
        { userId: user.id },
        {
          artifactId,
          signedClosure: signStoredConversationSourceClosure({
            source: artifact,
            contentDigests: segments.map(({ contentDigest }) => contentDigest),
            closedAt: new Date().toISOString(),
            sign: (payload) => signer.sign(payload)
          })
        }
      );
      return {
        artifact: result.artifact,
        replayed: result.replayed
      };
    }
  );

  app.get(
    "/v1/conversation-source-artifacts/:artifactId/segments/:segmentId/content",
    { preHandler: context.rateLimit.sourceJournal },
    async (request) => {
      await requireConversationSourceJournalSurface(context, request);
      const user = await context.auth.authenticateApiToken(request);
      const { artifactId, segmentId } =
        conversationSourceSegmentParamsSchema.parse(request.params);
      const segment = await context
        .requireRepository()
        .getConversationSourceSegment(
          { userId: user.id },
          { artifactId, segmentId }
        );
      if (!segment) {
        throw Object.assign(
          new Error("Conversation source segment not found"),
          { statusCode: 404 }
        );
      }
      const bytes = await readConversationSourceSegmentBytes(
        context,
        sourceStorage,
        segment
      );
      return {
        segment: safeSegment(segment),
        bytesBase64: Buffer.from(bytes).toString("base64")
      };
    }
  );

  app.get(
    "/v1/conversation-source-artifacts/:artifactId/cursor",
    { preHandler: context.rateLimit.sourceJournal },
    async (request) => {
      await requireConversationSourceJournalSurface(context, request);
      const user = await context.auth.authenticateApiToken(request);
      const { artifactId } = conversationSourceArtifactParamsSchema.parse(
        request.params
      );
      const query = conversationSourceCursorLookupSchema.parse(request.query);
      const cursor = await context
        .requireRepository()
        .getConversationSourceConsumerCursor(
          { userId: user.id },
          { artifactId, consumerKind: query.consumer_kind }
        );
      return { cursor };
    }
  );

  app.post(
    "/v1/conversation-source-artifacts/:artifactId/cursor",
    { preHandler: context.rateLimit.sourceJournal },
    async (request) => {
      await requireConversationSourceJournalSurface(context, request);
      const user = await context.auth.authenticateApiToken(request);
      const { artifactId } = conversationSourceArtifactParamsSchema.parse(
        request.params
      );
      const input = conversationSourceCursorSchema.parse(request.body);
      requireGenericSource(
        await context
          .requireRepository()
          .getConversationSourceArtifact({ userId: user.id }, artifactId)
      );
      const cursor = await context
        .requireRepository()
        .advanceConversationSourceConsumerCursor(
          { userId: user.id },
          { artifactId, ...input }
        );
      return { cursor };
    }
  );
};
