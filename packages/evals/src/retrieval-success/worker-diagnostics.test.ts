import { createHash } from "node:crypto";
import type { MemoryAnswerWorkerResponse } from "@koed-labs/mcp-server";
import { describe, expect, it } from "vitest";
import { collectRetrievalWorkerDiagnostics } from "./worker-diagnostics.js";

const answer = (
  worker: Partial<MemoryAnswerWorkerResponse["localMemoryWorker"]> = {}
): MemoryAnswerWorkerResponse => ({
  localMemoryWorker: {
    provider: "claude",
    promptVersion: "fixture",
    jobId: "private-job",
    model: null,
    usedFallback: true,
    ...worker
  },
  retrieval: { evidenceCount: 0 }
});

describe("private retrieval worker diagnostics", () => {
  it.each([
    [
      "MCP error -32602: tool input validation failed",
      "sdk-tool-boundary",
      "TOOL_INPUT_VALIDATION_FAILED"
    ],
    [
      "Structured answer validation failed: Unexpected token 'x', not valid JSON",
      "json-parse",
      "ANSWER_JSON_PARSE_FAILED"
    ],
    [
      "Structured answer validation failed: Memory answer worker returned found without resolvable supporting evidence",
      "evidence-validation",
      "ANSWER_EVIDENCE_VALIDATION_FAILED"
    ],
    [
      "Structured answer validation failed: unknown issue",
      "answer-schema",
      "STRUCTURED_ANSWER_VALIDATION_FAILED"
    ],
    ["Claude Agent SDK timed out after 100ms", "timeout", "WORKER_TIMEOUT"],
    ["Memory answer wall-time budget exhausted", "timeout", "WORKER_TIMEOUT"],
    [
      "Memory answer attempt budget exhausted",
      "budget",
      "WORKER_BUDGET_EXHAUSTED"
    ],
    ["Memory answer request was cancelled", "cancelled", "WORKER_CANCELLED"],
    [
      "Claude Agent SDK memory answer failed",
      "provider",
      "SDK_EXECUTION_FAILED"
    ]
  ])(
    "classifies recognized message %s as inferred only",
    (errorMessage, stage, code) => {
      expect(
        collectRetrievalWorkerDiagnostics(answer({ errorMessage }))?.failure
      ).toMatchObject({
        stage,
        code,
        classificationSource: "message-inference",
        nativeCategory: null
      });
    }
  );

  it("does not treat the old ValidationError label as a native cause", () => {
    expect(
      collectRetrievalWorkerDiagnostics(
        answer({ errorMessage: "ValidationError" })
      )?.failure
    ).toMatchObject({
      stage: "unknown",
      code: "UNKNOWN_WORKER_FAILURE",
      classificationSource: "unknown",
      nativeCategory: null
    });
  });

  it("retains recognized schema issue codes and field paths without copying input or messages", () => {
    const errorMessage =
      "Structured answer validation failed: " +
      JSON.stringify([
        {
          code: "invalid_type",
          path: ["evidence", 0, "source_id"],
          message: "sk-secret-token",
          input: "/home/private/person"
        },
        {
          code: "custom",
          path: ["evidence", 1, "SECRET_DYNAMIC_KEY"],
          message: "raw model reasoning"
        },
        { code: "unrecognized_keys", path: [], keys: ["private secret"] },
        {
          code: "secret_code",
          path: ["evidence"],
          message: "private instruction"
        }
      ]);
    const result = collectRetrievalWorkerDiagnostics(answer({ errorMessage }));
    expect(result?.failure).toMatchObject({
      stage: "answer-schema",
      fieldPaths: ["evidence.0.source_id", "$root"],
      validationIssueCodes: ["invalid_type", "custom", "unrecognized_keys"],
      messageSha256: `sha256:${createHash("sha256").update(errorMessage).digest("hex")}`
    });
    const serialized = JSON.stringify(result);
    for (const secret of [
      "sk-secret-token",
      "/home/private/person",
      "SECRET_DYNAMIC_KEY",
      "raw model reasoning",
      "private instruction",
      "private secret",
      "secret_code"
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("retains actual attempts and usage while excluding private events, identifiers and arbitrary models", () => {
    const result = collectRetrievalWorkerDiagnostics(
      answer({
        errorMessage:
          "failed: api_key=secret-credential at /home/operator/private raw model output",
        appServerExecutions: [
          {
            model: "claude-haiku-4-5-20251001",
            provider: "claude",
            transport: "agent_sdk",
            attemptIndex: 1,
            status: "failed",
            threadId: "private-session",
            answerJobId: "private-job",
            errorMessage:
              "Unexpected token 'private model output' in JSON at position 1",
            rawEvents: [
              {
                method: "private instructions",
                observedAt: "today",
                sequence: 1,
                params: { secret: "credential" }
              }
            ],
            tokenUsage: {
              total: { inputTokens: 42, outputTokens: 0 },
              last: { cachedInputTokens: 3 }
            }
          },
          { model: "/home/private/api-key", status: "failed" }
        ]
      })
    );
    expect(result?.attempts[0]).toMatchObject({
      model: "claude-haiku-4-5-20251001",
      provider: "claude",
      transport: "agent_sdk",
      status: "failed",
      attemptIndex: 1,
      tokenUsage: {
        total: { inputTokens: 42, outputTokens: 0 },
        last: { cachedInputTokens: 3 }
      },
      failure: { stage: "json-parse", nativeCategory: null }
    });
    expect(result?.attempts[1]?.model).toBeUndefined();
    expect(result?.attempts[1]?.modelSha256).toMatch(/^sha256:[a-f0-9]{64}$/);
    for (const secret of [
      "secret-credential",
      "/home/",
      "private model output",
      "private-session",
      "private-job",
      "private instructions",
      "credential"
    ]) {
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  it("does not invent zero usage for missing, null or malformed token metrics", () => {
    const result = collectRetrievalWorkerDiagnostics(
      answer({
        tokenUsage: {
          total: { inputTokens: NaN, outputTokens: -1 },
          modelContextWindow: null
        },
        appServerExecutions: [
          { model: "gpt-5.4", tokenUsage: undefined },
          { model: "gpt-5.4", tokenUsage: null as never }
        ]
      })
    );
    expect(result?.tokenUsage).toBeUndefined();
    expect(
      result?.attempts.every((attempt) => attempt.tokenUsage === undefined)
    ).toBe(true);
  });

  it("bounds retained attempts, issues, message hashing and serialized diagnostics", () => {
    const result = collectRetrievalWorkerDiagnostics(
      answer({
        errorMessage: "unknown ".repeat(20_000),
        appServerExecutions: Array.from({ length: 100 }, (_, index) => ({
          model: "gpt-5.4",
          attemptIndex: index + 1,
          status: "failed" as const,
          errorMessage:
            "Structured answer validation failed: " +
            JSON.stringify(
              Array.from({ length: 100 }, (_, i) => ({
                code: "invalid_type",
                path: ["evidence", i, "source_id"],
                message: "secret"
              }))
            )
        }))
      })
    );
    expect(result?.attemptCount).toBe(100);
    expect(result?.omittedAttemptCount).toBe(84);
    expect(result?.attempts).toHaveLength(16);
    expect(result?.failure?.messageTruncated).toBe(true);
    expect(result?.attempts[0]?.failure?.fieldPaths).toHaveLength(12);
    expect(JSON.stringify(result).length).toBeLessThan(20_000);
  });

  it("omits diagnostics when no private execution metadata is available", () => {
    expect(
      collectRetrievalWorkerDiagnostics(answer({ usedFallback: false }))
    ).toBeUndefined();
  });
});
