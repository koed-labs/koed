import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import {
  antigravityAppSourceAdapter,
  antigravityCliSourceAdapter,
  antigravitySourceIdentity,
  antigravityCaptureScopeSchema,
  antigravityCaptureScopeRewriteDigest,
  conversationSourceRewriteGenerationId,
  type AntigravityCaptureScope,
  type AntigravitySourceAdapter
} from "@koed-labs/shared";
import { z } from "zod";
import { antigravityCaptureRegistrationContext } from "./capture-repository-context.js";
import {
  buildAntigravityTurnCompletion,
  parseAntigravityTranscriptSegment
} from "./antigravity-transcript-adapter.js";
import {
  advanceAntigravityLinePosition,
  isAntigravityTurnAfterBoundary,
  antigravityTranscriptBatchBytes,
  readAntigravityTranscriptRange,
  readVerifiedAntigravityTurn,
  requireCapturableAntigravityTurn,
  type AntigravityObservedTurn
} from "./antigravity-transcript-range.js";
import {
  openAntigravityTranscript,
  type AntigravityTranscriptSurface
} from "./antigravity-transcript.js";
import { MemoryApiError, type MemoryApiClient } from "./index.js";
import {
  persistRawConversationItems,
  projectRawConversationItems
} from "./raw-conversation-items.js";

const position = z.number().int().nonnegative();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const artifactSchema = z.object({
  id: z.uuid(),
  sessionId: z.uuid(),
  sourceGenerationId: z.uuid(),
  sourceComponentId: z.string().default("main"),
  sourceFingerprint: digest,
  antigravityCaptureScope: antigravityCaptureScopeSchema.optional(),
  journalStartOffset: position,
  providerCursorOffset: position,
  providerCursorLine: position,
  liveStartOffset: position,
  liveStartLine: position,
  closureHash: digest.nullish()
});
const segmentSchema = z.object({
  id: z.uuid(),
  segmentIndex: position,
  sourceStartOffset: position,
  sourceEndOffset: position,
  sourceStartLine: position,
  sourceEndLine: position,
  plaintextSize: z
    .number()
    .int()
    .positive()
    .max(antigravityTranscriptBatchBytes),
  plaintextDigest: digest
});
const cursorSchema = z.object({
  sourceOffset: position,
  sourceLine: position,
  parserState: z.unknown().optional()
});
const policySchema = z.object({
  captureState: z.enum(["enabled", "disabled", "ask"]),
  visibility: z.string(),
  paused: z.boolean(),
  captureNotBefore: z.string().datetime({ offset: true }).nullable()
});
type Artifact = z.infer<typeof artifactSchema>;
type Segment = z.infer<typeof segmentSchema>;
export const antigravitySourceArtifactSchema = artifactSchema;
const sha256 = (value: Uint8Array | string): string =>
  createHash("sha256").update(value).digest("hex");

export interface AntigravityCaptureConsent {
  revision: number;
  updatedAt: string;
}

export const antigravitySourceFingerprint = (
  source: AntigravitySourceAdapter,
  externalSessionId: string,
  cwd: string | undefined,
  workspacePaths?: readonly string[]
) =>
  sha256(
    antigravitySourceIdentity(source, externalSessionId, cwd, workspacePaths)
  );

export const getAntigravitySourceArtifact = async (
  client: MemoryApiClient,
  externalSessionId: string,
  source: AntigravitySourceAdapter,
  options?: { sourceComponentId?: string; earliestJournalStart?: boolean }
) => {
  try {
    const result = await client.lookupConversationSourceArtifact({
      sourceKind: source.sourceKind,
      externalSessionId,
      ...options
    });
    return artifactSchema.parse(result.artifact);
  } catch (error) {
    if (error instanceof MemoryApiError && error.status === 404) return null;
    throw error;
  }
};

const findSegment = async (
  client: MemoryApiClient,
  artifactId: string,
  afterOffset: number
) => {
  const result = await client.listConversationSourceSegments(artifactId, {
    afterOffset,
    limit: 1
  });
  return z.array(segmentSchema).parse(result.segments)[0];
};

const readJournalSegment = async (
  client: MemoryApiClient,
  artifactId: string,
  segment: Segment
) => {
  const data = await client.getConversationSourceSegmentContent(
    artifactId,
    segment.id
  );
  const bytes = Buffer.from(
    z
      .string()
      .max(Math.ceil(antigravityTranscriptBatchBytes / 3) * 4)
      .parse(data.bytesBase64),
    "base64"
  );
  if (
    bytes.length !== segment.plaintextSize ||
    bytes.length !== segment.sourceEndOffset - segment.sourceStartOffset ||
    sha256(bytes) !== segment.plaintextDigest
  )
    throw new Error("antigravity_journal_segment_digest_mismatch");
  return bytes;
};

const verifyConsumedTurn = async (
  client: MemoryApiClient,
  artifact: Artifact,
  turn: AntigravityObservedTurn,
  nativeBytes: Buffer
) => {
  if (artifact.liveStartOffset > turn.startOffset) return false;
  const { cursor } = await client.getConversationSourceCursor(
    artifact.id,
    "canonical_live"
  );
  const consumed = cursorSchema.nullable().parse(cursor);
  if (!consumed || consumed.sourceOffset < turn.endOffset) return false;
  // The CLI watcher can journal later records before it receives the Stop.
  // Verify the observed interval rather than relying on the latest parser state.
  let offset = turn.startOffset;
  let remainingBytes = nativeBytes.length + 2 * antigravityTranscriptBatchBytes;
  while (offset < turn.endOffset) {
    const segment = await findSegment(client, artifact.id, offset);
    if (
      !segment ||
      segment.sourceStartOffset > offset ||
      segment.sourceEndOffset <= offset ||
      segment.sourceEndOffset > artifact.providerCursorOffset ||
      segment.plaintextSize > remainingBytes
    )
      return false;
    const bytes = await readJournalSegment(client, artifact.id, segment);
    const end = Math.min(turn.endOffset, segment.sourceEndOffset);
    if (
      !bytes
        .subarray(
          offset - segment.sourceStartOffset,
          end - segment.sourceStartOffset
        )
        .equals(
          nativeBytes.subarray(
            offset - turn.startOffset,
            end - turn.startOffset
          )
        )
    )
      return false;
    remainingBytes -= bytes.length;
    offset = end;
  }
  return true;
};

export const verifyAntigravityProviderEdge = async (
  client: MemoryApiClient,
  file: FileHandle,
  artifact: Artifact
) => {
  if (artifact.providerCursorOffset === artifact.journalStartOffset) return;
  const segment = await findSegment(
    client,
    artifact.id,
    artifact.providerCursorOffset - 1
  );
  if (
    !segment ||
    segment.sourceEndOffset !== artifact.providerCursorOffset ||
    segment.sourceEndLine !== artifact.providerCursorLine ||
    segment.sourceEndOffset - segment.sourceStartOffset !==
      segment.plaintextSize
  ) {
    throw new Error("antigravity_journal_edge_missing");
  }
  const covered = Buffer.alloc(segment.plaintextSize);
  let total = 0;
  while (total < covered.length) {
    const { bytesRead } = await file.read(
      covered,
      total,
      covered.length - total,
      segment.sourceStartOffset + total
    );
    if (!bytesRead)
      throw new Error("antigravity_transcript_covered_prefix_changed");
    total += bytesRead;
  }
  if (sha256(covered) !== segment.plaintextDigest)
    throw new Error("antigravity_transcript_covered_prefix_changed");
};

const consumeJournal = async ({
  client,
  artifact,
  externalSessionId,
  source,
  captureNotBeforeMs,
  requireAuthorization
}: {
  client: MemoryApiClient;
  artifact: Artifact;
  externalSessionId: string;
  source: AntigravitySourceAdapter;
  captureNotBeforeMs: number;
  requireAuthorization: () => Promise<void>;
}): Promise<boolean> => {
  if (artifact.providerCursorOffset <= artifact.liveStartOffset) return false;
  const response = await client.getConversationSourceCursor(
    artifact.id,
    "canonical_live"
  );
  const cursor = cursorSchema.nullable().parse(response.cursor);
  const offset = cursor?.sourceOffset ?? artifact.liveStartOffset;
  const line = cursor?.sourceLine ?? artifact.liveStartLine;
  if (offset === artifact.providerCursorOffset) return false;
  if (
    offset < artifact.liveStartOffset ||
    offset > artifact.providerCursorOffset
  )
    throw new Error("antigravity_journal_cursor_outside_retained_source");
  const segment = await findSegment(client, artifact.id, offset);
  if (
    !segment ||
    segment.sourceStartOffset !== offset ||
    segment.sourceStartLine !== line ||
    segment.sourceEndOffset > artifact.providerCursorOffset
  )
    throw new Error("antigravity_journal_cursor_mismatch");
  const bytes = await readJournalSegment(client, artifact.id, segment);
  const parsed = parseAntigravityTranscriptSegment({
    bytes,
    absoluteStartOffset: offset,
    lineIndexOffset: line,
    capturedSessionId: artifact.sessionId,
    externalSessionId,
    source,
    sourceFingerprint: artifact.sourceFingerprint,
    captureNotBeforeMs,
    prior: cursor?.parserState
  });
  if (
    parsed.checkpoint.offset !== segment.sourceEndOffset ||
    parsed.checkpoint.lineCount !== segment.sourceEndLine
  )
    throw new Error("antigravity_journal_segment_range_mismatch");
  await requireAuthorization();
  if (parsed.items.length > 0) {
    const label =
      source === antigravityAppSourceAdapter
        ? "Antigravity App"
        : "Antigravity CLI";
    const persisted = await persistRawConversationItems(
      client,
      parsed.items,
      label
    );
    await requireAuthorization();
    await projectRawConversationItems(client, persisted, label);
  }
  await client.advanceConversationSourceCursor(artifact.id, {
    consumerKind: "canonical_live",
    expectedSourceOffset: offset,
    sourceOffset: segment.sourceEndOffset,
    sourceLine: segment.sourceEndLine,
    segmentIndex: segment.segmentIndex,
    lastVerifiedDigest: segment.plaintextDigest,
    parserState: parsed.parserState
  });
  return true;
};

interface AntigravitySourceInput {
  client: MemoryApiClient;
  home: string;
  koedHome: string;
  cwd?: string;
  workspacePaths?: readonly string[];
  externalSessionId: string;
  surface?: AntigravityTranscriptSurface;
  observedTurn?: AntigravityObservedTurn;
  readConsent: () => AntigravityCaptureConsent | null;
}

type AntigravitySourceWork =
  | { kind: "capture"; historyAuthorized?: () => boolean }
  | { kind: "register-recall"; stillObserved: () => boolean };

/** A true result keeps this observation queued for more Capture work. */
export const captureAntigravityTranscript = async (
  input: AntigravitySourceInput & { historyAuthorized?: () => boolean }
): Promise<boolean> =>
  (await processAntigravitySource(input, {
    kind: "capture",
    historyAuthorized: input.historyAuthorized
  })) === "more-capture";

/** Bind a first request to a Conversation without writing transcript content. */
export const registerAntigravityRecallSource = async (
  input: AntigravitySourceInput & { stillObserved: () => boolean }
): Promise<boolean> =>
  (await processAntigravitySource(input, {
    kind: "register-recall",
    stillObserved: input.stillObserved
  })) === "registered";

const processAntigravitySource = async (
  {
    client,
    home,
    koedHome,
    cwd,
    workspacePaths,
    externalSessionId,
    surface = "cli",
    observedTurn,
    readConsent
  }: AntigravitySourceInput,
  work: AntigravitySourceWork
): Promise<"done" | "registered" | "more-capture"> => {
  const consent = readConsent();
  if (!consent) return "done";
  if (surface === "cli" && !cwd)
    throw new Error("antigravity_transcript_source_identity_invalid");
  if (!observedTurn) return "done";
  // Only a native first request can establish an empty origin without
  // skipping an earlier completed turn waiting in the Capture queue.
  if (work.kind === "register-recall" && observedTurn.startOffset !== 0)
    return "done";
  const source =
    surface === "app"
      ? antigravityAppSourceAdapter
      : antigravityCliSourceAdapter;
  const consentAt = Date.parse(consent.updatedAt);
  if (!Number.isFinite(consentAt))
    throw new Error("antigravity_capture_consent_invalid");
  const fingerprint = antigravitySourceFingerprint(
    source,
    externalSessionId,
    cwd,
    workspacePaths
  );
  let artifact = await getAntigravitySourceArtifact(
    client,
    externalSessionId,
    source
  );
  if (work.kind === "register-recall" && artifact) return "registered";
  const captureScope = {
    cwd: cwd ?? null,
    ...(workspacePaths ? { workspacePaths: [...workspacePaths] } : {})
  };
  const matchesScope = (current: Artifact) =>
    (current.antigravityCaptureScope
      ? antigravitySourceFingerprint(
          source,
          externalSessionId,
          current.antigravityCaptureScope.cwd ?? undefined,
          current.antigravityCaptureScope.workspacePaths
        )
      : current.sourceFingerprint) === fingerprint;
  const scopeChanged = Boolean(artifact && !matchesScope(artifact));
  const separatesLocalHistory = Boolean(
    artifact && artifact.journalStartOffset < artifact.liveStartOffset
  );
  const pendingHistory =
    artifact && artifact.providerCursorOffset < artifact.liveStartOffset
      ? artifact
      : undefined;

  const requireConsent = () => {
    const current = readConsent();
    if (
      current?.revision !== consent.revision ||
      current.updatedAt !== consent.updatedAt
    )
      throw new Error("antigravity_capture_consent_changed");
  };
  const getBoundary = async (scope: AntigravityCaptureScope = captureScope) => {
    requireConsent();
    let boundary = consentAt;
    const primary = artifact
      ? { sessionId: artifact.sessionId }
      : { projectId: scope.cwd ?? undefined, threadId: externalSessionId };
    const mounted = (scope.workspacePaths ?? (scope.cwd ? [scope.cwd] : []))
      .filter((folder) => artifact || folder !== scope.cwd)
      .map((projectId) => ({ ...primary, projectId }));
    const responses = await Promise.all(
      [primary, ...mounted].map((scope) =>
        client.getEffectiveCapturePolicy({
          includeCaptureBoundary: true,
          ...scope
        })
      )
    );
    requireConsent();
    for (const response of responses) {
      const policy = policySchema.parse(response.policy);
      if (
        policy.captureState !== "enabled" ||
        policy.paused ||
        policy.visibility !== "personal"
      )
        return null;
      if (policy.captureNotBefore !== null)
        boundary = Math.max(boundary, Date.parse(policy.captureNotBefore));
    }
    return boundary;
  };
  const captureNotBeforeMs = await getBoundary();
  if (captureNotBeforeMs === null) return "done";
  // Preserve a completed-turn signal while the history writer owns the
  // journal prefix. On withdrawal, resume strictly at or after the live frontier.
  if (pendingHistory && work.kind === "capture" && work.historyAuthorized?.())
    return "more-capture";
  const requireAuthorization = async () => {
    if ((await getBoundary()) !== captureNotBeforeMs)
      throw new Error("antigravity_capture_policy_changed");
  };
  const consume = (
    current: Artifact,
    boundary = captureNotBeforeMs,
    scope = captureScope
  ) =>
    consumeJournal({
      client,
      artifact: current,
      externalSessionId,
      source,
      captureNotBeforeMs: boundary,
      requireAuthorization: async () => {
        if ((await getBoundary(scope)) !== boundary)
          throw new Error("antigravity_capture_policy_changed");
      }
    });
  if (
    work.kind === "capture" &&
    artifact &&
    !scopeChanged &&
    (await consume(artifact))
  )
    return "more-capture";
  if (
    work.kind === "capture" &&
    artifact?.antigravityCaptureScope &&
    scopeChanged &&
    !pendingHistory
  ) {
    // A later turn must not project a prior segment under its new policy.
    const previousScope = artifact.antigravityCaptureScope;
    const previousBoundary = await getBoundary(previousScope);
    if (
      previousBoundary !== null &&
      (await consume(artifact, previousBoundary, previousScope))
    )
      return "more-capture";
  }

  requireConsent();
  const file = await openAntigravityTranscript(
    home,
    externalSessionId,
    surface
  );
  if (!file) return "done";
  try {
    const observed = await file.stat();
    const size = observedTurn.endOffset;
    const registerSource = async (start: { offset: number; line: number }) => {
      const result = await client.ensureConversationSourceArtifact({
        sourceSession: {
          externalSessionId,
          sourceRuntime: source.sourceRuntime,
          captureMethod: "api",
          cwd,
          ...antigravityCaptureRegistrationContext(
            koedHome,
            source.sourceKind,
            externalSessionId,
            cwd
          ),
          idempotencyKey: `${source.sourceRuntime}:${externalSessionId}`,
          sourceHash: fingerprint,
          metadata: {
            sourceKind: source.sourceKind,
            sourceAdapterVersion: source.sourceAdapterVersion,
            ...(workspacePaths
              ? { antigravityWorkspacePaths: workspacePaths }
              : {})
          }
        },
        sourceKind: source.sourceKind,
        externalSessionId,
        sourceFingerprint: fingerprint,
        artifactFormat: source.artifactFormat,
        artifactFormatVersion: source.artifactFormatVersion,
        journalStartOffset: start.offset,
        journalStartLine: start.line,
        liveStartOffset: start.offset,
        liveStartLine: start.line,
        currentSourceLength: size,
        sourceCreatedAt: new Date(
          observed.birthtimeMs || observed.mtimeMs
        ).toISOString(),
        sourceModifiedAt: observed.mtime.toISOString(),
        redactedSourceLabel: "transcript.jsonl"
      });
      return artifactSchema.parse(result.artifact);
    };
    let position = {
      offset:
        pendingHistory?.liveStartOffset ?? artifact?.providerCursorOffset ?? 0,
      line: pendingHistory?.liveStartLine ?? artifact?.providerCursorLine ?? 0
    };
    const turnBytes = await readVerifiedAntigravityTurn(
      file,
      observed.size,
      observedTurn
    );
    if (
      !turnBytes ||
      !isAntigravityTurnAfterBoundary(
        turnBytes,
        captureNotBeforeMs,
        work.kind === "register-recall"
      )
    )
      return "done";
    // Keep the same signed frontier as completed Capture, but do not append,
    // project or publish any bytes until a verified Stop is processed.
    if (work.kind === "register-recall") {
      await requireAuthorization();
      const checked = await file.stat();
      if (
        checked.size !== observed.size ||
        checked.mtimeMs !== observed.mtimeMs ||
        !work.stillObserved()
      )
        return "done";
      await registerSource({ offset: 0, line: 0 });
      return "registered";
    }
    requireCapturableAntigravityTurn(turnBytes);
    if (size <= position.offset) {
      if (
        artifact &&
        !scopeChanged &&
        !pendingHistory &&
        (await verifyConsumedTurn(client, artifact, observedTurn, turnBytes))
      ) {
        const turnInput = {
          bytes: turnBytes,
          capturedSessionId: artifact.sessionId,
          externalSessionId,
          source
        };
        const { parserState } = parseAntigravityTranscriptSegment({
          ...turnInput,
          absoluteStartOffset: observedTurn.startOffset,
          lineIndexOffset: 0,
          sourceFingerprint: artifact.sourceFingerprint,
          captureNotBeforeMs
        });
        const completion = buildAntigravityTurnCompletion({
          ...turnInput,
          rawCursorState: parserState
        });
        if (completion) {
          const label =
            surface === "app" ? "Antigravity App" : "Antigravity CLI";
          await requireAuthorization();
          const persisted = await persistRawConversationItems(
            client,
            [completion],
            label
          );
          await requireAuthorization();
          await projectRawConversationItems(client, persisted, label);
        }
      }
      return "done";
    }
    if (scopeChanged && observedTurn.startOffset < position.offset)
      return "done";
    if (artifact) await verifyAntigravityProviderEdge(client, file, artifact);
    if (observedTurn.startOffset > position.offset)
      position = await advanceAntigravityLinePosition(
        file,
        position,
        observedTurn.startOffset
      );
    let range;
    do {
      requireConsent();
      range = await readAntigravityTranscriptRange({
        file,
        size,
        position,
        captureNotBeforeMs,
        observedTurn: {
          startOffset: observedTurn.startOffset,
          bytes: turnBytes
        }
      });
      if (range.bytes.length > 0) break;
      if (range.end.offset === position.offset) return "done";
      position = range.end;
    } while (position.offset < size);
    if (range.bytes.length === 0) return "done";
    const checked = await file.stat();
    if (checked.size !== observed.size || checked.mtimeMs !== observed.mtimeMs)
      throw new Error("antigravity_transcript_changed_during_read");
    await requireAuthorization();
    if (pendingHistory && work.historyAuthorized?.()) return "more-capture";
    if (!artifact) artifact = await registerSource(range.start);
    else if (
      artifact.closureHash ||
      scopeChanged ||
      separatesLocalHistory ||
      range.start.offset > artifact.providerCursorOffset
    ) {
      if (!artifact.closureHash) {
        artifact = artifactSchema.parse(
          (
            await client.finalizeConversationSourceArtifact(artifact.id, {
              expectedProviderOffset: artifact.providerCursorOffset,
              expectedProviderLine: artifact.providerCursorLine
            })
          ).artifact
        );
      }
      if (!artifact.closureHash)
        throw new Error("antigravity_journal_closure_missing");
      await requireAuthorization();
      const kind =
        surface === "app"
          ? "antigravity_app_capture_resume"
          : "antigravity_capture_resume";
      const frontier = {
        kind,
        journalStartOffset: range.start.offset,
        journalStartLine: range.start.line,
        liveStartOffset: range.start.offset,
        liveStartLine: range.start.line,
        currentSourceLength: size
      } as const;
      const prefixDigest = scopeChanged
        ? antigravityCaptureScopeRewriteDigest(frontier, captureScope)
        : sha256(JSON.stringify([kind, range.start.offset, range.start.line]));
      const sourceGenerationId = conversationSourceRewriteGenerationId(
        artifact.sourceGenerationId,
        prefixDigest
      );
      artifact = artifactSchema.parse(
        (
          await client.createConversationSourceSuccessorGeneration(
            artifact.id,
            {
              expectedParentClosureHash: artifact.closureHash,
              sourceGenerationId,
              originKeyId: conversationSourceRewriteGenerationId(
                sourceGenerationId,
                prefixDigest
              ),
              sourceRewrite: {
                ...frontier,
                prefixDigest,
                ...(scopeChanged
                  ? { antigravityCaptureScope: captureScope }
                  : {})
              }
            }
          )
        ).artifact
      );
    }
    if (
      !matchesScope(artifact) ||
      artifact.closureHash ||
      artifact.providerCursorOffset !== range.start.offset ||
      artifact.providerCursorLine !== range.start.line
    )
      throw new Error("antigravity_journal_append_frontier_changed");
    await requireAuthorization();
    artifact = artifactSchema.parse(
      (
        await client.appendConversationSourceSegment(artifact.id, {
          expectedProviderOffset: range.start.offset,
          expectedProviderLine: range.start.line,
          sourceEndOffset: range.end.offset,
          sourceEndLine: range.end.line,
          plaintextDigest: sha256(range.bytes),
          plaintextSize: range.bytes.length,
          bytesBase64: range.bytes.toString("base64"),
          ...(range.end.offset === observedTurn.endOffset &&
          artifact.liveStartOffset <= observedTurn.startOffset
            ? { antigravityCompletedTurn: observedTurn }
            : {}),
          currentSourceLength: size,
          sourceModifiedAt: observed.mtime.toISOString()
        })
      ).artifact
    );
    await consume(artifact);
    return "more-capture";
  } finally {
    await file.close();
  }
};
