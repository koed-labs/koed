import { randomUUID } from "node:crypto";
import type { PrivateSupervisorSession } from "@koed-labs/server";
export {
  connectSupervisor,
  DesktopSupervisorStartupError,
  desktopSupervisorManagementTimeoutMs,
  desktopSupervisorStartupTimeoutMs,
  type PrivateSupervisorSession
} from "@koed-labs/server";

export class DesktopSupervisorRequestInterruptedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesktopSupervisorRequestInterruptedError";
  }
}

/** The supervisor refused the request without changing anything. */
export class DesktopSupervisorRequestRejectedError extends Error {
  readonly rejected = true;
  constructor(message: string) {
    super(message);
    this.name = "DesktopSupervisorRequestRejectedError";
  }
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

// All private RPCs share correlation, deadline, disconnect and listener cleanup.
export function requestSupervisor<T>(
  session: PrivateSupervisorSession,
  channel: "status" | "privacy" | "acceleration" | "performance" | "history",
  action: string,
  args: Record<string, unknown> = {},
  timeoutMs: number | null = 120_000,
  onProgress?: (value: Record<string, unknown>) => void
): Promise<T> {
  const { child, nonce } = session;
  if (!child.connected)
    return Promise.reject(
      new Error("Private Desktop supervisor is unavailable.")
    );
  const requestId =
    typeof args.requestId === "string" ? args.requestId : randomUUID();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("disconnect", onExit);
      child.off("error", fail);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onExit = () =>
      fail(
        new DesktopSupervisorRequestInterruptedError(
          "Private Desktop supervisor disconnected during request."
        )
      );
    const onMessage = (value: unknown) => {
      const item = record(value);
      if (
        !item ||
        item.nonce !== nonce ||
        item.requestId !== requestId ||
        item.action !== action
      )
        return;
      if (item.type === `koed.desktop.${channel}.progress`) {
        onProgress?.(item);
        return;
      }
      if (item.type !== `koed.desktop.${channel}.response`) return;
      if (typeof item.error === "string") {
        fail(
          item.rejected === true
            ? new DesktopSupervisorRequestRejectedError(item.error)
            : new Error(item.error)
        );
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      resolve(item.result as T);
    };
    const timer =
      timeoutMs === null
        ? null
        : setTimeout(
            () =>
              fail(
                new DesktopSupervisorRequestInterruptedError(
                  "Private Desktop supervisor request timed out."
                )
              ),
            timeoutMs
          );
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("disconnect", onExit);
    child.once("error", fail);
    try {
      child.send(
        {
          ...args,
          type: `koed.desktop.${channel}.request`,
          nonce,
          requestId,
          action
        },
        (error: Error | null) => {
          if (error) fail(error);
        }
      );
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
