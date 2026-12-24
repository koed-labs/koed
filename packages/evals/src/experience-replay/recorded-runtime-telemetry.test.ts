import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createRecordedReplayTelemetryCollector,
  helperSubscriptionExhaustion,
  reconcileMemoryAnswerInteractionCounts,
  recordedAdmissionCostEstimate,
  registerRecordedAttemptObservation
} from "./recorded-runtime-telemetry.js";
import type { CapturedHarborExecutionResult } from "./harbor-execution-adapter.js";
import type { PrivateMemoryBudgetReceiptTarget } from "./memory-budget-receipt.js";

const database = vi.hoisted(() => ({ query: vi.fn(), end: vi.fn() }));
vi.mock("pg", () => ({
  default: {
    Pool: vi.fn(function () {
      return database;
    })
  }
}));

const identity = {
  taskDigest: `sha256:${"a".repeat(64)}`,
  condition: "relevant" as const,
  repeat: 1
};

const captured = {
  trial: {
    usage: {
      inputTokens: 100,
      cachedInputTokens: 25,
      outputTokens: 10,
      costUsd: 0.02
    },
    interactions: { turns: 3, toolCalls: 2 }
  }
} as CapturedHarborExecutionResult;

const telemetryOptions = {
  authMode: "subscription" as const,
  workflowModels: {
    mcp_memory_answer: "gpt-5.6-luna",
    lcm_summary: "gpt-5.6-luna",
    session_title: "gpt-5.6-luna"
  },
  prices: {
    "gpt-5.6-luna": {
      uncached_input_usd_per_million: 1,
      cached_input_usd_per_million: 0.1,
      output_usd_per_million: 5
    }
  }
};

async function collectQuestionDiagnostic(
  row: Record<string, unknown>,
  readMemoryQuestion?: (id: string) => Promise<unknown>,
  privateMemoryBudgetReceipt?: PrivateMemoryBudgetReceiptTarget
) {
  database.query.mockReset();
  database.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({
    rows: [{ calls: "1", failures: "0", worker_rss: null, diagnostics: [row] }]
  });
  const unregister = registerRecordedAttemptObservation({
    identity,
    databaseUrl: "postgresql://fixture.invalid/fixture",
    ownerUserId: "fixture-owner",
    readMemoryQuestion,
    privateMemoryBudgetReceipt,
    bridge: () => ({
      mcpCalls: 1,
      mcpFailures: 0,
      memoryAnswerCalls: 1,
      memoryAnswerFailures: 0,
      searches: null,
      expansions: null,
      stages: null,
      evidenceCount: null,
      workerPeakRssBytes: null,
      memoryAnswerRequests: []
    }),
    embeddings: () => ({ calls: 0, tokens: null, durationMs: 0 })
  });
  try {
    return await createRecordedReplayTelemetryCollector(telemetryOptions)({
      identity,
      captured
    });
  } finally {
    unregister();
  }
}

describe("recorded replay telemetry provisioning", () => {
  it.each([false, true])(
    "retains private machine budget receipts or explicit unavailable status without changing original worker outcomes (IO failure: %s)",
    async (ioFailure) => {
      const runRoot = await mkdtemp(
        path.join(os.tmpdir(), "koed-budget-collector-")
      );
      try {
        const questionId = "00000000-0000-4000-8000-000000000001";
        const budget = {
          wallTimeMs: 10,
          searches: 2,
          expansions: 1,
          candidates: 50,
          evidenceItems: 50,
          evidenceTokens: 24000,
          promptTokens: 48000,
          attempts: 1
        };
        const value = {
          question: {
            id: questionId,
            ownerUserId: "fixture-owner",
            origin: "mcp_memory_answer",
            status: "answered",
            question: "private-question",
            localMemoryWorker: {
              usedFallback: false,
              memoryStatus: "found",
              searchCount: 0,
              expandCount: 1,
              candidateCount: 2
            },
            retrieval: {
              expansions: [
                {
                  nodeId: "private-node",
                  sourceItemCount: 2,
                  omittedSourceCount: 10
                }
              ],
              searches: [],
              trace: {
                truncated: false,
                budgets: {
                  configured: budget,
                  consumed: budget,
                  remaining: budget,
                  exhausted: ["evidence_tokens"]
                }
              }
            }
          }
        };
        const read = vi.fn(async () => value);
        const result = await collectQuestionDiagnostic(
          { question_id: questionId },
          read,
          {
            runRoot: ioFailure ? path.join(runRoot, "absent") : runRoot,
            executionGeneration: 1
          }
        );
        expect(read).toHaveBeenCalledTimes(1);
        expect(result.koedRecall?.metrics).toMatchObject({
          memoryAnswerDiagnostics: {
            calls: [
              {
                diagnosticRead: "authorized",
                outcome: "found",
                usedFallback: false,
                budgetReceipt: ioFailure ? "unavailable" : "captured"
              }
            ]
          }
        });
        expect(result.codex?.metrics).toMatchObject({
          memoryAnswerFailures: 0
        });
        expect(JSON.stringify(result)).not.toContain("private-question");
        expect(JSON.stringify(result)).not.toContain("private-node");
        if (!ioFailure) {
          await collectQuestionDiagnostic({ question_id: questionId }, read, {
            runRoot,
            executionGeneration: 1
          });
          expect(
            await readdir(path.join(runRoot, "private/memory-budget-receipts"))
          ).toHaveLength(1);
        }
      } finally {
        await rm(runRoot, { recursive: true, force: true });
      }
    }
  );
  it("returns helper quota evidence without discarding completed official telemetry", async () => {
    await expect(
      collectQuestionDiagnostic(
        { question_id: "00000000-0000-4000-8000-000000000001" },
        async () => ({
          question: {
            id: "00000000-0000-4000-8000-000000000001",
            ownerUserId: "fixture-owner",
            origin: "mcp_memory_answer",
            status: "answered",
            localMemoryWorker: {
              usedFallback: true,
              appServerExecutions: [
                {
                  provider: "codex",
                  status: "failed",
                  errorMessage: "private-error",
                  rawEvents: [
                    {
                      method: "turn/completed",
                      observedAt: "2026-10-20T00:00:00Z",
                      params: {
                        turn: {
                          error: {
                            codexErrorInfo: "usageLimitExceeded",
                            message: "private-error"
                          }
                        }
                      }
                    }
                  ]
                }
              ]
            }
          }
        })
      )
    ).resolves.toMatchObject({
      subscriptionQuotaSignals: [
        {
          provider: "codex",
          kind: "subscription_exhausted",
          status: "exhausted"
        }
      ]
    });
    expect(
      helperSubscriptionExhaustion([
        {
          provider: "codex",
          status: "failed",
          rawEvents: [
            {
              method: "error",
              params: { error: { message: "429 Too many requests" } }
            }
          ]
        }
      ])
    ).toBeUndefined();
  });

  it("retains authorized per-request helper usage, including failed retry cost", async () => {
    const nativeUsage = {
      schema_version: "koed-memory-answer-native-usage-v1",
      provider: "openai",
      complete: true,
      requests: [
        {
          model: "gpt-6-luna",
          prompt_tokens: 100,
          input_tokens: 75,
          cache_read_input_tokens: 25,
          cache_write_input_tokens: 0,
          cache_write_5m_input_tokens: null,
          cache_write_1h_input_tokens: null,
          output_tokens: 10,
          reasoning_output_tokens: 2
        }
      ]
    };
    const result = await collectQuestionDiagnostic(
      { question_id: "00000000-0000-4000-8000-000000000001" },
      async () => ({
        question: {
          id: "00000000-0000-4000-8000-000000000001",
          ownerUserId: "fixture-owner",
          origin: "mcp_memory_answer",
          status: "answered",
          localMemoryWorker: {
            appServerExecutions: [
              {
                status: "failed",
                durationMs: 5,
                nativeUsage,
                rawEvents: [{ prompt: "private-retry-prompt" }]
              },
              { status: "succeeded", durationMs: 7, nativeUsage }
            ]
          }
        }
      })
    );
    expect(result.modelWorkflows?.metrics).toMatchObject({
      memoryAnswer: {
        calls: 1,
        failures: 0,
        durationMs: 12,
        tokens: {
          uncachedInput: 150,
          cachedInput: 50,
          output: 20,
          reasoning: 4
        },
        costs: {
          apiEquivalentUsd: (2 * (75 * 0.1 + 25 * 0.01 + 10 * 0.5)) / 1e6
        },
        helperUsage: {
          expectedCalls: 1,
          observedCalls: 1,
          attempts: [
            { status: "failed", usage: { role: "memory-answer-helper" } },
            { status: "succeeded", usage: { role: "memory-answer-helper" } }
          ]
        }
      }
    });
    expect(JSON.stringify(result)).not.toContain("private-retry-prompt");
  });

  it.each(["id", "ownerUserId", "origin", "denied"])(
    "requires authorized API %s before any private write, never falling back to database payloads",
    async (invalid) => {
      const result = await collectQuestionDiagnostic(
        {
          question_id: "00000000-0000-4000-8000-000000000001",
          question_status: "answered",
          used_fallback: false,
          memory_status: "found",
          evidence_reference_audit: { secret: "must-not-be-copied" }
        },
        async () => {
          if (invalid === "denied")
            throw Object.assign(new Error("denied"), { status: 403 });
          return {
            question: {
              id: "00000000-0000-4000-8000-000000000001",
              ownerUserId: "fixture-owner",
              origin: "mcp_memory_answer",
              [invalid]: "wrong"
            }
          };
        },
        { runRoot: "/unsafe", executionGeneration: 1 }
      );
      expect(result.codex?.metrics).toMatchObject({
        memoryAnswerFailures: 0
      });
      expect(JSON.stringify(result)).not.toContain("must-not-be-copied");
      expect(result.koedRecall?.metrics).toMatchObject({
        memoryAnswerDiagnostics: {
          collectionState: "incomplete",
          calls: [expect.objectContaining({ outcome: "unknown" })]
        }
      });
    }
  );

  it("bounds a stalled authorized diagnostic read without changing worker failures", async () => {
    vi.useFakeTimers();
    try {
      const pending = collectQuestionDiagnostic(
        {
          question_id: "00000000-0000-4000-8000-000000000001",
          question_status: "answered",
          payload_encrypted: true
        },
        () => new Promise(() => undefined)
      );
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await pending;
      expect(result.koedRecall?.metrics).toMatchObject({
        memoryAnswerDiagnostics: {
          collectionState: "incomplete",
          calls: [
            expect.objectContaining({
              diagnosticRead: "failed",
              outcome: "unknown"
            })
          ]
        }
      });
      expect(result.codex?.metrics).toMatchObject({ memoryAnswerFailures: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    "authorized",
    "not_configured",
    "denied",
    "failed",
    "identity_mismatch"
  ] as const)(
    "observes encrypted question storage through the authorized reader: %s",
    async (mode) => {
      const id = "00000000-0000-4000-8000-000000000001";
      const reader =
        mode === "not_configured"
          ? undefined
          : vi.fn(async () => {
              if (mode === "denied")
                throw Object.assign(new Error("private-auth-error-canary"), {
                  status: 403
                });
              if (mode === "failed")
                throw new Error("private-network-error-canary");
              return {
                question: {
                  id,
                  ownerUserId:
                    mode === "identity_mismatch"
                      ? "another-owner"
                      : "fixture-owner",
                  origin: "mcp_memory_answer",
                  status: "error",
                  query: "private-question-canary",
                  evidence: ["private-evidence-canary"],
                  localMemoryWorker: {
                    usedFallback: true,
                    failureKind: "validation",
                    errorMessage: "private-worker-error-canary",
                    searchCount: 2
                  },
                  retrieval: {
                    trace: {
                      attempts: [
                        {
                          errorClass: "ValidationError",
                          tokenUsage: { inputTokens: 999 }
                        }
                      ]
                    }
                  }
                }
              };
            });
      const result = await collectQuestionDiagnostic(
        {
          question_id: id,
          question_status: "answered",
          payload_encrypted: mode !== "denied",
          used_fallback: false,
          memory_status: "found"
        },
        reader
      );
      if (!result.koedRecall) throw new Error("Expected recall diagnostics");
      const diagnostics = (
        result.koedRecall.metrics as {
          memoryAnswerDiagnostics: {
            collectionState: string;
            calls: unknown[];
          };
        }
      ).memoryAnswerDiagnostics;
      expect(diagnostics.collectionState).toBe(
        mode === "authorized" ? "complete" : "incomplete"
      );
      expect(diagnostics.calls[0]).toMatchObject(
        mode === "authorized"
          ? {
              diagnosticRead: "authorized",
              outcome: "fallback",
              usedFallback: true,
              failureKind: "validation",
              searchCount: 2,
              attemptErrors: ["ValidationError"]
            }
          : {
              diagnosticRead: mode === "identity_mismatch" ? "failed" : mode,
              diagnosticReadStatusCode: mode === "denied" ? 403 : null,
              outcome: "unknown",
              usedFallback: null,
              failureKind: null
            }
      );
      expect(result.codex?.metrics).toMatchObject({ memoryAnswerFailures: 0 });
      expect(JSON.stringify(result)).not.toContain("canary");
      if (reader) expect(reader).toHaveBeenCalledWith(id);
    }
  );

  it("collects safe persisted fallback diagnostics before the database closes", async () => {
    database.query.mockReset();
    database.end.mockReset();
    database.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({
      rows: [
        {
          calls: "3",
          failures: "1",
          worker_rss: null,
          diagnostics: [
            {
              question_status: "answered",
              used_fallback: false,
              memory_status: "not_found",
              search_count: 1
            },
            {
              question_status: "error",
              used_fallback: true,
              failure_kind: "validation",
              attempt_errors: ["ValidationError"],
              attempt_error_count: 1
            },
            { question_status: "answered" }
          ]
        }
      ]
    });
    const unregister = registerRecordedAttemptObservation({
      identity,
      databaseUrl: "postgresql://fixture.invalid/fixture",
      ownerUserId: "fixture-owner",
      bridge: () => ({
        mcpCalls: 3,
        mcpFailures: 0,
        memoryAnswerCalls: 3,
        memoryAnswerFailures: 0,
        searches: null,
        expansions: null,
        stages: null,
        evidenceCount: null,
        workerPeakRssBytes: null,
        memoryAnswerRequests: []
      }),
      embeddings: () => ({ calls: 0, tokens: null, durationMs: 0 })
    });
    try {
      const result = await createRecordedReplayTelemetryCollector(
        telemetryOptions
      )({ identity, captured });
      expect(result.koedRecall?.metrics).toMatchObject({
        memoryAnswerDiagnostics: {
          collectionState: "complete",
          observedCalls: 3,
          persistedCalls: 3,
          calls: [
            expect.objectContaining({ outcome: "not_found", searchCount: 1 }),
            expect.objectContaining({
              outcome: "fallback",
              failureKind: "validation",
              attemptErrors: ["ValidationError"]
            }),
            expect.objectContaining({ outcome: "unknown", usedFallback: null })
          ]
        }
      });
      expect(result.codex?.metrics).toMatchObject({
        memoryAnswerCalls: 3,
        memoryAnswerFailures: 1
      });
      expect(database.query.mock.calls[1]?.[1]).toEqual([
        "fixture-owner",
        256,
        16
      ]);
      expect(database.end).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });

  it("estimates admission with separate uncached, cached, and output rates", () => {
    expect(
      recordedAdmissionCostEstimate(
        { input: 100, cachedInput: 25, output: 10 },
        telemetryOptions.prices["gpt-5.6-luna"]!
      )
    ).toBeCloseTo(0.0001275, 12);
  });

  it("reconciles successful persisted Memory Questions with bridge observations", () => {
    expect(
      reconcileMemoryAnswerInteractionCounts(
        {
          mcpCalls: 0,
          mcpFailures: 0,
          memoryAnswerCalls: 0,
          memoryAnswerFailures: 0
        },
        { calls: 1, failures: 0 }
      )
    ).toEqual({
      mcpCalls: 1,
      mcpFailures: 0,
      memoryAnswerCalls: 1,
      memoryAnswerFailures: 0
    });
    expect(
      reconcileMemoryAnswerInteractionCounts(
        {
          mcpCalls: 3,
          mcpFailures: 1,
          memoryAnswerCalls: 2,
          memoryAnswerFailures: 1
        },
        { calls: 1, failures: 0 }
      )
    ).toEqual({
      mcpCalls: 3,
      mcpFailures: 1,
      memoryAnswerCalls: 2,
      memoryAnswerFailures: 1
    });
    expect(() =>
      reconcileMemoryAnswerInteractionCounts(
        {
          mcpCalls: 0,
          mcpFailures: 0,
          memoryAnswerCalls: 0,
          memoryAnswerFailures: 0
        },
        { calls: 0, failures: 1 }
      )
    ).toThrow("failures exceed calls");
  });

  it("rejects a non-cold attempt without a live identity-bound observation", async () => {
    await expect(
      createRecordedReplayTelemetryCollector(telemetryOptions)({
        identity,
        captured
      })
    ).rejects.toThrow("Mandatory recorded attempt observation is absent");
  });

  it("collects Harbor and live bridge observations without telemetry files", async () => {
    const unregister = registerRecordedAttemptObservation({
      identity,
      bridge: () => ({
        mcpCalls: 2,
        mcpFailures: 1,
        memoryAnswerCalls: 2,
        memoryAnswerFailures: 1,
        searches: 3,
        expansions: 1,
        stages: 4,
        evidenceCount: 5,
        workerPeakRssBytes: 8192,
        memoryAnswerRequests: [
          { responseDetail: "answer_only", searchDomain: "project" },
          { responseDetail: "answer_only", searchDomain: "project" }
        ]
      }),
      embeddings: () => ({ calls: 2, tokens: null, durationMs: 12 })
    });
    try {
      await expect(
        createRecordedReplayTelemetryCollector(telemetryOptions)({
          identity,
          captured
        })
      ).rejects.toThrow("lacks its database observation");
    } finally {
      unregister();
    }
  });

  it("reports observed cold inactivity and explicit unavailable process metrics", async () => {
    const cold = { ...identity, condition: "cold" as const };
    const result = await createRecordedReplayTelemetryCollector(
      telemetryOptions
    )({
      identity: cold,
      captured
    });
    expect(result.codex?.metrics).toMatchObject({
      tokens: {
        uncachedInput: null,
        cachedInput: 25,
        output: 10,
        reasoning: null
      },
      turns: 3,
      toolCalls: 2,
      mcpCalls: 0
    });
    expect(result.codex?.metrics).toMatchObject({
      costs: {
        providerBilledUsd: null,
        apiEquivalentUsd: null,
        subscriptionUsd: null
      }
    });
    expect(result.processRss?.metrics).toEqual({
      apiBytes: null,
      runtimeBytes: null,
      workerBytes: null
    });
  });

  it("reports an exited observed process as explicitly unavailable", async () => {
    const cold = { ...identity, condition: "cold" as const };
    const unregister = registerRecordedAttemptObservation({
      identity: cold,
      apiPid: 2_147_483_647
    });
    try {
      const result = await createRecordedReplayTelemetryCollector(
        telemetryOptions
      )({ identity: cold, captured });
      expect(result.processRss?.metrics).toEqual({
        apiBytes: null,
        runtimeBytes: null,
        workerBytes: null
      });
    } finally {
      unregister();
    }
  });

  it("prices versioned native categories independently of CLI estimates and auth mode", async () => {
    const result = await createRecordedReplayTelemetryCollector({
      ...telemetryOptions,
      authMode: "api_key"
    })({
      identity: { ...identity, condition: "cold" },
      captured: {
        ...captured,
        trial: {
          ...captured.trial,
          nativeUsage: {
            schema_version: "koed-native-usage-v1",
            provider: "anthropic",
            phase: "evaluation",
            role: "coding-agent",
            scope: "frozen-atif-step-metrics",
            reported_cost_estimate_usd: 99,
            requests: [
              {
                model: "claude-haiku-5-5",
                prompt_tokens: 100,
                input_tokens: 60,
                cache_read_input_tokens: 30,
                cache_write_input_tokens: 10,
                cache_write_5m_input_tokens: 6,
                cache_write_1h_input_tokens: 4,
                output_tokens: 20,
                reasoning_output_tokens: null
              }
            ]
          }
        }
      }
    });
    expect(result.codex?.metrics).toMatchObject({
      tokens: { uncachedInput: 60, cachedInput: 30, output: 20 },
      costs: {
        providerBilledUsd: null,
        subscriptionUsd: null,
        apiEquivalentUsd:
          (60 * 0.1 + 30 * 0.01 + 6 * 0.125 + 4 * 0.2 + 20 * 0.5) / 1e6
      }
    });
  });
});
