import type {
  ConversationProjectionResult,
  MemorySourceRepository
} from "@koed-labs/db";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createRawProjectionService } from "./raw-projection-service.js";

const batchConfig = {
  maxBytes: 1_000_000,
  maxConcurrency: 1,
  maxRows: 100,
  maxRuntimeMs: 15_000,
  maxLiveProjectionRows: 0
};

const healthy = {
  apiHealthy: true,
  queueHealthy: true,
  embeddingServiceHealthy: true,
  capacityProfileHealthy: true
};

const emptyBacklog = {
  liveProjectionRows: 0,
  parkedLiveProjectionRows: 0,
  historicalImportRows: 0,
  historicalImportBytes: 0
};

type MemoryEventScope = Awaited<
  ReturnType<MemorySourceRepository["projectPendingConversationItems"]>
>["memoryEventScopes"][number];

const projectionResult = (
  memoryEventScopes: MemoryEventScope[]
): ConversationProjectionResult => ({
  rawItemsScanned: memoryEventScopes.length,
  rawItemsProjected: memoryEventScopes.length,
  rawItemsWaitingForAgentSeal: 0,
  messagesCreated: 0,
  toolEventsCreated: 0,
  memoryEventsCreated: memoryEventScopes.length,
  tokenUsageRowsCreated: 0,
  memoryEventIds: memoryEventScopes.map((scope) => scope.eventId),
  memoryEventScopes
});

const semanticRebuildResult = (
  memoryEventScopes: Parameters<typeof projectionResult>[0]
) => ({
  jobsClaimed: 1,
  jobsCompleted: 1,
  jobsFailed: 0,
  memoryEventsCreated: memoryEventScopes.length,
  memoryEventIds: memoryEventScopes.map((scope) => scope.eventId),
  memoryEventScopes
});

const logger = () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
});

const serviceOptions = (repository: MemorySourceRepository) => ({
  actorLimit: 10,
  batchLimit: 100,
  embeddingDispatchKey: "qwen-v1-1024",
  enqueueLcmCompaction: vi.fn().mockResolvedValue({ id: 2 }),
  enqueueProjectedMemoryEventProcessing: vi.fn().mockResolvedValue({}),
  enqueueSourceEmbedding: vi.fn().mockResolvedValue({ id: 1 }),
  getHistoricalAdmissionHealth: vi.fn().mockResolvedValue(healthy),
  recoverProjectedMemoryEventProcessing: vi.fn().mockResolvedValue(0),
  historicalImport: batchConfig,
  logger: logger() as ReturnType<typeof logger> &
    Parameters<typeof createRawProjectionService>[0]["logger"],
  repository,
  wakePool: undefined as
    | Parameters<typeof createRawProjectionService>[0]["wakePool"]
    | undefined
});

const withProjectionDefaults = (repository: Record<string, unknown>) =>
  ({
    getConversationProjectionBacklog: vi.fn().mockResolvedValue(emptyBacklog),
    getNextSemanticMemoryRebuildDueAt: vi.fn().mockResolvedValue(null),
    listPendingLcmDispatchScopes: vi.fn().mockResolvedValue([]),
    reconcileHistoricalImportProgress: vi.fn().mockResolvedValue({
      sourcesCompleted: 0,
      runsCompleted: 0,
      finalizations: [],
      nextRecoverySourceId: null
    }),
    listSourcesNeedingEmbeddings: vi.fn().mockResolvedValue([]),
    ...repository
  }) as unknown as MemorySourceRepository;

describe("raw projection service", () => {
  it("attributes pass timings and records the last attempted stage on failure", async () => {
    const repository = withProjectionDefaults({
      listConversationProjectionActors: vi.fn().mockResolvedValue([]),
      listSemanticMemoryRebuildActors: vi.fn().mockResolvedValue([])
    });
    const options = { ...serviceOptions(repository), logPassTimings: true };
    options.getHistoricalAdmissionHealth.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error("synthetic admission error");
    });
    const service = createRawProjectionService(options);
    await expect(service.run()).rejects.toThrow("synthetic admission error");
    expect(options.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        timing: expect.objectContaining({
          outcome: "failed",
          stages: expect.objectContaining({
            admissionHealth: expect.any(Number)
          })
        })
      }),
      "raw Projection pass timing"
    );
    const [logged] = options.logger.info.mock.calls.at(-1)!;
    expect(logged.timing.stages.admissionHealth).toBeGreaterThanOrEqual(10);
    expect(logged.timing.stages).not.toHaveProperty("historicalProjection");
    await service.run();
    expect(options.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        timing: expect.objectContaining({
          outcome: "completed",
          idleMs: expect.any(Number)
        })
      }),
      "raw Projection pass timing"
    );
  });

  it("runs on startup and responds to database notifications", async () => {
    const repository = withProjectionDefaults({
      listConversationProjectionActors: vi.fn().mockResolvedValue([]),
      listSemanticMemoryRebuildActors: vi.fn().mockResolvedValue([])
    });
    const client = Object.assign(new EventEmitter(), {
      query: vi.fn().mockResolvedValue({}),
      release: vi.fn()
    });
    const options = serviceOptions(repository);
    options.wakePool = {
      connect: vi.fn().mockResolvedValue(client)
    };
    const service = createRawProjectionService(options);

    service.start();
    await vi.waitFor(() => {
      expect(client.query).toHaveBeenCalledWith("listen koed_projection_work");
      expect(repository.listConversationProjectionActors).toHaveBeenCalled();
    });
    vi.mocked(repository.listConversationProjectionActors).mockClear();

    client.emit("notification", { channel: "koed_projection_work" });
    await vi.waitFor(() => {
      expect(repository.listConversationProjectionActors).toHaveBeenCalled();
    });

    await service.stop();
    expect(client.query).toHaveBeenCalledWith("unlisten koed_projection_work");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("reconnects after a failed LISTEN and reconciles the notified session", async () => {
    vi.useFakeTimers();
    const repository = withProjectionDefaults({
      listConversationProjectionActors: vi.fn().mockResolvedValue([]),
      listSemanticMemoryRebuildActors: vi.fn().mockResolvedValue([])
    });
    const failed = Object.assign(new EventEmitter(), {
      query: vi.fn().mockRejectedValue(new Error("LISTEN failed")),
      release: vi.fn()
    });
    const connected = Object.assign(new EventEmitter(), {
      query: vi.fn().mockResolvedValue({}),
      release: vi.fn()
    });
    const options = serviceOptions(repository);
    options.wakePool = {
      connect: vi
        .fn()
        .mockResolvedValueOnce(failed)
        .mockResolvedValue(connected)
    };
    const service = createRawProjectionService(options);

    try {
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(failed.release).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(250);
      expect(connected.query).toHaveBeenCalledWith(
        "listen koed_projection_work"
      );
      const sessionId = "00000000-0000-4000-8000-000000000001";
      vi.mocked(repository.listSourcesNeedingEmbeddings).mockClear();
      connected.emit("notification", {
        channel: "koed_projection_work",
        payload: `history-session:${sessionId}`
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        repository.reconcileHistoricalImportProgress
      ).toHaveBeenLastCalledWith({
        sessionIds: [sessionId],
        recoveryAfterSourceId: undefined
      });
      expect(repository.listSourcesNeedingEmbeddings).not.toHaveBeenCalled();
      connected.emit("notification", { channel: "koed_projection_work" });
      await vi.advanceTimersByTimeAsync(0);
      expect(repository.listSourcesNeedingEmbeddings).toHaveBeenCalledOnce();
    } finally {
      await service.stop();
      vi.useRealTimers();
    }
  });

  it("pages through missed Historical Import updates without scanning idle downstream queues", async () => {
    vi.useFakeTimers();
    const progress = vi
      .fn()
      .mockResolvedValueOnce({
        sourcesCompleted: 0,
        runsCompleted: 0,
        finalizations: [],
        nextRecoverySourceId: "source-16"
      })
      .mockResolvedValue({
        sourcesCompleted: 0,
        runsCompleted: 0,
        finalizations: [],
        nextRecoverySourceId: null
      });
    const recoveryScan = vi.fn().mockResolvedValue([]);
    const repository = withProjectionDefaults({
      reconcileHistoricalImportProgress: progress,
      listConversationProjectionActors: vi.fn().mockResolvedValue([]),
      listSemanticMemoryRebuildActors: vi.fn().mockResolvedValue([]),
      listSourcesNeedingEmbeddings: recoveryScan
    });
    const service = createRawProjectionService(serviceOptions(repository));

    try {
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(progress).toHaveBeenCalledWith({
        sessionIds: [],
        recoveryAfterSourceId: null
      });
      expect(recoveryScan).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(progress).toHaveBeenLastCalledWith({
        sessionIds: [],
        recoveryAfterSourceId: "source-16"
      });
      expect(recoveryScan).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(progress).toHaveBeenLastCalledWith({
        sessionIds: [],
        recoveryAfterSourceId: null
      });
      expect(recoveryScan).toHaveBeenCalledOnce();
    } finally {
      await service.stop();
      vi.useRealTimers();
    }
  });

  it("enqueues independent jobs according to projection flags", async () => {
    const repository = withProjectionDefaults({
      listConversationProjectionActors: vi
        .fn()
        .mockResolvedValue([{ userId: "user-1" }]),
      projectPendingConversationItems: vi.fn().mockResolvedValue(
        projectionResult([
          {
            eventId: "embed-only",
            visibility: "personal",
            includeInEmbedding: true,
            includeInLcm: false,
            workClass: "live_capture_projection"
          },
          {
            eventId: "lcm-only",
            visibility: "personal",
            includeInEmbedding: false,
            includeInLcm: true,
            workClass: "live_capture_projection"
          },
          {
            eventId: "both",
            visibility: "personal",
            includeInEmbedding: true,
            includeInLcm: true,
            workClass: "live_capture_projection"
          },
          {
            eventId: "stored-only",
            visibility: "personal",
            includeInEmbedding: false,
            includeInLcm: false,
            workClass: "live_capture_projection"
          }
        ])
      ),
      listSemanticMemoryRebuildActors: vi.fn().mockResolvedValue([]),
      listPendingLcmDispatchScopes: vi.fn().mockResolvedValue([
        {
          ownerUserId: "user-1",
          visibility: "personal",
          workClass: "live_capture_projection",
          pendingMemoryEventIds: ["both", "lcm-only"],
          dispatchKey: "lcm-dispatch-user-1-v1",
          jobId: "projection-compact-both"
        }
      ]),
      listSourcesNeedingEmbeddings: vi.fn().mockResolvedValue([
        {
          sourceType: "memory_event",
          sourceId: "embed-only",
          workClass: "live_capture_projection",
          reconciliationJobId: "projection-embed-embed-only"
        },
        {
          sourceType: "memory_event",
          sourceId: "both",
          workClass: "live_capture_projection",
          reconciliationJobId: "projection-embed-both"
        }
      ])
    });
    const options = serviceOptions(repository);
    const service = createRawProjectionService(options);

    await service.run();

    expect(options.enqueueSourceEmbedding).toHaveBeenCalledTimes(2);
    expect(options.enqueueSourceEmbedding).toHaveBeenNthCalledWith(
      1,
      "memory_event",
      "embed-only",
      "qwen-v1-1024",
      "live_capture_projection",
      "projection-embed-embed-only"
    );
    expect(options.enqueueSourceEmbedding).toHaveBeenNthCalledWith(
      2,
      "memory_event",
      "both",
      "qwen-v1-1024",
      "live_capture_projection",
      "projection-embed-both"
    );
    expect(options.enqueueLcmCompaction).toHaveBeenCalledOnce();
    expect(options.enqueueLcmCompaction).toHaveBeenCalledWith(
      { userId: "user-1" },
      "personal",
      "lcm-dispatch-user-1-v1",
      "live_capture_projection",
      "projection-compact-both"
    );
    expect(options.enqueueProjectedMemoryEventProcessing).toHaveBeenCalledWith(
      { userId: "user-1" },
      expect.arrayContaining([
        expect.objectContaining({ eventId: "stored-only" })
      ])
    );
  });

  it("rediscovers embedding after queue admission fails", async () => {
    const repository = withProjectionDefaults({
      listConversationProjectionActors: vi
        .fn()
        .mockResolvedValue([{ userId: "user-1" }]),
      projectPendingConversationItems: vi.fn().mockResolvedValue(
        projectionResult([
          {
            eventId: "event-1",
            visibility: "personal",
            includeInEmbedding: true,
            includeInLcm: true,
            workClass: "live_capture_projection"
          }
        ])
      ),
      listSemanticMemoryRebuildActors: vi.fn().mockResolvedValue([]),
      listSourcesNeedingEmbeddings: vi.fn().mockResolvedValue([
        {
          sourceType: "memory_event",
          sourceId: "event-1",
          workClass: "live_capture_projection",
          reconciliationJobId: "projection-embed-event-1"
        }
      ])
    });
    const options = serviceOptions(repository);
    options.enqueueSourceEmbedding
      .mockRejectedValueOnce(new Error("embedding queue unavailable"))
      .mockResolvedValueOnce({ id: 1 });
    const log = logger();
    options.logger = log as never;
    const service = createRawProjectionService(options);

    await service.run();
    await service.run();

    expect(options.enqueueSourceEmbedding).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        queue: { name: "memory-embed" },
        resource: { type: "memory_event", id: "event-1" }
      }),
      "could not enqueue pending embedding source"
    );
  });

  it("enqueues deterministic source-scoped terminal historical finalization", async () => {
    const repository = withProjectionDefaults({
      listConversationProjectionActors: vi.fn().mockResolvedValue([]),
      listSemanticMemoryRebuildActors: vi.fn().mockResolvedValue([]),
      reconcileHistoricalImportProgress: vi.fn().mockResolvedValue({
        sourcesCompleted: 0,
        runsCompleted: 0,
        nextRecoverySourceId: null,
        finalizations: [
          {
            sourceId: "source-1",
            ownerUserId: "user-1",
            sessionId: "session-uuid-1"
          }
        ]
      })
    });
    const options = serviceOptions(repository);
    const service = createRawProjectionService(options);

    await service.run();

    expect(options.enqueueLcmCompaction).toHaveBeenCalledWith(
      { userId: "user-1" },
      "personal",
      "historical-import-finalize-source-1",
      "historical_import_backfill",
      "historical-import-finalize-source-1",
      "session-uuid-1",
      true
    );
  });

  it("rediscovers LCM compaction after queue admission fails", async () => {
    const rebuiltScope = {
      eventId: "rebuilt-event-1",
      visibility: "personal" as const,
      includeInEmbedding: true,
      includeInLcm: true,
      workClass: "normal_embedding_lcm" as const
    };
    const repository = withProjectionDefaults({
      listConversationProjectionActors: vi.fn().mockResolvedValue([]),
      listSemanticMemoryRebuildActors: vi
        .fn()
        .mockResolvedValue([{ userId: "user-2" }]),
      processDueSemanticMemoryRebuilds: vi
        .fn()
        .mockResolvedValue(semanticRebuildResult([rebuiltScope])),
      listPendingLcmDispatchScopes: vi.fn().mockResolvedValue([
        {
          ownerUserId: "user-2",
          visibility: "personal",
          workClass: "normal_embedding_lcm",
          pendingMemoryEventIds: ["rebuilt-event-1"],
          dispatchKey: "lcm-dispatch-user-2-v1",
          jobId: "projection-compact-rebuilt-event-1"
        }
      ])
    });
    const options = serviceOptions(repository);
    options.enqueueLcmCompaction
      .mockRejectedValueOnce(new Error("compaction queue unavailable"))
      .mockResolvedValueOnce({ id: 2 });
    const log = logger();
    options.logger = log as never;
    const service = createRawProjectionService(options);

    await service.run();
    await service.run();

    expect(options.enqueueLcmCompaction).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        queue: { name: "lcm-compact" },
        actor: { user_id: "user-2" }
      }),
      "could not enqueue pending LCM compaction scope"
    );
  });
});

const historicalProjectionResult = (
  workClass: "live_capture_projection" | "historical_import_backfill"
) =>
  projectionResult([
    {
      eventId: `${workClass}-event`,
      visibility: "personal",
      includeInEmbedding: true,
      includeInLcm: true,
      workClass
    }
  ]);

const createHistoricalRepository = () => ({
  getConversationProjectionBacklog: vi.fn().mockResolvedValue({
    liveProjectionRows: 0,
    parkedLiveProjectionRows: 0,
    historicalImportRows: 10,
    historicalImportBytes: 1000
  }),
  getNextSemanticMemoryRebuildDueAt: vi.fn().mockResolvedValue(null),
  listConversationProjectionActors: vi.fn(({ limit, workClass }) =>
    Promise.resolve(
      (workClass === "live_capture_projection"
        ? [{ userId: "live-user" }]
        : [{ userId: "historical-user" }, { userId: "later-user" }]
      ).slice(0, limit)
    )
  ),
  listSemanticMemoryRebuildActors: vi.fn().mockResolvedValue([]),
  listPendingLcmDispatchScopes: vi.fn().mockResolvedValue([]),
  reconcileHistoricalImportProgress: vi.fn().mockResolvedValue({
    sourcesCompleted: 0,
    runsCompleted: 0,
    finalizations: [],
    nextRecoverySourceId: null
  }),
  listSourcesNeedingEmbeddings: vi.fn().mockResolvedValue([]),
  processDueSemanticMemoryRebuilds: vi.fn(),
  projectPendingConversationItems: vi.fn((_actor, input) =>
    Promise.resolve(historicalProjectionResult(input.workClass))
  ),
  tryAcquireHistoricalProjectionLease: vi.fn().mockResolvedValue({
    release: vi.fn().mockResolvedValue(undefined)
  })
});

const createHistoricalService = (
  repository = createHistoricalRepository(),
  health = healthy
) => {
  const options = serviceOptions(
    repository as unknown as MemorySourceRepository
  );
  options.batchLimit = 1000;
  options.getHistoricalAdmissionHealth = vi.fn().mockResolvedValue(health);
  const service = createRawProjectionService(options);
  return { service, repository, options };
};

describe("raw Projection historical priority", () => {
  const automaticHistory = () => {
    const setup = createHistoricalService();
    const { repository } = setup;
    repository.listConversationProjectionActors.mockImplementation(
      async ({ workClass }) =>
        workClass === "historical_import_backfill"
          ? [{ userId: "historical-user" }]
          : []
    );
    for (const session of ["first", "second", "third"]) {
      repository.projectPendingConversationItems.mockResolvedValueOnce({
        ...historicalProjectionResult("historical_import_backfill"),
        progressedSessionIds: [session]
      });
    }
    repository.projectPendingConversationItems.mockResolvedValue(
      projectionResult([])
    );
    return setup;
  };

  it("waits for dispatch completion before continuing an explicit run", async () => {
    vi.useFakeTimers();
    const { service, repository, options } = automaticHistory();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    options.enqueueProjectedMemoryEventProcessing.mockReturnValueOnce(blocked);
    const completed = vi.fn();
    const running = service.run().then(completed);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(
        options.enqueueProjectedMemoryEventProcessing
      ).toHaveBeenCalledOnce();
      expect(completed).not.toHaveBeenCalled();
      expect(repository.listSemanticMemoryRebuildActors).not.toHaveBeenCalled();
      expect(
        repository.reconcileHistoricalImportProgress
      ).not.toHaveBeenCalled();
      release();
      await running;
      expect(repository.listSemanticMemoryRebuildActors).toHaveBeenCalledOnce();
      expect(repository.reconcileHistoricalImportProgress).toHaveBeenCalledWith(
        expect.objectContaining({ sessionIds: ["first"] })
      );
    } finally {
      release();
      await running;
      await service.stop();
      vi.useRealTimers();
    }
  });

  it("backs off repeated failures even when updates wake the worker", async () => {
    vi.useFakeTimers();
    const { service, options } = automaticHistory();
    const client = Object.assign(new EventEmitter(), {
      query: vi.fn().mockResolvedValue({}),
      release: vi.fn()
    });
    options.wakePool = { connect: async () => client };
    const wake = () =>
      client.emit("notification", { channel: "koed_projection_work" });
    options.enqueueProjectedMemoryEventProcessing.mockImplementation(
      async () => {
        throw new Error("offline");
      }
    );
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(1);
      wake();
      await vi.advanceTimersByTimeAsync(248);
      expect(
        options.enqueueProjectedMemoryEventProcessing
      ).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      wake();
      await vi.advanceTimersByTimeAsync(499);
      expect(
        options.enqueueProjectedMemoryEventProcessing
      ).toHaveBeenCalledTimes(2);
      options.enqueueProjectedMemoryEventProcessing.mockResolvedValue({});
      await vi.advanceTimersByTimeAsync(1);
      expect(
        options.enqueueProjectedMemoryEventProcessing
      ).toHaveBeenCalledTimes(4);
    } finally {
      await service.stop();
      vi.useRealTimers();
    }
  });

  it("handles new live work before waiting on the previous historical dispatch", async () => {
    vi.useFakeTimers();
    const { service, repository, options } = automaticHistory();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    options.enqueueProjectedMemoryEventProcessing
      .mockResolvedValueOnce({})
      .mockImplementationOnce(() => {
        repository.listConversationProjectionActors.mockResolvedValueOnce([
          { userId: "live-user" }
        ]);
        return blocked;
      });
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(
        repository.projectPendingConversationItems
      ).toHaveBeenLastCalledWith(
        { userId: "live-user" },
        expect.objectContaining({ workClass: "live_capture_projection" })
      );
      expect(
        options.enqueueProjectedMemoryEventProcessing
      ).toHaveBeenLastCalledWith({ userId: "live-user" }, expect.any(Array));
      expect(
        repository.tryAcquireHistoricalProjectionLease
      ).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await service.stop();
      vi.useRealTimers();
    }
  });

  it("projects one page ahead, drains dispatch in order and waits on stop", async () => {
    vi.useFakeTimers();
    const { service, repository, options } = automaticHistory();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    options.enqueueProjectedMemoryEventProcessing
      .mockResolvedValueOnce({})
      .mockReturnValueOnce(blocked);
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(repository.projectPendingConversationItems).toHaveBeenCalledTimes(
        3
      );
      expect(
        options.enqueueProjectedMemoryEventProcessing
      ).toHaveBeenCalledTimes(2);
      expect(options.getHistoricalAdmissionHealth).toHaveBeenCalledTimes(3);
      expect(
        repository.reconcileHistoricalImportProgress
      ).toHaveBeenCalledOnce();
      expect(
        repository.tryAcquireHistoricalProjectionLease
      ).toHaveBeenCalledTimes(3);
      const stopped = vi.fn();
      const stopping = service.stop().then(stopped);
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).not.toHaveBeenCalled();
      release();
      await stopping;
      expect(
        options.enqueueProjectedMemoryEventProcessing
      ).toHaveBeenCalledTimes(3);
      for (const [index, session] of ["first", "second", "third"].entries()) {
        expect(
          repository.reconcileHistoricalImportProgress
        ).toHaveBeenNthCalledWith(
          index + 1,
          expect.objectContaining({ sessionIds: [session] })
        );
      }
    } finally {
      release();
      await service.stop();
      vi.useRealTimers();
    }
  });

  it("joins overlapping dispatch before processing semantic rebuilds", async () => {
    vi.useFakeTimers();
    const { service, repository, options } = automaticHistory();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    options.enqueueProjectedMemoryEventProcessing
      .mockResolvedValueOnce({})
      .mockReturnValueOnce(blocked);
    repository.listSemanticMemoryRebuildActors
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ userId: "historical-user" }]);
    repository.processDueSemanticMemoryRebuilds.mockResolvedValue(
      semanticRebuildResult([])
    );
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(repository.listSemanticMemoryRebuildActors).toHaveBeenCalledTimes(
        2
      );
      expect(
        repository.processDueSemanticMemoryRebuilds
      ).not.toHaveBeenCalled();
      expect(
        repository.reconcileHistoricalImportProgress
      ).toHaveBeenCalledOnce();
      const stopping = service.stop();
      release();
      await stopping;
      expect(
        repository.processDueSemanticMemoryRebuilds
      ).toHaveBeenCalledOnce();
      expect(repository.reconcileHistoricalImportProgress).toHaveBeenCalledWith(
        expect.objectContaining({ sessionIds: ["second"] })
      );
    } finally {
      release();
      await service.stop();
      vi.useRealTimers();
    }
  });

  it("waits for sibling finalization writes after an enqueue fails", async () => {
    vi.useFakeTimers();
    const { service, repository, options } = automaticHistory();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    repository.reconcileHistoricalImportProgress
      .mockResolvedValueOnce({ finalizations: [], nextRecoverySourceId: null })
      .mockResolvedValueOnce({
        finalizations: ["a", "b"].map((sourceId) => ({
          sourceId,
          ownerUserId: "historical-user",
          sessionId: "second"
        })),
        nextRecoverySourceId: null
      });
    options.enqueueLcmCompaction
      .mockRejectedValueOnce(new Error("queue unavailable"))
      .mockReturnValueOnce(blocked);
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(options.enqueueLcmCompaction).toHaveBeenCalledTimes(2);
      const stopped = vi.fn();
      const stopping = service.stop().then(stopped);
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).not.toHaveBeenCalled();
      release();
      await stopping;
      expect(options.logger.warn).toHaveBeenCalled();
    } finally {
      release();
      await service.stop();
      vi.useRealTimers();
    }
  });

  it("reports the pass and the outstanding dispatch when both fail", async () => {
    vi.useFakeTimers();
    const { service, repository, options } = automaticHistory();
    const dispatchError = new Error("dispatch failed");
    const passError = new Error("rebuild scan failed");
    options.enqueueProjectedMemoryEventProcessing
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(dispatchError);
    repository.listSemanticMemoryRebuildActors
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(passError);
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      for (const err of [dispatchError, passError]) {
        expect(options.logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ err }),
          expect.any(String)
        );
      }
    } finally {
      await service.stop();
      vi.useRealTimers();
    }
  });

  it("increases backoff when consecutive overlapping dispatches fail", async () => {
    vi.useFakeTimers();
    const { service, repository, options } = automaticHistory();
    repository.projectPendingConversationItems.mockResolvedValue(
      historicalProjectionResult("historical_import_backfill")
    );
    options.enqueueProjectedMemoryEventProcessing
      .mockResolvedValueOnce({})
      .mockRejectedValue(new Error("queue unavailable"));
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(250);
      expect(
        options.enqueueProjectedMemoryEventProcessing
      ).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(499);
      expect(
        options.enqueueProjectedMemoryEventProcessing
      ).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(
        options.enqueueProjectedMemoryEventProcessing
      ).toHaveBeenCalledTimes(4);
    } finally {
      await service.stop();
      vi.useRealTimers();
    }
  });

  it("logs a late dispatch failure without rejecting shutdown", async () => {
    vi.useFakeTimers();
    const { service, repository, options } = automaticHistory();
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_, fail) => {
      reject = fail;
    });
    options.enqueueProjectedMemoryEventProcessing
      .mockResolvedValueOnce({})
      .mockReturnValueOnce(pending);
    let stopping: Promise<void> | undefined;
    repository.listSemanticMemoryRebuildActors
      .mockResolvedValueOnce([])
      .mockImplementationOnce(async () => {
        stopping = service.stop();
        void stopping.catch(() => undefined);
        return [];
      });
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(stopping).toBeDefined();
      const failure = new Error("dispatch interrupted");
      reject(failure);
      await expect(stopping).resolves.toBeUndefined();
      expect(options.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: failure }),
        expect.any(String)
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers a failed background dispatch after backoff without dropping progress", async () => {
    vi.useFakeTimers();
    const { service, repository, options } = automaticHistory();
    options.enqueueProjectedMemoryEventProcessing
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("dispatch failed"));
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(249);
      expect(repository.projectPendingConversationItems).toHaveBeenCalledTimes(
        3
      );
      expect(options.logger.warn).toHaveBeenCalled();
      expect(
        options.recoverProjectedMemoryEventProcessing
      ).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(
        options.recoverProjectedMemoryEventProcessing
      ).toHaveBeenCalledTimes(3);
      expect(repository.reconcileHistoricalImportProgress).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionIds: expect.arrayContaining(["second", "third"])
        })
      );
    } finally {
      await service.stop();
      vi.useRealTimers();
    }
  });

  it("wakes a quiet Worker at the first pending agent seal deadline", async () => {
    vi.useFakeTimers();
    const { service, repository, options } = createHistoricalService();
    repository.listConversationProjectionActors.mockImplementation(
      async ({ workClass }) =>
        workClass === "historical_import_backfill"
          ? [{ userId: "historical-user" }]
          : []
    );
    repository.projectPendingConversationItems
      .mockResolvedValueOnce({
        ...projectionResult([]),
        rawItemsScanned: 1,
        rawItemsWaitingForAgentSeal: 1,
        nextAgentSealAtMs: Date.now() + 10_000
      })
      .mockResolvedValueOnce(
        historicalProjectionResult("historical_import_backfill")
      )
      .mockResolvedValue(projectionResult([]));

    try {
      service.start();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(repository.projectPendingConversationItems).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);
      expect(
        options.enqueueProjectedMemoryEventProcessing
      ).toHaveBeenCalledWith({ userId: "historical-user" }, [
        expect.objectContaining({
          eventId: "historical_import_backfill-event"
        })
      ]);
    } finally {
      await service.stop();
      vi.useRealTimers();
    }
  });

  it("continues historical Projection after a turn first starts waiting for its seal", async () => {
    const { service, repository, options } = createHistoricalService();
    repository.listConversationProjectionActors.mockImplementation(
      async ({ workClass }) =>
        workClass === "historical_import_backfill"
          ? [{ userId: "historical-user" }]
          : []
    );
    const waiting = {
      ...projectionResult([]),
      rawItemsScanned: 1,
      rawItemsWaitingForAgentSeal: 1
    };
    repository.projectPendingConversationItems
      .mockResolvedValueOnce({
        ...waiting,
        rawItemsNewlyWaitingForAgentSeal: 1
      })
      .mockResolvedValueOnce(
        historicalProjectionResult("historical_import_backfill")
      )
      .mockResolvedValueOnce(waiting)
      .mockResolvedValue(projectionResult([]));

    try {
      service.start();
      await vi.waitFor(() => {
        expect(
          options.enqueueProjectedMemoryEventProcessing
        ).toHaveBeenCalledWith({ userId: "historical-user" }, [
          expect.objectContaining({
            eventId: "historical_import_backfill-event"
          })
        ]);
        expect(
          repository.projectPendingConversationItems
        ).toHaveBeenCalledTimes(3);
      });
      // Let work queued by the third pass run before checking for an extra pass.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(repository.projectPendingConversationItems).toHaveBeenCalledTimes(
        3
      );
    } finally {
      await service.stop();
    }
  });

  it("runs newly available live Projection before queued historical work", async () => {
    const { service, repository, options } = createHistoricalService();

    await service.run();

    expect(repository.projectPendingConversationItems).toHaveBeenNthCalledWith(
      1,
      { userId: "live-user" },
      expect.objectContaining({ workClass: "live_capture_projection" })
    );
    expect(repository.projectPendingConversationItems).toHaveBeenNthCalledWith(
      2,
      { userId: "historical-user" },
      expect.objectContaining({ workClass: "historical_import_backfill" })
    );
    expect(
      options.enqueueProjectedMemoryEventProcessing.mock.invocationCallOrder[0]
    ).toBeLessThan(
      options.recoverProjectedMemoryEventProcessing.mock.invocationCallOrder[0]!
    );
    expect(options.enqueueProjectedMemoryEventProcessing.mock.calls).toEqual([
      [
        { userId: "live-user" },
        [expect.objectContaining({ workClass: "live_capture_projection" })]
      ],
      [
        { userId: "historical-user" },
        [expect.objectContaining({ workClass: "historical_import_backfill" })]
      ]
    ]);
  });

  it("yields historical work at one bounded batch and resumes next run", async () => {
    const { service, repository } = createHistoricalService();

    await service.run();
    await service.run();

    const historicalCalls =
      repository.projectPendingConversationItems.mock.calls
        .map(([, input]) => input)
        .filter((input) => input.workClass === "historical_import_backfill");
    expect(historicalCalls).toEqual([
      expect.objectContaining({
        limit: 100,
        maxBytes: 1_000_000,
        maxRuntimeMs: 15_000,
        includeProgressedSessionIds: true
      }),
      expect.objectContaining({
        limit: 100,
        maxBytes: 1_000_000,
        maxRuntimeMs: 15_000
      })
    ]);
    expect(repository.listConversationProjectionActors).toHaveBeenCalledWith({
      limit: 1,
      workClass: "historical_import_backfill"
    });
  });

  it("pauses historical admission while dependency degraded", async () => {
    const { service, repository, options } = createHistoricalService(
      undefined,
      {
        apiHealthy: false,
        queueHealthy: true,
        embeddingServiceHealthy: true,
        capacityProfileHealthy: true
      }
    );

    await service.run();

    expect(repository.projectPendingConversationItems).toHaveBeenCalledTimes(1);
    expect(options.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        historicalImport: expect.objectContaining({
          admitted: false,
          reason: "api_degraded"
        })
      }),
      "historical import admission evaluated"
    );
  });

  it("honors cross-process historical Projection lease", async () => {
    const repository = createHistoricalRepository();
    repository.tryAcquireHistoricalProjectionLease.mockResolvedValueOnce(null);
    const { service, options } = createHistoricalService(repository);

    await service.run();

    expect(
      repository.projectPendingConversationItems.mock.calls.filter(
        ([, input]) => input.workClass === "historical_import_backfill"
      )
    ).toHaveLength(0);
    expect(options.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        historicalImport: expect.objectContaining({
          admitted: false,
          reason: "concurrency_cap"
        })
      }),
      "historical import admission evaluated"
    );
  });

  it("waits for active Projection before shutdown closes dependencies", async () => {
    const repository = createHistoricalRepository();
    const projectionGate: {
      resolve(value: ReturnType<typeof historicalProjectionResult>): void;
    } = { resolve: () => undefined };
    repository.projectPendingConversationItems.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          projectionGate.resolve = resolve;
        })
    );
    const { service } = createHistoricalService(repository);

    const running = service.run();
    await vi.waitFor(() =>
      expect(repository.projectPendingConversationItems).toHaveBeenCalled()
    );
    let stopped = false;
    const stopping = service.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);

    projectionGate.resolve(
      historicalProjectionResult("live_capture_projection")
    );
    await Promise.all([running, stopping]);
    expect(stopped).toBe(true);
  });

  it("resumes after pressure clears on new worker instance", async () => {
    const repository = createHistoricalRepository();
    repository.getConversationProjectionBacklog
      .mockResolvedValueOnce({
        liveProjectionRows: 1,
        parkedLiveProjectionRows: 0,
        historicalImportRows: 10,
        historicalImportBytes: 1000
      })
      .mockResolvedValueOnce({
        liveProjectionRows: 0,
        parkedLiveProjectionRows: 0,
        historicalImportRows: 10,
        historicalImportBytes: 1000
      });

    await createHistoricalService(repository).service.run();
    await createHistoricalService(repository).service.run();

    const historicalCalls =
      repository.projectPendingConversationItems.mock.calls
        .map(([, input]) => input.workClass)
        .filter((workClass) => workClass === "historical_import_backfill");
    expect(historicalCalls).toEqual(["historical_import_backfill"]);
  });
});
