import { describe, expect, it, vi } from "vitest";
import {
  attributedChronologyPolicy,
  freezeReferenceProposals,
  replayCuratedReferenceIntake,
  sourceOnlyIntakePrompt,
  validatedIntakeProposals
} from "./reference-intake.js";

describe("Reference Curated Memory intake", () => {
  it("accepts an Agent's exact supporting source turn in the attributed condition", async () => {
    const run = vi.fn(async () => ({
      text: '{"proposals":[{"source_turn":1,"claim":"Draft equipment budget: NOK 24,000."}]}'
    }));
    const sessions = [
      {
        id: "draft",
        turns: [
          { id: "u", role: "user" as const, content: "Draft a budget." },
          {
            id: "a",
            role: "assistant" as const,
            content: "Proposed budget: NOK 24,000."
          }
        ]
      }
    ];
    const prompt = sourceOnlyIntakePrompt(
      sessions[0]!,
      attributedChronologyPolicy
    );
    expect(prompt).toContain(
      '"speaker":"agent","text":"Proposed budget: NOK 24,000."'
    );
    const frozen = await freezeReferenceProposals(
      sessions,
      run,
      attributedChronologyPolicy
    );
    expect(frozen[0]?.proposals[0]).toMatchObject({ source_turn: 1 });
  });
  it("labels the writer's historical input without revealing its internal evidence ID", () => {
    const prompt = sourceOnlyIntakePrompt({
      id: "session",
      turns: [
        {
          id: "turn",
          role: "user",
          content: "Use UTC.",
          userEvidenceId: "owner-only-evidence"
        }
      ]
    });
    expect(prompt).toContain('"speaker":"user","text":"Use UTC."');
    expect(prompt).not.toContain("owner-only-evidence");
  });

  it("applies custom attributed writer text verbatim without changing evidence and source instructions", () => {
    const session = { id: "session", turns: [] };
    const baseline = sourceOnlyIntakePrompt(
      session,
      attributedChronologyPolicy
    );
    const instructions = "Save distinct facts.\n\nUse the supporting turn.";
    const prompt = sourceOnlyIntakePrompt(
      session,
      attributedChronologyPolicy,
      instructions
    );
    expect(prompt).toBe(
      instructions + baseline.slice(baseline.indexOf("\n\n"))
    );
  });

  it("forms the no-review proposal stream from the same source with explicit write responsibility", async () => {
    const sessions = [
      {
        id: "source-session",
        dateLabel: "2026-03-10",
        turns: [
          {
            id: "source-turn",
            role: "user" as const,
            content: "Switch staging alerts to UTC today."
          }
        ]
      }
    ];
    const run = vi.fn(async (_prompt: string, _index: number) => ({
      text: JSON.stringify({
        proposals: [
          { user_turn: 0, claim: "On 10 March staging alerts switched to UTC." }
        ]
      })
    }));
    const reference = await freezeReferenceProposals(sessions, run, "reviewed");
    const direct = await freezeReferenceProposals(
      sessions,
      run,
      "proposal-only"
    );
    expect(direct).toEqual(reference);
    expect(run.mock.calls[0]?.[0]).toContain("asynchronous local review agent");
    expect(run.mock.calls[1]?.[0]).toContain(
      "stored as written without model review"
    );
    expect(run.mock.calls[1]?.[0]).toContain(
      "Switch staging alerts to UTC today."
    );
  });

  it("rejects a saved proposal stream bound to a different Conversation before it writes", async () => {
    const request = vi.fn();
    await expect(
      replayCuratedReferenceIntake({
        sessions: [{ id: "new-session", turns: [] }],
        frozenProposals: [{ sessionId: "other-session", proposals: [] }],
        request,
        model: "gpt-6-luna",
        reviewReasoning: "low",
        executablePath: "codex",
        timeoutMs: 1000,
        treatment: "proposal-only"
      })
    ).rejects.toThrow("source-session order");
    expect(request).not.toHaveBeenCalled();
  });

  it("uses the selected writer instructions when proposing directly from source", async () => {
    const propose = vi.fn(async (_prompt: string, _index: number) => ({
      text: '{"proposals":[]}'
    }));
    await replayCuratedReferenceIntake({
      sessions: [
        {
          id: "source-session",
          turns: [{ id: "turn", role: "user", content: "Use UTC." }]
        }
      ],
      request: vi.fn(),
      model: "gpt-6-luna",
      reviewReasoning: "high",
      executablePath: "codex",
      timeoutMs: 1000,
      treatment: "proposal-only",
      proposerPolicy: "proposal-only",
      propose
    });
    expect(propose).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("stored as written without model review"),
      0
    );
  });

  it("retries malformed model output once without coercing sensitivity", async () => {
    const invalid = {
      proposals: [
        { user_turn: 0, claim: "A durable plan", sensitivity: "personal" }
      ]
    };
    const valid = {
      proposals: [
        { user_turn: 0, claim: "A durable plan", sensitivity: "sensitive" }
      ]
    };
    const run = vi
      .fn()
      .mockResolvedValueOnce({ text: JSON.stringify(invalid) })
      .mockResolvedValueOnce({ text: JSON.stringify(valid) });
    expect(
      (await validatedIntakeProposals("Source Conversation", run)).proposals[0]
        ?.sensitivity
    ).toBe("sensitive");
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[0]).toContain('"review_required"');
    expect(run.mock.calls[1]?.[0]).toContain("Source Conversation");

    const alwaysInvalid = vi
      .fn()
      .mockResolvedValue({ text: JSON.stringify(invalid) });
    await expect(
      validatedIntakeProposals("Source Conversation", alwaysInvalid)
    ).rejects.toThrow();
    expect(alwaysInvalid).toHaveBeenCalledTimes(2);
  });
});
