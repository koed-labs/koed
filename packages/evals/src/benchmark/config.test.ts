import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  benchmarkConfigSchema,
  configJsonSchema,
  parseBenchmarkConfig,
  resolveBenchmarkPlan,
  validatePlanIdentity
} from "./config.js";
import { hashValue, repositoryProvenance } from "./provenance.js";

const directories: string[] = [];
async function fixture(value: unknown) {
  const parent = path.resolve("scratch");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, "benchmark-config-"));
  directories.push(directory);
  const file = path.join(directory, "config.json");
  await writeFile(file, JSON.stringify(value));
  return file;
}
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

const base = () => ({
  schema_version: 1,
  output_directory: ".benchmark-runs",
  profiles: {},
  benchmarks: [{ suite: "general-memory" }]
});

describe("benchmark run configuration", () => {
  it("accepts explicit public role IDs and rejects ambiguous role bindings", () => {
    const input = {
      ...base(),
      benchmarks: [
        {
          suite: "experience-replay",
          auth_roles: { coding: "coding-b", helpers: "helpers" }
        }
      ]
    };
    expect(parseBenchmarkConfig(input).benchmarks[0]!.auth_roles).toEqual({
      coding: "coding-b",
      helpers: "helpers"
    });
    for (const auth_roles of [
      { coding: "same", helpers: "same" },
      { coding: "/private/auth.json" },
      { helpers: "helpers" }
    ])
      expect(() =>
        parseBenchmarkConfig({
          ...input,
          benchmarks: [{ suite: "experience-replay", auth_roles }]
        })
      ).toThrow();
  });
  it("bounds explicit shared coding reader declarations", () => {
    for (const cap of [2, 4])
      expect(
        parseBenchmarkConfig({
          ...base(),
          benchmarks: [
            {
              suite: "experience-replay",
              auth_roles: {
                coding: "claude-benchmark",
                coding_max_concurrent_readers: cap
              }
            }
          ]
        }).benchmarks[0]!.auth_roles?.coding_max_concurrent_readers
      ).toBe(cap);
    for (const cap of [1, 5, 2.5])
      expect(() =>
        parseBenchmarkConfig({
          ...base(),
          benchmarks: [
            {
              suite: "experience-replay",
              auth_roles: {
                coding: "claude-benchmark",
                coding_max_concurrent_readers: cap
              }
            }
          ]
        })
      ).toThrow();
  });
  it("accepts a bounded subscription reserve percentage", () => {
    expect(
      parseBenchmarkConfig({
        ...base(),
        subscription_quota: { reserve_percent: 10 }
      }).subscription_quota
    ).toEqual({ reserve_percent: 10 });
    for (const reserve_percent of [-1, 100, 101, Number.NaN])
      expect(() =>
        parseBenchmarkConfig({
          ...base(),
          subscription_quota: { reserve_percent }
        })
      ).toThrow();
  });
  it("normalizes explicit grant pools while publishing a strict input schema", () => {
    const parsed = parseBenchmarkConfig({
      ...base(),
      execution: {
        kind: "docker",
        runtime_manifest: "runtime.json",
        auth_grants: { codex: "one", claude: ["two"] }
      }
    });
    expect(parsed.execution).toEqual({
      kind: "docker",
      runtime_manifest: "runtime.json",
      auth_grants: { codex: ["one"], claude: ["two"] }
    });
    expect(() =>
      parseBenchmarkConfig({
        ...base(),
        execution: {
          kind: "docker",
          runtime_manifest: "runtime.json",
          auth_grants: { codex: ["one", "one"] },
          docker_args: ["--privileged"]
        }
      })
    ).toThrow();
  });

  it("requires a deliberate execution boundary for new paid plans", async () => {
    const file = await fixture({
      ...base(),
      profiles: {
        candidate: { harness: "codex", model: "fixture", reasoning: "low" }
      },
      benchmarks: [
        {
          suite: "tool-choice",
          mode: "live",
          profiles: ["candidate"],
          cases: ["delivery-direct-recall"]
        }
      ]
    });
    await expect(resolveBenchmarkPlan(file, process.cwd())).rejects.toThrow(
      "explicit execution"
    );
  });
  it("applies explicit defaults and publishes the same strict JSON schema", () => {
    const parsed = parseBenchmarkConfig(base());
    expect(parsed.task_hardware).toBe("cpu-only");
    expect(parsed.limits).toEqual({
      max_tasks: 2,
      max_total_model_sessions: 4
    });
    expect(parsed.benchmarks[0]!.repeats).toBe(1);
    expect(configJsonSchema()).toMatchObject({
      type: "object",
      additionalProperties: false
    });
    expect(
      benchmarkConfigSchema.safeParse({ ...base(), accidental_option: 1 })
        .success
    ).toBe(false);
  });

  it("binds explicit hardware overrides into a new immutable plan without changing the input", async () => {
    const file = await fixture({ ...base(), task_hardware: "all" });
    const original = await readFile(file, "utf8");
    const all = await resolveBenchmarkPlan(file, process.cwd());
    const cpu = await resolveBenchmarkPlan(file, process.cwd(), {
      task_hardware: "cpu-only"
    });
    expect(all.config.task_hardware).toBe("all");
    expect(cpu.config.task_hardware).toBe("cpu-only");
    expect(cpu.id).not.toBe(all.id);
    expect(cpu.inputs).toEqual(all.inputs);
    expect(await readFile(file, "utf8")).toBe(original);
    expect(() => validatePlanIdentity(cpu)).not.toThrow();
    const changed = structuredClone(cpu);
    changed.config.task_hardware = "all";
    expect(() => validatePlanIdentity(changed)).toThrow("Plan identity");
    expect(() =>
      parseBenchmarkConfig({ ...base(), task_hardware: "auto" })
    ).toThrow();
  });

  it("rejects unknown suites, profiles, duplicate case selections and invalid effort", () => {
    expect(() =>
      parseBenchmarkConfig({ ...base(), benchmarks: [{ suite: "missing" }] })
    ).toThrow("Unknown suite");
    expect(() =>
      parseBenchmarkConfig({
        ...base(),
        benchmarks: [{ suite: "tool-choice", profiles: ["missing"] }]
      })
    ).toThrow("Unknown profile");
    expect(() =>
      parseBenchmarkConfig({
        ...base(),
        benchmarks: [{ suite: "tool-choice", cases: ["same", "same"] }]
      })
    ).toThrow();
    expect(() =>
      parseBenchmarkConfig({
        ...base(),
        profiles: {
          luna: { harness: "codex", model: "gpt-6-luna", reasoning: "maximum" }
        }
      })
    ).toThrow();
  });

  it("resolves a no-spend plan reproducibly and binds source/config contents", async () => {
    const file = await fixture(base());
    const repository = path.dirname(file);
    execFileSync("git", ["init", "-q"], { cwd: repository });
    execFileSync("git", ["add", "config.json"], { cwd: repository });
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
      { cwd: repository }
    );
    const first = await resolveBenchmarkPlan(file, repository);
    const second = await resolveBenchmarkPlan(file, repository);
    expect(second.id).toBe(first.id);
    expect(first.jobs).toHaveLength(1);
    expect(first.jobs[0]!.paid).toBe(false);
    expect(first.config.output_directory).toBe(
      path.join(path.dirname(file), ".benchmark-runs")
    );
    expect(first.inputs?.[0]?.sha256).toHaveLength(64);
    expect(first.source_fingerprint).toHaveLength(64);
    expect(() => validatePlanIdentity(first)).not.toThrow();
    const changed = structuredClone(first);
    changed.config.limits.max_tasks++;
    expect(() => validatePlanIdentity(changed)).toThrow("Plan identity");
    await writeFile(
      file,
      JSON.stringify({ ...base(), limits: { max_tasks: 1 } })
    );
    const third = await resolveBenchmarkPlan(file, repository);
    expect(third.id).not.toBe(first.id);
  });

  it("hashes object keys canonically while preserving array order", () => {
    expect(hashValue({ b: 2, a: 1 })).toBe(hashValue({ a: 1, b: 2 }));
    expect(hashValue([1, 2])).not.toBe(hashValue([2, 1]));
  });

  it("records the repository source without exposing file contents", async () => {
    const metadata = await repositoryProvenance(process.cwd());
    expect(metadata.repository_commit).toMatch(/^[a-f0-9]{40}$/);
    expect(metadata.source_fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const example: unknown = JSON.parse(
      await readFile(
        new URL("../../examples/benchmark-smoke.json", import.meta.url),
        "utf8"
      )
    );
    expect(() => parseBenchmarkConfig(example)).not.toThrow();
  });
});
