import type { HistoricalIngestionProgress as Progress } from "@koed-labs/shared/historical-ingestion-progress";
import type { KoedServerStatus } from "../../types.js";
import { historyCounts } from "./history-counts.js";
import { clients, type ClientId } from "./onboarding/model.js";
import { clientIntegrationStatus } from "./client-health.js";

export type Client = {
  id: string;
  logo: ClientId;
  name: string;
  configured: boolean;
  progress?: Progress;
};
export function historyClients(
  status: KoedServerStatus | null,
  history = status?.historicalIngestion,
  live: readonly string[] = []
): Client[] {
  const items: Client[] = [];
  for (const { id, label } of clients) {
    if (id === "grok-build") {
      for (const installation of ["cli", "desktop"] as const) {
        const source = `grok-build-${installation}` as const;
        const entry = status?.grokBuild?.installations.find(
          (e) => e.installation === installation
        );
        const progress = history?.[source];
        const configured = !!(entry?.connected && entry.configured);
        if (configured || progress || live.includes(source))
          items.push({
            id: source,
            logo: id,
            name:
              installation === "cli" ? "Grok Build CLI" : "Grok Build Desktop",
            configured,
            progress
          });
      }
      continue;
    }
    const progress = history?.[id];
    const configured =
      id === "antigravity"
        ? !!status?.antigravity?.configured
        : !!clientIntegrationStatus(id, status)?.configured;
    if (
      configured ||
      live.includes(id) ||
      progress?.updatedAt ||
      progress?.selected != null ||
      progress?.phase
    )
      items.push({
        id,
        logo: id,
        name: id === "antigravity" ? "Antigravity CLI" : label,
        configured,
        progress
      });
  }
  const app = history?.["antigravity-app"];
  if (
    app ||
    status?.antigravityApp?.configured ||
    live.includes("antigravity-app")
  )
    items.push({
      id: "antigravity-app",
      logo: "antigravity",
      name: "Antigravity App",
      configured: !!status?.antigravityApp?.configured,
      progress: app
    });
  return items;
}

const date = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC"
});
const shortDate = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  timeZone: "UTC"
});
export function shortHistoryWindow(w: Progress["window"]) {
  if (!w) return undefined;
  const from = Date.parse(w.from),
    to = Date.parse(w.through);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to)
    return undefined;
  return (
    new Date(from).getUTCFullYear() === new Date(to).getUTCFullYear()
      ? shortDate
      : date
  ).formatRange(from, to);
}
export function historyPeriod(w: NonNullable<Progress["window"]>) {
  const from = Date.parse(w.from),
    to = Date.parse(w.through);
  return Number.isFinite(from) && Number.isFinite(to) && from <= to
    ? date.formatRange(from, to) + " · Page " + w.page + " of " + w.pages
    : "Reading earlier conversations";
}
export const historyCopy = {
  finding: "Koed is looking for earlier conversations.",
  importing: "Koed is importing your earlier conversations.",
  waiting: "Koed is waiting to resume the import.",
  pausedForLive:
    "Koed will resume the import after it saves your new conversations.",
  finished:
    "Koed finished importing conversations from the selected date range.",
  failed: "Koed could not finish the import.",
  disabled: "Automatic history imports are off.",
  unavailable:
    "Koed cannot update your progress. The numbers shown are from the last update."
};
const descriptions: Record<string, string> = {
  lcm_summary: "Koed is waiting for conversation summaries.",
  lcm_summary_sign_in_required:
    "Sign in to the AI client that creates your conversation summaries.",
  inventory_discovery: historyCopy.finding,
  downstream_completion: "Koed is finishing the import.",
  live_projection_pressure: historyCopy.pausedForLive,
  capture_policy:
    "Your capture rules prevent Koed from importing these conversations.",
  source_discovery: historyCopy.finding,
  codex_historical_frontier_conflict:
    "Earlier records fall outside the saved capture boundary.",
  historical_capture_policy_excluded:
    "Your capture rules excluded these conversations.",
  historical_ingestion_pass_failed: historyCopy.failed,
  unknown: "No reason was recorded."
};
export const knownHistoryReason = (code: string) =>
  Object.hasOwn(descriptions, code) ? descriptions[code] : undefined;
export const describeHistoryReason = (code: string) =>
  knownHistoryReason(code) ?? code.replaceAll("_", " ");
export type Runtime = {
  unavailable: boolean;
  stopped: boolean;
  enabled: boolean;
  newOnly?: boolean;
};

export type State = [
  tone: "quiet" | "idle" | "active" | "busy" | "warn" | "done",
  label: string,
  detail: string
];
export function historyState(client: Client, runtime: Runtime): State {
  const s = client.progress;
  if (runtime.unavailable)
    return ["quiet", "Unavailable", historyCopy.unavailable];
  if (runtime.stopped)
    return [
      "quiet",
      "Stopped",
      "Local services are stopped. Counts reflect the last saved import."
    ];
  if (!client.configured)
    return [
      "quiet",
      "Disconnected",
      "This client is disconnected. Any counts shown are from its last import."
    ];
  if (!runtime.enabled) return ["quiet", "Disabled", historyCopy.disabled];
  if (runtime.newOnly)
    return [
      "idle",
      "New only",
      "Koed saves new conversations and skips earlier ones."
    ];
  if (!s || s.lifecycle === "unknown")
    return [
      "quiet",
      "No current status",
      client.logo === "antigravity"
        ? "Check that Antigravity allows history import in AI model settings."
        : "No active import has been reported."
    ];
  if (s.lifecycle === "idle")
    return ["idle", "Idle", "No recent progress has been reported."];
  if (s.lifecycle === "cancelled")
    return ["quiet", "Cancelled", "The import was cancelled."];
  if (s.lifecycle === "failed")
    return [
      "warn",
      "Import failed",
      s.lastErrorCode
        ? describeHistoryReason(s.lastErrorCode)
        : historyCopy.failed
    ];
  if (s.waitReason === "lcm_summary_sign_in_required")
    return ["warn", "Sign in required", describeHistoryReason(s.waitReason)];
  if (s.phase === "discovering")
    return ["active", "Discovering", historyCopy.finding];
  const { progress, partial, skipped } = historyCounts([s]);
  if (s.lifecycle === "completed" && (partial || skipped))
    return [
      "warn",
      "Finished with gaps",
      "Koed skipped some conversations or imported only part of them."
    ];
  if (s.lifecycle === "completed" && s.selected === 0)
    return ["idle", "No matches", "No conversations matched this range."];
  if (progress?.selected && progress.searchable === progress.selected)
    return ["done", "Searchable", "All conversations are searchable."];
  if (s.lifecycle === "completed")
    return ["done", "Finished", historyCopy.finished];
  if (s.lifecycle === "waiting" || s.phase === "processing") {
    const processing = s.phase === "processing";
    const reason = s.waitReason ?? (processing ? "downstream_completion" : "");
    return [
      "busy",
      processing ? "Processing" : "Waiting",
      knownHistoryReason(reason) ?? historyCopy.waiting
    ];
  }
  if (s.phase === "reading")
    return [
      "active",
      "Reading",
      s.window ? historyPeriod(s.window) : "Reading earlier conversations"
    ];
  return ["active", "Importing", historyCopy.importing];
}
