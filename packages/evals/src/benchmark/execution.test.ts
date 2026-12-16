import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { watch } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executePlan, loadRun } from "./execution.js";
import type { BenchmarkEvent, BenchmarkJob, BenchmarkPlan } from "./types.js";
import { repositoryProvenance } from "./provenance.js";
import { runtimeFixture } from "./runtime-manifest.test-fixtures.js";
import { parseContainerRuntimeManifest } from "./runtime-manifest.js";
import { attachContainerExecution } from "./container-plan.js";
import type { ContainerExecutionDependencies } from "./container-execution.js";

const sourceRoot = process.cwd();
let cwd: string;
let commit: string;
const temporary: string[] = [];
async function directory() {
  const base = path.join(sourceRoot, "scratch");
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, "execution-test-"));
  temporary.push(root);
  return path.join(root, "run");
}
beforeEach(async () => {
  cwd = path.dirname(await directory());
  execFileSync("git", ["init", "-q"], { cwd });
  await fs.writeFile(path.join(cwd, "fixture.txt"), "fixture");
  execFileSync("git", ["add", "fixture.txt"], { cwd });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-qm",
      "fixture"
    ],
    { cwd }
  );
  commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd,
    encoding: "utf8"
  }).trim();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    temporary
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true }))
  );
});
function job(id: string, script = "setTimeout(() => {}, 40)"): BenchmarkJob {
  return {
    id,
    suite: "fixture",
    mode: "fixture",
    repeat: 1,
    paid: false,
    model_sessions: 0,
    exclusive_resources: [],
    evidence: "fixture",
    command: { executable: process.execPath, args: ["-e", script], cwd }
  };
}
function plan(jobs: BenchmarkJob[]): BenchmarkPlan {
  return {
    schema_version: 1,
    id: "test",
    created_at: "2026-10-20T00:00:00Z",
    repository_commit: commit,
    warnings: [],
    jobs,
    config: {
      schema_version: 1,
      output_directory: "unused",
      limits: { max_tasks: 2, max_total_model_sessions: 4 },
      profiles: {},
      benchmarks: []
    }
  };
}

describe("bounded benchmark execution", () => {
  it.each([false, true])(
    "admits disjoint Harbor roles concurrently and queues shared roles (shared=%s)",
    async (shared) => {
      const events: BenchmarkEvent[] = [];
      const jobs = ["coding-a", shared ? "coding-a" : "coding-b"].map(
        (coding, index) => {
          const materialized = attachContainerExecution(
            {
              ...job(`role-${index}`),
              suite: "experience-replay",
              auth_roles: { coding },
              files: {
                "native-config.json": JSON.stringify({
                  coding_agent: { harness: "codex" }
                })
              },
              command: { ...job("fixture").command, args: ["--cold-baseline"] }
            },
            {
              root: cwd,
              runtime: parseContainerRuntimeManifest(runtimeFixture()),
              runtimeHash: "a".repeat(64),
              authGrants: { codex: ["coding-a", "coding-b"] },
              selection: { suite: "experience-replay" }
            }
          );
          // Exercise admission with harmless subprocesses, not native AI Clients.
          return {
            ...job(`fixture-${index}`),
            exclusive_resources: materialized.exclusive_resources
          };
        }
      );
      const result = await executePlan(plan(jobs), {
        runDirectory: await directory(),
        onEvent: (event) => events.push(event)
      });
      expect(
        result.every((observation) => observation.status === "succeeded")
      ).toBe(true);
      expect(
        Math.max(
          ...events.map(
            (event) =>
              event.observations.filter(
                (observation) => observation.status === "running"
              ).length
          )
        )
      ).toBe(shared ? 1 : 2);
    }
  );
  it.each([
    { controlled: false, setupFailed: false },
    { controlled: true, setupFailed: false },
    { controlled: true, setupFailed: true }
  ])(
    "resumes a native quota interruption without mislabeling new failures (controlled=$controlled, setupFailed=$setupFailed)",
    async ({ controlled, setupFailed }) => {
      const script = path.join(cwd, "native-fixture.mjs");
      await fs.writeFile(
        script,
        `
      import fs from 'node:fs/promises';
      import path from 'node:path';
      const [command, directory] = process.argv.slice(2);
      if (command === 'run') {
        await fs.mkdir(directory, {recursive:true});
        await fs.writeFile(path.join(directory, 'completed-attempt'), 'preserved');
        await fs.writeFile(path.join(directory, 'subscription-pause.json'), JSON.stringify({
          schemaVersion:'koed-subscription-pause-v1', pausedAt:new Date().toISOString(),
          signal:{provider:'codex',source:'native_error',kind:'subscription_exhausted',scope:null,
          status:'exhausted',usedPercent:null,resetsAt:1,windowMinutes:null,observedAt:new Date().toISOString()}
        }));
        console.log('first-attempt'); process.exitCode=1;
      } else {
        if(command !== 'resume' || directory !== '--run') throw Error('wrong resume args');
        const root=process.argv[4];
        if(await fs.readFile(path.join(root, 'completed-attempt'),'utf8') !== 'preserved') throw Error('lost work');
        console.log('resumed-attempt');
        if (${setupFailed}) { console.error('new database setup failure'); process.exitCode=1; }
      }
    `
      );
      const native = {
        ...job("native"),
        suite: "experience-replay",
        command: {
          executable: process.execPath,
          args: [script, "run", "__BENCHMARK_JOB_DIRECTORY__/native-replay"],
          cwd
        }
      };
      if (controlled) {
        const source = await repositoryProvenance(cwd);
        const raw = runtimeFixture();
        Object.assign(raw.source, source, {
          repository_fingerprint: source.source_fingerprint
        });
        delete (raw.source as Record<string, unknown>).source_fingerprint;
        Object.assign(native, {
          execution: {
            kind: "harbor-controller",
            runtime: parseContainerRuntimeManifest(raw),
            runtime_manifest_sha256: "fixture",
            auth_grants: {}
          },
          files: { "container-profile.json": "{}" }
        });
        native.command.args.push(
          "--container-profile",
          "__BENCHMARK_JOB_DIRECTORY__/container-profile.json"
        );
      }
      const fixture = plan([native]);
      const runDirectory = await directory();
      const first = await executePlan(fixture, {
        runDirectory,
        authGrantsPath: "/private/fixture-grants.json"
      });
      expect(first[0]?.status).toBe("paused");
      const resumed = await executePlan(fixture, {
        runDirectory,
        resume: true,
        authGrantsPath: "/private/fixture-grants.json"
      });
      expect(resumed[0]?.status).toBe(setupFailed ? "failed" : "succeeded");
      expect(resumed[0]?.subscription_quota).toBeUndefined();
      const log = await fs.readFile(
        path.join(
          runDirectory,
          "logs",
          `${createHash("sha256").update("native").digest("hex")}.log`
        ),
        "utf8"
      );
      expect(log).toContain("first-attempt");
      expect(log).toContain("resumed-attempt");
      if (setupFailed) expect(log).toContain("new database setup failure");
    }
  );
  it("retains validated quota evidence and pauses only new affected work", async () => {
    const signal = {
      provider: "codex",
      source: "codex_account_rate_limits",
      kind: "subscription_window",
      scope: "five_hour",
      status: "available",
      usedPercent: 95,
      resetsAt: null,
      windowMinutes: 300,
      observedAt: "2026-10-26T00:00:00Z",
      secret: "must-not-be-retained"
    };
    const first = job(
      "first",
      `console.log(${JSON.stringify(`KOED_BENCHMARK_QUOTA ${JSON.stringify({ schema_version: "koed-subscription-quota-v1", signals: [signal] })}`)})`
    );
    const next = {
      ...job("next"),
      paid: true,
      model_sessions: 1,
      sessions_by_harness: { codex: 1 }
    };
    const other = {
      ...job("other"),
      model_sessions: 1,
      sessions_by_harness: { claude: 1 }
    };
    const fixture = plan([first, next, other]);
    fixture.config.limits.max_tasks = 1;
    fixture.config.subscription_quota = { reserve_percent: 10 };
    const runDirectory = await directory();
    const observed = await executePlan(fixture, {
      runDirectory,
      confirmPaidRun: true
    });
    expect(observed.map((row) => row.status)).toEqual([
      "succeeded",
      "paused",
      "succeeded"
    ]);
    expect(JSON.stringify(observed)).not.toContain("must-not-be-retained");
    expect((await loadRun(runDirectory)).observations).toEqual(observed);
    const held = await executePlan(fixture, {
      runDirectory,
      resume: true,
      acknowledgeUnknownQuotaReset: true
    });
    expect(held[1]?.status).toBe("paused");
    const resumed = await executePlan(fixture, {
      runDirectory,
      resume: true,
      confirmPaidRun: true,
      acknowledgeUnknownQuotaReset: true
    });
    expect(resumed.map((row) => row.status)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded"
    ]);
    expect(resumed[0]?.started_at).toBe(observed[0]?.started_at);
  });
  it.each([false, true, "preparation"] as const)(
    "holds a whole-job native authority lease through confirmed container cleanup (scenario=%s)",
    async (scenario) => {
      const uncertain = scenario === true;
      const runDirectory = await directory();
      const authDirectory = await directory();
      await fs.mkdir(authDirectory);
      const authority = path.join(authDirectory, "auth.json");
      const nativeAuth = JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: { access_token: "private-native-fixture" }
      });
      await fs.writeFile(authority, nativeAuth, { mode: 0o600 });
      const descriptor = path.join(authDirectory, "grants.json");
      await fs.writeFile(
        descriptor,
        JSON.stringify({
          schema_version: "koed-benchmark-auth-grants-v1",
          grants: {
            one: {
              harness: "codex",
              custody: "benchmark-owned",
              kind: "codex-chatgpt-file",
              path: authority
            }
          }
        }),
        { mode: 0o600 }
      );
      const source = await repositoryProvenance(cwd);
      const raw = runtimeFixture();
      Object.assign(raw.source, source, {
        repository_fingerprint: source.source_fingerprint
      });
      delete (raw.source as Record<string, unknown>).source_fingerprint;
      const runtime = parseContainerRuntimeManifest(raw);
      const jobs = ["first", "second"].map((id) => ({
        ...job(id),
        suite: "tool-choice",
        mode: "live",
        paid: true,
        model_sessions: 1,
        sessions_by_harness: { codex: 1 },
        command: {
          executable: "node",
          cwd,
          args: [
            path.join(cwd, "packages/evals/dist/tool-choice/live-runner.js"),
            "--guidance",
            "tools-only",
            "--out",
            "__BENCHMARK_JOB_DIRECTORY__/native-report.json"
          ]
        },
        execution: {
          kind: "docker" as const,
          runtime,
          runtime_manifest_sha256: "a".repeat(64),
          auth_grants: { codex: ["one"] }
        }
      }));
      if (scenario === "preparation") {
        jobs[0]!.files = { "config.json": "{}" };
        const open = fs.open.bind(fs);
        vi.spyOn(fs, "open").mockImplementation((...args) => {
          if (String(args[0]).endsWith("/config.json"))
            return Promise.reject(
              new Error("Fixture configuration write failure")
            );
          return open(...args);
        });
      }
      const options: ContainerExecutionDependencies = {
        prepareServices: async () => ({
          networkName: "fixture-network",
          environment: {},
          hostEnvironment: {},
          mounts: [],
          attestation: {
            schemaVersion: "koed-benchmark-container-services-attestation-v1",
            profileSha256: null,
            networkName: "fixture-network",
            services: []
          },
          close: async () => ({ cleanupConfirmed: true, containers: [] })
        }),
        createBackend: async (options) => ({
          spawn: () => {
            const output = options.mounts.find(
              (mount) => mount.target === "/results"
            )!.source;
            const script = `require('node:fs').writeFileSync(${JSON.stringify(path.join(output, "native-report.json"))}, JSON.stringify({runs:[{caseId:'fixture'}],totalScore:1,maxScore:1}));setTimeout(()=>{},30)`;
            const child = spawn(process.execPath, ["-e", script], {
              stdio: "pipe"
            });
            const terminal = new Promise<
              import("@koed-labs/mcp-server/process-execution").ProcessExecutionAttestation
            >((resolve, reject) =>
              child.once("close", () =>
                uncertain
                  ? reject(new Error("fixture cleanup unconfirmed"))
                  : resolve({
                      containerName: "fixture",
                      containerId: "f".repeat(64),
                      imageId: runtime.image.id,
                      nativeExecutable: "/usr/local/bin/node",
                      exitCode: 0,
                      cleanupConfirmed: true
                    })
              )
            );
            return {
              child,
              terminal,
              close: async () => {
                child.kill("SIGTERM");
                return terminal;
              },
              inspect: async () => ({
                id: "f".repeat(64),
                running: true,
                ports: {}
              })
            };
          }
        })
      };
      const activeCounts: number[] = [];
      const result = await executePlan(plan(jobs), {
        runDirectory,
        confirmPaidRun: true,
        authGrantsPath: descriptor,
        containerDependencies: options,
        onEvent: (event) =>
          activeCounts.push(
            event.observations.filter((row) => row.status === "running").length
          )
      });
      expect(Math.max(...activeCounts)).toBe(1);
      expect(await fs.readFile(authority, "utf8")).toBe(nativeAuth);
      if (scenario === "preparation") {
        expect(result.map((row) => row.status)).toEqual([
          "blocked",
          "succeeded"
        ]);
        expect(result[0]?.started_at).toBeUndefined();
        expect(result[0]?.reason).toContain("Job preparation failed");
        await expect(
          fs.lstat(`${authority}.koed-benchmark-lease`)
        ).rejects.toMatchObject({ code: "ENOENT" });
      } else if (uncertain) {
        expect(result.map((row) => row.status)).toEqual(["failed", "blocked"]);
        expect(result[0]?.cleanup_required).toBe(true);
        expect(
          await fs.lstat(`${authority}.koed-benchmark-lease`)
        ).toBeDefined();
      } else {
        expect(result.map((row) => row.status)).toEqual([
          "succeeded",
          "succeeded"
        ]);
        expect(result.every((row) => row.execution?.cleanup_confirmed)).toBe(
          true
        );
        expect(result.every((row) => row.metrics?.sample_count === 1)).toBe(
          true
        );
        await expect(
          fs.lstat(`${authority}.koed-benchmark-lease`)
        ).rejects.toMatchObject({ code: "ENOENT" });
      }
    }
  );
  it.each([130, 143])(
    "requires cleanup reconciliation after native signal-style exit %s",
    async (code) => {
      const runDirectory = await directory();
      const input = plan([
        {
          ...job("native-signal", `process.exit(${code})`),
          termination_grace_ms: 150
        },
        job("queued")
      ]);
      input.config.limits.max_tasks = 1;
      const result = await executePlan(input, { runDirectory });
      expect(result[0]?.exit_code).toBe(code);
      expect(result[0]?.cleanup_required).toBe(true);
      expect(result[1]?.status).toBe("blocked");
      expect(result[1]?.started_at).toBeUndefined();
      await fs.appendFile(
        path.join(runDirectory, "journal.jsonl"),
        `${JSON.stringify({ job_id: "queued", suite: "fixture", status: "queued" })}\n`
      );
      expect(
        (await executePlan(input, { runDirectory, resume: true }))[1]?.status
      ).toBe("blocked");
    }
  );

  it("blocks queued and resumed work when a native failure leaves a cleanup sentinel", async () => {
    const runDirectory = await directory();
    const marker = path.join(runDirectory, "queued-started");
    const script =
      "const fs=require('node:fs');const path=require('node:path');const root=process.env.KOED_BENCHMARK_PRIVATE_TEMP;if(!root||root==='attempted-override')process.exit(2);fs.mkdirSync(root,{mode:0o700});fs.writeFileSync(path.join(root,'cleanup-required'),'{malformed');process.exit(1)";
    const native = {
      ...job("native-cleanup", script),
      termination_grace_ms: 150
    };
    native.command.env = { KOED_BENCHMARK_PRIVATE_TEMP: "attempted-override" };
    const input = plan([
      native,
      job(
        "queued",
        `require('node:fs').writeFileSync(${JSON.stringify(marker)},'started')`
      )
    ]);
    input.config.limits.max_tasks = 1;
    const result = await executePlan(input, { runDirectory });
    expect(result[0]?.exit_code).toBe(1);
    expect(result[0]?.cleanup_required).toBe(true);
    expect(result[1]?.status).toBe("blocked");
    expect(result[1]?.started_at).toBeUndefined();
    await fs.appendFile(
      path.join(runDirectory, "journal.jsonl"),
      `${JSON.stringify({ job_id: "queued", suite: "fixture", status: "queued" })}\n`
    );
    const resumed = await executePlan(input, { runDirectory, resume: true });
    expect(resumed[1]?.status).toBe("blocked");
    expect(resumed[1]?.started_at).toBeUndefined();
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([true, false])(
    "allows native descendant cleanup during cancellation (leader waits: %s)",
    async (leaderWaits) => {
      const runDirectory = await directory();
      const privateDirectory = path.join(
        runDirectory,
        "jobs",
        createHash("sha256").update("native-grace").digest("hex")
      );
      const childCleanup = path.join(privateDirectory, "child-cleaned");
      const parentCleanup = path.join(privateDirectory, "parent-cleaned");
      const childScript = `process.on('SIGTERM',()=>setTimeout(()=>{require('node:fs').writeFileSync(${JSON.stringify(childCleanup)},'done');process.exit(0)},25));process.stdout.write('ready');setInterval(()=>{},1000);`;
      const script = `const fs=require('node:fs');let stopping=false;const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(childScript)}],{stdio:['ignore','pipe','ignore']});const finish=()=>{fs.writeFileSync(${JSON.stringify(parentCleanup)},'done');process.exit(0)};child.once('exit',()=>{if(stopping)finish()});process.on('SIGTERM',()=>{stopping=true;if(!${String(leaderWaits)})finish()});child.stdout.once('data',()=>process.stdout.write('KOED_BENCHMARK_PROGRESS {"phase":"ready","completed":0,"total":1}\\n'));setInterval(()=>{},1000);`;
      const controller = new AbortController();
      const fixture = {
        ...job("native-grace", script),
        termination_grace_ms: 150
      };
      const result = await executePlan(plan([fixture]), {
        runDirectory,
        signal: controller.signal,
        onEvent: (event) => {
          if (event.observations[0]?.progress?.phase === "ready")
            controller.abort();
        }
      });
      expect(result[0]?.status).toBe("cancelled");
      expect(await fs.readFile(childCleanup, "utf8")).toBe("done");
      expect(await fs.readFile(parentCleanup, "utf8")).toBe("done");
      if (leaderWaits) expect(result[0]?.cleanup_required).not.toBe(true);
    }
  );

  it("marks forced native termination for reconciliation and blocks queued work on resume", async () => {
    const runDirectory = await directory();
    const controller = new AbortController();
    const script =
      'process.on(\'SIGTERM\',()=>{});process.stdout.write(\'KOED_BENCHMARK_PROGRESS {"phase":"ready","completed":0,"total":1}\\n\');setInterval(()=>{},1000)';
    const input = plan([
      { ...job("forced", script), termination_grace_ms: 50 },
      job("queued")
    ]);
    input.config.limits.max_tasks = 1;
    const result = await executePlan(input, {
      runDirectory,
      signal: controller.signal,
      onEvent: (event) => {
        if (event.observations[0]?.progress?.phase === "ready")
          controller.abort();
      }
    });
    expect(result[0]?.cleanup_required).toBe(true);
    await fs.appendFile(
      path.join(runDirectory, "journal.jsonl"),
      `${JSON.stringify({ job_id: "queued", suite: "fixture", status: "queued" })}\n`
    );
    const resumed = await executePlan(input, { runDirectory, resume: true });
    expect(resumed[1]?.status).toBe("blocked");
    expect(resumed[1]?.started_at).toBeUndefined();
    expect(resumed[1]?.reason).toContain("reconciliation");
  });

  it("rejects ignored compiled artifact mutation before creation or resume", async () => {
    await fs.writeFile(path.join(cwd, ".gitignore"), "packages/*/dist/\n");
    const dist = path.join(cwd, "packages", "fixture", "dist");
    await fs.mkdir(dist, { recursive: true });
    const compiled = path.join(dist, "runner.js");
    await fs.writeFile(compiled, "original");
    const input = plan([job("built")]);
    const origin = await repositoryProvenance(cwd);
    input.source_fingerprint = origin.source_fingerprint;
    input.execution_fingerprint = origin.execution_fingerprint;
    const runDirectory = await directory();
    await executePlan(input, { runDirectory });
    await fs.writeFile(compiled, "rebuilt");
    expect((await repositoryProvenance(cwd)).source_fingerprint).toBe(
      origin.source_fingerprint
    );
    await expect(
      executePlan(input, { runDirectory, resume: true })
    ).rejects.toThrow("execution fingerprint");
    const notCreated = await directory();
    await expect(
      executePlan(input, { runDirectory: notCreated })
    ).rejects.toThrow("execution fingerprint");
    await expect(fs.stat(notCreated)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("materializes private native configuration snapshots after verifying source", async () => {
    const runDirectory = await directory();
    const fixture = job(
      "config",
      "const fs=require('node:fs');const config=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));if(config.output!==process.argv[2])process.exit(2)"
    );
    fixture.files = {
      "native.json": JSON.stringify({
        output: "__BENCHMARK_JOB_DIRECTORY__/native-replay"
      })
    };
    fixture.command.args.push(
      "__BENCHMARK_JOB_DIRECTORY__/native.json",
      "__BENCHMARK_JOB_DIRECTORY__/native-replay"
    );
    expect(
      (await executePlan(plan([fixture]), { runDirectory }))[0]?.status
    ).toBe("succeeded");
    const file = path.join(
      runDirectory,
      "jobs",
      createHash("sha256").update(fixture.id).digest("hex"),
      "native.json"
    );
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect(await fs.readFile(file, "utf8")).not.toContain(
      "__BENCHMARK_JOB_DIRECTORY__"
    );
    const invalid = plan([{ ...fixture, files: { "../escape": "bad" } }]);
    await expect(
      executePlan(invalid, { runDirectory: await directory() })
    ).rejects.toThrow("filename");
    const changed = plan([fixture]);
    changed.source_fingerprint = (
      await repositoryProvenance(cwd)
    ).source_fingerprint;
    await fs.writeFile(path.join(cwd, "fixture.txt"), "changed");
    const notCreated = await directory();
    await expect(
      executePlan(changed, { runDirectory: notCreated })
    ).rejects.toThrow("fingerprint");
    await expect(fs.stat(notCreated)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("accounts for known harnesses independently while retaining the global bound", async () => {
    const events: BenchmarkEvent[] = [];
    const known = plan(
      Array.from({ length: 3 }, (_, index) => ({
        ...job(String(index)),
        profile: { harness: "codex" as const, model: "fixture" },
        model_sessions: 2
      }))
    );
    known.config.limits.max_sessions_per_harness = { codex: 4, claude: 1 };
    const result = await executePlan(known, {
      runDirectory: await directory(),
      onEvent: (event) => events.push(event)
    });
    expect(
      result.every((observation) => observation.status === "succeeded")
    ).toBe(true);
    expect(
      Math.max(
        ...events.map(
          (event) =>
            event.observations.filter(
              (observation) => observation.status === "running"
            ).length
        )
      )
    ).toBe(2);
    const mixed = plan([
      {
        ...job("mixed"),
        model_sessions: 3,
        sessions_by_harness: { codex: 2, claude: 1 }
      },
      { ...job("pi"), model_sessions: 1, sessions_by_harness: { pi: 1 } }
    ]);
    mixed.config.limits.max_sessions_per_harness = {
      codex: 2,
      claude: 1,
      pi: 1
    };
    const mixedEvents: BenchmarkEvent[] = [];
    expect(
      (
        await executePlan(mixed, {
          runDirectory: await directory(),
          onEvent: (event) => mixedEvents.push(event)
        })
      ).every((observation) => observation.status === "succeeded")
    ).toBe(true);
    expect(
      Math.max(
        ...mixedEvents.map(
          (event) =>
            event.observations.filter(
              (observation) => observation.status === "running"
            ).length
        )
      )
    ).toBe(2);
  });

  it("retains failed native scores only from artifacts owned by this invocation", async () => {
    const report = {
      runs: [{ score: 1, maxScore: 2 }],
      totalScore: 1,
      maxScore: 2
    };
    const fixture = job(
      "partial",
      `require('node:fs').writeFileSync(process.argv[2],${JSON.stringify(JSON.stringify(report))});process.exit(1)`
    );
    fixture.suite = "tool-choice";
    fixture.command.args.push(
      "--",
      "--out",
      "__BENCHMARK_JOB_DIRECTORY__/report.json"
    );
    const partial = await executePlan(plan([fixture]), {
      runDirectory: await directory()
    });
    expect(partial[0]?.status).toBe("failed");
    expect(partial[0]?.metrics?.score_ratio).toBe(0.5);
    const stale = path.join(cwd, "stale-report.json");
    await fs.writeFile(stale, JSON.stringify(report));
    const failed = { ...job("stale", "process.exit(1)"), suite: "tool-choice" };
    failed.command.args.push("--", "--out", stale);
    const rejected = await executePlan(plan([failed]), {
      runDirectory: await directory()
    });
    expect(rejected[0]?.metrics).toEqual({});
    expect(rejected[0]?.reason).toContain("not owned");
  });

  it("never launches queued work while an interrupted subprocess remains unresolved", async () => {
    const runDirectory = await directory();
    const marker = path.join(runDirectory, "queued-started");
    const input = plan([
      job("interrupted"),
      job(
        "queued",
        `require('node:fs').writeFileSync(${JSON.stringify(marker)},'started')`
      )
    ]);
    await executePlan(input, { runDirectory });
    await fs.unlink(marker);
    await fs.appendFile(
      path.join(runDirectory, "journal.jsonl"),
      `${JSON.stringify({ job_id: "interrupted", suite: "fixture", status: "running" })}\n${JSON.stringify({ job_id: "queued", suite: "fixture", status: "queued" })}\n`
    );
    await fs.writeFile(
      path.join(runDirectory, ".lease"),
      JSON.stringify({ pid: 2147483647, host: hostname(), token: "dead" })
    );
    const resumed = await executePlan(input, { runDirectory, resume: true });
    expect(resumed.map((observation) => observation.status)).toEqual([
      "blocked",
      "blocked"
    ]);
    expect(resumed[1]?.reason).toContain("reconciliation");
    await executePlan(input, { runDirectory, resume: true });
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("persists validated native sub-progress without treating reservations as measurements", async () => {
    const script = `if(process.env.KOED_BENCHMARK_PROGRESS!=='1')process.exit(2);process.stdout.write('x'.repeat(9000)+'\\nKOED_BENCHMARK_PROGRESS {bad json}\\nKOED_BENCHMARK_PROGRESS {"phase":"bad","completed":-1,"total":2}\\nKOED_BENCHMARK_PRO');setTimeout(()=>{process.stdout.write('GRESS {"phase":"execution","completed":1,"total":2}\\n');setTimeout(()=>process.stdout.write('KOED_BENCHMARK_PROGRESS {"phase":"report","completed":2,"total":2}\\n'),10)},10);`;
    const events: BenchmarkEvent[] = [];
    const result = await executePlan(plan([job("progress", script)]), {
      runDirectory: await directory(),
      onEvent: (event) => events.push(event)
    });
    expect(result[0]?.status).toBe("succeeded");
    expect(result[0]?.progress).toEqual({
      phase: "report",
      completed: 2,
      total: 2
    });
    expect(
      events.some(
        (event) =>
          event.type === "snapshot" &&
          event.observations[0]?.progress?.phase === "execution"
      )
    ).toBe(true);
    expect(
      events.some((event) => event.observations[0]?.progress?.phase === "bad")
    ).toBe(false);
  });

  it("persists private bounded logs and resumes completed paid work without duplication", async () => {
    const runDirectory = await directory();
    const paid: BenchmarkJob = {
      ...job("paid", "process.stdout.write('x'.repeat(2 * 1024 * 1024))"),
      paid: true,
      model_sessions: 1
    };
    const input = plan([paid]);
    const first = await executePlan(input, {
      runDirectory,
      confirmPaidRun: true
    });
    expect(first[0]!.status).toBe("succeeded");
    const log = path.join(
      runDirectory,
      "logs",
      `${createHash("sha256").update(paid.id).digest("hex")}.log`
    );
    expect((await fs.stat(log)).size).toBe(1024 * 1024);
    expect((await fs.stat(log)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(runDirectory)).mode & 0o777).toBe(0o700);
    await expect(executePlan(input, { runDirectory })).rejects.toThrow();
    expect(await executePlan(input, { runDirectory, resume: true })).toEqual(
      first
    );
    expect((await loadRun(runDirectory)).observations).toEqual(first);
  });

  it("enforces task, nested session, harness and exclusive resource reservations", async () => {
    const runDirectory = await directory();
    const input = plan(
      Array.from({ length: 4 }, (_, i) => ({
        ...job(String(i)),
        model_sessions: 2,
        exclusive_resources: i < 2 ? ["shared"] : []
      }))
    );
    input.config.limits.max_sessions_per_harness = { codex: 3 };
    const events: BenchmarkEvent[] = [];
    const result = await executePlan(input, {
      runDirectory,
      onEvent: (event) => events.push(event)
    });
    expect(
      result.every((observation) => observation.status === "succeeded")
    ).toBe(true);
    expect(
      Math.max(
        ...events.map(
          (event) =>
            event.observations.filter(
              (observation) => observation.status === "running"
            ).length
        )
      )
    ).toBe(1);
  });

  it.each([
    { name: "task", sessions: 0, exclusive: false, maximum: 2 },
    { name: "session", sessions: 3, exclusive: false, maximum: 1 },
    { name: "exclusive", sessions: 0, exclusive: true, maximum: 1 }
  ])(
    "bounds $name capacity independently",
    async ({ sessions, exclusive, maximum }) => {
      const events: BenchmarkEvent[] = [];
      const input = plan(
        Array.from({ length: 4 }, (_, index) => ({
          ...job(String(index)),
          model_sessions: sessions,
          exclusive_resources: exclusive ? ["fixture-lock"] : []
        }))
      );
      await executePlan(input, {
        runDirectory: await directory(),
        onEvent: (event) => events.push(event)
      });
      expect(
        Math.max(
          ...events.map(
            (event) =>
              event.observations.filter(
                (observation) => observation.status === "running"
              ).length
          )
        )
      ).toBe(maximum);
    }
  );

  it("never starts a paid job without approval or with an unenforceable ceiling", async () => {
    const paid: BenchmarkJob = {
      ...job("paid"),
      paid: true,
      model_sessions: 1
    };
    const unapproved = await executePlan(plan([paid]), {
      runDirectory: await directory()
    });
    expect(unapproved[0]?.status).toBe("blocked");
    expect(unapproved[0]?.reason).toContain("unknown");
    const input = plan([paid]);
    input.config.limits.max_estimated_cost_usd = 10;
    const unknown = await executePlan(input, {
      runDirectory: await directory(),
      confirmPaidRun: true
    });
    expect(unknown[0]?.status).toBe("blocked");
    expect(unknown[0]?.reason).toContain("unknown");
    paid.estimated_cost_usd = 20;
    expect(
      (
        await executePlan(input, {
          runDirectory: await directory(),
          confirmPaidRun: true
        })
      )[0]!.status
    ).toBe("blocked");
  });

  it("rejects a changed immutable plan or repository commit", async () => {
    const runDirectory = await directory();
    const input = plan([job("a")]);
    await executePlan(input, { runDirectory });
    const changed = structuredClone(input);
    changed.jobs[0]!.command.args = ["-e", "process.exit(1)"];
    await expect(
      executePlan(changed, { runDirectory, resume: true })
    ).rejects.toThrow("mismatch");
    await expect(
      executePlan(
        { ...input, repository_commit: "wrong" },
        { runDirectory, resume: true }
      )
    ).rejects.toThrow("commit");
    await fs.writeFile(path.join(cwd, "fixture.txt"), "changed");
    await expect(
      executePlan(input, { runDirectory, resume: true })
    ).rejects.toThrow("provenance mismatch");
  });

  it("recovers a dead owner lease while preserving completed work", async () => {
    const runDirectory = await directory();
    const input = plan([job("a")]);
    const first = await executePlan(input, { runDirectory });
    await fs.writeFile(
      path.join(runDirectory, ".lease"),
      JSON.stringify({ pid: 2147483647, host: hostname(), token: "stale" })
    );
    expect(await executePlan(input, { runDirectory, resume: true })).toEqual(
      first
    );
  });

  it.skipIf(process.platform !== "linux")(
    "terminates descendants in the subprocess group on cancellation",
    async () => {
      const runDirectory = await directory();
      const pidFile = path.join(cwd, "child.pid");
      const controller = new AbortController();
      let ready!: () => void;
      const started = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const watcher = watch(cwd, (_event, file) => {
        if (file === "child.pid") ready();
      });
      const script = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'});child.once('spawn',()=>fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid)));setInterval(()=>{},1000);`;
      const running = executePlan(plan([job("tree", script)]), {
        runDirectory,
        signal: controller.signal
      });
      try {
        await Promise.race([
          started,
          running.then(() => {
            throw new Error("Fixture exited before readiness");
          })
        ]);
        const pid = Number(await fs.readFile(pidFile, "utf8"));
        controller.abort();
        expect((await running)[0]?.status).toBe("cancelled");
        const state = await fs
          .readFile(`/proc/${pid}/stat`, "utf8")
          .catch(() => "");
        expect(state === "" || /^\d+ \(.*\) Z /.test(state)).toBe(true);
      } finally {
        watcher.close();
        controller.abort();
        await running;
      }
    }
  );

  it("blocks interrupted paid jobs and ignores a crash-truncated journal tail", async () => {
    const runDirectory = await directory();
    const input = plan([{ ...job("paid"), paid: true, model_sessions: 1 }]);
    await executePlan(input, { runDirectory, confirmPaidRun: true });
    await fs.appendFile(
      path.join(runDirectory, "journal.jsonl"),
      `${JSON.stringify({ job_id: "paid", suite: "fixture", status: "running" })}\n{"partial":`
    );
    const result = await executePlan(input, {
      runDirectory,
      resume: true,
      confirmPaidRun: true
    });
    expect(result[0]?.status).toBe("blocked");
    expect(result[0]?.reason).toContain("uncertain");
    expect((await loadRun(runDirectory)).observations).toEqual(result);
  });

  it("rejects simultaneous owners and cancels running subprocesses", async () => {
    const runDirectory = await directory();
    const input = plan([job("a", "setInterval(() => {}, 1000)"), job("b")]);
    input.config.limits.max_tasks = 1;
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const running = executePlan(input, {
      runDirectory,
      signal: controller.signal,
      onEvent: (event) => {
        if (
          event.observations.some(
            (observation) => observation.status === "running"
          )
        )
          started();
      }
    });
    await ready;
    await expect(
      executePlan(input, { runDirectory, resume: true })
    ).rejects.toThrow("live process");
    controller.abort();
    expect((await running).map((observation) => observation.status)).toEqual([
      "cancelled",
      "cancelled"
    ]);
  });

  it("records failed subprocesses and impossible reservations without starting them", async () => {
    const result = await executePlan(
      plan([
        job("failed", "process.exit(7)"),
        { ...job("large"), model_sessions: 20 }
      ]),
      { runDirectory: await directory() }
    );
    expect(result[0]).toMatchObject({ status: "failed", exit_code: 7 });
    expect(result[1]?.status).toBe("blocked");
    expect(result[1]?.reason).toContain("capacity");
  });
});
