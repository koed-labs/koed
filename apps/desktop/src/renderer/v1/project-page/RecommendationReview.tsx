import { useEffect, useState } from "react";
import {
  recommendationReviewPolicy as policy,
  type RecommendationResult
} from "@koed-labs/shared/personal-desktop";

const messages = {
  empty: "No new examples need review. No model call is needed.",
  pending: "A review is already in progress.",
  budget: "There isn’t enough of the 30-day allowance left for a review.",
  unknown:
    "A prior review has missing usage or exceeded its reservation. Further reviews are paused until it leaves the 30-day window.",
  oversize: "These examples exceed the review limit. Nothing was sent."
};
type Props = {
  result: Extract<
    RecommendationResult,
    { state: "preview" | "receipt" }
  > | null;
  preview: () => void;
  cancel: () => void;
  confirm: (fence: string, expiresAt: string) => void;
};
export function RecommendationReview({
  result,
  preview,
  cancel,
  confirm
}: Props) {
  const expiry = result?.state === "preview" ? Date.parse(result.expiresAt) : 0;
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!expiry) return;
    setExpired(false);
    const timer = setTimeout(
      () => setExpired(true),
      Math.max(0, expiry - Date.now())
    );
    return () => clearTimeout(timer);
  }, [expiry]);
  if (result?.state !== "preview")
    return (
      <div className="v1-review-entry">
        <p role="status">
          {!result
            ? "Local matching is on. AI review is optional."
            : result.accepted
              ? `Review complete · ${result.tokens?.toLocaleString()} tokens used`
              : result.tokens === null
                ? "Review incomplete. Usage is unknown. Check the allowance before trying again."
                : `Review discarded · ${result.tokens.toLocaleString()} tokens used`}
        </p>
        <button type="button" onClick={preview}>
          Preview AI review
        </button>
      </div>
    );
  const ready = result.reason === "ready" && !expired;
  return (
    <section aria-label="AI review preview" className="v1-suggestion v1-review">
      <h3>Review with Codex</h3>
      {result.reason === "ready" ? (
        expired ? (
          <p role="status">
            This preview expired. Preview again before confirming.
          </p>
        ) : (
          <>
            <p>
              Send {result.requests} redacted examples from this Project to
              OpenAI through Codex using GPT-6 Luna at medium reasoning.
              Examples may still contain personal details.
            </p>
            <p className="v1-suggestion-meta">{result.groups.join(" · ")}</p>
            <p>
              One call · About {result.estimatedInput.toLocaleString()} input
              tokens. Output adds to usage. Koed reserves{" "}
              {policy.reservation.toLocaleString()} tokens. Actual usage can
              exceed this estimate.
            </p>
            <p>Review runs once. Nothing is applied automatically.</p>
          </>
        )
      ) : (
        <p role="status">{messages[result.reason]}</p>
      )}
      <p className="v1-suggestion-meta">
        {result.cached} cached decisions · {result.callsLeft} of{" "}
        {policy.maxCalls} calls and {result.tokensLeft.toLocaleString()} of{" "}
        {policy.tokens.toLocaleString()} tokens available across Projects over
        30 days
      </p>
      <div className="v1-suggestion-actions">
        {ready && (
          <button
            type="button"
            className="v1-review-run"
            onClick={() => confirm(result.fence, result.expiresAt)}
          >
            Send and review once
          </button>
        )}
        <button type="button" onClick={cancel}>
          {ready ? "Cancel" : "Close"}
        </button>
      </div>
    </section>
  );
}
