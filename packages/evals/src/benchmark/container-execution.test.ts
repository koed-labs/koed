import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ControlledProcessLaunchError,
  type DockerProcessExecutionOptions,
  type ProcessExecutionAttestation,
  type ProcessExecutionHandle,
  type ProcessExecutionRequest
} from "@koed-labs/mcp-server/process-execution";
import {
  ContainerServicesAdmissionError,
  type ContainerServicesHandle
} from "./container-services.js";
import { launchContainerJob } from "./container-execution.js";
import { parseContainerRuntimeManifest } from "./runtime-manifest.js";
import { namespaceSandboxProfile } from "./codex-seccomp-profile.js";
import { runtimeFixture } from "./runtime-manifest.test-fixtures.js";
import type { BenchmarkJob } from "./types.js";
import {
  resolveLcmSummaryWorkerConfig,
  resolveMemoryAnswerWorkerConfig
} from "@koed-labs/mcp-server";

const directories: string[] = [];
async function fixture() {
  const parent = path.resolve("scratch");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, "container-execution-"));
  directories.push(directory);
  const jobDirectory = path.join(directory, "job");
  await mkdir(jobDirectory, { mode: 0o700 });
  const authority = path.join(directory, "authority.json");
  await writeFile(authority, "native-private-fixture", { mode: 0o600 });
  const job: BenchmarkJob = {
    id: "fixture",
    suite: "tool-choice",
    mode: "live",
    repeat: 1,
    paid: true,
    model_sessions: 1,
    sessions_by_harness: { codex: 1 },
    exclusive_resources: [],
    evidence: "fixture",
    command: {
      executable: "node",
      args: [
        `${directory}/packages/evals/dist/tool-choice/live-runner.js`,
        "--guidance",
        "tools-only",
        "--out",
        "__BENCHMARK_JOB_DIRECTORY__/native-report.json"
      ],
      cwd: directory
    },
    execution: {
      kind: "docker",
      runtime: parseContainerRuntimeManifest(runtimeFixture()),
      runtime_manifest_sha256: "a".repeat(64),
      auth_grants: { codex: ["fixture-grant"] }
    }
  };
  const authLease = {
    grants: [
      {
        id: "fixture-grant",
        harness: "codex" as const,
        kind: "codex-chatgpt-file" as const,
        path: authority
      }
    ],
    release: vi.fn(async () => {})
  };
  return {
    directory,
    jobDirectory,
    authority,
    job,
    authLease,
    context: { root: directory, planId: "plan", jobDirectory, authLease }
  };
}
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
const attestation = (): ProcessExecutionAttestation => ({
  containerName: "owned-fixture",
  containerId: "f".repeat(64),
  imageId: `sha256:${"b".repeat(64)}`,
  nativeExecutable: "/usr/local/bin/node",
  exitCode: 0,
  cleanupConfirmed: true
});
function serviceScope(): ContainerServicesHandle {
  return {
    networkName: "owned-fixture-network",
    environment: { DATABASE_URL: "postgres://fixture-private@postgres/db" },
    hostEnvironment: {},
    mounts: [],
    attestation: {
      schemaVersion: "koed-benchmark-container-services-attestation-v1",
      profileSha256: null,
      networkName: "owned-fixture-network",
      services: []
    },
    close: vi.fn(async () => ({
      cleanupConfirmed: true as const,
      containers: []
    }))
  };
}
function fakeHandle(): ProcessExecutionHandle {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},20)"], {
    stdio: "pipe"
  });
  const terminal = new Promise<ProcessExecutionAttestation>((resolve) =>
    child.once("close", () => resolve(attestation()))
  );
  return {
    child,
    terminal,
    close: async () => {
      child.kill("SIGTERM");
      return terminal;
    },
    inspect: async () => ({ id: "f".repeat(64), running: true, ports: {} })
  };
}

describe("whole native adapter container execution", () => {
  it("waits for adapter cleanup before closing services on cancellation", async () => {
    const f = await fixture();
    const scope = serviceScope();
    const controller = new AbortController();
    let release!: (value: ProcessExecutionAttestation) => void;
    const terminal = new Promise<ProcessExecutionAttestation>((resolve) => {
      release = resolve;
    });
    const native = fakeHandle();
    await native.terminal;
    const handle = await launchContainerJob(
      f.job,
      { ...f.context, signal: controller.signal },
      {
        prepareServices: async () => scope,
        createBackend: async () => ({
          spawn: () => ({ ...native, terminal, close: () => terminal })
        })
      }
    );
    controller.abort();
    const closing = handle.close();
    await Promise.resolve();
    expect(scope.close).not.toHaveBeenCalled();
    release(attestation());
    await closing;
    expect(scope.close).toHaveBeenCalledOnce();
  });

  it("runs with the private mount owner's non-default Linux identity", async () => {
    const f = await fixture();
    vi.spyOn(process, "getuid").mockReturnValue(1234);
    vi.spyOn(process, "getgid").mockReturnValue(1235);
    const handle = await launchContainerJob(f.job, f.context, {
      prepareServices: async () => serviceScope(),
      createBackend: async (options) => {
        expect(options.user).toBe("1234:1235");
        return { spawn: () => fakeHandle() };
      }
    });
    await handle.terminal;
  });

  it("cleans services without spawning an adapter when cancelled during backend admission", async () => {
    const f = await fixture();
    const scope = serviceScope();
    const controller = new AbortController();
    const spawn = vi.fn(() => fakeHandle());
    await expect(
      launchContainerJob(
        f.job,
        { ...f.context, signal: controller.signal },
        {
          prepareServices: async () => scope,
          createBackend: async () => {
            controller.abort();
            expect(scope.close).not.toHaveBeenCalled();
            return { spawn };
          }
        }
      )
    ).rejects.toMatchObject({ cleanupRequired: false });
    expect(spawn).not.toHaveBeenCalled();
    expect(scope.close).toHaveBeenCalledOnce();
  });

  it("forwards the pinned native sandbox profile to the controlled backend", async () => {
    const f = await fixture();
    const runtime = f.job.execution!.runtime;
    f.job.execution!.runtime = parseContainerRuntimeManifest({
      ...runtime,
      binaries: {
        ...runtime.binaries,
        bwrap: {
          path: "/usr/local/bin/bwrap",
          version: "codex-rust-v0.163.0",
          sha256:
            "77360cb751ccedc5971391444ac86a8a33c15b04d6b4a6fe45f5d25496e62c4c",
          source_commit: "83086188ae0614bd882818ff1aa23f3194962012",
          source_release:
            "https://github.com/openai/codex/releases/download/rust-v0.163.0/bwrap-x86_64-unknown-linux-musl.tar.gz",
          source_archive_sha256:
            "bcc196b1d25dc2c2b912dcedf780b562deb0552f3c50648761ced145c3466a23"
        }
      }
    });
    let options!: DockerProcessExecutionOptions;
    const handle = await launchContainerJob(f.job, f.context, {
      prepareServices: async () => serviceScope(),
      createBackend: async (input) => {
        options = input;
        return { spawn: () => fakeHandle() };
      }
    });
    await handle.terminal;
    expect(options.seccompProfile).toEqual(
      namespaceSandboxProfile(f.job.execution!.runtime)
    );
    expect(options.seccompProfile?.sha256).toBe(
      "369668e80cdfd0e8f6eec15e6a34ec44f04d9775898f6a958b6e6517319a4614"
    );
  });

  it.each(["retrieval-success", "lcm-summary-generation"])(
    "preserves the frozen one-attempt worker budget for %s",
    async (suite) => {
      const f = await fixture();
      f.job.suite = suite;
      const prefix =
        suite === "retrieval-success" ? "MEMORY_ANSWER" : "MEMORY_LCM_SUMMARY";
      f.job.command.env = {
        [`${prefix}_PROVIDER`]: "codex",
        [`${prefix}_MAX_ATTEMPTS`]: "1"
      };
      let environment!: NodeJS.ProcessEnv;
      const handle = await launchContainerJob(f.job, f.context, {
        prepareServices: async () => serviceScope(),
        createBackend: async () => ({
          spawn: (request) => {
            environment = request.env;
            return fakeHandle();
          }
        })
      });
      await handle.terminal;
      const resolveConfig =
        suite === "retrieval-success"
          ? resolveMemoryAnswerWorkerConfig
          : resolveLcmSummaryWorkerConfig;
      expect(resolveConfig(environment).maxAttempts).toBe(1);
    }
  );
  it("uses image-owned code, exact authority mount and allowlisted environment without a host fallback", async () => {
    const f = await fixture();
    const scope = serviceScope();
    vi.stubEnv("OPENAI_API_KEY", "must-not-inherit");
    let options!: DockerProcessExecutionOptions;
    let request!: ProcessExecutionRequest;
    const handle = await launchContainerJob(f.job, f.context, {
      prepareServices: async () => scope,
      createBackend: async (input) => {
        options = input;
        return {
          spawn: (input) => {
            request = input;
            return fakeHandle();
          }
        };
      }
    });
    await handle.terminal;
    expect(request.args).toEqual([
      "/opt/koed/evals/dist/benchmark/container-entrypoint.js",
      "/results/container-invocation.json"
    ]);
    expect(request.env.OPENAI_API_KEY).toBeUndefined();
    expect(request.env.HOME).toBe("/tmp/koed/home");
    expect(options.artifactLabel).toBe("koed.benchmark.artifact-sha256");
    expect(options.mounts).toContainEqual({
      source: f.authority,
      target: "/auth/codex.json",
      readOnly: false
    });
    expect(
      options.mounts.some((mount) => /docker\.sock/.test(mount.source))
    ).toBe(false);
    const invocation = JSON.parse(
      await readFile(
        path.join(f.jobDirectory, "container-invocation.json"),
        "utf8"
      )
    ) as { args: string[] };
    expect(invocation.args.at(-1)).toBe("/results/native-report.json");
    expect(JSON.stringify(invocation)).not.toContain("private");
    expect(scope.close).toHaveBeenCalledOnce();
    expect(f.authLease.release).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "preserves service startup cleanup certainty (%s)",
    async (cleanupRequired) => {
      const f = await fixture();
      await expect(
        launchContainerJob(f.job, f.context, {
          prepareServices: async () => {
            throw new ContainerServicesAdmissionError(
              "FIXTURE",
              cleanupRequired
            );
          },
          createBackend: async () => {
            throw new Error("must not run");
          }
        })
      ).rejects.toMatchObject({ cleanupRequired });
    }
  );
  it.each([true, false])(
    "requires actual created-container cleanup proof on attach failure (%s)",
    async (confirmed) => {
      const f = await fixture();
      const scope = serviceScope();
      const cleanup = confirmed
        ? Promise.resolve(attestation())
        : Promise.reject(new Error("fixture cleanup unknown"));
      const failure = new ControlledProcessLaunchError(
        "f".repeat(64),
        "owned-fixture",
        cleanup
      );
      await expect(
        launchContainerJob(f.job, f.context, {
          prepareServices: async () => scope,
          createBackend: async () => ({
            spawn: () => {
              throw failure;
            }
          })
        })
      ).rejects.toMatchObject({ cleanupRequired: !confirmed });
    }
  );
  it("holds the reconciliation barrier for unknown post-create failure", async () => {
    const f = await fixture();
    await expect(
      launchContainerJob(f.job, f.context, {
        prepareServices: async () => serviceScope(),
        createBackend: async () => ({
          spawn: () => {
            throw new Error("unknown create result");
          }
        })
      })
    ).rejects.toMatchObject({ cleanupRequired: true });
  });
  it("attempts owned service cleanup when job-container cleanup cannot be confirmed", async () => {
    const f = await fixture();
    const scope = serviceScope();
    const handle = await launchContainerJob(f.job, f.context, {
      prepareServices: async () => scope,
      createBackend: async () => ({
        spawn: () => {
          const native = fakeHandle();
          return {
            ...native,
            terminal: native.terminal.then(() => {
              throw new Error("fixture cleanup unknown");
            })
          };
        }
      })
    });
    await expect(handle.terminal).rejects.toThrow("fixture cleanup unknown");
    expect(scope.close).toHaveBeenCalledOnce();
    expect(f.authLease.release).not.toHaveBeenCalled();
  });
  it("stages immutable inputs outside the writable output and removes only owned staging", async () => {
    const f = await fixture();
    const source = path.join(f.directory, "trace.json");
    await writeFile(source, "immutable-fixture");
    const hash = createHash("sha256").update("immutable-fixture").digest("hex");
    f.job.command.args.push("--trace", source);
    f.job.execution!.inputs = [
      {
        host_path: source,
        container_path: `/inputs/${hash}/trace.json`,
        sha256: hash
      }
    ];
    let staged = "";
    const handle = await launchContainerJob(f.job, f.context, {
      prepareServices: async () => serviceScope(),
      createBackend: async (options) => {
        const mount = options.mounts.find((mount) =>
          mount.target.startsWith("/inputs/")
        )!;
        staged = mount.source;
        expect(mount.readOnly).toBe(true);
        expect(staged.startsWith(f.jobDirectory)).toBe(false);
        expect(await readFile(staged, "utf8")).toBe("immutable-fixture");
        return { spawn: () => fakeHandle() };
      }
    });
    await handle.terminal;
    expect(await readFile(source, "utf8")).toBe("immutable-fixture");
    await expect(readFile(staged)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
