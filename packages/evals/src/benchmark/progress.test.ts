/* eslint-disable no-control-regex -- Assert terminal escape handling. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProgressReporter } from "./progress.js";
import type { BenchmarkEvent, BenchmarkPlan } from "./types.js";

const plan: BenchmarkPlan = {
  schema_version: 1,
  id: "plan",
  created_at: "2026-10-20T00:00:00Z",
  repository_commit: "abc",
  config: {
    schema_version: 1,
    output_directory: "/private/output",
    limits: { max_tasks: 2, max_total_model_sessions: 4 },
    profiles: {},
    benchmarks: []
  },
  warnings: [],
  jobs: [
    {
      id: "job",
      suite: "test\u001b[31m\nSuite",
      mode: "live",
      repeat: 1,
      paid: true,
      model_sessions: 3,
      exclusive_resources: [],
      evidence: "/private/evidence",
      command: { executable: "secret", args: ["token"], cwd: "/private/work" },
      profile: { harness: "codex", model: "model" }
    }
  ]
};
const event: BenchmarkEvent = {
  type: "job",
  timestamp: "2026-10-20T00:00:03Z",
  plan_id: "plan",
  observations: [
    {
      job_id: "job",
      suite: "test",
      status: "running",
      started_at: "2026-10-20T00:00:00Z",
      reason: "secret /private/path"
    }
  ]
};
function output(tty: boolean) {
  let text = "";
  return {
    stream: {
      isTTY: tty,
      columns: 80,
      write: (chunk: string) => {
        text += chunk;
        return true;
      }
    } as NodeJS.WriteStream,
    read: () => text
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(event.timestamp));
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
describe("benchmark progress", () => {
  it("refreshes quiet TTY elapsed time while preserving last-observed native data", () => {
    const target = output(true);
    const reporter = createProgressReporter(plan, { stream: target.stream });
    reporter.onEvent({
      ...event,
      observations: event.observations.map((item) => ({
        ...item,
        progress: { phase: "agent", completed: 0, total: 1, active_sessions: 1 }
      }))
    });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2_000);
    const clean = target
      .read()
      .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
      .replaceAll("\r", "");
    expect(clean).toContain("Elapsed 5s");
    expect(clean).toContain("last event 2s ago");
    expect(clean).toContain(
      "Native phase/session data: last-observed snapshots"
    );
    expect(clean).toContain("agent [----------------] 0/1");
    expect(clean).toContain(
      "Native-reported active sessions 1 (measured; separate from reservations)"
    );
    expect(clean).toContain("Progress heartbeat (no new native event)");
    expect(clean).not.toContain("agent [################] 1/1");
    reporter.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps narrow quiet TTY refresh frames within the available columns", () => {
    const target = output(true);
    const reporter = createProgressReporter(plan, {
      stream: target.stream,
      width: 24
    });
    reporter.onEvent(event);
    vi.advanceTimersByTime(3_000);
    const clean = target
      .read()
      .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
      .replaceAll("\r", "");
    expect(
      clean.split("\n").every((line) => Array.from(line).length <= 23)
    ).toBe(true);
    expect(target.read()).toMatch(/\u001b\[\d+A/);
    reporter.close();
  });
  it("bounds plain heartbeats to one per quiet minute and resets quiet time on real events", () => {
    const target = output(false);
    const reporter = createProgressReporter(plan, {
      stream: target.stream,
      format: "plain"
    });
    reporter.onEvent(event);
    const initial = target.read();
    vi.advanceTimersByTime(59_999);
    expect(target.read()).toBe(initial);
    vi.advanceTimersByTime(1);
    expect(target.read()).toContain("Elapsed 63s");
    expect(target.read().match(/Progress heartbeat/g)).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    reporter.onEvent({ ...event, timestamp: "2026-10-20T00:01:33Z" });
    const updated = target.read();
    vi.advanceTimersByTime(59_999);
    expect(target.read()).toBe(updated);
    vi.advanceTimersByTime(1);
    expect(target.read()).toContain("Elapsed 153s");
    expect(target.read().match(/Progress heartbeat/g)).toHaveLength(2);
    expect(target.read()).not.toContain("\u001b");
    reporter.close();
  });
  it("does not start a timer before a valid known-job event, and unrefs its owned timer", () => {
    const target = output(true);
    const reporter = createProgressReporter(plan, { stream: target.stream });
    const timeout = vi.spyOn(globalThis, "setTimeout");
    reporter.onEvent({ ...event, plan_id: "other" });
    reporter.onEvent({ ...event, timestamp: "invalid" });
    reporter.onEvent({ ...event, observations: [] });
    reporter.onEvent({
      ...event,
      observations: [{ ...event.observations[0]!, job_id: "unknown" }]
    });
    expect(timeout).not.toHaveBeenCalled();
    expect(target.read()).toBe("");
    reporter.onEvent(event);
    const timer = timeout.mock.results[0]?.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    reporter.close();
    reporter.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["succeeded", "failed", "blocked", "cancelled"] as const)(
    "stops refreshing when every job is %s",
    (status) => {
      const target = output(true);
      const reporter = createProgressReporter(plan, { stream: target.stream });
      reporter.onEvent(event);
      vi.advanceTimersByTime(2_000);
      reporter.onEvent({
        ...event,
        timestamp: "2026-10-20T00:00:05Z",
        observations: [{ ...event.observations[0]!, status }]
      });
      const terminalOutput = target.read();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(120_000);
      expect(target.read()).toBe(terminalOutput);
      reporter.close();
    }
  );
  it("clears a live timer at close or an explicit finished event", () => {
    for (const finish of [false, true]) {
      const target = output(false);
      const reporter = createProgressReporter(plan, { stream: target.stream });
      reporter.onEvent(event);
      if (finish) reporter.onEvent({ ...event, type: "finished" });
      else reporter.close();
      const terminalOutput = target.read();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(120_000);
      reporter.onEvent(event);
      expect(target.read()).toBe(terminalOutput);
      reporter.close();
    }
  });
  it("anchors subsequent event timestamps without rewinding elapsed time", () => {
    const target = output(false);
    const reporter = createProgressReporter(plan, { stream: target.stream });
    reporter.onEvent(event);
    vi.advanceTimersByTime(20_000);
    reporter.onEvent({ ...event, timestamp: "2026-10-20T00:00:04Z" });
    expect(target.read()).toContain("Elapsed 23s");
    vi.advanceTimersByTime(60_000);
    expect(target.read()).toContain("Elapsed 83s");
    reporter.close();
  });
  it("keeps JSON event-only throughout quiet periods without allocating a refresh timer", () => {
    const target = output(true);
    const reporter = createProgressReporter(plan, {
      stream: target.stream,
      format: "json"
    });
    reporter.onEvent(event);
    const initial = target.read();
    vi.advanceTimersByTime(600_000);
    expect(target.read()).toBe(initial);
    expect(vi.getTimerCount()).toBe(0);
    reporter.close();
  });
  it("attributes mixed-harness reservations to the authoritative map independently of measured activity", () => {
    const target = output(false);
    const reporter = createProgressReporter(
      {
        ...plan,
        jobs: plan.jobs.map((job) => ({
          ...job,
          model_sessions: 2,
          sessions_by_harness: { claude: 1, codex: 1 },
          profile: { harness: "claude", model: "subject" }
        }))
      },
      { stream: target.stream }
    );
    reporter.onEvent({
      ...event,
      observations: event.observations.map((item) => ({
        ...item,
        progress: {
          phase: "attempts",
          completed: 0,
          total: 1,
          active_sessions: 0
        }
      }))
    });
    expect(target.read()).toContain(
      "Session reservations 2/4 (not live activity)"
    );
    expect(target.read()).toContain(
      "codex reservations 1; role activity unavailable"
    );
    expect(target.read()).toContain(
      "claude reservations 1; role activity unavailable"
    );
    expect(target.read()).toContain(
      "pi reservations 0; role activity unavailable"
    );
    expect(target.read()).toContain(
      "Native-reported active sessions 0 (measured; separate from reservations)"
    );
  });
  it("uses mapped reservations for jobs without a subject profile", () => {
    const target = output(false);
    const reporter = createProgressReporter(
      {
        ...plan,
        jobs: plan.jobs.map((job) => ({
          ...job,
          profile: undefined,
          sessions_by_harness: { codex: 3 }
        }))
      },
      { stream: target.stream }
    );
    reporter.onEvent(event);
    expect(target.read()).toContain(
      "codex reservations 3; role activity unavailable"
    );
    expect(target.read()).not.toContain(
      "Unattributed session reservations present"
    );
  });
  it("labels legacy reservations without a map or profile as unattributed", () => {
    const target = output(false);
    const reporter = createProgressReporter(
      {
        ...plan,
        jobs: plan.jobs.map((job) => ({ ...job, profile: undefined }))
      },
      { stream: target.stream }
    );
    reporter.onEvent(event);
    for (const harness of ["codex", "claude", "pi"])
      expect(target.read()).toContain(
        `${harness} reservations 0; role activity unavailable`
      );
    expect(target.read()).toContain(
      "Unattributed session reservations present; harness unavailable"
    );
    expect(target.read()).toContain(
      "Session reservations 3/4 (not live activity)"
    );
  });
  it("reports reservations and native progress without private execution details", () => {
    const target = output(false);
    const reporter = createProgressReporter(plan, { stream: target.stream });
    reporter.onEvent(event);
    expect(target.read()).toContain("Elapsed 3s");
    expect(target.read()).toContain(
      "Session reservations 3/4 (not live activity)"
    );
    expect(target.read()).toContain(
      "codex reservations 3; role activity unavailable"
    );
    expect(target.read()).toContain("testSuite [");
    expect(target.read()).not.toMatch(/secret|private|token|\u001b/);
    reporter.onEvent({
      ...event,
      type: "finished",
      observations: [{ job_id: "job", suite: "test", status: "blocked" }]
    });
    expect(target.read()).toContain(
      "1/1 running 0 failed 0 blocked 1 cancelled 0"
    );
    reporter.close();
    const before = target.read();
    reporter.onEvent(event);
    expect(target.read()).toBe(before);
  });
  it("renders narrow TTY frames within available columns and updates in place", () => {
    const target = output(true);
    const reporter = createProgressReporter(plan, {
      stream: target.stream,
      width: 24
    });
    reporter.onEvent(event);
    reporter.onEvent({
      ...event,
      observations: [{ job_id: "job", suite: "test", status: "cancelled" }]
    });
    const clean = target
      .read()
      .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
      .replace(/\r/g, "");
    expect(
      clean.split("\n").every((line) => Array.from(line).length <= 23)
    ).toBe(true);
    expect(target.read()).toMatch(/\u001b\[\d+A/);
  });
  it("emits parseable privacy-safe JSONL without terminal control sequences", () => {
    const target = output(true);
    const reporter = createProgressReporter(plan, {
      stream: target.stream,
      format: "json"
    });
    reporter.onEvent(event);
    reporter.onEvent({ ...event, type: "finished" });
    const lines = target
      .read()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { observations: unknown[] });
    expect(lines).toHaveLength(2);
    expect(lines[0]?.observations).toEqual([
      { job_id: "job", status: "running", exit_code: null }
    ]);
    expect(target.read()).not.toMatch(/secret|private|token|\u001b/);
  });
  it("renders nested native attempts and measured sessions separately from reservations", () => {
    const target = output(false);
    const reporter = createProgressReporter(plan, { stream: target.stream });
    for (let completed = 0; completed <= 20; completed++) {
      reporter.onEvent({
        ...event,
        observations: event.observations.map((item) => ({
          ...item,
          progress: {
            phase: "attempts",
            completed,
            total: 20,
            active_sessions: 2
          }
        }))
      });
    }
    expect(target.read()).toContain("attempts [----------------] 0/20");
    expect(target.read()).toContain("attempts [########--------] 10/20");
    expect(target.read()).toContain("attempts [################] 20/20");
    expect(target.read()).toContain(
      "Native-reported active sessions 2 (measured; separate from reservations)"
    );
    expect(target.read()).toContain(
      "Session reservations 3/4 (not live activity)"
    );
  });
  it("bounds invalid nested counters, strips phase controls, and leaves unknown totals indeterminate", () => {
    const target = output(false);
    const reporter = createProgressReporter(plan, { stream: target.stream });
    const json = output(false);
    const machine = createProgressReporter(plan, {
      stream: json.stream,
      format: "json"
    });
    const invalid = {
      ...event,
      observations: event.observations.map((item) => ({
        ...item,
        progress: {
          phase: "attempts\u001b[31m\n/private/path",
          completed: 999,
          total: 20,
          active_sessions: -2
        }
      }))
    };
    reporter.onEvent(invalid);
    machine.onEvent(invalid);
    expect(target.read()).toContain("attempts[path] [################] 20/20");
    expect(target.read()).not.toContain("active sessions -2");
    expect(JSON.parse(json.read()) as unknown).toMatchObject({
      observations: [
        { progress: { phase: "attempts[path]", completed: 20, total: 20 } }
      ]
    });
    const unknown = {
      ...event,
      observations: event.observations.map((item) => ({
        ...item,
        progress: {
          phase: "discovering",
          completed: -1,
          total: 0,
          active_sessions: Number.NaN
        }
      }))
    };
    reporter.onEvent(unknown);
    expect(target.read()).toContain(
      "discovering [????????????????] indeterminate"
    );
    machine.onEvent({
      ...event,
      observations: event.observations.map((item) => ({
        ...item,
        progress: {
          phase: "invalid",
          completed: Number.POSITIVE_INFINITY,
          total: Number.NaN
        }
      }))
    });
    expect(json.read()).not.toMatch(/NaN|Infinity|\u001b|\/private/);
  });
});
