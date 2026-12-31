import { z } from "zod";
import { grokBuildSourceAdapters } from "@koed-labs/shared";
import {
  automaticHistoricalAdmission,
  HISTORICAL_CAPTURE_POLICY_EXCLUDED,
  completeAutomaticHistoricalRun,
  completeAutomaticHistoricalSource,
  createHistoricalSourceInOpenRun,
  historicalSourceExcludedByRange,
  resumeHistoricalSourceExcludedByRange,
  selectHistoricalCandidates,
  skipAutomaticHistoricalSource,
  skippedHistoricalSourceResult,
  transitionAutomaticHistoricalSource
} from "./automatic-historical-provider.js";
import {
  discoverGrokBuildHistory,
  grokBuildHistoryGrant,
  type GrokHistoryCandidate
} from "./grok-build-history.js";
import type { GrokBuildInstallation } from "./grok-build-transcript.js";
import type { HistoricalProviderAdapter } from "./historical-ingestion-coordinator.js";
import { MemoryApiError, type MemoryApiClient } from "./index.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const prepared = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("skipped"),
    diagnosticCode: z
      .enum(["grok_history_invalid_timestamp", "grok_history_incomplete_turn"])
      .optional()
  }),
  z.object({
    status: z.literal("ready"),
    artifactId: z.uuid(),
    digest,
    partial: z.literal(true).optional()
  })
]);
const source = z.object({
  id: z.uuid(),
  sessionId: z.uuid(),
  runId: z.uuid(),
  state: z.string(),
  failureReason: z.string().nullish(),
  rawIngestedRecordCount: z.int().optional(),
  semanticReady: z.boolean().optional(),
  lcmComplete: z.boolean().optional(),
  historicalCursorOffset: z.int().nonnegative(),
  registrationFrontierOffset: z.int().positive()
});

const effectivePolicy = z.object({
  captureState: z.string(),
  visibility: z.string(),
  paused: z.boolean(),
  source: z.string(),
  policy: z
    .object({ captureState: z.string().nullable() })
    .nullable()
    .optional()
});

export function createGrokBuildHistoricalProvider(
  client: MemoryApiClient,
  home: string,
  installation: GrokBuildInstallation,
  historyId: string,
  signal: AbortSignal
): HistoricalProviderAdapter<GrokHistoryCandidate> {
  const aiClient = grokBuildSourceAdapters[installation].sourceKind;
  const requireGrant = () => {
    signal.throwIfAborted();
    const grant = grokBuildHistoryGrant(home, installation, historyId);
    if (!grant) throw new Error("grok_history_consent_changed");
    return grant;
  };
  return {
    aiClient,
    candidateId: (c) => c.sourceSessionId,
    async discoverCandidates(ids, diagnostic) {
      return discoverGrokBuildHistory(
        requireGrant(),
        requireGrant,
        ids,
        diagnostic
      );
    },
    selectCandidates: (candidates, now) =>
      selectHistoricalCandidates({
        aiClient,
        candidates,
        now,
        adapterState: (c) => ({ projectId: c.folder, snapshot: c.snapshot })
      }),
    async processNextBatch({ selection, runId }) {
      requireGrant();
      const state = selection.adapterState;
      const waiting = { state: "waiting" as const, selection, runId };
      const progress = { state: "progress" as const, selection, runId };
      const completed = () => ({
        ...progress,
        state: "completed" as const,
        ...(state?.partial === true
          ? { partial: true, diagnosticCode: "grok_history_incomplete_turn" }
          : {})
      });
      const skip = (diagnosticCode: string) => ({
        state: "skipped" as const,
        selection,
        runId,
        diagnosticCode
      });
      if (
        !state ||
        typeof state.projectId !== "string" ||
        typeof state.snapshot !== "string"
      )
        return skip("grok_history_snapshot_missing");
      const projectId = state.projectId;
      const checkPolicy = async (record?: z.infer<typeof source>) => {
        const response = await client.effectiveCapturePolicy({
          projectId,
          threadId: selection.candidateId,
          sessionId: record?.sessionId,
          requireUniformProjectCapture: "1"
        });
        requireGrant();
        const policy = effectivePolicy.parse(response.policy);
        if (policy.paused || policy.visibility !== "personal")
          return { ...waiting, waitReason: "capture_policy" };
        if (policy.captureState === "enabled") return;
        // The uniform check can report disabled even for an enabled thread.
        // Only a restriction on this Conversation can retire its selection.
        const rule = policy.policy === undefined ? policy : policy.policy;
        if (
          policy.source !== "thread" ||
          (policy.captureState !== "disabled" &&
            policy.captureState !== "ask") ||
          (rule?.captureState !== "disabled" && rule?.captureState !== "ask")
        )
          return { ...waiting, waitReason: "capture_policy" };
        if (!record) return skip(HISTORICAL_CAPTURE_POLICY_EXCLUDED);
        await skipAutomaticHistoricalSource(
          client,
          record,
          HISTORICAL_CAPTURE_POLICY_EXCLUDED
        );
        return skippedHistoricalSourceResult(
          record,
          selection,
          HISTORICAL_CAPTURE_POLICY_EXCLUDED
        );
      };
      if (!selection.artifactId) {
        const gate = await checkPolicy();
        if (gate) return gate;
        const admission = await automaticHistoricalAdmission(client);
        if (!admission.admitted)
          return { ...waiting, waitReason: admission.reason };
        requireGrant();
        const result = prepared.parse(
          await client.prepareGrokBuildHistory({
            installation,
            historyId,
            externalSessionId: selection.candidateId,
            snapshot: state.snapshot
          })
        );
        if (result.status === "skipped")
          return skip(result.diagnosticCode ?? "grok_history_unavailable");
        return {
          ...progress,
          selection: {
            ...selection,
            artifactId: result.artifactId,
            adapterState: {
              ...state,
              digest: result.digest,
              ...(result.partial ? { partial: true } : {})
            }
          }
        };
      }
      const artifactId = selection.artifactId;
      let record;
      try {
        record = source.parse(
          (await client.lookupHistoricalImportSource(artifactId)).source
        );
      } catch (error) {
        if (!(error instanceof MemoryApiError) || error.status !== 404)
          throw error;
        requireGrant();
        const gate = await checkPolicy();
        if (gate) return gate;
        const run = await createHistoricalSourceInOpenRun(client, runId, {
          aiClient,
          artifactId,
          grokHistoryId: historyId,
          maxFrontierOffset: selection.frontierOffset,
          detectedProject: { cwd: projectId, path: projectId }
        });
        return { ...progress, runId: run.runId };
      }
      requireGrant();
      progress.runId = record.runId;
      if (record.state === "completed") return completed();
      if (
        record.state === "skipped" &&
        !historicalSourceExcludedByRange(record)
      )
        return skippedHistoricalSourceResult(record, selection);
      if (record.historicalCursorOffset < record.registrationFrontierOffset) {
        const gate = await checkPolicy(record);
        if (gate) return gate;
      }
      if (historicalSourceExcludedByRange(record)) {
        await resumeHistoricalSourceExcludedByRange(client, record);
        return progress;
      }
      if (["discovered", "eligible", "queued"].includes(record.state)) {
        await transitionAutomaticHistoricalSource(client, record);
        return progress;
      }
      if (record.state !== "importing") return waiting;
      if (record.historicalCursorOffset < record.registrationFrontierOffset) {
        const admission = await automaticHistoricalAdmission(client);
        if (!admission.admitted)
          return { ...waiting, waitReason: admission.reason };
        requireGrant();
        await client.ingestHistoricalImportBatch(record.id, {
          kind: "journal_range",
          expectedSourceOffset: 0,
          sourceOffset: record.registrationFrontierOffset,
          segmentIndex: 0,
          lastVerifiedDigest: digest.parse(state.digest),
          grokHistoryId: historyId
        });
        return progress;
      }
      const completion = await completeAutomaticHistoricalSource(
        client,
        record
      );
      if (completion.completed) return completed();
      return {
        ...progress,
        state: "source_exhausted",
        diagnosticCode: completion.diagnosticCode,
        waitReason: completion.waitReason
      };
    },
    async completeRun(runId) {
      requireGrant();
      await completeAutomaticHistoricalRun(client, runId);
    }
  };
}
