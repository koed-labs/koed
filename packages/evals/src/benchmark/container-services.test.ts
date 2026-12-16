import {
  lstat,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile
} from "node:fs/promises";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  DockerProcessExecutionOptions,
  ControlledContainerInspection,
  ProcessExecutionHandle,
  ProcessExecutionRequest
} from "@koed-labs/mcp-server/process-execution";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import {
  captureContainerPostgresDiagnostics,
  type PostgresDiagnosticRequest
} from "./container-service-diagnostics.js";
import {
  containerServiceProfileSchema,
  ContainerServicesAdmissionError,
  containerServiceProbes,
  containerServiceRegistryPins,
  prepareContainerServices,
  startContainerTrialRedis,
  type ContainerServiceProfile
} from "./container-services.js";

const directories = new Set<string>();
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(
    [...directories].map((dir) => rm(dir, { recursive: true, force: true }))
  );
  directories.clear();
});
const profile: ContainerServiceProfile = {
  schema_version: "koed-benchmark-container-services-v1",
  postgres: {
    image: {
      reference: containerServiceRegistryPins.postgres.reference,
      id: containerServiceRegistryPins.postgres.id
    },
    major: 17,
    pgvector_version: "0.8.7"
  },
  redis: {
    image: {
      reference: containerServiceRegistryPins.redis.reference,
      id: containerServiceRegistryPins.redis.id
    }
  },
  embedding: {
    image: {
      reference: `sha256:${"a".repeat(64)}`,
      id: `sha256:${"a".repeat(64)}`
    },
    model_path: "/fixture/qwen.gguf",
    model_artifact_sha256:
      "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439"
  }
};

const context = {
  planId: "plan-1",
  jobId: "job-1",
  jobDirectory: "/fixture/job",
  dockerBinary: "/usr/bin/docker"
};

const fixture = () => {
  const options: DockerProcessExecutionOptions[] = [];
  const requests: ProcessExecutionRequest[] = [];
  const handles: ProcessExecutionHandle[] = [];
  const networkClose = vi.fn(async () => undefined);
  const createNetwork = vi.fn(async () => ({
    name: "koed-owned-network",
    close: networkClose
  }));
  const verifyModel = vi.fn(async () => undefined);
  const probePostgres = vi.fn(async () => undefined);
  const probeRedis = vi.fn(async () => undefined);
  const probeEmbedding = vi.fn(async () => undefined);
  const capturePostgresDiagnostics = vi.fn(
    async (_input: PostgresDiagnosticRequest): Promise<void> => undefined
  );
  const createBackend = vi.fn(async (input: DockerProcessExecutionOptions) => {
    options.push(input);
    for (const mount of input.mounts) {
      if (mount.source.includes("/koed-bsvc-")) {
        const root = mount.source.slice(
          0,
          mount.source.indexOf("/", mount.source.indexOf("/koed-bsvc-") + 1)
        );
        directories.add(root);
      }
    }
    return {
      spawn: vi.fn((request: ProcessExecutionRequest) => {
        requests.push(request);
        const role = input.labels["koed.benchmark.service"];
        const id = String(handles.length + 1).repeat(64);
        const close = vi.fn(async () => ({
          containerName: `koed-${role}`,
          containerId: id,
          imageId: input.image.id,
          nativeExecutable: input.executable,
          exitCode: 0,
          cleanupConfirmed: true as const
        }));
        const handle: ProcessExecutionHandle = {
          child: {
            stdout: new PassThrough(),
            stderr: new PassThrough()
          } as unknown as ChildProcessWithoutNullStreams,
          terminal: new Promise(() => undefined),
          close,
          inspect: vi.fn(async (): Promise<ControlledContainerInspection> => ({
            id,
            running: true,
            ports:
              role === "postgres"
                ? { "5432/tcp": [{ hostIp: "127.0.0.1", hostPort: 35432 }] }
                : role === "embedding"
                  ? { "8000/tcp": [{ hostIp: "127.0.0.1", hostPort: 38000 }] }
                  : {}
          }))
        };
        handles.push(handle);
        return handle;
      })
    };
  });
  return {
    options,
    requests,
    handles,
    networkClose,
    dependencies: {
      createNetwork,
      verifyModel,
      createBackend,
      probePostgres,
      probeRedis,
      probeEmbedding,
      capturePostgresDiagnostics
    }
  };
};

describe("controlled benchmark product services", () => {
  it("keeps trial Redis alive after cancellation until its owner closes it", async () => {
    const f = fixture();
    const controller = new AbortController();
    const scope = await startContainerTrialRedis(
      {
        profile,
        networkName: "koed-owned-network",
        context: { ...context, signal: controller.signal }
      },
      f.dependencies
    );
    controller.abort();
    await Promise.resolve();
    expect(f.handles[0]!.close).not.toHaveBeenCalled();
    await expect(lstat(path.dirname(scope.socketPath))).resolves.toBeDefined();
    await scope.close();
    expect(f.handles[0]!.close).toHaveBeenCalledOnce();
  });

  it("waits for in-flight startup before cleaning the service network", async () => {
    const f = fixture();
    const controller = new AbortController();
    let release!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.dependencies.createBackend.mockImplementation(async (options) => {
      entered();
      await pending;
      expect(f.networkClose).not.toHaveBeenCalled();
      for (const mount of options.mounts)
        await expect(lstat(mount.source)).resolves.toBeDefined();
      return {
        spawn: vi.fn(() => {
          throw new Error("Cancelled startup must not spawn");
        })
      };
    });
    const admission = prepareContainerServices(
      profile,
      { ...context, signal: controller.signal },
      f.dependencies
    );
    const rejected = expect(admission).rejects.toMatchObject({
      code: "STARTUP_FAILED",
      cleanupRequired: false
    });
    await started;
    controller.abort();
    expect(f.networkClose).not.toHaveBeenCalled();
    release();
    await rejected;
    expect(f.networkClose).toHaveBeenCalledOnce();
  });

  it("keeps launched services alive until their owner closes them after cancellation", async () => {
    const f = fixture();
    const controller = new AbortController();
    const scope = await prepareContainerServices(
      profile,
      { ...context, signal: controller.signal },
      f.dependencies
    );
    controller.abort();
    await Promise.resolve();
    expect(f.networkClose).not.toHaveBeenCalled();
    for (const handle of f.handles) expect(handle.close).not.toHaveBeenCalled();
    await expect(lstat(scope.mounts[0]!.source)).resolves.toBeDefined();
    await scope.close();
    expect(f.networkClose).toHaveBeenCalledOnce();
  });

  it("retains bounded private PostgreSQL resource facts and sanitized server errors before removal", async () => {
    const f = fixture();
    const root = await mkdtemp(
      path.join(os.tmpdir(), "koed-service-diagnostics-")
    );
    directories.add(root);
    const commands: string[][] = [];
    const spawn = vi.fn((_binary: string, args: string[]) => {
      commands.push(args);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough()
      });
      queueMicrotask(() => {
        if (args[0] === "inspect")
          child.stdout.write(
            JSON.stringify({
              status: "running",
              running: true,
              oomKilled: false,
              exitCode: 0,
              startedAt: "2026-11-14T00:00:00Z",
              finishedAt: "",
              memoryBytes: 1024 ** 3,
              nanoCpus: 10 ** 9,
              pidsLimit: 128
            })
          );
        else {
          child.stderr.write("ignored source bytes".repeat(10000));
          child.stderr.write(
            "\nLOG: server process (PID 12) was terminated by signal 9: Killed token=do-not-retain https://user:password@example.test/source\nSTATEMENT: SELECT 'private source'\nDETAIL: Failed process was running SELECT secret\nERROR: syntax error at or near 'private source'\nERROR: out of memory\n"
          );
        }
        child.emit("close", 0);
      });
      return child as unknown as ChildProcessWithoutNullStreams;
    });
    f.dependencies.capturePostgresDiagnostics.mockImplementation(
      async (input) => captureContainerPostgresDiagnostics(input, { spawn })
    );
    const handle = await prepareContainerServices(
      profile,
      { ...context, jobDirectory: root },
      f.dependencies
    );
    await handle.close();
    const directory = path.join(root, "private-service-diagnostics");
    const [name] = await readdir(directory);
    const file = path.join(directory, name!);
    const raw = await readFile(file, "utf8");
    const record = JSON.parse(raw) as {
      state: { memoryBytes: number };
      logsTruncated: boolean;
      serverErrorLines: string[];
      classification: string;
    };
    expect((await lstat(directory)).mode & 0o777).toBe(0o700);
    expect((await lstat(file)).mode & 0o777).toBe(0o600);
    expect(record.classification).toBe(
      "private-controller-evidence-not-for-public-export"
    );
    expect(record.state.memoryBytes).toBe(1024 ** 3);
    expect(record.logsTruncated).toBe(true);
    expect(record.serverErrorLines).toHaveLength(2);
    expect(raw).not.toMatch(
      /do-not-retain|user:password|private source|SELECT secret/u
    );
    expect(Buffer.byteLength(raw)).toBeLessThan(68 * 1024);
    expect(commands[1]).toEqual(["logs", "--tail", "200", "1".repeat(64)]);
    expect(commands[0]?.join(" ")).not.toMatch(/Config.Env|\.Config|\.Mounts/u);
    expect(f.handles[0]!.inspect).toHaveBeenCalled();
    expect(
      f.dependencies.capturePostgresDiagnostics.mock.invocationCallOrder[0]
    ).toBeLessThan(vi.mocked(f.handles[0]!.close).mock.invocationCallOrder[0]!);
    expect(JSON.stringify(handle.attestation)).not.toContain(
      "serverErrorLines"
    );
  });

  it("does not run diagnostic commands if owner inspection fails", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "koed-unavailable-diagnostics-")
    );
    directories.add(root);
    const directory = path.join(root, "private");
    const owner = {
      inspect: vi.fn(async () => {
        throw new Error("ownership mismatch");
      })
    } as unknown as ProcessExecutionHandle;
    const spawn = vi.fn();
    await expect(
      captureContainerPostgresDiagnostics(
        {
          owner,
          dockerBinary: context.dockerBinary,
          directory,
          imageId: profile.postgres.image.id
        },
        { spawn }
      )
    ).resolves.toBeUndefined();
    expect(spawn).not.toHaveBeenCalled();
    const [name] = await readdir(directory);
    expect(
      JSON.parse(await readFile(path.join(directory, name!), "utf8"))
    ).toMatchObject({
      availability: "unavailable",
      reason: "owner_or_container_diagnostics_unavailable"
    });
  });

  it("still cleans every service and private scope when diagnostic capture fails", async () => {
    const f = fixture();
    const diagnosticFailure = new Error("private recorder unavailable");
    f.dependencies.capturePostgresDiagnostics.mockRejectedValue(
      diagnosticFailure
    );
    const handle = await prepareContainerServices(
      profile,
      context,
      f.dependencies
    );
    const temporary = handle.mounts[0]!.source;
    await expect(handle.close()).rejects.toMatchObject({
      cause: diagnosticFailure,
      errors: [diagnosticFailure]
    });
    expect(
      f.handles.every(
        (service) => vi.mocked(service.close).mock.calls.length === 1
      )
    ).toBe(true);
    expect(f.networkClose).toHaveBeenCalledOnce();
    await expect(lstat(temporary)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("handles idle PostgreSQL connection errors and preserves the primary probe failure", async () => {
    const primary = new Error("probe connection failure");
    vi.spyOn(Client.prototype, "connect").mockImplementation(function (
      this: Client
    ) {
      this.emit("error", new Error("connection event"));
      throw primary;
    });
    vi.spyOn(Client.prototype, "end").mockRejectedValue(
      new Error("cleanup failure")
    );
    await expect(
      containerServiceProbes.postgres({
        url: "postgresql://localhost/fixture",
        pgvectorVersion: "0.8.7"
      })
    ).rejects.toBe(primary);
  });

  it("admits only an explicit immutable complete service profile", () => {
    expect(containerServiceProfileSchema.parse(profile)).toEqual(profile);
    expect(
      containerServiceProfileSchema.safeParse({
        ...profile,
        environment: { TOKEN: "secret" }
      }).success
    ).toBe(false);
    expect(
      containerServiceProfileSchema.safeParse({
        ...profile,
        postgres: {
          ...profile.postgres,
          image: {
            reference: "pgvector/pgvector:pg17",
            id: profile.postgres.image.id
          }
        }
      }).success
    ).toBe(false);
    expect(
      containerServiceProfileSchema.safeParse({ ...profile, redis: undefined })
        .success
    ).toBe(false);
    expect(
      containerServiceProfileSchema.safeParse({
        ...profile,
        embedding: {
          ...profile.embedding,
          model_artifact_sha256: "0".repeat(64)
        }
      }).success
    ).toBe(false);
  });

  it("provides only an owned egress network when no service profile is selected", async () => {
    const f = fixture();
    const handle = await prepareContainerServices(
      undefined,
      context,
      f.dependencies
    );
    expect(handle.environment).toEqual({});
    expect(handle.mounts).toEqual([]);
    expect(handle.attestation.profileSha256).toBeNull();
    expect(f.dependencies.createBackend).not.toHaveBeenCalled();
    await handle.close();
    await handle.close();
    expect(f.networkClose).toHaveBeenCalledTimes(1);
  });

  it("uses production CPU embedding and authenticated disposable PostgreSQL and Redis", async () => {
    const f = fixture();
    const handle = await prepareContainerServices(
      profile,
      context,
      f.dependencies
    );
    expect(f.options).toHaveLength(3);
    expect(f.dependencies.verifyModel.mock.invocationCallOrder[0]).toBeLessThan(
      f.dependencies.createNetwork.mock.invocationCallOrder[0]!
    );
    for (const options of f.options) {
      expect(options.network).toBe(handle.networkName);
      expect(options.user).toBe(`${process.getuid!()}:${process.getgid!()}`);
      expect(options.labels).toMatchObject({
        "koed.benchmark.run": context.planId,
        "koed.benchmark.job": context.jobId
      });
    }
    expect(f.requests[0]?.env).toMatchObject({
      PGDATA: "/var/lib/postgresql/data/data",
      POSTGRES_DB: "koed_eval_fixture",
      POSTGRES_PASSWORD_FILE: "/services/secrets/postgres-password"
    });
    expect(f.options[0]?.postgresSocketTmpfs).toBe(true);
    expect(f.options[0]?.mounts).toContainEqual(
      expect.objectContaining({
        target: "/var/lib/postgresql/data",
        readOnly: false
      })
    );
    expect(f.options[1]?.mounts).toContainEqual(
      expect.objectContaining({ target: "/data", readOnly: false })
    );
    expect(f.requests[2]?.env).toMatchObject({
      KOED_EMBEDDING_ACCELERATION: "cpu",
      LLAMA_SERVER_BINARY: "/usr/local/bin/llama-server",
      MODEL_ARTIFACT_SHA256: profile.embedding.model_artifact_sha256
    });
    expect(f.requests[2]?.args.join(" ")).toContain(
      "/opt/koed/embedding-service/dist/index.js"
    );
    expect(handle.environment.EMBEDDING_SERVICE_URL).toBe(
      "http://koed-embedding:8000"
    );
    expect(handle.hostEnvironment.EMBEDDING_SERVICE_URL).toBe(
      "http://127.0.0.1:38000"
    );
    expect(new URL(handle.hostEnvironment.DATABASE_URL!).hostname).toBe(
      "127.0.0.1"
    );
    expect(new URL(handle.environment.DATABASE_URL!).hostname).toBe(
      "koed-postgres"
    );
    expect(handle.mounts).toHaveLength(1);
    expect(handle.mounts[0]?.target).toBe("/services/redis");
    const redisConfiguration = f.options[1]!.mounts.find((mount) =>
      mount.target.endsWith("redis.conf")
    )!;
    const config = await readFile(redisConfiguration.source, "utf8");
    expect(config).toContain("port 0\n");
    expect(config).toContain(`requirepass ${handle.redis!.password}`);
    expect((await lstat(redisConfiguration.source)).mode & 0o777).toBe(0o600);
    expect((await lstat(handle.mounts[0]!.source)).mode & 0o777).toBe(0o700);
    const manifest = JSON.stringify(handle.attestation);
    expect(manifest).not.toContain(handle.redis!.password);
    expect(manifest).not.toContain(handle.environment.EMBEDDING_SERVICE_TOKEN);
    expect(JSON.stringify(f.requests)).not.toContain(handle.redis!.password);
    expect(JSON.stringify(f.requests)).not.toContain(
      handle.environment.EMBEDDING_SERVICE_TOKEN
    );
    const socketDirectory = handle.mounts[0]!.source;
    expect((await handle.close()).cleanupConfirmed).toBe(true);
    expect(
      f.handles.every(
        (service) => vi.mocked(service.close).mock.calls.length === 1
      )
    ).toBe(true);
    expect(f.networkClose).toHaveBeenCalledTimes(1);
    await expect(lstat(socketDirectory)).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  it("rejects a model pin mismatch before creating any Docker resources", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "koed-service-model-"));
    directories.add(dir);
    const file = path.join(dir, "model.gguf");
    await writeFile(file, "wrong-model");
    const f = fixture();
    const admission = prepareContainerServices(
      { ...profile, embedding: { ...profile.embedding, model_path: file } },
      context,
      { createNetwork: f.dependencies.createNetwork }
    );
    await expect(admission).rejects.toThrow("MODEL_PIN_MISMATCH");
    await expect(admission).rejects.toMatchObject({ cleanupRequired: false });
    expect(f.dependencies.createNetwork).not.toHaveBeenCalled();
  });

  it("allocates an independent authenticated Redis socket and lifetime for each product trial", async () => {
    const f = fixture();
    const input = { profile, networkName: "koed-owned-network", context };
    const first = await startContainerTrialRedis(input, f.dependencies);
    const second = await startContainerTrialRedis(input, f.dependencies);
    expect(first.socketPath).not.toBe(second.socketPath);
    expect(first.password).not.toBe(second.password);
    expect(new URL(first.url).searchParams.get("path")).toBe(first.socketPath);
    expect(f.dependencies.createNetwork).not.toHaveBeenCalled();
    expect(
      f.options.every((options) => options.publishPorts === undefined)
    ).toBe(true);
    await first.close();
    expect(f.handles[0]!.close).toHaveBeenCalledOnce();
    expect(f.handles[1]!.close).not.toHaveBeenCalled();
    await expect(lstat(first.socketPath)).rejects.toMatchObject({
      code: "ENOENT"
    });
    await second.close();
    expect(f.handles[1]!.close).toHaveBeenCalledOnce();
  });

  it("rejects wildcard publications and redacts startup failures while cleaning resources", async () => {
    const f = fixture();
    const createBackend = f.dependencies.createBackend;
    const wrappedBackend = async (options: DockerProcessExecutionOptions) => {
      const backend = await createBackend(options);
      return {
        spawn(request: ProcessExecutionRequest) {
          const handle = backend.spawn(request);
          vi.mocked(handle.inspect).mockResolvedValue({
            id: "1".repeat(64),
            running: true,
            ports: { "5432/tcp": [{ hostIp: "0.0.0.0", hostPort: 35432 }] }
          });
          return handle;
        }
      };
    };
    const admission = prepareContainerServices(profile, context, {
      ...f.dependencies,
      createBackend: wrappedBackend
    });
    await expect(admission).rejects.toThrow(
      /^CONTAINER_SERVICES_STARTUP_FAILED$/
    );
    await expect(admission).rejects.toBeInstanceOf(
      ContainerServicesAdmissionError
    );
    await expect(admission).rejects.toMatchObject({ cleanupRequired: false });
    expect(f.dependencies.probePostgres).not.toHaveBeenCalled();
    expect(f.handles[0]!.close).toHaveBeenCalledOnce();
    expect(f.networkClose).toHaveBeenCalledOnce();
  });

  it("requires reconciliation when service startup cleanup cannot be confirmed", async () => {
    const f = fixture();
    f.dependencies.probePostgres.mockRejectedValue(
      new ContainerServicesAdmissionError("POSTGRES_VERSION", true)
    );
    f.networkClose.mockRejectedValue(
      new Error("private-token-and-environment-detail")
    );
    const admission = prepareContainerServices(
      profile,
      context,
      f.dependencies
    );
    await expect(admission).rejects.toBeInstanceOf(
      ContainerServicesAdmissionError
    );
    await expect(admission).rejects.toMatchObject({
      cleanupRequired: true,
      code: "CLEANUP_UNCONFIRMED",
      message: "CONTAINER_SERVICES_CLEANUP_UNCONFIRMED"
    });
    expect(f.handles[0]!.close).toHaveBeenCalledOnce();
  });

  it("conservatively requires reconciliation after an unknown network admission failure", async () => {
    const f = fixture();
    f.dependencies.createNetwork.mockRejectedValue(
      new Error("unknown creation outcome")
    );
    await expect(
      prepareContainerServices(undefined, context, f.dependencies)
    ).rejects.toMatchObject({
      cleanupRequired: true,
      code: "NETWORK_ADMISSION_FAILED"
    });
    expect(f.dependencies.createBackend).not.toHaveBeenCalled();
  });

  it("retains the network and private scope when process admission throws before returning a handle", async () => {
    const f = fixture();
    const createBackend = f.dependencies.createBackend;
    const admission = prepareContainerServices(profile, context, {
      ...f.dependencies,
      createBackend: async (options) => {
        await createBackend(options);
        return {
          spawn() {
            throw new Error("unknown created container");
          }
        };
      }
    });
    await expect(admission).rejects.toMatchObject({
      cleanupRequired: true,
      code: "CLEANUP_UNCONFIRMED"
    });
    expect(f.networkClose).not.toHaveBeenCalled();
    const state = f.options[0]!.mounts.find(
      (mount) => mount.target === "/var/lib/postgresql/data"
    )!;
    expect((await lstat(state.source)).isDirectory()).toBe(true);
  });

  it("cleans owned resources on cancellation without starting another service", async () => {
    const f = fixture();
    const controller = new AbortController();
    f.dependencies.probePostgres.mockImplementation(async () => {
      controller.abort();
    });
    await expect(
      prepareContainerServices(
        profile,
        { ...context, signal: controller.signal },
        f.dependencies
      )
    ).rejects.toThrow("STARTUP_FAILED");
    expect(f.handles).toHaveLength(1);
    expect(f.handles[0]!.close).toHaveBeenCalledTimes(1);
    expect(f.networkClose).toHaveBeenCalledTimes(1);
  });

  it("preserves private state and network when container cleanup is unconfirmed", async () => {
    const f = fixture();
    const handle = await prepareContainerServices(
      profile,
      context,
      f.dependencies
    );
    vi.mocked(f.handles[0]!.close).mockRejectedValue(new Error("unavailable"));
    await expect(handle.close()).rejects.toThrow(
      /^CONTAINER_SERVICES_CLEANUP_UNCONFIRMED$/
    );
    expect(f.networkClose).not.toHaveBeenCalled();
    expect((await lstat(handle.mounts[0]!.source)).isDirectory()).toBe(true);
    expect(
      f.handles.every(
        (service) => vi.mocked(service.close).mock.calls.length === 1
      )
    ).toBe(true);
  });

  it("requires authenticated exact CPU production embedding identity", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        status: "ok",
        authRequired: true,
        authValid: true,
        artifactHash: profile.embedding.model_artifact_sha256,
        dimensions: 1024,
        tokenizer: "qwen3-embedding-0.6b-gguf",
        acceleration: "cpu;runtime=llama.cpp;n-gpu-layers=0"
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const input = {
      url: "http://127.0.0.1:38000",
      token: "private-token",
      artifactSha256: profile.embedding.model_artifact_sha256
    };
    await containerServiceProbes.embedding(input);
    expect(fetchMock.mock.calls[0]).toEqual([
      `${input.url}/health`,
      expect.objectContaining({
        headers: { "x-koed-embedding-token": input.token }
      })
    ]);
    fetchMock.mockResolvedValue(
      Response.json({ status: "ok", authRequired: false })
    );
    await expect(containerServiceProbes.embedding(input)).rejects.toThrow(
      "EMBEDDING_IDENTITY"
    );
  });
});
