import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties
} from "react";
import { Popover } from "@koed-labs/ui";
import { ArrowRight, ChevronUp, FileClock, TriangleAlert } from "lucide-react";
import {
  isActive,
  sharedWindow,
  showHistoryClient,
  summarize,
  type LiveCapture
} from "./sidebar-history-model.js";
import type { HistorySnapshot } from "@koed-labs/server";
import type { KoedServerStatus } from "../../types.js";
import { AiClientLogo } from "../views/personal/AiClientLogo.js";
import {
  historyClients,
  historyState,
  historyPeriod,
  shortHistoryWindow,
  type Client,
  type Runtime
} from "./history-clients.js";
import {
  HomeSidebarTour,
  tourSteps,
  type HomeSidebarTourState
} from "./home/HomeSidebarTour.js";
import { rangeName } from "./HistoryLookbackControl.js";
import { HistoryBreakdown } from "./HistoryBreakdown.js";
import { historyCounts, importRatio } from "./history-counts.js";
import "./sidebar-history.css";

export type SidebarHistoryProps = {
  status: KoedServerStatus | null;
  onOpen: (client: string | undefined, opener: HTMLElement) => void;
};
const number = (n: number) => n.toLocaleString();

const noClients: readonly string[] = [];
// Hold the names and the live indicator together across short gaps between
// batches. A fresh live sample replaces all names, even if its source is unknown.
function useLiveCapture(
  ids: readonly string[] | null,
  paused: boolean,
  importing: boolean
) {
  const [held, setHeld] = useState<LiveCapture | null>(null);
  useEffect(() => {
    if (!importing) {
      setHeld(null);
      return;
    }
    if (ids || paused) {
      setHeld({ ids: ids ?? noClients, paused });
      return;
    }
    const timer = window.setTimeout(() => setHeld(null), 10_000);
    return () => window.clearTimeout(timer);
  }, [ids, paused, importing]);
  if (ids || paused) return { ids: ids ?? noClients, paused };
  return importing ? held : null;
}

// The environment override and stopped checkpoints come from Settings.
// Read once per service generation. Live counts come from regular status updates.
function useHistorySnapshot(status: KoedServerStatus | null) {
  const state =
      status?.lifecycle?.state ?? (status ? "running" : "unavailable"),
    epoch = status?.lifecycle?.epoch;
  const api = window.koedDesktop?.history;
  const [result, setResult] = useState<{
    state: typeof state;
    epoch: typeof epoch;
    snapshot: HistorySnapshot | null;
  }>();
  useEffect(() => {
    if (!api || state === "starting" || state === "unavailable") return;
    let current = true;
    void api.inspect().then(
      ({ snapshot }) => {
        if (current) setResult({ state, epoch, snapshot });
      },
      () => {
        if (current) setResult(undefined);
      }
    );
    return () => {
      current = false;
    };
  }, [api, state, epoch]);
  return result && result.state === state && result.epoch === epoch
    ? result.snapshot
    : null;
}

export function SidebarHistory({
  status,
  onOpen,
  compact,
  tour,
  sidebarWidth,
  inlineTour
}: SidebarHistoryProps & {
  compact: boolean;
  tour?: HomeSidebarTourState;
  sidebarWidth?: number;
  inlineTour?: boolean;
}) {
  const snapshot = useHistorySnapshot(status);
  const stopped = status?.lifecycle?.state === "stopped";
  const starting = status?.lifecycle?.state === "starting";
  const unavailable =
    !status ||
    status.lifecycle?.state === "unavailable" ||
    (!!status.diagnostic && !stopped && !starting);
  const runtime = {
    stopped,
    unavailable,
    enabled: snapshot?.enabled !== false,
    newOnly: snapshot?.lookbackDays === "none"
  };
  const available = !stopped && !unavailable && !starting;
  const projection = status?.embeddingState?.projection;
  const admission = status?.embeddingState?.historicalAdmission;
  const priority =
    admission?.admitted === false &&
    admission.reason === "live_projection_pressure";
  const liveIds = useMemo(() => {
    if (!available || !projection?.liveRows) return null;
    return [
      ...new Set(
        (projection.liveClients ?? noClients).map((id: string) =>
          id === "grok-build-cli" || id === "grok-build-desktop"
            ? "grok-build"
            : id
        )
      )
    ];
  }, [available, projection?.liveRows, projection?.liveClients]);
  const clients = historyClients(
    status,
    stopped ? snapshot?.stoppedProgress : status?.historicalIngestion,
    liveIds ?? noClients
  ).filter((client) => showHistoryClient(client, status, liveIds ?? noClients));
  const importingClients = clients.filter(
    (c) => !runtime.newOnly && isActive(c)
  );
  const importing = available && runtime.enabled && importingClients.length > 0;
  const capture = useLiveCapture(liveIds, importing && priority, importing);
  const live = capture && {
    ...capture,
    ids: capture.ids.filter((id) => clients.some((client) => client.id === id))
  };
  const period =
    importing && !live ? sharedWindow(importingClients) : undefined;
  const model = summarize(
    clients,
    runtime,
    live,
    starting,
    snapshot?.lookbackDays ? rangeName(snapshot.lookbackDays) : undefined
  );
  const { title, summary, detail, Icon, tone, fraction, counts } = model;
  const [manualOpen, setManualOpen] = useState(false);
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  const restoreTriggerFocus = useRef(true);
  const highlight = tour?.step === tourSteps.history;
  const explaining = tour?.step === tourSteps.historyDetails;
  // During the walkthrough, Back from Recall must reopen the same popup.
  // Keep ordinary clicks independent so leaving the tour always closes it.
  useEffect(() => {
    if (highlight || explaining) setManualOpen(false);
    if (explaining) restoreTriggerFocus.current = true;
    if (highlight) trigger?.focus({ preventScroll: true });
  }, [highlight, explaining, trigger]);
  function changeOpen(next: boolean) {
    if (next) restoreTriggerFocus.current = true;
    if (tour) tour.onStep(next ? tourSteps.historyDetails : tourSteps.history);
    else setManualOpen(next);
  }
  function showMore() {
    if (!trigger) return;
    restoreTriggerFocus.current = false;
    changeOpen(false);
    const target =
      clients.find((client) => historyState(client, runtime)[0] === "warn") ??
      importingClients[0];
    onOpen(target?.id, trigger);
  }
  const panel = (
    <aside
      className="sidebar-history"
      data-compact={compact}
      data-tone={tone}
      aria-label="Capture and history"
    >
      <Popover.Root
        open={tour ? explaining : manualOpen}
        onOpenChange={changeOpen}
      >
        <Popover.Trigger
          ref={setTrigger}
          data-home-tour-target="history"
          data-home-tour-highlight={highlight || undefined}
          className="history-trigger"
          aria-label={title + " · " + summary + " · Show details"}
          title={compact ? title + " · " + summary : undefined}
        >
          <span className="history-ring" aria-hidden="true">
            <Icon
              size={
                Icon === FileClock ? (compact ? 16 : 19) : compact ? 13 : 15
              }
            />
            {fraction !== null && (
              <svg viewBox="0 0 32 32">
                <circle cx="16" cy="16" r="14" />
                {fraction > 0 && (
                  <circle
                    cx="16"
                    cy="16"
                    r="14"
                    pathLength="100"
                    strokeDasharray={fraction * 100 + " 100"}
                  />
                )}
              </svg>
            )}
          </span>
          {!compact && (
            <>
              <span className="history-copy">
                <b>{title}</b>
                <small>{summary}</small>
              </span>
              <ChevronUp size={16} />
            </>
          )}
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner
            className="sidebar-history-position"
            side={compact ? "right" : "top"}
            align={compact ? "end" : "start"}
            sideOffset={9}
            collisionPadding={12}
          >
            <Popover.Popup
              ref={setPopup}
              className="v1-app sidebar-history-popup"
              data-home-tour-target="history-details"
              initialFocus={explaining ? false : undefined}
              data-tone={tone}
              finalFocus={() => restoreTriggerFocus.current}
            >
              <Popover.Title>
                <Icon size={17} />
                {compact ? title : (period ?? "History")}
              </Popover.Title>
              <Popover.Description
                className={model.showDetail ? undefined : "sr-only"}
              >
                {detail}
              </Popover.Description>
              {compact && <p>{summary}</p>}
              <HistoryRows
                clients={clients}
                runtime={runtime}
                period={compact ? undefined : period}
                live={live}
              />
              {counts && <HistoryBreakdown counts={counts} />}
              <button
                type="button"
                className="history-more"
                title="Open History settings"
                onClick={showMore}
              >
                Show more
                <ArrowRight size={14} />
              </button>
              {explaining && popup && (
                <HomeSidebarTour
                  tour={{
                    ...tour,
                    onStep: (step) => {
                      // Next moves focus to Recall. Do not let the closing popup take it back.
                      restoreTriggerFocus.current = step !== tourSteps.recall;
                      tour.onStep(step);
                    }
                  }}
                  anchor={popup}
                  focusFallback={trigger}
                />
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </aside>
  );
  return (
    <>
      {panel}
      {highlight && trigger && (
        <HomeSidebarTour
          tour={tour}
          anchor={trigger}
          sidebarWidth={sidebarWidth}
          inline={inlineTour}
        />
      )}
    </>
  );
}

function ClientLogo({ client }: { client: Client }) {
  return (
    <span
      className="history-logo"
      style={{ background: "var(--v1-client-" + client.logo + ")" }}
    >
      <AiClientLogo id={client.logo} />
    </span>
  );
}

// Keep each client mounted when its icon joins the stack. Position from
// the bottom so the footer stays put as the popup grows or shrinks.
function HistoryRows({
  clients,
  runtime,
  period,
  live
}: {
  clients: Client[];
  runtime: Runtime;
  period?: string;
  live: LiveCapture | null;
}) {
  if (!clients.length) return null;
  const rows = clients.map((client) => {
    const state = historyState(client, runtime);
    const capturing = !!live?.ids.includes(client.id);
    const awaiting = !!client.progress?.activity?.indexing?.pendingSummaries;
    const idle =
      !capturing &&
      ((state[0] === "done" && !awaiting) ||
        state[0] === "idle" ||
        (!!live?.ids.length && isActive(client) && state[0] !== "warn"));
    return { client, state, capturing, idle };
  });
  const individual = rows
    .filter((row) => !row.idle)
    .sort((a, b) => Number(b.capturing) - Number(a.capturing));
  const idle = rows.filter((row) => row.idle);
  const names = idle.map((row) => row.client.name).join(", ");
  const size = individual.length + (idle.length ? 1 : 0);
  return (
    <ul
      className="history-rows"
      aria-label="AI client status"
      style={{ "--rows": size } as CSSProperties}
    >
      {rows.map((row) => {
        const {
          client,
          state: [kind, label, reason],
          capturing
        } = row;
        const p = client.progress;
        const progress = p ? historyCounts([p]).progress : null;
        const counts = importRatio(progress);
        const active =
          runtime.enabled &&
          !runtime.newOnly &&
          !runtime.stopped &&
          !runtime.unavailable &&
          isActive(client);
        const showCounts =
          counts &&
          (runtime.stopped ||
            runtime.unavailable ||
            (active && kind !== "warn") ||
            (kind === "done" && progress?.pending));
        const window = active ? p?.window : undefined;
        const sub = capturing
          ? kind === "warn"
            ? label
            : null
          : !row.idle && !period && shortHistoryWindow(window);
        const slot = row.idle ? 0 : size - 1 - individual.indexOf(row);
        const stack = row.idle ? idle.indexOf(row) : 0;
        return (
          <li
            key={client.id}
            className="history-provider"
            data-idle={row.idle}
            data-live={capturing}
            style={{ "--slot": slot, "--stack": stack } as CSSProperties}
            aria-hidden={row.idle || undefined}
            title={
              capturing
                ? "Capturing live"
                : window && kind !== "warn"
                  ? historyPeriod(window)
                  : reason
            }
            aria-label={
              client.name +
              " · " +
              (capturing
                ? "Capturing live" + (kind === "warn" ? " · " + label : "")
                : label +
                  (showCounts && progress
                    ? " · " +
                      number(progress.searchable) +
                      " of " +
                      number(progress.selected) +
                      " conversations imported"
                    : ""))
            }
          >
            <ClientLogo client={client} />
            <span className="history-copy">
              <span>{client.name}</span>
              {sub && <small>{sub}</small>}
            </span>
            <span className="history-result" data-kind={kind}>
              {kind === "warn" && <TriangleAlert size={13} />}
              {capturing ? (
                <span className="history-live">Live</span>
              ) : showCounts ? (
                counts
              ) : (
                label
              )}
            </span>
          </li>
        );
      })}
      {idle.length > 0 && (
        <li
          className="history-idle"
          style={{ "--count": idle.length } as CSSProperties}
          title={names}
          aria-label={idle.length + " Idle · " + names}
        >
          {idle.length} Idle
        </li>
      )}
    </ul>
  );
}
