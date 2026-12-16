import { describe, expect, it } from "vitest";
import { defaultQaJudge, qaJudgePolicy } from "./qa-judge.js";

describe("internal QA judging policy", () => {
  it("uses Luna high as the declared default", () => {
    expect(defaultQaJudge).toEqual({ model: "gpt-6-luna", reasoning: "high" });
    expect(qaJudgePolicy(defaultQaJudge).matchesDefault).toBe(true);
  });
  it("records explicit overrides without relabelling them as the default", () => {
    const selected = { model: "gpt-6-luna", reasoning: "medium" };
    const policy = qaJudgePolicy(selected);
    expect(policy).toMatchObject({
      selected,
      matchesDefault: false
    });
    expect(policy.limitation).toContain("adaptation");
  });
});
