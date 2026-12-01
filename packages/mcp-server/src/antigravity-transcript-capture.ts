import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import {
  antigravityAppSourceAdapter,
  antigravityCliSourceAdapter,
  conversationSourceRewriteGenerationId,
  type AntigravitySourceAdapter
} from "@koed-labs/shared";
import { z } from "zod";
import { parseAntigravityTranscriptSegment } from "./antigravity-transcript-adapter.js";
import {
  antigravityTranscriptBatchBytes,
  readAntigravityTranscriptRange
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
  sourceFingerprint: digest,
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
const sha256 = (value: Uint8Array | string): string =>
  createHash("sha256").update(value).digest("hex");

export interface AntigravityCaptureConsent {
  revision: number;
  updatedAt: string;
}

const getArtifact = async (
  client: MemoryApiClient,
  externalSessionId: string,
  source: AntigravitySourceAdapter
) => {
  try {
    const result = await client.lookupConversationSourceArtifact({
      sourceKind: source.sourceKind,
      externalSessionId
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

const verifyProviderEdge = async (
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
  const data = await client.getConversationSourceSegmentContent(
    artifact.id,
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
    sha256(bytes) !== segment.plaintextDigest
  )
    throw new Error("antigravity_journal_segment_digest_mismatch");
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

/** Process one bounded eligible journal batch, recovering durable work first. */
export const captureAntigravityTranscript = async ({
  client,
  home,
  cwd,
  externalSessionId,
  surface = "cli",
  sourceEndOffset,
  readConsent
}: {
  client: MemoryApiClient;
  home: string;
  cwd: string;
  externalSessionId: string;
  surface?: AntigravityTranscriptSurface;
  sourceEndOffset?: number;
  readConsent: () => AntigravityCaptureConsent | null;
}): Promise<boolean> => {
  const consent = readConsent();
  if (!consent) return false;
  const source =
    surface === "app"
      ? antigravityAppSourceAdapter
      : antigravityCliSourceAdapter;
  const consentAt = Date.parse(consent.updatedAt);
  if (!Number.isFinite(consentAt))
    throw new Error("antigravity_capture_consent_invalid");
  const fingerprint = sha256(
    JSON.stringify([source.sourceAdapterVersion, externalSessionId, cwd])
  );
  let artifact = await getArtifact(client, externalSessionId, source);
  if (artifact && artifact.sourceFingerprint !== fingerprint)
    throw new Error("antigravity_transcript_source_identity_changed");

  const requireConsent = () => {
    const current = readConsent();
    if (
      current?.revision !== consent.revision ||
      current.updatedAt !== consent.updatedAt
    )
      throw new Error("antigravity_capture_consent_changed");
  };
  const getBoundary = async () => {
    requireConsent();
    const response = await client.getEffectiveCapturePolicy({
      includeCaptureBoundary: true,
      ...(artifact
        ? { sessionId: artifact.sessionId }
        : { projectId: cwd, threadId: externalSessionId })
    });
    const policy = policySchema.parse(response.policy);
    requireConsent();
    return policy.captureState === "enabled" &&
      !policy.paused &&
      policy.visibility === "personal"
      ? Math.max(
          consentAt,
          policy.captureNotBefore === null
            ? -Infinity
            : Date.parse(policy.captureNotBefore)
        )
      : null;
  };
  const captureNotBeforeMs = await getBoundary();
  if (captureNotBeforeMs === null) return false;
  const requireAuthorization = async () => {
    if ((await getBoundary()) !== captureNotBeforeMs)
      throw new Error("antigravity_capture_policy_changed");
  };
  const consume = (current: Artifact) =>
    consumeJournal({
      client,
      artifact: current,
      externalSessionId,
      source,
      captureNotBeforeMs,
      requireAuthorization
    });
  if (artifact && (await consume(artifact))) return true;

  requireConsent();
  const file = await openAntigravityTranscript(
    home,
    externalSessionId,
    surface
  );
  if (!file) return false;
  try {
    const observed = await file.stat();
    const size = Math.min(observed.size, sourceEndOffset ?? observed.size);
    let position = {
      offset: artifact?.providerCursorOffset ?? 0,
      line: artifact?.providerCursorLine ?? 0
    };
    if (observed.size >= position.offset && size <= position.offset)
      return false;
    if (artifact) await verifyProviderEdge(client, file, artifact);
    let range;
    do {
      requireConsent();
      range = await readAntigravityTranscriptRange({
        file,
        size,
        position,
        captureNotBeforeMs
      });
      if (range.bytes.length > 0) break;
      if (range.end.offset === position.offset) return false;
      position = range.end;
    } while (position.offset < size);
    if (range.bytes.length === 0) return false;
    const checked = await file.stat();
    if (
      checked.size !== observed.size ||
      checked.mtimeMs !== observed.mtimeMs
    ) {
      if (surface === "app")
        throw new Error("antigravity_transcript_changed_during_read");
      return false;
    }
    await requireAuthorization();
    if (!artifact) {
      const result = await client.ensureConversationSourceArtifact({
        sourceSession: {
          externalSessionId,
          sourceRuntime: source.sourceRuntime,
          captureMethod: "api",
          cwd,
          idempotencyKey: `${source.sourceRuntime}:${externalSessionId}`,
          sourceHash: fingerprint,
          metadata: {
            sourceKind: source.sourceKind,
            sourceAdapterVersion: source.sourceAdapterVersion
          }
        },
        sourceKind: source.sourceKind,
        externalSessionId,
        sourceFingerprint: fingerprint,
        artifactFormat: source.artifactFormat,
        artifactFormatVersion: source.artifactFormatVersion,
        journalStartOffset: range.start.offset,
        journalStartLine: range.start.line,
        liveStartOffset: range.start.offset,
        liveStartLine: range.start.line,
        currentSourceLength: size,
        sourceCreatedAt: new Date(
          observed.birthtimeMs || observed.mtimeMs
        ).toISOString(),
        sourceModifiedAt: observed.mtime.toISOString(),
        redactedSourceLabel: "transcript.jsonl"
      });
      artifact = artifactSchema.parse(result.artifact);
    } else if (range.start.offset > artifact.providerCursorOffset) {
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
      const prefixDigest = sha256(
        JSON.stringify([kind, range.start.offset, range.start.line])
      );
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
                kind,
                journalStartOffset: range.start.offset,
                journalStartLine: range.start.line,
                liveStartOffset: range.start.offset,
                liveStartLine: range.start.line,
                prefixDigest,
                currentSourceLength: size
              }
            }
          )
        ).artifact
      );
    }
    if (
      artifact.sourceFingerprint !== fingerprint ||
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
          currentSourceLength: size,
          sourceModifiedAt: observed.mtime.toISOString()
        })
      ).artifact
    );
    await consume(artifact);
    return true;
  } finally {
    await file.close();
  }
};
