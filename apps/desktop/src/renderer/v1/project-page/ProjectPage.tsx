import { useEffect, useId, useMemo, useState, type CSSProperties } from "react";
import { Button } from "@koed-labs/ui";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Database,
  MessageCircle,
  Settings
} from "lucide-react";
import type {
  PersonalDesktopApi,
  PersonalDesktopConversationRecall
} from "@koed-labs/shared/personal-desktop";
import type { DesktopProject } from "../../../project-memory-ui.js";
import { previewText } from "../../floating-kin/preview-text.js";
import { AiClientLogo } from "../../views/personal/AiClientLogo.js";
import { conversationTime } from "../conversation/presentation.js";
import type { ConversationSourceTarget } from "../conversation/conversation-recall.js";
import { Pixelkin } from "../pixelkin/Pixelkin.js";
import { projectKinLook } from "../pixelkin/agent-kin.js";
import { EvidenceCoin } from "../project-management/ProjectCoins.js";
import type {
  SidebarConversation,
  SidebarProject
} from "../project-sidebar-model.js";
import { recallQuestionPreview } from "../recall-activity-model.js";
import { ProjectAnchorMap } from "./ProjectAnchorMap.js";
import "./project-page.css";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EXPANDED = 3;
const PAGE_SIZE = 25;
const CLIENTS = [
  ["codex", "Codex"],
  ["claude", "Claude Code"],
  ["pi", "Pi"],
  [null, "Unknown client"]
] as const;

type ProjectPageProps = {
  project: DesktopProject;
  group: SidebarProject;
  api: PersonalDesktopApi | null;
  active?: boolean;
  revision: number | string;
  onOpenConversation: (
    row: SidebarConversation,
    target?: ConversationSourceTarget
  ) => void;
  onOpenQuestion: (questionId: string, opener: HTMLElement) => void;
  onProjectSettings?: ((opener: HTMLElement) => void) | undefined;
};

type RecallResult = Awaited<
  ReturnType<NonNullable<PersonalDesktopApi["loadConversationRecall"]>>
>;

function recallStatus(recall: PersonalDesktopConversationRecall) {
  if (recall.latestSearchableAt === null)
    return { label: "No Recall evidence yet", tone: "none" };
  if (recall.searchableCaptureCount < recall.captureCount)
    return { label: "Partly searchable", tone: "partial" };
  return { label: "Searchable", tone: "ready" };
}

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
  onOpen: ProjectPageProps["onOpenQuestion"];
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

function ConversationMoments({
  recall,
  now,
  onOpen
}: {
  recall: PersonalDesktopConversationRecall;
  now: number;
  onOpen: (target: ConversationSourceTarget) => void;
}) {
  const { latestCapture, latestSearchableAt } = recall;
  const memoryEvent = recall.memoryEvents[0];
  const lcmSummary = recall.lcmSummaries[0];
  const searchableText = [memoryEvent, lcmSummary].find(
    (item) =>
      item?.searchable &&
      latestSearchableAt &&
      Date.parse(item.timestamp) === Date.parse(latestSearchableAt)
  )?.text;
  const captureCopy = latestCapture ? previewText(latestCapture.text) : "";
  const searchableCopy = searchableText ? previewText(searchableText) : "";
  const distinctCopy = searchableCopy !== captureCopy ? searchableCopy : "";
  const separateSearchable =
    latestSearchableAt &&
    (!latestCapture ||
      Date.parse(latestCapture.timestamp) !== Date.parse(latestSearchableAt) ||
      distinctCopy);

  return (
    <>
      <dl className="v1-project-moments">
        {latestCapture && (
          <div>
            <dt>
              Latest capture{" "}
              <ProjectTime value={latestCapture.timestamp} now={now} showTime />
            </dt>
            <dd>
              <button
                type="button"
                onClick={() =>
                  onOpen({ kind: "transcript", id: latestCapture.id })
                }
              >
                <span className="v1-project-moment-copy">
                  {captureCopy || "Open captured message"}
                </span>
                <ArrowUpRight aria-hidden="true" />
              </button>
            </dd>
          </div>
        )}
        {latestSearchableAt && separateSearchable && (
          <div className="v1-project-searchable-moment">
            <dt>
              Latest searchable{" "}
              <ProjectTime value={latestSearchableAt} now={now} showTime />
            </dt>
            <dd className="v1-project-moment-copy">{distinctCopy}</dd>
          </div>
        )}
      </dl>
      {!latestCapture && !latestSearchableAt && !memoryEvent && !lcmSummary && (
        <p className="v1-project-page-muted">No captured messages yet.</p>
      )}
      {(memoryEvent || lcmSummary) && (
        <div className="v1-project-evidence-links">
          {memoryEvent && (
            <button
              type="button"
              onClick={() =>
                onOpen({ kind: "memory-event", id: memoryEvent.id })
              }
            >
              <EvidenceCoin kind="memory-event" /> Memory Event
            </button>
          )}
          {lcmSummary && (
            <button
              type="button"
              onClick={() => onOpen({ kind: "lcm-summary", id: lcmSummary.id })}
            >
              <EvidenceCoin kind="lcm-summary" /> LCM Summary
            </button>
          )}
        </div>
      )}
    </>
  );
}

function ProjectConversation({
  row,
  recall,
  activityLoading,
  indexAvailable,
  defaultExpanded,
  now,
  onOpen,
  onOpenQuestion
}: {
  row: SidebarConversation;
  recall: PersonalDesktopConversationRecall | undefined;
  activityLoading: boolean;
  indexAvailable: boolean;
  defaultExpanded: boolean;
  now: number;
  onOpen: ProjectPageProps["onOpenConversation"];
  onOpenQuestion: ProjectPageProps["onOpenQuestion"];
}) {
  const bodyId = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const status = recall && indexAvailable ? recallStatus(recall) : null;
  const clientLabel = CLIENTS.find(([client]) => client === row.client)?.[1];
  return (
    <li className="v1-project-conversation">
      <div className="v1-project-conversation-head">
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
        <h3>
          <button type="button" onClick={() => onOpen(row)}>
            {row.title}
          </button>
        </h3>
        {status && (
          <span className="v1-project-recall-status" data-tone={status.tone}>
            {status.label}
          </span>
        )}
        {row.latestAt && <ProjectTime value={row.latestAt} now={now} />}
        {row.sessionId && (
          <button
            type="button"
            className="v1-project-row-disclosure"
            aria-label={`Recent activity for ${row.title}`}
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((open) => !open)}
          >
            <ChevronDown aria-hidden="true" />
          </button>
        )}
      </div>
      <div
        id={bodyId}
        hidden={!expanded}
        className="v1-project-conversation-body"
      >
        {recall ? (
          <ConversationMoments
            recall={recall}
            now={now}
            onOpen={(target) => onOpen(row, target)}
          />
        ) : (
          row.sessionId && (
            <p className="v1-project-page-muted">
              {activityLoading
                ? "Loading recent activity…"
                : "Recent activity is unavailable."}
            </p>
          )
        )}
      </div>
      {recall && (
        <ConversationQuestions
          questions={recall.memoryQuestions}
          now={now}
          onOpen={onOpenQuestion}
        />
      )}
    </li>
  );
}

export function ProjectPage({
  project,
  group,
  api,
  active = true,
  revision,
  onOpenConversation,
  onOpenQuestion,
  onProjectSettings
}: ProjectPageProps) {
  const conversationsId = useId();
  const [page, setPage] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [response, setResponse] = useState<{
    requestKey: string;
    result: RecallResult | null;
  } | null>(null);
  const [retry, setRetry] = useState(0);
  const rows = group.conversations;
  const activeRows = rows.filter(
    (row) => Date.parse(row.latestAt) >= now - DAY_MS
  );
  const clientCounts = CLIENTS.map(([client, label]) => ({
    client,
    label,
    count: activeRows.filter((row) => row.client === client).length
  })).filter(({ count }) => count > 0);
  const firstRows = rows
    .filter((row) => row.sessionId)
    .slice(0, DEFAULT_EXPANDED);
  const latestPage = Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1);
  const visiblePage = Math.min(page, latestPage);
  const visibleRows = rows.slice(
    visiblePage * PAGE_SIZE,
    (visiblePage + 1) * PAGE_SIZE
  );
  const requestedIds = [
    ...new Set(
      [...visibleRows, ...firstRows].flatMap(({ sessionId }) =>
        sessionId ? [sessionId] : []
      )
    )
  ]
    .sort()
    .join(",");
  const loadRecall = api?.loadConversationRecall;
  const requestKey = `${retry}:${requestedIds}`;
  const state = response?.result ?? null;
  const activityLoading = Boolean(
    loadRecall && requestedIds && response?.requestKey !== requestKey
  );
  const error = Boolean(
    loadRecall && response?.requestKey === requestKey && !state
  );

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [active]);

  useEffect(() => {
    if (!active || !loadRecall || !requestedIds) return;
    let cancelled = false;
    void loadRecall({ sessionIds: requestedIds.split(",") }).then(
      (result) => {
        if (cancelled) return;
        setResponse({ requestKey, result });
      },
      () => {
        if (cancelled) return;
        setResponse({ requestKey, result: null });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [active, loadRecall, requestedIds, requestKey, revision]);

  const recallBySession = useMemo(
    () =>
      new Map(state?.conversations.map((entry) => [entry.sessionId, entry])),
    [state]
  );
  const latestSummary = firstRows
    .flatMap((row) => {
      const recall = row.sessionId
        ? recallBySession.get(row.sessionId)
        : undefined;
      return (recall?.lcmSummaries ?? [])
        .map((summary) => ({
          row,
          summary,
          excerpt: previewText(summary.text)
        }))
        .filter(({ excerpt }) => excerpt);
    })
    .sort(
      (left, right) =>
        Date.parse(right.summary.timestamp) - Date.parse(left.summary.timestamp)
    )[0];
  const kin = projectKinLook(project.id, group.kin, group.kinItems);

  return (
    <article
      className="v1-project-page"
      style={{ "--v1-project-kin": kin.palette.base } as CSSProperties}
    >
      <div className="v1-project-page-main">
        <header className="v1-project-page-hero">
          <Pixelkin look={kin} size={68} motion="still" />
          <div className="v1-project-page-title">
            <h1>{project.name}</h1>
            <p>
              {rows.length.toLocaleString()}{" "}
              {rows.length === 1 ? "Conversation" : "Conversations"}
            </p>
          </div>
          {onProjectSettings && (
            <Button
              className="v1-project-settings-trigger"
              variant="outline"
              size="sm"
              aria-label="Project settings"
              title="Project settings"
              onClick={(event) => onProjectSettings(event.currentTarget)}
            >
              <Settings aria-hidden="true" /> <span>Project settings</span>
            </Button>
          )}
        </header>
        {latestSummary && (
          <section
            className="v1-project-brief"
            aria-label="Recent Conversation summary"
          >
            <div className="v1-project-section-title">
              <h2>Recent Conversation summary</h2>
              <ProjectTime value={latestSummary.summary.timestamp} now={now} />
            </div>
            <p className="v1-project-brief-text">{latestSummary.excerpt}</p>
            <button
              type="button"
              onClick={() =>
                onOpenConversation(latestSummary.row, {
                  kind: "lcm-summary",
                  id: latestSummary.summary.id
                })
              }
            >
              <EvidenceCoin kind="lcm-summary" /> {latestSummary.row.title}
            </button>
          </section>
        )}
        <section
          className="v1-project-conversations"
          aria-labelledby={conversationsId}
        >
          <div className="v1-project-section-title">
            <h2 id={conversationsId}>Conversations</h2>
            {rows.length > 0 && (
              <span className="v1-project-page-meta">
                {activeRows.length.toLocaleString()} active in the last 24h
              </span>
            )}
          </div>
          {clientCounts.length > 0 && (
            <ul
              className="v1-project-active-clients"
              aria-label="Activity by AI Client in the last 24 hours"
            >
              {clientCounts.map(({ client, label, count }) => (
                <li key={label}>
                  {client ? (
                    <AiClientLogo id={client} />
                  ) : (
                    <MessageCircle aria-hidden="true" />
                  )}
                  {label} <strong>{count.toLocaleString()}</strong>
                </li>
              ))}
            </ul>
          )}
          {state && !state.indexAvailable && (
            <p className="v1-project-page-muted">
              Recall readiness is unavailable.
            </p>
          )}
          {error && (
            <div className="v1-project-page-notice" role="status">
              Conversation activity could not be loaded.
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setRetry((attempt) => attempt + 1)}
              >
                Retry
              </Button>
            </div>
          )}
          {rows.length > 0 ? (
            <ul className="v1-project-conversation-list">
              {visibleRows.map((row) => (
                <ProjectConversation
                  key={row.key}
                  row={row}
                  recall={
                    row.sessionId
                      ? recallBySession.get(row.sessionId)
                      : undefined
                  }
                  activityLoading={activityLoading}
                  indexAvailable={state?.indexAvailable ?? false}
                  defaultExpanded={
                    Boolean(row.sessionId) &&
                    firstRows.includes(row) &&
                    activeRows.includes(row)
                  }
                  now={now}
                  onOpen={onOpenConversation}
                  onOpenQuestion={onOpenQuestion}
                />
              ))}
            </ul>
          ) : (
            <p className="v1-project-page-muted">
              No Conversations in this Project yet.
            </p>
          )}
          {latestPage > 0 && (
            <nav
              className="v1-project-page-pagination"
              aria-label="Project Conversation pages"
            >
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={visiblePage === 0}
                aria-label="Newer Conversations"
                onClick={() => setPage(visiblePage - 1)}
              >
                <ChevronLeft aria-hidden="true" />
              </Button>
              <span className="v1-project-page-meta">
                {visiblePage * PAGE_SIZE + 1}–
                {Math.min((visiblePage + 1) * PAGE_SIZE, rows.length)} of{" "}
                {rows.length.toLocaleString()}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={visiblePage === latestPage}
                aria-label="Older Conversations"
                onClick={() => setPage(visiblePage + 1)}
              >
                <ChevronRight aria-hidden="true" />
              </Button>
            </nav>
          )}
        </section>
        <ProjectAnchorMap
          project={project}
          rows={rows}
          now={now}
          onOpen={onOpenConversation}
          onProjectSettings={onProjectSettings}
        />
      </div>
    </article>
  );
}
