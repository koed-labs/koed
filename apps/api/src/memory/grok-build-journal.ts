import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type {
  ConversationSourceArtifactRecord as Artifact,
  ConversationSourceSegmentRecord as Segment
} from "@koed-labs/db";
import {
  calculateConversationSourceReplicationContentDigest,
  calculateConversationSourceReplicationManifestDigest,
  canonicalizeConversationSourceReplicationManifest,
  conversationSourceRewriteGenerationId,
  grokBuildSourceAdapters,
  signStoredConversationSourceClosure,
  type ConversationSourceReplicationManifest as Manifest
} from "@koed-labs/shared";
import {
  grokBuildHistoryGrant,
  readGrokBuildHistory,
  discoverGrokBuildHistory,
  unresolvedHistoricalRepositoryIdentity,
  grokBuildDigest,
  grokBuildItems,
  grokBuildTurnLimit,
  parseGrokBuildTurn,
  readGrokBuildCaller,
  readGrokBuildEvidence
} from "@koed-labs/mcp-server/grok-build-journal";
import type { ApiRouteContext } from "../server/context.js";
import type { ConversationSourceSignerFactory } from "./conversation-source-journal-routes.js";
import type { ConversationSourceStorage } from "./conversation-source-storage.js";

const body = z.strictObject({
  installation: z.enum(["cli", "desktop"]),
  turnId: z.uuid(),
  bytesBase64: z
    .base64()
    .max(Math.ceil(grokBuildTurnLimit / 3) * 4)
    .optional()
});
function conflict(): never {
  throw Object.assign(new Error("Grok Build turn could not be verified"), {
    statusCode: 409
  });
}

// A first request can need Project membership before its reply exists.
// Store only the verified identity. No content or cursor is accepted here.
export async function registerGrokBuildCaller(
  context: ApiRouteContext,
  userId: string,
  payload: unknown,
  readCaller = readGrokBuildCaller
) {
  const { installation, externalSessionId } = z
    .strictObject({
      installation: z.enum(["cli", "desktop"]),
      externalSessionId: z.string().min(1).max(512)
    })
    .parse(payload);
  const read = () =>
    readCaller(
      context.config.koedHome,
      installation,
      externalSessionId,
      userId
    );
  const evidence = read() ?? conflict();
  const { request, requestedAt, folderObservation, repositoryIdentity } =
    evidence;
  const { folder } = request;
  const repo = context.requireRepository();
  const actor = { userId };
  const policy = await repo.getEffectiveCapturePolicy(actor, {
    threadId: externalSessionId,
    projectId: folder,
    includeCaptureBoundary: true
  });
  if (
    policy.visibility !== "personal" ||
    policy.captureState !== "enabled" ||
    policy.paused ||
    (policy.captureNotBefore != null &&
      !(Date.parse(policy.captureNotBefore) <= requestedAt)) ||
    !isDeepStrictEqual(evidence, read())
  )
    conflict();
  const source = grokBuildSourceAdapters[installation];
  const fingerprint = grokBuildDigest(
    JSON.stringify([source.sourceAdapterVersion, externalSessionId, folder])
  );
  const session = await repo.createCapturedSession(actor, {
    externalSessionId,
    sourceRuntime: source.sourceRuntime,
    sourceKind: source.sourceKind,
    sourceAdapterVersion: source.sourceAdapterVersion,
    sourceFingerprint: fingerprint,
    captureMethod: "api",
    cwd: folder,
    folderObservation,
    repositoryIdentity,
    idempotencyKey: externalSessionId,
    sourceHash: fingerprint,
    metadata: { sourceAdapterVersion: source.sourceAdapterVersion }
  });
  if (
    session.sourceRuntime !== source.sourceRuntime ||
    session.sourceFingerprint !== fingerprint
  )
    conflict();
  return { sessionId: session.id };
}

// A failed append can leave an empty generation. Follow verified closures
// back to the last retained prefix, even across multiple excluded gaps.
async function cliAnchor(
  repo: ReturnType<ApiRouteContext["requireRepository"]>,
  actor: { userId: string },
  artifact: Artifact
) {
  let anchor = artifact;
  while (anchor.currentJournalSequence < 0 && anchor.priorGenerationClosure) {
    const prior = anchor.priorGenerationClosure;
    if (typeof prior.sourceGenerationId !== "string") conflict();
    const parent: Artifact | null =
      await repo.getConversationSourceArtifactByGeneration(
        actor,
        prior.sourceGenerationId
      );
    if (
      !parent ||
      parent.logicalSourceId !== anchor.logicalSourceId ||
      parent.sourceFingerprint !== artifact.sourceFingerprint ||
      !parent.closureHash ||
      parent.closureHash !== prior.contentDigest ||
      parent.providerCursorOffset >= anchor.journalStartOffset
    )
      conflict();
    anchor = parent;
  }

  return anchor;
}

// Verify every retained historical byte. An incomplete suffix is an
// excluded gap. The watcher must verify the signed prefix before resuming.
async function historicalPrefix(
  repo: ReturnType<ApiRouteContext["requireRepository"]>,
  actor: { userId: string },
  anchor: Artifact
) {
  if (anchor.journalStartOffset === 0) return;
  const history = await repo.getConversationSourceArtifactByGeneration(
    actor,
    anchor.sourceGenerationId,
    "history"
  );
  if (!history) return;
  if (
    history.logicalSourceId !== anchor.logicalSourceId ||
    history.sourceFingerprint !== anchor.sourceFingerprint ||
    history.liveStartOffset > anchor.journalStartOffset ||
    (history.liveStartOffset === anchor.journalStartOffset
      ? history.liveStartLine !== anchor.journalStartLine
      : history.liveStartLine >= anchor.journalStartLine)
  )
    conflict();
  if (history.currentJournalSequence < 0) {
    if (history.providerCursorOffset !== 0) conflict();
    return;
  }
  const [segment] = await repo.listConversationSourceSegmentsByIndex(actor, {
    artifactId: history.id,
    afterSegmentIndex: -1,
    throughSegmentIndex: 0,
    limit: 1
  });
  if (
    !segment ||
    segment.sourceStartOffset !== 0 ||
    segment.sourceEndOffset !== history.liveStartOffset ||
    segment.sourceEndLine !== history.liveStartLine ||
    history.providerCursorOffset !== segment.sourceEndOffset
  )
    conflict();
  return {
    startOffset: 0,
    endOffset: segment.sourceEndOffset,
    digest: segment.plaintextDigest
  };
}

// Only a local watcher can claim the observed range for its authenticated User.
// A retry after append consumes the signed bytes already on disk.
export async function captureGrokBuildTurn(
  context: ApiRouteContext,
  storage: ConversationSourceStorage,
  sign: ConversationSourceSignerFactory,
  userId: string,
  payload: unknown,
  readEvidence = readGrokBuildEvidence
) {
  const { installation, turnId, bytesBase64 } = body.parse(payload);
  const koedHome = context.config.koedHome;
  const read = () => readEvidence(koedHome, installation, turnId, userId);
  const evidence = read() ?? conflict();
  const { turn, folderObservation, repositoryIdentity } = evidence;
  const source = grokBuildSourceAdapters[installation];
  const { externalSessionId, folder, deviceInstanceId } = turn;
  const actor = { userId };
  const repo = context.requireRepository();
  const from = turn.start?.offset ?? 0;
  const to = turn.end.offset;
  const fingerprint = grokBuildDigest(
    JSON.stringify([source.sourceAdapterVersion, externalSessionId, folder])
  );
  const observedAt = new Date(turn.completedAt).toISOString();
  let artifact = await repo.getConversationSourceArtifactByProviderIdentity(
    actor,
    { sourceKind: source.sourceKind, externalSessionId }
  );
  if (
    artifact &&
    (artifact.sourceFingerprint !== fingerprint ||
      artifact.originDeviceId !== deviceInstanceId ||
      artifact.originKeyStatus !== "active")
  )
    conflict();
  const allowed = async () => {
    const scope = {
      threadId: externalSessionId,
      sessionId: artifact?.sessionId,
      includeCaptureBoundary: true
    };
    const scopes = artifact
      ? [scope, { ...scope, projectId: folder }]
      : [{ ...scope, projectId: folder }];
    for (const input of scopes) {
      const policy = await repo.getEffectiveCapturePolicy(actor, input);
      if (
        policy.visibility !== "personal" ||
        policy.captureState !== "enabled" ||
        policy.paused ||
        (policy.captureNotBefore != null &&
          !(Date.parse(policy.captureNotBefore) <= turn.requestedAt))
      )
        return false;
    }
    return isDeepStrictEqual(evidence, read());
  };
  const replay =
    artifact &&
    artifact.providerCursorOffset === to &&
    artifact.currentJournalSequence >= 0;
  const eligible = await allowed();
  if (!eligible && !replay) return { status: "excluded" };
  const guard = async () => {
    if (!(await allowed())) conflict();
  };
  const signerFor = (a: Artifact) => {
    const signer = sign({
      koedHome,
      sourceGenerationId: a.sourceGenerationId,
      originKeyId: a.originKeyId
    });
    if (
      signer.publicKey !== a.originPublicKey ||
      signer.deviceInstanceId !== deviceInstanceId ||
      signer.deploymentId !== a.originDeploymentId
    )
      conflict();
    return signer;
  };
  const segmentBytes = (s: Segment) =>
    Buffer.from(
      storage.read({
        storageKey: s.storageKey,
        expectedDigest: s.plaintextDigest,
        maximumBytes: grokBuildTurnLimit
      })
    );
  const previous = async (a: Artifact) => {
    const hash = createHash("sha256");
    const digests: string[] = [];
    let offset = a.journalStartOffset;
    while (digests.length <= a.currentJournalSequence) {
      const page = await repo.listConversationSourceSegmentsByIndex(actor, {
        artifactId: a.id,
        afterSegmentIndex: digests.length - 1,
        throughSegmentIndex: a.currentJournalSequence,
        limit: 100
      });
      if (!page.length) conflict();
      for (const s of page) {
        if (
          s.sourceStartOffset !== offset ||
          s.segmentIndex !== digests.length ||
          s.previousContentDigest !== (digests.at(-1) ?? null)
        )
          conflict();
        hash.update(segmentBytes(s));
        digests.push(s.contentDigest);
        offset = s.sourceEndOffset;
      }
    }
    if (offset !== a.providerCursorOffset) conflict();
    return {
      digests,
      prefix: digests.length
        ? {
            startOffset: a.journalStartOffset,
            endOffset: offset,
            digest: hash.digest("hex")
          }
        : undefined
    };
  };
  if (artifact && from < artifact.providerCursorOffset && !replay)
    return { status: "excluded" };
  if (!bytesBase64 && !replay) {
    if (
      installation === "cli" &&
      turn.start &&
      (!artifact || artifact.currentJournalSequence < 0)
    ) {
      if (artifact) {
        const anchor = await cliAnchor(repo, actor, artifact);
        const prefix =
          anchor.currentJournalSequence >= 0
            ? (await previous(anchor)).prefix
            : await historicalPrefix(repo, actor, anchor);
        if (prefix) return { status: "ready", prefix };
      }
      // No retained bytes exist. Admit only the observed, policy-checked
      // request, never the earlier unsigned history or an excluded gap.
      return { status: "ready", initialOffset: from };
    }
    const proof = artifact ? await previous(artifact) : undefined;
    return { status: "ready", prefix: proof?.prefix };
  }
  const registration = (sourceGenerationId: string) => {
    const originKeyId = randomUUID();
    const signer = sign({ koedHome, sourceGenerationId, originKeyId });
    if (signer.deviceInstanceId !== deviceInstanceId) conflict();
    return {
      sourceGenerationId,
      originKeyId,
      originDeploymentId: signer.deploymentId,
      originDeviceId: deviceInstanceId,
      originPublicKey: signer.publicKey,
      storageProvider: storage.provider,
      storagePrefix: grokBuildDigest(sourceGenerationId).slice(0, 24),
      sourceCreatedAt: new Date(turn.requestedAt).toISOString()
    };
  };
  let segment: Segment;
  if (replay && artifact) {
    const [existing] = await repo.listConversationSourceSegmentsByIndex(actor, {
      artifactId: artifact.id,
      afterSegmentIndex: artifact.currentJournalSequence - 1,
      throughSegmentIndex: artifact.currentJournalSequence,
      limit: 1
    });
    if (
      !existing ||
      existing.sourceStartOffset !== from ||
      existing.sourceEndOffset !== to ||
      existing.plaintextDigest !== turn.rangeDigest
    )
      conflict();
    signerFor(artifact);
    segment = existing;
  } else {
    const bytes = Buffer.from(bytesBase64 ?? "", "base64");
    const parsed = parseGrokBuildTurn(installation, bytes);
    if (
      !parsed ||
      bytes.length !== to - from ||
      parsed.digest !== turn.rangeDigest ||
      grokBuildDigest(parsed.prompt) !== turn.promptDigest ||
      (installation === "cli" &&
        grokBuildDigest(parsed.answer) !== turn.answerDigest)
    )
      conflict();
    await guard();
    if (!artifact) {
      const result =
        await repo.ensureConversationSourceArtifactForCapturedSession(actor, {
          session: {
            externalSessionId,
            sourceRuntime: source.sourceRuntime,
            sourceKind: source.sourceKind,
            sourceAdapterVersion: source.sourceAdapterVersion,
            sourceFingerprint: fingerprint,
            captureMethod: "api",
            cwd: folder,
            folderObservation,
            repositoryIdentity,
            idempotencyKey: externalSessionId,
            sourceHash: fingerprint,
            metadata: { sourceAdapterVersion: source.sourceAdapterVersion }
          },
          artifact: {
            ...source,
            ...registration(randomUUID()),
            externalSessionId,
            logicalSourceId: randomUUID(),
            replicaRole: "origin_local",
            sourceFingerprint: fingerprint,
            journalStartOffset: from,
            liveStartOffset: from,
            journalStartLine: 0,
            liveStartLine: 0,
            currentSourceLength: to,
            redactedSourceLabel: "transcript.jsonl"
          }
        });
      artifact = result.artifact;
    }
    if (from > artifact.providerCursorOffset) {
      const parent = artifact;
      const signer = signerFor(parent);
      const { digests } = await previous(parent);
      await guard();
      const closure =
        parent.closureHash ??
        (
          await repo.finalizeConversationSourceArtifact(actor, {
            artifactId: parent.id,
            signedClosure: signStoredConversationSourceClosure({
              source: parent,
              contentDigests: digests,
              closedAt: new Date().toISOString(),
              sign: (data) => signer.sign(data)
            })
          })
        ).artifact.closureHash ??
        conflict();
      // Offsets are absolute. Lines count retained records and one gap marker.
      const line = parent.providerCursorLine + 1;
      const prefixDigest = grokBuildDigest(
        JSON.stringify([closure, from, turnId])
      );
      await guard();
      artifact = (
        await repo.createConversationSourceSuccessorGeneration(actor, {
          ...registration(
            conversationSourceRewriteGenerationId(
              parent.sourceGenerationId,
              prefixDigest
            )
          ),
          parentArtifactId: parent.id,
          expectedParentClosureHash: closure,
          sourceRewrite: {
            kind:
              installation === "cli"
                ? "grok_build_cli_capture_resume"
                : "grok_build_desktop_capture_resume",
            prefixDigest,
            journalStartOffset: from,
            liveStartOffset: from,
            journalStartLine: line,
            liveStartLine: line,
            currentSourceLength: to
          }
        })
      ).artifact;
    }
    if (artifact.providerCursorOffset !== from || artifact.closureHash)
      conflict();
    // Do not extend a journal while a previous turn still needs settling.
    const frontier = await repo.getConversationSourceConsumerCursor(actor, {
      artifactId: artifact.id,
      consumerKind: "canonical_live"
    });
    if ((frontier?.sourceOffset ?? artifact.liveStartOffset) !== from)
      conflict();
    const signer = signerFor(artifact);
    const [last] =
      artifact.currentJournalSequence < 0
        ? []
        : await repo.listConversationSourceSegmentsByIndex(actor, {
            artifactId: artifact.id,
            afterSegmentIndex: artifact.currentJournalSequence - 1,
            throughSegmentIndex: artifact.currentJournalSequence,
            limit: 1
          });
    if (artifact.currentJournalSequence >= 0 && last?.sourceEndOffset !== from)
      conflict();
    segment = await appendVerifiedRange({
      context,
      storage,
      actor,
      signer,
      artifact,
      bytes,
      lines: parsed.lines,
      last,
      observedAt,
      guard
    });
  }
  const cursorKey = {
    artifactId: artifact.id,
    consumerKind: "canonical_live" as const
  };
  const cursor = await repo.getConversationSourceConsumerCursor(
    actor,
    cursorKey
  );
  if (
    cursor?.sourceOffset === to &&
    cursor.lastVerifiedDigest === segment.plaintextDigest
  )
    return { status: eligible ? "done" : "excluded" };
  if ((cursor?.sourceOffset ?? artifact.liveStartOffset) !== from) conflict();
  const advance = (excluded: boolean) =>
    repo.advanceConversationSourceConsumerCursor(actor, {
      ...cursorKey,
      expectedSourceOffset: from,
      sourceOffset: to,
      sourceLine: segment.sourceEndLine,
      segmentIndex: segment.segmentIndex,
      lastVerifiedDigest: segment.plaintextDigest,
      parserState: excluded ? { turnId, excluded: true } : { turnId }
    });
  if (!eligible) {
    // A pause after append can exclude this exact signed replay. Settle
    // only its cursor, without reading content or projecting the turn.
    if (!isDeepStrictEqual(evidence, read())) conflict();
    await advance(true);
    return { status: "excluded" };
  }
  const verified = parseGrokBuildTurn(installation, segmentBytes(segment));
  if (
    !verified ||
    verified.digest !== turn.rangeDigest ||
    grokBuildDigest(verified.prompt) !== turn.promptDigest ||
    (installation === "cli" &&
      grokBuildDigest(verified.answer) !== turn.answerDigest)
  )
    conflict();
  const items = grokBuildItems({
    installation,
    sessionId: artifact.sessionId,
    externalSessionId,
    turnId,
    sourceFingerprint: fingerprint,
    observedAt,
    lineIndexOffset: segment.sourceStartLine,
    turn: verified
  });
  await guard();
  const persisted = await repo.createConversationItems(actor, {
    items,
    atomicTurn: true
  });
  await guard();
  const projection = await repo.projectPendingConversationItems(actor, {
    visibility: "personal",
    workClass: "live_capture_projection",
    conversationItemIds: persisted.map((row) => row.id),
    limit: persisted.length
  });
  if (projection.rawItemsWaitingForAgentSeal) conflict();
  await context.capture.scheduleProjectedMemoryEventProcessing(
    repo,
    actor,
    projection.memoryEventScopes
  );
  await guard();
  await advance(false);
  return { status: "done" };
}

async function appendVerifiedRange({
  context,
  storage,
  actor,
  signer,
  artifact,
  bytes,
  lines,
  last,
  observedAt,
  guard
}: {
  context: ApiRouteContext;
  storage: ConversationSourceStorage;
  actor: { userId: string };
  signer: ReturnType<ConversationSourceSignerFactory>;
  artifact: Artifact;
  bytes: Buffer;
  lines: number;
  last?: Segment;
  observedAt: string;
  guard: () => Promise<void>;
}) {
  const repo = context.requireRepository();
  const from = artifact.providerCursorOffset;
  const to = from + bytes.length;
  const digest = grokBuildDigest(bytes);
  const manifest: Manifest = {
    protocol: "koed.conversation-source-replication/v1",
    sourceComponentSchemaVersion: 1,
    sourceComponentId: artifact.sourceComponentId,
    sourceComponentRole: artifact.sourceComponentRole,
    parentSourceComponentId: artifact.parentSourceComponentId,
    contentFraming: "jsonl",
    logicalSourceId: artifact.logicalSourceId,
    sourceGenerationId: artifact.sourceGenerationId,
    originKeyId: artifact.originKeyId,
    segmentIndex: artifact.currentJournalSequence + 1,
    startByteCursor: from,
    endByteCursor: to,
    startItemCursor: artifact.providerCursorLine,
    endItemCursor: artifact.providerCursorLine + lines,
    previousContentDigest: last?.contentDigest ?? null,
    plaintextDigest: digest,
    sourceFormat: artifact.artifactFormat,
    adapterVersion: artifact.sourceAdapterVersion,
    sourceCreatedAt: artifact.sourceCreatedAt,
    priorGenerationClosure:
      artifact.priorGenerationClosure as Manifest["priorGenerationClosure"]
  };
  const signature = signer.sign(
    Buffer.from(canonicalizeConversationSourceReplicationManifest(manifest))
  );
  await guard();
  const stored = storage.put({
    artifactId: artifact.id,
    plaintextDigest: digest,
    bytes
  });
  return (
    await repo.appendConversationSourceSegment(actor, {
      ...stored,
      artifactId: artifact.id,
      expectedProviderOffset: from,
      expectedProviderLine: manifest.startItemCursor,
      sourceEndOffset: to,
      sourceEndLine: manifest.endItemCursor,
      plaintextDigest: digest,
      plaintextSize: bytes.length,
      storageProvider: storage.provider,
      signedManifest: { ...manifest },
      originSignature: signature,
      manifestDigest:
        calculateConversationSourceReplicationManifestDigest(manifest),
      previousContentDigest: manifest.previousContentDigest,
      contentDigest: calculateConversationSourceReplicationContentDigest({
        manifest,
        signature
      }),
      currentSourceLength: to,
      sourceModifiedAt: observedAt
    })
  ).segment;
}

// The coordinator submits an opaque snapshot. The API resolves the native
// identity again and accepts neither a caller-supplied path nor content.
export async function prepareGrokBuildHistory(
  context: ApiRouteContext,
  storage: ConversationSourceStorage,
  sign: ConversationSourceSignerFactory,
  userId: string,
  payload: unknown
) {
  const { installation, historyId, externalSessionId, snapshot } = z
    .strictObject({
      installation: z.enum(["cli", "desktop"]),
      historyId: z.uuid(),
      externalSessionId: z.string().min(1).max(512),
      snapshot: z.string().regex(/^[a-f0-9]{64}$/)
    })
    .parse(payload);
  const koedHome = context.config.koedHome;
  const read = () => grokBuildHistoryGrant(koedHome, installation, historyId);
  const grant = read() ?? conflict();
  const check = () => {
    if (!isDeepStrictEqual(grant, read())) conflict();
  };
  const skipped = { status: "skipped" };
  const [candidate] = await discoverGrokBuildHistory(grant, check, [
    externalSessionId
  ]);
  if (!candidate || candidate.snapshot !== snapshot) return skipped;
  const source = grokBuildSourceAdapters[installation];
  const { folder, frontierOffset } = candidate;
  const actor = { userId };
  const repo = context.requireRepository();
  const identity = { sourceKind: source.sourceKind, externalSessionId };
  const fingerprint = grokBuildDigest(
    JSON.stringify([source.sourceAdapterVersion, externalSessionId, folder])
  );
  let artifact = await repo.getConversationSourceArtifactByProviderIdentity(
    actor,
    { ...identity, sourceComponentId: "history" }
  );
  const existing = await repo.getConversationSourceArtifactByProviderIdentity(
    actor,
    { ...identity, earliestJournalStart: true }
  );
  if (
    existing &&
    (existing.sourceFingerprint !== fingerprint ||
      existing.journalStartOffset !== frontierOffset)
  )
    return skipped;
  const guard = async () => {
    const live = await repo.getConversationSourceArtifactByProviderIdentity(
      actor,
      { ...identity, earliestJournalStart: true }
    );
    if (
      live &&
      (live.sourceFingerprint !== fingerprint ||
        live.journalStartOffset < frontierOffset)
    )
      conflict();
    const policy = await repo.getEffectiveCapturePolicy(actor, {
      sessionId: artifact?.sessionId ?? live?.sessionId,
      threadId: externalSessionId,
      projectId: folder,
      requireUniformProjectCapture: true
    });
    if (
      policy.visibility !== "personal" ||
      policy.captureState !== "enabled" ||
      policy.paused
    )
      conflict();
    check();
  };
  await guard();
  const range = await readGrokBuildHistory(grant, candidate, check);
  if (!range) return skipped;
  if ("status" in range) return range;
  const { bytes, lines } = range;
  const snapshotLines = range.snapshotLines ?? lines;
  const partial = bytes.length < frontierOffset;
  if (
    bytes.length > frontierOffset ||
    (partial ? snapshotLines <= lines : snapshotLines !== lines)
  )
    conflict();
  if (!artifact) {
    const sourceGenerationId = randomUUID();
    const originKeyId = randomUUID();
    const signer = sign({ koedHome, sourceGenerationId, originKeyId });
    if (signer.deviceInstanceId !== grant.deviceInstanceId) conflict();
    await guard();
    const base = {
      ...source,
      externalSessionId,
      sourceFingerprint: fingerprint,
      sourceGenerationId,
      originKeyId,
      logicalSourceId: randomUUID(),
      originDeviceId: grant.deviceInstanceId,
      originPublicKey: signer.publicKey,
      originDeploymentId: signer.deploymentId,
      storageProvider: storage.provider,
      storagePrefix: grokBuildDigest(sourceGenerationId).slice(0, 24),
      sourceCreatedAt: new Date(candidate.created).toISOString(),
      redactedSourceLabel: "transcript.jsonl",
      replicaRole: "origin_local" as const,
      liveStartLine: snapshotLines,
      liveStartOffset: frontierOffset,
      currentSourceLength: frontierOffset
    };
    // Anchor future live appends after the snapshot, with no historical
    // content in the live component. Both belong to the same generation.
    const parent = (
      await repo.ensureConversationSourceArtifactForCapturedSession(actor, {
        session: {
          ...identity,
          sourceRuntime: source.sourceRuntime,
          sourceAdapterVersion: source.sourceAdapterVersion,
          sourceFingerprint: fingerprint,
          captureMethod: "api",
          cwd: folder,
          repositoryIdentity: unresolvedHistoricalRepositoryIdentity(),
          idempotencyKey: externalSessionId,
          sourceHash: fingerprint,
          metadata: { sourceAdapterVersion: source.sourceAdapterVersion }
        },
        artifact: {
          ...base,
          journalStartLine: snapshotLines,
          journalStartOffset: frontierOffset
        }
      })
    ).artifact;
    if (
      parent.journalStartOffset !== frontierOffset ||
      parent.journalStartLine !== snapshotLines ||
      parent.sourceFingerprint !== fingerprint
    )
      return skipped;
    await guard();
    artifact = await repo.ensureConversationSourceArtifact(actor, {
      ...base,
      sessionId: parent.sessionId,
      logicalSourceId: parent.logicalSourceId,
      sourceGenerationId: parent.sourceGenerationId,
      originKeyId: parent.originKeyId,
      originPublicKey: parent.originPublicKey,
      storagePrefix: parent.storagePrefix,
      journalStartOffset: 0,
      journalStartLine: 0,
      liveStartLine: lines,
      liveStartOffset: bytes.length,
      currentSourceLength: bytes.length,
      sourceComponentId: "history",
      sourceComponentRole: "auxiliary",
      parentSourceComponentId: "main"
    });
  }
  const signer = sign({
    koedHome,
    sourceGenerationId: artifact.sourceGenerationId,
    originKeyId: artifact.originKeyId
  });
  if (
    artifact.sourceFingerprint !== fingerprint ||
    artifact.sourceComponentId !== "history" ||
    artifact.originKeyStatus !== "active" ||
    signer.publicKey !== artifact.originPublicKey ||
    signer.deviceInstanceId !== grant.deviceInstanceId ||
    signer.deviceInstanceId !== artifact.originDeviceId ||
    signer.deploymentId !== artifact.originDeploymentId ||
    artifact.liveStartOffset !== bytes.length ||
    artifact.liveStartLine !== lines
  )
    conflict();
  const segment =
    artifact.currentJournalSequence < 0
      ? await appendVerifiedRange({
          context,
          storage,
          actor,
          signer,
          artifact,
          bytes,
          lines,
          observedAt: candidate.latestActivityAt,
          guard
        })
      : (
          await repo.listConversationSourceSegmentsByIndex(actor, {
            artifactId: artifact.id,
            afterSegmentIndex: -1,
            throughSegmentIndex: 0,
            limit: 1
          })
        )[0];
  if (!segment || segment.plaintextDigest !== grokBuildDigest(bytes))
    conflict();
  check();
  return {
    status: "ready",
    ...(partial ? { partial: true } : {}),
    artifactId: artifact.id,
    digest: segment.plaintextDigest
  };
}
