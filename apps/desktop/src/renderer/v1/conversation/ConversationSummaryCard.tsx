import { Button, Tooltip, TooltipPopup, TooltipTrigger } from "@koed-labs/ui";
import { RefreshCw, Settings, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  useConversationSummary,
  type ConversationSummaryCards
} from "./use-conversation-summary.js";
import "./conversation-summary.css";

function summaryLines(text: string, sourceIds: ReadonlySet<string>) {
  return text
    .split(/\r?\n/u)
    .map((line) =>
      line
        .replace(/\([^()\n]+\)|\[[^\]\n]+\]/gu, (candidate) =>
          candidate
            .slice(1, -1)
            .trim()
            .split(/[,\s]+/u)
            .every((id) => sourceIds.has(id.toLowerCase()))
            ? ""
            : candidate
        )
        .trim()
        .replace(/^(?:[-*•]|\d+[.)])\s+/u, "")
        .replace(/\s+([.,;!?])/gu, "$1")
        .trim()
    )
    .filter(Boolean);
}

const errors = {
  unavailable: "Could not refresh the summary.",
  no_evidence: "Waiting for eligible evidence.",
  client_unavailable: "The Memory Model is unavailable.",
  busy: "The Memory Model is busy. Try again shortly.",
  cancelled: "Summary refresh was cancelled.",
  timed_out: "Summary refresh timed out."
};

export function ConversationSummaryCard({
  cards,
  sessionId,
  projectId,
  visible = true,
  autoRefresh = true,
  onCancel,
  variant = "conversation"
}: {
  cards: ConversationSummaryCards;
  visible?: boolean;
  autoRefresh?: boolean;
  onCancel?: () => void;
} & (
  | {
      sessionId: string;
      projectId?: never;
      variant?: "conversation" | "row" | "popover";
    }
  | { sessionId?: never; projectId: string; variant: "project" }
)) {
  const project = variant === "project";
  const section = useRef<HTMLElement>(null);
  const observe =
    variant === "row" &&
    cards.observeRows &&
    typeof IntersectionObserver !== "undefined";
  const [inViewport, setInViewport] = useState(false);
  useEffect(() => {
    if (!observe || !section.current) return;
    const observer = new IntersectionObserver(([entry]) =>
      setInViewport(Boolean(entry?.isIntersecting))
    );
    observer.observe(section.current);
    return () => observer.disconnect();
  }, [observe]);
  const checking = visible && (!observe || inViewport);
  const { data, pending, problem, refresh } = useConversationSummary(
    cards,
    project ? "project" : "conversation",
    projectId ?? sessionId ?? "",
    checking,
    autoRefresh
  );
  const summary = data?.summary;
  const overview = project ? summary?.overview?.text : undefined;
  const sourceIds = new Set(summary?.sources.map(({ id }) => id.toLowerCase()));
  const captured = summary
    ? summaryLines(summary.captured, sourceIds).slice(0, 2)
    : [];
  const inferred = summary?.inferred
    ? summaryLines(summary.inferred, sourceIds).slice(0, 2 - captured.length)
    : [];
  const Heading = variant === "row" ? "h4" : "h2";
  const popover = variant === "popover";
  const action = summary ? "Refresh summary" : "Generate summary";
  const canRefresh = Boolean(
    !pending && (data?.hasNewEvidence || data?.hasModelChanged)
  );
  const upToDate = Boolean(
    checking &&
    summary &&
    !pending &&
    !data?.hasNewEvidence &&
    !data?.hasModelChanged
  );
  const refreshButton = (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className="v1-summary-action"
      aria-label={action}
      disabled={!canRefresh}
      title={
        canRefresh
          ? data?.hasModelChanged && !data.hasNewEvidence
            ? "Refresh with the current Memory Model"
            : action
          : undefined
      }
      onClick={() => void refresh()}
    >
      <RefreshCw aria-hidden="true" />
    </Button>
  );
  const notice = pending
    ? "Preparing summary…"
    : problem
      ? errors[problem]
      : data === null
        ? "Summary unavailable."
        : data === undefined
          ? "Checking for a summary…"
          : !summary
            ? data.hasNewEvidence
              ? "A summary hasn’t been generated yet."
              : "Waiting for eligible evidence."
            : null;
  const newItems = data?.newEvidenceCount ?? 0;
  const freshness =
    newItems === 0
      ? data?.hasModelChanged
        ? "Memory Model changed"
        : "Up to date"
      : `${newItems} ${newItems === 1 ? "item" : "items"} since summary`;
  return (
    <section
      ref={section}
      aria-label={project ? "Project summary" : "Summary"}
      aria-busy={pending || undefined}
      className={`v1-conversation-summary is-${variant}`}
    >
      <div className="v1-conversation-summary-heading">
        <div className="v1-summary-title">
          <Heading>Summary</Heading>
          {pending && onCancel ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="v1-summary-action"
              title="Cancel summary"
              aria-label="Cancel summary"
              onClick={onCancel}
            >
              <X aria-hidden="true" />
            </Button>
          ) : upToDate && popover ? (
            <span
              className="v1-summary-refresh-tooltip"
              tabIndex={0}
              title="Summary is up to date"
              aria-label="Summary is up to date"
            >
              {refreshButton}
            </span>
          ) : upToDate ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="v1-summary-refresh-tooltip" tabIndex={0} />
                }
              >
                {refreshButton}
              </TooltipTrigger>
              <TooltipPopup role="tooltip">Summary is up to date</TooltipPopup>
            </Tooltip>
          ) : (
            refreshButton
          )}
        </div>
        <p className="v1-summary-status">{notice ?? freshness}</p>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="v1-summary-action"
          aria-label="Summary settings"
          title="Summary settings"
          onClick={(event) => cards.onOpenSettings(event.currentTarget)}
        >
          <Settings aria-hidden="true" />
        </Button>
      </div>
      {project && summary?.empty && (
        <p className="v1-summary-overview">
          No supported overview or recent priorities.
        </p>
      )}
      {overview && <p className="v1-summary-overview">{overview}</p>}
      {captured.length + inferred.length > 0 && (
        <>
          {project && (
            <h3 className="v1-summary-priorities-heading">Recent priorities</h3>
          )}
          <ul className="v1-conversation-summary-bullets">
            {captured.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
            {inferred.map((line, index) => (
              <li key={index + captured.length}>
                <strong>Inferred</strong> · {line}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
