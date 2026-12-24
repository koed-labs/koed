import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireBeamRunLock,
  appendBeamAttempt,
  validateBeamResumeReport
} from "./checkpoint.js";

const roots: string[] = [];
async function root() {
  const directory = await mkdtemp(path.join(tmpdir(), "koed-beam-checkpoint-"));
  roots.push(directory);
  return directory;
}
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

const row = {
  id: "q001-koed",
  questionId: "q001",
  category: "abstention",
  arm: "koed",
  status: "completed",
  answer: "A measured answer",
  score: {
    metric: "llm_judge_score",
    score: 0.5,
    llm_judge_score: 0.5,
    llm_judge_responses: [{ score: 0.5, reason: "Partial" }],
    judgeCalls: []
  }
};
const report = {
  schemaVersion: "koed-beam-pilot-report-v1",
  runId: "run",
  setupHash: "setup",
  status: "partial",
  rows: [row]
};
const validate = (value: unknown) =>
  validateBeamResumeReport(value, "run", "setup", [
    "q001-koed",
    "q001-no-history"
  ]);

describe("BEAM resume report validation", () => {
  it("retains measured rows and diagnostics for a partial valid checkpoint", () => {
    expect(validate(report)).toEqual([row]);
    expect(validate({ ...report, rows: [] })).toEqual([]);
  });
  it.each([
    { ...report, schemaVersion: "unknown" },
    { ...report, runId: "other" },
    { ...report, setupHash: "other" },
    { ...report, rows: [row, row] },
    { ...report, rows: [{ ...row, id: "q999-koed", questionId: "q999" }] },
    { ...report, rows: [{ ...row, questionId: "q999" }] },
    { ...report, rows: [{ ...row, status: "failed" }] },
    { ...report, rows: [{ ...row, score: undefined }] },
    { ...report, rows: [{ ...row, score: { ...row.score, score: null } }] },
    {
      ...report,
      rows: [{ ...row, score: { ...row.score, score: Number.NaN } }]
    },
    {
      ...report,
      rows: [{ ...row, score: { ...row.score, llm_judge_responses: [] } }]
    },
    { ...report, status: "completed" }
  ])(
    "rejects malformed, mismatched, unmeasured or incomplete completed report %#",
    (value) => {
      expect(() => validate(value)).toThrow();
    }
  );
  it("accepts exact complete coverage and legitimately undefined event-ordering tau", () => {
    const second = {
      ...row,
      id: "q001-no-history",
      arm: "no-history",
      score: {
        ...row.score,
        metric: "tau_norm",
        score: null,
        eventOrdering: { tau_b: null }
      }
    };
    expect(
      validate({ ...report, status: "completed", rows: [row, second] })
    ).toEqual([row, second]);
  });
  it("requires a unique nonempty expected coverage definition", () => {
    expect(() =>
      validateBeamResumeReport(report, "run", "setup", [])
    ).toThrow();
    expect(() =>
      validateBeamResumeReport(report, "run", "setup", [row.id, row.id])
    ).toThrow();
  });
});

describe("BEAM exclusive run lock", () => {
  it("rejects a live owner and allows acquisition after idempotent release", async () => {
    const directory = await root();
    const release = await acquireBeamRunLock(directory);
    expect(
      (await stat(path.join(directory, ".beam-run.lock"))).mode & 0o777
    ).toBe(0o600);
    await expect(acquireBeamRunLock(directory)).rejects.toThrow("live process");
    await release();
    await release();
    await (
      await acquireBeamRunLock(directory)
    )();
  });
  it("permits only one simultaneous owner", async () => {
    const directory = await root();
    const results = await Promise.allSettled([
      acquireBeamRunLock(directory),
      acquireBeamRunLock(directory)
    ]);
    const acquired = results.filter((result) => result.status === "fulfilled");
    expect(acquired).toHaveLength(1);
    for (const result of acquired)
      if (result.status === "fulfilled") await result.value();
  });
  it("reclaims only a clearly dead same-host process owner", async () => {
    const directory = await root();
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore"
    });
    await once(child, "close");
    expect(child.pid).toBeTypeOf("number");
    await writeFile(
      path.join(directory, ".beam-run.lock"),
      JSON.stringify({ pid: child.pid, host: hostname(), token: "dead" })
    );
    const release = await acquireBeamRunLock(directory);
    const current = JSON.parse(
      await readFile(path.join(directory, ".beam-run.lock"), "utf8")
    ) as { pid: number; token: string };
    expect(current.pid).toBe(process.pid);
    expect(current.token).not.toBe("dead");
    await release();
  });
  it("preserves foreign or malformed ownership and symlink targets", async () => {
    const directory = await root();
    const file = path.join(directory, ".beam-run.lock");
    for (const contents of [
      "broken",
      JSON.stringify({
        pid: process.pid,
        host: "another-host",
        token: "remote"
      })
    ]) {
      await writeFile(file, contents);
      await expect(acquireBeamRunLock(directory)).rejects.toThrow();
      expect(await readFile(file, "utf8")).toBe(contents);
    }
    await rm(file);
    const target = path.join(directory, "private.json");
    await writeFile(target, "private");
    await symlink(target, file);
    await expect(acquireBeamRunLock(directory)).rejects.toThrow();
    expect(await readFile(target, "utf8")).toBe("private");
  });
  it("does not delete a replaced owner's lock on release", async () => {
    const directory = await root();
    const release = await acquireBeamRunLock(directory);
    const file = path.join(directory, ".beam-run.lock");
    await rm(file);
    const replacement = JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token: "replacement"
    });
    await writeFile(file, replacement);
    await expect(release()).rejects.toThrow("no longer belongs");
    expect(await readFile(file, "utf8")).toBe(replacement);
  });
});

describe("BEAM attempt history", () => {
  it("writes distinct private immutable snapshots without changing previous outcome", async () => {
    const directory = await root();
    const failed = {
      runId: "run",
      status: "failed",
      endedAt: "2026-01-01T00:00:00Z"
    };
    const first = await appendBeamAttempt(directory, failed);
    const second = await appendBeamAttempt(directory, {
      ...failed,
      status: "running"
    });
    expect(second).not.toBe(first);
    expect(JSON.parse(await readFile(first, "utf8")) as unknown).toEqual(
      failed
    );
    expect((await stat(first)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(first))).mode & 0o777).toBe(0o700);
  });
});
