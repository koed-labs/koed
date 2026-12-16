import { createHash } from "node:crypto";
import {
  lstat,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalBenchmarkGuidancePath,
  benchmarkGuidanceCatalog,
  resolveBenchmarkGuidance,
  writeBenchmarkGuidance,
  benchmarkGuidanceProvenance
} from "./guidance.js";
import { claudeFixtureArguments, runNativeCommand } from "./native-client.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});
const workspace = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-guidance-"));
  roots.push(root);
  return root;
};

it("resolves canonical guidance from the pinned deployed catalog or source checkout", () => {
  expect(
    benchmarkGuidanceCatalog(
      "file:///opt/koed/evals/dist/benchmark/guidance.js"
    )
  ).toEqual({
    guidancePath: "/opt/koed/evals/prompts/codex-global-agent-guidance.md",
    repositoryRoot: null
  });
  for (const relative of [
    "src/benchmark/guidance.ts",
    "dist/benchmark/guidance.js"
  ]) {
    expect(
      benchmarkGuidanceCatalog(
        `file:///fixture/repository/packages/evals/${relative}`
      )
    ).toEqual({
      guidancePath:
        "/fixture/repository/prompts/codex-global-agent-guidance.md",
      repositoryRoot: "/fixture/repository/"
    });
  }
  expect(() =>
    benchmarkGuidanceCatalog("file:///fixture/home/guidance.js")
  ).toThrow(/Unsupported.*layout/);
});

describe.each(["codex", "claude"] as const)(
  "%s workspace guidance",
  (harness) => {
    it.each(["tools-only", "koed-standard"] as const)(
      "installs only the exact %s condition into the native workspace channel",
      async (condition) => {
        const root = await workspace();
        const guidance = await resolveBenchmarkGuidance([
          "--guidance",
          condition
        ]);
        await writeBenchmarkGuidance(root, harness, guidance);
        const filename = harness === "codex" ? "AGENTS.md" : "CLAUDE.md";
        const result = await runNativeCommand(
          process.execPath,
          [
            "-e",
            "const fs=require('node:fs');console.log(JSON.stringify(fs.existsSync(process.argv[1])?fs.readFileSync(process.argv[1],'utf8'):null))",
            filename
          ],
          { cwd: root }
        );
        expect(result.exitCode).toBe(0);
        const observed = JSON.parse(result.stdout) as string | null;
        if (condition === "tools-only") {
          expect(observed).toBeNull();
          expect(await readdir(root)).toEqual([]);
        } else {
          const canonical = await readFile(canonicalBenchmarkGuidancePath);
          expect(Buffer.from(observed!)).toEqual(canonical);
          expect(guidance.sha256).toBe(
            createHash("sha256").update(canonical).digest("hex")
          );
          expect(
            guidance.repositoryCommit === null ||
              /^[a-f0-9]{40}$/.test(guidance.repositoryCommit)
          ).toBe(true);
          expect((await lstat(path.join(root, filename))).mode & 0o777).toBe(
            0o600
          );
          expect(await readdir(root)).toEqual([filename]);
        }
        expect(benchmarkGuidanceProvenance(guidance, harness)).toMatchObject({
          condition,
          workspaceGuidanceSha256: guidance.sha256,
          channel: condition === "tools-only" ? "none" : `workspace_${filename}`
        });
        const argv = claudeFixtureArguments({
          model: "fixture",
          prompt: "Unchanged task",
          allowedTools: ["memory_answer"],
          serverName: "fixture",
          serverPath: "/fixture.js",
          serverEnvironment: {}
        });
        expect(argv.at(-1)).toBe("Unchanged task");
        expect(argv).not.toContain("--append-system-prompt");
      }
    );
  }
);

it("labels provided file bytes separately and never calls arbitrary text standard", async () => {
  const root = await workspace();
  const file = path.join(root, "provided.md");
  await writeFile(file, "Custom operator instruction\n");
  const guidance = await resolveBenchmarkGuidance(["--agents-guidance", file]);
  expect(guidance).toMatchObject({
    condition: "provided_custom",
    text: "Custom operator instruction\n",
    repositoryCommit: null
  });
  expect(
    JSON.stringify(benchmarkGuidanceProvenance(guidance, "claude"))
  ).not.toContain(root);
  await expect(
    resolveBenchmarkGuidance([
      "--guidance",
      "koed-standard",
      "--agents-guidance",
      file
    ])
  ).rejects.toThrow(/cannot be combined/);
});

it.each([
  ["--guidance"],
  ["--agents-guidance"],
  ["--guidance", "other"],
  ["--guidance", "tools-only", "--guidance", "koed-standard"]
])("rejects malformed guidance options %j", async (...args) => {
  await expect(resolveBenchmarkGuidance(args)).rejects.toThrow();
});

it("refuses an existing workspace instruction rather than changing its meaning", async () => {
  const root = await workspace();
  await writeFile(path.join(root, "AGENTS.md"), "Existing task instruction\n");
  await expect(
    writeBenchmarkGuidance(root, "claude", await resolveBenchmarkGuidance([]))
  ).rejects.toThrow(/already contains/);
  expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).toBe(
    "Existing task instruction\n"
  );
});
