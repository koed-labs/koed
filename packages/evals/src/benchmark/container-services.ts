import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "pg";
import { Redis } from "ioredis";
import { z } from "zod";
import { resolveSupportedEmbeddingModelConfig } from "@koed-labs/shared";
import {
  captureContainerPostgresDiagnostics,
  type PostgresDiagnosticRequest
} from "./container-service-diagnostics.js";
import {
  createContainerDatabaseArchive,
  type ContainerDatabaseArchive
} from "./container-postgres-archive.js";
import {
  createDockerProcessExecutionBackend,
  createOwnedDockerNetwork,
  type DockerProcessExecutionOptions,
  type ProcessExecutionAttestation,
  type ProcessExecutionBackend,
  type ProcessExecutionHandle
} from "@koed-labs/mcp-server/process-execution";

const absolutePath = z
  .string()
  .refine(
    (value) =>
      path.isAbsolute(value) &&
      path.normalize(value) === value &&
      !/[\0\r\n,]/u.test(value),
    "Expected a normalized absolute path"
  );
const image = z.strictObject({
  reference: z
    .string()
    .regex(/^(?:[a-z0-9][a-z0-9./:_-]*@)?sha256:[a-f0-9]{64}$/u),
  id: z.string().regex(/^sha256:[a-f0-9]{64}$/u)
});

export const containerServiceProfileSchema = z.strictObject({
  schema_version: z.literal("koed-benchmark-container-services-v1"),
  postgres: z.strictObject({
    image,
    major: z.literal(17),
    pgvector_version: z.string().regex(/^0\.8\.[0-9]+$/u)
  }),
  redis: z.strictObject({ image }),
  embedding: z.strictObject({
    image,
    model_path: absolutePath,
    model_artifact_sha256: z.literal(
      "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439"
    )
  })
});

export type ContainerServiceProfile = z.infer<
  typeof containerServiceProfileSchema
>;

/** Immutable registry references and Docker-inspected IDs for this service recipe. */
export const containerServiceRegistryPins = Object.freeze({
  postgres: {
    reference:
      "pgvector/pgvector@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d",
    id: "sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d",
    registryConfigSha256:
      "151aa1c2e849e7828ed8aef2183ae15f692cbe887d2f28921d8b44b26e154d7e",
    postgresVersion: "17.11",
    pgvectorVersion: "0.8.7"
  },
  redis: {
    reference:
      "redis@sha256:858f009f9709ce576febc734aa78b8f6d624b82571f9ddb6bda4377c833b3499",
    id: "sha256:858f009f9709ce576febc734aa78b8f6d624b82571f9ddb6bda4377c833b3499",
    registryConfigSha256:
      "f84b0c4678011602b9b98c227a4dcd5468bf8b088b02fdd4165cb7758bad8058",
    version: "7.4.11"
  }
});

export const createContainerServiceProfile = (input: {
  embeddingImage: { reference: string; id: string };
  modelPath: string;
}): ContainerServiceProfile =>
  containerServiceProfileSchema.parse({
    schema_version: "koed-benchmark-container-services-v1",
    postgres: {
      image: {
        reference: containerServiceRegistryPins.postgres.reference,
        id: containerServiceRegistryPins.postgres.id
      },
      major: 17,
      pgvector_version: containerServiceRegistryPins.postgres.pgvectorVersion
    },
    redis: {
      image: {
        reference: containerServiceRegistryPins.redis.reference,
        id: containerServiceRegistryPins.redis.id
      }
    },
    embedding: {
      image: input.embeddingImage,
      model_path: input.modelPath,
      model_artifact_sha256:
        "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439"
    }
  });

export interface ContainerServiceNetwork {
  name: string;
  close(): Promise<void>;
}

export interface ContainerServicesContext {
  planId: string;
  jobId: string;
  jobDirectory: string;
  dockerBinary: string;
  signal?: AbortSignal;
}

export interface ContainerServicesAttestation {
  schemaVersion: "koed-benchmark-container-services-attestation-v1";
  profileSha256: string | null;
  networkName: string;
  services: ReadonlyArray<{
    role: "postgres" | "redis" | "embedding";
    imageId: string;
  }>;
}

export interface ContainerServicesHandle {
  networkName: string;
  /** Secrets: runtime injection only. Never persist this object in a plan. */
  environment: Readonly<Record<string, string>>;
  /** Host control-plane endpoints, never injected into a model process. */
  hostEnvironment: Readonly<Record<string, string>>;
  mounts: readonly { source: string; target: string; readOnly: boolean }[];
  redis?: { url: string; socketPath: string; password: string };
  databaseArchive?: ContainerDatabaseArchive;
  attestation: Readonly<ContainerServicesAttestation>;
  close(): Promise<{
    cleanupConfirmed: true;
    containers: readonly ProcessExecutionAttestation[];
  }>;
}

export interface ContainerServicesDependencies {
  capturePostgresDiagnostics(input: PostgresDiagnosticRequest): Promise<void>;
  verifyModel(file: string, sha256: string): Promise<void>;
  createNetwork(
    context: ContainerServicesContext
  ): Promise<ContainerServiceNetwork>;
  createBackend(
    options: DockerProcessExecutionOptions
  ): Promise<ProcessExecutionBackend>;
  probePostgres(input: { url: string; pgvectorVersion: string }): Promise<void>;
  probeRedis(input: { url: string }): Promise<void>;
  probeEmbedding(input: {
    url: string;
    token: string;
    artifactSha256: string;
  }): Promise<void>;
}

export interface ContainerTrialRedisHandle {
  url: string;
  socketPath: string;
  password: string;
  close(): Promise<void>;
}

export class ContainerServicesAdmissionError extends Error {
  readonly code: string;
  readonly cleanupRequired: boolean;

  constructor(code: string, cleanupRequired: boolean, options?: ErrorOptions) {
    super(`CONTAINER_SERVICES_${code}`, options);
    this.name = "ContainerServicesAdmissionError";
    this.code = code;
    this.cleanupRequired = cleanupRequired;
  }
}

const failure = (
  code: string,
  cleanupRequired = true,
  cause?: unknown
): ContainerServicesAdmissionError =>
  new ContainerServicesAdmissionError(
    code,
    cleanupRequired,
    cause === undefined ? undefined : { cause }
  );

const admittedProfile = (
  input: ContainerServiceProfile
): ContainerServiceProfile => {
  const result = containerServiceProfileSchema.safeParse(input);
  if (!result.success) throw failure("PROFILE_INVALID", false);
  return result.data;
};

const admitSignal = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw failure("ABORTED", false);
};

const verifyModel = async (file: string, expected: string): Promise<void> => {
  const before = await lstat(file, { bigint: true });
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    (await realpath(file)) !== file
  )
    throw failure("MODEL_UNSAFE");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  const hash = createHash("sha256");
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      if (!(chunk instanceof Uint8Array)) throw failure("MODEL_UNSAFE");
      hash.update(chunk);
    }
  } finally {
    await handle.close();
  }
  const after = await lstat(file, { bigint: true });
  if (
    hash.digest("hex") !== expected ||
    ["dev", "ino", "size", "mtimeNs", "ctimeNs"].some(
      (key) =>
        before[key as keyof typeof before] !== after[key as keyof typeof after]
    )
  )
    throw failure("MODEL_PIN_MISMATCH");
};

export const containerServiceProbes = {
  async postgres(input: {
    url: string;
    pgvectorVersion: string;
  }): Promise<void> {
    const client = new Client({
      connectionString: input.url,
      connectionTimeoutMillis: 1000,
      query_timeout: 1000
    });
    let primaryError: unknown;
    const onError = (error: Error) => {
      primaryError ??= error;
    };
    client.on("error", onError);
    try {
      await client.connect();
      const version = await client.query<{ server_version_num: string }>(
        "SHOW server_version_num"
      );
      if (
        Math.floor(Number(version.rows[0]?.server_version_num) / 10000) !== 17
      )
        throw failure("POSTGRES_VERSION");
      await client.query("CREATE EXTENSION IF NOT EXISTS vector");
      const extension = await client.query<{ extversion: string }>(
        "SELECT extversion FROM pg_extension WHERE extname = 'vector'"
      );
      if (extension.rows[0]?.extversion !== input.pgvectorVersion)
        throw failure("PGVECTOR_VERSION");
    } catch (error) {
      primaryError = error;
    }
    try {
      await client.end();
    } catch (error) {
      primaryError ??= error;
    } finally {
      client.removeListener("error", onError);
    }
    if (primaryError) throw primaryError;
  },
  async redis(input: { url: string }): Promise<void> {
    const client = new Redis(input.url, {
      lazyConnect: true,
      connectTimeout: 1000,
      commandTimeout: 1000,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null
    });
    client.on("error", () => undefined);
    try {
      await client.connect();
      if ((await client.ping()) !== "PONG") throw failure("REDIS_READINESS");
    } finally {
      client.disconnect();
    }
  },
  async embedding(input: {
    url: string;
    token: string;
    artifactSha256: string;
  }): Promise<void> {
    const response = await fetch(`${input.url}/health`, {
      headers: { "x-koed-embedding-token": input.token },
      signal: AbortSignal.timeout(1000)
    });
    const body: unknown = await response.json();
    if (!response.ok || !body || typeof body !== "object")
      throw failure("EMBEDDING_READINESS");
    const health = body as Record<string, unknown>;
    if (
      health.status !== "ok" ||
      health.authRequired !== true ||
      health.authValid !== true ||
      health.artifactHash !== input.artifactSha256 ||
      health.dimensions !== 1024 ||
      health.tokenizer !==
        resolveSupportedEmbeddingModelConfig("qwen3-0.6b").tokenizer ||
      health.acceleration !== "cpu;runtime=llama.cpp;n-gpu-layers=0"
    )
      throw failure("EMBEDDING_IDENTITY");
  }
};

const labelsFor = (context: ContainerServicesContext) => ({
  "koed.benchmark.run": context.planId,
  "koed.benchmark.job": context.jobId,
  "koed.benchmark.component": "product-services"
});

const defaults: ContainerServicesDependencies = {
  capturePostgresDiagnostics: captureContainerPostgresDiagnostics,
  verifyModel,
  createNetwork: (context) =>
    createOwnedDockerNetwork({
      dockerBinary: context.dockerBinary,
      namePrefix: "koed-benchmark-services",
      labels: labelsFor(context)
    }),
  createBackend: createDockerProcessExecutionBackend,
  probePostgres: containerServiceProbes.postgres,
  probeRedis: containerServiceProbes.redis,
  probeEmbedding: containerServiceProbes.embedding
};

const publication = async (
  handle: ProcessExecutionHandle,
  port: number,
  signal?: AbortSignal
): Promise<number> => {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const state = await handle.inspect();
    if (state.running) {
      const bindings = state.ports[`${port}/tcp`];
      if (bindings?.length !== 1 || bindings[0]?.hostIp !== "127.0.0.1")
        throw failure("SERVICE_PUBLICATION");
      const hostPort = bindings[0].hostPort;
      if (!Number.isSafeInteger(hostPort) || hostPort < 1 || hostPort > 65535)
        throw failure("SERVICE_PUBLICATION");
      return hostPort;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw failure("SERVICE_START_TIMEOUT");
};

const waitReady = async (
  handle: ProcessExecutionHandle,
  probe: () => Promise<void>,
  signal?: AbortSignal
): Promise<void> => {
  const deadline = Date.now() + 180_000;
  let started = false;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (!(await handle.inspect()).running) {
      if (started) throw failure("SERVICE_EXITED");
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    started = true;
    try {
      await probe();
      return;
    } catch (error) {
      if (
        error instanceof ContainerServicesAdmissionError &&
        ["POSTGRES_VERSION", "PGVECTOR_VERSION", "EMBEDDING_IDENTITY"].includes(
          error.code
        )
      )
        throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw failure("READINESS_TIMEOUT");
};

/** TB product trials retain independent Redis lifetimes, not a shared job queue. */
export const startContainerTrialRedis = async (
  input: {
    profile: ContainerServiceProfile;
    networkName: string;
    context: ContainerServicesContext;
  },
  injected: Partial<
    Pick<ContainerServicesDependencies, "createBackend" | "probeRedis">
  > = {}
): Promise<ContainerTrialRedisHandle> => {
  const profile = admittedProfile(input.profile);
  const { context } = input;
  if (
    !context.planId ||
    !context.jobId ||
    [context.planId, context.jobId].some((value) => /[\0\r\n]/u.test(value)) ||
    !absolutePath.safeParse(context.dockerBinary).success ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(input.networkName) ||
    ["host", "bridge", "default", "none"].includes(input.networkName)
  )
    throw failure("CONTEXT_INVALID", false);
  admitSignal(context.signal);
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (!uid || !gid) throw failure("NONROOT_OWNER_REQUIRED", false);
  const directory = await mkdtemp(path.join(os.tmpdir(), "koed-bsvc-"));
  const socketDirectory = path.join(directory, "redis");
  const configuration = path.join(directory, "redis.conf");
  const socketPath = path.join(socketDirectory, "redis.sock");
  const password = randomBytes(32).toString("hex");
  const dependencies = {
    createBackend: defaults.createBackend,
    probeRedis: defaults.probeRedis,
    ...injected
  };
  let handle: ProcessExecutionHandle | undefined;
  let processAdmissionUnconfirmed = false;
  let closing: Promise<void> | undefined;
  const abort = () => {
    void close().catch(() => undefined);
  };
  const close = () =>
    (closing ??= (async () => {
      context.signal?.removeEventListener("abort", abort);
      try {
        const admittedHandle = handle;
        await admittedHandle?.close();
        if (processAdmissionUnconfirmed || admittedHandle !== handle)
          throw failure("PROCESS_ADMISSION_UNCONFIRMED");
      } catch {
        throw failure("CLEANUP_UNCONFIRMED");
      }
      await rm(directory, { recursive: true, force: true });
    })());
  context.signal?.addEventListener("abort", abort, { once: true });
  try {
    await chmod(directory, 0o700);
    await mkdir(socketDirectory, { mode: 0o700 });
    await writeFile(
      configuration,
      `port 0\nunixsocket /data/redis.sock\nunixsocketperm 700\nrequirepass ${password}\nprotected-mode yes\nsave ""\nappendonly no\ndir /data\n`,
      { mode: 0o600, flag: "wx" }
    );
    context.signal?.throwIfAborted();
    const executable = "/usr/local/bin/redis-server";
    const backend = await dependencies.createBackend({
      dockerBinary: context.dockerBinary,
      image: profile.redis.image,
      namePrefix: "koed-benchmark-trial-redis",
      labels: { ...labelsFor(context), "koed.benchmark.service": "redis" },
      executable,
      cwd: "/tmp",
      user: `${uid}:${gid}`,
      cpus: 1,
      memoryBytes: 128 * 1024 ** 2,
      pidsLimit: 64,
      network: input.networkName,
      mounts: [
        {
          source: configuration,
          target: "/services/secrets/redis.conf",
          readOnly: true
        },
        { source: socketDirectory, target: "/data", readOnly: false }
      ],
      environmentAllowlist: []
    });
    context.signal?.throwIfAborted();
    processAdmissionUnconfirmed = true;
    handle = backend.spawn({
      executable,
      args: ["/services/secrets/redis.conf"],
      cwd: "/tmp",
      env: {}
    });
    processAdmissionUnconfirmed = false;
    handle.child.stdout.resume();
    handle.child.stderr.resume();
    const url = `redis://default:${password}@localhost/0?path=${encodeURIComponent(socketPath)}`;
    await waitReady(
      handle,
      () => dependencies.probeRedis({ url }),
      context.signal
    );
    context.signal?.throwIfAborted();
    return { url, socketPath, password, close };
  } catch {
    try {
      await close();
    } catch {
      throw failure("CLEANUP_UNCONFIRMED", true);
    }
    throw failure("STARTUP_FAILED", false);
  }
};

/** Opt-in benchmark services only. A missing profile never falls back to native services. */
export const prepareContainerServices = async (
  input: ContainerServiceProfile | undefined,
  context: ContainerServicesContext,
  injected: Partial<ContainerServicesDependencies> = {}
): Promise<ContainerServicesHandle> => {
  const profile = input === undefined ? undefined : admittedProfile(input);
  if (
    !context.planId ||
    !context.jobId ||
    [context.planId, context.jobId].some((value) => /[\0\r\n]/u.test(value)) ||
    !absolutePath.safeParse(context.jobDirectory).success ||
    !absolutePath.safeParse(context.dockerBinary).success
  )
    throw failure("CONTEXT_INVALID", false);
  admitSignal(context.signal);
  const dependencies = { ...defaults, ...injected };
  if (profile) {
    try {
      await dependencies.verifyModel(
        profile.embedding.model_path,
        profile.embedding.model_artifact_sha256
      );
    } catch (error) {
      if (error instanceof ContainerServicesAdmissionError)
        throw failure(error.code, false);
      throw failure("MODEL_UNAVAILABLE", false);
    }
  }
  admitSignal(context.signal);
  let network: ContainerServiceNetwork;
  try {
    network = await dependencies.createNetwork(context);
  } catch {
    throw failure("NETWORK_ADMISSION_FAILED", true);
  }
  const handles: ProcessExecutionHandle[] = [];
  let postgresOwner: ProcessExecutionHandle | undefined;
  let processAdmissionUnconfirmed = false;
  let directory: string | undefined;
  let closing: ReturnType<ContainerServicesHandle["close"]> | undefined;
  const archiveLifetime = new AbortController();
  const abort = () => {
    void close().catch(() => undefined);
  };
  const close: ContainerServicesHandle["close"] = () =>
    (closing ??= (async () => {
      archiveLifetime.abort();
      context.signal?.removeEventListener("abort", abort);
      const diagnosticFailures: unknown[] = [];
      if (postgresOwner && profile) {
        try {
          await dependencies.capturePostgresDiagnostics({
            owner: postgresOwner,
            dockerBinary: context.dockerBinary,
            directory: path.join(
              context.jobDirectory,
              "private-service-diagnostics"
            ),
            imageId: profile.postgres.image.id
          });
        } catch (error) {
          diagnosticFailures.push(error);
        }
      }
      const results = await Promise.allSettled(
        [...handles].reverse().map((handle) => handle.close())
      );
      const cleanupFailures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : []
      );
      if (cleanupFailures.length)
        throw failure(
          "CLEANUP_UNCONFIRMED",
          true,
          new AggregateError(
            [...cleanupFailures, ...diagnosticFailures],
            "Service cleanup and private diagnostics failures",
            { cause: cleanupFailures[0] }
          )
        );
      if (processAdmissionUnconfirmed || results.length !== handles.length)
        throw failure(
          "PROCESS_ADMISSION_UNCONFIRMED",
          true,
          diagnosticFailures.length
            ? new AggregateError(
                diagnosticFailures,
                "Private diagnostic failures"
              )
            : undefined
        );
      try {
        await network.close();
      } catch (error) {
        throw failure(
          "CLEANUP_UNCONFIRMED",
          true,
          new AggregateError(
            [error, ...diagnosticFailures],
            "Service network cleanup and private diagnostics failures",
            { cause: error }
          )
        );
      }
      try {
        if (directory) await rm(directory, { recursive: true, force: true });
      } catch (error) {
        throw failure(
          "CLEANUP_UNCONFIRMED",
          true,
          new AggregateError(
            [error, ...diagnosticFailures],
            "Service private scope cleanup and diagnostics failures",
            { cause: error }
          )
        );
      }
      if (diagnosticFailures.length)
        throw new AggregateError(
          diagnosticFailures,
          "CONTAINER_SERVICES_PRIVATE_DIAGNOSTICS_FAILED",
          { cause: diagnosticFailures[0] }
        );
      return {
        cleanupConfirmed: true,
        containers: results.flatMap((result) =>
          result.status === "fulfilled" ? [result.value] : []
        )
      };
    })());
  context.signal?.addEventListener("abort", abort, { once: true });
  try {
    context.signal?.throwIfAborted();
    const attestation: ContainerServicesAttestation = Object.freeze({
      schemaVersion: "koed-benchmark-container-services-attestation-v1",
      profileSha256: profile
        ? createHash("sha256").update(JSON.stringify(profile)).digest("hex")
        : null,
      networkName: network.name,
      services: profile
        ? Object.freeze(
            (["postgres", "redis", "embedding"] as const).map((role) =>
              Object.freeze({ role, imageId: profile[role].image.id })
            )
          )
        : Object.freeze([])
    });
    if (!profile)
      return {
        networkName: network.name,
        environment: {},
        hostEnvironment: {},
        mounts: [],
        attestation,
        close
      };

    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (!uid || !gid) throw failure("NONROOT_OWNER_REQUIRED");
    directory = await mkdtemp(path.join(os.tmpdir(), "koed-bsvc-"));
    await chmod(directory, 0o700);
    const secrets = path.join(directory, "secrets");
    const pgDirectory = path.join(directory, "postgres");
    const redisDirectory = path.join(directory, "redis");
    await Promise.all(
      [secrets, pgDirectory, redisDirectory].map((dir) =>
        mkdir(dir, { mode: 0o700 })
      )
    );
    const postgresPassword = randomBytes(32).toString("hex");
    const redisPassword = randomBytes(32).toString("hex");
    const embeddingToken = randomBytes(32).toString("hex");
    await Promise.all([
      writeFile(path.join(secrets, "postgres-password"), postgresPassword, {
        mode: 0o600,
        flag: "wx"
      }),
      writeFile(path.join(secrets, "embedding-token"), embeddingToken, {
        mode: 0o600,
        flag: "wx"
      }),
      writeFile(
        path.join(secrets, "redis.conf"),
        `port 0\nunixsocket /data/redis.sock\nunixsocketperm 700\nrequirepass ${redisPassword}\nprotected-mode yes\nsave ""\nappendonly no\ndir /data\n`,
        { mode: 0o600, flag: "wx" }
      )
    ]);
    const launch = async (
      role: "postgres" | "redis" | "embedding",
      executable: string,
      args: string[],
      environment: Record<string, string>,
      mounts: DockerProcessExecutionOptions["mounts"],
      port?: number
    ) => {
      context.signal?.throwIfAborted();
      const backend = await dependencies.createBackend({
        dockerBinary: context.dockerBinary,
        image: profile[role].image,
        namePrefix: `koed-benchmark-${role}`,
        labels: { ...labelsFor(context), "koed.benchmark.service": role },
        executable,
        cwd: "/tmp",
        user: `${uid}:${gid}`,
        cpus: role === "embedding" ? 2 : 1,
        memoryBytes:
          role === "embedding"
            ? 4 * 1024 ** 3
            : role === "postgres"
              ? 1024 ** 3
              : 128 * 1024 ** 2,
        pidsLimit: 128,
        network: network.name,
        networkAliases: [`koed-${role}`],
        publishPorts: port ? [port] : [],
        postgresSocketTmpfs: role === "postgres",
        mounts,
        environmentAllowlist: Object.keys(environment)
      });
      context.signal?.throwIfAborted();
      processAdmissionUnconfirmed = true;
      const handle = backend.spawn({
        executable,
        args,
        cwd: "/tmp",
        env: environment
      });
      handles.push(handle);
      if (role === "postgres") postgresOwner = handle;
      processAdmissionUnconfirmed = false;
      handle.child.stdout.resume();
      handle.child.stderr.resume();
      return handle;
    };
    const secretMount = (name: string) => ({
      source: path.join(secrets, name),
      target: `/services/secrets/${name}`,
      readOnly: true
    });
    const postgres = await launch(
      "postgres",
      "/usr/local/bin/docker-entrypoint.sh",
      ["postgres", "-c", "max_connections=40", "-c", "shared_buffers=128MB"],
      {
        PATH: "/usr/lib/postgresql/17/bin:/usr/local/bin:/usr/bin:/bin",
        PGDATA: "/var/lib/postgresql/data/data",
        POSTGRES_USER: "koed_eval",
        POSTGRES_DB: "koed_eval_fixture",
        POSTGRES_PASSWORD_FILE: "/services/secrets/postgres-password"
      },
      [
        secretMount("postgres-password"),
        // Cover the image-declared volume with disposable owned storage.
        {
          source: pgDirectory,
          target: "/var/lib/postgresql/data",
          readOnly: false
        }
      ],
      5432
    );
    const postgresPort = await publication(postgres, 5432, context.signal);
    const postgresUrl = `postgresql://koed_eval:${postgresPassword}@127.0.0.1:${postgresPort}/koed_eval_fixture`;
    await waitReady(
      postgres,
      () =>
        dependencies.probePostgres({
          url: postgresUrl,
          pgvectorVersion: profile.postgres.pgvector_version
        }),
      context.signal
    );

    const redis = await launch(
      "redis",
      "/usr/local/bin/redis-server",
      ["/services/secrets/redis.conf"],
      {},
      [
        secretMount("redis.conf"),
        { source: redisDirectory, target: "/data", readOnly: false }
      ]
    );
    const redisUrl = (socket: string) =>
      `redis://default:${redisPassword}@localhost/0?path=${encodeURIComponent(socket)}`;
    await waitReady(
      redis,
      () =>
        dependencies.probeRedis({
          url: redisUrl(path.join(redisDirectory, "redis.sock"))
        }),
      context.signal
    );

    const embedding = await launch(
      "embedding",
      "/bin/sh",
      [
        "-ec",
        'export EMBEDDING_SERVICE_TOKEN="$(cat /services/secrets/embedding-token)"; exec /usr/local/bin/node /opt/koed/embedding-service/dist/index.js'
      ],
      {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: "/tmp",
        NODE_ENV: "production",
        HOST: "0.0.0.0",
        PORT: "8000",
        MODEL_KEY: "qwen3-0.6b",
        MODEL_PATH: "/models/qwen.gguf",
        MODEL_ARTIFACT_SHA256: profile.embedding.model_artifact_sha256,
        KOED_EMBEDDING_ACCELERATION: "cpu",
        KOED_EMBEDDING_RUNTIME_VERSION: profile.embedding.image.id,
        LLAMA_SERVER_BINARY: "/usr/local/bin/llama-server",
        LLAMA_N_THREADS: "2",
        LOG_LEVEL: "warn"
      },
      [
        secretMount("embedding-token"),
        {
          source: profile.embedding.model_path,
          target: "/models/qwen.gguf",
          readOnly: true
        }
      ],
      8000
    );
    const embeddingPort = await publication(embedding, 8000, context.signal);
    const embeddingUrl = `http://127.0.0.1:${embeddingPort}`;
    await waitReady(
      embedding,
      () =>
        dependencies.probeEmbedding({
          url: embeddingUrl,
          token: embeddingToken,
          artifactSha256: profile.embedding.model_artifact_sha256
        }),
      context.signal
    );
    context.signal?.throwIfAborted();
    const environment = Object.freeze({
      DATABASE_URL: `postgresql://koed_eval:${postgresPassword}@koed-postgres:5432/koed_eval_fixture`,
      REDIS_URL: redisUrl("/services/redis/redis.sock"),
      EMBEDDING_SERVICE_URL: "http://koed-embedding:8000",
      EMBEDDING_SERVICE_TOKEN: embeddingToken,
      EMBEDDING_MODEL: "qwen3-0.6b"
    });
    return {
      networkName: network.name,
      environment,
      hostEnvironment: Object.freeze({
        ...environment,
        DATABASE_URL: postgresUrl,
        REDIS_URL: redisUrl(path.join(redisDirectory, "redis.sock")),
        EMBEDDING_SERVICE_URL: embeddingUrl
      }),
      mounts: [
        { source: redisDirectory, target: "/services/redis", readOnly: false }
      ],
      redis: {
        url: environment.REDIS_URL,
        socketPath: "/services/redis/redis.sock",
        password: redisPassword
      },
      databaseArchive: createContainerDatabaseArchive({
        dockerBinary: context.dockerBinary,
        owner: postgres,
        isClosed: () => closing !== undefined,
        closeOwner: close,
        signal: archiveLifetime.signal
      }),
      attestation: Object.freeze(attestation),
      close
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw failure(
        "CLEANUP_UNCONFIRMED",
        true,
        new AggregateError(
          [error, cleanupError],
          "Service startup and cleanup failures",
          { cause: error }
        )
      );
    }
    throw failure("STARTUP_FAILED", false, error);
  }
};
