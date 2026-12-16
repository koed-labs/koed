import type { MemorySourceRepository } from "@koed-labs/db";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION,
  type LcmSummaryRunner
} from "@koed-labs/mcp-server";
import { describe, expect, it, vi } from "vitest";
import { resolveExperienceReplayConfig } from "./core/index.js";
import {
  createRecordedLcmJobRunner,
  type RecordedLcmNativePromptAttempt
} from "./recorded-runtime-lcm.js";
import { persistRecordedPreparationLcmAttempt } from "./recorded-runtime.js";

const config = resolveExperienceReplayConfig({
  version: 1,
  profile: "quick",
  seed: "recorded-lcm",
  output_dir: "/tmp/recorded-lcm",
  codex_cli: {
    version: "codex-1",
    host_sha256: "a".repeat(64),
    container_sha256: "a".repeat(64),
    container_code_mode_host_sha256: "b".repeat(64)
  },
  coding_agent: { id: "gpt-5.6-luna", reasoning_effort: "low" },
  memory_answer: {
    model: { id: "gpt-5.6-luna", reasoning_effort: "low" },
    prompt_version: "answer-v1",
    output_schema_version: "answer-v1"
  },
  lcm_summary: {
    model: { id: "gpt-5.6-luna", reasoning_effort: "low" },
    prompt_version: "lcm-ai-client-summary-json-v5",
    output_schema_version: LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION
  },
  session_title: {
    model: { id: "gpt-5.6-luna", reasoning_effort: "low" },
    prompt_version: "title-v1",
    output_schema_version: "title-v1"
  },
  trajectory_judge: {
    model: { id: "gpt-5.6-luna", reasoning_effort: "medium" },
    prompt_version: "experience-replay-trajectory-judge-v1",
    output_schema_version: "experience-replay-trajectory-judge-v1"
  },
  embedding: {
    model: "qwen3-0.6b",
    artifact_sha256: "b".repeat(64),
    tokenizer: "qwen3",
    transform: "query-document-v1",
    dimensions: 1024
  },
  price_table: {
    version: "v1",
    sha256: "c".repeat(64),
    models: {
      "gpt-5.6-luna": {
        uncached_input_usd_per_million: 1,
        cached_input_usd_per_million: 0.1,
        output_usd_per_million: 2
      }
    }
  },
  timeouts: {
    agent_seconds: 10,
    setup_seconds: 10,
    verifier_seconds: 10,
    preparation_seconds: 10,
    judge_seconds: 10,
    teardown_seconds: 10
  },
  admission: {
    maximum_trajectory_bytes: 1000,
    estimated_attempt_artifact_bytes: 1000,
    estimated_image_bytes_per_task: 0,
    scratch_multiplier: 1,
    minimum_free_space_reserve_bytes: 0,
    max_input_tokens_per_call: 4000,
    max_output_tokens_per_call: 1000,
    max_memory_answer_calls_per_attempt: 1,
    max_preparation_calls_per_source: 1,
    provider_spending_limit_usd: 1
  },
  paid_cost_stop_usd: 1
});

const pendingNode = (id = "node-1") => ({
  id,
  ownerUserId: "user-1",
  visibility: "personal",
  kind: "leaf" as const,
  depth: 0,
  summaryText: "pending",
  sourceItems: [{ kind: "memory_event", text: "exact source phrase" }],
  sourceTokenEstimate: 3,
  summaryTokenEstimate: null,
  summaryModel: null,
  summaryPromptVersion: null,
  summaryStructuredJson: null,
  summaryStructuredSchemaVersion: null,
  lcmAlgorithmVersion: "v1"
});

describe("recorded LCM preparation", () => {
  const summaryResult = {
    text: JSON.stringify({
      schema_version: LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION,
      title: "Summary",
      summary_text: "Grounded summary.",
      lexical_anchors: []
    }),
    model: "test-model",
    tokenUsage: { total: { inputTokens: 101, outputTokens: 17 } }
  };
  const repositoryWithNodes = (nodes = [pendingNode()]) =>
    ({
      listPendingLcmDispatchScopes: vi.fn().mockResolvedValue([]),
      listLcmNodesNeedingSummaries: vi
        .fn()
        .mockResolvedValueOnce(nodes)
        .mockResolvedValue([]),
      updateLcmNodeSummary: vi.fn().mockResolvedValue(undefined)
    }) as unknown as MemorySourceRepository;

  it.each(["failure", "cancellation"] as const)(
    "persists earlier attempts and measured failed usage before later %s",
    async (mode) => {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), "koed-lcm-attempts-")
      );
      const controller = new AbortController();
      const failure = Object.assign(new Error("provider stopped"), {
        tokenUsage: { last: { inputTokens: 7, outputTokens: 2 } }
      });
      const runner = vi
        .fn()
        .mockResolvedValueOnce(summaryResult)
        .mockImplementationOnce(async () => {
          if (mode === "cancellation") controller.abort(failure);
          throw failure;
        });
      const run = createRecordedLcmJobRunner({
        config,
        environment: { MEMORY_LCM_SUMMARY_MAX_ATTEMPTS: "1" },
        runner,
        onNativePromptAttempt: (attempt) =>
          persistRecordedPreparationLcmAttempt(directory, attempt)
      });
      try {
        await expect(
          run({
            repository: repositoryWithNodes([
              pendingNode(),
              pendingNode("node-2")
            ]),
            actor: { userId: "user-1" },
            scheduledEventIds: ["event-1"],
            signal: controller.signal
          })
        ).rejects.toBe(failure);
        const files = await readdir(
          path.join(directory, "preparation-lcm-usage")
        );
        const records = await Promise.all(
          files.map(
            async (file) =>
              JSON.parse(
                await readFile(
                  path.join(directory, "preparation-lcm-usage", file),
                  "utf8"
                )
              ) as RecordedLcmNativePromptAttempt
          )
        );
        expect(records).toHaveLength(2);
        expect(new Set(records.map((record) => record.attemptId)).size).toBe(2);
        expect(
          records.find((record) => record.nodeId === "node-1")
        ).toMatchObject({
          status: "returned",
          measuredUsage: {
            inputTokens: 101,
            outputTokens: 17,
            cachedInputTokens: null
          }
        });
        expect(
          records.find((record) => record.nodeId === "node-2")
        ).toMatchObject({
          status: "failed",
          measuredUsage: { inputTokens: 7, outputTokens: 2 }
        });
        expect(runner).toHaveBeenCalledTimes(2);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.each([false, true])(
    "aborts on attempt persistence failure without another paid prompt (provider failed: %s)",
    async (providerFailed) => {
      const providerFailure = new Error("provider failed");
      const persistenceFailure = new Error("artifact persistence failed");
      const runner = vi.fn(async () => {
        if (providerFailed) throw providerFailure;
        return summaryResult;
      });
      const run = createRecordedLcmJobRunner({
        config,
        environment: {
          MEMORY_LCM_SUMMARY_MAX_ATTEMPTS: "3",
          MEMORY_LCM_SUMMARY_RETRY_DELAY_MS: "0"
        },
        runner,
        onNativePromptAttempt: async () => {
          throw persistenceFailure;
        }
      });
      const operation = run({
        repository: repositoryWithNodes(),
        actor: { userId: "user-1" },
        scheduledEventIds: ["event-1"]
      });
      if (providerFailed)
        await expect(operation).rejects.toMatchObject({
          errors: [providerFailure, persistenceFailure]
        });
      else await expect(operation).rejects.toBe(persistenceFailure);
      expect(runner).toHaveBeenCalledTimes(1);
    }
  );

  it("records unmeasured failed usage as unknown", async () => {
    const failure = new Error("provider failed before usage");
    const onNativePromptAttempt = vi.fn(async () => undefined);
    const run = createRecordedLcmJobRunner({
      config,
      environment: { MEMORY_LCM_SUMMARY_MAX_ATTEMPTS: "1" },
      runner: vi.fn().mockRejectedValue(failure),
      onNativePromptAttempt
    });
    await expect(
      run({
        repository: repositoryWithNodes(),
        actor: { userId: "user-1" },
        scheduledEventIds: ["event-1"]
      })
    ).rejects.toBe(failure);
    expect(onNativePromptAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", measuredUsage: null })
    );
  });

  it("rejects cancellation before dispatching preparation work", async () => {
    const controller = new AbortController();
    const reason = new Error("Preparation database connection lost");
    controller.abort(reason);
    const dispatch = vi.fn();
    const runner = vi.fn();
    const run = createRecordedLcmJobRunner({ config, environment: {}, runner });
    await expect(
      run({
        repository: {
          listPendingLcmDispatchScopes: dispatch
        } as unknown as MemorySourceRepository,
        actor: { userId: "user-1" },
        scheduledEventIds: ["event-1"],
        signal: controller.signal
      })
    ).rejects.toBe(reason);
    expect(dispatch).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
  });

  it("forwards preparation cancellation and does not persist an aborted summary", async () => {
    const controller = new AbortController();
    const reason = new Error("Preparation database connection lost");
    const persist = vi.fn();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const runner = vi.fn<LcmSummaryRunner>(async (_prompt, worker) => {
      expect(worker.signal?.aborted).toBe(false);
      started();
      return new Promise((_resolve, reject) => {
        worker.signal!.addEventListener(
          "abort",
          () => reject(worker.signal!.reason),
          { once: true }
        );
      });
    });
    const repository = {
      listPendingLcmDispatchScopes: vi.fn().mockResolvedValue([]),
      listLcmNodesNeedingSummaries: vi.fn().mockResolvedValue([pendingNode()]),
      updateLcmNodeSummary: persist
    } as unknown as MemorySourceRepository;
    const run = createRecordedLcmJobRunner({ config, environment: {}, runner });
    const attempt = run({
      repository,
      actor: { userId: "user-1" },
      scheduledEventIds: ["event-1"],
      signal: controller.signal
    });
    const rejection = expect(attempt).rejects.toBe(reason);
    await ready;
    controller.abort(reason);
    await rejection;
    expect(runner).toHaveBeenCalledOnce();
    expect(persist).not.toHaveBeenCalled();
  });

  it("requires the configured preparation version to match the production bundle", () => {
    expect(() =>
      createRecordedLcmJobRunner({
        config: {
          ...config,
          lcm_summary: {
            ...config.lcm_summary,
            prompt_version: "incompatible-preparation-version"
          }
        },
        environment: {},
        runner: vi.fn()
      })
    ).toThrow(
      "Recorded LCM prompt version does not match the production prompt bundle"
    );
  });

  it("runs the production prompt contract and persists measured output", async () => {
    const updateLcmNodeSummary = vi.fn().mockResolvedValue(undefined);
    const repository = {
      listPendingLcmDispatchScopes: vi
        .fn()
        .mockResolvedValueOnce([
          {
            visibility: "personal",
            workClass: "historical_import_backfill",
            pendingMemoryEventIds: ["event-1"]
          }
        ])
        .mockResolvedValueOnce([]),
      createLcmNodes: vi.fn().mockResolvedValue({
        leafNodeIds: ["node-created-by-drain"],
        rollupNodeId: null
      }),
      listLcmNodesNeedingSummaries: vi
        .fn()
        .mockResolvedValueOnce([pendingNode()])
        .mockResolvedValueOnce([]),
      updateLcmNodeSummary
    } as unknown as MemorySourceRepository;
    const runner = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        schema_version: LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION,
        title: "Recorded summary",
        summary_text: "A grounded summary.",
        lexical_anchors: ["exact source phrase"]
      }),
      model: "codex-app-server:gpt-5.6-luna:low",
      tokenUsage: { total: { inputTokens: 120, outputTokens: 20 } }
    });
    const run = createRecordedLcmJobRunner({
      config,
      environment: { MEMORY_CODEX_APP_SERVER_BINARY: "/opt/codex" },
      runner
    });
    await expect(
      run({
        repository,
        actor: { userId: "user-1" },
        scheduledEventIds: ["event-1"]
      })
    ).resolves.toMatchObject({
      nodeIds: ["node-1"],
      model: "gpt-5.6-luna",
      promptVersion: "lcm-ai-client-summary-json-v5",
      inputTokens: 120,
      outputTokens: 20
    });
    expect(updateLcmNodeSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "node-1",
        summaryText: "A grounded summary.",
        summaryPromptVersion: "lcm-ai-client-summary-json-v5",
        summaryStructuredSchemaVersion: LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION
      })
    );
  });

  it("reports exact zero usage when no LCM work is scheduled", async () => {
    const repository = {
      listPendingLcmDispatchScopes: vi.fn().mockResolvedValue([]),
      createLcmNodes: vi.fn(),
      getLcmNodeForSummarization: vi.fn()
    } as unknown as MemorySourceRepository;
    const run = createRecordedLcmJobRunner({
      config,
      environment: { MEMORY_CODEX_APP_SERVER_BINARY: "/opt/codex" },
      runner: vi.fn()
    });
    await expect(
      run({ repository, actor: { userId: "user-1" }, scheduledEventIds: [] })
    ).resolves.toMatchObject({ inputTokens: 0, outputTokens: 0 });
  });

  it("drains scheduled LCM work across bounded dispatch pages", async () => {
    const listPendingLcmDispatchScopes = vi
      .fn()
      .mockResolvedValueOnce([
        {
          visibility: "personal",
          workClass: "historical_import_backfill",
          pendingMemoryEventIds: ["event-1"]
        }
      ])
      .mockResolvedValueOnce([
        {
          visibility: "personal",
          workClass: "historical_import_backfill",
          pendingMemoryEventIds: ["event-2"]
        }
      ])
      .mockResolvedValueOnce([]);
    const repository = {
      listPendingLcmDispatchScopes,
      createLcmNodes: vi
        .fn()
        .mockResolvedValueOnce({
          leafNodeIds: ["node-1"],
          rollupNodeId: null
        })
        .mockResolvedValueOnce({
          leafNodeIds: ["node-2"],
          rollupNodeId: null
        }),
      listLcmNodesNeedingSummaries: vi
        .fn()
        .mockResolvedValueOnce([pendingNode("node-1"), pendingNode("node-2")])
        .mockResolvedValueOnce([]),
      updateLcmNodeSummary: vi.fn().mockResolvedValue(undefined)
    } as unknown as MemorySourceRepository;
    const runner = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        schema_version: LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION,
        title: "Recorded summary",
        summary_text: "A grounded summary.",
        lexical_anchors: ["exact source phrase"]
      }),
      model: "codex-app-server:gpt-5.6-luna:low",
      tokenUsage: { total: { inputTokens: 10, outputTokens: 5 } }
    });
    const run = createRecordedLcmJobRunner({
      config,
      environment: { MEMORY_CODEX_APP_SERVER_BINARY: "/opt/codex" },
      runner
    });

    await expect(
      run({
        repository,
        actor: { userId: "user-1" },
        scheduledEventIds: ["event-1", "event-2"]
      })
    ).resolves.toMatchObject({
      nodeIds: ["node-1", "node-2"],
      inputTokens: 20,
      outputTokens: 10
    });
    expect(listPendingLcmDispatchScopes).toHaveBeenCalledTimes(3);
  });

  it("rejects repeated pending LCM work instead of looping", async () => {
    const scope = {
      visibility: "personal" as const,
      workClass: "historical_import_backfill" as const,
      pendingMemoryEventIds: ["event-1"]
    };
    const repository = {
      listPendingLcmDispatchScopes: vi.fn().mockResolvedValue([scope]),
      createLcmNodes: vi.fn().mockResolvedValue({
        leafNodeIds: ["node-1"],
        rollupNodeId: null
      })
    } as unknown as MemorySourceRepository;
    const run = createRecordedLcmJobRunner({
      config,
      environment: { MEMORY_CODEX_APP_SERVER_BINARY: "/opt/codex" },
      runner: vi.fn()
    });

    await expect(
      run({
        repository,
        actor: { userId: "user-1" },
        scheduledEventIds: ["event-1"]
      })
    ).rejects.toThrow("repeated pending work");
    expect(repository.createLcmNodes).toHaveBeenCalledTimes(1);
  });

  it("retains measured usage from an invalid structured response before a successful retry", async () => {
    const repository = {
      listPendingLcmDispatchScopes: vi
        .fn()
        .mockResolvedValueOnce([
          {
            visibility: "personal",
            workClass: "historical_import_backfill",
            pendingMemoryEventIds: ["event-1"]
          }
        ])
        .mockResolvedValueOnce([]),
      createLcmNodes: vi
        .fn()
        .mockResolvedValue({ leafNodeIds: ["node-1"], rollupNodeId: null }),
      listLcmNodesNeedingSummaries: vi
        .fn()
        .mockResolvedValueOnce([pendingNode()])
        .mockResolvedValueOnce([]),
      updateLcmNodeSummary: vi.fn().mockResolvedValue(undefined)
    } as unknown as MemorySourceRepository;
    const runner = vi
      .fn()
      .mockResolvedValueOnce({
        text: "invalid-json",
        model: "codex-app-server:gpt-5.6-luna:low",
        tokenUsage: {
          total: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 2 }
        }
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          schema_version: LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION,
          title: "Recorded summary",
          summary_text: "A grounded summary.",
          lexical_anchors: ["exact source phrase"]
        }),
        model: "codex-app-server:gpt-5.6-luna:low",
        tokenUsage: {
          total: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 20 }
        }
      });
    const run = createRecordedLcmJobRunner({
      config,
      environment: {
        MEMORY_CODEX_APP_SERVER_BINARY: "/opt/codex",
        MEMORY_LCM_SUMMARY_MAX_ATTEMPTS: "2",
        MEMORY_LCM_SUMMARY_RETRY_DELAY_MS: "0"
      },
      runner
    });
    await expect(
      run({
        repository,
        actor: { userId: "user-1" },
        scheduledEventIds: ["event-1"]
      })
    ).resolves.toMatchObject({
      inputTokens: 220,
      outputTokens: 22,
      nativePromptAttemptCount: 2,
      nativePromptUsageComplete: true,
      nativePromptUsage: [
        { inputTokens: 100, cachedInputTokens: 0, outputTokens: 2 },
        { inputTokens: 120, cachedInputTokens: 20, outputTokens: 20 }
      ]
    });
  });

  it("uses the production repair path and accounts for both calls", async () => {
    const onNativePromptAttempt = vi.fn(
      async (_attempt: RecordedLcmNativePromptAttempt) => undefined
    );
    const updateLcmNodeSummary = vi.fn().mockResolvedValue(undefined);
    const repository = {
      listPendingLcmDispatchScopes: vi
        .fn()
        .mockResolvedValueOnce([
          {
            visibility: "personal",
            workClass: "historical_import_backfill",
            pendingMemoryEventIds: ["event-1"]
          }
        ])
        .mockResolvedValueOnce([]),
      createLcmNodes: vi.fn().mockResolvedValue({
        leafNodeIds: ["node-1"],
        rollupNodeId: null
      }),
      listLcmNodesNeedingSummaries: vi
        .fn()
        .mockResolvedValueOnce([pendingNode()])
        .mockResolvedValueOnce([]),
      updateLcmNodeSummary
    } as unknown as MemorySourceRepository;
    const runner = vi
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify({
          schema_version: LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION,
          title: "Recorded summary",
          summary_text: "A grounded summary.",
          lexical_anchors: ["invented anchor"]
        }),
        model: "codex-app-server:gpt-5.6-luna:low",
        tokenUsage: { total: { inputTokens: 120, outputTokens: 20 } }
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({ lexical_anchors: ["exact source phrase"] }),
        model: "codex-app-server:gpt-5.6-luna:low",
        tokenUsage: { total: { inputTokens: 40, outputTokens: 5 } }
      });
    const run = createRecordedLcmJobRunner({
      config,
      environment: { MEMORY_CODEX_APP_SERVER_BINARY: "/opt/codex" },
      runner,
      onNativePromptAttempt
    });

    await expect(
      run({
        repository,
        actor: { userId: "user-1" },
        scheduledEventIds: ["event-1"]
      })
    ).resolves.toMatchObject({ inputTokens: 160, outputTokens: 25 });
    expect(runner).toHaveBeenCalledTimes(2);
    expect(onNativePromptAttempt).toHaveBeenCalledTimes(2);
    expect(
      onNativePromptAttempt.mock.calls.map(
        ([attempt]) => attempt.measuredUsage?.inputTokens
      )
    ).toEqual([120, 40]);
    expect(
      new Set(
        onNativePromptAttempt.mock.calls.map(([attempt]) => attempt.attemptId)
      ).size
    ).toBe(2);
    const persisted = updateLcmNodeSummary.mock.calls.at(-1)?.[0] as
      | { summaryStructuredJson?: { lexical_anchors?: string[] } }
      | undefined;
    expect(persisted?.summaryStructuredJson?.lexical_anchors).toEqual([
      "exact source phrase"
    ]);
  });
});
