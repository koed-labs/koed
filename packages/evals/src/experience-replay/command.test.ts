import { describe, expect, it } from "vitest";
import { parseExperienceReplayCommand } from "./command.js";

describe("cold baseline command", () => {
  it("accepts unknown quota acknowledgement only for explicit resume", () => {
    expect(
      parseExperienceReplayCommand([
        "resume",
        "--run",
        "/private/run",
        "--acknowledge-unknown-quota-reset"
      ])
    ).toMatchObject({ name: "resume", acknowledgeUnknownQuotaReset: true });
    expect(() =>
      parseExperienceReplayCommand([
        "report",
        "--run",
        "/private/run",
        "--acknowledge-unknown-quota-reset"
      ])
    ).toThrow();
  });
  const task = `sha256:${"a".repeat(64)}`;
  it("parses an explicit independent measured cohort", () => {
    expect(
      parseExperienceReplayCommand([
        "run",
        "--config",
        "baseline.json",
        "--cold-baseline",
        "--baseline-repeats",
        "2",
        "--baseline-task-digests",
        task
      ])
    ).toMatchObject({
      coldBaseline: true,
      baselineRepeats: 2,
      baselineTaskDigests: [task]
    });
  });
  it.each([
    ["--baseline-repeats", "2"],
    ["--cold-baseline", "--baseline-repeats", "0"],
    ["--cold-baseline", "--baseline-repeats", "101"],
    ["--cold-baseline", "--baseline-task-digests", `${task},${task}`],
    ["--cold-baseline", "--baseline-task-digests", "task-name"],
    ["--cold-baseline", "--oracle-corpus", "/tmp/corpus"],
    ["--cold-baseline", "--oracle-seeded-proof"],
    ["--cold-baseline", "--oracle-brief", "/tmp/brief"]
  ])("rejects incompatible or unbounded options %j", (...flags) => {
    expect(() =>
      parseExperienceReplayCommand([
        "run",
        "--config",
        "baseline.json",
        ...flags
      ])
    ).toThrow();
  });
});
