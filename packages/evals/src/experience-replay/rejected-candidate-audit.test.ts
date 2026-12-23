import { describe, expect, it } from "vitest";
import { projectRejectedCandidates } from "./rejected-candidate-audit.js";

const privacy = {
  environment: { MEMORY_API_TOKEN: "actual-runtime-token" },
  additionalSecrets: ["actual-api-authorization"],
  privatePaths: ["/private/fixture-home"]
};
const fixture = () => ({
  version: 1,
  omittedAttempts: 0,
  attempts: [
    {
      attemptOrdinal: 1,
      provider: "codex",
      status: "captured",
      threadId: "thread-1",
      turnId: "turn-1",
      candidate: {
        memoryStatus: "found",
        answerMarkdown: "The actual rejected answer.",
        evidence: [
          {
            evidence_index: 4,
            source_type: "memory_event",
            source_id: "source-1",
            source_chunk_index: 0
          }
        ]
      }
    }
  ]
});

describe("private persisted rejected candidate projection", () => {
  it("accepts exact typed persisted candidates with private attempt binding", () => {
    expect(projectRejectedCandidates(fixture(), privacy)).toMatchObject({
      status: "complete",
      attempts: [
        {
          attemptOrdinal: 1,
          status: "captured",
          judgeEligibility: "eligible",
          candidate: fixture().attempts[0]!.candidate
        }
      ]
    });
  });
  it.each([
    "actual-runtime-token",
    "actual-api-authorization",
    "/private/fixture-home/file",
    "/home/fixture/file",
    "/Users/fixture/file"
  ])(
    "omits independently detected private authority or home paths",
    (secret) => {
      const input = fixture();
      input.attempts[0]!.candidate.answerMarkdown = `Answer contains ${secret}`;
      const result = projectRejectedCandidates(input, privacy);
      expect(result).toMatchObject({
        status: "unknown",
        attempts: [{ status: "unknown_privacy", judgeEligibility: "unknown" }]
      });
      expect(result.attempts[0]).not.toHaveProperty("candidate");
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  );
  it.each([
    undefined,
    { ...fixture(), prompt: "do not retain" },
    { ...fixture(), attempts: Array(26).fill(fixture().attempts[0]) },
    { ...fixture(), attempts: [fixture().attempts[0], fixture().attempts[0]] },
    { ...fixture(), extra: "x".repeat(512 * 1024) }
  ])(
    "marks missing/malformed/bounded output unknown without retaining its payload",
    (value) => {
      expect(projectRejectedCandidates(value, privacy)).toMatchObject({
        status: "unknown",
        attempts: []
      });
    }
  );
  it("enforces byte limits and identity-only evidence without truncating prose into a candidate", () => {
    const input = fixture();
    input.attempts[0]!.candidate.answerMarkdown = "x".repeat(32769);
    expect(projectRejectedCandidates(input, privacy).status).toBe("unknown");
    input.attempts[0]!.candidate.answerMarkdown = "Answer";
    expect(
      projectRejectedCandidates(
        {
          ...input,
          attempts: [
            {
              ...input.attempts[0],
              candidate: {
                ...input.attempts[0]!.candidate,
                evidence: [{ evidence_index: 1, body: "source prose" }]
              }
            }
          ]
        },
        privacy
      )
    ).toMatchObject({ status: "unknown", attempts: [] });
  });
  it("keeps worker unknown and omitted coverage ineligible for judging", () => {
    expect(
      projectRejectedCandidates({ ...fixture(), omittedAttempts: 1 }, privacy)
    ).toMatchObject({
      status: "unknown",
      attempts: [{ judgeEligibility: "unknown" }]
    });
    expect(
      projectRejectedCandidates(
        {
          version: 1,
          omittedAttempts: 0,
          attempts: [
            { attemptOrdinal: 1, provider: "codex", status: "unknown_output" }
          ]
        },
        privacy
      )
    ).toMatchObject({
      status: "unknown",
      attempts: [{ status: "unknown_output", judgeEligibility: "unknown" }]
    });
  });
});
