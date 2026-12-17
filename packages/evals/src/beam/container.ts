import { execFile, spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import {
  CODEX_AUTHORITY_WRITE_THROUGH_BINARY_SHA256,
  createDockerProcessExecutionBackend,
  createLeasedProcessExecutionBackend,
  type DockerProcessExecutionOptions,
  type ProcessExecutionAttestation,
  type ProcessExecutionBackend,
  type ProcessExecutionHandle
} from "@koed-labs/mcp-server/process-execution";
import {
  BenchmarkAuthPool,
  resolveBenchmarkAuthGrants
} from "../benchmark/auth-descriptor.js";
import {
  containerServiceProfileSchema,
  prepareContainerServices,
  type ContainerServiceProfile,
  type ContainerServicesHandle
} from "../benchmark/container-services.js";
import {
  parseContainerRuntimeManifest,
  type ContainerRuntimeManifest
} from "../benchmark/runtime-manifest.js";
import { namespaceSandboxProfile } from "../benchmark/codex-seccomp-profile.js";

const dockerBinary = "/usr/bin/docker";
const controlEnvironment = { PATH: "/usr/bin:/bin" };

export interface BeamContainerOptions {
  directory: string;
  runtimeManifest: ContainerRuntimeManifest;
  serviceProfile: ContainerServiceProfile;
  authDescriptor: string;
  authGrant: string;
  planId: string;
  jobId?: string;
}

export interface BeamContainers {
  services: ContainerServicesHandle;
  backend: ProcessExecutionBackend;
  close(): Promise<unknown>;
  dumpDatabase(databaseUrl: string, file: string): Promise<void>;
  restoreDatabase(databaseUrl: string, file: string): Promise<void>;
}

export interface BeamContainerDependencies {
  prepareServices: typeof prepareContainerServices;
  createBackend(
    options: DockerProcessExecutionOptions
  ): Promise<ProcessExecutionBackend>;
  resolveGrants: typeof resolveBenchmarkAuthGrants;
  createPool(
    grants: Awaited<ReturnType<typeof resolveBenchmarkAuthGrants>>
  ): Pick<BenchmarkAuthPool, "tryAcquire">;
  runDocker(args: string[]): Promise<string>;
  transfer(
    args: string[],
    password: string,
    file: string,
    mode: "dump" | "restore"
  ): Promise<void>;
}

function runDocker(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      dockerBinary,
      args,
      { env: controlEnvironment, timeout: 30_000, maxBuffer: 1024 * 1024 },
      (error, stdout) =>
        error
          ? reject(new Error("BEAM Docker control failed"))
          : resolve(stdout)
    );
  });
}

async function transfer(
  args: string[],
  password: string,
  file: string,
  mode: "dump" | "restore"
): Promise<void> {
  const child = spawn(dockerBinary, args, {
    env: { ...controlEnvironment, PGPASSWORD: password },
    stdio: ["pipe", "pipe", "pipe"],
    shell: false
  });
  // Error text can contain operational connection details; never persist it.
  child.stderr.resume();
  const terminal = new Promise<void>((resolve, reject) => {
    child.once("error", () =>
      reject(new Error("BEAM PostgreSQL transfer failed"))
    );
    child.once("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error("BEAM PostgreSQL transfer failed"))
    );
  });
  try {
    if (mode === "dump") {
      child.stdin.end();
      await Promise.all([
        terminal,
        pipeline(
          child.stdout,
          createWriteStream(file, { flags: "wx", mode: 0o600 })
        )
      ]);
    } else {
      child.stdout.resume();
      await Promise.all([
        terminal,
        pipeline(createReadStream(file), child.stdin)
      ]);
    }
  } catch {
    child.kill("SIGKILL");
    await terminal.catch(() => undefined);
    throw new Error("BEAM PostgreSQL transfer failed; dump may be incomplete");
  }
}

/** All model work remains native Codex work, with no host-execution fallback. */
export async function prepareBeamContainers(
  options: BeamContainerOptions,
  injected: Partial<BeamContainerDependencies> = {}
): Promise<BeamContainers> {
  const jobId = options.jobId ?? "beam";
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(jobId))
    throw new Error("Invalid benchmark container job ID");
  const runtime = parseContainerRuntimeManifest(options.runtimeManifest);
  const profile = containerServiceProfileSchema.parse(options.serviceProfile);
  if (
    !path.isAbsolute(options.directory) ||
    path.normalize(options.directory) !== options.directory ||
    !options.planId ||
    /[\0\r\n]/u.test(options.planId)
  )
    throw new Error("Invalid BEAM container scope");
  if (
    runtime.binaries.codex.sha256 !==
    CODEX_AUTHORITY_WRITE_THROUGH_BINARY_SHA256
  ) {
    throw new Error(
      "BEAM requires the pinned Codex authority write-through binary"
    );
  }
  const dependencies: BeamContainerDependencies = {
    prepareServices: prepareContainerServices,
    createBackend: createDockerProcessExecutionBackend,
    resolveGrants: resolveBenchmarkAuthGrants,
    createPool: (grants) => new BenchmarkAuthPool(grants),
    runDocker,
    transfer,
    ...injected
  };
  const grants = await dependencies.resolveGrants(options.authDescriptor, {
    codex: [options.authGrant]
  });
  if (
    grants.length !== 1 ||
    grants[0]!.harness !== "codex" ||
    grants[0]!.kind !== "codex-chatgpt-file"
  ) {
    throw new Error("BEAM requires one dedicated Codex authority");
  }
  const pool = dependencies.createPool(grants);
  await mkdir(options.directory, { recursive: true, mode: 0o700 });
  const roleStateRoot = await mkdtemp(
    path.join(options.directory, "native-roles-")
  );
  let services: ContainerServicesHandle | undefined;
  try {
    services = await dependencies.prepareServices(profile, {
      planId: options.planId,
      jobId,
      jobDirectory: options.directory,
      dockerBinary
    });
    const scope = services;
    const handles = new Set<ProcessExecutionHandle>();
    const attestations = new Map<string, ProcessExecutionAttestation>();
    const releases = new Set<() => Promise<void>>();
    let closing: Promise<unknown> | undefined;
    let stopped = false;
    let uncertain = false;
    const environment = {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: "/role/home",
      CODEX_HOME: "/role/codex",
      TMPDIR: "/role/tmp",
      LANG: "C.UTF-8"
    };
    const native = await dependencies.createBackend({
      dockerBinary,
      image: runtime.image,
      platform: runtime.image.platform,
      artifactSha256: runtime.source.artifact_sha256,
      artifactLabel: "koed.benchmark.artifact-sha256",
      seccompProfile: namespaceSandboxProfile(runtime),
      codexAuthorityFile: grants[0]!.path,
      roleStateRoot,
      namePrefix: `koed-${jobId}-native`,
      labels: {
        "koed.benchmark.run": options.planId,
        "koed.benchmark.job": jobId
      },
      executable: runtime.binaries.codex.path,
      nativeBinarySha256: runtime.binaries.codex.sha256,
      binaryLabel: "koed.benchmark.binary-sha256.codex",
      cwd: "/role/work",
      user: `${process.getuid?.()}:${process.getgid?.()}`,
      cpus: 2,
      memoryBytes: 4 * 1024 ** 3,
      pidsLimit: 256,
      network: scope.networkName,
      mounts: [],
      isolationEnvironment: environment,
      environmentAllowlist: Object.keys(environment)
    });
    const tracked: ProcessExecutionBackend = {
      isolation: native.isolation,
      spawn(request) {
        if (stopped) throw new Error("BEAM container runtime is closed");
        let handle: ProcessExecutionHandle;
        try {
          handle = native.spawn(request);
        } catch (error) {
          uncertain = true;
          throw error;
        }
        handles.add(handle);
        void handle.terminal.then(
          (attestation) => {
            if (attestation.cleanupConfirmed !== true) uncertain = true;
            attestations.set(attestation.containerId, attestation);
          },
          () => {
            uncertain = true;
          }
        );
        return handle;
      }
    };
    const leased = createLeasedProcessExecutionBackend(tracked, async () => {
      if (stopped) throw new Error("BEAM container runtime is closed");
      const lease = await pool.tryAcquire(
        { codex: 1 },
        { planId: options.planId, jobId }
      );
      if (!lease) throw new Error("Dedicated BEAM Codex authority is busy");
      return lease;
    });
    const backend: ProcessExecutionBackend = {
      isolation: leased.isolation,
      spawn: (request) => leased.spawn(request),
      async acquire() {
        const release = await leased.acquire!();
        if (stopped) {
          await release();
          throw new Error("BEAM container runtime is closed");
        }
        const trackedRelease = async () => {
          try {
            await release();
            releases.delete(trackedRelease);
          } catch (error) {
            uncertain = true;
            throw error;
          }
        };
        releases.add(trackedRelease);
        return trackedRelease;
      }
    };
    async function databaseTransfer(
      databaseUrl: string,
      file: string,
      mode: "dump" | "restore"
    ): Promise<void> {
      if (stopped) throw new Error("BEAM container runtime is closed");
      const supplied = new URL(databaseUrl);
      const endpoints = [
        scope.environment.DATABASE_URL,
        scope.hostEnvironment.DATABASE_URL
      ].filter((value): value is string => Boolean(value));
      if (
        !["postgres:", "postgresql:"].includes(supplied.protocol) ||
        !endpoints.some((endpoint) => {
          const expected = new URL(endpoint);
          return (
            supplied.hostname === expected.hostname &&
            supplied.port === expected.port &&
            supplied.username === expected.username &&
            supplied.password === expected.password
          );
        })
      )
        throw new Error(
          "BEAM database authority does not belong to this service scope"
        );
      const database = decodeURIComponent(supplied.pathname.slice(1));
      if (!/^[a-zA-Z0-9_]+$/u.test(database))
        throw new Error("Invalid BEAM database name");
      const ids = (
        await dependencies.runDocker([
          "ps",
          "--quiet",
          "--no-trunc",
          "--filter",
          `label=koed.benchmark.run=${options.planId}`,
          "--filter",
          `label=koed.benchmark.job=${jobId}`,
          "--filter",
          "label=koed.benchmark.service=postgres"
        ])
      )
        .trim()
        .split(/\s+/u)
        .filter(Boolean);
      if (ids.length !== 1 || !/^[a-f0-9]{64}$/u.test(ids[0]!))
        throw new Error("BEAM PostgreSQL ownership is ambiguous");
      const inspected: unknown = JSON.parse(
        await dependencies.runDocker(["inspect", ids[0]!])
      );
      if (!Array.isArray(inspected) || inspected.length !== 1)
        throw new Error("Invalid BEAM PostgreSQL inspection");
      const item = inspected[0] as {
        Id?: string;
        Name?: string;
        Image?: string;
        State?: { Running?: boolean };
        Config?: { Labels?: Record<string, string> };
        NetworkSettings?: { Networks?: Record<string, unknown> };
      };
      const labels = item.Config?.Labels;
      if (
        item.Id !== ids[0] ||
        item.Name?.toLowerCase().includes("opensprite") ||
        !item.State?.Running ||
        item.Image !== profile.postgres.image.id ||
        labels?.["koed.benchmark.run"] !== options.planId ||
        labels["koed.benchmark.job"] !== jobId ||
        labels["koed.benchmark.service"] !== "postgres" ||
        !Object.hasOwn(item.NetworkSettings?.Networks ?? {}, scope.networkName)
      ) {
        throw new Error("BEAM PostgreSQL ownership verification failed");
      }
      const args = [
        "exec",
        "--interactive",
        "--env",
        "PGPASSWORD",
        ids[0]!,
        mode === "dump" ? "pg_dump" : "pg_restore",
        "--host",
        "127.0.0.1",
        "--username",
        decodeURIComponent(supplied.username),
        "--dbname",
        database,
        "--no-owner",
        "--no-acl",
        ...(mode === "dump"
          ? ["--format=custom"]
          : ["--clean", "--if-exists", "--exit-on-error"])
      ];
      await dependencies.transfer(
        args,
        decodeURIComponent(supplied.password),
        file,
        mode
      );
    }
    return {
      services: scope,
      backend,
      dumpDatabase: (databaseUrl, file) =>
        databaseTransfer(databaseUrl, file, "dump"),
      restoreDatabase: (databaseUrl, file) =>
        databaseTransfer(databaseUrl, file, "restore"),
      close() {
        stopped = true;
        return (closing ??= (async () => {
          const results = await Promise.allSettled(
            [...handles].map((handle) => handle.close())
          );
          for (const result of results) {
            if (result.status === "fulfilled")
              attestations.set(result.value.containerId, result.value);
          }
          if (
            results.some(
              (result) =>
                result.status === "rejected" ||
                result.value.cleanupConfirmed !== true
            )
          )
            uncertain = true;
          let serviceCleanup:
            | Awaited<ReturnType<ContainerServicesHandle["close"]>>
            | undefined;
          if (!uncertain) {
            try {
              serviceCleanup = await scope.close();
              if (serviceCleanup.cleanupConfirmed !== true) uncertain = true;
              if (!uncertain)
                await Promise.all([...releases].map((release) => release()));
            } catch {
              uncertain = true;
            }
          }
          const proof = {
            schemaVersion: "koed-beam-container-cleanup-v1",
            cleanupConfirmed: !uncertain,
            native: [...attestations.values()],
            serviceScope: scope.attestation,
            serviceCleanup
          };
          await writeFile(
            path.join(options.directory, "container-attestation.json"),
            JSON.stringify(proof, null, 2) + "\n",
            { flag: "wx", mode: 0o600 }
          );
          if (uncertain)
            throw new Error(
              "BEAM cleanup unconfirmed; authority reconciliation required"
            );
          await rm(roleStateRoot, { recursive: true });
          return proof;
        })());
      }
    };
  } catch (error) {
    if (services) await services.close();
    await rm(roleStateRoot, { recursive: true });
    throw error;
  }
}
