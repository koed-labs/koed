import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeBenchmarkReport } from "./report.js";
import type { BenchmarkPlan, JobObservation } from "./types.js";
import type { TaskHardwareCohort } from "../experience-replay/core/hardware.js";

const cohortPlan = (
  taskCohort?: Readonly<TaskHardwareCohort>
): BenchmarkPlan => ({
  schema_version: 1,
  id: "cohort-plan",
  created_at: "2026-10-20",
  repository_commit: "abc",
  warnings: [],
  config: {
    schema_version: 1,
    output_directory: "unused",
    profiles: {},
    benchmarks: [],
    limits: { max_tasks: 1, max_total_model_sessions: 1 }
  },
  jobs: ["completed", "failed", "unobserved"].map((id) => ({
    id,
    suite: "terminal-bench",
    mode: "test",
    repeat: 1,
    paid: false,
    model_sessions: 0,
    exclusive_resources: [],
    evidence: "unused",
    command: { executable: "unused", args: [], cwd: "unused" },
    ...(taskCohort ? { task_cohort: taskCohort } : {})
  }))
});

const cpuCohort: TaskHardwareCohort = {
  version: 1,
  policy: "cpu-only",
  universeTaskCount: 3,
  selectedTaskCount: 2,
  universeTaskDigests: ["cpu-a", "cpu-b", "gpu"],
  selectedTaskDigests: ["cpu-a", "cpu-b"],
  exclusions: [
    {
      taskName: "gpu-training",
      taskDigest: "gpu",
      reason: "gpu_required"
    }
  ],
  cohortHash: "a".repeat(64)
};

describe("benchmark reports", () => {
  it("shows primary LLM quality, missing assessments and separate external supplementary grades", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "benchmark-quality-report-")
    );
    const fixtures: {
      id: string;
      suite: string;
      metrics: Record<string, number | null>;
    }[] = [
      {
        id: "semantic",
        suite: "lcm-summary-generation",
        metrics: {
          total_score: 22,
          max_score: 26,
          quality_semantic_enabled: 1,
          quality_complete: 1,
          quality_score: 0.98,
          quality_pass_rate: 1,
          quality_judged_count: 1,
          quality_expected_count: 1,
          quality_hard_failure_count: 0,
          quality_unavailable_count: 0
        }
      },
      {
        id: "missing",
        suite: "retrieval-success",
        metrics: {
          total_score: 7,
          max_score: 17,
          quality_semantic_enabled: 1,
          quality_complete: 0,
          quality_score: null,
          quality_pass_rate: null,
          quality_judged_count: 0,
          quality_expected_count: 1,
          quality_hard_failure_count: 1,
          quality_unavailable_count: 1
        }
      },
      {
        id: "diagnostic",
        suite: "retrieval-success",
        metrics: {
          total_score: 17,
          max_score: 17,
          quality_semantic_enabled: 0,
          quality_complete: 0,
          quality_score: null,
          quality_pass_rate: null
        }
      },
      {
        id: "external",
        suite: "experience-replay",
        metrics: {
          "replay.cold.observed_mean_reward": 0.5,
          quality_semantic_enabled: 1,
          quality_complete: 1,
          quality_score: 0.98,
          quality_pass_rate: 1
        }
      }
    ];
    const plan = cohortPlan();
    plan.jobs = fixtures.map(({ id, suite }) => ({
      ...plan.jobs[0]!,
      id,
      suite
    }));
    const observations: JobObservation[] = fixtures.map(
      ({ id, suite, metrics }) => ({
        job_id: id,
        suite,
        status: "succeeded",
        exit_code: 0,
        metrics,
        metric_provenance: Object.fromEntries(
          Object.keys(metrics).map((key) => [
            key,
            {
              source_file: "native-report.json",
              json_paths: [`$.${key}`],
              normalization: "Verified native measurement"
            }
          ])
        )
      })
    );
    try {
      await writeBenchmarkReport(plan, observations, directory);
      const markdown = await readFile(join(directory, "report.md"), "utf8");
      const row = (id: string) =>
        markdown.split("\n").find((line) => line.startsWith(`| ${id} |`))!;
      expect(row("semantic")).toContain(
        "LLM 98%; quality passes 100%; legacy diagnostic points 22/26"
      );
      expect(row("semantic")).toContain("Hard failures: 0");
      expect(row("missing")).toContain(
        "unavailable (incomplete semantic assessment)"
      );
      expect(row("missing")).toContain("Hard failures: 1");
      expect(row("diagnostic")).toContain("not assessed (deterministic-only)");
      expect(row("external")).toContain(
        "cold observed reward: 0.5; supplementary LLM 98%"
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("renders native pilot scores and suite quality metrics separately from execution", async () => {
    const directory = await mkdtemp(join(tmpdir(), "benchmark-report-"));
    const cases = [
      {
        id: "luna-retrieval",
        suite: "retrieval-success",
        harness: "codex" as const,
        model: "gpt-6-luna",
        score: 17,
        maximum: 17,
        correct: 1,
        critical: undefined,
        status: "succeeded" as const,
        exit: 0
      },
      {
        id: "haiku-retrieval",
        suite: "retrieval-success",
        harness: "claude" as const,
        model: "claude-haiku-5-5",
        score: 7,
        maximum: 17,
        correct: 0,
        critical: undefined,
        status: "succeeded" as const,
        exit: 0
      },
      {
        id: "luna-summary",
        suite: "lcm-summary-generation",
        harness: "codex" as const,
        model: "gpt-6-luna",
        score: 22,
        maximum: 26,
        correct: undefined,
        critical: 1,
        status: "failed" as const,
        exit: 1
      },
      {
        id: "haiku-summary",
        suite: "lcm-summary-generation",
        harness: "claude" as const,
        model: "claude-haiku-5-5",
        score: 26,
        maximum: 26,
        correct: undefined,
        critical: 0,
        status: "succeeded" as const,
        exit: 0
      }
    ];
    const plan = cohortPlan();
    plan.jobs = cases.map((item) => ({
      ...plan.jobs[0]!,
      id: item.id,
      suite: item.suite,
      mode: "live",
      profile: { harness: item.harness, model: item.model, reasoning: "medium" }
    }));
    const observations: JobObservation[] = cases.map((item) => {
      const metrics: Record<string, number> = {
        sample_count: 1,
        total_score: item.score,
        max_score: item.maximum,
        score_ratio: item.score / item.maximum,
        ...(item.correct === undefined
          ? {
              critical_failure_count: item.critical!,
              valid_json_rate: 1,
              passed_count: Number(item.critical === 0),
              failed_count: Number(item.critical !== 0)
            }
          : {
              answer_correct_rate: item.correct,
              evidence_relevant_rate: item.correct,
              irrelevant_evidence_leak_rate: 0,
              lexical_use_rate: 0
            })
      };
      return {
        job_id: item.id,
        suite: item.suite,
        status: item.status,
        exit_code: item.exit,
        metrics,
        metric_provenance: Object.fromEntries(
          Object.keys(metrics).map((name) => [
            name,
            {
              source_file: "native-report.json",
              json_paths: [`$.summary.${name}`],
              normalization:
                "Native reported measurement; no cross-suite pooling"
            }
          ])
        )
      };
    });
    try {
      await writeBenchmarkReport(plan, observations, directory);
      const markdown = await readFile(join(directory, "report.md"), "utf8");
      const rows = markdown.split("\n").filter((line) => line.startsWith("| "));
      for (const item of cases) {
        const row = rows.find((line) => line.startsWith(`| ${item.id} |`))!;
        expect(row).toContain(
          `${item.status} (exit ${item.exit}) | N/A | ${item.score}/${item.maximum} |`
        );
      }
      expect(
        rows.find((line) => line.startsWith("| haiku-retrieval |"))
      ).toContain(
        "Answer correct: 0%; Relevant evidence: 0%; Evidence leak: 0%; Observations: 1"
      );
      expect(
        rows.find((line) => line.startsWith("| luna-summary |"))
      ).toContain(
        "Critical failures: 1; Valid JSON: 100%; Native passes: 0; Native failures: 1"
      );
      expect(
        rows.find((line) => line.startsWith("| haiku-summary |"))
      ).toContain("Critical failures: 0");
      expect(markdown).toContain(
        "not an overall pass/fail or a cross-suite aggregate"
      );
      expect(markdown).toContain("[results.json](results.json)");
      expect(markdown).not.toContain('"json_paths"');
      const raw = await readFile(join(directory, "results.json"), "utf8");
      const report = JSON.parse(raw) as {
        jobs: Array<{
          benchmark_score: null;
          metrics: Record<
            string,
            {
              value: number;
              provenance: {
                source_file: string;
                json_paths: string[];
                normalization: string;
              };
            }
          >;
        }>;
      };
      expect(report.jobs[1]?.benchmark_score).toBeNull();
      expect(report.jobs[1]?.metrics.total_score).toEqual({
        value: 7,
        reason: null,
        provenance: {
          source_file: "native-report.json",
          json_paths: ["$.summary.total_score"],
          normalization: "Native reported measurement; no cross-suite pooling"
        },
        provenance_reason: null
      });
      expect(await readFile(join(directory, "results.csv"), "utf8")).toContain(
        '""json_paths""'
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("requires verified native score components and keeps missing Terminal-Bench cohorts unknown", async () => {
    const directory = await mkdtemp(join(tmpdir(), "benchmark-report-"));
    const plan = cohortPlan();
    const observations: JobObservation[] = [
      {
        job_id: "completed",
        suite: "terminal-bench",
        status: "succeeded",
        exit_code: 0,
        metrics: { total_score: 10, max_score: 10 },
        metric_provenance: {
          total_score: {
            source_file: "native-report.json",
            json_paths: ["$.totalScore"],
            normalization: "Native score"
          }
        }
      }
    ];
    try {
      await writeBenchmarkReport(plan, observations, directory);
      const markdown = await readFile(join(directory, "report.md"), "utf8");
      const row = markdown
        .split("\n")
        .find((line) => line.startsWith("| completed |"))!;
      expect(row).toContain("Policy: unknown; selected/total: unknown/unknown");
      expect(row).toContain("unavailable (no verified native score)");
      expect(markdown).toContain(
        "hardware policy and task coverage are unknown"
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["cpu-only", "all", "unknown"] as const)(
    "reports %s task coverage independently of execution outcomes",
    async (policy) => {
      const directory = await mkdtemp(join(tmpdir(), "benchmark-report-"));
      const cohort =
        policy === "unknown"
          ? undefined
          : policy === "all"
            ? {
                ...cpuCohort,
                policy,
                selectedTaskCount: 3,
                selectedTaskDigests: cpuCohort.universeTaskDigests,
                exclusions: []
              }
            : cpuCohort;
      try {
        await writeBenchmarkReport(
          cohortPlan(cohort),
          [
            {
              job_id: "completed",
              suite: "terminal-bench",
              status: "succeeded"
            },
            { job_id: "failed", suite: "terminal-bench", status: "failed" }
          ],
          directory
        );
        const report = JSON.parse(
          await readFile(join(directory, "results.json"), "utf8")
        ) as {
          jobs: { task_cohort: unknown; benchmark_score: null }[];
          native_summary: unknown;
          coverage: unknown;
        };
        expect(report.jobs).toHaveLength(3);
        expect(report.native_summary).toMatchObject({
          succeeded: 1,
          failed: 1,
          queued: 1
        });
        expect(report.coverage).toMatchObject({
          unobserved_jobs: ["unobserved"]
        });
        for (const job of report.jobs) {
          expect(job.benchmark_score).toBeNull();
          expect(job.task_cohort).toMatchObject({
            policy,
            selected_tasks:
              policy === "unknown" ? null : policy === "all" ? 3 : 2,
            total_tasks: policy === "unknown" ? null : 3,
            excluded_gpu_tasks:
              policy === "unknown" ? null : policy === "all" ? 0 : 1,
            coverage:
              policy === "unknown"
                ? "unknown"
                : policy === "all"
                  ? "full"
                  : "subset",
            cohort_hash: policy === "unknown" ? null : "a".repeat(64)
          });
        }
        const markdown = await readFile(join(directory, "report.md"), "utf8");
        const csv = await readFile(join(directory, "results.csv"), "utf8");
        expect(markdown).toContain(`Policy: ${policy}`);
        expect(csv).toContain('"task_hardware_policy"');
        const rows = csv.trimEnd().split("\n");
        const columnCounts = rows.map(
          (row) => row.match(/"(?:[^"]|"")*"(?:,|$)/g)?.length
        );
        expect(new Set(columnCounts).size).toBe(1);
        if (policy === "cpu-only") {
          expect(markdown).toContain(
            "selected/total: 2/3; excluded GPU: 1 (gpu-training)"
          );
          expect(markdown).toContain("not a full-suite benchmark score");
          expect(markdown).toContain("GPU exclusions are not failed tasks");
          expect(csv).toContain("gpu-training");
        } else if (policy === "all") {
          expect(markdown).toContain(
            "selected/total: 3/3; excluded GPU: 0 (none)"
          );
          expect(markdown).toContain(
            "All tasks in the declared universe selected"
          );
        } else {
          expect(markdown).toContain(
            "selected/total: unknown/unknown; excluded GPU: unknown"
          );
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it("normalizes cohort labels and whitelists metadata in every report format", async () => {
    const directory = await mkdtemp(join(tmpdir(), "benchmark-report-"));
    const cohort = {
      ...cpuCohort,
      privateMetadata: "/private/secret",
      exclusions: [
        {
          taskName: "=GPU|<img src=x>\n /private/task",
          taskDigest: "/private/digest",
          reason: "gpu_required" as const,
          privateMetadata: "/private/exclusion"
        }
      ]
    };
    try {
      await writeBenchmarkReport(cohortPlan(cohort), [], directory);
      const raw = await readFile(join(directory, "results.json"), "utf8");
      const markdown = await readFile(join(directory, "report.md"), "utf8");
      const csv = await readFile(join(directory, "results.csv"), "utf8");
      expect(raw + markdown + csv).not.toContain("/private/");
      expect(raw + markdown + csv).not.toContain("privateMetadata");
      expect(markdown).toContain("=GPU\\|&lt;img src=x&gt; [path]");
      expect(markdown).not.toContain("<img");
      expect(csv).toContain('"[""=GPU|<img src=x> [path]""]"');
      expect(raw).toContain('"reason": "gpu_required"');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("covers every job and distinguishes execution from scores with explicit missing metric reasons", async () => {
    const directory = await mkdtemp(join(tmpdir(), "benchmark-report-"));
    const job = {
      id: "one",
      suite: "suite",
      mode: "test",
      repeat: 1,
      paid: false,
      model_sessions: 0,
      exclusive_resources: [],
      evidence: "/private/evidence",
      command: {
        executable: "private-command",
        args: ["private-token"],
        cwd: "/private/work"
      },
      profile: {
        harness: "codex" as const,
        model: "model",
        reasoning: "high" as const
      }
    };
    const plan: BenchmarkPlan = {
      schema_version: 1,
      id: "plan",
      created_at: "2026-10-20",
      repository_commit: "abc",
      warnings: [],
      config: {
        schema_version: 1,
        output_directory: "/private/output",
        profiles: {},
        benchmarks: [],
        limits: { max_tasks: 1, max_total_model_sessions: 1 }
      },
      jobs: [job, { ...job, id: "two" }]
    };
    try {
      await writeBenchmarkReport(
        plan,
        [
          {
            job_id: "one",
            suite: "suite",
            status: "succeeded",
            exit_code: 0,
            started_at: "2026-10-20T00:00:02Z",
            ended_at: "2026-10-20T00:00:06Z",
            reason: "private-diagnostic",
            metrics: { accuracy: 0.75, missing: null, invalid: Number.NaN },
            metric_provenance: {
              accuracy: {
                source_file: "/private/native-results.json",
                json_paths: ["$.summary.accuracy"],
                normalization: "Native ratio; unchanged."
              }
            }
          }
        ],
        directory
      );
      const raw = await readFile(join(directory, "results.json"), "utf8");
      const report: unknown = JSON.parse(raw);
      expect(report).toMatchObject({
        coverage: {
          planned_jobs: 2,
          observed_jobs: 1,
          unobserved_jobs: ["two"]
        },
        confidence_interval: null,
        native_summary: { queued: 1, succeeded: 1, failed: 0 },
        jobs: [
          {
            native_outcome: { status: "succeeded" },
            benchmark_score: null,
            reasoning_effort: "high",
            metrics: {
              accuracy: {
                value: 0.75,
                provenance: {
                  source_file: "native-results.json",
                  json_paths: ["$.summary.accuracy"],
                  normalization: "Native ratio; unchanged."
                }
              },
              missing: { value: null, reason: expect.any(String) as unknown },
              invalid: { value: null }
            },
            timing: {
              queue_elapsed_seconds: 2,
              active_wall_seconds: 4,
              elapsed_seconds: 6
            },
            status_counts: { succeeded: 1, failed: 0 }
          },
          { metrics_reason: expect.any(String) as unknown }
        ]
      });
      const markdown = await readFile(join(directory, "report.md"), "utf8");
      const csv = await readFile(join(directory, "results.csv"), "utf8");
      expect(markdown).toContain("Exit code 0 is not a benchmark score");
      expect(csv.split("\n")).toHaveLength(4);
      expect(raw + markdown + csv).not.toMatch(
        /private-command|private-token|private-diagnostic|\/private/
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("neutralizes malicious spreadsheet metadata and escapes Markdown cells", async () => {
    const directory = await mkdtemp(join(tmpdir(), "benchmark-report-"));
    const plan: BenchmarkPlan = {
      schema_version: 1,
      id: "plan",
      created_at: "2026-10-20",
      repository_commit: "abc",
      warnings: [],
      config: {
        schema_version: 1,
        output_directory: "unused",
        profiles: {},
        benchmarks: [],
        limits: { max_tasks: 1, max_total_model_sessions: 1 }
      },
      jobs: ["=SUM(1,2)", "+cmd", "-cmd", "@cmd", "\t=cmd", "  =cmd"].map(
        (id) => ({
          id,
          suite: "pipe|line\n<img src=x>",
          mode: "test",
          case_id: 'quote"case',
          repeat: 1,
          paid: false,
          model_sessions: 0,
          exclusive_resources: [],
          evidence: "/private/file",
          command: { executable: "unused", args: [], cwd: "/private" }
        })
      )
    };
    try {
      await writeBenchmarkReport(plan, [], directory);
      const csv = await readFile(join(directory, "results.csv"), "utf8");
      expect(csv).toContain('"\'=SUM(1,2)"');
      expect(csv).toContain('"\'+cmd"');
      expect(csv).toContain('"\'-cmd"');
      expect(csv).toContain('"\'@cmd"');
      expect(csv).toContain('"\'  =cmd"');
      expect(csv).toContain('"quote""case"');
      const markdown = await readFile(join(directory, "report.md"), "utf8");
      expect(markdown).toContain("pipe\\|line&lt;img src=x&gt;");
      expect(markdown).not.toContain("<img");
      expect(
        markdown.split("\n").filter((line) => line.startsWith("| "))
      ).toHaveLength(8);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
