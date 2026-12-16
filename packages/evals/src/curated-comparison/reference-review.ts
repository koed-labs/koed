import { z } from "zod";
import {
  buildCuratedMemoryReviewPrompt,
  reviewCuratedMemoryProposal,
  type CuratedMemoryReviewBundle
} from "@koed-labs/mcp-server";
import type { BeamOwnerRequest } from "../beam/product.js";

type ReviewConfig = Parameters<typeof reviewCuratedMemoryProposal>[1];
type RunReview = NonNullable<Parameters<typeof reviewCuratedMemoryProposal>[2]>;
type ReviewResult = Awaited<ReturnType<RunReview>>;

const submittedSchema = z.object({
  proposal: z.object({
    status: z.string(),
    assertionId: z.uuid().nullable().optional()
  })
});

type ProposalSource = {
  request: BeamOwnerRequest;
  proposalId: string;
  evidenceId: string;
};

export const evidenceFocusedReviewVersion = "benchmark-evidence-review-v1";
export const proposalOnlyVersion = "benchmark-proposal-only-v1";

export function buildEvidenceFocusedReviewPrompt(
  bundle: CuratedMemoryReviewBundle
) {
  return [
    "Verify one proposed Curated Memory using only the supplied evidence.",
    "The proposing Agent selected information that may matter later. Check its support rather than making another usefulness decision.",
    "A single User statement can support a dated event or a scoped fact. Do not infer that it repeats or is still current.",
    "Keep the parts the User states or confirms. Correct unsupported wording. Reject only when nothing remains supported or review policy requires it.",
    "If the User explicitly changes a fact about the same subject and scope, supersede the old current assertion. When the evidence gives both values, describe their dated transition. Preserve separate facts when the scope or period differs and neither corrects the other.",
    buildCuratedMemoryReviewPrompt(bundle)
  ].join("\n");
}

async function claimReferenceProposal(
  { request, proposalId, evidenceId }: ProposalSource,
  attempt: number,
  leaseSeconds: number
) {
  const { reviews } = z
    .object({ reviews: z.array(z.unknown()).length(1) })
    .parse(
      await request("POST", "/v1/memory/curated/proposals/claim-pending", {
        proposal_id: proposalId,
        limit: 1,
        lease_seconds: leaseSeconds
      })
    );
  const bundle = reviews[0] as CuratedMemoryReviewBundle;
  if (
    bundle.proposal.id !== proposalId ||
    bundle.proposal.attemptCount !== attempt
  )
    throw new Error("Curated Memory review lease did not match this attempt");
  if (
    bundle.rejectedSourceCount !== 0 ||
    bundle.evidence.length !== 1 ||
    bundle.evidence[0]?.sourceId !== evidenceId
  )
    throw new Error(
      "Curated Memory review did not hydrate its bound User evidence"
    );
  return {
    bundle,
    binding: {
      attempt_count: attempt,
      evidence_revisions: bundle.evidence.map((e) => ({
        source_type: e.sourceType,
        source_id: e.sourceId,
        source_hash: e.sourceHash
      })),
      candidate_assertion_ids: bundle.currentAssertions.map(
        (c) => c.assertionId
      )
    }
  };
}

/** Model-free benchmark treatment; still goes through the real write policy. */
export async function storeReferenceProposalWithoutReview(
  input: ProposalSource & {
    proposerModel: string;
    authorRole?: "user" | "agent";
  }
) {
  if (input.authorRole === "agent")
    throw new Error(
      "Attributed Agent notes are not supported by the current product write policy"
    );
  const { bundle, binding } = await claimReferenceProposal(input, 1, 180);
  const { proposal } = bundle;
  if (proposal.operation !== "store" || proposal.targetAssertionId !== null)
    throw new Error(
      "Proposal-only replay cannot infer edits to existing assertions"
    );
  if (bundle.evidence[0]?.sourceType !== "conversation_item")
    throw new Error("Proposal-only replay needs a captured Conversation Item");
  if (bundle.evidence[0]?.metadata?.authorRole === "agent")
    throw new Error("Captured evidence author did not match the proposed turn");
  if (
    input.authorRole &&
    bundle.evidence[0]?.metadata?.authorRole !== input.authorRole
  )
    throw new Error("Captured evidence author did not match the proposed turn");
  const route = `/v1/memory/curated/proposals/${input.proposalId}/review`;
  const requiresUserReview = proposal.sensitivityHint === "review_required";
  const result = submittedSchema.parse(
    await input.request("PATCH", route, {
      ...binding,
      worker_result: {
        benchmarkTreatment: proposalOnlyVersion,
        modelReview: false
      },
      ...(requiresUserReview
        ? {
            outcome: "rejected",
            selected_evidence_ids: [],
            decision_reason: "The proposal requires explicit User review."
          }
        : {
            outcome: "accepted",
            operation: "store",
            target_assertion_id: null,
            selected_evidence_ids: [input.evidenceId],
            assertion_text: proposal.proposedClaim,
            topic_title: proposal.proposedTopic,
            tags: proposal.tags,
            sensitivity: proposal.sensitivityHint ?? "normal",
            expires_at: proposal.expiresAt,
            decision_reason:
              "The benchmark stored the eligible proposal without model review.",
            reviewer_model: input.proposerModel,
            reviewer_prompt_version: proposalOnlyVersion
          })
    })
  ).proposal;
  if (
    requiresUserReview
      ? result.status !== "skipped"
      : (result.status !== "stored" &&
          !(input.authorRole && result.status === "merged")) ||
        !result.assertionId
  )
    throw new Error("Unexpected proposal-only write outcome");
  return {
    result,
    review: null,
    invalidResponses: [],
    treatment: proposalOnlyVersion
  };
}

export async function reviewReferenceProposal(
  input: ProposalSource & {
    config: ReviewConfig;
    policy?: "evidence-focused";
    run: (
      ...args: [...Parameters<RunReview>, attempt: number]
    ) => Promise<ReviewResult>;
  }
) {
  const { request, proposalId, config } = input;
  const route = `/v1/memory/curated/proposals/${proposalId}/review`;
  const promptVersion =
    input.policy === "evidence-focused"
      ? evidenceFocusedReviewVersion
      : "curated-memory-local-review-v1";
  const invalidResponses: { attempt: number; message: string }[] = [];
  for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
    const { bundle, binding } = await claimReferenceProposal(
      input,
      attempt,
      Math.min(3600, Math.ceil(config.timeoutMs / 1000) + 60)
    );
    let review: Awaited<ReturnType<typeof reviewCuratedMemoryProposal>>;
    let responseReturned = false;
    try {
      review = await reviewCuratedMemoryProposal(
        bundle,
        config,
        async (prompt, worker, timeout) => {
          const result = await input.run(
            input.policy === "evidence-focused"
              ? buildEvidenceFocusedReviewPrompt(bundle)
              : prompt,
            worker,
            timeout,
            attempt
          );
          responseReturned = true;
          return result;
        }
      );
    } catch (error) {
      // Keep infrastructure errors separate from successfully returned, unusable judgments.
      if (!responseReturned) throw error;
      const message =
        error instanceof Error
          ? error.message.slice(0, 512)
          : "Invalid review response";
      invalidResponses.push({ attempt, message });
      if (attempt < config.maxAttempts) {
        await request("PATCH", route, {
          outcome: "retry",
          attempt_count: attempt,
          error_message: message
        });
        continue;
      }
      const submitted = submittedSchema.parse(
        await request("PATCH", route, {
          outcome: "rejected",
          ...binding,
          selected_evidence_ids: [],
          decision_reason: message,
          worker_result: {
            terminalFailure: true,
            promptVersion
          }
        })
      );
      return { review: null, result: submitted.proposal, invalidResponses };
    }
    const decision = review.decision;
    const submitted = submittedSchema.parse(
      await request("PATCH", route, {
        outcome: decision.outcome,
        ...binding,
        decision_reason: decision.decision_reason,
        selected_evidence_ids:
          decision.outcome === "accepted" ? decision.selected_evidence_ids : [],
        ...(decision.outcome === "accepted" && {
          operation: decision.operation,
          target_assertion_id: decision.target_assertion_id,
          assertion_text: decision.assertion_text,
          topic_title: decision.topic_title,
          tags: decision.tags,
          sensitivity: decision.sensitivity,
          confidence: decision.confidence,
          expires_at: decision.expires_at,
          reviewer_model: review.model,
          reviewer_prompt_version: promptVersion
        })
      })
    );
    return { review, result: submitted.proposal, invalidResponses };
  }
  throw new Error("Curated Memory review had no permitted attempts");
}
