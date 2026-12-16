import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { runCodexAppServerTurn } from "../src/codex-app-server-runner.js";
import type { ProcessExecutionBackend } from "../src/process-execution.js";

type FixtureChild = ChildProcessWithoutNullStreams & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
};

describe("controlled app-server transport", () => {
  it("retains production stdio dynamic tools and generates isolated native cwd/environment", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
      kill: () => {
        child.emit("close", 0, null);
        return true;
      }
    }) as unknown as FixtureChild;
    const messages: Record<string, unknown>[] = [];
    const send = (value: unknown): void => {
      child.stdout.write(`${JSON.stringify(value)}\n`);
    };
    child.stdin.on("data", (buffer: Buffer) => {
      for (const line of buffer.toString().trim().split("\n")) {
        const message = JSON.parse(line) as {
          id?: string | number;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
        };
        messages.push(message);
        queueMicrotask(() => {
          if (message.method === "initialize")
            send({
              id: message.id,
              result: {
                userAgent: "fixture",
                codexHome: "/state/codex",
                platformFamily: "unix",
                platformOs: "linux"
              }
            });
          if (message.method === "thread/start")
            send({
              id: message.id,
              result: {
                thread: { id: "thread" },
                model: "fixture-model",
                modelProvider: "openai",
                cwd: message.params?.cwd,
                runtimeWorkspaceRoots: [],
                instructionSources: [],
                approvalPolicy: "never",
                approvalsReviewer: "user",
                sandbox: { type: "readOnly", networkAccess: false },
                activePermissionProfile: null,
                reasoningEffort: null
              }
            });
          if (message.method === "turn/start") {
            send({
              id: message.id,
              result: {
                turn: {
                  id: "turn",
                  items: [],
                  itemsView: "notLoaded",
                  status: "inProgress",
                  error: null
                }
              }
            });
            setImmediate(() =>
              send({
                id: "tool-request",
                method: "item/tool/call",
                params: {
                  threadId: "thread",
                  turnId: "turn",
                  callId: "call",
                  tool: "search",
                  arguments: { query: "bounded evidence" }
                }
              })
            );
          }
          if (message.id === "tool-request" && message.result) {
            send({
              method: "item/agentMessage/delta",
              params: {
                threadId: "thread",
                turnId: "turn",
                itemId: "answer",
                delta: "fixture complete"
              }
            });
            send({
              method: "turn/completed",
              params: {
                threadId: "thread",
                turn: {
                  id: "turn",
                  items: [],
                  itemsView: "notLoaded",
                  status: "completed",
                  error: null
                }
              }
            });
          }
        });
      }
    });
    const proof = {
      containerName: "fixture",
      containerId: "b".repeat(64),
      imageId: `sha256:${"a".repeat(64)}`,
      nativeExecutable: "/usr/local/bin/codex",
      exitCode: 0,
      cleanupConfirmed: true as const
    };
    const terminal = new Promise<typeof proof>((resolve) =>
      child.once("close", () => resolve(proof))
    );
    const close = vi.fn(async () => {
      child.kill("SIGTERM");
      return terminal;
    });
    const spawn = vi.fn<ProcessExecutionBackend["spawn"]>(() => ({
      child,
      terminal,
      close,
      inspect: async () => ({ id: proof.containerId, running: true, ports: {} })
    }));
    const backend: ProcessExecutionBackend = {
      isolation: {
        executable: "/usr/local/bin/codex",
        cwd: "/work/neutral",
        environment: {
          HOME: "/state/home",
          CODEX_HOME: "/state/codex",
          TMPDIR: "/tmp"
        }
      },
      spawn
    };
    const dynamicToolHandler = vi.fn(async () => ({
      success: true,
      text: "bounded response"
    }));
    const result = await runCodexAppServerTurn(
      "fixture prompt",
      {
        appServerBinary: "/host/binary",
        model: "fixture-model",
        cwd: "/host/repository",
        env: { DATABASE_URL: "must-not-reach-client" },
        clientName: "fixture",
        baseInstructions: "fixture",
        processExecutionBackend: backend,
        dynamicTools: [
          {
            name: "search",
            description: "fixture",
            inputSchema: { type: "object" }
          }
        ],
        dynamicToolHandler
      },
      2_000
    );
    expect(result.text).toBe("fixture complete");
    expect(dynamicToolHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: "search",
        arguments: { query: "bounded evidence" }
      })
    );
    expect(spawn.mock.calls[0]?.[0]).toEqual({
      executable: "/usr/local/bin/codex",
      cwd: "/work/neutral",
      env: backend.isolation?.environment,
      args: ["app-server", "--listen", "stdio://"]
    });
    expect(
      messages.find((message) => message.method === "thread/start")
    ).toMatchObject({ params: { cwd: "/work/neutral" } });
    expect(close).toHaveBeenCalled();
  });
});
