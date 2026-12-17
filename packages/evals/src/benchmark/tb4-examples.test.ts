import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createOracleCorpusQualificationRunPlan,
  createOracleSeededCampaignRunPlan,
  resolveExperienceReplayConfig
} from "../experience-replay/core/index.js";
import { parseOracleCampaignDefinition } from "../experience-replay/oracle-campaign-manifest.js";
import { parseOracleQualificationManifest } from "../experience-replay/oracle-qualification-manifest.js";
import { parseBenchmarkConfig, resolveBenchmarkPlan } from "./config.js";

const exampleUrl = (name: string) =>
  new URL(`../../examples/terminal-bench-4-${name}.json`, import.meta.url);
const example = async (name: string): Promise<unknown> =>
  JSON.parse(await readFile(exampleUrl(name), "utf8")) as unknown;

describe("TB4 source and frozen Memory examples", () => {
  it("resolves independent source and evaluation profiles with explicit worker roles and budgets", async () => {
    const source = resolveExperienceReplayConfig(
      await example("source.native")
    );
    const memory = resolveExperienceReplayConfig(
      await example("memory.native")
    );

    expect(source).toMatchObject({
      profile: "full",
      model_policy: "configured-v1",
      task_hardware: "cpu-only",
      coding_agent: {
        harness: "codex",
        id: "gpt-6-luna",
        reasoning_effort: "high"
      },
      paid_cost_stop_usd: 10,
      concurrency: 1
    });
    expect(memory).toMatchObject({
      coding_agent: {
        harness: "claude",
        id: "claude-haiku-5-5",
        reasoning_effort: "medium"
      },
      paid_cost_stop_usd: 20,
      concurrency: 1
    });
    expect(source.memory_answer.model).toEqual({
      id: "gpt-6-luna",
      reasoning_effort: "low"
    });
    expect(memory.memory_answer.model).toEqual({
      id: "gpt-6-luna",
      reasoning_effort: "high"
    });
    for (const config of [source, memory]) {
      expect(config.dataset?.version).toBe("v4.0.0");
      expect(config.lcm_summary.model).toEqual({
        id: "gpt-6-luna",
        reasoning_effort: "low"
      });
      expect(config.session_title.model).toEqual({
        id: "gpt-6-luna",
        reasoning_effort: "low"
      });
      expect(config.trajectory_judge.model).toEqual({
        id: "gpt-6-luna",
        reasoning_effort: "medium"
      });
      expect(config.admission.provider_spending_limit_usd).toBe(
        config.paid_cost_stop_usd
      );
    }
    expect(memory.dataset).toEqual(source.dataset);
    expect(memory.embedding).toEqual(source.embedding);
    expect(memory.lcm_summary).toEqual(source.lcm_summary);
  });

  it("bounds qualification attempts and reuses the declared frozen task universe for campaign replay", async () => {
    const source = resolveExperienceReplayConfig(
      await example("source.native")
    );
    const memory = resolveExperienceReplayConfig(
      await example("memory.native")
    );
    const qualification = parseOracleQualificationManifest(
      await example("qualification")
    );
    const campaign = parseOracleCampaignDefinition(await example("campaign"));
    const sourceTasks = qualification.tasks.map((task) => task.taskDigest);
    const maximumAttempts = qualification.tasks.reduce(
      (total, task) => total + task.maximumAttempts,
      0
    );
    expect(maximumAttempts).toBe(3);
    expect(campaign.taskUniverseDigests).toEqual(sourceTasks);
    const generation = createOracleCorpusQualificationRunPlan(
      source,
      sourceTasks,
      qualification.manifestSha256,
      maximumAttempts
    );
    expect(generation).toMatchObject({
      kind: "oracle_corpus_qualification",
      codingAgentAttemptCount: 3,
      replayTargetTaskDigests: []
    });
    const replay = createOracleSeededCampaignRunPlan(
      memory,
      campaign.shardTaskDigests,
      "a".repeat(64),
      campaign.manifestSha256,
      "b".repeat(64)
    );
    expect(replay).toMatchObject({
      kind: "oracle_seeded_campaign",
      codingAgentAttemptCount: 1,
      replayAttemptsPerCondition: 1,
      modelPolicy: "configured-v1"
    });
  });

  it("routes separate common jobs to existing qualification and campaign protocols with bounded nested capacity", async () => {
    const source = parseBenchmarkConfig(await example("source"));
    const memory = parseBenchmarkConfig(await example("memory"));
    expect(source.benchmarks[0]).toMatchObject({
      suite: "experience-replay",
      mode: "run",
      config: "terminal-bench-4-source.native.json",
      options: { protocol: "oracle-qualify", "codex-subscription": false }
    });
    expect(memory.benchmarks[0]).toMatchObject({
      suite: "experience-replay",
      mode: "run",
      config: "terminal-bench-4-memory.native.json",
      options: { protocol: "oracle-campaign", "codex-subscription": false }
    });
    expect(source.benchmarks[0]!.options?.["oracle-corpus"]).toBe(
      memory.benchmarks[0]!.options?.["oracle-corpus"]
    );
    expect(source.limits.max_total_model_sessions).toBe(7);
    expect(memory.limits.max_sessions_per_harness).toEqual({
      claude: 1,
      codex: 6
    });
  });

  it.each(["source", "memory"])(
    "requires real private inputs before %s example planning",
    async (name) => {
      await expect(
        resolveBenchmarkPlan(fileURLToPath(exampleUrl(name)), process.cwd())
      ).rejects.toThrow(/ENOENT/u);
    }
  );
});
