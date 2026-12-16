import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  BenchmarkEvent,
  BenchmarkJob,
  BenchmarkPlan,
  JobObservation
} from "./types.js";
import { repositoryProvenance } from "./provenance.js";
import {
  parseSubscriptionQuotaEvidence,
  type SubscriptionQuotaSignal
} from "./subscription-quota.js";
import {
  quotaBlocksJob,
  quotaResumeAllowed,
  latestQuotaSignals
} from "./subscription-admission.js";
import { readSubscriptionPause } from "../experience-replay/subscription-pause.js";
import { extractJobMetrics, type ExtractedMetrics } from "./metrics.js";
import {
  BenchmarkAuthPool,
  resolveBenchmarkAuthGrants,
  type BenchmarkAuthLease
} from "./auth-descriptor.js";
import {
  ContainerAdmissionError,
  launchContainerJob,
  type ContainerExecutionDependencies
} from "./container-execution.js";
import type {
  ProcessExecutionHandle,
  ProcessExecutionAttestation
} from "@koed-labs/mcp-server/process-execution";

export interface ExecuteOptions {
  runDirectory: string;
  resume?: boolean;
  acknowledgeUnknownQuotaReset?: boolean;
  confirmPaidRun?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: BenchmarkEvent) => void;
  authGrantsPath?: string;
  containerDependencies?: Partial<ContainerExecutionDependencies>;
}

const LOG_LIMIT = 1024 * 1024;
const PROGRESS_PREFIX = "KOED_BENCHMARK_PROGRESS ";
const PROGRESS_LINE_LIMIT = 8192;
const now = () => new Date().toISOString();
const authRequirements = (job: BenchmarkJob) =>
  Object.fromEntries(
    Object.entries(job.sessions_by_harness ?? {})
      .filter(([, count]) => count > 0)
      .map(([harness]) => [harness, 1])
  ) as Partial<Record<"codex" | "claude", number>>;

function progressParser(
  onProgress: (progress: NonNullable<JobObservation["progress"]>) => void
) {
  let remainder = "";
  let discard = false;
  return (chunk: Buffer) => {
    const parts = chunk.toString("utf8").split("\n");
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]!;
      if (!discard) {
        if (remainder.length + part.length > PROGRESS_LINE_LIMIT) {
          remainder = "";
          discard = true;
        } else remainder += part;
      }
      if (index === parts.length - 1) continue;
      if (!discard && remainder.startsWith(PROGRESS_PREFIX)) {
        try {
          const value: unknown = JSON.parse(
            remainder.slice(PROGRESS_PREFIX.length)
          );
          if (value && typeof value === "object") {
            const progress = value as Record<string, unknown>;
            const { phase, completed, total, active_sessions } = progress;
            if (
              typeof phase === "string" &&
              phase.length > 0 &&
              phase.length <= 256 &&
              typeof completed === "number" &&
              Number.isSafeInteger(completed) &&
              completed >= 0 &&
              typeof total === "number" &&
              Number.isSafeInteger(total) &&
              total >= completed &&
              (active_sessions === undefined ||
                (typeof active_sessions === "number" &&
                  Number.isSafeInteger(active_sessions) &&
                  active_sessions >= 0))
            ) {
              onProgress({
                phase,
                completed,
                total,
                ...(typeof active_sessions === "number"
                  ? { active_sessions }
                  : {})
              });
            }
          }
        } catch {
          /* Ignore ordinary or malformed child output. */
        }
      }
      remainder = "";
      discard = false;
    }
  };
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
const hashPlan = (plan: BenchmarkPlan) =>
  createHash("sha256").update(canonical(plan)).digest("hex");

async function writeJson(file: string, value: unknown) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, file);
  const directory = await fs.open(path.dirname(file), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await fs.readFile(file, "utf8")) as T;
}

async function provenance(plan: BenchmarkPlan) {
  const sources = new Map<
    string,
    Awaited<ReturnType<typeof repositoryProvenance>>
  >();
  const result = [];
  for (const cwd of [
    ...new Set(plan.jobs.map((job) => path.resolve(job.command.cwd)))
  ].sort()) {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    const repository = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    if (commit !== plan.repository_commit)
      throw new Error(`Repository commit differs from plan at ${cwd}`);
    let source = sources.get(repository);
    if (!source) {
      source = await repositoryProvenance(repository);
      sources.set(repository, source);
    }
    if (
      plan.source_fingerprint &&
      source.source_fingerprint !== plan.source_fingerprint
    )
      throw new Error(
        `Repository source fingerprint differs from plan at ${cwd}`
      );
    if (
      plan.execution_fingerprint &&
      source.execution_fingerprint !== plan.execution_fingerprint
    )
      throw new Error(
        `Repository execution fingerprint differs from plan at ${cwd}`
      );
    for (const job of plan.jobs.filter(
      (job) => path.resolve(job.command.cwd) === cwd && job.execution
    )) {
      const runtime = job.execution!.runtime.source;
      if (
        runtime.repository_commit !== source.repository_commit ||
        runtime.repository_fingerprint !== source.source_fingerprint ||
        runtime.execution_fingerprint !== source.execution_fingerprint
      )
        throw new Error(
          "Container runtime source/build provenance differs from the execution repository"
        );
    }
    result.push({
      cwd,
      repository,
      commit,
      source_fingerprint: source.source_fingerprint,
      execution_fingerprint: source.execution_fingerprint
    });
  }
  return result;
}

/** The journal is authoritative; a final partial line from a crashed write is ignored. */
export async function loadRun(
  runDirectory: string
): Promise<{ plan: BenchmarkPlan; observations: JobObservation[] }> {
  const plan = await readJson<BenchmarkPlan>(
    path.join(runDirectory, "plan.json")
  );
  const manifest = await readJson<{ plan_hash: string }>(
    path.join(runDirectory, "manifest.json")
  );
  if (manifest.plan_hash !== hashPlan(plan))
    throw new Error("Stored plan hash mismatch");
  const observations = new Map(
    plan.jobs.map((job) => [
      job.id,
      { job_id: job.id, suite: job.suite, status: "queued" } as JobObservation
    ])
  );
  const journal = await fs.readFile(
    path.join(runDirectory, "journal.jsonl"),
    "utf8"
  );
  for (const line of journal.split("\n").slice(0, -1)) {
    const observation = JSON.parse(line) as JobObservation;
    if (!observations.has(observation.job_id))
      throw new Error("Journal contains unknown job");
    observations.set(observation.job_id, observation);
  }
  return { plan, observations: [...observations.values()] };
}

async function acquireLease(directory: string) {
  const file = path.join(directory, ".lease");
  const token = randomUUID();
  const acquire = async () => {
    const handle = await fs.open(file, "wx", 0o600);
    try {
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, host: hostname(), token })
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
  };
  try {
    await acquire();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const recovery = `${file}.recovery`;
    await fs.mkdir(recovery, { mode: 0o700 });
    try {
      const owner = await readJson<{ pid: number; host: string }>(file);
      if (
        owner.host !== hostname() ||
        !Number.isInteger(owner.pid) ||
        owner.pid <= 0
      )
        throw new Error("Run lease has an uncertain owner", { cause: error });
      try {
        process.kill(owner.pid, 0);
        throw new Error("Run is already owned by a live process", {
          cause: error
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      await fs.unlink(file);
      await acquire();
    } finally {
      await fs.rmdir(recovery);
    }
  }
  return async () => {
    const owner = await readJson<{ token: string }>(file);
    if (owner.token === token) await fs.unlink(file);
  };
}

function validate(plan: BenchmarkPlan) {
  const limits = plan.config.limits;
  const reserve = plan.config.subscription_quota?.reserve_percent;
  if (
    reserve !== undefined &&
    (!Number.isFinite(reserve) || reserve < 0 || reserve >= 100)
  )
    throw new Error("Invalid subscription quota reserve percent");
  if (
    !Number.isInteger(limits.max_tasks) ||
    limits.max_tasks < 1 ||
    !Number.isInteger(limits.max_total_model_sessions) ||
    limits.max_total_model_sessions < 1
  )
    throw new Error("Invalid execution limits");
  for (const limit of Object.values(limits.max_sessions_per_harness ?? {}))
    if (!Number.isInteger(limit) || limit < 1)
      throw new Error("Invalid harness limit");
  if (
    limits.max_estimated_cost_usd !== undefined &&
    (!Number.isFinite(limits.max_estimated_cost_usd) ||
      limits.max_estimated_cost_usd < 0)
  )
    throw new Error("Invalid cost limit");
  if (new Set(plan.jobs.map((job) => job.id)).size !== plan.jobs.length)
    throw new Error("Duplicate job IDs");
  for (const job of plan.jobs) {
    if (
      job.termination_grace_ms !== undefined &&
      (!Number.isInteger(job.termination_grace_ms) ||
        job.termination_grace_ms < 1 ||
        job.termination_grace_ms > 2147483647)
    )
      throw new Error(`Invalid termination grace for ${job.id}`);
    for (const [name, contents] of Object.entries(job.files ?? {})) {
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(name) ||
        typeof contents !== "string"
      )
        throw new Error(
          `Invalid private configuration filename or contents for ${job.id}`
        );
    }
    if (
      !Number.isInteger(job.model_sessions) ||
      job.model_sessions < 0 ||
      (job.paid && job.model_sessions === 0)
    )
      throw new Error(`Invalid session reservation for ${job.id}`);
    for (const [harness, count] of Object.entries(
      job.sessions_by_harness ?? {}
    )) {
      if (
        !["codex", "claude", "pi"].includes(harness) ||
        !Number.isInteger(count) ||
        count < 0 ||
        count > job.model_sessions
      )
        throw new Error(`Invalid harness session reservation for ${job.id}`);
    }
    if (
      job.sessions_by_harness &&
      job.model_sessions > 0 &&
      !Object.values(job.sessions_by_harness).some((count) => count > 0)
    )
      throw new Error(`Missing harness session reservation for ${job.id}`);
    if (
      job.estimated_cost_usd !== undefined &&
      (!Number.isFinite(job.estimated_cost_usd) || job.estimated_cost_usd < 0)
    )
      throw new Error(`Invalid cost estimate for ${job.id}`);
  }
}

function harnessReservation(job: BenchmarkJob, harness: string): number {
  if (job.sessions_by_harness)
    return (
      job.sessions_by_harness[
        harness as keyof typeof job.sessions_by_harness
      ] ?? 0
    );
  if (job.profile)
    return job.profile.harness === harness ? job.model_sessions : 0;
  // An unknown multi-role subprocess can consume any configured harness.
  return job.model_sessions;
}

export async function executePlan(
  plan: BenchmarkPlan,
  options: ExecuteOptions
): Promise<JobObservation[]> {
  validate(plan);
  const directory = path.resolve(options.runDirectory);
  const origin = await provenance(plan);
  const authReferences: Partial<Record<"codex" | "claude", string[]>> = {};
  for (const job of plan.jobs.filter(
    (job) => job.execution?.kind === "docker" && job.paid
  )) {
    for (const harness of Object.keys(authRequirements(job)) as (
      | "codex"
      | "claude"
    )[]) {
      authReferences[harness] = [
        ...new Set([
          ...(authReferences[harness] ?? []),
          ...(job.execution!.auth_grants[harness] ?? [])
        ])
      ];
    }
  }
  const authPool = new BenchmarkAuthPool(
    options.confirmPaidRun
      ? await resolveBenchmarkAuthGrants(options.authGrantsPath, authReferences)
      : []
  );
  for (const input of plan.inputs ?? []) {
    const digest = createHash("sha256")
      .update(await fs.readFile(input.path))
      .digest("hex");
    if (digest !== input.sha256)
      throw new Error(`Plan input changed: ${input.path}`);
  }
  if (options.resume) {
    if (!(await fs.lstat(directory)).isDirectory())
      throw new Error("Run directory must be a real directory");
  } else {
    await fs.mkdir(path.dirname(directory), { recursive: true });
    await fs.mkdir(directory, { mode: 0o700 });
  }
  await fs.chmod(directory, 0o700);
  const release = await acquireLease(directory);
  const active = new Map<
    string,
    { job: BenchmarkJob; promise: Promise<void>; stop: () => void }
  >();
  let journal: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    let observations: JobObservation[];
    if (options.resume) {
      const previous = await loadRun(directory);
      const manifest = await readJson<{ provenance: unknown }>(
        path.join(directory, "manifest.json")
      );
      if (
        hashPlan(previous.plan) !== hashPlan(plan) ||
        canonical(manifest.provenance) !== canonical(origin)
      )
        throw new Error("Resume plan or repository provenance mismatch");
      observations = previous.observations;
      // Discard a crash-truncated tail before appending the next complete transition.
      const contents = await fs.readFile(
        path.join(directory, "journal.jsonl"),
        "utf8"
      );
      await fs.truncate(
        path.join(directory, "journal.jsonl"),
        Buffer.byteLength(contents.slice(0, contents.lastIndexOf("\n") + 1))
      );
    } else {
      await writeJson(path.join(directory, "plan.json"), plan);
      await writeJson(path.join(directory, "manifest.json"), {
        schema_version: 1,
        plan_hash: hashPlan(plan),
        provenance: origin
      });
      observations = plan.jobs.map((job) => ({
        job_id: job.id,
        suite: job.suite,
        status: "queued"
      }));
    }
    await fs.mkdir(path.join(directory, "logs"), {
      recursive: true,
      mode: 0o700
    });
    journal = await fs.open(path.join(directory, "journal.jsonl"), "a", 0o600);
    const quotaSignals: SubscriptionQuotaSignal[] = observations
      .flatMap((row) =>
        parseSubscriptionQuotaEvidence({
          schema_version: "koed-subscription-quota-v1",
          signals: row.subscription_quota ?? []
        })
      )
      .filter(
        (signal) =>
          !(
            options.resume &&
            quotaResumeAllowed(
              [signal],
              Boolean(options.acknowledgeUnknownQuotaReset)
            )
          )
      );
    let writes = Promise.resolve();
    const emit = (type: BenchmarkEvent["type"]) =>
      options.onEvent?.({
        type,
        timestamp: now(),
        plan_id: plan.id,
        observations: structuredClone(observations)
      });
    const transition = (
      observation: JobObservation,
      eventType: BenchmarkEvent["type"] = "job"
    ) => {
      writes = writes.then(async () => {
        await journal!.write(`${JSON.stringify(observation)}\n`);
        await journal!.sync();
        observations = observations.map((current) =>
          current.job_id === observation.job_id ? observation : current
        );
        await writeJson(
          path.join(directory, "observations.json"),
          observations
        );
        emit(eventType);
      });
      return writes;
    };
    for (const observation of observations) {
      if (
        options.resume &&
        observation.status === "paused" &&
        quotaResumeAllowed(
          observation.subscription_quota ?? [],
          Boolean(options.acknowledgeUnknownQuotaReset)
        )
      ) {
        const job = plan.jobs.find((entry) => entry.id === observation.job_id)!;
        if (job.paid && !options.confirmPaidRun) continue;
        if (
          observation.native_resume_directory &&
          job.execution?.kind === "docker"
        )
          await transition({
            ...observation,
            reason:
              "Controlled native resume requires Operator reconciliation of its execution binding; retained native attempts must not be rerun"
          });
        else
          await transition({
            ...observation,
            status: "queued",
            reason: undefined
          });
      }
      if (observation.status === "running")
        await transition({
          ...observation,
          status: "blocked",
          ended_at: now(),
          reason:
            "Previous subprocess outcome is uncertain; explicit reconciliation required"
        });
    }
    if (
      observations.some(
        (observation) =>
          observation.cleanup_required ||
          observation.reason?.includes(
            "Previous subprocess outcome is uncertain"
          )
      )
    ) {
      for (const observation of observations) {
        if (observation.status === "queued")
          await transition({
            ...observation,
            status: "blocked",
            ended_at: now(),
            reason:
              "Run has unresolved subprocess or resource cleanup; Operator reconciliation required before further execution"
          });
      }
    }
    await writeJson(path.join(directory, "observations.json"), observations);
    emit("snapshot");
    const limits = plan.config.limits;
    const knownCost = plan.jobs
      .filter((job) => job.paid)
      .reduce((sum, job) => sum + (job.estimated_cost_usd ?? 0), 0);
    const costExceeded =
      limits.max_estimated_cost_usd !== undefined &&
      knownCost > limits.max_estimated_cost_usd;
    const costUnknown = plan.jobs.some(
      (job) => job.paid && job.estimated_cost_usd === undefined
    );
    const abort = () => {
      for (const running of active.values()) running.stop();
    };
    options.signal?.addEventListener("abort", abort);
    try {
      while (true) {
        for (const job of plan.jobs) {
          const current = observations.find(
            (entry) => entry.job_id === job.id
          )!;
          if (current.status !== "queued") continue;
          if (options.resume && job.paid && !options.confirmPaidRun) continue;
          const quota = quotaBlocksJob(
            job,
            quotaSignals,
            plan.config.subscription_quota?.reserve_percent
          );
          if (quota.length) {
            await transition({
              ...current,
              status: "paused",
              subscription_quota: quota,
              reason:
                "Shared subscription allowance exhausted or configured reserve reached; resume after reset (unknown reset requires acknowledgement)"
            });
            continue;
          }
          let reason: string | undefined;
          if (observations.some((observation) => observation.cleanup_required))
            reason =
              "Run requires Operator cleanup reconciliation before further execution";
          else if (options.signal?.aborted)
            reason = "Run cancelled before start";
          else if (job.paid && !options.confirmPaidRun)
            reason = `Paid execution requires explicit approval${job.estimated_cost_usd === undefined || limits.max_estimated_cost_usd === undefined ? "; cost estimate or budget unknown" : ""}`;
          else if (job.paid && costExceeded)
            reason = "Plan estimated cost exceeds configured budget";
          else if (
            job.paid &&
            costUnknown &&
            limits.max_estimated_cost_usd !== undefined
          )
            reason =
              "Paid cost estimate unknown; cannot enforce configured estimated-cost ceiling";
          else if (
            job.model_sessions > limits.max_total_model_sessions ||
            Object.entries(limits.max_sessions_per_harness ?? {}).some(
              ([harness, limit]) => harnessReservation(job, harness) > limit
            )
          )
            reason = "Session reservation exceeds capacity";
          if (reason) {
            await transition({
              ...current,
              status: options.signal?.aborted ? "cancelled" : "blocked",
              ended_at: now(),
              reason
            });
            continue;
          }
          const running = [...active.values()].map((entry) => entry.job);
          const reserved = running.reduce(
            (sum, entry) => sum + entry.model_sessions,
            0
          );
          if (
            running.length >= limits.max_tasks ||
            reserved + job.model_sessions > limits.max_total_model_sessions ||
            Object.entries(limits.max_sessions_per_harness ?? {}).some(
              ([harness, limit]) =>
                running.reduce(
                  (sum, entry) => sum + harnessReservation(entry, harness),
                  0
                ) +
                  harnessReservation(job, harness) >
                limit
            ) ||
            running.some((entry) =>
              entry.exclusive_resources.some((resource) =>
                job.exclusive_resources.includes(resource)
              )
            )
          )
            continue;
          let authLease: BenchmarkAuthLease | undefined;
          if (job.execution?.kind === "docker") {
            authLease = await authPool.tryAcquire(authRequirements(job), {
              planId: plan.id,
              jobId: job.id
            });
            if (!authLease) {
              const reason =
                "Waiting for benchmark-owned native authentication authority capacity";
              if (current.reason !== reason)
                await transition({ ...current, reason }, "snapshot");
              continue;
            }
          }
          const started: JobObservation = {
            ...current,
            reason: undefined,
            status: "running",
            started_at: now(),
            ...(job.paid && job.estimated_cost_usd === undefined
              ? {
                  reason:
                    "Cost estimate unknown; explicitly approved without an estimated-cost ceiling or hard billing cap"
                }
              : {})
          };
          const jobHash = createHash("sha256").update(job.id).digest("hex");
          const jobDirectory = path.join(directory, "jobs", jobHash);
          const nativePrivateDirectory =
            job.termination_grace_ms !== undefined
              ? path.join(jobDirectory, "private-native")
              : undefined;
          const nativeResume = current.native_resume_directory;
          const prepared = await (async () => {
            await fs.mkdir(path.dirname(jobDirectory), {
              recursive: true,
              mode: 0o700
            });
            if (
              nativeResume &&
              path.resolve(nativeResume) !==
                path.join(jobDirectory, "native-replay")
            )
              throw new Error(
                "Native resume directory differs from the owned job directory"
              );
            await fs.mkdir(jobDirectory, {
              mode: 0o700,
              recursive: Boolean(nativeResume)
            });
            const resolveArgument = (value: string) =>
              value.replaceAll("__BENCHMARK_JOB_DIRECTORY__", jobDirectory);
            for (const [name, contents] of Object.entries(job.files ?? {})) {
              if (nativeResume) {
                if (
                  (await fs.readFile(path.join(jobDirectory, name), "utf8")) !==
                  resolveArgument(contents)
                )
                  throw new Error(
                    "Native resume private configuration changed"
                  );
                continue;
              }
              const file = await fs.open(
                path.join(jobDirectory, name),
                "wx",
                0o600
              );
              try {
                await file.writeFile(resolveArgument(contents));
                await file.sync();
              } finally {
                await file.close();
              }
            }
            const resolvedJob: BenchmarkJob = {
              ...job,
              command: {
                ...job.command,
                args: job.command.args.map(resolveArgument),
                cwd: resolveArgument(job.command.cwd),
                env:
                  job.command.env &&
                  Object.fromEntries(
                    Object.entries(job.command.env).map(([key, value]) => [
                      key,
                      resolveArgument(value)
                    ])
                  )
              }
            };
            if (nativeResume) {
              const runIndex = resolvedJob.command.args.indexOf("run");
              if (
                job.suite !== "experience-replay" ||
                runIndex < 0 ||
                job.execution?.kind === "docker"
              )
                throw new Error(
                  "Native subscription resume is unsupported for this command; Operator reconciliation required"
                );
              resolvedJob.command.args = [
                ...resolvedJob.command.args.slice(0, runIndex),
                "resume",
                "--run",
                nativeResume,
                ...(job.execution?.kind === "harbor-controller"
                  ? [
                      "--container-profile",
                      path.join(jobDirectory, "container-profile.json")
                    ]
                  : []),
                ...(options.acknowledgeUnknownQuotaReset
                  ? ["--acknowledge-unknown-quota-reset"]
                  : [])
              ];
            }
            if (job.execution?.kind === "harbor-controller") {
              if (!options.authGrantsPath)
                throw new Error(
                  "Harbor container execution requires operational --auth-grants"
                );
              resolvedJob.command.args.push(
                "--auth-grants",
                path.resolve(options.authGrantsPath)
              );
            }
            const handle = await fs.open(
              path.join(directory, "logs", `${jobHash}.log`),
              nativeResume ? "a" : "wx",
              0o600
            );
            return { resolvedJob, handle };
          })().catch(async () => {
            await authLease?.release();
            await transition({
              ...current,
              status: "blocked",
              ended_at: now(),
              reason:
                "Job preparation failed before launch. Check the private job directory, inputs and log permissions."
            });
            return undefined;
          });
          if (!prepared) continue;
          const { resolvedJob, handle } = prepared;
          try {
            await transition(started);
          } catch (error) {
            try {
              await handle.close();
            } finally {
              await authLease?.release();
            }
            throw error;
          }
          let logged = 0;
          let logWrites = Promise.resolve();
          let container: ProcessExecutionHandle | undefined;
          if (job.execution?.kind === "docker") {
            try {
              container = await launchContainerJob(
                job,
                {
                  planId: plan.id,
                  root: job.command.cwd,
                  jobDirectory,
                  signal: options.signal,
                  authLease
                },
                options.containerDependencies
              );
            } catch (error) {
              const cleanupRequired =
                !(error instanceof ContainerAdmissionError) ||
                error.cleanupRequired;
              if (!cleanupRequired) await authLease?.release();
              await handle.close();
              await transition({
                ...started,
                status: "blocked",
                ended_at: now(),
                reason:
                  error instanceof ContainerAdmissionError
                    ? error.message
                    : "Controlled container admission failed; no host fallback. Reconcile runtime/auth/service prerequisites.",
                ...(cleanupRequired ? { cleanup_required: true } : {})
              });
              continue;
            }
          }
          const child =
            container?.child ??
            spawn(resolvedJob.command.executable, resolvedJob.command.args, {
              cwd: resolvedJob.command.cwd,
              env: {
                ...process.env,
                ...resolvedJob.command.env,
                KOED_BENCHMARK_PROGRESS: "1",
                KOED_BENCHMARK_SUBSCRIPTION_RESERVE_PERCENT: String(
                  plan.config.subscription_quota?.reserve_percent ?? 0
                ),
                ...(nativePrivateDirectory
                  ? { KOED_BENCHMARK_PRIVATE_TEMP: nativePrivateDirectory }
                  : {})
              },
              shell: false,
              detached: process.platform !== "win32",
              stdio: ["ignore", "pipe", "pipe"]
            });
          let cancelled = false;
          let forced = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          let finishGrace = () => {};
          let graceCompletion = Promise.resolve();
          const groupExists = () => {
            if (!child.pid) return false;
            try {
              process.kill(
                process.platform === "win32" ? child.pid : -child.pid,
                0
              );
              return true;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ESRCH")
                return false;
              return true;
            }
          };
          const kill = (signal: NodeJS.Signals) => {
            try {
              if (child.pid && process.platform !== "win32")
                process.kill(-child.pid, signal);
              else child.kill(signal);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH")
                throw error;
            }
          };
          const stop = () => {
            if (cancelled) return;
            cancelled = true;
            if (container) {
              void container.close().catch(() => undefined);
              return;
            }
            kill("SIGTERM");
            graceCompletion = new Promise<void>((resolve) => {
              finishGrace = resolve;
            });
            timer = setTimeout(() => {
              timer = undefined;
              if (groupExists()) {
                forced = true;
                kill("SIGKILL");
              }
              finishGrace();
            }, job.termination_grace_ms ?? 500);
          };
          const log = (chunk: Buffer) => {
            const bytes = chunk.subarray(0, Math.max(0, LOG_LIMIT - logged));
            logged += bytes.length;
            if (bytes.length)
              logWrites = logWrites.then(async () => {
                await handle.write(bytes);
              });
          };
          let latestProgress: JobObservation["progress"];
          const latestQuota: SubscriptionQuotaSignal[] = [];
          let quotaRemainder = "";
          const consumeQuota = (chunk: Buffer) => {
            quotaRemainder += chunk.toString("utf8");
            const lines = quotaRemainder.split("\n");
            quotaRemainder = lines.pop()!;
            if (quotaRemainder.length > PROGRESS_LINE_LIMIT)
              quotaRemainder = "";
            for (const line of lines) {
              if (
                !line.startsWith("KOED_BENCHMARK_QUOTA ") ||
                line.length > PROGRESS_LINE_LIMIT
              )
                continue;
              try {
                const signals = parseSubscriptionQuotaEvidence(
                  JSON.parse(line.slice("KOED_BENCHMARK_QUOTA ".length))
                );
                latestQuota.splice(
                  0,
                  latestQuota.length,
                  ...latestQuotaSignals([...latestQuota, ...signals])
                );
                quotaSignals.splice(
                  0,
                  quotaSignals.length,
                  ...latestQuotaSignals([...quotaSignals, ...signals])
                );
              } catch {
                /* Only positive-schema native evidence can influence admission. */
              }
            }
          };
          let pendingProgress: JobObservation["progress"];
          let progressWrites = Promise.resolve();
          let updatingProgress = false;
          const consumeProgress = progressParser((progress) => {
            latestProgress = progress;
            pendingProgress = progress;
            if (updatingProgress) return;
            updatingProgress = true;
            progressWrites = (async () => {
              while (pendingProgress) {
                const update = pendingProgress;
                pendingProgress = undefined;
                await transition({ ...started, progress: update }, "snapshot");
              }
            })().finally(() => {
              updatingProgress = false;
            });
            // The completion promise below propagates failure after process cleanup.
            void progressWrites.catch(() => stop());
          });
          child.stdout.on("data", (chunk: Buffer) => {
            log(chunk);
            consumeProgress(chunk);
            consumeQuota(chunk);
          });
          child.stderr.on("data", log);
          const promise = new Promise<{ code: number | null; error?: string }>(
            (resolve) => {
              child.once("error", (error: Error) =>
                resolve({ code: null, error: error.message })
              );
              child.once("close", (code: number | null) => resolve({ code }));
            }
          )
            .then(async ({ code, error }) => {
              let containerCleanupRequired = false;
              let containerAttestation: ProcessExecutionAttestation | undefined;
              if (container) {
                try {
                  containerAttestation = await container.terminal;
                  await authLease?.release();
                } catch {
                  containerCleanupRequired = true;
                }
              }
              if (cancelled && !container) {
                if (!groupExists()) {
                  if (timer) clearTimeout(timer);
                  timer = undefined;
                  finishGrace();
                } else if (job.termination_grace_ms === undefined) {
                  if (timer) clearTimeout(timer);
                  timer = undefined;
                  forced = true;
                  kill("SIGKILL");
                  finishGrace();
                }
                await graceCompletion;
              }
              const cleanupSentinel = nativePrivateDirectory
                ? await fs
                    .lstat(
                      path.join(nativePrivateDirectory, "cleanup-required")
                    )
                    .then(
                      () => true,
                      (error: unknown) =>
                        (error as NodeJS.ErrnoException).code !== "ENOENT"
                    )
                : false;
              const cleanupRequired =
                containerCleanupRequired ||
                cleanupSentinel ||
                forced ||
                (job.termination_grace_ms !== undefined &&
                  child.pid !== undefined &&
                  (code === null ||
                    code === 130 ||
                    code === 143 ||
                    groupExists()));
              const cleanupReason = cleanupRequired
                ? "Process or native resource cleanup is unconfirmed; Operator reconciliation required"
                : undefined;
              await logWrites;
              await handle.sync();
              await handle.close();
              await progressWrites;
              const nativeRoot = path.join(jobDirectory, "native-replay");
              const marker =
                job.suite === "experience-replay" &&
                code !== 0 &&
                !cancelled &&
                !cleanupRequired
                  ? await readSubscriptionPause(nativeRoot)
                  : null;
              const pause =
                marker &&
                Date.parse(marker.pausedAt) >= Date.parse(started.started_at!)
                  ? marker
                  : null;
              if (pause) {
                latestQuota.splice(
                  0,
                  latestQuota.length,
                  ...latestQuotaSignals([...latestQuota, pause.signal])
                );
                quotaSignals.splice(
                  0,
                  quotaSignals.length,
                  ...latestQuotaSignals([...quotaSignals, pause.signal])
                );
              }
              let extracted: ExtractedMetrics = cancelled
                ? {
                    metrics: {},
                    reason: "Metrics unavailable: subprocess was cancelled"
                  }
                : await extractJobMetrics(resolvedJob, directory);
              if (code !== 0 && Object.keys(extracted.metrics).length) {
                const owned = await Promise.all(
                  Object.keys(extracted.metrics).map(async (metric) => {
                    const source =
                      extracted.metric_provenance?.[metric]?.source_file;
                    if (!source) return false;
                    const real = await fs
                      .realpath(source)
                      .catch(() => undefined);
                    const relative = real && path.relative(jobDirectory, real);
                    return (
                      relative !== undefined &&
                      relative !== "" &&
                      relative !== ".." &&
                      !relative.startsWith(`..${path.sep}`) &&
                      !path.isAbsolute(relative)
                    );
                  })
                );
                if (!owned.every(Boolean))
                  extracted = {
                    metrics: {},
                    reason:
                      "Metrics unavailable: failed invocation report is not owned by this private job directory"
                  };
              }
              await transition({
                ...started,
                ...extracted,
                subscription_quota: pause
                  ? [pause.signal]
                  : latestQuota.length
                    ? latestQuota
                    : undefined,
                native_resume_directory: pause ? nativeRoot : undefined,
                ...(latestProgress ? { progress: latestProgress } : {}),
                ...(cleanupRequired ? { cleanup_required: true } : {}),
                ...(containerAttestation
                  ? {
                      execution: {
                        kind: "docker" as const,
                        container_id: containerAttestation.containerId,
                        image_id: containerAttestation.imageId,
                        clean_policy: "koed-clean-container-v1" as const,
                        cleanup_confirmed: true as const
                      }
                    }
                  : {}),
                status: cancelled
                  ? "cancelled"
                  : pause
                    ? "paused"
                    : code === 0 && !containerCleanupRequired
                      ? "succeeded"
                      : "failed",
                exit_code: code,
                ended_at: now(),
                ...([
                  started.reason,
                  extracted.reason,
                  error,
                  cleanupReason
                ].some(Boolean)
                  ? {
                      reason: [
                        started.reason,
                        extracted.reason,
                        error,
                        cleanupReason
                      ]
                        .filter(Boolean)
                        .join("; ")
                    }
                  : {})
              });
            })
            .finally(() => {
              active.delete(job.id);
            });
          active.set(job.id, { job, promise, stop });
          if (options.signal?.aborted) stop();
        }
        if (!active.size) {
          const waiting = plan.jobs.filter(
            (job) =>
              job.execution?.kind === "docker" &&
              (!job.paid || options.confirmPaidRun) &&
              observations.some(
                (row) => row.job_id === job.id && row.status === "queued"
              )
          );
          if (waiting.length) {
            await authPool.waitForAvailability(
              waiting.map(authRequirements),
              options.signal
            );
            continue;
          }
          break;
        }
        await Promise.race([...active.values()].map((entry) => entry.promise));
      }
      await writes;
      emit("finished");
      return observations;
    } finally {
      options.signal?.removeEventListener("abort", abort);
      abort();
      await Promise.allSettled(
        [...active.values()].map((entry) => entry.promise)
      );
    }
  } finally {
    await journal?.close();
    await release();
  }
}
