import { describe, expect, it } from "vitest";
import {
  createTerminalBenchSetup,
  inspectTerminalBenchSetup,
  TERMINAL_BENCH_4_SOURCE
} from "./terminal-bench.js";

const setup = () =>
  createTerminalBenchSetup({
    mode: "baseline",
    evaluation: {
      model: { id: "gpt-5.6-luna", reasoning_effort: "low" },
      budget: { max_model_sessions: 2, max_cost_usd: 1 }
    },
    source_generation: {
      model: { id: "gpt-5.6-sol", reasoning_effort: "max" },
      budget: { max_model_sessions: 10, max_cost_usd: 20 },
      attempts_per_task: 5
    }
  });

describe("TB4 setup preflight", () => {
  it("generates separately pinned setup with independent generation and evaluation budgets", () => {
    const value = setup();
    expect(value.source).toEqual(TERMINAL_BENCH_4_SOURCE);
    expect(value.source.dataset).toEqual({
      kind: "published_hub",
      name: "terminal-bench/terminal-bench",
      ref: "sha256:39d9f44b40420cde8fdcc087579c0d72a7e14fa3656d603c3f0d22fb35e27732"
    });
    expect(value.source_generation.model.reasoning_effort).toBe("max");
    expect(value.evaluation.model.reasoning_effort).toBe("low");
    expect(value.source_generation.budget.max_cost_usd).toBe(20);
    expect(value.evaluation.budget.max_cost_usd).toBe(1);
    expect(value.source_generation.retain_failed_attempts).toBe(true);
    expect(value.source_generation.paid_generation_approved).toBe(false);
    const result = inspectTerminalBenchSetup(value);
    expect(value.task_hardware).toBe("cpu-only");
    expect(result.hardware_scope.policy).toBe("cpu-only");
    expect(result.hardware_scope.expected_hardware_eligible_tasks).toBe(63);
    expect(result.hardware_scope.expected_gpu_exclusions).toHaveLength(3);
    expect(result.executable).toBe(false);
    expect(result.blockers).toContain("Missing approved task_manifest_sha256");
    expect(result.setup_hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(inspectTerminalBenchSetup(value).setup_hash).toBe(result.setup_hash);
  });

  it("requires paid generation approval and retained failed source attempts", () => {
    const value = { ...setup(), mode: "corpus-generation" };
    expect(inspectTerminalBenchSetup(value).blockers).toContain(
      "Paid source generation is not approved"
    );
    expect(() =>
      inspectTerminalBenchSetup({
        ...value,
        source_generation: {
          ...value.source_generation,
          retain_failed_attempts: false
        }
      })
    ).toThrow();
  });

  it("distinguishes raw source qualification from prepared-memory replay", () => {
    expect(
      inspectTerminalBenchSetup({ ...setup(), mode: "corpus-qualification" })
        .blockers
    ).toContain(
      "Corpus qualification requires a retained source corpus artifact"
    );
    expect(
      inspectTerminalBenchSetup({ ...setup(), mode: "prepared-memory" })
        .blockers
    ).toContain("Prepared-memory replay requires a qualified TB4 corpus");
  });

  it("does not treat declared hashes as verified runnable artifacts", () => {
    const value = setup();
    const result = inspectTerminalBenchSetup({
      ...value,
      pins: {
        ...value.pins,
        corpus_manifest_path: "/tmp/approved-tb4.json",
        task_manifest_sha256: "a".repeat(64),
        image_attestation_sha256: "b".repeat(64),
        harbor_commit: "c".repeat(40),
        harbor_lock_sha256: "d".repeat(64),
        approved_task_and_image_pins: true
      }
    });
    expect(result.executable).toBe(false);
    expect(result.blockers).toEqual([]);
    expect(result.ready_for_runtime_preflight).toBe(true);
    expect(result.runtime_config_patch).toEqual({
      profile: "full",
      task_hardware: "cpu-only",
      dataset: {
        version: "v4.0.0",
        corpus_manifest: "/tmp/approved-tb4.json",
        corpus_sha256: "a".repeat(64)
      }
    });
    expect(result.verification_required).toContain("do not attest");
  });

  it("includes GPU tasks only after an explicit hardware-policy choice", () => {
    const cpu = inspectTerminalBenchSetup(setup());
    const all = inspectTerminalBenchSetup({ ...setup(), task_hardware: "all" });
    expect(all.hardware_scope.expected_hardware_eligible_tasks).toBe(66);
    expect(all.hardware_scope.expected_gpu_exclusions).toEqual([]);
    expect(all.hardware_scope.policy).toBe("all");
    expect(all.setup_hash).not.toBe(cpu.setup_hash);
    expect(all.executable).toBe(false);
    expect(() =>
      inspectTerminalBenchSetup({ ...setup(), task_hardware: "auto" })
    ).toThrow();
  });

  it("rejects source relabeling and invalid source budgets", () => {
    expect(() =>
      inspectTerminalBenchSetup({
        ...setup(),
        source: {
          ...TERMINAL_BENCH_4_SOURCE,
          dataset: {
            ...TERMINAL_BENCH_4_SOURCE.dataset,
            ref: "v4.0.0"
          }
        }
      })
    ).toThrow();
    expect(() =>
      inspectTerminalBenchSetup({
        ...setup(),
        source: {
          ...TERMINAL_BENCH_4_SOURCE,
          commit: "2b0442c3c583b710ca8da14c8e601b99f2f1f244"
        }
      })
    ).toThrow();
    const value = setup();
    expect(() =>
      inspectTerminalBenchSetup({
        ...value,
        source_generation: {
          ...value.source_generation,
          budget: { max_model_sessions: 1, max_cost_usd: 0 }
        }
      })
    ).toThrow();
    expect(() =>
      inspectTerminalBenchSetup({
        ...value,
        evaluation: {
          ...value.evaluation,
          model: { id: "latest", reasoning_effort: "max" }
        }
      })
    ).toThrow();
  });
});
