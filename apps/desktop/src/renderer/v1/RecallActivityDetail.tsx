import { RecallActivityCaller } from "./RecallActivityCaller.js";
import { RecallActivityExecution } from "./RecallActivityExecution.js";
import {
  Button,
  Dialog,
  DialogDescription,
  DialogPopup,
  DialogTitle,
  ScrollArea,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab
} from "@koed-labs/ui";
import { Check, Copy, FileText, Layers } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  LiveRecall,
  PersonalDesktopApi,
  RecallActivityDetail as Detail
} from "@koed-labs/shared/personal-desktop";
import {
  SecureMarkdown,
  type MarkdownPlatformAdapters
} from "../markdown/SecureMarkdown.js";
import { AiClientLogo } from "../views/personal/AiClientLogo.js";
import { RecallActivityOutcome } from "./RecallActivityOutcome.js";
import {
  recallCallerPresentation,
  recallDurationLabel,
  recallQuestionPreview
} from "./recall-activity-model.js";
import { RecallActivityUsage } from "./RecallActivityUsage.js";
import { LiveRecallStatus } from "./LiveRecallStatus.js";
import type { DesktopProject } from "../../project-memory-ui.js";
import { retryAfterMillis } from "../../local-api-errors.js";
import { readLiveRecallWithDeadline } from "./live-recall-read.js";
import "./recall-detail.css";

export type RecallTaskLink = { id: string; scope: string };

const recallReadRetryDelaysMs = [1000, 2000, 4000, 8000, 15_000] as const;

function canRetryRecallRead(error: unknown, hasRecord: boolean) {
  if (!error || typeof error !== "object" || !("code" in error)) return true;
  // The live task links the exact recorded question. Allow a short retry
  // window if the detail read cannot see that question yet.
  if (error.code === "not_found") return hasRecord;
  return "retryable" in error && error.retryable === true;
}

function RecallDetailHeader({
  callerName,
  date,
  query
}: {
  callerName?: string | null;
  date: string;
  query: string | null;
}) {
  const caller = recallCallerPresentation(callerName);
  return (
    <>
      <div className="recall-detail-eyebrow">
        <span className={`recall-client ${caller.icon ?? ""}`}>
          {caller.icon && (
            <span className="recall-client-logo">
              <AiClientLogo id={caller.icon} />
            </span>
          )}
          <span className="recall-client-name">{caller.label}</span>
        </span>
        <time dateTime={date}>
          {new Date(date).toLocaleString(undefined, {
            day: "numeric",
            month: "long",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23"
          })}
        </time>
      </div>
      <h2 className="recall-question-title">{recallQuestionPreview(query)}</h2>
    </>
  );
}

export function RecallActivityDetail({
  api,
  projects,
  questionId,
  liveTask,
  revision,
  onClose,
  adapters
}: {
  api: PersonalDesktopApi;
  projects: readonly DesktopProject[];
  revision: string;
  onClose: () => void;
  adapters: MarkdownPlatformAdapters;
} & (
  | { questionId: string; liveTask?: never }
  | { questionId?: never; liveTask: RecallTaskLink }
)) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState(false);
  const [loadingAnswer, setLoadingAnswer] = useState(false);
  const [live, setLive] = useState<LiveRecall["tasks"][number] | null>(null);
  const [unrecorded, setUnrecorded] = useState(false);
  const { id: taskId, scope } = liveTask ?? {};
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle"
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const memoryStatus = detail?.question.metadata
    ? detail.question.metadata.memoryStatus
    : detail?.memoryStatus;
  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    let id = questionId;
    let failures = 0;
    setDetail(null);
    setError(false);
    setLoadingAnswer(false);
    setLive(null);
    setUnrecorded(false);
    setCopyState("idle");
    const load = async () => {
      try {
        const liveRecall = api.liveRecall;
        if (!id && taskId && scope && liveRecall) {
          const result = await readLiveRecallWithDeadline(() =>
            liveRecall(scope, taskId)
          );
          if (!active) return;
          if ("retryAfterMs" in result) throw result;
          const task = result.tasks.find(({ id }) => id === taskId);
          failures = 0;
          if (task?.outcome === null) {
            setLive(task);
            timer = window.setTimeout(() => void load(), 1000);
            return;
          }
          id = task?.questionId;
          if (!id) {
            if (!task) setLive(null);
            setUnrecorded(true);
            return;
          }
        }
        if (!id || !api.loadRecallActivity) {
          setError(true);
          return;
        }
        setLoadingAnswer(true);
        const value = await api.loadRecallActivity({ questionId: id });
        if (active) setDetail(value);
      } catch (cause) {
        if (!active) return;
        const retryDelay = recallReadRetryDelaysMs[failures];
        if (taskId && retryDelay && canRetryRecallRead(cause, !!id)) {
          failures++;
          timer = window.setTimeout(
            () => void load(),
            Math.max(retryDelay, retryAfterMillis(cause))
          );
          return;
        }
        setError(true);
      }
    };
    void load();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [api, questionId, revision, scope, taskId]);
  const summary = live?.summary;
  const header = detail
    ? {
        callerName: detail.question.metadata?.caller?.name,
        date: detail.question.recordedAt,
        query: detail.question.query
      }
    : summary && {
        callerName: summary.callerName,
        date: summary.acceptedAt,
        query: summary.query
      };
  const answer = detail?.answer ?? detail?.failure ?? null;
  const copyAnswer = async () => {
    if (!answer) return;
    try {
      await adapters.writeClipboard(answer);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup
        className="v1-app recall-detail recall-answer-dialog"
        initialFocus={heading}
      >
        <div className="recall-dialog-content">
          <DialogTitle
            className="sr-only"
            id="recall-detail-title"
            tabIndex={-1}
            ref={heading}
          >
            Memory Answer
          </DialogTitle>
          <DialogDescription className="sr-only">
            Recorded question, answer, recall details, caller details and
            provider usage
          </DialogDescription>
          {!error && header && <RecallDetailHeader {...header} />}
          {error ? (
            <p role="alert" className="recall-detail-state">
              This Memory Answer is unavailable or your access has changed.
            </p>
          ) : unrecorded ? (
            <p role="status" className="recall-detail-state">
              This recall has no recorded Memory Answer.
            </p>
          ) : !detail && live && summary ? (
            <LiveRecallStatus
              summary={summary}
              projectIds={live.projectIds}
              projects={projects}
              adapters={adapters}
              loadingAnswer={loadingAnswer}
            />
          ) : !detail ? (
            <p role="status" className="recall-detail-state">
              {taskId && !loadingAnswer
                ? "Recall in progress…"
                : "Loading answer…"}
            </p>
          ) : (
            <>
              <div className="recall-detail-meta">
                <RecallActivityOutcome
                  status={detail.question.status}
                  memoryStatus={memoryStatus ?? null}
                />
                <span>
                  {recallDurationLabel(
                    detail.question.metadata?.timing?.durationMs
                  )}
                </span>
                {detail.execution?.delivery?.operations.some(
                  (operation) =>
                    operation.kind === "targeted_expand" && operation.recovered
                ) && (
                  <span className="recall-detail-signal">
                    Targeted recovery
                  </span>
                )}
              </div>
              <Tabs
                className="recall-detail-tabs"
                defaultValue="answer"
                key={detail.question.id}
              >
                <TabsList aria-label="Memory Answer details">
                  <TabsTab value="answer">Answer</TabsTab>
                  <TabsTab value="recall">Recall details</TabsTab>
                  <TabsTab value="caller">Caller details</TabsTab>
                  <TabsTab value="usage">Provider usage</TabsTab>
                </TabsList>
                <TabsPanel value="answer">
                  <ScrollArea className="recall-detail-panel-scroll">
                    <div className="recall-detail-panel-content">
                      <div className="recall-answer-heading">
                        <span>
                          {detail.question.status === "error"
                            ? "Recorded error"
                            : "Recorded answer"}
                        </span>
                        {answer && (
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={
                              copyState === "copied"
                                ? "Answer copied"
                                : "Copy answer"
                            }
                            onClick={() => {
                              void copyAnswer();
                            }}
                          >
                            {copyState === "copied" ? <Check /> : <Copy />}
                          </Button>
                        )}
                      </div>
                      {copyState !== "idle" && (
                        <p role="status" className="recall-detail-note">
                          {copyState === "copied"
                            ? "Answer copied."
                            : "Could not copy this answer. Try again."}
                        </p>
                      )}
                      {detail.failure && detail.answer && (
                        <p role="status" className="recall-detail-note">
                          {detail.failure}
                        </p>
                      )}
                      {answer ? (
                        <SecureMarkdown
                          className="recall-answer-text"
                          source={answer}
                          adapters={adapters}
                        />
                      ) : (
                        <p className="recall-detail-note">
                          No retained answer is available.
                        </p>
                      )}
                      <section
                        className="recall-sources"
                        aria-labelledby="recall-evidence-title"
                      >
                        <h3 id="recall-evidence-title">
                          <Layers />
                          Evidence Bundle{" "}
                          <span>
                            · {detail.evidence.length}{" "}
                            {detail.evidence.length === 1
                              ? "source"
                              : "sources"}
                          </span>
                        </h3>
                        {!detail.evidence.length && (
                          <p className="recall-detail-note">
                            No retained evidence is available.
                          </p>
                        )}
                        {detail.evidence.map((item, index) => (
                          <details className="recall-source" key={index}>
                            <summary>
                              <FileText />
                              <span>
                                {item.title}
                                <small>Retained excerpt</small>
                              </span>
                            </summary>
                            <p className="recall-question">
                              {item.text || "No retained excerpt."}
                            </p>
                            {item.sourceId && (
                              <small>Source: {item.sourceId}</small>
                            )}
                          </details>
                        ))}
                        {!!detail.citations.length && (
                          <details className="recall-citations">
                            <summary>
                              Citations ({detail.citations.length})
                            </summary>
                            {detail.citations.map((item, index) => (
                              <p key={index}>
                                {item.title}: {item.text || item.sourceId}
                              </p>
                            ))}
                          </details>
                        )}
                      </section>
                      {detail.contentTruncated && (
                        <p className="recall-detail-note">
                          Long content has been shortened for this view.
                        </p>
                      )}
                    </div>
                  </ScrollArea>
                </TabsPanel>
                <TabsPanel value="recall">
                  <ScrollArea className="recall-detail-panel-scroll">
                    <div className="recall-detail-panel-content">
                      <RecallActivityExecution
                        detail={detail}
                        projects={projects}
                      />
                    </div>
                  </ScrollArea>
                </TabsPanel>
                <TabsPanel value="caller">
                  <ScrollArea className="recall-detail-panel-scroll">
                    <div className="recall-detail-panel-content">
                      <RecallActivityCaller
                        question={detail.question}
                        adapters={adapters}
                      />
                    </div>
                  </ScrollArea>
                </TabsPanel>
                <TabsPanel value="usage">
                  <ScrollArea className="recall-detail-panel-scroll">
                    <div className="recall-detail-panel-content">
                      <RecallActivityUsage detail={detail} />
                    </div>
                  </ScrollArea>
                </TabsPanel>
              </Tabs>
            </>
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
