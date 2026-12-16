import { describe, expect, it } from "vitest";
import { retrievalConfigSchema } from "./retrieval-config.js";
import { LONGMEMEVAL_PINS } from "./longmemeval.js";

export const externalConfig = {
  schema_version: 1,
  benchmark: "longmemeval",
  evaluation_mode: "retrieval",
  dataset_directory: "data",
  output_directory: "results",
  backend: {
    type: "rankings-file",
    file: "rankings.jsonl",
    sha256: "a".repeat(64),
    format: "mempalace",
    granularity: "session",
    producer: {
      system: "synthetic",
      source_commit: "a".repeat(40),
      dataset_sha256: LONGMEMEVAL_PINS.datasetSha256,
      mode: "session"
    }
  }
};
describe("retrieval configuration", () => {
  it("has a standalone external schema without runtime or models", () => {
    expect(retrievalConfigSchema.parse(externalConfig).ks).toEqual([5, 10]);
  });
  it("requires explicit compatible provenance and bounded unique cutoffs", () => {
    for (const ks of [[5, 5], [51], []])
      expect(() =>
        retrievalConfigSchema.parse({ ...externalConfig, ks })
      ).toThrow();
    expect(() =>
      retrievalConfigSchema.parse({
        ...externalConfig,
        backend: {
          ...externalConfig.backend,
          producer: {
            ...externalConfig.backend.producer,
            dataset_sha256: "b".repeat(64)
          }
        }
      })
    ).toThrow();
    expect(() =>
      retrievalConfigSchema.parse({
        ...externalConfig,
        backend: { ...externalConfig.backend, granularity: "turn" }
      })
    ).toThrow();
  });
});
