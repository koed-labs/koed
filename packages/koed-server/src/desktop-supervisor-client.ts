import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";

export interface PrivateSupervisorSession {
  child: ChildProcess;
  nonce: string;
}

export class DesktopSupervisorStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesktopSupervisorStartupError";
  }
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

// The runtime handshake completes only once startKoedServer reports core
// services ready. That readiness wait alone allows 180s (startKoedServer
// timeoutMs) after bundle verification, Postgres start and process spawn, so
// Desktop must wait longer or it abandons startups the supervisor still
// considers on schedule (seen on slower hosts and AppImage FUSE launches).
export const desktopSupervisorStartupTimeoutMs = 300_000;

// A stopped-state management session verifies the bundle and pins the Desktop
// generation, which reads the bundle again, before it answers. Over a freshly
// mounted AppImage verification alone measured 21s in CI, so 30s abandoned
// sessions that were still on schedule.
export const desktopSupervisorManagementTimeoutMs = 120_000;

export async function connectSupervisor(
  child: ChildProcess,
  resourcesPath: string,
  mode:
    | "runtime"
    | "daemon"
    | "privacy-management"
    | "acceleration-management" = "runtime",
  timeoutMs = desktopSupervisorStartupTimeoutMs,
  updateId?: string
): Promise<PrivateSupervisorSession> {
  const nonce = randomBytes(32).toString("hex");
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("disconnect", onExit);
      child.off("error", fail);
    };
    const fail = (error: Error) => {
      cleanup();
      child.kill("SIGTERM");
      reject(error);
    };
    const onExit = () =>
      fail(
        new DesktopSupervisorStartupError(
          "Desktop supervisor exited before completing handshake."
        )
      );
    const onMessage = (value: unknown) => {
      const item = record(value);
      if (
        item?.type === "koed.desktop.supervisor.start-failed" &&
        item.nonce === nonce &&
        item.childPid === child.pid &&
        typeof item.bundleDigest === "string" &&
        /^[a-f0-9]{64}$/.test(item.bundleDigest) &&
        item.mode === mode &&
        typeof item.error === "string" &&
        item.error.trim().length > 0
      ) {
        fail(new DesktopSupervisorStartupError(item.error.slice(0, 4_000)));
        return;
      }
      if (
        item?.type !== "koed.desktop.supervisor.ready" ||
        item.nonce !== nonce ||
        item.childPid !== child.pid ||
        typeof item.bundleDigest !== "string" ||
        !/^[a-f0-9]{64}$/.test(item.bundleDigest) ||
        (mode !== "runtime" && item.mode !== mode)
      ) {
        fail(new Error("Desktop supervisor handshake response is invalid."));
        return;
      }
      cleanup();
      resolve();
    };
    const timer = setTimeout(
      () => fail(new Error("Desktop supervisor startup timed out.")),
      timeoutMs
    );
    child.once("message", onMessage);
    child.once("exit", onExit);
    child.once("disconnect", onExit);
    child.once("error", fail);
    try {
      child.send(
        {
          type: "koed.desktop.supervisor.init",
          nonce,
          managerPid: process.pid,
          resourcesPath,
          ...(mode === "runtime" ? {} : { mode }),
          ...(updateId ? { updateId } : {})
        },
        (error: Error | null) => {
          if (error) fail(error);
        }
      );
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
  return { child, nonce };
}
