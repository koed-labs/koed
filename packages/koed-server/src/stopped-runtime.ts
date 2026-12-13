import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync
} from "node:fs";
import { resolve } from "node:path";
import type { KoedServerPaths } from "./paths.js";
import { isRuntimeGenerationState } from "./runtime-state.js";
import {
  resolveProcessIdentity,
  windowsPowerShellPath
} from "./supervisor-lock.js";

export interface StaleRuntimeRecord {
  path: string;
  contents: string;
}

export interface StoppedRuntimeObservation {
  state: "stopped" | "running" | "uncertain";
  message: string;
  pid?: number;
  // Supervisor locks or generation pins whose recorded process no longer exists.
  // Present only when every other check also established stopped state.
  staleRecords?: StaleRuntimeRecord[];
}

interface ProcessEvidence {
  pid: number;
  command: string;
}

export interface StoppedRuntimeDependencies {
  processState?: (pid: number) => StoppedRuntimeObservation["state"];
  processIdentity?: (pid: number) => string | null;
  processes?: () => ProcessEvidence[];
}

const processState = (pid: number): StoppedRuntimeObservation["state"] => {
  try {
    process.kill(pid, 0);
    return "running";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
      ? "stopped"
      : "uncertain";
  }
};

const processSnapshot = (): ProcessEvidence[] => {
  const result = spawnSync("ps", ["-axww", "-o", "pid=,command="], {
    encoding: "utf8",
    timeout: 2_000,
    maxBuffer: 4 * 1024 * 1024
  });
  if (result.error || result.status !== 0 || !result.stdout.trim())
    throw new Error("Native process discovery failed.");
  return result.stdout
    .trim()
    .split("\n")
    .map((line) => {
      const match = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!match) throw new Error("Native process discovery was incomplete.");
      return { pid: Number(match[1]), command: match[2]! };
    });
};

// Keep command lines inside the OS query. Only the matching PID, or zero
// after confirming the caller was visible, crosses the process boundary.
function windowsRuntimePid(patterns: RegExp[]): number | undefined {
  const result = spawnSync(
    windowsPowerShellPath(),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference = 'Stop'
    $caller = ${process.pid}
    $seen = $false
    $match = 0
    $pattern = $env:KOED_PROCESS_PATTERN
    foreach ($p in (Get-CimInstance Win32_Process -Property ProcessId,CommandLine,ExecutablePath)) {
      if ($p.ProcessId -eq $caller) { $seen = [bool]$p.CommandLine; continue }
      if (($p.CommandLine -replace '\\\\','/') -match $pattern -or ($p.ExecutablePath -replace '\\\\','/') -match $pattern) {
        $match = $p.ProcessId
        break
      }
    }
    if (!$seen -and !$match) { exit 1 }
    $match`
    ],
    {
      env: {
        ...process.env,
        KOED_PROCESS_PATTERN: patterns.map((p) => p.source).join("|")
      },
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
      maxBuffer: 4096
    }
  );
  if (result.status !== 0 || !/^\d+$/.test(result.stdout.trim()))
    throw new Error("Native process discovery failed.");
  return Number(result.stdout.trim()) || undefined;
}

// The caller checks parent directories under the lifecycle exclusion. Opening
// with O_NOFOLLOW also rejects dangling state-file links instead of ignoring them.
const readState = (path: string): string | null => {
  let descriptor: number;
  let entry;
  try {
    // Windows has no O_NOFOLLOW. Check the entry before opening and
    // verify the open handle still identifies that same regular file.
    entry =
      process.platform === "win32" ? lstatSync(path, { bigint: true }) : null;
    if (entry && !entry.isFile())
      throw new Error("Invalid runtime state entry.");
    descriptor = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch (error) {
    if (entry) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fstatSync(descriptor, { bigint: true });
    if (entry && (entry.dev !== stat.dev || entry.ino !== stat.ino))
      throw new Error("Runtime state changed during open.");
    if (!stat.isFile() || stat.size > 1024 * 1024)
      throw new Error("Runtime state is not a bounded regular file.");
    return readFileSync(descriptor, "utf8");
  } finally {
    closeSync(descriptor);
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isPid = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

// Unlike the cheap status observer, this is a strict mutation precondition. It
// does not remove stale evidence, signal processes, or contact production services.
export function observeStoppedRuntime(
  paths: KoedServerPaths,
  dependencies: StoppedRuntimeDependencies = {}
): StoppedRuntimeObservation {
  const stateOf = dependencies.processState ?? processState;
  const identify = dependencies.processIdentity ?? resolveProcessIdentity;
  const uncertain = (message: string): StoppedRuntimeObservation => ({
    state: "uncertain",
    message
  });
  const staleRecords: StaleRuntimeRecord[] = [];
  try {
    for (const name of ["koed-server.lock", "runtime-generation.json"]) {
      const path =
        name === "runtime-generation.json"
          ? (paths.generationStatePath ?? resolve(paths.runDir, name))
          : resolve(paths.runDir, name);
      const contents = readState(path);
      if (contents === null) continue;
      const value: unknown = JSON.parse(contents);
      if (
        !isRecord(value) ||
        !isPid(value.pid) ||
        typeof value.processIdentity !== "string" ||
        (name === "runtime-generation.json" && !isRuntimeGenerationState(value))
      )
        return uncertain(`${name} is unreadable or lacks process identity.`);
      const identity = identify(value.pid);
      if (identity && identity === value.processIdentity)
        return {
          state: "running",
          pid: value.pid,
          message: "Koed is running or pinned."
        };
      // A crashed or killed supervisor leaves its record behind. When its PID no
      // longer exists, the record is stale evidence, provided the remaining checks
      // and native process discovery below also find nothing running.
      if (stateOf(value.pid) === "stopped") {
        staleRecords.push({ path, contents });
        continue;
      }
      return uncertain(
        `${name} is stale or its process identity is uncertain. Operator recovery is required.`
      );
    }

    const runtime = readState(paths.runtimeStatePath);
    if (runtime !== null) {
      const value: unknown = JSON.parse(runtime);
      if (
        !isRecord(value) ||
        !isPid(value.pid) ||
        (value.processes !== undefined && !isRecord(value.processes))
      )
        return uncertain("Koed runtime process state is unreadable.");
      const pids: unknown[] = [
        value.pid,
        ...Object.values(value.processes ?? {})
      ];
      for (const pid of pids) {
        // Existing startup records use zero until a child has a PID.
        if (pid === 0) continue;
        if (!isPid(pid))
          return uncertain("Koed runtime contains an invalid process ID.");
        if (stateOf(pid) !== "stopped")
          return {
            state: "uncertain",
            pid,
            message:
              "A recorded Koed process is live or its identity is uncertain."
          };
      }
    }

    const postmaster = readState(
      resolve(paths.postgresDataDir, "postmaster.pid")
    );
    if (postmaster !== null) {
      const line = postmaster.split("\n")[0]!;
      if (!/^-?[1-9]\d*$/.test(line) || !isPid(Math.abs(Number(line))))
        return uncertain("Postgres process state is unreadable.");
      const pid = Math.abs(Number(line));
      return {
        state: "uncertain",
        pid,
        message:
          "Postgres retains a process lock. Stop Postgres or complete Operator recovery before changing its runtime."
      };
    }

    // A supervisor can die before recording its children. Inspect paths too,
    // including native payloads reached through selection links. A match without
    // recorded process identity is uncertain, never authority to stop the process.
    const roots = [resolve(paths.koedHome, "runtime"), paths.postgresDataDir];
    const windows = process.platform === "win32";
    const normalize = (value: string) =>
      windows ? value.replaceAll("\\", "/") : value;
    const patterns = roots
      .map(normalize)
      .map(
        (root) =>
          new RegExp(
            `(?:^|[\\s"'])${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[/\\s"']|$)`,
            windows ? "i" : ""
          )
      );
    const nativePid =
      windows && !dependencies.processes
        ? windowsRuntimePid(patterns)
        : (dependencies.processes ?? processSnapshot)().find(
            ({ pid, command }) =>
              pid !== process.pid &&
              patterns.some((pattern) => pattern.test(normalize(command)))
          )?.pid;
    if (nativePid)
      return {
        state: "uncertain",
        pid: nativePid,
        message:
          "A process still references this native runtime or Postgres data directory."
      };
    return {
      state: "stopped",
      message: "Koed and its recorded native processes are stopped.",
      ...(staleRecords.length > 0 ? { staleRecords } : {})
    };
  } catch {
    return uncertain(
      "Stopped runtime state could not be established. Inspect process state and runtime files before retrying."
    );
  }
}

// Remove stale records reported by observeStoppedRuntime. Each file is removed
// only if it still holds the observed contents, so a supervisor that started in
// the meantime keeps its new record.
export function removeStaleRuntimeRecords(
  observation: StoppedRuntimeObservation
): void {
  if (observation.state !== "stopped") return;
  for (const record of observation.staleRecords ?? [])
    if (readState(record.path) === record.contents)
      rmSync(record.path, { force: true });
}
