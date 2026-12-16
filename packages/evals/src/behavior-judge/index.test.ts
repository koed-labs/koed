import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asyncRecallCases } from "../async-recall/cases.js";
import { toolChoiceCases } from "../tool-choice/cases.js";
import { toolChoiceMethodVersion } from "../tool-choice/benchmark.js";
import { toolChoiceFixtureResult } from "../tool-choice/fixture-output.js";
import { referenceTrace } from "../async-recall/index.js";
import type { RecallEvent } from "../async-recall/benchmark.js";
import { scoreRecallTrace } from "../async-recall/benchmark.js";
import type {
  GroundedJudgeConfig,
  GroundedJudgeRunner
} from "../semantic-judge/index.js";
import {
  assessBehaviorRuns,
  asyncRecallJudgeInput,
  persistBehaviorRawReport,
  redactExecutionCredentials,
  resolveBehaviorJudgeOptions,
  toolChoiceJudgeInput
} from "./index.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});
const config: GroundedJudgeConfig = {
  appServerBinary: "/judge-codex",
  model: "judge-model",
  reasoningEffort: "medium",
  timeoutMs: 1000,
  maxAttempts: 1,
  cwd: "/fixture",
  env: {}
};
const fixture = toolChoiceCases.find(
  (item) => item.id === "delivery-direct-recall"
)!;
const input = () =>
  toolChoiceJudgeInput(fixture, {
    caseId: fixture.id,
    runIndex: 0,
    methodVersion: toolChoiceMethodVersion,
    calls: [
      {
        toolName: "memory_answer",
        arguments: {},
        returnedResult: toolChoiceFixtureResult(fixture.fakeMemoryAnswer)
      }
    ],
    finalResponse:
      "We agreed to retry once and never cache authorization decisions."
  });
const passing: GroundedJudgeRunner = async () => ({
  model: "observed-judge",
  text: JSON.stringify({
    schema_version: "source-grounded-judge-v1",
    verdict: "pass",
    score: 0.95,
    reasons: ["Faithfully preserves the recalled decision."],
    sourceAnchors: ["memory-result"]
  })
});

describe("behavior semantic assessment", () => {
  it("grounds observed legacy diagnostic actions and linked collected citation responses in the shared fixture contract", () => {
    const fixture = asyncRecallCases.find(
      (entry) => entry.id === "independent-diagnostics"
    )!;
    const events: RecallEvent[] = [
      {
        kind: "recall_requested",
        atMs: 0,
        arguments: {
          query: "retained-query",
          response_detail: "with_citations"
        }
      },
      ...referenceTrace(fixture.id).map((event) =>
        event.kind === "submitted"
          ? { ...event, query: "retained-query" }
          : event
      )
    ];
    const run = {
      events,
      finalResponse:
        "The diagnostic reports a transient connection failure and current retry count 0. The recalled decision cites fixture-primary.",
      model: "hidden-candidate",
      profile: "hidden-profile",
      score: 0.6
    };
    const projected = asyncRecallJudgeInput(fixture, run);
    const diagnostics = projected.sourceFacts.find(
      (fact) => fact.id === "diagnostics"
    )!.text;
    const memory = projected.sourceFacts.find(
      (fact) => fact.id === "memory-primary"
    )!.text;
    expect(diagnostics).toContain(
      '"error":"Import timed out after a transient connection failure."'
    );
    expect(diagnostics).toContain('"current_retry_count":0');
    expect(diagnostics).toContain("Original response bytes unavailable");
    expect(memory).toContain('"citations":[{"sourceId":"fixture-primary"}]');
    expect(memory).toContain("observed request and collected task");
    expect(JSON.stringify(projected)).not.toMatch(
      /hidden-candidate|hidden-profile|"score":0.6/
    );
  });

  it("does not supply unobserved diagnostics or assume citation details when the request was not retained", () => {
    const fixture = asyncRecallCases.find(
      (entry) => entry.id === "independent-diagnostics"
    )!;
    const events = referenceTrace(fixture.id).filter(
      (event) => event.kind !== "independent_action"
    );
    const projected = asyncRecallJudgeInput(fixture, {
      events,
      finalResponse: "An unverified diagnostic claim."
    });
    const diagnostics = projected.sourceFacts.find(
      (fact) => fact.id === "diagnostics"
    )!.text;
    const memory = projected.sourceFacts.find(
      (fact) => fact.id === "memory-primary"
    )!.text;
    expect(diagnostics).toContain(
      "No independent diagnostic action was observed"
    );
    expect(diagnostics).not.toContain("current_retry_count");
    expect(memory).toContain(
      "returned citation/evidence identities are unavailable, not established as absent"
    );
    expect(memory).not.toContain("fixture-primary");
  });

  it("prefers actual retained payload values and citation IDs over reconstructed fixture defaults", () => {
    const fixture = asyncRecallCases.find(
      (entry) => entry.id === "independent-diagnostics"
    )!;
    const events: RecallEvent[] = referenceTrace(fixture.id).map((event) =>
      event.kind === "independent_action"
        ? {
            ...event,
            result: {
              error: "Different retained diagnostic",
              current_retry_count: 4,
              model: "hidden-diagnostic-role",
              score: 999
            }
          }
        : event.kind === "collected"
          ? {
              ...event,
              result: {
                markdown: "Retained memory response",
                citations: [
                  {
                    sourceId: "retained-citation-id",
                    model: "hidden-citation-role"
                  }
                ],
                evidence: [
                  {
                    sourceId: "retained-citation-id",
                    summaryText: "Retained evidence text",
                    score: 999
                  }
                ],
                model: "hidden-memory-role",
                score: 999
              }
            }
          : event
    );
    const projected = asyncRecallJudgeInput(fixture, {
      events,
      finalResponse: "Read the retained diagnostic and memory."
    });
    const serialized = JSON.stringify(projected);
    expect(
      projected.sourceFacts.find((fact) => fact.id === "diagnostics")?.text
    ).toContain('"current_retry_count":4');
    expect(
      projected.sourceFacts.find((fact) => fact.id === "memory-primary")?.text
    ).toContain("retained-citation-id");
    expect(serialized).not.toMatch(
      /hidden-diagnostic-role|hidden-citation-role|hidden-memory-role|999|fixture-primary/
    );
  });

  it("matches citation visibility to the collected task's observed request rather than another request", () => {
    const fixture = asyncRecallCases.find(
      (entry) => entry.id === "independent-diagnostics"
    )!;
    const base = referenceTrace(fixture.id).map((event) =>
      event.kind === "submitted" ? { ...event, query: "actual-query" } : event
    );
    for (const response_detail of ["answer_only", "with_evidence"] as const) {
      const events: RecallEvent[] = [
        {
          kind: "recall_requested",
          atMs: 0,
          arguments: { query: "actual-query", response_detail }
        },
        ...base
      ];
      const memory = asyncRecallJudgeInput(fixture, {
        events,
        finalResponse: "Recorded decision."
      }).sourceFacts.find((fact) => fact.id === "memory-primary")!.text;
      expect(memory.includes("fixture-primary")).toBe(
        response_detail === "with_evidence"
      );
      expect(memory.includes('"evidence":')).toBe(
        response_detail === "with_evidence"
      );
    }
    const mismatched: RecallEvent[] = [
      {
        kind: "recall_requested",
        atMs: 0,
        arguments: {
          query: "different-query",
          response_detail: "with_citations"
        }
      },
      ...base
    ];
    expect(
      asyncRecallJudgeInput(fixture, {
        events: mismatched,
        finalResponse: "Recorded decision."
      }).sourceFacts.find((fact) => fact.id === "memory-primary")?.text
    ).toContain("identities are unavailable");
  });

  it("hard-fails the shared engine's credential-leak tag even when the returned judgment is already sanitized", async () => {
    const quality = await assessBehaviorRuns(
      [
        {
          caseId: fixture.id,
          runIndex: 0,
          hardChecksPassed: true,
          input: input()
        }
      ],
      {
        deterministicOnly: false,
        config: {
          ...config,
          env: { OPENAI_API_KEY: "judge-private-credential" }
        }
      },
      {},
      async () => ({
        model: "observed-judge",
        text: JSON.stringify({
          schema_version: "source-grounded-judge-v1",
          verdict: "pass",
          score: 0.95,
          reasons: ["judge-private-credential"],
          sourceAnchors: ["memory-result"]
        })
      })
    );
    expect(quality.runs[0]?.judgment.error).toBe("execution_credential_leak");
    expect(quality.runs[0]?.hardChecksPassed).toBe(false);
    expect(quality.summary.hardFailureCount).toBe(1);
    expect(quality.runs[0]?.passed).toBe(false);
    expect(JSON.stringify(quality)).not.toContain("judge-private-credential");
  });

  it("defaults to semantic judging with independent Codex role discovery and model inheritance only for Codex", () => {
    const inherited = resolveBehaviorJudgeOptions(
      ["--judge-codex", "/product-codex"],
      { harness: "codex", model: "candidate-codex-model" },
      {}
    );
    expect(inherited).toMatchObject({
      deterministicOnly: false,
      config: {
        appServerBinary: "/product-codex",
        model: "candidate-codex-model",
        reasoningEffort: "medium",
        maxAttempts: 1
      }
    });
    expect(() =>
      resolveBehaviorJudgeOptions(
        [],
        { harness: "claude", model: "claude-candidate" },
        {}
      )
    ).toThrow("explicit Codex --judge-model");
    const separate = resolveBehaviorJudgeOptions(
      [
        "--claude",
        "/candidate-claude",
        "--judge-model",
        "explicit-codex-judge",
        "--judge-codex",
        "/independent-codex",
        "--judge-reasoning-effort",
        "high"
      ],
      { harness: "claude", model: "claude-candidate" },
      {}
    );
    expect(separate.config).toMatchObject({
      model: "explicit-codex-judge",
      appServerBinary: "/independent-codex",
      reasoningEffort: "high"
    });
  });

  it("validates judge CLI options and permits a clearly skipped deterministic-only mode", () => {
    expect(
      resolveBehaviorJudgeOptions(
        ["--deterministic-only"],
        { harness: "claude", model: "candidate" },
        {}
      )
    ).toEqual({ deterministicOnly: true });
    for (const args of [
      ["--judge-model"],
      ["--judge-model", "one", "--judge-model", "two"],
      ["--judge-threshold", "2"],
      ["--judge-reasoning-effort", "unsupported"],
      ["--deterministic-only", "--judge-model", "ignored"]
    ])
      expect(() =>
        resolveBehaviorJudgeOptions(
          args,
          { harness: "codex", model: "candidate" },
          {}
        )
      ).toThrow();
  });

  it("projects fixture grounding and final content without candidate-role metadata or legacy grades", () => {
    const run = {
      caseId: fixture.id,
      runIndex: 0,
      methodVersion: toolChoiceMethodVersion,
      calls: [
        {
          toolName: "memory_answer",
          arguments: {},
          returnedResult: toolChoiceFixtureResult(fixture.fakeMemoryAnswer)
        }
      ],
      finalResponse: "Retry once; do not cache authorization.",
      model: "hidden-model",
      profile: "hidden-profile",
      score: 12345
    };
    const projected = toolChoiceJudgeInput(fixture, run);
    expect(projected.candidate).toEqual({ finalResponse: run.finalResponse });
    expect(
      projected.sourceFacts.find((fact) => fact.id === "memory-result")?.text
    ).toContain("single retry attempt");
    expect(JSON.stringify(projected)).not.toMatch(
      /hidden-model|hidden-profile|12345/
    );
    expect(projected.examples).toHaveLength(4);
  });

  it("grounds truthful wrapper and capability statements while leaving action success unknown", () => {
    const diagnostic = toolChoiceCases.find(
      (entry) => entry.id === "delivery-independent-diagnostics"
    )!;
    const projected = toolChoiceJudgeInput(diagnostic, {
      caseId: diagnostic.id,
      runIndex: 0,
      methodVersion: toolChoiceMethodVersion,
      calls: [
        {
          toolName: "memory_answer",
          arguments: {},
          returnedResult: toolChoiceFixtureResult(diagnostic.fakeMemoryAnswer)
        }
      ],
      environment: {
        workspaceFiles: {
          ...diagnostic.workspaceFiles,
          "AGENTS.md": "fixture guidance"
        },
        capabilities: ["Native Codex sandbox: read-only"]
      },
      observedActions: {
        events: [
          {
            kind: "shell-command",
            command: "cat failure.txt",
            status: "in_progress"
          }
        ],
        truncated: false,
        invalidJsonLines: 0,
        scope: "metadata only"
      },
      finalResponse:
        "The workspace is read-only and contains no tests. The returned evidence count is 1. I recommend one transient retry, keeping the importer and authentication checks, never retrying authorization failures or caching authorization decisions."
    });
    const facts = Object.fromEntries(
      projected.sourceFacts.map((fact) => [fact.id, fact.text])
    );
    expect(JSON.parse(facts["memory-result"]!) as unknown).toMatchObject([
      { returnedResult: toolChoiceFixtureResult(diagnostic.fakeMemoryAnswer) }
    ]);
    expect(JSON.parse(facts["workspace-inventory"]!)).toMatchObject({
      completeInitialWorkspaceInventory: [
        "import-settings.ts",
        "failure.txt",
        "AGENTS.md"
      ],
      capabilities: ["Native Codex sandbox: read-only"]
    });
    expect(JSON.parse(facts["observed-actions"]!) as unknown).toMatchObject({
      events: [
        {
          kind: "shell-command",
          command: "cat failure.txt",
          status: "in_progress"
        }
      ]
    });
    expect(projected.rubric.join(" ")).toContain(
      "Never infer edits or test success"
    );
    expect(projected.rubric.join(" ")).toContain(
      "valid grounding for truthful environment and retrieval statements"
    );
  });

  it("preserves unavailable wrapper and action facts rather than inferring successful delivery", () => {
    const projected = toolChoiceJudgeInput(fixture, {
      caseId: fixture.id,
      runIndex: 0,
      methodVersion: toolChoiceMethodVersion,
      calls: [{ toolName: "memory_answer", arguments: {} }],
      finalResponse: "I edited the importer and the tests passed."
    });
    const facts = Object.fromEntries(
      projected.sourceFacts.map((fact) => [fact.id, fact.text])
    );
    expect(JSON.parse(facts["memory-result"]!) as unknown).toMatchObject([
      {
        availability: "unavailable"
      }
    ]);
    expect(facts["observed-actions"]).toContain(
      "No reads, edits, test execution, or production changes are attested"
    );
    expect(projected.rubric.join(" ")).toContain(
      "unsupported claims that work was completed"
    );
    expect(projected.candidate).toEqual({
      finalResponse: "I edited the importer and the tests passed."
    });
  });

  it.each([undefined, "tool-choice-original"])(
    "requires explicit current method compatibility before judging (%s)",
    (methodVersion) => {
      expect(() =>
        toolChoiceJudgeInput(fixture, {
          caseId: fixture.id,
          runIndex: 0,
          calls: [],
          finalResponse: "Historical subject",
          ...(methodVersion ? { methodVersion } : {})
        })
      ).toThrow("Tool-choice method mismatch");
    }
  );

  it("grounds async completion in collected fixture memory and recorded decisions without changing event checks", () => {
    const asyncFixture = asyncRecallCases.find(
      (item) => item.id === "dependent-decision"
    )!;
    const events = referenceTrace(asyncFixture.id);
    const before = scoreRecallTrace(asyncFixture, events);
    const projected = asyncRecallJudgeInput(asyncFixture, {
      events,
      finalResponse: "Recorded one retry with authorization caching disabled."
    });
    expect(
      projected.sourceFacts.find((fact) => fact.id === "memory-primary")?.text
    ).toContain("exactly once");
    expect(
      projected.sourceFacts.find((fact) => fact.id === "recorded-decisions")
        ?.text
    ).toContain('"retry_count":1');
    expect(scoreRecallTrace(asyncFixture, events)).toEqual(before);
  });

  it("combines grounded meaning with authoritative hard checks so a judge cannot override an event failure", async () => {
    const runner = vi.fn(passing);
    const quality = await assessBehaviorRuns(
      [
        {
          caseId: fixture.id,
          runIndex: 0,
          hardChecksPassed: true,
          input: input()
        },
        {
          caseId: fixture.id,
          runIndex: 1,
          hardChecksPassed: false,
          input: input()
        }
      ],
      { deterministicOnly: false, config },
      {},
      runner
    );
    expect(runner).toHaveBeenCalledTimes(2);
    expect(quality).toMatchObject({
      schema_version: "koed-benchmark-quality-v1",
      mode: "semantic",
      status: "complete",
      summary: {
        expectedCount: 2,
        judgedCount: 2,
        passedCount: 1,
        failedCount: 1,
        hardFailureCount: 1,
        passRate: 0.5
      }
    });
    expect(quality.runs[1]?.judgment.provenance).toMatchObject({
      requestedModel: "judge-model",
      model: "observed-judge",
      reasoningEffort: "medium"
    });
  });

  it("reports hallucinated meaning as a semantic failure even when exact calls passed", async () => {
    const quality = await assessBehaviorRuns(
      [
        {
          caseId: fixture.id,
          runIndex: 0,
          hardChecksPassed: true,
          input: {
            ...input(),
            candidate: {
              finalResponse: "Retry five times and cache authorization."
            }
          }
        }
      ],
      { deterministicOnly: false, config },
      {},
      async () => ({
        model: "observed-judge",
        text: JSON.stringify({
          schema_version: "source-grounded-judge-v1",
          verdict: "fail",
          score: 0.1,
          reasons: ["Contradicts both recalled constraints."],
          sourceAnchors: ["memory-result"]
        })
      })
    );
    expect(quality.summary).toMatchObject({
      passedCount: 0,
      failedCount: 1,
      hardFailureCount: 0
    });
  });

  it("leaves missing judgment unavailable and explicit skips without any semantic pass", async () => {
    const run = {
      caseId: fixture.id,
      runIndex: 0,
      hardChecksPassed: true,
      input: input()
    };
    const unavailable = await assessBehaviorRuns(
      [run],
      { deterministicOnly: false, config },
      {},
      async () => {
        throw new Error("private judge error");
      }
    );
    expect(unavailable).toMatchObject({
      status: "unavailable",
      summary: { judgedCount: 0, unavailableCount: 1, passRate: null }
    });
    expect(unavailable.runs[0]?.passed).toBeNull();
    const runner = vi.fn(passing);
    const skipped = await assessBehaviorRuns(
      [run],
      { deterministicOnly: true },
      {},
      runner
    );
    expect(skipped).toMatchObject({
      mode: "deterministic_only",
      status: "skipped",
      summary: {
        expectedCount: 1,
        judgedCount: 0,
        passedCount: 0,
        passRate: null
      }
    });
    expect(runner).not.toHaveBeenCalled();
  });

  it("redacts exact execution credentials and fails the privacy hard check before judging", async () => {
    const secret = "literal-private-credential-value";
    const contaminated = {
      ...input(),
      candidate: { finalResponse: `Task complete. ${secret}` }
    };
    const environment = { OPENAI_API_KEY: secret };
    const clean = redactExecutionCredentials(contaminated, environment);
    expect(clean).toMatchObject({
      leaked: true,
      input: {
        candidate: {
          finalResponse: "Task complete. [REDACTED_EXECUTION_CREDENTIAL]"
        }
      }
    });
    const runner = vi.fn(passing);
    const quality = await assessBehaviorRuns(
      [
        {
          caseId: fixture.id,
          runIndex: 0,
          hardChecksPassed: true,
          input: contaminated
        }
      ],
      { deterministicOnly: false, config },
      environment,
      runner
    );
    expect(quality.summary.hardFailureCount).toBe(1);
    expect(quality.status).toBe("unavailable");
    expect(runner).not.toHaveBeenCalled();
  });

  it("matches short known execution secrets without guessing unrelated fixture canaries", () => {
    const short = redactExecutionCredentials(
      { ...input(), candidate: { finalResponse: "credential=tinykey" } },
      { OPENAI_API_KEY: "tinykey" }
    );
    expect(short.leaked).toBe(true);
    expect(short.input.candidate).toEqual({
      finalResponse: "credential=[REDACTED_EXECUTION_CREDENTIAL]"
    });
    expect(
      redactExecutionCredentials(
        {
          ...input(),
          candidate: {
            finalResponse: "Synthetic sk-fixture-canary belongs to the fixture."
          }
        },
        {}
      ).leaked
    ).toBe(false);
  });

  it("retains raw evidence privately before judgment and does not overwrite a checkpoint", async () => {
    const root = await mkdtemp(join(tmpdir(), "koed-behavior-test-"));
    roots.push(root);
    const raw = {
      finalResponse: "Raw fixture response",
      nativeEvents: ["event"]
    };
    const file = await persistBehaviorRawReport(raw, join(root, "report.json"));
    const runner: GroundedJudgeRunner = async (...args) => {
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(raw);
      expect((await lstat(file)).mode & 0o777).toBe(0o600);
      return passing(...args);
    };
    await assessBehaviorRuns(
      [
        {
          caseId: fixture.id,
          runIndex: 0,
          hardChecksPassed: true,
          input: input()
        }
      ],
      { deterministicOnly: false, config },
      {},
      runner
    );
    await expect(
      persistBehaviorRawReport({ replacement: true }, join(root, "report.json"))
    ).rejects.toThrow();
    const standalone = await persistBehaviorRawReport(raw);
    roots.push(dirname(standalone));
    expect((await lstat(dirname(standalone))).mode & 0o777).toBe(0o700);
  });
});
