import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BenchmarkJob, BenchmarkPlan, JobObservation } from "./types.js";
import { safeLabel, safeProgress } from "./progress.js";
import { parseSubscriptionQuotaEvidence } from "./subscription-quota.js";

function reportTaskCohort(cohort: BenchmarkJob["task_cohort"]) {
  const valid =
    cohort?.version === 1 &&
    (cohort.policy === "cpu-only" || cohort.policy === "all") &&
    Number.isSafeInteger(cohort.universeTaskCount) &&
    cohort.universeTaskCount >= 0 &&
    Number.isSafeInteger(cohort.selectedTaskCount) &&
    cohort.selectedTaskCount >= 0 &&
    cohort.selectedTaskCount <= cohort.universeTaskCount &&
    Array.isArray(cohort.exclusions as unknown) &&
    cohort.exclusions.every(
      (item) =>
        item?.reason === "gpu_required" && typeof item.taskName === "string"
    ) &&
    cohort.exclusions.length <=
      cohort.universeTaskCount - cohort.selectedTaskCount &&
    (cohort.policy !== "all" || cohort.exclusions.length === 0);
  if (!valid || !cohort)
    return {
      policy: "unknown" as const,
      selected_tasks: null,
      total_tasks: null,
      excluded_gpu_tasks: null,
      exclusions: null,
      cohort_hash: null,
      coverage: "unknown" as const,
      score_scope_reason:
        "Task cohort unavailable or invalid; hardware policy and task coverage are unknown."
    };
  const partial = cohort.selectedTaskCount < cohort.universeTaskCount;
  return {
    policy: cohort.policy,
    selected_tasks: cohort.selectedTaskCount,
    total_tasks: cohort.universeTaskCount,
    excluded_gpu_tasks: cohort.exclusions.length,
    exclusions: cohort.exclusions.map((item) => ({
      task_name: safeLabel(item.taskName),
      reason: "gpu_required" as const
    })),
    cohort_hash:
      typeof cohort.cohortHash === "string" &&
      /^[a-f0-9]{64}$/i.test(cohort.cohortHash)
        ? cohort.cohortHash.toLowerCase()
        : null,
    coverage: partial ? ("subset" as const) : ("full" as const),
    score_scope_reason: partial
      ? "Selected-task subset only, not a full-suite benchmark score. GPU exclusions are not failed tasks."
      : "All tasks in the declared universe selected; native execution success is not a benchmark score."
  };
}

export async function writeBenchmarkReport(
  plan: BenchmarkPlan,
  observations: JobObservation[],
  directory: string
): Promise<void> {
  const generatedAt = new Date().toISOString();
  const validTime = (value: string | undefined) =>
    value && Number.isFinite(Date.parse(value))
      ? new Date(value).toISOString()
      : null;
  const duration = (start: string | null, end: string | null) =>
    start && end && Date.parse(end) >= Date.parse(start)
      ? (Date.parse(end) - Date.parse(start)) / 1000
      : null;
  const plannedAt = validTime(plan.created_at);
  const byId = new Map(observations.map((item) => [item.job_id, item]));
  const jobs = plan.jobs.map((job) => {
    const observation = byId.get(job.id);
    const status = observation?.status ?? "queued";
    const startedAt = validTime(observation?.started_at);
    const endedAt = validTime(observation?.ended_at);
    const activeAsOf = endedAt ?? (status === "running" ? generatedAt : null);
    const activeWall = duration(startedAt, activeAsOf);
    const queueWait = duration(
      plannedAt,
      startedAt ?? endedAt ?? (status === "queued" ? generatedAt : null)
    );
    const metrics = Object.fromEntries(
      Object.entries(observation?.metrics ?? {}).map(([name, value]) => {
        const provenance = observation?.metric_provenance?.[name];
        return [
          safeLabel(name),
          {
            value:
              typeof value === "number" && Number.isFinite(value)
                ? value
                : null,
            reason:
              typeof value === "number" && Number.isFinite(value)
                ? null
                : "Metric is unavailable or non-finite.",
            provenance: provenance
              ? {
                  source_file: safeLabel(
                    provenance.source_file
                      .replace(/\\/g, "/")
                      .split("/")
                      .pop() ?? "unavailable"
                  ),
                  json_paths: provenance.json_paths.map(safeLabel),
                  normalization: safeLabel(provenance.normalization)
                }
              : null,
            provenance_reason: provenance
              ? null
              : "No native metric provenance supplied."
          }
        ];
      })
    );
    return {
      job_id: safeLabel(job.id),
      suite: safeLabel(job.suite),
      mode: safeLabel(job.mode),
      case_id: job.case_id ? safeLabel(job.case_id) : null,
      repeat: job.repeat,
      profile_name: job.profile_name ? safeLabel(job.profile_name) : null,
      harness: job.profile?.harness ?? null,
      model: job.profile ? safeLabel(job.profile.model) : null,
      reasoning_effort: job.profile?.reasoning ?? null,
      role: null,
      role_reason: "Role metadata is not available in the plan.",
      task_cohort: reportTaskCohort(job.task_cohort),
      native_outcome: {
        status,
        exit_code: observation?.exit_code ?? null,
        reason: observation
          ? "Native process status; diagnostic text omitted for privacy."
          : "No observation received."
      },
      native_progress: safeProgress(observation?.progress) ?? null,
      subscription_quota: observation?.subscription_quota
        ? parseSubscriptionQuotaEvidence({
            schema_version: "koed-subscription-quota-v1",
            signals: observation.subscription_quota
          })
        : null,
      status_counts: Object.fromEntries(
        (
          [
            "queued",
            "running",
            "paused",
            "succeeded",
            "failed",
            "blocked",
            "cancelled"
          ] as const
        ).map((candidate) => [candidate, Number(candidate === status)])
      ),
      timing: {
        planned_at: plannedAt,
        started_at: startedAt,
        ended_at: endedAt,
        as_of: generatedAt,
        queue_elapsed_seconds: queueWait,
        queue_elapsed_basis:
          "Elapsed from plan creation until start, terminal timestamp, or report snapshot; not scheduler-enqueue telemetry.",
        queue_elapsed_reason:
          queueWait === null ? "Valid ordered timestamps unavailable." : null,
        active_wall_seconds: activeWall,
        active_wall_reason:
          activeWall === null
            ? "Valid start and end timestamps, or a running snapshot, unavailable."
            : null,
        elapsed_seconds: duration(plannedAt, endedAt ?? generatedAt),
        elapsed_basis:
          "Wall time since plan creation; not model inference time."
      },
      benchmark_score: null,
      benchmark_score_reason:
        "No suite-specific score definition and verified native score provenance supplied; process success is not a score.",
      metrics,
      metrics_reason: Object.keys(metrics).length
        ? null
        : "No native metrics supplied.",
      model_session_reservation: job.model_sessions,
      live_model_sessions: null,
      live_model_sessions_reason:
        "Current sessions are not sampled by this report; native_progress may contain the last native-reported activity. Reservations do not measure live sessions."
    };
  });
  const report = {
    schema_version: 1,
    plan_id: safeLabel(plan.id),
    created_at: safeLabel(plan.created_at),
    generated_at: generatedAt,
    repository_commit: safeLabel(plan.repository_commit),
    provenance:
      "Benchmark plan and normalized observations; commands, environments, paths, and diagnostic text omitted.",
    coverage: {
      planned_jobs: jobs.length,
      observed_jobs: plan.jobs.filter((job) => byId.has(job.id)).length,
      unobserved_jobs: plan.jobs
        .filter((job) => !byId.has(job.id))
        .map((job) => safeLabel(job.id))
    },
    native_summary: Object.fromEntries(
      (
        [
          "queued",
          "running",
          "paused",
          "succeeded",
          "failed",
          "blocked",
          "cancelled"
        ] as const
      ).map((status) => [
        status,
        jobs.filter((job) => job.native_outcome.status === status).length
      ])
    ),
    confidence_interval: null,
    confidence_interval_reason:
      "Independent observations and a supported statistical estimator have not been established; no aggregate score calculated.",
    jobs
  };
  const cell = (value: string | number | null | undefined) => {
    const text = String(value ?? "");
    // Quoting alone does not prevent spreadsheet formula execution.
    const literal =
      typeof value === "string" && /^\s*[=+@-]/.test(text) ? `'${text}` : text;
    return `"${literal.replace(/"/g, '""')}"`;
  };
  const headers = [
    "job_id",
    "suite",
    "mode",
    "case_id",
    "repeat",
    "profile_name",
    "harness",
    "model",
    "reasoning_effort",
    "role",
    "native_status",
    "exit_code",
    "benchmark_score",
    "score_reason",
    "task_hardware_policy",
    "selected_tasks",
    "total_tasks",
    "excluded_gpu_tasks",
    "excluded_gpu_task_names_json",
    "cohort_hash",
    "task_coverage",
    "score_scope_reason",
    "metrics_json",
    "planned_at",
    "started_at",
    "ended_at",
    "as_of",
    "queue_elapsed_seconds",
    "active_wall_seconds",
    "elapsed_seconds",
    "queued",
    "running",
    "paused",
    "succeeded",
    "failed",
    "blocked",
    "cancelled"
  ];
  const csv =
    [
      headers.map(cell).join(","),
      ...jobs.map((job) =>
        [
          job.job_id,
          job.suite,
          job.mode,
          job.case_id,
          job.repeat,
          job.profile_name,
          job.harness,
          job.model,
          job.reasoning_effort,
          "unavailable",
          job.native_outcome.status,
          job.native_outcome.exit_code,
          null,
          job.benchmark_score_reason,
          job.task_cohort.policy,
          job.task_cohort.selected_tasks,
          job.task_cohort.total_tasks,
          job.task_cohort.excluded_gpu_tasks,
          job.task_cohort.exclusions === null
            ? "unknown"
            : JSON.stringify(
                job.task_cohort.exclusions.map((item) => item.task_name)
              ),
          job.task_cohort.cohort_hash,
          job.task_cohort.coverage,
          job.task_cohort.score_scope_reason,
          JSON.stringify(job.metrics),
          job.timing.planned_at,
          job.timing.started_at,
          job.timing.ended_at,
          job.timing.as_of,
          job.timing.queue_elapsed_seconds,
          job.timing.active_wall_seconds,
          job.timing.elapsed_seconds,
          ...[
            "queued",
            "running",
            "paused",
            "succeeded",
            "failed",
            "blocked",
            "cancelled"
          ].map((status) => job.status_counts[status])
        ]
          .map(cell)
          .join(",")
      )
    ].join("\n") + "\n";
  const markdownCell = (value: string | number | null | undefined) =>
    String(value ?? "unavailable")
      .replace(/\|/g, "\\|")
      .replace(/[\r\n]+/g, " ")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/`/g, "'");
  type ReportJob = (typeof jobs)[number];
  const numberLabel = (value: number) =>
    value.toLocaleString("en-US", {
      maximumFractionDigits: 3,
      useGrouping: false
    });
  const verifiedMetric = (job: ReportJob, name: string) => {
    const metric = job.metrics[name];
    return metric?.value !== null &&
      metric?.provenance?.source_file &&
      metric.provenance.json_paths.length
      ? metric.value
      : undefined;
  };
  const nativeScore = (job: ReportJob) => {
    const score = verifiedMetric(job, "total_score");
    const maximum = verifiedMetric(job, "max_score");
    return score !== undefined &&
      maximum !== undefined &&
      maximum > 0 &&
      score <= maximum
      ? `${numberLabel(score)}/${numberLabel(maximum)}`
      : "unavailable (no verified native score)";
  };
  const salientMetrics = (job: ReportJob) => {
    if (verifiedMetric(job, "quality_semantic_enabled") !== undefined) {
      return [
        ["quality_judged_count", "Judged"],
        ["quality_expected_count", "Expected"],
        ["quality_hard_failure_count", "Hard failures"],
        ["quality_unavailable_count", "Unassessed"]
      ]
        .map(
          ([name, label]) =>
            `${label}: ${verifiedMetric(job, name!) ?? "unavailable"}`
        )
        .join("; ");
    }
    const suiteMetrics: Record<string, Array<[string, string]>> = {
      "retrieval-success": [
        ["answer_correct_rate", "Answer correct"],
        ["evidence_relevant_rate", "Relevant evidence"],
        ["irrelevant_evidence_leak_rate", "Evidence leak"],
        ["sample_count", "Observations"]
      ],
      "lcm-summary-generation": [
        ["critical_failure_count", "Critical failures"],
        ["valid_json_rate", "Valid JSON"],
        ["passed_count", "Native passes"],
        ["failed_count", "Native failures"]
      ],
      "tool-choice": [
        ["memory_call_rate", "Memory call rate"],
        ["answer_correct_rate", "Answer correct"],
        ["disclosure_count", "Disclosures"],
        ["sample_count", "Observations"]
      ],
      "worker-json": [
        ["valid_json_rate", "Valid JSON"],
        ["critical_failure_count", "Critical failures"],
        ["sample_count", "Observations"]
      ],
      "curated-memory-intake": [
        ["proposal_decision_accuracy", "Proposal accuracy"],
        ["proposal_call_rate", "Proposal call rate"],
        ["critical_failure_count", "Critical failures"],
        ["sample_count", "Observations"]
      ]
    };
    const candidates =
      suiteMetrics[job.suite] ??
      Object.keys(job.metrics)
        .filter(
          (name) => !["total_score", "max_score", "score_ratio"].includes(name)
        )
        .map((name): [string, string] => [name, name.replace(/[_.]/g, " ")]);
    const selected = candidates
      .filter(
        ([name]) =>
          job.metrics[name]?.value !== undefined &&
          job.metrics[name]?.value !== null
      )
      .slice(0, 4);
    return selected.length
      ? selected
          .map(([name, label]) => {
            const value = job.metrics[name]!.value!;
            const formatted =
              /(?:_rate|accuracy)$/u.test(name) && value >= 0 && value <= 1
                ? `${numberLabel(value * 100)}%`
                : numberLabel(value);
            return `${label}: ${formatted}${verifiedMetric(job, name) === undefined ? " (unverified)" : ""}`;
          })
          .join("; ")
      : "unavailable (no native metrics)";
  };
  const isTerminalBench = (job: ReportJob) =>
    job.suite === "experience-replay" ||
    /^terminal-bench(?:-|$)/u.test(job.suite);
  const cohortLabel = (job: ReportJob) =>
    !isTerminalBench(job)
      ? "N/A"
      : `Policy: ${job.task_cohort.policy}; selected/total: ${job.task_cohort.selected_tasks ?? "unknown"}/${job.task_cohort.total_tasks ?? "unknown"}; excluded GPU: ${job.task_cohort.excluded_gpu_tasks ?? "unknown"} (${job.task_cohort.exclusions?.map((item) => item.task_name).join(", ") || (job.task_cohort.exclusions === null ? "unknown" : "none")})`;
  const qualityLabel = (job: ReportJob) => {
    const enabled = verifiedMetric(job, "quality_semantic_enabled");
    if (enabled === undefined) return undefined;
    if (enabled === 0) return "not assessed (deterministic-only)";
    const score = verifiedMetric(job, "quality_score");
    const passRate = verifiedMetric(job, "quality_pass_rate");
    return verifiedMetric(job, "quality_complete") === 1 &&
      score !== undefined &&
      passRate !== undefined
      ? `LLM ${numberLabel(score * 100)}%; quality passes ${numberLabel(passRate * 100)}%`
      : "unavailable (incomplete semantic assessment)";
  };
  const assessmentLabel = (job: ReportJob) => {
    const quality = qualityLabel(job);
    if (quality && !isTerminalBench(job))
      return `${quality}; legacy diagnostic points ${nativeScore(job)}`;
    const rewards = Object.keys(job.metrics)
      .filter((name) => /^replay\..+\.observed_mean_reward$/u.test(name))
      .map((name) => {
        const value = verifiedMetric(job, name);
        const encoded = name.slice(
          "replay.".length,
          -".observed_mean_reward".length
        );
        let condition = encoded;
        try {
          condition = decodeURIComponent(encoded);
        } catch {
          /* Keep an unrecognized metric label literal. */
        }
        return `${condition} observed reward: ${value === undefined ? "unavailable" : numberLabel(value)}`;
      });
    const native = rewards.length ? rewards.join("; ") : nativeScore(job);
    return quality ? `${native}; supplementary ${quality}` : native;
  };
  const markdown = [
    "# Benchmark Report",
    "",
    `Plan: ${markdownCell(report.plan_id)}`,
    `Repository commit: ${markdownCell(report.repository_commit)}`,
    "",
    `Coverage: ${report.coverage.observed_jobs}/${report.coverage.planned_jobs} planned jobs observed.`,
    "",
    "Native outcomes describe execution only. Exit code 0 is not a benchmark score. Missing metrics and scores remain unavailable, not zero.",
    "Native scores are suite-defined points, not an overall pass/fail or a cross-suite aggregate. Critical failures remain separate quality results.",
    "Where present, LLM quality is the primary semantic assessment for Koed-owned benchmarks; legacy points remain diagnostics. External verifier scores remain authoritative and any LLM assessment is supplementary.",
    "Full metrics, provenance, timing and reservation details: [results.json](results.json) and [results.csv](results.csv). Reservations are not measured live sessions.",
    `Native summary: ${Object.entries(report.native_summary)
      .map(([status, count]) => `${status} ${count}`)
      .join(", ")}.`,
    `Confidence interval: unavailable. ${report.confidence_interval_reason}`,
    ...new Set(
      jobs
        .filter(isTerminalBench)
        .map((job) => job.task_cohort.score_scope_reason)
    ),
    "",
    "| Job | Suite / mode | Case / repeat | Harness / model / effort | Execution | Task cohort | Assessment | Key metrics |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...jobs.map(
      (job) =>
        `| ${[job.job_id, `${job.suite} / ${job.mode}`, `${job.case_id ?? "all"} / ${job.repeat}`, `${job.harness ?? "native"} / ${job.model ?? "unavailable"} / ${job.reasoning_effort ?? "unspecified"}`, `${job.native_outcome.status} (exit ${job.native_outcome.exit_code ?? "unavailable"})`, cohortLabel(job), assessmentLabel(job), salientMetrics(job)].map(markdownCell).join(" | ")} |`
    ),
    ""
  ].join("\n");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "results.json"),
    JSON.stringify(report, null, 2) + "\n"
  );
  await writeFile(join(directory, "results.csv"), csv);
  await writeFile(join(directory, "report.md"), markdown);
}
