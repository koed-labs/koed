import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import {
  configJsonSchema,
  resolveBenchmarkPlan,
  validatePlanIdentity
} from "./config.js";
import { executePlan, loadRun } from "./execution.js";
import { createProgressReporter, safeLabel } from "./progress.js";
import { suiteCapabilities } from "./registry.js";
import { writeBenchmarkReport } from "./report.js";
import { writeNativeReportView } from "./native-report.js";
import { inspectTerminalBenchSetup } from "./terminal-bench.js";
import { auditSourceCorpus } from "./corpus-audit.js";
import { extractJobMetrics } from "./metrics.js";
import { repositoryProvenance } from "./provenance.js";
import { catalogBenchmarkResults } from "./results-catalog.js";
import { loadIndexedBenchmarkResults } from "./catalog-index.js";
import type { BenchmarkPlan } from "./types.js";
import type { TaskHardwarePolicy } from "../experience-replay/core/config.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const usage = `Koed benchmarks
  benchmark list [--json]
  benchmark results --root <directory> [--json]
  benchmark results --index <private-index.json> --roots <private-roots.json> [--json]
  benchmark beam --config <private.json>
  benchmark curated-comparison --config <private.json> --confirm-paid-run
  benchmark curated-comparison --report <run-directory>
  benchmark curated-comparison --reference-plan <private-reference.json>
  benchmark curated-intake-wording --config <private.json> --confirm-paid-run
  benchmark curated-rapid --config <private.json> [--plan | --resume <directory>]
  benchmark longmemeval --config <private.json> [--mode qa|retrieval] [--plan | --resume <directory>]
  benchmark memoryagentbench --config <private.json> [--plan | --resume <directory>]
  benchmark schema [--output <file>]
  benchmark plan --config <file> [--output <plan.json>] [--cpu-only|--include-gpu]
  benchmark plan --all
  benchmark run <--config <file> | --plan <plan.json>> [--confirm-paid-run]
                [--progress auto|plain|json] [--cpu-only|--include-gpu]
                [--auth-grants <private-descriptor.json>]
  benchmark resume --run <directory> [--confirm-paid-run] [--progress auto|plain|json]
                   [--acknowledge-unknown-quota-reset]
                   [--auth-grants <private-descriptor.json>]
  benchmark report --run <directory> [--output <directory>] [--rescore]
  benchmark report --native <native-report.json> --output <new-directory>
  benchmark terminal-bench setup --config <file> [--output <file>] [--cpu-only|--include-gpu]
  benchmark corpus audit --root <directory> [--expected-tasks <count>] [--output <file>]

Planning never starts AI Clients, downloads datasets/images, or generates sources.
Native runners must be built before execution. Private artifacts stay outside Git.
Terminal-Bench defaults to CPU-only. GPU tasks require explicit --include-gpu or
task_hardware=all in the common configuration. Saved plans freeze this policy.
`;

function options(
  args: string[],
  allowed: string[]
): Map<string, string | true> {
  const result = new Map<string, string | true>();
  for (let index = 0; index < args.length; index++) {
    const key = args[index]!;
    if (!allowed.includes(key))
      throw new Error(`Unknown option: ${safeLabel(key)}`);
    if (result.has(key)) throw new Error(`Duplicate option: ${key}`);
    if (
      [
        "--json",
        "--all",
        "--confirm-paid-run",
        "--acknowledge-unknown-quota-reset",
        "--rescore",
        "--cpu-only",
        "--include-gpu"
      ].includes(key)
    )
      result.set(key, true);
    else {
      const value = args[++index];
      if (!value || value.startsWith("--"))
        throw new Error(`Missing value: ${key}`);
      result.set(key, value);
    }
  }
  return result;
}

function hardwareOverride(
  opts: Map<string, string | true>
): TaskHardwarePolicy | undefined {
  if (opts.has("--cpu-only") && opts.has("--include-gpu"))
    throw new Error("Choose --cpu-only or --include-gpu, not both");
  if (opts.has("--cpu-only")) return "cpu-only";
  if (opts.has("--include-gpu")) return "all";
  return undefined;
}

function required(opts: Map<string, string | true>, key: string): string {
  const value = opts.get(key);
  if (typeof value !== "string") throw new Error(`Required option: ${key}`);
  return value;
}

async function save(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(path.resolve(file)), {
    recursive: true,
    mode: 0o700
  });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600
  });
}

export async function benchmarkCli(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  const commandHelp =
    ["list", "schema", "plan", "run", "resume", "report", "results"].includes(
      command ?? ""
    ) &&
    rest.length === 1 &&
    ["--help", "-h"].includes(rest[0]!);
  const nestedHelp =
    ((command === "terminal-bench" && rest[0] === "setup") ||
      (command === "corpus" && rest[0] === "audit")) &&
    rest.length === 2 &&
    ["--help", "-h"].includes(rest[1]!);
  if (
    !command ||
    ["help", "--help", "-h"].includes(command) ||
    commandHelp ||
    nestedHelp
  ) {
    process.stdout.write(usage);
    return 0;
  }
  if (command === "list") {
    const opts = options(rest, ["--json"]);
    process.stdout.write(
      opts.has("--json")
        ? `${JSON.stringify(suiteCapabilities, null, 2)}\n`
        : suiteCapabilities
            .map(
              (entry) =>
                `${entry.id.padEnd(24)} ${entry.modes.join(", ")}\n  ${entry.description}\n  ${entry.limitations.join("; ")}`
            )
            .join("\n") + "\n"
    );
    return 0;
  }
  if (command === "beam") {
    const { runBeamCli } = await import("../beam/cli.js");
    return runBeamCli(rest);
  }
  if (command === "curated-comparison") {
    const { runCuratedComparisonCli } =
      await import("../curated-comparison/cli.js");
    return runCuratedComparisonCli(rest);
  }
  if (command === "curated-intake-wording") {
    if (
      rest.length !== 3 ||
      rest[0] !== "--config" ||
      !rest[1] ||
      rest[2] !== "--confirm-paid-run"
    )
      throw new Error(
        "Use benchmark curated-intake-wording --config <private.json> --confirm-paid-run"
      );
    const { runCuratedIntakeWording } =
      await import("../curated-comparison/intake-wording.js");
    return runCuratedIntakeWording(rest[1]);
  }
  if (command === "longmemeval") {
    const { runLongMemEvalCli } = await import("../reference-memory/modes.js");
    return runLongMemEvalCli(rest);
  }
  if (command === "memoryagentbench" || command === "curated-rapid") {
    const { runReferenceCli } = await import("../reference-memory/cli.js");
    return runReferenceCli(command, rest);
  }
  if (command === "results") {
    const opts = options(rest, ["--root", "--index", "--roots", "--json"]);
    if (opts.has("--index")) {
      if (opts.has("--root"))
        throw new Error("Use --root or --index, not both");
      const catalog = await loadIndexedBenchmarkResults(
        required(opts, "--index"),
        required(opts, "--roots")
      );
      process.stdout.write(
        opts.has("--json")
          ? `${JSON.stringify(catalog, null, 2)}\n`
          : `${catalog.schema_version}\n${catalog.entries
              .map(
                (entry) =>
                  `${safeLabel(entry.id)} ${safeLabel(entry.suite)} ${safeLabel(entry.status)} ${safeLabel(entry.structural_validation)}\n  Track: ${safeLabel(entry.track.id)}; assessment: ${safeLabel(entry.declared_assessment)}\n  Report: ${safeLabel(entry.report.root)}:${safeLabel(entry.report.path)}\n`
              )
              .join("")}${catalog.tracks
              .map(
                (track) =>
                  `${safeLabel(track.suite)}/${safeLabel(track.track.id)}: latest attempt ${safeLabel(track.latest_attempt ?? "none")}; latest completed ${safeLabel(track.latest_completed_result ?? "none")}; latest structurally validated ${safeLabel(track.latest_validated_result ?? "none")}; latest assessed ${safeLabel(track.latest_assessed_result ?? "none")}\n`
              )
              .join(
                ""
              )}Structural validation is not a quality judgment. Use --json for setup and artifact bindings.\n`
      );
      return 0;
    }
    if (opts.has("--roots")) throw new Error("--roots requires --index");
    const catalog = await catalogBenchmarkResults(required(opts, "--root"));
    const displayPath = (file: string): string => {
      const relative = path.relative(catalog.root, file);
      if (
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      )
        return "[outside-root]";
      return (
        relative
          .split(path.sep)
          .map((segment) => safeLabel(segment))
          .join("/") || "."
      );
    };
    process.stdout.write(
      opts.has("--json")
        ? `${JSON.stringify(catalog, null, 2)}\n`
        : `${catalog.scope}\n${catalog.entries.map((entry) => `${safeLabel(entry.run_id ?? "unknown")} ${entry.status} ${displayPath(entry.directory)}\n  Setup: ${entry.setup.map(displayPath).join(", ") || "unavailable"}\n  Reports: ${entry.reports.map(displayPath).join(", ") || "unavailable"}`).join("\n")}\n${catalog.suites.map((suite) => `${safeLabel(suite.suite)}${suite.evaluation_mode ? `/${suite.evaluation_mode}` : ""}: latest attempt ${suite.latest_attempt ? displayPath(suite.latest_attempt) : "none"}; latest completed result ${suite.latest_completed_result ? displayPath(suite.latest_completed_result) : "none"}`).join("\n")}\n`
    );
    return 0;
  }
  if (command === "terminal-bench") {
    if (rest[0] !== "setup")
      throw new Error("Use terminal-bench setup --config <file>");
    const opts = options(rest.slice(1), [
      "--config",
      "--output",
      "--cpu-only",
      "--include-gpu"
    ]);
    const hardware = hardwareOverride(opts);
    const raw: unknown = JSON.parse(
      await readFile(required(opts, "--config"), "utf8")
    );
    const inspection = inspectTerminalBenchSetup(
      hardware !== undefined &&
        typeof raw === "object" &&
        raw !== null &&
        !Array.isArray(raw)
        ? { ...raw, task_hardware: hardware }
        : raw
    );
    if (opts.has("--output"))
      await save(required(opts, "--output"), inspection);
    else process.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`);
    return 0;
  }
  if (command === "corpus") {
    if (rest[0] !== "audit")
      throw new Error("Use corpus audit --root <directory>");
    const opts = options(rest.slice(1), [
      "--root",
      "--expected-tasks",
      "--output"
    ]);
    const count = opts.has("--expected-tasks")
      ? Number(required(opts, "--expected-tasks"))
      : undefined;
    const report = await auditSourceCorpus({
      corpusRoot: path.resolve(required(opts, "--root")),
      repositoryRoot: root,
      expectedTaskCount: count
    });
    if (opts.has("--output")) await save(required(opts, "--output"), report);
    else process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.valid ? 0 : 1;
  }
  if (command === "schema") {
    const opts = options(rest, ["--output"]);
    if (opts.has("--output"))
      await save(required(opts, "--output"), configJsonSchema());
    else
      process.stdout.write(`${JSON.stringify(configJsonSchema(), null, 2)}\n`);
    return 0;
  }
  if (command === "plan") {
    const opts = options(rest, [
      "--config",
      "--output",
      "--all",
      "--cpu-only",
      "--include-gpu"
    ]);
    const hardware = hardwareOverride(opts);
    if (opts.has("--all")) {
      if (
        opts.has("--config") ||
        opts.has("--output") ||
        hardware !== undefined
      )
        throw new Error(
          "--all catalogs prerequisites; choose --config to create an executable plan"
        );
      process.stdout.write(
        JSON.stringify(
          {
            executable: false,
            reason:
              "Choose suite modes, native configurations, profiles and artifacts explicitly before execution.",
            suites: suiteCapabilities
          },
          null,
          2
        ) + "\n"
      );
      return 0;
    }
    const plan = await resolveBenchmarkPlan(required(opts, "--config"), root, {
      task_hardware: hardware
    });
    if (opts.has("--output")) await save(required(opts, "--output"), plan);
    const knownCost = plan.jobs.reduce(
      (sum, job) => sum + (job.estimated_cost_usd ?? 0),
      0
    );
    process.stdout.write(
      JSON.stringify(
        {
          plan_id: plan.id,
          repository_commit: plan.repository_commit,
          jobs: plan.jobs.length,
          paid_jobs: plan.jobs.filter((job) => job.paid).length,
          session_permits: plan.config.limits.max_total_model_sessions,
          estimated_known_cost_usd: knownCost,
          unknown_cost_jobs: plan.jobs.filter(
            (job) => job.paid && job.estimated_cost_usd === undefined
          ).length,
          task_hardware: plan.config.task_hardware ?? "cpu-only",
          terminal_bench_cohorts: plan.jobs
            .filter((job) => job.task_cohort)
            .map((job) => ({
              job_id: job.id,
              policy: job.task_cohort!.policy,
              selected_tasks: job.task_cohort!.selectedTaskCount,
              dataset_tasks: job.task_cohort!.universeTaskCount,
              excluded_gpu_tasks: job.task_cohort!.exclusions.map(
                (task) => task.taskName
              ),
              cohort_hash: job.task_cohort!.cohortHash
            })),
          warnings: plan.warnings
        },
        null,
        2
      ) + "\n"
    );
    return 0;
  }
  if (command === "report") {
    const opts = options(rest, ["--run", "--native", "--output", "--rescore"]);
    if (opts.has("--native")) {
      if (opts.has("--run") || opts.has("--rescore"))
        throw new Error("Native reporting cannot use --run or --rescore");
      const report = await writeNativeReportView(
        required(opts, "--native"),
        required(opts, "--output")
      );
      process.stdout.write(
        `${report.schemaVersion}: ${report.rows.length} rows; no model calls or score changes\n`
      );
      return 0;
    }
    const directory = path.resolve(required(opts, "--run"));
    const { plan, observations } = await loadRun(directory);
    if (opts.has("--rescore")) {
      const target = opts.has("--output")
        ? path.resolve(required(opts, "--output"))
        : path.join(
            directory,
            "analyses",
            new Date().toISOString().replace(/[:.]/g, "-")
          );
      if (target === directory)
        throw new Error("Rescoring must not overwrite the original run");
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await mkdir(target, { mode: 0o700 });
      const rescored = [];
      for (const observation of observations) {
        const job = plan.jobs.find((entry) => entry.id === observation.job_id);
        if (!job || !observation.started_at) {
          rescored.push(observation);
          continue;
        }
        const jobDirectory = path.join(
          directory,
          "jobs",
          createHash("sha256").update(job.id).digest("hex")
        );
        const args = job.command.args.map((entry) =>
          entry.replaceAll("__BENCHMARK_JOB_DIRECTORY__", jobDirectory)
        );
        const metrics = await extractJobMetrics(
          { ...job, command: { ...job.command, args } },
          directory
        );
        rescored.push({
          ...observation,
          metrics: metrics.metrics,
          metric_provenance: metrics.metric_provenance
        });
      }
      await writeBenchmarkReport(plan, rescored, target);
      await save(path.join(target, "analysis.json"), {
        source_plan_id: plan.id,
        kind: "native_artifact_rescore_no_model_calls",
        analysed_at: new Date().toISOString(),
        analyser: await repositoryProvenance(root)
      });
      process.stdout.write(
        `Rescored preserved artifacts without model calls: ${target}\n`
      );
      return 0;
    }
    await writeBenchmarkReport(
      plan,
      observations,
      opts.has("--output")
        ? path.resolve(required(opts, "--output"))
        : directory
    );
    process.stdout.write("Wrote Markdown, JSON and CSV reports.\n");
    return 0;
  }
  if (command === "run" || command === "resume") {
    const opts = options(
      rest,
      command === "run"
        ? [
            "--config",
            "--plan",
            "--confirm-paid-run",
            "--auth-grants",
            "--progress",
            "--cpu-only",
            "--include-gpu"
          ]
        : [
            "--run",
            "--confirm-paid-run",
            "--progress",
            "--auth-grants",
            "--acknowledge-unknown-quota-reset"
          ]
    );
    let plan: BenchmarkPlan;
    let directory: string;
    if (command === "resume") {
      directory = path.resolve(required(opts, "--run"));
      ({ plan } = await loadRun(directory));
    } else {
      if (opts.has("--config") === opts.has("--plan"))
        throw new Error("Use exactly one of --config or --plan");
      const hardware = hardwareOverride(opts);
      if (opts.has("--plan") && hardware !== undefined)
        throw new Error(
          "Hardware options require --config; saved plans freeze task selection. Create a new plan to change it."
        );
      plan = opts.has("--config")
        ? await resolveBenchmarkPlan(required(opts, "--config"), root, {
            task_hardware: hardware
          })
        : (JSON.parse(
            await readFile(required(opts, "--plan"), "utf8")
          ) as BenchmarkPlan);
      directory = path.join(
        plan.config.output_directory,
        `${new Date().toISOString().replace(/[:.]/g, "-")}-${plan.id.slice(0, 12)}`
      );
    }
    validatePlanIdentity(plan);
    if (
      plan.jobs.some((job) => job.paid) &&
      !opts.has("--confirm-paid-run") &&
      command !== "resume"
    )
      throw new Error(
        "Paid jobs require --confirm-paid-run after reviewing the resolved plan"
      );
    const format = opts.get("--progress") ?? "auto";
    if (format !== "auto" && format !== "plain" && format !== "json")
      throw new Error("--progress must be auto, plain or json");
    const reporter = createProgressReporter(plan, { format });
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
      const observations = await executePlan(plan, {
        runDirectory: directory,
        resume: command === "resume",
        acknowledgeUnknownQuotaReset: opts.has(
          "--acknowledge-unknown-quota-reset"
        ),
        confirmPaidRun: opts.has("--confirm-paid-run"),
        ...(opts.has("--auth-grants")
          ? { authGrantsPath: path.resolve(required(opts, "--auth-grants")) }
          : {}),
        signal: abort.signal,
        onEvent: reporter.onEvent
      });
      await writeBenchmarkReport(plan, observations, directory);
      process.stdout.write(`Run artifacts: ${directory}\n`);
      return observations.every((entry) => entry.status === "succeeded")
        ? 0
        : 1;
    } finally {
      reporter.close();
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  }
  throw new Error(`Unknown command: ${safeLabel(command)}\n${usage}`);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  benchmarkCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(
        error instanceof Error ? error.message : "Benchmark command failed"
      );
      process.exitCode = 1;
    });
}
