import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  createDockerProcessExecutionBackend,
  createOwnedDockerNetwork,
  createPersistentContainerExecution,
  benchmarkNativeProcessEnvironment,
  createLeasedProcessExecutionBackend,
  withProcessExecutionLease,
  ControlledProcessLaunchError,
  currentProcessExecutionBackend,
  withProcessExecutionBackend,
  type DockerProcessExecutionOptions
} from "../src/process-execution.js";

const image = `sha256:${"a".repeat(64)}`;
type FixtureChild = ChildProcessWithoutNullStreams & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
};

const id = "b".repeat(64);
const labels = { "koed.benchmark.run": "unit-test" };
const options: DockerProcessExecutionOptions = {
  dockerBinary: "/usr/bin/docker",
  image: { reference: image, id: image },
  namePrefix: "koed-test",
  labels,
  executable: "/usr/local/bin/codex",
  nativeBinarySha256: "c".repeat(64),
  binaryLabel: "koed.benchmark.binary-sha256.codex",
  cwd: "/work",
  user: "1000:1000",
  cpus: 2,
  memoryBytes: 1024 * 1024,
  pidsLimit: 64,
  network: "none",
  mounts: [],
  environmentAllowlist: ["CODEX_HOME"]
};
const fixture = () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => {
      child.emit("close", null);
      return true;
    })
  }) as unknown as FixtureChild;
  const run = vi.fn(async (args: readonly string[]) => {
    if (args[0] === "image")
      return JSON.stringify([
        {
          Id: image,
          Config: {
            Labels: { [options.binaryLabel!]: options.nativeBinarySha256 }
          }
        }
      ]);
    if (args[0] === "inspect")
      return JSON.stringify([
        {
          Id: id,
          Image: image,
          Config: { Labels: labels },
          State: { Running: true },
          NetworkSettings: {
            Ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "19432" }] }
          }
        }
      ]);
    return "";
  });
  const create = vi.fn<
    (args: readonly string[], env: NodeJS.ProcessEnv) => string
  >(() => id);
  let markAttached: () => void = () => undefined;
  const attached = new Promise<void>((resolve) => {
    markAttached = resolve;
  });
  const attach = vi.fn<
    (args: readonly string[]) => ChildProcessWithoutNullStreams
  >(() => {
    markAttached();
    return child;
  });
  return { child, run, create, attach, attached };
};
const request = {
  executable: options.executable,
  args: ["app-server", "--listen", "stdio://"],
  cwd: options.cwd,
  env: { CODEX_HOME: "/state/codex" }
};
const seccompBytes = JSON.stringify({
  defaultAction: "SCMP_ACT_ERRNO",
  defaultErrnoRet: 1,
  syscalls: [{ names: ["read", "write"], action: "SCMP_ACT_ALLOW" }]
});
const digest = (bytes: string) =>
  createHash("sha256").update(bytes).digest("hex");
const withSeccomp = async (
  operation: (input: {
    root: string;
    profile: { path: string; sha256: string };
  }) => Promise<void>
) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-seccomp-test-"));
  const file = path.join(root, "profile.json");
  fs.writeFileSync(file, seccompBytes, { mode: 0o600 });
  try {
    await operation({
      root,
      profile: { path: file, sha256: digest(seccompBytes) }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
const stagedSeccompPath = (args: readonly string[]) => {
  const value = args.find((value) => value.startsWith("seccomp="));
  if (!value) throw new Error("Expected staged seccomp security option");
  return value.slice("seccomp=".length);
};

describe("controlled process execution", () => {
  it("loads an exact privately staged seccomp copy while retaining the outer policy and inspection metadata", async () => {
    await withSeccomp(async ({ profile }) => {
      const f = fixture();
      let staged = "";
      f.create.mockImplementation((args) => {
        staged = stagedSeccompPath(args);
        expect(staged).not.toBe(profile.path);
        expect(fs.readFileSync(staged, "utf8")).toBe(seccompBytes);
        expect(fs.statSync(staged).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(staged)).mode & 0o777).toBe(0o700);
        fs.writeFileSync(profile.path, "changed after staging");
        return id;
      });
      const originalRun = f.run.getMockImplementation()!;
      f.run.mockImplementation(async (args) => {
        const response = await originalRun(args);
        if (args[0] !== "inspect") return response;
        const state = JSON.parse(response) as {
          HostConfig?: { SecurityOpt: string[] };
        }[];
        state[0]!.HostConfig = {
          SecurityOpt: ["no-new-privileges", `seccomp=${staged}`]
        };
        return JSON.stringify(state);
      });
      const backend = await createDockerProcessExecutionBackend(
        { ...options, seccompProfile: profile },
        f
      );
      const handle = backend.spawn(request);
      const args = f.create.mock.calls[0]![0];
      expect(args).toEqual(
        expect.arrayContaining([
          "--read-only",
          "--cap-drop",
          "ALL",
          "--user",
          "1000:1000",
          "--network",
          "none",
          "--security-opt",
          "no-new-privileges"
        ])
      );
      expect(args.filter((value) => value.startsWith("seccomp="))).toEqual([
        `seccomp=${staged}`
      ]);
      expect(args).not.toContain("--mount");
      f.child.emit("close", 0);
      expect(await handle.terminal).toMatchObject({
        seccompProfileSha256: profile.sha256,
        seccompSecurityOptions: ["no-new-privileges", `seccomp=${staged}`],
        cleanupConfirmed: true
      });
      expect(fs.existsSync(path.dirname(staged))).toBe(false);
    });
  });
  it("rejects changed, symlinked, oversized and non-default-deny seccomp inputs before creation", async () => {
    await withSeccomp(async ({ root, profile }) => {
      const indirect = path.join(root, "indirect.json");
      fs.symlinkSync(profile.path, indirect);
      const directoryLink = path.join(root, "indirect-directory");
      fs.symlinkSync(root, directoryLink);
      for (const candidate of [
        { ...profile, sha256: "a".repeat(64) },
        { ...profile, path: indirect },
        { ...profile, path: path.join(directoryLink, "profile.json") }
      ]) {
        const f = fixture();
        await expect(
          createDockerProcessExecutionBackend(
            { ...options, seccompProfile: candidate },
            f
          )
        ).rejects.toThrow("seccomp profile");
        expect(f.create).not.toHaveBeenCalled();
      }
      for (const bytes of [
        "unconfined",
        JSON.stringify({ defaultAction: "SCMP_ACT_ALLOW", syscalls: [] }),
        JSON.stringify({
          defaultAction: "SCMP_ACT_ERRNO",
          syscalls: [{ names: ["read"], action: "SCMP_ACT_NOTIFY" }]
        }),
        " ".repeat(256 * 1024 + 1)
      ]) {
        fs.writeFileSync(profile.path, bytes);
        const f = fixture();
        await expect(
          createDockerProcessExecutionBackend(
            {
              ...options,
              seccompProfile: { ...profile, sha256: digest(bytes) }
            },
            f
          )
        ).rejects.toThrow("seccomp profile");
        expect(f.create).not.toHaveBeenCalled();
      }
    });
  });
  it("rechecks seccomp integrity at spawn before creating any container", async () => {
    await withSeccomp(async ({ profile }) => {
      const f = fixture();
      const backend = await createDockerProcessExecutionBackend(
        { ...options, seccompProfile: profile },
        f
      );
      fs.writeFileSync(profile.path, "changed before staging");
      expect(() => backend.spawn(request)).toThrow("seccomp profile");
      expect(f.create).not.toHaveBeenCalled();
    });
  });
  it("removes a partially staged seccomp copy when setup fails before Docker creation", async () => {
    await withSeccomp(async ({ profile }) => {
      const f = fixture();
      const backend = await createDockerProcessExecutionBackend(
        { ...options, seccompProfile: profile },
        f
      );
      let staged = "";
      const write = vi
        .spyOn(fs, "writeFileSync")
        .mockImplementationOnce((file) => {
          staged = String(file);
          throw new Error("synthetic staging failure");
        });
      try {
        expect(() => backend.spawn(request)).toThrow(
          "synthetic staging failure"
        );
        expect(f.create).not.toHaveBeenCalled();
        expect(staged).not.toBe("");
        expect(fs.existsSync(path.dirname(staged))).toBe(false);
      } finally {
        write.mockRestore();
      }
    });
  });
  it.each(["create", "invalid-id", "attach", "cleanup"])(
    "cleans staged seccomp bytes after %s failure without masking container reconciliation",
    async (stage) => {
      await withSeccomp(async ({ profile }) => {
        const f = fixture();
        let staged = "";
        f.create.mockImplementation((args) => {
          staged = stagedSeccompPath(args);
          if (stage === "create") throw new Error("synthetic create failure");
          return stage === "invalid-id" ? "invalid" : id;
        });
        if (stage === "attach")
          f.attach.mockImplementation(() => {
            throw new Error("synthetic attach failure");
          });
        if (stage === "cleanup") {
          const originalRun = f.run.getMockImplementation()!;
          f.run.mockImplementation(async (args) => {
            if (args[0] === "inspect")
              return JSON.stringify([
                { Id: id, Image: "wrong", Config: { Labels: labels } }
              ]);
            return originalRun(args);
          });
        }
        const backend = await createDockerProcessExecutionBackend(
          { ...options, seccompProfile: profile },
          f
        );
        try {
          const handle = backend.spawn(request);
          f.child.emit("close", 1);
          await expect(handle.terminal).rejects.toThrow("cleanup ownership");
        } catch (error) {
          expect(error).toBeInstanceOf(ControlledProcessLaunchError);
          const cleanup = (error as ControlledProcessLaunchError).cleanup;
          if (stage === "attach")
            await expect(cleanup).resolves.toMatchObject({
              cleanupConfirmed: true
            });
          else await expect(cleanup).rejects.toThrow("reconciliation");
        }
        expect(staged).not.toBe("");
        expect(fs.existsSync(path.dirname(staged))).toBe(false);
      });
    }
  );
  it("exposes awaited exact cleanup proof when attaching a created container fails", async () => {
    const f = fixture();
    f.attach.mockImplementation(() => {
      throw new Error("synthetic attach failure");
    });
    const backend = await createDockerProcessExecutionBackend(options, f);
    let failure: unknown;
    try {
      backend.spawn(request);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ControlledProcessLaunchError);
    expect(
      await (failure as ControlledProcessLaunchError).cleanup
    ).toMatchObject({ containerId: id, cleanupConfirmed: true });
  });
  it("leases each authority until native termination and exact cleanup", async () => {
    const f = fixture();
    const release = vi.fn(async () => undefined);
    const acquire = vi.fn(async () => ({ release }));
    const backend = createLeasedProcessExecutionBackend(
      await createDockerProcessExecutionBackend(options, f),
      acquire
    );
    expect(() => backend.spawn(request)).toThrow("authority admission");
    await withProcessExecutionLease(async () => {
      const handle = backend.spawn(request);
      expect(release).not.toHaveBeenCalled();
      expect(() => backend.spawn(request)).toThrow("authority admission");
      await handle.close();
    }, backend);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });
  it("admits a retry in the same authority lease only after confirmed cleanup", async () => {
    const f = fixture();
    const release = vi.fn(async () => undefined);
    const acquire = vi.fn(async () => ({ release }));
    const backend = createLeasedProcessExecutionBackend(
      await createDockerProcessExecutionBackend(options, f),
      acquire
    );
    await withProcessExecutionLease(async () => {
      const first = backend.spawn(request);
      expect(() => backend.spawn(request)).toThrow("authority admission");
      await first.close();
      const retry = backend.spawn(request);
      expect(release).not.toHaveBeenCalled();
      await retry.close();
    }, backend);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("rejects retry and retains custody when cleanup is uncertain", async () => {
    const f = fixture();
    const release = vi.fn(async () => undefined);
    const backend = createLeasedProcessExecutionBackend(
      await createDockerProcessExecutionBackend(options, f),
      async () => ({ release })
    );
    const endLease = await backend.acquire!();
    const handle = backend.spawn(request);
    const originalRun = f.run.getMockImplementation()!;
    f.run.mockImplementation(async (args) => {
      if (args[0] === "inspect") throw new Error("cleanup unavailable");
      return originalRun(args);
    });
    await expect(handle.close()).rejects.toThrow();
    expect(() => backend.spawn(request)).toThrow("authority admission");
    await expect(endLease()).rejects.toThrow();
    expect(release).not.toHaveBeenCalled();
  });

  it("preserves native defaults and filters controlled native model environments", () => {
    const environment = {
      HOME: "/private/home",
      CODEX_HOME: "/private/codex",
      DATABASE_URL: "private",
      EMBEDDING_SERVICE_TOKEN: "private",
      OPENAI_API_KEY: "private",
      DOCKER_HOST: "private"
    };
    expect(benchmarkNativeProcessEnvironment(environment, undefined)).toBe(
      environment
    );
    expect(
      benchmarkNativeProcessEnvironment(environment, "koed-clean-container-v1")
    ).toEqual({ HOME: "/private/home", CODEX_HOME: "/private/codex" });
  });

  it("reuses one network-none container for measured subprocesses", async () => {
    const f = fixture();
    const attached: ChildProcessWithoutNullStreams[] = [];
    f.attach.mockImplementation((args) => {
      const child = fixture().child;
      attached.push(child);
      if (args[0] === "start")
        queueMicrotask(() => {
          child.stdout.write("KOED_TOKENIZER_CONTAINER_READY\n");
        });
      return child;
    });
    const execution = await createPersistentContainerExecution(options, f);
    const first = execution.spawn(request);
    first.child.emit("close", 0);
    await first.terminal;
    const second = execution.spawn(request);
    second.child.emit("close", 0);
    await second.terminal;
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.attach.mock.calls[1]?.[0]).toEqual(
      expect.arrayContaining(["exec", "--interactive", id, options.executable])
    );
    await execution.close();
    expect(f.run.mock.calls.filter(([args]) => args[0] === "rm")).toHaveLength(
      1
    );
    expect(attached).toHaveLength(3);
  });

  it("waits for complete delayed idle readiness before inspecting the owned container", async () => {
    const f = fixture();
    const starting = createPersistentContainerExecution(options, f);
    await f.attached;
    expect(
      f.run.mock.calls.filter(([args]) => args[0] === "inspect")
    ).toHaveLength(0);
    f.child.stdout.write("KOED_TOKENIZER_");
    await Promise.resolve();
    expect(
      f.run.mock.calls.filter(([args]) => args[0] === "inspect")
    ).toHaveLength(0);
    f.child.stdout.write("CONTAINER_READY\n");
    const execution = await starting;
    expect(
      f.run.mock.calls.filter(([args]) => args[0] === "inspect")
    ).toHaveLength(1);
    await execution.close();
    expect(f.child.stdout.listenerCount("data")).toBe(0);
  });

  it("rejects termination before readiness and awaits exact owned cleanup", async () => {
    const f = fixture();
    const proof = vi.fn();
    const starting = createPersistentContainerExecution(
      { ...options, onAttestation: proof },
      f
    );
    await f.attached;
    f.child.emit("close", 12);
    await expect(starting).rejects.toThrow("exited before readiness");
    expect(f.run.mock.calls.filter(([args]) => args[0] === "rm")).toHaveLength(
      1
    );
    expect(proof).toHaveBeenCalledWith(
      expect.objectContaining({
        nativeExecutable: options.executable,
        cleanupConfirmed: true
      })
    );
    expect(f.child.stdout.listenerCount("data")).toBe(0);
  });

  it("rejects an owner that is no longer running after its readiness marker", async () => {
    const f = fixture();
    const run = f.run.getMockImplementation()!;
    f.run.mockImplementation(async (args) => {
      const result = await run(args);
      if (args[0] !== "inspect") return result;
      const states = JSON.parse(result) as { State: { Running: boolean } }[];
      states[0]!.State.Running = false;
      return JSON.stringify(states);
    });
    const starting = createPersistentContainerExecution(options, f);
    await f.attached;
    f.child.stdout.write("KOED_TOKENIZER_CONTAINER_READY\n");
    await expect(starting).rejects.toThrow("persistent tokenizer startup");
    expect(f.run.mock.calls.filter(([args]) => args[0] === "rm")).toHaveLength(
      1
    );
  });

  it("bounds silent startup and cleans the owner before returning a timeout", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const starting = createPersistentContainerExecution(options, f);
      const rejected = expect(starting).rejects.toThrow("readiness timeout");
      await f.attached;
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      expect(
        f.run.mock.calls.filter(([args]) => args[0] === "rm")
      ).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(f.child.stdout.listenerCount("data")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains awaited reconciliation proof when startup cleanup fails", async () => {
    const f = fixture();
    const run = f.run.getMockImplementation()!;
    f.run.mockImplementation(async (args) => {
      if (args[0] === "rm") throw new Error("synthetic cleanup failure");
      return run(args);
    });
    const starting = createPersistentContainerExecution(options, f);
    const rejected = starting.catch((error: unknown) => error);
    await f.attached;
    f.child.emit("close", 1);
    const error = await rejected;
    expect(error).toBeInstanceOf(ControlledProcessLaunchError);
    if (!(error instanceof ControlledProcessLaunchError))
      throw new Error("Expected cleanup proof");
    await expect(error.cleanup).rejects.toThrow("synthetic cleanup failure");
    expect(f.run.mock.calls.filter(([args]) => args[0] === "rm")).toHaveLength(
      1
    );
  });
  it("preserves stdio and attests exact container cleanup", async () => {
    const f = fixture();
    const backend = await createDockerProcessExecutionBackend(options, f);
    const handle = backend.spawn(request);
    expect(handle.child).toBe(f.child);
    expect(f.create.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--read-only",
        "--env",
        "CODEX_HOME",
        "--entrypoint",
        options.executable
      ])
    );
    expect(f.create.mock.calls[0]?.[0]).not.toContain("/state/codex");
    expect(f.create.mock.calls[0]?.[1]).toEqual(request.env);
    expect(await handle.inspect()).toEqual({
      id,
      running: true,
      ports: { "5432/tcp": [{ hostIp: "127.0.0.1", hostPort: 19432 }] }
    });
    f.child.emit("close", 0);
    expect(await handle.terminal).toMatchObject({
      containerId: id,
      imageId: image,
      nativeExecutable: options.executable,
      nativeBinarySha256: options.nativeBinarySha256,
      exitCode: 0,
      cleanupConfirmed: true
    });
    expect(f.run.mock.calls.filter(([args]) => args[0] === "rm")).toHaveLength(
      1
    );
  });

  it("cancels and cleans the known ID even when attach is still running", async () => {
    const f = fixture();
    const handle = (
      await createDockerProcessExecutionBackend(options, f)
    ).spawn(request);
    const proof = await handle.close();
    expect(proof.cleanupConfirmed).toBe(true);
    await handle.terminal;
    await handle.close();
    expect(f.run.mock.calls.filter(([args]) => args[0] === "rm")).toHaveLength(
      1
    );
  });

  it("rejects unexpected images and binary identities before creation", async () => {
    const f = fixture();
    await expect(
      createDockerProcessExecutionBackend(
        { ...options, nativeBinarySha256: "d".repeat(64) },
        f
      )
    ).rejects.toThrow("image attestation");
    expect(f.create).not.toHaveBeenCalled();
  });

  it.each([
    { ...options, network: "host" },
    {
      ...options,
      mounts: [
        { source: "/var/run/docker.sock", target: "/socket", readOnly: true }
      ]
    },
    {
      ...options,
      mounts: [
        { source: "/home/operator", target: "/home/operator", readOnly: true }
      ]
    }
  ])("rejects unsafe execution policy", async (policy) => {
    await expect(
      createDockerProcessExecutionBackend(policy, fixture())
    ).rejects.toThrow();
  });

  it("requires explicit cwd and environment admission", async () => {
    const backend = await createDockerProcessExecutionBackend(
      options,
      fixture()
    );
    expect(() =>
      backend.spawn({ ...request, cwd: "/host/repository" })
    ).toThrow("request policy");
    expect(() =>
      backend.spawn({ ...request, env: { OPENAI_API_KEY: "not-admitted" } })
    ).toThrow("environment admission");
  });

  it("fails closed on unconfirmed removal", async () => {
    const f = fixture();
    f.run.mockImplementation(async (args) => {
      if (args[0] === "image")
        return JSON.stringify([
          {
            Id: image,
            Config: {
              Labels: { [options.binaryLabel!]: options.nativeBinarySha256 }
            }
          }
        ]);
      if (args[0] === "inspect")
        return JSON.stringify([
          { Id: id, Image: image, Config: { Labels: labels } }
        ]);
      return args[0] === "ps" ? id : "";
    });
    const handle = (
      await createDockerProcessExecutionBackend(options, f)
    ).spawn(request);
    f.child.emit("close", 1);
    await expect(handle.terminal).rejects.toThrow("cleanup confirmation");
  });

  it("scopes optional execution to its async caller", async () => {
    const backend = await createDockerProcessExecutionBackend(
      options,
      fixture()
    );
    await withProcessExecutionBackend(backend, async () => {
      await Promise.resolve();
      expect(currentProcessExecutionBackend()).toBe(backend);
    });
    expect(currentProcessExecutionBackend()).toBeUndefined();
  });

  it("removes only an empty owned network with exact identity", async () => {
    const run = vi.fn(async (args: readonly string[]) => {
      if (args[1] === "create") return id;
      if (args[1] === "inspect")
        return JSON.stringify([{ Id: id, Labels: labels, Containers: {} }]);
      return "";
    });
    const network = await createOwnedDockerNetwork(
      { dockerBinary: options.dockerBinary, namePrefix: "koed-test", labels },
      { run }
    );
    await network.close();
    await network.close();
    expect(run.mock.calls.filter(([args]) => args[1] === "rm")).toHaveLength(1);
  });
});
