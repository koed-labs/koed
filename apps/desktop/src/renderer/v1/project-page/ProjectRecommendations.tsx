import { useEffect, useRef, useState } from "react";
import { RecommendationReview } from "./RecommendationReview.js";
import { Bookmark, ChevronDown, ChevronRight, RotateCcw } from "lucide-react";
import type {
  PersonalDesktopApi,
  RecommendationCard,
  RecommendationInput,
  RecommendationResult
} from "@koed-labs/shared/personal-desktop";
import type { SidebarConversation } from "../project-sidebar-model.js";
import "./project-recommendations.css";

type Props = {
  load: NonNullable<PersonalDesktopApi["recommendations"]>;
  scopeKey: string;
  revision?: string | number;
  projectId: string;
  conversations: SidebarConversation[];
  open: (row: SidebarConversation) => void;
};
const date = (at: string) =>
  new Date(at).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric"
  });
const messages = {
  pending: "Run the local scan again to include recent changes.",
  partial: "The local scan is incomplete. Check coverage before trying again.",
  paused: "Discovery is paused. Resume the local scan to see suggestions.",
  stale: "These suggestions have changed. Refresh to review them.",
  error: "Suggestions are unavailable. Try refreshing."
} as const;

export function ProjectRecommendations({
  load,
  scopeKey,
  revision,
  projectId,
  conversations,
  open
}: Props) {
  const [feed, setFeed] = useState<RecommendationResult | null>(null);
  const [review, setReview] = useState<Extract<
    RecommendationResult,
    { state: "preview" | "receipt" }
  > | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [evidence, setEvidence] = useState<Extract<
    RecommendationResult,
    { state: "evidence" }
  > | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<false | "review" | true>(false);
  const sequence = useRef(0);
  // A Project refresh invalidates the old evidence. Preserve the disclosure
  // state, without reading any cards for a collapsed section.
  const showing = useRef(false);
  useEffect(() => {
    const ticket = ++sequence.current;
    const reading = showing.current;
    setReview(null);
    setReviewing(false);
    setEvidence(null);
    setBusy(reading);
    setError(false);
    if (reading)
      setFeed(
        (previous) =>
          previous && {
            state: "available",
            ownerUserId: previous.ownerUserId,
            projectId
          }
      );
    void load(scopeKey, {
      action: reading ? "feed" : "status",
      projectId
    }).then(
      (result) => {
        if (ticket !== sequence.current) return;
        setBusy(false);
        if (
          result.projectId !== projectId ||
          result.state === "evidence" ||
          (!reading &&
            result.state !== "available" &&
            result.state !== "paused")
        )
          setFeed(null);
        else setFeed(result);
      },
      () => {
        if (ticket !== sequence.current) return;
        setBusy(false);
        if (reading) setError(true);
        else setFeed(null);
      }
    );
    return () => {
      sequence.current++;
    };
  }, [scopeKey, projectId, load, revision]);
  if (!feed || feed.projectId !== projectId || feed.state === "off")
    return null;
  async function request(input: RecommendationInput) {
    const ticket = ++sequence.current;
    setEvidence(null);
    setReview(null);
    setReviewing(input.action === "review");
    setError(false);
    setBusy(true);
    try {
      const r = await load(scopeKey, input);
      if (sequence.current !== ticket) return;
      if (r.projectId !== projectId || r.ownerUserId !== ownerUserId)
        throw new Error("Invalid scope");
      if (r.state === "preview" || r.state === "receipt") {
        setReview(r);
        if (r.state === "receipt") {
          const latest = await load(scopeKey, { projectId, action: "feed" });
          if (sequence.current !== ticket) return;
          if (
            latest.projectId !== projectId ||
            latest.ownerUserId !== ownerUserId
          )
            throw new Error("Invalid scope");
          setFeed(latest);
        }
      } else if (r.state === "evidence") {
        if (
          input.action !== "evidence" ||
          input.id !== r.id ||
          input.version !== r.version
        )
          throw new Error("Stale evidence");
        setEvidence(r);
      } else setFeed(r);
    } catch {
      if (sequence.current === ticket)
        setError(input.action === "review" ? "review" : true);
    } finally {
      if (sequence.current === ticket) {
        setBusy(false);
        setReviewing(false);
      }
    }
  }
  const ownerUserId = feed.ownerUserId;
  const refresh = () => void request({ action: "feed", projectId });
  function toggle() {
    if (expanded) {
      sequence.current++;
      setBusy(false);
      setReview(null);
      setReviewing(false);
      setEvidence(null);
      setFeed({
        state: "available",
        projectId,
        ownerUserId
      });
    } else refresh();
    showing.current = !expanded;
    setExpanded(!expanded);
  }
  function decide(
    card: RecommendationCard,
    decision: RecommendationCard["decision"]
  ) {
    void request({
      action: "feedback",
      id: card.id,
      version: card.version,
      decision,
      projectId,
      requestId: crypto.randomUUID()
    });
  }
  const cards = !error && feed.state === "ready" ? feed.cards : [];
  const visible = cards.filter((c) => c.decision !== "hidden");
  const dismissed = cards.filter((c) => c.decision === "hidden");
  const message =
    error === "review"
      ? "Review unavailable or expired. Refresh and check the allowance before trying again."
      : error
        ? messages.error
        : feed.state in messages
          ? messages[feed.state as keyof typeof messages]
          : null;
  return (
    <section aria-label="Project suggestions" className="v1-suggestions">
      <div className="v1-suggestions-heading">
        <h2>
          <button type="button" onClick={toggle} aria-expanded={expanded}>
            {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            Suggestions
          </button>
        </h2>
        {expanded && (
          <button type="button" disabled={busy} onClick={refresh}>
            <RotateCcw size={13} /> Refresh
          </button>
        )}
      </div>
      {expanded && (
        <div aria-busy={busy} className="v1-suggestions-content">
          <p role="status">
            {busy
              ? reviewing
                ? "Reviewing with Codex…"
                : "Checking suggestions…"
              : (message ?? "Last 90 days in this Project")}
          </p>
          {!busy && !message && feed.state === "ready" && (
            <RecommendationReview
              result={review}
              preview={() =>
                void request({ action: "previewReview", projectId })
              }
              cancel={() => setReview(null)}
              confirm={(fence, expiresAt) =>
                void request({ action: "review", projectId, fence, expiresAt })
              }
            />
          )}
          {!busy && !message && feed.state === "ready" && !visible.length && (
            <p>
              {dismissed.length
                ? "All suggestions are hidden."
                : "No repeated choices qualified."}
            </p>
          )}
          {visible.map((card) => (
            <article className="v1-suggestion" key={card.id}>
              <h3>
                {card.title}
                {card.reviewed && <span>Reviewed with Codex</span>}
                {card.decision === "saved" && (
                  <span>
                    <Bookmark size={13} /> Saved
                  </span>
                )}
              </h3>
              <p>{card.proposal}</p>
              <p className="v1-suggestion-meta">
                {card.conversations} Conversations over {card.dates} days · Last
                seen {date(card.latest)}
              </p>
              <div className="v1-suggestion-actions">
                <button
                  type="button"
                  disabled={busy}
                  aria-expanded={evidence?.id === card.id}
                  onClick={() =>
                    evidence?.id === card.id
                      ? setEvidence(null)
                      : void request({
                          action: "evidence",
                          id: card.id,
                          version: card.version,
                          projectId
                        })
                  }
                >
                  {evidence?.id === card.id ? "Hide evidence" : "Show evidence"}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    decide(card, card.decision === "saved" ? "new" : "saved")
                  }
                >
                  {card.decision === "saved" ? "Unsave" : "Save for later"}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => decide(card, "hidden")}
                >
                  Hide
                </button>
              </div>
              {evidence?.id === card.id &&
                evidence.version === card.version && (
                  <ul aria-label="Supporting Conversations">
                    {evidence.examples.map(({ sessionId, at }) => {
                      const row = conversations.find(
                        (c) =>
                          c.sessionId === sessionId ||
                          c.sourceSessionIds?.includes(sessionId)
                      );
                      return (
                        <li key={sessionId}>
                          <time dateTime={at}>{date(at)}</time>
                          {row ? (
                            <button type="button" onClick={() => open(row)}>
                              {row.title || "Open Conversation"}
                            </button>
                          ) : (
                            <span>Conversation unavailable in this view</span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
            </article>
          ))}
          {dismissed.length > 0 && (
            <div className="v1-suggestion-hidden">
              <button
                type="button"
                aria-expanded={hidden}
                onClick={() => setHidden(!hidden)}
              >
                {hidden ? "Close hidden suggestions" : "Hidden suggestions"} (
                {dismissed.length})
              </button>
              {hidden &&
                dismissed.map((card) => (
                  <div key={card.id}>
                    {card.title}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => decide(card, "new")}
                    >
                      Restore
                    </button>
                  </div>
                ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
