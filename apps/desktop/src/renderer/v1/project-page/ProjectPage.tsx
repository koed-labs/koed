import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from "react";
import { Button } from "@koed-labs/ui";
import { ChevronDown, Database, MessageCircle } from "lucide-react";
import type {
  PersonalDesktopApi,
  PersonalDesktopConversationRecall
} from "@koed-labs/shared/personal-desktop";
import type { DesktopProject } from "../../../project-memory-ui.js";
import { AiClientLogo } from "../../views/personal/AiClientLogo.js";
import { conversationTime } from "../conversation/presentation.js";
import { ConversationSummaryCard } from "../conversation/ConversationSummaryCard.js";
import type { ConversationSummaryCards } from "../conversation/use-conversation-summary.js";
import { Pixelkin } from "../pixelkin/Pixelkin.js";
import { projectKinLook } from "../pixelkin/agent-kin.js";
import { useKinSpin } from "../pixelkin/use-kin-spin.js";
import { ProjectActions } from "../project-management/ProjectActions.js";
import type {
  SidebarConversation,
  SidebarProject
} from "../project-sidebar-model.js";
import { recallQuestionPreview } from "../recall-activity-model.js";
import { ProjectAnchorMap } from "./ProjectAnchorMap.js";
import { ProjectAnchorsPanel } from "./ProjectAnchorsPanel.js";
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
  summaryCards?: ConversationSummaryCards | null;
  anchorChips?: ReactNode;
  onOpenConversation: (row: SidebarConversation) => void;
  onOpenQuestion: (questionId: string, opener: HTMLElement) => void;
  onProjectSettings?: ((opener: HTMLElement) => void) | undefined;
  settingsBusy?: boolean;
};

type RecallResult = Awaited<
  ReturnType<NonNullable<PersonalDesktopApi["loadConversationRecall"]>>
>;
type RecallBatch = { sessionIds: string; result: RecallResult | null };

function ReadRecallBatch({
  sessionIds,
  load,
  revision,
  onRead
}: {
  sessionIds: string;
  load: NonNullable<PersonalDesktopApi["loadConversationRecall"]>;
  revision: string;
  onRead: (batch: RecallBatch) => void;
}) {
  useEffect(() => {
    let cancelled = false;
    const finish = (result: RecallResult | null) => {
      if (!cancelled) onRead({ sessionIds, result });
    };
    void load({ sessionIds: sessionIds.split(",") }).then(finish, () =>
      finish(null)
    );
    return () => {
      cancelled = true;
    };
  }, [sessionIds, load, revision, onRead]);
  return null;
}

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

function ProjectConversation({
  row,
  recall,
  indexAvailable,
  defaultExpanded,
  active,
  summaryCards,
  now,
  onOpen,
  onOpenQuestion
}: {
  row: SidebarConversation;
  recall: PersonalDesktopConversationRecall | undefined;
  indexAvailable: boolean;
  defaultExpanded: boolean;
  active: boolean;
  summaryCards: ProjectPageProps["summaryCards"];
  now: number;
  onOpen: ProjectPageProps["onOpenConversation"];
  onOpenQuestion: ProjectPageProps["onOpenQuestion"];
}) {
  const bodyId = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const status = recall && indexAvailable ? recallStatus(recall) : null;
  const clientLabel = CLIENTS.find(([client]) => client === row.client)?.[1];
  const summarySessionId = summaryCards?.resources.conversation
    ? row.sessionId
    : undefined;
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
        {summarySessionId && (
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
              sessionId={summarySessionId}
              visible={active}
              autoRefresh={Date.parse(row.latestAt) >= now - DAY_MS}
              variant="row"
            />
          )}
        </div>
      )}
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
  summaryCards,
  anchorChips,
  onOpenConversation,
  onOpenQuestion,
  onProjectSettings,
  settingsBusy
}: ProjectPageProps) {
  const conversationsId = useId();
  const scroll = useRef<HTMLElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const sentinel = useRef<HTMLButtonElement>(null);
  const focusNewRow = useRef<{ index: number; preventScroll: boolean }>(null);
  const [loadedCount, setLoadedCount] = useState(PAGE_SIZE);
  const [now, setNow] = useState(Date.now);
  const [responses, setResponses] = useState<ReadonlyMap<string, RecallBatch>>(
    new Map()
  );
  const [retry, setRetry] = useState(0);
  const rows = group.conversations;
  const firstRows = rows
    .filter((row) => row.sessionId)
    .slice(0, DEFAULT_EXPANDED);
  const visibleRows = rows.slice(0, loadedCount);
  const hasMore = visibleRows.length < rows.length;
  const append = useCallback(() => {
    setLoadedCount((count) =>
      count === loadedCount ? count + PAGE_SIZE : count
    );
  }, [loadedCount]);
  const batchKeys = useMemo(() => {
    const seen = new Set<string>();
    const batches: string[] = [];
    const limit = Math.min(rows.length, loadedCount);
    for (let offset = 0; offset < limit; offset += PAGE_SIZE) {
      const sessionIds: string[] = [];
      for (const { sessionId } of rows.slice(offset, offset + PAGE_SIZE)) {
        if (!sessionId || seen.has(sessionId)) continue;
        seen.add(sessionId);
        sessionIds.push(sessionId);
      }
      if (sessionIds.length) batches.push(sessionIds.sort().join(","));
    }
    return batches;
  }, [rows, loadedCount]);
  const loadRecall = api?.loadConversationRecall;
  const activeBatches = useMemo(() => new Set(batchKeys), [batchKeys]);
  const recordBatch = useCallback((batch: RecallBatch) => {
    setResponses((previous) => new Map(previous).set(batch.sessionIds, batch));
  }, []);
  useEffect(() => {
    setResponses((previous) => {
      if ([...previous.keys()].every((key) => activeBatches.has(key)))
        return previous;
      return new Map([...previous].filter(([key]) => activeBatches.has(key)));
    });
  }, [activeBatches]);
  const responseBatches = batchKeys.flatMap((key) => {
    const response = responses.get(key);
    return response ? [response.result] : [];
  });
  const error = Boolean(loadRecall && responseBatches.includes(null));
  const indexUnavailable = responseBatches.some(
    (response) => response && !response.indexAvailable
  );
  const recallBySession = new Map(
    responseBatches.flatMap(
      (response) =>
        response?.conversations.map(
          (entry) =>
            [
              entry.sessionId,
              { entry, indexAvailable: response.indexAvailable }
            ] as const
        ) ?? []
    )
  );

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [active]);

  useEffect(() => {
    const root = scroll.current;
    const button = sentinel.current;
    if (
      !active ||
      !hasMore ||
      !root ||
      !button ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (
          document.activeElement !== button &&
          entries.some(({ isIntersecting }) => isIntersecting)
        )
          append();
      },
      { root, rootMargin: "0px 0px 120px" }
    );
    observer.observe(button);
    return () => observer.disconnect();
  }, [active, append, hasMore]);
  useEffect(() => {
    const requestedFocus = focusNewRow.current;
    if (!requestedFocus) return;
    focusNewRow.current = null;
    list.current?.children[requestedFocus.index]
      ?.querySelector<HTMLButtonElement>("h3 button")
      ?.focus({ preventScroll: requestedFocus.preventScroll });
  }, [loadedCount]);
  const kin = projectKinLook(project.id, group.kin, group.kinItems);
  const kinSpin = useKinSpin();

  return (
    <div className="v1-project-layout">
      <article
        ref={scroll}
        className="v1-project-page"
        style={{ "--v1-project-kin": kin.palette.base } as CSSProperties}
      >
        <div className="v1-project-page-main">
          <header className="v1-project-page-hero">
            <div
              className="v1-project-title-kin"
              aria-hidden="true"
              {...(active && kinSpin.handlers)}
            >
              <Pixelkin
                look={kin}
                size={68}
                presentation="stage"
                motion={active ? "focused" : "still"}
                spin={active ? kinSpin.spin : null}
              />
            </div>
            <div className="v1-project-page-title">
              <h1>{project.name}</h1>
              <p>
                {rows.length.toLocaleString()}{" "}
                {rows.length === 1 ? "Conversation" : "Conversations"}
              </p>
            </div>
            {active && group.managed && (
              <ProjectActions
                project={project}
                placement="page"
                settings={onProjectSettings}
                settingsBusy={settingsBusy}
              />
            )}
          </header>
          {summaryCards?.resources.project && (
            <ConversationSummaryCard
              cards={summaryCards}
              projectId={project.id}
              visible={active}
              variant="project"
            />
          )}
          <section
            className="v1-project-conversations"
            aria-labelledby={conversationsId}
          >
            <div className="v1-project-section-title">
              <h2 id={conversationsId}>Conversations</h2>
            </div>
            {active &&
              loadRecall &&
              batchKeys.map((sessionIds) => (
                <ReadRecallBatch
                  key={sessionIds}
                  sessionIds={sessionIds}
                  load={loadRecall}
                  revision={`${revision}:${retry}`}
                  onRead={recordBatch}
                />
              ))}
            {indexUnavailable && (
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
              <ul className="v1-project-conversation-list" ref={list}>
                {visibleRows.map((row) => {
                  const recall = row.sessionId
                    ? recallBySession.get(row.sessionId)
                    : undefined;
                  return (
                    <ProjectConversation
                      key={row.key}
                      row={row}
                      recall={recall?.entry}
                      indexAvailable={recall?.indexAvailable ?? false}
                      active={active}
                      summaryCards={summaryCards}
                      defaultExpanded={
                        Boolean(row.sessionId) &&
                        firstRows.includes(row) &&
                        Date.parse(row.latestAt) >= now - DAY_MS
                      }
                      now={now}
                      onOpen={onOpenConversation}
                      onOpenQuestion={onOpenQuestion}
                    />
                  );
                })}
              </ul>
            ) : (
              <p className="v1-project-page-muted">
                No Conversations in this Project yet.
              </p>
            )}
            {hasMore && (
              <Button
                ref={sentinel}
                type="button"
                variant="ghost"
                size="sm"
                className="v1-project-load-more"
                onClick={(event) => {
                  focusNewRow.current = {
                    index: visibleRows.length,
                    preventScroll: event.detail > 0
                  };
                  append();
                }}
              >
                Load more Conversations
              </Button>
            )}
          </section>
        </div>
      </article>
      <ProjectAnchorsPanel anchorChips={anchorChips}>
        <ProjectAnchorMap
          project={project}
          rows={rows}
          now={now}
          onOpen={onOpenConversation}
          onProjectSettings={onProjectSettings}
        />
      </ProjectAnchorsPanel>
    </div>
  );
}
