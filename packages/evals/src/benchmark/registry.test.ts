import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as corpusArtifacts from "../experience-replay/oracle-corpus-artifact.js";
import * as corpusCollections from "../experience-replay/oracle-corpus-collection.js";
import * as campaigns from "../experience-replay/oracle-campaign-manifest.js";
import * as qualifications from "../experience-replay/oracle-qualification-manifest.js";
import { parseExperienceReplayConfig } from "../experience-replay/core/config.js";
import * as replayConfig from "../experience-replay/core/config.js";
import { toolChoiceMethodVersion } from "../tool-choice/benchmark.js";
import { attestPinnedInputs } from "../experience-replay/preflight.js";
import * as preflight from "../experience-replay/preflight.js";
import {
  nativeReportPath,
  planSelection,
  suiteCapabilities,
  suiteCases
} from "./registry.js";
import type { BenchmarkSelection, ModelProfile } from "./types.js";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});
const root = resolve(import.meta.dirname, "../../../..");
const context = {
  root,
  configDirectory: root,
  profiles: {
    fast: { harness: "codex", model: "test-model", reasoning: "low" },
    claude: { harness: "claude", model: "test-claude" },
    pi: { harness: "pi", model: "test-pi" }
  } satisfies Record<string, ModelProfile>
};
describe("suite method identity", () => {
  it("records the tool-choice protocol separately from its model profile", async () => {
    const { jobs } = await planSelection(
      {
        suite: "tool-choice",
        mode: "live",
        profiles: ["fast"],
        cases: ["delivery-independent-diagnostics"]
      },
      context
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      method_version: toolChoiceMethodVersion,
      profile: context.profiles.fast
    });
  });
});
describe("BEAM pilot capability", () => {
  it("lists its supported direct command and rejects unsupported scheduler execution", async () => {
    expect(
      suiteCapabilities.find((suite) => suite.id === "beam")
    ).toMatchObject({ modes: ["pilot"], harnesses: ["codex"] });
    await expect(
      planSelection(
        { suite: "beam", mode: "pilot", config: "private.json" },
        context
      )
    ).rejects.toThrow("benchmark beam --config");
  });
});
describe("Curated Memory comparison capability", () => {
  it("lists the questions available to the paired comparison", () => {
    expect(
      suiteCapabilities.find((suite) => suite.id === "curated-comparison")
    ).toMatchObject({
      modes: ["pilot"],
      harnesses: ["codex"],
      case_ids: [
        "redwood-port",
        "juniper-port",
        "redwood-release",
        "fixture-preference",
        "unconfirmed-retention",
        "unknown-owner"
      ]
    });
  });
});
describe("explicit worker attempt budgets", () => {
  it.each([
    ["retrieval-success", "rollup-to-scoped-leaf-decision-v2", "MEMORY_ANSWER"],
    [
      "lcm-summary-generation",
      "accepted-decision-ai-client-synthesis",
      "MEMORY_LCM_SUMMARY"
    ]
  ])(
    "binds a single subject attempt for %s in the planned command",
    async (suite, caseId, prefix) => {
      const selection = {
        suite,
        mode: "live",
        profiles: ["fast"],
        cases: [caseId],
        options: { "subject-max-attempts": 1 }
      };
      const { jobs } = await planSelection(selection, context);
      expect(jobs[0]!.command.env?.[`${prefix}_MAX_ATTEMPTS`]).toBe("1");
      for (const invalid of [0, 26, 1.5, "1"]) {
        await expect(
          planSelection(
            { ...selection, options: { "subject-max-attempts": invalid } },
            context
          )
        ).rejects.toThrow("subject-max-attempts");
      }
    }
  );
});
async function config(value: unknown): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "koed-registry-test-"));
  directories.push(directory);
  const file = join(directory, "config.json");
  await writeFile(file, JSON.stringify(value));
  return file;
}
async function paidReplayConfig(
  harness: "codex" | "claude" = "codex"
): Promise<string> {
  const evaluationModel =
    harness === "claude"
      ? "claude-independent-evaluation-model"
      : "independent-evaluation-model";
  const base = parseExperienceReplayConfig(
    JSON.parse(
      await readFile(
        join(
          root,
          "packages/evals/src/experience-replay/fixtures/smoke.config.json"
        ),
        "utf8"
      )
    )
  );
  return config({
    ...base,
    profile: "full",
    concurrency: 2,
    coding_agent: {
      id: evaluationModel,
      reasoning_effort: "low",
      ...(harness === "claude" ? { harness } : {})
    },
    ...(harness === "claude"
      ? {
          claude_cli: {
            version: "2.1.118",
            host_sha256: "a".repeat(64),
            container_sha256: "b".repeat(64)
          }
        }
      : {}),
    paid_cost_stop_usd: 10,
    admission: { ...base.admission, provider_spending_limit_usd: 10 },
    price_table: {
      ...base.price_table,
      models: {
        "deterministic-smoke": {
          uncached_input_usd_per_million: 0,
          cached_input_usd_per_million: 0,
          output_usd_per_million: 0
        },
        [evaluationModel]: {
          uncached_input_usd_per_million: 0,
          cached_input_usd_per_million: 0,
          output_usd_per_million: 0
        }
      }
    }
  });
}

describe("benchmark registry hardware policy", () => {
  it("defaults paid replay to CPU-only and overrides a native all policy without changing the source config", async () => {
    const source = await paidReplayConfig();
    const raw = JSON.parse(await readFile(source, "utf8")) as Record<
      string,
      unknown
    >;
    const file = await config({ ...raw, task_hardware: "all" });
    const original = await readFile(file, "utf8");
    const result = await planSelection(
      { suite: "experience-replay", config: file },
      context
    );
    const cohort = result.jobs[0]?.task_cohort;
    expect(cohort?.policy).toBe("cpu-only");
    expect(cohort!.selectedTaskCount).toBeLessThan(cohort!.universeTaskCount);
    expect(cohort!.exclusions.length).toBeGreaterThan(0);
    expect(result.jobs[0]?.files?.["native-config.json"]).toContain(
      '"task_hardware": "cpu-only"'
    );
    expect(result.warnings.join(" ")).toContain("overrides task_hardware=all");
    expect(await readFile(file, "utf8")).toBe(original);
  });

  it("includes GPU tasks only through the outer explicit opt-in", async () => {
    const file = await paidReplayConfig();
    const result = await planSelection(
      { suite: "experience-replay", config: file },
      { ...context, taskHardware: "all" }
    );
    const cohort = result.jobs[0]?.task_cohort;
    expect(cohort?.policy).toBe("all");
    expect(cohort?.selectedTaskCount).toBe(cohort?.universeTaskCount);
    expect(cohort?.exclusions).toEqual([]);
    expect(result.jobs[0]?.files?.["native-config.json"]).toContain(
      '"task_hardware": "all"'
    );
  });

  it("forwards hardware policy to unpaid Terminal-Bench setup inspection", async () => {
    const file = join(
      root,
      "packages/evals/examples/terminal-bench-4-setup.json"
    );
    const result = await planSelection(
      { suite: "terminal-bench-4", config: file },
      { ...context, taskHardware: "all" }
    );
    expect(result.jobs[0]?.command.args).toContain("--include-gpu");
    expect(result.jobs[0]?.paid).toBe(false);
  });

  it("binds external dataset manifests as immutable inputs and forwards them to native attestation", async () => {
    const source = await paidReplayConfig();
    const raw = JSON.parse(await readFile(source, "utf8")) as Record<
      string,
      unknown
    >;
    const externalManifest = await config({
      fixture: "attested-by-native-helper"
    });
    const dataset = {
      version: "v4.0.0",
      corpus_manifest: externalManifest,
      corpus_sha256: "a".repeat(64)
    };
    const file = await config({ ...raw, dataset });
    const pinned = await attestPinnedInputs("full");
    const attest = vi
      .spyOn(preflight, "attestPinnedInputs")
      .mockResolvedValue(pinned);
    const result = await planSelection(
      { suite: "experience-replay", config: file },
      context
    );
    expect(attest).toHaveBeenCalledWith(
      "full",
      "benchmark_profile",
      undefined,
      undefined,
      dataset,
      "cpu-only"
    );
    expect(result.inputs).toContain(externalManifest);
    expect(result.jobs[0]?.task_cohort).toEqual(pinned.taskCohort);
  });
});

describe("benchmark registry cold baseline", () => {
  it.each(["codex", "claude"] as const)(
    "reserves the controlled %s coding role and one serialized helper independently of call budgets",
    async (harness) => {
      const file = await paidReplayConfig(harness);
      const raw = parseExperienceReplayConfig(
        JSON.parse(await readFile(file, "utf8"))
      );
      vi.spyOn(
        corpusArtifacts,
        "inspectOracleCorpusArtifact"
      ).mockResolvedValue({
        identity: { model: "source-model" },
        source: { sanitization: { trajectory: { agent: { name: "codex" } } } }
      } as unknown as corpusArtifacts.OracleCorpusArtifactEntry);
      const selection = {
        suite: "experience-replay",
        config: file,
        options: {
          protocol: "oracle-repeated-study",
          "oracle-corpus": "qualified-source"
        }
      };
      for (const calls of [0, 2, 25]) {
        await writeFile(
          file,
          JSON.stringify({
            ...raw,
            concurrency: 1,
            admission: {
              ...raw.admission,
              max_memory_answer_calls_per_attempt: calls,
              max_preparation_calls_per_source: calls
            }
          })
        );
        const { jobs } = await planSelection(selection, {
          ...context,
          executionKind: "docker"
        });
        expect(jobs[0]).toMatchObject({
          model_sessions: 2,
          sessions_by_harness:
            harness === "claude" ? { claude: 1, codex: 1 } : { codex: 2 },
          exclusive_resources: []
        });
        const bound = await planSelection(
          {
            ...selection,
            auth_roles: { coding: "coding-b", helpers: "helpers" }
          },
          { ...context, executionKind: "docker" }
        );
        expect(bound.jobs[0]!.auth_roles).toEqual({
          coding: "coding-b",
          helpers: "helpers"
        });
        expect(bound.jobs[0]!.id).not.toBe(jobs[0]!.id);
        if (harness === "codex")
          await expect(
            planSelection(
              {
                ...selection,
                auth_roles: {
                  coding: "coding",
                  coding_max_concurrent_readers: 4
                }
              },
              { ...context, executionKind: "docker" }
            )
          ).rejects.toThrow("require Claude");
      }
      await writeFile(file, JSON.stringify(raw));
      await expect(
        planSelection(selection, {
          ...context,
          executionKind: "docker"
        })
      ).rejects.toThrow("coding concurrency1");
      const host = await planSelection(selection, context);
      expect(host.jobs[0]!.exclusive_resources).toContain(
        "experience-replay-product-runtime"
      );
      expect(host.jobs[0]!.model_sessions).toBe(
        raw.concurrency! *
          (2 +
            raw.admission.max_memory_answer_calls_per_attempt +
            raw.admission.max_preparation_calls_per_source) +
          1
      );
    }
  );

  it("keeps controlled cold and unpaid replay reservations bounded by their native roles", async () => {
    const file = await paidReplayConfig();
    const raw = parseExperienceReplayConfig(
      JSON.parse(await readFile(file, "utf8"))
    );
    await writeFile(file, JSON.stringify({ ...raw, concurrency: 1 }));
    const { jobs } = await planSelection(
      {
        suite: "experience-replay",
        config: file,
        options: { protocol: "cold-baseline" }
      },
      { ...context, executionKind: "docker" }
    );
    expect(jobs[0]).toMatchObject({
      model_sessions: 1,
      sessions_by_harness: { codex: 1 }
    });
    const smoke = await planSelection(
      {
        suite: "experience-replay",
        config:
          "packages/evals/src/experience-replay/fixtures/smoke.config.json"
      },
      { ...context, executionKind: "docker" }
    );
    expect(smoke.jobs[0]).toMatchObject({ paid: false, model_sessions: 0 });
  });

  it("plans native cold execution with only the selected Claude coding role admitted and reserved", async () => {
    const original = await paidReplayConfig("claude");
    const raw = parseExperienceReplayConfig(
      JSON.parse(await readFile(original, "utf8"))
    );
    const file = await config({
      ...raw,
      price_table: {
        ...raw.price_table,
        models: {
          [raw.coding_agent.id]: raw.price_table.models[raw.coding_agent.id]!
        }
      }
    });
    const result = await planSelection(
      {
        suite: "experience-replay",
        config: file,
        options: { protocol: "cold-baseline" }
      },
      context
    );
    const job = result.jobs[0]!;
    expect(job.command.args).toEqual(
      expect.arrayContaining(["--cold-baseline", "--baseline-repeats", "1"])
    );
    expect(job.model_sessions).toBe(raw.concurrency);
    expect(job.sessions_by_harness).toEqual({ claude: raw.concurrency });
    expect(job.exclusive_resources).toEqual([]);
    expect(job.task_cohort?.policy).toBe("cpu-only");
    expect(job.files?.["native-config.json"]).toContain(
      '"output_dir": "__BENCHMARK_JOB_DIRECTORY__/native-replay"'
    );
  });

  it.each(["codex", "claude"] as const)(
    "launches %s cold tasks through the native runner with explicit benchmark deadlines",
    async (harness) => {
      const original = await paidReplayConfig(harness);
      const raw = parseExperienceReplayConfig(
        JSON.parse(await readFile(original, "utf8"))
      );
      const timeouts = {
        ...raw.timeouts,
        agent_seconds: 28_800,
        verifier_seconds: 900,
        setup_seconds: 300,
        teardown_seconds: 60
      };
      const file = await config({ ...raw, timeouts });
      const result = await planSelection(
        {
          suite: "experience-replay",
          config: file,
          options: { protocol: "cold-baseline" }
        },
        context
      );
      const job = result.jobs[0]!;
      expect(job.command.executable).toBe("node");
      expect(job.command.args[0]).toBe(
        join(root, "packages/evals/dist/experience-replay/index.js")
      );
      expect(job.termination_grace_ms).toBe(65_000);
      const snapshot = parseExperienceReplayConfig(
        JSON.parse(job.files!["native-config.json"]!)
      );
      expect(snapshot.timeouts).toEqual(timeouts);
      expect(job.sessions_by_harness).toEqual({ [harness]: raw.concurrency });
    }
  );

  it("maps repeated task subsets to native flags and attests the actual cold cohort", async () => {
    const file = await paidReplayConfig();
    const digests = (await attestPinnedInputs("full")).selectedTasks
      .slice(0, 2)
      .map((task) => task.task_digest);
    const result = await planSelection(
      {
        suite: "experience-replay",
        config: file,
        options: {
          protocol: "cold-baseline",
          "baseline-repeats": 3,
          "baseline-task-digests": digests
        }
      },
      context
    );
    const job = result.jobs[0]!;
    expect(job.command.args).toEqual(
      expect.arrayContaining([
        "--cold-baseline",
        "--baseline-repeats",
        "3",
        "--baseline-task-digests",
        digests.join(",")
      ])
    );
    expect(job.task_cohort?.selectedTaskCount).toBe(2);
    expect(job.task_cohort?.selectedTaskDigests).toEqual(digests);
    expect(job.sessions_by_harness).toEqual({ codex: job.model_sessions });
    expect(job.model_sessions).toBe(2);
  });

  it("validates cold options and rejects source or oracle parameters", async () => {
    const file = await paidReplayConfig();
    const digest = (await attestPinnedInputs("full")).selectedTasks[0]!
      .task_digest;
    const invalidOptions: Array<NonNullable<BenchmarkSelection["options"]>> = [
      { protocol: "causal", "baseline-repeats": 2 },
      { protocol: "causal", "baseline-task-digests": [digest] },
      { protocol: "cold-baseline", "baseline-repeats": 0 },
      { protocol: "cold-baseline", "baseline-repeats": 101 },
      { protocol: "cold-baseline", "baseline-repeats": "2" },
      { protocol: "cold-baseline", "baseline-task-digests": [] },
      { protocol: "cold-baseline", "baseline-task-digests": [digest, digest] },
      { protocol: "cold-baseline", "baseline-task-digests": "arbitrary,csv" },
      { protocol: "cold-baseline", "baseline-task-digests": ["invalid"] },
      ...[
        "oracle-corpus",
        "oracle-brief",
        "oracle-campaign-manifest",
        "oracle-qualification-manifest"
      ].map((key) => ({
        protocol: "cold-baseline",
        [key]: "/private-benchmark-source"
      })),
      { protocol: "cold-baseline", "oracle-repeats": 2 }
    ];
    for (const options of invalidOptions)
      await expect(
        planSelection(
          { suite: "experience-replay", config: file, options },
          context
        )
      ).rejects.toThrow();
  });

  it("fails cold GPU selection under CPU-only policy but admits explicit GPU opt-in", async () => {
    const file = await paidReplayConfig();
    const pinned = await attestPinnedInputs("full");
    const gpuDigest = pinned.taskCohort!.exclusions[0]!.taskDigest;
    const selection: BenchmarkSelection = {
      suite: "experience-replay",
      config: file,
      options: {
        protocol: "cold-baseline",
        "baseline-task-digests": [gpuDigest]
      }
    };
    await expect(planSelection(selection, context)).rejects.toThrow();
    const result = await planSelection(selection, {
      ...context,
      taskHardware: "all"
    });
    expect(result.jobs[0]?.task_cohort?.selectedTaskDigests).toEqual([
      gpuDigest
    ]);
    expect(result.jobs[0]?.task_cohort?.policy).toBe("all");
  });
});

describe("benchmark registry replay protocols", () => {
  it("rejects incompatible, missing, unknown and out-of-range protocol options before execution", async () => {
    const file = await paidReplayConfig();
    const invalidOptions: Array<NonNullable<BenchmarkSelection["options"]>> = [
      { protocol: "unknown" },
      { protocol: "causal", "oracle-corpus": "unexpected" },
      { protocol: "oracle-campaign", "oracle-corpus": "corpus" },
      { protocol: "oracle-seeded-proof", "oracle-corpus": "new-corpus" },
      {
        protocol: "oracle-repeated-study",
        "oracle-corpus": "corpus",
        "oracle-repeats": 101
      },
      { protocol: "product-path-proof", "oracle-repeats": 2 },
      { protocol: "causal", "codex-subscription": "true" }
    ];
    for (const options of invalidOptions)
      await expect(
        planSelection(
          { suite: "experience-replay", config: file, options },
          context
        )
      ).rejects.toThrow();
  });

  it("prepares repeated replay jobs once, independently of the Claude evaluation model", async () => {
    const file = await paidReplayConfig("claude");
    const source = {
      identity: { model: "independent-source-luna-model" },
      source: { sanitization: { trajectory: { agent: { name: "codex" } } } }
    } as unknown as corpusArtifacts.OracleCorpusArtifactEntry;
    const inspect = vi
      .spyOn(corpusArtifacts, "inspectOracleCorpusArtifact")
      .mockResolvedValue(source);
    const attest = vi.spyOn(preflight, "attestPinnedInputs");
    const resolveConfig = vi.spyOn(
      replayConfig,
      "resolveExperienceReplayConfig"
    );
    const result = await planSelection(
      {
        suite: "experience-replay",
        config: file,
        repeats: 3,
        options: {
          protocol: "oracle-repeated-study",
          "oracle-corpus": "qualified-source",
          "oracle-repeats": 3,
          "codex-subscription": true
        }
      },
      { ...context, configDirectory: "/private-benchmarks" }
    );
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(attest).toHaveBeenCalledTimes(1);
    expect(resolveConfig).toHaveBeenCalledTimes(2);
    expect(result.jobs.map((job) => job.repeat)).toEqual([1, 2, 3]);
    expect(new Set(result.jobs.map((job) => job.id)).size).toBe(3);
    for (const repeated of result.jobs.slice(1)) {
      expect(repeated.command).toEqual(result.jobs[0]!.command);
      expect(repeated.files).toEqual(result.jobs[0]!.files);
      expect(repeated.files).not.toBe(result.jobs[0]!.files);
      expect(repeated.task_cohort).toEqual(result.jobs[0]!.task_cohort);
      expect(repeated.sessions_by_harness).toEqual(
        result.jobs[0]!.sessions_by_harness
      );
    }
    expect(inspect).toHaveBeenCalledWith({
      corpusDirectory: "/private-benchmarks/qualified-source",
      repositoryRoot: root
    });
    expect(result.jobs[0]?.command.args).toEqual(
      expect.arrayContaining([
        "--oracle-repeated-study",
        "--oracle-corpus",
        "/private-benchmarks/qualified-source",
        "--oracle-repeats",
        "3",
        "--codex-subscription"
      ])
    );
    expect(result.inputs).toEqual([
      "/private-benchmarks/qualified-source/oracle-corpus-artifact.json"
    ]);
    const job = result.jobs[0]!;
    expect(job.sessions_by_harness?.claude).toBe(2);
    expect(job.sessions_by_harness?.codex).toBe(job.model_sessions - 2);
    expect(job.files?.["native-config.json"]).toContain(
      "independent-evaluation-model"
    );
    expect(job.files?.["native-config.json"]).not.toContain(
      "independent-source-luna-model"
    );
  });

  it("collects every campaign source artifact and its manifest as immutable inputs", async () => {
    const actualTasks = (await attestPinnedInputs("full")).selectedTasks;
    const firstDigest = actualTasks[0]!.task_digest;
    const secondDigest = actualTasks[1]!.task_digest;
    const file = await paidReplayConfig();
    const manifest = await config({
      source: "native-inspector-validates-this-manifest"
    });
    const source = {
      identity: { model: "independent-source-model" }
    } as unknown as corpusArtifacts.OracleCorpusArtifactEntry;
    vi.spyOn(
      corpusCollections,
      "inspectOracleCorpusCollection"
    ).mockResolvedValue({
      schemaVersion: "koed-oracle-corpus-collection-v1",
      classification: "private-benchmark-corpus",
      root: "/private-corpus",
      entries: new Map([
        [firstDigest, source],
        [secondDigest, source]
      ]),
      directories: new Map([
        [firstDigest, "/private-corpus/a"],
        [secondDigest, "/private-corpus/b"]
      ]),
      manifest: { tasks: [], manifestSha256: "a".repeat(64) }
    });
    vi.spyOn(campaigns, "inspectOracleCampaignDefinition").mockResolvedValue({
      schemaVersion: "koed-oracle-campaign-definition-v1",
      campaignId: "campaign",
      taskUniverseDigests: [firstDigest, secondDigest],
      shardId: "shard",
      shardTaskDigests: [secondDigest],
      referenceScore: 0,
      manifestSha256: "b".repeat(64)
    });
    const result = await planSelection(
      {
        suite: "experience-replay",
        config: file,
        options: {
          protocol: "oracle-campaign",
          "oracle-corpus": "/private-corpus",
          "oracle-campaign-manifest": manifest
        }
      },
      context
    );
    expect(result.inputs).toEqual(
      [
        "/private-corpus/a/oracle-corpus-artifact.json",
        "/private-corpus/b/oracle-corpus-artifact.json",
        manifest
      ].sort()
    );
    expect(result.jobs[0]?.sessions_by_harness).toEqual({
      codex: result.jobs[0]!.model_sessions
    });
    expect(result.jobs[0]?.task_cohort?.selectedTaskCount).toBe(1);
    expect(result.jobs[0]?.task_cohort?.selectedTaskDigests).toEqual([
      secondDigest
    ]);
  });

  it("blocks Claude source generation and existing generation destinations", async () => {
    const claude = await paidReplayConfig("claude");
    for (const protocol of [
      "causal",
      "product-path-proof",
      "oracle-seeded-proof",
      "oracle-qualify"
    ])
      await expect(
        planSelection(
          { suite: "experience-replay", config: claude, options: { protocol } },
          context
        )
      ).rejects.toThrow("source generation is unsupported");
    const file = await paidReplayConfig();
    const brief = await config({ brief: "frozen brief" });
    await expect(
      planSelection(
        {
          suite: "experience-replay",
          config: file,
          options: {
            protocol: "oracle-seeded-proof",
            "oracle-corpus": dirname(brief),
            "oracle-brief": brief
          }
        },
        context
      )
    ).rejects.toThrow("destination already exists");
    const destination = join(dirname(brief), "new-source");
    const result = await planSelection(
      {
        suite: "experience-replay",
        config: file,
        options: {
          protocol: "oracle-seeded-proof",
          "oracle-corpus": destination,
          "oracle-brief": brief
        }
      },
      context
    );
    expect(result.inputs).toEqual([brief]);
    await expect(
      readFile(join(destination, "oracle-corpus-artifact.json"))
    ).rejects.toThrow();
  });

  it("preserves native qualification reuse of an inspected existing collection", async () => {
    const actualTask = (await attestPinnedInputs("full")).selectedTasks[0]!;
    const file = await paidReplayConfig();
    const manifest = await config({
      qualification: "validated-by-native-inspector"
    });
    const corpusRoot = dirname(manifest);
    vi.spyOn(
      corpusCollections,
      "inspectOracleCorpusCollection"
    ).mockResolvedValue({
      schemaVersion: "koed-oracle-corpus-collection-v1",
      classification: "private-benchmark-corpus",
      root: corpusRoot,
      entries: new Map(),
      directories: new Map([
        ["retained-task", join(corpusRoot, "retained-task")]
      ]),
      manifest: { tasks: [], manifestSha256: "a".repeat(64) }
    });
    vi.spyOn(
      qualifications,
      "inspectOracleQualificationManifest"
    ).mockResolvedValue({
      schemaVersion: "koed-oracle-qualification-manifest-v1",
      manifestSha256: "b".repeat(64),
      tasks: [
        {
          taskDigest: actualTask.task_digest,
          oracleBrief: "existing qualified source",
          maximumAttempts: 1
        }
      ]
    });
    const result = await planSelection(
      {
        suite: "experience-replay",
        config: file,
        options: {
          protocol: "oracle-qualify",
          "oracle-corpus": corpusRoot,
          "oracle-qualification-manifest": manifest
        }
      },
      context
    );
    expect(result.inputs).toEqual(
      [
        manifest,
        join(corpusRoot, "retained-task/oracle-corpus-artifact.json")
      ].sort()
    );
    expect(result.jobs[0]?.command.args).toContain("--oracle-qualify");
    const raw = parseExperienceReplayConfig(
      JSON.parse(await readFile(file, "utf8"))
    );
    await writeFile(file, JSON.stringify({ ...raw, concurrency: 1 }));
    const controlled = await planSelection(
      {
        suite: "experience-replay",
        config: file,
        options: {
          protocol: "oracle-qualify",
          "oracle-corpus": corpusRoot,
          "oracle-qualification-manifest": manifest
        }
      },
      { ...context, executionKind: "docker" }
    );
    expect(controlled.jobs[0]).toMatchObject({
      model_sessions: 1,
      sessions_by_harness: { codex: 1 }
    });
  });
});

describe("benchmark registry", () => {
  it.each([
    "tool-choice",
    "async-recall",
    "retrieval-success",
    "lcm-summary-generation"
  ])(
    "plans default semantic judging and both native roles for %s",
    async (suite) => {
      const selection: BenchmarkSelection = {
        suite,
        mode: "live",
        profiles: ["claude"],
        cases: suiteCases[suite]!.slice(0, 1),
        options: {
          "judge-model": "test-judge",
          "judge-reasoning-effort": "medium"
        }
      };
      const result = await planSelection(selection, context);
      expect(result.jobs[0]).toMatchObject({
        model_sessions: 2,
        sessions_by_harness: { claude: 1, codex: 1 }
      });
      expect(result.jobs[0]!.command.args).toEqual(
        expect.arrayContaining([
          "--judge-model",
          "test-judge",
          "--judge-reasoning-effort",
          "medium"
        ])
      );
      await expect(
        planSelection({ ...selection, options: {} }, context)
      ).rejects.toThrow("explicit Codex judge-model");
      const diagnostic = await planSelection(
        { ...selection, options: { "deterministic-only": true } },
        context
      );
      expect(diagnostic.jobs[0]).toMatchObject({
        model_sessions: 1,
        sessions_by_harness: { claude: 1 }
      });
      expect(diagnostic.jobs[0]!.command.args).toContain(
        "--deterministic-only"
      );
    }
  );

  it("validates explicit semantic judging modes before execution", async () => {
    const base: BenchmarkSelection = {
      suite: "tool-choice",
      mode: "live",
      profiles: ["fast"],
      cases: suiteCases["tool-choice"]!.slice(0, 1)
    };
    await expect(
      planSelection(
        {
          ...base,
          options: { "semantic-judge": true, "deterministic-only": true }
        },
        context
      )
    ).rejects.toThrow("conflicts");
    await expect(
      planSelection(
        { ...base, options: { "deterministic-only": "true" } },
        context
      )
    ).rejects.toThrow("must be boolean");
    const disabled = await planSelection(
      { ...base, options: { "semantic-judge": false } },
      context
    );
    expect(disabled.jobs[0]!.command.args).toContain("--deterministic-only");
  });

  it("plans independently bound Claude generation and Codex judging with both harness reservations", async () => {
    const result = await planSelection(
      {
        suite: "lcm-summary-generation",
        mode: "live",
        profiles: ["claude"],
        cases: suiteCases["lcm-summary-generation"]!.slice(0, 1),
        options: {
          claude: "/test/claude",
          "semantic-judge": true,
          "judge-model": "test-judge",
          "judge-codex": "/test/codex-judge"
        }
      },
      context
    );
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]).toMatchObject({
      model_sessions: 2,
      sessions_by_harness: { claude: 1, codex: 1 }
    });
    expect(result.jobs[0]!.command.args).toEqual(
      expect.arrayContaining([
        "--claude",
        "/test/claude",
        "--judge-codex",
        "/test/codex-judge",
        "--judge-model",
        "test-judge"
      ])
    );
  });

  it("requires LCM executable overrides to match their configured roles", async () => {
    const selection: BenchmarkSelection = {
      suite: "lcm-summary-generation",
      mode: "live",
      profiles: ["claude"],
      cases: suiteCases["lcm-summary-generation"]!.slice(0, 1)
    };
    await expect(
      planSelection(
        { ...selection, options: { codex: "/test/codex" } },
        context
      )
    ).rejects.toThrow("use judge-codex");
    await expect(
      planSelection(
        {
          ...selection,
          profiles: ["fast"],
          options: { claude: "/test/claude" }
        },
        context
      )
    ).rejects.toThrow("requires a Claude generator profile");
    await expect(
      planSelection(
        {
          ...selection,
          options: { "deterministic-only": true, "judge-codex": "/test/codex" }
        },
        context
      )
    ).rejects.toThrow("Judge options require semantic judging");
    const codex = await planSelection(
      { ...selection, profiles: ["fast"], options: { codex: "/test/codex" } },
      context
    );
    expect(codex.jobs[0]!.command.args).toEqual(
      expect.arrayContaining(["--codex", "/test/codex"])
    );
    expect(codex.jobs[0]).toMatchObject({
      model_sessions: 1,
      sessions_by_harness: { codex: 1 }
    });
  });

  it("catalogs every existing suite and exposes fixture case ids", () => {
    expect(suiteCapabilities.map((suite) => suite.id)).toEqual(
      expect.arrayContaining([
        "general-memory",
        "tool-choice",
        "async-recall",
        "memory-delivery",
        "curated-memory-intake",
        "lcm-summary-generation",
        "retrieval-success",
        "retrieval-arena",
        "retrieval-scale",
        "experience-replay",
        "worker-json",
        "memory-recall"
      ])
    );
    expect(
      suiteCapabilities.find((suite) => suite.id === "tool-choice")?.case_ids
    ).toEqual(suiteCases["tool-choice"]);
  });

  it("plans deterministic general memory without profiles or paid work", async () => {
    const result = await planSelection({ suite: "general-memory" }, context);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]).toMatchObject({
      paid: false,
      model_sessions: 0,
      command: {
        cwd: root,
        args: [
          join(root, "packages/evals/dist/index.js"),
          "--out",
          nativeReportPath
        ]
      },
      exclusive_resources: []
    });
  });

  it("expands case, profile and repeat axes into stable independently runnable jobs", async () => {
    const selection: BenchmarkSelection = {
      suite: "tool-choice",
      mode: "live",
      profiles: ["fast"],
      cases: suiteCases["tool-choice"]!.slice(0, 2),
      repeats: 2
    };
    const result = await planSelection(selection, context);
    expect(result.jobs).toHaveLength(4);
    expect(new Set(result.jobs.map((job) => job.id)).size).toBe(4);
    expect(await planSelection(selection, context)).toEqual(result);
    for (const job of result.jobs) {
      expect(job.command.args).toEqual(
        expect.arrayContaining([
          "--model",
          "test-model",
          "--reasoning-effort",
          "low",
          "--runs",
          "1",
          "--out",
          nativeReportPath
        ])
      );
      expect(job).toMatchObject({ paid: true, model_sessions: 1 });
    }
  });

  it("requires explicit live profiles and rejects unsupported parameters", async () => {
    await expect(
      planSelection({ suite: "tool-choice", mode: "live" }, context)
    ).rejects.toThrow("explicit model profile");
    await expect(
      planSelection(
        { suite: "tool-choice", mode: "live", profiles: ["pi"] },
        context
      )
    ).rejects.toThrow("harness pi");
    await expect(
      planSelection({ suite: "general-memory", profiles: ["fast"] }, context)
    ).rejects.toThrow("does not accept model profiles");
    await expect(
      planSelection(
        { suite: "general-memory", options: { ignored: true } },
        context
      )
    ).rejects.toThrow("Unsupported option");
    await expect(
      planSelection({ suite: "retrieval-success", cases: ["unknown"] }, context)
    ).rejects.toThrow("case selection");
  });

  it("scores external inputs using config-directory-relative paths", async () => {
    const result = await planSelection(
      { suite: "worker-json", options: { input: "runs.json" } },
      { ...context, configDirectory: "/configs" }
    );
    expect(result.jobs[0]?.command.args).toContain("/configs/runs.json");
    expect(result.jobs[0]?.paid).toBe(false);
    await expect(
      planSelection({ suite: "worker-json" }, context)
    ).rejects.toThrow("requires input");
  });

  it("marks deterministic-proposer intake workflows paid because reviewers use models", async () => {
    await expect(
      planSelection(
        { suite: "curated-memory-intake", mode: "deterministic-workflow" },
        context
      )
    ).rejects.toThrow("explicit model profile");
    const result = await planSelection(
      {
        suite: "curated-memory-intake",
        mode: "deterministic-workflow",
        profiles: ["reviewer"]
      },
      {
        ...context,
        profiles: { reviewer: { harness: "codex", model: "review-model" } }
      }
    );
    expect(result.jobs.length).toBe(
      suiteCases["curated-memory-intake"]!.length
    );
    expect(result.jobs[0]).toMatchObject({ paid: true, model_sessions: 2 });
  });

  it("splits native delivery scenarios by harness without changing controls", async () => {
    const result = await planSelection(
      {
        suite: "memory-delivery",
        profiles: ["claude"],
        cases: ["background_disabled"]
      },
      context
    );
    expect(result.jobs[0]?.command.args).toEqual(
      expect.arrayContaining([
        join(
          root,
          "packages/evals/src/memory-delivery/native-claude-runner.mjs"
        ),
        "--case",
        "background_disabled",
        "--model",
        "test-claude"
      ])
    );
    await expect(
      planSelection(
        {
          suite: "memory-delivery",
          profiles: ["pi"],
          cases: ["background_disabled"]
        },
        context
      )
    ).rejects.toThrow("unsupported for pi");
  });

  it("translates only strict deterministic arena configuration", async () => {
    const file = await config({
      layers: ["retrieval_only"],
      arms: ["bm25"],
      splits: ["development"]
    });
    const result = await planSelection(
      { suite: "retrieval-arena", config: file },
      context
    );
    expect(result.jobs[0]).toMatchObject({ paid: false, model_sessions: 0 });
    expect(result.jobs[0]?.command.args).toEqual(
      expect.arrayContaining([
        "--split=development",
        `--output=${nativeReportPath}`
      ])
    );
    expect(result.jobs[0]?.command.env?.KOED_EVAL_PRODUCT_API_URL).toBe("");
    await expect(
      planSelection(
        {
          suite: "retrieval-arena",
          config: await config({ env: { PATH: "/bad" } })
        },
        context
      )
    ).rejects.toThrow("environment key");
    await expect(
      planSelection(
        {
          suite: "retrieval-arena",
          config: await config({ layers: ["fixed_reader"] })
        },
        context
      )
    ).rejects.toThrow("deterministic arena");
  });

  it("preserves native replay config and its pinned concurrency in one subprocess", async () => {
    const file = join(
      root,
      "packages/evals/src/experience-replay/fixtures/smoke.config.json"
    );
    const original = await readFile(file, "utf8");
    const result = await planSelection(
      { suite: "experience-replay", config: file, repeats: 2 },
      context
    );
    expect(result.jobs[0]?.command.args).toEqual([
      join(root, "packages/evals/dist/experience-replay/index.js"),
      "run",
      "--config",
      "__BENCHMARK_JOB_DIRECTORY__/native-config.json"
    ]);
    expect(result.jobs[0]).toMatchObject({
      paid: false,
      model_sessions: 0
    });
    expect(result.jobs[0]?.exclusive_resources).toContain(
      "experience-replay-product-runtime"
    );
    expect(result.jobs).toHaveLength(2);
    expect(result.jobs[0]?.id).not.toBe(result.jobs[1]?.id);
    expect(result.jobs[0]?.files?.["native-config.json"]).toContain(
      '"output_dir": "__BENCHMARK_JOB_DIRECTORY__/native-replay"'
    );
    expect(await readFile(file, "utf8")).toBe(original);
  });

  it("pins worker provider identity for Claude Memory Answer profiles", async () => {
    const result = await planSelection(
      {
        suite: "retrieval-success",
        mode: "live",
        profiles: ["claude"],
        cases: [suiteCases["retrieval-success"]![0]!],
        options: { "judge-model": "test-judge" }
      },
      context
    );
    expect(result.jobs[0]?.command.env).toEqual({
      MEMORY_ANSWER_PROVIDER: "claude",
      MEMORY_ANSWER_AI_CLIENT_INSTANCE: "claude.default"
    });
    expect(result.jobs[0]?.command.args).toEqual(
      expect.arrayContaining(["--model", "test-claude"])
    );
  });

  it("passes Claude fixture harness selection and reports its isolated auth prerequisite", async () => {
    const result = await planSelection(
      {
        suite: "tool-choice",
        mode: "live",
        profiles: ["claude"],
        cases: [suiteCases["tool-choice"]![0]!],
        options: { "judge-model": "test-judge" }
      },
      context
    );
    expect(result.jobs[0]?.command.args).toEqual(
      expect.arrayContaining(["--harness", "claude", "--model", "test-claude"])
    );
    expect(result.warnings.join(" ")).toContain("existing local subscription");
    await expect(
      planSelection(
        {
          suite: "tool-choice",
          mode: "live",
          profiles: ["claude"],
          options: { "judge-model": "test-judge", codex: "ignored-binary" }
        },
        context
      )
    ).rejects.toThrow("Unsupported option codex");
  });

  it("plans an unpaid Terminal-Bench setup inspection even when runtime pins are missing", async () => {
    const file = join(
      root,
      "packages/evals/examples/terminal-bench-4-setup.json"
    );
    const result = await planSelection(
      { suite: "terminal-bench-4", config: file },
      context
    );
    expect(result.jobs[0]).toMatchObject({ paid: false, model_sessions: 0 });
    expect(result.jobs[0]?.command.args).toEqual([
      join(root, "packages/evals/dist/benchmark/cli.js"),
      "terminal-bench",
      "setup",
      "--config",
      file,
      "--output",
      nativeReportPath,
      "--cpu-only"
    ]);
  });

  it("requires explicit arena role configuration and reserves nested sessions", async () => {
    await expect(
      planSelection(
        { suite: "retrieval-arena", mode: "live", config: await config({}) },
        context
      )
    ).rejects.toThrow("explicit READER model");
    const env = Object.fromEntries(
      ["READER", "JUDGE", "REWRITE", "PRODUCT"].flatMap((role) => [
        [`KOED_EVAL_${role}_MODEL`, "test-model"],
        [`KOED_EVAL_${role}_REASONING_EFFORT`, "low"]
      ])
    );
    const result = await planSelection(
      {
        suite: "retrieval-arena",
        mode: "live",
        config: await config({ env }),
        cases: [suiteCases["retrieval-arena"]![0]!]
      },
      context
    );
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]).toMatchObject({
      paid: true,
      model_sessions: 4,
      exclusive_resources: ["retrieval-arena-product-runtime"]
    });
  });
});
