import { randomUUID } from "node:crypto";
import type { MemoryAnswerTask } from "@koed-labs/shared";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import {
  serveStdio,
  type StdioServerHandle
} from "@modelcontextprotocol/server/stdio";
import { afterEach, describe, expect, it, vi } from "vitest";
import releaseManifest from "@koed-labs/koed/package.json" with { type: "json" };
import {
  createKoedMcpServer,
  KOED_MCP_PROTOCOL_VERSION,
  KOED_MCP_SERVER_VERSION,
  resolveKoedMcpServerVersion,
  type McpCallerContextResolver
} from "../src/mcp-server-factory.js";
import {
  LocalAiRuntimeError,
  type LocalAiRuntimeClient
} from "../src/local-runtime-client.js";
import {
  localRuntimeToolNames,
  type LocalRuntimeCallerContext,
  type LocalRuntimeToolName
} from "../src/local-runtime-protocol.js";
import { MEMORY_ANSWER_RETRIEVAL_META } from "../src/index.js";

const connected: Array<{
  client: Client;
  server: StdioServerHandle;
}> = [];

const answerEnvelope = (markdown: string) =>
  expect.stringContaining(
    JSON.stringify({ text: markdown }).slice(1, -1)
  ) as unknown;

const taskRuntime = (
  callTool: LocalAiRuntimeClient["callTool"]
): Pick<
  LocalAiRuntimeClient,
  "startMemoryAnswerTask" | "getMemoryAnswerTask"
> => {
  const tasks = new Map<string, MemoryAnswerTask>();
  return {
    async startMemoryAnswerTask(input, caller, invocationKey, signal) {
      const result = await callTool(
        "memory_answer",
        input,
        caller,
        signal,
        invocationKey
      );
      const now = new Date().toISOString();
      const task: MemoryAnswerTask = {
        id: randomUUID(),
        origin: "mcp",
        invocationKey: invocationKey ?? null,
        questionId: null,
        status: "completed",
        statusMessage: null,
        attemptCount: 1,
        maxAttempts: 1,
        fenceGeneration: 0,
        cancelRequestedAt: null,
        startedAt: now,
        lastProgressAt: now,
        completedAt: now,
        failedAt: null,
        cancelledAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
        result,
        version: 1,
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      };
      tasks.set(task.id, task);
      return task;
    },
    async getMemoryAnswerTask(id) {
      const task = tasks.get(id);
      if (!task) throw new Error("Unknown fixture task.");
      return task;
    }
  };
};

afterEach(async () => {
  for (const pair of connected.splice(0)) {
    await pair.client.close();
    await pair.server.close();
  }
});

const connect = async ({
  curatedMemoryIntakeAvailable = true,
  environment = {},
  clientName = "koed-mcp-v2-test",
  callerContextResolver,
  onToolsChanged,
  capabilities = async () => ({
    protocolVersion: 1 as const,
    curatedMemoryIntakeAvailable,
    supportedTools: localRuntimeToolNames,
    memoryAnswerTeamBackendAvailable: true
  }),
  callTool = vi.fn(async (name: LocalRuntimeToolName) =>
    name === "memory_answer"
      ? { markdown: "Recall completed." }
      : { ok: true, name }
  )
}: {
  curatedMemoryIntakeAvailable?: boolean;
  environment?: NodeJS.ProcessEnv;
  clientName?: string;
  callerContextResolver?: McpCallerContextResolver;
  onToolsChanged?: (names: string[]) => void;
  capabilities?: LocalAiRuntimeClient["capabilities"];
  callTool?: (
    name: LocalRuntimeToolName,
    input: Record<string, unknown>,
    caller: LocalRuntimeCallerContext,
    signal?: AbortSignal
  ) => Promise<Record<string, unknown>>;
} = {}) => {
  const runtimeClient = {
    capabilities,
    callTool,
    ...taskRuntime(callTool)
  } as unknown as LocalAiRuntimeClient;
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = serveStdio(
    (context) =>
      createKoedMcpServer(context, {
        runtimeClient,
        environment,
        callerContextResolver
      }),
    { transport: serverTransport, legacy: "reject" }
  );
  const client = new Client(
    { name: clientName, version: "1.0.0" },
    {
      capabilities: {},
      ...(onToolsChanged
        ? {
            listChanged: {
              tools: {
                onChanged: (_error, tools) => {
                  if (tools) onToolsChanged(tools.map((tool) => tool.name));
                }
              }
            }
          }
        : {}),
      versionNegotiation: { mode: { pin: "2026-07-28" } }
    }
  );
  await client.connect(clientTransport);
  connected.push({ client, server });
  return { client, callTool };
};

describe("Koed MCP 2026-07-28 protocol", () => {
  it("presents completed recall as readable text without diagnostics or structured duplicates", async () => {
    const { client } = await connect({
      callTool: async () => ({
        markdown: "The dish was **huevos rotos**.",
        localMemoryWorker: {
          jobId: "private-job",
          tokenUsage: { inputTokens: 41067 }
        },
        retrieval: { evidenceCount: 1 },
        citations: [{ sourceId: "private-source" }],
        evidence: ["private evidence"]
      })
    });
    const result = await client.callTool({
      name: "memory_answer",
      arguments: { query: "dinner" }
    });
    expect(result.content).toEqual([
      { type: "text", text: answerEnvelope("The dish was **huevos rotos**.") }
    ]);
    expect(result.structuredContent).toMatchObject({
      status: "completed",
      task_id: expect.any(String) as unknown
    });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(JSON.stringify(result)).not.toContain("41067");
    // Observers keep retrieval counts without the model seeing them.
    expect(result._meta?.[MEMORY_ANSWER_RETRIEVAL_META]).toEqual({
      evidenceCount: 1
    });
  });

  it("preserves readable worker failure text and escapes recalled tags", async () => {
    const { client } = await connect({
      callTool: async () => ({
        localMemoryWorker: {
          displayMessage: "Resource limit reached. <Try a narrower question>.",
          usedFallback: true,
          jobId: "private-job"
        }
      })
    });
    const result = await client.callTool({
      name: "memory_answer",
      arguments: { query: "dinner" }
    });
    const block = result.content[0] as { text: string };
    expect(JSON.parse(block.text) as unknown).toMatchObject({
      answer: { text: "Resource limit reached. <Try a narrower question>." }
    });
    expect(block.text).not.toMatch(/<Try a narrower question>|private-job/);
    expect(result.structuredContent).toMatchObject({ status: "completed" });
  });

  it("returns throttle origin and retry timing in MCP error content", async () => {
    const { client } = await connect({
      callTool: async () => {
        throw new LocalAiRuntimeError(
          "Remote Team Backend request limit reached. Retry later.",
          429,
          7000,
          "remote"
        );
      }
    });
    const result = await client.callTool({
      name: "memory_answer",
      arguments: { query: "dinner" }
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: "Remote Team Backend request limit reached. Retry later.",
      statusCode: 429,
      retryAfterMs: 7000,
      rateLimitSource: "remote"
    });
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(result.structuredContent, null, 2) }
    ]);
  });
  it("advertises the Koed release independently from its protocol version", () => {
    expect(KOED_MCP_SERVER_VERSION).toBe(releaseManifest.version);
    expect(KOED_MCP_PROTOCOL_VERSION).toBe("2026-07-28");
    expect(resolveKoedMcpServerVersion({ version: "1.2.3-beta.1" })).toBe(
      "1.2.3-beta.1"
    );
    expect(() => resolveKoedMcpServerVersion({ version: "01.2.3" })).toThrow(
      /valid SemVer/
    );
    expect(() =>
      resolveKoedMcpServerVersion({ version: "1.2.3-foo..bar" })
    ).toThrow(/valid SemVer/);
    expect(() => resolveKoedMcpServerVersion({ version: "unknown" })).toThrow(
      /valid SemVer/
    );
  });

  it("negotiates through server/discover and returns deterministic cacheable tools", async () => {
    const { client } = await connect();

    expect(client.getServerVersion()).toMatchObject({
      name: "koed-mcp",
      version: releaseManifest.version
    });
    expect(client.getProtocolEra()).toBe("modern");
    expect(client.getDiscoverResult()).toMatchObject({
      supportedVersions: ["2026-07-28"]
    });
    const first = await client.listTools();
    const second = await client.listTools();
    expect(first.tools.map((tool) => tool.name)).toEqual([
      "memory_answer",
      "memory_answer_result",
      "memory_answer_cancel",
      "memory_answer_evidence",
      "memory_workspaces",
      "memory_intake_propose"
    ]);
    expect(second).toEqual(first);
    expect(first).toMatchObject({
      ttlMs: 30_000,
      cacheScope: "private"
    });
  });

  it("gates Curated Memory and diagnostic tools by capability and configuration", async () => {
    const { client } = await connect({
      curatedMemoryIntakeAvailable: false,
      environment: {
        MEMORY_EXPOSE_DIAGNOSTIC_MEMORY_TOOLS: "true",
        MEMORY_EXPOSE_LOW_LEVEL_MEMORY_TOOLS: "true"
      }
    });
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual([
      "memory_answer",
      "memory_answer_result",
      "memory_answer_cancel",
      "memory_answer_evidence",
      "memory_workspaces",
      "memory_access_check",
      "memory_search",
      "memory_expand"
    ]);
  });

  it("forwards Workspace discovery and explicit Team backend selection through MCP", async () => {
    const { client, callTool } = await connect();
    const discovery = (await client.listTools()).tools.find(
      (tool) => tool.name === "memory_workspaces"
    );
    expect(discovery?.description).toContain(
      "discover authorized Team Workspaces"
    );
    await client.callTool({
      name: "memory_workspaces",
      arguments: { team_backend_id: "enrolled-backend" }
    });
    expect(callTool).toHaveBeenCalledWith(
      "memory_workspaces",
      { team_backend_id: "enrolled-backend" },
      expect.any(Object),
      expect.anything(),
      expect.any(String)
    );
    await client.callTool({
      name: "memory_answer",
      arguments: {
        query: "What dinner did the Team share?",
        search_domain: "global",
        team_workspace_id: "11111111-1111-4111-8111-111111111111",
        team_backend_id: "enrolled-backend"
      }
    });
    expect(callTool).toHaveBeenLastCalledWith(
      "memory_answer",
      expect.objectContaining({
        team_backend_id: "enrolled-backend",
        team_workspace_id: "11111111-1111-4111-8111-111111111111"
      }),
      expect.any(Object),
      expect.anything(),
      expect.any(String)
    );
  });

  it("starts in degraded mode and recovers when Koed becomes available", async () => {
    const callTool = vi
      .fn()
      .mockRejectedValueOnce(new Error("runtime is starting"))
      .mockResolvedValue({ ok: true, markdown: "Recall completed." });
    const capabilities = vi
      .fn()
      .mockRejectedValueOnce(new Error("runtime is starting"))
      .mockResolvedValue({
        protocolVersion: 1 as const,
        curatedMemoryIntakeAvailable: true,
        supportedTools: localRuntimeToolNames,
        memoryAnswerTeamBackendAvailable: true
      });
    const runtimeClient = {
      capabilities,
      callTool,
      ...taskRuntime(callTool)
    } as unknown as LocalAiRuntimeClient;
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const server = serveStdio(
      (context) => createKoedMcpServer(context, { runtimeClient }),
      { transport: serverTransport, legacy: "serve" }
    );
    const client = new Client(
      { name: "unavailable-koed-test", version: "1.0.0" },
      { capabilities: {}, versionNegotiation: { mode: "legacy" } }
    );

    await expect(client.connect(clientTransport)).resolves.toBeUndefined();
    await expect(client.listTools()).resolves.toMatchObject({
      tools: [
        { name: "memory_answer" },
        { name: "memory_answer_result" },
        { name: "memory_answer_cancel" },
        { name: "memory_answer_evidence" }
      ]
    });

    await expect(
      client.callTool({
        name: "memory_answer",
        arguments: { query: "Can Koed recall this?" }
      })
    ).resolves.toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringContaining(
            "acceptance could not be confirmed"
          ) as unknown
        }
      ]
    });

    await expect(
      client.callTool({
        name: "memory_answer",
        arguments: { query: "Can Koed recall this now?" }
      })
    ).resolves.toMatchObject({
      content: [{ type: "text", text: answerEnvelope("Recall completed.") }]
    });
    await expect(client.listTools()).resolves.toMatchObject({
      tools: [
        { name: "memory_answer" },
        { name: "memory_answer_result" },
        { name: "memory_answer_cancel" },
        { name: "memory_answer_evidence" },
        { name: "memory_workspaces" },
        { name: "memory_intake_propose" }
      ]
    });
    await expect(
      client.callTool({
        name: "memory_intake_propose",
        arguments: {
          proposed_claim: "Remember this after Koed reconnects."
        }
      })
    ).resolves.toMatchObject({ structuredContent: { ok: true } });
    expect(capabilities).toHaveBeenCalledTimes(2);
    expect(callTool).toHaveBeenCalledTimes(3);
    await client.close();
    await server.close();
  });

  it("advertises only Personal Memory recall when Team is unavailable", async () => {
    const { client } = await connect({
      capabilities: async () => ({
        protocolVersion: 1,
        curatedMemoryIntakeAvailable: true,
        supportedTools: localRuntimeToolNames.filter(
          (name) => name !== "memory_workspaces"
        ),
        memoryAnswerTeamBackendAvailable: false
      })
    });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).not.toContain("memory_workspaces");
    const answer = tools.find((tool) => tool.name === "memory_answer");
    expect(answer?.inputSchema.properties).toHaveProperty("query");
    expect(answer?.inputSchema.properties).not.toHaveProperty(
      "team_workspace_id"
    );
    expect(answer?.inputSchema.properties).not.toHaveProperty(
      "team_backend_id"
    );
    expect(answer?.description).not.toContain("memory_workspaces");
    await expect(
      client.callTool({
        name: "memory_answer",
        arguments: { query: "Personal recall?", search_domain: "global" }
      })
    ).resolves.toMatchObject({
      content: [{ type: "text", text: answerEnvelope("Recall completed.") }]
    });
  });

  it("answers the handshake before slow capabilities and adds gated tools later", async () => {
    let resolveCapabilities!: (
      value: Awaited<ReturnType<LocalAiRuntimeClient["capabilities"]>>
    ) => void;
    const capabilities = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<LocalAiRuntimeClient["capabilities"]>>>(
          (resolve) => {
            resolveCapabilities = resolve;
          }
        )
    );
    const callTool = vi.fn(async () => ({ markdown: "Recall completed." }));
    const runtimeClient = {
      capabilities,
      callTool,
      ...taskRuntime(callTool)
    } as unknown as LocalAiRuntimeClient;
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const server = serveStdio(
      (context) =>
        createKoedMcpServer(context, { runtimeClient, capabilityWaitMs: 10 }),
      { transport: serverTransport, legacy: "serve" }
    );
    const changedTools: string[][] = [];
    const client = new Client(
      { name: "slow-koed-test", version: "1.0.0" },
      {
        capabilities: {},
        versionNegotiation: { mode: "legacy" },
        listChanged: {
          tools: {
            onChanged: (_error, tools) => {
              if (tools) changedTools.push(tools.map((tool) => tool.name));
            }
          }
        }
      }
    );
    connected.push({ client, server });

    await expect(client.connect(clientTransport)).resolves.toBeUndefined();
    const openingTools = (await client.listTools()).tools;
    expect(openingTools.map((tool) => tool.name)).toEqual([
      "memory_answer",
      "memory_answer_result",
      "memory_answer_cancel",
      "memory_answer_evidence"
    ]);
    expect(openingTools[0]?.inputSchema.properties).not.toHaveProperty(
      "team_backend_id"
    );
    await expect(
      client.callTool({
        name: "memory_answer",
        arguments: { query: "Can Koed recall this while it starts?" }
      })
    ).resolves.toMatchObject({
      content: [{ type: "text", text: answerEnvelope("Recall completed.") }]
    });

    resolveCapabilities({
      protocolVersion: 1,
      curatedMemoryIntakeAvailable: true,
      supportedTools: localRuntimeToolNames,
      memoryAnswerTeamBackendAvailable: true
    });
    await vi.waitFor(() =>
      expect(changedTools.at(-1)).toEqual(
        expect.arrayContaining(["memory_workspaces", "memory_intake_propose"])
      )
    );
    const discoveredTools = (await client.listTools()).tools;
    expect(discoveredTools.map((tool) => tool.name)).toEqual([
      "memory_answer",
      "memory_answer_result",
      "memory_answer_cancel",
      "memory_answer_evidence",
      "memory_workspaces",
      "memory_intake_propose"
    ]);
    expect(discoveredTools[0]?.inputSchema.properties).toHaveProperty(
      "team_workspace_id"
    );
    expect(discoveredTools[0]?.inputSchema.properties).toHaveProperty(
      "team_backend_id"
    );
    // The tool call above must not start a second discovery while the
    // opening one is still in flight.
    expect(capabilities).toHaveBeenCalledTimes(1);
  });

  it("recovers when background capability discovery fails", async () => {
    let rejectCapabilities!: (error: Error) => void;
    const capabilities = vi
      .fn<LocalAiRuntimeClient["capabilities"]>()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectCapabilities = reject;
          })
      )
      .mockResolvedValue({
        protocolVersion: 1,
        curatedMemoryIntakeAvailable: true,
        supportedTools: localRuntimeToolNames,
        memoryAnswerTeamBackendAvailable: true
      });
    const callTool = vi
      .fn()
      .mockRejectedValueOnce(new Error("runtime is starting"))
      .mockResolvedValue({ markdown: "Recall completed." });
    const runtimeClient = {
      capabilities,
      callTool,
      ...taskRuntime(callTool)
    } as unknown as LocalAiRuntimeClient;
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const server = serveStdio(
      (context) =>
        createKoedMcpServer(context, { runtimeClient, capabilityWaitMs: 10 }),
      { transport: serverTransport, legacy: "serve" }
    );
    const client = new Client(
      { name: "failed-discovery-koed-test", version: "1.0.0" },
      { capabilities: {}, versionNegotiation: { mode: "legacy" } }
    );
    connected.push({ client, server });

    await expect(client.connect(clientTransport)).resolves.toBeUndefined();
    rejectCapabilities(new Error("Koed local AI runtime request timed out"));
    // Let the rejected discovery settle before the first tool call.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(
      client.callTool({
        name: "memory_answer",
        arguments: { query: "Can Koed recall this?" }
      })
    ).resolves.toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringContaining(
            "acceptance could not be confirmed"
          ) as unknown
        }
      ]
    });
    await expect(
      client.callTool({
        name: "memory_answer",
        arguments: { query: "Can Koed recall this now?" }
      })
    ).resolves.toMatchObject({
      content: [{ type: "text", text: answerEnvelope("Recall completed.") }]
    });
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["memory_workspaces", "memory_intake_propose"])
    );
    expect(capabilities).toHaveBeenCalledTimes(2);
  });

  it("keeps legacy recall available and fails fast for new Team input on older runtimes", async () => {
    const callTool = vi.fn(async () => ({ markdown: "Existing recall works" }));
    const { client } = await connect({
      capabilities: async () => ({
        protocolVersion: 1,
        curatedMemoryIntakeAvailable: false
      }),
      callTool
    });
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      "memory_answer",
      "memory_answer_result",
      "memory_answer_cancel",
      "memory_answer_evidence"
    ]);
    await expect(
      client.callTool({
        name: "memory_answer",
        arguments: { query: "Existing memory?" }
      })
    ).resolves.toMatchObject({
      content: [{ type: "text", text: answerEnvelope("Existing recall works") }]
    });
    callTool.mockClear();
    await expect(
      client.callTool({
        name: "memory_answer",
        arguments: {
          query: "Team memory?",
          team_workspace_id: "11111111-1111-4111-8111-111111111111",
          team_backend_id: "enrolled-backend"
        }
      })
    ).resolves.toMatchObject({
      isError: true,
      content: [
        { text: expect.stringContaining("Restart the runtime") as unknown }
      ]
    });
    expect(callTool).not.toHaveBeenCalled();
  });

  it.each([
    { runtime: "older", message: "does not support this Team recall feature" },
    { runtime: "Personal-only", message: "Team recall is unavailable" }
  ])(
    "refreshes the tool list when a $runtime runtime replaces the Team runtime",
    async ({ runtime, message }) => {
      const callTool = vi.fn(async () => ({}));
      const capabilities = vi
        .fn<LocalAiRuntimeClient["capabilities"]>()
        .mockResolvedValueOnce({
          protocolVersion: 1,
          curatedMemoryIntakeAvailable: false,
          supportedTools: localRuntimeToolNames,
          memoryAnswerTeamBackendAvailable: true
        })
        .mockResolvedValue({
          protocolVersion: 1,
          curatedMemoryIntakeAvailable: false,
          ...(runtime === "Personal-only"
            ? {
                supportedTools: localRuntimeToolNames.filter(
                  (name) => name !== "memory_workspaces"
                ),
                memoryAnswerTeamBackendAvailable: false
              }
            : {})
        });
      const onToolsChanged = vi.fn();
      const { client } = await connect({
        capabilities,
        callTool,
        onToolsChanged
      });
      expect(
        (await client.listTools()).tools.map((tool) => tool.name)
      ).toContain("memory_workspaces");
      await expect(
        client.callTool({ name: "memory_workspaces", arguments: {} })
      ).resolves.toMatchObject({
        isError: true,
        content: [
          {
            text: expect.stringContaining(message) as unknown
          }
        ]
      });
      expect(callTool).not.toHaveBeenCalled();
      await vi.waitFor(() =>
        expect(onToolsChanged).toHaveBeenCalledWith([
          "memory_answer",
          "memory_answer_result",
          "memory_answer_cancel",
          "memory_answer_evidence"
        ])
      );
      const { tools } = await client.listTools(undefined, {
        cacheMode: "refresh"
      });
      expect(tools.map((tool) => tool.name)).not.toContain("memory_workspaces");
      const answer = tools.find((tool) => tool.name === "memory_answer");
      expect(answer?.inputSchema.properties).not.toHaveProperty(
        "team_workspace_id"
      );
      expect(answer?.inputSchema.properties).not.toHaveProperty(
        "team_backend_id"
      );
    }
  );

  it("forwards per-request caller metadata without injecting it into recall text", async () => {
    const callTool = vi.fn(
      async (
        name: LocalRuntimeToolName,
        input: Record<string, unknown>,
        caller: LocalRuntimeCallerContext
      ) => ({ markdown: "Recall completed.", name, input, caller })
    );
    const { client } = await connect({ callTool });
    const result = await client.callTool({
      name: "memory_answer",
      arguments: {
        query: "What did the team decide?",
        search_domain: "global"
      }
    });

    expect(callTool.mock.calls[0]![1]).toEqual({
      query: "What did the team decide?",
      response_detail: "with_evidence",
      search_domain: "global",
      limit: 10,
      include_evidence: false
    });
    expect(callTool.mock.calls[0]![2]).toMatchObject({
      cwd: process.cwd(),
      protocolVersion: "2026-07-28",
      clientInfo: { name: "koed-mcp-v2-test", version: "1.0.0" }
    });
    expect(result.content).toEqual([
      { type: "text", text: answerEnvelope("Recall completed.") }
    ]);
    expect(result.structuredContent).toMatchObject({ status: "completed" });
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("validates and forwards bounded retrieval hints", async () => {
    const { client, callTool } = await connect();

    await client.callTool({
      name: "memory_answer",
      arguments: {
        query: "Which exact migration was discussed?",
        retrieval_hints: {
          exact: ["0027_mute_ozymandias"],
          semantic: ["database migration decision"]
        }
      }
    });

    expect(callTool).toHaveBeenCalledWith(
      "memory_answer",
      expect.objectContaining({
        retrieval_hints: {
          exact: ["0027_mute_ozymandias"],
          semantic: ["database migration decision"]
        }
      }),
      expect.any(Object),
      expect.any(AbortSignal),
      expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f-]{27}:[0-9]+$/)
    );
  });

  it("uses each Conversation directory independently of the adapter launch directory", async () => {
    const callTool = vi.fn(async () => ({ markdown: "Recall completed." }));
    const { client } = await connect({
      callTool,
      environment: { KOED_MCP_CWD: "/managed/initial" }
    });
    await Promise.all(
      ["/work/project-a", "/work/project-b/package"].map((cwd) =>
        client.callTool({
          name: "memory_answer",
          arguments: {
            query: cwd,
            conversation_cwd: cwd,
            project_id: "explicit-project"
          }
        })
      )
    );
    for (const [, input, caller] of vi.mocked(
      callTool as LocalAiRuntimeClient["callTool"]
    ).mock.calls) {
      expect(caller.cwd).toBe(input.query);
      expect(input.project_id).toBe("explicit-project");
      expect(input).not.toHaveProperty("conversation_cwd");
    }
    await client.callTool({
      name: "memory_answer",
      arguments: { query: "A later call does not inherit either folder" }
    });
    expect(callTool).toHaveBeenLastCalledWith(
      "memory_answer",
      expect.any(Object),
      expect.objectContaining({ cwd: "/managed/initial" }),
      expect.any(AbortSignal),
      expect.any(String)
    );
  });

  it.each(["", "relative/folder", "/nul\0path"])(
    "does not fall back to the process directory for invalid Conversation context (%s)",
    async (conversation_cwd) => {
      const { client, callTool } = await connect();
      await expect(
        client.callTool({
          name: "memory_answer",
          arguments: { query: "decision", conversation_cwd }
        })
      ).resolves.toMatchObject({ isError: true });
      expect(callTool).not.toHaveBeenCalled();
    }
  );

  it("uses Codex's per-request workspace when an IDE has not run the hook", async () => {
    const callTool = vi.fn(async () => ({ markdown: "Recall completed." }));
    const { client } = await connect({ callTool });
    await Promise.all(
      ["/repo/alpha", "/repo/beta"].map((root) =>
        client.callTool({
          name: "memory_answer",
          arguments: { query: root },
          _meta: { "x-codex-turn-metadata": { workspaces: { [root]: {} } } }
        })
      )
    );
    for (const [, input, caller] of vi.mocked(
      callTool as LocalAiRuntimeClient["callTool"]
    ).mock.calls)
      expect(caller.cwd).toBe(input.query);
  });

  it.each([
    undefined,
    { workspaces: {} },
    { workspaces: { "/repo/alpha": {}, "/repo/beta": {} } }
  ])(
    "keeps Global repository context unknown for unbound Codex workspaces (%j)",
    async (turn) => {
      const { client, callTool } = await connect({ clientName: "codex" });
      const result = await client.callTool({
        name: "memory_answer",
        arguments: { query: "decision", search_domain: "global" },
        _meta: {
          threadId: "native-conversation",
          ...(turn ? { "x-codex-turn-metadata": turn } : {})
        }
      });
      expect(result.isError).not.toBe(true);
      expect(callTool).toHaveBeenCalledWith(
        "memory_answer",
        expect.objectContaining({ repository_context: null }),
        expect.objectContaining({
          conversation: {
            externalSessionId: "native-conversation",
            sourceRuntime: "codex-cli"
          }
        }),
        expect.any(AbortSignal),
        expect.any(String)
      );
    }
  );

  it.each(["hook", "managed", "workspace", "trusted"])(
    "keeps known Global caller context available for repository discovery (%s)",
    async (source) => {
      const cwd = "/repo/current";
      const { client, callTool } = await connect({
        clientName: "codex",
        environment: source === "managed" ? { KOED_MCP_CWD: cwd } : {},
        ...(source === "trusted"
          ? {
              callerContextResolver: ({
                defaultContext
              }: Parameters<McpCallerContextResolver>[0]) => ({
                ...defaultContext,
                cwd
              })
            }
          : {})
      });
      const result = await client.callTool({
        name: "memory_answer",
        arguments: {
          query: "decision",
          search_domain: "global",
          ...(source === "hook" ? { conversation_cwd: cwd } : {})
        },
        ...(source === "workspace"
          ? {
              _meta: { "x-codex-turn-metadata": { workspaces: { [cwd]: {} } } }
            }
          : {})
      });
      expect(result.isError).not.toBe(true);
      const [, input, caller] = vi.mocked(
        callTool as LocalAiRuntimeClient["callTool"]
      ).mock.calls[0]!;
      expect(input.repository_context).toBeUndefined();
      expect(caller.cwd).toBe(cwd);
    }
  );

  it.each([
    null,
    {
      kind: "local_project",
      key: "named_a",
      originatingDeviceId: "test-device",
      reason: "manual",
      root: null,
      branch: null,
      checkoutId: null,
      selectedRemote: null,
      anchorDisplay: null
    }
  ])(
    "preserves explicit Global repository context without a Codex workspace (%j)",
    async (repository_context) => {
      const { client, callTool } = await connect({ clientName: "codex" });
      const result = await client.callTool({
        name: "memory_answer",
        arguments: {
          query: "decision",
          search_domain: "global",
          repository_context
        }
      });
      expect(result.isError).not.toBe(true);
      expect(
        vi.mocked(callTool as LocalAiRuntimeClient["callTool"]).mock
          .calls[0]![1].repository_context
      ).toEqual(repository_context);
    }
  );

  it("passes native Conversation identity independently of workspace ambiguity and keeps explicit targets available", async () => {
    const callTool = vi.fn(async () => ({ markdown: "Recall completed." }));
    const { client } = await connect({ callTool });
    const _meta = {
      threadId: "native-conversation",
      "x-codex-turn-metadata": {
        workspaces: { "/repo/alpha": {}, "/repo/beta": {} }
      }
    };
    const unknown = await client.callTool({
      name: "memory_answer",
      arguments: { query: "decision" },
      _meta
    });
    expect(unknown.isError).not.toBe(true);
    expect(callTool).toHaveBeenLastCalledWith(
      "memory_answer",
      expect.any(Object),
      expect.objectContaining({
        conversation: {
          externalSessionId: "native-conversation",
          sourceRuntime: "codex-cli"
        }
      }),
      expect.any(AbortSignal),
      expect.any(String)
    );
    await client.callTool({
      name: "memory_answer",
      arguments: { query: "global decision", search_domain: "global" },
      _meta
    });
    expect(callTool).toHaveBeenLastCalledWith(
      "memory_answer",
      expect.objectContaining({
        search_domain: "global",
        repository_context: null
      }),
      expect.any(Object),
      expect.any(AbortSignal),
      expect.any(String)
    );
    await client.callTool({
      name: "memory_answer",
      arguments: { query: "explicit decision", project_id: "/repo/beta" },
      _meta
    });
    expect(callTool).toHaveBeenLastCalledWith(
      "memory_answer",
      expect.objectContaining({ project_id: "/repo/beta" }),
      expect.any(Object),
      expect.any(AbortSignal),
      expect.any(String)
    );
    await client.callTool({
      name: "memory_answer",
      arguments: {
        query: "hook identifies active folder",
        conversation_cwd: "/repo/alpha/package"
      },
      _meta
    });
    expect(callTool).toHaveBeenLastCalledWith(
      "memory_answer",
      expect.any(Object),
      expect.objectContaining({ cwd: "/repo/alpha/package" }),
      expect.any(AbortSignal),
      expect.any(String)
    );
  });

  it("allows a trusted transport to bind caller cwd without losing protocol metadata", async () => {
    const callTool = vi.fn(
      async (
        _name: LocalRuntimeToolName,
        _input: Record<string, unknown>,
        caller: LocalRuntimeCallerContext
      ) => ({ markdown: "Recall completed.", caller })
    );
    const { client } = await connect({
      callTool,
      callerContextResolver: ({ defaultContext }) => ({
        ...defaultContext,
        cwd: "/benchmark/project-a"
      })
    });

    const result = await client.callTool({
      name: "memory_answer",
      arguments: {
        query: "Use the trial Project.",
        conversation_cwd: "/ignored/by/trusted/transport"
      }
    });

    expect(callTool.mock.calls[0]![2]).toMatchObject({
      cwd: "/benchmark/project-a",
      protocolVersion: "2026-07-28",
      clientInfo: { name: "koed-mcp-v2-test", version: "1.0.0" }
    });
    expect(result.structuredContent).toMatchObject({ status: "completed" });
  });

  it.each(["claude-code", "antigravity-cli", "antigravity-app"] as const)(
    "preserves overlapping same-folder %s native Conversations per invocation",
    async (sourceRuntime) => {
      const callTool = vi.fn(async () => ({ markdown: "Recall completed." }));
      const { client } = await connect({ callTool });
      await Promise.all(
        ["first", "second"].map((conversation_id) =>
          client.callTool({
            name: "memory_answer",
            arguments: {
              query: conversation_id,
              conversation_cwd: "/shared/folder",
              conversation_id,
              conversation_source: sourceRuntime
            }
          })
        )
      );
      expect(callTool).toHaveBeenCalledTimes(2);
      for (const [, input, caller] of vi.mocked(
        callTool as LocalAiRuntimeClient["callTool"]
      ).mock.calls) {
        expect(caller).toMatchObject({
          cwd: "/shared/folder",
          conversation: {
            externalSessionId: input.query,
            sourceRuntime
          }
        });
        expect(input).not.toHaveProperty("conversation_id");
        expect(input).not.toHaveProperty("conversation_source");
      }
    }
  );

  it("keeps Conversation context off the tool schema and recalls with the trusted binding", async () => {
    const callTool = vi.fn(async () => ({ markdown: "Recall completed." }));
    const conversation = { sessionId: "e19cf47b-a553-4043-9bb5-c02134392c4a" };
    const { client } = await connect({
      callTool,
      callerContextResolver: ({ defaultContext }) => ({
        ...defaultContext,
        conversation
      })
    });
    const answer = (await client.listTools()).tools.find(
      (tool) => tool.name === "memory_answer"
    );
    expect(answer?.inputSchema.properties).toHaveProperty("query");
    for (const field of [
      "conversation_id",
      "conversation_source",
      "conversation_cwd"
    ]) {
      expect(answer?.inputSchema.properties).not.toHaveProperty(field);
    }
    const result = await client.callTool({
      name: "memory_answer",
      arguments: {
        query: "Recall the Project decision.",
        conversation_source: "codex-cli"
      }
    });
    expect(result.isError).not.toBe(true);
    expect(callTool).toHaveBeenCalledWith(
      "memory_answer",
      expect.objectContaining({ query: "Recall the Project decision." }),
      expect.objectContaining({ conversation }),
      expect.any(AbortSignal),
      expect.any(String)
    );
  });

  it("rejects a native binding that conflicts with trusted caller context", async () => {
    const callTool = vi.fn(async () => ({ markdown: "Recall completed." }));
    const { client } = await connect({
      callTool,
      callerContextResolver: ({ defaultContext }) => ({
        ...defaultContext,
        conversation: { externalSessionId: "trusted", sourceRuntime: "pi" }
      })
    });
    const result = await client.callTool({
      name: "memory_answer",
      arguments: {
        query: "decision",
        conversation_id: "different",
        conversation_source: "pi"
      }
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      "conflicting Conversation"
    );
    expect(callTool).not.toHaveBeenCalled();
  });

  it("keeps one adapter connection independent from another", async () => {
    const callTool = vi.fn(async () => ({ markdown: "Recall completed." }));
    const first = await connect({ callTool });
    const second = await connect({ callTool });

    await first.client.close();
    await expect(
      second.client.callTool({
        name: "memory_answer",
        arguments: { query: "The second adapter remains available." }
      })
    ).resolves.toMatchObject({
      content: [{ type: "text", text: answerEnvelope("Recall completed.") }]
    });
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("cancels active runtime work when the shared stdio connection closes", async () => {
    let observedSignal: AbortSignal | undefined;
    const callTool = vi.fn(
      async (
        _name: LocalRuntimeToolName,
        _input: Record<string, unknown>,
        _caller: LocalRuntimeCallerContext,
        signal?: AbortSignal
      ) => {
        observedSignal = signal;
        await new Promise<void>((_resolve, reject) =>
          signal?.addEventListener(
            "abort",
            () => reject(new Error("runtime cancelled")),
            { once: true }
          )
        );
        return { ok: true };
      }
    );
    const { client } = await connect({ callTool });
    const pending = client.callTool({
      name: "memory_answer",
      arguments: { query: "cancel me" }
    });
    await vi.waitFor(() => expect(observedSignal).toBeDefined());
    await client.close();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(observedSignal?.aborted).toBe(true));
  });

  it("retains Codex initialize identity and the current Conversation directory", async () => {
    const callTool = vi.fn(async () => ({ markdown: "Recall completed." }));
    const runtimeClient = {
      capabilities: async () => ({
        protocolVersion: 1 as const,
        curatedMemoryIntakeAvailable: false
      }),
      callTool,
      ...taskRuntime(callTool)
    } as unknown as LocalAiRuntimeClient;
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const server = serveStdio(
      (context) => createKoedMcpServer(context, { runtimeClient }),
      { transport: serverTransport, legacy: "serve" }
    );
    const client = new Client(
      { name: "codex-mcp-client", version: "1.0.0" },
      {
        capabilities: {},
        versionNegotiation: { mode: "legacy" }
      }
    );
    await client.connect(clientTransport);
    await expect(
      client.callTool({
        name: "memory_answer",
        arguments: {
          query: "Can this AI Client recall memory?",
          conversation_cwd: "/work/codex-vscode"
        }
      })
    ).resolves.toMatchObject({
      content: [{ type: "text", text: answerEnvelope("Recall completed.") }]
    });
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith(
      "memory_answer",
      expect.not.objectContaining({ conversation_cwd: "/work/codex-vscode" }),
      expect.objectContaining({
        cwd: "/work/codex-vscode",
        clientInfo: { name: "codex-mcp-client", version: "1.0.0" },
        protocolVersion: "2025-11-25"
      }),
      expect.any(AbortSignal),
      expect.any(String)
    );
    await client.close();
    await server.close();
  });
});
