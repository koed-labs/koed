import { execFile, type ChildProcess } from "node:child_process";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";

const messages = {
  busy: "Wait for the current Koed operation to finish and close any managed terminals, then try the update again.",
  unsettled:
    "Koed could not confirm that a setup or repair operation finished. Check its status, stop local services when it is safe, then retry the update.",
  external:
    "Another process owns the local Koed services. Stop them from the CLI or Desktop that started them, then try again.",
  processes:
    "Another Koed process is using this app. Stop any CLI services using this installation (including other Koed homes), then retry. Use Start Koed if you want to resume local services.",
  unknown:
    "Koed could not verify that all local services stopped. Check service status and logs before retrying. Use Start Koed if you need to resume local services.",
  stop: "Local services did not shut down cleanly. Check service status and logs before retrying. Use Start Koed to resume stopped services.",
  installing:
    "Koed is preparing to install an update. Wait for it to finish before starting another operation."
} as const;

export class UpdatePreparationError extends Error {
  readonly publicMessage: string;

  constructor(reason: keyof typeof messages, options?: ErrorOptions) {
    super(messages[reason], options);
    this.publicMessage = messages[reason];
  }
}

// Failed runtime cleanup deliberately retains its lock and generation pin.
// The polling observer alone calls a dead lock owner's state "stopped".
// Never delete or repair these records on the install path.
export const requireReleasedRuntime = (paths: {
  runDir: string;
  runtimeStatePath: string;
  generationStatePath?: string;
}): void => {
  for (const path of [
    resolve(paths.runDir, "koed-server.lock"),
    paths.runtimeStatePath,
    paths.generationStatePath ??
      resolve(paths.runDir, "runtime-generation.json")
  ]) {
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    } catch {
      // Permission failures and unreadable paths are not stopped evidence.
    }
    throw new UpdatePreparationError("unknown");
  }
};

const runFile = promisify(execFile);

// The installed CLI and every packaged supervisor run the same executable as
// the main process, even with a different KOED_HOME. Electron renderer, GPU and
// utility helpers use their own executables. Use the executable vnode, not
// process titles, parent PIDs or renderer-supplied home paths. A positive match
// for our own PID is required to distinguish "all clear" from a failed probe.
export async function requireExclusiveMacExecutable(
  executable = process.execPath,
  ownPid = process.pid,
  inspect = async () =>
    runFile("/usr/sbin/lsof", ["-nP", "-a", "-d", "txt", "-Fp", executable], {
      timeout: 5_000,
      maxBuffer: 256 * 1024,
      encoding: "utf8"
    }),
  allowedPids: readonly number[] = []
): Promise<void> {
  let pids: Set<number>;
  try {
    const { stdout, stderr } = await inspect();
    if (stderr.trim()) throw new Error();
    if (!/^(?:p[1-9]\d*\n(?:ftxt\n)+)+$/u.test(stdout)) throw new Error();
    const fields = stdout.trimEnd().split("\n");
    pids = new Set(
      fields
        .filter((field) => field[0] === "p")
        .map((field) => Number(field.slice(1)))
    );
    if (!pids.has(ownPid)) throw new Error();
  } catch {
    throw new UpdatePreparationError("unknown");
  }
  if (allowedPids.some((pid) => !pids.has(pid)))
    throw new UpdatePreparationError("unknown");
  if ([...pids].some((pid) => pid !== ownPid && !allowedPids.includes(pid)))
    throw new UpdatePreparationError("processes");
}

// Listen before requesting stop. A signal, timeout, or nonzero exit is not
// confirmation of a completed supervisor cleanup. Never fall back to CLI stop
// or signal a PID read from disk.
export async function stopOwnedSupervisorForUpdate(
  child: ChildProcess,
  timeoutMs = 60_000
): Promise<void> {
  if (!child.connected || child.killed)
    throw new UpdatePreparationError("stop");
  await new Promise<void>((resolveExit, reject) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", fail);
      if (ok) resolveExit();
      else reject(new UpdatePreparationError("stop"));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(code === 0 && signal === null);
    const fail = () => finish(false);
    const timer = setTimeout(fail, timeoutMs);
    child.once("exit", onExit);
    child.once("error", fail);
    try {
      child.send({ type: "koed.desktop.supervisor.stop" }, (error) => {
        if (error) fail();
      });
    } catch {
      fail();
    }
  });
}
