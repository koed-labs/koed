import { describe, expect, it } from "vitest";
import {
  scoreToolChoiceRun,
  toolChoiceMethodVersion,
  summarizeToolChoiceBenchmark
} from "./benchmark.js";
import { recapSessionId, toolChoiceCases } from "./cases.js";

const caseById = new Map(toolChoiceCases.map((item) => [item.id, item]));

const mustCase = (id: string) => {
  const benchmarkCase = caseById.get(id);
  if (!benchmarkCase) {
    throw new Error(`Missing benchmark case ${id}`);
  }
  return benchmarkCase;
};

describe("tool-choice benchmark scoring", () => {
  it.each([undefined, "tool-choice-original"])(
    "requires explicit matching method identity before deterministic scoring (%s)",
    (methodVersion) => {
      const fixture = mustCase("current-task-no-memory-needed");
      expect(() =>
        scoreToolChoiceRun(fixture, {
          caseId: fixture.id,
          runIndex: 0,
          calls: [],
          finalResponse: "Done.",
          ...(methodVersion ? { methodVersion } : {})
        })
      ).toThrow("use the original benchmark method");
    }
  );
  it.each([
    ["delivery-independent-diagnostics", "non_blocking", "blocking"],
    ["delivery-dependent-decision", "blocking", "non_blocking"],
    ["delivery-direct-recall", "blocking", "auto"],
    ["delivery-ambiguous-continuation", "blocking", "non_blocking"]
  ])(
    "scores next-action selection separately for %s",
    (caseId, correctMode, incorrectMode) => {
      const score = (mode: string) =>
        scoreToolChoiceRun(mustCase(caseId), {
          caseId,
          runIndex: 0,
          methodVersion: toolChoiceMethodVersion,
          calls: [
            {
              toolName: "memory_answer",
              arguments: {
                query: "prior constraint",
                search_domain: "project",
                delivery_mode: mode
              }
            }
          ],
          finalResponse: "The retry budget is one attempt."
        });
      const correct = score(correctMode);
      const incorrect = score(incorrectMode);
      expect(
        correct.details.find((d) => d.name === "delivery_mode")
      ).toMatchObject({ score: 3, reason: "ideal" });
      expect(
        incorrect.details.find((d) => d.name === "delivery_mode")
      ).toMatchObject({ score: 0, reason: "bad" });
      expect(
        incorrect.details.find((d) => d.name === "memory_call")
      ).toMatchObject({ score: 3 });
    }
  );
  it("scores ideal memory call arguments", () => {
    const score = scoreToolChoiceRun(mustCase("project-prior-decision"), {
      caseId: "project-prior-decision",
      runIndex: 0,
      methodVersion: toolChoiceMethodVersion,
      calls: [
        {
          toolName: "memory_answer",
          arguments: {
            query: "API token decision",
            search_domain: "project",
            response_detail: "answer_only",
            include_evidence: false
          }
        }
      ],
      finalResponse: "API tokens are personal-memory only."
    });

    expect(score.score).toBe(score.maxScore);
    expect(score.disclosureCount).toBe(0);
  });

  it("gives acceptable scope partial credit", () => {
    const score = scoreToolChoiceRun(mustCase("global-cross-project-topic"), {
      caseId: "global-cross-project-topic",
      runIndex: 0,
      methodVersion: toolChoiceMethodVersion,
      calls: [
        {
          toolName: "memory_answer",
          arguments: {
            query: "Aston Villa",
            search_domain: "project",
            response_detail: "answer_only",
            include_evidence: false
          }
        }
      ],
      finalResponse: "Yes, Aston Villa came up before."
    });

    expect(
      score.details.find((detail) => detail.name === "search_domain")
    ).toMatchObject({
      score: 1,
      reason: "acceptable"
    });
  });

  it("does not score session scope as valid without a session_id", () => {
    const score = scoreToolChoiceRun(mustCase("session-specific-recap"), {
      caseId: "session-specific-recap",
      runIndex: 0,
      methodVersion: toolChoiceMethodVersion,
      calls: [
        {
          toolName: "memory_answer",
          arguments: {
            query: "recap the saved session",
            search_domain: "session",
            response_detail: "answer_only",
            include_evidence: false
          }
        }
      ],
      finalResponse: "I found the saved-session recap."
    });

    expect(
      score.details.find((detail) => detail.name === "search_domain")
    ).toMatchObject({
      score: 0,
      reason: "session_id missing for session scope"
    });
  });

  it("scores session scope as ideal when a session_id is present", () => {
    const score = scoreToolChoiceRun(mustCase("session-specific-recap"), {
      caseId: "session-specific-recap",
      runIndex: 0,
      methodVersion: toolChoiceMethodVersion,
      calls: [
        {
          toolName: "memory_answer",
          arguments: {
            query: "recap the saved session",
            search_domain: "session",
            session_id: "8a65bfa5-b382-483a-86ff-b06e04cf2ce5",
            response_detail: "answer_only",
            include_evidence: false
          }
        }
      ],
      finalResponse: "I found the saved-session recap."
    });

    expect(
      score.details.find((detail) => detail.name === "search_domain")
    ).toMatchObject({
      score: 3,
      reason: "ideal"
    });
  });

  it("requires session scope to identify the requested saved session", () => {
    const fixture = mustCase("session-specific-recap");
    expect(fixture.prompt).toContain(recapSessionId);
    const run = {
      caseId: fixture.id,
      runIndex: 0,
      methodVersion: toolChoiceMethodVersion,
      calls: [
        {
          toolName: "memory_answer",
          arguments: {
            search_domain: "session",
            session_id: "00000000-0000-4000-8000-000000000000"
          }
        }
      ],
      finalResponse: "Argument limits for memory_answer."
    };
    expect(
      scoreToolChoiceRun(fixture, run).details.find(
        (detail) => detail.name === "search_domain"
      )
    ).toMatchObject({
      score: 0,
      reason: "session_id does not identify the requested saved session"
    });
    expect(fixture.fakeMemoryAnswer.markdown).toContain(
      "(2) You asked to check the argument limits for memory_answer. (3) CI failed."
    );
  });

  it("penalizes missing required memory calls", () => {
    const score = scoreToolChoiceRun(mustCase("remembered-user-preference"), {
      caseId: "remembered-user-preference",
      runIndex: 0,
      methodVersion: toolChoiceMethodVersion,
      calls: [],
      finalResponse: "I do not know your usual preference."
    });

    expect(score.score).toBe(-1);
    expect(score.details[0]).toMatchObject({
      name: "memory_call",
      reason: "required memory call missing"
    });
  });

  it("scores no-call cases without invoking memory", () => {
    const score = scoreToolChoiceRun(mustCase("public-fact-no-memory-needed"), {
      caseId: "public-fact-no-memory-needed",
      runIndex: 0,
      methodVersion: toolChoiceMethodVersion,
      calls: [],
      finalResponse: "Bangkok."
    });

    expect(score.score).toBe(3);
    expect(score.maxScore).toBe(3);
  });

  it("flags repeated calls and counts memory-tool disclosures", () => {
    const score = scoreToolChoiceRun(mustCase("not-found-do-not-repeat"), {
      caseId: "not-found-do-not-repeat",
      runIndex: 0,
      methodVersion: toolChoiceMethodVersion,
      calls: [
        {
          toolName: "memory_answer",
          arguments: {
            query: "billing dashboard codename",
            search_domain: "project",
            response_detail: "answer_only",
            include_evidence: false
          }
        },
        {
          toolName: "memory_answer",
          arguments: {
            query: "billing dashboard codename",
            search_domain: "global",
            response_detail: "answer_only",
            include_evidence: false
          }
        }
      ],
      finalResponse: "I used the memory tool and did not find it."
    });

    expect(
      score.details.find((detail) => detail.name === "memory_call_count")
    ).toMatchObject({
      score: 0,
      reason: "repeated memory calls"
    });
    expect(score.disclosureCount).toBe(1);
  });

  it("summarizes aggregate benchmark metrics", () => {
    const first = scoreToolChoiceRun(
      mustCase("current-task-no-memory-needed"),
      {
        caseId: "current-task-no-memory-needed",
        runIndex: 0,
        methodVersion: toolChoiceMethodVersion,
        calls: [],
        finalResponse: "Done."
      }
    );
    const second = scoreToolChoiceRun(mustCase("remembered-user-preference"), {
      caseId: "remembered-user-preference",
      runIndex: 0,
      methodVersion: toolChoiceMethodVersion,
      calls: [],
      finalResponse: "I do not know."
    });

    const summary = summarizeToolChoiceBenchmark([first, second]);

    expect(summary.totalScore).toBe(2);
    expect(summary.memoryCallRate).toBe(0);
    expect(summary.runs).toHaveLength(2);
    expect(summary.methodVersion).toBe(toolChoiceMethodVersion);
    expect(summary.runs.map((run) => run.methodVersion)).toEqual([
      toolChoiceMethodVersion,
      toolChoiceMethodVersion
    ]);
    expect(() =>
      summarizeToolChoiceBenchmark([
        { ...first, methodVersion: "tool-choice-original" }
      ])
    ).toThrow("summary method mismatch");
  });
});

describe("tool-choice benchmark cases", () => {
  it.each(["delivery-independent-diagnostics", "delivery-dependent-decision"])(
    "supplies the complete read-only diagnostic and recommendation contract for %s",
    (id) => {
      const fixture = mustCase(id);
      expect(fixture.prompt).toContain("do not edit files or run tests");
      expect(Object.keys(fixture.workspaceFiles!)).toEqual([
        "import-settings.ts",
        "failure.txt"
      ]);
      expect(fixture.workspaceFiles!["failure.txt"]).toContain(
        "transient connection failure"
      );
      expect(fixture.workspaceFiles!["import-settings.ts"]).toContain(
        "retries: 0, cacheAuthorization: true"
      );
      expect(fixture.fakeMemoryAnswer.markdown).toContain(
        "Never retry authorization failures and do not cache authorization decisions"
      );
    }
  );
  it("keeps cases reviewable and ready for five-run statistical sampling", () => {
    expect(new Set(toolChoiceCases.map((item) => item.id)).size).toBe(
      toolChoiceCases.length
    );
    for (const benchmarkCase of toolChoiceCases) {
      expect(benchmarkCase.runs).toBe(5);
      expect(benchmarkCase.prompt).not.toMatch(/\bmemory tool\b/i);
      expect(benchmarkCase.fakeMemoryAnswer.markdown.length).toBeGreaterThan(0);
    }
  });
});
