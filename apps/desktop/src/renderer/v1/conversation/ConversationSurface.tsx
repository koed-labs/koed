import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState
} from "react";
import { ArrowDown, ArrowUp, RotateCcw } from "lucide-react";
import { Button, Spinner, TooltipProvider } from "@koed-labs/ui";
import {
  VirtualizedTimeline,
  type VirtualizedTimelineHandle
} from "../../conversation/VirtualizedTimeline.js";
import { threadSelectionKey } from "../../../project-memory-ui.js";
import type { NativeConversationSurfaceProps } from "../../../NativeConversationSurface.js";
import {
  approvalReviewSourceEventId,
  conversationEventText,
  expandConversationDisplayEvents,
  groupConversationEvents,
  stabilizeConversationTimelineItems,
  type DesktopConversationEvent,
  type DesktopConversationTimelineItem,
  type StableConversationTimelineItemsState
} from "../../../desktop-conversation.js";
import { createRendererPlatform } from "../../services/platform.js";
import { ConversationEvent } from "./ConversationEvent.js";
import { ConversationClientMark } from "./ConversationContent.js";
import { ConversationSourceSheet } from "./ConversationSourceSheet.js";
import { ConversationEvidence, RecallCoverage } from "./ConversationRecall.js";
import {
  conversationRecallTimeline,
  conversationSourceKey,
  type ConversationSourceTarget,
  type ConversationTimelineRow
} from "./conversation-recall.js";
import { conversationClient } from "./presentation.js";
import "./conversation.css";

type ModelProps = Extract<NativeConversationSurfaceProps, { model: object }>;
export function V1ConversationSurface(props: NativeConversationSurfaceProps) {
  if (!props.model)
    return <p role="alert">Conversation state is unavailable.</p>;
  return (
    <ConversationSurface key={threadSelectionKey(props.thread)} {...props} />
  );
}
function ConversationSurface(props: ModelProps) {
  const {
    model,
    thread,
    newestFirst = false,
    recall,
    recallIndexAvailable,
    timelineJump
  } = props;
  const platform = useMemo(() => createRendererPlatform(), []);
  const adapters = useMemo(
    () =>
      props.markdownAdapters ?? {
        openExternal: platform.openExternal,
        writeClipboard: platform.copyText
      },
    [platform, props.markdownAdapters]
  );
  const client = useMemo(
    () => conversationClient(thread.sourceAiClient),
    [thread.sourceAiClient]
  );
  const events = useMemo(
    () =>
      expandConversationDisplayEvents(model.events).filter(
        (event) =>
          event.responseStreaming ||
          Boolean(event.approvalDecisionDisplay) ||
          event.actor === "tool" ||
          conversationEventText(event).length > 0
      ),
    [model.events]
  );
  const previous = useRef<StableConversationTimelineItemsState>({
    byId: new Map(),
    result: []
  });
  const items = useMemo(() => {
    const state = stabilizeConversationTimelineItems(
      groupConversationEvents(events),
      previous.current
    );
    previous.current = state;
    return state.result;
  }, [events]);
  const { rows, targetRows } = useMemo(
    () => conversationRecallTimeline(items, recall, newestFirst),
    [items, newestFirst, recall]
  );
  const sourceEvents = useMemo(
    () => new Map(model.events.map((event) => [event.id, event])),
    [model.events]
  );
  const sourcesRef = useRef(sourceEvents);
  sourcesRef.current = sourceEvents;
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [expanded, setExpanded] = useState<ReadonlyMap<string, boolean>>(
    new Map()
  );
  const [atLatest, setAtLatest] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const timeline = useRef<VirtualizedTimelineHandle>(null);
  const timelineId = useId();
  const lastJump = useRef<number>(-1);
  const [selectedTarget, setSelectedTarget] =
    useState<ConversationSourceTarget | null>(null);
  const targetElementId = useCallback(
    (key: string) => `${timelineId}-${key}`,
    [timelineId]
  );
  const selectedSummary =
    selectedTarget?.kind === "lcm-summary"
      ? recall?.lcmSummaries.find(({ id }) => id === selectedTarget.id)
      : undefined;
  const selectedEvidence =
    selectedTarget?.kind === "memory-event"
      ? recall?.memoryEvents.find(({ id }) => id === selectedTarget.id)
      : selectedSummary;
  const selectedTranscriptIds = useMemo(
    () =>
      new Set(
        selectedTarget?.kind === "transcript"
          ? [selectedTarget.id]
          : selectedEvidence?.transcriptIds
      ),
    [selectedEvidence, selectedTarget]
  );
  const selectedMemoryEventIds = selectedSummary?.memoryEventIds ?? [];
  const selectEvidence = useCallback((target: ConversationSourceTarget) => {
    setSelectedTarget((current) =>
      current?.kind === target.kind && current.id === target.id ? null : target
    );
  }, []);
  const jumpKey = timelineJump ? conversationSourceKey(timelineJump) : null;
  const jumpIndex = jumpKey ? targetRows.get(jumpKey) : undefined;
  const jumpElementKey =
    jumpIndex === undefined || !timelineJump
      ? null
      : timelineJump.kind === "transcript"
        ? (rows[jumpIndex]?.id ?? null)
        : jumpKey;
  useEffect(() => {
    if (
      !newestFirst ||
      !timelineJump ||
      jumpIndex === undefined ||
      !jumpElementKey ||
      lastJump.current === timelineJump.sequence
    ) {
      return;
    }
    const controller = timeline.current;
    if (!controller) return;
    lastJump.current = timelineJump.sequence;
    setSelectedTarget(timelineJump);
    void controller
      .scrollToIndex(jumpIndex)
      .then(() => {
        if (lastJump.current === timelineJump.sequence)
          document.getElementById(targetElementId(jumpElementKey))?.focus({
            preventScroll: true
          });
      })
      .catch(() => {
        // The virtual list can cancel a jump when the route is left.
      });
  }, [jumpElementKey, jumpIndex, newestFirst, targetElementId, timelineJump]);
  // The store reports page failures on the model rather than by throwing, so
  // remember which request Retry should repeat. Reloading the initial page
  // would drop loaded history and leave the failed older boundary unchanged.
  const lastRequest = useRef<"initial" | "older">("initial");
  const [olderLoadFailed, setOlderLoadFailed] = useState(false);
  const { onLoadOlder, onRetry } = props;
  const loadOlder = useCallback(() => {
    lastRequest.current = "older";
    setOlderLoadFailed(false);
    return onLoadOlder();
  }, [onLoadOlder]);
  const retry = useCallback(() => {
    if (lastRequest.current === "older" && timeline.current?.retryOlder())
      return;
    lastRequest.current = "initial";
    void onRetry();
  }, [onRetry]);
  const inspect = useCallback(
    (event: DesktopConversationEvent) => {
      const sourceId = approvalReviewSourceEventId(event.id) ?? event.id;
      const source = sourcesRef.current.get(sourceId) ?? event;
      if (props.onInspectEvent) props.onInspectEvent(source);
      else setSelectedSourceId(source.id);
    },
    [props.onInspectEvent]
  );
  const onExpand = useCallback(
    (id: string, open: boolean) =>
      setExpanded((previous) => new Map(previous).set(id, open)),
    []
  );
  const renderTranscript = useCallback(
    (item: DesktopConversationTimelineItem) => (
      <ConversationEvent
        key={item.id}
        item={item}
        client={client}
        adapters={adapters}
        expanded={expanded}
        onExpand={onExpand}
        onInspect={inspect}
        onError={setActionError}
      />
    ),
    [client, adapters, expanded, onExpand, inspect]
  );
  const renderRow = (row: ConversationTimelineRow) => {
    if (!newestFirst) return row.transcript && renderTranscript(row.transcript);
    const linked = row.transcriptIds.some((id) =>
      selectedTranscriptIds.has(id)
    );
    const evidenceLanes = [
      { kind: "lcm-summary", lane: "is-summary", records: row.lcmSummaries },
      { kind: "memory-event", lane: "is-events", records: row.memoryEvents }
    ] as const;
    return (
      <div
        className="v1-conversation-lanes"
        role={row.transcript ? undefined : "listitem"}
      >
        {evidenceLanes.map(
          ({ kind, lane, records }) =>
            records.length > 0 && (
              <div key={kind} className={`v1-conversation-lane ${lane}`}>
                {records.map((evidence) => {
                  const target = { kind, id: evidence.id };
                  const selected =
                    selectedTarget?.kind === kind &&
                    selectedTarget.id === evidence.id;
                  return (
                    <ConversationEvidence
                      key={evidence.id}
                      evidence={evidence}
                      target={target}
                      locationId={targetElementId(
                        conversationSourceKey(target)
                      )}
                      selected={selected}
                      linked={
                        selected ||
                        (kind === "memory-event" &&
                          selectedMemoryEventIds.includes(evidence.id))
                      }
                      onSelect={selectEvidence}
                    />
                  );
                })}
              </div>
            )
        )}
        {row.transcript && (
          <div
            id={targetElementId(row.id)}
            className="v1-conversation-lane is-transcript"
            tabIndex={-1}
            data-linked={linked || undefined}
          >
            {renderTranscript(row.transcript)}
          </div>
        )}
      </div>
    );
  };
  const source = selectedSourceId
    ? (sourceEvents.get(selectedSourceId) ?? null)
    : null;
  const loadingInitial =
    !items.length &&
    !model.error &&
    (model.status === "loading" || model.status === "idle");
  return (
    <TooltipProvider>
      <div
        className={
          newestFirst
            ? "v1-conversation-content has-recall-timeline"
            : "v1-conversation-content"
        }
      >
        <div className="v1-conversation-context">
          <ConversationClientMark client={client} />
          <span>{client.label}</span>
          {thread.eventCount > 0 && (
            <span className="v1-conversation-count">
              {thread.eventCount.toLocaleString()} events
            </span>
          )}
        </div>
        {newestFirst && (
          <>
            <RecallCoverage
              recall={recall}
              indexAvailable={recallIndexAvailable}
            />
            <div className="v1-conversation-timeline-heading">
              <h2>Conversation timeline</h2>
              <span>Newest first</span>
            </div>
            <div
              className="v1-conversation-lanes v1-conversation-lane-headings"
              aria-hidden="true"
            >
              <span className="v1-conversation-lane is-summary">
                LCM Summaries
              </span>
              <span className="v1-conversation-lane is-events">
                Memory Events
              </span>
              <span className="v1-conversation-lane is-transcript">
                Transcript
              </span>
            </div>
          </>
        )}
        {newestFirst &&
          timelineJump &&
          jumpIndex === undefined &&
          !loadingInitial &&
          (timelineJump.kind === "transcript" || recall !== undefined) && (
            <p className="v1-conversation-jump-notice" role="status">
              {timelineJump.kind === "transcript" && model.hasOlderEvents
                ? "Scroll down to load earlier transcript items."
                : "This source is unavailable in the Conversation timeline."}
            </p>
          )}
        {model.error && (
          <div className="v1-conversation-notice" role="alert">
            {model.error}
            <Button variant="ghost" size="sm" onClick={retry}>
              <RotateCcw />
              Retry
            </Button>
          </div>
        )}
        {olderLoadFailed && !model.error && (
          <div className="v1-conversation-notice" role="alert">
            Earlier messages could not be loaded.
            <Button
              variant="ghost"
              size="sm"
              onClick={() => timeline.current?.retryOlder()}
            >
              <RotateCcw />
              Retry
            </Button>
          </div>
        )}
        {actionError && !source && (
          <div className="v1-conversation-notice" role="alert">
            {actionError}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setActionError("")}
            >
              Dismiss
            </Button>
          </div>
        )}
        <div
          className="v1-conversation-scroll-host"
          aria-busy={loadingInitial || loadingOlder}
        >
          {loadingInitial && (
            <div
              className="v1-conversation-loading"
              role="status"
              aria-label="Loading conversation"
            >
              <Spinner aria-hidden="true" role={undefined} />
              <span>Loading conversation…</span>
            </div>
          )}
          {!items.length && !loadingInitial && !model.error && (
            <p className="v1-conversation-empty" role="status">
              No messages yet.
            </p>
          )}
          {loadingOlder && items.length > 0 && (
            <div className="v1-conversation-loading-older" role="status">
              <Spinner aria-hidden="true" role={undefined} />
              <span>Loading earlier messages…</span>
            </div>
          )}
          <VirtualizedTimeline
            ariaLabel="Conversation messages"
            className="v1-conversation-scroll"
            controllerRef={timeline}
            events={rows}
            hasOlderEvents={model.hasOlderEvents}
            newestFirst={newestFirst}
            olderPageKey={model.events[0]?.id}
            onLoadOlder={loadOlder}
            onLoadingOlderChange={setLoadingOlder}
            onAtLatestChange={newestFirst ? setAtLatest : undefined}
            onAtEndChange={newestFirst ? undefined : setAtLatest}
            onPageLoadError={() => setOlderLoadFailed(true)}
            threadKey={threadSelectionKey(thread)}
            renderEvent={renderRow}
          />
          {!atLatest && items.length > 0 && (
            <Button
              className="v1-conversation-latest"
              variant="outline"
              size="sm"
              onClick={() => {
                if (newestFirst) timeline.current?.scrollToLatest();
                else timeline.current?.scrollToEnd();
              }}
            >
              {newestFirst ? <ArrowUp /> : <ArrowDown />}
              Latest
            </Button>
          )}
        </div>
        <ConversationSourceSheet
          event={source}
          thread={thread}
          adapters={adapters}
          onClose={() => setSelectedSourceId(null)}
          onError={setActionError}
          error={actionError}
        />
      </div>
    </TooltipProvider>
  );
}
