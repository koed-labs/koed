import { describe, expect, it, vi } from "vitest";
import {
  resolveCuratedMemoryReviewConfig,
  type CuratedMemoryReviewBundle
} from "@koed-labs/mcp-server";
import type { BeamOwnerRequest } from "../beam/product.js";
import {
  evidenceFocusedReviewVersion,
  reviewReferenceProposal,
  storeReferenceProposalWithoutReview
} from "./reference-review.js";

const proposalId = "21fb08c4-5f58-46bc-a91f-811900d699b1";
const evidenceId = "c6d43f63-bc09-44bc-a61c-ad083609aace";
const wrongId = "c40898a9-f464-4780-a8f1-44fd34bb6594";
const config = resolveCuratedMemoryReviewConfig(
  {},
  {
    model: "gpt-6-luna",
    reasoningEffort: "low",
    timeoutMs: 1000,
    maxAttempts: 2
  }
);
const approved = (id: string) => ({
  model: "gpt-6-luna",
  text: JSON.stringify({
    outcome: "accepted",
    operation: "store",
    target_assertion_id: null,
    selected_evidence_ids: [id],
    assertion_text: "Use UTC for project alerts.",
    topic_title: null,
    tags: [],
    sensitivity: "normal",
    confidence: 100,
    expires_at: null,
    reason_category: "new_durable_memory",
    decision_reason: "The User specified the alert timezone."
  })
});

function createOwner(
  options: {
    sensitivity?: CuratedMemoryReviewBundle["proposal"]["sensitivityHint"];
    expiresAt?: string;
    sourceId?: string;
    authorRole?: "agent" | "user";
  } = {}
) {
  let attempt = 0;
  const request = vi.fn<BeamOwnerRequest>((method, _route, body) => {
    if (method === "POST") {
      const bundle: CuratedMemoryReviewBundle = {
        proposal: {
          id: proposalId,
          attemptCount: ++attempt,
          proposedClaim: "Use UTC for project alerts.",
          proposedTopic: null,
          rationale: null,
          tags: [],
          sensitivityHint: options.sensitivity ?? "normal",
          expiresAt: options.expiresAt ?? null,
          operation: "store",
          targetAssertionId: null
        },
        rejectedSourceCount: 0,
        currentAssertions: [],
        evidence: [
          {
            sourceId: options.sourceId ?? evidenceId,
            sourceType: "conversation_item",
            sourceHash: "source-hash",
            text: "Use UTC for project alerts.",
            occurredAt: "2026-01-01T00:00:00Z",
            sessionId: null,
            metadata: options.authorRole
              ? { authorRole: options.authorRole }
              : {}
          }
        ]
      };
      return Promise.resolve({ reviews: [bundle] });
    }
    const accepted = (body as { outcome: string }).outcome === "accepted";
    return Promise.resolve({
      proposal: {
        status: accepted ? "stored" : "skipped",
        assertionId: accepted ? wrongId : null
      }
    });
  });
  return request;
}

describe("Reference Curated Memory review failures", () => {
  it("refuses to write when the hydrated author contradicts the captured turn", async () => {
    const request = createOwner({ authorRole: "agent" });
    await expect(
      storeReferenceProposalWithoutReview({
        request,
        proposalId,
        evidenceId,
        proposerModel: "gpt-6-luna",
        authorRole: "user"
      })
    ).rejects.toThrow("author did not match");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("rejects unsupported Agent-note treatments before requesting a write", async () => {
    const request = createOwner({ authorRole: "agent" });
    await expect(
      storeReferenceProposalWithoutReview({
        request,
        proposalId,
        evidenceId,
        proposerModel: "gpt-6-luna",
        authorRole: "agent"
      })
    ).rejects.toThrow("not supported by the current product write policy");
    expect(request).not.toHaveBeenCalled();
  });
  it("releases an invalid lease and retries before accepting a supported assertion", async () => {
    const request = createOwner();
    const run = vi.fn(async (_prompt, _worker, _timeout, attempt: number) =>
      approved(attempt === 1 ? wrongId : evidenceId)
    );
    const result = await reviewReferenceProposal({
      request,
      proposalId,
      evidenceId,
      config,
      run
    });
    expect(result.result.status).toBe("stored");
    expect(result.invalidResponses).toHaveLength(1);
    expect(
      request.mock.calls
        .filter(([method]) => method === "PATCH")
        .map(([, , body]) => body)
    ).toEqual([
      expect.objectContaining({ outcome: "retry", attempt_count: 1 }),
      expect.objectContaining({
        outcome: "accepted",
        attempt_count: 2,
        selected_evidence_ids: [evidenceId]
      })
    ]);
  });

  it("never writes an assertion when both returned judgments use the wrong source", async () => {
    const request = createOwner();
    const result = await reviewReferenceProposal({
      request,
      proposalId,
      evidenceId,
      config,
      run: () => Promise.resolve(approved(wrongId))
    });
    expect(result.result.status).toBe("skipped");
    expect(result.invalidResponses).toHaveLength(2);
    expect(request.mock.lastCall?.[2]).toMatchObject({
      outcome: "rejected",
      selected_evidence_ids: [],
      worker_result: { terminalFailure: true }
    });
  });
});

describe("Curated Memory benchmark write treatments", () => {
  it("stores an eligible proposal unchanged with its exact revision, sensitivity and expiry", async () => {
    const expiresAt = "2026-06-30T00:00:00Z";
    const request = createOwner({ sensitivity: "sensitive", expiresAt });
    const outcome = await storeReferenceProposalWithoutReview({
      request,
      proposalId,
      evidenceId,
      proposerModel: config.model
    });
    expect(outcome.result).toEqual({ status: "stored", assertionId: wrongId });
    expect(request.mock.lastCall?.[2]).toMatchObject({
      outcome: "accepted",
      operation: "store",
      target_assertion_id: null,
      assertion_text: "Use UTC for project alerts.",
      sensitivity: "sensitive",
      expires_at: expiresAt,
      selected_evidence_ids: [evidenceId],
      evidence_revisions: [
        {
          source_type: "conversation_item",
          source_id: evidenceId,
          source_hash: "source-hash"
        }
      ]
    });
  });

  it("leaves a proposal requiring User review out of Curated Memory", async () => {
    const request = createOwner({ sensitivity: "review_required" });
    const outcome = await storeReferenceProposalWithoutReview({
      request,
      proposalId,
      evidenceId,
      proposerModel: config.model
    });
    expect(outcome.result.status).toBe("skipped");
    expect(request.mock.lastCall?.[2]).toMatchObject({
      outcome: "rejected",
      selected_evidence_ids: []
    });
  });

  it("refuses to write a proposal when its authorized evidence cannot be bound", async () => {
    const request = createOwner({ sourceId: wrongId });
    await expect(
      storeReferenceProposalWithoutReview({
        request,
        proposalId,
        evidenceId,
        proposerModel: config.model
      })
    ).rejects.toThrow("bound User evidence");
    expect(request.mock.calls.map(([method]) => method)).toEqual(["POST"]);
  });

  it("uses the evidence-focused instructions while still enforcing the normal decision contract", async () => {
    const request = createOwner();
    const run = vi.fn(async (_prompt, _worker, _timeout, attempt: number) =>
      approved(attempt === 1 ? wrongId : evidenceId)
    );
    const result = await reviewReferenceProposal({
      request,
      proposalId,
      evidenceId,
      config,
      policy: "evidence-focused",
      run
    });
    expect(result.result.status).toBe("stored");
    expect(result.invalidResponses).toHaveLength(1);
    expect(run.mock.calls[0]?.[0]).toContain(
      "A single User statement can support a dated event"
    );
    expect(request.mock.lastCall?.[2]).toMatchObject({
      reviewer_prompt_version: evidenceFocusedReviewVersion,
      selected_evidence_ids: [evidenceId]
    });
  });
});
