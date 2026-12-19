import { randomUUID } from "node:crypto";
import type { MemorySourceRepository } from "@koed-labs/db";
import type { Logger } from "pino";
import { PDS_PEER_ROUTE_REFRESH_MS } from "@koed-labs/shared";

/**
 * Secure runtime adapter owns private-key/group-secret operations and relay wire
 * bytes. Worker receives only opaque work identity and verified materialization
 * metadata. No credential, API Token, PDS secret, manifest, or plaintext enters
 * worker config/logging/queue state.
 */
export interface PdsWorkerSecureRuntime {
  /** Reread configuration at the next cycle without changing the active cycle. */
  invalidateConfiguration?(): void;
  heartbeatGroups?(): Promise<string[]>;
  refreshPeerRoutes?(): Promise<void>;
  waitForWake?(signal?: AbortSignal): Promise<void>;
  reconcileArtifacts?(): Promise<number>;
  reconcileProjectSelections?(): Promise<number>;
  reconcilePersonalConfiguration?(): Promise<number>;
  publish(input: {
    workerId: string;
    outboxId: string;
    closureId: string;
    packageId: string;
    sourceManifestHash: string;
  }): Promise<{ state: "committed" | "acked"; transportId?: string }>;
  publishArtifact?(input: {
    workerId: string;
    outboxId: string;
    artifactId: string;
    packageId: string;
    manifestHash: string;
  }): Promise<{ state: "committed" | "acked"; transportId: string }>;
  outboundState(input: {
    groupId: string;
    transportId: string;
    signal?: AbortSignal;
  }): Promise<"committed" | "acked" | "missing">;
  /** Durable lifecycle controls run before mailbox, publication, or Recall work. */
  pollLifecycle?(): Promise<void>;
  poll(): Promise<
    Array<{
      userId: string;
      groupId: string;
      packageId: string;
      sourceManifestHash: string;
      transportId?: string;
    }>
  >;
  acknowledge?(input: {
    inboxId: string;
    groupId: string;
    packageId: string;
    sourceManifestHash: string;
    originDeviceId: string;
    sourceSequence?: string;
  }): Promise<void>;
  materialize(input: {
    workerId: string;
    inboxId: string;
    groupId: string;
    packageId: string;
    sourceManifestHash: string;
  }): Promise<
    | {
        kind?: "source";
        userId: string;
        retainedPackageId: string;
        localSessionId: string;
        sourceFingerprint: string | null;
        closureHash: string;
        originDeploymentId: string;
        originDeviceId: string;
        sourceSequence: string;
        sourceClosedAt: Date;
        observedAt: Date;
        sourceItemIds: string[];
        closedProfileTransition?:
          | import("@koed-labs/shared").PdsClosedProfileTransition
          | null;
        pdsRepositoryAssignment?: import("@koed-labs/shared").PdsRepositoryAssignment;
        sourceLogicalSessionId?: string;
        sourceContext?: unknown;
      }
    | {
        kind: "checkpoint";
        userId: string;
        retainedPackageId: string;
        originDeviceId: string;
        sourceSequence: string;
        state: string;
        conflict: boolean;
        deferred: boolean;
      }
    | {
        kind: "artifact";
        userId: string;
        originDeviceId: string;
        artifactState: "ready" | "incompatible";
      }
    | {
        kind: "project_selection";
        userId: string;
        originDeviceId: string;
      }
    | {
        kind: "configuration";
        userId: string;
        originDeviceId: string;
      }
  >;
}

let installedSecureRuntime: PdsWorkerSecureRuntime | null = null;

/** Bootstrap-only injection point for platform secret runtime; never environment/config. */
export const installPdsWorkerSecureRuntime = (
  runtime: PdsWorkerSecureRuntime
): void => {
  installedSecureRuntime = runtime;
};

export const getInstalledPdsWorkerSecureRuntime =
  (): PdsWorkerSecureRuntime | null => installedSecureRuntime;

export interface PdsLocalSyncService {
  run(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

type PdsWakeClient = {
  query(sql: string): Promise<unknown>;
  on(
    event: "notification",
    listener: (message: { channel: string; payload?: string }) => void
  ): void;
  on(event: "error", listener: (error: unknown) => void): void;
  removeAllListeners(event?: "notification" | "error"): void;
  release(): void;
};

export const createPdsLocalSyncService = (input: {
  repository: MemorySourceRepository;
  secureRuntime: PdsWorkerSecureRuntime;
  wakePool: { connect(): Promise<PdsWakeClient> };
  logger: Logger;
  workerId?: string;
}): PdsLocalSyncService => {
  const workerId = input.workerId ?? randomUUID();
  let running = false;
  let runAgain = false;
  let stopped = true;
  let wakeClient: PdsWakeClient | null = null;
  let wakeReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeReconnectAttempt = 0;
  let dueTimer: ReturnType<typeof setTimeout> | null = null;
  let remoteWakeAbort: AbortController | null = null;
  let remoteWakeReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let remoteWakeReconnectAttempt = 0;
  let reconciliationRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let peerRouteRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let peerRouteRefreshInFlight: Promise<void> | null = null;
  let lastPeerRouteRefreshAt = 0;
  let reconciliationFailureAttempt = 0;
  let runtimeAvailable = false;
  let stopGeneration = 0;
  const stopWaiters = new Set<() => void>();

  const waitForAckBatches = async (
    batches: Promise<unknown>,
    generation: number
  ): Promise<void> => {
    if (generation !== stopGeneration) return;
    let finish!: () => void;
    const interrupted = new Promise<void>((resolve) => {
      finish = resolve;
    });
    stopWaiters.add(finish);
    const timer = setTimeout(finish, 30_000);
    try {
      await Promise.race([batches, interrupted]);
    } finally {
      clearTimeout(timer);
      stopWaiters.delete(finish);
    }
  };

  const pendingOutboundStates = {
    source: new Map<string, AbortController>(),
    artifact: new Map<string, AbortController>()
  };
  // Hold each claim through slot registration, but never through ACK completion.
  const claimTails: Record<"source" | "artifact", Promise<void>> = {
    source: Promise.resolve(),
    artifact: Promise.resolve()
  };
  const withClaimLock = async <T>(
    kind: "source" | "artifact",
    operation: () => Promise<T>
  ): Promise<T> => {
    const previous = claimTails[kind];
    let release!: () => void;
    claimTails[kind] = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };
  const trackOutboundFinalization = (
    kind: "source" | "artifact",
    id: string,
    operation: (
      controller: AbortController,
      trackLookup: (lookup: Promise<unknown>) => void
    ) => Promise<void>
  ): Promise<void> => {
    const pending = pendingOutboundStates[kind];
    const controller = new AbortController();
    pending.set(id, controller);
    let lookupPending = false;
    let finalizationPending = true;
    const releaseSlot = () => {
      if (lookupPending || finalizationPending) return;
      pending.delete(id);
      if (!stopped) requestProcessing();
    };
    const trackLookup = (lookup: Promise<unknown>) => {
      lookupPending = true;
      void lookup.then(
        () => {
          lookupPending = false;
          releaseSlot();
        },
        () => {
          lookupPending = false;
          releaseSlot();
        }
      );
    };
    return operation(controller, trackLookup).finally(() => {
      finalizationPending = false;
      releaseSlot();
    });
  };
  const boundedOutboundState = async (
    controller: AbortController,
    trackLookup: (lookup: Promise<unknown>) => void,
    entry: { groupId: string; transportId: string },
    generation: number
  ): Promise<"committed" | "acked" | "missing"> => {
    if (generation !== stopGeneration)
      throw new Error("PdsOutboundStateAborted");
    const lookup = Promise.resolve().then(() => {
      if (controller.signal.aborted || generation !== stopGeneration)
        throw new Error("PdsOutboundStateAborted");
      return input.secureRuntime.outboundState({
        ...entry,
        signal: controller.signal
      });
    });
    trackLookup(lookup);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const result = await Promise.race([
        lookup,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new Error("PdsOutboundStateAborted"));
          controller.signal.addEventListener("abort", onAbort, { once: true });
          timer = setTimeout(() => controller.abort(), 30_000);
        })
      ]);
      if (generation !== stopGeneration)
        throw new Error("PdsOutboundStateAborted");
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
    }
  };

  const retryAt = (attempt: number) =>
    new Date(
      Date.now() + Math.min(5 * 60_000, 1_000 * 2 ** Math.min(attempt, 8))
    );
  const errorClass = (error: unknown): string =>
    error instanceof Error && /^[A-Za-z][A-Za-z0-9_.-]{0,119}$/.test(error.name)
      ? error.name
      : "pds_worker_failure";
  const permanentFailure = (error: unknown): boolean =>
    error instanceof Error &&
    /(?:crypto|signature|authority|certificate|policy|floor|tamper|quarantine)/i.test(
      `${error.name} ${error.message}`
    );

  const refreshPeerRoutesIfDue = async (): Promise<void> => {
    if (!runtimeAvailable || !input.secureRuntime.refreshPeerRoutes) return;
    if (peerRouteRefreshInFlight) return await peerRouteRefreshInFlight;
    if (Date.now() - lastPeerRouteRefreshAt < PDS_PEER_ROUTE_REFRESH_MS) return;
    lastPeerRouteRefreshAt = Date.now();
    peerRouteRefreshInFlight = input.secureRuntime
      .refreshPeerRoutes()
      .catch((error) => {
        input.logger.warn(
          {
            err: error,
            event: { name: "worker.pds.peer_routes.failed", category: "pds" }
          },
          "PDS peer route refresh failed; relay remains available"
        );
      })
      .finally(() => {
        peerRouteRefreshInFlight = null;
      });
    await peerRouteRefreshInFlight;
  };

  const trackAckBatch = (batch: Promise<void[]>): void => {
    void batch
      .catch((error) => {
        input.logger.warn({ err: error }, "PDS acknowledgement batch failed");
      })
      .finally(() => {
        if (!stopped) requestProcessing();
      });
  };

  const processOnce = async (
    waitForAcks = true
  ): Promise<{
    failed: boolean;
    needsDrain: boolean;
  }> => {
    let needsDrain = false;
    const generation = stopGeneration;
    try {
      const groups = (await input.secureRuntime.heartbeatGroups?.()) ?? [];
      if (generation !== stopGeneration)
        return { failed: false, needsDrain: false };
      runtimeAvailable = groups.length > 0;
      if (!runtimeAvailable) {
        remoteWakeAbort?.abort();
        remoteWakeAbort = null;
        return { failed: false, needsDrain: false };
      }
      for (const groupId of groups) {
        if (generation !== stopGeneration)
          return { failed: false, needsDrain: false };
        await Promise.all([
          input.repository.heartbeatPdsWorker({
            groupId,
            workerId,
            capability: "source_publication"
          }),
          input.repository.heartbeatPdsWorker({
            groupId,
            workerId,
            capability: "receiver_materialization"
          })
        ]);
      }
      if (generation !== stopGeneration)
        return { failed: false, needsDrain: false };
      await input.secureRuntime.pollLifecycle?.();
      if (generation !== stopGeneration)
        return { failed: false, needsDrain: false };
      await refreshPeerRoutesIfDue();
      if (generation !== stopGeneration)
        return { failed: false, needsDrain: false };
      try {
        const configurations =
          (await input.secureRuntime.reconcilePersonalConfiguration?.()) ?? 0;
        needsDrain ||= configurations >= 50;
      } catch (error) {
        input.logger.warn(
          {
            err: error,
            event: { name: "worker.pds.configuration.pending", category: "pds" }
          },
          "Personal configuration reconciliation is pending"
        );
      }
      if (generation !== stopGeneration)
        return { failed: false, needsDrain: false };
      const selections =
        (await input.secureRuntime.reconcileProjectSelections?.()) ?? 0;
      needsDrain ||= selections >= 10;
      if (generation !== stopGeneration)
        return { failed: false, needsDrain: false };
      try {
        const stagedArtifacts =
          (await input.secureRuntime.reconcileArtifacts?.()) ?? 0;
        needsDrain ||= stagedArtifacts >= 50;
      } catch {
        // A rejected derivative cannot prevent replication of its source.
        input.logger.warn(
          { event: { name: "worker.pds.artifact.pending", category: "pds" } },
          "Personal artifact reconciliation is pending"
        );
      }
      if (generation !== stopGeneration)
        return { failed: false, needsDrain: false };
      const incomingPackages = await input.secureRuntime.poll();
      needsDrain ||= incomingPackages.length >= 50;
      for (const incoming of incomingPackages) {
        if (generation !== stopGeneration)
          return { failed: false, needsDrain: false };
        await input.repository.receivePdsInbox(incoming);
      }
      if (generation !== stopGeneration)
        return { failed: false, needsDrain: false };
      const sourcePublicationWorkerId = randomUUID();
      const outbox = await input.repository.claimPdsOutbox({
        workerId: sourcePublicationWorkerId
      });
      needsDrain ||= outbox.length >= 10;
      for (const entry of outbox) {
        if (generation !== stopGeneration)
          return { failed: false, needsDrain: false };
        try {
          // Pause may change after claim. Check durable policy before relay I/O.
          if (
            !(await input.repository.beginPdsOutboxNetworkAction({
              workerId: sourcePublicationWorkerId,
              outboxId: entry.id
            }))
          ) {
            continue;
          }
          if (generation !== stopGeneration)
            return { failed: false, needsDrain: false };
          const result = await input.secureRuntime.publish({
            workerId: sourcePublicationWorkerId,
            outboxId: entry.id,
            closureId: entry.closureId,
            packageId: entry.packageId,
            sourceManifestHash: entry.sourceManifestHash
          });
          await input.repository.completePdsOutbox({
            workerId: sourcePublicationWorkerId,
            outboxId: entry.id,
            state: result.state,
            transportId: result.transportId
          });
          await input.repository.heartbeatPdsWorker({
            groupId: entry.groupId,
            workerId,
            capability: "source_publication"
          });
        } catch (error) {
          input.logger.warn(
            {
              err: error,
              event: {
                name: "worker.pds.outbox.failed",
                category: "pds"
              },
              pds: {
                outboxId: entry.id,
                attemptCount: entry.attemptCount
              }
            },
            "PDS outbound package processing failed"
          );
          await input.repository.retryPdsOutbox({
            workerId: sourcePublicationWorkerId,
            outboxId: entry.id,
            errorClass: errorClass(error),
            retryAt: retryAt(entry.attemptCount)
          });
        }
      }
      if (generation !== stopGeneration)
        return { failed: false, needsDrain: false };
      const artifactPublicationWorkerId = randomUUID();
      const artifactOutbox = await input.repository.claimPdsArtifactOutbox({
        workerId: artifactPublicationWorkerId
      });
      needsDrain ||= artifactOutbox.length >= 10;
      for (const entry of artifactOutbox) {
        if (generation !== stopGeneration)
          return { failed: false, needsDrain: false };
        try {
          if (!input.secureRuntime.publishArtifact) {
            throw new Error("PdsArtifactRuntimeUnavailableError");
          }
          if (
            !(await input.repository.beginPdsArtifactOutboxNetworkAction({
              workerId: artifactPublicationWorkerId,
              outboxId: entry.id
            }))
          ) {
            continue;
          }
          if (generation !== stopGeneration)
            return { failed: false, needsDrain: false };
          const result = await input.secureRuntime.publishArtifact({
            workerId: artifactPublicationWorkerId,
            outboxId: entry.id,
            artifactId: entry.artifactId,
            packageId: entry.packageId,
            manifestHash: entry.manifestHash
          });
          await input.repository.completePdsArtifactOutbox({
            workerId: artifactPublicationWorkerId,
            outboxId: entry.id,
            state: result.state,
            transportId: result.transportId
          });
        } catch (error) {
          input.logger.warn(
            {
              err: error,
              event: {
                name: "worker.pds.artifact_outbox.failed",
                category: "pds"
              },
              pds: {
                artifactId: entry.artifactId,
                attemptCount: entry.attemptCount
              }
            },
            "PDS outbound artifact processing failed"
          );
          await input.repository.retryPdsArtifactOutbox({
            workerId: artifactPublicationWorkerId,
            outboxId: entry.id,
            errorClass: errorClass(error),
            retryAt: retryAt(entry.attemptCount)
          });
        }
      }
      if (generation !== stopGeneration)
        return { failed: false, needsDrain: false };
      const sourceBatch = await withClaimLock("source", async () => {
        if (generation !== stopGeneration) return { batch: Promise.all([]) };
        const committedWorkerId = randomUUID();
        const sourceCapacity = Math.max(
          0,
          10 - pendingOutboundStates.source.size
        );
        const committedOutbox =
          sourceCapacity > 0
            ? await input.repository.claimPdsCommittedOutbox({
                workerId: committedWorkerId,
                excludeIds: [...pendingOutboundStates.source.keys()],
                limit: sourceCapacity
              })
            : [];
        needsDrain ||=
          sourceCapacity > 0 && committedOutbox.length >= sourceCapacity;
        const batch = Promise.all(
          committedOutbox
            .filter((entry) => !pendingOutboundStates.source.has(entry.id))
            .map((entry) =>
              trackOutboundFinalization(
                "source",
                entry.id,
                async (controller, trackLookup) => {
                  const workerId = committedWorkerId;
                  try {
                    const state = await boundedOutboundState(
                      controller,
                      trackLookup,
                      {
                        groupId: entry.groupId,
                        transportId: entry.transportId
                      },
                      generation
                    );
                    if (state === "acked") {
                      await input.repository.completePdsOutbox({
                        workerId,
                        outboxId: entry.id,
                        state: "acked",
                        transportId: entry.transportId
                      });
                    } else if (state === "missing") {
                      const requeued =
                        await input.repository.requeuePdsExpiredCheckpointOutbox(
                          {
                            workerId,
                            outboxId: entry.id,
                            transportId: entry.transportId
                          }
                        );
                      if (!requeued)
                        await input.repository.releasePdsCommittedOutbox({
                          workerId,
                          outboxId: entry.id
                        });
                    } else {
                      await input.repository.releasePdsCommittedOutbox({
                        workerId,
                        outboxId: entry.id
                      });
                    }
                  } catch (error) {
                    input.logger.warn(
                      {
                        err: error,
                        event: {
                          name: "worker.pds.outbox_ack_reconciliation.failed",
                          category: "pds"
                        },
                        pds: { outboxId: entry.id }
                      },
                      "PDS outbound acknowledgement reconciliation failed"
                    );
                    await input.repository.releasePdsCommittedOutbox({
                      workerId,
                      outboxId: entry.id
                    });
                  }
                }
              )
            )
        );
        if (committedOutbox.length) trackAckBatch(batch);
        return { batch };
      });
      if (generation !== stopGeneration)
        return { failed: false, needsDrain: false };
      const artifactBatch = await withClaimLock("artifact", async () => {
        if (generation !== stopGeneration) return { batch: Promise.all([]) };
        const committedArtifactWorkerId = randomUUID();
        const artifactCapacity = Math.max(
          0,
          10 - pendingOutboundStates.artifact.size
        );
        const committedArtifactOutbox =
          artifactCapacity > 0
            ? await input.repository.claimPdsArtifactOutbox({
                workerId: committedArtifactWorkerId,
                state: "committed",
                excludeIds: [...pendingOutboundStates.artifact.keys()],
                limit: artifactCapacity
              })
            : [];
        needsDrain ||=
          artifactCapacity > 0 &&
          committedArtifactOutbox.length >= artifactCapacity;
        const batch = Promise.all(
          committedArtifactOutbox
            .filter((entry) => !pendingOutboundStates.artifact.has(entry.id))
            .map((entry) =>
              trackOutboundFinalization(
                "artifact",
                entry.id,
                async (controller, trackLookup) => {
                  const workerId = committedArtifactWorkerId;
                  try {
                    if (!entry.transportId) {
                      throw new Error("PdsArtifactTransportIdentityError");
                    }
                    const state = await boundedOutboundState(
                      controller,
                      trackLookup,
                      {
                        groupId: entry.groupId,
                        transportId: entry.transportId
                      },
                      generation
                    );
                    if (state === "acked") {
                      await input.repository.completePdsArtifactOutbox({
                        workerId,
                        outboxId: entry.id,
                        state: "acked",
                        transportId: entry.transportId
                      });
                    } else {
                      await input.repository.releasePdsCommittedArtifactOutbox({
                        workerId,
                        outboxId: entry.id
                      });
                    }
                  } catch (error) {
                    input.logger.warn(
                      {
                        err: error,
                        event: {
                          name: "worker.pds.artifact_outbox_ack.failed",
                          category: "pds"
                        },
                        pds: { artifactId: entry.artifactId }
                      },
                      "PDS artifact acknowledgement reconciliation failed"
                    );
                    await input.repository.releasePdsCommittedArtifactOutbox({
                      workerId,
                      outboxId: entry.id
                    });
                  }
                }
              )
            )
        );
        if (committedArtifactOutbox.length) trackAckBatch(batch);
        return { batch };
      });
      if (generation !== stopGeneration)
        return { failed: false, needsDrain: false };
      const inbox = await input.repository.claimPdsInbox({ workerId });
      needsDrain ||= inbox.length >= 10;
      for (const entry of inbox) {
        if (generation !== stopGeneration)
          return { failed: false, needsDrain: false };
        try {
          const materialized = await input.secureRuntime.materialize({
            workerId,
            inboxId: entry.id,
            groupId: entry.groupId,
            packageId: entry.packageId,
            sourceManifestHash: entry.sourceManifestHash
          });
          if (
            materialized.kind === "artifact" ||
            materialized.kind === "project_selection" ||
            materialized.kind === "configuration"
          ) {
            await input.secureRuntime.acknowledge?.({
              inboxId: entry.id,
              groupId: entry.groupId,
              packageId: entry.packageId,
              sourceManifestHash: entry.sourceManifestHash,
              originDeviceId: materialized.originDeviceId
            });
            if (
              !(await input.repository.completePdsInbox({
                workerId,
                inboxId: entry.id,
                verifiedNonSource: true,
                state: "ready"
              }))
            ) {
              throw new Error("PdsInboxLeaseUnavailableError");
            }
            continue;
          }
          if (materialized.kind === "checkpoint") {
            if (materialized.deferred) continue;
            if (!materialized.conflict)
              await input.secureRuntime.acknowledge?.({
                inboxId: entry.id,
                groupId: entry.groupId,
                packageId: entry.packageId,
                sourceManifestHash: entry.sourceManifestHash,
                originDeviceId: materialized.originDeviceId,
                sourceSequence: materialized.sourceSequence
              });
            if (
              !(await input.repository.completePdsInbox({
                workerId,
                inboxId: entry.id,
                retainedPackageId: materialized.retainedPackageId,
                state: materialized.conflict ? "quarantined" : "ready"
              }))
            )
              throw new Error("PdsInboxLeaseUnavailableError");
            await input.repository.heartbeatPdsWorker({
              groupId: entry.groupId,
              workerId,
              capability: "receiver_materialization"
            });
            continue;
          }
          const result = await input.repository.materializePdsReplica({
            ...materialized,
            groupId: entry.groupId,
            workerId,
            inboxId: entry.id
          });
          // ACK only after durable verification, local materialization, and handoff.
          await input.secureRuntime.acknowledge?.({
            inboxId: entry.id,
            groupId: entry.groupId,
            packageId: entry.packageId,
            sourceManifestHash: entry.sourceManifestHash,
            originDeviceId: materialized.originDeviceId,
            sourceSequence: materialized.sourceSequence
          });
          if (
            !(await input.repository.completePdsInbox({
              workerId,
              inboxId: entry.id,
              retainedPackageId: materialized.retainedPackageId,
              state: result.state === "quarantined" ? "quarantined" : "ready"
            }))
          ) {
            throw new Error("PdsInboxLeaseUnavailableError");
          }
          await input.repository.heartbeatPdsWorker({
            groupId: entry.groupId,
            workerId,
            capability: "receiver_materialization"
          });
          if (result.conflict) {
            input.logger.warn(
              {
                event: {
                  name: "worker.pds.conflict_quarantined",
                  category: "pds"
                }
              },
              "PDS synchronized representation quarantined"
            );
          }
        } catch (error) {
          input.logger.warn(
            {
              err: error,
              event: {
                name: "worker.pds.inbox.failed",
                category: "pds"
              },
              pds: {
                inboxId: entry.id,
                attemptCount: entry.attemptCount
              }
            },
            "PDS inbound package processing failed"
          );
          await input.repository.markPdsInboxFailure({
            workerId,
            inboxId: entry.id,
            errorClass: errorClass(error),
            retryAt: retryAt(entry.attemptCount),
            permanent: permanentFailure(error)
          });
        }
      }
      if (waitForAcks)
        await waitForAckBatches(
          Promise.all([sourceBatch.batch, artifactBatch.batch]),
          generation
        );
    } catch (error) {
      input.logger.warn(
        {
          event: { name: "worker.pds.reconciliation.failed", category: "pds" },
          err: error
        },
        "PDS local reconciliation failed"
      );
      return { failed: true, needsDrain: false };
    }
    return { failed: false, needsDrain };
  };

  const scheduleDueWake = async (): Promise<void> => {
    if (stopped) return;
    const wakeAt = await input.repository.getPdsLocalSyncWakeAt({
      excludeSourceAcknowledgements: pendingOutboundStates.source.size >= 10,
      excludeArtifactAcknowledgements:
        pendingOutboundStates.artifact.size >= 10,
      excludeSourceOutboxIds: [...pendingOutboundStates.source.keys()],
      excludeArtifactOutboxIds: [...pendingOutboundStates.artifact.keys()]
    });
    if (stopped) return;
    if (dueTimer) clearTimeout(dueTimer);
    dueTimer = null;
    if (!wakeAt) return;
    const delayMs = Math.max(
      runtimeAvailable ? 0 : 30_000,
      Date.parse(wakeAt) - Date.now()
    );
    dueTimer = setTimeout(
      () => {
        dueTimer = null;
        requestProcessing();
      },
      Math.min(delayMs, 2_147_000_000)
    );
    dueTimer.unref?.();
  };

  const scheduleRemoteWake = (): void => {
    if (
      stopped ||
      remoteWakeAbort ||
      remoteWakeReconnectTimer ||
      !runtimeAvailable ||
      !input.secureRuntime.waitForWake
    )
      return;
    const controller = new AbortController();
    remoteWakeAbort = controller;
    void input.secureRuntime
      .waitForWake(controller.signal)
      .then(() => {
        remoteWakeReconnectAttempt = 0;
        if (!stopped) requestProcessing();
      })
      .catch(() => {
        if (stopped || controller.signal.aborted) return;
        const delayMs = Math.min(250 * 2 ** remoteWakeReconnectAttempt, 10_000);
        remoteWakeReconnectAttempt += 1;
        remoteWakeReconnectTimer = setTimeout(() => {
          remoteWakeReconnectTimer = null;
          scheduleRemoteWake();
        }, delayMs);
        remoteWakeReconnectTimer.unref?.();
      })
      .finally(() => {
        if (remoteWakeAbort === controller) remoteWakeAbort = null;
        if (!stopped && !remoteWakeReconnectTimer && !running) {
          scheduleRemoteWake();
        }
      });
  };

  const schedulePeerRouteRefresh = (): void => {
    if (
      stopped ||
      peerRouteRefreshTimer ||
      !runtimeAvailable ||
      !input.secureRuntime.refreshPeerRoutes
    ) {
      return;
    }
    peerRouteRefreshTimer = setTimeout(() => {
      peerRouteRefreshTimer = null;
      void refreshPeerRoutesIfDue().finally(schedulePeerRouteRefresh);
    }, PDS_PEER_ROUTE_REFRESH_MS);
    peerRouteRefreshTimer.unref?.();
  };

  const requestProcessing = (): void => {
    if (stopped || reconciliationRetryTimer) return;
    if (running) {
      runAgain = true;
      return;
    }
    running = true;
    void (async () => {
      do {
        runAgain = false;
        const outcome = await processOnce(false);
        if (stopped) break;
        if (outcome.failed) {
          const delayMs = Math.min(
            1_000 * 2 ** reconciliationFailureAttempt,
            30_000
          );
          reconciliationFailureAttempt += 1;
          reconciliationRetryTimer = setTimeout(() => {
            reconciliationRetryTimer = null;
            requestProcessing();
          }, delayMs);
          reconciliationRetryTimer.unref?.();
          break;
        }
        reconciliationFailureAttempt = 0;
        if (outcome.needsDrain) runAgain = true;
      } while (!stopped && runAgain);
      if (!reconciliationRetryTimer) await scheduleDueWake();
      scheduleRemoteWake();
      schedulePeerRouteRefresh();
    })().finally(() => {
      running = false;
      if (!stopped && runAgain) requestProcessing();
    });
  };

  const run = async (): Promise<void> => {
    await processOnce();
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
    if (stopped || wakeClient) return;
    try {
      const client = await input.wakePool.connect();
      if (stopped) {
        client.release();
        return;
      }
      wakeClient = client;
      await client.query("listen koed_pds_local_sync");
      wakeReconnectAttempt = 0;
      client.on("notification", (message) => {
        if (message.channel !== "koed_pds_local_sync") return;
        if (message.payload === "desktop_runtime_updated")
          input.secureRuntime.invalidateConfiguration?.();
        requestProcessing();
      });
      client.on("error", () => {
        if (wakeClient === client) wakeClient = null;
        client.removeAllListeners();
        client.release();
        scheduleWakeReconnect();
      });
      // A runtime update can arrive while the database connection is down.
      input.secureRuntime.invalidateConfiguration?.();
      requestProcessing();
    } catch {
      scheduleWakeReconnect();
    }
  };

  return {
    run,
    start() {
      if (!stopped) return;
      stopped = false;
      void connectWakeClient();
    },
    async stop() {
      stopGeneration += 1;
      for (const finish of stopWaiters) finish();
      stopped = true;
      runAgain = false;
      if (dueTimer) clearTimeout(dueTimer);
      dueTimer = null;
      if (wakeReconnectTimer) clearTimeout(wakeReconnectTimer);
      wakeReconnectTimer = null;
      if (remoteWakeReconnectTimer) clearTimeout(remoteWakeReconnectTimer);
      remoteWakeReconnectTimer = null;
      if (reconciliationRetryTimer) clearTimeout(reconciliationRetryTimer);
      reconciliationRetryTimer = null;
      if (peerRouteRefreshTimer) clearTimeout(peerRouteRefreshTimer);
      peerRouteRefreshTimer = null;
      peerRouteRefreshInFlight = null;
      lastPeerRouteRefreshAt = 0;
      remoteWakeAbort?.abort();
      remoteWakeAbort = null;
      for (const pending of Object.values(pendingOutboundStates)) {
        for (const controller of pending.values()) controller.abort();
      }
      if (wakeClient) {
        const client = wakeClient;
        wakeClient = null;
        client.removeAllListeners();
        await client
          .query("unlisten koed_pds_local_sync")
          .catch(() => undefined);
        client.release();
      }
    }
  };
};
