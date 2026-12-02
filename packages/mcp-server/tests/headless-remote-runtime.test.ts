import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readAiClientConnections } from "@koed-labs/shared/ai-client-connections";
import { startHeadlessRemoteLocalAiRuntime } from "../src/headless-remote-runtime.js";
import { LocalAiRuntimeClient } from "../src/local-runtime-client.js";
import type { LocalAiRuntimeServiceFactory } from "../src/local-runtime-server.js";
import { MemoryToolExecutor } from "../src/memory-tool-executor.js";

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

describe("headless remote Local AI Runtime", () => {
  it("uses the shared runtime lifecycle and remote credentials without local backend services", async () => {
    const home = fs.mkdtempSync(
      path.join(os.tmpdir(), "koed-headless-runtime-")
    );
    directories.push(home);
    const localFetch = globalThis.fetch;
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    const authorizationProvider = vi
      .fn<() => Promise<string>>()
      .mockResolvedValue("Bearer remote-secret");
    const close = vi.fn(async () => {});
    const serviceFactory = vi.fn<LocalAiRuntimeServiceFactory>(
      async ({ apiClient, environment, koedHome }) => {
        expect(koedHome).toBe(home);
        expect(environment.MEMORY_API_TOKEN).toBeUndefined();
        expect(environment.MEMORY_HISTORICAL_IMPORT_ENABLED).toBe("false");
        expect(environment.KOED_HEADLESS_FUTURE_CAPTURE_ONLY).toBe("1");
        expect(environment.MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED).toBe(
          "true"
        );
        expect(environment.MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED).toBe("false");
        expect(environment.MEMORY_ANTIGRAVITY_TRANSCRIPT_WATCHER_ENABLED).toBe(
          "true"
        );
        expect(
          environment.MEMORY_ANTIGRAVITY_APP_TRANSCRIPT_WATCHER_ENABLED
        ).toBe("false");
        await apiClient.accessCheck();
        return {
          executor: {
            capabilities: async () => ({ curatedMemoryIntakeAvailable: false }),
            execute: async () => ({ ok: true })
          },
          close
        };
      }
    );
    const runtime = await startHeadlessRemoteLocalAiRuntime({
      descriptor: {
        version: 1,
        backendUrl: "https://memory.example",
        credentialRef: "config/remote-mcp-credentials.json",
        harnesses: ["codex", "claude", "antigravity"],
        futureCaptureOnly: true
      },
      authorizationProvider,
      environment: {
        KOED_HOME: home,
        MEMORY_API_TOKEN: "local-secret",
        MEMORY_HISTORICAL_IMPORT_ENABLED: "true",
        MEMORY_ANTIGRAVITY_APP_TRANSCRIPT_WATCHER_ENABLED: "true"
      },
      serviceFactory
    });
    try {
      expect(runtime.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
      expect(fetch.mock.calls[0]?.[0]).toBe(
        "https://memory.example/v1/access/check"
      );
      const registration = fs.readFileSync(
        path.join(home, "run", "local-ai-runtime.json"),
        "utf8"
      );
      expect(registration).not.toContain("remote-secret");
      expect(registration).not.toContain("local-secret");
      // Starting never connects a client: consented headless setup does, so
      // a descriptor that outlived a removal cannot restart capture.
      expect(readAiClientConnections(home)).toBeNull();
      const runtimeClient = new LocalAiRuntimeClient(
        { KOED_HOME: home },
        localFetch
      );
      const capabilities = await runtimeClient.capabilities();
      expect(capabilities.memoryAnswerTeamBackendAvailable).toBe(false);
      expect(capabilities.supportedTools).not.toContain("memory_workspaces");
      await expect(
        runtimeClient.callTool("memory_workspaces", {}, { cwd: home })
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.close();
    }
    expect(close).toHaveBeenCalledOnce();
  });

  it("discovers Team Workspaces with the delegated grant and rechecks access on each call", async () => {
    const home = fs.mkdtempSync(
      path.join(os.tmpdir(), "koed-headless-runtime-")
    );
    directories.push(home);
    const localFetch = globalThis.fetch;
    const workspaceId = "13d4e450-1374-419f-85e2-5d3383602032";
    let authorized = true;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const authorization = new Headers(init?.headers).get("authorization");
      expect(authorization).toBe("Bearer delegated-oauth");
      switch (new URL(String(input)).pathname) {
        case "/v1/capabilities":
          return Response.json({
            capabilities: {
              "memory.answerTasks": {
                availability: "available",
                version: 2,
                supportedScopes: ["personal", "team"]
              }
            }
          });
        case "/v1/team-context":
          return authorized
            ? Response.json({
                workspaces: [
                  {
                    teamId: "4e790ad8-8cfd-4007-85f6-79e0bc1576e5",
                    teamName: "Product",
                    teamWorkspaceId: workspaceId,
                    teamWorkspaceName: "Development",
                    access: "read"
                  }
                ]
              })
            : Response.json(
                { error: "Team Workspace access is not granted" },
                { status: 403 }
              );
        default:
          throw new Error("Unexpected remote API request");
      }
    });
    vi.stubGlobal("fetch", fetch);
    const environment = { KOED_HOME: home };
    const runtime = await startHeadlessRemoteLocalAiRuntime({
      descriptor: {
        version: 1,
        backendUrl: "https://memory.example",
        credentialRef: "config/remote-mcp-credentials.json",
        harnesses: ["antigravity"],
        futureCaptureOnly: true
      },
      authorizationProvider: async () => "Bearer delegated-oauth",
      allowTeamRuntime: true,
      environment,
      serviceFactory: async ({ apiClient, environment }) => ({
        executor: new MemoryToolExecutor(apiClient, environment),
        close: async () => {}
      })
    });
    try {
      const client = new LocalAiRuntimeClient(environment, localFetch);
      const caller = { cwd: home };
      expect((await client.capabilities()).supportedTools).toContain(
        "memory_workspaces"
      );
      expect(
        await client.callTool("memory_workspaces", {}, caller)
      ).toMatchObject({
        workspaces: [
          {
            team_backend_id: "remote",
            team_workspace_id: workspaceId,
            team_workspace_name: "Development",
            access: "read"
          }
        ],
        unavailable_backends: []
      });
      expect(
        await client.callTool(
          "memory_workspaces",
          { team_backend_id: "other" },
          caller
        )
      ).toMatchObject({
        workspaces: [],
        unavailable_backends: [
          { team_backend_id: "other", reason: "backend_not_registered" }
        ]
      });
      expect(
        fetch.mock.calls.filter(([url]) =>
          String(url).endsWith("/v1/team-context")
        )
      ).toHaveLength(1);
      authorized = false;
      await expect(
        client.callTool(
          "memory_workspaces",
          { team_backend_id: "remote" },
          caller
        )
      ).rejects.toThrow("Koed memory API denied this memory operation.");
    } finally {
      await runtime.close();
    }
  });
});
