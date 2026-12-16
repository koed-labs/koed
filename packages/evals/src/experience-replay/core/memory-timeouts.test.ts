import { describe, expect, it } from "vitest";
import { replayMemoryTimeouts } from "./memory-timeouts.js";

describe("replay Memory timeout budgets", () => {
  it("preserves the product cap and covers setup plus the entire agent credential lifetime", () => {
    expect(
      replayMemoryTimeouts({ setup_seconds: 600, agent_seconds: 28_800 })
    ).toEqual({
      workerMs: 1_800_000,
      transportMs: 1_830_000,
      credentialLifetimeMs: 29_430_000
    });
  });
  it("uses a shorter owned agent budget with transport overhead", () => {
    expect(
      replayMemoryTimeouts({ setup_seconds: 20, agent_seconds: 60 })
    ).toEqual({
      workerMs: 60_000,
      transportMs: 90_000,
      credentialLifetimeMs: 110_000
    });
  });
  it.each([0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER])(
    "rejects unsafe seconds %s",
    (value) => {
      expect(() =>
        replayMemoryTimeouts({ setup_seconds: value, agent_seconds: 60 })
      ).toThrow();
      expect(() =>
        replayMemoryTimeouts({ setup_seconds: 60, agent_seconds: value })
      ).toThrow();
    }
  );
});
