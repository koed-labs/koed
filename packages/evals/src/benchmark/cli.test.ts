import { afterEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { benchmarkCli } from "./cli.js";
import * as resultsCatalog from "./results-catalog.js";
import * as indexedCatalog from "./catalog-index.js";
import * as nativeReporting from "./native-report.js";

afterEach(() => vi.restoreAllMocks());

describe("common benchmark CLI", () => {
  it("generates an explicit offline native reporting view", async () => {
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const write = vi
      .spyOn(nativeReporting, "writeNativeReportView")
      .mockResolvedValue({
        schemaVersion: "koed-native-benchmark-report-view-v1",
        rows: []
      } as unknown as Awaited<
        ReturnType<typeof nativeReporting.writeNativeReportView>
      >);
    expect(
      await benchmarkCli([
        "report",
        "--native",
        "native.json",
        "--output",
        "new-view"
      ])
    ).toBe(0);
    expect(write).toHaveBeenCalledWith("native.json", "new-view");
    expect(output).toHaveBeenCalledWith(
      expect.stringContaining("no model calls or score changes")
    );
  });

  it("requires a new native reporting destination and rejects run/rescore ambiguity", async () => {
    await expect(
      benchmarkCli(["report", "--native", "native.json"])
    ).rejects.toThrow("--output");
    await expect(
      benchmarkCli(["report", "--native", "native.json", "--run", "run"])
    ).rejects.toThrow("cannot use");
    await expect(
      benchmarkCli(["report", "--native", "native.json", "--rescore"])
    ).rejects.toThrow("cannot use");
  });
  it("loads an explicit catalogue without scanning roots", async () => {
    let output = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    const load = vi.spyOn(indexedCatalog, "loadIndexedBenchmarkResults");
    load.mockResolvedValue({
      schema_version: "koed-benchmark-indexed-results-v1",
      scope: "Explicit indexed results",
      entries: [],
      tracks: []
    } as Awaited<
      ReturnType<typeof indexedCatalog.loadIndexedBenchmarkResults>
    >);
    const scan = vi.spyOn(resultsCatalog, "catalogBenchmarkResults");
    expect(
      await benchmarkCli([
        "results",
        "--index",
        "baseline-index.json",
        "--roots",
        "roots.json",
        "--json"
      ])
    ).toBe(0);
    expect(load).toHaveBeenCalledWith("baseline-index.json", "roots.json");
    expect(scan).not.toHaveBeenCalled();
    expect(JSON.parse(output)).toMatchObject({ entries: [], tracks: [] });
  });

  it("rejects ambiguous or incomplete indexed-catalogue options", async () => {
    await expect(
      benchmarkCli([
        "results",
        "--root",
        "runs",
        "--index",
        "index.json",
        "--roots",
        "roots.json"
      ])
    ).rejects.toThrow("not both");
    await expect(
      benchmarkCli(["results", "--index", "index.json"])
    ).rejects.toThrow("--roots");
    await expect(
      benchmarkCli(["results", "--roots", "roots.json"])
    ).rejects.toThrow("requires --index");
  });

  it("renders run and artifact identities relative to the catalog root", async () => {
    let output = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    const root = "/private/operator/benchmark-runs";
    vi.spyOn(resultsCatalog, "catalogBenchmarkResults").mockResolvedValue({
      schema_version: "koed-benchmark-results-catalog-v1",
      root,
      scope: "Canonical runs",
      entries: [
        {
          directory: `${root}/beam-run-001`,
          format: "beam-pilot",
          run_id: "beam-run-001",
          status: "completed",
          suites: ["beam"],
          setup: [`${root}/beam-run-001/beam-run.json`],
          reports: [`${root}/beam-run-001/native-report.json`]
        }
      ],
      suites: [
        {
          suite: "beam",
          latest_attempt: `${root}/beam-run-001`,
          latest_completed_result: `${root}/beam-run-001`
        }
      ]
    });
    expect(await benchmarkCli(["results", "--root", root])).toBe(0);
    expect(output).toContain("beam-run-001 completed beam-run-001");
    expect(output).toContain("Setup: beam-run-001/beam-run.json");
    expect(output).toContain("Reports: beam-run-001/native-report.json");
    expect(output).toContain(
      "latest attempt beam-run-001; latest completed result beam-run-001"
    );
    expect(output).not.toContain(root);
  });

  it.each([
    ["--help"],
    ["list", "--help"],
    ["schema", "--help"],
    ["plan", "--help"],
    ["run", "--help"],
    ["resume", "--help"],
    ["report", "--help"],
    ["results", "--help"],
    ["report", "-h"],
    ["terminal-bench", "setup", "--help"],
    ["corpus", "audit", "-h"]
  ])("shows help without reading inputs: %j", async (...args) => {
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    expect(await benchmarkCli(args)).toBe(0);
    expect(output).toHaveBeenCalledWith(
      expect.stringContaining("Koed benchmarks")
    );
  });

  it("publishes the catalog and non-executable all-suite prerequisites", async () => {
    let output = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    expect(await benchmarkCli(["list", "--json"])).toBe(0);
    expect(JSON.parse(output) as unknown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "general-memory" })
      ])
    );
    output = "";
    expect(await benchmarkCli(["plan", "--all"])).toBe(0);
    expect(JSON.parse(output) as unknown).toMatchObject({ executable: false });
  });

  it("rejects incomplete, duplicate and ambiguous command options before running", async () => {
    await expect(benchmarkCli(["run"])).rejects.toThrow("exactly one");
    await expect(
      benchmarkCli(["run", "--config", "a", "--plan", "b"])
    ).rejects.toThrow("exactly one");
    await expect(benchmarkCli(["plan", "--config"])).rejects.toThrow(
      "Missing value"
    );
    await expect(benchmarkCli(["list", "--json", "--json"])).rejects.toThrow(
      "Duplicate option"
    );
    await expect(benchmarkCli(["list", "--unknown"])).rejects.toThrow(
      "Unknown option"
    );
    await expect(
      benchmarkCli(["plan", "--all", "--config", "a"])
    ).rejects.toThrow("catalogs prerequisites");
  });

  it("publishes a strict configuration schema without creating runs", async () => {
    let output = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    expect(await benchmarkCli(["schema"])).toBe(0);
    expect(JSON.parse(output) as unknown).toMatchObject({
      type: "object",
      additionalProperties: false
    });
  });

  it.each(["run", "resume"])(
    "requires a descriptor path for %s credential grants",
    async (command) => {
      await expect(benchmarkCli([command, "--auth-grants"])).rejects.toThrow(
        "Missing value: --auth-grants"
      );
    }
  );

  it("keeps credential grants operational rather than a planning option", async () => {
    await expect(
      benchmarkCli(["plan", "--all", "--auth-grants", "grants.json"])
    ).rejects.toThrow("Unknown option: --auth-grants");
  });

  it("defaults setup to CPU-only and explicitly enables GPU coverage", async () => {
    let output = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    const config = fileURLToPath(
      new URL("../../examples/terminal-bench-4-setup.json", import.meta.url)
    );
    expect(
      await benchmarkCli(["terminal-bench", "setup", "--config", config])
    ).toBe(0);
    expect(JSON.parse(output)).toMatchObject({
      setup: { task_hardware: "cpu-only" },
      hardware_scope: { expected_hardware_eligible_tasks: 63 }
    });
    output = "";
    expect(
      await benchmarkCli([
        "terminal-bench",
        "setup",
        "--config",
        config,
        "--include-gpu"
      ])
    ).toBe(0);
    expect(JSON.parse(output)).toMatchObject({
      setup: { task_hardware: "all" },
      hardware_scope: {
        expected_hardware_eligible_tasks: 66,
        expected_gpu_exclusions: []
      }
    });
  });

  it("rejects conflicting flags and does not reinterpret a saved hardware plan", async () => {
    await expect(
      benchmarkCli([
        "plan",
        "--config",
        "unused.json",
        "--cpu-only",
        "--include-gpu"
      ])
    ).rejects.toThrow("not both");
    await expect(
      benchmarkCli(["run", "--plan", "unused.json", "--include-gpu"])
    ).rejects.toThrow("saved plans freeze task selection");
    await expect(
      benchmarkCli(["plan", "--all", "--include-gpu"])
    ).rejects.toThrow("catalogs prerequisites");
  });
});
