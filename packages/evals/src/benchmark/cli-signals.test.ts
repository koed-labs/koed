import { execFileSync, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { hashValue } from "./provenance.js";
import type { BenchmarkPlan, JobObservation } from "./types.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

describe("benchmark CLI shutdown", () => {
  it.each(["SIGINT", "SIGTERM"] as const)(
    "awaits job cleanup across repeated %s signals",
    async (signal) => {
      const repository = process.cwd();
      const scratch = path.join(repository, "scratch");
      await mkdir(scratch, { recursive: true });
      const root = await mkdtemp(path.join(scratch, "cli-signal-"));
      roots.push(root);
      const receipt = path.join(root, "fixture-cleanup.txt");
      const pidPath = path.join(root, "fixture-pid.txt");
      const script = `
      const fs = require("node:fs");
      const receipt = ${JSON.stringify(receipt)};
      fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
      const keepAlive = setInterval(() => {}, 1000);
      let closing = false;
      const progress = (phase) => process.stdout.write("KOED_BENCHMARK_PROGRESS " + JSON.stringify({phase,completed:0,total:1}) + "\\n");
      process.on("SIGTERM", () => {
        if (closing) return;
        closing = true;
        progress("fixture_cleanup_wait");
        setTimeout(() => {
          fs.writeFileSync(receipt, "complete");
          clearInterval(keepAlive);
          process.exitCode = 0;
        }, 1000);
      });
      progress("fixture_ready");
    `;
      const identity = {
        schema_version: 1 as const,
        repository_commit: execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: repository,
          encoding: "utf8"
        }).trim(),
        config: {
          schema_version: 1 as const,
          output_directory: path.join(root, "runs"),
          limits: { max_tasks: 1, max_total_model_sessions: 1 },
          profiles: {},
          benchmarks: []
        },
        jobs: [
          {
            id: "signal-cleanup-fixture",
            suite: "fixture",
            mode: "fixture",
            repeat: 1,
            paid: false,
            model_sessions: 0,
            exclusive_resources: [],
            evidence: "fixture",
            termination_grace_ms: 3000,
            command: {
              executable: process.execPath,
              args: ["--eval", script],
              cwd: repository
            }
          }
        ]
      };
      const plan: BenchmarkPlan = {
        ...identity,
        id: hashValue(identity),
        created_at: "2026-11-14T00:00:00.000Z",
        warnings: []
      };
      const planPath = path.join(root, "plan.json");
      await writeFile(planPath, JSON.stringify(plan));
      const entry = fileURLToPath(
        new URL("../../dist/benchmark/cli.js", import.meta.url)
      );
      const child = spawn(
        process.execPath,
        [entry, "run", "--plan", planPath, "--progress", "json"],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      let diagnostics = "";
      child.stdout.resume();
      const closed = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, receivedSignal) =>
          resolve({ code, signal: receivedSignal })
        );
      });
      const waitForPhase = (phase: string): Promise<void> =>
        new Promise((resolve, reject) => {
          const data = (chunk: Buffer) => {
            diagnostics += chunk.toString();
            if (diagnostics.includes(phase)) {
              child.stderr.off("data", data);
              child.off("close", premature);
              resolve();
            }
          };
          const premature = () => {
            child.stderr.off("data", data);
            reject(
              new Error(
                "CLI exited before " + phase + ": " + diagnostics.slice(-2048)
              )
            );
          };
          child.stderr.on("data", data);
          child.once("close", premature);
        });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
      try {
        await waitForPhase("fixture_ready");
        const cleaning = waitForPhase("fixture_cleanup_wait");
        child.kill(signal);
        await cleaning;
        child.kill(signal);
        await expect(closed).resolves.toEqual({ code: 1, signal: null });
        expect(await readFile(receipt, "utf8")).toBe("complete");
        const runDirectories = await readdir(plan.config.output_directory);
        expect(runDirectories).toHaveLength(1);
        const observations = JSON.parse(
          await readFile(
            path.join(
              plan.config.output_directory,
              runDirectories[0]!,
              "observations.json"
            ),
            "utf8"
          )
        ) as JobObservation[];
        expect(observations).toMatchObject([
          { status: "cancelled", exit_code: 0 }
        ]);
        expect(observations[0]?.cleanup_required ?? false).toBe(false);
      } finally {
        clearTimeout(timeout);
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
        await closed;
        await readFile(pidPath, "utf8")
          .then((text) => {
            const pid = Number(text);
            if (Number.isSafeInteger(pid) && pid > 1)
              process.kill(-pid, "SIGKILL");
          })
          .catch((error: unknown) => {
            if (
              !["ENOENT", "ESRCH"].includes(
                (error as NodeJS.ErrnoException).code ?? ""
              )
            )
              throw error;
          });
      }
    },
    20_000
  );
});
