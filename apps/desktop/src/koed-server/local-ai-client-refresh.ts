import { fetchBoundedJsonObject } from "@koed-labs/shared";
import {
  LOCAL_AI_RUNTIME_PROTOCOL_VERSION,
  readLocalRuntimeRegistration
} from "./local-runtime-registration.js";

const objectValue = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const validPublication = (value: unknown): boolean => {
  const item = objectValue(value);
  return Boolean(
    item &&
    typeof item.instanceId === "string" &&
    typeof item.published === "boolean" &&
    (item.error === null || typeof item.error === "string")
  );
};

type RefreshInput = {
  fetch: typeof globalThis.fetch;
  koedHome: string;
  driverId?: import("@koed-labs/shared").SupportedMemoryModelDriverId;
};

function requestRefresh(input: RefreshInput, timeoutMs: number) {
  const registration = readLocalRuntimeRegistration(input.koedHome);
  const url = new URL("/v1/capabilities/refresh", registration.url);
  if (input.driverId) url.searchParams.set("driver", input.driverId);
  return fetchBoundedJsonObject(
    input.fetch,
    url,
    {
      method: "POST",
      redirect: "error",
      headers: {
        accept: "application/json",
        authorization: registration.authorization
      }
    },
    { timeoutMs, maxBytes: 512 * 1_024, readErrorBody: true }
  );
}

function runtimeStarting(error: unknown) {
  // Registration reads wrap filesystem errors. Node fetch also wraps socket errors.
  const cause = error instanceof Error && error.cause ? error.cause : error;
  if (!cause || typeof cause !== "object" || !("code" in cause)) return false;
  return (
    cause.code === "ENOENT" ||
    cause.code === "ECONNREFUSED" ||
    cause.code === "ECONNRESET"
  );
}

async function refreshWhenReady(input: RefreshInput) {
  // After a history change, startup status can report a running process before
  // it publishes its loopback address. Read the current registration on each
  // attempt. Keep the original request budget and targeted connection checks.
  const started = Date.now();
  for (;;) {
    try {
      return await requestRefresh(
        input,
        Math.max(1, 30_000 - (Date.now() - started))
      );
    } catch (error) {
      if (
        input.driverId ||
        !runtimeStarting(error) ||
        Date.now() - started >= 10_000
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

export const refreshLocalAiRuntime = async (
  input: RefreshInput
): Promise<{ refreshed: boolean; refreshError: string | null }> => {
  const remote = await refreshWhenReady(input);
  const publications = remote.payload.publications;
  if (!remote.response.ok) {
    const publications = remote.payload.publications;
    if (
      validRefreshPayload(remote.payload, publications) &&
      publications.some(
        (publication) =>
          objectValue(publication)?.published === false &&
          objectValue(publication)?.error === "Rate limit exceeded"
      )
    ) {
      return {
        refreshed: false,
        refreshError:
          "Capability updates are rate-limited by Koed. Wait a minute before checking again."
      };
    }
  }
  if (validRefreshPayload(remote.payload, publications)) {
    const failedCount = publications.filter(
      (publication) => objectValue(publication)?.published !== true
    ).length;
    if (failedCount > 0) {
      return {
        refreshed: false,
        refreshError: `Capability publication failed for ${failedCount} AI Client ${failedCount === 1 ? "instance" : "instances"}. Retry Refresh capabilities.`
      };
    }
  }
  if (!remote.response.ok) {
    return {
      refreshed: false,
      refreshError: `Capability refresh request failed (HTTP ${remote.response.status}). Retry Refresh capabilities.`
    };
  }
  if (!validRefreshPayload(remote.payload, publications)) {
    return {
      refreshed: false,
      refreshError: "Capability refresh returned an invalid response."
    };
  }
  return { refreshed: true, refreshError: null };
};

const validRefreshPayload = (
  payload: Record<string, unknown>,
  publications: unknown
): publications is unknown[] =>
  payload.protocolVersion === LOCAL_AI_RUNTIME_PROTOCOL_VERSION &&
  Array.isArray(publications) &&
  publications.every(validPublication);
