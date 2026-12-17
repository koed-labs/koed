import {
  chmod,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createConnection } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { readSubscriptionPause } from "./subscription-pause.js";
import {
  HarborClient,
  HarborClientError,
  executeSubprocess,
  parseHarborFailureDiagnostic,
  type HarborRunRequest,
  type SubprocessExecutor
} from "./harbor-client.js";

const result = JSON.stringify({
  schema_version: "koed-harbor-result-v1",
  runtime: {},
  job_lock_sha256: `sha256:${"a".repeat(64)}`,
  freeze_manifest_sha256: `sha256:${"b".repeat(64)}`,
  result: {}
});

const notifyLifecycle = async (
  environment: NodeJS.ProcessEnv,
  event: "agent_started" | "agent_ended" | "trial_ended",
  attemptKind: "source" | "replay" = "source"
): Promise<void> => {
  const socketPath = environment.KOED_HARBOR_LIFECYCLE_SOCKET;
  const token = environment.KOED_HARBOR_LIFECYCLE_TOKEN;
  if (!socketPath || !token) throw new Error("missing lifecycle environment");
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let reply = "";
    socket.once("error", reject);
    socket.on("data", (chunk) => (reply += chunk.toString("utf8")));
    socket.once("end", () => {
      try {
        expect(JSON.parse(reply)).toEqual({
          schema_version: "koed-harbor-lifecycle-ack-v1",
          accepted: true
        });
        resolve();
      } catch (error) {
        reject(error);
      }
    });
    socket.once("connect", () => {
      socket.end(
        `${JSON.stringify({
          schema_version: "koed-harbor-lifecycle-v1",
          token,
          attempt_kind: attemptKind,
          event,
          trial_id: "trial-cad",
          task_name: "terminal-bench/cad-model",
          timestamp: "2026-08-12T00:00:00.000Z"
        })}\n`
      );
    });
  });
};

const successfulExecution = async (
  invocation: Parameters<SubprocessExecutor>[0]
) => {
  await notifyLifecycle(invocation.env, "agent_started");
  await notifyLifecycle(invocation.env, "agent_ended");
  await notifyLifecycle(invocation.env, "trial_ended");
  return { exitCode: 0, signal: null, stdout: result, stderr: "" } as const;
};

const fixture = async (): Promise<{
  runRoot: string;
  request: HarborRunRequest;
}> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-harbor-client-"));
  const runRoot = path.join(root, "run");
  await mkdir(runRoot);
  return {
    runRoot,
    request: {
      schema_version: "koed-harbor-run-v1",
      attempt_kind: "source",
      task_name: "terminal-bench/cad-model",
      task_image: `registry.example/cad-model@sha256:${"c".repeat(64)}`,
      codex_version: "0.147.0",
      codex_binary_sha256: `sha256:${"d".repeat(64)}`,
      codex_code_mode_host_sha256: `sha256:${"e".repeat(64)}`,
      job_config: { job_name: "source-cad-model", retry: { max_retries: 0 } },
      corpus_manifest: path.join(root, "tb3.json"),
      run_root: runRoot,
      freeze_manifest_path: "source/cad/freeze-manifest.json",
      freeze_trajectory_to: "source/cad/trajectory.json",
      result_path: "source/cad/result.json"
    }
  };
};

describe("HarborClient", () => {
  it("does not pause a recognized Haiku invocation for an Opus-only quota window", async () => {
    const { request, runRoot } = await fixture();
    request.job_config.agents = [{ model_name: "anthropic/claude-haiku-4-5" }];
    try {
      const client = new HarborClient({
        executor: async (invocation) => {
          const file = path.join(
            runRoot,
            `${request.freeze_manifest_path}.quota.json`
          );
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(
            file,
            JSON.stringify({
              schema_version: "koed-subscription-quota-v1",
              signals: [
                {
                  provider: "claude",
                  source: "claude_rate_limit_event",
                  kind: "subscription_window",
                  scope: "seven_day_opus",
                  status: "exhausted",
                  usedPercent: 100,
                  resetsAt: null,
                  windowMinutes: 10080,
                  observedAt: new Date().toISOString()
                }
              ]
            }),
            { mode: 0o600 }
          );
          return successfulExecution(invocation);
        }
      });
      await expect(client.run(request)).resolves.toMatchObject({
        schema_version: "koed-harbor-result-v1"
      });
      expect(await readSubscriptionPause(runRoot)).toBeNull();
    } finally {
      await rm(path.dirname(runRoot), { recursive: true, force: true });
    }
  });
  it.each([
    { exitCode: 0, reserve: 0 },
    { exitCode: 2, reserve: 0 },
    { exitCode: 0, reserve: 10 }
  ])(
    "preserves successful results and pauses quota admission ($exitCode/$reserve)",
    async ({ exitCode, reserve }) => {
      const { request, runRoot } = await fixture();
      vi.stubEnv(
        "KOED_BENCHMARK_SUBSCRIPTION_RESERVE_PERCENT",
        String(reserve)
      );
      try {
        const client = new HarborClient({
          executor: async (invocation) => {
            const file = path.join(
              runRoot,
              `${request.freeze_manifest_path}.quota.json`
            );
            await mkdir(path.dirname(file), { recursive: true });
            await writeFile(
              file,
              JSON.stringify({
                schema_version: "koed-subscription-quota-v1",
                signals: [
                  {
                    provider: "codex",
                    source: reserve
                      ? "codex_account_rate_limits"
                      : "native_error",
                    kind: reserve
                      ? "subscription_window"
                      : "subscription_exhausted",
                    scope: null,
                    status: reserve ? "warning" : "exhausted",
                    usedPercent: reserve ? 92 : 100,
                    resetsAt: null,
                    windowMinutes: null,
                    observedAt: "2026-10-26T00:00:00.000Z"
                  }
                ]
              }),
              { mode: 0o600 }
            );
            const completed = await successfulExecution(invocation);
            return {
              ...completed,
              exitCode,
              stdout: JSON.stringify({
                ...JSON.parse(result),
                result: { reward: 1 }
              })
            };
          }
        });
        if (exitCode === 0)
          await expect(client.run(request)).resolves.toMatchObject({
            result: { reward: 1 }
          });
        else
          await expect(client.run(request)).rejects.toMatchObject({
            name: "SubscriptionQuotaExhaustedError"
          });
        expect(
          JSON.parse(
            await readFile(
              path.join(runRoot, "subscription-pause.json"),
              "utf8"
            )
          )
        ).toMatchObject({
          schemaVersion: "koed-subscription-pause-v1",
          reason: reserve ? "subscription_reserve" : "subscription_exhausted",
          signal: { status: reserve ? "warning" : "exhausted" }
        });
        expect((await readSubscriptionPause(runRoot))?.reason).toBe(
          reserve ? "subscription_reserve" : "subscription_exhausted"
        );
      } finally {
        vi.unstubAllEnvs();
        await rm(path.dirname(runRoot), { recursive: true, force: true });
      }
    }
  );
  it.each(["codex", "claude"] as const)(
    "rejects a %s private workspace within actual retained run output before execution",
    async (harness) => {
      const { request, runRoot } = await fixture();
      await chmod(runRoot, 0o700);
      const executor = vi.fn<SubprocessExecutor>();
      const input: HarborRunRequest =
        harness === "codex"
          ? request
          : {
              ...request,
              harness,
              codex_version: undefined,
              codex_binary_sha256: undefined,
              codex_code_mode_host_sha256: undefined,
              claude_version: "2.1.304",
              claude_binary_sha256: `sha256:${"e".repeat(64)}`
            };
      await expect(
        new HarborClient({
          executor,
          environment: {
            KOED_BENCHMARK_PRIVATE_TEMP: runRoot,
            ...(harness === "codex"
              ? {
                  KOED_BENCHMARK_CODEX_AUTHORITY_FILE:
                    "/synthetic/authority.json"
                }
              : {})
          }
        }).run(input)
      ).rejects.toMatchObject({
        category: "invalid-request",
        message: "Private Harbor temporary parent overlaps retained run output"
      });
      expect(executor).not.toHaveBeenCalled();
      expect(await readdir(runRoot)).toEqual([]);
      await rm(path.dirname(runRoot), { recursive: true, force: true });
    }
  );
  it("serializes Claude pins and credential references while supplying secrets only through the child environment", async () => {
    const { request } = await fixture();
    const claude: HarborRunRequest = {
      ...request,
      harness: "claude",
      claude_version: "2.1.118",
      claude_binary_sha256: `sha256:${"e".repeat(64)}`,
      codex_version: undefined,
      codex_binary_sha256: undefined,
      codex_code_mode_host_sha256: undefined,
      job_config: {
        agents: [
          {
            name: "claude-code",
            env: { CLAUDE_CODE_OAUTH_TOKEN: "${CLAUDE_CODE_OAUTH_TOKEN}" }
          }
        ]
      }
    };
    const executor: SubprocessExecutor = async (invocation) => {
      const filename =
        invocation.args[invocation.args.indexOf("--request") + 1]!;
      const text = await readFile(filename, "utf8");
      expect(text).not.toContain("private-test-token");
      expect(text).not.toContain("codex_binary_sha256");
      expect(JSON.parse(text)).toMatchObject({
        harness: "claude",
        claude_version: "2.1.118"
      });
      expect(invocation.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("private-test-token");
      const managed = JSON.parse(text) as { cleanup_status_path: string };
      await writeFile(
        managed.cleanup_status_path,
        JSON.stringify({
          schema_version: "koed-harbor-cleanup-v1",
          environments_stopped: true,
          private_jobs_removed: false
        }),
        { mode: 0o600 }
      );
      return successfulExecution(invocation);
    };
    await expect(
      new HarborClient({
        executor,
        environment: { CLAUDE_CODE_OAUTH_TOKEN: "private-test-token" }
      }).run(claude)
    ).resolves.toMatchObject({ schema_version: "koed-harbor-result-v1" });
    await expect(
      new HarborClient({ executor: vi.fn() }).run({
        ...claude,
        codex_version: "0.147.0"
      } as unknown as HarborRunRequest)
    ).rejects.toMatchObject({ category: "invalid-request" });
  });
  it.each(["missing", "not-stopped", "malformed"])(
    "quarantines uncertain Claude raw logs (%s) and blocks later environment launches",
    async (confirmation) => {
      const { request } = await fixture();
      const parent = await mkdtemp(
        path.join(os.tmpdir(), "koed-cleanup-barrier-")
      );
      let nativeRoot = "";
      try {
        const claude: HarborRunRequest = {
          ...request,
          harness: "claude",
          claude_version: "2.1.118",
          claude_binary_sha256: `sha256:${"e".repeat(64)}`,
          codex_version: undefined,
          codex_binary_sha256: undefined,
          codex_code_mode_host_sha256: undefined
        };
        const executor = vi.fn<SubprocessExecutor>(async (invocation) => {
          const managed = JSON.parse(
            await readFile(invocation.args.at(-1)!, "utf8")
          ) as { private_jobs_directory: string; cleanup_status_path: string };
          nativeRoot = path.dirname(managed.private_jobs_directory);
          await writeFile(
            path.join(managed.private_jobs_directory, "raw-native.jsonl"),
            "private native fixture"
          );
          if (confirmation !== "missing")
            await writeFile(
              managed.cleanup_status_path,
              confirmation === "malformed"
                ? "invalid JSON"
                : JSON.stringify({
                    schema_version: "koed-harbor-cleanup-v1",
                    environments_stopped: false,
                    private_jobs_removed: false
                  }),
              { mode: 0o600 }
            );
          return {
            exitCode: null,
            signal: "SIGKILL",
            stdout: "",
            stderr: "",
            terminationReason: "cancelled",
            forcedTermination: true
          };
        });
        const client = new HarborClient({
          executor,
          environment: { KOED_BENCHMARK_PRIVATE_TEMP: parent }
        });
        await expect(client.run(claude)).rejects.toMatchObject({
          category: "cleanup-unconfirmed"
        });
        expect(
          await readFile(
            path.join(nativeRoot, "private-jobs/raw-native.jsonl"),
            "utf8"
          )
        ).toBe("private native fixture");
        expect(
          (await lstat(path.join(parent, "cleanup-required"))).mode & 0o077
        ).toBe(0);
        await expect(client.run(request)).rejects.toMatchObject({
          category: "cleanup-unconfirmed"
        });
        expect(executor).toHaveBeenCalledTimes(1);
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    }
  );

  it.each([true, false])(
    "requires primary Codex cleanup confirmation before releasing private workspace, confirmed=%s",
    async (confirmed) => {
      const { request } = await fixture();
      const parent = await mkdtemp(
        path.join(os.tmpdir(), "koed-codex-cleanup-test-")
      );
      try {
        const executor = vi.fn<SubprocessExecutor>(async (invocation) => {
          const wire = JSON.parse(
            await readFile(invocation.args.at(-1)!, "utf8")
          ) as { cleanup_status_path: string; private_jobs_directory: string };
          await writeFile(
            path.join(wire.private_jobs_directory, "native-fixture"),
            "synthetic native fixture"
          );
          if (confirmed)
            await writeFile(
              wire.cleanup_status_path,
              JSON.stringify({
                schema_version: "koed-harbor-cleanup-v1",
                environments_stopped: true,
                private_jobs_removed: false
              }),
              { mode: 0o600 }
            );
          return {
            exitCode: null,
            signal: "SIGTERM",
            stdout: "",
            stderr: "",
            terminationReason: "cancelled"
          };
        });
        const client = new HarborClient({
          executor,
          environment: {
            KOED_BENCHMARK_PRIVATE_TEMP: parent,
            KOED_BENCHMARK_CODEX_AUTHORITY_FILE:
              "/synthetic-authority/auth.json"
          }
        });
        await expect(client.run(request)).rejects.toMatchObject({
          category: confirmed ? "cancelled" : "cleanup-unconfirmed"
        });
        if (confirmed) expect(await readdir(parent)).toEqual([]);
        else expect(await readdir(parent)).toContain("cleanup-required");
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    }
  );

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false]
  ])(
    "retains categorized process failure with confirmed cleanup=%s, contract code=%s",
    async (confirmed, hasContractCode) => {
      const { request } = await fixture();
      const parent = await mkdtemp(
        path.join(os.tmpdir(), "koed-exit-cleanup-")
      );
      try {
        const executor = vi.fn<SubprocessExecutor>(async (invocation) => {
          const wire = JSON.parse(
            await readFile(invocation.args.at(-1)!, "utf8")
          ) as { cleanup_status_path: string };
          if (confirmed)
            await writeFile(
              wire.cleanup_status_path,
              JSON.stringify({
                schema_version: "koed-harbor-cleanup-v1",
                environments_stopped: true,
                private_jobs_removed: false
              }),
              { mode: 0o600 }
            );
          return {
            exitCode: 2,
            signal: null,
            stdout: "private stdout fixture",
            stderr: `private stderr fixture${hasContractCode ? "\nexperience-replay Harbor contract error (HARBOR_POSTPROCESSING_FAILED)\n" : ""}`
          };
        });
        const client = new HarborClient({
          executor,
          environment: {
            KOED_BENCHMARK_PRIVATE_TEMP: parent,
            KOED_BENCHMARK_CODEX_AUTHORITY_FILE:
              "/synthetic-authority/auth.json"
          }
        });
        const error = await client
          .run(request)
          .catch((error: unknown) => error);
        const original = {
          category: "process-exit",
          ...(hasContractCode
            ? { contractCode: "HARBOR_POSTPROCESSING_FAILED" }
            : {}),
          exitCode: 2
        };
        expect(error).toMatchObject(
          confirmed
            ? original
            : { category: "cleanup-unconfirmed", executionFailure: original }
        );
        expect(JSON.stringify(error)).not.toContain("private stdout fixture");
        expect(JSON.stringify(error)).not.toContain("private stderr fixture");
        if (confirmed) expect(await readdir(parent)).toEqual([]);
        else {
          expect(await readdir(parent)).toContain("cleanup-required");
          const markerPath = path.join(parent, "cleanup-required");
          const marker = await readFile(markerPath, "utf8");
          expect(JSON.parse(marker)).toMatchObject({
            schema_version: "koed-harbor-cleanup-required-v1",
            executionFailure: original
          });
          const parsedMarker = JSON.parse(marker) as {
            executionFailure: unknown;
          };
          expect(parsedMarker.executionFailure).toEqual(original);
          expect((await lstat(markerPath)).mode & 0o077).toBe(0);
          expect(marker).not.toContain("private stdout fixture");
          expect(marker).not.toContain("private stderr fixture");
          await expect(client.run(request)).rejects.toMatchObject({
            category: "cleanup-unconfirmed"
          });
          expect(executor).toHaveBeenCalledTimes(1);
        }
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    }
  );

  it("removes private logs after confirmed stop even when the native operation is cancelled", async () => {
    const { request } = await fixture();
    const parent = await mkdtemp(
      path.join(os.tmpdir(), "koed-confirmed-cleanup-")
    );
    let nativeRoot = "";
    try {
      const claude: HarborRunRequest = {
        ...request,
        harness: "claude",
        claude_version: "2.1.118",
        claude_binary_sha256: `sha256:${"e".repeat(64)}`,
        codex_version: undefined,
        codex_binary_sha256: undefined,
        codex_code_mode_host_sha256: undefined
      };
      const executor: SubprocessExecutor = async (invocation) => {
        const managed = JSON.parse(
          await readFile(invocation.args.at(-1)!, "utf8")
        ) as {
          cleanup_status_path: string;
          private_jobs_directory: string;
          teardown_timeout_seconds: number;
        };
        nativeRoot = path.dirname(managed.private_jobs_directory);
        expect(managed.teardown_timeout_seconds).toBe(2);
        expect(invocation.terminationGraceMs).toBe(3_000);
        await writeFile(
          path.join(managed.private_jobs_directory, "raw-native.jsonl"),
          "private native fixture"
        );
        await writeFile(
          managed.cleanup_status_path,
          JSON.stringify({
            schema_version: "koed-harbor-cleanup-v1",
            environments_stopped: true,
            private_jobs_removed: false
          }),
          { mode: 0o600 }
        );
        return {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          terminationReason: "cancelled"
        };
      };
      await expect(
        new HarborClient({
          executor,
          terminationGraceMs: 3_000,
          environment: { KOED_BENCHMARK_PRIVATE_TEMP: parent }
        }).run(claude)
      ).rejects.toMatchObject({ category: "cancelled" });
      await expect(lstat(nativeRoot)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        lstat(path.join(parent, "cleanup-required"))
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("allows the configured graceful subprocess teardown before force killing", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "koed-subprocess-grace-")
    );
    const marker = path.join(root, "cleaned");
    try {
      const execution = await executeSubprocess({
        file: process.execPath,
        args: [
          "-e",
          `process.on('SIGTERM',()=>setTimeout(()=>{require('node:fs').writeFileSync(${JSON.stringify(marker)},'clean');process.exit(0)},1200));setInterval(()=>{},1000)`
        ],
        cwd: root,
        env: {},
        timeoutMs: 500,
        terminationGraceMs: 2_000,
        maxStdoutBytes: 1024,
        maxStderrBytes: 1024
      });
      expect(execution).toMatchObject({
        exitCode: 0,
        signal: null,
        terminationReason: "timeout"
      });
      expect(execution.forcedTermination).toBeUndefined();
      expect(await readFile(marker, "utf8")).toBe("clean");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("requires replay trajectory request and result fields exactly", async () => {
    const { request } = await fixture();
    const replayRequest = {
      ...request,
      attempt_kind: "replay" as const,
      replay_trajectory_path: "sensitive/replay.atif.json"
    } as Record<string, unknown>;
    delete replayRequest.freeze_trajectory_to;

    const missingManifest = { ...replayRequest };
    delete missingManifest.freeze_manifest_path;
    await expect(
      new HarborClient({ executor: vi.fn() }).run(
        missingManifest as unknown as HarborRunRequest
      )
    ).rejects.toMatchObject({ category: "invalid-request" });

    const missingPath = { ...replayRequest };
    delete missingPath.replay_trajectory_path;
    await expect(
      new HarborClient({ executor: vi.fn() }).run(
        missingPath as unknown as HarborRunRequest
      )
    ).rejects.toMatchObject({ category: "invalid-request" });

    const executor: SubprocessExecutor = async (invocation) => {
      await notifyLifecycle(invocation.env, "agent_started", "replay");
      await notifyLifecycle(invocation.env, "agent_ended", "replay");
      await notifyLifecycle(invocation.env, "trial_ended", "replay");
      return {
        exitCode: 0,
        signal: null,
        stdout: `${JSON.stringify({
          schema_version: "koed-harbor-result-v1",
          runtime: {},
          job_lock_sha256: `sha256:${"a".repeat(64)}`,
          result: {}
        })}\n`,
        stderr: ""
      };
    };
    await expect(
      new HarborClient({ executor }).run(
        replayRequest as unknown as HarborRunRequest
      )
    ).rejects.toMatchObject({ category: "invalid-output" });
  });

  it("forbids replay trajectory fields on source requests and results", async () => {
    const { request } = await fixture();
    await expect(
      new HarborClient({ executor: vi.fn() }).run({
        ...request,
        replay_trajectory_path: "sensitive/replay.atif.json"
      } as HarborRunRequest)
    ).rejects.toMatchObject({ category: "invalid-request" });

    const client = new HarborClient({
      executor: async (invocation) => {
        const completed = await successfulExecution(invocation);
        return {
          ...completed,
          stdout: `${JSON.stringify({
            ...JSON.parse(result),
            replay_trajectory_sha256: `sha256:${"c".repeat(64)}`
          })}\n`
        };
      }
    });
    await expect(client.run(request)).rejects.toMatchObject({
      category: "invalid-output"
    });
  });

  it("invokes the locked runner without a shell and confines the request artifact", async () => {
    const { runRoot, request } = await fixture();
    let serialized = "";
    const executor = vi.fn<SubprocessExecutor>(async (invocation) => {
      expect(invocation.file).toBe("uv-test");
      expect(invocation.args.slice(0, 6)).toEqual([
        "run",
        "--locked",
        "--project",
        "/locked/harbor",
        "python",
        "runner.py"
      ]);
      expect(invocation.args.slice(6, 9)).toEqual([
        "run",
        "--request",
        expect.any(String)
      ]);
      const requestPath = invocation.args[8] as string;
      expect(path.relative(runRoot, requestPath)).toBe(
        path.join(".harbor-requests", "fixed-id.json")
      );
      serialized = await readFile(requestPath, "utf8");
      const completed = await successfulExecution(invocation);
      return { ...completed, stdout: `${result}\n` };
    });
    const client = new HarborClient({
      executor,
      uvExecutable: "uv-test",
      harborProject: "/locked/harbor",
      requestId: () => "fixed-id"
    });

    await expect(client.run(request)).resolves.toMatchObject({
      schema_version: "koed-harbor-result-v1"
    });
    expect(JSON.parse(serialized)).toEqual(request);
    await expect(
      readFile(path.join(runRoot, ".harbor-requests/fixed-id.json"))
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps secrets out of argv and serialized requests", async () => {
    const { request } = await fixture();
    const executor = vi.fn<SubprocessExecutor>();
    const client = new HarborClient({
      executor,
      requestId: () => "secret-test"
    });
    request.job_config = {
      ...request.job_config,
      agents: [
        { name: "codex", env: { OPENAI_API_KEY: "sk-supersecret123456" } }
      ]
    };

    await expect(client.run(request)).rejects.toMatchObject({
      category: "invalid-request"
    });
    expect(executor).not.toHaveBeenCalled();
  });

  it("retains a validated local request when the runner fails", async () => {
    const { runRoot, request } = await fixture();
    const client = new HarborClient({
      executor: async () => ({
        exitCode: 2,
        signal: null,
        stdout: "",
        stderr:
          "harmless Harbor warning\nexperience-replay Harbor contract error (OUTPUT_ALREADY_EXISTS)\n"
      }),
      uvExecutable: "uv-test",
      harborProject: "/locked/harbor",
      requestId: () => "failed-id"
    });

    const failure = await client.run(request).then(
      () => null,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(HarborClientError);
    if (!(failure instanceof HarborClientError)) {
      throw new Error("Expected HarborClientError");
    }
    expect(failure.category).toBe("process-exit");
    expect(failure.contractCode).toBe("OUTPUT_ALREADY_EXISTS");
    expect(failure.message).toContain("OUTPUT_ALREADY_EXISTS");
    const retained = await readFile(
      path.join(runRoot, ".harbor-requests/failed-id.json"),
      "utf8"
    );
    const retainedRequest = JSON.parse(retained) as unknown;
    expect(retainedRequest).toEqual(request);
  });

  it.each([
    "HARBOR_POSTPROCESSING_FAILED",
    "FROZEN_CAPTURE_DIGEST_MISMATCH",
    "CLAUDE_NATIVE_FLAGS_IDENTITY_MISMATCH",
    "CODEX_AUTH_AUTHORITY_IMAGE_USER_UNSUPPORTED"
  ])(
    "propagates bounded native failure %s without retaining stderr text",
    async (code) => {
      const { runRoot, request } = await fixture();
      const diagnostic = {
        schema_version: "koed-harbor-failure-v1",
        stage: "postprocessing",
        code,
        exception_kind: "type",
        native_metadata_sha256: null
      };
      const client = new HarborClient({
        executor: async () => {
          const file = path.join(
            runRoot,
            `${request.freeze_manifest_path}.failure.json`
          );
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, JSON.stringify(diagnostic), { mode: 0o600 });
          return {
            exitCode: 2,
            signal: null,
            stdout: "",
            stderr: "private-exception-message-never-persist"
          };
        }
      });
      const error = await client.run(request).catch((value: unknown) => value);
      expect(error).toBeInstanceOf(HarborClientError);
      expect(error).toMatchObject({
        contractCode: code,
        nativeDiagnostic: diagnostic
      });
      expect(String(error)).not.toContain("private-exception");
    }
  );

  it("rejects diagnostic fields and codes outside the safe protocol", () => {
    const diagnostic = {
      schema_version: "koed-harbor-failure-v1",
      stage: "postprocessing",
      code: "HARBOR_POSTPROCESSING_FAILED",
      exception_kind: "type",
      native_metadata_sha256: null
    };
    expect(() =>
      parseHarborFailureDiagnostic({ ...diagnostic, message: "private" })
    ).toThrow("Invalid native failure diagnostic");
    expect(() =>
      parseHarborFailureDiagnostic({
        ...diagnostic,
        code: "PRIVATE_TOKEN_VALUE"
      })
    ).toThrow("Invalid native failure diagnostic");
    expect(() =>
      parseHarborFailureDiagnostic({
        ...diagnostic,
        stage: "untrusted-native-classname"
      })
    ).toThrow("Invalid native failure diagnostic");
  });

  it.each([
    "MCP_BRIDGE_READINESS_TOOLS_UNAVAILABLE",
    "MCP_BRIDGE_READINESS_TCP_TIMEOUT",
    "MCP_BRIDGE_READINESS_SHELL_FAILED",
    "MCP_BRIDGE_READINESS_EXEC_FAILED",
    "MCP_BRIDGE_READINESS_EXEC_TIMEOUT",
    "MCP_BRIDGE_READINESS_RESPONSE_INVALID",
    "MCP_BRIDGE_READINESS_CANCELLED",
    "MCP_BRIDGE_READINESS_DIAGNOSTIC_FAILED"
  ])("preserves the pre-coding readiness diagnostic %s", async (code) => {
    const { runRoot, request } = await fixture();
    const diagnostic = {
      schema_version: "koed-harbor-failure-v1",
      stage: "agent",
      code,
      exception_kind: "contract",
      native_metadata_sha256: null
    };
    const client = new HarborClient({
      executor: async () => {
        const file = path.join(
          runRoot,
          `${request.freeze_manifest_path}.failure.json`
        );
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify(diagnostic), { mode: 0o600 });
        return {
          exitCode: 2,
          signal: null,
          stdout: "",
          stderr: "private-token /home/private task reasoning"
        };
      }
    });
    const error = await client.run(request).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(HarborClientError);
    expect(error).toMatchObject({
      contractCode: code,
      nativeDiagnostic: diagnostic
    });
    expect(String(error)).not.toContain("private-token");
    expect(String(error)).not.toContain("/home/private");
  });

  it("fails closed when a native failure references missing terminal metadata", async () => {
    const { runRoot, request } = await fixture();
    const client = new HarborClient({
      executor: async () => {
        const file = path.join(
          runRoot,
          `${request.freeze_manifest_path}.failure.json`
        );
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(
          file,
          JSON.stringify({
            schema_version: "koed-harbor-failure-v1",
            stage: "postprocessing",
            code: "HARBOR_POSTPROCESSING_FAILED",
            exception_kind: "type",
            native_metadata_sha256: `sha256:${"a".repeat(64)}`
          }),
          { mode: 0o600 }
        );
        return { exitCode: 2, signal: null, stdout: "", stderr: "" };
      }
    });
    await expect(client.run(request)).rejects.toMatchObject({
      category: "invalid-output",
      contractCode: "HARBOR_INVALID_FAILURE_DIAGNOSTIC"
    });
  });

  it("allows literal environment references without serializing values", async () => {
    const { request } = await fixture();
    const executor = vi.fn<SubprocessExecutor>(successfulExecution);
    request.job_config = {
      ...request.job_config,
      agents: [
        {
          name: "codex",
          env: {
            OPENAI_API_KEY: "${OPENAI_API_KEY}",
            KOED_BENCHMARK_MCP_TOKEN: "${KOED_BENCHMARK_MCP_TOKEN}"
          }
        }
      ]
    };
    await expect(
      new HarborClient({ executor }).run(request)
    ).resolves.toMatchObject({ schema_version: "koed-harbor-result-v1" });
  });

  it.each(["auto", null, true, []])(
    "rejects invalid task hardware policy %j before launching the runner",
    async (taskHardware) => {
      const { request } = await fixture();
      const executor = vi.fn<SubprocessExecutor>(successfulExecution);
      Object.assign(request, { task_hardware: taskHardware });
      await expect(
        new HarborClient({ executor }).run(request)
      ).rejects.toMatchObject({ category: "invalid-request" });
      expect(executor).not.toHaveBeenCalled();
    }
  );

  it("allows a credential environment-variable name but rejects a credential value", async () => {
    const { request } = await fixture();
    const executor = vi.fn<SubprocessExecutor>(successfulExecution);
    request.job_config = {
      agents: [
        {
          name: "codex",
          kwargs: {
            config: {
              mcp_servers: {
                koed: {
                  bearer_token_env_var: "KOED_BENCHMARK_MCP_TOKEN"
                }
              }
            }
          }
        }
      ]
    };
    await expect(
      new HarborClient({ executor }).run(request)
    ).resolves.toMatchObject({ schema_version: "koed-harbor-result-v1" });
    (
      request.job_config.agents as Array<{
        kwargs: { config: { mcp_servers: { koed: Record<string, string> } } };
      }>
    )[0]!.kwargs.config.mcp_servers.koed.bearer_token_env_var =
      "sk-secret-value-123456";
    await expect(
      new HarborClient({ executor }).run(request)
    ).rejects.toMatchObject({ category: "invalid-request" });
  });

  it.each([
    ["timeout", "timeout"],
    ["cancelled", "cancelled"],
    ["output-limit", "output-limit"]
  ] as const)("categorizes %s termination", async (reason, category) => {
    const { request } = await fixture();
    const client = new HarborClient({
      executor: async () => ({
        exitCode: null,
        signal: "SIGTERM",
        stdout: "",
        stderr: "",
        terminationReason: reason
      })
    });
    await expect(client.run(request)).rejects.toMatchObject({ category });
  });

  it("passes cancellation and bounded-output controls to the executor", async () => {
    const { request } = await fixture();
    const controller = new AbortController();
    const executor = vi.fn<SubprocessExecutor>(async (invocation) => {
      expect(invocation.signal).toBe(controller.signal);
      expect(invocation.timeoutMs).toBe(1234);
      expect(invocation.maxStdoutBytes).toBe(1000);
      expect(invocation.maxStderrBytes).toBe(50);
      return successfulExecution(invocation);
    });
    await new HarborClient({
      executor,
      timeoutMs: 1234,
      maxStdoutBytes: 1000,
      maxStderrBytes: 50
    }).run(request, controller.signal);
    expect(executor).toHaveBeenCalledOnce();
  });

  it("inherits only the minimal host environment and explicit trial values", async () => {
    const { request } = await fixture();
    const previous = process.env.UNRELATED_OPERATOR_SECRET;
    const previousCache = process.env.KOED_EXPERIENCE_REPLAY_TASK_CACHE_DIR;
    const previousLabel = process.env.KOED_BENCHMARK_DOCKER_RUN_LABEL;
    process.env.UNRELATED_OPERATOR_SECRET = "must-not-cross-the-boundary";
    process.env.KOED_EXPERIENCE_REPLAY_TASK_CACHE_DIR = "/private/task-cache";
    process.env.KOED_BENCHMARK_DOCKER_RUN_LABEL = "tb4-pilot-test";
    try {
      const executor = vi.fn<SubprocessExecutor>(async (invocation) => {
        expect(invocation.env.UNRELATED_OPERATOR_SECRET).toBeUndefined();
        expect(invocation.env.KOED_BENCHMARK_MCP_TOKEN).toBe("trial-secret");
        expect(invocation.env.PATH).toBe(process.env.PATH);
        expect(invocation.env.KOED_EXPERIENCE_REPLAY_TASK_CACHE_DIR).toBe(
          "/private/task-cache"
        );
        expect(invocation.env.KOED_BENCHMARK_DOCKER_RUN_LABEL).toBe(
          "tb4-pilot-test"
        );
        return successfulExecution(invocation);
      });
      await new HarborClient({
        executor,
        environment: { KOED_BENCHMARK_MCP_TOKEN: "trial-secret" }
      }).run(request);
    } finally {
      if (previous === undefined) delete process.env.UNRELATED_OPERATOR_SECRET;
      else process.env.UNRELATED_OPERATOR_SECRET = previous;
      if (previousCache === undefined)
        delete process.env.KOED_EXPERIENCE_REPLAY_TASK_CACHE_DIR;
      else process.env.KOED_EXPERIENCE_REPLAY_TASK_CACHE_DIR = previousCache;
      if (previousLabel === undefined)
        delete process.env.KOED_BENCHMARK_DOCKER_RUN_LABEL;
      else process.env.KOED_BENCHMARK_DOCKER_RUN_LABEL = previousLabel;
    }
  });

  it("enforces output bounds even when an injected executor does not", async () => {
    const { request } = await fixture();
    const client = new HarborClient({
      maxStdoutBytes: 10,
      executor: async () => ({
        exitCode: 0,
        signal: null,
        stdout: result,
        stderr: ""
      })
    });
    await expect(client.run(request)).rejects.toMatchObject({
      category: "output-limit"
    });
  });

  it("recovers a completed result from its persisted artifact", async () => {
    const { runRoot, request } = await fixture();
    const client = new HarborClient({
      executor: async (invocation) => {
        await notifyLifecycle(invocation.env, "agent_started");
        await notifyLifecycle(invocation.env, "agent_ended");
        await notifyLifecycle(invocation.env, "trial_ended");
        const resultPath = path.join(runRoot, request.result_path!);
        await mkdir(path.dirname(resultPath), { recursive: true });
        await writeFile(resultPath, `${result}\n`);
        return {
          exitCode: 0,
          signal: null,
          stdout: `Harbor diagnostic\n${result}\n`,
          stderr: ""
        };
      }
    });

    await expect(client.run(request)).resolves.toMatchObject({
      schema_version: "koed-harbor-result-v1"
    });
  });

  it.each([
    [
      "process-exit",
      { exitCode: 2, signal: null, stdout: "", stderr: "contract error" }
    ],
    [
      "invalid-output",
      {
        exitCode: 0,
        signal: null,
        stdout: `${result}\n${result}\n`,
        stderr: ""
      }
    ]
  ] as const)(
    "categorizes %s failures without exposing stderr",
    async (category, execution) => {
      const { request } = await fixture();
      const client = new HarborClient({
        executor: async (invocation) => {
          if (execution.exitCode === 0) {
            await notifyLifecycle(invocation.env, "agent_started");
            await notifyLifecycle(invocation.env, "agent_ended");
            await notifyLifecycle(invocation.env, "trial_ended");
          }
          return execution;
        }
      });
      let thrown: unknown;
      try {
        await client.run(request);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(HarborClientError);
      expect(thrown).toMatchObject({ category });
      expect(String(thrown)).not.toContain("contract error");
    }
  );
});
