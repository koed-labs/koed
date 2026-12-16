import { describe, expect, it } from "vitest";
import { resolveExperienceReplayConfig } from "./config.js";

const hash = "a".repeat(64);
const worker = {
  model: { id: "gpt-5.6-luna", reasoning_effort: "low" as const },
  prompt_version: "prompt-v1",
  output_schema_version: "schema-v1"
};
const trajectoryJudge = {
  model: { id: "gpt-5.6-luna", reasoning_effort: "medium" as const },
  prompt_version: "experience-replay-trajectory-judge-v1" as const,
  output_schema_version: "experience-replay-trajectory-judge-v1" as const
};
const base = {
  version: 1 as const,
  profile: "quick" as const,
  seed: "experiment",
  output_dir: "/tmp/run-a",
  codex_cli: {
    version: "1.2.3",
    host_sha256: hash,
    container_sha256: hash,
    container_code_mode_host_sha256: hash
  },
  coding_agent: worker.model,
  memory_answer: worker,
  lcm_summary: worker,
  session_title: worker,
  trajectory_judge: trajectoryJudge,
  embedding: {
    model: "qwen3-0.6b",
    artifact_sha256: hash,
    tokenizer: "qwen3-tokenizer-v1",
    transform: "none-v1",
    dimensions: 1024
  },
  price_table: {
    version: "prices-2026-08-12",
    sha256: hash,
    models: {
      "gpt-5.6-luna": {
        uncached_input_usd_per_million: 1,
        cached_input_usd_per_million: 0.1,
        output_usd_per_million: 4
      }
    }
  },
  timeouts: {
    agent_seconds: 600,
    setup_seconds: 300,
    verifier_seconds: 300,
    preparation_seconds: 300,
    judge_seconds: 300,
    teardown_seconds: 60
  },
  admission: {
    maximum_trajectory_bytes: 1024,
    estimated_attempt_artifact_bytes: 1024,
    estimated_image_bytes_per_task: 1024,
    scratch_multiplier: 2,
    minimum_free_space_reserve_bytes: 1024,
    max_input_tokens_per_call: 1000,
    max_output_tokens_per_call: 1000,
    max_memory_answer_calls_per_attempt: 2,
    max_preparation_calls_per_source: 2,
    provider_spending_limit_usd: 10.03
  },
  paid_cost_stop_usd: 10
};

describe("recorded Experience Replay policy", () => {
  it("binds an optional exact tokenizer binary pin into semantic configuration", () => {
    const legacy = resolveExperienceReplayConfig(base);
    expect(legacy.embedding).not.toHaveProperty("tokenizer_binary_sha256");
    const pinned = resolveExperienceReplayConfig({
      ...base,
      embedding: { ...base.embedding, tokenizer_binary_sha256: hash }
    });
    expect(pinned.embedding.tokenizer_binary_sha256).toBe(hash);
    expect(pinned.semantic_config_hash).not.toBe(legacy.semantic_config_hash);
    const changed = resolveExperienceReplayConfig({
      ...base,
      embedding: { ...base.embedding, tokenizer_binary_sha256: "b".repeat(64) }
    });
    expect(changed.semantic_config_hash).not.toBe(pinned.semantic_config_hash);
    expect(() =>
      resolveExperienceReplayConfig({
        ...base,
        embedding: { ...base.embedding, tokenizer_binary_sha256: "bad" }
      })
    ).toThrow();
  });
  it("requires explicit full-profile opt-in for independently configured modern models", () => {
    const modern = {
      ...base,
      profile: "full",
      concurrency: 1,
      model_policy: "configured-v1",
      coding_agent: { id: "gpt-6-luna", reasoning_effort: "max" },
      price_table: {
        ...base.price_table,
        models: {
          ...base.price_table.models,
          "gpt-6-luna": base.price_table.models["gpt-5.6-luna"]
        }
      }
    };
    const resolved = resolveExperienceReplayConfig(modern);
    expect(resolved).toMatchObject({
      model_policy: "configured-v1",
      coding_agent: { id: "gpt-6-luna", reasoning_effort: "max" },
      memory_answer: { model: worker.model }
    });
    expect(resolveExperienceReplayConfig(base)).not.toHaveProperty(
      "model_policy"
    );
    expect(() =>
      resolveExperienceReplayConfig({
        ...modern,
        profile: "quick",
        coding_agent: base.coding_agent
      })
    ).toThrow("requires the full profile");
    expect(() =>
      resolveExperienceReplayConfig({
        ...modern,
        model_policy: "configured-v2"
      })
    ).toThrow();
    const { model_policy: _policy, ...legacy } = modern;
    void _policy;
    expect(resolveExperienceReplayConfig(legacy).semantic_config_hash).not.toBe(
      resolved.semantic_config_hash
    );
  });
  it("budgets only the coding provider for a cold baseline without helper prices", () => {
    const cold = {
      ...base,
      profile: "full",
      concurrency: 2,
      memory_answer: {
        ...worker,
        model: { id: "unused-memory-model", reasoning_effort: "low" }
      },
      lcm_summary: {
        ...worker,
        model: { id: "unused-summary-model", reasoning_effort: "low" }
      },
      session_title: {
        ...worker,
        model: { id: "unused-title-model", reasoning_effort: "low" }
      },
      trajectory_judge: {
        ...trajectoryJudge,
        model: { id: "unused-judge-model", reasoning_effort: "medium" }
      },
      admission: { ...base.admission, provider_spending_limit_usd: 10 }
    };
    const resolved = resolveExperienceReplayConfig(cold, {
      coldBaseline: true
    });
    expect(resolved.maximum_top_level_attempt_cost_usd).toBeCloseTo(0.005);
    expect(resolved.maximum_judge_call_cost_usd).toBe(0);
    expect(resolved.maximum_concurrent_overshoot_usd).toBeCloseTo(0.01);
    expect(() => resolveExperienceReplayConfig(cold)).toThrow("missing price");
  });
  it("requires independent Claude coding pins while retaining Codex helper models", () => {
    const full = {
      ...base,
      profile: "full",
      concurrency: 1,
      price_table: {
        ...base.price_table,
        models: {
          ...base.price_table.models,
          "claude-haiku-pinned": base.price_table.models["gpt-5.6-luna"]
        }
      },
      coding_agent: {
        id: "claude-haiku-pinned",
        reasoning_effort: "low",
        harness: "claude"
      }
    };
    expect(() => resolveExperienceReplayConfig(full)).toThrow(
      "Claude CLI pins"
    );
    const resolved = resolveExperienceReplayConfig({
      ...full,
      claude_cli: {
        version: "2.1.118",
        host_sha256: hash,
        container_sha256: hash
      }
    });
    expect(resolved.coding_agent.harness).toBe("claude");
    expect(resolved.memory_answer.model.id).toBe("gpt-5.6-luna");
    expect(resolved.trajectory_judge.model.id).toBe("gpt-5.6-luna");
    expect(() =>
      resolveExperienceReplayConfig({
        ...full,
        claude_cli: {
          version: "2.1.118",
          host_sha256: hash,
          container_sha256: hash
        },
        coding_agent: { ...full.coding_agent, reasoning_effort: "xhigh" }
      })
    ).toThrow("xhigh");
  });
  it("selects the explicit TB4 full inventory without changing TB3 profile counts", () => {
    const full = { ...base, profile: "full", concurrency: 1 };
    const tb3 = resolveExperienceReplayConfig(full);
    const dataset = {
      version: "v4.0.0",
      corpus_manifest: "/pinned/tb4.json",
      corpus_sha256: hash
    };
    const tb4 = resolveExperienceReplayConfig({ ...full, dataset });
    expect(tb3.task_count).toBe(74);
    expect(tb3.coding_agent_attempt_count).toBe(962);
    expect(tb4.task_count).toBe(66);
    expect(tb4.coding_agent_attempt_count).toBe(858);
    expect(tb4.semantic_config_hash).not.toBe(tb3.semantic_config_hash);
    expect(() => resolveExperienceReplayConfig({ ...base, dataset })).toThrow(
      "full profile"
    );
  });
  it("supports explicit max reasoning in full while preserving pinned quick policy", () => {
    const config = {
      ...base,
      coding_agent: { id: "gpt-5.6-luna", reasoning_effort: "max" }
    };
    expect(() => resolveExperienceReplayConfig(config)).toThrow(
      "low reasoning"
    );
    expect(
      resolveExperienceReplayConfig({
        ...config,
        profile: "full",
        concurrency: 1
      }).coding_agent.reasoning_effort
    ).toBe("max");
  });
  it("pins low-cost models, workers, embedding identity, prices and cost overshoot", () => {
    const resolved = resolveExperienceReplayConfig(base);
    expect(resolved.maximum_top_level_attempt_cost_usd).toBeCloseTo(0.025);
    expect(resolved.maximum_judge_call_cost_usd).toBeCloseTo(0.005);
    expect(resolved.maximum_concurrent_overshoot_usd).toBeCloseTo(0.03);
    expect(
      resolveExperienceReplayConfig({
        ...base,
        output_dir: "/tmp/run-b"
      }).semantic_config_hash
    ).toBe(resolved.semantic_config_hash);
  });

  it("rejects mutable identities, model drift, incomplete prices and unsafe provider caps", () => {
    expect(() =>
      resolveExperienceReplayConfig({
        ...base,
        embedding: { ...base.embedding, model: "latest" }
      })
    ).toThrow("latest");
    expect(() =>
      resolveExperienceReplayConfig({
        ...base,
        coding_agent: { id: "gpt-5.6-sol", reasoning_effort: "low" }
      })
    ).toThrow("gpt-5.6-luna");
    expect(() =>
      resolveExperienceReplayConfig({
        ...base,
        trajectory_judge: {
          ...base.trajectory_judge,
          prompt_version: "trajectory-judge-v2"
        }
      })
    ).toThrow("experience-replay-trajectory-judge-v1");
    expect(() =>
      resolveExperienceReplayConfig({
        ...base,
        trajectory_judge: {
          ...base.trajectory_judge,
          model: { id: "gpt-5.6-luna", reasoning_effort: "low" }
        }
      })
    ).toThrow("medium reasoning");
    expect(() =>
      resolveExperienceReplayConfig({
        ...base,
        profile: "full",
        concurrency: 1,
        trajectory_judge: {
          ...base.trajectory_judge,
          model: { id: "gpt-5.6-sol", reasoning_effort: "high" }
        }
      })
    ).toThrow("missing price for gpt-5.6-sol");
    expect(() =>
      resolveExperienceReplayConfig({
        ...base,
        admission: { ...base.admission, provider_spending_limit_usd: 11 }
      })
    ).toThrow("provider_spending_limit_usd");
  });
});
