import { describe, expect, it } from "vitest";
import {
  assertBeamPreparationBinding,
  beamConfigSchema,
  beamPreparedCompatibilitySchema,
  beamPreparedProducerReportSchema
} from "./config.js";
import { beamNativeUsage, beamReaderPrompt } from "./cli.js";

const config = {
  schema_version: 1,
  dataset_directory: "/private/dataset",
  output_directory: "/private/results",
  runtime_manifest: "/private/runtime.json",
  service_profile: "/private/services.json",
  auth_descriptor: "/private/grants.json",
  auth_grant: "benchmark-codex",
  ...Object.fromEntries(
    ["reader", "helper", "lcm", "judge"].map((role) => [
      role,
      { model: "test-model", reasoning: "high" }
    ])
  )
};

const compatibilityFixture = () => ({
  schemaVersion: "koed-beam-prepared-source-compatibility-v1",
  sameCoreModelBehavior: true,
  original: {
    runId: "original",
    reportSha256: "a".repeat(64),
    manifestSha256: "b".repeat(64),
    setupHash: "c".repeat(64)
  },
  currentSource: {
    repository_commit: "d".repeat(40),
    source_fingerprint: "e".repeat(64),
    execution_fingerprint: "f".repeat(64)
  },
  coreFiles: [
    {
      path: "packages/core/src/index.ts",
      originalSha256: "a".repeat(64),
      continuationSha256: "a".repeat(64)
    }
  ],
  allowedControllerChanges: [
    {
      path: "packages/evals/src/beam/config.ts",
      beforeSha256: "a".repeat(64),
      afterSha256: "b".repeat(64),
      purpose: "Prepared-state admission"
    }
  ],
  observationOnlyChange: { description: "Preserve diagnostics" }
});
const producerFixture = () => ({
  schemaVersion: "koed-beam-pilot-report-v1",
  runId: "original",
  setupHash: "c".repeat(64),
  setup: {
    configuration: {
      reader: { model: "test-model", reasoning: "high" },
      helper: { model: "test-model", reasoning: "high" },
      lcm: { model: "test-model", reasoning: "high" },
      judge: { model: "test-model", reasoning: "high" }
    },
    dataset: { historySha256: "a".repeat(64) },
    runtime: { version: 1 },
    services: { embedding: "recorded" }
  },
  rows: [{ id: "q001-koed", score: 0.5 }]
});

describe("BEAM prepared-source records", () => {
  it("admits preparation-only reuse without claiming unchanged recall behavior", () => {
    const fixture = compatibilityFixture();
    const rest = { ...fixture, sameCoreModelBehavior: undefined };
    const parsed = beamPreparedCompatibilitySchema.parse({
      ...rest,
      schemaVersion: "koed-beam-prepared-source-compatibility-v2",
      samePreparationBehavior: true,
      productionSourcesUnchanged: true,
      memoryAnswerAdapterChanged: true,
      scopePreparationOnly: true
    });
    expect(parsed.samePreparationBehavior).toBe(true);
    expect(parsed.scopePreparationOnly).toBe(true);
    expect(() =>
      beamPreparedCompatibilitySchema.parse({
        ...rest,
        schemaVersion: "koed-beam-prepared-source-compatibility-v2"
      })
    ).toThrow();
  });
  it("parses producer records and retains compatibility evidence beyond the admission fields", () => {
    const compatibility = beamPreparedCompatibilitySchema.parse(
      compatibilityFixture()
    );
    expect(compatibility.observationOnlyChange).toEqual({
      description: "Preserve diagnostics"
    });
    const parent = beamPreparedProducerReportSchema.parse(producerFixture());
    expect(parent.rows[0]?.id).toBe("q001-koed");
    expect(() =>
      assertBeamPreparationBinding(compatibility, parent, {
        reportSha256: "a".repeat(64),
        manifestSha256: "b".repeat(64)
      })
    ).not.toThrow();
  });

  it("requires exact producer run, setup, report and manifest bindings", () => {
    const parent = beamPreparedProducerReportSchema.parse(producerFixture());
    for (const [key, value] of Object.entries({
      runId: "another-run",
      setupHash: "d".repeat(64),
      reportSha256: "e".repeat(64),
      manifestSha256: "f".repeat(64)
    })) {
      const fixture = compatibilityFixture();
      const compatibility = beamPreparedCompatibilitySchema.parse({
        ...fixture,
        original: { ...fixture.original, [key]: value }
      });
      expect(() =>
        assertBeamPreparationBinding(compatibility, parent, {
          reportSha256: "a".repeat(64),
          manifestSha256: "b".repeat(64)
        })
      ).toThrow(/bound to its producer/);
    }
  });

  it("requires safe repository paths and equal, well-formed production hashes", () => {
    for (const file of [
      "../outside.ts",
      "/absolute.ts",
      "packages/../outside.ts",
      "packages\\outside.ts",
      "packages//file.ts",
      "./file.ts"
    ]) {
      const fixture = compatibilityFixture();
      expect(() =>
        beamPreparedCompatibilitySchema.parse({
          ...fixture,
          coreFiles: [{ ...fixture.coreFiles[0], path: file }]
        })
      ).toThrow();
    }
    for (const coreFiles of [
      [],
      [
        {
          path: "packages/core/src/index.ts",
          originalSha256: "not-a-hash",
          continuationSha256: "not-a-hash"
        }
      ],
      [
        {
          path: "packages/core/src/index.ts",
          originalSha256: "a".repeat(64),
          continuationSha256: "b".repeat(64)
        }
      ]
    ]) {
      expect(() =>
        beamPreparedCompatibilitySchema.parse({
          ...compatibilityFixture(),
          coreFiles
        })
      ).toThrow();
    }
  });

  it("requires the producer measurement inputs and typed model profiles", () => {
    const fixture = producerFixture();
    expect(() =>
      beamPreparedProducerReportSchema.parse({
        ...fixture,
        setup: { ...fixture.setup, runtime: undefined }
      })
    ).toThrow();
    expect(() =>
      beamPreparedProducerReportSchema.parse({
        ...fixture,
        setup: {
          ...fixture.setup,
          configuration: {
            ...fixture.setup.configuration,
            reader: { model: "luna", reasoning: "automatic" }
          }
        }
      })
    ).toThrow();
  });
});

describe("BEAM pilot configuration", () => {
  it("defaults to the complete fixed pilot with each arm once", () => {
    const parsed = beamConfigSchema.parse(config);
    expect(parsed.question_limit).toBe(20);
    expect(parsed.arms).toEqual(["koed", "full-history", "no-history"]);
  });
  it("rejects ambiguous duplicate arms and unsupported effort", () => {
    expect(() =>
      beamConfigSchema.parse({ ...config, arms: ["koed", "koed"] })
    ).toThrow();
    expect(() =>
      beamConfigSchema.parse({
        ...config,
        reader: { model: "test-model", reasoning: "automatic" }
      })
    ).toThrow();
  });
  it("records explicit continuation cases and failure provenance", () => {
    const parsed = beamConfigSchema.parse({
      ...config,
      question_ids: ["q009", "q010"],
      prepared_from: "/private/prior-run",
      preparation_compatibility: "/private/compatibility.json",
      exclude_outcomes: [
        {
          id: "q009-koed",
          reason:
            "Original worker failed; retain original failure rather than retry it",
          origin_manifest_sha256: "a".repeat(64)
        }
      ]
    });
    expect(parsed.question_ids).toEqual(["q009", "q010"]);
    expect(parsed.exclude_outcomes[0]?.origin_manifest_sha256).toBe(
      "a".repeat(64)
    );
  });
  it("uses one reader contract for all context delivery methods", () => {
    expect(beamReaderPrompt("source", "query")).toContain(
      "CONTEXT:\nsource\n\nQUESTION:\nquery"
    );
    expect(beamReaderPrompt("", "query")).toContain(
      "Do NOT use your internal knowledge"
    );
  });
  it("keeps unreported native usage unknown instead of estimating", () => {
    expect(beamNativeUsage(undefined)).toEqual({
      input: null,
      cached: null,
      output: null,
      reasoning: null
    });
    expect(
      beamNativeUsage({
        total: { inputTokens: 20, cachedInputTokens: 5, outputTokens: 3 }
      })
    ).toEqual({ input: 20, cached: 5, output: 3, reasoning: null });
  });
});
