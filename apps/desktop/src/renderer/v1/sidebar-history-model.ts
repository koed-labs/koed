import {
  Check,
  CloudOff,
  FileClock,
  History,
  Radio,
  ScanSearch,
  TriangleAlert
} from "lucide-react";
import {
  historyCounts,
  importRatio,
  type HistoryCounts
} from "./history-counts.js";
import {
  historyCopy,
  historyState,
  shortHistoryWindow,
  type Client,
  type Runtime
} from "./history-clients.js";
import type { KoedServerStatus } from "../../types.js";
import { aiClientHealth, clientIntegrationStatus } from "./client-health.js";

const number = (n: number) => n.toLocaleString();
export function showHistoryClient(
  client: Client,
  status: KoedServerStatus | null,
  liveIds: readonly string[]
) {
  const grok = status?.grokBuild?.installations.find(
    (e) => client.id === `grok-build-${e.installation}`
  );
  const integration =
    client.logo === "grok-build"
      ? {
          state:
            grok?.connected && grok.configured ? "healthy" : "not_configured",
          details: {
            captureConnected: grok?.connected,
            needsRepair: !grok?.configured
          }
        }
      : client.id === "antigravity-app"
        ? status?.antigravityApp
        : client.logo === "antigravity"
          ? status?.antigravity
          : clientIntegrationStatus(client.logo, status);
  if (
    !client.configured ||
    status?.diagnostic ||
    status?.lifecycle?.state === "starting" ||
    status?.lifecycle?.state === "unavailable" ||
    integration?.state !== "healthy" ||
    integration.details?.captureConnected === false ||
    integration.details?.needsRepair === true
  )
    return false;
  if (client.logo !== "antigravity" && client.logo !== "grok-build") {
    const health = aiClientHealth(client.logo, status);
    if (health.state !== "connected") return false;
  }
  const progress = client.progress;
  return (
    progress?.lifecycle !== "failed" &&
    progress?.waitReason !== "lcm_summary_sign_in_required" &&
    ((!!progress && progress.lifecycle !== "unknown") ||
      liveIds.includes(client.id))
  );
}

export function isActive({ configured, progress }: Client) {
  return (
    configured &&
    (progress?.lifecycle === "running" || progress?.lifecycle === "waiting")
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
type SidebarSummary = {
  title: string;
  summary: string;
  detail: string;
  showDetail?: boolean;
  Icon: typeof History;
  tone: "quiet" | "warn" | "live" | "active";
  fraction: number | null;
  counts: HistoryCounts | null;
};
export function summarize(
  clients: Client[],
  runtime: Runtime,
  live: LiveCapture | null,
  starting: boolean,
  range?: string
): SidebarSummary {
  const connected = clients.filter((c) => c.configured && !runtime.newOnly);
  const active = connected.filter(isActive);
  const imports = connected.flatMap((c) =>
    c.progress && (c.progress.lifecycle === "completed" || isActive(c))
      ? [c.progress]
      : []
  );
  const counts = historyCounts(imports);
  const { progress, partial, skipped } = counts;
  const ratio = importRatio(progress);
  const count = ratio && ratio + " imported";
  const fraction =
    progress?.selected && progress.remaining > 0
      ? progress.searchable / progress.selected
      : null;
  const plain = (
    title: string,
    summary: string,
    detail: string,
    Icon = History
  ): SidebarSummary => ({
    title,
    summary,
    detail,
    Icon,
    tone: "quiet",
    fraction: null,
    counts: null
  });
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

  if (live) {
    const names = clients
      .filter((c) => live.ids.includes(c.id))
      .map((c) => c.name);
    const source = names.length
      ? new Intl.ListFormat(undefined, { type: "conjunction" }).format(names)
      : null;
    return {
      title: "Capturing live",
      summary:
        (runtime.enabled && count) ||
        (live.paused ? "History waiting" : (source ?? "Saving conversations")),
      showDetail: live.paused,
      detail: live.paused
        ? historyCopy.pausedForLive
        : "Koed is saving new conversations.",
      Icon: Radio,
      tone: "live",
      fraction: runtime.enabled ? fraction : null,
      counts: runtime.enabled ? counts : null
    };
  }
  if (!runtime.enabled)
    return plain("History disabled", "History settings", historyCopy.disabled);
  if (runtime.newOnly)
    return plain(
      "New conversations only",
      "History settings",
      "Koed saves new conversations and skips earlier ones."
    );
  if (!connected.length)
    return plain(
      "History",
      "No active import",
      "No history import is running."
    );

  const finished = connected.every(
    (c) => c.progress?.lifecycle === "completed"
  );
  const settled =
    progress?.remaining === 0 &&
    !active.some((c) => c.progress?.phase === "discovering");
  if ((finished || settled) && (partial || skipped))
    return {
      title: progress?.pending ? "Imported with gaps" : "Finished with gaps",
      summary: count ?? "Review history",
      detail: "Koed skipped some conversations or imported only part of them.",
      Icon: TriangleAlert,
      tone: "warn",
      fraction: null,
      counts
    };
  if (settled && count && progress.pending)
    return {
      title: count,
      summary: number(progress.pending) + " awaiting summaries",
      detail: "Your imported conversations are searchable.",
      Icon: FileClock,
      tone: "active",
      fraction: null,
      counts: null
    };
  if (finished && settled)
    return plain(
      "Up to date",
      count ?? "No matches",
      count ? historyCopy.finished : "No conversations matched this range.",
      Check
    );
  if (finished)
    return plain("History", "Import finished", historyCopy.finished);
  if (active.length) {
    const finding = active.every(
      (c) =>
        c.progress?.phase === "discovering" ||
        (c.progress?.selected == null && c.progress?.lifecycle !== "waiting")
    );
    const waiting =
      !finding &&
      active.every(
        (c) =>
          c.progress?.lifecycle === "waiting" &&
          c.progress.phase !== "processing"
      );
    const reasons = active.map((c) => historyState(c, runtime)[2]);
    const detail = reasons.every((reason) => reason === reasons[0])
      ? reasons[0]!
      : historyCopy.importing;
    return {
      showDetail: waiting,
      title: finding
        ? "Finding history"
        : waiting
          ? "History waiting"
          : "Importing history",
      summary: finding
        ? (range ?? "Looking for conversations")
        : (count ?? "Checking progress"),
      detail,
      Icon: finding ? ScanSearch : History,
      tone: "active",
      fraction,
      counts
    };
  }
  return plain("History", "No active import", "No history import is running.");
}
