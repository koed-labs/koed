import { writeFile, readFile, mkdtemp, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  createDockerProcessExecutionBackend,
  ControlledProcessLaunchError,
  type DockerProcessExecutionOptions,
  type ProcessExecutionBackend,
  type ProcessExecutionHandle,
  type ProcessExecutionAttestation
} from "@koed-labs/mcp-server/process-execution";
import { containerCommand } from "./container-plan.js";
import {
  ContainerServicesAdmissionError,
  prepareContainerServices,
  type ContainerServicesContext,
  type ContainerServicesHandle,
  type ContainerServiceProfile
} from "./container-services.js";
import type { BenchmarkJob } from "./types.js";
import type { BenchmarkAuthLease } from "./auth-descriptor.js";
import { parseBenchmarkClaudeOAuthToken } from "./auth-descriptor.js";
import { parseContainerRuntimeManifest } from "./runtime-manifest.js";
import { namespaceSandboxProfile } from "./codex-seccomp-profile.js";

const pinnedCodexAuthorityWriter =
  "399ff69c431c066e40de318fba45c2b07f45a76b19939d247ee4828fc70c4215";

export interface ContainerExecutionDependencies {
  createBackend(
    options: DockerProcessExecutionOptions
  ): Promise<ProcessExecutionBackend>;
  prepareServices(
    profile: ContainerServiceProfile | undefined,
    context: ContainerServicesContext
  ): Promise<ContainerServicesHandle>;
}
export class ContainerAdmissionError extends Error {
  constructor(
    readonly cleanupRequired: boolean,
    readonly stage:
      | "policy"
      | "inputs"
      | "services"
      | "image"
      | "process" = "policy"
  ) {
    super(`Controlled container ${stage} admission failed; no host fallback`);
  }
}

const adapterEnvironment = new Set([
  "MEMORY_LCM_SUMMARY_PROVIDER",
  "MEMORY_LCM_SUMMARY_AI_CLIENT_INSTANCE",
  "MEMORY_ANSWER_PROVIDER",
  "MEMORY_ANSWER_AI_CLIENT_INSTANCE",
  "MEMORY_ANSWER_MAX_ATTEMPTS",
  "MEMORY_LCM_SUMMARY_MAX_ATTEMPTS"
]);
const serviceEnvironment = new Set([
  "DATABASE_URL",
  "REDIS_URL",
  "EMBEDDING_SERVICE_URL",
  "EMBEDDING_SERVICE_TOKEN",
  "EMBEDDING_MODEL"
]);

export async function launchContainerJob(
  job: BenchmarkJob,
  context: {
    planId: string;
    root: string;
    jobDirectory: string;
    dockerBinary?: string;
    signal?: AbortSignal;
    authLease?: BenchmarkAuthLease;
  },
  injected?: Partial<ContainerExecutionDependencies>
): Promise<ProcessExecutionHandle> {
  if (!job.execution) throw new ContainerAdmissionError(false);
  parseContainerRuntimeManifest(job.execution.runtime);
  const command = containerCommand(job, context.root);
  for (const [key, value] of Object.entries(command.env ?? {}))
    if (
      !adapterEnvironment.has(key) ||
      (key.endsWith("_PROVIDER") && !["codex", "claude"].includes(value)) ||
      (key.endsWith("_AI_CLIENT_INSTANCE") &&
        !["codex.default", "claude.default"].includes(value)) ||
      (key.endsWith("_MAX_ATTEMPTS") &&
        (!/^[1-9][0-9]?$/.test(value) || Number(value) > 25))
    )
      throw new ContainerAdmissionError(false);
  const grants = context.authLease?.grants ?? [];
  if (
    grants.some((grant) => grant.harness === "codex") &&
    job.execution.runtime.binaries.codex.sha256 !== pinnedCodexAuthorityWriter
  )
    throw new ContainerAdmissionError(false);
  for (const [harness, slots] of Object.entries(job.sessions_by_harness ?? {}))
    if (slots > 0 && !grants.some((grant) => grant.harness === harness))
      throw new ContainerAdmissionError(false);
  const dependencies = {
    createBackend: createDockerProcessExecutionBackend,
    prepareServices: prepareContainerServices,
    ...injected
  };
  let services: ContainerServicesHandle | undefined;
  let inputDirectory: string | undefined;
  let tokenDirectory: string | undefined;
  let containerCreationAttempted = false;
  let servicePreparationAttempted = false;
  let stage: "inputs" | "services" | "image" | "process" = "inputs";
  try {
    context.signal?.throwIfAborted();
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (!uid || !gid) throw new Error("Non-root host owner required");
    const inputMounts = [];
    const authorityMounts = [];
    for (const grant of grants) {
      if (grant.harness === "codex")
        authorityMounts.push({
          source: grant.path,
          target: "/auth/codex.json",
          readOnly: false
        });
      else {
        tokenDirectory = await mkdtemp(
          path.join(os.tmpdir(), "koed-benchmark-token-")
        );
        const source = path.join(tokenDirectory, "claude-token");
        const token = parseBenchmarkClaudeOAuthToken(
          await readFile(grant.path, "utf8")
        );
        await writeFile(source, token, { flag: "wx", mode: 0o600 });
        authorityMounts.push({
          source,
          target: "/auth/claude-token",
          readOnly: true
        });
      }
    }
    if (job.execution.inputs?.length) {
      inputDirectory = await mkdtemp(
        path.join(os.tmpdir(), "koed-benchmark-inputs-")
      );
      for (const [index, input] of job.execution.inputs.entries()) {
        const bytes = await readFile(input.host_path);
        if (createHash("sha256").update(bytes).digest("hex") !== input.sha256)
          throw new Error("Container immutable input changed");
        const source = path.join(inputDirectory, String(index));
        await writeFile(source, bytes, { flag: "wx", mode: 0o400 });
        inputMounts.push({
          source,
          target: input.container_path,
          readOnly: true
        });
      }
    }
    stage = "services";
    servicePreparationAttempted = true;
    services = await dependencies.prepareServices(
      job.execution.service_profile,
      {
        planId: context.planId,
        jobId: job.id,
        jobDirectory: context.jobDirectory,
        dockerBinary: context.dockerBinary ?? "/usr/bin/docker",
        signal: context.signal
      }
    );
    context.signal?.throwIfAborted();
    if (
      Object.keys(services.environment).some(
        (key) => !serviceEnvironment.has(key)
      )
    )
      throw new Error("Unexpected service environment key");
    const environment = {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: "/tmp/koed/home",
      USER: "koed",
      LOGNAME: "koed",
      LANG: "C.UTF-8",
      CODEX_HOME: "/tmp/koed/home/.codex",
      CLAUDE_CONFIG_DIR: "/tmp/koed/home/.claude",
      KOED_HOME: "/tmp/koed/state",
      TMPDIR: "/tmp/koed/tmp",
      XDG_CONFIG_HOME: "/tmp/koed/xdg-config",
      XDG_CACHE_HOME: "/tmp/koed/xdg-cache",
      XDG_DATA_HOME: "/tmp/koed/xdg-data",
      MEMORY_CODEX_APP_SERVER_BINARY: job.execution.runtime.binaries.codex.path,
      KOED_CLAUDE_CODE_EXECUTABLE: job.execution.runtime.binaries.claude.path,
      KOED_BENCHMARK_CONTAINER_POLICY: "koed-clean-container-v1",
      KOED_BENCHMARK_CODEX_AUTHORITY: "/auth/codex.json",
      KOED_BENCHMARK_PROGRESS: "1",
      ...command.env,
      ...services.environment
    };
    await writeFile(
      path.join(context.jobDirectory, "container-invocation.json"),
      JSON.stringify({
        schema_version: "koed-benchmark-container-invocation-v1",
        args: command.args,
        auth_harnesses: grants.map((grant) => grant.harness)
      }),
      { flag: "wx", mode: 0o600 }
    );
    stage = "image";
    const backend = await dependencies.createBackend({
      dockerBinary: context.dockerBinary ?? "/usr/bin/docker",
      image: job.execution.runtime.image,
      namePrefix: "koed-benchmark-job",
      labels: {
        "koed.benchmark.run": context.planId,
        "koed.benchmark.job": job.id
      },
      executable: "/usr/local/bin/node",
      cwd: "/opt/koed/evals",
      user: `${uid}:${gid}`,
      cpus: 2,
      memoryBytes: 4 * 1024 * 1024 * 1024,
      pidsLimit: 256,
      network: services.networkName,
      platform: job.execution.runtime.image.platform,
      artifactSha256: job.execution.runtime.source.artifact_sha256,
      artifactLabel: "koed.benchmark.artifact-sha256",
      seccompProfile: namespaceSandboxProfile(job.execution.runtime),
      mounts: [
        { source: context.jobDirectory, target: "/results", readOnly: false },
        ...authorityMounts,
        ...services.mounts,
        ...inputMounts
      ],
      environmentAllowlist: Object.keys(environment)
    });
    context.signal?.throwIfAborted();
    stage = "process";
    containerCreationAttempted = true;
    const handle = backend.spawn({
      executable: "/usr/local/bin/node",
      args: [
        "/opt/koed/evals/dist/benchmark/container-entrypoint.js",
        "/results/container-invocation.json"
      ],
      cwd: "/opt/koed/evals",
      env: environment
    });
    const scope = services;
    let closing: Promise<ProcessExecutionAttestation> | undefined;
    const finish = (native: Promise<ProcessExecutionAttestation>) =>
      (closing ??= (async () => {
        const attestation = await native;
        if (attestation.cleanupConfirmed !== true)
          throw new Error("Native container cleanup is unconfirmed");
        const serviceCleanup = await scope.close();
        if (serviceCleanup.cleanupConfirmed !== true)
          throw new Error("Service container cleanup is unconfirmed");
        if (inputDirectory) await rm(inputDirectory, { recursive: true });
        if (tokenDirectory) await rm(tokenDirectory, { recursive: true });
        await writeFile(
          path.join(context.jobDirectory, "container-attestation.json"),
          JSON.stringify(
            {
              schema_version: "koed-benchmark-container-attestation-v1",
              runtime: attestation,
              service_scope: scope.attestation,
              service_cleanup: serviceCleanup,
              clean_policy: job.execution!.runtime.clean_policy,
              auth_grants: grants.map((grant) => ({
                id: grant.id,
                harness: grant.harness,
                custody: "benchmark-owned"
              }))
            },
            null,
            2
          ) + "\n",
          { flag: "wx", mode: 0o600 }
        );
        return attestation;
      })());
    const terminal = handle.terminal.then(
      (attestation) => finish(Promise.resolve(attestation)),
      async (error: unknown) => {
        try {
          await scope.close();
        } catch {
          /* Preserve the container reconciliation barrier. */
        }
        throw error;
      }
    );
    void terminal.catch(() => undefined);
    return {
      ...handle,
      terminal,
      close: () => {
        const closed = handle.close();
        return finish(closed);
      }
    };
  } catch (error) {
    let processUncertain = containerCreationAttempted;
    if (error instanceof ControlledProcessLaunchError) {
      try {
        await error.cleanup;
        processUncertain = false;
      } catch {
        processUncertain = true;
      }
    }
    const serviceUncertain =
      servicePreparationAttempted &&
      !services &&
      (!(error instanceof ContainerServicesAdmissionError) ||
        error.cleanupRequired);
    if (services) {
      try {
        await services.close();
      } catch {
        throw new ContainerAdmissionError(true, "services");
      }
    }
    if (!processUncertain && !serviceUncertain) {
      if (inputDirectory) await rm(inputDirectory, { recursive: true });
      if (tokenDirectory) await rm(tokenDirectory, { recursive: true });
    }
    throw new ContainerAdmissionError(
      processUncertain || serviceUncertain,
      stage
    );
  }
}
