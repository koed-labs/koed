import {
  Check,
  CloudOff,
  History,
  Radio,
  ScanSearch,
  TriangleAlert
} from "lucide-react";
import {
  historyCopy,
  historyState,
  shortHistoryWindow,
  type Client,
  type Runtime
} from "./history-clients.js";
const number = (n: number) => n.toLocaleString();
export function isActive({ configured, progress }: Client) {
  return (
    configured &&
    (progress?.lifecycle === "running" ||
      progress?.lifecycle === "waiting" ||
      progress?.lifecycle === "failed")
  );
}
export function sharedWindow(clients: Client[]) {
  const active = clients.filter(isActive);
  const first = active[0]?.progress?.window;
  if (
    !first ||
    !active.every(
      ({ progress }) =>
        progress?.window?.from === first.from &&
        progress.window.through === first.through
    )
  )
    return undefined;
  return shortHistoryWindow(first);
}
export type LiveCapture = { ids: readonly string[]; paused: boolean };
export function summarize(
  clients: Client[],
  runtime: Runtime,
  live: LiveCapture | null,
  starting: boolean,
  period: string | undefined
) {
  const connected = clients.filter((c) => c.configured && !runtime.newOnly);
  const active = connected.filter(isActive);
  const warning = (active.length ? active : connected).find(
    (c) => historyState(c, runtime)[0] === "warn"
  );
  // Selections accumulate across windows. Only show a fraction when every
  // contributing client has a known denominator.
  const imports = connected.flatMap((c) =>
    c.progress &&
    c.progress.lifecycle !== "unknown" &&
    c.progress.lifecycle !== "idle" &&
    c.progress.lifecycle !== "cancelled"
      ? [c.progress]
      : []
  );
  const finished = imports.reduce((n, p) => n + p.completed + p.skipped, 0);
  const skipped = imports.reduce((n, p) => n + p.skipped, 0);
  const total = imports.some((p) => p.selected == null)
    ? null
    : imports.reduce((n, p) => n + (p.selected ?? 0), 0);
  const fraction = total ? Math.min(1, finished / total) : null;
  const count = total
    ? number(finished) + " of " + number(total)
    : number(finished) + " finished";
  const skip = skipped
    ? " Koed skipped " +
      number(skipped) +
      (skipped === 1 ? " conversation." : " conversations.")
    : "";
  const plain = (
    title: string,
    summary: string,
    detail: string,
    Icon = History
  ) => ({ title, summary, detail, Icon, tone: "quiet", fraction: null });
  if (starting)
    return plain(
      "Starting services",
      "Checking history",
      "Koed will show your progress when it is ready."
    );
  if (runtime.stopped)
    return plain(
      "Services stopped",
      clients.length ? "Showing saved progress" : "History settings",
      "Start Koed’s services to resume capture.",
      CloudOff
    );
  if (runtime.unavailable)
    return plain(
      "Status unavailable",
      "History settings",
      historyCopy.unavailable,
      CloudOff
    );
  if (warning) {
    const [, label, detail] = historyState(warning, runtime);
    return {
      title: "Needs attention",
      summary: warning.name + " · " + label,
      detail:
        warning.progress?.lifecycle === "failed"
          ? historyCopy.failed + " Select Show more for details."
          : detail,
      Icon: TriangleAlert,
      tone: "warn",
      fraction: active.length ? fraction : null
    };
  }
  if (live) {
    const names = clients
      .filter((c) => live.ids.includes(c.id))
      .map((c) => c.name);
    const source = names.length
      ? new Intl.ListFormat(undefined, { type: "conjunction" }).format(names)
      : null;
    return {
      title: "Capturing live",
      summary: live.paused
        ? total
          ? "History waiting · " + count
          : "History waiting"
        : (source ?? "Saving conversations"),
      detail:
        (live.paused
          ? historyCopy.pausedForLive
          : "Koed is saving new conversations.") + skip,
      Icon: Radio,
      tone: "live",
      fraction: live.paused ? fraction : null
    };
  }
  if (!runtime.enabled)
    return plain("History disabled", "History settings", historyCopy.disabled);
  if (!connected.length && runtime.newOnly && clients.some((c) => c.configured))
    return plain(
      "New conversations only",
      "History settings",
      "Koed saves new conversations and skips earlier ones."
    );
  if (!connected.length)
    return plain(
      "History",
      "No connected clients",
      "Connect an AI client to import your conversations."
    );
  if (active.length) {
    const indexed = imports.reduce(
      (n, p) => n + (p.activity?.indexing?.indexed ?? p.completed),
      0
    );
    const pendingSummaries = imports.reduce(
      (n, p) => n + (p.activity?.indexing?.pendingSummaries ?? 0),
      0
    );
    if (indexed + skipped === total && pendingSummaries > 0)
      return {
        title: "Summaries pending",
        summary: number(pendingSummaries) + " awaiting summaries",
        detail: "Your imported conversations are searchable." + skip,
        Icon: History,
        tone: "active",
        fraction: 1
      };
    const finding = active.every(
      (c) =>
        c.progress?.phase === "discovering" ||
        (c.progress?.selected == null && c.progress?.lifecycle !== "waiting")
    );
    const processing = active.every((c) => c.progress?.phase === "processing");
    const waiting =
      !finding && active.every((c) => c.progress?.lifecycle === "waiting");
    let detail = finding ? historyCopy.finding : historyCopy.importing;
    if (waiting || processing) {
      const reasons = active.map((c) => historyState(c, runtime)[2]);
      detail = reasons.every((reason) => reason === reasons[0])
        ? reasons[0]!
        : historyCopy.waiting;
    }
    return {
      title: finding
        ? "Finding history"
        : waiting && !processing
          ? "History waiting"
          : "Importing history",
      summary: total
        ? count + (period ? " · " + period : " found")
        : finding
          ? "Looking for conversations"
          : count,
      detail: detail + skip,
      Icon: finding ? ScanSearch : History,
      tone: "active",
      fraction
    };
  }
  if (connected.every((c) => c.progress?.lifecycle === "completed"))
    return plain(
      "Up to date",
      "History imported",
      connected.every((c) => c.progress?.selected === 0)
        ? "No conversations matched this range."
        : historyCopy.finished,
      Check
    );
  return plain("History", "No active import", "No history import is running.");
}
