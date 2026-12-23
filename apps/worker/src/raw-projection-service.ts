import type { Visibility } from "@koed-labs/core";
import type {
  EmbeddableSourceType,
  MemorySourceRepository
} from "@koed-labs/db";
import {
  lcmCompactQueueName,
  memoryEmbedQueueName,
  type KoedWorkClass
} from "@koed-labs/shared";
import type { Logger } from "pino";
import { settleAll } from "./settle-all.js";
import { createHistoricalFollowUp } from "./historical-follow-up.js";
import {
  decideHistoricalAdmission,
  type HistoricalAdmissionDecision,
  type HistoricalImportBatchConfig
} from "./historical-admission.js";

interface ProjectionReport {
  actors: number;
  noProgressActors: number;
  projected: number;
  scanned: number;
  waitingForAgentSeal: number;
  newlyWaitingForAgentSeal: number;
  nextAgentSealAtMs?: number;
}

interface HistoricalAdmissionHealth {
  apiHealthy: boolean;
  embeddingServiceHealthy: boolean;
  capacityProfileHealthy: boolean;
  queueHealthy: boolean;
}

interface HistoricalBatchResult {
  decision: HistoricalAdmissionDecision;
  report: ProjectionReport;
}

type ProjectedEventDispatch =
  | { mode: "await_completion" }
  | {
      mode: "overlap";
      // Resolves when dispatch starts; the pass must join before dependent work.
      start(dispatch: () => Promise<unknown>): Promise<void>;
    };

interface ProjectionWakeClient {
  query(sql: string): Promise<unknown>;
  on(
    event: "notification",
    listener: (message: { channel: string; payload?: string }) => void
  ): void;
  on(event: "error", listener: (error: Error) => void): void;
  removeAllListeners(): void;
  release(): void;
}

export interface RawProjectionServiceConfig {
  actorLimit: number;
  batchLimit: number;
  embeddingDispatchKey: string;
  localProjectionQueue?: boolean;
  enqueueLcmCompaction(
    requesterContext: { userId: string },
    visibility: Visibility,
    dispatchKey: string,
    workClass?: KoedWorkClass,
    jobId?: string,
    sessionId?: string,
    finalize?: boolean
  ): Promise<unknown>;
  // Resolves only after queue dispatch completes, not event processing.
  enqueueProjectedMemoryEventProcessing(
    actor: { userId: string },
    scopes: Awaited<
      ReturnType<MemorySourceRepository["projectPendingConversationItems"]>
    >["memoryEventScopes"]
  ): Promise<unknown>;
  enqueueSourceEmbedding(
    sourceType: EmbeddableSourceType,
    sourceId: string,
    dispatchKey: string,
    workClass?: KoedWorkClass,
    jobId?: string
  ): Promise<unknown>;
  getHistoricalAdmissionHealth(): Promise<HistoricalAdmissionHealth>;
  recoverProjectedMemoryEventProcessing(): Promise<number>;
  historicalImport: HistoricalImportBatchConfig;
  logger: Logger;
  logPassTimings?: boolean;
  repository: MemorySourceRepository;
  wakePool?: { connect(): Promise<ProjectionWakeClient> };
}

export interface RawProjectionService {
  run(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

const emptyProjectionReport = (): ProjectionReport => ({
  actors: 0,
  noProgressActors: 0,
  projected: 0,
  scanned: 0,
  waitingForAgentSeal: 0,
  newlyWaitingForAgentSeal: 0
});

const addProjectionResult = (
  report: ProjectionReport,
  result: Awaited<
    ReturnType<MemorySourceRepository["projectPendingConversationItems"]>
  >
): void => {
  report.actors += 1;
  report.projected += result.rawItemsProjected;
  report.scanned += result.rawItemsScanned;
  report.waitingForAgentSeal += result.rawItemsWaitingForAgentSeal;
  report.newlyWaitingForAgentSeal +=
    result.rawItemsNewlyWaitingForAgentSeal ?? 0;
  if (result.nextAgentSealAtMs !== undefined)
    report.nextAgentSealAtMs = Math.min(
      report.nextAgentSealAtMs ?? Infinity,
      result.nextAgentSealAtMs
    );
  if (result.rawItemsScanned > 0 && result.rawItemsProjected === 0) {
    report.noProgressActors += 1;
  }
};

const projectActors = async (
  config: RawProjectionServiceConfig,
  workClass: "live_capture_projection" | "historical_import_backfill",
  input: { limit: number; maxBytes?: number; maxRuntimeMs?: number },
  actorLimit: number,
  pendingProgress: Set<string>,
  dispatch: ProjectedEventDispatch
): Promise<ProjectionReport> => {
  const report = emptyProjectionReport();
  const actors = await config.repository.listConversationProjectionActors({
    limit: actorLimit,
    workClass
  });
  for (const actor of actors) {
    const result = await config.repository.projectPendingConversationItems(
      actor,
      { ...input, workClass, includeProgressedSessionIds: true }
    );
    for (const id of result.progressedSessionIds ?? []) pendingProgress.add(id);
    const enqueue = () =>
      config.enqueueProjectedMemoryEventProcessing(
        actor,
        result.memoryEventScopes
      );
    if (dispatch.mode === "overlap") await dispatch.start(enqueue);
    else await enqueue();
    addProjectionResult(report, result);
  }
  return report;
};

const processRebuildActors = async (
  config: RawProjectionServiceConfig,
  beforeRebuild: () => Promise<void>
): Promise<{ jobs: number; events: number }> => {
  const actors = await config.repository.listSemanticMemoryRebuildActors({
    limit: config.actorLimit
  });
  if (actors.length) await beforeRebuild();
  let events = 0;
  let jobs = 0;
  for (const actor of actors) {
    const result = await config.repository.processDueSemanticMemoryRebuilds(
      actor,
      { limit: config.batchLimit }
    );
    await config.enqueueProjectedMemoryEventProcessing(
      actor,
      result.memoryEventScopes
    );
    events += result.memoryEventsCreated;
    jobs += result.jobsCompleted;
  }
  return { events, jobs };
};

const logHistoricalDecision = (
  logger: Logger,
  decision: HistoricalAdmissionDecision,
  backlog: Awaited<
    ReturnType<MemorySourceRepository["getConversationProjectionBacklog"]>
  >,
  report: ProjectionReport
): void => {
  logger.info(
    {
      event: {
        name: "worker.historical_import.admission",
        category: "projection"
      },
      historicalImport: {
        admitted: decision.admitted,
        reason: decision.admitted ? null : decision.reason,
        pendingRows: backlog.historicalImportRows,
        pendingBytes: backlog.historicalImportBytes,
        liveRows: backlog.liveProjectionRows,
        parkedLiveRows: backlog.parkedLiveProjectionRows,
        projectedRows: report.projected,
        scannedRows: report.scanned
      }
    },
    "historical import admission evaluated"
  );
};

const enqueueHistoricalFinalizations = async (
  config: RawProjectionServiceConfig,
  sources: Awaited<
    ReturnType<MemorySourceRepository["reconcileHistoricalImportProgress"]>
  >["finalizations"]
): Promise<void> => {
  await settleAll(
    sources.map(async (source) =>
      config.enqueueLcmCompaction(
        { userId: source.ownerUserId },
        "personal",
        `historical-import-finalize-${source.sourceId}`,
        "historical_import_backfill",
        `historical-import-finalize-${source.sourceId}`,
        source.sessionId,
        true
      )
    )
  );
};

const reconcileLcmCompactionJobs = async (
  config: RawProjectionServiceConfig
): Promise<boolean> => {
  const scopes = await config.repository.listPendingLcmDispatchScopes({
    limit: config.actorLimit
  });
  const results = await Promise.allSettled(
    scopes.map((scope) =>
      config.enqueueLcmCompaction(
        { userId: scope.ownerUserId },
        scope.visibility,
        scope.dispatchKey,
        scope.workClass,
        scope.jobId
      )
    )
  );
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      continue;
    }
    const scope = scopes[index];
    config.logger.warn(
      {
        event: {
          name: "worker.lcm_reconciliation.job_enqueue.failed",
          category: "queue"
        },
        queue: { name: lcmCompactQueueName },
        job: { name: "compact-scope" },
        actor: { user_id: scope?.ownerUserId },
        resource: {
          type: "compaction_scope",
          visibility: scope?.visibility,
          pendingMemoryEventIds: scope?.pendingMemoryEventIds
        },
        err: result.reason
      },
      "could not enqueue pending LCM compaction scope"
    );
  }
  return results.some((result) => result.status === "rejected");
};

const reconcileEmbeddingJobs = async (
  config: RawProjectionServiceConfig
): Promise<boolean> => {
  const sources = await config.repository.listSourcesNeedingEmbeddings(
    config.batchLimit,
    config.localProjectionQueue
      ? { localProjectionQueue: memoryEmbedQueueName }
      : undefined
  );
  const results = await Promise.allSettled(
    sources.map((source) =>
      config.enqueueSourceEmbedding(
        source.sourceType,
        source.sourceId,
        config.embeddingDispatchKey,
        source.workClass ?? "normal_embedding_lcm",
        source.reconciliationJobId
      )
    )
  );
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      continue;
    }
    const source = sources[index];
    config.logger.warn(
      {
        event: {
          name: "worker.embedding_reconciliation.job_enqueue.failed",
          category: "queue"
        },
        queue: { name: memoryEmbedQueueName },
        job: { name: "embed-source" },
        resource: { type: source?.sourceType, id: source?.sourceId },
        err: result.reason
      },
      "could not enqueue pending embedding source"
    );
  }
  return results.some((result) => result.status === "rejected");
};

const runHistoricalBatch = async (
  config: RawProjectionServiceConfig,
  decision: HistoricalAdmissionDecision,
  start: () => void,
  finish: () => void,
  pendingProgress: Set<string>,
  dispatch: ProjectedEventDispatch
): Promise<HistoricalBatchResult> => {
  if (!decision.admitted) {
    return { decision, report: emptyProjectionReport() };
  }
  const lease = await config.repository.tryAcquireHistoricalProjectionLease();
  if (!lease) {
    return {
      decision: { admitted: false, reason: "concurrency_cap" },
      report: emptyProjectionReport()
    };
  }
  start();
  try {
    const report = await projectActors(
      config,
      "historical_import_backfill",
      {
        limit: config.historicalImport.maxRows,
        maxBytes: config.historicalImport.maxBytes,
        maxRuntimeMs: config.historicalImport.maxRuntimeMs
      },
      config.historicalImport.maxConcurrency,
      pendingProgress,
      dispatch
    );
    return { decision, report };
  } finally {
    finish();
    await lease.release();
  }
};

const logProjectionReport = (
  logger: Logger,
  live: ProjectionReport,
  historical: ProjectionReport
): void => {
  if (live.scanned + historical.scanned === 0) {
    return;
  }
  logger.info(
    {
      event: {
        name: "worker.raw_projection.catchup.completed",
        category: "projection"
      },
      projection: { live, historical }
    },
    "raw conversation projection catch-up completed"
  );
};

const logRebuildReport = (
  logger: Logger,
  rebuild: { jobs: number; events: number }
): void => {
  if (rebuild.jobs === 0) {
    return;
  }
  logger.info(
    {
      event: {
        name: "worker.raw_projection.semantic_rebuild.completed",
        category: "projection"
      },
      projection: {
        rebuildJobs: rebuild.jobs,
        rebuiltEvents: rebuild.events
      }
    },
    "semantic memory rebuild completed"
  );
};

export const createRawProjectionService = (
  config: RawProjectionServiceConfig
): RawProjectionService => {
  let currentRun: Promise<void> | null = null;
  let activeHistoricalBatches = 0;
  let processingRequested = false;
  let recoveryOnlyRequested = false;
  let runAgain = false;
  let nextPassRecoveryOnly = true;
  const repeat = (recoveryOnly: boolean) => {
    runAgain = true;
    nextPassRecoveryOnly &&= recoveryOnly;
  };
  let stopped = false;
  let wakeClient: ProjectionWakeClient | null = null;
  let wakeReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeReconnectAttempt = 0;
  let dueTimer: ReturnType<typeof setTimeout> | null = null;
  let agentSealWake: {
    atMs: number;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let recoveryAttempt = 0;

  const historySessions = new Set<string>();
  const followUp = createHistoricalFollowUp();
  let historicalRecoveryCursor: string | null = null;
  let nextHistoricalRecoveryAt = 0;
  let lastDownstreamRecoveryAt: number | undefined;
  let historicalRecoveryTimer: ReturnType<typeof setTimeout> | null = null;

  const reconcileHistoricalProgress = async (
    dispatch?: () => Promise<unknown>
  ) => {
    const sessionIds = [...historySessions].slice(0, 32);
    for (const session of sessionIds) historySessions.delete(session);
    const recover = Date.now() >= nextHistoricalRecoveryAt;
    try {
      if (dispatch) await dispatch();
      const progress =
        await config.repository.reconcileHistoricalImportProgress({
          sessionIds,
          recoveryAfterSourceId: recover ? historicalRecoveryCursor : undefined
        });
      await enqueueHistoricalFinalizations(config, progress.finalizations);
      if (recover) {
        historicalRecoveryCursor = progress.nextRecoverySourceId;
        nextHistoricalRecoveryAt =
          Date.now() + (historicalRecoveryCursor ? 5_000 : 30_000);
      }
      return progress;
    } catch (error) {
      for (const session of sessionIds) historySessions.add(session);
      throw error;
    }
  };

  let lastPassFinishedAt: number | undefined;

  const runOnce = async (recoveryOnly = false, automatic = false) => {
    const startedAt = config.logPassTimings ? performance.now() : undefined;
    const stages: Record<string, number> = {};
    const timed = <T>(name: string, work: () => Promise<T>): Promise<T> => {
      if (startedAt === undefined) return work();
      const start = performance.now();
      return Promise.resolve()
        .then(work)
        .finally(() => {
          stages[name] = Math.round(performance.now() - start);
        });
    };
    let outcome: "completed" | "failed" = "failed";
    let live: ProjectionReport | undefined;
    let historical: HistoricalBatchResult | undefined;
    try {
      live = await timed("liveProjection", () =>
        projectActors(
          config,
          "live_capture_projection",
          { limit: config.batchLimit },
          config.actorLimit,
          historySessions,
          { mode: "await_completion" }
        )
      );
      // Recovery must not race a dispatch for the same outbox rows.
      // Keep the first pass, periodic sweeps and live work synchronous.
      const overlap =
        automatic &&
        !recoveryOnly &&
        live.scanned === 0 &&
        lastDownstreamRecoveryAt !== undefined &&
        Date.now() - lastDownstreamRecoveryAt < 30_000 &&
        Date.now() < nextHistoricalRecoveryAt;
      if (!overlap || !followUp.active) {
        await followUp.finish();
        await timed("projectedEventRecovery", () =>
          config.recoverProjectedMemoryEventProcessing()
        );
      }
      const backlog = await timed("backlog", () =>
        config.repository.getConversationProjectionBacklog()
      );
      const health = await timed("admissionHealth", () =>
        config.getHistoricalAdmissionHealth()
      );
      const decision = decideHistoricalAdmission(
        { ...backlog, ...health, activeHistoricalBatches },
        config.historicalImport
      );
      // Each Projection transaction has already committed its outbox. Take
      // the progress snapshot before the next pass adds more sessions.
      const historicalDispatch: ProjectedEventDispatch = overlap
        ? {
            mode: "overlap",
            start: (dispatch) =>
              followUp.startAfterPrevious(async () => {
                await reconcileHistoricalProgress(dispatch);
              })
          }
        : { mode: "await_completion" };
      historical = await timed("historicalProjection", () =>
        runHistoricalBatch(
          config,
          decision,
          () => {
            activeHistoricalBatches += 1;
          },
          () => {
            activeHistoricalBatches -= 1;
          },
          historySessions,
          historicalDispatch
        )
      );
      if (!historical.report.projected || stopped) await followUp.finish();
      const rebuild = await timed("semanticRebuild", () =>
        processRebuildActors(config, followUp.finish)
      );
      // The outbox above dispatches newly projected events on every pass.
      // Coalesce the broader recovery scans during active historical draining.
      const now = Date.now();
      const recoverDownstream =
        live.projected > 0 ||
        ((!recoveryOnly || backlog.historicalImportRows > 0) &&
          (historical.report.projected === 0 ||
            lastDownstreamRecoveryAt === undefined ||
            now - lastDownstreamRecoveryAt >= 30_000));
      if (recoverDownstream) await followUp.finish();
      const embeddingAdmissionFailed =
        recoverDownstream &&
        (await timed("embeddingReconciliation", () =>
          reconcileEmbeddingJobs(config)
        ));
      const historicalCompletion = followUp.active
        ? undefined
        : await timed("historicalCompletion", () =>
            reconcileHistoricalProgress()
          );
      const lcmAdmissionFailed =
        recoverDownstream &&
        (await timed("lcmReconciliation", () =>
          reconcileLcmCompactionJobs(config)
        ));
      if (recoverDownstream) {
        lastDownstreamRecoveryAt =
          embeddingAdmissionFailed || lcmAdmissionFailed ? undefined : now;
      }
      logHistoricalDecision(
        config.logger,
        historical.decision,
        backlog,
        historical.report
      );
      logProjectionReport(config.logger, live, historical.report);
      logRebuildReport(config.logger, rebuild);
      const nextRebuildDueAt = await timed("nextRebuild", () =>
        config.repository.getNextSemanticMemoryRebuildDueAt()
      );
      outcome = "completed";
      return {
        continueImmediately:
          historySessions.size > 0 ||
          live.projected > 0 ||
          historical.report.projected > 0 ||
          historical.report.newlyWaitingForAgentSeal > 0 ||
          rebuild.jobs > 0 ||
          (historicalCompletion?.sourcesCompleted ?? 0) > 0 ||
          (historicalCompletion?.runsCompleted ?? 0) > 0,
        nextRebuildDueAt,
        nextAgentSealAtMs: Math.min(
          live.nextAgentSealAtMs ?? Infinity,
          historical.report.nextAgentSealAtMs ?? Infinity
        ),
        recoveryNeeded:
          embeddingAdmissionFailed ||
          lcmAdmissionFailed ||
          (backlog.historicalImportRows > 0 && !historical.decision.admitted)
      };
    } catch (error) {
      try {
        await followUp.finish();
      } catch (err) {
        config.logger.warn(
          {
            event: {
              name: "worker.raw_projection.follow_up.failed",
              category: "projection"
            },
            err
          },
          "historical follow-up also failed during projection catch-up"
        );
      }
      config.logger.warn(
        {
          event: {
            name: "worker.raw_projection.catchup.failed",
            category: "projection"
          },
          err: error
        },
        "raw conversation projection catch-up failed"
      );
      throw error;
    } finally {
      if (startedAt !== undefined) {
        const finishedAt = performance.now();
        config.logger.info(
          {
            event: {
              name: "worker.raw_projection.pass_timing",
              category: "projection"
            },
            timing: {
              elapsedMs: Math.round(finishedAt - startedAt),
              idleMs:
                lastPassFinishedAt === undefined
                  ? null
                  : Math.round(startedAt - lastPassFinishedAt),
              stages,
              outcome,
              live: live && {
                scanned: live.scanned,
                projected: live.projected
              },
              historical: historical && {
                scanned: historical.report.scanned,
                projected: historical.report.projected,
                waitReason: historical.decision.admitted
                  ? null
                  : historical.decision.reason
              }
            }
          },
          "raw Projection pass timing"
        );
        lastPassFinishedAt = finishedAt;
      }
    }
  };

  const run = (): Promise<void> => {
    if (!currentRun) {
      currentRun = runOnce()
        .then(() => undefined)
        .finally(() => {
          currentRun = null;
        });
    }
    return currentRun;
  };

  const requestProcessing = (recoveryOnly = false): void => {
    if (stopped) return;
    // Failed passes can emit their own notifications. Keep the scheduled
    // retry authoritative; the next pass rereads the durable backlog.
    if (recoveryTimer && recoveryAttempt > 0) return;
    if (currentRun) {
      repeat(recoveryOnly);
      return;
    }
    if (processingRequested) {
      recoveryOnlyRequested &&= recoveryOnly;
      return;
    }
    processingRequested = true;
    recoveryOnlyRequested = recoveryOnly;
    queueMicrotask(() => {
      const recoveryPass = recoveryOnlyRequested;
      processingRequested = false;
      recoveryOnlyRequested = false;
      if (stopped || currentRun) {
        if (currentRun) repeat(recoveryPass);
        return;
      }
      const joiningFollowUp = followUp.active;
      currentRun = runOnce(recoveryPass, true)
        .then((result) => {
          if (stopped) return;
          // A successful pass joins any prior dispatch. Merely starting
          // the first one after a failure does not confirm recovery.
          if (joiningFollowUp || !followUp.active) recoveryAttempt = 0;
          if (!result.recoveryNeeded && recoveryTimer) {
            clearTimeout(recoveryTimer);
            recoveryTimer = null;
          }
          if (dueTimer) clearTimeout(dueTimer);
          dueTimer = null;
          if (result.nextRebuildDueAt) {
            const delayMs = Math.min(
              Math.max(result.nextRebuildDueAt.getTime() - Date.now(), 0),
              2_147_483_647
            );
            dueTimer = setTimeout(requestProcessing, delayMs);
            dueTimer.unref?.();
          }
          // A later pass may not select the same bundle. Keep its early wake.
          const agentSealAt = result.nextAgentSealAtMs;
          if (agentSealAt < (agentSealWake?.atMs ?? Infinity)) {
            if (agentSealWake) clearTimeout(agentSealWake.timer);
            const timer = setTimeout(
              () => {
                agentSealWake = null;
                requestProcessing();
              },
              Math.min(Math.max(agentSealAt - Date.now(), 0), 2_147_483_647)
            );
            timer.unref?.();
            agentSealWake = { atMs: agentSealAt, timer };
          }
          if (result.recoveryNeeded && !recoveryTimer) {
            recoveryTimer = setTimeout(() => {
              recoveryTimer = null;
              requestProcessing();
            }, 1_000);
            recoveryTimer.unref?.();
          }
          if (historicalRecoveryTimer) clearTimeout(historicalRecoveryTimer);
          historicalRecoveryTimer = setTimeout(
            () => {
              historicalRecoveryTimer = null;
              requestProcessing(true);
            },
            Math.max(0, nextHistoricalRecoveryAt - Date.now())
          );
          historicalRecoveryTimer.unref?.();
          if (result.continueImmediately) repeat(false);
        })
        .catch(() => {
          if (stopped) return;
          if (recoveryTimer) clearTimeout(recoveryTimer);
          const delayMs = Math.min(250 * 2 ** recoveryAttempt, 10_000);
          recoveryAttempt += 1;
          recoveryTimer = setTimeout(() => {
            recoveryTimer = null;
            requestProcessing();
          }, delayMs);
          recoveryTimer.unref?.();
        })
        .finally(() => {
          currentRun = null;
          if (runAgain) {
            runAgain = false;
            const onlyRecovery = nextPassRecoveryOnly;
            nextPassRecoveryOnly = true;
            requestProcessing(onlyRecovery);
          }
        });
    });
  };

  const scheduleWakeReconnect = (): void => {
    if (stopped || wakeReconnectTimer) return;
    const delayMs = Math.min(250 * 2 ** wakeReconnectAttempt, 10_000);
    wakeReconnectAttempt += 1;
    wakeReconnectTimer = setTimeout(() => {
      wakeReconnectTimer = null;
      void connectWakeClient();
    }, delayMs);
    wakeReconnectTimer.unref?.();
  };

  const connectWakeClient = async (): Promise<void> => {
    if (stopped || wakeClient || !config.wakePool) return;
    try {
      const client = await config.wakePool.connect();
      if (stopped || wakeClient) {
        client.release();
        return;
      }
      wakeClient = client;
      const disconnect = () => {
        if (wakeClient !== client) return;
        wakeClient = null;
        client.removeAllListeners();
        client.release();
        scheduleWakeReconnect();
      };
      client.on("error", disconnect);
      try {
        await client.query("listen koed_projection_work");
      } catch {
        disconnect();
        return;
      }
      if (wakeClient !== client) return;
      wakeReconnectAttempt = 0;
      nextHistoricalRecoveryAt = 0;
      historicalRecoveryCursor = null;
      client.on("notification", (message) => {
        if (message.channel !== "koed_projection_work") return;
        const session = message.payload?.match(
          /^history-session:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i
        )?.[1];
        if (session) historySessions.add(session);
        // Progress updates identify the affected session. The outbox still
        // dispatches new work; don't rescan every embedding on each completion.
        requestProcessing(Boolean(session));
      });
      requestProcessing();
    } catch {
      scheduleWakeReconnect();
    }
  };

  return {
    run,
    start() {
      stopped = false;
      nextHistoricalRecoveryAt = 0;
      historicalRecoveryCursor = null;
      void connectWakeClient();
      requestProcessing();
    },
    async stop() {
      stopped = true;
      processingRequested = false;
      runAgain = false;
      nextPassRecoveryOnly = true;
      if (wakeReconnectTimer) clearTimeout(wakeReconnectTimer);
      wakeReconnectTimer = null;
      if (dueTimer) clearTimeout(dueTimer);
      dueTimer = null;
      if (agentSealWake) clearTimeout(agentSealWake.timer);
      agentSealWake = null;
      if (recoveryTimer) clearTimeout(recoveryTimer);
      recoveryTimer = null;
      if (historicalRecoveryTimer) clearTimeout(historicalRecoveryTimer);
      historicalRecoveryTimer = null;
      if (wakeClient) {
        const client = wakeClient;
        wakeClient = null;
        client.removeAllListeners();
        await client
          .query("unlisten koed_projection_work")
          .catch(() => undefined);
        client.release();
      }
      await currentRun;
      try {
        await followUp.finish();
      } catch (err) {
        // The committed outbox will retry this dispatch on the next start.
        config.logger.warn(
          {
            event: {
              name: "worker.raw_projection.shutdown.dispatch_failed",
              category: "projection"
            },
            err
          },
          "historical follow-up failed during shutdown"
        );
      }
    }
  };
};
