import { describe, expect, it } from "vitest";
import { replayProgress } from "./native-progress.js";
import type { RunJournalEntry } from "./journal.js";

const base = {
  version: 1 as const,
  sequence: 0,
  configurationHash: "fixture",
  recordedAt: "2026-10-20T00:00:00Z"
};
const state = (
  attemptId: string,
  state: "admitted" | "agent_started",
  executionGeneration = 1
): RunJournalEntry => ({
  ...base,
  type: "attempt_state",
  attemptId,
  state,
  executionGeneration
});
const result = (
  attemptId: string,
  failureCategory: string | null = null,
  executionGeneration = 1
): RunJournalEntry => ({
  ...base,
  type: "attempt_result",
  attemptId,
  executionGeneration,
  resultPath: "fixture.json",
  resultSha256: `sha256:${"a".repeat(64)}`,
  resultIdentity: { attemptId, executionGeneration },
  reward: failureCategory ? null : 1,
  failureCategory
});

describe("native replay journal progress", () => {
  it("counts terminal attempt identities including failures, not journal record volume", () => {
    const entries = [
      state("replay:a", "admitted"),
      state("replay:a", "agent_started"),
      result("replay:a"),
      state("replay:b", "agent_started"),
      result("replay:b", "agent_failed")
    ];
    expect(replayProgress(entries, { replay_execution: 20 })).toEqual({
      phase: "replay_execution",
      completed: 2,
      total: 20
    });
  });

  it("does not count retryable pre-agent setup failures as completed trials", () => {
    const entries = [
      state("source:a", "admitted"),
      result("source:a", "setup_failed"),
      state("source:a", "admitted", 2)
    ];
    expect(replayProgress(entries, { source_attempts: 1 })).toEqual({
      phase: "source_attempts",
      completed: 0,
      total: 1
    });
    entries.push(
      state("source:a", "agent_started", 2),
      result("source:a", null, 2)
    );
    expect(replayProgress(entries, { source_attempts: 1 })?.completed).toBe(1);
  });

  it("marks phases without a known work denominator as indeterminate", () => {
    expect(
      replayProgress(
        [
          {
            ...base,
            type: "phase",
            phase: "semantic_readiness",
            status: "started"
          }
        ],
        {}
      )
    ).toEqual({ phase: "semantic_readiness", completed: 0, total: 0 });
  });
});
