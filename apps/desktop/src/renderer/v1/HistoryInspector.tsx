import { useState, type KeyboardEvent } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight
} from "lucide-react";
import type { HistoricalIngestionProgress as Progress } from "@koed-labs/shared/historical-ingestion-progress";
import { AiClientLogo } from "../views/personal/AiClientLogo.js";
import { rangeName } from "./HistoryLookbackControl.js";
import {
  knownHistoryReason,
  historyState,
  historyPeriod,
  describeHistoryReason,
  type Client,
  type Runtime,
  type State
} from "./history-clients.js";
const format = (n: number) => n.toLocaleString();
function Badge({ value: [tone, label] }: { value: State }) {
  return (
    <span className={"state " + tone}>
      {tone === "done" ? <Check /> : tone === "warn" ? <AlertCircle /> : <i />}
      {label}
    </span>
  );
}
function Counts({ s }: { s: Progress }) {
  const { activity, outcomes } = s;
  return (
    <dl>
      {outcomes && (
        <>
          <dt>Partially imported</dt>
          <dd>{format(outcomes.partiallyImported)}</dd>
        </>
      )}
      <dt>Skipped</dt>
      <dd>{format(outcomes?.skipped ?? s.skipped)}</dd>
      {activity && (
        <>
          <dt>Records read</dt>
          <dd>{format(activity.recordsRead)}</dd>
          <dt>Events embedded for Recall</dt>
          <dd>
            {format(activity.embedded)} of {format(activity.eligible)} eligible
          </dd>
        </>
      )}
    </dl>
  );
}
function notes(client: Client) {
  const s = client.progress;
  if (!s) return [];
  const entries = Object.entries(s.outcomes?.skipReasons ?? {}).map(
    ([reason, n]) =>
      format(n) +
      (n === 1 ? " conversation" : " conversations") +
      " · " +
      describeHistoryReason(reason)
  );
  if (client.logo === "antigravity")
    entries.push(
      "Antigravity uses separate consent and its own history range."
    );
  else if (s.lookbackDays !== undefined)
    entries.push("Recorded import range · " + rangeName(s.lookbackDays));
  if (s.window) entries.push("Import window · " + historyPeriod(s.window));
  if (
    s.lifecycle === "waiting" &&
    s.waitReason &&
    !knownHistoryReason(s.waitReason)
  )
    entries.push("Reason for waiting · " + describeHistoryReason(s.waitReason));
  if (s.lastProgressAt)
    entries.push(
      "Last progress · " + new Date(s.lastProgressAt).toLocaleString()
    );
  if (s.lastErrorCode)
    entries.push(
      "Last recorded error · " + describeHistoryReason(s.lastErrorCode)
    );
  if (s.selected !== null && !s.activity)
    entries.push(
      "Record and embedding counts are unavailable for this update."
    );
  return entries;
}
function Inspection({ client, value }: { client: Client; value: State }) {
  const [page, setPage] = useState<number | null>(null);
  const s = client.progress;
  const entries = notes(client);
  const pages = Math.ceil(entries.length / 2);
  const current = page === null || !pages ? null : Math.min(page, pages - 1);
  const total = s?.selected;
  const done = s?.outcomes?.fullyProcessed ?? s?.completed ?? 0;
  return (
    <section className="inspection" aria-label={client.name + " import status"}>
      <div className="line">
        <strong>{client.name}</strong>
        <Badge value={value} />
      </div>
      <p>{value[2]}</p>
      {total != null && (
        <div className="inspection-progress">
          <span>
            <b>{format(done)}</b> of {format(total)} conversations{" "}
            {s?.outcomes ? "fully processed" : "completed"}
          </span>
          {total > 0 && (
            <span className="meter" aria-hidden="true">
              <i
                className={done === total ? "green" : ""}
                style={{ width: (100 * done) / total + "%" }}
              />
              <i
                className="mixed"
                style={{
                  width:
                    (100 * (s?.outcomes?.partiallyImported ?? 0)) / total + "%"
                }}
              />
              <i
                className="skipped"
                style={{
                  width:
                    (100 * (s?.outcomes?.skipped ?? s?.skipped ?? 0)) / total +
                    "%"
                }}
              />
            </span>
          )}
        </div>
      )}
      {current === null ? (
        s && total != null && <Counts s={s} />
      ) : (
        <div className="notes" aria-live="polite">
          {entries.slice(current * 2, current * 2 + 2).map((entry, i) => (
            <p key={i}>{entry}</p>
          ))}
        </div>
      )}
      {pages > 0 && (
        <div className="note-actions">
          <button onClick={() => setPage(current === null ? 0 : null)}>
            {current === null ? (
              <>
                {Object.keys(s?.outcomes?.skipReasons ?? {}).length
                  ? "View reasons"
                  : "View details"}
                <ChevronRight />
              </>
            ) : (
              <>
                <ArrowLeft />
                Back to counts
              </>
            )}
          </button>
          {current !== null && pages > 1 && (
            <span>
              <button
                disabled={!current}
                aria-label="Previous details"
                onClick={() => setPage(current - 1)}
              >
                <ChevronLeft />
              </button>
              {current + 1} / {pages}
              <button
                disabled={current === pages - 1}
                aria-label="Next details"
                onClick={() => setPage(current + 1)}
              >
                <ChevronRight />
              </button>
            </span>
          )}
        </div>
      )}
    </section>
  );
}
function navigate(e: KeyboardEvent<HTMLDivElement>) {
  const buttons = Array.from(e.currentTarget.querySelectorAll("button"));
  const i = buttons.indexOf(e.target as HTMLButtonElement);
  const next: Record<string, number> = {
    ArrowUp: i - 1,
    ArrowLeft: i - 1,
    ArrowDown: i + 1,
    ArrowRight: i + 1,
    Home: 0,
    End: buttons.length - 1
  };
  const index = next[e.key];
  if (index === undefined || i < 0) return;
  e.preventDefault();
  e.stopPropagation();
  const button = buttons[Math.max(0, Math.min(index, buttons.length - 1))]!;
  button.focus({ preventScroll: true });
  button.click();
  button.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}
export function HistoryInspector({
  clients,
  selected,
  select,
  ...runtime
}: Runtime & {
  clients: Client[];
  selected: Client | undefined;
  select: (id: string) => void;
}) {
  if (!selected)
    return (
      <div className="history-card empty">
        {runtime.unavailable
          ? "Import status is unavailable."
          : "Connect an AI client to see its history import status."}
      </div>
    );
  return (
    <div className="history-card inspector">
      <div
        className="choose"
        role="group"
        aria-label="AI client"
        onKeyDown={navigate}
      >
        {clients.map((c) => (
          <button
            key={c.id}
            tabIndex={selected.id === c.id ? 0 : -1}
            aria-pressed={selected.id === c.id}
            onClick={() => select(c.id)}
          >
            <span className={"client-mark " + c.logo}>
              <AiClientLogo id={c.logo} />
            </span>
            <span>
              <strong>{c.name}</strong>
              <Badge value={historyState(c, runtime)} />
            </span>
          </button>
        ))}
      </div>
      <Inspection
        key={selected.id}
        client={selected}
        value={historyState(selected, runtime)}
      />
    </div>
  );
}
