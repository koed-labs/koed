import type { HistorySnapshot } from "@koed-labs/server";
import type { HistoricalIngestionProgress as Progress } from "@koed-labs/shared/historical-ingestion-progress";
import type { ComponentStatus, KoedServerStatus } from "../../types.js";
import { historyCounts, type HistoryProgress } from "./history-counts.js";
import { clients, type ClientId } from "./onboarding/model.js";
import { clientIntegrationStatus } from "./client-health.js";

export type Client = {
  id: string;
  logo: ClientId;
  name: string;
  connected: boolean;
  progress?: HistoryProgress;
  importStopped?: boolean;
};
export function historyClients(
  status: KoedServerStatus | null,
  snapshot: HistorySnapshot | null | undefined
): Client[] {
  // New-only capture has no current import. Old checkpoints are still
  // inspectable when services are stopped.
  const history =
    snapshot?.runtimeState === "stopped"
      ? (snapshot.stoppedProgress ?? status?.historicalIngestion)
      : snapshot?.lookbackDays === "none"
        ? undefined
        : status?.historicalIngestion;
  const items: Client[] = [];
  function add(
    id: Exclude<ClientId, "grok-build"> | "antigravity-app",
    logo: ClientId,
    name: string,
    integration: (ComponentStatus & { configured: boolean }) | undefined
  ) {
    const progress = history?.[id];
    // A pre-existing integration can be configured without capture consent.
    const connected =
      !!integration?.configured &&
      integration.details?.captureConnected !== false;
    if (
      connected ||
      progress?.updatedAt ||
      progress?.selected != null ||
      progress?.phase
    )
      items.push({ id, logo, name, connected, progress });
  }
  for (const { id, label } of clients) {
    if (id === "grok-build") {
      const connected =
        status?.grokBuild?.installations.filter(
          (e) => e.connected && e.configured
        ) ?? [];
      const progress = grokProgress(
        history?.["grok-build-cli"],
        history?.["grok-build-desktop"],
        connected.filter((e) => e.historyEnabled).length
      );
      if (connected.length || progress)
        items.push({
          id,
          logo: id,
          name: label,
          connected: connected.length > 0,
          importStopped:
            !progress &&
            connected.every((e) => !e.historyEnabled && !e.historyPending),
          progress
        });
      continue;
    }
    if (id === "antigravity") {
      add(id, id, "Antigravity CLI", status?.antigravity);
      add("antigravity-app", id, "Antigravity App", status?.antigravityApp);
    } else {
      add(id, id, label, clientIntegrationStatus(id, status));
    }
  }
  return items;
}

// Preserve source-specific selections on disk. Only the Desktop presentation
// combines them, and only after both totals are known.
function grokProgress(
  cli: Progress | undefined,
  desktop: Progress | undefined,
  expected: number
): HistoryProgress | undefined {
  if (!cli && !desktop) return;
  if (!cli || !desktop) {
    const only = (cli ?? desktop)!;
    if (expected < 2 || only.lifecycle === "failed") return only;
    return {
      ...only,
      lifecycle: "running",
      phase: "discovering",
      selected: null,
      window: undefined,
      activity: undefined,
      outcomes: undefined
    };
  }
  const sources = [cli, desktop];
  const priority = (p: Progress) => {
    if (p.lifecycle === "failed") return 0;
    if (p.waitReason === "lcm_summary_sign_in_required") return 1;
    if (p.phase === "discovering") return 2;
    return (
      [
        "running",
        "waiting",
        "idle",
        "cancelled",
        "unknown",
        "completed"
      ].indexOf(p.lifecycle) + 3
    );
  };
  const lead = priority(cli) <= priority(desktop) ? cli : desktop;
  const { progress, partial, skipped } = historyCounts(sources);
  const skipReasons: Record<string, number> = {};
  for (const p of sources)
    for (const [reason, n] of Object.entries(p.outcomes?.skipReasons ?? {}))
      skipReasons[reason] = (skipReasons[reason] ?? 0) + n;
  return {
    ...lead,
    sources,
    selected:
      cli.selected === null || desktop.selected === null
        ? null
        : cli.selected + desktop.selected,
    completed: cli.completed + desktop.completed,
    skipped,
    unresolved: (cli.unresolved ?? 0) + (desktop.unresolved ?? 0),
    updatedAt:
      [cli.updatedAt, desktop.updatedAt].filter(Boolean).sort().pop() ?? null,
    window: undefined,
    activity:
      cli.activity && desktop.activity
        ? {
            recordsRead:
              cli.activity.recordsRead + desktop.activity.recordsRead,
            embedded: cli.activity.embedded + desktop.activity.embedded,
            eligible: cli.activity.eligible + desktop.activity.eligible,
            indexing: progress
              ? {
                  indexed: progress.searchable,
                  pendingSummaries: progress.pending
                }
              : undefined
          }
        : undefined,
    outcomes:
      cli.outcomes && desktop.outcomes
        ? {
            fullyProcessed:
              cli.outcomes.fullyProcessed + desktop.outcomes.fullyProcessed,
            partiallyImported: partial,
            skipped,
            skipReasons
          }
        : undefined
  };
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
  grok_history_invalid_timestamp:
    "A Grok Build timestamp was missing, unsupported or inconsistent with the Conversation.",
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
  if (!client.connected)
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
  if (client.importStopped)
    return [
      "quiet",
      "Import off",
      "Choose Import history in AI models to resume importing earlier conversations."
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
