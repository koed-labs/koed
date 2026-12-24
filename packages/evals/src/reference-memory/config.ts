import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { hashFile } from "../benchmark/provenance.js";
import { parseContainerRuntimeManifest } from "../benchmark/runtime-manifest.js";
import { containerServiceProfileSchema } from "../benchmark/container-services.js";
import { loadReferenceDataset } from "./dataset.js";
import { defaultQaJudge, qaJudgePolicy } from "../benchmark/qa-judge.js";
import { attributedChronologyPolicy } from "../curated-comparison/reference-intake.js";

const profile = z.strictObject({
  model: z.literal("gpt-6-luna"),
  reasoning: z.enum(["low", "medium", "high", "xhigh", "max"])
});
function isFrozenCuratedComparison(config: {
  benchmark: string;
  arms: readonly string[];
  cohort_manifest_sha256?: string;
  curated_replay?: {
    treatment?: string;
    proposer_policy?: string;
    frozen_proposals?: string;
  };
  reader: { reasoning: string };
  judge: { reasoning: string };
}): boolean {
  return (
    config.benchmark === "longmemeval" &&
    config.arms.length === 1 &&
    (config.arms[0] === "koed-curated-only" ||
      (config.arms[0] === "koed" &&
        !!config.curated_replay?.frozen_proposals)) &&
    config.cohort_manifest_sha256 !== undefined &&
    config.curated_replay?.treatment === "proposal-only" &&
    (config.curated_replay.proposer_policy === "proposal-only" ||
      config.curated_replay.proposer_policy === attributedChronologyPolicy) &&
    config.reader.reasoning === "high" &&
    config.judge.reasoning === "high"
  );
}

export const referenceConfigSchema = z
  .strictObject({
    schema_version: z.literal(1),
    benchmark: z.enum(["longmemeval", "memoryagentbench", "curated-rapid"]),
    rapid_panel: z
      .enum(["development", "heldout", "attributed-chronology"])
      .optional(),
    evaluation_mode: z.literal("qa").default("qa"),
    dataset_directory: z.string().min(1),
    cohort_manifest_sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    output_directory: z.string().min(1),
    runtime_manifest: z.string().min(1),
    service_profile: z.string().min(1),
    auth_descriptor: z.string().min(1),
    auth_grant: z.string().min(1),
    reader: profile,
    helper: profile,
    evidence_delivery: z.enum(["progressive", "direct"]).optional(),
    lcm: profile,
    judge: profile.default(defaultQaJudge),
    arms: z
      .array(
        z.enum(["koed", "koed-curated-only", "full-history", "no-history"])
      )
      .min(1)
      .refine((values) => new Set(values).size === values.length)
      .default(["koed", "full-history", "no-history"]),
    recall_snapshot: z
      .strictObject({
        directory: z.string().min(1),
        manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/),
        enriched: z
          .strictObject({
            directory: z.string().min(1),
            manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/),
            state_sha256: z.string().regex(/^[a-f0-9]{64}$/),
            dump_sha256: z.string().regex(/^[a-f0-9]{64}$/)
          })
          .optional()
      })
      .optional(),
    curated_replay: z
      .strictObject({
        proposer: profile,
        reviewer: profile,
        treatment: z
          .enum(["current", "proposal-only", "evidence-focused"])
          .optional(),
        proposer_policy: z
          .enum(["reviewed", "proposal-only", attributedChronologyPolicy])
          .optional(),
        writer_instructions: z
          .string()
          .min(1)
          .refine((text) => !!text.trim())
          .optional(),
        frozen_proposals: z.string().min(1).optional(),
        prepared_qa: z
          .record(
            z.string().min(1),
            z.strictObject({
              directory: z.string().min(1),
              manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/)
            })
          )
          .optional()
      })
      .optional(),
    timeout_seconds: z.number().int().min(60).max(3600).default(900),
    preparation_timeout_seconds: z
      .number()
      .int()
      .min(60)
      .max(14400)
      .default(14400),
    max_prompt_tokens: z.number().int().positive().default(128000),
    question_ids: z
      .array(z.string().min(1))
      .min(1)
      .refine((values) => new Set(values).size === values.length)
      .optional(),
    tokenizer: z.strictObject({
      python: z.string().min(1),
      cache_directory: z.string().min(1),
      encoding: z.literal("o200k_base")
    }),
    pricing: z.record(z.string(), z.unknown()).optional()
  })
  .refine(
    (config) =>
      config.curated_replay?.writer_instructions === undefined ||
      (isFrozenCuratedComparison(config) &&
        config.curated_replay.proposer_policy === attributedChronologyPolicy),
    "Custom writer instructions require the frozen attributed LongMemEval comparison"
  )
  .refine(
    (config) =>
      !config.arms.includes("koed-curated-only") ||
      ((config.arms.includes("koed") || config.benchmark === "curated-rapid") &&
        config.curated_replay !== undefined) ||
      isFrozenCuratedComparison(config),
    "Curated-only requires pinned replay profiles and a paired Koed arm, rapid panel, or frozen LongMemEval proposal-only cohort"
  )
  .refine(
    (config) =>
      config.benchmark === "curated-rapid"
        ? config.rapid_panel !== undefined &&
          config.arms.length === 1 &&
          config.arms[0] === "koed-curated-only" &&
          config.curated_replay !== undefined &&
          (config.curated_replay.proposer_policy !==
            attributedChronologyPolicy ||
            config.curated_replay.treatment === "proposal-only") &&
          (config.rapid_panel !== "attributed-chronology" ||
            config.curated_replay.proposer_policy ===
              attributedChronologyPolicy) &&
          config.curated_replay.prepared_qa === undefined &&
          config.cohort_manifest_sha256 === undefined &&
          config.reader.reasoning === "high" &&
          config.judge.reasoning === "high"
        : config.rapid_panel === undefined &&
          (!config.curated_replay?.frozen_proposals ||
            (config.arms[0] === "koed" &&
              config.question_ids?.length === 1 &&
              isFrozenCuratedComparison(config))) &&
          (isFrozenCuratedComparison(config) ||
            (config.curated_replay?.treatment === undefined &&
              config.curated_replay?.proposer_policy === undefined)),
    "Curated treatment settings require an isolated rapid panel or frozen LongMemEval proposal-only cohort with Luna 6 High QA profiles"
  )
  .refine(
    (config) =>
      !config.recall_snapshot ||
      (config.benchmark === "longmemeval" &&
        config.question_ids?.length === 1 &&
        config.arms.length === 1 &&
        config.arms[0] === "koed" &&
        !config.curated_replay),
    "Snapshot Recall requires one LongMemEval question and the Koed arm only"
  );
export type ReferenceConfig = z.infer<typeof referenceConfigSchema>;

export async function resolveReferenceRuntimeConfig(file: string) {
  const configFile = await realpath(path.resolve(file));
  const config = referenceConfigSchema.parse(
    JSON.parse(await readFile(configFile, "utf8"))
  );
  const directory = path.dirname(configFile);
  for (const entry of [
    config.recall_snapshot,
    config.recall_snapshot?.enriched
  ])
    if (entry) entry.directory = path.resolve(directory, entry.directory);
  for (const key of [
    "dataset_directory",
    "output_directory",
    "runtime_manifest",
    "service_profile",
    "auth_descriptor"
  ] as const)
    config[key] = path.resolve(directory, config[key]);
  for (const producer of Object.values(
    config.curated_replay?.prepared_qa ?? {}
  ))
    producer.directory = path.resolve(directory, producer.directory);
  if (config.curated_replay?.frozen_proposals)
    config.curated_replay.frozen_proposals = path.resolve(
      directory,
      config.curated_replay.frozen_proposals
    );
  config.tokenizer.python = path.resolve(directory, config.tokenizer.python);
  config.tokenizer.cache_directory = path.resolve(
    directory,
    config.tokenizer.cache_directory
  );
  const runtime = parseContainerRuntimeManifest(
    JSON.parse(await readFile(config.runtime_manifest, "utf8"))
  );
  const services = containerServiceProfileSchema.parse(
    JSON.parse(await readFile(config.service_profile, "utf8"))
  );
  return { configFile, config, runtime, services };
}

export async function resolveReferenceConfig(file: string) {
  const { configFile, config, runtime, services } =
    await resolveReferenceRuntimeConfig(file);
  const original =
    config.benchmark === "curated-rapid"
      ? (
          await import("../curated-comparison/rapid-dataset.js")
        ).loadRapidDataset(config.rapid_panel!)
      : await loadReferenceDataset(config.benchmark, config.dataset_directory, {
          cohortManifestSha256: config.cohort_manifest_sha256
        });
  if (
    config.question_ids?.some(
      (id) => !original.questions.some((question) => question.id === id)
    )
  )
    throw new Error("Selected reference question is outside the fixed pilot");
  const questions = original.questions.filter(
    (question) =>
      !config.question_ids || config.question_ids.includes(question.id)
  );
  const historyIds = new Set(questions.map((question) => question.historyId));
  const dataset = {
    ...original,
    histories: original.histories.filter((history) =>
      historyIds.has(history.id)
    ),
    questions,
    setup: {
      ...original.setup,
      selectedQuestionIds: questions.map((question) => question.id),
      ...(config.cohort_manifest_sha256
        ? { cohortQuestionCount: original.questions.length }
        : { fixedPilotQuestionCount: original.questions.length })
    }
  };
  const setup = {
    suite: config.benchmark,
    protocol: "koed-reference-memory-pilot-v1",
    evaluationMode: config.evaluation_mode,
    qaJudgePolicy: qaJudgePolicy(config.judge),
    configuration: config,
    dataset: dataset.setup,
    runtime,
    services,
    inputs: {
      configSha256: await hashFile(configFile),
      runtimeSha256: await hashFile(config.runtime_manifest),
      servicesSha256: await hashFile(config.service_profile),
      ...(config.curated_replay?.frozen_proposals && {
        frozenProposalsSha256: await hashFile(
          config.curated_replay.frozen_proposals
        )
      })
    },
    instructionCondition:
      "clean-container-no-user-guidance; unchanged production Memory Answer and LCM prompts; declared reference reader and scorer adaptations",
    concurrency: { maximumNativeModelProcesses: 1 },
    tokenAdmission:
      "Exact named-encoding text counts; Luna encoding mapping and complete-request overhead unknown. Provider usage is retained separately. No character estimates or silent truncation.",
    scope: config.cohort_manifest_sha256
      ? "Explicit frozen cohort, not a full benchmark or official leaderboard score"
      : "Predetermined pilot, not a full benchmark or official leaderboard score"
  };
  return { config, dataset, runtime, services, setup };
}
export type ResolvedReferenceConfig = Awaited<
  ReturnType<typeof resolveReferenceConfig>
>;
