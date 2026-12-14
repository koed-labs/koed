import { Button } from "@koed-labs/ui";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import type {
  LiveRecallSummary,
  RecallActivityDetail
} from "@koed-labs/shared/personal-desktop";
import type { MarkdownPlatformAdapters } from "../markdown/SecureMarkdown.js";

export function RecallActivityCaller({
  question,
  summary,
  adapters
}: {
  adapters: MarkdownPlatformAdapters;
} & (
  | { question: RecallActivityDetail["question"]; summary?: never }
  | { question?: never; summary: LiveRecallSummary }
)) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle"
  );
  const query = question ? question.query : summary.query;
  const queryTruncated = question
    ? question.queryTruncated
    : summary.queryTruncated;
  const callerName = question
    ? question.metadata?.caller?.name
    : summary.callerName;
  const callerVersion = question
    ? question.metadata?.caller?.version
    : summary.callerVersion;
  const sessionId = question ? question.sessionId : summary.sessionId;
  const date = question ? question.recordedAt : summary.acceptedAt;
  const questionLabel = queryTruncated ? "Recorded question" : "Full question";
  const copyQuestion = async () => {
    if (!query) return;
    try {
      await adapters.writeClipboard(query);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };
  return (
    <div className="recall-caller-details">
      <dl
        className="recall-detail-facts recall-caller-facts"
        aria-label="Caller metadata"
      >
        <div>
          <dt>Calling AI Client</dt>
          <dd>
            {callerName ?? "Unknown"}
            {callerVersion && ` · ${callerVersion}`}
          </dd>
        </div>
        <div>
          <dt>Conversation</dt>
          <dd>
            <code>
              {sessionId ?? (question ? "Not recorded" : "Unavailable")}
            </code>
          </dd>
        </div>
        {question && (
          <div>
            <dt>Record</dt>
            <dd>
              <code>{question.id}</code>
            </dd>
          </div>
        )}
        <div>
          <dt>{question ? "Recorded at" : "Accepted at"}</dt>
          <dd>
            <time dateTime={date}>
              {new Date(date).toLocaleString(undefined, {
                dateStyle: "medium",
                timeStyle: "medium"
              })}
            </time>
          </dd>
        </div>
      </dl>
      <section
        className="recall-caller-question"
        aria-labelledby="recall-full-question-title"
      >
        <div className="recall-caller-question-heading">
          <h3 id="recall-full-question-title">{questionLabel}</h3>
          {query && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={
                copyState === "copied"
                  ? "Question copied"
                  : `Copy ${questionLabel.toLowerCase()}`
              }
              onClick={() => {
                void copyQuestion();
              }}
            >
              {copyState === "copied" ? <Check /> : <Copy />}
            </Button>
          )}
        </div>
        {copyState !== "idle" && (
          <p
            role="status"
            className={
              copyState === "copied" ? "sr-only" : "recall-detail-note"
            }
          >
            {copyState === "copied"
              ? "Question copied."
              : "Could not copy this question. Try again."}
          </p>
        )}
        {queryTruncated && (
          <p className="recall-detail-note">
            Only the recorded portion of this question is available.
          </p>
        )}
        <p className="recall-caller-question-text">
          {query || "Question unavailable"}
        </p>
      </section>
    </div>
  );
}
