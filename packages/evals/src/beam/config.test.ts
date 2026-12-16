import { describe, expect, it } from "vitest";
import { beamConfigSchema } from "./config.js";
import { BEAM_COHORT } from "./dataset.js";

const config = {
  schema_version: 1,
  dataset_directory: "/private/dataset",
  output_directory: "/private/results",
  runtime_manifest: "/private/runtime.json",
  service_profile: "/private/services.json",
  auth_descriptor: "/private/grants.json",
  auth_grant: "dedicated",
  reader: { model: "test-model", reasoning: "low" },
  helper: { model: "test-model", reasoning: "low" },
  lcm: { model: "test-model", reasoning: "low" },
  judge: { model: "test-model", reasoning: "low" }
};

describe("BEAM fixed conversation configuration", () => {
  it("defaults to Coding conversation 1", () => {
    expect(beamConfigSchema.parse(config).dataset_conversation).toBe("1");
    expect(beamConfigSchema.parse(config).dataset_variant).toBe("upstream");
  });

  it("requires an explicitly supported local correction version", () => {
    expect(
      beamConfigSchema.parse({ ...config, dataset_variant: "koed-errata-v1" })
        .dataset_variant
    ).toBe("koed-errata-v1");
    expect(() =>
      beamConfigSchema.parse({ ...config, dataset_variant: "latest" })
    ).toThrow();
  });

  it.each(BEAM_COHORT.conversations)(
    "records selected conversation %s",
    (conversation) => {
      expect(
        beamConfigSchema.parse({
          ...config,
          dataset_conversation: conversation
        })
      ).toMatchObject({
        dataset_conversation: conversation,
        question_limit: 20
      });
    }
  );

  it.each(["4", "100K/6", "1M/6", "../6", "01", "1/chat.json", 6, "", null])(
    "rejects unsupported selection %s",
    (conversation) => {
      expect(() =>
        beamConfigSchema.parse({
          ...config,
          dataset_conversation: conversation
        })
      ).toThrow();
    }
  );
});
