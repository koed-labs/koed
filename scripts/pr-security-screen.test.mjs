import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

test(
  "PR screen isolates log output and summarizes coverage",
  { skip: process.platform === "win32" },
  async (t) => {
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, "pr-security-screen-"));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null"
    };
    const repo = join(dir, "fixture.git");
    mkdirSync(repo);
    const git = (...args) =>
      execFileSync(
        "git",
        [
          "-C",
          repo,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          ...args
        ],
        {
          encoding: "utf8",
          env: gitEnv
        }
      ).trim();
    git("init", "--quiet");
    git("commit", "--quiet", "--allow-empty", "-m", "Base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "sample.ts"), "const sample = 1;\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "Small file");
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "big.ts"), Buffer.alloc(1024 * 1024 + 1));
    git("add", ".");
    git("commit", "--quiet", "-m", "Oversized file");
    const bigHead = git("rev-parse", "HEAD");

    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "docker"),
      String.raw`#!/usr/bin/env bash
set -eu
printf 'Fixture scanner diagnostic\n'
case "$FIXTURE_SCAN" in
  long) printf '%2001s\n' long ;;
  loud) for ((i=1; i<=300; i++)); do printf 'Fixture line %d\n' "$i"; done ;;
  fail) exit 2 ;;
esac
`,
      { mode: 0o755 }
    );

    for (const [
      name,
      mode,
      fetched,
      requested,
      status,
      state,
      skipped,
      truncated
    ] of [
      ["complete", "ok", head, head, 0, "Complete", "0", "no"],
      ["skipped", "ok", bigHead, bigHead, 0, "Partial", "1", "no"],
      ["long line", "long", head, head, 0, "Partial", "0", "yes"],
      ["line limit", "loud", head, head, 0, "Partial", "0", "yes"],
      ["scanner error", "fail", head, head, 2, "Failed (Semgrep)", "0", "no"],
      [
        "SHA mismatch",
        "ok",
        bigHead,
        head,
        1,
        "Failed (Git blob export)",
        "unknown",
        "no"
      ]
    ]) {
      await t.test(name, () => {
        git("update-ref", "refs/pull/1/head", fetched);
        const run = mkdtempSync(join(dir, "run-"));
        const summary = join(run, "summary.md");
        const result = spawnSync("bash", [".github/scripts/screen-pr.sh"], {
          cwd: root,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...gitEnv,
            BASE: base,
            FIXTURE_SCAN: mode,
            GITHUB_REPOSITORY: "fixture",
            GITHUB_SERVER_URL: pathToFileURL(dir).href,
            GITHUB_STEP_SUMMARY: summary,
            HEAD_SHA: requested,
            PATH: `${bin}:${process.env.PATH}`,
            PR_NUMBER: "1",
            RUNNER_TEMP: run
          }
        });
        assert.equal(
          result.status,
          status,
          `${result.stdout}\n${result.stderr}`
        );
        assert.equal(result.stderr, "");
        const token = result.stdout.match(
          /^::stop-commands::([0-9a-f]{64})\n/u
        )?.[1];
        assert.ok(token);
        assert.ok(result.stdout.endsWith(`::${token}::\n`));
        assert.equal(
          result.stdout.includes("Fixture scanner diagnostic"),
          fetched === requested
        );
        const report = readFileSync(summary, "utf8");
        assert.ok(
          report.startsWith(`### Static security advisories: ${state}\n`)
        );
        assert.ok(
          report.includes(`Changed head entries not exported: ${skipped}\n`)
        );
        assert.ok(report.includes(`Scanner log truncated: ${truncated}\n`));
      });
    }
  }
);
