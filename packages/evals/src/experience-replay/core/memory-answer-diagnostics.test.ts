import { describe, expect, it } from "vitest";
import {
  collectMemoryAnswerDiagnostics,
  MAX_MEMORY_ANSWER_DIAGNOSTICS,
  MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS,
  parseMemoryAnswerDiagnostics,
  projectAuthorizedMemoryAnswerQuestion
} from "./memory-answer-diagnostics.js";

describe("safe Memory Answer diagnostics", () => {
  it.each(["captured", "incomplete", "unavailable"] as const)(
    "retains optional receipt coverage independently from the original worker outcome: %s",
    (budgetReceipt) => {
      const row = {
        question_status: "answered",
        diagnostic_read: "authorized",
        used_fallback: false,
        memory_status: "found",
        budget_receipt: budgetReceipt
      };
      const result = collectMemoryAnswerDiagnostics([row], 1, 1);
      expect(result).toMatchObject({
        collectionState:
          budgetReceipt === "captured" ? "complete" : "incomplete",
        calls: [
          {
            outcome: "found",
            usedFallback: false,
            diagnosticRead: "authorized",
            budgetReceipt
          }
        ]
      });
      expect(parseMemoryAnswerDiagnostics(result)).toEqual(result);
      const legacy = { ...row };
      delete (legacy as { budget_receipt?: string }).budget_receipt;
      expect(
        collectMemoryAnswerDiagnostics([legacy], 1, 1).calls[0]
      ).not.toHaveProperty("budgetReceipt");
    }
  );
  it("retains only typed evidence-validation classifications and rejects private or malformed extensions", () => {
    const diagnostic = {
      selectionOrdinal: 0,
      selectionMode: "index",
      reason: "previously_observed_displaced",
      candidateCount: 2,
      distinctMatchCount: 0,
      mismatchCounts: {
        source_type: 0,
        source_id: 0,
        source_chunk_index: 0,
        node_id: 0,
        visibility: 0
      },
      previouslyObserved: true,
      indexIdentityChanged: true
    };
    const question = {
      id: "fixture",
      ownerUserId: "owner",
      origin: "mcp_memory_answer",
      status: "error",
      localMemoryWorker: {
        usedFallback: true,
        evidenceValidationDiagnostic: diagnostic
      }
    };
    const project = () =>
      projectAuthorizedMemoryAnswerQuestion(
        { question },
        { questionId: "fixture", ownerUserId: "owner" }
      );
    expect(project().evidenceValidationDiagnostic).toEqual(diagnostic);
    expect(
      parseMemoryAnswerDiagnostics(
        collectMemoryAnswerDiagnostics([project()], 1, 1)
      ).calls[0]?.evidenceValidationDiagnostic
    ).toEqual(diagnostic);
    question.localMemoryWorker.evidenceValidationDiagnostic = {
      ...diagnostic,
      sourceId: "private-canary"
    } as typeof diagnostic;
    expect(project()).not.toHaveProperty("evidenceValidationDiagnostic");
    question.localMemoryWorker.evidenceValidationDiagnostic = {
      ...diagnostic,
      reason: "private-canary"
    };
    expect(project()).not.toHaveProperty("evidenceValidationDiagnostic");
    expect(JSON.stringify(project())).not.toContain("canary");
  });
  it("projects only authorized hydrated question classifications and verifies identity", () => {
    const question = {
      id: "fixture-id",
      ownerUserId: "fixture-owner",
      origin: "mcp_memory_answer",
      status: "answered",
      query: "private-question-canary",
      evidence: ["private-evidence-canary"],
      localMemoryWorker: {
        usedFallback: false,
        memoryStatus: "not_found",
        errorMessage: "private-error-canary"
      },
      retrieval: {
        trace: {
          attempts: [
            { errorClass: "ValidationError", tokenUsage: { inputTokens: 99 } }
          ]
        }
      }
    };
    const result = projectAuthorizedMemoryAnswerQuestion(
      { question },
      { questionId: question.id, ownerUserId: question.ownerUserId }
    );
    expect(result).toMatchObject({
      diagnosticRead: "authorized",
      outcome: "not_found",
      usedFallback: false,
      attemptErrors: ["ValidationError"]
    });
    expect(JSON.stringify(result)).not.toContain("canary");
    expect(() =>
      projectAuthorizedMemoryAnswerQuestion(
        { question },
        { questionId: "another-id", ownerUserId: question.ownerUserId }
      )
    ).toThrow("identity mismatch");
    expect(() =>
      projectAuthorizedMemoryAnswerQuestion(
        {
          question: {
            ...question,
            localMemoryWorker: { contentEncrypted: true }
          }
        },
        { questionId: question.id, ownerUserId: question.ownerUserId }
      )
    ).toThrow("not hydrated");
  });
  it("distinguishes a valid not_found answer, worker fallback, and missing fidelity", () => {
    const diagnostics = collectMemoryAnswerDiagnostics(
      [
        {
          question_status: "answered",
          used_fallback: false,
          memory_status: "not_found"
        },
        {
          question_status: "error",
          used_fallback: true,
          memory_status: "insufficient",
          failure_kind: "validation"
        },
        { question_status: "answered", memory_status: "not_found" }
      ],
      3,
      3
    );
    expect(diagnostics.collectionState).toBe("complete");
    expect(diagnostics.calls.map((call) => call.outcome)).toEqual([
      "not_found",
      "fallback",
      "unknown"
    ]);
    expect(diagnostics.calls[1]?.failureKind).toBe("validation");
    expect(diagnostics.calls[2]?.usedFallback).toBeNull();
  });

  it("retains only allowlisted classifications and bounded scalar counts", () => {
    const diagnostics = collectMemoryAnswerDiagnostics(
      [
        {
          question_status: "error",
          used_fallback: true,
          failure_kind: "worker",
          search_count: 2,
          expansion_count: 1,
          candidate_count: 0,
          query: "private-query-canary",
          error_message: "private-error-canary",
          evidence: ["private-evidence-canary"],
          tokenUsage: { input: 999 },
          attempt_errors: ["ValidationError", "private-error-class-canary"],
          attempt_error_count: 2,
          ordered_errors: [
            {
              operation: "search",
              phase: "worker",
              errorClass: "TimeoutError",
              query: "private-query-canary"
            }
          ],
          ordered_error_count: 1,
          trace_truncated: false
        }
      ],
      1,
      1
    );
    expect(diagnostics.calls[0]).toMatchObject({
      failureKind: "worker",
      searchCount: 2,
      expansionCount: 1,
      candidateCount: 0,
      attemptErrors: ["ValidationError", null],
      orderedErrors: [
        { operation: "search", phase: "worker", errorClass: "TimeoutError" }
      ],
      traceTruncated: false
    });
    expect(JSON.stringify(diagnostics)).not.toContain("canary");
    expect(
      collectMemoryAnswerDiagnostics(
        [{ failure_kind: "private-class-canary", search_count: -1 }],
        1,
        1
      ).calls[0]
    ).toMatchObject({
      failureKind: null,
      searchCount: null,
      outcome: "unknown",
      attemptErrors: null
    });
  });

  it("reports incomplete persistence and bounded truncation explicitly", () => {
    expect(collectMemoryAnswerDiagnostics([], 0, 1)).toEqual({
      collectionState: "incomplete",
      observedCalls: 1,
      persistedCalls: 0,
      calls: []
    });
    const rows = Array.from(
      { length: MAX_MEMORY_ANSWER_DIAGNOSTICS + 1 },
      () => ({
        attempt_errors: Array.from(
          { length: MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS + 1 },
          () => "ValidationError"
        ),
        attempt_error_count: MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS + 1
      })
    );
    const result = collectMemoryAnswerDiagnostics(
      rows,
      rows.length,
      rows.length
    );
    expect(result.collectionState).toBe("truncated");
    expect(result.calls).toHaveLength(MAX_MEMORY_ANSWER_DIAGNOSTICS);
    expect(result.calls[0]?.attemptErrors).toHaveLength(
      MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS
    );
    expect(result.calls[0]?.traceTruncated).toBe(true);
    expect(collectMemoryAnswerDiagnostics([], 0, 0).collectionState).toBe(
      "complete"
    );
  });

  it("validates durable coverage and outcome invariants", () => {
    const result = collectMemoryAnswerDiagnostics(
      [
        {
          question_status: "answered",
          used_fallback: false,
          memory_status: "not_found"
        }
      ],
      1,
      1
    );
    expect(() =>
      parseMemoryAnswerDiagnostics({ ...result, observedCalls: 0 })
    ).toThrow();
    expect(() =>
      parseMemoryAnswerDiagnostics({
        ...result,
        calls: [{ ...result.calls[0], usedFallback: true }]
      })
    ).toThrow();
  });
});
