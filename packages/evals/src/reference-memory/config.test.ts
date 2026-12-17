import { describe, expect, it } from "vitest";
import { referenceConfigSchema } from "./config.js";

const profile = { model: "gpt-6-luna", reasoning: "high" };
const configuration = {
  schema_version: 1,
  benchmark: "longmemeval",
  dataset_directory: "external-data",
  output_directory: "external-results",
  runtime_manifest: "runtime.json",
  service_profile: "services.json",
  auth_descriptor: "grants.json",
  auth_grant: "benchmark-only",
  reader: profile,
  helper: profile,
  lcm: { ...profile, reasoning: "medium" },
  judge: { ...profile, reasoning: "medium" },
  tokenizer: {
    python: "/usr/bin/python3",
    cache_directory: "tokenizer-cache",
    encoding: "o200k_base"
  }
};

describe("reference benchmark configuration", () => {
  it("selects all three controlled arms with explicit Luna roles", () => {
    const parsed = referenceConfigSchema.parse(configuration);
    expect(parsed.arms).toEqual(["koed", "full-history", "no-history"]);
    expect(parsed.timeout_seconds).toBe(900);
    expect(parsed.preparation_timeout_seconds).toBe(14400);
    expect(parsed.max_prompt_tokens).toBe(128000);
    expect(parsed.evaluation_mode).toBe("qa");
  });

  it("defaults new QA judges to Luna high without changing explicit historical profiles", () => {
    expect(
      referenceConfigSchema.parse({ ...configuration, judge: undefined }).judge
    ).toEqual(profile);
    expect(referenceConfigSchema.parse(configuration).judge.reasoning).toBe(
      "medium"
    );
  });

  it("requires Luna for every model role", () => {
    for (const role of ["reader", "helper", "lcm", "judge"]) {
      expect(
        referenceConfigSchema.safeParse({
          ...configuration,
          [role]: { ...profile, model: "different-model" }
        }).success
      ).toBe(false);
    }
  });

  it("binds an optional expanded cohort to an explicit SHA-256", () => {
    expect(
      referenceConfigSchema.parse({
        ...configuration,
        cohort_manifest_sha256: "a".repeat(64)
      }).cohort_manifest_sha256
    ).toBe("a".repeat(64));
    expect(
      referenceConfigSchema.safeParse({
        ...configuration,
        cohort_manifest_sha256: "unbound"
      }).success
    ).toBe(false);
  });

  it("admits supported suites with distinct declared arms", () => {
    expect(
      referenceConfigSchema.safeParse({
        ...configuration,
        benchmark: "memoryagentbench"
      }).success
    ).toBe(true);
    expect(
      referenceConfigSchema.safeParse({
        ...configuration,
        benchmark: "other-suite"
      }).success
    ).toBe(false);
    expect(
      referenceConfigSchema.safeParse({
        ...configuration,
        arms: ["koed", "koed"]
      }).success
    ).toBe(false);
  });

  it("uses only Curated Recall and the fixed QA profiles in the rapid suite", () => {
    const rapid = {
      ...configuration,
      benchmark: "curated-rapid",
      rapid_panel: "development",
      reader: profile,
      judge: profile,
      arms: ["koed-curated-only"],
      curated_replay: {
        proposer: profile,
        reviewer: { ...profile, reasoning: "low" },
        treatment: "proposal-only",
        proposer_policy: "proposal-only"
      }
    };
    expect(referenceConfigSchema.parse(rapid).arms).toEqual([
      "koed-curated-only"
    ]);
    expect(
      referenceConfigSchema.safeParse({
        ...rapid,
        arms: ["koed", "koed-curated-only"]
      }).success
    ).toBe(false);
    expect(
      referenceConfigSchema.safeParse({
        ...rapid,
        reader: { ...profile, reasoning: "low" }
      }).success
    ).toBe(false);
  });

  it("pins standalone LongMemEval Curated Recall to a frozen cohort and explicit proposal-only intake", () => {
    const frozen = {
      ...configuration,
      benchmark: "longmemeval",
      cohort_manifest_sha256: "b".repeat(64),
      reader: profile,
      judge: profile,
      arms: ["koed-curated-only"],
      curated_replay: {
        proposer: profile,
        reviewer: profile,
        treatment: "proposal-only",
        proposer_policy: "proposal-only"
      }
    };
    expect(referenceConfigSchema.parse(frozen).arms).toEqual([
      "koed-curated-only"
    ]);
    for (const input of [
      { ...frozen, cohort_manifest_sha256: undefined },
      { ...frozen, judge: { ...profile, reasoning: "low" } },
      {
        ...frozen,
        curated_replay: {
          ...frozen.curated_replay,
          proposer_policy: "reviewed"
        }
      }
    ]) {
      expect(referenceConfigSchema.safeParse(input).success).toBe(false);
    }
  });
});
