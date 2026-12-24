import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { hashFile, hashValue } from "../benchmark/provenance.js";
import { BEAM_COHORT, loadBeamDataset } from "./dataset.js";
import { BEAM_DATASET_VARIANTS, BEAM_ERRATA_V1 } from "./errata.js";
import { parseContainerRuntimeManifest } from "../benchmark/runtime-manifest.js";
import { containerServiceProfileSchema } from "../benchmark/container-services.js";
import { defaultQaJudge, qaJudgePolicy } from "../benchmark/qa-judge.js";

const model = z.strictObject({
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]+$/),
  reasoning: z.enum(["low", "medium", "high", "xhigh", "max"])
});
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const repositoryPath = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !path.isAbsolute(value) &&
      !value.includes("..") &&
      !value.includes("\\") &&
      value.split("/").every((part) => part.length > 0 && part !== ".")
  );
const sourceProvenance = z
  .object({
    repository_commit: z.string().regex(/^[a-f0-9]{40}$/),
    source_fingerprint: sha256,
    execution_fingerprint: sha256
  })
  .passthrough();
export const beamPreparedCompatibilitySchema = z
  .object({
    schemaVersion: z.enum([
      "koed-beam-prepared-source-compatibility-v1",
      "koed-beam-prepared-source-compatibility-v2"
    ]),
    sameCoreModelBehavior: z.literal(true).optional(),
    samePreparationBehavior: z.literal(true).optional(),
    productionSourcesUnchanged: z.literal(true).optional(),
    questionVariantChange: z
      .strictObject({
        from: z.literal("upstream"),
        to: z.literal("koed-errata-v1"),
        profileSha256: sha256
      })
      .optional(),
    original: z
      .object({
        runId: z.string().min(1),
        reportSha256: sha256,
        manifestSha256: sha256,
        setupHash: sha256
      })
      .passthrough(),
    currentSource: sourceProvenance,
    coreFiles: z
      .array(
        z
          .object({
            path: repositoryPath,
            originalSha256: sha256,
            continuationSha256: sha256
          })
          .passthrough()
          .refine((entry) => entry.originalSha256 === entry.continuationSha256)
      )
      .min(1),
    allowedControllerChanges: z.array(
      z
        .object({
          path: repositoryPath,
          beforeSha256: sha256,
          afterSha256: sha256,
          purpose: z.string().min(1)
        })
        .passthrough()
    )
  })
  .passthrough()
  .refine(
    (record) =>
      record.schemaVersion === "koed-beam-prepared-source-compatibility-v1"
        ? record.sameCoreModelBehavior === true
        : record.samePreparationBehavior === true &&
          record.productionSourcesUnchanged === true,
    "Prepared Memory compatibility must state its validated scope"
  );

const requiredUnknown = z.unknown().refine((value) => value !== undefined);
export const beamPreparedProducerReportSchema = z
  .object({
    schemaVersion: z.literal("koed-beam-pilot-report-v1"),
    runId: z.string().min(1),
    setupHash: sha256,
    setup: z
      .object({
        configuration: z
          .object({ reader: model, helper: model, lcm: model, judge: model })
          .passthrough(),
        dataset: requiredUnknown,
        runtime: requiredUnknown,
        services: requiredUnknown
      })
      .passthrough(),
    rows: z.array(
      z
        .object({
          id: z.string().regex(/^q\d{3}-(koed|full-history|no-history)$/)
        })
        .passthrough()
    )
  })
  .passthrough();

export function assertBeamPreparationBinding(
  compatibility: z.infer<typeof beamPreparedCompatibilitySchema>,
  parent: z.infer<typeof beamPreparedProducerReportSchema>,
  hashes: { reportSha256: string; manifestSha256: string }
): void {
  if (
    compatibility.original.reportSha256 !== hashes.reportSha256 ||
    compatibility.original.manifestSha256 !== hashes.manifestSha256 ||
    compatibility.original.setupHash !== parent.setupHash ||
    compatibility.original.runId !== parent.runId
  )
    throw new Error(
      "Prepared Memory compatibility is not bound to its producer"
    );
}

export const beamConfigSchema = z.strictObject({
  schema_version: z.literal(1),
  dataset_conversation: z.enum(BEAM_COHORT.conversations).default("1"),
  dataset_variant: z.enum(BEAM_DATASET_VARIANTS).default("upstream"),
  dataset_directory: z.string().min(1),
  output_directory: z.string().min(1),
  runtime_manifest: z.string().min(1),
  service_profile: z.string().min(1),
  auth_descriptor: z.string().min(1),
  auth_grant: z.string().min(1),
  reader: model,
  helper: model,
  evidence_delivery: z.enum(["progressive", "direct"]).optional(),
  lcm: model,
  judge: model.default(defaultQaJudge),
  timeout_seconds: z.number().int().min(60).max(3600).default(900),
  preparation_timeout_seconds: z
    .number()
    .int()
    .min(60)
    .max(14400)
    .default(3600),
  arms: z
    .array(z.enum(["koed", "full-history", "no-history"]))
    .min(1)
    .refine((values) => new Set(values).size === values.length)
    .default(["koed", "full-history", "no-history"]),
  question_limit: z.number().int().min(1).max(20).default(20),
  question_ids: z
    .array(z.string().regex(/^q\d{3}$/))
    .min(1)
    .refine((values) => new Set(values).size === values.length)
    .optional(),
  prepared_from: z.string().min(1).optional(),
  preparation_compatibility: z.string().min(1).optional(),
  exclude_outcomes: z
    .array(
      z.strictObject({
        id: z.string().regex(/^q\d{3}-(koed|full-history|no-history)$/),
        reason: z.string().min(1).max(1000),
        origin_manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/)
      })
    )
    .default([]),
  pricing: z
    .strictObject({
      label: z.string().min(1),
      source: z.string().min(1),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      models: z.record(
        z.string(),
        z.strictObject({
          uncached_input_usd_per_million: z.number().nonnegative(),
          cached_input_usd_per_million: z.number().nonnegative(),
          output_usd_per_million: z.number().nonnegative()
        })
      )
    })
    .optional()
});
export type BeamConfig = z.infer<typeof beamConfigSchema>;
export type BeamArm = BeamConfig["arms"][number];

export async function resolveBeamConfig(file: string) {
  const base = path.dirname(path.resolve(file));
  const config = beamConfigSchema.parse(
    JSON.parse(await readFile(file, "utf8"))
  );
  for (const key of [
    "dataset_directory",
    "output_directory",
    "runtime_manifest",
    "service_profile",
    "auth_descriptor"
  ] as const)
    config[key] = path.resolve(base, config[key]);
  const dataset = await loadBeamDataset(
    config.dataset_directory,
    config.dataset_conversation,
    config.dataset_variant
  );
  if (
    config.question_ids?.some(
      (id) => !dataset.questions.some((q) => q.id === id)
    )
  )
    throw new Error("Unknown BEAM question ID");
  if (
    new Set(config.exclude_outcomes.map((row) => row.id)).size !==
    config.exclude_outcomes.length
  )
    throw new Error("Duplicate BEAM outcome exclusion");
  if (
    Boolean(config.prepared_from) !==
      Boolean(config.preparation_compatibility) ||
    (config.exclude_outcomes.length && !config.prepared_from)
  )
    throw new Error(
      "External prepared Memory and exclusions require an explicit compatibility record"
    );
  for (const key of ["prepared_from", "preparation_compatibility"] as const)
    if (config[key]) config[key] = path.resolve(base, config[key]);
  let preparationOrigin: Record<string, unknown> | null = null;
  if (config.prepared_from && config.preparation_compatibility) {
    const compatibility = beamPreparedCompatibilitySchema.parse(
      JSON.parse(await readFile(config.preparation_compatibility, "utf8"))
    );
    const parent = beamPreparedProducerReportSchema.parse(
      JSON.parse(
        await readFile(
          path.join(config.prepared_from, "native-report.json"),
          "utf8"
        )
      )
    );
    const manifestSha = await hashFile(
      path.join(config.prepared_from, "beam-run.json")
    );
    assertBeamPreparationBinding(compatibility, parent, {
      reportSha256: await hashFile(
        path.join(config.prepared_from, "native-report.json")
      ),
      manifestSha256: manifestSha
    });
    const sourceRoot = fileURLToPath(new URL("../../../../", import.meta.url));
    if (
      !Array.isArray(compatibility.coreFiles) ||
      !compatibility.coreFiles.length
    )
      throw new Error(
        "Prepared Memory compatibility lacks production source evidence"
      );
    for (const entry of compatibility.coreFiles) {
      if (
        typeof entry.path !== "string" ||
        entry.path.includes("..") ||
        path.isAbsolute(entry.path) ||
        !/^[a-f0-9]{64}$/.test(entry.originalSha256) ||
        entry.originalSha256 !== entry.continuationSha256 ||
        (await hashFile(path.join(sourceRoot, entry.path))) !==
          entry.continuationSha256
      )
        throw new Error("Prepared Memory production source changed");
    }
    if (
      (parent.setup.configuration.evidence_delivery ?? "progressive") !==
      (config.evidence_delivery ?? "progressive")
    )
      throw new Error("Continuation evidence delivery differs from producer");
    for (const role of ["reader", "helper", "lcm", "judge"] as const)
      if (
        hashValue(parent.setup.configuration[role]) !== hashValue(config[role])
      )
        throw new Error("Continuation model settings differ from producer");
    let samePreparationDataset =
      hashValue(parent.setup.dataset) === hashValue(dataset.provenance);
    if (
      !samePreparationDataset &&
      compatibility.schemaVersion ===
        "koed-beam-prepared-source-compatibility-v2" &&
      compatibility.questionVariantChange?.profileSha256 ===
        hashValue(BEAM_ERRATA_V1) &&
      parent.setup.configuration.dataset_variant === "upstream" &&
      config.dataset_variant === "koed-errata-v1" &&
      dataset.provenance.dataset === BEAM_ERRATA_V1.dataset &&
      dataset.provenance.errata?.profileSha256 === hashValue(BEAM_ERRATA_V1)
    ) {
      const producerDataset = z
        .record(z.string(), z.unknown())
        .parse(parent.setup.dataset);
      // Questions and rubrics never enter preparation. Keep every source/import
      // binding, including the original upstream question-file hash, unchanged.
      const {
        errata: producerErrata,
        rubricItems: _producerRubrics,
        ...producerSource
      } = producerDataset;
      const {
        errata: _errata,
        rubricItems: _rubrics,
        ...currentSource
      } = dataset.provenance;
      samePreparationDataset =
        producerErrata === undefined &&
        hashValue(producerSource) === hashValue(currentSource);
    }
    if (!samePreparationDataset)
      throw new Error("Continuation dataset differs from producer");
    for (const exclusion of config.exclude_outcomes)
      if (
        exclusion.origin_manifest_sha256 !== manifestSha ||
        parent.rows.some((row) => row.id === exclusion.id)
      )
        throw new Error(
          "Exclusion cannot hide a scored outcome or unbound producer failure"
        );
    preparationOrigin = {
      directory: config.prepared_from,
      compatibility,
      compatibilitySha256: await hashFile(config.preparation_compatibility),
      parentReportSha256: compatibility.original.reportSha256
    };
  }
  const runtime = parseContainerRuntimeManifest(
    JSON.parse(await readFile(config.runtime_manifest, "utf8"))
  );
  const services = containerServiceProfileSchema.parse(
    JSON.parse(await readFile(config.service_profile, "utf8"))
  );
  if (config.prepared_from) {
    const parent = beamPreparedProducerReportSchema.parse(
      JSON.parse(
        await readFile(
          path.join(config.prepared_from, "native-report.json"),
          "utf8"
        )
      )
    );
    if (
      hashValue(parent.setup.runtime) !== hashValue(runtime) ||
      hashValue(parent.setup.services) !== hashValue(services)
    )
      throw new Error(
        "Continuation native or embedding runtime differs from producer"
      );
  }
  const measurementConfig = beamConfigSchema
    .omit({
      auth_descriptor: true,
      auth_grant: true,
      output_directory: true
    })
    .strip()
    .parse(config);
  const setup = {
    suite: "beam",
    protocol:
      config.dataset_variant === "upstream"
        ? "koed-replay-on-beam-100k-v1"
        : "koed-replay-on-beam-100k-koed-errata-v1",
    evaluationMode: "qa",
    qaJudgePolicy: qaJudgePolicy(config.judge),
    configuration: measurementConfig,
    dataset: dataset.provenance,
    inputs: {
      runtime_sha256: await hashFile(config.runtime_manifest),
      service_profile_sha256: await hashFile(config.service_profile)
    },
    runtime,
    services,
    preparationOrigin,
    instruction_condition:
      "clean-container-no-user-AGENTS.md; production Memory Answer/LCM prompts; pinned BEAM RAG reader and rubric prompts",
    concurrency: { maximum_native_model_processes: 1 },
    adaptations: [
      ...(config.dataset_variant === "upstream"
        ? []
        : [
            "Versioned local BEAM errata; corrected question, reference and rubric are a separate result track, not upstream scores"
          ]),
      "Luna subscription judge replaces the original judge model; not an official leaderboard result",
      "Conversation text is imported using explicitly synthetic Codex-format envelopes, never claimed as native capture",
      "Reader receives serialized role/content history or a Koed Memory Answer as context, using one common RAG reader prompt",
      "Preparation uses current Koed LCM/embedding settings and is charged separately from question answering"
    ],
    scope:
      "one fixed history; integration pilot, not representative quality or independent-history confidence interval"
  };
  return {
    config,
    dataset,
    runtime,
    services,
    setup,
    setupHash: hashValue(setup)
  };
}
