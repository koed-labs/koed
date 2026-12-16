import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { hashFile } from "../benchmark/provenance.js";
import { parseContainerRuntimeManifest } from "../benchmark/runtime-manifest.js";
import { containerServiceProfileSchema } from "../benchmark/container-services.js";
import {
  loadPinnedLongMemEvalPilot,
  loadFrozenLongMemEvalCohort,
  LONGMEMEVAL_PINS
} from "./longmemeval.js";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const retrievalConfigSchema = z.strictObject({
  schema_version: z.literal(1),
  benchmark: z.literal("longmemeval"),
  evaluation_mode: z.literal("retrieval").default("retrieval"),
  dataset_directory: z.string().min(1),
  cohort_manifest_sha256: sha256.optional(),
  output_directory: z.string().min(1),
  question_ids: z
    .array(z.string().min(1))
    .min(1)
    .refine((v) => new Set(v).size === v.length)
    .optional(),
  ks: z
    .array(z.number().int().min(1).max(50))
    .min(1)
    .refine((v) => new Set(v).size === v.length)
    .default([5, 10]),
  backend: z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("rankings-file"),
      file: z.string().min(1),
      sha256,
      format: z.enum(["mempalace", "upstream"]),
      granularity: z.literal("session"),
      producer: z.strictObject({
        system: z.string().min(1),
        source_commit: z.string().regex(/^[a-f0-9]{40}$/),
        dataset_sha256: z.literal(LONGMEMEVAL_PINS.datasetSha256),
        mode: z.string().min(1)
      })
    }),
    z.strictObject({
      type: z.literal("koed-api"),
      runtime_manifest: z.string().min(1),
      service_profile: z.string().min(1),
      auth_descriptor: z.string().min(1),
      auth_grant: z.string().min(1),
      prepared_qa_run: z.string().min(1).optional(),
      lcm: z.strictObject({
        model: z.literal("gpt-6-luna"),
        reasoning: z
          .enum(["low", "medium", "high", "xhigh", "max"])
          .default("medium")
      }),
      preparation_timeout_seconds: z
        .number()
        .int()
        .min(60)
        .max(14400)
        .default(14400)
    })
  ])
});
export type LongMemEvalRetrievalConfig = z.infer<typeof retrievalConfigSchema>;
export async function assertPrivateRetrievalFile(file: string) {
  const resolved = await realpath(path.resolve(file));
  for (
    let current = path.dirname(resolved);
    ;
    current = path.dirname(current)
  ) {
    try {
      await realpath(path.join(current, ".git"));
      throw new Error("Keep retrieval inputs outside Git checkouts");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (path.dirname(current) === current) break;
  }
  return resolved;
}
export async function resolveLongMemEvalRetrievalConfig(
  file: string,
  overrides: { loadPilot?: typeof loadPinnedLongMemEvalPilot } = {}
) {
  const configFile = await assertPrivateRetrievalFile(file);
  const config = retrievalConfigSchema.parse(
    JSON.parse(await readFile(configFile, "utf8"))
  );
  const directory = path.dirname(configFile);
  config.dataset_directory = path.resolve(directory, config.dataset_directory);
  config.output_directory = path.resolve(directory, config.output_directory);
  const datasetFile = path.join(
    config.dataset_directory,
    "dataset/longmemeval_s_cleaned.json"
  );
  const pilot = config.cohort_manifest_sha256
    ? await loadFrozenLongMemEvalCohort(
        config.dataset_directory,
        datasetFile,
        config.cohort_manifest_sha256
      )
    : await (overrides.loadPilot ?? loadPinnedLongMemEvalPilot)(
        config.dataset_directory,
        datasetFile
      );
  if (
    config.question_ids?.some(
      (id) => !pilot.sources.some((source) => source.item_id === id)
    )
  )
    throw new Error(
      "Selected retrieval question is outside the frozen selection"
    );
  const sources = pilot.sources.filter(
    (source) =>
      !config.question_ids || config.question_ids.includes(source.item_id)
  );
  const labels = pilot.labels.filter((label) =>
    sources.some((source) => source.item_id === label.itemId)
  );
  if (
    new Set(labels.map((label) => label.question_id)).size !== labels.length ||
    labels.length !== sources.length ||
    sources.some(
      (source) =>
        labels.filter((label) => label.itemId === source.item_id).length !== 1
    )
  )
    throw new Error("Retrieval evaluator identity mismatch");
  const inputs: Record<string, string> = {
    configSha256: await hashFile(configFile)
  };
  let runtime: ReturnType<typeof parseContainerRuntimeManifest> | undefined;
  let services: z.infer<typeof containerServiceProfileSchema> | undefined;
  if (config.backend.type === "rankings-file") {
    config.backend.file = await assertPrivateRetrievalFile(
      path.resolve(directory, config.backend.file)
    );
    inputs.rankingsSha256 = await hashFile(config.backend.file);
    if (inputs.rankingsSha256 !== config.backend.sha256)
      throw new Error("Rankings file SHA-256 mismatch");
  } else {
    if (config.backend.prepared_qa_run)
      config.backend.prepared_qa_run = path.resolve(
        directory,
        config.backend.prepared_qa_run
      );
    for (const key of [
      "runtime_manifest",
      "service_profile",
      "auth_descriptor"
    ] as const)
      config.backend[key] = path.resolve(directory, config.backend[key]);
    runtime = parseContainerRuntimeManifest(
      JSON.parse(await readFile(config.backend.runtime_manifest, "utf8"))
    );
    services = containerServiceProfileSchema.parse(
      JSON.parse(await readFile(config.backend.service_profile, "utf8"))
    );
    inputs.runtimeSha256 = await hashFile(config.backend.runtime_manifest);
    inputs.servicesSha256 = await hashFile(config.backend.service_profile);
  }
  return {
    config,
    sources,
    labels,
    runtime,
    services,
    setup: {
      protocol: "koed-longmemeval-retrieval-pilot-v1",
      configuration: config,
      inputs,
      pins: pilot.pins,
      selectedQuestionIds: sources.map((source) => source.item_id),
      ...(config.cohort_manifest_sha256
        ? { cohortQuestionCount: pilot.sources.length }
        : { fixedPilotQuestionCount: pilot.sources.length }),
      provenanceVerification:
        "Artifact hash verified; external producer declarations are not independently verified",
      scope: config.cohort_manifest_sha256
        ? "Explicit frozen cohort; abstentions retained but excluded; no reader or judge; not an official leaderboard score"
        : "Fixed pilot only; abstentions retained but excluded; no reader or judge; not an official leaderboard score",
      retrievalUnit:
        "External session rankings or bounded 50 raw Memory Event chunks aggregated by first occurrence of original session; not equivalent full-session retrieval",
      tokenAccounting:
        "Returned UTF-8 text bytes measured for native hits; tokens unknown",
      queryAdaptation:
        "Question text only; dates retained in pinned evaluator sources but not prepended to retrieval queries",
      resumePolicy:
        "Every selected outcome is durable, including not-observed outcomes after interruption. Resume never automatically queries or retries recorded outcomes; a separate explicit run is required."
    }
  };
}
export type ResolvedLongMemEvalRetrievalConfig = Awaited<
  ReturnType<typeof resolveLongMemEvalRetrievalConfig>
>;
