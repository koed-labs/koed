import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashFile } from "../benchmark/provenance.js";
import { hashValue } from "../benchmark/provenance.js";
import { referenceSourceSha256 } from "../beam/product.js";
import { longMemEvalSourceSessions } from "./prepared-qa.js";
import type { ReferenceProductOptions } from "./product.js";
import {
  LONGMEMEVAL_PINS,
  type loadPinnedLongMemEvalPilot
} from "./longmemeval.js";
import {
  resolveLongMemEvalRetrievalConfig,
  retrievalConfigSchema
} from "./retrieval-config.js";
import {
  runLongMemEvalRetrievalCli,
  type RetrievalCliDependencies
} from "./retrieval-cli.js";

const directories: string[] = [];
interface TestReport {
  rows: {
    questionId: string;
    score: { status: string; metrics: { recallAny: number }[] };
  }[];
  summary: {
    expected: number;
    overall: { recallAny: number }[] | null;
    completedOnly: unknown;
  };
  executionIntegrity: { status: string };
  ignoredOutsideSelected: number;
}
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
const sources = ["pilot-item-01", "pilot-item-02", "pilot-item-03"].map(
  (item_id) => ({
    schema: "koed-longmemeval-unlabelled-source-v1" as const,
    item_id,
    question: "Where?",
    question_date: "2026-01-01",
    haystack_dates: ["2025-01-01"],
    haystack_session_ids: ["session"],
    haystack_sessions: [[{ role: "user", content: "A synthetic memory" }]]
  })
);
const labels = sources.map((source, i) => ({
  itemId: source.item_id,
  question_id: `original-${i}${i === 2 ? "_abs" : ""}`,
  question_type: "single-session-user" as const,
  abstention: i === 2,
  answer: "EVALUATOR-SECRET",
  answer_session_ids: ["session"],
  turn_annotations: []
}));
const loadPilot = async () => ({ sources, labels, pins: LONGMEMEVAL_PINS });
async function fixture(lines: unknown[]) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "lme-retrieval-"));
  directories.push(directory);
  const rankings = path.join(directory, "rankings.jsonl");
  await writeFile(rankings, lines.map((row) => JSON.stringify(row)).join("\n"));
  const configFile = path.join(directory, "config.json");
  const raw = {
    schema_version: 1,
    benchmark: "longmemeval",
    evaluation_mode: "retrieval",
    dataset_directory: "data",
    output_directory: "results",
    backend: {
      type: "rankings-file",
      file: "rankings.jsonl",
      sha256: await hashFile(rankings),
      format: "upstream",
      granularity: "session",
      producer: {
        system: "synthetic",
        source_commit: "a".repeat(40),
        dataset_sha256: LONGMEMEVAL_PINS.datasetSha256,
        mode: "session"
      }
    }
  };
  await writeFile(configFile, JSON.stringify(raw));
  const containers = vi.fn(async () => {
    throw new Error("Unexpected services");
  });
  const lcm = vi.fn(async () => {
    throw new Error("Unexpected model");
  });
  const output = vi.fn();
  const deps = {
    resolve: (file: string) =>
      resolveLongMemEvalRetrievalConfig(file, {
        loadPilot: loadPilot as typeof loadPinnedLongMemEvalPilot
      }),
    containers,
    lcm,
    output
  } as unknown as Partial<RetrievalCliDependencies>;
  const result = async () => {
    const run = path.join(
      directory,
      "results",
      (await readdir(path.join(directory, "results")))[0]!
    );
    return {
      run,
      report: JSON.parse(
        await readFile(path.join(run, "retrieval-report.json"), "utf8")
      ) as TestReport
    };
  };
  return {
    directory,
    configFile,
    rankings,
    raw,
    deps,
    containers,
    lcm,
    output,
    result
  };
}
describe("retrieval-only runner", () => {
  it("plans without services or model processes and checks file hashes", async () => {
    const f = await fixture([]);
    const plans: { setup: { evaluator: Record<string, string> } }[] = [];
    f.deps.output = (text) => {
      plans.push(
        JSON.parse(text) as { setup: { evaluator: Record<string, string> } }
      );
    };
    expect(
      await runLongMemEvalRetrievalCli(
        ["--config", f.configFile, "--plan"],
        f.deps
      )
    ).toBe(0);
    expect(f.containers).not.toHaveBeenCalled();
    expect(f.lcm).not.toHaveBeenCalled();
    expect(Object.keys(plans[0]!.setup.evaluator)).toEqual([
      "retrieval-cli",
      "retrieval-metrics",
      "retrieval-config",
      "prepared-qa"
    ]);
    expect(
      Object.values(plans[0]!.setup.evaluator).every((hash) =>
        /^[a-f0-9]{64}$/.test(hash)
      )
    ).toBe(true);
    await writeFile(f.rankings, "changed");
    await expect(
      runLongMemEvalRetrievalCli(["--config", f.configFile, "--plan"], f.deps)
    ).rejects.toThrow("SHA-256");
  });
  it("accounts for every selected item in partial summaries without inventing durable observations", async () => {
    const f = await fixture(
      [0, 1].map((i) => ({
        question_id: `original-${i}`,
        retrieval_results: { ranked_items: [{ corpus_id: "session" }] }
      }))
    );
    const partials: TestReport[] = [];
    f.deps.output = (text) => {
      const progress = JSON.parse(text) as {
        phase: string;
        runDirectory: string;
      };
      if (progress.phase === "question-recorded")
        partials.push(
          JSON.parse(
            readFileSync(
              path.join(progress.runDirectory, "retrieval-report.json"),
              "utf8"
            )
          ) as TestReport
        );
    };
    expect(
      await runLongMemEvalRetrievalCli(["--config", f.configFile], f.deps)
    ).toBe(0);
    expect(partials.every((report) => report.summary.expected === 2)).toBe(
      true
    );
    expect(partials[0]!.rows).toHaveLength(1);
    expect(partials[0]!.summary.overall).toBeNull();
    expect(partials[1]!.summary.overall).toBeNull();
    expect(partials[2]!.summary.overall).not.toBeNull();
  });
  it("rejects config and rankings symlinks whose targets are inside Git", async () => {
    const f = await fixture([]);
    const checkout = path.join(f.directory, "checkout");
    await mkdir(path.join(checkout, ".git"), { recursive: true });
    const configTarget = path.join(checkout, "config.json");
    await writeFile(configTarget, JSON.stringify(f.raw));
    const configLink = path.join(f.directory, "config-link.json");
    await symlink(configTarget, configLink);
    await expect(
      runLongMemEvalRetrievalCli(["--config", configLink, "--plan"], f.deps)
    ).rejects.toThrow("outside Git");
    const rankingsTarget = path.join(checkout, "rankings.jsonl");
    await writeFile(rankingsTarget, "");
    const rankingsLink = path.join(f.directory, "rankings-link.jsonl");
    await symlink(rankingsTarget, rankingsLink);
    await writeFile(
      f.configFile,
      JSON.stringify({
        ...f.raw,
        backend: { ...f.raw.backend, file: rankingsLink }
      })
    );
    await expect(
      runLongMemEvalRetrievalCli(["--config", f.configFile, "--plan"], f.deps)
    ).rejects.toThrow("outside Git");
    expect(f.containers).not.toHaveBeenCalled();
    expect(f.lcm).not.toHaveBeenCalled();
  });
  it("distinguishes empty, missing and excluded and retains failures on resume", async () => {
    const f = await fixture([
      { question_id: "original-0", retrieval_results: { ranked_items: [] } },
      {
        question_id: "foreign",
        retrieval_results: { ranked_items: [{ corpus_id: "foreign-gold" }] },
        answer: "IGNORE"
      }
    ]);
    expect(
      await runLongMemEvalRetrievalCli(["--config", f.configFile], f.deps)
    ).toBe(1);
    const { run, report } = await f.result();
    expect(
      report.rows
        .map((row: { score: { status: string } }) => row.score.status)
        .sort()
    ).toEqual(["excluded", "scored", "unavailable"]);
    expect(report.summary.overall).toBeNull();
    expect(report.ignoredOutsideSelected).toBe(1);
    expect(
      report.rows.find(
        (row: { questionId: string }) => row.questionId === "original-0"
      )?.score.metrics[0]?.recallAny
    ).toBe(0);
    expect(
      await runLongMemEvalRetrievalCli(
        ["--config", f.configFile, "--resume", run],
        f.deps
      )
    ).toBe(1);
    expect((await f.result()).report.rows).toEqual(report.rows);
    expect(f.containers).not.toHaveBeenCalled();
    expect(f.lcm).not.toHaveBeenCalled();
  });
  it("rejects duplicate original question IDs before importing", async () => {
    const f = await fixture([
      { question_id: "original-0" },
      { question_id: "original-0" }
    ]);
    expect(
      await runLongMemEvalRetrievalCli(["--config", f.configFile], f.deps)
    ).toBe(1);
    expect((await f.result()).report.summary.overall).toBeNull();
  });
  it("routes native retrieval through prepared product, snapshots before close, and excludes abstention queries", async () => {
    const f = await fixture([]);
    const config = retrievalConfigSchema.parse({
      ...f.raw,
      dataset_directory: path.join(f.directory, "data"),
      output_directory: path.join(f.directory, "results"),
      backend: {
        type: "koed-api",
        runtime_manifest: "/private/runtime",
        service_profile: "/private/services",
        auth_descriptor: "/private/auth",
        auth_grant: "test",
        lcm: { model: "gpt-6-luna" }
      }
    });
    const retrieve = vi.fn(async () => ({
      status: "available",
      sourceSessionIds: ["session"],
      returnedTextBytes: 12,
      hits: [],
      metadata: {}
    }));
    const close = vi.fn(async () => {});
    const cleanup = vi.fn(async () => ({ removed: true }));
    const product = vi.fn(async (input: ReferenceProductOptions) => {
      expect(JSON.stringify(input.sourceSessions)).not.toContain(
        "EVALUATOR-SECRET"
      );
      if (input.restore)
        await input.restore.restoreDatabase("synthetic-restore-url");
      return {
        retrieveSourceSessions: retrieve,
        databaseUrl: "synthetic",
        state: { fixture: true },
        preparation: { fixture: true },
        close
      };
    });
    const deps = {
      ...f.deps,
      resolve: async () => ({
        config,
        sources,
        labels,
        setup: { fixture: true },
        runtime: {
          source: {
            repository_commit: "fixture",
            repository_fingerprint: "fixture",
            execution_fingerprint: "fixture"
          },
          binaries: { codex: { path: "/synthetic/codex" } }
        },
        services: { embedding: { model_artifact_sha256: "a".repeat(64) } }
      }),
      provenance: async () => ({
        repository_commit: "fixture",
        source_fingerprint: "fixture",
        execution_fingerprint: "fixture"
      }),
      product,
      containers: async () => ({
        backend: { isolation: "synthetic" },
        services: { hostEnvironment: {} },
        dumpDatabase: async (_url: string, file: string) => {
          await writeFile(file, "synthetic dump");
        },
        close: cleanup
      }),
      backend: async (_backend: unknown, task: () => Promise<unknown>) => task()
    } as unknown as Partial<RetrievalCliDependencies>;
    expect(
      await runLongMemEvalRetrievalCli(["--config", f.configFile], deps)
    ).toBe(0);
    expect(product).toHaveBeenCalledTimes(2);
    expect(retrieve).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(f.lcm).not.toHaveBeenCalled();
    expect(retrieve).toHaveBeenCalledWith("Where?", { candidateLimit: 50 });
    expect((await f.result()).report.summary.overall?.[0]?.recallAny).toBe(1);
    config.output_directory = path.join(f.directory, "failed-results");
    retrieve.mockRejectedValue(new Error("Synthetic native query failure"));
    expect(
      await runLongMemEvalRetrievalCli(["--config", f.configFile], deps)
    ).toBe(1);
    expect(close).toHaveBeenCalledTimes(4);
    expect(cleanup).toHaveBeenCalledTimes(2);
    const failedRun = path.join(
      config.output_directory,
      (await readdir(config.output_directory))[0]!
    );
    const failedReport = JSON.parse(
      await readFile(path.join(failedRun, "retrieval-report.json"), "utf8")
    ) as TestReport;
    expect(
      failedReport.rows.filter(
        (row: { score: { status: string } }) => row.score.status === "failed"
      )
    ).toHaveLength(2);
    expect(failedReport.summary.overall).toBeNull();
    expect(
      await runLongMemEvalRetrievalCli(
        ["--config", f.configFile, "--resume", failedRun],
        deps
      )
    ).toBe(1);
    expect(product).toHaveBeenCalledTimes(4);
    expect(cleanup).toHaveBeenCalledTimes(2);
    config.output_directory = path.join(f.directory, "invalid-results");
    retrieve.mockResolvedValue({
      status: "available",
      sourceSessionIds: ["session"],
      returnedTextBytes: 12,
      hits: [],
      metadata: {}
    });
    const provenance = vi
      .fn()
      .mockResolvedValueOnce({
        repository_commit: "fixture",
        source_fingerprint: "fixture",
        execution_fingerprint: "fixture"
      })
      .mockResolvedValueOnce({
        repository_commit: "fixture",
        source_fingerprint: "changed",
        execution_fingerprint: "fixture"
      });
    expect(
      await runLongMemEvalRetrievalCli(["--config", f.configFile], {
        ...deps,
        provenance
      })
    ).toBe(1);
    const invalidRun = path.join(
      config.output_directory,
      (await readdir(config.output_directory))[0]!
    );
    const invalidReport = JSON.parse(
      await readFile(path.join(invalidRun, "retrieval-report.json"), "utf8")
    ) as TestReport;
    expect(invalidReport.executionIntegrity.status).toBe("invalid");
    expect(
      invalidReport.rows.filter((row) => row.score.status === "scored")
    ).toHaveLength(2);
    expect(invalidReport.summary.overall).toBeNull();
    expect(invalidReport.summary.completedOnly).toBeNull();
    const producer = path.join(f.directory, "qa-producer");
    await mkdir(producer);
    const source = {
      repository_commit: "fixture",
      source_fingerprint: "fixture",
      execution_fingerprint: "fixture"
    };
    const runtime = {
      source: {
        repository_commit: "fixture",
        repository_fingerprint: "fixture",
        execution_fingerprint: "fixture"
      },
      binaries: { codex: { path: "/synthetic/codex" } }
    };
    const services = { embedding: { model_artifact_sha256: "a".repeat(64) } };
    if (config.backend.type !== "koed-api")
      throw new Error("Expected native config");
    const qaConfiguration = {
      benchmark: "longmemeval",
      arms: ["koed"],
      lcm: config.backend.lcm
    };
    const qaSetup = {
      configuration: qaConfiguration,
      source,
      runtime,
      services,
      dataset: { selectedQuestionIds: sources.map((source) => source.item_id) }
    };
    const qaSetupHash = hashValue(qaSetup);
    const preparations: Record<string, unknown> = {};
    const saveProducer = async (file: string, value: unknown) => {
      await writeFile(path.join(producer, file), JSON.stringify(value));
    };
    for (const item of sources) {
      const sourceSessions = longMemEvalSourceSessions(item);
      const preparation = {
        transformation: sourceSessions.transformation,
        benchmark: "longmemeval",
        embeddingArtifactHash: services.embedding.model_artifact_sha256,
        projectedEventIds: [`event-${item.item_id}`],
        sourceSessionMappings: [
          {
            position: 0,
            sourceSessionId: "session",
            sessionId: `session-${item.item_id}`,
            projectedEventIds: [`event-${item.item_id}`]
          }
        ]
      };
      preparations[item.item_id] = { ...preparation, restored: false };
      const prefix = `histories/${hashValue(item.item_id)}`;
      await mkdir(path.join(producer, prefix), { recursive: true });
      await writeFile(
        path.join(producer, prefix, "prepared-memory.dump"),
        "synthetic producer dump"
      );
      await saveProducer(`${prefix}/prepared-state.private.json`, {
        version: 1,
        userId: "user",
        apiToken: "token",
        pepper: "pepper",
        projectId: "project",
        historySha256: referenceSourceSha256(sourceSessions),
        preparation
      });
      await saveProducer(`${prefix}/prepared-database.json`, {
        setupHash: qaSetupHash,
        historySha256: hashValue(sourceSessions),
        sha256: await hashFile(
          path.join(producer, prefix, "prepared-memory.dump")
        )
      });
      await saveProducer(`${prefix}/preparation-attempt.json`, {
        setupHash: qaSetupHash,
        historyId: item.item_id,
        status: "completed"
      });
    }
    await saveProducer("resolved-config.json", qaConfiguration);
    await saveProducer("encryption-key.private.json", {
      key: Buffer.alloc(32, 7).toString("base64")
    });
    await saveProducer("reference-run.json", {
      schemaVersion: "koed-reference-memory-run-v1",
      runId: "producer",
      setupHash: qaSetupHash,
      setup: qaSetup,
      status: "completed"
    });
    await saveProducer("native-report.json", {
      schemaVersion: "koed-reference-memory-report-v1",
      runId: "producer",
      setupHash: qaSetupHash,
      setup: qaSetup,
      status: "completed",
      rows: sources.map((item) => ({
        id: `${item.item_id}-koed`,
        questionId: item.item_id,
        historyId: item.item_id,
        arm: "koed",
        status: "completed"
      })),
      preparations,
      usage: { calls: [] }
    });
    config.backend.prepared_qa_run = producer;
    config.output_directory = path.join(f.directory, "reused-results");
    const restoreDatabase = vi.fn(async () => {});
    const dumpDatabase = vi.fn(async () => {
      throw new Error("Reuse must not prepare a new dump");
    });
    const reuseDeps = {
      ...deps,
      containers: async () => ({
        backend: { isolation: "synthetic" },
        services: { hostEnvironment: {} },
        restoreDatabase,
        dumpDatabase,
        close: cleanup
      })
    } as unknown as Partial<RetrievalCliDependencies>;
    const before = product.mock.calls.length;
    expect(
      await runLongMemEvalRetrievalCli(
        ["--config", f.configFile, "--plan"],
        reuseDeps
      )
    ).toBe(0);
    expect(product.mock.calls.length).toBe(before);
    expect(
      await runLongMemEvalRetrievalCli(["--config", f.configFile], reuseDeps)
    ).toBe(0);
    expect(restoreDatabase).toHaveBeenCalledTimes(2);
    expect(dumpDatabase).not.toHaveBeenCalled();
    expect(f.lcm).not.toHaveBeenCalled();
    const restoredInput = product.mock.calls.at(-1)![0];
    expect(restoredInput.restore?.state.version).toBe(1);
    expect(restoredInput.environment.API_DATA_ENCRYPTION_KEY).toBe(
      Buffer.alloc(32, 7).toString("base64")
    );
    await expect(
      restoredInput.runtimeDependencies!.runLcmJobs!({} as never)
    ).rejects.toThrow("prohibits fresh LCM");
  });
});
