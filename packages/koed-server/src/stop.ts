import { existsSync as nodeExistsSync, readFileSync, rmSync } from "node:fs";
import {
  spawnSync as nodeSpawnSync,
  type SpawnSyncReturns
} from "node:child_process";
import { resolve } from "node:path";
import {
  resolveKoedAppRuntimeExecution,
  resolveKoedRuntimeOwner
} from "./app-runtime.js";
import type { RuntimeOwner } from "./component-contract.js";
import {
  resolveDesktopRuntimeOwner,
  type DesktopRuntimeCapability
} from "./desktop-runtime-capability.js";
import { environmentWithRepoEnv } from "./env-file.js";
import { stopLocalPostgresRuntime } from "./local-postgres-runtime.js";
import { resolveKoedServerPaths } from "./paths.js";
import {
  isRuntimeGenerationState,
  removeOwnedRuntimeState,
  type RuntimeGenerationState
} from "./runtime-state.js";
import {
  readSupervisorLock,
  resolveProcessIdentity as defaultResolveProcessIdentity
} from "./supervisor-lock.js";
import {
  observeStoppedRuntime,
  removeStaleRuntimeRecords,
  type StoppedRuntimeObservation
} from "./stopped-runtime.js";
import { withLifecycleLock } from "./generation-lifecycle.js";
import { hasReleaseRuntime } from "./runtime-artifact-source.js";
import { requestSupervisorExit } from "./supervisor-exit-request.js";
import type { KoedServerRuntimeState } from "./types.js";

type SpawnSyncLike = (
  command: string,
  args: string[],
  options?: Parameters<typeof nodeSpawnSync>[2]
) => SpawnSyncReturns<string>;

export interface KoedServerStopResult {
  ok: boolean;
  state: "healthy" | "not_configured" | "needs_attention";
  koedHome: string;
  message: string;
  stoppedPids: number[];
  missingPids: number[];
  stoppedServices: string[];
  missingServices: string[];
  errors?: Array<{ target: string; error: string }>;
}

export interface KoedServerStopOptions {
  restarting?: boolean;
  environment?: NodeJS.ProcessEnv;
  existsSync?: typeof nodeExistsSync;
  readFileSync?: typeof readFileSync;
  rmSync?: typeof rmSync;
  spawnSync?: SpawnSyncLike;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  checkPid?: (pid: number) => boolean;
  waitForExitMs?: number;
  pollIntervalMs?: number;
  sleepSync?: (ms: number) => void;
  readSupervisorLock?: typeof readSupervisorLock;
  resolveProcessIdentity?: (pid: number) => string | null;
  isProcessGroupLeader?: (pid: number) => boolean;
  desktopRuntimeCapability?: DesktopRuntimeCapability;
}

const APP_PROCESS_ORDER = [
  {
    processName: "localAiRuntime",
    serviceName: "local-ai-runtime"
  },
  { processName: "worker", serviceName: "worker" },
  { processName: "api", serviceName: "api" }
] as const;
const readRuntimeState = (
  path: string,
  deps: Pick<Required<KoedServerStopOptions>, "existsSync" | "readFileSync">
): KoedServerRuntimeState | null => {
  if (!deps.existsSync(path)) {
    return null;
  }
  try {
    return JSON.parse(
      String(deps.readFileSync(path, "utf8"))
    ) as KoedServerRuntimeState;
  } catch {
    return null;
  }
};

const readRuntimeGeneration = (
  path: string,
  deps: Pick<Required<KoedServerStopOptions>, "existsSync" | "readFileSync">
): RuntimeGenerationState | null => {
  if (!deps.existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(String(deps.readFileSync(path, "utf8")));
    return isRuntimeGenerationState(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const expectedRuntimeOwner = (
  capability: DesktopRuntimeCapability | undefined,
  koedHome: string
): RuntimeOwner =>
  capability
    ? resolveDesktopRuntimeOwner(capability, koedHome)
    : resolveKoedRuntimeOwner();

const ownersMatch = (left: RuntimeOwner, right: RuntimeOwner): boolean =>
  left.kind === right.kind && left.installationId === right.installationId;

const defaultCheckPid = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Linux reports the process group in field 5 of /proc/<pid>/stat.
const defaultIsProcessGroupLeader = (pid: number): boolean => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return Number(fields[2]) === pid;
  } catch {
    return false;
  }
};

// Remove stale supervisor records under the lifecycle lock that supervisor-lock
// reclaim also takes. Returns an error message when another command holds it.
const removeStaleRecordsLocked = (
  paths: ReturnType<typeof resolveKoedServerPaths>,
  observation: StoppedRuntimeObservation
): string | undefined => {
  if (observation.state !== "stopped" || !observation.staleRecords?.length)
    return undefined;
  try {
    withLifecycleLock(paths, () => removeStaleRuntimeRecords(observation));
    return undefined;
  } catch (error) {
    return `Stale runtime records were left in place: ${errorMessage(error)}`;
  }
};

const errorCode = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const defaultSleepSync = (ms: number): void => {
  if (ms <= 0) return;
  const buffer = new SharedArrayBuffer(4);
  const view = new Int32Array(buffer);
  Atomics.wait(view, 0, 0, ms);
};

const waitForPidExit = (
  pid: number,
  deps: Pick<
    Required<KoedServerStopOptions>,
    "checkPid" | "waitForExitMs" | "pollIntervalMs" | "sleepSync"
  >
): boolean => {
  const deadline = Date.now() + deps.waitForExitMs;
  while (deps.checkPid(pid) && Date.now() < deadline) {
    deps.sleepSync(
      Math.min(deps.pollIntervalMs, Math.max(0, deadline - Date.now()))
    );
  }
  return !deps.checkPid(pid);
};

const stopPid = (
  label: string,
  pid: number | undefined,
  deps: Pick<
    Required<KoedServerStopOptions>,
    "kill" | "checkPid" | "waitForExitMs" | "pollIntervalMs" | "sleepSync"
  > & {
    expectedProcessIdentity?: string;
    resolveProcessIdentity?: (pid: number) => string | null;
    // Signal and wait for the whole group that `pid` leads.
    processGroup?: boolean;
  }
): {
  stoppedPids: number[];
  missingPids: number[];
  errors: Array<{ target: string; error: string }>;
} => {
  if (!pid || pid <= 0) {
    return { stoppedPids: [], missingPids: [], errors: [] };
  }
  const identityMatches = (): boolean =>
    !deps.expectedProcessIdentity ||
    deps.resolveProcessIdentity?.(pid) === deps.expectedProcessIdentity;
  const identityError = () => ({
    stoppedPids: [],
    missingPids: [],
    errors: [
      {
        target: `${label} (${pid})`,
        error: "Process identity changed before signaling"
      }
    ]
  });
  if (deps.expectedProcessIdentity && !deps.checkPid(pid))
    return { stoppedPids: [], missingPids: [pid], errors: [] };
  if (!identityMatches()) return identityError();
  // Never signal -1 (every process the user owns) or 0 (this process group).
  const target = deps.processGroup && pid > 1 ? -pid : pid;
  try {
    deps.kill(target, "SIGTERM");
    if (waitForPidExit(target, deps)) {
      return { stoppedPids: [pid], missingPids: [], errors: [] };
    }
    if (!identityMatches()) return identityError();
    deps.kill(target, "SIGKILL");
    if (waitForPidExit(target, deps)) {
      return { stoppedPids: [pid], missingPids: [], errors: [] };
    }
    return {
      stoppedPids: [pid],
      missingPids: [],
      errors: [
        {
          target: `${label} (${pid})`,
          error: "Timed out waiting for process to stop"
        }
      ]
    };
  } catch (error) {
    if (errorCode(error) === "ESRCH" || !deps.checkPid(pid)) {
      return { stoppedPids: [], missingPids: [pid], errors: [] };
    }
    return {
      stoppedPids: [],
      missingPids: [],
      errors: [{ target: `${label} (${pid})`, error: errorMessage(error) }]
    };
  }
};

const shouldStopNativePostgres = (runtime: KoedServerRuntimeState): boolean =>
  runtime.dependencyMode === "bundled-local" &&
  runtime.services.includes("postgres-native");

export const stopKoedServer = ({
  environment = process.env,
  existsSync: pathExists = nodeExistsSync,
  readFileSync: readFile = readFileSync,
  rmSync: remove = rmSync,
  spawnSync = nodeSpawnSync as SpawnSyncLike,
  kill = (pid, signal) => {
    process.kill(pid, signal);
  },
  checkPid = defaultCheckPid,
  restarting = false,
  waitForExitMs: requestedWait,
  pollIntervalMs = 100,
  sleepSync = defaultSleepSync,
  readSupervisorLock: readLock = readSupervisorLock,
  resolveProcessIdentity = defaultResolveProcessIdentity,
  isProcessGroupLeader = defaultIsProcessGroupLeader,
  desktopRuntimeCapability
}: KoedServerStopOptions = {}): KoedServerStopResult => {
  const paths = resolveKoedServerPaths(environment);
  const waitForExitMs = requestedWait ?? 5_000;
  const releaseManaged = hasReleaseRuntime(paths);
  const runtime = readRuntimeState(paths.runtimeStatePath, {
    existsSync: pathExists,
    readFileSync: readFile
  });

  if (!runtime) {
    const observation = releaseManaged
      ? observeStoppedRuntime(paths)
      : undefined;
    const cleanupError = observation
      ? removeStaleRecordsLocked(paths, observation)
      : undefined;
    const uncertain =
      (observation && observation.state !== "stopped") || !!cleanupError;
    return {
      ok: !uncertain,
      state: uncertain ? "needs_attention" : "not_configured",
      koedHome: paths.koedHome,
      message:
        cleanupError ??
        (uncertain ? observation!.message : "No koed runtime state was found."),
      stoppedPids: [],
      missingPids: [],
      stoppedServices: [],
      missingServices: []
    };
  }

  const stoppedPids: number[] = [];
  const missingPids: number[] = [];
  const stoppedServices: string[] = [];
  const missingServices: string[] = [];
  const errors: Array<{ target: string; error: string }> = [];
  let supervisorStoppedGracefully = false;
  let supervisorLockMatches = true;
  let expectedSupervisorIdentity: string | undefined;
  const supervisorLockPath = resolve(paths.runDir, "koed-server.lock");
  const owner = expectedRuntimeOwner(desktopRuntimeCapability, paths.koedHome);
  const ownerPinRequired =
    desktopRuntimeCapability !== undefined ||
    resolveKoedAppRuntimeExecution() === "packaged";
  const isExpectedSupervisorRunning = (identity: string): boolean => {
    const lock = readLock(supervisorLockPath);
    return (
      lock?.pid === runtime.pid &&
      lock.processIdentity === identity &&
      checkPid(runtime.pid) &&
      resolveProcessIdentity(runtime.pid) === identity
    );
  };
  const markSupervisorIdentityUnverified = (): void => {
    if (!supervisorLockMatches) return;
    supervisorLockMatches = false;
    errors.push({
      target: `supervisor (${runtime.pid})`,
      error:
        "Supervisor identity changed during stop; refusing fallback signals"
    });
  };
  // A supervisor that crashed or was killed cannot vouch for its children, so
  // stop never signals them. When every recorded child has also exited there is
  // nothing to signal, and stop continues to clean up the dead runtime's records.
  let supervisorExitChecked = false;
  const noteExitedSupervisor = (): void => {
    if (supervisorExitChecked) return;
    supervisorExitChecked = true;
    for (const [name, pid] of Object.entries(runtime.processes ?? {})) {
      if (typeof pid !== "number" || pid <= 0) continue;
      if (checkPid(pid))
        errors.push({
          target: `${name} (${pid})`,
          error:
            "Supervisor exited; refusing to signal a recorded child without supervisor identity"
        });
      else missingPids.push(pid);
    }
  };
  const canSignalFallbackProcesses = (): boolean => {
    if (!supervisorLockMatches) return false;
    if (
      expectedSupervisorIdentity &&
      !isExpectedSupervisorRunning(expectedSupervisorIdentity)
    ) {
      if (runtime.pid > 0 && !checkPid(runtime.pid)) noteExitedSupervisor();
      else markSupervisorIdentityUnverified();
      return false;
    }
    return true;
  };
  const pinPath =
    paths.generationStatePath ??
    resolve(paths.runDir, "runtime-generation.json");
  const pinExists = pathExists(pinPath);
  const pin = readRuntimeGeneration(pinPath, {
    existsSync: pathExists,
    readFileSync: readFile
  });
  const lock = readLock(supervisorLockPath);
  const supervisorRunning = runtime.pid > 0 && checkPid(runtime.pid);
  const processIdentity = supervisorRunning
    ? resolveProcessIdentity(runtime.pid)
    : null;
  if (
    (lock?.sourceOwner && !ownersMatch(lock.sourceOwner, owner)) ||
    (ownerPinRequired && !pin) ||
    (pinExists && !pin) ||
    (pin !== null &&
      (pin.pid !== runtime.pid ||
        !ownersMatch(pin.owner, owner) ||
        lock?.pid !== runtime.pid ||
        !lock.processIdentity ||
        pin.processIdentity !== lock.processIdentity ||
        (supervisorRunning && processIdentity !== pin.processIdentity)))
  ) {
    supervisorLockMatches = false;
    errors.push({
      target: `supervisor (${runtime.pid})`,
      error:
        "Runtime owner and process identity could not be verified; refusing to stop"
    });
  } else if (pin) {
    expectedSupervisorIdentity = pin.processIdentity;
  }

  if (runtime.pid > 0 && runtime.pid !== process.pid && checkPid(runtime.pid)) {
    const lock = readLock(supervisorLockPath);
    if (!supervisorLockMatches) {
      // Owner verification already failed; preserve uncertain runtime state.
    } else if (lock?.pid !== runtime.pid) {
      supervisorLockMatches = false;
      errors.push({
        target: `supervisor (${runtime.pid})`,
        error: "Runtime state does not match the active supervisor lock"
      });
    } else if (!lock.processIdentity) {
      supervisorLockMatches = false;
      errors.push({
        target: `supervisor (${runtime.pid})`,
        error: "Supervisor process identity is missing from its lock"
      });
    } else if (resolveProcessIdentity(runtime.pid) !== lock.processIdentity) {
      // A reused PID is not the supervisor that wrote these files.
      supervisorLockMatches = false;
      errors.push({
        target: `supervisor (${runtime.pid})`,
        error: "Supervisor process identity does not match its lock"
      });
    } else {
      expectedSupervisorIdentity = lock.processIdentity;
      requestSupervisorExit(paths, {
        ...(restarting ? { restart: true } : {}),
        pid: runtime.pid,
        startedAt: runtime.startedAt
      });
      supervisorStoppedGracefully = waitForPidExit(runtime.pid, {
        checkPid,
        // Let the supervisor finish its bounded per-child shutdown before falling
        // back to direct PID signals, which cannot reach llama-server descendants.
        waitForExitMs: requestedWait ?? 60_000,
        pollIntervalMs,
        sleepSync
      });
      if (supervisorStoppedGracefully) {
        stoppedPids.push(
          ...Object.values(runtime.processes ?? {}).filter(
            (pid): pid is number => typeof pid === "number" && pid > 0
          ),
          runtime.pid
        );
        stoppedServices.push(...runtime.services, "supervisor");
      }
    }
  }

  if (!supervisorStoppedGracefully) canSignalFallbackProcesses();

  if (!supervisorStoppedGracefully && supervisorLockMatches) {
    for (const { processName, serviceName } of APP_PROCESS_ORDER) {
      if (!canSignalFallbackProcesses()) break;
      const pid = runtime.processes?.[processName];
      if (!pid || pid <= 0) {
        if (runtime.services.includes(serviceName)) {
          missingServices.push(serviceName);
        }
        continue;
      }
      const stopped = stopPid(serviceName, pid, {
        kill,
        checkPid,
        waitForExitMs,
        pollIntervalMs,
        sleepSync
      });
      stoppedPids.push(...stopped.stoppedPids);
      missingPids.push(...stopped.missingPids);
      if (stopped.missingPids.length > 0) {
        missingServices.push(serviceName);
      } else if (stopped.stoppedPids.length > 0) {
        stoppedServices.push(serviceName);
      }
      errors.push(...stopped.errors);
    }

    if (runtime.dependencyMode === "bundled-local") {
      const embeddingPid = runtime.processes?.embeddingService;
      const embeddingIdentity = runtime.processIdentities?.embeddingService;
      if (
        canSignalFallbackProcesses() &&
        runtime.services.includes("embedding-service-native")
      ) {
        if (!embeddingPid || embeddingPid <= 0) {
          missingServices.push("embedding-service-native");
        } else if (releaseManaged && !embeddingIdentity) {
          errors.push({
            target: `embedding-service-native (${embeddingPid})`,
            error:
              "Embedding Service process identity is missing; refusing to signal it"
          });
        } else {
          // A recorded identity means the Embedding Service started as a
          // private group leader (release and POSIX source runtimes). Signal the
          // group, so llama-server descendants stop too, only while the leader
          // keeps that identity. The identity also refuses a reused PID.
          const stopped = stopPid("embedding-service-native", embeddingPid, {
            kill,
            checkPid,
            waitForExitMs,
            pollIntervalMs,
            sleepSync,
            ...(embeddingIdentity
              ? {
                  expectedProcessIdentity: embeddingIdentity,
                  resolveProcessIdentity
                }
              : {}),
            processGroup:
              embeddingPid > 1 &&
              embeddingIdentity !== undefined &&
              checkPid(embeddingPid) &&
              resolveProcessIdentity(embeddingPid) === embeddingIdentity &&
              isProcessGroupLeader(embeddingPid)
          });
          stoppedPids.push(...stopped.stoppedPids);
          missingPids.push(...stopped.missingPids);
          errors.push(...stopped.errors);
          if (stopped.missingPids.length > 0) {
            missingServices.push("embedding-service-native");
          } else if (stopped.stoppedPids.length > 0) {
            stoppedServices.push("embedding-service-native");
          }
        }
      }

      if (canSignalFallbackProcesses() && shouldStopNativePostgres(runtime)) {
        // Read the profile only here: a typo introduced after startup must
        // not block identity checks or graceful supervisor shutdown.
        let runtimeEnvironment: NodeJS.ProcessEnv | undefined;
        try {
          runtimeEnvironment = environmentWithRepoEnv(
            paths.repoRoot,
            environment
          );
        } catch (error) {
          errors.push({
            target: "postgres-native",
            error: error instanceof Error ? error.message : String(error)
          });
        }
        if (runtimeEnvironment) {
          const stopped = stopLocalPostgresRuntime(paths, runtimeEnvironment, {
            existsSync: pathExists,
            spawnSync
          });
          if (stopped.ok) {
            stoppedServices.push("postgres-native");
          } else {
            errors.push({
              target: "postgres-native",
              error: stopped.error ?? stopped.message
            });
          }
        }
      }
    }
  }

  if (
    !supervisorStoppedGracefully &&
    canSignalFallbackProcesses() &&
    runtime.pid > 0 &&
    runtime.pid !== process.pid &&
    checkPid(runtime.pid)
  ) {
    const stopped = stopPid("supervisor", runtime.pid, {
      kill,
      checkPid,
      waitForExitMs,
      pollIntervalMs,
      sleepSync,
      expectedProcessIdentity: expectedSupervisorIdentity,
      resolveProcessIdentity
    });
    stoppedPids.push(...stopped.stoppedPids);
    missingPids.push(...stopped.missingPids);
    errors.push(...stopped.errors);
    if (stopped.missingPids.length > 0) {
      missingServices.push("supervisor");
    } else if (stopped.stoppedPids.length > 0) {
      stoppedServices.push("supervisor");
    }
  }

  if (errors.length === 0) {
    try {
      if (
        !removeOwnedRuntimeState(
          paths.runtimeStatePath,
          runtime,
          readFile,
          remove
        )
      )
        errors.push({
          target: "runtime-state",
          error: "Runtime state changed while stop was in progress"
        });
    } catch (error) {
      errors.push({ target: "runtime-state", error: errorMessage(error) });
    }
  }

  if (releaseManaged && errors.length === 0) {
    const observation = observeStoppedRuntime(paths);
    const cleanupError = removeStaleRecordsLocked(paths, observation);
    if (cleanupError)
      errors.push({ target: "runtime records", error: cleanupError });
    if (observation.state !== "stopped")
      errors.push({
        target: observation.pid
          ? `native process (${observation.pid})`
          : "native runtime",
        error: observation.message
      });
  }
  return {
    ok: errors.length === 0,
    state: errors.length === 0 ? "healthy" : "needs_attention",
    koedHome: paths.koedHome,
    message:
      errors.length === 0
        ? "Koed server stop completed."
        : "Koed server stop encountered errors.",
    stoppedPids,
    missingPids,
    stoppedServices,
    missingServices,
    ...(errors.length > 0 ? { errors } : {})
  };
};
