import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildBeamUsageReport, type BeamPricing } from "./metrics.js";

const directories: string[] = [];
async function fixture(files: Record<string, unknown>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "beam-metrics-"));
  directories.push(directory);
  await mkdir(path.join(directory, "calls"));
  for (const [file, value] of Object.entries(files))
    await writeFile(path.join(directory, file), JSON.stringify(value));
  return directory;
}
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});
const pricing: BeamPricing = {
  label: "test",
  source: "fixture",
  date: "2026-11-02",
  models: {
    luna: {
      uncached_input_usd_per_million: 2,
      cached_input_usd_per_million: 1,
      output_usd_per_million: 4
    }
  }
};
const usage = (cachedInputTokens: number | null = 20) => ({
  total: {
    inputTokens: 100,
    cachedInputTokens,
    outputTokens: 10,
    reasoningOutputTokens: 5
  }
});

describe("BEAM immutable usage reconciliation", () => {
  it("subtracts cumulative baselines and prices complete LCM prompt usage", async () => {
    const directory = await fixture({
      "calls/baseline.json": {
        status: "completed",
        role: "reader",
        result: {
          model: "luna",
          tokenUsage: {
            ...usage(),
            totalBeforeTurn: {
              inputTokens: 40,
              cachedInputTokens: 10,
              outputTokens: 2,
              reasoningOutputTokens: 1
            }
          },
          processMetrics: { elapsedMs: 12 }
        }
      },
      "preparation.json": {
        lcm: {
          model: "luna",
          nativePromptAttemptCount: 1,
          nativePromptUsageComplete: true,
          nativePromptUsage: [
            {
              inputTokens: 30,
              cachedInputTokens: 2,
              outputTokens: 4,
              reasoningOutputTokens: 1
            }
          ]
        }
      }
    });
    const report = await buildBeamUsageReport(directory, pricing);
    expect(report.totals.tokens.inputTokens).toBe(90);
    expect(report.totals.tokens.cachedInputTokens).toBe(12);
    expect(report.totals.tokens.outputTokens).toBe(12);
    expect(report.totals.costCoverageComplete).toBe(true);
    expect(report.totals.apiEquivalentUsd).toBeCloseTo(0.000216);
    expect(report.attempts[0]?.processMetrics).toEqual({ elapsedMs: 12 });
  });

  it("counts cached artifacts and failed attempts exactly once, ignoring the ledger", async () => {
    const directory = await fixture({
      "calls/success.json": {
        status: "completed",
        role: "reader",
        result: { model: "luna", tokenUsage: usage() },
        latencyMs: 30
      },
      "calls/success-failure-1.json": {
        status: "failed",
        role: "reader",
        profile: { model: "luna" },
        tokenUsage: usage(),
        latencyMs: 12
      },
      "usage-ledger.json": { calls: [{ model: "luna", inputTokens: 99999999 }] }
    });
    const report = await buildBeamUsageReport(directory, pricing);
    expect(report.totals.attemptCount).toBe(2);
    expect(report.totals.tokens.inputTokens).toBe(200);
    expect(report.totals.tokens.cachedInputTokens).toBe(40);
    expect(report.totals.apiEquivalentUsd).toBeCloseTo(0.00044);
    expect(await buildBeamUsageReport(directory, pricing)).toEqual(report);
    expect(report.preparationAvailable).toBe(false);
  });

  it("does not price unknown or invalid cache counts as uncached", async () => {
    const directory = await fixture({
      "calls/unknown.json": {
        status: "completed",
        role: "judge",
        result: { model: "luna", tokenUsage: usage(null) }
      },
      "calls/invalid.json": {
        status: "completed",
        role: "judge",
        result: { model: "luna", tokenUsage: usage(101) }
      }
    });
    const report = await buildBeamUsageReport(directory, pricing);
    expect(report.totals.tokens.inputTokens).toBe(200);
    expect(report.totals.tokens.cachedInputTokens).toBeNull();
    expect(report.totals.apiEquivalentUsd).toBeNull();
    expect(report.totals.costCoverageComplete).toBe(false);
    expect(
      report.attempts.some((item) =>
        item.issues.includes("cached-input-exceeds-total-input")
      )
    ).toBe(true);
  });

  it("counts all helper executions and LCM attempts without counting their top-level rollups", async () => {
    const directory = await fixture({
      "calls/q-memory.json": {
        tokenUsage: usage(999),
        diagnostics: {
          localMemoryWorker: {
            model: "luna",
            tokenUsage: usage(999),
            appServerExecutions: [
              {
                model: "luna",
                status: "failed",
                tokenUsage: usage(),
                durationMs: 10
              },
              {
                model: "luna",
                status: "succeeded",
                tokenUsage: usage(),
                durationMs: 20,
                nativeUsage: {
                  complete: true,
                  requests: [
                    {
                      prompt_tokens: 50,
                      cache_read_input_tokens: 5,
                      output_tokens: 6,
                      reasoning_output_tokens: 3
                    }
                  ]
                }
              }
            ]
          }
        }
      },
      "preparation.json": {
        wallTimeMs: 300,
        lcm: {
          model: "luna",
          nativePromptAttemptCount: 2,
          nativePromptUsageComplete: false,
          nativePromptUsage: [
            { inputTokens: 30, cachedInputTokens: 2, outputTokens: 4 }
          ]
        }
      }
    });
    const report = await buildBeamUsageReport(directory, pricing);
    expect(report.totals.attemptCount).toBe(4);
    expect(report.totals.knownTokenSubtotals.inputTokens).toBe(180);
    expect(report.totals.tokens.inputTokens).toBeNull();
    expect(report.totals.attemptCoverageComplete).toBe(false);
    expect(report.totals.apiEquivalentUsd).toBeNull();
    expect(
      report.groups.find((group) => group.role === "helper")?.attemptCount
    ).toBe(2);
    expect(report.preparationWallTimeMs).toBe(300);
  });

  it("keeps known partial cost separate from a full total", async () => {
    const directory = await fixture({
      "calls/priced.json": {
        status: "completed",
        role: "reader",
        result: { model: "luna", tokenUsage: usage() }
      },
      "calls/unpriced.json": {
        status: "completed",
        role: "judge",
        result: { model: "other", tokenUsage: usage() }
      },
      "calls/no-executions-memory.json": {
        tokenUsage: usage(),
        diagnostics: { localMemoryWorker: { model: "luna" } }
      }
    });
    const report = await buildBeamUsageReport(directory, pricing);
    expect(report.totals.apiEquivalentUsd).toBeNull();
    expect(report.totals.knownApiEquivalentUsdSubtotal).toBeCloseTo(0.00044);
    expect(report.totals.unpricedModels).toEqual(["other"]);
    expect(report.totals.attemptCoverageComplete).toBe(false);
  });
});
