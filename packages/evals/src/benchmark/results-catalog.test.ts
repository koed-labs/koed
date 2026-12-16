import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { catalogBenchmarkResults } from "./results-catalog.js";
import { hashValue } from "./provenance.js";

const roots: string[] = [];
async function root() {
  const directory = await mkdtemp(path.join(tmpdir(), "koed-results-"));
  roots.push(directory);
  return directory;
}
async function json(directory: string, name: string, value: unknown) {
  await writeFile(path.join(directory, name), JSON.stringify(value));
}
async function beam(parent: string, id: string, status: string, date: string) {
  const directory = path.join(parent, id);
  await mkdir(directory);
  await json(directory, "beam-run.json", {
    schemaVersion: "koed-beam-pilot-run-v1",
    runId: id,
    setupHash: "fixture-hash",
    status,
    startedAt: date,
    ...(status === "completed"
      ? { endedAt: date, reportPath: "native-report.json" }
      : {}),
    setup: { model: "pinned-model", datasetSha256: "pinned-dataset" }
  });
  if (status === "completed")
    await json(directory, "native-report.json", {
      schemaVersion: "koed-beam-pilot-report-v1",
      runId: id,
      setupHash: "fixture-hash",
      status: "completed",
      rows: []
    });
  return directory;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
async function retrieval(parent: string, id = "retrieval") {
  const directory = path.join(parent, id);
  await mkdir(directory);
  const setup = {
    protocol: "koed-longmemeval-retrieval-pilot-v1",
    configuration: { benchmark: "longmemeval", evaluation_mode: "retrieval" },
    selectedQuestionIds: ["item-1", "item-2"]
  };
  const manifest = {
    schemaVersion: "koed-retrieval-run-v1",
    runId: id,
    setupHash: hashValue(setup),
    setup,
    status: "completed",
    firstStartedAt: "2026-01-03T00:00:00Z",
    executionIntegrity: { status: "valid" },
    endedAt: "2026-01-03T01:00:00Z"
  };
  const report = {
    schemaVersion: "koed-retrieval-report-v1",
    runId: id,
    setupHash: manifest.setupHash,
    status: "completed",
    executionIntegrity: { status: "valid" },
    rows: [
      {
        itemId: "item-1",
        questionId: "q1",
        score: { questionId: "q1", status: "scored" }
      },
      {
        itemId: "item-2",
        questionId: "q2_abs",
        score: { questionId: "q2_abs", status: "excluded" }
      }
    ],
    summary: { expected: 1, completed: 1, excludedAbstentions: 1 }
  };
  await json(directory, "retrieval-run.json", manifest);
  await json(directory, "retrieval-report.json", report);
  return { directory, manifest, report };
}
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

describe("benchmark results catalog", () => {
  it("requires matching valid execution integrity for completed retrieval results", async () => {
    const directory = await root();
    const run = await retrieval(directory);
    for (const [manifestIntegrity, reportIntegrity] of [
      [undefined, undefined],
      [{ status: "valid" }, undefined],
      [undefined, { status: "valid" }],
      [
        { status: "invalid", reason: "Synthetic source mismatch" },
        { status: "invalid", reason: "Synthetic source mismatch" }
      ],
      [
        { status: "valid" },
        { status: "invalid", reason: "Synthetic source mismatch" }
      ],
      [{ status: "invalid" }, { status: "valid" }],
      [
        { status: "valid", reason: "first" },
        { status: "valid", reason: "different" }
      ]
    ]) {
      await json(run.directory, "retrieval-run.json", {
        ...run.manifest,
        executionIntegrity: manifestIntegrity
      });
      await json(run.directory, "retrieval-report.json", {
        ...run.report,
        executionIntegrity: reportIntegrity
      });
      const result = await catalogBenchmarkResults(directory);
      expect(result.entries[0]?.status).toBe("invalid");
      expect(result.suites[0]?.latest_completed_result).toBeNull();
    }
  });

  it("catalogs retrieval with complete selected coverage including excluded abstentions", async () => {
    const directory = await root();
    const run = await retrieval(directory);
    const result = await catalogBenchmarkResults(directory);
    expect(result.entries[0]).toMatchObject({
      format: "reference-retrieval",
      evaluation_mode: "retrieval",
      suites: ["longmemeval"],
      status: "completed",
      started_at: run.manifest.firstStartedAt,
      setup: [path.join(run.directory, "retrieval-run.json")],
      reports: [path.join(run.directory, "retrieval-report.json")]
    });
    expect(result.suites).toEqual([
      {
        suite: "longmemeval",
        evaluation_mode: "retrieval",
        latest_attempt: run.directory,
        latest_completed_result: run.directory
      }
    ]);
  });

  it("keeps retrieval and QA latest-completed groups independent", async () => {
    const directory = await root();
    const run = await retrieval(directory);
    const qa = path.join(directory, "qa");
    await mkdir(qa);
    await json(qa, "reference-run.json", {
      schemaVersion: "koed-reference-memory-run-v1",
      runId: "qa",
      setupHash: "qa-hash",
      status: "completed",
      startedAt: "2026-01-01T00:00:00Z",
      endedAt: "2026-01-01T01:00:00Z",
      setup: { suite: "longmemeval" }
    });
    await json(qa, "native-report.json", {
      schemaVersion: "koed-reference-memory-report-v1",
      runId: "qa",
      setupHash: "qa-hash",
      status: "completed",
      rows: [{ id: "qa-item", status: "completed" }],
      summary: { expected: 1 }
    });
    const result = await catalogBenchmarkResults(directory);
    expect(result.suites).toEqual([
      {
        suite: "longmemeval",
        evaluation_mode: "retrieval",
        latest_attempt: run.directory,
        latest_completed_result: run.directory
      },
      { suite: "longmemeval", latest_attempt: qa, latest_completed_result: qa }
    ]);
    expect(
      result.entries.find((entry) => entry.directory === qa)
    ).not.toHaveProperty("evaluation_mode");
  });

  it("rejects retrieval report identity errors and false completed coverage", async () => {
    const directory = await root();
    const run = await retrieval(directory);
    const first = run.report.rows[0]!;
    for (const report of [
      { ...run.report, runId: "other" },
      { ...run.report, setupHash: "other" },
      { ...run.report, rows: [first] },
      { ...run.report, rows: [first, first] },
      {
        ...run.report,
        rows: [first, { ...run.report.rows[1]!, itemId: "unknown" }]
      },
      {
        ...run.report,
        rows: [first, { ...run.report.rows[1]!, questionId: "q1" }]
      },
      {
        ...run.report,
        rows: [
          { ...first, score: { questionId: "other", status: "scored" } },
          run.report.rows[1]!
        ]
      },
      {
        ...run.report,
        rows: [
          { ...first, score: { questionId: "q1", status: "failed" } },
          run.report.rows[1]!
        ]
      },
      {
        ...run.report,
        rows: [
          { ...first, score: { questionId: "q1", status: "unavailable" } },
          run.report.rows[1]!
        ]
      },
      {
        ...run.report,
        rows: [
          { ...first, score: { questionId: "q1", status: "excluded" } },
          run.report.rows[1]!
        ]
      },
      { ...run.report, status: "partial" }
    ]) {
      await json(run.directory, "retrieval-report.json", report);
      const result = await catalogBenchmarkResults(directory);
      expect(result.entries[0]?.status).toBe("invalid");
      expect(result.suites[0]?.latest_completed_result).toBeNull();
    }
  });

  it("validates retrieval setup identity and requires completed report/timestamps", async () => {
    const directory = await root();
    const run = await retrieval(directory);
    const duplicateSetup = {
      ...run.manifest.setup,
      selectedQuestionIds: ["item-1", "item-1"]
    };
    for (const manifest of [
      { ...run.manifest, setupHash: "changed" },
      {
        ...run.manifest,
        setup: duplicateSetup,
        setupHash: hashValue(duplicateSetup)
      },
      { ...run.manifest, firstStartedAt: "invalid" },
      {
        ...run.manifest,
        firstStartedAt: undefined,
        startedAt: run.manifest.firstStartedAt
      },
      { ...run.manifest, endedAt: undefined }
    ]) {
      await json(run.directory, "retrieval-run.json", manifest);
      expect(
        (await catalogBenchmarkResults(directory)).entries[0]?.status
      ).toBe("invalid");
    }
    await json(run.directory, "retrieval-run.json", run.manifest);
    await rm(path.join(run.directory, "retrieval-report.json"));
    expect((await catalogBenchmarkResults(directory)).entries[0]?.status).toBe(
      "invalid"
    );
    await json(run.directory, "retrieval-run.json", {
      ...run.manifest,
      status: "running",
      endedAt: undefined
    });
    expect((await catalogBenchmarkResults(directory)).entries[0]?.status).toBe(
      "running"
    );
    await json(run.directory, "retrieval-run.json", {
      ...run.manifest,
      status: "failed"
    });
    await json(run.directory, "retrieval-report.json", {
      ...run.report,
      status: "partial",
      rows: [run.report.rows[0]!]
    });
    expect((await catalogBenchmarkResults(directory)).entries[0]?.status).toBe(
      "failed"
    );
  });

  it("discovers reference pilots with bound report coverage and setup identities", async () => {
    const directory = await root();
    const run = path.join(directory, "reference-pilot");
    await mkdir(run);
    await json(run, "reference-run.json", {
      schemaVersion: "koed-reference-memory-run-v1",
      runId: "reference-pilot",
      setupHash: "setup-identity",
      status: "completed",
      startedAt: "2026-01-01T00:00:00Z",
      endedAt: "2026-01-01T01:00:00Z",
      setup: { suite: "memoryagentbench" }
    });
    const report = {
      schemaVersion: "koed-reference-memory-report-v1",
      runId: "reference-pilot",
      setupHash: "setup-identity",
      status: "completed",
      rows: [{ id: "question-koed", status: "completed" }],
      summary: { expected: 1 }
    };
    await json(run, "native-report.json", report);
    const result = await catalogBenchmarkResults(directory);
    expect(result.entries[0]).toMatchObject({
      format: "reference-memory",
      status: "completed",
      suites: ["memoryagentbench"]
    });
    await json(run, "native-report.json", {
      ...report,
      summary: { expected: 2 }
    });
    expect((await catalogBenchmarkResults(directory)).entries[0]?.status).toBe(
      "invalid"
    );
  });
  it("keeps historical attempts and separates latest attempt from latest completed result", async () => {
    const directory = await root();
    const completed = await beam(
      directory,
      "first",
      "completed",
      "2026-01-01T00:00:00Z"
    );
    const failed = await beam(
      directory,
      "second",
      "failed",
      "2026-01-02T00:00:00Z"
    );
    await beam(directory, "third", "interrupted", "2026-01-03T00:00:00Z");
    const result = await catalogBenchmarkResults(directory);
    expect(result.entries.map((entry) => entry.status)).toEqual([
      "interrupted",
      "failed",
      "completed"
    ]);
    expect(result.suites).toEqual([
      {
        suite: "beam",
        latest_attempt: path.join(directory, "third"),
        latest_completed_result: completed
      }
    ]);
    expect(result.entries[1]?.directory).toBe(failed);
    expect(result.entries[2]?.setup).toEqual([
      path.join(completed, "beam-run.json")
    ]);
  });

  it("loads authoritative unified journal with exact setup links and ignores partial crash tail", async () => {
    const directory = await root();
    const plan = {
      schema_version: 1,
      id: "fixture",
      created_at: "2026-01-01T00:00:00Z",
      repository_commit: "abc",
      config: {},
      jobs: [{ id: "job", suite: "tool-choice" }]
    };
    await json(directory, "plan.json", plan);
    await json(directory, "manifest.json", {
      schema_version: 1,
      plan_hash: createHash("sha256").update(canonical(plan)).digest("hex")
    });
    await writeFile(
      path.join(directory, "journal.jsonl"),
      `${JSON.stringify({ job_id: "job", suite: "tool-choice", status: "failed", ended_at: "2026-01-01T01:00:00Z" })}\npartial`
    );
    const result = await catalogBenchmarkResults(directory);
    expect(result.entries[0]).toMatchObject({
      run_id: "fixture",
      status: "failed",
      suites: ["tool-choice"],
      reports: []
    });
    expect(result.entries[0]?.setup).toEqual([
      path.join(directory, "plan.json"),
      path.join(directory, "manifest.json")
    ]);
    expect(result.suites[0]?.latest_completed_result).toBeNull();
  });

  it("orders latest completed results by completion rather than plan creation", async () => {
    const directory = await root();
    const older = await beam(
      directory,
      "older",
      "completed",
      "2026-01-01T00:00:00Z"
    );
    const newer = await beam(
      directory,
      "newer",
      "completed",
      "2026-01-02T00:00:00Z"
    );
    await json(older, "beam-run.json", {
      schemaVersion: "koed-beam-pilot-run-v1",
      runId: "older",
      setupHash: "fixture-hash",
      status: "completed",
      startedAt: "2026-01-01T00:00:00Z",
      endedAt: "2026-01-03T00:00:00Z",
      setup: {},
      reportPath: "native-report.json"
    });
    expect((await catalogBenchmarkResults(directory)).suites[0]).toMatchObject({
      latest_attempt: newer,
      latest_completed_result: older
    });
  });

  it("retains invalid canonical runs without parsing or importing unrelated private files", async () => {
    const directory = await root();
    await json(directory, "old-tb4.json", { score: 100 });
    const broken = path.join(directory, "broken");
    await mkdir(broken);
    await writeFile(path.join(broken, "plan.json"), "partial");
    const result = await catalogBenchmarkResults(directory);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      directory: broken,
      status: "invalid"
    });
    expect(result.suites).toEqual([]);
  });

  it("requires a matching canonical report for successful unified results", async () => {
    const directory = await root();
    const plan = {
      schema_version: 1,
      id: "success",
      created_at: "2026-01-01T00:00:00Z",
      config: {},
      jobs: [{ id: "job", suite: "tool-choice" }]
    };
    await json(directory, "plan.json", plan);
    await json(directory, "manifest.json", {
      plan_hash: createHash("sha256").update(canonical(plan)).digest("hex")
    });
    await writeFile(
      path.join(directory, "journal.jsonl"),
      `${JSON.stringify({ job_id: "job", suite: "tool-choice", status: "succeeded", ended_at: "2026-01-01T01:00:00Z" })}\n`
    );
    expect((await catalogBenchmarkResults(directory)).entries[0]?.status).toBe(
      "awaiting-report"
    );
    await json(directory, "results.json", {
      schema_version: 1,
      plan_id: "success",
      jobs: []
    });
    expect(
      (await catalogBenchmarkResults(directory)).suites[0]
        ?.latest_completed_result
    ).toBe(directory);
    await json(directory, "results.json", {
      schema_version: 1,
      plan_id: "different-run",
      jobs: []
    });
    const mismatched = await catalogBenchmarkResults(directory);
    expect(mismatched.entries[0]?.status).toBe("invalid");
    expect(mismatched.suites[0]?.latest_completed_result).toBeNull();
  });

  it("rejects symlink roots and does not follow symlink reports or run directories", async () => {
    const directory = await root();
    const outside = await root();
    const completed = await beam(
      directory,
      "run",
      "completed",
      "2026-01-01T00:00:00Z"
    );
    await rm(path.join(completed, "native-report.json"));
    await json(outside, "secret.json", { secret: "never-print" });
    await symlink(
      path.join(outside, "secret.json"),
      path.join(completed, "native-report.json")
    );
    await symlink(outside, path.join(directory, "escaped"));
    expect((await catalogBenchmarkResults(directory)).entries).toMatchObject([
      { status: "invalid" }
    ]);
    await expect(
      catalogBenchmarkResults(path.join(directory, "escaped"))
    ).rejects.toThrow();
  });

  it("does not label a completed manifest with missing report as a completed result", async () => {
    const directory = await root();
    const completed = await beam(
      directory,
      "run",
      "completed",
      "2026-01-01T00:00:00Z"
    );
    await rm(path.join(completed, "native-report.json"));
    expect(
      (await catalogBenchmarkResults(directory)).suites[0]
        ?.latest_completed_result
    ).toBeNull();
  });

  it("requires BEAM report identity and setup provenance to match its manifest", async () => {
    const directory = await root();
    const completed = await beam(
      directory,
      "run",
      "completed",
      "2026-01-01T00:00:00Z"
    );
    await json(completed, "native-report.json", {
      schemaVersion: "koed-beam-pilot-report-v1",
      runId: "run",
      setupHash: "different-setup",
      status: "completed",
      rows: []
    });
    const result = await catalogBenchmarkResults(directory);
    expect(result.entries[0]?.status).toBe("invalid");
    expect(result.suites[0]?.latest_completed_result).toBeNull();
  });
});
