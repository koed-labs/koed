import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CODEX_CA_BUNDLE } from "./codex-ca-bundle.js";
import { resolveExperienceReplayConfig } from "./core/index.js";
import type { CoordinatorTask } from "./coordinator.js";
import {
  HarborExecutionAdapter,
  createHarborJobConfig,
  createDeterministicSmokeTelemetry,
  recordedCodexAllowedHosts,
  createTrialClaudeConfiguration
} from "./harbor-execution-adapter.js";
import type {
  HarborRunRequest,
  SubprocessExecutor,
  SubprocessInvocation,
  SubprocessResult
} from "./harbor-client.js";
import { HarborClient } from "./harbor-client.js";
import type { HarborLifecycleCallbacks } from "./harbor-lifecycle.js";
import { assertCompleteReplayTelemetry } from "./telemetry.js";

const digest = (value: string): string =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;

const task: CoordinatorTask = {
  name: "terminal-bench/cad-model",
  taskDigest: `sha256:${"1".repeat(64)}`,
  category: "synthetic",
  expertTimeSeconds: 1,
  agentTimeoutSeconds: 7_200,
  verifierTimeoutSeconds: 240,
  resourceClass: "synthetic-cpu",
  reward: { minimum: 0, maximum: 1, successValue: 1 }
};

const config = (runRoot: string) =>
  resolveExperienceReplayConfig({
    version: 1,
    profile: "smoke",
    seed: "adapter-smoke",
    output_dir: runRoot,
    codex_cli: {
      version: "deterministic-codex",
      host_sha256: "a".repeat(64),
      container_sha256: "a".repeat(64),
      container_code_mode_host_sha256: "b".repeat(64)
    },
    coding_agent: { id: "deterministic-codex", reasoning_effort: "low" },
    memory_answer: {
      model: { id: "deterministic", reasoning_effort: "low" },
      prompt_version: "v1",
      output_schema_version: "v1"
    },
    lcm_summary: {
      model: { id: "deterministic", reasoning_effort: "low" },
      prompt_version: "v1",
      output_schema_version: "v1"
    },
    session_title: {
      model: { id: "deterministic", reasoning_effort: "low" },
      prompt_version: "v1",
      output_schema_version: "v1"
    },
    trajectory_judge: {
      model: { id: "deterministic-smoke", reasoning_effort: "low" },
      prompt_version: "experience-replay-trajectory-judge-v1",
      output_schema_version: "experience-replay-trajectory-judge-v1"
    },
    embedding: {
      model: "deterministic",
      artifact_sha256: "b".repeat(64),
      tokenizer: "whitespace-v1",
      transform: "none-v1",
      dimensions: 4
    },
    price_table: {
      version: "v1",
      sha256: "c".repeat(64),
      models: {}
    },
    timeouts: {
      agent_seconds: 2,
      judge_seconds: 2,
      setup_seconds: 3,
      verifier_seconds: 5,
      preparation_seconds: 7,
      teardown_seconds: 11
    },
    admission: {
      maximum_trajectory_bytes: 1_000_000,
      estimated_attempt_artifact_bytes: 1,
      estimated_image_bytes_per_task: 0,
      scratch_multiplier: 1,
      minimum_free_space_reserve_bytes: 0,
      max_input_tokens_per_call: 1,
      max_output_tokens_per_call: 1,
      max_memory_answer_calls_per_attempt: 1,
      max_preparation_calls_per_source: 1
    }
  });

describe("native Claude trial configuration", () => {
  it("selects the native Claude Harbor adapter without exposing credentials in job settings", () => {
    const trial = createTrialClaudeConfiguration({
      condition: "relevant",
      model: "claude-haiku-pinned",
      reasoningEffort: "low",
      version: "2.1.118",
      bridgeUrl: "http://host.docker.internal:1234",
      bridgeToken: "private-test-token"
    });
    const base = config("/tmp/claude-job");
    const job = createHarborJobConfig(
      {
        task,
        runRoot: "/tmp/claude-job",
        lifecycle: {},
        config: {
          ...base,
          coding_agent: {
            id: "claude-haiku-pinned",
            reasoning_effort: "low",
            harness: "claude"
          },
          claude_cli: {
            version: "2.1.118",
            host_sha256: "c".repeat(64),
            container_sha256: "d".repeat(64)
          }
        }
      },
      "claude-job",
      "relevant",
      trial,
      "subscription",
      "recorded"
    );
    expect(job.agents).toEqual([
      expect.objectContaining({
        name: "claude-code",
        model_name: "anthropic/claude-haiku-pinned",
        env: {
          CLAUDE_CODE_OAUTH_TOKEN: "${CLAUDE_CODE_OAUTH_TOKEN}",
          CLAUDE_FORCE_OAUTH: "1",
          MCP_TOOL_TIMEOUT: "32000",
          KOED_BENCHMARK_MCP_TOKEN: "${KOED_BENCHMARK_MCP_TOKEN}"
        }
      })
    ]);
    expect(JSON.stringify(job)).not.toContain("private-test-token");
  });
  it("rejects unsupported Claude source generation before launching a caller", async () => {
    const executor = vi.fn();
    const adapter = new HarborExecutionAdapter({
      mode: "smoke",
      corpusManifest: "/pinned/corpus.json",
      executor
    });
    const base = config("/tmp/claude-source");
    await expect(
      adapter.runSource({
        task,
        runRoot: "/tmp/claude-source",
        lifecycle: {},
        config: {
          ...base,
          coding_agent: {
            id: "claude-haiku-pinned",
            reasoning_effort: "low",
            harness: "claude"
          }
        },
        attemptId: "source",
        executionGeneration: 1,
        freezeManifestPath: "source.json",
        freezeTrajectoryPath: "source.atif.json",
        sanitizedTokenQuartile: 0
      })
    ).rejects.toThrow("frozen Codex source collection");
    expect(executor).not.toHaveBeenCalled();
  });
  it("isolates Claude settings and keeps bearer credentials out of serialized configuration", () => {
    const trial = createTrialClaudeConfiguration({
      condition: "relevant",
      model: "claude-haiku-pinned",
      reasoningEffort: "low",
      version: "2.1.118",
      bridgeUrl: "http://host.docker.internal:1234",
      bridgeToken: "private-test-token",
      requireMemoryAnswer: true
    });
    expect(trial.serialized).not.toContain("private-test-token");
    expect(trial.inline).toMatchObject({
      effort: "low",
      koed_mcp_url: "http://host.docker.internal:1234",
      config: { disableAutoMemory: true, enableAllProjectMcpServers: false }
    });
    expect(trial.agentEnvironment).toEqual({
      KOED_BENCHMARK_MCP_TOKEN: "private-test-token"
    });
    expect(trial.inline.append_system_prompt).toContain("memory_answer");
    const cold = createTrialClaudeConfiguration({
      condition: "cold",
      model: "claude-haiku-pinned",
      reasoningEffort: "low",
      version: "2.1.118"
    });
    expect(cold.agentEnvironment).toBeNull();
    expect(cold.inline).not.toHaveProperty("koed_mcp_url");
    expect(() =>
      createTrialClaudeConfiguration({
        condition: "cold",
        model: "claude-haiku-pinned",
        reasoningEffort: "xhigh",
        version: "2.1.118"
      })
    ).toThrow("xhigh");
  });
});

const lifecycleEvent = async (
  invocation: SubprocessInvocation,
  request: HarborRunRequest,
  event: "agent_started" | "agent_ended" | "trial_ended"
): Promise<void> => {
  const socketPath = invocation.env.KOED_HARBOR_LIFECYCLE_SOCKET;
  const token = invocation.env.KOED_HARBOR_LIFECYCLE_TOKEN;
  if (!socketPath || !token) throw new Error("missing lifecycle channel");
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let response = "";
    socket.on("data", (chunk) => (response += chunk.toString("utf8")));
    socket.once("error", reject);
    socket.once("end", () => {
      try {
        expect(JSON.parse(response)).toEqual({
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
          attempt_kind: request.attempt_kind,
          event,
          trial_id: `trial-${request.attempt_kind}`,
          task_name: request.task_name,
          timestamp: "2026-08-12T00:00:00.000Z"
        })}\n`
      );
    });
  });
};

interface ExecutorCapture {
  requests: HarborRunRequest[];
  invocations: SubprocessInvocation[];
}

const successfulExecutor =
  (
    capture: ExecutorCapture,
    options: {
      reward?: number | null;
      passed?: boolean;
      failureCategory?: string | null;
      replayArtifactFailure?: "missing" | "changed";
      invalidInstructionDigest?: boolean;
      instructionPolicy?: string;
      usageUnavailable?: boolean;
      nativeUsage?: boolean;
      currentGuidance?: boolean;
      nativeGuidance?: boolean;
      frozenGuidanceMismatch?: boolean;
      caBundle?: boolean;
      missingFrozenCaBundle?: boolean;
      frozenTrialMismatch?: boolean;
    } = {}
  ): SubprocessExecutor =>
  async (invocation) => {
    const requestPath = invocation.args.at(-1);
    if (!requestPath) throw new Error("missing request path");
    const serialized = await readFile(requestPath, "utf8");
    const request = JSON.parse(serialized) as HarborRunRequest;
    capture.requests.push(request);
    capture.invocations.push(invocation);
    const currentGuidance = options.currentGuidance
      ? {
          policy: options.nativeGuidance
            ? "koed-memory-eval-task-instruction-v4"
            : "koed-memory-eval-task-instruction-v3",
          original_sha256: `sha256:${"4".repeat(64)}`,
          adapted_sha256: `sha256:${"5".repeat(64)}`,
          agent_guidance_sha256: null,
          task_agent_guidance_sha256: null,
          injected_agent_guidance_sha256: null,
          guidance_policy: "task-only-v1",
          ...(options.nativeGuidance
            ? {
                native_instruction_channel: "codex-developer-instructions",
                native_instruction_sha256: null,
                native_instruction_delivery: "observed"
              }
            : {})
        }
      : undefined;
    const frozenGuidance = currentGuidance
      ? {
          ...currentGuidance,
          ...(options.frozenGuidanceMismatch
            ? options.nativeGuidance
              ? { native_instruction_sha256: `sha256:${"7".repeat(64)}` }
              : { original_sha256: `sha256:${"7".repeat(64)}` }
            : {})
        }
      : undefined;

    await lifecycleEvent(invocation, request, "agent_started");
    await lifecycleEvent(invocation, request, "agent_ended");
    const trajectory = `${JSON.stringify({
      schema_version: "ATIF-v1.7",
      session_id: request.attempt_kind,
      agent: { name: "codex", version: "deterministic" },
      steps: []
    })}\n`;
    if (request.attempt_kind === "source") {
      const trajectoryPath = path.join(
        request.run_root,
        request.freeze_trajectory_to
      );
      await mkdir(path.dirname(trajectoryPath), { recursive: true });
      await writeFile(trajectoryPath, trajectory, { flag: "wx" });
      const manifest = {
        schema_version: "koed-harbor-freeze-v1",
        ...(frozenGuidance
          ? { task_instruction_adaptation: frozenGuidance }
          : {}),
        adapter: {
          name: "harbor-codex",
          ...(options.caBundle && !options.missingFrozenCaBundle
            ? { codex_ca_bundle: CODEX_CA_BUNDLE }
            : {}),
          version: "0.21.0",
          commit: "64afbbcb62165950301e1a6407c729aa26d844ff",
          raw_reasoning_capture_disabled: true
        },
        source_attempt: {
          trial_id: options.frozenTrialMismatch
            ? "other-trial"
            : "trial-source",
          task_name: request.task_name
        },
        lifecycle: [],
        cutoff: {
          agent_last_native_event_ordinal: null,
          step_identities: []
        },
        frozen_artifact: {
          relative_path: request.freeze_trajectory_to,
          sha256: digest(trajectory),
          size_bytes: Buffer.byteLength(trajectory),
          file_identity: { device: 1, inode: 1 }
        }
      };
      const manifestText = `${JSON.stringify(manifest)}\n`;
      const manifestPath = path.join(
        request.run_root,
        request.freeze_manifest_path
      );
      await mkdir(path.dirname(manifestPath), { recursive: true });
      await writeFile(manifestPath, manifestText, { flag: "wx" });
      (
        request as HarborRunRequest & { __manifestDigest?: string }
      ).__manifestDigest = digest(manifestText);
    } else {
      const trajectoryPath = path.join(
        request.run_root,
        request.replay_trajectory_path
      );
      await mkdir(path.dirname(trajectoryPath), { recursive: true });
      await writeFile(trajectoryPath, trajectory, { flag: "wx" });
      if (options.replayArtifactFailure === "missing") await rm(trajectoryPath);
      if (options.replayArtifactFailure === "changed")
        await writeFile(trajectoryPath, `${trajectory}verifier output`);
      const replayManifest = {
        schema_version: "koed-harbor-freeze-v1",
        ...(frozenGuidance
          ? { task_instruction_adaptation: frozenGuidance }
          : {}),
        adapter: {
          name: "harbor-codex",
          ...(options.caBundle && !options.missingFrozenCaBundle
            ? { codex_ca_bundle: CODEX_CA_BUNDLE }
            : {}),
          version: "0.21.0",
          commit: "64afbbcb62165950301e1a6407c729aa26d844ff",
          raw_reasoning_capture_disabled: true
        },
        source_attempt: {
          trial_id: options.frozenTrialMismatch
            ? "other-trial"
            : "trial-replay",
          task_name: request.task_name
        },
        lifecycle: [
          {
            ordinal: 1,
            event: "agent_started",
            timestamp: "2026-08-12T00:00:00.000Z"
          },
          {
            ordinal: 2,
            event: "agent_ended",
            timestamp: "2026-08-12T00:00:01.000Z"
          },
          {
            ordinal: 3,
            event: "trajectory_materialized",
            timestamp: "2026-08-12T00:00:02.000Z"
          },
          {
            ordinal: 4,
            event: "verification_started",
            timestamp: "2026-08-12T00:00:02.000Z"
          }
        ],
        cutoff: {
          agent_last_native_event_ordinal: null,
          step_identities: []
        },
        frozen_artifact: {
          relative_path: request.replay_trajectory_path,
          sha256: digest(trajectory),
          size_bytes: Buffer.byteLength(trajectory),
          file_identity: { device: 1, inode: 1 }
        }
      };
      const replayManifestText = `${JSON.stringify(replayManifest)}\n`;
      const replayManifestPath = path.join(
        request.run_root,
        request.freeze_manifest_path
      );
      await mkdir(path.dirname(replayManifestPath), { recursive: true });
      await writeFile(replayManifestPath, replayManifestText, { flag: "wx" });
      (
        request as HarborRunRequest & { __manifestDigest?: string }
      ).__manifestDigest = digest(replayManifestText);
    }
    await lifecycleEvent(invocation, request, "trial_ended");

    const reward = options.reward === undefined ? 1 : options.reward;
    const passed = options.passed ?? reward === 1;
    const failureCategory = options.failureCategory ?? null;
    const output = {
      schema_version: "koed-harbor-result-v1",
      runtime: {
        harbor_version: "0.21.0",
        harbor_commit: "64afbbcb62165950301e1a6407c729aa26d844ff",
        uv_lock_sha256: `sha256:${"2".repeat(64)}`,
        ...(options.caBundle ? { codex_ca_bundle: CODEX_CA_BUNDLE } : {}),
        task_instruction_adaptation: currentGuidance ?? {
          policy:
            options.instructionPolicy ?? "koed-memory-eval-task-instruction-v2",
          original_sha256: options.invalidInstructionDigest
            ? "not-a-digest"
            : `sha256:${"4".repeat(64)}`,
          adapted_sha256: `sha256:${"5".repeat(64)}`,
          agent_guidance_sha256: `sha256:${"6".repeat(64)}`
        }
      },
      job_lock_sha256: `sha256:${"3".repeat(64)}`,
      ...(request.attempt_kind === "source"
        ? {
            freeze_manifest_sha256: (
              request as HarborRunRequest & { __manifestDigest: string }
            ).__manifestDigest
          }
        : {
            replay_trajectory_sha256: digest(trajectory),
            freeze_manifest_sha256: (
              request as HarborRunRequest & { __manifestDigest: string }
            ).__manifestDigest
          }),
      result: {
        job_id: `job-${request.attempt_kind}`,
        n_total_trials: 1,
        n_completed_trials: 1,
        n_errored_trials: reward === null ? 1 : 0,
        phase_timings: {
          setup_ms: 12.5,
          agent_ms: 34.25,
          verifier_ms: 5.75
        },
        interactions: { turns: 1, tool_calls: 0 },
        usage: {
          input_tokens: options.usageUnavailable ? null : 0,
          cached_input_tokens: options.usageUnavailable ? null : 0,
          output_tokens: options.usageUnavailable ? null : 0,
          cost_usd: options.usageUnavailable ? null : 0
        },
        ...(options.nativeUsage
          ? {
              native_usage: {
                schema_version: "koed-native-usage-v1",
                provider: "openai",
                phase:
                  request.attempt_kind === "source" ? "source" : "evaluation",
                role: "coding-agent",
                scope: "frozen-atif-step-metrics",
                reported_cost_estimate_usd: null,
                requests: [
                  {
                    model: "gpt-6-luna",
                    prompt_tokens: 100,
                    input_tokens: 60,
                    cache_read_input_tokens: 30,
                    cache_write_input_tokens: 10,
                    cache_write_5m_input_tokens: null,
                    cache_write_1h_input_tokens: null,
                    output_tokens: 20,
                    reasoning_output_tokens: 5
                  }
                ]
              }
            }
          : {}),
        trials: [
          {
            trial_id: `trial-${request.attempt_kind}`,
            task_name: request.task_name,
            primary_reward: { field: "reward", value: reward, passed },
            errored: reward === null,
            failure_category: failureCategory
          }
        ]
      }
    };
    return {
      exitCode: 0,
      signal: null,
      stdout: `${JSON.stringify(output)}\n`,
      stderr: ""
    };
  };

const fixture = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "harbor-adapter-"));
  const runRoot = path.join(root, "run");
  await mkdir(runRoot);
  return { root, runRoot, corpusManifest: path.join(root, "corpus.json") };
};

const acknowledgedLifecycle = (events: string[]): HarborLifecycleCallbacks => ({
  onAgentStarted: () => {
    events.push("activate");
  },
  onAgentEnded: () => {
    events.push("revoke");
  },
  onTrialEnded: () => {
    events.push("ended");
  }
});

describe("HarborExecutionAdapter", () => {
  it("preserves task-authored timeouts in recorded Harbor jobs", () => {
    const recorded = createHarborJobConfig(
      {
        config: config("/tmp/recorded"),
        task,
        runRoot: "/tmp/recorded",
        lifecycle: acknowledgedLifecycle([])
      },
      "recorded-timeout-contract",
      "cold",
      {
        serialized: "",
        inline: {},
        agentEnvironment: null
      },
      "subscription",
      "recorded"
    );
    expect(recorded.verifier).toEqual({ disable: false });
    const agents = recorded.agents as Array<Record<string, unknown>>;
    expect(agents).toHaveLength(1);
    expect(agents[0]).not.toHaveProperty("override_timeout_sec");
  });

  it.each([
    ["codex", "cold"],
    ["codex", "relevant"],
    ["claude", "cold"],
    ["claude", "relevant"]
  ] as const)(
    "passes official deadlines and aligned Memory budgets to recorded %s/%s",
    async (harness, condition) => {
      const { runRoot, corpusManifest } = await fixture();
      const officialTask = {
        ...task,
        agentTimeoutSeconds: 28_800,
        verifierTimeoutSeconds: 900
      };
      const replayConfig = {
        ...config(runRoot),
        timeouts: {
          ...config(runRoot).timeouts,
          setup_seconds: 300,
          agent_seconds: 28_800,
          teardown_seconds: 60
        },
        coding_agent: {
          id: harness === "claude" ? "claude-haiku-5-5" : "gpt-6-luna",
          reasoning_effort:
            harness === "claude" ? ("medium" as const) : ("max" as const),
          harness
        },
        claude_cli: {
          version: "2.1.304",
          host_sha256: "a".repeat(64),
          container_sha256: "b".repeat(64)
        }
      };
      const stopped = new Error("Recorded client boundary reached");
      const run = vi
        .spyOn(HarborClient.prototype, "run")
        .mockRejectedValue(stopped);
      try {
        const adapter = new HarborExecutionAdapter({
          mode: "recorded",
          corpusManifest,
          codingHarness: harness,
          ...(harness === "claude"
            ? {
                claudeOAuthToken: "fixture-only",
                containerClaudeBinary: "/pinned/claude"
              }
            : {
                providerApiKey: "fixture-only",
                containerCodexBinary: "/pinned/codex"
              }),
          frozenTaskImages: {
            [officialTask.name]: `fixture.invalid/task@sha256:${"a".repeat(64)}`
          }
        });
        await expect(
          adapter.runReplay({
            task: officialTask,
            condition,
            ...(condition === "relevant"
              ? {
                  bridgeUrl: "http://host.docker.internal:1234",
                  bridgeToken: "fixture-token"
                }
              : {}),
            repeat: 0,
            executionGeneration: 1,
            runRoot,
            lifecycle: {},
            config: replayConfig
          })
        ).rejects.toBe(stopped);
        expect(run).toHaveBeenCalledOnce();
        const client = run.mock.contexts[0] as unknown as {
          timeoutMs: number;
          terminationGraceMs: number;
        };
        expect(client.timeoutMs).toBe((300 + 28_800 + 900 + 60) * 1000);
        expect(client.terminationGraceMs).toBe(61_000);
        const request = run.mock.calls[0]![0];
        const agent = (
          request.job_config.agents as Array<Record<string, unknown>>
        )[0]!;
        if (condition === "relevant") {
          if (harness === "codex")
            expect(agent.kwargs).toMatchObject({
              config: { mcp_servers: { koed: { tool_timeout_sec: 1830 } } }
            });
          else expect(agent.env).toMatchObject({ MCP_TOOL_TIMEOUT: "1830000" });
        } else if (harness === "claude") {
          expect(agent.env).toEqual({
            CLAUDE_CODE_OAUTH_TOKEN: "${CLAUDE_CODE_OAUTH_TOKEN}",
            CLAUDE_FORCE_OAUTH: "1"
          });
        }
        expect(request.job_config.verifier).toEqual({ disable: false });
        expect(request.job_config.agents).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: harness === "claude" ? "claude-code" : "codex",
              model_name:
                harness === "claude"
                  ? `anthropic/${replayConfig.coding_agent.id}`
                  : replayConfig.coding_agent.id
            })
          ])
        );
      } finally {
        run.mockRestore();
      }
    }
  );

  it.each([undefined, "all"] as const)(
    "forwards hardware policy %s in a pinned source trial",
    async (taskHardware) => {
      const { runRoot, corpusManifest } = await fixture();
      const capture: ExecutorCapture = { requests: [], invocations: [] };
      const events: string[] = [];
      const adapter = new HarborExecutionAdapter({
        mode: "smoke",
        corpusManifest,
        taskHardware,
        executor: successfulExecutor(capture),
        requestId: () => "source-request"
      });
      const result = await adapter.runSource({
        task,
        attemptId: `source:${task.taskDigest}`,
        executionGeneration: 1,
        runRoot,
        freezeTrajectoryPath: "source/cad/trajectory.json",
        freezeManifestPath: "source/cad/manifest.json",
        sanitizedTokenQuartile: 2,
        lifecycle: acknowledgedLifecycle(events),
        config: config(runRoot)
      });

      expect(events).toEqual(["activate", "revoke", "ended"]);
      expect(capture.requests[0]?.task_hardware).toBe(
        taskHardware ?? "cpu-only"
      );
      expect(capture.requests).toHaveLength(1);
      expect(capture.requests[0]).toMatchObject({
        schema_version: "koed-harbor-run-v1",
        attempt_kind: "source",
        task_name: task.name,
        task_image: `koed.invalid/cad-model@sha256:${"0".repeat(64)}`,
        freeze_trajectory_to: "source/cad/trajectory.json",
        freeze_manifest_path: "source/cad/manifest.json",
        job_config: {
          retry: { max_retries: 0 },
          agents: [
            {
              name: "codex",
              n_concurrent: 1,
              kwargs: {
                config: { approval_policy: "never" },
                version: "deterministic-codex"
              }
            }
          ]
        }
      });
      expect(capture.invocations[0]?.timeoutMs).toBe(21_000);
      expect(result).toMatchObject({
        reward: 1,
        passed: true,
        sanitizedTokenQuartile: 2,
        result: {
          schemaVersion: "koed-harbor-execution-capture-v1",
          attemptKind: "source"
        }
      });
    }
  );

  it("captures an attested replay trajectory outside public telemetry", async () => {
    const { runRoot, corpusManifest } = await fixture();
    const capture: ExecutorCapture = { requests: [], invocations: [] };
    const token = "opaque-bridge-credential";
    const adapter = new HarborExecutionAdapter({
      mode: "smoke",
      corpusManifest,
      executor: successfulExecutor(capture)
    });
    const execution = await adapter.runReplay({
      task,
      condition: "relevant",
      repeat: 0,
      executionGeneration: 1,
      runRoot,
      bridgeUrl: "http://127.0.0.1:4321",
      bridgeToken: token,
      lifecycle: acknowledgedLifecycle([]),
      config: config(runRoot)
    });

    const request = capture.requests[0] as unknown as Record<string, unknown>;
    expect(request.attempt_kind).toBe("replay");
    expect(request.freeze_manifest_path).toBe(
      "harbor-replay-trajectories/cad-model-relevant-0-1.freeze-manifest.json"
    );
    expect(request).not.toHaveProperty("freeze_trajectory_to");
    expect(request.replay_trajectory_path).toBe(
      "harbor-replay-trajectories/cad-model-relevant-0-1.atif.json"
    );
    expect(JSON.stringify(request)).not.toContain(token);
    expect(request).not.toHaveProperty("developer_instructions_sha256");
    expect(request).not.toHaveProperty(
      "job_config.agents.0.kwargs.config.developer_instructions"
    );
    expect(request).toMatchObject({
      job_config: {
        agents: [
          {
            kwargs: {
              config: {
                mcp_servers: {
                  koed: {
                    bearer_token_env_var: "KOED_BENCHMARK_MCP_TOKEN",
                    enabled_tools: [
                      "memory_answer",
                      "memory_answer_result",
                      "memory_answer_cancel",
                      "memory_answer_evidence"
                    ]
                  }
                }
              }
            }
          }
        ]
      }
    });
    expect(capture.invocations[0]?.env.KOED_BENCHMARK_MCP_TOKEN).toBe(token);
    expect(JSON.stringify(execution.result)).not.toContain(token);
    expect(execution.result.runtime.taskInstructionAdaptation).toEqual({
      policy: "koed-memory-eval-task-instruction-v2",
      originalSha256: `sha256:${"4".repeat(64)}`,
      adaptedSha256: `sha256:${"5".repeat(64)}`,
      agentGuidanceSha256: `sha256:${"6".repeat(64)}`
    });
    expect(execution.replayTrajectoryArtifact).toMatchObject({
      path: request.replay_trajectory_path,
      sha256: digest(
        `${JSON.stringify({
          schema_version: "ATIF-v1.7",
          session_id: "replay",
          agent: { name: "codex", version: "deterministic" },
          steps: []
        })}\n`
      )
    });
    expect(JSON.stringify(execution.telemetry)).not.toContain(
      request.replay_trajectory_path
    );
    expect(JSON.stringify(execution.telemetry)).not.toContain(
      execution.replayTrajectoryArtifact?.sha256
    );
    expect(() =>
      assertCompleteReplayTelemetry(execution.telemetry)
    ).not.toThrow();
    expect(execution.telemetry.harbor?.metrics).toMatchObject({
      reward: 1,
      passed: true,
      setupMs: 12.5,
      agentMs: 34.25,
      verifierMs: 5.75
    });
  });

  it("rejects a malformed task-instruction adaptation attestation", async () => {
    const { runRoot, corpusManifest } = await fixture();
    const capture: ExecutorCapture = { requests: [], invocations: [] };
    const adapter = new HarborExecutionAdapter({
      mode: "smoke",
      corpusManifest,
      executor: successfulExecutor(capture, {
        invalidInstructionDigest: true
      })
    });

    await expect(
      adapter.runReplay({
        task,
        condition: "cold",
        repeat: 0,
        executionGeneration: 1,
        runRoot,
        lifecycle: acknowledgedLifecycle([]),
        config: config(runRoot)
      })
    ).rejects.toThrow(
      "Harbor task instruction adaptation original_sha256 is invalid"
    );
  });

  it("rejects a frozen artifact bound to a different native trial", async () => {
    const { runRoot, corpusManifest } = await fixture();
    const capture: ExecutorCapture = { requests: [], invocations: [] };
    const adapter = new HarborExecutionAdapter({
      mode: "smoke",
      corpusManifest,
      executor: successfulExecutor(capture, { frozenTrialMismatch: true })
    });
    await expect(
      adapter.runReplay({
        task,
        condition: "cold",
        repeat: 0,
        executionGeneration: 1,
        runRoot,
        lifecycle: acknowledgedLifecycle([]),
        config: config(runRoot)
      })
    ).rejects.toThrow("Harbor replay freeze manifest is missing or invalid");
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true]
  ])(
    "binds guidance to frozen provenance (native=%s, mismatch=%s)",
    async (native, mismatch) => {
      const { runRoot, corpusManifest } = await fixture();
      const capture: ExecutorCapture = { requests: [], invocations: [] };
      const adapter = new HarborExecutionAdapter({
        mode: "smoke",
        corpusManifest,
        executor: successfulExecutor(capture, {
          currentGuidance: true,
          nativeGuidance: native,
          frozenGuidanceMismatch: mismatch
        })
      });
      const result = adapter.runReplay({
        task,
        condition: "cold",
        repeat: 0,
        executionGeneration: 1,
        runRoot,
        lifecycle: acknowledgedLifecycle([]),
        config: config(runRoot)
      });
      if (mismatch)
        await expect(result).rejects.toThrow(
          "Harbor replay freeze manifest is missing or invalid"
        );
      else
        expect(
          (await result).result.runtime.taskInstructionAdaptation
        ).toMatchObject({
          policy: native
            ? "koed-memory-eval-task-instruction-v4"
            : "koed-memory-eval-task-instruction-v3",
          agentGuidanceSha256: null,
          injectedAgentGuidanceSha256: null,
          guidancePolicy: "task-only-v1"
        });
    }
  );

  it("rejects an unsupported task-instruction adaptation policy", async () => {
    const { runRoot, corpusManifest } = await fixture();
    const capture: ExecutorCapture = { requests: [], invocations: [] };
    const adapter = new HarborExecutionAdapter({
      mode: "smoke",
      corpusManifest,
      executor: successfulExecutor(capture, {
        instructionPolicy: "unknown-policy-v1"
      })
    });

    await expect(
      adapter.runReplay({
        task,
        condition: "cold",
        repeat: 0,
        executionGeneration: 1,
        runRoot,
        lifecycle: acknowledgedLifecycle([]),
        config: config(runRoot)
      })
    ).rejects.toThrow(
      "Harbor task instruction adaptation policy is unsupported"
    );
  });

  it.each([false, true])(
    "binds the scoped Codex public CA to frozen provenance (missing=%s)",
    async (missing) => {
      const { runRoot, corpusManifest } = await fixture();
      const capture: ExecutorCapture = { requests: [], invocations: [] };
      const adapter = new HarborExecutionAdapter({
        mode: "smoke",
        corpusManifest,
        executor: successfulExecutor(capture, {
          currentGuidance: true,
          caBundle: true,
          missingFrozenCaBundle: missing
        })
      });
      const result = adapter.runReplay({
        task,
        condition: "cold",
        repeat: 0,
        executionGeneration: 1,
        runRoot,
        lifecycle: acknowledgedLifecycle([]),
        config: config(runRoot)
      });
      if (missing)
        await expect(result).rejects.toThrow(
          "Harbor replay freeze manifest is missing or invalid"
        );
      else
        expect((await result).result.runtime.codexCaBundle).toEqual(
          CODEX_CA_BUNDLE
        );
    }
  );

  it("authorizes private developer instructions on replay attempts", async () => {
    const { runRoot, corpusManifest } = await fixture();
    const capture: ExecutorCapture = { requests: [], invocations: [] };
    const adapter = new HarborExecutionAdapter({
      mode: "smoke",
      corpusManifest,
      executor: successfulExecutor(capture)
    });
    const developerInstructions = "Private verifier-qualified guidance.";

    await adapter.runReplay({
      task,
      condition: "direct_guidance",
      repeat: 0,
      executionGeneration: 1,
      runRoot,
      developerInstructions,
      lifecycle: acknowledgedLifecycle([]),
      config: config(runRoot)
    });

    expect(capture.requests[0]).toMatchObject({
      developer_instructions_sha256: createHash("sha256")
        .update(developerInstructions)
        .digest("hex")
    });
  });

  it("requires one relevant recall only in the explicit product-path proof", async () => {
    const { runRoot, corpusManifest } = await fixture();
    const capture: ExecutorCapture = { requests: [], invocations: [] };
    const adapter = new HarborExecutionAdapter({
      mode: "smoke",
      corpusManifest,
      executor: successfulExecutor(capture),
      productPathProof: true
    });
    await adapter.runReplay({
      task,
      condition: "relevant",
      repeat: 0,
      executionGeneration: 1,
      runRoot,
      bridgeUrl: "http://127.0.0.1:4321",
      bridgeToken: "opaque-bridge-credential",
      lifecycle: acknowledgedLifecycle([]),
      config: config(runRoot)
    });

    expect(JSON.stringify(capture.requests[0]?.job_config)).toContain(
      "call the available memory_answer tool exactly once"
    );
  });

  it("preserves completed failed trials as null-reward evidence", async () => {
    const { runRoot, corpusManifest } = await fixture();
    const capture: ExecutorCapture = { requests: [], invocations: [] };
    const adapter = new HarborExecutionAdapter({
      mode: "smoke",
      corpusManifest,
      executor: successfulExecutor(capture, {
        reward: null,
        passed: false,
        failureCategory: "verifier_failed"
      })
    });

    const result = await adapter.runSource({
      task,
      attemptId: `source:${task.taskDigest}`,
      executionGeneration: 1,
      runRoot,
      freezeTrajectoryPath: "source/failed/trajectory.json",
      freezeManifestPath: "source/failed/manifest.json",
      sanitizedTokenQuartile: 2,
      lifecycle: acknowledgedLifecycle([]),
      config: config(runRoot)
    });

    expect(result).toMatchObject({ reward: null, passed: false });
    expect(result.result).toMatchObject({
      trial: { reward: null, failureCategory: "verifier_failed" }
    });

    const replay = await adapter.runReplay({
      task,
      condition: "cold",
      repeat: 0,
      executionGeneration: 1,
      runRoot,
      lifecycle: acknowledgedLifecycle([]),
      config: config(runRoot)
    });
    expect(replay.telemetry.harbor?.metrics).toMatchObject({
      reward: null,
      passed: false,
      failureCategory: "verifier_failed",
      failureKind: "infrastructure",
      failurePhase: "verifier"
    });
    expect(replay.replayTrajectoryArtifact?.sha256).toMatch(
      /^sha256:[a-f0-9]{64}$/u
    );
  });

  it("retains observed native categories from a failed attempt with missing legacy totals", async () => {
    const { runRoot, corpusManifest } = await fixture();
    const adapter = new HarborExecutionAdapter({
      mode: "smoke",
      corpusManifest,
      executor: successfulExecutor(
        { requests: [], invocations: [] },
        {
          reward: null,
          passed: false,
          failureCategory: "agent_failed",
          usageUnavailable: true,
          nativeUsage: true
        }
      )
    });
    const result = await adapter.runReplay({
      task,
      condition: "cold",
      repeat: 0,
      executionGeneration: 1,
      runRoot,
      lifecycle: acknowledgedLifecycle([]),
      config: config(runRoot)
    });
    expect(result.result.trial).toMatchObject({
      passed: false,
      failureCategory: "agent_failed",
      usage: { costUsd: null },
      nativeUsage: {
        phase: "evaluation",
        requests: [
          {
            input_tokens: 60,
            cache_read_input_tokens: 30,
            cache_write_input_tokens: 10,
            output_tokens: 20
          }
        ]
      }
    });
  });

  it("classifies an agent failure before validating unavailable usage", async () => {
    const { runRoot, corpusManifest } = await fixture();
    const adapter = new HarborExecutionAdapter({
      mode: "smoke",
      corpusManifest,
      executor: successfulExecutor(
        { requests: [], invocations: [] },
        {
          reward: null,
          passed: false,
          failureCategory: "agent_failed",
          usageUnavailable: true
        }
      )
    });

    await expect(
      adapter.runSource({
        task,
        attemptId: `source:${task.taskDigest}`,
        executionGeneration: 1,
        runRoot,
        freezeTrajectoryPath: "source/failed-agent/trajectory.json",
        freezeManifestPath: "source/failed-agent/manifest.json",
        sanitizedTokenQuartile: 2,
        lifecycle: acknowledgedLifecycle([]),
        config: config(runRoot)
      })
    ).rejects.toMatchObject({
      name: "HarborClientError",
      category: "process-exit",
      contractCode: "AGENT_FAILED"
    });
  });

  it.each(["missing", "changed"] as const)(
    "rejects a %s replay trajectory artifact",
    async (replayArtifactFailure) => {
      const { runRoot, corpusManifest } = await fixture();
      const capture: ExecutorCapture = { requests: [], invocations: [] };
      const adapter = new HarborExecutionAdapter({
        mode: "smoke",
        corpusManifest,
        executor: successfulExecutor(capture, { replayArtifactFailure })
      });

      await expect(
        adapter.runReplay({
          task,
          condition: "cold",
          repeat: 0,
          executionGeneration: 1,
          runRoot,
          lifecycle: acknowledgedLifecycle([]),
          config: config(runRoot)
        })
      ).rejects.toMatchObject({ category: "invalid-output" });
    }
  );

  it("rejects rewards outside the task range or inconsistent success value", async () => {
    for (const invalid of [
      { reward: 2, passed: false },
      { reward: 0, passed: true }
    ]) {
      const { runRoot, corpusManifest } = await fixture();
      const capture: ExecutorCapture = { requests: [], invocations: [] };
      const adapter = new HarborExecutionAdapter({
        mode: "smoke",
        corpusManifest,
        executor: successfulExecutor(capture, invalid)
      });
      await expect(
        adapter.runReplay({
          task,
          condition: "cold",
          repeat: 0,
          executionGeneration: 1,
          runRoot,
          lifecycle: acknowledgedLifecycle([]),
          config: config(runRoot)
        })
      ).rejects.toThrow("CoordinatorTask contract");
    }
  });

  it("propagates cancellation and timeout controls through HarborClient", async () => {
    for (const terminationReason of ["cancelled", "timeout"] as const) {
      const { runRoot, corpusManifest } = await fixture();
      const controller = new AbortController();
      const executor = vi.fn<SubprocessExecutor>(
        async (invocation): Promise<SubprocessResult> => {
          expect(invocation.signal).toBe(controller.signal);
          return {
            exitCode: null,
            signal: "SIGTERM",
            stdout: "",
            stderr: "",
            terminationReason
          };
        }
      );
      const adapter = new HarborExecutionAdapter({
        mode: "smoke",
        corpusManifest,
        executor
      });
      await expect(
        adapter.runReplay({
          task,
          condition: "cold",
          repeat: 0,
          executionGeneration: 1,
          runRoot,
          signal: controller.signal,
          lifecycle: acknowledgedLifecycle([]),
          config: config(runRoot)
        })
      ).rejects.toMatchObject({ category: terminationReason });
    }
  });

  it("requires protocol-backed smoke and forbids subprocess replacement in recorded mode", async () => {
    const { corpusManifest } = await fixture();
    expect(
      () => new HarborExecutionAdapter({ mode: "smoke", corpusManifest })
    ).toThrow("injected subprocess executor");
    expect(
      () =>
        new HarborExecutionAdapter({
          mode: "recorded",
          corpusManifest,
          executor: async () => ({
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: ""
          })
        })
    ).toThrow("real Harbor subprocess executor");
    expect(
      () => new HarborExecutionAdapter({ mode: "recorded", corpusManifest })
    ).toThrow("preflight-approved task images");
    expect(
      () =>
        new HarborExecutionAdapter({
          mode: "recorded",
          corpusManifest,
          frozenTaskImages: {},
          providerApiKey: "test-only",
          codexAuthJsonPath: "/tmp/auth.json"
        })
    ).toThrow("exactly one Codex authentication source");
    expect(
      () =>
        new HarborExecutionAdapter({
          mode: "recorded",
          corpusManifest,
          frozenTaskImages: {},
          codexAuthJsonPath: "/tmp/auth.json",
          containerCodexBinary: "/tmp/codex"
        })
    ).not.toThrow();
  });

  it("limits recorded Codex network access to its authentication endpoints", () => {
    expect(recordedCodexAllowedHosts("api_key")).toEqual(["api.openai.com"]);
    expect(recordedCodexAllowedHosts("subscription")).toEqual([
      "chatgpt.com",
      "auth.openai.com"
    ]);
  });

  it("builds all mandatory deterministic observer envelopes", () => {
    const identity = {
      taskDigest: task.taskDigest,
      condition: "cold",
      repeat: 0
    } as const;
    const telemetry = {
      identity,
      harbor: {
        identity,
        status: "available",
        metrics: {
          reward: 1,
          passed: true,
          setupMs: 1,
          agentMs: 2,
          verifierMs: 3,
          failureCategory: null,
          failureKind: null,
          failurePhase: null
        }
      } as const,
      ...createDeterministicSmokeTelemetry(identity)
    };
    expect(() => assertCompleteReplayTelemetry(telemetry)).not.toThrow();
  });

  it("reports deterministic Recall activity without inventing measurements", () => {
    const identity = {
      taskDigest: task.taskDigest,
      condition: "relevant",
      repeat: 0
    } as const;
    const telemetry = createDeterministicSmokeTelemetry(identity);
    expect(telemetry.codex?.metrics).toMatchObject({
      toolCalls: 1,
      mcpCalls: 1,
      memoryAnswerCalls: 1
    });
    expect(telemetry.koedRecall?.metrics).toMatchObject({
      searches: 1,
      evidenceCount: 1,
      projectionMs: null
    });
    expect(telemetry.processRss?.metrics).toEqual({
      apiBytes: null,
      runtimeBytes: null,
      workerBytes: null
    });
  });
});
