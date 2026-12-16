import { ProjectRecommendations } from "./ProjectRecommendations.js";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from "react";
import {
  Button,
  Tooltip,
  TooltipPopup,
  TooltipProvider,
  TooltipTrigger
} from "@koed-labs/ui";
import {
  ChevronDown,
  ChevronRight,
  Database,
  MessageCircle,
  Pin
} from "lucide-react";
import type {
  PersonalDesktopApi,
  PersonalDesktopConversationRecall
} from "@koed-labs/shared/personal-desktop";
import type { DesktopProject } from "../../../project-memory-ui.js";
import { AiClientLogo } from "../../views/personal/AiClientLogo.js";
import { conversationTime } from "../conversation/presentation.js";
import {
  ConversationRecallStatus,
  ProjectRecallStatus
} from "../conversation/ConversationRecall.js";
import { ConversationSummaryCard } from "../conversation/ConversationSummaryCard.js";
import type { ConversationSummaryCards } from "../conversation/use-conversation-summary.js";
import { Pixelkin } from "../pixelkin/Pixelkin.js";
import { projectKinLook } from "../pixelkin/agent-kin.js";
import { useKinSpin } from "../pixelkin/use-kin-spin.js";
import { ProjectActions } from "../project-management/ProjectActions.js";
import {
  pinnedConversationsFirst,
  type SidebarConversation,
  type SidebarProject
} from "../project-sidebar-model.js";
import { recallQuestionPreview } from "../recall-activity-model.js";
import { SidebarPinsContext } from "../use-sidebar-pins.js";
import { ProjectAnchorChips } from "./ProjectAnchorChips.js";
import { ProjectAnchorMap } from "./ProjectAnchorMap.js";
import "./project-page.css";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EXPANDED = 3;
const PAGE_SIZE = 25;
const RECALL_BATCH_CONCURRENCY = 2;
const CLIENTS = [
  ["codex", "Codex"],
  ["claude", "Claude Code"],
  ["pi", "Pi"],
  ["antigravity", "Antigravity"],
  [null, "Unknown client"]
] as const;

type ProjectPageProps = {
  project: DesktopProject;
  group: SidebarProject;
  api: PersonalDesktopApi | null;
  active?: boolean;
  scopeKey?: string | null;
  revision: number | string;
  summaryCards?: ConversationSummaryCards | null;
  onOpenAnchor?: (anchorId: string | null, opener: HTMLElement) => void;
  onOpenConversationSettings?: (opener: HTMLElement) => void;
  renderConversationActions?: (row: SidebarConversation) => ReactNode;
  onOpenConversation: (row: SidebarConversation) => void;
  onOpenQuestion: (questionId: string, opener: HTMLElement) => void;
  onProjectSettings?: ((opener: HTMLElement) => void) | undefined;
  settingsBusy?: boolean;
};

type RecallResult = Awaited<
  ReturnType<NonNullable<PersonalDesktopApi["loadConversationRecall"]>>
>;
type RecallLoader = NonNullable<PersonalDesktopApi["loadConversationRecall"]>;
type RecallBatch = {
  sessionIds: string;
  load: RecallLoader;
  revision: string;
  result: RecallResult | null;
};

function ReadRecallBatch({
  sessionIds,
  projectId,
  load,
  revision,
  onRead
}: {
  sessionIds: string;
  projectId?: string;
  load: RecallLoader;
  revision: string;
  onRead: (batch: RecallBatch) => void;
}) {
  const latestRevision = useRef(revision);
  latestRevision.current = revision;
  useEffect(() => {
    const requestedRevision = latestRevision.current;
    let cancelled = false;
    const finish = (result: RecallResult | null) => {
      if (!cancelled)
        onRead({ sessionIds, load, revision: requestedRevision, result });
    };
    void load({
      sessionIds: sessionIds.split(","),
      ...(projectId && { projectId })
    }).then(finish, () => finish(null));
    return () => {
      cancelled = true;
    };
  }, [sessionIds, projectId, load, onRead]);
  return null;
}

function ProjectRecallHeading({
  projectId,
  sessionIds,
  active,
  load,
  revision,
  checkingRows
}: {
  projectId: string;
  sessionIds: string;
  active: boolean;
  load: RecallLoader;
  revision: string;
  checkingRows: boolean;
}) {
  const [read, setRead] = useState<RecallBatch | null>(null);
  const current =
    read?.load === load && read.sessionIds === sessionIds ? read : null;
  const coverage = current?.result?.projectRecall;
  const checked =
    coverage?.conversationCount === sessionIds.split(",").length
      ? coverage
      : null;
  return (
    <>
      {active && current?.revision !== revision && (
        <ReadRecallBatch
          key={`${sessionIds}:${current?.revision ?? "unread"}`}
          projectId={projectId}
          sessionIds={sessionIds}
          load={load}
          revision={revision}
          onRead={setRead}
        />
      )}
      <TooltipProvider>
        <ProjectRecallStatus
          recall={current && !checkingRows ? checked : undefined}
        />
      </TooltipProvider>
    </>
  );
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
  pinned,
  defaultExpanded,
  alwaysExpanded = false,
  active,
  summaryCards,
  now,
  onOpen,
  onOpenQuestion,
  actions
}: {
  row: SidebarConversation;
  recall: PersonalDesktopConversationRecall | undefined;
  indexAvailable?: boolean;
  pinned: boolean;
  defaultExpanded: boolean;
  alwaysExpanded?: boolean;
  active: boolean;
  summaryCards: ProjectPageProps["summaryCards"];
  now: number;
  onOpen: ProjectPageProps["onOpenConversation"];
  onOpenQuestion: ProjectPageProps["onOpenQuestion"];
  actions?: ReactNode;
}) {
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
            <button type="button" onClick={() => onOpen(row)}>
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
  scopeKey,
  revision,
  summaryCards,
  onOpenAnchor,
  onOpenConversationSettings,
  renderConversationActions,
  onOpenConversation,
  onOpenQuestion,
  onProjectSettings,
  settingsBusy
}: ProjectPageProps) {
  const conversationsId = useId();
  const anchorMapId = useId();
  const [anchorMapState, setAnchorMapState] = useState<
    "unopened" | "open" | "closed"
  >("unopened");
  const anchorMapOpen = anchorMapState === "open";
  const [mapSessionId, setMapSessionId] = useState<string | null>(null);
  const previewSessionId = anchorMapOpen ? mapSessionId : null;
  const anchorMapAction = anchorMapOpen ? "Hide Anchor map" : "Show Anchor map";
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
  const { pins } = useContext(SidebarPinsContext);
  const rows = useMemo(
    () => pinnedConversationsFirst(group.conversations, pins),
    [group.conversations, pins]
  );
  const firstRows = group.conversations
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
    if (previewSessionId && !seen.has(previewSessionId))
      batches.unshift(previewSessionId);
    return batches;
  }, [rows, loadedCount, previewSessionId]);
  const loadRecall = api?.loadConversationRecall;
  const projectId = project.namedProject?.projectId;
  const projectSessionIds = useMemo(
    () =>
      [
        ...new Set(
          group.conversations.flatMap(({ sessionId }) =>
            sessionId ? [sessionId] : []
          )
        )
      ]
        .sort()
        .join(","),
    [group.conversations]
  );
  const recallRevision = `${revision}:${retry}`;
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
  const recallBySession = new Map<
    string,
    { entry?: PersonalDesktopConversationRecall; indexAvailable: boolean }
  >();
  let error = false;
  for (const key of batchKeys) {
    const response = responses.get(key);
    if (!response || response.load !== loadRecall) continue;
    const result = response.result;
    error ||= result === null;
    for (const id of key.split(","))
      recallBySession.set(id, { indexAvailable: false });
    if (result)
      for (const entry of result.conversations) {
        recallBySession.set(entry.sessionId, {
          entry,
          indexAvailable: result.indexAvailable
        });
      }
  }
  // Read newly loaded Conversation rows before refreshing completed batches.
  // A new revision never restarts a request that's already in flight.
  const unreadBatches = batchKeys.filter(
    (key) => responses.get(key)?.load !== loadRecall
  );
  const pendingBatches = (
    unreadBatches.length > 0
      ? unreadBatches
      : batchKeys.filter(
          (key) => responses.get(key)?.revision !== recallRevision
        )
  ).slice(0, RECALL_BATCH_CONCURRENCY);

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

  const renderConversation = (
    row: SidebarConversation,
    alwaysExpanded = false
  ) => {
    const recall = row.sessionId
      ? recallBySession.get(row.sessionId)
      : undefined;
    return (
      <ProjectConversation
        key={row.key}
        row={row}
        recall={recall?.entry}
        indexAvailable={
          row.sessionId && loadRecall ? recall?.indexAvailable : false
        }
        pinned={row.aliases.some((alias) => pins.includes(alias))}
        active={active}
        summaryCards={summaryCards}
        alwaysExpanded={alwaysExpanded}
        defaultExpanded={
          Boolean(row.sessionId) &&
          firstRows.includes(row) &&
          Date.parse(row.latestAt) >= now - DAY_MS
        }
        now={now}
        onOpen={onOpenConversation}
        onOpenQuestion={onOpenQuestion}
        actions={active && renderConversationActions?.(row)}
      />
    );
  };

  return (
    <div className="v1-detail-page">
      <article
        ref={scroll}
        className="v1-project-page"
        style={{ "--v1-project-kin": kin.palette.base } as CSSProperties}
      >
        <div className="v1-project-page-main">
          <header className="v1-detail-header v1-project-page-hero">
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
            <div className="v1-detail-title v1-project-page-title">
              <h1>{project.name}</h1>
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
          <section
            className="v1-detail-context v1-project-anchors"
            aria-label="Project Anchors"
          >
            <ProjectAnchorChips
              project={project}
              onOpen={onOpenAnchor}
              disclosure={
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          className="v1-project-anchor-map-toggle"
                          aria-label={anchorMapAction}
                          aria-expanded={anchorMapOpen}
                          aria-controls={anchorMapId}
                          onClick={() =>
                            setAnchorMapState((previous) =>
                              previous === "open" ? "closed" : "open"
                            )
                          }
                        />
                      }
                    >
                      {anchorMapOpen ? (
                        <ChevronDown aria-hidden="true" />
                      ) : (
                        <ChevronRight aria-hidden="true" />
                      )}
                    </TooltipTrigger>
                    <TooltipPopup role="tooltip">
                      {anchorMapAction}
                    </TooltipPopup>
                  </Tooltip>
                </TooltipProvider>
              }
            />
            <div
              role="region"
              id={anchorMapId}
              className="v1-project-anchor-map"
              aria-label="Anchor map"
              hidden={!anchorMapOpen}
            >
              {anchorMapState !== "unopened" && (
                <ProjectAnchorMap
                  project={project}
                  rows={rows}
                  now={now}
                  onOpen={onOpenConversation}
                  renderConversationPreview={(row) =>
                    renderConversation(row, true)
                  }
                  onPreviewSessionChange={setMapSessionId}
                  onProjectSettings={onOpenConversationSettings}
                />
              )}
            </div>
          </section>
          {summaryCards?.resources.project && (
            <ConversationSummaryCard
              cards={summaryCards}
              projectId={project.id}
              visible={active}
              variant="project"
            />
          )}
          {active && scopeKey && projectId && api?.recommendations && (
            <ProjectRecommendations
              key={`${scopeKey}:${projectId}`}
              revision={revision}
              scopeKey={scopeKey}
              projectId={projectId}
              load={api.recommendations}
              conversations={group.conversations}
              open={onOpenConversation}
            />
          )}
          <section
            className="v1-project-conversations"
            aria-labelledby={conversationsId}
          >
            <div className="v1-project-conversation-rail">
              <div className="v1-project-recall-heading">
                <h2 id={conversationsId}>Conversations</h2>
                {loadRecall && projectId && projectSessionIds ? (
                  <ProjectRecallHeading
                    key={projectId}
                    projectId={projectId}
                    sessionIds={projectSessionIds}
                    active={active}
                    load={loadRecall}
                    revision={recallRevision}
                    checkingRows={
                      unreadBatches.length > 0 && recallBySession.size === 0
                    }
                  />
                ) : loadRecall && unreadBatches.length > 0 ? (
                  <ProjectRecallStatus />
                ) : null}
              </div>
              {active &&
                loadRecall &&
                pendingBatches.map((sessionIds) => (
                  <ReadRecallBatch
                    key={`${sessionIds}:${responses.get(sessionIds)?.revision ?? "unread"}`}
                    sessionIds={sessionIds}
                    load={loadRecall}
                    revision={recallRevision}
                    onRead={recordBatch}
                  />
                ))}
              <div className="v1-project-conversation-track">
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
                    {visibleRows.map((row) => renderConversation(row))}
                  </ul>
                ) : (
                  <p className="v1-project-page-muted">
                    No Conversations in this Project yet.
                  </p>
                )}
              </div>
            </div>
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
    </div>
  );
}
