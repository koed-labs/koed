import type { Queue } from "bullmq";
import { loadBullmq } from "./bullmq-runtime.js";
import {
  createLocalWorkQueueRepository,
  type DbPool,
  type LocalWorkQueueJobRecord,
  type LocalWorkQueueRepository
} from "@koed-labs/db";
import {
  defaultKoedQueuePriority,
  memoryEmbedQueueName,
  workClassPriority,
  workerQueueNames,
  type KoedJobQueue,
  type KoedQueueBackend,
  type WorkerQueueName
} from "@koed-labs/shared";
import { settleAll } from "./settle-all.js";
import type { EmbeddingQueueJobData } from "./job-workflows.js";

interface WorkerQueueLogger {
  info(bindings: Record<string, unknown>, message: string): void;
  warn(bindings: Record<string, unknown>, message: string): void;
  error(bindings: Record<string, unknown>, message: string): void;
}

export interface WorkerQueueRuntimeOptions {
  backend: KoedQueueBackend;
  redisUrl: string;
  pool?: DbPool | null;
  localQueueRepository?: LocalWorkQueueRepository;
  logger: WorkerQueueLogger;
  lcmEmbedQueue: KoedJobQueue<EmbeddingQueueJobData>;
  handleJob(queueName: WorkerQueueName, data: unknown): Promise<unknown>;
  isTransientError(error: unknown): boolean;
  recordTelemetry?(input: {
    queueName: WorkerQueueName;
    data: unknown;
    outcome: "completed" | "skipped" | "retry" | "failed";
    result?: unknown;
    createdAt: Date;
    startedAt: Date;
    finishedAt: Date;
  }): Promise<void>;
  pollIntervalMs?: number;
  leaseMs?: number;
}

export interface WorkerQueueRuntime {
  lcmEmbedQueue: KoedJobQueue<EmbeddingQueueJobData>;
  workers: Array<{ close(): Promise<void> }>;
  close(): Promise<void>;
}

const createBullmqConnection = (redisUrl: string) => ({
  url: redisUrl,
  maxRetriesPerRequest: null
});

const getBullmqJobCounts = async (
  queue: Queue,
  statuses: string[]
): Promise<Record<string, number>> => {
  const requested = statuses.includes("waiting")
    ? [...new Set([...statuses, "prioritized"])]
    : statuses;
  const counts = await queue.getJobCounts(
    ...(requested as Parameters<typeof queue.getJobCounts>)
  );
  return Object.fromEntries(
    statuses.map((status) => [
      status,
      status === "waiting"
        ? (counts.waiting ?? 0) + (counts.prioritized ?? 0)
        : (counts[status] ?? 0)
    ])
  );
};

const getLocalJobCounts = async (
  repository: LocalWorkQueueRepository,
  queueName: string,
  statuses: string[]
): Promise<Record<string, number>> => {
  const localCounts = await repository.getJobCounts(
    ["pending", "active", "delayed", "completed", "failed"],
    queueName
  );
  return Object.fromEntries(
    statuses.map((status) => [
      status,
      status === "waiting"
        ? (localCounts.pending ?? 0)
        : (localCounts[status] ?? 0)
    ])
  );
};

export const createWorkerQueueProducer = <TJobData>(
  name: string,
  options: {
    backend: KoedQueueBackend;
    redisUrl: string;
    pool?: DbPool | null;
    localQueueRepository?: LocalWorkQueueRepository;
  }
): KoedJobQueue<TJobData> => {
  if (options.backend === "local") {
    const repository =
      options.localQueueRepository ??
      (options.pool ? createLocalWorkQueueRepository(options.pool) : null);
    if (!repository) {
      throw new Error("DATABASE_URL is required for local queue backend");
    }
    return {
      add: async (jobName, data, jobOptions) =>
        repository.enqueue({
          queueName: name,
          jobName,
          data,
          jobKey: jobOptions?.jobId,
          priority: jobOptions?.priority ?? defaultKoedQueuePriority,
          maxAttempts: jobOptions?.attempts,
          backoffMs: jobOptions?.backoff?.delay
        }),
      getJobCounts: (...statuses) =>
        getLocalJobCounts(repository, name, statuses),
      getOldestPendingAgeMs: () => repository.getOldestPendingAgeMs(name),
      close: () => Promise.resolve()
    };
  }

  const { Queue } = loadBullmq();
  const queue = new Queue<any, any, string>(name, {
    connection: createBullmqConnection(options.redisUrl)
  });
  return {
    add: async (jobName, data, jobOptions) => {
      const job = await queue.add(jobName, data, {
        ...jobOptions,
        priority: jobOptions?.priority ?? defaultKoedQueuePriority
      });
      return { id: job.id };
    },
    getJobCounts: (...statuses) => getBullmqJobCounts(queue, statuses),
    getOldestPendingAgeMs: async () => {
      const jobs = await queue.getJobs(
        ["wait", "paused", "prioritized", "delayed"],
        0,
        0,
        true
      );
      return jobs[0]?.timestamp
        ? Math.max(0, Date.now() - jobs[0].timestamp)
        : null;
    },
    close: () => queue.close()
  };
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const createLocalQueueWorker = ({
  queueName,
  repository,
  logger,
  handleJob,
  isTransientError,
  pollIntervalMs,
  leaseMs,
  recordTelemetry
}: {
  queueName: WorkerQueueName;
  repository: LocalWorkQueueRepository;
  logger: WorkerQueueLogger;
  handleJob(queueName: WorkerQueueName, data: unknown): Promise<unknown>;
  isTransientError(error: unknown): boolean;
  pollIntervalMs: number;
  leaseMs: number;
  recordTelemetry?: WorkerQueueRuntimeOptions["recordTelemetry"];
}) => {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let current: Promise<void> | null = null;
  let drainingHistory = false;

  const run = () => {
    current = tick();
    void current;
  };

  const processJob = async (job: LocalWorkQueueJobRecord) => {
    const startedAt = new Date();
    try {
      const result = await handleJob(queueName, job.data);
      const completed = await repository.complete({
        id: job.id,
        lockToken: job.lockToken
      });
      await recordTelemetry?.({
        queueName,
        data: job.data,
        outcome:
          typeof result === "object" &&
          result !== null &&
          "skipped" in result &&
          result.skipped === true
            ? "skipped"
            : "completed",
        result,
        createdAt: job.createdAt,
        startedAt,
        finishedAt: new Date()
      }).catch(() => undefined);
      logger.info(
        {
          event: { name: "worker.job.completed", category: "job" },
          queue: { name: queueName },
          job: {
            id: String(job.id),
            name: job.jobName,
            attempts_made: job.attemptCount
          }
        },
        "worker job completed"
      );
      return completed;
    } catch (error) {
      const retry =
        isTransientError(error) && job.attemptCount < job.maxAttempts;
      await repository.fail({
        id: job.id,
        lockToken: job.lockToken,
        errorMessage: errorMessage(error),
        retry
      });
      await recordTelemetry?.({
        queueName,
        data: job.data,
        outcome: retry ? "retry" : "failed",
        createdAt: job.createdAt,
        startedAt,
        finishedAt: new Date()
      }).catch(() => undefined);
      logger[retry ? "warn" : "error"](
        {
          event: {
            name: retry ? "worker.job.transient_failure" : "worker.job.failed",
            category: "job"
          },
          queue: { name: queueName },
          job: {
            id: String(job.id),
            name: job.jobName,
            attempts_made: job.attemptCount
          },
          err: error
        },
        retry
          ? "worker job transient failure; local queue will retry"
          : "worker job failed"
      );
      return false;
    }
  };

  const tick = async () => {
    let nextDelay = pollIntervalMs;
    const wasDrainingHistory = drainingHistory;
    drainingHistory = false;
    try {
      const job = await repository.claim({ queueName, leaseMs });
      if (job && (await processJob(job))) {
        nextDelay = 0;
        if (queueName === memoryEmbedQueueName) {
          drainingHistory =
            job.priority === workClassPriority("historical_import_backfill");
          // An in-flight embedding cannot be preempted. Let an immediate Recall
          // reach the service when a live message interrupted a history backlog.
          if (
            wasDrainingHistory &&
            job.priority === workClassPriority("live_capture_projection")
          )
            nextDelay = Math.min(20, pollIntervalMs);
        }
      }
    } catch (error) {
      logger.error(
        {
          event: { name: "worker.queue.error", category: "queue" },
          queue: { name: queueName },
          err: error
        },
        "worker queue error"
      );
    } finally {
      if (!stopped) timer = setTimeout(run, nextDelay);
    }
  };

  run();

  return {
    close: async () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
      }
      await current;
    }
  };
};

const bullmqPriorityMigrationBatchSize = 500;

const setNormalPriority = async (
  jobs: Awaited<ReturnType<Queue["getJobs"]>>
): Promise<number> => {
  const legacyJobs = jobs.filter(
    (job) => job.opts.priority === undefined || job.opts.priority === 0
  );
  await Promise.all(
    legacyJobs.map((job) =>
      job.changePriority({ priority: defaultKoedQueuePriority })
    )
  );
  return legacyJobs.length;
};

const reconcileBullmqQueuePriorities = async (
  queue: Queue
): Promise<number> => {
  let reconciled = 0;
  let start = 0;
  while (true) {
    const jobs = await queue.getJobs(
      ["wait", "paused"],
      start,
      start + bullmqPriorityMigrationBatchSize - 1,
      true
    );
    const migrated = await setNormalPriority(jobs);
    reconciled += migrated;
    if (migrated === 0) start += jobs.length;
    if (jobs.length < bullmqPriorityMigrationBatchSize) break;
  }

  start = 0;
  while (true) {
    const jobs = await queue.getJobs(
      "delayed",
      start,
      start + bullmqPriorityMigrationBatchSize - 1,
      true
    );
    reconciled += await setNormalPriority(jobs);
    start += jobs.length;
    if (jobs.length < bullmqPriorityMigrationBatchSize) break;
  }
  return reconciled;
};

const reconcileBullmqLegacyPriorities = async (
  queueNames: readonly string[],
  connection: ReturnType<typeof createBullmqConnection>,
  logger: WorkerQueueLogger
): Promise<void> => {
  const { Queue } = loadBullmq();
  for (const queueName of queueNames) {
    const queue = new Queue(queueName, { connection });
    try {
      const reconciledCount = await reconcileBullmqQueuePriorities(queue);
      if (reconciledCount === 0) continue;
      logger.info(
        {
          event: {
            name: "worker.queue.priority_reconciled",
            category: "job"
          },
          queue: { name: queueName },
          jobs: { reconciled: reconciledCount }
        },
        "legacy queue priorities reconciled"
      );
    } finally {
      await queue.close();
    }
  }
};

export const createWorkerQueueRuntime = async ({
  backend,
  redisUrl,
  pool,
  localQueueRepository,
  logger,
  lcmEmbedQueue,
  handleJob,
  isTransientError,
  pollIntervalMs = 1_000,
  leaseMs = 10 * 60 * 1000,
  recordTelemetry
}: WorkerQueueRuntimeOptions): Promise<WorkerQueueRuntime> => {
  const closeWorkers = async (workers: WorkerQueueRuntime["workers"]) => {
    try {
      await settleAll(workers.map(async (worker) => worker.close()));
    } finally {
      await lcmEmbedQueue.close();
    }
  };

  if (backend === "local") {
    const repository =
      localQueueRepository ??
      (pool ? createLocalWorkQueueRepository(pool) : null);
    if (!repository) {
      throw new Error("DATABASE_URL is required for local queue backend");
    }
    const runtimeLease = await repository.tryAcquireRuntimeLease();
    if (!runtimeLease) {
      throw new Error(
        "Another Postgres-backed local work queue runtime is already active"
      );
    }
    let recoveredJobs: number;
    try {
      recoveredJobs = await runtimeLease.requeueAbandonedJobs();
    } catch (error) {
      await runtimeLease.release();
      throw error;
    }
    if (recoveredJobs > 0) {
      logger.info(
        {
          event: {
            name: "worker.queue.abandoned_jobs_recovered",
            category: "job"
          },
          jobs: { recovered: recoveredJobs }
        },
        "abandoned local queue jobs recovered"
      );
    }
    const workers = workerQueueNames.map((queueName) =>
      createLocalQueueWorker({
        queueName,
        repository,
        logger,
        handleJob,
        isTransientError,
        pollIntervalMs,
        leaseMs,
        recordTelemetry
      })
    );
    return {
      lcmEmbedQueue,
      workers,
      close: async () => {
        try {
          await closeWorkers(workers);
        } finally {
          await runtimeLease.release();
        }
      }
    };
  }

  const connection = createBullmqConnection(redisUrl);
  await reconcileBullmqLegacyPriorities(workerQueueNames, connection, logger);

  const { Worker } = loadBullmq();
  const workers = workerQueueNames.map((queueName) => {
    const worker = new Worker<unknown>(
      queueName,
      async (job) => {
        const startedAt = new Date();
        try {
          const result = await handleJob(queueName, job.data);
          await recordTelemetry?.({
            queueName,
            data: job.data,
            outcome:
              typeof result === "object" &&
              result !== null &&
              "skipped" in result &&
              result.skipped === true
                ? "skipped"
                : "completed",
            result,
            createdAt: new Date(job.timestamp),
            startedAt,
            finishedAt: new Date()
          }).catch(() => undefined);
          return result;
        } catch (error) {
          const retry =
            isTransientError(error) &&
            job.attemptsMade + 1 < (job.opts.attempts ?? 1);
          await recordTelemetry?.({
            queueName,
            data: job.data,
            outcome: retry ? "retry" : "failed",
            createdAt: new Date(job.timestamp),
            startedAt,
            finishedAt: new Date()
          }).catch(() => undefined);
          if (isTransientError(error)) {
            logger.warn(
              {
                event: {
                  name: "worker.job.transient_failure",
                  category: "job"
                },
                queue: { name: queueName },
                job: {
                  id: String(job.id ?? "unknown"),
                  name: job.name,
                  attempts_made: job.attemptsMade
                },
                err: error
              },
              "worker job transient failure; BullMQ will retry"
            );
          }
          throw error;
        }
      },
      {
        connection,
        lockDuration: 10 * 60 * 1000,
        settings: {
          backoffStrategy: (_attemptsMade, _type, error) =>
            isTransientError(error) ? 5_000 : 0
        }
      }
    );

    worker.on("completed", (job) => {
      logger.info(
        {
          event: {
            name: "worker.job.completed",
            category: "job"
          },
          queue: { name: queueName },
          job: {
            id: String(job.id ?? "unknown"),
            name: job.name,
            attempts_made: job.attemptsMade
          }
        },
        "worker job completed"
      );
    });

    worker.on("failed", (job, error) => {
      logger.error(
        {
          event: {
            name: "worker.job.failed",
            category: "job"
          },
          queue: { name: queueName },
          job: job
            ? {
                id: String(job.id ?? "unknown"),
                name: job.name,
                attempts_made: job.attemptsMade
              }
            : undefined,
          err: error
        },
        "worker job failed"
      );
    });

    worker.on("stalled", (jobId) => {
      logger.warn(
        {
          event: {
            name: "worker.job.stalled",
            category: "job"
          },
          queue: { name: queueName },
          job: { id: String(jobId) }
        },
        "worker job stalled"
      );
    });

    worker.on("error", (error) => {
      logger.error(
        {
          event: {
            name: "worker.queue.error",
            category: "queue"
          },
          queue: { name: queueName },
          err: error
        },
        "worker queue error"
      );
    });

    return worker;
  });

  return {
    lcmEmbedQueue,
    workers,
    close: () => closeWorkers(workers)
  };
};
