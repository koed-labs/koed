import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshLocalAiRuntime } from "./local-ai-client-refresh.js";
import { localRuntimeRegistrationPath } from "./local-runtime-registration.js";

const homes: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true });
});

const runtimeHome = (): string => {
  const home = mkdtempSync(resolve(tmpdir(), "koed-refresh-test-"));
  homes.push(home);
  const run = resolve(home, "run");
  mkdirSync(run, { mode: 0o700 });
  writeFileSync(
    localRuntimeRegistrationPath(home),
    JSON.stringify({
      protocolVersion: 1,
      url: "http://127.0.0.1:43123",
      authorization: `Bearer ${"a".repeat(43)}`,
      pid: 1234,
      startedAt: "2026-08-19T16:51:41.000Z"
    }),
    { mode: 0o600 }
  );
  return home;
};

describe("Local AI Client capability refresh", () => {
  it("waits for a restarted runtime to publish its registration before checking models", async () => {
    vi.useFakeTimers();
    const home = runtimeHome();
    const path = localRuntimeRegistrationPath(home);
    renameSync(path, path + ".pending");
    const fetch = vi.fn(async () =>
      Response.json({ protocolVersion: 1, publications: [] })
    );
    const result = refreshLocalAiRuntime({ fetch, koedHome: home });
    await vi.advanceTimersByTimeAsync(1500);
    expect(fetch).not.toHaveBeenCalled();
    renameSync(path + ".pending", path);
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toEqual({
      refreshed: true,
      refreshError: null
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("reads the new address and credentials if the previous runtime stopped", async () => {
    vi.useFakeTimers();
    const home = runtimeHome();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(
        new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } })
      )
      .mockResolvedValueOnce(
        Response.json({ protocolVersion: 1, publications: [] })
      );
    const result = refreshLocalAiRuntime({ fetch, koedHome: home });
    await vi.advanceTimersByTimeAsync(1);
    const authorization = "Bearer " + "b".repeat(43);
    writeFileSync(
      localRuntimeRegistrationPath(home),
      JSON.stringify({
        protocolVersion: 1,
        url: "http://127.0.0.1:43210",
        authorization,
        pid: 2345,
        startedAt: new Date().toISOString()
      })
    );
    await vi.advanceTimersByTimeAsync(500);
    expect((await result).refreshed).toBe(true);
    expect(String(fetch.mock.calls[1]?.[0])).toBe(
      "http://127.0.0.1:43210/v1/capabilities/refresh"
    );
    expect(fetch.mock.calls[1]?.[1]?.headers).toMatchObject({ authorization });
  });

  it("stops waiting when registration stays missing and rejects invalid registrations immediately", async () => {
    vi.useFakeTimers();
    const home = runtimeHome();
    const path = localRuntimeRegistrationPath(home);
    rmSync(path);
    const fetch = vi.fn();
    const unavailable = expect(
      refreshLocalAiRuntime({ fetch, koedHome: home })
    ).rejects.toThrow("registration is unavailable");
    await vi.advanceTimersByTimeAsync(10_000);
    await unavailable;
    writeFileSync(path, "{}", { mode: 0o600 });
    await expect(
      refreshLocalAiRuntime({ fetch, koedHome: home })
    ).rejects.toThrow("registration is invalid");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("targets capability refresh to the connecting client", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          JSON.stringify({
            protocolVersion: 1,
            publications: [
              { instanceId: "claude.default", published: true, error: null }
            ]
          })
        )
    );
    await refreshLocalAiRuntime({
      fetch,
      koedHome: runtimeHome(),
      driverId: "claude"
    });
    expect(String(fetch.mock.calls[0]![0])).toBe(
      "http://127.0.0.1:43123/v1/capabilities/refresh?driver=claude"
    );
  });
  it("preserves publication failure context from a 503 response", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            protocolVersion: 1,
            publications: [
              {
                instanceId: "codex.default",
                published: false,
                error: "private backend detail"
              }
            ]
          }),
          { status: 503, headers: { "content-type": "application/json" } }
        )
    );
    await expect(
      refreshLocalAiRuntime({ fetch, koedHome: runtimeHome() })
    ).resolves.toEqual({
      refreshed: false,
      refreshError:
        "Capability publication failed for 1 AI Client instance. Retry Refresh capabilities."
    });
  });

  it("explains rate-limited publication instead of discarding the runtime diagnostic", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            protocolVersion: 1,
            publications: [
              {
                instanceId: "pi.default",
                published: false,
                error: "Rate limit exceeded"
              }
            ]
          }),
          { status: 503 }
        )
    );
    const result = await refreshLocalAiRuntime({
      fetch,
      koedHome: runtimeHome()
    });
    expect(result.refreshed).toBe(false);
    expect(result.refreshError).toContain("rate-limited");
  });

  it("rejects non-ok HTTP responses before accepting payload", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ protocolVersion: 1, publications: [] }), {
          status: 503,
          headers: { "content-type": "application/json" }
        })
    );
    await expect(
      refreshLocalAiRuntime({ fetch, koedHome: runtimeHome() })
    ).resolves.toEqual({
      refreshed: false,
      refreshError:
        "Capability refresh request failed (HTTP 503). Retry Refresh capabilities."
    });
  });
});
