import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { planSelection, suiteCapabilities } from "./registry.js";
import { hashFile, hashValue, repositoryProvenance } from "./provenance.js";
import type { BenchmarkConfig, BenchmarkPlan } from "./types.js";
import { parseContainerRuntimeManifest } from "./runtime-manifest.js";
import { containerServiceProfileSchema } from "./container-services.js";
import { attachContainerExecution } from "./container-plan.js";

const positive = z.number().int().min(1).max(100_000);
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const grantPool = z
  .union([
    name,
    z.array(name).min(1).refine(unique, "Duplicate auth grant IDs")
  ])
  .transform((value) => (typeof value === "string" ? [value] : value));
export const modelProfileSchema = z.strictObject({
  harness: z.enum(["codex", "claude", "pi"]),
  model: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:-]*$/),
  reasoning: z
    .enum(["none", "low", "medium", "high", "xhigh", "max"])
    .optional()
});

export const benchmarkConfigSchema = z.strictObject({
  schema_version: z.literal(1),
  execution: z
    .discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("host-diagnostic") }),
      z.strictObject({
        kind: z.literal("docker"),
        runtime_manifest: z.string().min(1),
        auth_grants: z.strictObject({
          codex: grantPool.optional(),
          claude: grantPool.optional()
        }),
        service_profile: z.string().min(1).optional()
      })
    ])
    .optional(),
  task_hardware: z.enum(["cpu-only", "all"]).default("cpu-only"),
  subscription_quota: z
    .strictObject({
      reserve_percent: z.number().finite().min(0).max(100)
    })
    .optional(),
  output_directory: z.string().min(1),
  limits: z
    .strictObject({
      max_tasks: positive.default(2),
      max_total_model_sessions: positive.default(4),
      max_sessions_per_harness: z
        .strictObject({
          codex: positive.optional(),
          claude: positive.optional(),
          pi: positive.optional()
        })
        .optional(),
      max_estimated_cost_usd: z.number().finite().nonnegative().optional()
    })
    .default({ max_tasks: 2, max_total_model_sessions: 4 }),
  profiles: z.record(name, modelProfileSchema).default({}),
  benchmarks: z
    .array(
      z.strictObject({
        suite: name,
        mode: name.optional(),
        profiles: z
          .array(name)
          .min(1)
          .refine(unique, "Duplicate profiles")
          .optional(),
        cases: z
          .array(name)
          .min(1)
          .refine(unique, "Duplicate cases")
          .optional(),
        repeats: positive.default(1),
        estimated_cost_usd_per_job: z
          .number()
          .finite()
          .nonnegative()
          .optional(),
        config: z.string().min(1).optional(),
        auth_roles: z
          .strictObject({
            coding: name,
            helpers: name.optional(),
            coding_max_concurrent_readers: z
              .number()
              .int()
              .min(2)
              .max(4)
              .optional()
          })
          .refine(
            (roles) => roles.coding !== roles.helpers,
            "Coding and helper auth roles must use distinct grant IDs"
          )
          .optional(),
        options: z
          .record(
            name,
            z.union([
              z.string(),
              z.number().finite(),
              z.boolean(),
              z.array(z.string())
            ])
          )
          .optional()
      })
    )
    .min(1)
    .max(1000)
});

function unique(values: string[]): boolean {
  return new Set(values).size === values.length;
}

export function parseBenchmarkConfig(value: unknown): BenchmarkConfig {
  const config = benchmarkConfigSchema.parse(value);
  for (const selection of config.benchmarks) {
    if (!suiteCapabilities.some((suite) => suite.id === selection.suite)) {
      throw new Error(`Unknown suite: ${selection.suite}. Use benchmark list.`);
    }
    for (const profile of selection.profiles ?? []) {
      if (!config.profiles[profile])
        throw new Error(`Unknown profile: ${profile}`);
    }
  }
  return config;
}

export async function resolveBenchmarkPlan(
  configPath: string,
  root: string,
  overrides: Pick<BenchmarkConfig, "task_hardware"> = {}
): Promise<BenchmarkPlan> {
  const absolute = path.resolve(configPath);
  const configDirectory = path.dirname(absolute);
  const config = parseBenchmarkConfig(
    JSON.parse(await readFile(absolute, "utf8"))
  );
  if (overrides.task_hardware !== undefined)
    config.task_hardware = benchmarkConfigSchema.shape.task_hardware.parse(
      overrides.task_hardware
    );
  config.output_directory = path.resolve(
    configDirectory,
    config.output_directory
  );
  const inputs = [{ path: absolute, sha256: await hashFile(absolute) }];
  for (const entry of config.benchmarks) {
    if (entry.config) {
      entry.config = path.resolve(configDirectory, entry.config);
      inputs.push({ path: entry.config, sha256: await hashFile(entry.config) });
    }
    for (const key of [
      "input",
      "trace",
      "agents-guidance",
      "arena-report",
      "scope-attestation"
    ]) {
      const value = entry.options?.[key];
      if (typeof value === "string") {
        const file = path.resolve(configDirectory, value);
        inputs.push({ path: file, sha256: await hashFile(file) });
      }
    }
  }
  const jobs: BenchmarkPlan["jobs"] = [];
  const warnings: string[] = [];
  const consumed = new Set(inputs.map((entry) => entry.path));
  for (const [selectionIndex, selection] of config.benchmarks.entries()) {
    const resolved = await planSelection(selection, {
      root,
      configDirectory,
      profiles: config.profiles,
      taskHardware: config.task_hardware,
      executionKind: config.execution?.kind
    });
    for (const file of resolved.inputs ?? []) {
      const absoluteInput = path.resolve(file);
      if (!consumed.has(absoluteInput)) {
        inputs.push({
          path: absoluteInput,
          sha256: await hashFile(absoluteInput)
        });
        consumed.add(absoluteInput);
      }
    }
    jobs.push(
      ...resolved.jobs.map((job) => ({
        ...job,
        id: `${selectionIndex + 1}-${job.id}`,
        ...(selection.estimated_cost_usd_per_job !== undefined
          ? { estimated_cost_usd: selection.estimated_cost_usd_per_job }
          : {})
      }))
    );
    warnings.push(...resolved.warnings);
    if (jobs.length > 100_000)
      throw new Error("Expanded plan exceeds 100000 work units");
  }
  if (!jobs.length)
    throw new Error("No executable work units in the selected plan");
  for (const job of jobs) {
    if (!Number.isSafeInteger(job.model_sessions) || job.model_sessions < 0)
      throw new Error(`Invalid session reservation: ${job.id}`);
    if (job.model_sessions > config.limits.max_total_model_sessions)
      throw new Error(
        `Job ${job.id} requires ${job.model_sessions} session permits, exceeding the global limit`
      );
    const reservations =
      job.sessions_by_harness ??
      (job.profile ? { [job.profile.harness]: job.model_sessions } : {});
    for (const [harness, reserved] of Object.entries(reservations)) {
      if (!Number.isSafeInteger(reserved) || reserved < 0)
        throw new Error(`Invalid harness reservation: ${job.id}`);
      if (
        reserved >
        (config.limits.max_sessions_per_harness?.[
          harness as keyof NonNullable<
            typeof config.limits.max_sessions_per_harness
          >
        ] ?? Infinity)
      )
        throw new Error(`Job ${job.id} exceeds its harness session limit`);
    }
  }
  if (new Set(jobs.map((job) => job.id)).size !== jobs.length)
    throw new Error("Duplicate resolved work unit IDs");
  const provenance = await repositoryProvenance(root);
  if (config.execution?.kind === "docker") {
    for (let index = warnings.length - 1; index >= 0; index--)
      if (
        warnings[index]?.startsWith(
          "Claude uses the Operator's existing local subscription"
        )
      )
        warnings.splice(index, 1);
    warnings.push(
      "Container jobs use only explicit benchmark-owned auth grants and ephemeral native homes; clean-baseline evidence requires verified runtime and cleanup attestations."
    );
    config.execution.runtime_manifest = path.resolve(
      configDirectory,
      config.execution.runtime_manifest
    );
    const runtimePath = config.execution.runtime_manifest;
    const runtime = parseContainerRuntimeManifest(
      JSON.parse(await readFile(runtimePath, "utf8"))
    );
    const runtimeHash = await hashFile(runtimePath);
    inputs.push({ path: runtimePath, sha256: runtimeHash });
    if (
      runtime.source.repository_commit !== provenance.repository_commit ||
      runtime.source.repository_fingerprint !== provenance.source_fingerprint ||
      runtime.source.execution_fingerprint !== provenance.execution_fingerprint
    )
      throw new Error(
        "Container runtime source/build provenance differs from the current repository"
      );
    let serviceProfile;
    let serviceHash;
    if (config.execution.service_profile) {
      config.execution.service_profile = path.resolve(
        configDirectory,
        config.execution.service_profile
      );
      serviceProfile = containerServiceProfileSchema.parse(
        JSON.parse(await readFile(config.execution.service_profile, "utf8"))
      );
      serviceHash = await hashFile(config.execution.service_profile);
      inputs.push({
        path: config.execution.service_profile,
        sha256: serviceHash
      });
    }
    for (let index = 0; index < jobs.length; index++) {
      const job = jobs[index]!;
      const selection = config.benchmarks[Number(job.id.split("-")[0]) - 1]!;
      jobs[index] = attachContainerExecution(job, {
        runtime,
        runtimeHash,
        authGrants: config.execution.auth_grants,
        serviceProfile,
        serviceHash,
        selection,
        root,
        inputs
      });
    }
  } else if (
    jobs.some((job) => job.paid) &&
    config.execution?.kind !== "host-diagnostic"
  ) {
    throw new Error(
      "New paid plans require explicit execution: docker for clean measurements, or host-diagnostic for a clearly non-clean diagnostic plan"
    );
  }
  if (
    config.execution?.kind === "host-diagnostic" ||
    (!config.execution && jobs.some((job) => job.paid))
  )
    warnings.push(
      "Host diagnostic execution is not a clean-container benchmark baseline."
    );
  const identity = {
    schema_version: 1 as const,
    config,
    jobs,
    inputs,
    ...provenance
  };
  return {
    ...identity,
    id: hashValue(identity),
    created_at: new Date().toISOString(),
    warnings: [...new Set(warnings)]
  };
}

export function validatePlanIdentity(plan: BenchmarkPlan): void {
  const identity = {
    schema_version: plan.schema_version,
    config: plan.config,
    jobs: plan.jobs,
    inputs: plan.inputs,
    repository_commit: plan.repository_commit,
    source_fingerprint: plan.source_fingerprint,
    execution_fingerprint: plan.execution_fingerprint
  };
  if (hashValue(identity) !== plan.id)
    throw new Error("Plan identity does not match its contents");
}

export function configJsonSchema(): unknown {
  return z.toJSONSchema(benchmarkConfigSchema, { io: "input" });
}
