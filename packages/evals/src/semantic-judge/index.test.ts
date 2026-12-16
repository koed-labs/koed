import { describe, expect, it } from "vitest";
import {
  EXECUTION_CREDENTIAL_PLACEHOLDER,
  redactKnownExecutionCredentials
} from "./execution-privacy.js";
import {
  buildGroundedJudgePrompt,
  benchmarkQualityPassed,
  GROUNDED_JUDGE_VERSION,
  judgeGroundedCandidate,
  parseBenchmarkQuality,
  summarizeBenchmarkQuality,
  unavailableGroundedJudgeResult,
  type GroundedJudgeConfig,
  type GroundedJudgeInput
} from "./index.js";

describe("explicit execution privacy literals", () => {
  it("redacts supplied encoded and decoded database passwords without parsing or hiding nonsecret URL parts", () => {
    const url = new URL(
      "postgres://fixture:c0mpl%40x%3Apass@benchmark.example/fixture"
    );
    const encoded = url.password;
    const decoded = decodeURIComponent(encoded);
    const literals: readonly string[] = [encoded, decoded, encoded, ""];
    const result = redactKnownExecutionCredentials(
      {
        connection: url.toString(),
        message: `password=${decoded}`,
        nested: [{ embeddingToken: "actual-embedding-credential" }]
      },
      { OPENAI_API_KEY: "environment-credential" },
      [...literals, "actual-embedding-credential"]
    );
    expect(result).toEqual({
      leaked: true,
      value: {
        connection: `postgres://fixture:${EXECUTION_CREDENTIAL_PLACEHOLDER}@benchmark.example/fixture`,
        message: `password=${EXECUTION_CREDENTIAL_PLACEHOLDER}`,
        nested: [{ embeddingToken: EXECUTION_CREDENTIAL_PLACEHOLDER }]
      }
    });
  });

  it("leaves credential-free URLs and fixture canaries intact even when an explicit password is empty", () => {
    const connection = "postgres://benchmark.example/fixture";
    const value = { connection, fixtureCanary: "sk-public-fixture-canary" };
    expect(
      redactKnownExecutionCredentials(value, { DATABASE_URL: connection }, [""])
    ).toEqual({ value, leaked: false });
  });

  it("preserves two-argument callers and redacts overlapping explicit literals longest first", () => {
    expect(
      redactKnownExecutionCredentials("environment-credential", {
        OPENAI_API_KEY: "environment-credential"
      })
    ).toEqual({ value: EXECUTION_CREDENTIAL_PLACEHOLDER, leaked: true });
    expect(
      redactKnownExecutionCredentials("secret-extension then secret", {}, [
        "secret",
        "secret-extension",
        "secret",
        ""
      ])
    ).toEqual({
      value: `${EXECUTION_CREDENTIAL_PLACEHOLDER} then ${EXECUTION_CREDENTIAL_PLACEHOLDER}`,
      leaked: true
    });
  });
});

const config: GroundedJudgeConfig = {
  appServerBinary: "offline-fixture",
  model: "requested-judge",
  reasoningEffort: "medium",
  timeoutMs: 1000,
  cwd: process.cwd(),
  env: {}
};
const input: GroundedJudgeInput = {
  task: "Summarize the accepted choice.",
  sourceFacts: [
    { id: "fact-1", text: "The team chose local storage, not hosted storage." }
  ],
  candidate: "Data will stay on the user's machine.",
  rubric: ["Preserve the accepted decision."],
  examples: [
    {
      sourceFacts: [{ id: "example", text: "Friday was selected." }],
      candidate: "The date is Friday.",
      verdict: "pass",
      reason: "Faithful paraphrase."
    }
  ]
};
const output = (overrides = {}) =>
  JSON.stringify({
    schema_version: GROUNDED_JUDGE_VERSION,
    verdict: "pass",
    score: 0.95,
    reasons: ["The candidate preserves fact-1."],
    sourceAnchors: ["fact-1"],
    ...overrides
  });
const judged = () =>
  judgeGroundedCandidate(input, {
    config,
    runner: async () => ({
      text: output(),
      model: "native-observed-judge",
      tokenUsage: { input_tokens: 123, output_tokens: 45 }
    })
  });

describe("shared source-grounded judge", () => {
  it("retains whitelisted actual counters from a native turn error without exception or event content", async () => {
    const nativeModule: unknown = await import(
      new URL(
        "../../../mcp-server/dist/codex-app-server-runner.js",
        import.meta.url
      ).href
    );
    const NativeTurnError = (
      nativeModule as {
        CodexAppServerTurnError: new (
          message: string,
          options: Record<string, unknown>
        ) => Error;
      }
    ).CodexAppServerTurnError;
    const result = await judgeGroundedCandidate(input, {
      config: { ...config, env: { API_KEY: "private-execution-value" } },
      runner: async () => {
        throw new NativeTurnError("private-error-message", {
          model: "judge-private-execution-value",
          tokenUsage: {
            total: {
              inputTokens: 123,
              cachedInputTokens: 100,
              outputTokens: 45,
              arbitrary: "private-counter-field",
              totalTokens: -1
            },
            last: { outputTokens: 45 },
            modelContextWindow: 1000,
            extra: "private-extra"
          },
          processMetrics: {
            pid: 999,
            peakRssBytes: 4096,
            measurement: "proc_status_tree",
            sampleCount: 2,
            samplingIntervalMs: 50,
            raw: "private-process-data"
          },
          rawEvents: [
            {
              method: "raw-private-message",
              params: { token: "private-execution-value" }
            }
          ],
          threadId: "private-thread",
          turnId: "private-turn"
        });
      }
    });
    expect(result).toMatchObject({
      status: "unavailable",
      error: "execution_credential_leak",
      tokenUsage: {
        total: { inputTokens: 123, cachedInputTokens: 100, outputTokens: 45 },
        last: { outputTokens: 45 },
        modelContextWindow: 1000
      },
      attempts: [
        {
          status: "failed",
          processMetrics: {
            peakRssBytes: 4096,
            measurement: "proc_status_tree",
            sampleCount: 2,
            samplingIntervalMs: 50
          }
        }
      ]
    });
    const retained = JSON.stringify(result);
    for (const value of [
      "private-execution-value",
      "private-error-message",
      "private-counter-field",
      "private-extra",
      "private-process-data",
      "raw-private-message",
      "private-thread",
      "private-turn",
      "arbitrary"
    ])
      expect(retained).not.toContain(value);
    expect(result.tokenUsage).toEqual({
      total: { inputTokens: 123, cachedInputTokens: 100, outputTokens: 45 },
      last: { outputTokens: 45 },
      modelContextWindow: 1000
    });
  });
  it("blocks known execution credentials before a call and redacts returned native metadata", async () => {
    const privateConfig = {
      ...config,
      env: { API_KEY: "private-execution-value" }
    };
    let calls = 0;
    const blocked = await judgeGroundedCandidate(
      { ...input, candidate: "private-execution-value" },
      {
        config: privateConfig,
        runner: async () => {
          calls++;
          throw new Error("must not execute");
        }
      }
    );
    expect(calls).toBe(0);
    expect(blocked).toMatchObject({
      status: "unavailable",
      error: "execution_credential_leak"
    });
    let outputCalls = 0;
    const returned = await judgeGroundedCandidate(input, {
      config: { ...privateConfig, maxAttempts: 2 },
      runner: async () => {
        outputCalls++;
        return {
          text: output({ reasons: ["private-execution-value"] }),
          model: "judge",
          tokenUsage: { extra: "private-execution-value" }
        };
      }
    });
    expect(returned.status).toBe("unavailable");
    expect(returned.error).toBe("execution_credential_leak");
    expect(outputCalls).toBe(1);
    expect(JSON.stringify(returned)).not.toContain("private-execution-value");
    const quality = summarizeBenchmarkQuality({
      mode: "semantic",
      runs: [
        {
          caseId: "privacy",
          runIndex: 0,
          hardChecksPassed: false,
          judgment: returned,
          passed: null
        }
      ]
    });
    expect(parseBenchmarkQuality(quality).runs[0]!.judgment.error).toBe(
      "execution_credential_leak"
    );
  });
  it("builds a source-grounded model-blind prompt with examples", () => {
    const prompt = buildGroundedJudgePrompt({
      ...input,
      candidateModel: "must-not-leak",
      priorScore: 0.1
    } as GroundedJudgeInput);
    expect(prompt).toContain("Accept faithful paraphrases");
    expect(prompt).toContain(input.sourceFacts[0]!.text);
    expect(prompt).toContain("Friday was selected");
    expect(prompt).not.toContain("must-not-leak");
    expect(prompt).not.toContain("priorScore");
  });
  it("does not classify credential failures by exception message text", async () => {
    const result = await judgeGroundedCandidate(input, {
      config,
      runner: async () => {
        throw new Error("execution_credential_leak: untrusted exception text");
      }
    });
    expect(result.error).toBe("judge_failed");
    expect(JSON.stringify(result)).not.toContain("untrusted exception text");
  });
  it("records native returned identity, requested effort and hash-bound policy", async () => {
    const result = await judged();
    expect(result).toMatchObject({
      status: "judged",
      passed: true,
      tokenUsage: { input_tokens: 123, output_tokens: 45 },
      provenance: {
        model: "native-observed-judge",
        requestedModel: "requested-judge",
        reasoningEffort: "medium",
        threshold: 0.85
      }
    });
    expect(result.provenance.promptSha256).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(result.provenance.policySha256).toMatch(/^sha256:[a-f0-9]{64}$/);
    const changed = await judgeGroundedCandidate(input, {
      config,
      threshold: 0.96,
      runner: async () => ({ text: output(), model: "native-observed-judge" })
    });
    expect(changed.passed).toBe(false);
    expect(changed.provenance.policySha256).not.toBe(
      result.provenance.policySha256
    );
  });
  it.each([
    { sourceAnchors: ["made-up"] },
    { sourceAnchors: [] },
    { score: 1.1 },
    { schema_version: "old" },
    { verdict: "maybe" }
  ])("rejects invalid or unsupported assessment %j", async (overrides) => {
    const result = await judgeGroundedCandidate(input, {
      config,
      runner: async () => ({
        text: output(overrides),
        model: "judge",
        tokenUsage: { output_tokens: 20 }
      })
    });
    expect(result).toMatchObject({
      status: "unavailable",
      passed: false,
      tokenUsage: { output_tokens: 20 },
      attempts: [{ status: "failed", model: "judge" }]
    });
  });
  it("makes only one attempt by default and does not publish exception contents", async () => {
    let calls = 0;
    const result = await judgeGroundedCandidate(input, {
      config,
      runner: async () => {
        calls++;
        throw new Error("sensitive exception contents");
      }
    });
    expect(calls).toBe(1);
    expect(result).toMatchObject({
      status: "unavailable",
      passed: false,
      error: "judge_failed",
      provenance: { model: null }
    });
    expect(JSON.stringify(result)).not.toContain("sensitive exception");
  });
  it("retains explicit bounded retry outcomes and actual usage", async () => {
    let calls = 0;
    const result = await judgeGroundedCandidate(input, {
      config: { ...config, maxAttempts: 2 },
      runner: async () => ({
        text: calls++ === 0 ? "invalid" : output(),
        model: "judge",
        tokenUsage: { output_tokens: 20 }
      })
    });
    expect(result.attempts).toEqual([
      { status: "failed", model: "judge", tokenUsage: { output_tokens: 20 } },
      { status: "judged", model: "judge", tokenUsage: { output_tokens: 20 } }
    ]);
  });
});

describe("primary quality contract", () => {
  it("roundtrips optional method-version metadata without changing quality metrics", () => {
    const quality = summarizeBenchmarkQuality({
      mode: "semantic",
      runs: []
    });
    const versioned = {
      ...quality,
      methodVersion: "tool-choice-readonly-grounded-v2"
    };
    expect(
      parseBenchmarkQuality(JSON.parse(JSON.stringify(versioned)))
    ).toEqual(versioned);
    expect(parseBenchmarkQuality(quality)).toEqual(quality);
    expect(benchmarkQualityPassed(versioned)).toBeNull();
    expect(() =>
      parseBenchmarkQuality({
        ...versioned,
        summary: { ...versioned.summary, passedCount: 1 }
      })
    ).toThrow();
  });
  it.each([null, 1, "", " ", "tool choice v2", "v2\n", "x".repeat(201)])(
    "rejects invalid method-version metadata %j",
    (methodVersion) => {
      expect(() =>
        parseBenchmarkQuality({
          ...summarizeBenchmarkQuality({ mode: "semantic", runs: [] }),
          methodVersion
        })
      ).toThrow();
    }
  );
  it("validates persisted complete observations and derived metrics", async () => {
    const result = await judged();
    const quality = summarizeBenchmarkQuality({
      mode: "semantic",
      runs: [
        {
          caseId: "case",
          runIndex: 0,
          hardChecksPassed: true,
          judgment: result,
          passed: null
        }
      ]
    });
    expect(quality).toMatchObject({
      status: "complete",
      summary: { meanScore: 0.95, passRate: 1, judgedCount: 1 }
    });
    expect(benchmarkQualityPassed(quality)).toBe(true);
    expect(parseBenchmarkQuality(JSON.parse(JSON.stringify(quality)))).toEqual(
      quality
    );
    for (const changed of [
      { ...quality, status: "unavailable" },
      { ...quality, summary: { ...quality.summary, meanScore: 0 } },
      { ...quality, runs: [{ ...quality.runs[0], passed: false }] }
    ])
      expect(() => parseBenchmarkQuality(changed)).toThrow();
  });
  it("keeps absent judgments and zero observations unavailable, not zero", async () => {
    const result = await judged();
    const quality = summarizeBenchmarkQuality({
      mode: "semantic",
      expectedCount: 2,
      runs: [
        {
          caseId: "case",
          runIndex: 0,
          hardChecksPassed: true,
          judgment: result,
          passed: true
        }
      ]
    });
    expect(quality).toMatchObject({
      status: "unavailable",
      summary: { unavailableCount: 1, meanScore: null, passRate: null }
    });
    expect(benchmarkQualityPassed(quality)).toBeNull();
    expect(parseBenchmarkQuality(quality)).toEqual(quality);
    expect(
      summarizeBenchmarkQuality({ mode: "semantic", runs: [] }).summary
        .meanScore
    ).toBeNull();
  });
  it("retains known hard failures without inventing a judge pass or metric", () => {
    const quality = summarizeBenchmarkQuality({
      mode: "semantic",
      runs: [
        {
          caseId: "case",
          runIndex: 0,
          hardChecksPassed: false,
          judgment: unavailableGroundedJudgeResult(config, "hard_check_failed"),
          passed: null
        }
      ]
    });
    expect(quality).toMatchObject({
      status: "unavailable",
      runs: [{ passed: false }],
      summary: { hardFailureCount: 1, failedCount: 1, passRate: null }
    });
    expect(benchmarkQualityPassed(quality)).toBe(false);
    expect(parseBenchmarkQuality(quality)).toEqual(quality);
  });
  it("explicit deterministic-only diagnostics do not claim semantic observations", () => {
    const quality = summarizeBenchmarkQuality({
      mode: "deterministic_only",
      expectedCount: 2,
      runs: [
        {
          caseId: "case",
          runIndex: 0,
          hardChecksPassed: true,
          judgment: unavailableGroundedJudgeResult(undefined, "not_requested"),
          passed: null
        }
      ]
    });
    expect(quality.runs[0]!.judgment.provenance).toMatchObject({
      requestedModel: null,
      reasoningEffort: null,
      model: null,
      promptSha256: null,
      policySha256: null
    });
    expect(benchmarkQualityPassed(quality)).toBeNull();
    expect(quality).toMatchObject({
      status: "skipped",
      summary: {
        expectedCount: 2,
        judgedCount: 0,
        meanScore: null,
        passRate: null
      }
    });
    expect(parseBenchmarkQuality(quality)).toEqual(quality);
  });
});
