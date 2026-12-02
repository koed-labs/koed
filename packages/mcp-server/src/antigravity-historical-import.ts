import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import {
  antigravityCliSourceAdapter,
  antigravityHistoricalSourceComponent,
  AUTOMATIC_HISTORICAL_WINDOW_DAYS
} from "@koed-labs/shared";
import { z } from "zod";
import { antigravityCaptureRegistrationContext } from "./capture-repository-context.js";
import {
  automaticHistoricalAdmission,
  automaticHistoricalPolicyAdmits,
  completeAutomaticHistoricalRun,
  completeAutomaticHistoricalSource,
  createHistoricalSourceInOpenRun,
  historicalObjectValue,
  resolveAutomaticHistoricalJournalBatchBytes,
  selectRecentHistoricalCandidates,
  transitionAutomaticHistoricalSource
} from "./automatic-historical-provider.js";
import type {
  HistoricalCandidateSelection,
  HistoricalProviderAdapter
} from "./historical-ingestion-coordinator.js";
import {
  antigravitySourceArtifactSchema,
  antigravitySourceFingerprint,
  getAntigravitySourceArtifact,
  verifyAntigravityProviderEdge
} from "./antigravity-transcript-capture.js";
import {
  antigravityTranscriptMaximumBytes,
  readAntigravityHistoricalPrefix
} from "./antigravity-transcript-range.js";
import {
  openAntigravityTranscript,
  parseAntigravityTranscriptMessage
} from "./antigravity-transcript.js";
import { readLastTranscriptTimestampFromHandle } from "./transcript-activity.js";
import { isAntigravityMemoryWorkspace } from "./antigravity-memory-workspace.js";
import { listAntigravityHistoricalSessionFolders } from "./antigravity-session-list.js";
import { MemoryApiError, type MemoryApiClient } from "./index.js";

const source = antigravityCliSourceAdapter;
const position = z.number().int().nonnegative();
const selectionState = z.object({
  projectId: z.string(),
  fileId: z.string(),
  scanOffset: position.optional(),
  scanLine: position.optional()
});
const historicalSource = z.object({
  id: z.uuid(),
  runId: z.uuid(),
  state: z.string(),
  historicalCursorOffset: position,
  registrationFrontierOffset: position
});
const journalSegments = z.array(
  z.object({
    segmentIndex: position,
    sourceStartOffset: position,
    sourceEndOffset: position,
    plaintextDigest: z.string().regex(/^[a-f0-9]{64}$/)
  })
);
const fileId = (stat: { dev: number; ino: number }) =>
  `${stat.dev}:${stat.ino}`;

// ACP supplies the recorded Folder. A deleted worktree is still valid
// provenance; a symlink or other redirected ancestor is not.
const hasUnredirectedRecordedFolder = async (
  folder: string
): Promise<boolean> => {
  if (path.resolve(folder) !== folder) return false;
  for (let current = folder; ; current = path.dirname(current)) {
    try {
      const entry = await lstat(current);
      return entry.isDirectory() && (await realpath(current)) === current;
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        path.dirname(current) === current
      )
        return false;
    }
  }
};

interface AntigravityHistoricalCandidate {
  sourceSessionId: string;
  cwd: string;
  latestActivityAt: string;
  frontierOffset: number;
  fileId: string;
}

export const createAntigravityCliHistoricalProviderAdapter = ({
  client,
  home,
  koedHome,
  executablePath,
  env,
  liveAfterMs,
  consentId,
  readConsentId,
  signal,
  discoverFolders = listAntigravityHistoricalSessionFolders
}: {
  client: MemoryApiClient;
  home: string;
  koedHome: string;
  executablePath: string;
  env: NodeJS.ProcessEnv;
  liveAfterMs: number;
  consentId: string;
  readConsentId: () => string | undefined;
  signal: AbortSignal;
  discoverFolders?: typeof listAntigravityHistoricalSessionFolders;
}): HistoricalProviderAdapter<AntigravityHistoricalCandidate> => {
  if (!Number.isFinite(liveAfterMs))
    throw new Error("antigravity_historical_live_boundary_invalid");
  const maximumBatchBytes = resolveAutomaticHistoricalJournalBatchBytes(env);
  const consent = { antigravityHistoryConsentId: consentId };
  const requireConsent = () => {
    signal.throwIfAborted();
    if (readConsentId() !== consentId)
      throw new Error("antigravity_historical_consent_changed");
  };

  return {
    aiClient: source.sourceKind,
    candidateId: (candidate) => candidate.sourceSessionId,
    async discoverCandidates(candidateIds) {
      requireConsent();
      const folders = await discoverFolders({
        executablePath,
        cwd: koedHome,
        env: { ...env, HOME: home },
        signal
      });
      const wanted = candidateIds && new Set(candidateIds);
      const cutoff = Date.now() - AUTOMATIC_HISTORICAL_WINDOW_DAYS * 86_400_000;
      const candidates: AntigravityHistoricalCandidate[] = [];
      for (const [sourceSessionId, folder] of folders) {
        requireConsent();
        if (wanted && !wanted.has(sourceSessionId)) continue;
        if (isAntigravityMemoryWorkspace(folder)) continue;
        if (!(await hasUnredirectedRecordedFolder(folder))) continue;
        requireConsent();
        const file = await openAntigravityTranscript(
          home,
          sourceSessionId,
          "cli"
        );
        if (!file) continue;
        try {
          const stat = await file.stat();
          if (!stat.size || stat.size > antigravityTranscriptMaximumBytes)
            continue;
          const latestActivityAt = wanted
            ? new Date(0).toISOString()
            : await readLastTranscriptTimestampFromHandle(
                file,
                stat.size,
                (record) =>
                  parseAntigravityTranscriptMessage(record)?.eventTime,
                { allowPartialTail: true, maximumScanBytes: 16 * 1024 * 1024 }
              );
          if (
            !latestActivityAt ||
            (!wanted && Date.parse(latestActivityAt) < cutoff)
          )
            continue;
          candidates.push({
            sourceSessionId,
            cwd: folder,
            latestActivityAt,
            frontierOffset: stat.size,
            fileId: fileId(stat)
          });
        } finally {
          await file.close();
        }
      }
      requireConsent();
      return candidates;
    },
    selectCandidates: (candidates, now) =>
      selectRecentHistoricalCandidates({
        aiClient: source.sourceKind,
        candidates,
        now,
        adapterState: (candidate) => ({
          projectId: candidate.cwd,
          fileId: candidate.fileId
        })
      }),
    async processNextBatch({ candidate, selection, runId }) {
      const result = (
        state:
          | "waiting"
          | "progress"
          | "source_exhausted"
          | "completed"
          | "skipped",
        nextSelection: HistoricalCandidateSelection = selection,
        diagnosticCode?: string
      ) => ({
        state,
        selection: nextSelection,
        ...(runId ? { runId } : {}),
        ...(diagnosticCode ? { diagnosticCode } : {})
      });
      requireConsent();
      const selected = selectionState.parse(selection.adapterState);
      const id = selection.candidateId;
      const fingerprint = antigravitySourceFingerprint(
        source,
        id,
        selected.projectId
      );
      const main = await getAntigravitySourceArtifact(client, id, source);
      if (main && main.sourceFingerprint !== fingerprint)
        return result(
          "skipped",
          selection,
          "antigravity_historical_source_identity_changed"
        );
      // Keep the immutable live journal and its consumer cursor untouched.
      const backfill = Boolean(
        main && main.journalStartOffset === main.liveStartOffset
      );
      let artifact = backfill
        ? await getAntigravitySourceArtifact(client, id, source, {
            sourceComponentId: antigravityHistoricalSourceComponent
          })
        : main;
      if (
        artifact &&
        (artifact.sourceFingerprint !== fingerprint ||
          (main && artifact.sessionId !== main.sessionId))
      )
        return result(
          "skipped",
          selection,
          "antigravity_historical_source_identity_changed"
        );
      if (artifact && artifact.liveStartOffset > selection.frontierOffset)
        return result(
          "skipped",
          selection,
          "historical_import_frontier_conflict"
        );
      const policyAdmits = () =>
        automaticHistoricalPolicyAdmits(client, selection, main?.sessionId);
      if (
        !(await policyAdmits()) ||
        !(await automaticHistoricalAdmission(client)).admitted
      )
        return result("waiting");
      requireConsent();

      if (
        !artifact ||
        artifact.providerCursorOffset < artifact.liveStartOffset
      ) {
        if (!candidate) return result("waiting");
        if (
          candidate.cwd !== selected.projectId ||
          candidate.fileId !== selected.fileId ||
          !(await hasUnredirectedRecordedFolder(selected.projectId))
        )
          return result(
            "skipped",
            selection,
            "antigravity_historical_source_identity_changed"
          );
        const file = await openAntigravityTranscript(home, id, "cli");
        if (!file) return result("waiting");
        try {
          const observed = await file.stat();
          if (
            fileId(observed) !== selected.fileId ||
            observed.size < selection.frontierOffset
          )
            return result(
              "skipped",
              selection,
              "antigravity_historical_source_identity_changed"
            );
          if (!artifact && selection.frontierLine < 0) {
            const earliest = backfill
              ? await getAntigravitySourceArtifact(client, id, source, {
                  earliestJournalStart: true
                })
              : null;
            if (
              backfill &&
              (!earliest || earliest.sessionId !== main?.sessionId)
            )
              return result("waiting");
            const size = Math.min(
              selection.frontierOffset,
              earliest?.journalStartOffset ?? Infinity
            );
            const range = await readAntigravityHistoricalPrefix({
              file,
              size,
              position: {
                offset: selected.scanOffset ?? 0,
                line: selected.scanLine ?? 0
              },
              liveAfterMs,
              maxBytes: maximumBatchBytes
            });
            requireConsent();
            if (range.complete && range.end.offset === 0)
              return result("skipped");
            return result(
              "progress",
              range.complete
                ? {
                    ...selection,
                    frontierOffset: range.end.offset,
                    frontierLine: range.end.line
                  }
                : {
                    ...selection,
                    adapterState: {
                      ...selected,
                      scanOffset: range.end.offset,
                      scanLine: range.end.line
                    }
                  }
            );
          }
          if (!artifact) {
            requireConsent();
            artifact = antigravitySourceArtifactSchema.parse(
              (
                await client.ensureConversationSourceArtifact({
                  sourceSession: {
                    externalSessionId: id,
                    sourceRuntime: source.sourceRuntime,
                    captureMethod: "api",
                    cwd: selected.projectId,
                    ...antigravityCaptureRegistrationContext(
                      koedHome,
                      source.sourceKind,
                      id,
                      selected.projectId
                    ),
                    idempotencyKey: `${source.sourceRuntime}:${id}`,
                    sourceHash: fingerprint,
                    metadata: {
                      sourceKind: source.sourceKind,
                      sourceAdapterVersion: source.sourceAdapterVersion
                    }
                  },
                  sourceKind: source.sourceKind,
                  ...(backfill
                    ? {
                        sourceComponentId: antigravityHistoricalSourceComponent,
                        sourceComponentRole: "auxiliary",
                        parentSourceComponentId: "main"
                      }
                    : {}),
                  externalSessionId: id,
                  artifactFormat: source.artifactFormat,
                  artifactFormatVersion: source.artifactFormatVersion,
                  sourceFingerprint: fingerprint,
                  journalStartOffset: 0,
                  journalStartLine: 0,
                  liveStartOffset: selection.frontierOffset,
                  liveStartLine: selection.frontierLine,
                  currentSourceLength: observed.size,
                  sourceCreatedAt: new Date(
                    observed.birthtimeMs || observed.mtimeMs
                  ).toISOString(),
                  sourceModifiedAt: observed.mtime.toISOString(),
                  redactedSourceLabel: "transcript.jsonl",
                  ...consent
                })
              ).artifact
            );
            if (
              !backfill &&
              artifact.journalStartOffset === artifact.liveStartOffset
            ) {
              // A live registration won the race. Replan as a separate component.
              return result("progress", {
                ...selection,
                frontierLine: -1,
                adapterState: {
                  projectId: selected.projectId,
                  fileId: selected.fileId
                }
              });
            }
            if (
              artifact.sourceFingerprint !== fingerprint ||
              artifact.sourceComponentId !==
                (backfill ? antigravityHistoricalSourceComponent : "main") ||
              artifact.liveStartOffset !== selection.frontierOffset ||
              artifact.liveStartLine !== selection.frontierLine ||
              artifact.journalStartOffset !== 0 ||
              artifact.liveStartOffset === 0
            )
              return result(
                "skipped",
                selection,
                "antigravity_historical_live_frontier_conflict"
              );
            return result("progress", {
              ...selection,
              artifactId: artifact.id
            });
          }
          if (artifact.liveStartOffset > selection.frontierOffset)
            return result(
              "skipped",
              selection,
              "antigravity_historical_frontier_conflict"
            );
          await verifyAntigravityProviderEdge(client, file, artifact);
          requireConsent();
          const batch = await readAntigravityHistoricalPrefix({
            file,
            size: artifact.liveStartOffset,
            position: {
              offset: artifact.providerCursorOffset,
              line: artifact.providerCursorLine
            },
            liveAfterMs,
            maxBytes: maximumBatchBytes
          });
          const checked = await file.stat();
          if (
            checked.size !== observed.size ||
            checked.mtimeMs !== observed.mtimeMs
          )
            return result("waiting");
          if (
            !batch.bytes.length ||
            (batch.complete && batch.end.offset !== artifact.liveStartOffset)
          )
            throw new Error("antigravity_historical_frozen_prefix_changed");
          if (!(await policyAdmits())) return result("waiting");
          requireConsent();
          await client.appendConversationSourceSegment(artifact.id, {
            expectedProviderOffset: batch.start.offset,
            expectedProviderLine: batch.start.line,
            sourceEndOffset: batch.end.offset,
            sourceEndLine: batch.end.line,
            plaintextDigest: createHash("sha256")
              .update(batch.bytes)
              .digest("hex"),
            plaintextSize: batch.bytes.length,
            bytesBase64: batch.bytes.toString("base64"),
            currentSourceLength: observed.size,
            sourceModifiedAt: observed.mtime.toISOString(),
            ...consent
          });
          return result("progress", { ...selection, artifactId: artifact.id });
        } finally {
          await file.close();
        }
      }

      const progress = {
        ...selection,
        artifactId: artifact.id,
        frontierOffset: artifact.liveStartOffset,
        frontierLine: artifact.liveStartLine
      };
      let record: z.infer<typeof historicalSource> | undefined;
      try {
        record = historicalSource.parse(
          historicalObjectValue(
            await client.lookupHistoricalImportSource(artifact.id),
            "source",
            "antigravity_historical_source_missing"
          )
        );
      } catch (error) {
        if (!(error instanceof MemoryApiError) || error.status !== 404)
          throw error;
      }
      requireConsent();
      if (!record) {
        runId = (
          await createHistoricalSourceInOpenRun(client, runId, {
            artifactId: artifact.id,
            aiClient: source.sourceKind,
            maxFrontierOffset: selection.frontierOffset,
            detectedProject: {
              cwd: selected.projectId,
              path: selected.projectId
            },
            ...consent
          })
        ).runId;
        return result("progress", progress);
      }
      runId = record.runId;
      if (record.state === "completed" || record.state === "skipped")
        return result(record.state, progress);
      if (["discovered", "eligible", "queued"].includes(record.state)) {
        await transitionAutomaticHistoricalSource(client, record);
        return result("progress", progress);
      }
      if (record.state !== "importing") return result("waiting", progress);
      if (record.historicalCursorOffset < record.registrationFrontierOffset) {
        const page = await client.listConversationSourceSegments(artifact.id, {
          afterOffset: record.historicalCursorOffset,
          limit: 1
        });
        const segment = journalSegments.parse(page.segments)[0];
        if (
          !segment ||
          segment.sourceStartOffset !== record.historicalCursorOffset ||
          segment.sourceEndOffset > record.registrationFrontierOffset
        )
          throw new Error("antigravity_historical_journal_segment_missing");
        requireConsent();
        await client.ingestHistoricalImportBatch(record.id, {
          kind: "journal_range",
          expectedSourceOffset: segment.sourceStartOffset,
          sourceOffset: segment.sourceEndOffset,
          segmentIndex: segment.segmentIndex,
          lastVerifiedDigest: segment.plaintextDigest,
          ...consent
        });
        return result("progress", progress);
      }
      const completion = await completeAutomaticHistoricalSource(
        client,
        record.id
      );
      return result(
        completion.completed ? "completed" : "source_exhausted",
        progress,
        completion.completed ? undefined : completion.diagnosticCode
      );
    },
    completeRun: async (runId) => {
      requireConsent();
      await completeAutomaticHistoricalRun(client, runId);
    }
  };
};
