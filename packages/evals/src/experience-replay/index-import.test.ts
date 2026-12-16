import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runExperienceReplayCli } from "./index.js";
import {
  sanitizeAtifTrajectory,
  type HarborFreezeManifest
} from "./atif/index.js";
import { buildOracleCorpus } from "./oracle-corpus.js";
import {
  persistOracleCorpusArtifact,
  type OracleCorpusArtifactIdentity
} from "./oracle-corpus-artifact.js";
import { canonicalJson } from "./core/hash.js";
import type { SourcePathPolicy } from "./source-path-policy.js";
import type { preflightExperienceReplay } from "./preflight.js";
import type { runExperienceReplay } from "./coordinator.js";
import {
  createOracleSeededCampaignRunPlan,
  createOracleSeededRepeatedStudyRunPlan,
  verifyExperienceReplayRunPlan
} from "./core/index.js";

const boundary = vi.hoisted(() => ({
  preflight: vi.fn<typeof preflightExperienceReplay>(),
  execute: vi.fn<typeof runExperienceReplay>()
}));
vi.mock("./preflight.js", async (original) => ({
  ...(await original<typeof import("./preflight.js")>()),
  preflightExperienceReplay: boundary.preflight
}));
vi.mock("./coordinator.js", async (original) => ({
  ...(await original<typeof import("./coordinator.js")>()),
  runExperienceReplay: boundary.execute
}));
vi.mock("./runtime-options.js", async (original) => ({
  ...(await original<typeof import("./runtime-options.js")>()),
  createCliExperienceReplayDependencies: () => ({})
}));

const roots: string[] = [];
afterEach(async () => {
  boundary.preflight.mockReset();
  boundary.execute.mockReset();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const digest = (value: string) => `sha256:${sha(value)}`;

const fixture = async () => {
  const root = await mkdtemp(path.join(tmpdir(), "koed-cli-audited-import-"));
  roots.push(root);
  const preflightModule =
    await vi.importActual<typeof import("./preflight.js")>("./preflight.js");
  const configPath = path.join(root, "config.json");
  const rawConfig = JSON.parse(
    await readFile(
      new URL("./fixtures/smoke.config.json", import.meta.url),
      "utf8"
    )
  ) as Record<string, unknown>;
  rawConfig.output_dir = path.join(root, "run");
  await writeFile(configPath, JSON.stringify(rawConfig));
  const config = await preflightModule.loadExperienceReplayConfig(configPath);
  const base = await preflightModule.preflightExperienceReplay({ config });
  const task = {
    name: "terminal-bench/synthetic-cli",
    task_digest: digest("task"),
    harbor_task_checksum: digest("package"),
    source_path: "tasks/synthetic-cli",
    category: "synthetic",
    expert_time_quartile: 0,
    expert_time_seconds: 1,
    agent_timeout_seconds: 60,
    verifier_timeout_seconds: 30,
    resource_class: "synthetic-cpu",
    primary_reward: {
      field: "reward",
      minimum: 0,
      maximum: 1,
      success: { operator: "equals" as const, value: 1 }
    }
  };
  const taskImage = {
    taskName: task.name,
    taskDigest: task.task_digest,
    immutableReference: `registry.example/task@${digest("image")}`,
    imageId: digest("image"),
    contentDigest: digest("image"),
    resolvedBaseImageDigests: [digest("base")],
    dockerfileSha256: digest("dockerfile"),
    dockerVersion: "Docker fixture",
    buildkitVersion: "BuildKit fixture",
    provenanceSha256: digest("provenance"),
    attestationHash: sha("attestation")
  };
  const brief = "Preserve the public parser boundary.";
  const message = "Added tests/public_regression.py";
  const raw = JSON.stringify({
    schema_version: "ATIF-v1.7",
    agent: { name: "codex", version: "fixture-source" },
    steps: [
      { step_id: 1, source: "system", message: brief },
      { step_id: 2, source: "user", message: "Repair the parser." },
      { step_id: 3, source: "agent", message }
    ]
  });
  const sourcePathPolicy: SourcePathPolicy = {
    schemaVersion: "koed-source-path-policy-v1",
    taskDigest: task.task_digest,
    agentImage: taskImage.immutableReference,
    verifierImage: `registry.example/verifier@${digest("verifier")}`,
    publicAgentRoot: "/app",
    publicTestRoots: ["/app/tests"],
    review: "public-agent-image-paths-no-verifier-mounts-or-symlinks",
    captureAudit: {
      schemaVersion: "koed-source-capture-audit-v1",
      reviewNonce: "a".repeat(32),
      captureSha256: sha(raw),
      taskDigest: task.task_digest,
      agentImage: taskImage.immutableReference,
      verifierImage: `registry.example/verifier@${digest("verifier")}`,
      review:
        "operator-reviewed-exact-capture-public-paths-cwd-image-no-verifier-mounts-or-symlinks",
      entries: [
        {
          jsonPointer: "/steps/2/message",
          stringSha256: sha(message),
          lexemeStart: message.indexOf("tests/"),
          pathLexeme: "tests/public_regression.py",
          canonicalPublicPath: "/app/tests/public_regression.py"
        }
      ]
    }
  };
  const freezeManifest: HarborFreezeManifest = {
    schema_version: "koed-harbor-freeze-v1",
    adapter: {
      name: "harbor-codex",
      version: "0.21.0",
      commit: "64afbbcb62165950301e1a6407c729aa26d844ff",
      raw_reasoning_capture_disabled: true
    },
    source_attempt: { trial_id: "source-fixture", task_name: task.name },
    lifecycle: (
      [
        "agent_started",
        "agent_ended",
        "trajectory_materialized",
        "verification_started"
      ] as const
    ).map((event, index) => ({
      ordinal: index + 1,
      event,
      timestamp: `2026-08-12T00:00:0${index}Z`
    })),
    cutoff: {
      agent_last_native_event_ordinal: 3,
      step_identities: [1, 2, 3].map((ordinal) => ({
        step_id: ordinal,
        identity_sha256: digest(`${ordinal}:${ordinal}`),
        last_native_event_ordinal: ordinal
      }))
    },
    frozen_artifact: {
      relative_path: "source/frozen-trajectory.json",
      sha256: digest(raw),
      size_bytes: Buffer.byteLength(raw),
      file_identity: { device: 1, inode: 2 }
    }
  };
  const source = {
    taskDigest: task.task_digest,
    sourceAttemptId: "source-fixture",
    passed: true as const,
    reward: 1,
    expectedSuccessValue: 1,
    failureCategory: null,
    sanitization: sanitizeAtifTrajectory(raw, {
      taskDigest: task.task_digest,
      sourceAttemptId: "source-fixture",
      sourcePathPolicy,
      freezeManifest,
      countEmbeddingTokens: () => 1
    })
  };
  const identity: OracleCorpusArtifactIdentity = {
    model: "source-model",
    reasoningEffort: "high",
    task: { name: task.name, digest: task.task_digest },
    codex: { version: "fixture-source" },
    taskImage,
    sanitizer: { name: "koed-atif-sanitizer", version: "ATIF-v1.7" },
    sourcePathPolicy
  };
  const collectionRoot = path.join(root, "corpora");
  await mkdir(collectionRoot, { mode: 0o700 });
  const corpusDirectory = path.join(collectionRoot, "task");
  const artifact = await persistOracleCorpusArtifact(
    {
      corpusDirectory,
      repositoryRoot: preflightModule.EXPERIENCE_REPLAY_REPOSITORY_ROOT
    },
    {
      identity,
      oracleBrief: brief,
      source,
      corpus: buildOracleCorpus({
        oracleBrief: brief,
        oracleBriefSha256: sha(brief),
        source
      })
    }
  );
  const campaignPath = path.join(root, "campaign.json");
  await writeFile(
    campaignPath,
    JSON.stringify({
      schema_version: "koed-oracle-campaign-definition-v1",
      campaign_id: "fixture-campaign",
      task_universe_digests: [task.task_digest],
      shard_id: "fixture-shard",
      shard_task_digests: [task.task_digest],
      reference_score: 0.208
    }),
    { mode: 0o600 }
  );
  const planConfig = {
    ...config,
    profile: "full" as const,
    model_policy: "configured-v1" as const
  };
  boundary.preflight.mockImplementation(
    async (
      input: Parameters<typeof preflightModule.preflightExperienceReplay>[0]
    ) => ({
      ...base,
      pins: { ...base.pins, selectedTasks: [task] },
      recordedRunAttestation: { taskImages: [taskImage] },
      runPlan:
        input.executionKind === "oracle_seeded_campaign"
          ? createOracleSeededCampaignRunPlan(
              planConfig,
              [task.task_digest],
              input.oracleCorpusCollectionManifestSha256!,
              input.oracleCampaignDefinitionSha256!,
              sha("protocol")
            )
          : createOracleSeededRepeatedStudyRunPlan(
              planConfig,
              task.task_digest,
              artifact.attestationSha256,
              1
            )
    })
  );
  boundary.execute.mockImplementation(async (_config, options) => {
    const admitted = options?.preflight;
    if (!admitted) throw new Error("Missing executable preflight plan");
    verifyExperienceReplayRunPlan(admitted.runPlan);
    return {
      runDirectory: config.output_dir,
      replayAttemptCount: admitted.runPlan.codingAgentAttemptCount,
      reportPath: path.join(config.output_dir, "report/summary.json"),
      productPathExercised: true
    };
  });
  return {
    root,
    configPath,
    corpusDirectory,
    collectionRoot,
    campaignPath,
    artifact,
    taskImage,
    base
  };
};

describe("CLI audited source imports", () => {
  it.each(["repeated", "campaign"] as const)(
    "imports the complete original audited source identity for %s execution",
    async (kind) => {
      const f = await fixture();
      const args =
        kind === "campaign"
          ? [
              "--oracle-campaign",
              "--oracle-campaign-manifest",
              f.campaignPath,
              "--oracle-corpus",
              f.collectionRoot
            ]
          : ["--oracle-repeated-study", "--oracle-corpus", f.corpusDirectory];
      await expect(
        runExperienceReplayCli(
          ["preflight", "--config", f.configPath, ...args],
          { environment: {} }
        )
      ).resolves.toMatchObject({
        executionKind:
          kind === "campaign"
            ? "oracle_seeded_campaign"
            : "oracle_seeded_repeated_study",
        codingAgentAttempts: kind === "campaign" ? 1 : 4
      });
      await expect(
        runExperienceReplayCli(["run", "--config", f.configPath, ...args], {
          environment: {}
        })
      ).resolves.toMatchObject({
        replayAttemptCount: kind === "campaign" ? 1 : 4
      });
      const options = boundary.execute.mock.calls[0]![1]!;
      const imported =
        kind === "campaign"
          ? options.oracleCorpusArtifactEntries!.get(
              f.artifact.identity.task.digest
            )
          : options.oracleCorpusArtifactEntry;
      if (!imported) throw new Error("Missing imported artifact");
      expect(imported).toEqual(f.artifact);
      expect(
        imported.identity.sourcePathPolicy!.captureAudit!.captureSha256
      ).toBe(f.artifact.source.sanitization.manifest.inputSha256);
      expect(
        boundary.preflight.mock.calls.every(
          ([input]) => input.requireRunnable === true
        )
      ).toBe(true);
    }
  );

  it("retains task-image identity mismatch rejection before campaign execution", async () => {
    const f = await fixture();
    const admitted = await boundary.preflight({
      config: f.base.config,
      executionKind: "oracle_seeded_campaign",
      oracleCorpusCollectionManifestSha256: sha("collection"),
      oracleCampaignDefinitionSha256: sha("campaign")
    });
    boundary.preflight.mockResolvedValue({
      ...admitted,
      recordedRunAttestation: {
        taskImages: [{ ...f.taskImage, dockerVersion: "different runtime" }]
      }
    });
    await expect(
      runExperienceReplayCli(
        [
          "run",
          "--config",
          f.configPath,
          "--oracle-campaign",
          "--oracle-campaign-manifest",
          f.campaignPath,
          "--oracle-corpus",
          f.collectionRoot
        ],
        { environment: {} }
      )
    ).rejects.toThrow(/identity mismatch/);
    expect(boundary.execute).not.toHaveBeenCalled();
  });

  it("rejects a reattested artifact whose brief no longer matches its source before execution", async () => {
    const f = await fixture();
    const modified = { ...f.artifact, oracleBrief: "Different guidance." };
    const body: Record<string, unknown> = { ...modified };
    delete body.attestationSha256;
    modified.attestationSha256 = sha(canonicalJson(body));
    await writeFile(
      path.join(f.corpusDirectory, "oracle-corpus-artifact.json"),
      JSON.stringify(modified),
      { mode: 0o600 }
    );
    await expect(
      runExperienceReplayCli(
        [
          "run",
          "--config",
          f.configPath,
          "--oracle-repeated-study",
          "--oracle-corpus",
          f.corpusDirectory
        ],
        { environment: {} }
      )
    ).rejects.toMatchObject({
      message: "Oracle corpus artifact is corrupt",
      cause: {
        message: "Oracle brief does not match its SHA-256"
      }
    });
    expect(boundary.execute).not.toHaveBeenCalled();
  });
});
