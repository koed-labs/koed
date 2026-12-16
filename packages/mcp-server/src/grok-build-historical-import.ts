import { z } from "zod";
import { grokBuildSourceAdapters } from "@koed-labs/shared";
import {
  automaticHistoricalAdmission,
  automaticHistoricalPolicyAdmits,
  completeAutomaticHistoricalRun,
  completeAutomaticHistoricalSource,
  createHistoricalSourceInOpenRun,
  historicalSourceExcludedByRange,
  resumeHistoricalSourceExcludedByRange,
  selectHistoricalCandidates,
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
  z.object({ status: z.literal("skipped") }),
  z.object({ status: z.literal("ready"), artifactId: z.uuid(), digest })
]);
const source = z.object({
  id: z.uuid(),
  runId: z.uuid(),
  state: z.string(),
  failureReason: z.string().nullish(),
  rawIngestedRecordCount: z.int().optional(),
  semanticReady: z.boolean().optional(),
  lcmComplete: z.boolean().optional(),
  historicalCursorOffset: z.int().nonnegative(),
  registrationFrontierOffset: z.int().positive()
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
      if (!selection.artifactId) {
        if (
          !(await automaticHistoricalPolicyAdmits(
            client,
            selection,
            undefined,
            true
          ))
        )
          return { ...waiting, waitReason: "capture_policy" };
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
          return skip("grok_history_unavailable");
        return {
          ...progress,
          selection: {
            ...selection,
            artifactId: result.artifactId,
            adapterState: { ...state, digest: result.digest }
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
        const run = await createHistoricalSourceInOpenRun(client, runId, {
          aiClient,
          artifactId,
          grokHistoryId: historyId,
          maxFrontierOffset: selection.frontierOffset,
          detectedProject: { cwd: state.projectId, path: state.projectId }
        });
        return { ...progress, runId: run.runId };
      }
      requireGrant();
      progress.runId = record.runId;
      if (historicalSourceExcludedByRange(record)) {
        await resumeHistoricalSourceExcludedByRange(client, record);
        return progress;
      }
      if (record.state === "skipped")
        return skippedHistoricalSourceResult(record, selection);
      if (record.state === "completed")
        return { ...progress, state: "completed" };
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
      if (completion.completed) return { ...progress, state: "completed" };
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
