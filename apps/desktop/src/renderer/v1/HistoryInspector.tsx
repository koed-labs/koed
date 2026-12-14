import { useState, type KeyboardEvent } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight
} from "lucide-react";
import { HistoryBreakdown } from "./HistoryBreakdown.js";
import { AiClientLogo } from "../views/personal/AiClientLogo.js";
import { historyCounts } from "./history-counts.js";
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
  if (s.lookbackDays !== undefined)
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
  const entries = s?.selected === 0 && !s.lastErrorCode ? [] : notes(client);
  const pages = Math.ceil(entries.length / 2);
  const current = page === null || !pages ? null : Math.min(page, pages - 1);
  const counts = historyCounts(s ? [s] : []);
  const { progress, partial, skipped } = counts;
  const [tone, , detail] = value;
  const explain =
    s?.selected == null ||
    s.selected === 0 ||
    tone === "quiet" ||
    (tone === "warn" && s.lifecycle !== "completed") ||
    (tone === "busy" &&
      s.waitReason !== "downstream_completion" &&
      s.waitReason !== "lcm_summary");
  return (
    <section className="inspection" aria-label={client.name + " import status"}>
      <div className="line">
        <strong>Conversations</strong>
      </div>
      {explain && <p>{detail}</p>}
      {progress && progress.selected > 0 && (
        <div className="inspection-progress">
          <div className="line">
            <span>
              <b>{format(progress.searchable)}</b> searchable
            </span>
            {progress.remaining > 0 && (
              <span>{format(progress.remaining)} remaining</span>
            )}
          </div>
          <span
            className="meter"
            role="progressbar"
            aria-label="Searchable conversations"
            aria-valuenow={progress.searchable}
            aria-valuemax={progress.selected}
          >
            <i
              className={
                progress.searchable === progress.selected ? "green" : ""
              }
              style={{
                width: (100 * progress.searchable) / progress.selected + "%"
              }}
            />
            <i
              className="mixed"
              style={{ width: (100 * partial) / progress.selected + "%" }}
            />
            <i
              className="skipped"
              style={{ width: (100 * skipped) / progress.selected + "%" }}
            />
          </span>
        </div>
      )}
      {s?.selected != null && s.selected > 0 && !progress && (
        <p>{format(s.selected)} selected · Searchable count unavailable</p>
      )}
      {current === null ? (
        s?.selected != null &&
        s.selected > 0 && <HistoryBreakdown counts={counts} inspection={s} />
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
