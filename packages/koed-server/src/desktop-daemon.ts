import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { dirname, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { assertDirectoryChain } from "./generation-lifecycle.js";
import type { KoedServerPaths } from "./paths.js";
import type { RuntimeLifecycleObservation } from "./runtime-lifecycle.js";

export type DesktopRunIntent = {
  mode: "desktop" | "daemon";
  stopped: boolean;
};

// A CLI Stop/Restart must either run before Desktop converts the runtime or
// report that activation is in progress. It must not succeed during the gap.
export async function withDesktopDaemonActivationLock<T>(
  paths: KoedServerPaths,
  operation: () => Promise<T>
): Promise<T> {
  assertDirectoryChain(paths.koedHome, paths.runDir);
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  let release: () => void;
  try {
    release = lockfile.lockSync(
      resolve(paths.runDir, "desktop-daemon-activation"),
      {
        realpath: false,
        stale: 120_000
      }
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
    throw new Error(
      "Koed is already changing how local services run. Wait for it to finish, then retry.",
      { cause: error }
    );
  }
  try {
    return await operation();
  } finally {
    release();
  }
}

export function readPrivateDesktopRecord(path: string): unknown {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (
    !stat.isFile() ||
    stat.mode & 0o077 ||
    stat.size > 4096 ||
    stat.uid !== process.getuid?.()
  )
    throw new Error("Desktop lifecycle record is not private.");
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

export function writePrivateDesktopRecord(path: string, value: object): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value)}\n`, {
      mode: 0o600,
      flag: "wx"
    });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

const intentPath = (paths: KoedServerPaths) =>
  resolve(paths.runDir, "desktop-run-intent.json");
const provenancePath = (paths: KoedServerPaths) =>
  resolve(paths.runDir, "desktop-daemon.json");

type JsonRecord = Record<string, unknown>;
const record = (value: unknown): JsonRecord | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;

export function readDesktopRunIntent(
  paths: KoedServerPaths,
  installation: string
): DesktopRunIntent {
  const value = record(readPrivateDesktopRecord(intentPath(paths)));
  if (value === undefined || value.installation !== installation)
    return { mode: "desktop", stopped: false };
  if (
    (value.mode !== "desktop" && value.mode !== "daemon") ||
    typeof value.stopped !== "boolean"
  )
    throw new Error("Desktop service preference could not be verified.");
  return { mode: value.mode, stopped: value.stopped };
}

export function saveDesktopRunIntent(
  paths: KoedServerPaths,
  installation: string,
  intent: DesktopRunIntent
): void {
  writePrivateDesktopRecord(intentPath(paths), { installation, ...intent });
}

const daemonIdentity = (runtime: RuntimeLifecycleObservation) => ({
  epoch: runtime.epoch,
  generationId: runtime.generationId,
  installationId: runtime.owner?.installationId
});

// Only the private supervisor entrypoint calls this, once its own verified
// generation is ready. CLI start and ordinary Desktop adoption never do.
export function publishDesktopDaemon(
  paths: KoedServerPaths,
  runtime: RuntimeLifecycleObservation
): void {
  if (
    runtime.state !== "running" ||
    runtime.pid !== process.pid ||
    runtime.owner?.kind !== "desktop" ||
    !runtime.generationId
  )
    throw new Error("Desktop daemon could not verify its running generation.");
  writePrivateDesktopRecord(provenancePath(paths), daemonIdentity(runtime));
}

export function isDesktopDaemon(
  paths: KoedServerPaths,
  runtime: RuntimeLifecycleObservation
): boolean {
  if (
    runtime.state !== "running" ||
    runtime.owner?.kind !== "desktop" ||
    !runtime.generationId
  )
    return false;
  try {
    const value = record(readPrivateDesktopRecord(provenancePath(paths)));
    const expected = daemonIdentity(runtime);
    return (
      value !== undefined &&
      Object.entries(expected).every(([key, field]) => value[key] === field)
    );
  } catch {
    return false;
  }
}
