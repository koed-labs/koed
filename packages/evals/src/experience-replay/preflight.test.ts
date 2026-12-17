import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { resolveExperienceReplayConfig, sha256 } from "./core/index.js";
import {
  TERMINAL_BENCH_4_DATASET_NAME,
  TERMINAL_BENCH_4_DATASET_REF,
  TERMINAL_BENCH_4_PUBLIC_REFERENCE_JOB_ID
} from "./core/terminal-bench-reference.js";
import {
  freezeTaskImages,
  type TaskImageBuildInput
} from "./image-attestation.js";
import {
  attestPinnedInputs,
  createRecordedRunPreflightAdapters,
  preflightExperienceReplay,
  ProductPathPrerequisiteError,
  EXPERIENCE_REPLAY_BENCHMARK_SOURCE_ROOT,
  TERMINAL_BENCH_4_COMMIT
} from "./preflight.js";

const config = (profile: "smoke" | "quick") =>
  resolveExperienceReplayConfig({
    version: 1,
    profile,
    seed: "strict-preflight",
    output_dir: path.join(os.tmpdir(), "koed-preflight-output"),
    codex_cli: {
      version: "pinned-codex",
      host_sha256: "a".repeat(64),
      container_sha256: "a".repeat(64),
      container_code_mode_host_sha256: "b".repeat(64)
    },
    coding_agent: { id: "gpt-5.6-luna", reasoning_effort: "low" },
    memory_answer: {
      model: { id: "gpt-5.6-luna", reasoning_effort: "low" },
      prompt_version: "memory-answer-v1",
      output_schema_version: "memory-answer-v1"
    },
    lcm_summary: {
      model: { id: "gpt-5.6-luna", reasoning_effort: "low" },
      prompt_version: "lcm-v1",
      output_schema_version: "lcm-v1"
    },
    session_title: {
      model: { id: "gpt-5.6-luna", reasoning_effort: "low" },
      prompt_version: "title-v1",
      output_schema_version: "title-v1"
    },
    trajectory_judge: {
      model: {
        id: profile === "smoke" ? "deterministic-smoke" : "gpt-5.6-luna",
        reasoning_effort: profile === "smoke" ? "low" : "medium"
      },
      prompt_version: "experience-replay-trajectory-judge-v1",
      output_schema_version: "experience-replay-trajectory-judge-v1"
    },
    embedding: {
      model: "qwen3-0.6b",
      artifact_sha256: "b".repeat(64),
      tokenizer: "qwen3-v1",
      transform: "none-v1",
      dimensions: 1024
    },
    price_table: {
      version: "test-prices-v1",
      sha256: "c".repeat(64),
      models: {
        "gpt-5.6-luna": {
          uncached_input_usd_per_million: 0,
          cached_input_usd_per_million: 0,
          output_usd_per_million: 0
        }
      }
    },
    timeouts: {
      agent_seconds: 60,
      setup_seconds: 30,
      verifier_seconds: 30,
      preparation_seconds: 30,
      judge_seconds: 30,
      teardown_seconds: 10
    },
    admission: {
      maximum_trajectory_bytes: 1024,
      estimated_attempt_artifact_bytes: 1024,
      estimated_image_bytes_per_task: 0,
      scratch_multiplier: 1,
      minimum_free_space_reserve_bytes: 0,
      max_input_tokens_per_call: 1,
      max_output_tokens_per_call: 1,
      max_memory_answer_calls_per_attempt: 1,
      max_preparation_calls_per_source: 1,
      ...(profile === "quick" ? { provider_spending_limit_usd: 1 } : {})
    },
    ...(profile === "quick" ? { paid_cost_stop_usd: 1 } : {})
  });

describe("experience replay strict preflight", () => {
  it("plans a cold subset with no source or helper attempt budget", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "koed-cold-preflight-")
    );
    try {
      const pins = await attestPinnedInputs("full");
      const digests = pins.selectedTasks
        .slice(0, 2)
        .map((task) => task.task_digest);
      const cold = await preflightExperienceReplay({
        config: { ...config("quick"), output_dir: path.join(directory, "run") },
        executionKind: "cold_baseline",
        baselineTaskDigests: digests,
        baselineRepeats: 3,
        confirmPaidRun: true,
        requireRunnable: false
      });
      expect(cold.runPlan).toMatchObject({
        kind: "cold_baseline",
        sourceTaskDigests: [],
        replayTargetTaskDigests: digests,
        replayAttemptsPerCondition: 3,
        codingAgentAttemptCount: 6
      });
      expect(cold.pins.taskCohort).toMatchObject({
        universeTaskCount: 74,
        selectedTaskCount: 2
      });
      expect(cold.recordedRunAttestation).toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("reinspects both published agent and verifier image pins before admitting a task", async () => {
    const source = (await attestPinnedInputs("quick")).selectedTasks[0]!;
    const agentImage = `registry.example/agent@sha256:${"a".repeat(64)}`;
    const verifierImage = `registry.example/verifier@sha256:${"b".repeat(64)}`;
    const published = {
      ...source,
      source_path: null,
      package: { name: source.name, ref: source.task_digest },
      environment_image: agentImage,
      verifier_image: verifierImage
    };
    const inspectImage = vi.fn(
      async ({ immutableReference }: { immutableReference: string }) => ({
        immutableReference,
        imageId: `sha256:${"c".repeat(64)}`,
        contentDigest: immutableReference.split("@")[1]!
      })
    );
    const provisionTaskImage = vi.fn(async () => ({
      immutableReference: agentImage,
      imageId: `sha256:${"c".repeat(64)}`,
      contentDigest: `sha256:${"a".repeat(64)}`,
      resolvedBaseImageDigests: [],
      dockerfileSha256: `sha256:${"d".repeat(64)}`,
      dockerVersion: "Docker test",
      buildkitVersion: "BuildKit test",
      provenanceSha256: null
    }));
    const adapters = createRecordedRunPreflightAdapters({
      config: config("quick"),
      hostCodex: { binary: "/host-codex", cwd: "/workspace", environment: {} },
      containerCodex: {
        binary: "/container-codex",
        cwd: "/workspace",
        environment: {}
      },
      provisionTaskImage,
      executor: async () => ({ stdout: "", stderr: "" }),
      operations: { inspectImage }
    });
    await expect(adapters.attestTaskImages([published])).resolves.toHaveLength(
      1
    );
    expect(inspectImage).toHaveBeenCalledWith(
      expect.objectContaining({ immutableReference: verifierImage })
    );
    expect(inspectImage).toHaveBeenCalledWith(
      expect.objectContaining({ immutableReference: agentImage })
    );
    inspectImage.mockImplementation(async () => ({
      immutableReference: agentImage,
      imageId: `sha256:${"c".repeat(64)}`,
      contentDigest: `sha256:${"a".repeat(64)}`
    }));
    await expect(adapters.attestTaskImages([published])).rejects.toThrow(
      "verifier image differs"
    );
  });
  it("attests Claude coding separately from Codex worker model availability", async () => {
    const base = config("quick");
    const unresolved = Object.fromEntries(
      Object.entries(base).filter(
        ([key]) =>
          ![
            "task_count",
            "replay_attempts_per_condition",
            "coding_agent_attempt_count",
            "maximum_top_level_attempt_cost_usd",
            "maximum_judge_call_cost_usd",
            "maximum_concurrent_overshoot_usd",
            "semantic_config_hash"
          ].includes(key)
      )
    );
    const exactConfig = resolveExperienceReplayConfig({
      ...unresolved,
      profile: "full",
      concurrency: 1,
      coding_agent: {
        id: "claude-haiku-pinned",
        reasoning_effort: "low",
        harness: "claude"
      },
      claude_cli: {
        version: "2.1.118",
        host_sha256: "c".repeat(64),
        container_sha256: "d".repeat(64)
      },
      price_table: {
        ...base.price_table,
        models: {
          ...base.price_table.models,
          "claude-haiku-pinned": base.price_table.models["gpt-5.6-luna"]
        }
      }
    });
    const attestCodex = vi.fn(async () => ({
      executable: {} as never,
      models: []
    }));
    const attestClaude = vi.fn(
      async (input: {
        binary: string;
        expectedSha256: string;
        expectedVersion: string;
        requestedModel: string;
      }) => ({
        executable: {
          path: input.binary,
          sha256: input.expectedSha256,
          sizeBytes: 1,
          version: input.expectedVersion,
          versionOutput: input.expectedVersion
        },
        requestedModel: input.requestedModel,
        modelVerification: "requested_only" as const
      })
    );
    const adapters = createRecordedRunPreflightAdapters({
      config: exactConfig,
      provisionTaskImage: vi.fn(),
      hostCodex: { binary: "/codex", cwd: "/workspace", environment: {} },
      hostClaude: {
        binary: "/host-claude",
        cwd: "/workspace",
        environment: {}
      },
      containerClaude: {
        binary: "/container-claude",
        cwd: "/workspace",
        environment: {}
      },
      executor: async () => ({ stdout: "", stderr: "" }),
      operations: { attestCodex, attestClaude }
    });
    await adapters.attestHostCodex();
    const coding = await adapters.attestClaude!();
    expect(coding.containerClaude.modelVerification).toBe("requested_only");
    expect(attestCodex).toHaveBeenCalledWith(
      expect.objectContaining({ requiredModelIds: ["gpt-5.6-luna"] })
    );
    expect(attestClaude).toHaveBeenCalledTimes(2);
    expect(() => adapters.attestContainerCodex()).toThrow(
      "context is required"
    );
  });
  it("attests an explicitly hashed TB4 inventory and rejects changed manifest bytes", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "koed-tb4-preflight-")
    );
    try {
      const corpus = JSON.parse(
        await readFile(
          path.join(
            EXPERIENCE_REPLAY_BENCHMARK_SOURCE_ROOT,
            "fixtures/tb3-v3.0.0.json"
          ),
          "utf8"
        )
      ) as {
        schema_version: string;
        task_count: number;
        tasks: unknown[];
        terminal_bench: Record<string, unknown>;
        published_dataset?: {
          version: string;
          content_hash: string;
          revision: number;
        };
        public_reference_job_id?: string;
      };
      corpus.schema_version = "koed-terminal-bench-corpus-v4";
      corpus.task_count = 66;
      corpus.tasks = corpus.tasks.slice(0, 66).map((value, index) => {
        const task = value as Record<string, unknown>;
        return {
          ...task,
          resource_class: index >= 63 ? "gpu" : "cpu",
          agent_gpus: index >= 63 ? 1 : 0,
          verifier_gpus: 0,
          source_path: null,
          package: { name: task.name, ref: task.task_digest },
          environment_image: `registry.example/environment@sha256:${"a".repeat(64)}`,
          verifier_image: `registry.example/verifier@sha256:${"b".repeat(64)}`
        };
      });
      corpus.terminal_bench = {
        version: "v4.0.0",
        commit: TERMINAL_BENCH_4_COMMIT,
        dataset: {
          kind: "published_hub",
          name: TERMINAL_BENCH_4_DATASET_NAME,
          ref: TERMINAL_BENCH_4_DATASET_REF
        }
      };
      corpus.published_dataset = {
        version: "3.0.1",
        revision: 4,
        content_hash: TERMINAL_BENCH_4_DATASET_REF
      };
      corpus.public_reference_job_id = TERMINAL_BENCH_4_PUBLIC_REFERENCE_JOB_ID;
      const text = JSON.stringify(corpus);
      const filename = path.join(directory, "tb4.json");
      await writeFile(filename, text);
      const dataset = {
        version: "v4.0.0" as const,
        corpus_manifest: filename,
        corpus_sha256: sha256(text)
      };
      const pins = await attestPinnedInputs(
        "full",
        "benchmark_profile",
        undefined,
        undefined,
        dataset
      );
      expect(pins.selectedTasks).toHaveLength(63);
      expect(pins.taskCohort).toMatchObject({
        universeTaskCount: 66,
        selectedTaskCount: 63,
        policy: "cpu-only"
      });
      expect(pins.taskCohort?.exclusions).toHaveLength(3);
      const baselineDigests = pins.selectedTasks
        .slice(0, 2)
        .map((task) => task.task_digest);
      const configuredCampaign = await preflightExperienceReplay({
        config: {
          ...config("quick"),
          profile: "full",
          model_policy: "configured-v1",
          dataset,
          output_dir: path.join(directory, "configured-campaign")
        },
        executionKind: "oracle_seeded_campaign",
        confirmPaidRun: true,
        requireRunnable: false,
        campaignTaskDigests: baselineDigests,
        campaignTaskUniverseDigests: baselineDigests,
        campaignId: "tb4-configured",
        campaignShardId: "pilot",
        oracleCorpusCollectionManifestSha256: "c".repeat(64),
        oracleCampaignDefinitionSha256: "d".repeat(64)
      });
      expect(
        configuredCampaign.campaignProtocol?.pins.terminalBenchCommit
      ).toBe(TERMINAL_BENCH_4_COMMIT);
      expect(configuredCampaign.runPlan.modelPolicy).toBe("configured-v1");
      const baseline = await attestPinnedInputs(
        "full",
        "cold_baseline",
        undefined,
        undefined,
        dataset,
        "cpu-only",
        baselineDigests
      );
      expect(baseline.taskCohort).toMatchObject({
        universeTaskCount: 66,
        selectedTaskCount: 2,
        selectedTaskDigests: baselineDigests
      });
      expect(baseline.corpusHash).toBe(dataset.corpus_sha256);
      await expect(
        attestPinnedInputs(
          "full",
          "cold_baseline",
          undefined,
          undefined,
          dataset,
          "cpu-only",
          [pins.taskCohort!.exclusions[0]!.taskDigest]
        )
      ).rejects.toThrow("hardware-excluded");
      await expect(
        attestPinnedInputs(
          "full",
          "oracle_corpus_qualification",
          [pins.taskCohort!.exclusions[0]!.taskDigest],
          undefined,
          dataset
        )
      ).rejects.toThrow("regenerate a CPU-only campaign");
      expect(
        (
          await attestPinnedInputs(
            "full",
            "benchmark_profile",
            undefined,
            undefined,
            dataset,
            "all"
          )
        ).selectedTasks
      ).toHaveLength(66);
      expect(pins.corpusHash).toBe(dataset.corpus_sha256);
      expect(pins.subsetHash).toBeNull();
      const shard = pins.selectedTasks
        .slice(0, 2)
        .map((task) => task.task_digest);
      const qualified = await attestPinnedInputs(
        "full",
        "oracle_corpus_qualification",
        shard,
        undefined,
        dataset
      );
      const campaign = await attestPinnedInputs(
        "full",
        "oracle_seeded_campaign",
        shard,
        shard,
        dataset
      );
      expect(qualified.selectedTasks.map((task) => task.task_digest)).toEqual(
        shard
      );
      expect(campaign.selectedTasks.map((task) => task.task_digest)).toEqual(
        shard
      );
      await expect(
        attestPinnedInputs(
          "full",
          "product_path_proof",
          undefined,
          undefined,
          dataset
        )
      ).rejects.toThrow("Explicit datasets");
      await writeFile(filename, `${text}\n`);
      await expect(
        attestPinnedInputs(
          "full",
          "benchmark_profile",
          undefined,
          undefined,
          dataset
        )
      ).rejects.toThrow("SHA-256 mismatch");
      for (const patch of [
        {
          package: {
            name: "terminal-bench/wrong-package",
            ref: `sha256:${"e".repeat(64)}`
          }
        },
        { verifier_image: "registry.example/verifier:mutable" }
      ]) {
        const invalid = JSON.stringify({
          ...corpus,
          tasks: corpus.tasks.map((task, index) =>
            index === 0
              ? { ...(task as Record<string, unknown>), ...patch }
              : task
          )
        });
        await writeFile(filename, invalid);
        await expect(
          attestPinnedInputs(
            "full",
            "benchmark_profile",
            undefined,
            undefined,
            { ...dataset, corpus_sha256: sha256(invalid) }
          )
        ).rejects.toThrow("package or image contract");
      }
      const legacyGit = JSON.stringify({
        ...corpus,
        schema_version: "koed-terminal-bench-corpus-v3",
        terminal_bench: {
          ...corpus.terminal_bench,
          dataset: {
            kind: "implicit_git",
            path: "tasks",
            repo: `harbor-framework/terminal-bench@${TERMINAL_BENCH_4_COMMIT}`
          }
        }
      });
      await writeFile(filename, legacyGit);
      await expect(
        attestPinnedInputs("full", "benchmark_profile", undefined, undefined, {
          ...dataset,
          corpus_sha256: sha256(legacyGit)
        })
      ).rejects.toThrow("identity mismatch");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("attests the committed corpus, subset, Harbor lock, and immutable digests", async () => {
    const pins = await attestPinnedInputs("quick");
    expect(pins.selectedTasks).toHaveLength(12);
    expect(
      pins.selectedTasks.every((task) =>
        /^sha256:[a-f0-9]{64}$/.test(task.task_digest)
      )
    ).toBe(true);
    expect(pins.corpusHash).toMatch(/^[a-f0-9]{64}$/);
    expect(pins.subsetHash).toMatch(/^[a-f0-9]{64}$/);
    expect(pins.uvLockHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("pins the product-path proof to two CPU sources and one replay target", async () => {
    const pins = await attestPinnedInputs("quick", "product_path_proof");
    expect(pins.selectedTasks.map((task) => task.name)).toEqual([
      "terminal-bench/html-js-filter",
      "terminal-bench/photonic-waveguide-routing"
    ]);
    expect(
      pins.selectedTasks.every((task) => task.resource_class === "cpu")
    ).toBe(true);
    const result = await preflightExperienceReplay({
      config: config("quick"),
      confirmPaidRun: true,
      requireRunnable: false,
      executionKind: "product_path_proof"
    });
    expect(result.runPlan).toMatchObject({
      kind: "product_path_proof",
      codingAgentAttemptCount: 6,
      replayTargetTaskDigests: [pins.selectedTasks[0]?.task_digest]
    });
    expect(result.capacity).toMatchObject({
      requiredBytes: 8192,
      estimatedDurationSeconds: { minimum: 6, maximum: 67_200 }
    });
  });

  it("admits deterministic smoke but requires recorded-run adapters", async () => {
    await expect(
      preflightExperienceReplay({ config: config("smoke") })
    ).resolves.toMatchObject({
      recordedModelPathReady: true
    });
    await expect(
      preflightExperienceReplay({
        config: config("quick"),
        confirmPaidRun: true
      })
    ).rejects.toBeInstanceOf(ProductPathPrerequisiteError);
    await expect(
      preflightExperienceReplay({
        config: config("quick"),
        confirmPaidRun: true
      })
    ).rejects.toThrow("recorded-run image and host/container Codex");
  });

  it("requires explicit paid confirmation before invoking recorded-run adapters", async () => {
    const repositoryStatus = vi.fn(async () => "");
    await expect(
      preflightExperienceReplay({
        config: config("quick"),
        recordedRunAdapters: {
          repositoryStatus,
          attestTaskImages: vi.fn(),
          attestHostCodex: vi.fn(),
          attestContainerCodex: vi.fn()
        }
      })
    ).rejects.toThrow("paid run confirmation");
    expect(repositoryStatus).not.toHaveBeenCalled();
  });

  it("keeps smoke local and never invokes paid/network-capable adapters", async () => {
    const repositoryStatus = vi.fn(async () => {
      throw new Error("must not run");
    });
    await expect(
      preflightExperienceReplay({
        config: config("smoke"),
        recordedRunAdapters: {
          repositoryStatus,
          attestTaskImages: vi.fn(),
          attestHostCodex: vi.fn(),
          attestContainerCodex: vi.fn()
        }
      })
    ).resolves.toMatchObject({ recordedRunAttestation: null });
    expect(repositoryStatus).not.toHaveBeenCalled();
  });

  it("rejects dirty worktrees before image or Codex attestation", async () => {
    const attestTaskImages = vi.fn();
    const attestHostCodex = vi.fn();
    const attestContainerCodex = vi.fn();
    await expect(
      preflightExperienceReplay({
        config: config("quick"),
        confirmPaidRun: true,
        requireRunnable: false,
        recordedRunAdapters: {
          repositoryStatus: async () => " M package.json\n",
          attestTaskImages,
          attestHostCodex,
          attestContainerCodex
        }
      })
    ).resolves.toMatchObject({ recordedRunAttestation: null });
    expect(attestTaskImages).not.toHaveBeenCalled();
    expect(attestHostCodex).not.toHaveBeenCalled();
    expect(attestContainerCodex).not.toHaveBeenCalled();
  });

  it("validates exact per-task images and separate auth-context toolchains", async () => {
    const model = {
      id: "gpt-5.6-luna",
      model: "gpt-5.6-luna",
      label: "Luna",
      description: "Pinned",
      hidden: false,
      isDefault: true,
      supportedReasoningEfforts: []
    };
    const executable = {
      path: "/pinned/codex",
      sha256: "a".repeat(64),
      sizeBytes: 1,
      version: "pinned-codex",
      versionOutput: "pinned-codex"
    };
    const result = await preflightExperienceReplay({
      config: config("quick"),
      confirmPaidRun: true,
      requireRunnable: false,
      recordedRunAdapters: {
        repositoryStatus: async () => "",
        attestTaskImages: async (tasks) =>
          freezeTaskImages(
            tasks.map((task) => ({
              taskName: task.name,
              taskDigest: task.task_digest
            })),
            async (task) => ({
              immutableReference: `registry.example/${task.taskName}@sha256:${"d".repeat(64)}`,
              imageId: `sha256:${"e".repeat(64)}`,
              contentDigest: `sha256:${"d".repeat(64)}`,
              resolvedBaseImageDigests: [`sha256:${"f".repeat(64)}`],
              dockerfileSha256: `sha256:${"1".repeat(64)}`,
              dockerVersion: "Docker 29",
              buildkitVersion: "BuildKit 0.24",
              provenanceSha256: null
            })
          ),
        attestHostCodex: async () => ({ executable, models: [model] }),
        attestContainerCodex: async () => ({ executable, models: [model] })
      }
    });
    expect(result.recordedRunAttestation?.taskImages).toHaveLength(12);
    expect(Object.keys(result.frozenTaskImages)).toHaveLength(12);
    expect(Object.isFrozen(result.frozenTaskImages)).toBe(true);
  });

  it("binds clean-worktree, OCI reinspection, and distinct auth-context attestations", async () => {
    const exactConfig = config("quick");
    const digest = (character: string) => `sha256:${character.repeat(64)}`;
    const executor = vi.fn(async (command) => {
      expect(command).toMatchObject({
        file: "git",
        args: ["status", "--porcelain", "--untracked-files=normal"]
      });
      return { stdout: "", stderr: "" };
    });
    const provisionTaskImage = vi.fn(async (task: TaskImageBuildInput) => ({
      immutableReference: `registry.example/${task.taskName.replaceAll("/", "-")}@${digest("d")}`,
      imageId: digest("e"),
      contentDigest: digest("d"),
      resolvedBaseImageDigests: [digest("f")],
      dockerfileSha256: digest("1"),
      dockerVersion: "Docker 29",
      buildkitVersion: "BuildKit 0.24",
      provenanceSha256: digest("2")
    }));
    const inspectImage = vi.fn(
      async ({ immutableReference }: { immutableReference: string }) => ({
        immutableReference,
        imageId: digest("e"),
        contentDigest: digest("d")
      })
    );
    const attestCodex = vi.fn(
      async (input: {
        binary: string;
        expectedSha256: string;
        expectedVersion: string;
        requiredModelIds: readonly string[];
      }) => ({
        executable: {
          path: input.binary,
          sha256: input.expectedSha256,
          sizeBytes: 1,
          version: input.expectedVersion,
          versionOutput: input.expectedVersion
        },
        models: input.requiredModelIds.map((id) => ({
          id,
          model: id,
          label: id,
          description: id,
          hidden: false,
          isDefault: true,
          supportedReasoningEfforts: []
        }))
      })
    );
    const hostEnvironment = { CODEX_HOME: "/auth/host" };
    const containerEnvironment = {
      CODEX_HOME: "/auth/container",
      OPENAI_API_KEY: "test-only-secret"
    };
    const adapters = createRecordedRunPreflightAdapters({
      config: exactConfig,
      provisionTaskImage,
      hostCodex: {
        binary: "/bin/host-codex",
        environment: hostEnvironment,
        cwd: "/workspace"
      },
      containerCodex: {
        binary: "/bin/container-codex",
        environment: containerEnvironment,
        cwd: "/app"
      },
      executor,
      operations: { attestCodex: attestCodex as never, inspectImage }
    });
    const pins = await attestPinnedInputs("quick");
    const images = await adapters.attestTaskImages(pins.selectedTasks);
    await adapters.attestHostCodex();
    await adapters.attestContainerCodex();
    expect(images).toHaveLength(12);
    expect(provisionTaskImage).toHaveBeenCalledTimes(12);
    expect(inspectImage).toHaveBeenCalledTimes(12);
    expect(attestCodex).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        binary: "/bin/host-codex",
        environment: hostEnvironment,
        requiredModelIds: ["gpt-5.6-luna"]
      })
    );
    expect(attestCodex).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        binary: "/bin/container-codex",
        environment: containerEnvironment,
        requiredModelIds: ["gpt-5.6-luna"]
      })
    );

    const resumeBuilder = vi.fn();
    const resumeAdapters = createRecordedRunPreflightAdapters({
      config: exactConfig,
      provisionTaskImage: resumeBuilder,
      persistedTaskImages: images,
      hostCodex: {
        binary: "/bin/host-codex",
        environment: hostEnvironment,
        cwd: "/workspace"
      },
      containerCodex: {
        binary: "/bin/container-codex",
        environment: containerEnvironment,
        cwd: "/app"
      },
      executor,
      operations: { attestCodex: attestCodex as never, inspectImage }
    });
    await expect(
      resumeAdapters.attestTaskImages(pins.selectedTasks)
    ).resolves.toEqual(images);
    expect(resumeBuilder).not.toHaveBeenCalled();
    expect(inspectImage).toHaveBeenCalledTimes(24);

    const mismatched = [
      { ...images[0]!, taskDigest: digest("9") },
      ...images.slice(1)
    ];
    const mismatchedAdapters = createRecordedRunPreflightAdapters({
      config: exactConfig,
      provisionTaskImage: resumeBuilder,
      persistedTaskImages: mismatched,
      hostCodex: {
        binary: "/bin/host-codex",
        environment: hostEnvironment,
        cwd: "/workspace"
      },
      containerCodex: {
        binary: "/bin/container-codex",
        environment: containerEnvironment,
        cwd: "/app"
      },
      executor,
      operations: { attestCodex: attestCodex as never, inspectImage }
    });
    await expect(
      mismatchedAdapters.attestTaskImages(pins.selectedTasks)
    ).rejects.toThrow("Persisted task-image identity differs");
    expect(resumeBuilder).not.toHaveBeenCalled();
  });

  it("fails closed on shared auth contexts and repository drift during attestation", async () => {
    const exactConfig = config("quick");
    const sharedEnvironment = { CODEX_HOME: "/auth/shared" };
    const common = {
      config: exactConfig,
      provisionTaskImage: vi.fn(),
      hostCodex: {
        binary: "/bin/codex",
        environment: sharedEnvironment,
        cwd: "/workspace"
      },
      containerCodex: {
        binary: "/bin/codex",
        environment: sharedEnvironment,
        cwd: "/app"
      }
    };
    expect(() => createRecordedRunPreflightAdapters(common)).toThrow(
      "separate auth-context"
    );

    const executor = vi
      .fn()
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: " M package.json\n", stderr: "" });
    const adapters = createRecordedRunPreflightAdapters({
      ...common,
      containerCodex: {
        ...common.containerCodex,
        environment: { ...sharedEnvironment }
      },
      executor,
      operations: {
        attestCodex: vi.fn(async () => ({
          executable: {
            path: "/bin/codex",
            sha256: exactConfig.codex_cli.host_sha256,
            sizeBytes: 1,
            version: exactConfig.codex_cli.version,
            versionOutput: exactConfig.codex_cli.version
          },
          models: []
        })) as never
      }
    });
    await expect(adapters.attestHostCodex()).rejects.toThrow(
      "worktree changed"
    );
  });
});
