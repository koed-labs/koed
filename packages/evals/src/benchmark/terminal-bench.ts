import { z } from "zod";
import { deepFreeze, immutableHash } from "../experience-replay/core/hash.js";
import {
  TERMINAL_BENCH_4_DATASET_NAME,
  TERMINAL_BENCH_4_DATASET_REF,
  TERMINAL_BENCH_4_PUBLIC_REFERENCE_JOB_ID
} from "../experience-replay/core/terminal-bench-reference.js";

// Git identifies the release; the published package identifies the measured tasks.
export const TERMINAL_BENCH_4_SOURCE = {
  version: "v4.0.0",
  repository: "https://github.com/harbor-framework/terminal-bench.git",
  commit: "452bf305c6daa62fc59061d22133a7cbc7c1572e",
  dataset: {
    kind: "published_hub",
    name: TERMINAL_BENCH_4_DATASET_NAME,
    ref: TERMINAL_BENCH_4_DATASET_REF
  },
  public_reference_job_id: TERMINAL_BENCH_4_PUBLIC_REFERENCE_JOB_ID,
  release_notes: "https://www.tbench.ai/news/terminal-bench-4-0"
} as const;

export const TERMINAL_BENCH_4_RELEASE_INVENTORY = {
  path: "tasks/dataset.toml",
  task_count: 66,
  sha256: "ecd296ba053840bd4c0068e8f84e8a6fa829d184d0fd9852becdc19f4c895fcf"
} as const;

const referenceGpuTasks = [
  "terminal-bench/math-eval-grader",
  "terminal-bench/fp8-rmsnorm-gemm",
  "terminal-bench/jax-speedrun-gpu"
] as const;

export const TERMINAL_BENCH_SETUP_MODES = [
  "baseline",
  "corpus-generation",
  "corpus-qualification",
  "prepared-memory"
] as const;

const identity = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !/(?:^|[-_.])latest(?:$|[-_.])/iu.test(value), {
    message: "mutable latest identifiers are not allowed"
  });
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const model = z
  .object({
    id: identity,
    reasoning_effort: z.enum(["low", "medium", "high", "xhigh", "max"])
  })
  .strict();
const budget = z
  .object({
    max_model_sessions: z.number().int().positive(),
    max_cost_usd: z.number().finite().positive()
  })
  .strict();

export const terminalBenchSetupSchema = z
  .object({
    schema_version: z.literal("koed-terminal-bench-setup-v1"),
    task_hardware: z.enum(["cpu-only", "all"]).default("cpu-only"),
    benchmark_version: z.literal("4.0.0"),
    mode: z.enum(TERMINAL_BENCH_SETUP_MODES),
    protocol_version: z.literal("koed-terminal-bench-4-foundation-v1"),
    source: z
      .object({
        version: z.literal(TERMINAL_BENCH_4_SOURCE.version),
        repository: z.literal(TERMINAL_BENCH_4_SOURCE.repository),
        commit: z.literal(TERMINAL_BENCH_4_SOURCE.commit),
        dataset: z
          .object({
            kind: z.literal("published_hub"),
            name: z.literal(TERMINAL_BENCH_4_DATASET_NAME),
            ref: z.literal(TERMINAL_BENCH_4_DATASET_REF)
          })
          .strict(),
        public_reference_job_id: z.literal(
          TERMINAL_BENCH_4_PUBLIC_REFERENCE_JOB_ID
        ),
        release_notes: z.literal(TERMINAL_BENCH_4_SOURCE.release_notes)
      })
      .strict(),
    evaluation: z.object({ model, budget }).strict(),
    source_generation: z
      .object({
        model,
        budget,
        attempts_per_task: z.number().int().positive(),
        retain_failed_attempts: z.literal(true),
        paid_generation_approved: z.boolean()
      })
      .strict(),
    pins: z
      .object({
        corpus_manifest_path: z.string().trim().min(1).nullable(),
        task_manifest_sha256: hash.nullable(),
        image_attestation_sha256: hash.nullable(),
        harbor_commit: z
          .string()
          .regex(/^[a-f0-9]{40}$/u)
          .nullable(),
        harbor_lock_sha256: hash.nullable(),
        approved_task_and_image_pins: z.boolean(),
        source_corpus_sha256: hash.nullable(),
        qualified_corpus_sha256: hash.nullable()
      })
      .strict()
  })
  .strict();

export type TerminalBenchSetup = z.infer<typeof terminalBenchSetupSchema>;

export interface TerminalBenchSetupInspection {
  setup: Readonly<TerminalBenchSetup>;
  setup_hash: string;
  executable: false;
  ready_for_runtime_preflight: boolean;
  hardware_scope: {
    policy: TerminalBenchSetup["task_hardware"];
    reference_dataset_tasks: number;
    expected_hardware_eligible_tasks: number;
    expected_gpu_exclusions: readonly string[];
    basis: string;
  };
  runtime_config_patch: {
    profile: "full";
    task_hardware: TerminalBenchSetup["task_hardware"];
    dataset: {
      version: "v4.0.0";
      corpus_manifest: string;
      corpus_sha256: string;
    };
  } | null;
  verification_required: string;
  blockers: string[];
}

/** Offline inspection only: hashes supplied here are declarations, not attestations. */
export const inspectTerminalBenchSetup = (
  value: unknown
): TerminalBenchSetupInspection => {
  const setup = terminalBenchSetupSchema.parse(value);
  const blockers: string[] = [];
  for (const key of [
    "corpus_manifest_path",
    "task_manifest_sha256",
    "image_attestation_sha256",
    "harbor_commit",
    "harbor_lock_sha256"
  ] as const) {
    if (setup.pins[key] === null) blockers.push(`Missing approved ${key}`);
  }
  if (!setup.pins.approved_task_and_image_pins)
    blockers.push("TB4 task and image pins require Operator approval");
  if (
    setup.mode === "corpus-generation" &&
    !setup.source_generation.paid_generation_approved
  )
    blockers.push("Paid source generation is not approved");
  if (
    setup.mode === "prepared-memory" &&
    setup.pins.qualified_corpus_sha256 === null
  )
    blockers.push("Prepared-memory replay requires a qualified TB4 corpus");
  if (
    setup.mode === "corpus-qualification" &&
    setup.pins.source_corpus_sha256 === null
  )
    blockers.push(
      "Corpus qualification requires a retained source corpus artifact"
    );
  const ready = blockers.length === 0;
  return {
    setup: deepFreeze(setup),
    setup_hash: immutableHash(setup),
    executable: false,
    ready_for_runtime_preflight: ready,
    hardware_scope: {
      policy: setup.task_hardware,
      reference_dataset_tasks: 66,
      expected_hardware_eligible_tasks:
        setup.task_hardware === "cpu-only" ? 66 - referenceGpuTasks.length : 66,
      expected_gpu_exclusions:
        setup.task_hardware === "cpu-only" ? referenceGpuTasks : [],
      basis:
        "Published dataset metadata only; native preflight verifies actual agent/verifier GPU declarations, selected task identities and other runtime prerequisites. CPU-only coverage is not the complete leaderboard."
    },
    runtime_config_patch: ready
      ? {
          profile: "full",
          task_hardware: setup.task_hardware,
          dataset: {
            version: "v4.0.0",
            corpus_manifest: setup.pins.corpus_manifest_path!,
            corpus_sha256: setup.pins.task_manifest_sha256!
          }
        }
      : null,
    verification_required:
      "Run the existing Experience Replay preflight with the generated dataset config; setup declarations do not attest task, image, or corpus bytes or authorize paid execution",
    blockers
  };
};

export const createTerminalBenchSetup = (input: {
  mode: TerminalBenchSetup["mode"];
  task_hardware?: TerminalBenchSetup["task_hardware"];
  evaluation: TerminalBenchSetup["evaluation"];
  source_generation: Pick<
    TerminalBenchSetup["source_generation"],
    "model" | "budget" | "attempts_per_task"
  >;
}): TerminalBenchSetup =>
  terminalBenchSetupSchema.parse({
    schema_version: "koed-terminal-bench-setup-v1",
    task_hardware: input.task_hardware ?? "cpu-only",
    benchmark_version: "4.0.0",
    protocol_version: "koed-terminal-bench-4-foundation-v1",
    source: TERMINAL_BENCH_4_SOURCE,
    mode: input.mode,
    evaluation: input.evaluation,
    source_generation: {
      ...input.source_generation,
      retain_failed_attempts: true,
      paid_generation_approved: false
    },
    pins: {
      corpus_manifest_path: null,
      task_manifest_sha256: null,
      image_attestation_sha256: null,
      harbor_commit: null,
      harbor_lock_sha256: null,
      approved_task_and_image_pins: false,
      source_corpus_sha256: null,
      qualified_corpus_sha256: null
    }
  });
