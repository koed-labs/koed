import type {
  BenchmarkEvent,
  BenchmarkPlan,
  JobObservation,
  JobStatus
} from "./types.js";

const terminal = new Set<JobStatus>([
  "succeeded",
  "failed",
  "blocked",
  "cancelled"
]);

/* eslint-disable no-control-regex -- Explicitly strip terminal control sequences from untrusted labels. */
/** Labels are metadata only; execution arguments and diagnostic text are never printed. */
export function safeLabel(value: string): string {
  return value
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
      ""
    )
    .replace(/(^|[\s(=:"'])(?:[A-Za-z]:[\\/]|\/|~\/)[^\s|,;]+/g, "$1[path]")
    .replace(/\/[\w.-]+\/[^\s|,;]*/g, "[path]");
}
/* eslint-enable no-control-regex */

export function safeProgress(
  progress: JobObservation["progress"]
): JobObservation["progress"] {
  if (!progress) return undefined;
  const total =
    Number.isSafeInteger(progress.total) && progress.total > 0
      ? progress.total
      : 0;
  const completed = Number.isSafeInteger(progress.completed)
    ? Math.min(total, Math.max(0, progress.completed))
    : 0;
  return {
    phase: safeLabel(progress.phase),
    completed,
    total,
    ...(Number.isSafeInteger(progress.active_sessions) &&
    (progress.active_sessions ?? -1) >= 0
      ? { active_sessions: progress.active_sessions }
      : {})
  };
}

export function createProgressReporter(
  plan: BenchmarkPlan,
  options: {
    stream?: NodeJS.WriteStream;
    format?: "auto" | "plain" | "json";
    width?: number;
  } = {}
): { onEvent(event: BenchmarkEvent): void; close(): void } {
  const stream = options.stream ?? process.stderr;
  const format = options.format ?? "auto";
  const tty = format === "auto" && Boolean(stream.isTTY);
  const observations = new Map<string, JobObservation>();
  let previousLines = 0;
  let closed = false;
  let finished = false;
  let firstTimestamp: number | undefined;
  let clock: { timestamp: number; receivedAt: number } | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const stopRefresh = () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = undefined;
  };
  const currentTime = () =>
    clock ? clock.timestamp + Math.max(0, Date.now() - clock.receivedAt) : 0;
  const count = (jobs: typeof plan.jobs, status: JobStatus) =>
    jobs.filter((job) => observations.get(job.id)?.status === status).length;
  const summary = (jobs: typeof plan.jobs) => {
    const done = jobs.filter((job) =>
      terminal.has(observations.get(job.id)?.status ?? "queued")
    ).length;
    return {
      done,
      text: `${done}/${jobs.length} running ${count(jobs, "running")} failed ${count(jobs, "failed")} blocked ${count(jobs, "blocked")} cancelled ${count(jobs, "cancelled")} paused ${count(jobs, "paused")}`
    };
  };
  const render = (heartbeat = false) => {
    const now = currentTime();
    const starts = [...observations.values()]
      .flatMap((item) => (item.started_at ? [Date.parse(item.started_at)] : []))
      .filter(Number.isFinite);
    const start = Math.min(firstTimestamp ?? now, ...starts);
    const elapsed = Math.max(
      0,
      Math.floor(((Number.isFinite(now) ? now : start) - start) / 1000)
    );
    const width = Math.max(
      1,
      Math.floor(options.width ?? stream.columns ?? 100) - 1
    );
    const bar = (done: number, total: number) => {
      const size = width < 60 ? 6 : 16;
      if (!total) return `[${"?".repeat(size)}]`;
      const filled = Math.min(
        size,
        Math.max(0, Math.floor((size * done) / total))
      );
      return `[${"#".repeat(filled)}${"-".repeat(size - filled)}]`;
    };
    const overall = summary(plan.jobs);
    const lines = [
      ...(heartbeat ? ["Progress heartbeat (no new native event)"] : []),
      `Suite ${bar(overall.done, plan.jobs.length)} ${overall.text}`,
      `Elapsed ${elapsed}s | current jobs ${count(plan.jobs, "running")}/${plan.config.limits.max_tasks} | last event ${Math.floor(Math.max(0, Date.now() - (clock?.receivedAt ?? Date.now())) / 1000)}s ago`,
      "Native phase/session data: last-observed snapshots"
    ];
    for (const suite of [...new Set(plan.jobs.map((job) => job.suite))]) {
      const jobs = plan.jobs.filter((job) => job.suite === suite);
      if (!jobs.some((job) => observations.get(job.id)?.status === "running"))
        continue;
      const state = summary(jobs);
      lines.push(
        `${safeLabel(suite)} ${bar(state.done, jobs.length)} ${state.text}`
      );
      for (const job of jobs.filter(
        (item) => observations.get(item.id)?.status === "running"
      )) {
        lines.push(
          `  ${safeLabel(job.id)} ${job.profile ? safeLabel(job.profile.model) : "native"}`
        );
        const progress = safeProgress(observations.get(job.id)?.progress);
        if (progress) {
          lines.push(
            `    ${progress.phase} ${bar(progress.completed, progress.total)} ${progress.total ? `${progress.completed}/${progress.total}` : "indeterminate"}`
          );
          if (progress.active_sessions !== undefined)
            lines.push(
              `    Native-reported active sessions ${progress.active_sessions} (measured; separate from reservations)`
            );
        }
      }
    }
    const active = plan.jobs.filter(
      (job) => observations.get(job.id)?.status === "running"
    );
    for (const row of observations.values()) {
      if (row.status !== "paused") continue;
      const resets =
        row.subscription_quota?.map((signal) =>
          signal.resetsAt === null
            ? "unknown; acknowledgement required"
            : new Date(signal.resetsAt * 1000).toISOString()
        ) ?? [];
      lines.push(
        `Paused ${safeLabel(row.job_id)} | reset ${resets.join(", ") || "unknown"}`
      );
    }
    lines.push(
      `Session reservations ${active.reduce((sum, job) => sum + job.model_sessions, 0)}/${plan.config.limits.max_total_model_sessions} (not live activity)`
    );
    for (const harness of ["codex", "claude", "pi"] as const) {
      const reserved = active.reduce(
        (sum, job) =>
          sum +
          (job.sessions_by_harness
            ? (job.sessions_by_harness[harness] ?? 0)
            : job.profile?.harness === harness
              ? job.model_sessions
              : 0),
        0
      );
      lines.push(
        `${harness} reservations ${reserved}; role activity unavailable`
      );
    }
    if (
      active.some(
        (job) => !job.sessions_by_harness && !job.profile && job.model_sessions
      )
    )
      lines.push(
        "Unattributed session reservations present; harness unavailable"
      );
    const rendered = tty
      ? lines.flatMap((line) => {
          // ASCII display cells keep wrapping predictable for wide/combining labels.
          const characters = Array.from(line.replace(/[^\x20-\x7e]/g, "?"));
          const chunks: string[] = [];
          for (let index = 0; index < characters.length; index += width)
            chunks.push(characters.slice(index, index + width).join(""));
          return chunks;
        })
      : lines;
    if (tty && previousLines) stream.write(`\u001b[${previousLines}A`);
    for (const line of rendered)
      stream.write(`${tty ? "\u001b[2K\r" : ""}${line}\n`);
    if (tty) {
      for (let index = rendered.length; index < previousLines; index++)
        stream.write("\u001b[2K\r\n");
      if (previousLines > rendered.length)
        stream.write(`\u001b[${previousLines - rendered.length}A`);
    }
    previousLines = rendered.length;
  };
  const scheduleRefresh = () => {
    stopRefresh();
    if (
      closed ||
      finished ||
      !clock ||
      format === "json" ||
      summary(plan.jobs).done === plan.jobs.length
    )
      return;
    refreshTimer = setTimeout(
      () => {
        refreshTimer = undefined;
        if (closed || finished) return;
        render(true);
        scheduleRefresh();
      },
      tty ? 1_000 : 60_000
    );
    refreshTimer.unref();
  };
  return {
    onEvent(event) {
      if (closed || finished || event.plan_id !== plan.id) return;
      const timestamp = Date.parse(event.timestamp);
      if (format !== "json" && !Number.isFinite(timestamp)) return;
      for (const observation of event.observations) {
        if (plan.jobs.some((job) => job.id === observation.job_id))
          observations.set(observation.job_id, observation);
      }
      if (format === "json") {
        stream.write(
          `${JSON.stringify({
            type: event.type,
            timestamp: safeLabel(event.timestamp),
            plan_id: safeLabel(plan.id),
            observations: event.observations
              .filter((item) => observations.has(item.job_id))
              .map((item) => ({
                job_id: safeLabel(item.job_id),
                status: item.status,
                exit_code: item.exit_code ?? null,
                progress: safeProgress(item.progress)
              }))
          })}\n`
        );
        return;
      }
      if (!observations.size) return;
      firstTimestamp ??= timestamp;
      clock = {
        timestamp: Math.max(timestamp, currentTime()),
        receivedAt: Date.now()
      };
      render();
      finished = event.type === "finished";
      scheduleRefresh();
    },
    close() {
      closed = true;
      stopRefresh();
    }
  };
}
