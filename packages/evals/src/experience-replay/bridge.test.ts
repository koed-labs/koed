import { randomUUID } from "node:crypto";
import type { MemoryAnswerTask } from "@koed-labs/shared";
import {
  Client,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client";
import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalAiRuntimeClient } from "@koed-labs/mcp-server/runtime-contracts";
import {
  isBenchmarkDockerPeer,
  resolveDockerBridgeHost,
  startBenchmarkBridge,
  type BenchmarkBridgeHandle
} from "./bridge.js";
import { collectBridgeTelemetry } from "./bridge-telemetry.js";
import { callSmokeMemoryAnswer } from "./deterministic-smoke-runtime.js";

const open: BenchmarkBridgeHandle[] = [];
let trialWorkspaceRoot: string;
let projectCwd: string;

beforeEach(async () => {
  trialWorkspaceRoot = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "koed-replay-bridge-"))
  );
  projectCwd = path.join(trialWorkspaceRoot, "task-a");
  await mkdir(projectCwd);
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((bridge) => bridge.close()));
  await rm(trialWorkspaceRoot, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const secondSource = {
  text: "second fixture source ".repeat(1_500) + "exact ending"
};

const start = async (
  options: Partial<Parameters<typeof startBenchmarkBridge>[0]> | string = {}
) => {
  const tasks = new Map<string, MemoryAnswerTask>();
  const startMemoryAnswerTask = vi.fn<
    LocalAiRuntimeClient["startMemoryAnswerTask"]
  >(async (input, _caller, invocationKey) => {
    const timestamp = new Date().toISOString();
    const task: MemoryAnswerTask = {
      id: randomUUID(),
      origin: "mcp",
      invocationKey: invocationKey ?? null,
      questionId: null,
      status: "completed",
      statusMessage: null,
      attemptCount: 1,
      maxAttempts: 1,
      fenceGeneration: 1,
      cancelRequestedAt: null,
      startedAt: timestamp,
      lastProgressAt: timestamp,
      completedAt: timestamp,
      failedAt: null,
      cancelledAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      version: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      result: {
        markdown: `Recalled memory for ${String(input.query)}.`,
        evidence: [{ text: "first fixture source" }, secondSource],
        retrieval: { evidenceCount: 2, stages: [{ name: "dense" }] },
        localMemoryWorker: { memoryStatus: "found" }
      }
    };
    tasks.set(task.id, task);
    return task;
  });
  const getMemoryAnswerTask = vi.fn<
    LocalAiRuntimeClient["getMemoryAnswerTask"]
  >(async (id) => {
    const task = tasks.get(id);
    if (!task) throw new Error("Unknown fixture task");
    return task;
  });
  const runtimeClient = {
    capabilities: async () => ({
      protocolVersion: 1 as const,
      curatedMemoryIntakeAvailable: false
    }),
    startMemoryAnswerTask,
    getMemoryAnswerTask
  } as unknown as LocalAiRuntimeClient;
  const bridge = await startBenchmarkBridge({
    runtimeClient,
    projectCwd: typeof options === "string" ? options : projectCwd,
    trialWorkspaceRoot,
    identity: {
      runId: "run-a",
      trialId: "trial-a",
      taskDigest: `sha256:${"a".repeat(64)}`,
      condition: "relevant"
    },
    ...(typeof options === "string" ? {} : options)
  });
  open.push(bridge);
  return { bridge, startMemoryAnswerTask, getMemoryAnswerTask };
};

const rawStatus = async (
  bridge: BenchmarkBridgeHandle,
  options: http.RequestOptions
): Promise<number> =>
  new Promise<number>((resolve, reject) => {
    const request = http.request(bridge.url, options, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode ?? 0));
    });
    request.once("error", reject);
    request.end();
  });

describe("experience replay MCP bridge", () => {
  const connectCodex = async (bridge: BenchmarkBridgeHandle) => {
    bridge.activate(60_000);
    const client = new Client(
      { name: "codex-mcp-client", version: "0.163.0" },
      {
        capabilities: {},
        versionNegotiation: { mode: { pin: "2026-07-28" } }
      }
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(bridge.url), {
        authProvider: { token: async () => bridge.token }
      })
    );
    return client;
  };

  it("queues the third evidence read independently of an occupied synthesis slot", async () => {
    const taskId = "acacacac-acac-4cac-8cac-acacacacacac";
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const completed = {
      id: taskId,
      expiresAt,
      status: "completed",
      result: {
        markdown: "Fixture answer",
        evidence: [{ summaryText: "Complete saved body" }]
      }
    };
    let releaseRead!: () => void;
    let releaseSynthesis!: () => void;
    const readGate = new Promise<void>((done) => {
      releaseRead = done;
    });
    const synthesisGate = new Promise<void>((done) => {
      releaseSynthesis = done;
    });
    const getMemoryAnswerTask = vi.fn(async () => {
      await readGate;
      return completed;
    });
    const startMemoryAnswerTask = vi.fn(async () => {
      await synthesisGate;
      return {
        id: "bcbcbcbc-bcbc-4cbc-8cbc-bcbcbcbcbcbc",
        status: "running",
        expiresAt
      };
    });
    const { bridge } = await start({
      maxActiveRequests: 1,
      runtimeClient: {
        capabilities: async () => ({ protocolVersion: 1 }),
        getMemoryAnswerTask,
        startMemoryAnswerTask
      } as unknown as LocalAiRuntimeClient
    });
    const client = await connectCodex(bridge);
    const synthesis = client.callTool({
      name: "memory_answer",
      arguments: {
        query: "hold synthesis admission",
        delivery_mode: "non_blocking"
      }
    });
    try {
      await vi.waitFor(() =>
        expect(startMemoryAnswerTask).toHaveBeenCalledTimes(1)
      );
      const reads = Promise.all(
        Array.from({ length: 3 }, () =>
          client.callTool({
            name: "memory_answer_evidence",
            arguments: { task_id: taskId, selections: [{ source: 1 }] }
          })
        )
      );
      await vi.waitFor(() =>
        expect(getMemoryAnswerTask).toHaveBeenCalledTimes(2)
      );
      releaseRead();
      for (const result of await reads) {
        expect(result.isError).not.toBe(true);
        expect(JSON.stringify(result.content)).toContain("Complete saved body");
      }
      expect(getMemoryAnswerTask).toHaveBeenCalledTimes(3);
    } finally {
      releaseRead();
      releaseSynthesis();
      await synthesis;
      await client.close();
    }
  });

  it("records uncollected receipts without accepting a mistyped task ID", async () => {
    const first = "acacacac-acac-4cac-8cac-acacacacacac";
    const second = "bcbcbcbc-bcbc-4cbc-8cbc-bcbcbcbcbcbc";
    const mistyped = "acacacac-acac-4cac-8cac-acacacacacab";
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const running = {
      expiresAt,
      status: "running",
      version: 1,
      invocationKey: null
    };
    const startMemoryAnswerTask = vi
      .fn()
      .mockResolvedValueOnce({ ...running, id: first })
      .mockResolvedValueOnce({ ...running, id: second });
    const { bridge } = await start({
      runtimeClient: {
        capabilities: async () => ({ protocolVersion: 1 }),
        startMemoryAnswerTask,
        getMemoryAnswerTask: async (id: string) => {
          if (id !== first && id !== second) throw new Error("Unavailable");
          return {
            ...running,
            id,
            version: 2,
            status: "completed",
            result: { markdown: "Completed answer" }
          };
        }
      } as unknown as LocalAiRuntimeClient
    });
    const client = await connectCodex(bridge);
    try {
      const submit = async (query: string) => {
        const { structuredContent } = await client.callTool({
          name: "memory_answer",
          arguments: { query, delivery_mode: "non_blocking" }
        });
        if (
          !structuredContent ||
          typeof structuredContent !== "object" ||
          !("task_id" in structuredContent) ||
          typeof structuredContent.task_id !== "string"
        )
          throw new Error("Missing task receipt");
        return structuredContent.task_id;
      };
      const collect = (id: string) =>
        client.callTool({
          name: "memory_answer_result",
          arguments: { task_id: id, wait: true }
        });
      const collected = async (id: string) => {
        const result = await collect(id);
        expect(result.isError).not.toBe(true);
        const body = result.content[0];
        if (body?.type !== "text") throw new Error("Missing answer body");
        return JSON.parse(body.text) as unknown;
      };
      const earlier = await submit("earlier");
      const later = await submit("later");
      expect(bridge.telemetry().uncollectedMemoryAnswers).toBe(2);
      expect((await collect(mistyped)).isError).toBe(true);
      expect(bridge.telemetry().uncollectedMemoryAnswers).toBe(2);
      expect(await collected(later)).toMatchObject({
        status: "completed",
        task_id: second
      });
      expect(bridge.telemetry().uncollectedMemoryAnswers).toBe(1);
      expect(JSON.stringify(bridge.telemetry())).not.toContain(first);
      expect(await collected(earlier)).toMatchObject({
        status: "completed",
        task_id: first
      });
      expect(bridge.telemetry().uncollectedMemoryAnswers).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("registers actual native metadata before forwarding matching per-call identity", async () => {
    let registered = false;
    const registrar = vi.fn(
      async (reference: {
        externalSessionId: string;
        sourceRuntime: "codex-cli";
      }) => {
        await Promise.resolve();
        registered = true;
        return reference;
      }
    );
    const { bridge, startMemoryAnswerTask } = await start({
      callerConversation: { sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
      nativeConversationRegistrar: registrar
    });
    const client = await connectCodex(bridge);
    try {
      for (const search_domain of ["project", "global"]) {
        const result = await client.callTool({
          name: "memory_answer",
          arguments: { query: "native recall", search_domain },
          _meta: { threadId: "actual-native-thread" }
        });
        expect(result.isError).not.toBe(true);
      }
      expect(registered).toBe(true);
      expect(registrar).toHaveBeenCalledTimes(2);
      expect(startMemoryAnswerTask).toHaveBeenCalledTimes(2);
      for (const [input, caller] of startMemoryAnswerTask.mock.calls) {
        expect(input).not.toHaveProperty("conversation_id");
        expect(caller.conversation).toEqual({
          externalSessionId: "actual-native-thread",
          sourceRuntime: "codex-cli"
        });
      }
      const conflict = await client.callTool({
        name: "memory_answer",
        arguments: {
          query: "conflicting claim",
          conversation_id: "different-thread",
          conversation_source: "codex-cli"
        },
        _meta: { threadId: "actual-native-thread" }
      });
      expect(conflict.isError).toBe(true);
      expect(JSON.stringify(conflict.content)).toContain(
        "conflicting Conversation context"
      );
      expect(startMemoryAnswerTask).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
    }
  });

  it("isolates overlapping native threads while registration finishes out of order", async () => {
    const releases = new Map<string, () => void>();
    const { bridge, startMemoryAnswerTask } = await start({
      nativeConversationRegistrar: async (reference) => {
        await new Promise<void>((resolve) =>
          releases.set(reference.externalSessionId, resolve)
        );
        return reference;
      }
    });
    const client = await connectCodex(bridge);
    try {
      const calls = ["thread-a", "thread-b"].map((threadId) =>
        client.callTool({
          name: "memory_answer",
          arguments: { query: threadId },
          _meta: { threadId }
        })
      );
      await vi.waitFor(() => expect(releases.size).toBe(2));
      expect(startMemoryAnswerTask).not.toHaveBeenCalled();
      releases.get("thread-b")!();
      await calls[1];
      releases.get("thread-a")!();
      await calls[0];
      expect(
        startMemoryAnswerTask.mock.calls.map(([input, caller]) => [
          input.query,
          caller.conversation
        ])
      ).toEqual([
        [
          "thread-b",
          { externalSessionId: "thread-b", sourceRuntime: "codex-cli" }
        ],
        [
          "thread-a",
          { externalSessionId: "thread-a", sourceRuntime: "codex-cli" }
        ]
      ]);
    } finally {
      releases.forEach((release) => release());
      await client.close();
    }
  });

  it("rejects mismatched registrar output before executing a tool", async () => {
    const { bridge, startMemoryAnswerTask } = await start({
      nativeConversationRegistrar: async () => ({
        externalSessionId: "different",
        sourceRuntime: "codex-cli"
      })
    });
    const client = await connectCodex(bridge);
    try {
      await expect(
        client.callTool({
          name: "memory_answer",
          arguments: { query: "native recall" },
          _meta: { threadId: "actual" }
        })
      ).rejects.toThrow();
      expect(startMemoryAnswerTask).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each(
    [
      { method: "tools/call", params: { _meta: { threadId: "" } } },
      { method: "tools/call", params: { _meta: { threadId: 123 } } },
      { method: "tools/call", params: {} },
      [{ method: "tools/call", params: { _meta: { threadId: "native" } } }]
    ].map((envelope) => ({ envelope }))
  )(
    "rejects malformed native registration envelopes (%j)",
    async ({ envelope }) => {
      const nativeConversationRegistrar = vi.fn(
        async (reference: {
          externalSessionId: string;
          sourceRuntime: "codex-cli";
        }) => reference
      );
      const { bridge, startMemoryAnswerTask } = await start({
        nativeConversationRegistrar
      });
      bridge.activate(60_000);
      const result = await fetch(bridge.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.token}`,
          "content-type": "application/json"
        },
        body: JSON.stringify(envelope)
      });
      expect(result.status).toBe(400);
      expect(nativeConversationRegistrar).not.toHaveBeenCalled();
      expect(startMemoryAnswerTask).not.toHaveBeenCalled();
    }
  );

  it("does not execute a call cancelled during native registration", async () => {
    let release!: () => void;
    const nativeConversationRegistrar = vi.fn(
      async (reference: {
        externalSessionId: string;
        sourceRuntime: "codex-cli";
      }) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return reference;
      }
    );
    const { bridge, startMemoryAnswerTask } = await start({
      nativeConversationRegistrar
    });
    bridge.activate(60_000);
    const controller = new AbortController();
    const pending = fetch(bridge.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bridge.token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        method: "tools/call",
        params: { _meta: { threadId: "native" } }
      }),
      signal: controller.signal
    });
    await vi.waitFor(() =>
      expect(nativeConversationRegistrar).toHaveBeenCalledOnce()
    );
    controller.abort();
    await expect(pending).rejects.toThrow();
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(startMemoryAnswerTask).not.toHaveBeenCalled();
  });

  it("binds implicit Project recall and explicit global recall to the current replay Conversation", async () => {
    const callerConversation = {
      sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
    };
    const { bridge, startMemoryAnswerTask } = await start({
      callerConversation
    });
    bridge.activate(60_000);
    const client = new Client(
      { name: "experience-replay-test", version: "1.0.0" },
      {
        capabilities: {},
        versionNegotiation: { mode: { pin: "2026-07-28" } }
      }
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(bridge.url), {
        authProvider: { token: async () => bridge.token }
      })
    );
    try {
      for (const searchDomain of [undefined, "global"]) {
        await client.callTool({
          name: "memory_answer",
          arguments: {
            query: "authorized source",
            ...(searchDomain ? { search_domain: searchDomain } : {})
          }
        });
      }
      expect(startMemoryAnswerTask).toHaveBeenCalledTimes(2);
      for (const [, caller] of startMemoryAnswerTask.mock.calls)
        expect(caller).toMatchObject({ conversation: callerConversation });
      expect(
        startMemoryAnswerTask.mock.calls[0]?.[0].project_id
      ).toBeUndefined();
      expect(startMemoryAnswerTask.mock.calls[1]?.[0].search_domain).toBe(
        "global"
      );
    } finally {
      await client.close();
    }
  });
  it("advertises Docker's stable host gateway", () => {
    expect(resolveDockerBridgeHost()).toBe("host.docker.internal");
  });
  it.each([
    "10.20.30.40",
    "172.20.1.2",
    "192.168.42.9",
    "host.docker.internal"
  ])("accepts an explicit Docker-reachable host %s", (host) => {
    expect(resolveDockerBridgeHost(host)).toBe(host);
  });
  it.each([
    "",
    " ",
    " 172.20.1.2",
    "172.20.1.2\n",
    "172.020.1.2",
    "172.20.1.2:3000",
    "http://172.20.1.2",
    "127.0.0.1",
    "0.0.0.0",
    "8.8.8.8",
    "169.254.1.2",
    "::1",
    "example.com"
  ])("rejects an unsafe Docker bridge host %j", (host) => {
    expect(() => resolveDockerBridgeHost(host)).toThrow(
      "private IPv4 or host.docker.internal"
    );
  });

  it("accepts only the dedicated Docker private pool as container peers", () => {
    expect(isBenchmarkDockerPeer("172.16.0.2")).toBe(true);
    expect(isBenchmarkDockerPeer("::ffff:172.31.255.254")).toBe(true);
    expect(isBenchmarkDockerPeer("172.15.255.254")).toBe(false);
    expect(isBenchmarkDockerPeer("192.168.1.2")).toBe(false);
    expect(isBenchmarkDockerPeer("172.16.0.999")).toBe(false);
  });

  it("rejects inactive credentials and forged origins", async () => {
    const { bridge } = await start();
    expect(
      await fetch(bridge.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.token}`,
          "content-type": "application/json"
        },
        body: "{}"
      })
    ).toMatchObject({ status: 401 });
    bridge.activate(60_000);
    expect(
      await fetch(bridge.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.token}`,
          "content-type": "application/json",
          origin: "https://attacker.example"
        },
        body: "{}"
      })
    ).toMatchObject({ status: 403 });
    await expect(
      rawStatus(bridge, {
        method: "POST",
        path: bridge.url,
        headers: {
          authorization: `Bearer ${bridge.token}`,
          host: new URL(bridge.url).host,
          "content-length": "0"
        }
      })
    ).resolves.toBe(400);
  });

  it("rejects cross-trial credentials and forged Host values", async () => {
    const first = await start();
    const second = await start();
    first.bridge.activate(60_000);
    second.bridge.activate(60_000);
    await expect(
      fetch(second.bridge.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${first.bridge.token}`,
          "content-type": "application/json"
        },
        body: "{}"
      })
    ).resolves.toMatchObject({ status: 401 });
    await expect(
      rawStatus(second.bridge, {
        method: "POST",
        headers: {
          authorization: `Bearer ${second.bridge.token}`,
          host: "attacker.example",
          "content-length": "0"
        }
      })
    ).resolves.toBe(421);
  });

  it("rejects peers outside the trial allowlist before authentication", async () => {
    const runtimeClient = {
      capabilities: async () => ({
        protocolVersion: 1 as const,
        curatedMemoryIntakeAvailable: false
      }),
      startMemoryAnswerTask: vi.fn()
    } as unknown as LocalAiRuntimeClient;
    const bridge = await startBenchmarkBridge({
      runtimeClient,
      projectCwd,
      trialWorkspaceRoot,
      identity: {
        runId: "run-a",
        trialId: "trial-unapproved-peer",
        taskDigest: `sha256:${"a".repeat(64)}`,
        condition: "empty"
      },
      allowedRemoteAddresses: []
    });
    open.push(bridge);
    bridge.activate(60_000);
    await expect(
      fetch(bridge.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.token}`,
          "content-type": "application/json"
        },
        body: "{}"
      })
    ).resolves.toMatchObject({ status: 403 });
  });

  it("rejects expired credentials and oversized declared bodies", async () => {
    let now = 1_000;
    const runtimeClient = {
      capabilities: async () => ({
        protocolVersion: 1 as const,
        curatedMemoryIntakeAvailable: false
      }),
      startMemoryAnswerTask: vi.fn()
    } as unknown as LocalAiRuntimeClient;
    const bridge = await startBenchmarkBridge({
      runtimeClient,
      projectCwd,
      trialWorkspaceRoot,
      identity: {
        runId: "run-a",
        trialId: "trial-expiry",
        taskDigest: `sha256:${"a".repeat(64)}`,
        condition: "relevant"
      },
      now: () => now
    });
    open.push(bridge);
    bridge.activate(1);
    now += 1;
    await expect(
      fetch(bridge.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.token}`,
          "content-type": "application/json"
        },
        body: "{}"
      })
    ).resolves.toMatchObject({ status: 401 });

    const active = await start();
    active.bridge.activate(60_000);
    const oversizedStatus = await new Promise<number>((resolve, reject) => {
      const request = http.request(
        active.bridge.url,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${active.bridge.token}`,
            "content-length": String(16 * 1024 * 1024),
            "content-type": "application/json"
          }
        },
        (response) => {
          response.resume();
          response.once("end", () => resolve(response.statusCode ?? 0));
        }
      );
      request.once("error", reject);
      request.end();
    });
    expect(oversizedStatus).toBe(413);
  });

  it.each([undefined, "with_evidence"] as const)(
    "serves repeated MCP 2026-07-28 calls with the trial-bound Project and detail %s",
    async (responseDetail) => {
      const { bridge, startMemoryAnswerTask } = await start();
      bridge.activate(60_000);
      const client = new Client(
        { name: "experience-replay-test", version: "1.0.0" },
        {
          capabilities: {},
          versionNegotiation: { mode: { pin: "2026-07-28" } }
        }
      );
      const transport = new StreamableHTTPClientTransport(new URL(bridge.url), {
        authProvider: { token: async () => bridge.token }
      });
      await client.connect(transport);
      try {
        expect(client.getProtocolEra()).toBe("modern");
        for (const query of ["first", "second"]) {
          const response = await client.callTool({
            name: "memory_answer",
            arguments: {
              query,
              ...(responseDetail ? { response_detail: responseDetail } : {})
            }
          });
          expect(response.isError).not.toBe(true);
          const block = response.content[0];
          if (block?.type !== "text") throw new Error("Expected answer text");
          expect(JSON.parse(block.text) as unknown).toMatchObject({
            status: "completed",
            answer: { text: `Recalled memory for ${query}.` },
            source_count: 2
          });
          expect(response.structuredContent).toMatchObject({
            status: "completed",
            task_id: expect.any(String) as unknown
          });
          expect(JSON.stringify(response)).not.toContain("fixture source");
        }
        expect(startMemoryAnswerTask).toHaveBeenCalledTimes(2);
        for (const [input, caller] of startMemoryAnswerTask.mock.calls) {
          expect(input.response_detail).toBe("with_evidence");
          expect(caller).toMatchObject({
            cwd: projectCwd,
            protocolVersion: "2026-07-28"
          });
        }
        expect(bridge.telemetry()).toEqual({
          mcpCalls: 2,
          mcpFailures: 0,
          memoryAnswerCalls: 2,
          memoryAnswerFailures: 0,
          searches: null,
          expansions: null,
          stages: 2,
          evidenceCount: 4,
          workerPeakRssBytes: null,
          memoryAnswerRequests: [
            { responseDetail: responseDetail ?? null, searchDomain: null },
            { responseDetail: responseDetail ?? null, searchDomain: null }
          ]
        });
        expect(collectBridgeTelemetry(bridge.url)).toEqual(bridge.telemetry());
      } finally {
        await client.close();
      }
    }
  );

  it("resolves the exact container Project alias within each Docker trial", async () => {
    const otherProject = path.join(trialWorkspaceRoot, "task-b");
    await mkdir(otherProject);
    const fixtures = [
      { project: projectCwd, text: "task-a authorized source" },
      { project: otherProject, text: "task-b authorized source" }
    ];
    for (const fixture of fixtures) {
      const { bridge, startMemoryAnswerTask } = await start({
        dockerAccess: true,
        projectCwd: fixture.project,
        identity: {
          runId: "run-a",
          trialId: path.basename(fixture.project),
          taskDigest: `sha256:${"a".repeat(64)}`,
          condition: "relevant"
        }
      });
      bridge.activate(60_000);
      const client = new Client(
        { name: "experience-replay-test", version: "1.0.0" },
        {
          capabilities: {},
          versionNegotiation: { mode: { pin: "2026-07-28" } }
        }
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(bridge.url), {
          authProvider: { token: async () => bridge.token }
        })
      );
      try {
        for (const project of [undefined, "/app", fixture.project]) {
          const response = await client.callTool({
            name: "memory_answer",
            arguments: {
              query: "authorized source",
              response_detail: "with_evidence",
              ...(project ? { project_id: project } : {})
            }
          });
          expect(response.isError).not.toBe(true);
          expect(startMemoryAnswerTask.mock.lastCall?.[0].project_id).toBe(
            project ? fixture.project : undefined
          );
          expect(startMemoryAnswerTask.mock.lastCall?.[1].cwd).toBe(
            fixture.project
          );
        }
        const restrictions = {
          search_domain: "session",
          session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          source_after: "2026-01-01T00:00:00.000Z",
          source_before: "2026-02-01T00:00:00.000Z"
        };
        for (const project of ["/app", "/app/subproject", otherProject]) {
          await client.callTool({
            name: "memory_answer",
            arguments: {
              query: "bounded source",
              project_id: project,
              ...restrictions
            }
          });
          expect(startMemoryAnswerTask.mock.lastCall?.[0]).toMatchObject({
            project_id: project === "/app" ? fixture.project : project,
            ...restrictions
          });
        }
      } finally {
        await client.close();
      }
    }
  });

  it("preserves an explicit /app Project on non-Docker bridges", async () => {
    const { bridge, startMemoryAnswerTask } = await start();
    bridge.activate(60_000);
    const client = new Client(
      { name: "experience-replay-test", version: "1.0.0" },
      {
        capabilities: {},
        versionNegotiation: { mode: { pin: "2026-07-28" } }
      }
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(bridge.url), {
        authProvider: { token: async () => bridge.token }
      })
    );
    try {
      await client.callTool({
        name: "memory_answer",
        arguments: { query: "explicit Project", project_id: "/app" }
      });
      expect(startMemoryAnswerTask.mock.lastCall?.[0]).toMatchObject({
        project_id: "/app"
      });
    } finally {
      await client.close();
    }
  });

  it("lets deterministic smoke explicitly retrieve evidence through the MCP bridge", async () => {
    const { bridge, startMemoryAnswerTask, getMemoryAnswerTask } =
      await start();
    bridge.activate(60_000);
    await expect(
      callSmokeMemoryAnswer(bridge.url, bridge.token, "task-a")
    ).resolves.toMatchObject({
      markdown: "Recalled memory for smoke evidence for task-a.",
      relevant_memory_found: true,
      evidence: [{ text: "first fixture source" }, secondSource]
    });
    expect(startMemoryAnswerTask).toHaveBeenCalledOnce();
    expect(startMemoryAnswerTask.mock.calls[0]?.[0]).toMatchObject({
      query: "smoke evidence for task-a",
      response_detail: "with_evidence",
      search_domain: "global"
    });
    expect(getMemoryAnswerTask.mock.calls.length).toBeGreaterThan(3);
  });

  it("canonicalizes a real Project beneath its explicit trial root", async () => {
    const nested = path.join(trialWorkspaceRoot, "nested", "task-b");
    await mkdir(nested, { recursive: true });
    const { bridge, startMemoryAnswerTask } = await start(
      path.join(nested, "..", "task-b")
    );
    bridge.activate(60_000);
    const client = new Client(
      { name: "experience-replay-test", version: "1.0.0" },
      {
        capabilities: {},
        versionNegotiation: { mode: { pin: "2026-07-28" } }
      }
    );
    const transport = new StreamableHTTPClientTransport(new URL(bridge.url), {
      authProvider: { token: async () => bridge.token }
    });
    await client.connect(transport);
    try {
      await client.callTool({
        name: "memory_answer",
        arguments: { query: "canonical" }
      });
      expect(startMemoryAnswerTask.mock.calls[0]?.[1]).toMatchObject({
        cwd: nested
      });
    } finally {
      await client.close();
    }
  });

  it("rejects nonexistent, outside, root-equal, and symlinked Projects", async () => {
    const runtimeClient = {
      capabilities: vi.fn(),
      startMemoryAnswerTask: vi.fn()
    } as unknown as LocalAiRuntimeClient;
    const identity = {
      runId: "run-a",
      trialId: "trial-invalid-project",
      taskDigest: `sha256:${"a".repeat(64)}`,
      condition: "empty" as const
    };
    await expect(
      startBenchmarkBridge({
        runtimeClient,
        projectCwd: path.join(trialWorkspaceRoot, "missing"),
        trialWorkspaceRoot,
        identity
      })
    ).rejects.toThrow("must exist");
    await expect(
      startBenchmarkBridge({
        runtimeClient,
        projectCwd: path.dirname(trialWorkspaceRoot),
        trialWorkspaceRoot,
        identity
      })
    ).rejects.toThrow("beneath");
    await expect(
      startBenchmarkBridge({
        runtimeClient,
        projectCwd: trialWorkspaceRoot,
        trialWorkspaceRoot,
        identity
      })
    ).rejects.toThrow("beneath");
    const link = path.join(trialWorkspaceRoot, "linked-task");
    await symlink(projectCwd, link, "dir");
    await expect(
      startBenchmarkBridge({
        runtimeClient,
        projectCwd: link,
        trialWorkspaceRoot,
        identity
      })
    ).rejects.toThrow("without symlinks");
  });

  it("rejects any MCP protocol other than 2026-07-28", async () => {
    const { bridge } = await start();
    bridge.activate(60_000);
    const client = new Client(
      { name: "experience-replay-old-client", version: "1.0.0" },
      {
        capabilities: {},
        versionNegotiation: { mode: { pin: "2025-11-25" } }
      }
    );
    const transport = new StreamableHTTPClientTransport(new URL(bridge.url), {
      authProvider: { token: async () => bridge.token }
    });
    await expect(client.connect(transport)).rejects.toThrow();
  });

  it("revokes a credential without retaining a secret-derived attestation", async () => {
    const { bridge } = await start();
    bridge.activate(60_000);
    bridge.revoke();
    const attestation = bridge.attestation();
    expect(attestation).toMatchObject({
      id: bridge.credentialId,
      identity: {
        runId: "run-a",
        trialId: "trial-a",
        condition: "relevant"
      }
    });
    expect(typeof attestation.activatedAt).toBe("number");
    expect(typeof attestation.revokedAt).toBe("number");
    expect(JSON.stringify(attestation)).not.toContain(bridge.token);
    expect(
      await fetch(bridge.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.token}`,
          "content-type": "application/json"
        },
        body: "{}"
      })
    ).toMatchObject({ status: 401 });
  });
});
