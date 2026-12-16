import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashFile, hashValue } from "../benchmark/provenance.js";
import { runtimeFixture } from "../benchmark/runtime-manifest.test-fixtures.js";
import { createContainerServiceProfile } from "../benchmark/container-services.js";
import { resolveBeamConfig } from "./config.js";
import { BEAM_PIN, loadBeamDataset, type BeamDataset } from "./dataset.js";
import { BEAM_ERRATA_V1 } from "./errata.js";

vi.mock("./dataset.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./dataset.js")>()),
  loadBeamDataset: vi.fn()
}));

const directories: string[] = [];
afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "koed-beam-variant-"));
  directories.push(directory);
  const model = { model: "test-model", reasoning: "high" };
  const config = {
    schema_version: 1,
    dataset_directory: path.join(directory, "dataset"),
    output_directory: path.join(directory, "results"),
    runtime_manifest: path.join(directory, "runtime.json"),
    service_profile: path.join(directory, "services.json"),
    auth_descriptor: path.join(directory, "grants.json"),
    auth_grant: "dedicated",
    reader: model,
    helper: model,
    lcm: model,
    judge: model
  };
  await writeFile(config.runtime_manifest, JSON.stringify(runtimeFixture()));
  await writeFile(
    config.service_profile,
    JSON.stringify(
      createContainerServiceProfile({
        embeddingImage: {
          reference: `sha256:${"a".repeat(64)}`,
          id: `sha256:${"a".repeat(64)}`
        },
        modelPath: "/models/embedding.gguf"
      })
    )
  );
  const file = path.join(directory, "config.json");
  await writeFile(file, JSON.stringify(config));
  const dataset: BeamDataset = {
    history: [],
    questions: [],
    provenance: {
      ...BEAM_PIN,
      directory: config.dataset_directory,
      batches: 3,
      turns: 78,
      messages: 188,
      questions: 20,
      rubricItems: 53
    }
  };
  // Dataset transformation and byte verification have dedicated tests; isolate config binding here.
  vi.mocked(loadBeamDataset).mockImplementation(
    async (_directory, _conversation, variant) =>
      variant === "koed-errata-v1"
        ? {
            ...dataset,
            provenance: {
              ...dataset.provenance,
              errata: {
                variant,
                profileSha256: hashValue(BEAM_ERRATA_V1),
                effectiveQuestionsSha256: "c".repeat(64),
                applied: [
                  {
                    questionId: "q019",
                    originalQuestionSha256: "d".repeat(64),
                    correctedQuestionSha256: "e".repeat(64)
                  }
                ]
              }
            }
          }
        : dataset
  );
  return { directory, config, file, dataset };
}

async function preparedFixture(version: "v1" | "v2") {
  const f = await fixture();
  const upstream = await resolveBeamConfig(f.file);
  const prepared = path.join(f.directory, "prepared");
  await mkdir(prepared);
  const report = path.join(prepared, "native-report.json");
  const manifest = path.join(prepared, "beam-run.json");
  await writeFile(
    report,
    JSON.stringify({
      schemaVersion: "koed-beam-pilot-report-v1",
      runId: "upstream-producer",
      setupHash: upstream.setupHash,
      setup: upstream.setup,
      rows: []
    })
  );
  await writeFile(manifest, JSON.stringify({ runId: "upstream-producer" }));
  const corePath = "packages/evals/package.json";
  const coreHash = await hashFile(
    fileURLToPath(new URL(`../../../../${corePath}`, import.meta.url))
  );
  const proof = {
    schemaVersion: `koed-beam-prepared-source-compatibility-${version}`,
    ...(version === "v1"
      ? { sameCoreModelBehavior: true }
      : { samePreparationBehavior: true, productionSourcesUnchanged: true }),
    questionVariantChange: {
      from: "upstream",
      to: "koed-errata-v1",
      profileSha256: hashValue(BEAM_ERRATA_V1)
    },
    original: {
      runId: "upstream-producer",
      reportSha256: await hashFile(report),
      manifestSha256: await hashFile(manifest),
      setupHash: upstream.setupHash
    },
    currentSource: {
      repository_commit: "a".repeat(40),
      source_fingerprint: "b".repeat(64),
      execution_fingerprint: "c".repeat(64)
    },
    coreFiles: [
      { path: corePath, originalSha256: coreHash, continuationSha256: coreHash }
    ],
    allowedControllerChanges: []
  };
  const compatibility = path.join(f.directory, "compatibility.json");
  await writeFile(compatibility, JSON.stringify(proof));
  const continuation = {
    ...f.config,
    dataset_variant: "koed-errata-v1",
    prepared_from: prepared,
    preparation_compatibility: compatibility
  };
  await writeFile(f.file, JSON.stringify(continuation));
  return { ...f, upstream, compatibility, proof, continuation };
}

describe("BEAM configuration variant binding", () => {
  it("passes the explicit variant to the loader and creates distinct setup/protocol identities", async () => {
    const { config, file } = await fixture();
    const upstream = await resolveBeamConfig(file);
    await writeFile(
      file,
      JSON.stringify({ ...config, dataset_variant: "koed-errata-v1" })
    );
    const corrected = await resolveBeamConfig(file);
    expect(loadBeamDataset).toHaveBeenLastCalledWith(
      config.dataset_directory,
      "1",
      "koed-errata-v1"
    );
    expect(corrected.setupHash).not.toBe(upstream.setupHash);
    expect(corrected.setup.protocol).not.toBe(upstream.setup.protocol);
    expect(corrected.setup.dataset.errata?.variant).toBe("koed-errata-v1");
    expect(corrected.setup.configuration.dataset_variant).toBe(
      "koed-errata-v1"
    );
    expect(upstream.setup.dataset.errata).toBeUndefined();
  });

  it("requires preparation-scoped v2 proof for question-variant reuse", async () => {
    const { file } = await preparedFixture("v1");
    await expect(resolveBeamConfig(file)).rejects.toThrow(
      "Continuation dataset differs from producer"
    );
  });

  it("reuses the identical prepared history with a declared q019 variant and distinct evaluation identity", async () => {
    const { file, upstream, dataset } = await preparedFixture("v2");
    const corrected = await resolveBeamConfig(file);
    expect(corrected.setupHash).not.toBe(upstream.setupHash);
    expect(corrected.setup.protocol).not.toBe(upstream.setup.protocol);
    expect(corrected.dataset.history).toEqual(dataset.history);
    expect(corrected.setup.dataset.errata?.variant).toBe("koed-errata-v1");
    expect(corrected.setup.preparationOrigin).not.toBeNull();
  });

  it.each([
    "chatSha256",
    "questionsSha256",
    "revision",
    "dataset",
    "messages"
  ] as const)(
    "rejects changed preparation provenance %s despite a question-variant proof",
    async (key) => {
      const { file, dataset } = await preparedFixture("v2");
      Object.assign(dataset.provenance, {
        [key]: key === "messages" ? 999 : "changed"
      });
      await expect(resolveBeamConfig(file)).rejects.toThrow(
        "Continuation dataset differs from producer"
      );
    }
  );

  it.each(["missing", "wrong-profile"])(
    "rejects %s question-variant approval",
    async (mode) => {
      const { file, compatibility, proof } = await preparedFixture("v2");
      await writeFile(
        compatibility,
        JSON.stringify({
          ...proof,
          questionVariantChange:
            mode === "missing"
              ? undefined
              : {
                  ...proof.questionVariantChange,
                  profileSha256: "f".repeat(64)
                }
        })
      );
      await expect(resolveBeamConfig(file)).rejects.toThrow(
        "Continuation dataset differs from producer"
      );
    }
  );

  it("retains model and runtime equality for question-variant reuse", async () => {
    const { file, continuation } = await preparedFixture("v2");
    await writeFile(
      file,
      JSON.stringify({
        ...continuation,
        lcm: { ...continuation.lcm, reasoning: "medium" }
      })
    );
    await expect(resolveBeamConfig(file)).rejects.toThrow(
      "Continuation model settings differ from producer"
    );
    await writeFile(file, JSON.stringify(continuation));
    const runtime = runtimeFixture();
    runtime.source.artifact_sha256 = "f".repeat(64);
    await writeFile(continuation.runtime_manifest, JSON.stringify(runtime));
    await expect(resolveBeamConfig(file)).rejects.toThrow(
      "Continuation native or embedding runtime differs from producer"
    );
  });
});
