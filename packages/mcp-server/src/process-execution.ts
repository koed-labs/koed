import { AsyncLocalStorage } from "node:async_hooks";
import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams
} from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CODEX_AUTHORITY_WRITE_THROUGH_BINARY_SHA256 } from "./codex-auth-authority.js";
export { CODEX_AUTHORITY_WRITE_THROUGH_BINARY_SHA256 } from "./codex-auth-authority.js";

export interface ProcessExecutionRequest {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface ProcessExecutionAttestation {
  containerName: string;
  containerId: string;
  imageId: string;
  nativeExecutable: string;
  nativeBinarySha256?: string;
  seccompProfileSha256?: string;
  /** Docker inspection metadata, not independent proof of kernel enforcement. */
  seccompSecurityOptions?: readonly string[];
  exitCode: number | null;
  cleanupConfirmed: true;
}

export class ControlledProcessLaunchError extends Error {
  constructor(
    readonly containerId: string,
    readonly containerName: string,
    readonly cleanup: Promise<ProcessExecutionAttestation>
  ) {
    super("Controlled container launch requires cleanup reconciliation");
    this.name = "ControlledProcessLaunchError";
    void cleanup.catch(() => undefined);
  }
}

export interface ProcessExecutionHandle {
  child: ChildProcessWithoutNullStreams;
  terminal: Promise<ProcessExecutionAttestation>;
  close(): Promise<ProcessExecutionAttestation>;
  inspect(): Promise<ControlledContainerInspection>;
}

export interface ProcessExecutionBackend {
  acquire?(): Promise<() => Promise<void>>;
  isolation?: {
    executable: string;
    cwd: string;
    environment: Readonly<Record<string, string>>;
  };
  spawn(request: ProcessExecutionRequest): ProcessExecutionHandle;
}

export interface ControlledContainerInspection {
  id: string;
  running: boolean;
  ports: Readonly<
    Record<string, readonly { hostIp: string; hostPort: number }[]>
  >;
}

const executionContext = new AsyncLocalStorage<ProcessExecutionBackend>();

/** Benchmark callers opt in without changing the native product environment. */
export const withProcessExecutionBackend = <T>(
  backend: ProcessExecutionBackend,
  operation: () => T
): T => executionContext.run(backend, operation);

export const currentProcessExecutionBackend = () => executionContext.getStore();

export const withProcessExecutionLease = async <T>(
  operation: () => Promise<T>,
  backend = currentProcessExecutionBackend()
): Promise<T> => {
  const release = await backend?.acquire?.();
  try {
    return await operation();
  } finally {
    await release?.();
  }
};

/** Serializes a dedicated benchmark authority for each full native process. */
export const createLeasedProcessExecutionBackend = (
  backend: ProcessExecutionBackend,
  acquireAuthority: () => Promise<{ release(): Promise<void> }>
): ProcessExecutionBackend => {
  let tail = Promise.resolve();
  let leased = false;
  let active: ProcessExecutionHandle | undefined;
  let uncertain = false;
  return {
    isolation: backend.isolation,
    async acquire() {
      let unlock!: () => void;
      const previous = tail;
      tail = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      await previous;
      if (uncertain) {
        unlock();
        throw failure("authority cleanup reconciliation required");
      }
      let authority: { release(): Promise<void> };
      try {
        authority = await acquireAuthority();
      } catch (error) {
        unlock();
        throw error;
      }
      leased = true;
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          if (active) await active.terminal;
          if (uncertain)
            throw failure("authority cleanup reconciliation required");
          await authority.release();
          leased = false;
          active = undefined;
          unlock();
        } catch (error) {
          uncertain = true;
          // Retain authority custody, but wake pending admissions to reject.
          unlock();
          throw error;
        }
      };
    },
    spawn(request) {
      if (!leased || active || uncertain) throw failure("authority admission");
      try {
        active = backend.spawn(request);
      } catch (error) {
        uncertain = true;
        throw error;
      }
      const handle = active;
      void handle.terminal.then(
        () => {
          if (active === handle) active = undefined;
        },
        () => {
          uncertain = true;
        }
      );
      return {
        ...handle,
        close: async () => {
          try {
            const proof = await handle.close();
            await handle.terminal;
            return proof;
          } catch (error) {
            uncertain = true;
            throw error;
          }
        }
      };
    }
  };
};

/** The marker selects filtering, not proof of container or grant isolation. */
export const benchmarkNativeProcessEnvironment = (
  environment: NodeJS.ProcessEnv,
  policy = environment.KOED_BENCHMARK_CONTAINER_POLICY ??
    process.env.KOED_BENCHMARK_CONTAINER_POLICY
): NodeJS.ProcessEnv => {
  if (policy === undefined) return environment;
  if (policy !== "koed-clean-container-v1")
    throw failure("native environment policy");
  const minimal: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "CODEX_HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TMP",
    "TEMP"
  ]) {
    if (environment[key] !== undefined) minimal[key] = environment[key];
  }
  return minimal;
};

export interface DockerProcessExecutionOptions {
  codexAuthorityFile?: string;
  roleStateRoot?: string;
  dockerBinary: string;
  image: { reference: string; id: string };
  platform?: string;
  artifactSha256?: string;
  artifactLabel?: string;
  namePrefix: string;
  labels: Readonly<Record<string, string>>;
  executable: string;
  /** Actual binary identity, distinct from the Docker launcher executable. */
  nativeBinarySha256?: string;
  binaryLabel?: string;
  cwd: string;
  user: string;
  cpus: number;
  memoryBytes: number;
  pidsLimit: number;
  stopTimeoutSeconds?: number;
  postgresSocketTmpfs?: boolean;
  /** Trusted host input; callers separately approve the profile's syscall policy. */
  seccompProfile?: { path: string; sha256: string };
  network: string;
  networkAliases?: readonly string[];
  publishPorts?: readonly number[];
  /** Container-local identities; never derived from an Operator's host HOME. */
  isolationEnvironment?: Readonly<Record<string, string>>;
  mounts: readonly {
    source: string;
    target: string;
    readOnly: boolean;
  }[];
  environmentAllowlist: readonly string[];
  onAttestation?: (attestation: ProcessExecutionAttestation) => void;
}

export interface DockerProcessExecutionDependencies {
  run(args: readonly string[]): Promise<string>;
  create(args: readonly string[], env: NodeJS.ProcessEnv): string;
  attach(
    args: readonly string[],
    env?: NodeJS.ProcessEnv
  ): ChildProcessWithoutNullStreams;
}

const failure = (stage: string): Error =>
  new Error(`Controlled container process ${stage} failed`);

const defaults = (binary: string): DockerProcessExecutionDependencies => ({
  run: (args) =>
    new Promise((resolve, reject) => {
      execFile(
        binary,
        [...args],
        {
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          env: { PATH: "/usr/bin:/bin" }
        },
        (error, stdout) =>
          error ? reject(failure("control")) : resolve(stdout)
      );
    }),
  create: (args, env) => {
    const result = spawnSync(binary, [...args], {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      env: { PATH: "/usr/bin:/bin", ...env }
    });
    if (result.error || result.status !== 0) throw failure("creation");
    return result.stdout.trim();
  },
  attach: (args, env) =>
    spawn(binary, [...args], {
      env: { PATH: "/usr/bin:/bin", ...env },
      stdio: ["pipe", "pipe", "pipe"],
      shell: false
    })
});

const imageId = /^sha256:[a-f0-9]{64}$/u;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const absolute = (value: string) =>
  value.startsWith("/") &&
  !/[\0\r\n,]/u.test(value) &&
  !value.split("/").includes("..");

const MAX_SECCOMP_PROFILE_BYTES = 256 * 1024;
const readSeccompProfile = (profile: {
  path: string;
  sha256: string;
}): Buffer => {
  let descriptor: number | undefined;
  try {
    if (
      !absolute(profile.path) ||
      path.normalize(profile.path) !== profile.path ||
      !/^[a-f0-9]{64}$/u.test(profile.sha256) ||
      fs.realpathSync(profile.path) !== profile.path
    )
      throw failure("seccomp profile");
    const before = fs.lstatSync(profile.path);
    if (
      !before.isFile() ||
      before.size === 0 ||
      before.size > MAX_SECCOMP_PROFILE_BYTES
    )
      throw failure("seccomp profile");
    descriptor = fs.openSync(
      profile.path,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
    const opened = fs.fstatSync(descriptor);
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    )
      throw failure("seccomp profile");
    const buffer = Buffer.alloc(MAX_SECCOMP_PROFILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(
        descriptor,
        buffer,
        length,
        buffer.length - length,
        null
      );
      if (count === 0) break;
      length += count;
    }
    const after = fs.fstatSync(descriptor);
    if (
      length > MAX_SECCOMP_PROFILE_BYTES ||
      length !== opened.size ||
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs
    )
      throw failure("seccomp profile");
    const bytes = buffer.subarray(0, length);
    if (createHash("sha256").update(bytes).digest("hex") !== profile.sha256)
      throw failure("seccomp profile");
    const json: unknown = JSON.parse(bytes.toString("utf8"));
    if (!json || typeof json !== "object" || Array.isArray(json))
      throw failure("seccomp profile");
    const data = json as Record<string, unknown>;
    if (
      data.defaultAction !== "SCMP_ACT_ERRNO" ||
      Object.keys(data).some(
        (key) =>
          ![
            "defaultAction",
            "defaultErrnoRet",
            "archMap",
            "architectures",
            "syscalls"
          ].includes(key)
      ) ||
      !Array.isArray(data.syscalls) ||
      data.syscalls.length > 2048 ||
      data.syscalls.some((rule: unknown) => {
        if (!rule || typeof rule !== "object" || Array.isArray(rule))
          return true;
        const entry = rule as Record<string, unknown>;
        return (
          typeof entry.action !== "string" ||
          !["SCMP_ACT_ALLOW", "SCMP_ACT_ERRNO"].includes(entry.action) ||
          !Array.isArray(entry.names) ||
          entry.names.length === 0 ||
          entry.names.some(
            (name: unknown) =>
              typeof name !== "string" ||
              !/^[a-zA-Z_][a-zA-Z0-9_]{0,79}$/u.test(name)
          )
        );
      })
    )
      throw failure("seccomp profile");
    return bytes;
  } catch {
    throw failure("seccomp profile");
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
};

const stageSeccompProfile = (profile: { path: string; sha256: string }) => {
  const bytes = readSeccompProfile(profile);
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "koed-seccomp-profile-")
  );
  try {
    fs.chmodSync(directory, 0o700);
    const file = path.join(directory, "profile.json");
    fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
    return { directory, file };
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
};

const cleanupCreatedContainer = async (
  dependencies: DockerProcessExecutionDependencies,
  options: DockerProcessExecutionOptions,
  id: string,
  name: string,
  exitCode: number | null
): Promise<ProcessExecutionAttestation> => {
  const states = JSON.parse(await dependencies.run(["inspect", id])) as {
    Id?: string;
    Image?: string;
    State?: { Running?: boolean };
    Config?: { Labels?: Record<string, string> };
    HostConfig?: { SecurityOpt?: string[] };
  }[];
  const state = states[0];
  if (
    states.length !== 1 ||
    state?.Id !== id ||
    state.Image !== options.image.id ||
    Object.entries(options.labels).some(
      ([key, value]) => state.Config?.Labels?.[key] !== value
    )
  )
    throw failure(`cleanup ownership (${id})`);
  if (state.State?.Running) {
    try {
      await dependencies.run([
        "stop",
        "--time",
        String(options.stopTimeoutSeconds ?? 10),
        id
      ]);
    } catch {
      await dependencies.run(["kill", "--signal", "KILL", id]);
    }
  }
  await dependencies.run(["rm", "--force", id]);
  if (
    (
      await dependencies.run([
        "ps",
        "--all",
        "--no-trunc",
        "--quiet",
        "--filter",
        `id=${id}`
      ])
    ).trim()
  )
    throw failure(`cleanup confirmation (${id})`);
  const attestation: ProcessExecutionAttestation = {
    containerName: name,
    containerId: id,
    imageId: options.image.id,
    nativeExecutable: options.executable,
    ...(options.nativeBinarySha256
      ? { nativeBinarySha256: options.nativeBinarySha256 }
      : {}),
    ...(options.seccompProfile
      ? {
          seccompProfileSha256: options.seccompProfile.sha256,
          ...(Array.isArray(state.HostConfig?.SecurityOpt) &&
          state.HostConfig.SecurityOpt.every(
            (value) => typeof value === "string"
          )
            ? { seccompSecurityOptions: state.HostConfig.SecurityOpt }
            : {})
        }
      : {}),
    exitCode,
    cleanupConfirmed: true
  };
  options.onAttestation?.(attestation);
  return attestation;
};

/**
 * Creates containers through the trusted host only. The attached process sees
 * neither this backend nor a Docker socket; its stdio protocol is untouched.
 */
export const createDockerProcessExecutionBackend = async (
  options: DockerProcessExecutionOptions,
  injected?: DockerProcessExecutionDependencies
): Promise<ProcessExecutionBackend> => {
  if (
    !absolute(options.dockerBinary) ||
    !imageId.test(options.image.id) ||
    !(
      imageId.test(options.image.reference) ||
      /@sha256:[a-f0-9]{64}$/u.test(options.image.reference)
    ) ||
    !/^[a-z][a-z0-9-]{0,70}$/u.test(options.namePrefix) ||
    !absolute(options.executable) ||
    !absolute(options.cwd) ||
    !/^[1-9][0-9]*:[1-9][0-9]*$/u.test(options.user) ||
    !(Number.isFinite(options.cpus) && options.cpus > 0) ||
    !positive(options.memoryBytes) ||
    !positive(options.pidsLimit) ||
    (options.stopTimeoutSeconds !== undefined &&
      (!positive(options.stopTimeoutSeconds) ||
        options.stopTimeoutSeconds > 60)) ||
    (options.platform !== undefined &&
      !/^linux\/(amd64|arm64)$/u.test(options.platform)) ||
    (options.artifactSha256 !== undefined &&
      !/^[a-f0-9]{64}$/u.test(options.artifactSha256)) ||
    Boolean(options.artifactSha256) !== Boolean(options.artifactLabel) ||
    options.networkAliases?.some(
      (value) => !/^[a-z][a-z0-9-]{0,62}$/u.test(value)
    ) ||
    options.publishPorts?.some((value) => !positive(value) || value > 65535) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(options.network) ||
    ["host", "container", "bridge", "default"].includes(options.network) ||
    !options.labels["koed.benchmark.run"] ||
    (options.nativeBinarySha256 !== undefined &&
      !/^[a-f0-9]{64}$/u.test(options.nativeBinarySha256)) ||
    Boolean(options.nativeBinarySha256) !== Boolean(options.binaryLabel)
  )
    throw failure("policy validation");
  for (const mount of options.mounts) {
    if (
      !absolute(mount.source) ||
      !absolute(mount.target) ||
      [mount.source, mount.target].some(
        (value) =>
          value === "/" ||
          value === "/home" ||
          /^\/home\/[^/]+\/?$/u.test(value) ||
          /(?:^|\/)docker\.sock(?:\/|$)/u.test(value)
      ) ||
      ["/proc", "/sys", "/dev", "/var/run", "/run"].some(
        (prefix) =>
          mount.target === prefix || mount.target.startsWith(`${prefix}/`)
      )
    )
      throw failure("mount policy");
  }
  if (Boolean(options.codexAuthorityFile) !== Boolean(options.roleStateRoot))
    throw failure("role authority policy");
  const checkAuthority = () => {
    if (!options.codexAuthorityFile || !options.roleStateRoot) return;
    if (
      options.nativeBinarySha256 !== CODEX_AUTHORITY_WRITE_THROUGH_BINARY_SHA256
    )
      throw failure("unproven native authority write policy");
    const authority = fs.lstatSync(options.codexAuthorityFile);
    const root = fs.lstatSync(options.roleStateRoot);
    if (
      !absolute(options.codexAuthorityFile) ||
      !absolute(options.roleStateRoot) ||
      !authority.isFile() ||
      authority.isSymbolicLink() ||
      authority.nlink !== 1 ||
      authority.uid !== process.getuid?.() ||
      (authority.mode & 0o777) !== 0o600 ||
      !root.isDirectory() ||
      root.isSymbolicLink() ||
      root.uid !== process.getuid?.() ||
      (root.mode & 0o777) !== 0o700 ||
      options.cwd !== "/role/work" ||
      options.isolationEnvironment?.HOME !== "/role/home" ||
      options.isolationEnvironment.CODEX_HOME !== "/role/codex"
    )
      throw failure("role authority custody");
  };
  checkAuthority();
  const seccompProfile = options.seccompProfile
    ? { ...options.seccompProfile }
    : undefined;
  if (seccompProfile) readSeccompProfile(seccompProfile);
  for (const key of options.environmentAllowlist) {
    if (
      !/^[A-Z][A-Z0-9_]*$/u.test(key) ||
      ["DOCKER_HOST", "DOCKER_CONTEXT", "LD_PRELOAD", "NODE_OPTIONS"].includes(
        key
      )
    )
      throw failure("environment policy");
  }
  for (const [key, value] of Object.entries(options.labels)) {
    if (
      !/^koed\.benchmark\.[a-zA-Z0-9_.-]+$/u.test(key) ||
      /[\0\r\n]/u.test(value)
    )
      throw failure("label policy");
  }
  const dependencies = injected ?? defaults(options.dockerBinary);
  let inspected: {
    Id?: string;
    Os?: string;
    Architecture?: string;
    Config?: { Labels?: Record<string, string> };
  }[];
  try {
    inspected = JSON.parse(
      await dependencies.run(["image", "inspect", options.image.reference])
    ) as typeof inspected;
  } catch {
    throw failure("image attestation");
  }
  if (
    inspected.length !== 1 ||
    inspected[0]?.Id !== options.image.id ||
    (options.binaryLabel &&
      inspected[0].Config?.Labels?.[options.binaryLabel] !==
        options.nativeBinarySha256)
  )
    throw failure("image attestation");
  if (
    (options.platform &&
      `${inspected[0].Os}/${inspected[0].Architecture}` !== options.platform) ||
    (options.artifactLabel &&
      inspected[0].Config?.Labels?.[options.artifactLabel] !==
        options.artifactSha256)
  )
    throw failure("runtime artifact attestation");
  if (options.network !== "none") {
    const networks = JSON.parse(
      await dependencies.run(["network", "inspect", options.network])
    ) as { Labels?: Record<string, string> }[];
    if (
      networks.length !== 1 ||
      networks[0]?.Labels?.["koed.benchmark.run"] !==
        options.labels["koed.benchmark.run"]
    )
      throw failure("network ownership");
  }

  return {
    isolation: {
      executable: options.executable,
      cwd: options.cwd,
      environment: options.isolationEnvironment ?? {}
    },
    spawn(request) {
      if (
        request.executable !== options.executable ||
        request.cwd !== options.cwd ||
        request.args.some(
          (value) => typeof value !== "string" || value.includes("\0")
        )
      )
        throw failure("request policy");
      const environment: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(request.env)) {
        if (value === undefined) continue;
        if (!options.environmentAllowlist.includes(key) || value.includes("\0"))
          throw failure("environment admission");
        environment[key] = value;
      }
      const name = `${options.namePrefix}-${randomUUID()}`;
      checkAuthority();
      let stagedSeccomp: { directory: string; file: string } | undefined;
      const cleanupSeccomp = () => {
        if (stagedSeccomp) {
          fs.rmSync(stagedSeccomp.directory, { recursive: true, force: true });
          stagedSeccomp = undefined;
        }
      };
      const role = options.roleStateRoot
        ? fs.mkdtempSync(path.join(options.roleStateRoot, "role-"))
        : undefined;
      if (role) {
        fs.chmodSync(role, 0o700);
        for (const directory of ["home", "codex", "tmp", "work"])
          fs.mkdirSync(path.join(role, directory), { mode: 0o700 });
        fs.symlinkSync(
          "/auth/codex.json",
          path.join(role, "codex", "auth.json")
        );
      }
      const processOptions =
        role || seccompProfile
          ? {
              ...options,
              seccompProfile,
              onAttestation: (proof: ProcessExecutionAttestation) => {
                if (role) fs.rmSync(role, { recursive: true, force: true });
                cleanupSeccomp();
                options.onAttestation?.(proof);
              }
            }
          : { ...options, seccompProfile: undefined };
      const args = [
        "create",
        "--interactive",
        "--name",
        name,
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        options.user,
        "--cpus",
        String(options.cpus),
        "--memory",
        String(options.memoryBytes),
        "--memory-swap",
        String(options.memoryBytes),
        "--pids-limit",
        String(options.pidsLimit),
        "--network",
        options.network,
        "--workdir",
        options.cwd,
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,noexec,size=268435456",
        "--entrypoint",
        options.executable
      ];
      if (options.postgresSocketTmpfs) {
        const [uid, gid] = options.user.split(":");
        args.push(
          "--tmpfs",
          `/var/run/postgresql:rw,nosuid,nodev,noexec,size=16777216,uid=${uid},gid=${gid},mode=0700`
        );
      }
      for (const [key, value] of Object.entries(options.labels))
        args.push("--label", `${key}=${value}`);
      for (const mount of options.mounts)
        args.push(
          "--mount",
          `type=bind,src=${mount.source},dst=${mount.target}${mount.readOnly ? ",readonly" : ""}`
        );
      if (role && options.codexAuthorityFile)
        args.push(
          "--mount",
          `type=bind,src=${role},dst=/role`,
          "--mount",
          `type=bind,src=${options.codexAuthorityFile},dst=/auth/codex.json`
        );
      for (const alias of options.networkAliases ?? [])
        args.push("--network-alias", alias);
      for (const port of options.publishPorts ?? [])
        args.push("--publish", `127.0.0.1::${port}`);
      for (const key of Object.keys(environment)) args.push("--env", key);
      if (seccompProfile) {
        try {
          stagedSeccomp = stageSeccompProfile(seccompProfile);
        } catch (error) {
          if (role) fs.rmSync(role, { recursive: true, force: true });
          throw error;
        }
        args.push("--security-opt", `seccomp=${stagedSeccomp.file}`);
      }
      args.push(options.image.reference, ...request.args);
      let id: string;
      try {
        id = dependencies.create(args, environment);
      } catch {
        cleanupSeccomp();
        // A daemon request may have completed even when its client timed out.
        // Never classify that uncertainty as a safe pre-admission failure.
        throw new ControlledProcessLaunchError(
          "",
          name,
          Promise.reject(failure(`creation reconciliation (${name})`))
        );
      }
      if (!/^[a-f0-9]{64}$/u.test(id)) {
        cleanupSeccomp();
        throw new ControlledProcessLaunchError(
          "",
          name,
          Promise.reject(failure(`identity reconciliation (${name})`))
        );
      }
      let child: ChildProcessWithoutNullStreams;
      try {
        child = dependencies.attach(["start", "--attach", "--interactive", id]);
      } catch {
        throw new ControlledProcessLaunchError(
          id,
          name,
          cleanupCreatedContainer(
            dependencies,
            processOptions,
            id,
            name,
            null
          ).finally(cleanupSeccomp)
        );
      }
      let exitCode: number | null = null;
      const exited = new Promise<void>((resolve) => {
        child.once("error", () => resolve());
        child.once("close", (code) => {
          exitCode = code;
          resolve();
        });
      });
      const inspect = async (): Promise<ControlledContainerInspection> => {
        const states = JSON.parse(await dependencies.run(["inspect", id])) as {
          Id?: string;
          Image?: string;
          State?: { Running?: boolean };
          Config?: { Labels?: Record<string, string> };
          NetworkSettings?: {
            Ports?: Record<
              string,
              { HostIp: string; HostPort: string }[] | null
            >;
          };
        }[];
        const state = states[0];
        if (
          states.length !== 1 ||
          state?.Id !== id ||
          state.Image !== options.image.id ||
          Object.entries(options.labels).some(
            ([key, value]) => state.Config?.Labels?.[key] !== value
          )
        )
          throw failure(`inspection ownership (${id})`);
        const ports: Record<string, { hostIp: string; hostPort: number }[]> =
          {};
        for (const [port, bindings] of Object.entries(
          state.NetworkSettings?.Ports ?? {}
        )) {
          ports[port] = (bindings ?? []).map((binding) => {
            const hostPort = Number(binding.HostPort);
            if (
              binding.HostIp !== "127.0.0.1" ||
              !positive(hostPort) ||
              hostPort > 65535
            )
              throw failure("published port policy");
            return { hostIp: binding.HostIp, hostPort };
          });
        }
        return { id, running: state.State?.Running === true, ports };
      };
      let closing: Promise<ProcessExecutionAttestation> | undefined;
      const cleanup = () =>
        (closing ??= cleanupCreatedContainer(
          dependencies,
          processOptions,
          id,
          name,
          exitCode
        ).finally(cleanupSeccomp));
      const terminal = exited.then(cleanup);
      // Errors remain observable through terminal/close without an unhandled rejection.
      void terminal.catch(() => undefined);
      return {
        child,
        terminal,
        inspect,
        close: async () => {
          try {
            return await cleanup();
          } finally {
            child.kill("SIGTERM");
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                exited,
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => {
                    child.kill("SIGKILL");
                    reject(failure(`attach shutdown (${id})`));
                  }, 5_000);
                })
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          }
        }
      };
    }
  };
};

export interface OwnedDockerNetwork {
  name: string;
  id: string;
  close(): Promise<void>;
}

export interface PersistentContainerExecution {
  spawn(request: ProcessExecutionRequest): {
    child: ChildProcessWithoutNullStreams;
    terminal: Promise<{ exitCode: number | null }>;
    close(): Promise<void>;
  };
  close(): Promise<ProcessExecutionAttestation>;
}

const PERSISTENT_TOKENIZER_READY = "KOED_TOKENIZER_CONTAINER_READY\n";

const awaitPersistentTokenizerReady = (
  child: ChildProcessWithoutNullStreams
): Promise<void> =>
  new Promise((resolve, reject) => {
    let received = "";
    const finish = (error?: Error) => {
      clearTimeout(timeout);
      child.stdout.removeListener("data", output);
      child.removeListener("error", stopped);
      child.removeListener("close", stopped);
      if (error) reject(error);
      else resolve();
    };
    const stopped = () =>
      finish(failure("persistent tokenizer exited before readiness"));
    const output = (chunk: Buffer) => {
      if (chunk.length > PERSISTENT_TOKENIZER_READY.length - received.length) {
        finish(failure("persistent tokenizer readiness output"));
        return;
      }
      received += chunk.toString("utf8");
      if (!PERSISTENT_TOKENIZER_READY.startsWith(received))
        finish(failure("persistent tokenizer readiness output"));
      else if (received === PERSISTENT_TOKENIZER_READY) finish();
    };
    const timeout = setTimeout(
      () => finish(failure("persistent tokenizer readiness timeout")),
      30_000
    );
    child.stdout.on("data", output);
    child.once("error", stopped);
    child.once("close", stopped);
    if (typeof child.exitCode === "number" || child.signalCode != null)
      stopped();
  });

/** Reuses a credential-free container for many exact tokenizer subprocesses. */
export const createPersistentContainerExecution = async (
  options: DockerProcessExecutionOptions,
  injected?: DockerProcessExecutionDependencies
): Promise<PersistentContainerExecution> => {
  if (
    options.network !== "none" ||
    options.publishPorts?.length ||
    options.environmentAllowlist.some((key) =>
      /TOKEN|KEY|AUTH|PASSWORD|SECRET/u.test(key)
    )
  )
    throw failure("persistent tokenizer policy");
  const control = injected ?? defaults(options.dockerBinary);
  // Attest the measured executable separately from the image-owned idle process.
  await createDockerProcessExecutionBackend(options, control);
  const idleOptions = {
    ...options,
    executable: "/usr/local/bin/node",
    nativeBinarySha256: undefined,
    binaryLabel: undefined,
    onAttestation: undefined
  };
  const backend = await createDockerProcessExecutionBackend(
    idleOptions,
    control
  );
  const owner = backend.spawn({
    executable: idleOptions.executable,
    cwd: options.cwd,
    env: {},
    args: [
      "-e",
      `process.stdout.write(${JSON.stringify(PERSISTENT_TOKENIZER_READY)});setInterval(()=>{},2147483647)`
    ]
  });
  const children = new Set<ChildProcessWithoutNullStreams>();
  let closing: Promise<ProcessExecutionAttestation> | undefined;
  const close = () =>
    (closing ??= (async () => {
      const attestation = await owner.close();
      for (const child of children) child.kill("SIGTERM");
      const measured = {
        ...attestation,
        nativeExecutable: options.executable,
        nativeBinarySha256: options.nativeBinarySha256
      };
      options.onAttestation?.(measured);
      return measured;
    })());
  let state: ControlledContainerInspection;
  owner.child.stderr.resume();
  try {
    await awaitPersistentTokenizerReady(owner.child);
    state = await owner.inspect();
    if (!state.running) throw failure("persistent tokenizer startup");
  } catch (error) {
    try {
      await close();
    } catch {
      throw new ControlledProcessLaunchError(
        "",
        "persistent-tokenizer",
        close()
      );
    }
    throw error;
  }
  return {
    close,
    spawn(request) {
      if (
        closing ||
        request.executable !== options.executable ||
        request.cwd !== options.cwd ||
        request.args.some((value) => value.includes("\0")) ||
        Object.entries(request.env).some(
          ([key, value]) =>
            value !== undefined &&
            (!options.environmentAllowlist.includes(key) ||
              value.includes("\0"))
        )
      )
        throw failure("persistent request policy");
      const args = ["exec", "--interactive", "--workdir", options.cwd];
      for (const [key, value] of Object.entries(request.env))
        if (value !== undefined) args.push("--env", key);
      args.push(state.id, options.executable, ...request.args);
      const child = control.attach(args, request.env);
      children.add(child);
      const terminal = new Promise<{ exitCode: number | null }>(
        (resolve, reject) => {
          child.once("error", () => {
            children.delete(child);
            reject(failure("persistent exec"));
          });
          child.once("close", (exitCode) => {
            children.delete(child);
            resolve({ exitCode });
          });
        }
      );
      void terminal.catch(() => undefined);
      return {
        child,
        terminal,
        // Killing only the exec CLI cannot prove the native process stopped.
        // A cancelled tokenizer closes its entire disposable owner fail-closed.
        close: async () => {
          await close();
          await terminal;
        }
      };
    }
  };
};

export const createOwnedDockerNetwork = async (
  options: {
    dockerBinary: string;
    namePrefix: string;
    labels: Readonly<Record<string, string>>;
    internal?: boolean;
  },
  injected?: Pick<DockerProcessExecutionDependencies, "run">
): Promise<OwnedDockerNetwork> => {
  if (
    !absolute(options.dockerBinary) ||
    !/^[a-z][a-z0-9-]{0,70}$/u.test(options.namePrefix) ||
    !options.labels["koed.benchmark.run"] ||
    Object.entries(options.labels).some(
      ([key, value]) =>
        !/^koed\.benchmark\.[a-zA-Z0-9_.-]+$/u.test(key) ||
        /[\0\r\n]/u.test(value)
    )
  )
    throw failure("network policy");
  const control = injected ?? defaults(options.dockerBinary);
  const name = `${options.namePrefix}-${randomUUID()}`;
  const args = ["network", "create", "--driver", "bridge"];
  if (options.internal) args.push("--internal");
  for (const [key, value] of Object.entries(options.labels))
    args.push("--label", `${key}=${value}`);
  args.push(name);
  const id = (await control.run(args)).trim();
  if (!/^[a-f0-9]{64}$/u.test(id)) throw failure("network identity");
  let closing: Promise<void> | undefined;
  return {
    name,
    id,
    close: () =>
      (closing ??= (async () => {
        const networks = JSON.parse(
          await control.run(["network", "inspect", id])
        ) as {
          Id?: string;
          Labels?: Record<string, string>;
          Containers?: Record<string, unknown>;
        }[];
        const network = networks[0];
        if (
          networks.length !== 1 ||
          network?.Id !== id ||
          Object.entries(options.labels).some(
            ([key, value]) => network.Labels?.[key] !== value
          ) ||
          Object.keys(network.Containers ?? {}).length !== 0
        )
          throw failure(`network cleanup ownership (${id})`);
        await control.run(["network", "rm", id]);
        if (
          (
            await control.run([
              "network",
              "ls",
              "--no-trunc",
              "--quiet",
              "--filter",
              `id=${id}`
            ])
          ).trim()
        )
          throw failure(`network cleanup confirmation (${id})`);
      })())
  };
};
