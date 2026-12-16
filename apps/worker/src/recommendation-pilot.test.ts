import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { DbPool } from "@koed-labs/db";
import { pilotOptions, runPilot } from "./recommendation-pilot.js";
const advance = vi.hoisted(() => vi.fn());
vi.mock("@koed-labs/db", () => ({
  advanceRecommendationPilot: advance,
  beginRecommendationPilot: async () => "run",
  recommendationIndexKey: () => new Uint8Array(32),
  recommendationTokenHash: () => "hash"
}));
const env = {
  KOED_RECOMMENDATIONS_API_TOKEN: "test",
  KOED_RECOMMENDATIONS_API_TOKEN_PEPPER: "pepper",
  KOED_RECOMMENDATIONS_DATABASE_URL:
    "postgresql://operator:pass@localhost:5432/test",
  KOED_RECOMMENDATIONS_DATA_ENCRYPTION_KEY: randomBytes(32).toString("base64")
};
const owner = ["--user-id", randomUUID()];
const args = ["--scan", ...owner, "--project-id", randomUUID()];
describe("explicit pilot maintenance", () => {
  it("has no ambient enablement or implicit Project selection", () => {
    for (const options of [
      [],
      owner,
      ["--scan", ...owner],
      [...args, "--erase"]
    ])
      expect(() => pilotOptions(options, env)).toThrow();
    expect(() =>
      pilotOptions(args, {
        DATABASE_URL: env.KOED_RECOMMENDATIONS_DATABASE_URL
      })
    ).toThrow();
    expect(() =>
      pilotOptions(args, {
        ...env,
        KOED_RECOMMENDATIONS_DATA_ENCRYPTION_KEY: undefined
      })
    ).toThrow();
    expect(
      pilotOptions(["--erase", ...owner], {
        ...env,
        KOED_RECOMMENDATIONS_DATA_ENCRYPTION_KEY: undefined
      }).operation
    ).toBe("erase");
  });
  it("rejects remote hosts and URL overrides", () => {
    for (const host of [
      "remote:5432/test",
      "localhost:5432/test?host=remote",
      "localhost:5432/test#other"
    ])
      expect(() =>
        pilotOptions(args, {
          ...env,
          KOED_RECOMMENDATIONS_DATABASE_URL:
            "postgresql://operator:pass@" + host
        })
      ).toThrow();
  });
  it("honors cancellation and returns only aggregate diagnostics", async () => {
    const config = pilotOptions(args, env);
    if (config.operation !== "scan") throw new Error("Expected scan");
    const pool = {} as DbPool;
    const controller = new AbortController();
    advance
      .mockResolvedValueOnce({ phase: "discover", processed: 2 })
      .mockResolvedValueOnce({
        phase: "complete",
        processed: 0,
        requests: 4,
        suggestions: 2,
        conflicts: 0,
        ranked: [{ key: "private" }]
      });
    expect(await runPilot(pool, config.scan, controller.signal)).toEqual({
      phase: "complete",
      pages: 2,
      processed: 2,
      requests: 4,
      suggestions: 2,
      conflicts: 0,
      candidates: 1
    });
    controller.abort();
    expect(await runPilot(pool, config.scan, controller.signal)).toMatchObject({
      phase: "pending",
      pages: 0
    });
    expect(advance).toHaveBeenCalledTimes(2);
  });
});
