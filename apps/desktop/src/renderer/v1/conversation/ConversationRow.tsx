import { useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Database, MessageCircle, Pin } from "lucide-react";
import type { PersonalDesktopConversationRecall } from "@koed-labs/shared/personal-desktop";
import { AiClientLogo } from "../../views/personal/AiClientLogo.js";
import type { SidebarConversation } from "../project-sidebar-model.js";
import { recallQuestionPreview } from "../recall-activity-model.js";
import { conversationTime } from "./presentation.js";
import { ConversationRecallStatus } from "./ConversationRecall.js";
import { ConversationSummaryCard } from "./ConversationSummaryCard.js";
import type { ConversationSummaryCards } from "./use-conversation-summary.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const CLIENTS = [
  ["codex", "Codex"],
  ["claude", "Claude Code"],
  ["pi", "Pi"],
  ["antigravity", "Antigravity"],
  [null, "Unknown client"]
] as const;

function ProjectTime({
  value,
  now,
  showTime = false
}: {
  value: string;
  now: number;
  showTime?: boolean;
}) {
  const date = new Date(value);
  const sameDay = date.toDateString() === new Date(now).toDateString();
  return (
    <time
      className="v1-project-page-meta"
      dateTime={value}
      title={conversationTime(value, true)}
    >
      {sameDay
        ? conversationTime(value)
        : date.toLocaleString(undefined, {
            month: "short",
            day: "numeric",
            ...(showTime && { hour: "numeric", minute: "2-digit" })
          })}
    </time>
  );
}

function ConversationQuestions({
  questions,
  now,
  onOpen
}: {
  questions: PersonalDesktopConversationRecall["memoryQuestions"];
  now: number;
  onOpen: (questionId: string, opener: HTMLElement) => void;
}) {
  if (questions.length === 0) return null;
  if (questions.length === 1) {
    const question = questions[0]!;
    return (
      <button
        type="button"
        className="v1-project-question-trigger"
        title={recallQuestionPreview(question.text)}
        aria-label={`Memory Question: ${recallQuestionPreview(question.text)}`}
        onClick={(event) => onOpen(question.id, event.currentTarget)}
      >
        <Database aria-hidden="true" /> Memory Question
      </button>
    );
  }
  return (
    <details className="v1-project-questions">
      <summary className="v1-project-question-trigger">
        <Database aria-hidden="true" />
        {questions.length >= 10
          ? "Recent Memory Questions"
          : `${questions.length} Memory Questions`}
        <ChevronDown aria-hidden="true" />
      </summary>
      <ul>
        {questions.map((question) => (
          <li key={question.id}>
            <button
              type="button"
              onClick={(event) => onOpen(question.id, event.currentTarget)}
            >
              <ProjectTime value={question.createdAt} now={now} showTime />
              {recallQuestionPreview(question.text)}
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ConversationRow({
  row,
  recall,
  indexAvailable,
  pinned,
  defaultExpanded,
  quickRead,
  alwaysExpanded = false,
  active,
  summaryCards,
  now,
  onOpen,
  onOpenQuestion,
  actions
}: {
  row: Pick<SidebarConversation, "title" | "latestAt" | "sessionId" | "client">;
  recall: PersonalDesktopConversationRecall | undefined;
  indexAvailable?: boolean;
  pinned: boolean;
  defaultExpanded: boolean;
  quickRead?: boolean;
  alwaysExpanded?: boolean;
  active: boolean;
  summaryCards: ConversationSummaryCards | null | undefined;
  now: number;
  onOpen: () => void;
  onOpenQuestion:
    | ((questionId: string, opener: HTMLElement) => void)
    | undefined;
  actions?: ReactNode;
}) {
  const questions =
    recall?.memoryQuestions.length && onOpenQuestion ? (
      <ConversationQuestions
        questions={recall.memoryQuestions}
        now={now}
        onOpen={onOpenQuestion}
      />
    ) : null;
  const titleButton = useRef<HTMLButtonElement>(null);
  const bodyId = useId();
  const [open, setExpanded] = useState(defaultExpanded);
  const expanded = alwaysExpanded || open;
  const clientLabel = CLIENTS.find(([client]) => client === row.client)?.[1];
  const summarySessionId = summaryCards?.resources.conversation
    ? row.sessionId
    : undefined;
  return (
    <li className="v1-project-conversation">
      <div className="v1-project-conversation-head">
        {summarySessionId && !alwaysExpanded && (
          <button
            type="button"
            className="v1-project-row-disclosure"
            aria-label={`Summary for ${row.title}`}
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((open) => !open)}
          >
            <ChevronDown aria-hidden="true" />
          </button>
        )}
        <span
          className="v1-project-client-mark"
          title={clientLabel}
          role="img"
          aria-label={clientLabel}
        >
          {row.client ? (
            <AiClientLogo id={row.client} />
          ) : (
            <MessageCircle aria-hidden="true" />
          )}
        </span>
        {pinned && (
          <Pin
            className="v1-nav-pin-mark v1-project-conversation-pin"
            role="img"
            aria-label="Pinned"
          />
        )}
        <div className="v1-project-conversation-title">
          <h3>
            <button ref={titleButton} type="button" onClick={onOpen}>
              {row.title}
            </button>
          </h3>
          {actions && (
            <div className="v1-project-conversation-actions">{actions}</div>
          )}
        </div>
        {row.latestAt && <ProjectTime value={row.latestAt} now={now} />}
        <ConversationRecallStatus
          recall={recall}
          indexAvailable={indexAvailable}
        />
      </div>
      {summaryCards && summarySessionId && (
        <div
          id={bodyId}
          hidden={!expanded}
          className="v1-project-conversation-body"
        >
          {expanded && (
            <ConversationSummaryCard
              cards={summaryCards}
              returnFocus={titleButton}
              sessionId={summarySessionId}
              visible={active}
              autoRefresh={Date.parse(row.latestAt) >= now - DAY_MS}
              variant={quickRead ? "quick-read" : "row"}
              questions={quickRead ? questions : null}
            />
          )}
        </div>
      )}
      {!(quickRead && summarySessionId) && questions}
    </li>
  );
}
